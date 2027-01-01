import { randomUUID } from 'node:crypto';

import {
  PROJECT_WRITER_PROTOCOL_VERSION,
  type TekonDatabase,
} from './connection.js';
import { parseJsonObjectStrict } from './json-strict.js';
import { TekonDomainError } from '../workflow/errors.js';

export const PROJECT_SCHEMA_VERSION = 14;
const WORK_USABLE_SCHEMA_VERSION = PROJECT_SCHEMA_VERSION;

function assertIntegrityOk(db: TekonDatabase): void {
  const rows = db.pragma('integrity_check') as unknown;
  const values = Array.isArray(rows)
    ? rows.map((row) =>
        typeof row === 'object' && row !== null
          ? String((row as Record<string, unknown>).integrity_check ?? '')
          : String(row),
      )
    : [String(rows)];
  if (values.some((value) => value !== 'ok')) {
    throw new Error(
      `SQLite integrity_check failed: ${values.join(', ')}`,
    );
  }
}


export function migrateDatabase(db: TekonDatabase): void {
  // Exclusive upgrade gate ONLY when upgrading an existing pre-v13 file DB (never leave fresh/current WAL connections in EXCLUSIVE mode!)
  const isFileDb =
    !db.isReadOnlyConnection &&
    db.filenamePath !== ':memory:' &&
    !db.filenamePath.startsWith('file::memory:');
  let needsUpgrade = false;
  if (isFileDb) {
    const hasMig = db
      .prepare("select 1 from sqlite_master where type = 'table' and name = 'schema_migrations'")
      .get();
    if (hasMig) {
      const r = db
        .prepare('select max(version) as max_ver from schema_migrations')
        .get() as { max_ver: number | null } | undefined;
      const v = r?.max_ver ?? 0;
      if (v > PROJECT_SCHEMA_VERSION) {
        throw new TekonDomainError(
          'SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN',
          `SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN: Project DB 版本 (${v}) 高于当前程序支持版本 (${PROJECT_SCHEMA_VERSION})，禁止降级打开。`,
          409,
          { dbVersion: v, supportedVersion: PROJECT_SCHEMA_VERSION },
        );
      }
      needsUpgrade = v > 0 && v < PROJECT_SCHEMA_VERSION;
    }
  }
  let heldExclusive = false;
  if (needsUpgrade) {
    try {
      // Drain existing WAL readers/writers before acquiring EXCLUSIVE upgrade lock
      const ckptRows = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy?: number }>;
      if (ckptRows.some((r) => Number(r.busy ?? 0) !== 0)) {
        throw new TekonDomainError(
          'UPGRADE_REQUIRES_EXCLUSIVE_SHUTDOWN',
          'UPGRADE_REQUIRES_EXCLUSIVE_SHUTDOWN: Project DB 仍存在未关闭的并发 WAL 连接，请停止所有旧进程后再升级。',
          409,
        );
      }
      db.pragma('locking_mode = EXCLUSIVE');
      heldExclusive = true;
    } catch (err) {
      if (err instanceof TekonDomainError) throw err;
      throw new TekonDomainError(
        'UPGRADE_REQUIRES_EXCLUSIVE_SHUTDOWN',
        `UPGRADE_REQUIRES_EXCLUSIVE_SHUTDOWN: Project DB 无法获取独占升级锁 (${err instanceof Error ? err.message : String(err)})。`,
        409,
      );
    }
  }

  const migrate = db.transaction(() => {
    assertIntegrityOk(db);
    db.pragma('defer_foreign_keys = ON');

    // Forward-version downgrade guard INSIDE exclusive transaction (before any DDL write)
    const hasMigrationsTable = db
      .prepare(
        "select 1 from sqlite_master where type = 'table' and name = 'schema_migrations'",
      )
      .get();
    let prevMaxVersion = 0;
    if (hasMigrationsTable) {
      const row = db
        .prepare('select max(version) as max_ver from schema_migrations')
        .get() as { max_ver: number | null } | undefined;
      prevMaxVersion = row?.max_ver ?? 0;
      if (prevMaxVersion > PROJECT_SCHEMA_VERSION) {
        throw new TekonDomainError(
          'SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN',
          `SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN: Project DB 版本 (${prevMaxVersion}) 高于当前程序支持版本 (${PROJECT_SCHEMA_VERSION})，禁止降级打开。`,
          409,
          { dbVersion: prevMaxVersion, supportedVersion: PROJECT_SCHEMA_VERSION },
        );
      }
    }

    db.exec(`
      create table if not exists schema_migrations (
        version integer primary key,
        applied_at text not null
      );

      create table if not exists demands (
        id text primary key,
        title text not null,
        body text not null,
        source text,
        created_at text not null
      );

      create table if not exists projects (
        id text primary key,
        name text not null,
        repo_path text not null,
        created_at text not null
      );

      create table if not exists workflow_instances (
        id text primary key,
        project_id text not null references projects(id),
        demand_id text not null references demands(id),
        status text not null,
        kind text not null default 'workflow',
        allow_dirty_base integer not null default 0,
        plan_snapshot text,
        plan_digest text,
        current_node_id text,
        created_at text not null,
        updated_at text not null
      );

      create table if not exists phases (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        name text not null,
        status text not null,
        phase_order integer not null,
        created_at text not null,
        updated_at text not null
      );

      create table if not exists nodes (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        phase_id text references phases(id) on delete set null,
        role text not null,
        status text not null,
        workspace text not null default 'worktree',
        inputs text not null default '[]',
        outputs text not null default '[]',
        gates text not null,
        dependencies text not null,
        created_at text not null,
        updated_at text not null
      );

      create table if not exists artifacts (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text not null references nodes(id) on delete cascade,
        type text not null,
        version integer not null,
        path text not null,
        sha256 text not null,
        size_bytes integer not null,
        summary text,
        created_at text not null,
        unique(run_id, node_id, type, version)
      );

      create table if not exists role_runs (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text not null references nodes(id) on delete cascade,
        role text not null,
        status text not null,
        started_at text not null,
        completed_at text,
        interrupted_at text
      );

      create table if not exists gate_results (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text not null references nodes(id) on delete cascade,
        gate_type text not null,
        gate_key text,
        status text not null,
        output_path text,
        duration_ms integer not null,
        retries integer not null,
        fix_attempt_id text,
        failure_classification text,
        created_at text not null
      );

      create table if not exists human_decisions (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text not null references nodes(id) on delete cascade,
        gate_result_id text references gate_results(id) on delete set null,
        status text not null,
        actor text,
        note text,
        created_at text not null,
        decided_at text
      );

      create table if not exists audit_events (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        type text not null,
        payload text not null,
        prev_hash text,
        hash text not null,
        created_at text not null
      );

      create table if not exists run_locks (
        run_id text primary key references workflow_instances(id) on delete cascade,
        locked_by text not null,
        locked_at text not null
      );

      create table if not exists worktree_leases (
        id text primary key,
        run_id text not null,
        node_id text not null,
        role text not null,
        repo_path text not null,
        worktree_path text not null,
        branch_name text not null,
        base_head text,
        created_at text not null,
        released_at text
      );

      create table if not exists delivery_pull_requests (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        branch text not null,
        base_branch text not null,
        title text not null,
        body_path text,
        remote_name text,
        remote_url text,
        status text not null,
        pr_url text,
        approved_by text,
        approved_at text,
        branch_pushed_at text,
        pr_created_at text,
        failure_stage text,
        last_error text,
        attempt_count integer not null,
        created_at text not null,
        updated_at text not null,
        unique(run_id)
      );

      create table if not exists run_provider_configs (
        run_id text primary key references workflow_instances(id) on delete cascade,
        provider text not null,
        config_summary text not null,
        created_at text not null
      );

      create table if not exists workspaces (
        id text primary key,
        root text not null,
        repo text,
        branch_policy text,
        permission_profile text,
        created_at text not null
      );

      create table if not exists sessions (
        id text primary key,
        workspace_id text not null references workspaces(id),
        title text,
        profile text not null,
        status text not null,
        run_id text,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists idx_sessions_run_id on sessions(run_id);

      create table if not exists session_events (
        id integer primary key autoincrement,
        session_id text not null references sessions(id) on delete cascade,
        seq integer not null,
        type text not null,
        version integer not null,
        timestamp text not null,
        payload text not null default '{}',
        visibility text not null default 'ui-only',
        model_visible integer not null default 0,
        source_event_seqs text not null default '[]',
        correlation_id text,
        unique(session_id, seq)
      );
      create index if not exists idx_session_events_session_seq
        on session_events(session_id, seq);

      create table if not exists jobs (
        id text primary key,
        session_id text not null references sessions(id) on delete cascade,
        kind text not null,
        status text not null,
        owner text,
        lease text,
        abort_state text not null default 'none',
        checkpoint text,
        payload text not null default '{}',
        created_at text not null,
        updated_at text not null
      );
      create index if not exists idx_jobs_status_created on jobs(status, created_at);

      create table if not exists run_admissions (
        request_id text primary key,
        envelope_version integer not null,
        envelope_hash text not null,
        run_id text not null unique references workflow_instances(id) on delete restrict,
        session_id text references sessions(id) on delete restrict,
        job_id text references jobs(id) on delete restrict,
        data_dir text not null,
        files_state text not null check(files_state in ('pending', 'ready', 'recovery_required')),
        last_error text,
        created_at text not null,
        updated_at text not null,
        check((session_id is null) = (job_id is null))
      );
      create index if not exists idx_run_admissions_run_id on run_admissions(run_id);

      create table if not exists projection_checkpoints (
        session_id text not null references sessions(id) on delete cascade,
        projection_name text not null,
        last_seq integer not null,
        updated_at text not null,
        primary key (session_id, projection_name)
      );

      create table if not exists task_attachments (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        doc_key text not null,
        title text not null,
        file_path text not null,
        sha256 text not null,
        size_bytes integer not null,
        pinned integer not null default 1,
        created_at text not null
      );
      create index if not exists idx_task_attachments_run_id on task_attachments(run_id);

      create table if not exists task_context_entries (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text,
        kind text not null,
        content text not null,
        status text not null default 'active',
        created_at text not null
      );
      create index if not exists idx_task_context_entries_run_id on task_context_entries(run_id, created_at);

      create table if not exists role_sessions (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        role_id text not null,
        driver text not null,
        provider_thread_id text,
        anchor_node_id text,
        reuse_mode text not null default 'reuse',
        window_tokens integer not null default 0,
        window_limit integer not null default 200000,
        updated_at text not null,
        unique(run_id, role_id)
      );

      create table if not exists context_archives (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text,
        kind text not null,
        title text not null,
        summary text,
        file_path text not null,
        byte_size integer not null default 0,
        mounted integer not null default 0,
        created_at text not null
      );
      create index if not exists idx_context_archives_run_id on context_archives(run_id, created_at);

      create table if not exists user_preferences (
        key text primary key,
        value_json text not null,
        updated_at text not null
      );

      create table if not exists follow_up_turns (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        role_id text not null,
        driver text not null,
        model text,
        user_text text not null,
        assistant_text text not null,
        created_at text not null
      );
      create index if not exists idx_follow_up_turns_run_id on follow_up_turns(run_id, created_at);

      -- v9: 统一执行追溯（attempts/invocations/blueprints）与跨 Agent 交接（external_tasks/evidence_items）
      create table if not exists execution_attempts (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text,
        kind text not null,
        role_id text not null,
        attempt_generation integer not null default 1,
        status text not null,
        driver text,
        model text,
        effort text,
        prompt_path text,
        prompt_sha256 text,
        context_manifest_path text,
        context_manifest_sha256 text,
        source_commit text,
        input_tokens integer,
        cached_input_tokens integer,
        cache_write_tokens integer,
        output_tokens integer,
        total_input_tokens integer,
        cache_reuse_percent integer,
        cost_usd real,
        duration_ms integer,
        error_message text,
        started_at text not null,
        completed_at text
      );
      create index if not exists idx_execution_attempts_run_id on execution_attempts(run_id, started_at);
      create index if not exists idx_execution_attempts_node_id on execution_attempts(run_id, node_id, attempt_generation);

      create table if not exists provider_invocations (
        id text primary key,
        attempt_id text not null references execution_attempts(id) on delete cascade,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text,
        driver text not null,
        model text,
        effort text,
        resume_thread_id text,
        returned_thread_id text,
        resume_fallback integer not null default 0,
        exit_code integer,
        timed_out integer not null default 0,
        cancelled integer not null default 0,
        stdout_path text,
        stderr_path text,
        input_tokens integer,
        cached_input_tokens integer,
        cache_write_tokens integer,
        output_tokens integer,
        total_input_tokens integer,
        cache_reuse_percent integer,
        cost_usd real,
        duration_ms integer,
        created_at text not null
      );
      create index if not exists idx_provider_invocations_attempt on provider_invocations(attempt_id);
      create index if not exists idx_provider_invocations_run on provider_invocations(run_id, created_at);

      create table if not exists blueprint_versions (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        version integer not null,
        source text not null,
        blueprint_json text not null,
        summary text,
        note text,
        attempt_id text,
        created_at text not null,
        unique(run_id, version)
      );
      create index if not exists idx_blueprint_versions_run on blueprint_versions(run_id, version);

      create table if not exists external_tasks (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text not null,
        attempt_id text not null,
        request_id text not null unique,
        status text not null,
        target_agent text,
        required_capabilities text not null default '[]',
        bundle_dir text not null,
        input_digest text not null,
        source_commit text,
        handoff_token_sha256 text not null,
        idempotency_key text,
        executor_identity text,
        summary text,
        result_json text,
        rejection_reason text,
        expires_at text not null,
        created_at text not null,
        submitted_at text,
        verified_at text,
        completed_at text,
        updated_at text not null
      );
      create index if not exists idx_external_tasks_run_node on external_tasks(run_id, node_id, created_at);
      create index if not exists idx_external_tasks_status on external_tasks(status, expires_at);

      create table if not exists evidence_items (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text,
        external_task_id text,
        kind text not null,
        title text not null,
        mime_type text not null,
        file_path text not null,
        sha256 text not null,
        size_bytes integer not null,
        metadata_json text not null default '{}',
        created_at text not null
      );
      create index if not exists idx_evidence_items_run on evidence_items(run_id, created_at);
      create index if not exists idx_evidence_items_external on evidence_items(external_task_id);
    `);

    addColumnIfMissing(db, 'nodes', 'inputs', "text not null default '[]'");
    addColumnIfMissing(db, 'nodes', 'outputs', "text not null default '[]'");
    addColumnIfMissing(db, 'nodes', 'node_order', 'integer not null default 0');
    addColumnIfMissing(db, 'gate_results', 'gate_key', 'text');
    addColumnIfMissing(db, 'worktree_leases', 'base_head', 'text');
    addColumnIfMissing(
      db,
      'workflow_instances',
      'kind',
      "text not null default 'workflow'",
    );
    addColumnIfMissing(
      db,
      'workflow_instances',
      'allow_dirty_base',
      'integer not null default 0',
    );
    addColumnIfMissing(
      db,
      'workflow_instances',
      'plan_snapshot',
      'text',
    );
    addColumnIfMissing(
      db,
      'workflow_instances',
      'plan_digest',
      'text',
    );

    addColumnIfMissing(db, 'sessions', 'run_id', 'text');
    addColumnIfMissing(db, 'sessions', 'acknowledged_at', 'text');

    // PD-06：节点级提示词随执行计划落库，resume 后仍能重建同一提示词。
    addColumnIfMissing(db, 'nodes', 'prompt', 'text');

    // CD-09：节点工作区模式；旧行默认 worktree，与历史隔离行为一致。
    addColumnIfMissing(
      db,
      'nodes',
      'workspace',
      "text not null default 'worktree'",
    );

    rebuildSessionChildTablesIfMissingFk(db);
    // No backfill: legacy stopped/queued rows do not prove physical exit.
    addColumnIfMissing(db, 'jobs', 'exit_evidence', 'text');
    // Which surface queued the job; null for rows written before it existed.
    addColumnIfMissing(db, 'jobs', 'origin', 'text');
    // Process groups of a running job, refreshed with its lease.
    addColumnIfMissing(db, 'jobs', 'process_groups', 'text');
    // PD-31：resume 作业的执行选项（如 gatesOnly=true 只重跑门禁）。
    // 独立于冻结的 Job 合同，经专用访问器读取，不进 mapJob。
    addColumnIfMissing(db, 'jobs', 'resume_options', 'text');
    // PD-18：人工决策的请求上下文与决策备注分离，决策覆盖 note 不再丢失
    // 门禁发起时的命令/风险信息。
    addColumnIfMissing(db, 'human_decisions', 'request_note', 'text');

    // v8：通用多 Agent 工作流、三层上下文、跨节点文档版本、冻结快照与返工代次
    addColumnIfMissing(db, 'workflow_instances', 'mode', "text not null default 'static'");
    addColumnIfMissing(db, 'workflow_instances', 'pause_reason', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'blueprint_json', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'blueprint_status', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'paused_at', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'last_role_id', 'text');

    addColumnIfMissing(db, 'nodes', 'name', 'text');
    addColumnIfMissing(db, 'nodes', 'resolved_driver', 'text');
    addColumnIfMissing(db, 'nodes', 'resolved_model', 'text');
    addColumnIfMissing(db, 'nodes', 'resolved_effort', 'text');
    addColumnIfMissing(db, 'nodes', 'frozen_role_json', 'text');
    addColumnIfMissing(db, 'nodes', 'context_mode', "text not null default 'auto'");
    addColumnIfMissing(db, 'nodes', 'doc_key', 'text');
    addColumnIfMissing(db, 'nodes', 'expected_doc', 'text');
    addColumnIfMissing(db, 'nodes', 'confirm_after', 'integer not null default 0');
    addColumnIfMissing(db, 'nodes', 'attempt_generation', 'integer not null default 1');
    addColumnIfMissing(db, 'nodes', 'rework_count', 'integer not null default 0');
    addColumnIfMissing(db, 'nodes', 'duration_ms', 'integer');
    addColumnIfMissing(db, 'nodes', 'token_input', 'integer');
    addColumnIfMissing(db, 'nodes', 'token_cached', 'integer');
    addColumnIfMissing(db, 'nodes', 'token_output', 'integer');

    addColumnIfMissing(db, 'role_runs', 'attempt_generation', 'integer not null default 1');

    addColumnIfMissing(db, 'artifacts', 'doc_key', 'text');
    addColumnIfMissing(db, 'artifacts', 'title', 'text');
    addColumnIfMissing(db, 'artifacts', 'pinned', 'integer not null default 0');
    addColumnIfMissing(db, 'artifacts', 'archived', 'integer not null default 0');
    db.exec(
      'create index if not exists idx_artifacts_run_dockey on artifacts(run_id, doc_key, version);',
    );

    // v9：CAS 决策版本、只读源码快照绑定、精细 token/cost、增量复用匹配键与外部交接字段
    addColumnIfMissing(db, 'workflow_instances', 'decision_version', 'integer not null default 0');
    addColumnIfMissing(db, 'workflow_instances', 'source_commit', 'text');

    addColumnIfMissing(db, 'nodes', 'token_cache_write', 'integer');
    addColumnIfMissing(db, 'nodes', 'cache_reuse_percent', 'integer');
    addColumnIfMissing(db, 'nodes', 'cost_usd', 'real');
    addColumnIfMissing(db, 'nodes', 'execution_target', "text not null default 'local'");
    addColumnIfMissing(db, 'nodes', 'requires_capabilities', "text not null default '[]'");

    addColumnIfMissing(db, 'role_sessions', 'match_key', 'text');
    addColumnIfMissing(db, 'role_sessions', 'last_used_at', 'text');
    addColumnIfMissing(db, 'role_sessions', 'last_delivered_at', 'text');
    addColumnIfMissing(db, 'role_sessions', 'invalidated', 'integer not null default 0');

    addColumnIfMissing(db, 'task_context_entries', 'attempt_generation', 'integer not null default 1');

    // v10 (M1a): 审计主体归因、节点级 DAG/容灾/绑定元信息、Diff 审阅批次与行级批注、逃生舱人工改动保护
    db.exec(`
      create table if not exists diff_review_batches (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        target_node_id text not null,
        scope_kind text not null,
        base_sha text not null,
        head_sha text not null,
        live_digest text,
        action text not null,
        summary_note text,
        content_sha256 text not null,
        idempotency_key text,
        principal_id text,
        expected_decision_version integer,
        triggered_attempt_generation integer,
        created_at text not null
      );
      create index if not exists idx_diff_review_batches_run
        on diff_review_batches(run_id, created_at);
      create unique index if not exists idx_diff_review_batches_idem
        on diff_review_batches(run_id, idempotency_key)
        where idempotency_key is not null;

      create table if not exists diff_review_comments (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        batch_id text references diff_review_batches(id) on delete set null,
        principal_id text,
        scope_kind text not null,
        node_id text,
        base_sha text not null,
        head_sha text not null,
        live_digest text,
        file_path text not null,
        side text not null,
        start_line integer not null,
        end_line integer not null,
        snippet_redacted text not null,
        snippet_sha256 text not null,
        body text not null,
        status text not null default 'draft',
        migrated_start_line integer,
        migrated_end_line integer,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists idx_diff_review_comments_run
        on diff_review_comments(run_id, status, file_path);

      -- v11 (M3): Cross-Run Project Memory
      create table if not exists project_memory_entries (
        id text primary key,
        category text not null,
        title text not null,
        content text not null,
        tags_json text not null default '[]',
        source_run_id text,
        source_node_id text,
        pinned integer not null default 0,
        active integer not null default 1,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists idx_project_memory_active_pinned
        on project_memory_entries(active, pinned, updated_at);

      -- v11 (M3): Recoverable & idempotent retention purge ledger + atomic SQLite lock
      create table if not exists retention_purges (
        run_id text primary key,
        status text not null,
        quarantine_path text,
        reclaimed_bytes integer not null default 0,
        policy_json text not null,
        created_at text not null,
        completed_at text
      );

      create table if not exists retention_locks (
        id integer primary key check (id = 1),
        pid integer not null,
        token text not null,
        acquired_at text not null
      );

      -- v12: Unified Run hard budget ledger & 5-dimension atomic reservations
      create table if not exists run_budget_events (
        idempotency_key text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        source text not null,
        attempt_units integer not null default 0,
        reassignment_units integer not null default 0,
        tokens integer not null default 0,
        cost_usd real not null default 0,
        cost_known integer not null default 1,
        tokens_known integer not null default 1,
        identity_json text,
        created_at text not null
      );
      create index if not exists idx_run_budget_events_run
        on run_budget_events(run_id);

      create table if not exists run_budget_reservations (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        kind text not null,
        worker_job_id text,
        worker_attempt integer,
        invocation_id text,
        attempt_units integer not null default 0,
        reassignment_units integer not null default 0,
        fanout_slots integer not null default 0,
        reserved_tokens integer not null default 0,
        reserved_cost_usd real not null default 0,
        driver text,
        model text,
        created_at text not null
      );
      create index if not exists idx_run_budget_reservations_run
        on run_budget_reservations(run_id);

      create table if not exists run_budget_releases (
        idempotency_key text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        reservation_id text not null,
        worker_job_id text not null,
        worker_attempt integer not null,
        invocation_id text not null,
        released_at text not null
      );
      create index if not exists idx_run_budget_releases_run
        on run_budget_releases(run_id);

      create table if not exists run_budget_notifications (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        decision_version integer not null,
        trip_json text not null,
        session_event_seq integer,
        delivered_at text,
        claimed_by text,
        claimed_until text,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists idx_run_budget_notifications_pending
        on run_budget_notifications(delivered_at, claimed_until);
    `);

    addColumnIfMissing(db, 'run_budget_events', 'tokens_known', 'integer not null default 1');
    addColumnIfMissing(db, 'run_budget_events', 'identity_json', 'text');
    addColumnIfMissing(db, 'run_budget_reservations', 'driver', 'text');
    addColumnIfMissing(db, 'run_budget_reservations', 'model', 'text');

    addColumnIfMissing(db, 'audit_events', 'principal_id', 'text');
    addColumnIfMissing(db, 'audit_events', 'principal_kind', 'text');

    addColumnIfMissing(db, 'nodes', 'pause_reason', 'text');
    addColumnIfMissing(db, 'nodes', 'decision_version', 'integer not null default 0');
    addColumnIfMissing(db, 'nodes', 'write_scope_json', "text not null default '[]'");
    addColumnIfMissing(db, 'nodes', 'is_merge_node', 'integer not null default 0');
    addColumnIfMissing(db, 'nodes', 'branch_name', 'text');
    addColumnIfMissing(db, 'nodes', 'commit_sha', 'text');
    addColumnIfMissing(db, 'nodes', 'override_driver', 'text');
    addColumnIfMissing(db, 'nodes', 'binding_sources_json', 'text');
    addColumnIfMissing(db, 'nodes', 'fallback_policy', 'text');
    addColumnIfMissing(db, 'nodes', 'fallback_state_json', 'text');
    addColumnIfMissing(db, 'nodes', 'remote_base_sha', 'text');
    addColumnIfMissing(db, 'nodes', 'pending_writeback_job_id', 'text');

    addColumnIfMissing(db, 'external_tasks', 'pending_writeback_job_id', 'text');

    addColumnIfMissing(db, 'execution_attempts', 'fallback_of_attempt_id', 'text');
    addColumnIfMissing(db, 'execution_attempts', 'fallback_reason', 'text');
    addColumnIfMissing(db, 'execution_attempts', 'failure_diff_path', 'text');
    addColumnIfMissing(db, 'execution_attempts', 'failure_diff_sha256', 'text');
    addColumnIfMissing(db, 'execution_attempts', 'diagnostic_code', 'text');

    addColumnIfMissing(db, 'worktree_leases', 'lease_kind', "text not null default 'node'");
    addColumnIfMissing(db, 'worktree_leases', 'opened_at', 'text');
    addColumnIfMissing(db, 'worktree_leases', 'opened_tree_digest', 'text');
    addColumnIfMissing(db, 'worktree_leases', 'human_touched', 'integer not null default 0');

    addColumnIfMissing(db, 'workflow_instances', 'merge_conflict_json', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'probe_catalog_sha256', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'probe_catalog_at', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'budget_json', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'budget_trip_json', 'text');

    addColumnIfMissing(db, 'blueprint_versions', 'probe_catalog_json', 'text');
    addColumnIfMissing(db, 'blueprint_versions', 'probe_catalog_sha256', 'text');

    // -----------------------------------------------------------------------
    // Project Schema v13 (M4-G4: Worker First-Class Placement & Integrity)
    // -----------------------------------------------------------------------
    addColumnIfMissing(db, 'nodes', 'placement_json', 'text');
    addColumnIfMissing(db, 'nodes', 'is_parallel_writable', 'integer not null default 0');
    addColumnIfMissing(db, 'nodes', 'is_exclusive_execution', 'integer not null default 0');
    addColumnIfMissing(db, 'nodes', 'write_scope_sha256', 'text');
    addColumnIfMissing(db, 'nodes', 'active_owner_kind', 'text');
    addColumnIfMissing(db, 'nodes', 'active_owner_id', 'text');
    addColumnIfMissing(db, 'nodes', 'manual_exit_isolation', 'integer not null default 0');
    addColumnIfMissing(db, 'nodes', 'legacy_pause_reason_unclassified', 'integer not null default 0');
    addColumnIfMissing(db, 'nodes', 'active_worker_job_id', 'text');
    addColumnIfMissing(db, 'nodes', 'active_worker_attempt', 'integer');
    addColumnIfMissing(db, 'nodes', 'resolved_worker_id', 'text');
    addColumnIfMissing(db, 'nodes', 'attention_message', 'text');
    addColumnIfMissing(db, 'nodes', 'last_consumed_worker_event_key', 'text');
    addColumnIfMissing(db, 'nodes', 'local_exec_lease_id', 'text');
    addColumnIfMissing(db, 'nodes', 'pending_writeback_attempt', 'integer');
    addColumnIfMissing(db, 'nodes', 'pending_writeback_epoch', 'integer');
    addColumnIfMissing(db, 'nodes', 'pending_writeback_pre_trip', 'integer not null default 0');
    addColumnIfMissing(db, 'nodes', 'last_committed_writeback_proof_json', 'text');
    addColumnIfMissing(db, 'nodes', 'input_source_commit', 'text');
    addColumnIfMissing(db, 'nodes', 'effective_output_commit', 'text');
    addColumnIfMissing(db, 'nodes', 'fanin_merged_commit', 'text');
    addColumnIfMissing(db, 'nodes', 'pending_promotion_json', 'text');

    addColumnIfMissing(db, 'external_tasks', 'legacy_v12_submission', 'integer not null default 0');
    addColumnIfMissing(db, 'external_tasks', 'artifact_commit_version', 'integer');
    addColumnIfMissing(db, 'external_tasks', 'committed_artifact_descriptor_json', 'text');
    addColumnIfMissing(db, 'external_tasks', 'legacy_writeback_proof_backfill_pending', 'integer not null default 0');
    addColumnIfMissing(db, 'external_tasks', 'corrupt_payload_reason', 'text');
    addColumnIfMissing(db, 'external_tasks', 'submission_origin', 'text');
    addColumnIfMissing(db, 'external_tasks', 'submission_payload_sha256', 'text');
    addColumnIfMissing(db, 'external_tasks', 'committed_writeback_proof_json', 'text');

    addColumnIfMissing(db, 'execution_attempts', 'placement_kind', 'text');
    addColumnIfMissing(db, 'execution_attempts', 'worker_job_id', 'text');
    addColumnIfMissing(db, 'execution_attempts', 'worker_attempt', 'integer');
    addColumnIfMissing(db, 'execution_attempts', 'worker_id', 'text');
    db.exec(`
      create unique index if not exists idx_execution_attempts_worker_exec
        on execution_attempts(worker_job_id, worker_attempt)
        where worker_job_id is not null and worker_attempt is not null;
    `);

    addColumnIfMissing(db, 'run_budget_reservations', 'local_exec_lease_id', 'text');
    addColumnIfMissing(db, 'run_budget_reservations', 'reservation_origin_version', 'integer not null default 12');

    addColumnIfMissing(db, 'run_budget_releases', 'reservation_origin_version', 'integer not null default 12');

    addColumnIfMissing(db, 'run_budget_events', 'reservation_id', 'text');
    addColumnIfMissing(db, 'run_budget_events', 'reservation_origin_version', 'integer not null default 12');
    addColumnIfMissing(db, 'run_budget_events', 'legacy_budget_id_backfill_pending', 'integer not null default 0');
    addColumnIfMissing(db, 'run_budget_events', 'corrupt_identity_reason', 'text');
    addColumnIfMissing(db, 'run_budget_events', 'resolved_unknown_tokens', 'integer not null default 0');
    addColumnIfMissing(db, 'run_budget_events', 'resolved_unknown_cost', 'integer not null default 0');
    addColumnIfMissing(db, 'run_budget_events', 'reserved_driver', 'text');
    addColumnIfMissing(db, 'run_budget_events', 'reserved_model', 'text');
    addColumnIfMissing(db, 'run_budget_events', 'trip_notification_id', 'text');
    db.exec(`
      create index if not exists idx_run_budget_events_reservation_id
        on run_budget_events(reservation_id);
    `);

    addColumnIfMissing(db, 'run_budget_notifications', 'source_kind', "text not null default 'legacy_v12'");
    addColumnIfMissing(db, 'run_budget_notifications', 'source_id', 'text');
    addColumnIfMissing(db, 'run_budget_notifications', 'fact_digest_sha256', 'text');
    addColumnIfMissing(db, 'run_budget_notifications', 'corrupt_reason', 'text');
    addColumnIfMissing(db, 'run_budget_notifications', 'link_mismatch_reason', 'text');
    db.exec(`
      create index if not exists idx_run_budget_notifications_source
        on run_budget_notifications(source_kind, source_id);
    `);

    addColumnIfMissing(db, 'workflow_instances', 'quarantine_reason', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'hub_project_id', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'legacy_bound_job_ids_json', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'legacy_excluded_job_ids_json', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'dag_topology_invalid', 'integer not null default 0');
    addColumnIfMissing(db, 'workflow_instances', 'creation_ready', 'integer not null default 1');
    addColumnIfMissing(db, 'workflow_instances', 'creation_lease_id', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'run_attention_message', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'initial_base_commit', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'pending_git_init_json', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'suspended_pause_reason', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'user_pause_active', 'integer not null default 0');
    addColumnIfMissing(db, 'workflow_instances', 'queue_freeze_since_at', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'freeze_epoch', 'integer not null default 0');
    addColumnIfMissing(db, 'workflow_instances', 'run_execution_epoch', 'integer not null default 1');
    addColumnIfMissing(db, 'workflow_instances', 'resume_epoch', 'integer not null default 1');
    addColumnIfMissing(db, 'workflow_instances', 'budget_fact_version', 'integer not null default 0');
    addColumnIfMissing(db, 'workflow_instances', 'budget_stop_generation', 'integer not null default 0');
    addColumnIfMissing(db, 'workflow_instances', 'budget_stop_active', 'integer not null default 0');
    addColumnIfMissing(db, 'workflow_instances', 'budget_stop_requested_at', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'acknowledged_unknown_tokens_max_rowid', 'integer not null default 0');
    addColumnIfMissing(db, 'workflow_instances', 'acknowledged_unknown_cost_max_rowid', 'integer not null default 0');
    addColumnIfMissing(db, 'workflow_instances', 'active_runner_pid', 'integer');
    addColumnIfMissing(db, 'workflow_instances', 'active_runner_instance_key', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'active_runner_lease_id', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'active_runner_heartbeat_at', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'planning_lease_id', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'followup_lease_id', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'followup_owner_pid', 'integer');
    addColumnIfMissing(db, 'workflow_instances', 'followup_owner_instance_key', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'followup_started_at', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'consecutive_dispatch_errors', 'integer not null default 0');
    addColumnIfMissing(db, 'workflow_instances', 'recompute_requested_seq', 'integer not null default 0');
    addColumnIfMissing(db, 'workflow_instances', 'recompute_handled_seq', 'integer not null default 0');
    addColumnIfMissing(db, 'workflow_instances', 'recompute_runner_id', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'recompute_runner_heartbeat_at', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'pending_fanin_prepare_json', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'pending_fanin_promotion_json', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'pending_rework_reset_json', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'last_git_intent_outcome_json', 'text');

    db.exec(`
      create table if not exists project_instance_meta (
        id integer primary key check (id = 1),
        workspace_db_id text not null,
        snapshot_lock_domain_id text not null,
        snapshot_lock_domain_path text not null,
        min_writer_schema_version integer not null default 13,
        created_at text not null
      );

      create table if not exists local_invocation_leases (
        reservation_id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text,
        attempt_id text,
        attempt_generation integer not null default 1,
        local_exec_lease_id text not null,
        child_pid integer,
        child_pgid integer,
        child_start_time_key text,
        process_identity_token text,
        is_in_process integer not null default 0,
        exit_status text not null default 'active'
          check (exit_status in ('active', 'abort_signaled', 'unverified_isolated', 'unverified_cancelled')),
        abort_dispatched_at text,
        budget_settled_at text,
        started_budget_stop_generation integer not null default 0,
        started_resume_epoch integer not null default 1,
        kind text not null,
        attempt_units integer not null default 1,
        reassignment_units integer not null default 0,
        provider_started integer not null default 0,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists idx_local_invocation_leases_run
        on local_invocation_leases(run_id, exit_status);

      create table if not exists local_budget_releases (
        idempotency_key text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        reservation_id text not null,
        node_id text,
        attempt_id text,
        kind text not null,
        local_exec_lease_id text,
        released_at text not null
      );
      create index if not exists idx_local_budget_releases_res
        on local_budget_releases(reservation_id);

      create table if not exists run_document_version_hwm (
        run_id text not null references workflow_instances(id) on delete cascade,
        doc_family text not null,
        max_version integer not null,
        primary key (run_id, doc_family)
      );

      create table if not exists run_document_version_ledger (
        run_id text not null references workflow_instances(id) on delete cascade,
        doc_family text not null,
        version integer not null,
        source_kind text not null check (source_kind in ('artifact', 'attachment')),
        source_id text not null,
        node_id text,
        type text,
        path text not null,
        sha256 text not null,
        primary key (run_id, doc_family, version),
        check (
          (source_kind = 'attachment' and version = 1 and node_id is null and type is null)
          or (source_kind = 'artifact' and version >= 1 and node_id is not null and type is not null)
        )
      );
      create unique index if not exists idx_doc_ledger_artifact_node_type_ver
        on run_document_version_ledger(run_id, node_id, type, version)
        where source_kind = 'artifact';
      create unique index if not exists idx_doc_ledger_run_path
        on run_document_version_ledger(run_id, path);

      create table if not exists legacy_ambiguous_doc_versions (
        run_id text not null references workflow_instances(id) on delete cascade,
        doc_family text not null,
        version integer not null,
        primary key (run_id, doc_family, version)
      );

      -- Project Schema v14 (M4-G2: Orchestrator Command Ledger, Post-Commit Outbox & Orthogonal Run Questions)
      create table if not exists orchestrator_command_ledger (
        principal_id text not null,
        project_id text not null,
        command_type text not null,
        idempotency_key text not null,
        command_id text not null unique,
        run_id text not null references workflow_instances(id) on delete cascade,
        payload_sha256 text not null,
        expected_decision_version integer,
        expected_attempt_generation integer,
        resulting_decision_version integer not null,
        accepted_response_json text not null,
        created_at text not null,
        primary key (principal_id, project_id, command_type, idempotency_key)
      );
      create index if not exists idx_orch_cmd_ledger_run
        on orchestrator_command_ledger(run_id, created_at);

      create table if not exists orchestrator_post_commit_outbox (
        id text primary key,
        dedup_key text not null unique,
        command_id text not null,
        run_id text not null,
        action_kind text not null
          check (action_kind in ('hub_audit_mirror', 'cancel_remote_jobs', 'freeze_queued_jobs', 'unfreeze_queued_jobs')),
        payload_json text not null,
        attempts integer not null default 0,
        last_error text,
        completed_at text,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists idx_orch_outbox_pending
        on orchestrator_post_commit_outbox(completed_at, created_at);

      create table if not exists run_questions (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text,
        asked_by_principal_id text not null,
        asked_by_principal_kind text not null,
        question_text text not null,
        options_json text not null default '[]',
        status text not null default 'open'
          check (status in ('open', 'answered', 'expired', 'cancelled')),
        expires_at text,
        answer_text text,
        selected_option text,
        answered_by_principal_id text,
        answered_by_principal_kind text,
        answered_at text,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists idx_run_questions_run_status
        on run_questions(run_id, status, created_at);
    `);

    addColumnIfMissing(db, 'workflow_instances', 'planning_generation', 'integer not null default 0');
    addColumnIfMissing(db, 'workflow_instances', 'blueprint_origin_principal_id', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'blueprint_origin_source', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'cancelled_by_principal_id', 'text');
    addColumnIfMissing(db, 'workflow_instances', 'cancelled_by_principal_kind', 'text');

    addColumnIfMissing(db, 'nodes', 'ephemeral_placement_override_json', 'text');
    addColumnIfMissing(db, 'nodes', 'last_diagnostic_code', 'text');
    addColumnIfMissing(db, 'nodes', 'last_diagnostic_source', 'text');

    addColumnIfMissing(db, 'artifacts', 'origin_kind', "text not null default 'local'");
    addColumnIfMissing(db, 'artifacts', 'origin_worker_id', 'text');
    addColumnIfMissing(db, 'artifacts', 'origin_job_id', 'text');

    addColumnIfMissing(db, 'task_context_entries', 'origin_kind', "text not null default 'local'");
    addColumnIfMissing(db, 'task_context_entries', 'origin_worker_id', 'text');
    addColumnIfMissing(db, 'task_context_entries', 'origin_job_id', 'text');

    const nowIso = new Date().toISOString();

    // Ensure immutable project_instance_meta singleton
    const metaExists = db
      .prepare('select 1 from project_instance_meta where id = 1')
      .get();
    if (!metaExists) {
      db.prepare(
        `insert into project_instance_meta
         (id, workspace_db_id, snapshot_lock_domain_id, snapshot_lock_domain_path, min_writer_schema_version, created_at)
         values (1, ?, ?, ?, ?, ?)`,
      ).run(
        `wsdb_${randomUUID()}`,
        db.snapshotLockDomainId ?? `snapdom_mem_${randomUUID()}`,
        db.snapshotLockDomainPath ?? db.filenamePath ?? ':memory:',
        PROJECT_SCHEMA_VERSION,
        nowIso,
      );
    } else {
      db.prepare(
        `update project_instance_meta
         set min_writer_schema_version = ?
         where id = 1 and min_writer_schema_version < ?`,
      ).run(PROJECT_SCHEMA_VERSION, PROJECT_SCHEMA_VERSION);
    }

    // Re-check schema_migrations max version INSIDE the exclusive transaction (closes A-MF-24 race!)
    const insideVerRow = db
      .prepare('select max(version) as max_ver from schema_migrations')
      .get() as { max_ver: number | null } | undefined;
    const lockedPrevMaxVersion = insideVerRow?.max_ver ?? 0;
    if (lockedPrevMaxVersion > PROJECT_SCHEMA_VERSION) {
      throw new TekonDomainError(
        'SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN',
        `SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN: Project DB 版本 (${lockedPrevMaxVersion}) 高于当前程序支持版本 (${PROJECT_SCHEMA_VERSION})，禁止降级打开。`,
        409,
        { dbVersion: lockedPrevMaxVersion, supportedVersion: PROJECT_SCHEMA_VERSION },
      );
    }

    // One-time v12 -> v13 Stage 1 data migration (ONLY when upgrading from < 13 — NEVER re-run on v13 -> v14!)
    if (lockedPrevMaxVersion > 0 && lockedPrevMaxVersion < 13) {
      migrateProjectV12ToV13Data(db, nowIso);
    }

    // One-time v13 -> v14 fail-closed provenance backfill for historical artifacts & context entries
    if (lockedPrevMaxVersion > 0 && lockedPrevMaxVersion < 14) {
      migrateProjectV13ToV14Provenance(db);
    }

    // Install v14 domain integrity triggers + universal v14 writer-protocol triggers
    installProjectV13Triggers(db);

    db.prepare(
      'insert or ignore into schema_migrations (version, applied_at) values (?, ?)',
    ).run(WORK_USABLE_SCHEMA_VERSION, nowIso);

    assertIntegrityOk(db);
  });

  try {
    migrate.exclusive();
  } finally {
    if (heldExclusive && !db.isClosed()) {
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

export function getProjectWorkspaceDbId(db: TekonDatabase): string {
  const row = db
    .prepare('select workspace_db_id from project_instance_meta where id = 1')
    .get() as { workspace_db_id: string } | undefined;
  if (!row?.workspace_db_id) {
    throw new TekonDomainError(
      'PROJECT_META_MISSING',
      'PROJECT_META_MISSING: project_instance_meta 未初始化，请先执行数据库迁移。',
      500,
    );
  }
  return row.workspace_db_id;
}

function quarantineRunInMigration(
  db: TekonDatabase,
  runId: string,
  reason: string,
  nowIso: string,
): void {
  db.prepare(
    `update workflow_instances
     set quarantine_reason = coalesce(quarantine_reason, ?), updated_at = ?
     where id = ?`,
  ).run(reason, nowIso, runId);
}

function migrateProjectV12ToV13Data(db: TekonDatabase, nowIso: string): void {
  // 0. Explicitly classify ALL historical v12 runs for creation_ready (default conservative 0 unless materialized/terminal/blueprint-ready!)
  db.prepare(
    `update workflow_instances
     set creation_ready = case
       when status in ('passed', 'failed', 'cancelled')
         or blueprint_status in ('confirmed', 'review', 'failed')
         or exists (select 1 from nodes where nodes.run_id = workflow_instances.id)
       then 1
       else 0
     end`,
  ).run();

  db.prepare(
    `update workflow_instances
     set initial_base_commit = source_commit
     where initial_base_commit is null and source_commit is not null`,
  ).run();

  // Budget-paused & failed-with-budget-trip v12 runs -> establish budget_stop_active=1, generation=1, stop_requested_at, freeze_epoch=1, queue_freeze_since_at
  db.prepare(
    `update workflow_instances
     set budget_stop_active = 1,
         budget_stop_generation = case when budget_stop_generation = 0 then 1 else budget_stop_generation end,
         budget_stop_requested_at = coalesce(budget_stop_requested_at, paused_at, updated_at),
         freeze_epoch = case when freeze_epoch = 0 then 1 else freeze_epoch end,
         queue_freeze_since_at = coalesce(queue_freeze_since_at, paused_at, updated_at)
     where (status = 'paused' and pause_reason = 'budget_exceeded')
        or (status = 'failed' and budget_trip_json is not null)`,
  ).run();

  // Failed v12 runs WITHOUT budget_trip_json ALSO establish terminal freeze facts (freeze_epoch >= 1, queue_freeze_since_at)
  db.prepare(
    `update workflow_instances
     set freeze_epoch = case when freeze_epoch = 0 then 1 else freeze_epoch end,
         queue_freeze_since_at = coalesce(queue_freeze_since_at, paused_at, updated_at)
     where status = 'failed' and budget_trip_json is null`,
  ).run();

  // User-paused, other decision-paused, AND unclassified null-reason paused v12 runs -> preserve pause/freeze invariants
  db.prepare(
    `update workflow_instances
     set user_pause_active = case when pause_reason = 'user_pause' then 1 else user_pause_active end,
         freeze_epoch = case when freeze_epoch = 0 then 1 else freeze_epoch end,
         queue_freeze_since_at = coalesce(queue_freeze_since_at, paused_at, updated_at)
     where status = 'paused' and (pause_reason is null or pause_reason != 'budget_exceeded')`,
  ).run();

  // Backfill acknowledged unknown rowid watermarks strictly at the N-th unknown event (NEVER max(rowid)! Closes A-MF-23!)
  const wfTripRows = db
    .prepare(
      `select id, budget_trip_json from workflow_instances where budget_trip_json is not null`,
    )
    .all() as Array<{ id: string; budget_trip_json: string }>;
  for (const wf of wfTripRows) {
    const parsed = parseJsonObjectStrict(wf.budget_trip_json);
    if (!parsed.ok) continue;
    const ackTok = Math.trunc(Number(parsed.value.acknowledgedUnknownTokensCount ?? 0));
    const ackCost = Math.trunc(Number(parsed.value.acknowledgedUnknownCostCount ?? 0));
    if (Number.isInteger(ackTok) && ackTok > 0) {
      const unkTokRows = db
        .prepare(
          `select rowid from run_budget_events
           where run_id = ? and tokens_known = 0
           order by rowid asc`,
        )
        .all(wf.id) as Array<{ rowid: number }>;
      // Out-of-bounds count conservatively resets to 0; otherwise exact N-th unknown rowid
      const nthRowid = ackTok <= unkTokRows.length ? Number(unkTokRows[ackTok - 1]!.rowid) : 0;
      db.prepare(
        `update workflow_instances set acknowledged_unknown_tokens_max_rowid = ? where id = ?`,
      ).run(nthRowid, wf.id);
    }
    if (Number.isInteger(ackCost) && ackCost > 0) {
      const unkCostRows = db
        .prepare(
          `select rowid from run_budget_events
           where run_id = ? and cost_known = 0
           order by rowid asc`,
        )
        .all(wf.id) as Array<{ rowid: number }>;
      const nthRowid = ackCost <= unkCostRows.length ? Number(unkCostRows[ackCost - 1]!.rowid) : 0;
      db.prepare(
        `update workflow_instances set acknowledged_unknown_cost_max_rowid = ? where id = ?`,
      ).run(nthRowid, wf.id);
    }
  }

  // Mark pre-v13 local reservations (local_invocation, failover, planning, followup) as legacy v12
  db.prepare(
    `update run_budget_reservations
     set local_exec_lease_id = 'legacy_v12_pre_migration',
         reservation_origin_version = 12
     where local_exec_lease_id is null
       and kind in ('local_invocation', 'failover', 'planning', 'followup')`,
  ).run();

  // 1. Freeze unclassified paused nodes from v12
  db.prepare(
    `update nodes
     set legacy_pause_reason_unclassified = 1
     where status = 'paused' and pause_reason is null`,
  ).run();

  // 2. Freeze legacy external_tasks submission metadata & scan corrupt result_json
  db.prepare(
    `update external_tasks
     set legacy_v12_submission = 1
     where status in ('submitted', 'verified', 'completed')`,
  ).run();

  db.prepare(
    `update external_tasks
     set artifact_commit_version = 12
     where status = 'completed'
       and artifact_commit_version is null
       and exists (
         select 1 from execution_attempts ea
         where ea.id = external_tasks.attempt_id and ea.status = 'passed'
       )`,
  ).run();

  const extRows = db
    .prepare(
      `select id, run_id, status, result_json, committed_writeback_proof_json
       from external_tasks`,
    )
    .all() as Array<{
      id: string;
      run_id: string;
      status: string;
      result_json: string | null;
      committed_writeback_proof_json: string | null;
    }>;

  for (const ext of extRows) {
    if (ext.result_json === null || ext.result_json === '') {
      if (ext.status === 'completed') {
        db.prepare(
          `update external_tasks
           set legacy_writeback_proof_backfill_pending = 0,
               corrupt_payload_reason = 'LEGACY_HANDOFF_RESULT_JSON_CORRUPT'
           where id = ?`,
        ).run(ext.id);
        quarantineRunInMigration(db, ext.run_id, 'LEGACY_HANDOFF_RESULT_JSON_CORRUPT', nowIso);
      }
      continue;
    }
    const parsed = parseJsonObjectStrict(ext.result_json);
    if (!parsed.ok) {
      db.prepare(
        `update external_tasks
         set legacy_writeback_proof_backfill_pending = 0,
             corrupt_payload_reason = 'LEGACY_HANDOFF_RESULT_JSON_CORRUPT'
         where id = ?`,
      ).run(ext.id);
      quarantineRunInMigration(db, ext.run_id, 'LEGACY_HANDOFF_RESULT_JSON_CORRUPT', nowIso);
      continue;
    }
    if (
      ext.status === 'completed' &&
      ext.committed_writeback_proof_json === null &&
      typeof parsed.value.__verifiedWritebackJobId === 'string' &&
      parsed.value.__verifiedWritebackJobId.trim().length > 0
    ) {
      db.prepare(
        `update external_tasks
         set legacy_writeback_proof_backfill_pending = 1
         where id = ?`,
      ).run(ext.id);
    }
  }

  // 3. Validate existing run_budget_reservations for negative/corrupt values
  const resRows = db
    .prepare(
      `select id, run_id, kind, attempt_units, reassignment_units, fanout_slots, reserved_tokens, reserved_cost_usd
       from run_budget_reservations`,
    )
    .all() as Array<{
      id: string;
      run_id: string;
      kind: string;
      attempt_units: number;
      reassignment_units: number;
      fanout_slots: number;
      reserved_tokens: number;
      reserved_cost_usd: number;
    }>;

  for (const r of resRows) {
    const basicOk =
      Number.isSafeInteger(r.attempt_units) &&
      r.attempt_units >= 0 &&
      Number.isSafeInteger(r.reassignment_units) &&
      r.reassignment_units >= 0 &&
      Number.isSafeInteger(r.fanout_slots) &&
      r.fanout_slots >= 0 &&
      Number.isSafeInteger(r.reserved_tokens) &&
      r.reserved_tokens >= 0 &&
      typeof r.reserved_cost_usd === 'number' &&
      Number.isFinite(r.reserved_cost_usd) &&
      r.reserved_cost_usd >= 0;
    const workerUnitOk =
      r.kind === 'worker_job'
        ? r.attempt_units === 1 && r.reassignment_units === 0 && r.fanout_slots === 1
        : r.kind === 'worker_reassign'
          ? r.attempt_units === 0 && r.reassignment_units === 1 && r.fanout_slots === 0
          : true;
    if (!basicOk || !workerUnitOk) {
      quarantineRunInMigration(db, r.run_id, 'BUDGET_IDENTITY_JSON_CORRUPT', nowIso);
    }
  }

  // 4. Backfill run_budget_events.reservation_id safely (pure Project DB, Stage 1)
  const evRows = db
    .prepare(
      `select idempotency_key, run_id, source, identity_json, reservation_id
       from run_budget_events`,
    )
    .all() as Array<{
      idempotency_key: string;
      run_id: string;
      source: string;
      identity_json: string | null;
      reservation_id: string | null;
    }>;

  for (const ev of evRows) {
    if (ev.reservation_id !== null) continue;
    // Legitimate historical NULL identity_json stays clean (corrupt_identity_reason = NULL)
    if (ev.identity_json === null) continue;
    const parsed = parseJsonObjectStrict(ev.identity_json);
    if (parsed.ok) {
      const rid = parsed.value.reservationId;
      if (typeof rid === 'string' && rid.trim().length > 0) {
        db.prepare(
          'update run_budget_events set reservation_id = ? where idempotency_key = ?',
        ).run(rid, ev.idempotency_key);
      }
      continue;
    }
    // Non-empty corrupt identity_json: attempt single-run unique recovery from local Project tables only
    const localRelMatches = db
      .prepare(
        `select distinct reservation_id from run_budget_releases
         where run_id = ? and idempotency_key = ?`,
      )
      .all(ev.run_id, ev.idempotency_key) as Array<{ reservation_id: string }>;
    if (localRelMatches.length === 1 && localRelMatches[0]!.reservation_id) {
      db.prepare(
        `update run_budget_events
         set reservation_id = ?, corrupt_identity_reason = 'BUDGET_IDENTITY_JSON_CORRUPT'
         where idempotency_key = ?`,
      ).run(localRelMatches[0]!.reservation_id, ev.idempotency_key);
    } else {
      db.prepare(
        `update run_budget_events
         set reservation_id = null,
             legacy_budget_id_backfill_pending = 1,
             corrupt_identity_reason = 'BUDGET_IDENTITY_JSON_CORRUPT'
         where idempotency_key = ?`,
      ).run(ev.idempotency_key);
    }
    quarantineRunInMigration(db, ev.run_id, 'BUDGET_IDENTITY_JSON_CORRUPT', nowIso);
  }

  // 5. Build run_document_version_hwm & run_document_version_ledger, isolating ambiguous v12 versions
  const docEntries: Array<{
    runId: string;
    docFamily: string;
    version: number;
    sourceKind: 'artifact' | 'attachment';
    sourceId: string;
    nodeId: string | null;
    type: string | null;
    path: string;
    sha256: string;
  }> = [];

  const artifactRows = db
    .prepare(
      `select id, run_id, node_id, type, doc_key, version, path, sha256
       from artifacts`,
    )
    .all() as Array<{
      id: string;
      run_id: string;
      node_id: string;
      type: string;
      doc_key: string | null;
      version: number;
      path: string;
      sha256: string;
    }>;

  for (const a of artifactRows) {
    docEntries.push({
      runId: a.run_id,
      docFamily: a.doc_key ?? a.type,
      version: a.version,
      sourceKind: 'artifact',
      sourceId: a.id,
      nodeId: a.node_id,
      type: a.type,
      path: a.path,
      sha256: a.sha256,
    });
  }

  const attachmentRows = db
    .prepare(
      `select id, run_id, doc_key, file_path, sha256
       from task_attachments`,
    )
    .all() as Array<{
      id: string;
      run_id: string;
      doc_key: string;
      file_path: string;
      sha256: string;
    }>;

  for (const att of attachmentRows) {
    docEntries.push({
      runId: att.run_id,
      docFamily: att.doc_key,
      version: 1,
      sourceKind: 'attachment',
      sourceId: att.id,
      nodeId: null,
      type: null,
      path: att.file_path,
      sha256: att.sha256,
    });
  }

  const familyVerCount = new Map<string, number>();
  const pathCount = new Map<string, number>();
  const hwmMap = new Map<string, { runId: string; docFamily: string; maxVersion: number }>();

  for (const e of docEntries) {
    const fvKey = `${e.runId}\0${e.docFamily}\0${e.version}`;
    familyVerCount.set(fvKey, (familyVerCount.get(fvKey) ?? 0) + 1);
    const pKey = `${e.runId}\0${e.path}`;
    pathCount.set(pKey, (pathCount.get(pKey) ?? 0) + 1);

    const hwmKey = `${e.runId}\0${e.docFamily}`;
    const prev = hwmMap.get(hwmKey);
    if (!prev || e.version > prev.maxVersion) {
      hwmMap.set(hwmKey, { runId: e.runId, docFamily: e.docFamily, maxVersion: e.version });
    }
  }

  for (const h of hwmMap.values()) {
    db.prepare(
      `insert into run_document_version_hwm (run_id, doc_family, max_version)
       values (?, ?, ?)
       on conflict(run_id, doc_family) do update set max_version = max(max_version, excluded.max_version)`,
    ).run(h.runId, h.docFamily, h.maxVersion);
  }

  for (const e of docEntries) {
    const fvKey = `${e.runId}\0${e.docFamily}\0${e.version}`;
    const pKey = `${e.runId}\0${e.path}`;
    const isAmbiguous = (familyVerCount.get(fvKey) ?? 0) > 1 || (pathCount.get(pKey) ?? 0) > 1;
    if (isAmbiguous) {
      db.prepare(
        `insert or ignore into legacy_ambiguous_doc_versions (run_id, doc_family, version)
         values (?, ?, ?)`,
      ).run(e.runId, e.docFamily, e.version);
      quarantineRunInMigration(db, e.runId, 'LEGACY_DOC_VERSION_AMBIGUOUS', nowIso);
    } else {
      db.prepare(
        `insert or ignore into run_document_version_ledger
         (run_id, doc_family, version, source_kind, source_id, node_id, type, path, sha256)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        e.runId,
        e.docFamily,
        e.version,
        e.sourceKind,
        e.sourceId,
        e.nodeId,
        e.type,
        e.path,
        e.sha256,
      );
    }
  }
}

function installProjectV13Triggers(db: TekonDatabase): void {
  // 1. Strict mutually-exclusive canonical worker_usage_adjustment triggers (INSERT & UPDATE)
  const adjCheckExpr = `
    NEW.reservation_id IS NULL
    AND NEW.attempt_units = 0
    AND NEW.reassignment_units = 0
    AND typeof(NEW.identity_json) = 'text'
    AND instr(NEW.identity_json, char(0)) = 0
    AND CASE WHEN json_valid(NEW.identity_json, 1) = 1 THEN
      CASE WHEN json_type(NEW.identity_json) = 'object'
        AND NOT EXISTS (SELECT 1 FROM json_each(NEW.identity_json) GROUP BY key HAVING COUNT(*) > 1)
        AND (json_type(NEW.identity_json, '$.reservationId') IS NULL OR json_type(NEW.identity_json, '$.reservationId') = 'null')
        AND json_type(NEW.identity_json, '$.workerJobId') = 'text'
        AND length(json_extract(NEW.identity_json, '$.workerJobId')) > 0
        AND json_type(NEW.identity_json, '$.workerAttempt') = 'integer'
        AND json_extract(NEW.identity_json, '$.workerAttempt') BETWEEN 1 AND 9007199254740991
        AND json_type(NEW.identity_json, '$.invocationId') = 'text'
        AND json_extract(NEW.identity_json, '$.invocationId') = 'inv1'
        AND json_type(NEW.identity_json, '$.baseIdempotencyKey') = 'text'
        AND json_extract(NEW.identity_json, '$.baseIdempotencyKey') = (
          'worker_job:' || json_extract(NEW.identity_json, '$.workerJobId') || ':' || printf('%d', json_extract(NEW.identity_json, '$.workerAttempt')) || ':inv1'
        )
        AND (
          (NEW.idempotency_key = ('worker_usage_adj:' || json_extract(NEW.identity_json, '$.workerJobId') || ':' || printf('%d', json_extract(NEW.identity_json, '$.workerAttempt')) || ':inv1:tokens')
            AND NEW.resolved_unknown_tokens = 1 AND NEW.resolved_unknown_cost = 0)
          OR
          (NEW.idempotency_key = ('worker_usage_adj:' || json_extract(NEW.identity_json, '$.workerJobId') || ':' || printf('%d', json_extract(NEW.identity_json, '$.workerAttempt')) || ':inv1:cost')
            AND NEW.resolved_unknown_tokens = 0 AND NEW.resolved_unknown_cost = 1)
        )
      THEN 1 ELSE 0 END
    ELSE 0 END = 1
  `;

  db.exec(`
    drop trigger if exists trg_rbe_adj_insert;
    create trigger trg_rbe_adj_insert
    before insert on run_budget_events
    when NEW.source = 'worker_usage_adjustment'
    begin
      select case when (${adjCheckExpr}) is not true
        then raise(abort, 'INVALID_WORKER_USAGE_ADJUSTMENT_DIMENSION')
      end;
    end;

    drop trigger if exists trg_rbe_adj_update;
    create trigger trg_rbe_adj_update
    before update on run_budget_events
    when NEW.source = 'worker_usage_adjustment'
    begin
      select case when (${adjCheckExpr}) is not true
        then raise(abort, 'INVALID_WORKER_USAGE_ADJUSTMENT_DIMENSION')
      end;
    end;
  `);

  // 2. Non-negative & Worker reservation unit constraint triggers (INSERT & UPDATE)
  const rbrCheckExpr = `
    typeof(NEW.attempt_units) = 'integer' AND NEW.attempt_units >= 0
    AND typeof(NEW.reassignment_units) = 'integer' AND NEW.reassignment_units >= 0
    AND typeof(NEW.fanout_slots) = 'integer' AND NEW.fanout_slots >= 0
    AND typeof(NEW.reserved_tokens) = 'integer' AND NEW.reserved_tokens >= 0
    AND typeof(NEW.reserved_cost_usd) IN ('integer', 'real') AND NEW.reserved_cost_usd >= 0
    AND (NEW.kind != 'worker_job' OR (NEW.attempt_units = 1 AND NEW.reassignment_units = 0 AND NEW.fanout_slots = 1))
    AND (NEW.kind != 'worker_reassign' OR (NEW.attempt_units = 0 AND NEW.reassignment_units = 1 AND NEW.fanout_slots = 0))
    AND (NEW.kind != 'orchestrator_reassign' OR (NEW.attempt_units = 0 AND NEW.reassignment_units = 1 AND NEW.fanout_slots = 0))
  `;

  db.exec(`
    drop trigger if exists trg_rbr_valid_insert;
    create trigger trg_rbr_valid_insert
    before insert on run_budget_reservations
    begin
      select case when (${rbrCheckExpr}) is not true
        then raise(abort, 'BUDGET_RESERVATION_CORRUPT')
      end;
    end;

    drop trigger if exists trg_rbr_valid_update;
    create trigger trg_rbr_valid_update
    before update on run_budget_reservations
    begin
      select case when (${rbrCheckExpr}) is not true
        then raise(abort, 'BUDGET_RESERVATION_CORRUPT')
      end;
    end;
  `);

  // 3. Universal v14 writer-protocol triggers across ALL non-sqlite_* user tables
  // Drop legacy v13 writer triggers first while preserving all domain integrity triggers.
  const oldWriterTriggers = db
    .prepare(
      "select name from sqlite_master where type = 'trigger' and name like 'trg_v13_writer_%'",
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
      const trigName = `trg_v14_writer_${op}_${name}`.replace(/"/gu, '""');
      db.exec(`
        drop trigger if exists "${trigName}";
        create trigger "${trigName}"
        before ${op} on "${safeIdent}"
        when tekon_project_writer_protocol_version() < ${PROJECT_WRITER_PROTOCOL_VERSION}
        begin
          select raise(abort, 'PROJECT_SCHEMA_V14_WRITER_REQUIRED');
        end;
      `);
    }
  }
}

function migrateProjectV13ToV14Provenance(db: TekonDatabase): void {
  // Backfill historical artifacts fail-closed:
  // 1) Explicit worker artifacts -> remote_worker
  // Backfill artifact & handoff/followup provenance strictly fail-closed:
  // 1) Deterministic worker artifact IDs -> remote_worker
  // 2) Deterministic external handoff artifact IDs -> external_handoff
  // 3) ALL remaining pre-v14 artifacts whose per-row provenance cannot be positively proven -> unknown_legacy (untrusted)
  //    (Never treat NULL placement_kind as local, and never infer local from an unrelated attempt on the same node.)
  // 4) Pre-v14 task_context_entries (handoff/followup): deterministic worker IDs -> remote_worker;
  //    all remaining rows whose per-row provenance cannot be positively proven -> unknown_legacy (untrusted).
  db.exec(`
    update artifacts
    set origin_kind = 'remote_worker'
    where id like 'artifact_wjob_%';

    update artifacts
    set origin_kind = 'external_handoff'
    where origin_kind = 'local'
      and id like 'artifact_ext_%';

    update artifacts
    set origin_kind = 'unknown_legacy'
    where origin_kind = 'local';

    update task_context_entries
    set origin_kind = 'remote_worker'
    where kind in ('handoff', 'followup', 'compaction_summary')
      and id like 'ctx_wjob_%';

    update task_context_entries
    set origin_kind = 'unknown_legacy'
    where origin_kind = 'local'
      and kind in ('handoff', 'followup', 'compaction_summary');
  `);
}

function addColumnIfMissing(
  db: TekonDatabase,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = db.prepare(`pragma table_info(${table})`).all() as Array<{
    name: string;
  }>;
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`alter table ${table} add column ${column} ${definition}`);
  }
}

function hasForeignKeyTo(
  db: TekonDatabase,
  table: string,
  targetTable: string,
): boolean {
  const fkList = db.prepare(`pragma foreign_key_list(${table})`).all() as Array<{
    table: string;
  }>;
  return fkList.some(
    (fk) => fk.table.toLowerCase() === targetTable.toLowerCase(),
  );
}

function rebuildSessionChildTablesIfMissingFk(db: TekonDatabase): void {
  // 1. session_events
  if (!hasForeignKeyTo(db, 'session_events', 'sessions')) {
    db.exec(`
      create table if not exists session_events_orphan_quarantine as
        select * from session_events where session_id not in (select id from sessions);

      create table session_events_new (
        id integer primary key autoincrement,
        session_id text not null references sessions(id) on delete cascade,
        seq integer not null,
        type text not null,
        version integer not null,
        timestamp text not null,
        payload text not null default '{}',
        visibility text not null default 'ui-only',
        model_visible integer not null default 0,
        source_event_seqs text not null default '[]',
        correlation_id text,
        unique(session_id, seq)
      );

      insert into session_events_new (id, session_id, seq, type, version, timestamp, payload, visibility, model_visible, source_event_seqs, correlation_id)
        select id, session_id, seq, type, version, timestamp, payload, visibility, model_visible, source_event_seqs, correlation_id
        from session_events
        where session_id in (select id from sessions);

      drop table session_events;
      alter table session_events_new rename to session_events;
      create index if not exists idx_session_events_session_seq
        on session_events(session_id, seq);
    `);
  }

  // 2. jobs
  if (!hasForeignKeyTo(db, 'jobs', 'sessions')) {
    db.exec(`
      create table if not exists jobs_orphan_quarantine as
        select * from jobs where session_id not in (select id from sessions);

      create table jobs_new (
        id text primary key,
        session_id text not null references sessions(id) on delete cascade,
        kind text not null,
        status text not null,
        owner text,
        lease text,
        abort_state text not null default 'none',
        checkpoint text,
        payload text not null default '{}',
        created_at text not null,
        updated_at text not null
      );

      insert into jobs_new (id, session_id, kind, status, owner, lease, abort_state, checkpoint, payload, created_at, updated_at)
        select id, session_id, kind, status, owner, lease, abort_state, checkpoint, payload, created_at, updated_at
        from jobs
        where session_id in (select id from sessions);

      drop table jobs;
      alter table jobs_new rename to jobs;
      create index if not exists idx_jobs_status_created on jobs(status, created_at);
    `);
  }

  // 3. projection_checkpoints
  if (!hasForeignKeyTo(db, 'projection_checkpoints', 'sessions')) {
    db.exec(`
      create table if not exists projection_checkpoints_orphan_quarantine as
        select * from projection_checkpoints where session_id not in (select id from sessions);

      create table projection_checkpoints_new (
        session_id text not null references sessions(id) on delete cascade,
        projection_name text not null,
        last_seq integer not null,
        updated_at text not null,
        primary key (session_id, projection_name)
      );

      insert into projection_checkpoints_new (session_id, projection_name, last_seq, updated_at)
        select session_id, projection_name, last_seq, updated_at
        from projection_checkpoints
        where session_id in (select id from sessions);

      drop table projection_checkpoints;
      alter table projection_checkpoints_new rename to projection_checkpoints;
    `);
  }
}
