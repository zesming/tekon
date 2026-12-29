import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { openTekonDatabase, type TekonDatabase } from '../db/connection.js';

export const HUB_SCHEMA_VERSION = 1;

export function resolveTekonHome(userHome?: string): string {
  const base = userHome ?? process.env.TEKON_USER_HOME ?? homedir();
  return join(base, '.tekon');
}

export function resolveHubDir(userHome?: string): string {
  return join(resolveTekonHome(userHome), 'hub');
}

export function resolveHubDbPath(userHome?: string): string {
  return join(resolveHubDir(userHome), 'hub.sqlite');
}

export function ensurePrivateDir(dirPath: string): void {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // Best effort on platforms that ignore POSIX chmod.
  }
}

export function ensurePrivateFileMode(filePath: string): void {
  try {
    if (existsSync(filePath)) {
      chmodSync(filePath, 0o600);
    }
  } catch {
    // Best effort on platforms that ignore POSIX chmod.
  }
}

export function openHubDatabase(options: { userHome?: string; dbPath?: string } = {}): TekonDatabase {
  const dbPath = options.dbPath ?? resolveHubDbPath(options.userHome);
  ensurePrivateDir(join(dbPath, '..'));
  const db = openTekonDatabase({ filename: dbPath });
  ensurePrivateFileMode(dbPath);
  migrateHubDatabase(db);
  return db;
}

export function migrateHubDatabase(db: TekonDatabase): void {
  const migrate = db.transaction(() => {
    db.exec(`
      create table if not exists hub_schema_migrations (
        version integer primary key,
        applied_at text not null
      );

      create table if not exists hub_projects (
        id text primary key,
        name text not null,
        repo_path text not null unique,
        git_fingerprint text,
        status text not null default 'available',
        last_checked_at text not null,
        created_at text not null,
        updated_at text not null
      );

      create table if not exists hub_principals (
        id text primary key,
        kind text not null,
        label text not null,
        token_sha256 text not null unique,
        scopes_json text not null,
        project_ids_json text not null,
        expires_at text not null,
        revoked_at text,
        last_used_at text,
        created_by_principal_id text,
        created_at text not null
      );
      create index if not exists idx_hub_principals_hash on hub_principals(token_sha256);

      create table if not exists hub_audit_events (
        id text primary key,
        stream_id text not null default 'hub',
        type text not null,
        principal_id text,
        principal_kind text,
        project_id text,
        payload text not null,
        prev_hash text,
        hash text not null,
        created_at text not null
      );
      create index if not exists idx_hub_audit_stream on hub_audit_events(stream_id, created_at, id);

      create table if not exists hub_settings (
        key text primary key,
        value_json text not null,
        updated_at text not null
      );
    `);

    db.prepare(
      'insert or ignore into hub_schema_migrations (version, applied_at) values (?, ?)',
    ).run(HUB_SCHEMA_VERSION, new Date().toISOString());
  });
  migrate();
}

export interface HubAuditEventRecord {
  id: string;
  streamId: string;
  type: string;
  principalId: string | null;
  principalKind: string | null;
  projectId: string | null;
  payload: Record<string, unknown>;
  prevHash: string | null;
  hash: string;
  createdAt: string;
}

function hashHubAuditEvent(input: Omit<HubAuditEventRecord, 'hash'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        id: input.id,
        streamId: input.streamId,
        type: input.type,
        principalId: input.principalId,
        principalKind: input.principalKind,
        projectId: input.projectId,
        payload: input.payload,
        prevHash: input.prevHash,
        createdAt: input.createdAt,
      }),
    )
    .digest('hex');
}

function nextMonotonicIso(prevIso?: string): string {
  const now = Date.now();
  const prevMs = prevIso ? Date.parse(prevIso) : -Infinity;
  const nextMs = Number.isFinite(prevMs) && now <= prevMs ? prevMs + 1 : now;
  return new Date(nextMs).toISOString();
}

