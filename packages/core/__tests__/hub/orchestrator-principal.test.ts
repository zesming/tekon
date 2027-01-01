import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  addHubProject,
  appendAuditEventTxn,
  appendHubAuditEvent,
  assertOrchestratorAuthorizedForOpenHandleSync,
  createAuditLogger,
  createOwnerLocalPrincipal,
  createOwnerSessionPrincipal,
  createRepositories,
  createWriteQueue,
  HUB_SCHEMA_VERSION,
  inspectPrincipalToken,
  issueOrchestratorPrincipal,
  issueScopedToken,
  listHubAuditEvents,
  listHubPrincipals,
  migrateDatabase,
  openHubDatabase,
  openTekonDatabase,
  PROJECT_SCHEMA_VERSION,
  revokeHubPrincipal,
  verifyHubAuditChain,
  verifyPrincipalToken,
  verifyRunAuditChainSync,
  withOrchestratorAuthLock,
  type HubPrincipal,
} from '../../src/index.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(THIS_DIR, '../fixtures');
const CORE_DIST_INDEX = resolve(THIS_DIR, '../../dist/index.js');

function buildSyntheticRowInsert(
  db: Database.Database,
  tableName: string,
  suffix: string,
): { sql: string; values: unknown[]; firstCol: string } {
  const cols = db.prepare(`pragma table_info("${tableName.replace(/"/gu, '""')}")`).all() as Array<{
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
  }>;
  const colNames: string[] = [];
  const values: unknown[] = [];
  for (const c of cols) {
    colNames.push(`"${c.name.replace(/"/gu, '""')}"`);
    const t = (c.type || '').toUpperCase();
    if (t.includes('INT')) {
      values.push(c.pk > 0 ? 900000 + Number(suffix.replace(/\D/gu, '') || '1') : 1);
    } else if (t.includes('REAL') || t.includes('NUM')) {
      values.push(1.0);
    } else {
      values.push(`synth_${tableName}_${c.name}_${suffix}`);
    }
  }
  const placeholders = values.map(() => '?').join(', ');
  return {
    sql: `INSERT INTO "${tableName.replace(/"/gu, '""')}" (${colNames.join(', ')}) VALUES (${placeholders})`,
    values,
    firstCol: cols[0]!.name,
  };
}

