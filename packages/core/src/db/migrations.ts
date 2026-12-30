import type { TekonDatabase } from './connection.js';

const WORK_USABLE_SCHEMA_VERSION = 12;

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
  const migrate = db.transaction(() => {
    assertIntegrityOk(db);
    db.pragma('defer_foreign_keys = ON');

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

    db.prepare(
      'insert or ignore into schema_migrations (version, applied_at) values (?, ?)',
    ).run(WORK_USABLE_SCHEMA_VERSION, new Date().toISOString());

    assertIntegrityOk(db);
  });

  migrate();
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
