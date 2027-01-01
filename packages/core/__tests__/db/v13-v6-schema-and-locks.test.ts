import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  classifySqlBeforePrepare,
  ensureSnapshotWriteStateCleanBeforeOpen,
  openTekonDatabase,
  relocateDbSnapshotLockDomain,
  resolveSnapshotLockDomain,
  withConsistentSqlitePrivateSnapshot,
  withDbSnapshotLock,
  withProjectLifecycleLock,
} from '../../src/db/connection.js';
import { parseJsonObjectStrict } from '../../src/db/json-strict.js';
import {
  getProjectWorkspaceDbId,
  migrateDatabase,
  PROJECT_SCHEMA_VERSION,
} from '../../src/db/migrations.js';
import {
  HUB_SCHEMA_VERSION,
  migrateHubDatabase,
  openHubDatabase,
} from '../../src/hub/hub-db.js';
import {
  buildCanonicalExecAttemptKeys,
  isCrossTargetCollisionRow,
} from '../../src/hub/outbox-collision.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'tekon-v13-v6-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Slice 2: DB locks, SQL classification, strict JSON, Project v13 & Hub v6', () => {
  describe('parseJsonObjectStrict', () => {
    it('accepts valid JSON objects and rejects NUL bytes, duplicate top-level keys, and non-objects', () => {
      const ok = parseJsonObjectStrict('{"a":1,"b":"hello"}');
      expect(ok).toEqual({ ok: true, value: { a: 1, b: 'hello' } });

      expect(parseJsonObjectStrict('{"a":1}\u0000{"b":2}').ok).toBe(false);
      expect(parseJsonObjectStrict('{"a":1,"a":2}').ok).toBe(false);
      expect(parseJsonObjectStrict('[1,2,3]').ok).toBe(false);
      expect(parseJsonObjectStrict('null').ok).toBe(false);
      expect(parseJsonObjectStrict(123).ok).toBe(false);
      expect(parseJsonObjectStrict('{bad json').ok).toBe(false);
    });
  });

  describe('classifySqlBeforePrepare & connection guardrails', () => {
    it('allows pure read-only SELECT, EXPLAIN QUERY PLAN SELECT, and allowlisted metadata PRAGMAs', () => {
      expect(classifySqlBeforePrepare('SELECT * FROM nodes').kind).toBe('readonly_query');
      expect(
        classifySqlBeforePrepare('-- leading comment\nEXPLAIN QUERY PLAN SELECT id FROM nodes').kind,
      ).toBe('readonly_query');
      expect(classifySqlBeforePrepare('PRAGMA table_info(nodes)').kind).toBe('readonly_pragma');
      expect(classifySqlBeforePrepare('PRAGMA foreign_key_list(nodes)').kind).toBe('readonly_pragma');
      expect(classifySqlBeforePrepare('PRAGMA integrity_check').kind).toBe('readonly_pragma');
    });

    it('rejects raw transaction control and mutating/side-effect PRAGMAs before prepare()', () => {
      const dir = makeTempDir();
      const db = openTekonDatabase(join(dir, 'tekon.sqlite'));
      try {
        expect(classifySqlBeforePrepare('BEGIN IMMEDIATE').kind).toBe('forbidden_in_prepare');
        expect(classifySqlBeforePrepare('/* c */ COMMIT').kind).toBe('forbidden_in_prepare');
        expect(classifySqlBeforePrepare('SAVEPOINT sp1').kind).toBe('forbidden_in_prepare');
        expect(classifySqlBeforePrepare('PRAGMA user_version(43)').kind).toBe('forbidden_in_prepare');
        expect(classifySqlBeforePrepare('PRAGMA optimize').kind).toBe('forbidden_in_prepare');
        expect(classifySqlBeforePrepare('PRAGMA incremental_vacuum').kind).toBe('forbidden_in_prepare');
        expect(classifySqlBeforePrepare('EXPLAIN PRAGMA user_version = 1').kind).toBe('forbidden_in_prepare');

        expect(() => db.prepare('BEGIN IMMEDIATE')).toThrow(/RAW_TRANSACTION_CONTROL_FORBIDDEN/);
        expect(() => db.prepare('PRAGMA user_version(43)')).toThrow(/PRAGMA_FORBIDDEN_IN_PREPARE/);
        expect(() => db.prepare('PRAGMA optimize')).toThrow(/PRAGMA_FORBIDDEN_IN_PREPARE/);
        expect(() => db.prepare('EXPLAIN PRAGMA user_version = 1')).toThrow(/EXPLAIN_PRAGMA_FORBIDDEN/);
      } finally {
        db.close();
      }
    });

    it('supports nested db.transaction() via SAVEPOINT where inner rollback preserves outer writes', () => {
      const dir = makeTempDir();
      const db = openTekonDatabase(join(dir, 'tekon.sqlite'));
      migrateDatabase(db);

      const outerTx = db.transaction(() => {
        db.prepare(
          `INSERT INTO workspaces (id, root, created_at) VALUES ('ws-outer', '/tmp/o', '2026-12-31T00:00:00.000Z')`,
        ).run();

        const innerFail = db.transaction(() => {
          db.prepare(
            `INSERT INTO workspaces (id, root, created_at) VALUES ('ws-inner', '/tmp/i', '2026-12-31T00:00:00.000Z')`,
          ).run();
          throw new Error('boom-inner');
        });
        expect(() => innerFail.immediate()).toThrow('boom-inner');
      });

      outerTx.immediate();

      const rows = db.prepare('SELECT id FROM workspaces ORDER BY id').all() as Array<{
        id: string;
      }>;
      expect(rows.map((r) => r.id)).toEqual(['ws-outer']);
      db.close();
    });
  });

  describe('Layer 1 project lifecycle lock & Layer 3a snapshot lock', () => {
    it('detects re-entrant withProjectLifecycleLock calls on the same project root', async () => {
      const dir = makeTempDir();
      await withProjectLifecycleLock(dir, async () => {
        await expect(
          withProjectLifecycleLock(dir, async () => 'nested'),
        ).rejects.toThrow(/LIFECYCLE_LOCK_REENTRANT/);
      });
    });

    it('takes a consistent private SQLite snapshot under Layer 3a lock and supports domain relocation', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'tekon.sqlite');
      const db = openTekonDatabase(dbPath);
      migrateDatabase(db);
      db.prepare(
        `INSERT INTO workspaces (id, root, created_at) VALUES ('ws-snap', '/tmp/s', '2026-12-31T00:00:00.000Z')`,
      ).run();

      const seen = await withConsistentSqlitePrivateSnapshot(dbPath, async (snapPath) => {
        expect(existsSync(snapPath)).toBe(true);
        const snapDb = openTekonDatabase({ filename: snapPath, readonly: true });
        try {
          const row = snapDb.prepare("SELECT id FROM workspaces WHERE id = 'ws-snap'").get() as {
            id: string;
          };
          return row.id;
        } finally {
          snapDb.close();
        }
      });
      expect(seen).toBe('ws-snap');

      // Verify state SQLite file exists and clean-before-open recovers dirty state
      const domain = resolveSnapshotLockDomain(dbPath);
      expect(existsSync(domain.statePath)).toBe(true);
      db.close();

      // Simulate crash-interrupted committing state in state.sqlite
      const stateDb = new Database(domain.statePath);
      stateDb.prepare(`UPDATE snapshot_write_state SET state = 'committing' WHERE id = 1`).run();
      stateDb.close();

      const cleaned = ensureSnapshotWriteStateCleanBeforeOpen(dbPath);
      expect(cleaned.domainId).toBe(domain.domainId);
      const stateCheckDb = new Database(domain.statePath, { readonly: true });
      const row = stateCheckDb.prepare(`SELECT state FROM snapshot_write_state WHERE id = 1`).get() as {
        state: string;
      };
      stateCheckDb.close();
      expect(row.state).toBe('clean');

      // Test domain relocation: premature relocation while old DB still exists MUST be rejected!
      const relocatedDir = makeTempDir('tekon-reloc-');
      const relocatedDbPath = join(relocatedDir, 'tekon.sqlite');
      expect(() => relocateDbSnapshotLockDomain(dbPath, relocatedDbPath)).toThrow(
        /LOCK_DOMAIN_OLD_DB_STILL_EXISTS/,
      );

      // Physically move DB files (sqlite + any -wal/-shm), then relocate lock domain
      renameSync(dbPath, relocatedDbPath);
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(`${dbPath}${suffix}`)) {
          renameSync(`${dbPath}${suffix}`, `${relocatedDbPath}${suffix}`);
        }
      }
      const newInfo = relocateDbSnapshotLockDomain(dbPath, relocatedDbPath);
      expect(newInfo.newCanonicalDbPath).toContain('tekon.sqlite');
      // Idempotent replay succeeds
      expect(relocateDbSnapshotLockDomain(dbPath, relocatedDbPath).newDomainId).toBe(newInfo.newDomainId);
      // Old domain snapshot is now fenced!
      await expect(withConsistentSqlitePrivateSnapshot(dbPath, () => 'nope')).rejects.toThrow(
        /SNAPSHOT_LOCK_DOMAIN_RELOCATED/,
      );

      // Direct snapshot lock on new domain works cleanly
      const lockResult = withDbSnapshotLock(relocatedDbPath, () => 'locked-ok');
      expect(lockResult).toBe('locked-ok');
    });
  });

  describe('Project Schema v13 triggers, v12->v13 migration & writer protocol', () => {
    it('blocks legacy raw writers via universal v13 writer-protocol triggers and enforces forward-version guard', () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'tekon.sqlite');
      const db = openTekonDatabase(dbPath);
      migrateDatabase(db);
      const wsDbId = getProjectWorkspaceDbId(db);
      expect(wsDbId).toBeTruthy();
      db.close();

      // Legacy raw better-sqlite3 writer (no writer protocol registered) must be blocked!
      const rawDb = new Database(dbPath);
      expect(() =>
        rawDb
          .prepare(
            `INSERT INTO workspaces (id, root, created_at) VALUES ('ws-legacy', '/tmp/l', '2026-12-31T00:00:00.000Z')`,
          )
          .run(),
      ).toThrow(/tekon_project_writer_protocol_version|PROJECT_SCHEMA_V14_WRITER_REQUIRED/);
      rawDb.close();

      // Forward-version downgrade guard (simulate v15 database)
      const db2 = openTekonDatabase(dbPath);
      db2.prepare(`INSERT INTO schema_migrations (version, applied_at) VALUES (15, '2026-12-31T00:00:00.000Z')`).run();
      expect(() => migrateDatabase(db2)).toThrow(/SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN/);
      db2.close();
    });

    it('enforces run_budget_events adjustment dimension matrix, NUL/duplicate-key/safe-int & reservation guards', () => {
      const dir = makeTempDir();
      const db = openTekonDatabase(join(dir, 'tekon.sqlite'));
      migrateDatabase(db);
      expect(PROJECT_SCHEMA_VERSION).toBe(14);

      db.exec(`
        INSERT INTO projects (id, name, repo_path, created_at) VALUES ('p1', 'P1', '/tmp/p1', '2026-12-31T00:00:00.000Z');
        INSERT INTO demands (id, title, body, created_at) VALUES ('d1', 'D1', 'body', '2026-12-31T00:00:00.000Z');
        INSERT INTO workflow_instances (id, project_id, demand_id, status, created_at, updated_at) VALUES ('r1', 'p1', 'd1', 'running', '2026-12-31T00:00:00.000Z', '2026-12-31T00:00:00.000Z');
      `);

      const insertAdj = db.prepare(`
        INSERT INTO run_budget_events (
          idempotency_key, run_id, source, attempt_units, reassignment_units,
          tokens, cost_usd, cost_known, tokens_known,
          resolved_unknown_tokens, resolved_unknown_cost, reservation_id,
          identity_json, created_at
        ) VALUES (?, 'r1', 'worker_usage_adjustment', ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, '2026-12-31T00:00:00.000Z')
      `);

      const validId = (jobId: string, attempt = 1, extra: Record<string, unknown> = {}) =>
        JSON.stringify({
          workerJobId: jobId,
          workerAttempt: attempt,
          invocationId: 'inv1',
          baseIdempotencyKey: `worker_job:${jobId}:${attempt}:inv1`,
          reservationId: null,
          ...extra,
        });

      // Valid :tokens adjustment
      expect(() =>
        insertAdj.run(
          'worker_usage_adj:j1:1:inv1:tokens',
          0,
          0,
          100,
          0,
          1,
          0,
          null,
          validId('j1', 1),
        ),
      ).not.toThrow();

      // Valid :cost adjustment
      expect(() =>
        insertAdj.run(
          'worker_usage_adj:j1:1:inv1:cost',
          0,
          0,
          0,
          0.005,
          0,
          1,
          null,
          validId('j1', 1),
        ),
      ).not.toThrow();

      // Invalid: :tokens with (1,1) instead of (1,0)
      expect(() =>
        insertAdj.run(
          'worker_usage_adj:j2:1:inv1:tokens',
          0,
          0,
          100,
          0,
          1,
          1,
          null,
          validId('j2', 1),
        ),
      ).toThrow(/INVALID_WORKER_USAGE_ADJUSTMENT_DIMENSION/);

      // Invalid: :cost with (1,0) instead of (0,1)
      expect(() =>
        insertAdj.run(
          'worker_usage_adj:j2:1:inv1:cost',
          0,
          0,
          0,
          0.001,
          1,
          0,
          null,
          validId('j2', 1),
        ),
      ).toThrow(/INVALID_WORKER_USAGE_ADJUSTMENT_DIMENSION/);

      // Invalid: both (0,0)
      expect(() =>
        insertAdj.run(
          'worker_usage_adj:j3:1:inv1:tokens',
          0,
          0,
          0,
          0,
          0,
          0,
          null,
          validId('j3', 1),
        ),
      ).toThrow(/INVALID_WORKER_USAGE_ADJUSTMENT_DIMENSION/);

      // Invalid: NUL byte smuggling after valid JSON
      expect(() =>
        insertAdj.run(
          'worker_usage_adj:j4:1:inv1:tokens',
          0,
          0,
          10,
          0,
          1,
          0,
          null,
          `${validId('j4', 1)}\u0000{"reservationId":"evil"}`,
        ),
      ).toThrow(/INVALID_WORKER_USAGE_ADJUSTMENT_DIMENSION/);

      // Invalid: duplicate top-level JSON key
      expect(() =>
        insertAdj.run(
          'worker_usage_adj:j5:1:inv1:tokens',
          0,
          0,
          10,
          0,
          1,
          0,
          null,
          '{"workerJobId":"j5","workerJobId":"j5","workerAttempt":1,"invocationId":"inv1","baseIdempotencyKey":"worker_job:j5:1:inv1","reservationId":null}',
        ),
      ).toThrow(/INVALID_WORKER_USAGE_ADJUSTMENT_DIMENSION/);

      // Invalid: non-null reservationId inside identity_json
      expect(() =>
        insertAdj.run(
          'worker_usage_adj:j6:1:inv1:tokens',
          0,
          0,
          10,
          0,
          1,
          0,
          null,
          validId('j6', 1, { reservationId: 'res_evil' }),
        ),
      ).toThrow(/INVALID_WORKER_USAGE_ADJUSTMENT_DIMENSION/);

      // Invalid: unsafe integer workerAttempt > MAX_SAFE_INTEGER
      expect(() =>
        insertAdj.run(
          'worker_usage_adj:j7:9007199254740992:inv1:tokens',
          0,
          0,
          10,
          0,
          1,
          0,
          null,
          '{"workerJobId":"j7","workerAttempt":9007199254740992,"invocationId":"inv1","baseIdempotencyKey":"worker_job:j7:9007199254740992:inv1","reservationId":null}',
        ),
      ).toThrow(/INVALID_WORKER_USAGE_ADJUSTMENT_DIMENSION/);

      // Invalid: UPDATE mutating an existing adjustment into an invalid dimension
      expect(() =>
        db
          .prepare(
            `UPDATE run_budget_events SET resolved_unknown_cost = 1 WHERE idempotency_key = 'worker_usage_adj:j1:1:inv1:tokens'`,
          )
          .run(),
      ).toThrow(/INVALID_WORKER_USAGE_ADJUSTMENT_DIMENSION/);

      // Invalid run_budget_reservations negative units
      expect(() =>
        db
          .prepare(
            `INSERT INTO run_budget_reservations (
              id, run_id, kind, attempt_units, reassignment_units, fanout_slots,
              reserved_tokens, reserved_cost_usd, created_at
            ) VALUES ('res-bad', 'r1', 'worker_job', -1, 0, 1, 0, 0, '2026-12-31T00:00:00.000Z')`,
          )
          .run(),
      ).toThrow(/BUDGET_RESERVATION_CORRUPT/);

      // Invalid worker_job reservation with wrong unit shape (fanout_slots = 0)
      expect(() =>
        db
          .prepare(
            `INSERT INTO run_budget_reservations (
              id, run_id, kind, attempt_units, reassignment_units, fanout_slots,
              reserved_tokens, reserved_cost_usd, created_at
            ) VALUES ('res-bad-shape', 'r1', 'worker_job', 1, 0, 0, 0, 0, '2026-12-31T00:00:00.000Z')`,
          )
          .run(),
      ).toThrow(/BUDGET_RESERVATION_CORRUPT/);

      db.close();
    });
  });

  describe('Hub Schema v6 migration, collision quarantine & triggers', () => {
    it('enforces quarantined key immutability (UPDATE/DELETE/INSERT OR REPLACE blocked; INSERT OR IGNORE returns 0) and blocks NULL keys', () => {
      const dir = makeTempDir();
      const hubPath = join(dir, 'hub.sqlite');
      const hubDb = openHubDatabase({ dbPath: hubPath });
      expect(HUB_SCHEMA_VERSION).toBe(8);

      // NULL idempotency_key insert blocked by trg_outbox_no_null_key_insert
      expect(() =>
        hubDb
          .prepare(
            `INSERT INTO hub_worker_budget_outbox (
              idempotency_key, project_id, run_id, job_id, attempt, source,
              attempt_units, reassignment_units, created_at, updated_at
            ) VALUES (NULL, 'p1', 'r1', 'j1', 1, 'worker_job', 1, 0, '2026-12-31T00:00:00.000Z', '2026-12-31T00:00:00.000Z')`,
          )
          .run(),
      ).toThrow(/OUTBOX_NULL_IDEMPOTENCY_KEY_FORBIDDEN|NOT NULL/);

      // Insert an outbox row and then seal its key in hub_worker_outbox_quarantined_keys
      hubDb
        .prepare(
          `INSERT INTO hub_worker_budget_outbox (
            idempotency_key, project_id, run_id, job_id, attempt, source,
            attempt_units, reassignment_units, created_at, updated_at
          ) VALUES ('worker_job:j1:1:inv1', 'p1', 'r1', 'j1', 1, 'worker_job', 1, 0, '2026-12-31T00:00:00.000Z', '2026-12-31T00:00:00.000Z')`,
        )
        .run();

      hubDb
        .prepare(
          `INSERT INTO hub_worker_outbox_quarantined_keys (
            idempotency_key, conflict_key, detected_at
          ) VALUES ('worker_job:j1:1:inv1', 'conflict:1', '2026-12-31T00:00:00.000Z')`,
        )
        .run();

      // Outbox row with quarantined key: UPDATE, DELETE, INSERT OR REPLACE blocked; INSERT OR IGNORE returns 0
      expect(() =>
        hubDb
          .prepare(
            `UPDATE hub_worker_budget_outbox SET last_error = 'x' WHERE idempotency_key = 'worker_job:j1:1:inv1'`,
          )
          .run(),
      ).toThrow(/HUB_OUTBOX_QUARANTINED_KEY_READONLY/);

      expect(() =>
        hubDb
          .prepare(
            `DELETE FROM hub_worker_budget_outbox WHERE idempotency_key = 'worker_job:j1:1:inv1'`,
          )
          .run(),
      ).toThrow(/HUB_OUTBOX_QUARANTINED_KEY_READONLY/);

      expect(() =>
        hubDb
          .prepare(
            `INSERT OR REPLACE INTO hub_worker_budget_outbox (
              idempotency_key, project_id, run_id, job_id, attempt, source,
              attempt_units, reassignment_units, created_at, updated_at
            ) VALUES ('worker_job:j1:1:inv1', 'p1', 'r1', 'j1', 1, 'worker_job', 1, 0, '2026-12-31T00:00:00.000Z', '2026-12-31T00:00:00.000Z')`,
          )
          .run(),
      ).toThrow(/HUB_OUTBOX_QUARANTINED_KEY_READONLY/);

      const outboxIgnoreRes = hubDb
        .prepare(
          `INSERT OR IGNORE INTO hub_worker_budget_outbox (
            idempotency_key, project_id, run_id, job_id, attempt, source,
            attempt_units, reassignment_units, created_at, updated_at
          ) VALUES ('worker_job:j1:1:inv1', 'p1', 'r1', 'j1', 1, 'worker_job', 1, 0, '2026-12-31T00:00:00.000Z', '2026-12-31T00:00:00.000Z')`,
        )
        .run();
      expect(outboxIgnoreRes.changes).toBe(0);

      // Seal table itself is append-only (UPDATE, DELETE, INSERT OR REPLACE blocked; INSERT OR IGNORE returns 0)
      expect(() =>
        hubDb
          .prepare(
            `UPDATE hub_worker_outbox_quarantined_keys SET conflict_key = 'other' WHERE idempotency_key = 'worker_job:j1:1:inv1'`,
          )
          .run(),
      ).toThrow(/HUB_QUARANTINED_KEYS_APPEND_ONLY/);

      expect(() =>
        hubDb
          .prepare(
            `DELETE FROM hub_worker_outbox_quarantined_keys WHERE idempotency_key = 'worker_job:j1:1:inv1'`,
          )
          .run(),
      ).toThrow(/HUB_QUARANTINED_KEYS_APPEND_ONLY/);

      expect(() =>
        hubDb
          .prepare(
            `INSERT OR REPLACE INTO hub_worker_outbox_quarantined_keys (
              idempotency_key, conflict_key, detected_at
            ) VALUES ('worker_job:j1:1:inv1', 'replaced', '2026-12-31T00:00:00.000Z')`,
          )
          .run(),
      ).toThrow(/HUB_QUARANTINED_KEYS_APPEND_ONLY/);

      const ignoreRes = hubDb
        .prepare(
          `INSERT OR IGNORE INTO hub_worker_outbox_quarantined_keys (
            idempotency_key, conflict_key, detected_at
          ) VALUES ('worker_job:j1:1:inv1', 'ignored', '2026-12-31T00:00:00.000Z')`,
        )
        .run();
      expect(ignoreRes.changes).toBe(0);

      // Legacy raw writer blocked by universal v6 writer-protocol triggers
      hubDb.close();
      const rawHub = new Database(hubPath);
      expect(() =>
        rawHub
          .prepare(
            `INSERT INTO hub_audit_events (id, stream_id, type, payload, hash, created_at) VALUES ('a1', 'hub', 'test', '{}', 'h1', '2026-12-31T00:00:00.000Z')`,
          )
          .run(),
      ).toThrow(/tekon_hub_writer_protocol_version|HUB_SCHEMA_V8_WRITER_REQUIRED/);
      rawHub.close();
    });

    it('detects all cross-target collision invariants including NULL key, foreign project/run, quarantined seal & same-attempt A/B swap', () => {
      const dir = makeTempDir();
      const hubDb = openHubDatabase({ dbPath: join(dir, 'hub.sqlite') });
      try {
        hubDb
          .prepare(
            `INSERT INTO hub_worker_jobs (
              id, project_id, run_id, node_id, job_kind, payload_json, attempt, created_at, updated_at
            ) VALUES ('j1', 'p1', 'r1', 'n1', 'external_handoff', '{}', 1, '2026-12-31T00:00:00.000Z', '2026-12-31T00:00:00.000Z')`,
          )
          .run();

        const keys = buildCanonicalExecAttemptKeys('j1', 1);
        expect(keys.execKey).toBe('worker_job:j1:1:inv1');
        expect(keys.execResId).toBe('wres:j1:a1:inv1');

        // Matching canonical row -> not a collision
        expect(
          isCrossTargetCollisionRow(hubDb, {
            idempotency_key: keys.execKey,
            project_id: 'p1',
            run_id: 'r1',
            job_id: 'j1',
            attempt: 1,
            reservation_id: keys.execResId,
          }),
        ).toBe(false);

        // (0) NULL key -> collision
        expect(
          isCrossTargetCollisionRow(hubDb, {
            idempotency_key: null,
            project_id: 'p1',
            run_id: 'r1',
            job_id: 'j1',
            attempt: 1,
            reservation_id: keys.execResId,
          }),
        ).toBe(true);

        // (6) Foreign project_id -> collision
        expect(
          isCrossTargetCollisionRow(hubDb, {
            idempotency_key: keys.execKey,
            project_id: 'p_other',
            run_id: 'r1',
            job_id: 'j1',
            attempt: 1,
            reservation_id: keys.execResId,
          }),
        ).toBe(true);

        // (4) Same-attempt A/B swap (orphan_release key encodes wres:j1:a1:inv1 vs reservation_id wreassign:j1:a2:swap)
        expect(
          isCrossTargetCollisionRow(hubDb, {
            idempotency_key: 'orphan_release:wreassign:j1:a2:swapA',
            project_id: 'p1',
            run_id: 'r1',
            job_id: 'j1',
            attempt: 2,
            reservation_id: 'wreassign:j1:a2:swapB',
          }),
        ).toBe(true);

        // (1) Quarantined key -> collision
        hubDb
          .prepare(
            `INSERT INTO hub_worker_outbox_quarantined_keys (idempotency_key, conflict_key, detected_at)
             VALUES (?, 'conflict:1', '2026-12-31T00:00:00.000Z')`,
          )
          .run(keys.execKey);
        expect(
          isCrossTargetCollisionRow(hubDb, {
            idempotency_key: keys.execKey,
            project_id: 'p1',
            run_id: 'r1',
            job_id: 'j1',
            attempt: 1,
            reservation_id: keys.execResId,
          }),
        ).toBe(true);
      } finally {
        hubDb.close();
      }
    });

    it('creates all v6 tables cleanly and enforces forward-version downgrade guard', () => {
      const dir = makeTempDir();
      const hubPath = join(dir, 'hub.sqlite');
      const hubDb = openHubDatabase({ dbPath: hubPath });

      const tables = hubDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r: { name: string }) => r.name);
      expect(tables).toEqual(
        expect.arrayContaining([
          'hub_meta',
          'hub_worker_job_attempts',
          'hub_worker_pending_classification_accounting',
          'hub_worker_outbox_quarantined_keys',
          'hub_worker_outbox_notification_blocks',
        ]),
      );

      // Forward-version guard (v9)
      hubDb
        .prepare(
          `INSERT INTO hub_schema_migrations (version, applied_at) VALUES (9, '2026-12-31T00:00:00.000Z')`,
        )
        .run();
      expect(() => migrateHubDatabase(hubDb)).toThrow(/SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN/);
      hubDb.close();
    });
  });
});
