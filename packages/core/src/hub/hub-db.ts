import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { openTekonDatabase, type TekonDatabase } from '../db/connection.js';

export const HUB_SCHEMA_VERSION = 5;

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

      -- Hub Schema v2 (M1b: Anywhere Control Surface & Feishu IM)
      create table if not exists hub_pairing_sessions (
        id text primary key,
        code_hash text not null unique,
        label text not null,
        scopes_json text not null,
        project_ids_json text not null,
        token_ttl_days integer not null default 30,
        expires_at text not null,
        redeemed_at text,
        redeemed_device_id text,
        created_by_principal_id text,
        created_at text not null
      );
      create index if not exists idx_hub_pairing_code_hash on hub_pairing_sessions(code_hash);

      create table if not exists hub_devices (
        id text primary key,
        principal_id text not null references hub_principals(id) on delete cascade,
        name text not null,
        platform text not null,
        surface text not null default 'pwa',
        user_agent text,
        last_seen_at text,
        revoked_at text,
        created_at text not null
      );
      create index if not exists idx_hub_devices_principal on hub_devices(principal_id);

      create table if not exists hub_push_subscriptions (
        id text primary key,
        device_id text references hub_devices(id) on delete cascade,
        principal_id text not null references hub_principals(id) on delete cascade,
        endpoint text not null unique,
        p256dh text not null,
        auth text not null,
        created_at text not null,
        updated_at text not null
      );

      create table if not exists hub_webauthn_credentials (
        id text primary key,
        principal_id text not null references hub_principals(id) on delete cascade,
        device_id text references hub_devices(id) on delete set null,
        credential_id text not null unique,
        public_key_pem text not null,
        counter integer not null default 0,
        rp_id text not null,
        label text not null,
        created_at text not null,
        last_used_at text
      );

      create table if not exists hub_stepup_challenges (
        id text primary key,
        principal_id text not null,
        challenge text not null,
        rp_id text not null,
        expected_origin text not null default '',
        project_id text not null default '',
        action text not null,
        resource_id text not null,
        expires_at text not null,
        consumed_at text,
        created_at text not null
      );

      create table if not exists hub_stepup_grants (
        id text primary key,
        token_sha256 text not null unique,
        principal_id text not null,
        device_id text,
        project_id text not null default '',
        action text not null,
        resource_id text not null,
        expires_at text not null,
        consumed_at text,
        created_at text not null
      );

      create table if not exists hub_passkey_reg_challenges (
        id text primary key,
        principal_id text not null,
        device_id text,
        challenge text not null,
        rp_id text not null,
        expected_origin text not null,
        stepup_verified integer not null default 0,
        expires_at text not null,
        consumed_at text,
        created_at text not null
      );

      create table if not exists hub_im_bindings (
        id text primary key,
        channel text not null,
        external_user_id text not null,
        external_chat_id text,
        principal_id text not null references hub_principals(id) on delete cascade,
        display_name text not null,
        enabled integer not null default 1,
        created_by_principal_id text,
        created_at text not null,
        revoked_at text
      );
      create index if not exists idx_hub_im_bindings_lookup
        on hub_im_bindings(channel, external_user_id, enabled);

      create table if not exists hub_im_dedup (
        dedup_key text primary key,
        channel text not null,
        created_at text not null
      );
      create index if not exists idx_hub_im_dedup_created on hub_im_dedup(created_at);

      create table if not exists hub_im_task_routes (
        project_id text not null,
        run_id text not null,
        channel text not null,
        chat_id text not null,
        binding_id text not null,
        last_message_id text,
        updated_at text not null,
        primary key (project_id, run_id, channel, chat_id)
      );

      -- Hub Schema v3 (M2: Cross-Device Execution Mesh - tekon worker)
      create table if not exists hub_worker_enrollments (
        id text primary key,
        code_hash text not null unique,
        label text not null,
        project_ids_json text not null,
        trust_zone text not null default 'remote-worker',
        expires_at text not null,
        redeemed_at text,
        redeemed_worker_id text,
        created_by_principal_id text,
        created_at text not null
      );
      create index if not exists idx_hub_worker_enroll_hash on hub_worker_enrollments(code_hash);

      create table if not exists hub_workers (
        id text primary key,
        principal_id text not null references hub_principals(id) on delete cascade,
        name text not null,
        os text not null,
        arch text not null,
        hostname text not null,
        trust_zone text not null default 'remote-worker',
        capabilities_json text not null,
        policy_summary_json text not null,
        status text not null default 'online',
        max_concurrency integer not null default 2,
        active_jobs integer not null default 0,
        last_heartbeat_at text not null,
        lease_expires_at text not null,
        revoked_at text,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists idx_hub_workers_principal on hub_workers(principal_id);
      create index if not exists idx_hub_workers_status on hub_workers(status, lease_expires_at);

      create table if not exists hub_worker_jobs (
        id text primary key,
        project_id text not null,
        run_id text not null,
        node_id text not null,
        request_id text,
        job_kind text not null,
        driver text,
        target_worker_id text,
        assigned_worker_id text,
        requires_capabilities_json text not null default '[]',
        requires_write integer not null default 0,
        target_os text,
        cross_boundary_approved integer not null default 0,
        approved_worker_id text,
        approved_trust_zone text,
        approved_attempt integer,
        status text not null default 'queued',
        payload_json text not null,
        internal_handoff_token text,
        envelope_signature text,
        lease_id text,
        lease_expires_at text,
        attempt integer not null default 1,
        result_json text,
        error_message text,
        handoff_commit_key text,
        handoff_commit_state text,
        handoff_commit_result_json text,
        created_by_principal_id text,
        created_at text not null,
        updated_at text not null,
        completed_at text
      );
      create index if not exists idx_hub_worker_jobs_status on hub_worker_jobs(status, lease_expires_at);
      create index if not exists idx_hub_worker_jobs_run on hub_worker_jobs(project_id, run_id);
      create unique index if not exists idx_hub_worker_jobs_handoff_dedup
        on hub_worker_jobs(project_id, run_id, request_id)
        where request_id is not null;

      create table if not exists hub_worker_artifacts (
        id text primary key,
        job_id text not null references hub_worker_jobs(id) on delete cascade,
        worker_id text not null,
        attempt integer not null default 1,
        kind text not null,
        filename text not null,
        mime_type text not null,
        sha256 text not null,
        size_bytes integer not null,
        storage_path text not null,
        created_at text not null
      );
      create index if not exists idx_hub_worker_artifacts_job on hub_worker_artifacts(job_id);

      -- Hub Schema v4 (M3: Multi-User Team RBAC)
      create table if not exists hub_users (
        id text primary key,
        username text not null unique,
        display_name text not null,
        email text,
        global_role text not null default 'viewer',
        status text not null default 'active',
        created_by_principal_id text,
        created_at text not null,
        updated_at text not null,
        disabled_at text
      );
      create index if not exists idx_hub_users_status on hub_users(status, global_role);

      create table if not exists hub_project_memberships (
        user_id text not null references hub_users(id) on delete cascade,
        project_id text not null,
        role text not null,
        granted_by_principal_id text,
        created_at text not null,
        updated_at text not null,
        primary key (user_id, project_id)
      );
      create index if not exists idx_hub_project_memberships_project on hub_project_memberships(project_id);
    `);

    const addColumnIfMissing = (table: string, col: string, ddl: string) => {
      const cols = db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === col)) {
        db.exec(`alter table ${table} add column ${col} ${ddl}`);
      }
    };
    addColumnIfMissing('hub_audit_events', 'device_id', 'text');
    addColumnIfMissing('hub_audit_events', 'surface', 'text');
    addColumnIfMissing('hub_stepup_challenges', 'expected_origin', "text not null default ''");
    addColumnIfMissing('hub_stepup_challenges', 'project_id', "text not null default ''");
    addColumnIfMissing('hub_stepup_grants', 'project_id', "text not null default ''");
    addColumnIfMissing('hub_passkey_reg_challenges', 'stepup_verified', 'integer not null default 0');
    addColumnIfMissing('hub_worker_enrollments', 'trust_zone', "text not null default 'remote-worker'");
    addColumnIfMissing('hub_workers', 'trust_zone', "text not null default 'remote-worker'");
    addColumnIfMissing('hub_worker_jobs', 'driver', 'text');
    addColumnIfMissing('hub_worker_jobs', 'approved_worker_id', 'text');
    addColumnIfMissing('hub_worker_jobs', 'approved_trust_zone', 'text');
    addColumnIfMissing('hub_worker_jobs', 'approved_attempt', 'integer');
    addColumnIfMissing('hub_worker_jobs', 'internal_handoff_token', 'text');
    addColumnIfMissing('hub_worker_jobs', 'handoff_commit_key', 'text');
    addColumnIfMissing('hub_worker_jobs', 'handoff_commit_state', 'text');
    addColumnIfMissing('hub_worker_jobs', 'handoff_commit_result_json', 'text');
    // Hub Schema v5 (Worker writeback, TTL, progress, cancel, WIP)
    addColumnIfMissing('hub_worker_jobs', 'queue_ttl_ms', 'integer');
    addColumnIfMissing('hub_worker_jobs', 'queue_deadline_at', 'text');
    addColumnIfMissing('hub_worker_jobs', 'last_progress_at', 'text');
    addColumnIfMissing('hub_worker_jobs', 'no_progress_timeout_ms', 'integer not null default 0');
    addColumnIfMissing('hub_worker_jobs', 'attention_reason', 'text');
    addColumnIfMissing('hub_worker_jobs', 'wip_upload_deadline_at', 'text');
    addColumnIfMissing('hub_worker_jobs', 'writeback_required', 'integer not null default 0');
    addColumnIfMissing('hub_worker_jobs', 'writeback_source_commit', 'text');
    addColumnIfMissing('hub_worker_jobs', 'writeback_write_scope_json', 'text');
    addColumnIfMissing('hub_worker_jobs', 'writeback_attempt_generation', 'integer');
    addColumnIfMissing('hub_worker_jobs', 'writeback_commit_state', 'text');
    addColumnIfMissing('hub_worker_jobs', 'writeback_target_ref', 'text');
    addColumnIfMissing('hub_worker_jobs', 'writeback_old_oid', 'text');
    addColumnIfMissing('hub_worker_jobs', 'writeback_new_oid', 'text');
    addColumnIfMissing('hub_worker_jobs', 'writeback_artifact_sha256', 'text');
    addColumnIfMissing('hub_worker_jobs', 'writeback_handoff_payload_json', 'text');
    addColumnIfMissing('hub_worker_jobs', 'dispatch_admitted', 'integer not null default 0');
    addColumnIfMissing('hub_worker_jobs', 'wip_pull_lock_id', 'text');
    addColumnIfMissing('hub_worker_jobs', 'budget_reservation_attempted', 'integer not null default 0');

    addColumnIfMissing('hub_worker_artifacts', 'attempt', 'integer not null default 1');
    addColumnIfMissing('hub_worker_artifacts', 'wip', 'integer not null default 0');
    addColumnIfMissing('hub_worker_artifacts', 'base_commit', 'text');
    addColumnIfMissing('hub_worker_artifacts', 'head_commit', 'text');
    addColumnIfMissing('hub_principals', 'user_id', 'text');
    addColumnIfMissing('hub_audit_events', 'user_id', 'text');

    // Create v5 tables and indexes AFTER additive columns exist
    db.exec(`
      create table if not exists hub_worker_job_events (
        job_id text not null references hub_worker_jobs(id) on delete cascade,
        seq integer not null,
        attempt integer not null default 1,
        event_type text not null,
        payload_json text not null,
        created_at text not null,
        primary key (job_id, seq)
      );
      create index if not exists idx_hub_worker_jobs_deadline
        on hub_worker_jobs(status, queue_deadline_at);
      create unique index if not exists idx_hub_worker_artifacts_single_wip
        on hub_worker_artifacts(job_id, attempt)
        where wip = 1;

      create table if not exists hub_worker_budget_outbox (
        idempotency_key text primary key,
        project_id text not null,
        run_id text not null,
        job_id text not null,
        attempt integer not null,
        invocation_id text,
        reservation_id text,
        source text not null,
        attempt_units integer not null default 0,
        reassignment_units integer not null default 0,
        usage_json text,
        unknown_reason text,
        settled_at text,
        notification_pending integer not null default 0,
        last_error text,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists idx_hub_worker_budget_outbox_pending
        on hub_worker_budget_outbox(settled_at, updated_at);

      create table if not exists hub_worker_reassign_intents (
        reservation_id text primary key,
        project_id text not null,
        run_id text not null,
        job_id text not null,
        expected_attempt integer not null,
        next_attempt integer not null,
        owner_pid integer not null,
        status text not null,
        expires_at text not null,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists idx_hub_worker_reassign_intents_job
        on hub_worker_reassign_intents(job_id, status, expires_at);
    `);

    addColumnIfMissing('hub_worker_budget_outbox', 'notification_pending', 'integer not null default 0');
    addColumnIfMissing('hub_worker_jobs', 'wip_pull_lock_expires_at', 'text');
    addColumnIfMissing('hub_worker_jobs', 'wip_pull_owner_pid', 'integer');
    addColumnIfMissing('hub_worker_jobs', 'wip_pull_target_ref', 'text');
    addColumnIfMissing('hub_worker_jobs', 'wip_pull_old_oid', 'text');
    addColumnIfMissing('hub_worker_jobs', 'wip_pull_new_oid', 'text');
    addColumnIfMissing('hub_worker_jobs', 'wip_pull_artifact_id', 'text');

    db.prepare(
      'insert or ignore into hub_schema_migrations (version, applied_at) values (?, ?)',
    ).run(HUB_SCHEMA_VERSION, new Date().toISOString());
  });
  migrate.immediate();
}

export interface HubAuditEventRecord {
  id: string;
  streamId: string;
  type: string;
  principalId: string | null;
  principalKind: string | null;
  projectId: string | null;
  deviceId: string | null;
  surface: string | null;
  payload: Record<string, unknown>;
  prevHash: string | null;
  hash: string;
  createdAt: string;
}

function hashHubAuditEvent(input: Omit<HubAuditEventRecord, 'hash'>): string {
  // Preserve backward compatibility with v1 audit events when deviceId/surface are both null
  const base: Record<string, unknown> = {
    id: input.id,
    streamId: input.streamId,
    type: input.type,
    principalId: input.principalId,
    principalKind: input.principalKind,
    projectId: input.projectId,
    payload: input.payload,
    prevHash: input.prevHash,
    createdAt: input.createdAt,
  };
  if (input.deviceId !== null) base.deviceId = input.deviceId;
  if (input.surface !== null) base.surface = input.surface;
  return createHash('sha256').update(JSON.stringify(base)).digest('hex');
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
    deviceId?: string | null;
    surface?: string | null;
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
      deviceId: input.deviceId ?? null,
      surface: input.surface ?? null,
      payload: normalizedPayload,
      prevHash: last?.hash ?? null,
      createdAt,
    };
    const hash = hashHubAuditEvent(unsigned);
    const ins = db
      .prepare(
        `insert into hub_audit_events
       (id, stream_id, type, principal_id, principal_kind, project_id, device_id, surface, payload, prev_hash, hash, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        unsigned.id,
        unsigned.streamId,
        unsigned.type,
        unsigned.principalId,
        unsigned.principalKind,
        unsigned.projectId,
        unsigned.deviceId,
        unsigned.surface,
        JSON.stringify(unsigned.payload),
        unsigned.prevHash,
        hash,
        unsigned.createdAt,
      );
    if (ins.changes !== 1) {
      throw new Error(
        `HUB_AUDIT_WRITE_FAILED: 审计事件 '${unsigned.type}' 未能写入数据库 (changes=${ins.changes})。`,
      );
    }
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
    deviceId: row.device_id ? String(row.device_id) : null,
    surface: row.surface ? String(row.surface) : null,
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
      deviceId: row.device_id ? String(row.device_id) : null,
      surface: row.surface ? String(row.surface) : null,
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