export function appendHubAuditEvent(
  db: TekonDatabase,
  input: {
    type: string;
    principalId?: string | null;
    principalKind?: string | null;
    projectId?: string | null;
    payload?: Record<string, unknown>;
    streamId?: string;
  },
): HubAuditEventRecord {
  const streamId = input.streamId ?? 'hub';
  const tx = db.transaction(() => {
    const last = db
      .prepare(
        `select hash, created_at from hub_audit_events
         where stream_id = ?
         order by created_at desc, id desc
         limit 1`,
      )
      .get(streamId) as { hash: string; created_at: string } | undefined;

    const createdAt = nextMonotonicIso(last?.created_at);
    const normalizedPayload = JSON.parse(
      JSON.stringify(input.payload ?? {}),
    ) as Record<string, unknown>;
    const unsigned: Omit<HubAuditEventRecord, 'hash'> = {
      id: `hevt_${randomUUID()}`,
      streamId,
      type: input.type,
      principalId: input.principalId ?? null,
      principalKind: input.principalKind ?? null,
      projectId: input.projectId ?? null,
      payload: normalizedPayload,
      prevHash: last?.hash ?? null,
      createdAt,
    };
    const hash = hashHubAuditEvent(unsigned);
    db.prepare(
      `insert into hub_audit_events
       (id, stream_id, type, principal_id, principal_kind, project_id, payload, prev_hash, hash, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      unsigned.id,
      unsigned.streamId,
      unsigned.type,
      unsigned.principalId,
      unsigned.principalKind,
      unsigned.projectId,
      JSON.stringify(unsigned.payload),
      unsigned.prevHash,
      hash,
      unsigned.createdAt,
    );
    return { ...unsigned, hash };
  });
  return tx.immediate();
}

export function listHubAuditEvents(
  db: TekonDatabase,
  options: { streamId?: string; projectIds?: string[] | ['*']; limit?: number } = {},
): HubAuditEventRecord[] {
  const streamId = options.streamId ?? 'hub';
  const limit = Math.max(1, Math.min(options.limit ?? 200, 1000));
  const rows = db
    .prepare(
      `select * from hub_audit_events
       where stream_id = ?
       order by created_at desc, id desc
       limit ?`,
    )
    .all(streamId, limit) as Array<Record<string, unknown>>;

  const mapped: HubAuditEventRecord[] = rows.map((row) => ({
    id: String(row.id),
    streamId: String(row.stream_id),
    type: String(row.type),
    principalId: row.principal_id ? String(row.principal_id) : null,
    principalKind: row.principal_kind ? String(row.principal_kind) : null,
    projectId: row.project_id ? String(row.project_id) : null,
    payload: JSON.parse(String(row.payload ?? '{}')) as Record<string, unknown>,
    prevHash: row.prev_hash ? String(row.prev_hash) : null,
    hash: String(row.hash),
    createdAt: String(row.created_at),
  }));

  if (options.projectIds && !options.projectIds.includes('*')) {
    const allowed = new Set(options.projectIds);
    return mapped.filter((e) => e.projectId !== null && allowed.has(e.projectId));
  }
  return mapped;
}

export function verifyHubAuditChain(
  db: TekonDatabase,
  streamId = 'hub',
):
  | { valid: true; eventCount: number; coverageStatus: 'empty' | 'present'; headHash: string | null }
  | { valid: false; brokenEventId: string; eventCount: number; coverageStatus: 'present' } {
  const rows = db
    .prepare(
      `select * from hub_audit_events
       where stream_id = ?
       order by created_at asc, id asc`,
    )
    .all(streamId) as Array<Record<string, unknown>>;

  let prevHash: string | null = null;
  for (const row of rows) {
    const unsigned: Omit<HubAuditEventRecord, 'hash'> = {
      id: String(row.id),
      streamId: String(row.stream_id),
      type: String(row.type),
      principalId: row.principal_id ? String(row.principal_id) : null,
      principalKind: row.principal_kind ? String(row.principal_kind) : null,
      projectId: row.project_id ? String(row.project_id) : null,
      payload: JSON.parse(String(row.payload ?? '{}')) as Record<string, unknown>,
      prevHash: row.prev_hash ? String(row.prev_hash) : null,
      createdAt: String(row.created_at),
    };
    if (unsigned.prevHash !== prevHash) {
      return {
        valid: false,
        brokenEventId: unsigned.id,
        eventCount: rows.length,
        coverageStatus: 'present',
      };
    }
    const expected = hashHubAuditEvent(unsigned);
    if (String(row.hash) !== expected) {
      return {
        valid: false,
        brokenEventId: unsigned.id,
        eventCount: rows.length,
        coverageStatus: 'present',
      };
    }
    prevHash = expected;
  }

  return {
    valid: true,
    eventCount: rows.length,
    coverageStatus: rows.length === 0 ? 'empty' : 'present',
    headHash: prevHash,
  };
}
