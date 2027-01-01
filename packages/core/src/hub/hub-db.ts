import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  HUB_WRITER_PROTOCOL_VERSION,
  openTekonDatabase,
  type TekonDatabase,
} from '../db/connection.js';
import { parseJsonObjectStrict } from '../db/json-strict.js';
import { TekonDomainError } from '../workflow/errors.js';
import { isProcessAlive, readHubLock, resolveHubLockPath } from './hub-lock.js';
import {
  isCanonicalReassignReservationId,
  isCrossTargetCollisionRow,
  quarantineForeignOrCrossTargetRowsInTx,
  type RawOutboxRowForCollision,
} from './outbox-collision.js';

export const HUB_SCHEMA_VERSION = 8;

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

export function openHubDatabase(
  options: { userHome?: string; dbPath?: string; readonly?: boolean; skipHubLockCheck?: boolean } = {},
): TekonDatabase {
  const dbPath = options.dbPath ?? resolveHubDbPath(options.userHome);
  const isMemory = dbPath === ':memory:' || dbPath.startsWith('file::memory:');
  if (!isMemory && !options.readonly) {
    ensurePrivateDir(join(dbPath, '..'));
  }
  const db = openTekonDatabase({
    filename: dbPath,
    role: 'hub',
    readonly: options.readonly,
  });
  if (!isMemory && !options.readonly) {
    ensurePrivateFileMode(dbPath);
  }
  if (!options.readonly) {
    migrateHubDatabase(db, {
      userHome: options.userHome,
      skipHubLockCheck: options.skipHubLockCheck || isMemory,
    });
  }
  return db;
}