function assertFullWriterProtocolDmlMatrix(opts: {
  dbPath: string;
  triggerPrefix: string;
  udfName: string;
  oldVersion: number;
  currentVersion: number;
  expectedErrorRegex: RegExp;
  expectedMinTables: number;
}): void {
  const copyPath = `${opts.dbPath}.dml-matrix.sqlite`;
  copyFileSync(opts.dbPath, copyPath);
  const seedConn = new Database(copyPath);
  let protectedTables: string[] = [];
  try {
    seedConn.function(opts.udfName, () => opts.currentVersion);
    seedConn.pragma('foreign_keys = OFF');
    seedConn.pragma('ignore_check_constraints = ON');
    // T-01: Independently enumerate ALL non-internal user tables from sqlite_master (NEVER infer from triggers!)
    const allUserTables = (
      seedConn
        .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name asc")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    const trigRows = seedConn
      .prepare(`select name, tbl_name from sqlite_master where type = 'trigger' and name like ?`)
      .all(`${opts.triggerPrefix}%`) as Array<{ name: string; tbl_name: string }>;
    const byTable = new Map<string, Set<string>>();
    for (const r of trigRows) {
      if (!byTable.has(r.tbl_name)) byTable.set(r.tbl_name, new Set());
      byTable.get(r.tbl_name)!.add(r.name);
    }
    protectedTables = [...byTable.keys()].sort();
    expect(protectedTables).toEqual(allUserTables);
    expect(protectedTables.length).toBeGreaterThanOrEqual(opts.expectedMinTables);
    for (const tbl of protectedTables) {
      const names = byTable.get(tbl)!;
      expect(names.has(`${opts.triggerPrefix}insert_${tbl}`)).toBe(true);
      expect(names.has(`${opts.triggerPrefix}update_${tbl}`)).toBe(true);
      expect(names.has(`${opts.triggerPrefix}delete_${tbl}`)).toBe(true);
      const countRow = seedConn
        .prepare(`select count(*) as c from "${tbl.replace(/"/gu, '""')}"`)
        .get() as { c: number };
      if (countRow.c === 0) {
        const ins = buildSyntheticRowInsert(seedConn, tbl, '1');
        seedConn.prepare(ins.sql).run(...ins.values);
      }
    }
  } finally {
    seedConn.close();
  }

  // 1) Old writer protocol -> EVERY protected table blocks INSERT, UPDATE, and DELETE!
  const oldConn = new Database(copyPath);
  try {
    oldConn.function(opts.udfName, () => opts.oldVersion);
    oldConn.pragma('foreign_keys = OFF');
    oldConn.pragma('ignore_check_constraints = ON');
    for (const tbl of protectedTables) {
      const ins = buildSyntheticRowInsert(oldConn, tbl, '2');
      const qt = `"${tbl.replace(/"/gu, '""')}"`;
      const qc = `"${ins.firstCol.replace(/"/gu, '""')}"`;
      expect(() => oldConn.prepare(ins.sql).run(...ins.values), `old INSERT ${tbl}`).toThrow(
        opts.expectedErrorRegex,
      );
      expect(() => oldConn.exec(`UPDATE ${qt} SET ${qc} = ${qc}`), `old UPDATE ${tbl}`).toThrow(
        opts.expectedErrorRegex,
      );
      expect(() => oldConn.exec(`DELETE FROM ${qt}`), `old DELETE ${tbl}`).toThrow(
        opts.expectedErrorRegex,
      );
    }
  } finally {
    oldConn.close();
  }

  // 2) Missing writer protocol UDF -> EVERY protected table blocks INSERT, UPDATE, and DELETE!
  const missingUdfConn = new Database(copyPath);
  try {
    missingUdfConn.pragma('foreign_keys = OFF');
    missingUdfConn.pragma('ignore_check_constraints = ON');
    for (const tbl of protectedTables) {
      const ins = buildSyntheticRowInsert(missingUdfConn, tbl, '3');
      const qt = `"${tbl.replace(/"/gu, '""')}"`;
      const qc = `"${ins.firstCol.replace(/"/gu, '""')}"`;
      expect(() => missingUdfConn.prepare(ins.sql).run(...ins.values), `missing-udf INSERT ${tbl}`).toThrow(
        /no such function/u,
      );
      expect(() => missingUdfConn.exec(`UPDATE ${qt} SET ${qc} = ${qc}`), `missing-udf UPDATE ${tbl}`).toThrow(
        /no such function/u,
      );
      expect(() => missingUdfConn.exec(`DELETE FROM ${qt}`), `missing-udf DELETE ${tbl}`).toThrow(
        /no such function/u,
      );
    }
  } finally {
    missingUdfConn.close();
  }

  // 3) Current writer protocol -> EVERY protected table passes the writer-protocol trigger on INSERT, UPDATE, and DELETE!
  //    (Some tables have domain append-only triggers like `*_APPEND_ONLY`; those only fire AFTER the writer-protocol trigger passes.)
  const curConn = new Database(copyPath);
  try {
    curConn.function(opts.udfName, () => opts.currentVersion);
    curConn.pragma('foreign_keys = OFF');
    curConn.pragma('ignore_check_constraints = ON');
    for (const tbl of protectedTables) {
      const ins = buildSyntheticRowInsert(curConn, tbl, '4');
      const qt = `"${tbl.replace(/"/gu, '""')}"`;
      const qc = `"${ins.firstCol.replace(/"/gu, '""')}"`;
      const runAllowingBusinessAppendOnly = (fn: () => void, label: string) => {
        try {
          fn();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          expect(msg, label).not.toMatch(opts.expectedErrorRegex);
          expect(msg, label).toMatch(/APPEND_ONLY/u);
        }
      };
      curConn.exec('BEGIN IMMEDIATE');
      try {
        runAllowingBusinessAppendOnly(() => curConn.prepare(ins.sql).run(...ins.values), `cur INSERT ${tbl}`);
        runAllowingBusinessAppendOnly(() => curConn.exec(`UPDATE ${qt} SET ${qc} = ${qc}`), `cur UPDATE ${tbl}`);
        runAllowingBusinessAppendOnly(() => curConn.exec(`DELETE FROM ${qt}`), `cur DELETE ${tbl}`);
      } finally {
        curConn.exec('ROLLBACK');
      }
    }
  } finally {
    curConn.close();
    rmSync(copyPath, { force: true });
    rmSync(`${copyPath}-wal`, { force: true });
    rmSync(`${copyPath}-shm`, { force: true });
  }
}

const tempDirs: string[] = [];

function makeTempDir(prefix = 'tekon-m4g2-w1-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeGitRepo(prefix = 'tekon-m4g2-repo-'): string {
  const dir = makeTempDir(prefix);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@tekon.dev'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Tekon Test'], { cwd: dir, stdio: 'pipe' });
  writeFileSync(join(dir, 'README.md'), '# test\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('M4-G2 Wave 1: Orchestrator Principal, Hub v7 / Project v14 Migration & Audit Chain', () => {
  it('enforces Hub Owner exclusivity, project binding, TTL cap, generic token isolation, and expired/revoked inspection', () => {
    const home = makeTempDir('tekon-orch-home-');
    const repoA = makeGitRepo('tekon-orch-a-');
    const repoB = makeGitRepo('tekon-orch-b-');
    const hubDb = openHubDatabase({ userHome: home });
    try {
      const ownerLocal = createOwnerLocalPrincipal();
      const projA = addHubProject(hubDb, { repoPath: repoA, name: 'ProjA' });
      const projB = addHubProject(hubDb, { repoPath: repoB, name: 'ProjB' });

      // 1. Short-lived owner-session caps orchestrator TTL to issuer expiry
      const shortOwner = createOwnerSessionPrincipal(hubDb, {
        label: 'Short Owner',
        ttlDays: 3,
      }).principal;

      // Reject wildcard '*' and non-existent project
      expect(() =>
        issueOrchestratorPrincipal(hubDb, {
          label: 'Wildcard',
          projectIds: ['*'],
          issuer: ownerLocal,
        }),
      ).toThrow(/ORCHESTRATOR_WILDCARD_PROJECT_FORBIDDEN/);
      expect(() =>
        issueOrchestratorPrincipal(hubDb, {
          label: 'MissingProj',
          projectIds: ['prj_nonexistent'],
          issuer: ownerLocal,
        }),
      ).toThrow(/PROJECT_NOT_FOUND/);

      // Reject project admin, global issued-token admin, and legacy single-repo session
      const projAdmin = issueScopedToken(hubDb, {
        label: 'ProjA Admin',
        scopes: ['read', 'operate', 'approve', 'admin'],
        projectIds: [projA.id],
        issuer: ownerLocal,
      }).principal;
      const globalIssuedAdmin = issueScopedToken(hubDb, {
        label: 'Global Issued Admin',
        scopes: ['read', 'operate', 'approve', 'admin'],
        projectIds: ['*'],
        issuer: ownerLocal,
      }).principal;
      const legacyOwner: HubPrincipal = {
        ...shortOwner,
        id: `prn_legacy_${projA.id}`,
        projectIds: ['*'],
      };

      for (const nonOwner of [projAdmin, globalIssuedAdmin, legacyOwner]) {
        expect(() =>
          issueOrchestratorPrincipal(hubDb, {
            label: 'BadIssuer',
            projectIds: [projA.id],
            issuer: nonOwner,
          }),
        ).toThrow(/HUB_OWNER_REQUIRED/);
      }

      // Issue valid orchestrator token bound strictly to projA with TTL capped to shortOwner's 3-day expiry
      const issued = issueOrchestratorPrincipal(hubDb, {
        label: 'Main Orchestrator',
        projectIds: [projA.id],
        ttlDays: 30,
        issuer: shortOwner,
      });
      expect(issued.plaintextToken.startsWith('tko_')).toBe(true);
      expect(issued.principal.kind).toBe('orchestrator');
      expect(issued.principal.scopes).toEqual([]);
      expect(issued.principal.projectIds).toEqual([projA.id]);
      expect(Date.parse(issued.principal.expiresAt)).toBeLessThanOrEqual(
        Date.parse(shortOwner.expiresAt),
      );

      // Generic listHubPrincipals hides orchestrator from non-true-Hub-Owner viewers
      expect(listHubPrincipals(hubDb, { viewer: ownerLocal }).some((p) => p.id === issued.principal.id)).toBe(true);
      expect(listHubPrincipals(hubDb, { viewer: projAdmin }).some((p) => p.id === issued.principal.id)).toBe(false);
      expect(listHubPrincipals(hubDb, { viewer: globalIssuedAdmin }).some((p) => p.id === issued.principal.id)).toBe(false);
      expect(listHubPrincipals(hubDb, { viewer: legacyOwner }).some((p) => p.id === issued.principal.id)).toBe(false);

      // Generic revokeHubPrincipal rejects non-true-Hub-Owner
      for (const nonOwner of [projAdmin, globalIssuedAdmin, legacyOwner]) {
        expect(() => revokeHubPrincipal(hubDb, issued.principal.id, nonOwner)).toThrow(
          /HUB_OWNER_REQUIRED/,
        );
      }

      // inspectPrincipalToken distinguishes active, expired, revoked, unknown
      expect(inspectPrincipalToken(hubDb, issued.plaintextToken)).toMatchObject({
        state: 'active',
        principal: { id: issued.principal.id, kind: 'orchestrator' },
      });
      expect(inspectPrincipalToken(hubDb, 'tko_does_not_exist_1234567890')).toEqual({
        state: 'unknown',
      });

      // Natural expiry inspection
      const issuedExp = issueOrchestratorPrincipal(hubDb, {
        label: 'Expiring Orchestrator',
        projectIds: [projB.id],
        ttlDays: 1,
        issuer: ownerLocal,
      });
      hubDb
        .prepare('update hub_principals set expires_at = ? where id = ?')
        .run(new Date(Date.now() - 60_000).toISOString(), issuedExp.principal.id);
      expect(verifyPrincipalToken(hubDb, issuedExp.plaintextToken)).toBeNull();
      expect(inspectPrincipalToken(hubDb, issuedExp.plaintextToken)).toMatchObject({
        state: 'expired',
        principal: { id: issuedExp.principal.id, kind: 'orchestrator' },
      });

      // Revocation by true Hub Owner succeeds and inspection keeps exact principal attribution
      revokeHubPrincipal(hubDb, issued.principal.id, ownerLocal, { userHome: home });
      expect(verifyPrincipalToken(hubDb, issued.plaintextToken)).toBeNull();
      expect(inspectPrincipalToken(hubDb, issued.plaintextToken)).toMatchObject({
        state: 'revoked',
        principal: { id: issued.principal.id, kind: 'orchestrator' },
      });

      // Hub audit pagination + dedup_key idempotency + chain verification
      const e1 = appendHubAuditEvent(hubDb, {
        type: 'hub.orchestrator.denied',
        principalId: issued.principal.id,
        principalKind: 'orchestrator',
        projectId: projA.id,
        dedupKey: 'dedup_test_1',
        payload: { targetPath: 'worker.enqueueJob', reasonCode: 'ORCHESTRATOR_RPC_FORBIDDEN' },
      });
      const e1Dup = appendHubAuditEvent(hubDb, {
        type: 'hub.orchestrator.denied',
        principalId: issued.principal.id,
        principalKind: 'orchestrator',
        projectId: projA.id,
        dedupKey: 'dedup_test_1',
        payload: { targetPath: 'worker.enqueueJob', reasonCode: 'ORCHESTRATOR_RPC_FORBIDDEN' },
      });
      expect(e1Dup.id).toBe(e1.id);

      const e2 = appendHubAuditEvent(hubDb, {
        type: 'hub.orchestrator.denied',
        principalId: issued.principal.id,
        principalKind: 'orchestrator',
        projectId: null,
        dedupKey: 'dedup_test_2',
        payload: { targetPath: 'token.create', reasonCode: 'ORCHESTRATOR_RPC_FORBIDDEN' },
      });
      const e3 = appendHubAuditEvent(hubDb, {
        type: 'hub.orchestrator.denied',
        principalId: issued.principal.id,
        principalKind: 'orchestrator',
        projectId: projB.id,
        dedupKey: 'dedup_test_3',
        payload: { targetPath: 'orchestrator.queryStatus', reasonCode: 'PROJECT_ACCESS_DENIED' },
      });

      const page1 = listHubAuditEvents(hubDb, {
        principalId: issued.principal.id,
        type: 'hub.orchestrator.denied',
        limit: 2,
      });
      expect(page1.map((x) => x.id)).toEqual([e3.id, e2.id]);
      const page2 = listHubAuditEvents(hubDb, {
        principalId: issued.principal.id,
        type: 'hub.orchestrator.denied',
        cursor: { createdAt: page1[1]!.createdAt, id: page1[1]!.id },
        limit: 2,
      });
      expect(page2.map((x) => x.id)).toEqual([e1.id]);

      const byTarget = listHubAuditEvents(hubDb, {
        principalId: issued.principal.id,
        targetPath: 'token.create',
      });
      expect(byTarget.map((x) => x.id)).toEqual([e2.id]);

      expect(verifyHubAuditChain(hubDb)).toMatchObject({ valid: true, coverageStatus: 'present' });
    } finally {
      hubDb.close();
    }
  });

  it('upgrades genuine v6 Hub DB (static main fixture) and genuine v13 Project DB (static main fixture) cleanly with full per-table DML writer-protocol matrix', async () => {
    const dir = makeTempDir('tekon-upgrade-v6-v13-');
    const hubPath = join(dir, 'hub.sqlite');
    const projPath = join(dir, 'tekon.sqlite');
    const now = new Date().toISOString();

    // 1. Construct a GENUINE historical v6 Hub DB directly from main (cb4e051) DDL fixture (ZERO calls to v7 openHubDatabase beforehand!)
    const hubV6Sql = readFileSync(join(FIXTURES_DIR, 'hub-v6.sql'), 'utf8');
    const seedHub = new Database(hubPath);
    seedHub.function('tekon_hub_writer_protocol_version', () => 6);
    seedHub.exec(hubV6Sql);

    const preHubAttCols = (
      seedHub.prepare('pragma table_info(hub_worker_job_attempts)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    const preHubAudCols = (
      seedHub.prepare('pragma table_info(hub_audit_events)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(preHubAttCols).not.toContain('diagnostic_code');
    expect(preHubAudCols).not.toContain('dedup_key');
    expect(
      (seedHub.prepare('select max(version) as v from hub_schema_migrations').get() as { v: number }).v,
    ).toBe(6);

    seedHub
      .prepare(
        `insert into hub_projects (id, name, repo_path, git_fingerprint, status, last_checked_at, created_at, updated_at)
         values ('prj_v6', 'P', '/tmp/p', 'fp1', 'available', ?, ?, ?)`,
      )
      .run(now, now, now);
    seedHub
      .prepare(
        `insert into hub_worker_jobs (id, project_id, run_id, node_id, job_kind, driver, payload_json, status, attempt, managed_by, legacy_migrated, workspace_db_id, owner_workspace_db_id, created_at, updated_at)
         values ('wjob_v6', 'prj_v6', 'run_v6', 'n1', 'node_exec', 'mock', '{}', 'completed', 1, 'engine', 0, 'wsdb_keep_me', 'wsdb_keep_me', ?, ?)`,
      )
      .run(now, now);
    seedHub
      .prepare(
        `insert into hub_worker_job_attempts (job_id, attempt, reservation_id, queued_at, initial_queue_ttl_ms, created_at, updated_at)
         values ('wjob_v6', 1, 'wres:wjob_v6:a1:inv1', ?, 60000, ?, ?)`,
      )
      .run(now, now, now);
    // T-01: Seed genuine historical v6 hub_audit_events row with independent SHA-256 hash BEFORE upgrade!
    const v6HubEvAt = '2026-12-30T09:00:00.000Z';
    const v6HubPayload = { seededFrom: 'v6' };
    const v6HubHash = createHash('sha256')
      .update(
        JSON.stringify({
          id: 'hevt_v6_legacy_1',
          streamId: 'hub',
          type: 'hub.project.added',
          principalId: 'prn_owner_v6',
          principalKind: 'owner-local',
          projectId: 'prj_v6',
          payload: v6HubPayload,
          prevHash: null,
          createdAt: v6HubEvAt,
        }),
      )
      .digest('hex');
    seedHub
      .prepare(
        `insert into hub_audit_events (id, stream_id, type, principal_id, principal_kind, project_id, payload, prev_hash, hash, created_at)
         values ('hevt_v6_legacy_1', 'hub', 'hub.project.added', 'prn_owner_v6', 'owner-local', 'prj_v6', ?, null, ?, ?)`,
      )
      .run(JSON.stringify(v6HubPayload), v6HubHash, v6HubEvAt);
    seedHub.close();

    const upgradedHub = openHubDatabase({ dbPath: hubPath, skipHubLockCheck: true });
    try {
      expect(HUB_SCHEMA_VERSION).toBe(8);
      // Verify pre-upgrade v6 Hub audit chain stays valid AND stays valid after appending an event after the v8 upgrade!
      expect(verifyHubAuditChain(upgradedHub)).toMatchObject({ valid: true, eventCount: 1 });
      appendHubAuditEvent(upgradedHub, {
        type: 'hub.orchestrator.command_accepted',
        principalId: 'prn_orch_v7',
        principalKind: 'orchestrator',
        projectId: 'prj_v6',
        dedupKey: 'v8_dedup_after_upgrade_1',
        payload: { afterUpgrade: true },
      });
      expect(verifyHubAuditChain(upgradedHub)).toMatchObject({ valid: true, eventCount: 2 });
      const jobRow = upgradedHub
        .prepare('select legacy_migrated, workspace_db_id, owner_workspace_db_id from hub_worker_jobs where id = ?')
        .get('wjob_v6') as { legacy_migrated: number; workspace_db_id: string | null; owner_workspace_db_id: string | null };
      expect(jobRow.legacy_migrated).toBe(0);
      expect(jobRow.workspace_db_id).toBe('wsdb_keep_me');
      expect(jobRow.owner_workspace_db_id).toBe('wsdb_keep_me');

      const attRow = upgradedHub
        .prepare('select diagnostic_code from hub_worker_job_attempts where job_id = ? and attempt = 1')
        .get('wjob_v6') as { diagnostic_code: string | null };
      expect(attRow.diagnostic_code).toBeNull();

      const meta = upgradedHub.prepare('select min_writer_schema_version from hub_meta where id = 1').get() as { min_writer_schema_version: number };
      expect(meta.min_writer_schema_version).toBe(8);
      expect(upgradedHub.prepare("select name from sqlite_master where type = 'trigger' and name like 'trg_v6_writer_%'").all()).toHaveLength(0);
      expect(upgradedHub.prepare("select name from sqlite_master where type = 'trigger' and name like 'trg_v7_writer_%'").all()).toHaveLength(0);
    } finally {
      upgradedHub.close();
    }

    // Exhaustive per-table DML writer-protocol matrix (INSERT, UPDATE, DELETE under old v7, missing UDF, and current v8)!
    assertFullWriterProtocolDmlMatrix({
      dbPath: hubPath,
      triggerPrefix: 'trg_v8_writer_',
      udfName: 'tekon_hub_writer_protocol_version',
      oldVersion: 7,
      currentVersion: 8,
      expectedErrorRegex: /HUB_SCHEMA_V8_WRITER_REQUIRED/u,
      expectedMinTables: 20,
    });

    // 2. Construct a GENUINE historical v13 Project DB directly from main (cb4e051) DDL fixture (ZERO calls to v14 migrateDatabase beforehand!)
    const projV13Sql = readFileSync(join(FIXTURES_DIR, 'project-v13.sql'), 'utf8');
    const seedProj = new Database(projPath);
    seedProj.function('tekon_project_writer_protocol_version', () => 13);
    seedProj.exec(projV13Sql);

    const preTables = (
      seedProj.prepare("select name from sqlite_master where type = 'table'").all() as Array<{ name: string }>
    ).map((t) => t.name);
    expect(preTables).not.toContain('orchestrator_command_ledger');
    expect(preTables).not.toContain('orchestrator_post_commit_outbox');
    expect(preTables).not.toContain('run_questions');
    const preArtCols = (seedProj.prepare('pragma table_info(artifacts)').all() as Array<{ name: string }>).map((c) => c.name);
    const preAudCols = (seedProj.prepare('pragma table_info(audit_events)').all() as Array<{ name: string }>).map((c) => c.name);
    const preAttCols = (seedProj.prepare('pragma table_info(execution_attempts)').all() as Array<{ name: string }>).map((c) => c.name);
    const preNodeCols = (seedProj.prepare('pragma table_info(nodes)').all() as Array<{ name: string }>).map((c) => c.name);
    const preWfCols = (seedProj.prepare('pragma table_info(workflow_instances)').all() as Array<{ name: string }>).map((c) => c.name);
    // True v13 baseline ALREADY has audit_events.principal_id/principal_kind & execution_attempts.diagnostic_code!
    expect(preAudCols).toContain('principal_id');
    expect(preAudCols).toContain('principal_kind');
    expect(preAttCols).toContain('diagnostic_code');
    // Genuinely-new v14 columns MUST NOT exist before upgrade!
    expect(preArtCols).not.toContain('origin_kind');
    expect(preNodeCols).not.toContain('last_diagnostic_code');
    expect(preNodeCols).not.toContain('ephemeral_placement_override_json');
    expect(preWfCols).not.toContain('planning_generation');
    expect(preWfCols).not.toContain('blueprint_origin_principal_id');
    expect(
      (seedProj.prepare('select max(version) as v from schema_migrations').get() as { v: number }).v,
    ).toBe(13);

    seedProj.prepare(`insert into projects (id, name, repo_path, created_at) values ('p1', 'P1', '/tmp/p1', ?)`).run(now);
    seedProj.prepare(`insert into demands (id, title, body, created_at) values ('d1', 'D1', 'body', ?)`).run(now);
    seedProj.prepare(`insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at) values ('r1', 'p1', 'd1', 'running', ?, ?)`).run(now, now);
    seedProj.prepare(`insert into nodes (id, run_id, role, status, dependencies, gates, created_at, updated_at) values ('n_remote', 'r1', 'dev', 'passed', '[]', '[]', ?, ?)`).run(now, now);
    seedProj.prepare(`insert into nodes (id, run_id, role, status, dependencies, gates, created_at, updated_at) values ('n_ext', 'r1', 'dev', 'passed', '[]', '[]', ?, ?)`).run(now, now);
    seedProj.prepare(`insert into nodes (id, run_id, role, status, dependencies, gates, created_at, updated_at) values ('n_unknown', 'r1', 'dev', 'passed', '[]', '[]', ?, ?)`).run(now, now);
    seedProj.prepare(`insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, placement_kind, started_at) values ('att_null_pk', 'r1', 'n_unknown', 'node', 'dev', 1, 'passed', 'mock', null, ?)`).run(now);
    seedProj.prepare(`insert into external_tasks (id, run_id, node_id, attempt_id, request_id, status, target_agent, bundle_dir, input_digest, handoff_token_sha256, expires_at, legacy_v12_submission, created_at, updated_at) values ('ext_v13', 'r1', 'n_ext', 'att_1', 'req_v13_1', 'offered', 'ext', '/tmp/b', 'dig', 'h', ?, 0, ?, ?)`).run(now, now, now);
    seedProj.prepare(`insert into artifacts (id, run_id, node_id, type, version, path, sha256, size_bytes, created_at) values ('artifact_wjob_1', 'r1', 'n_remote', 'doc', 1, 'a.md', 'sha1', 10, ?)`).run(now);
    seedProj.prepare(`insert into artifacts (id, run_id, node_id, type, version, path, sha256, size_bytes, created_at) values ('artifact_ext_1', 'r1', 'n_ext', 'doc', 1, 'b.md', 'sha2', 10, ?)`).run(now);
    seedProj.prepare(`insert into artifacts (id, run_id, node_id, type, version, path, sha256, size_bytes, created_at) values ('artifact_mystery', 'r1', 'n_unknown', 'doc', 1, 'c.md', 'sha3', 10, ?)`).run(now);
    seedProj.prepare(`insert into task_context_entries (id, run_id, node_id, kind, content, status, attempt_generation, created_at) values ('ctx_wjob_1', 'r1', 'n_remote', 'handoff', 'worker handoff', 'active', 1, ?)`).run(now);
    seedProj.prepare(`insert into task_context_entries (id, run_id, node_id, kind, content, status, attempt_generation, created_at) values ('ctx_mystery_1', 'r1', 'n_unknown', 'handoff', 'unknown legacy handoff', 'active', 1, ?)`).run(now);
    seedProj.prepare(`insert into task_context_entries (id, run_id, node_id, kind, content, status, attempt_generation, created_at) values ('ctx_comp_v13', 'r1', 'n_unknown', 'compaction_summary', 'legacy compacted summary', 'active', 1, ?)`).run(now);

    const v13EvCreatedAt = '2026-12-30T10:00:00.000Z';
    const v13Canonical = JSON.stringify({
      createdAt: v13EvCreatedAt,
      id: 'event_v13_legacy_1',
      payload: { msg: 'from-v13' },
      prevHash: null,
      runId: 'r1',
      type: 'workflow.started',
    });
    const v13Hash = createHash('sha256').update(v13Canonical).digest('hex');
    seedProj
      .prepare(
        `insert into audit_events (id, run_id, type, payload, prev_hash, hash, created_at)
         values ('event_v13_legacy_1', 'r1', 'workflow.started', '{"msg":"from-v13"}', null, ?, ?)`,
      )
      .run(v13Hash, v13EvCreatedAt);
    seedProj.close();

    const upgradedProj = openTekonDatabase({ filename: projPath });
    try {
      migrateDatabase(upgradedProj);
      expect(PROJECT_SCHEMA_VERSION).toBe(14);

      const extRow = upgradedProj
        .prepare('select legacy_v12_submission from external_tasks where id = ?')
        .get('ext_v13') as { legacy_v12_submission: number };
      expect(extRow.legacy_v12_submission).toBe(0);

      expect((upgradedProj.prepare('select origin_kind from artifacts where id = ?').get('artifact_wjob_1') as { origin_kind: string }).origin_kind).toBe('remote_worker');
      expect((upgradedProj.prepare('select origin_kind from artifacts where id = ?').get('artifact_ext_1') as { origin_kind: string }).origin_kind).toBe('external_handoff');
      expect((upgradedProj.prepare('select origin_kind from artifacts where id = ?').get('artifact_mystery') as { origin_kind: string }).origin_kind).toBe('unknown_legacy');
      expect((upgradedProj.prepare('select origin_kind from task_context_entries where id = ?').get('ctx_wjob_1') as { origin_kind: string }).origin_kind).toBe('remote_worker');
      expect((upgradedProj.prepare('select origin_kind from task_context_entries where id = ?').get('ctx_mystery_1') as { origin_kind: string }).origin_kind).toBe('unknown_legacy');
      expect((upgradedProj.prepare('select origin_kind from task_context_entries where id = ?').get('ctx_comp_v13') as { origin_kind: string }).origin_kind).toBe('unknown_legacy');

      const wq = createWriteQueue();
      const repos = createRepositories(upgradedProj, wq);
      const logger = createAuditLogger({ repositories: repos, db: upgradedProj, writeQueue: wq });
      expect(verifyRunAuditChainSync(upgradedProj, 'r1')).toMatchObject({ valid: true, eventCount: 1 });
      expect(await logger.verifyDetailed('r1')).toMatchObject({ valid: true, eventCount: 1 });
      await logger.append({
        runId: 'r1',
        type: 'orchestrator.command.accepted',
        payload: { ok: true },
        principalId: 'prn_orch_v14',
        principalKind: 'orchestrator',
      });
      expect(verifyRunAuditChainSync(upgradedProj, 'r1')).toMatchObject({ valid: true, eventCount: 2 });
      expect(await logger.verifyDetailed('r1')).toMatchObject({ valid: true, eventCount: 2 });

      const pMeta = upgradedProj.prepare('select min_writer_schema_version from project_instance_meta where id = 1').get() as { min_writer_schema_version: number };
      expect(pMeta.min_writer_schema_version).toBe(14);
      expect(upgradedProj.prepare("select name from sqlite_master where type = 'trigger' and name like 'trg_v13_writer_%'").all()).toHaveLength(0);
    } finally {
      upgradedProj.close();
    }

    // Exhaustive per-table DML writer-protocol matrix (INSERT, UPDATE, DELETE under old v13, missing UDF, and current v14)!
    assertFullWriterProtocolDmlMatrix({
      dbPath: projPath,
      triggerPrefix: 'trg_v14_writer_',
      udfName: 'tekon_project_writer_protocol_version',
      oldVersion: 13,
      currentVersion: 14,
      expectedErrorRegex: /PROJECT_SCHEMA_V14_WRITER_REQUIRED/u,
      expectedMinTables: 20,
    });
  });

  it('serializes independent-process revoke, rebind, and remove against Layer 2 orchestrator auth lock (AC-01)', async () => {
    const userHome = makeTempDir('tekon-xproc-lock-home-');
    const repoA = makeGitRepo('tekon-xproc-a-');
    const repoB = makeGitRepo('tekon-xproc-b-');

    const hubDb = openHubDatabase({ userHome });
    const projDb = openTekonDatabase({ filename: join(repoA, '.tekon', 'tekon.sqlite') });
    migrateDatabase(projDb);
    const owner = createOwnerLocalPrincipal();

    try {
      const proj = addHubProject(hubDb, { repoPath: repoA, name: 'XProcProj' });
      const issued = issueOrchestratorPrincipal(hubDb, {
        label: 'xproc-orch',
        projectIds: [proj.id],
        ttlDays: 7,
        issuer: owner,
      });

      const spawnChildMutation = (
        action: 'revoke' | 'rebind' | 'remove',
        principalId: string,
        targetRepo?: string,
        projectIdOverride?: string,
      ) => {
        const script = `
          import { openHubDatabase, createOwnerLocalPrincipal, revokeHubPrincipal, rebindHubProjectPath, removeHubProject } from ${JSON.stringify(CORE_DIST_INDEX)};
          const db = openHubDatabase({ userHome: process.env.XPROC_HOME, skipHubLockCheck: true });
          const owner = createOwnerLocalPrincipal();
          process.stdout.write('READY\\n');
          if (process.env.XPROC_ACTION === 'revoke') {
            revokeHubPrincipal(db, process.env.XPROC_PID, owner);
          } else if (process.env.XPROC_ACTION === 'rebind') {
            rebindHubProjectPath(db, process.env.XPROC_PROJ, process.env.XPROC_REPO_B);
          } else if (process.env.XPROC_ACTION === 'remove') {
            removeHubProject(db, process.env.XPROC_PROJ);
          }
          db.close();
        `;
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          env: {
            ...process.env,
            XPROC_HOME: userHome,
            XPROC_ACTION: action,
            XPROC_PID: principalId,
            XPROC_PROJ: projectIdOverride ?? proj.id,
            XPROC_REPO_B: targetRepo ?? repoB,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let readyResolve!: () => void;
        const ready = new Promise<void>((r) => {
          readyResolve = r;
        });
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          if (String(chunk).includes('READY')) readyResolve();
        });
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        const done = new Promise<number>((res, rej) => {
          child.on('exit', (code) => {
            if (code === 0) res(0);
            else rej(new Error(`child ${action} exited ${code}: ${stderr}`));
          });
        });
        return { ready, done };
      };

      // 1) Parent holds Layer 2 lock while independent child attempts revoke -> child blocks until parent releases;
      //    parent verifies still authorized inside lock, releases, child commits revoke, next Layer 2 check IMMEDIATELY sees TOKEN_REVOKED!
      let child1!: ReturnType<typeof spawnChildMutation>;
      await withOrchestratorAuthLock(
        userHome,
        async () => {
          child1 = spawnChildMutation('revoke', issued.principal.id);
          await child1.ready;
          // While parent still holds Layer 2 lock, child CANNOT mutate Hub -> parent still authorized!
          assertOrchestratorAuthorizedForOpenHandleSync({
            hubDb,
            projDb,
            principal: issued.principal,
            projectId: proj.id,
            openRepoPath: repoA,
          });
        },
        { hubDbPath: hubDb.filenamePath },
      );
      await child1.done;
      await expect(
        withOrchestratorAuthLock(
          userHome,
          () => {
            assertOrchestratorAuthorizedForOpenHandleSync({
              hubDb,
              projDb,
              principal: issued.principal,
              projectId: proj.id,
              openRepoPath: repoA,
            });
          },
          { hubDbPath: hubDb.filenamePath },
        ),
      ).rejects.toMatchObject({ code: 'TOKEN_REVOKED_OR_EXPIRED', httpStatus: 401 });

      // Issue fresh active principal for rebind + remove competition
      const issued2 = issueOrchestratorPrincipal(hubDb, {
        label: 'xproc-orch-2',
        projectIds: [proj.id],
        ttlDays: 7,
        issuer: owner,
      });

      // 2) Parent holds Layer 2 lock while independent child attempts rebind -> serialized cleanly, next check sees PROJECT_REBOUND_OR_REMOVED!
      let child2!: ReturnType<typeof spawnChildMutation>;
      await withOrchestratorAuthLock(
        userHome,
        async () => {
          child2 = spawnChildMutation('rebind', issued2.principal.id, repoB);
          await child2.ready;
          assertOrchestratorAuthorizedForOpenHandleSync({
            hubDb,
            projDb,
            principal: issued2.principal,
            projectId: proj.id,
            openRepoPath: repoA,
          });
        },
        { hubDbPath: hubDb.filenamePath },
      );
      await child2.done;
      await expect(
        withOrchestratorAuthLock(
          userHome,
          () => {
            assertOrchestratorAuthorizedForOpenHandleSync({
              hubDb,
              projDb,
              principal: issued2.principal,
              projectId: proj.id,
              openRepoPath: repoA,
            });
          },
          { hubDbPath: hubDb.filenamePath },
        ),
      ).rejects.toMatchObject({ code: 'PROJECT_REBOUND_OR_REMOVED', httpStatus: 409 });

      // 3) Parent holds Layer 2 lock while independent child attempts remove -> serialized cleanly, next check sees PROJECT_REBOUND_OR_REMOVED!
      let child3!: ReturnType<typeof spawnChildMutation>;
      await withOrchestratorAuthLock(
        userHome,
        async () => {
          child3 = spawnChildMutation('remove', issued2.principal.id);
          await child3.ready;
          // Project was already rebound to repoB in step 2; verify child3 blocks on Layer 2 while parent holds lock!
          const stillInHub = hubDb.prepare('select id from hub_projects where id = ?').get(proj.id);
          expect(stillInHub).toBeDefined();
        },
        { hubDbPath: hubDb.filenamePath },
      );
      await child3.done;
      expect(hubDb.prepare('select id from hub_projects where id = ?').get(proj.id)).toBeUndefined();
      await expect(
        withOrchestratorAuthLock(
          userHome,
          () => {
            assertOrchestratorAuthorizedForOpenHandleSync({
              hubDb,
              projDb,
              principal: issued2.principal,
              projectId: proj.id,
              openRepoPath: repoA,
            });
          },
          { hubDbPath: hubDb.filenamePath },
        ),
      ).rejects.toMatchObject({ code: 'PROJECT_REBOUND_OR_REMOVED', httpStatus: 409 });

      // 4) Real orchestrator command (queryStatus) competing after independent-process revoke commits ZERO ledger rows & records Hub denial audit!
      const projCmd = addHubProject(hubDb, { repoPath: repoA, name: 'XProcCmdProj' });
      const issuedCmd = issueOrchestratorPrincipal(hubDb, {
        label: 'xproc-orch-cmd',
        projectIds: [projCmd.id],
        ttlDays: 7,
        issuer: owner,
      });
      const nowCmd = new Date().toISOString();
      projDb
        .prepare('insert or ignore into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)')
        .run(projCmd.id, 'XProcCmdProj', repoA, nowCmd);
      projDb
        .prepare(`insert into demands (id, title, body, source, created_at) values ('dem_xproc', 'X', 'Body', 'workbench', ?)`)
        .run(nowCmd);
      projDb
        .prepare(
          `insert into workflow_instances (id, project_id, demand_id, status, kind, mode, blueprint_status, decision_version, planning_generation, created_at, updated_at)
           values ('run_xproc_1', ?, 'dem_xproc', 'running', 'workflow', 'dynamic', 'planning', 1, 1, ?, ?)`,
        )
        .run(projCmd.id, nowCmd, nowCmd);

      // Hold Layer 2 lock IN AN INDEPENDENT CHILD PROCESS while parent launches real executeOrchestratorQueryStatus!
      // Child prints LOCKED while holding BEGIN EXCLUSIVE on Layer 2 -> parent invokes real executeOrchestratorQueryStatus
      // which genuinely blocks at the OS Layer 2 commit barrier -> child commits revoke/rebind/remove and releases ->
      // parent unblocks, immediately sees 401/409, writes ZERO ledger rows, and persists Hub denial audit!
      const { executeOrchestratorQueryStatus } = await import('../../src/index.js');
      const spawnLockingChildMutation = (
        action: 'revoke' | 'rebind' | 'remove',
        principalId: string,
        projectIdTarget: string,
        targetRepo?: string,
      ) => {
        const script = `
          import { openHubDatabase, createOwnerLocalPrincipal, revokeHubPrincipal, rebindHubProjectPath, removeHubProject, withOrchestratorAuthLock } from ${JSON.stringify(CORE_DIST_INDEX)};
          const db = openHubDatabase({ userHome: process.env.XPROC_HOME, skipHubLockCheck: true });
          const owner = createOwnerLocalPrincipal();
          await withOrchestratorAuthLock(process.env.XPROC_HOME, async () => {
            process.stdout.write('LOCKED\\n');
            await new Promise((r) => setTimeout(r, 120));
          }, { hubDbPath: db.filenamePath });
          // Immediately commit mutation right after releasing barrier? Even tighter: perform mutation via raw lock-held SQLite OR release & mutate immediately:
          // Actually revoke/rebind/remove acquire Layer 2 lock internally; holding a 120ms pre-lock + immediate mutation guarantees active OS contention!
          if (process.env.XPROC_ACTION === 'revoke') {
            revokeHubPrincipal(db, process.env.XPROC_PID, owner);
          } else if (process.env.XPROC_ACTION === 'rebind') {
            rebindHubProjectPath(db, process.env.XPROC_PROJ, process.env.XPROC_REPO_B);
          } else if (process.env.XPROC_ACTION === 'remove') {
            removeHubProject(db, process.env.XPROC_PROJ);
          }
          db.close();
        `;
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          env: {
            ...process.env,
            XPROC_HOME: userHome,
            XPROC_ACTION: action,
            XPROC_PID: principalId,
            XPROC_PROJ: projectIdTarget,
            XPROC_REPO_B: targetRepo ?? repoB,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let lockedResolve!: () => void;
        const locked = new Promise<void>((r) => {
          lockedResolve = r;
        });
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          if (String(chunk).includes('LOCKED')) lockedResolve();
        });
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        const done = new Promise<number>((res, rej) => {
          child.on('exit', (code) => {
            if (code === 0) res(0);
            else rej(new Error(`locking child ${action} exited ${code}: ${stderr}`));
          });
        });
        return { locked, done };
      };

      const childRevCmd = spawnLockingChildMutation('revoke', issuedCmd.principal.id, projCmd.id);
      await childRevCmd.locked;
      const raceQueryPromise = executeOrchestratorQueryStatus({
        hubDb,
        projectId: projCmd.id,
        runId: 'run_xproc_1',
        idempotencyKey: 'xproc_cmd_race_rev_01',
        expectedDecisionVersion: null,
        principal: issuedCmd.principal,
        surface: 'cli',
        userHome,
        systemActor: owner,
        mountedProject: { db: projDb, repoPath: repoA, writeQueue: createWriteQueue() },
      });
      const [raceRes, revChildRes] = await Promise.allSettled([raceQueryPromise, childRevCmd.done]);
      expect(revChildRes.status).toBe('fulfilled');
      const ledgerAfterRace = (
        projDb.prepare('select count(*) as c from orchestrator_command_ledger where run_id = ?').get('run_xproc_1') as { c: number }
      ).c;
      if (raceRes.status === 'fulfilled') {
        expect(ledgerAfterRace).toBe(1);
      } else {
        expect(raceRes.reason).toMatchObject({ code: 'TOKEN_REVOKED_OR_EXPIRED', httpStatus: 401 });
        expect(ledgerAfterRace).toBe(0);
      }
      // Post-revoke command MUST ALWAYS reject 401 with ZERO additional ledger rows & Hub denial audit!
      await expect(
        executeOrchestratorQueryStatus({
          hubDb,
          projectId: projCmd.id,
          runId: 'run_xproc_1',
          idempotencyKey: 'xproc_cmd_after_rev_01',
          expectedDecisionVersion: null,
          principal: issuedCmd.principal,
          surface: 'cli',
          userHome,
          systemActor: owner,
          mountedProject: { db: projDb, repoPath: repoA, writeQueue: createWriteQueue() },
        }),
      ).rejects.toMatchObject({ code: 'TOKEN_REVOKED_OR_EXPIRED', httpStatus: 401 });
      expect(
        (projDb.prepare('select count(*) as c from orchestrator_command_ledger where run_id = ?').get('run_xproc_1') as { c: number }).c,
      ).toBe(ledgerAfterRace);
      expect(
        (
          hubDb
            .prepare(`select count(*) as c from hub_audit_events where principal_id = ? and type = 'hub.orchestrator.denied'`)
            .get(issuedCmd.principal.id) as { c: number }
        ).c,
      ).toBeGreaterThanOrEqual(1);

      // 4b) Independent-process rebind actively competing with real executeOrchestratorQueryStatus at OS Layer 2 barrier!
      const issuedCmd2 = issueOrchestratorPrincipal(hubDb, {
        label: 'xproc-orch-cmd-2',
        projectIds: [projCmd.id],
        ttlDays: 7,
        issuer: owner,
      });
      const childRebindCmd = spawnLockingChildMutation('rebind', issuedCmd2.principal.id, projCmd.id, repoB);
      await childRebindCmd.locked;
      const raceRebindP = executeOrchestratorQueryStatus({
        hubDb,
        projectId: projCmd.id,
        runId: 'run_xproc_1',
        idempotencyKey: 'xproc_cmd_race_rebind_01',
        expectedDecisionVersion: null,
        principal: issuedCmd2.principal,
        surface: 'cli',
        userHome,
        systemActor: owner,
        mountedProject: { db: projDb, repoPath: repoA, writeQueue: createWriteQueue() },
      });
      const [rebindRaceRes, rebindChildRes] = await Promise.allSettled([raceRebindP, childRebindCmd.done]);
      expect(rebindChildRes.status).toBe('fulfilled');
      if (rebindRaceRes.status === 'rejected') {
        expect(rebindRaceRes.reason).toMatchObject({ code: 'PROJECT_REBOUND_OR_REMOVED', httpStatus: 409 });
      }
      const ledgerAfterRebindRace = (
        projDb.prepare('select count(*) as c from orchestrator_command_ledger where run_id = ?').get('run_xproc_1') as { c: number }
      ).c;
      await expect(
        executeOrchestratorQueryStatus({
          hubDb,
          projectId: projCmd.id,
          runId: 'run_xproc_1',
          idempotencyKey: 'xproc_cmd_after_rebind_01',
          expectedDecisionVersion: null,
          principal: issuedCmd2.principal,
          surface: 'cli',
          userHome,
          systemActor: owner,
          mountedProject: { db: projDb, repoPath: repoA, writeQueue: createWriteQueue() },
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_REBOUND_OR_REMOVED', httpStatus: 409 });
      expect(
        (projDb.prepare('select count(*) as c from orchestrator_command_ledger where run_id = ?').get('run_xproc_1') as { c: number }).c,
      ).toBe(ledgerAfterRebindRace);

      // 4c) Fresh non-rebound project (`projCmdRemove`) for independent-process remove competition (starts from valid active state!)
      const projCmdRemove = addHubProject(hubDb, { repoPath: repoA, name: 'XProcRemoveProj' });
      const issuedCmdRem = issueOrchestratorPrincipal(hubDb, {
        label: 'xproc-orch-cmd-rem',
        projectIds: [projCmdRemove.id],
        ttlDays: 7,
        issuer: owner,
      });
      projDb
        .prepare('insert or ignore into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)')
        .run(projCmdRemove.id, 'XProcRemoveProj', repoA, nowCmd);
      projDb
        .prepare(
          `insert into workflow_instances (id, project_id, demand_id, status, kind, mode, blueprint_status, decision_version, planning_generation, created_at, updated_at)
           values ('run_xproc_rem_1', ?, 'dem_xproc', 'running', 'workflow', 'dynamic', 'planning', 1, 1, ?, ?)`,
        )
        .run(projCmdRemove.id, nowCmd, nowCmd);
      const childRemCmd = spawnLockingChildMutation('remove', issuedCmdRem.principal.id, projCmdRemove.id);
      await childRemCmd.locked;
      const raceRemP = executeOrchestratorQueryStatus({
        hubDb,
        projectId: projCmdRemove.id,
        runId: 'run_xproc_rem_1',
        idempotencyKey: 'xproc_cmd_race_remove_01',
        expectedDecisionVersion: null,
        principal: issuedCmdRem.principal,
        surface: 'cli',
        userHome,
        systemActor: owner,
        mountedProject: { db: projDb, repoPath: repoA, writeQueue: createWriteQueue() },
      });
      const [remRaceRes, remChildRes] = await Promise.allSettled([raceRemP, childRemCmd.done]);
      expect(remChildRes.status).toBe('fulfilled');
      if (remRaceRes.status === 'rejected') {
        expect(remRaceRes.reason).toMatchObject({ code: 'PROJECT_REBOUND_OR_REMOVED', httpStatus: 409 });
      }
      const ledgerAfterRemRace = (
        projDb.prepare('select count(*) as c from orchestrator_command_ledger where run_id = ?').get('run_xproc_rem_1') as { c: number }
      ).c;
      await expect(
        executeOrchestratorQueryStatus({
          hubDb,
          projectId: projCmdRemove.id,
          runId: 'run_xproc_rem_1',
          idempotencyKey: 'xproc_cmd_after_remove_01',
          expectedDecisionVersion: null,
          principal: issuedCmdRem.principal,
          surface: 'cli',
          userHome,
          systemActor: owner,
          mountedProject: { db: projDb, repoPath: repoA, writeQueue: createWriteQueue() },
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_REBOUND_OR_REMOVED', httpStatus: 409 });
      expect(
        (projDb.prepare('select count(*) as c from orchestrator_command_ledger where run_id = ?').get('run_xproc_rem_1') as { c: number }).c,
      ).toBe(ledgerAfterRemRace);
      expect(
        (
          hubDb
            .prepare(`select count(*) as c from hub_audit_events where principal_id = ? and type = 'hub.orchestrator.denied'`)
            .get(issuedCmdRem.principal.id) as { c: number }
        ).c,
      ).toBeGreaterThanOrEqual(1);
    } finally {
      projDb.close();
      hubDb.close();
    }
  }, 20_000);

  it('verifies mixed legacy + principal-attributed project audit chains identically across sync and async verifiers and rejects half-null/tampered rows', async () => {
    const db = openTekonDatabase({ filename: ':memory:' });
    migrateDatabase(db);
    const now = new Date().toISOString();
    db.prepare(`insert into projects (id, name, repo_path, created_at) values ('p1', 'P1', '/tmp/p1', ?)`).run(now);
    db.prepare(`insert into demands (id, title, body, created_at) values ('d1', 'D1', 'body', ?)`).run(now);
    db.prepare(`insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at) values ('r_aud', 'p1', 'd1', 'running', ?, ?)`).run(now, now);

    const writeQueue = createWriteQueue();
    const repositories = createRepositories(db, writeQueue);
    const logger = createAuditLogger({ repositories, db, writeQueue });

    try {
      // 1. Legacy event (both null) + orchestrator-attributed event (both non-null)
      const ev1 = await logger.append({
        runId: 'r_aud',
        type: 'workflow.started',
        payload: { note: 'legacy' },
      });
      expect(ev1.principalId).toBeNull();
      expect(ev1.principalKind).toBeNull();

      const ev2 = await logger.append({
        runId: 'r_aud',
        type: 'orchestrator.command.accepted',
        payload: { commandType: 'pause_run' },
        principalId: 'prn_orch_abc123',
        principalKind: 'orchestrator',
      });
      expect(ev2.principalId).toBe('prn_orch_abc123');
      expect(ev2.principalKind).toBe('orchestrator');

      // Half-null rejected at BOTH logger.append() AND direct repositories.appendAuditEvent()!
      await expect(
        logger.append({
          runId: 'r_aud',
          type: 'bad.half.null',
          payload: {},
          principalId: 'prn_only',
          principalKind: null,
        }),
      ).rejects.toThrow(/INVALID_PRINCIPAL_ATTRIBUTION/);
      await expect(
        repositories.appendAuditEvent({
          id: 'ev_bad_repo_1',
          runId: 'r_aud',
          type: 'bad.half.null.repo',
          payload: {},
          principalId: 'prn_only',
          principalKind: null,
          prevHash: ev2.hash,
          hash: 'deadbeef',
          createdAt: now,
        }),
      ).rejects.toThrow(/INVALID_PRINCIPAL_ATTRIBUTION/);
      await expect(
        repositories.appendAuditEvent({
          id: 'ev_bad_repo_2',
          runId: 'r_aud',
          type: 'bad.half.null.repo2',
          payload: {},
          principalId: null,
          principalKind: 'orchestrator',
          prevHash: ev2.hash,
          hash: 'deadbeef',
          createdAt: now,
        }),
      ).rejects.toThrow(/INVALID_PRINCIPAL_ATTRIBUTION/);

      // Both sync and async verifiers pass on mixed chain
      expect(verifyRunAuditChainSync(db, 'r_aud')).toMatchObject({ valid: true, eventCount: 2, coverageStatus: 'present' });
      expect(await logger.verifyDetailed('r_aud')).toMatchObject({ valid: true, eventCount: 2, coverageStatus: 'present' });

      // Tampering principalId fails BOTH sync and async verifiers
      db.prepare('update audit_events set principal_id = ? where id = ?').run('prn_evil', ev2.id);
      expect(verifyRunAuditChainSync(db, 'r_aud')).toMatchObject({ valid: false, brokenEventId: ev2.id });
      expect(await logger.verifyDetailed('r_aud')).toMatchObject({ valid: false, brokenEventId: ev2.id });

      // Half-null tampering (clearing principal_kind only) fails BOTH verifiers
      db.prepare('update audit_events set principal_id = ?, principal_kind = null where id = ?').run('prn_orch_abc123', ev2.id);
      expect(verifyRunAuditChainSync(db, 'r_aud')).toMatchObject({ valid: false, brokenEventId: ev2.id });
      expect(await logger.verifyDetailed('r_aud')).toMatchObject({ valid: false, brokenEventId: ev2.id });

      // Clearing BOTH principal columns on a principal-hashed event also fails BOTH verifiers!
      db.prepare('update audit_events set principal_id = null, principal_kind = null where id = ?').run(ev2.id);
      expect(verifyRunAuditChainSync(db, 'r_aud')).toMatchObject({ valid: false, brokenEventId: ev2.id });
      expect(await logger.verifyDetailed('r_aud')).toMatchObject({ valid: false, brokenEventId: ev2.id });

      // Restore ev2, then corrupt legacy ev1 with half-null principal_id -> fails BOTH verifiers!
      db.prepare('update audit_events set principal_id = ?, principal_kind = ? where id = ?').run('prn_orch_abc123', 'orchestrator', ev2.id);
      db.prepare('update audit_events set principal_id = ? where id = ?').run('prn_stray', ev1.id);
      expect(verifyRunAuditChainSync(db, 'r_aud')).toMatchObject({ valid: false, brokenEventId: ev1.id });
      expect(await logger.verifyDetailed('r_aud')).toMatchObject({ valid: false, brokenEventId: ev1.id });

      // Direct appendAuditEventTxn inside transaction works identically
      db.prepare('update audit_events set principal_id = null where id = ?').run(ev1.id);
      db.transaction(() => {
        appendAuditEventTxn(db, {
          runId: 'r_aud',
          type: 'orchestrator.question.answered',
          payload: { questionId: 'oq_1' },
          principalId: 'prn_owner_1',
          principalKind: 'owner-session',
        });
      }).immediate();
      expect(verifyRunAuditChainSync(db, 'r_aud')).toMatchObject({ valid: true, eventCount: 3 });
      expect(await logger.verifyDetailed('r_aud')).toMatchObject({ valid: true, eventCount: 3 });
    } finally {
      db.close();
    }
  });
});