export function migrateHubDatabase(
  db: TekonDatabase,
  options: { userHome?: string; skipHubLockCheck?: boolean } = {},
): void {
  // Exclusive upgrade gate ONLY when upgrading an existing pre-v6 file DB (never leave fresh/current WAL connections in EXCLUSIVE mode!)
  const isFileDb =
    !db.isReadOnlyConnection &&
    db.filenamePath !== ':memory:' &&
    !db.filenamePath.startsWith('file::memory:');
  let needsUpgrade = false;
  const preHasMig = db
    .prepare("select 1 from sqlite_master where type = 'table' and name = 'hub_schema_migrations'")
    .get();
  if (preHasMig) {
    const verRow = db
      .prepare('select max(version) as max_ver from hub_schema_migrations')
      .get() as { max_ver: number | null } | undefined;
    const ver = verRow?.max_ver ?? 0;
    if (ver > HUB_SCHEMA_VERSION) {
      throw new TekonDomainError(
        'SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN',
        `SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN: Hub DB 版本 (${ver}) 高于当前程序支持版本 (${HUB_SCHEMA_VERSION})，禁止降级打开。`,
        409,
        { dbVersion: ver, supportedVersion: HUB_SCHEMA_VERSION },
      );
    }
    needsUpgrade = ver > 0 && ver < HUB_SCHEMA_VERSION;
  }

  let heldExclusiveLockingMode = false;
  if (isFileDb && needsUpgrade && !options.skipHubLockCheck) {
    const lockPath = resolveHubLockPath(options.userHome);
    const lockInfo = readHubLock(lockPath);
    if (lockInfo && lockInfo.pid !== process.pid && isProcessAlive(lockInfo.pid)) {
      throw new TekonDomainError(
        'UPGRADE_REQUIRES_EXCLUSIVE_SHUTDOWN',
        `UPGRADE_REQUIRES_EXCLUSIVE_SHUTDOWN: 检测到旧版 Hub 进程 (PID ${lockInfo.pid}) 仍在运行，请先停止该进程后再升级至 Hub Schema v${HUB_SCHEMA_VERSION}。`,
        409,
        { existingPid: lockInfo.pid, lockPath },
      );
    }
    try {
      const ckptRows = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy?: number }>;
      if (ckptRows.some((r) => Number(r.busy ?? 0) !== 0)) {
        throw new TekonDomainError(
          'UPGRADE_REQUIRES_EXCLUSIVE_SHUTDOWN',
          'UPGRADE_REQUIRES_EXCLUSIVE_SHUTDOWN: Hub DB 仍存在未关闭的并发 WAL 连接，请停止旧进程后再升级。',
          409,
        );
      }
      db.pragma('locking_mode = EXCLUSIVE');
      heldExclusiveLockingMode = true;
    } catch (err) {
      if (err instanceof TekonDomainError) throw err;
      throw new TekonDomainError(
        'UPGRADE_REQUIRES_EXCLUSIVE_SHUTDOWN',
        `UPGRADE_REQUIRES_EXCLUSIVE_SHUTDOWN: Hub DB 无法获取独占升级锁 (${err instanceof Error ? err.message : String(err)})，请关闭所有旧版 Hub/CLI 连接后重试。`,
        409,
      );
    }
  }

  const migrate = db.transaction(() => {
    // Forward-version downgrade guard INSIDE exclusive transaction (closes A-MF-24!)
    const hasMigrationsTable = db
      .prepare(
        "select 1 from sqlite_master where type = 'table' and name = 'hub_schema_migrations'",
      )
      .get();
    if (hasMigrationsTable) {
      const preRow = db
        .prepare('select max(version) as max_ver from hub_schema_migrations')
        .get() as { max_ver: number | null } | undefined;
      const preVer = preRow?.max_ver ?? 0;
      if (preVer > HUB_SCHEMA_VERSION) {
        throw new TekonDomainError(
          'SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN',
          `SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN: Hub DB 版本 (${preVer}) 高于当前程序支持版本 (${HUB_SCHEMA_VERSION})，禁止降级打开。`,
          409,
          { dbVersion: preVer, supportedVersion: HUB_SCHEMA_VERSION },
        );
      }
    }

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

      -- Hub Schema v8 (M4-G1: thin orchestrator conversation storage)
      create table if not exists hub_orchestrator_sessions (
        id text primary key,
        project_id text not null,
        owner_principal_id text not null,
        active_run_id text,
        surface text not null default 'web',
        im_channel text,
        im_chat_id text,
        im_binding_id text,
        title text not null,
        status text not null default 'active',
        created_at text not null,
        updated_at text not null
      );
      create index if not exists idx_hub_orch_sessions_project
        on hub_orchestrator_sessions(project_id, status, updated_at desc);
      create index if not exists idx_hub_orch_sessions_im_chat
        on hub_orchestrator_sessions(im_channel, im_chat_id, project_id, status);

      create table if not exists hub_orchestrator_turns (
        id text primary key,
        session_id text not null references hub_orchestrator_sessions(id) on delete cascade,
        seq integer not null,
        role text not null,
        surface text not null default 'web',
        actor_principal_id text,
        linked_run_id text,
        intent_kind text,
        content text not null,
        metadata_json text not null default '{}',
        created_at text not null,
        unique(session_id, seq)
      );
      create index if not exists idx_hub_orch_turns_session_seq
        on hub_orchestrator_turns(session_id, seq desc);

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

    // -----------------------------------------------------------------------
    // Hub Schema v6 (M4-G4: Worker First-Class Placement & Integrity)
    // -----------------------------------------------------------------------
    addColumnIfMissing('hub_worker_jobs', 'managed_by', "text not null default 'manual'");
    addColumnIfMissing('hub_worker_jobs', 'legacy_migrated', 'integer not null default 0');
    addColumnIfMissing('hub_worker_jobs', 'workspace_db_id', 'text');
    addColumnIfMissing('hub_worker_jobs', 'owner_workspace_db_id', 'text');
    addColumnIfMissing('hub_worker_jobs', 'anchor_committed', 'integer not null default 1');
    addColumnIfMissing('hub_worker_jobs', 'dispatch_key', 'text');
    addColumnIfMissing('hub_worker_jobs', 'placement_json', 'text');
    addColumnIfMissing('hub_worker_jobs', 'required_labels_json', 'text');
    addColumnIfMissing('hub_worker_jobs', 'expected_run_execution_epoch', 'integer');
    addColumnIfMissing('hub_worker_jobs', 'verified_write_scope_sha256', 'text');
    addColumnIfMissing('hub_worker_jobs', 'writeback_started_at', 'text');
    addColumnIfMissing('hub_worker_jobs', 'writeback_deadline_at', 'text');
    addColumnIfMissing('hub_worker_jobs', 'queue_ttl_remaining_ms', 'integer');
    addColumnIfMissing('hub_worker_jobs', 'active_execution_token', 'text');
    addColumnIfMissing('hub_worker_jobs', 'cancel_source', 'text');
    addColumnIfMissing('hub_worker_jobs', 'stop_acked_attempt', 'integer');
    addColumnIfMissing('hub_worker_jobs', 'stop_acked_lease_id', 'text');
    addColumnIfMissing('hub_worker_jobs', 'stop_acked_stop_generation', 'integer');
    addColumnIfMissing('hub_worker_jobs', 'stop_acked_at', 'text');
    db.exec(`
      create unique index if not exists idx_hub_worker_jobs_dispatch_key
        on hub_worker_jobs(dispatch_key)
        where dispatch_key is not null;
    `);

    addColumnIfMissing('hub_worker_reassign_intents', 'reservation_state', 'integer not null default 0');
    addColumnIfMissing('hub_worker_reassign_intents', 'legacy_migrated', 'integer not null default 0');

    addColumnIfMissing('hub_worker_budget_outbox', 'accounting_exception_reason', 'text');
    addColumnIfMissing('hub_worker_budget_outbox', 'accounting_exception_at', 'text');
    addColumnIfMissing('hub_worker_budget_outbox', 'accounting_exception_acked_at', 'text');
    addColumnIfMissing('hub_worker_budget_outbox', 'accounting_exception_acked_by', 'text');
    addColumnIfMissing('hub_worker_budget_outbox', 'accounting_exception_acked_by_kind', 'text');
    addColumnIfMissing('hub_worker_budget_outbox', 'accounting_exception_ack_reason', 'text');
    addColumnIfMissing('hub_worker_budget_outbox', 'notification_id', 'text');
    addColumnIfMissing('hub_worker_budget_outbox', 'notification_conflict_evidence_json', 'text');
    addColumnIfMissing('hub_worker_budget_outbox', 'notification_exception_reason', 'text');

    db.exec(`
      create table if not exists hub_meta (
        id integer primary key check (id = 1),
        snapshot_lock_domain_id text not null,
        snapshot_lock_domain_path text not null,
        min_writer_schema_version integer not null default 8,
        upgraded_by_version text not null,
        created_at text not null
      );

      create table if not exists hub_worker_job_attempts (
        job_id text not null references hub_worker_jobs(id) on delete cascade,
        attempt integer not null,
        worker_id text,
        lease_id text,
        reservation_id text not null,
        requires_approval integer not null default 0,
        execution_token_hash text,
        legacy_pre_upgrade_lease_id text,
        started_proof_at text,
        queued_at text not null,
        initial_queue_ttl_ms integer not null,
        frozen_in_epoch integer,
        unfrozen_after_epoch integer not null default 0,
        reservation_state integer,
        dispatch_admitted integer,
        ever_dispatch_admitted integer,
        executed integer,
        legacy_migrated integer not null default 0,
        legacy_ack_at text,
        stop_requested_generation integer,
        stop_requested_at text,
        stop_acked_generation integer,
        stop_acked_at text,
        stop_exit_verified integer not null default 0,
        operator_exit_acked_at text,
        stop_acked_tokens_json text,
        stop_acked_cost_json text,
        stop_acked_tokens_state text,
        stop_acked_cost_state text,
        stop_acked_pricing_json text,
        diagnostic_code text,
        claimed_queue_remaining_ms integer,
        partial_unfreeze_at text,
        created_at text not null,
        updated_at text not null,
        primary key (job_id, attempt)
      );
      create index if not exists idx_hub_worker_job_attempts_job
        on hub_worker_job_attempts(job_id, attempt);

      create table if not exists hub_worker_pending_classification_accounting (
        idempotency_key text primary key,
        project_id text not null,
        run_id text not null,
        job_id text not null,
        attempt integer not null,
        lease_id text,
        accounting_action text not null check (
          accounting_action in (
            'enqueue_outbox',
            'no_accounting_required',
            'verify_zero_reservation_admitted',
            'verify_zero_reservation_executed'
          )
        ),
        invocation_id text,
        reservation_id text,
        source text,
        attempt_units integer not null default 0,
        reassignment_units integer not null default 0,
        usage_json text,
        unknown_reason text,
        executed integer,
        reservation_state integer,
        dispatch_admitted integer,
        source_event text not null,
        created_at text not null,
        resolved_at text,
        resolution_kind text
      );
      create index if not exists idx_hub_worker_pending_class_job
        on hub_worker_pending_classification_accounting(job_id, resolved_at);

      create table if not exists hub_worker_outbox_quarantined_keys (
        idempotency_key text primary key not null,
        conflict_key text not null,
        detected_at text not null
      );

      create table if not exists hub_worker_outbox_notification_blocks (
        idempotency_key text primary key not null,
        block_reason text not null check (
          block_reason in (
            'SOURCE_EVENT_MISSING',
            'SOURCE_EVENT_CORRUPT',
            'PROJECT_LINK_REVIEW_PENDING',
            'HUB_JOB_PAYLOAD_CORRUPT'
          )
        ),
        observed_notification_id text,
        detail_json text,
        blocked_at text not null,
        updated_at text not null
      );
    `);

    // -----------------------------------------------------------------------
    // Hub Schema v7 (M4-G2: Orchestrator Principal, Attempt Diagnostics & Indexed Audit)
    // -----------------------------------------------------------------------
    addColumnIfMissing('hub_worker_job_attempts', 'diagnostic_code', 'text');
    addColumnIfMissing('hub_worker_job_attempts', 'claimed_queue_remaining_ms', 'integer');
    addColumnIfMissing('hub_worker_job_attempts', 'partial_unfreeze_at', 'text');
    addColumnIfMissing('hub_audit_events', 'dedup_key', 'text');
    db.exec(`
      create unique index if not exists idx_hub_audit_dedup_key
        on hub_audit_events(dedup_key)
        where dedup_key is not null;
      create index if not exists idx_hub_audit_principal
        on hub_audit_events(principal_id, created_at desc, id desc);
      create index if not exists idx_hub_audit_type_project
        on hub_audit_events(type, project_id, created_at desc, id desc);
    `);

    const nowIso = new Date().toISOString();

    const hubMetaExists = db.prepare('select 1 from hub_meta where id = 1').get();
    if (!hubMetaExists) {
      db.prepare(
        `insert into hub_meta
         (id, snapshot_lock_domain_id, snapshot_lock_domain_path, min_writer_schema_version, upgraded_by_version, created_at)
         values (1, ?, ?, ?, ?, ?)`,
      ).run(
        db.snapshotLockDomainId ?? `snapdom_hub_${randomUUID()}`,
        db.snapshotLockDomainPath ?? db.filenamePath ?? ':memory:',
        HUB_SCHEMA_VERSION,
        '0.53.0',
        nowIso,
      );
    } else {
      db.prepare(
        `update hub_meta
         set min_writer_schema_version = ?, upgraded_by_version = ?
         where id = 1 and min_writer_schema_version < ?`,
      ).run(HUB_SCHEMA_VERSION, '0.53.0', HUB_SCHEMA_VERSION);
    }

    // Re-check Hub schema version INSIDE exclusive transaction before historical migrations!
    const insideVerRow = db
      .prepare('select max(version) as max_ver from hub_schema_migrations')
      .get() as { max_ver: number | null } | undefined;
    const lockedPrevMaxVersion = insideVerRow?.max_ver ?? 0;
    if (lockedPrevMaxVersion > HUB_SCHEMA_VERSION) {
      throw new TekonDomainError(
        'SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN',
        `SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN: Hub DB 版本 (${lockedPrevMaxVersion}) 高于当前程序支持版本 (${HUB_SCHEMA_VERSION})，禁止降级打开。`,
        409,
        { dbVersion: lockedPrevMaxVersion, supportedVersion: HUB_SCHEMA_VERSION },
      );
    }

    // Strict 3-step v5 -> v6 migration (ONLY when upgrading from < 6 — NEVER re-run on v6 -> v7!)
    if (lockedPrevMaxVersion > 0 && lockedPrevMaxVersion < 6) {
      migrateHubV5ToV6Data(db, nowIso);
    }

    // Install Hub integrity & read-only quarantine triggers + universal v8 writer-protocol triggers
    installHubV8Triggers(db);

    db.prepare(
      'insert or ignore into hub_schema_migrations (version, applied_at) values (?, ?)',
    ).run(HUB_SCHEMA_VERSION, nowIso);
  });
  try {
    migrate.exclusive();
  } catch (err) {
    if (err instanceof TekonDomainError && err.code === 'SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN') {
      throw err;
    }
    if (heldExclusiveLockingMode) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
      throw new TekonDomainError(
        'UPGRADE_REQUIRES_EXCLUSIVE_SHUTDOWN',
        `UPGRADE_REQUIRES_EXCLUSIVE_SHUTDOWN: Hub DB 独占升级失败 (${err instanceof Error ? err.message : String(err)})。`,
        409,
      );
    }
    throw err;
  } finally {
    if (heldExclusiveLockingMode && !db.isClosed()) {
      try {
        db.pragma('locking_mode = NORMAL');
        // In SQLite WAL mode, transitioning EXCLUSIVE -> NORMAL requires a write transaction to release the OS lock!
        db.transaction(() => {}).immediate();
      } catch {
        // ignore
      }
    }
  }
}

function migrateHubV5ToV6Data(db: TekonDatabase, nowIso: string): void {
  // Step 1a: Mark legacy v5 jobs & backfill cancel_source strictly from hub_audit_events (never guess from attention_reason)
  db.prepare(
    `update hub_worker_jobs
     set legacy_migrated = 1,
         workspace_db_id = null,
         owner_workspace_db_id = null`,
  ).run();

  const legacyJobs = db
    .prepare(
      `select id, project_id, run_id, status, attempt, assigned_worker_id, lease_id,
              target_worker_id, requires_write, budget_reservation_attempted,
              dispatch_admitted, last_progress_at, created_at, updated_at
       from hub_worker_jobs`,
    )
    .all() as Array<{
      id: string;
      project_id: string;
      run_id: string;
      status: string;
      attempt: number;
      assigned_worker_id: string | null;
      lease_id: string | null;
      target_worker_id: string | null;
      requires_write: number;
      budget_reservation_attempted: number | null;
      dispatch_admitted: number | null;
      last_progress_at: string | null;
      created_at: string;
      updated_at: string;
    }>;

  const cancelAudits = db
    .prepare(
      `select project_id, payload from hub_audit_events
       where type = 'hub.worker.job_cancelled'`,
    )
    .all() as Array<{ project_id: string | null; payload: string }>;

  const cancelSourceByTriple = new Map<string, 'run_cancel' | 'operator' | 'conflict'>();
  for (const ev of cancelAudits) {
    const parsed = parseJsonObjectStrict(ev.payload);
    if (!parsed.ok) continue;
    const jobId = parsed.value.jobId;
    const runId = parsed.value.runId;
    const attempt = parsed.value.attempt;
    if (typeof jobId !== 'string' || typeof runId !== 'string' || typeof attempt !== 'number') {
      continue;
    }
    const key = `${ev.project_id ?? ''}\0${jobId}\0${runId}\0${attempt}`;
    const kind: 'run_cancel' | 'operator' =
      parsed.value.cascadedFromRun === true ? 'run_cancel' : 'operator';
    const prev = cancelSourceByTriple.get(key);
    if (prev && prev !== kind) {
      cancelSourceByTriple.set(key, 'conflict');
    } else {
      cancelSourceByTriple.set(key, kind);
    }
  }

  const defaultQueueTtlMs = 10 * 60 * 1000;
  for (const job of legacyJobs) {
    if (job.status === 'cancelled') {
      const key = `${job.project_id}\0${job.id}\0${job.run_id}\0${job.attempt}`;
      const src = cancelSourceByTriple.get(key);
      if (src === 'run_cancel' || src === 'operator') {
        db.prepare('update hub_worker_jobs set cancel_source = ? where id = ?').run(src, job.id);
      }
    }

    const totalAttempts = Math.max(1, Number.isSafeInteger(job.attempt) ? job.attempt : 1);
    const queuedAt = job.updated_at || job.created_at || nowIso;
    const validResState =
      job.budget_reservation_attempted === 0 ||
      job.budget_reservation_attempted === 1 ||
      job.budget_reservation_attempted === 2
        ? job.budget_reservation_attempted
        : null;
    const validDispatched =
      job.dispatch_admitted === 0 || job.dispatch_admitted === 1
        ? job.dispatch_admitted
        : null;

    // Conservative requires_approval for migrated attempts
    let reqApproval = 0;
    if (job.requires_write === 1) {
      if (!job.target_worker_id) {
        reqApproval = 1;
      } else {
        const wRow = db
          .prepare('select trust_zone, revoked_at from hub_workers where id = ?')
          .get(job.target_worker_id) as
          | { trust_zone: string; revoked_at: string | null }
          | undefined;
        if (!wRow || wRow.revoked_at !== null || wRow.trust_zone !== 'local') {
          reqApproval = 1;
        }
      }
    }

    for (let a = 1; a <= totalAttempts; a += 1) {
      const isCurrent = a === totalAttempts;
      const isRunning = isCurrent && job.status === 'running';
      const isQueuedOrLeased = isCurrent && (job.status === 'queued' || job.status === 'leased');
      const isActiveLease = isCurrent && (job.status === 'leased' || job.status === 'running');

      const workerId = isCurrent ? job.assigned_worker_id : null;
      const leaseId = isCurrent ? job.lease_id : null;
      const legacyPreUpgradeLeaseId = isActiveLease ? job.lease_id : null;
      const resState = isCurrent ? validResState : null;
      const dispAdmitted = isCurrent ? validDispatched : null;
      const everDispAdmitted = isCurrent ? validDispatched : null;
      const executed = isRunning ? 1 : isQueuedOrLeased ? 0 : null;
      const startedProofAt = isCurrent && job.last_progress_at ? job.last_progress_at : null;
      const reservationId = `wres:${job.id}:a${a}:inv1`;

      db.prepare(
        `insert or ignore into hub_worker_job_attempts (
          job_id, attempt, worker_id, lease_id, reservation_id, requires_approval,
          legacy_pre_upgrade_lease_id, started_proof_at, queued_at, initial_queue_ttl_ms,
          reservation_state, dispatch_admitted, ever_dispatch_admitted, executed,
          legacy_migrated, created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      ).run(
        job.id,
        a,
        workerId,
        leaseId,
        reservationId,
        reqApproval,
        legacyPreUpgradeLeaseId,
        startedProofAt,
        queuedAt,
        defaultQueueTtlMs,
        resState,
        dispAdmitted,
        everDispAdmitted,
        executed,
        job.created_at || nowIso,
        nowIso,
      );
    }
  }

  // Step 1b: Mark legacy v5 reassign intents
  db.prepare(
    `update hub_worker_reassign_intents
     set legacy_migrated = 1,
         reservation_state = case
           when status = 'committed' then 2
           when status in ('aborted', 'pending') then 1
           else 0
         end`,
  ).run();

  // Step 2: Classify ALL existing hub_worker_budget_outbox rows via shared isCrossTargetCollisionRow
  const allOutboxRows = db
    .prepare(
      `select rowid, idempotency_key, project_id, run_id, job_id, attempt,
              invocation_id, reservation_id, source, attempt_units, reassignment_units,
              unknown_reason, settled_at, accounting_exception_reason
       from hub_worker_budget_outbox`,
    )
    .all() as RawOutboxRowForCollision[];

  const quarantinedRowIds = new Set<number>();
  for (const row of allOutboxRows) {
    if (isCrossTargetCollisionRow(db, row)) {
      if (row.rowid !== undefined) quarantinedRowIds.add(row.rowid);
      quarantineForeignOrCrossTargetRowsInTx(db, [row], null, nowIso);
    }
  }

  // Step 3: Backfill unknown_reason = 'MAYBE_UNPERSISTED' ONLY on non-colliding, non-quarantined
  // historical unsettled reassign release rows that satisfy the FULL T689 reassign release identity check
  for (const row of allOutboxRows) {
    if (row.rowid !== undefined && quarantinedRowIds.has(row.rowid)) continue;
    if (row.idempotency_key === null) continue;
    if (
      row.source !== 'release_reservation' ||
      row.invocation_id !== 'reassign' ||
      row.settled_at !== null ||
      row.unknown_reason !== null ||
      row.attempt_units !== 0 ||
      row.reassignment_units !== 0 ||
      row.reservation_id === null
    ) {
      continue;
    }
    if (isCrossTargetCollisionRow(db, row)) continue;

    const job = db
      .prepare('select id, project_id, run_id, attempt from hub_worker_jobs where id = ?')
      .get(row.job_id) as
      | { id: string; project_id: string; run_id: string; attempt: number }
      | undefined;
    if (!job) continue;

    const intent = db
      .prepare(
        `select reservation_id, project_id, run_id, job_id, expected_attempt, next_attempt,
                status, legacy_migrated, reservation_state
         from hub_worker_reassign_intents
         where reservation_id = ?`,
      )
      .get(row.reservation_id) as
      | {
          reservation_id: string;
          project_id: string;
          run_id: string;
          job_id: string;
          expected_attempt: number;
          next_attempt: number;
          status: string;
          legacy_migrated: number;
          reservation_state: number;
        }
      | undefined;
    if (!intent) continue;

    const validReassignRelease =
      intent.legacy_migrated === 1 &&
      intent.reservation_state === 1 &&
      (intent.status === 'aborted' || intent.status === 'pending') &&
      Number.isSafeInteger(intent.next_attempt) &&
      intent.next_attempt >= 2 &&
      intent.next_attempt <= job.attempt + 1 &&
      intent.expected_attempt === intent.next_attempt - 1 &&
      isCanonicalReassignReservationId(intent.reservation_id, intent.job_id, intent.next_attempt) &&
      row.project_id === intent.project_id &&
      row.run_id === intent.run_id &&
      row.job_id === intent.job_id &&
      row.attempt === intent.next_attempt &&
      row.reservation_id === intent.reservation_id &&
      row.idempotency_key === `orphan_release:${intent.reservation_id}` &&
      job.project_id === intent.project_id &&
      job.run_id === intent.run_id;

    if (!validReassignRelease) continue;

    db.prepare(
      `update hub_worker_budget_outbox
       set unknown_reason = 'MAYBE_UNPERSISTED'
       where idempotency_key = ?
         and unknown_reason is null
         and settled_at is null
         and not exists (
           select 1 from hub_worker_outbox_quarantined_keys q
           where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
         )`,
    ).run(row.idempotency_key);
  }
}

function installHubV8Triggers(db: TekonDatabase): void {
  // 1. Unanchored or frozen job claim guard
  db.exec(`
    drop trigger if exists trg_hub_v6_unanchored_claim;
    create trigger trg_hub_v6_unanchored_claim
    before update of status on hub_worker_jobs
    when NEW.status = 'leased'
      and OLD.status = 'queued'
      and (NEW.anchor_committed != 1 or NEW.queue_ttl_remaining_ms is not null)
    begin
      select raise(abort, 'HUB_SCHEMA_V6_UNANCHORED_OR_FROZEN_CLAIM');
    end;
  `);

  // 2. hub_worker_budget_outbox NULL-key forbidden insert + quarantined/NULL-key read-only triggers
  db.exec(`
    drop trigger if exists trg_outbox_no_null_key_insert;
    create trigger trg_outbox_no_null_key_insert
    before insert on hub_worker_budget_outbox
    when NEW.idempotency_key is null
    begin
      select raise(abort, 'HUB_OUTBOX_NULL_IDEMPOTENCY_KEY_FORBIDDEN');
    end;

    drop trigger if exists trg_outbox_quarantined_no_update;
    create trigger trg_outbox_quarantined_no_update
    before update on hub_worker_budget_outbox
    begin
      select case when OLD.idempotency_key is null
        or NEW.idempotency_key is null
        or exists (
          select 1 from hub_worker_outbox_quarantined_keys q
          where q.idempotency_key = OLD.idempotency_key
        )
        then raise(abort, 'HUB_OUTBOX_QUARANTINED_KEY_READONLY')
      end;
    end;

    drop trigger if exists trg_outbox_quarantined_no_delete;
    create trigger trg_outbox_quarantined_no_delete
    before delete on hub_worker_budget_outbox
    begin
      select case when OLD.idempotency_key is null
        or exists (
          select 1 from hub_worker_outbox_quarantined_keys q
          where q.idempotency_key = OLD.idempotency_key
        )
        then raise(abort, 'HUB_OUTBOX_QUARANTINED_KEY_READONLY')
      end;
    end;

    drop trigger if exists trg_quarantined_keys_no_update;
    create trigger trg_quarantined_keys_no_update
    before update on hub_worker_outbox_quarantined_keys
    begin
      select raise(abort, 'HUB_QUARANTINED_KEYS_APPEND_ONLY');
    end;

    drop trigger if exists trg_quarantined_keys_no_delete;
    create trigger trg_quarantined_keys_no_delete
    before delete on hub_worker_outbox_quarantined_keys
    begin
      select raise(abort, 'HUB_QUARANTINED_KEYS_APPEND_ONLY');
    end;
  `);

  // 3. Universal v8 writer-protocol triggers across ALL non-sqlite_* user tables
  // Drop legacy v6/v7 writer triggers first while preserving domain/quarantine triggers.
  const oldWriterTriggers = db
    .prepare(
      "select name from sqlite_master where type = 'trigger' and (name like 'trg_v6_writer_%' or name like 'trg_v7_writer_%')",
    )
    .all() as Array<{ name: string }>;
  for (const { name } of oldWriterTriggers) {
    db.exec(`drop trigger if exists "${name.replace(/"/gu, '""')}";`);
  }

  const tables = db
    .prepare(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite_%'",
    )
    .all() as Array<{ name: string }>;

  for (const { name } of tables) {
    const safeIdent = name.replace(/"/gu, '""');
    for (const op of ['insert', 'update', 'delete'] as const) {
      const trigName = `trg_v8_writer_${op}_${name}`.replace(/"/gu, '""');
      db.exec(`
        drop trigger if exists "${trigName}";
        create trigger "${trigName}"
        before ${op} on "${safeIdent}"
        when tekon_hub_writer_protocol_version() < ${HUB_WRITER_PROTOCOL_VERSION}
        begin
          select raise(abort, 'HUB_SCHEMA_V8_WRITER_REQUIRED');
        end;
      `);
    }
  }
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
    dedupKey?: string | null;
  },
): HubAuditEventRecord {
  const streamId = input.streamId ?? 'hub';
  const dedupKey = input.dedupKey?.trim() || null;
  const tx = db.transaction(() => {
    if (dedupKey) {
      const existing = db
        .prepare('select * from hub_audit_events where dedup_key = ?')
        .get(dedupKey) as Record<string, unknown> | undefined;
      if (existing) {
        return {
          id: String(existing.id),
          streamId: String(existing.stream_id),
          type: String(existing.type),
          principalId: existing.principal_id ? String(existing.principal_id) : null,
          principalKind: existing.principal_kind ? String(existing.principal_kind) : null,
          projectId: existing.project_id ? String(existing.project_id) : null,
          deviceId: existing.device_id ? String(existing.device_id) : null,
          surface: existing.surface ? String(existing.surface) : null,
          payload: JSON.parse(String(existing.payload ?? '{}')) as Record<string, unknown>,
          prevHash: existing.prev_hash ? String(existing.prev_hash) : null,
          hash: String(existing.hash),
          createdAt: String(existing.created_at),
        };
      }
    }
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
       (id, stream_id, type, principal_id, principal_kind, project_id, device_id, surface, payload, dedup_key, prev_hash, hash, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        dedupKey,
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
  options: {
    streamId?: string;
    projectId?: string;
    projectIds?: string[] | ['*'];
    principalId?: string;
    principalKind?: string;
    type?: string;
    targetPath?: string;
    cursor?: { createdAt: string; id: string };
    limit?: number;
  } = {},
): HubAuditEventRecord[] {
  const streamId = options.streamId ?? 'hub';
  const limit = Math.max(1, Math.min(options.limit ?? 200, 1000));
  const where: string[] = ['stream_id = ?'];
  const params: unknown[] = [streamId];

  if (options.principalId) {
    where.push('principal_id = ?');
    params.push(options.principalId);
  }
  if (options.principalKind) {
    where.push('principal_kind = ?');
    params.push(options.principalKind);
  }
  if (options.type) {
    where.push('type = ?');
    params.push(options.type);
  }
  if (options.projectId) {
    where.push('project_id = ?');
    params.push(options.projectId);
  } else if (options.projectIds && !options.projectIds.includes('*')) {
    if (options.projectIds.length === 0) return [];
    const placeholders = options.projectIds.map(() => '?').join(', ');
    where.push(`project_id in (${placeholders})`);
    params.push(...options.projectIds);
  }
  if (options.targetPath) {
    where.push("json_extract(payload, '$.targetPath') = ?");
    params.push(options.targetPath);
  }
  if (options.cursor) {
    where.push('(created_at < ? or (created_at = ? and id < ?))');
    params.push(options.cursor.createdAt, options.cursor.createdAt, options.cursor.id);
  }

  params.push(limit);
  const rows = db
    .prepare(
      `select * from hub_audit_events
       where ${where.join(' and ')}
       order by created_at desc, id desc
       limit ?`,
    )
    .all(...params) as Array<Record<string, unknown>>;

  return rows.map((row) => ({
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
