-- Auto-generated exact historical schema snapshot from main (cb4e051)
PRAGMA foreign_keys = OFF;
CREATE TABLE artifacts (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text not null references nodes(id) on delete cascade,
        type text not null,
        version integer not null,
        path text not null,
        sha256 text not null,
        size_bytes integer not null,
        summary text,
        created_at text not null, doc_key text, title text, pinned integer not null default 0, archived integer not null default 0,
        unique(run_id, node_id, type, version)
      );
CREATE TABLE audit_events (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        type text not null,
        payload text not null,
        prev_hash text,
        hash text not null,
        created_at text not null
      , principal_id text, principal_kind text);
CREATE TABLE blueprint_versions (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        version integer not null,
        source text not null,
        blueprint_json text not null,
        summary text,
        note text,
        attempt_id text,
        created_at text not null, probe_catalog_json text, probe_catalog_sha256 text,
        unique(run_id, version)
      );
CREATE TABLE context_archives (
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
CREATE TABLE delivery_pull_requests (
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
CREATE TABLE demands (
        id text primary key,
        title text not null,
        body text not null,
        source text,
        created_at text not null
      );
CREATE TABLE diff_review_batches (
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
CREATE TABLE diff_review_comments (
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
CREATE TABLE evidence_items (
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
CREATE TABLE execution_attempts (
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
      , fallback_of_attempt_id text, fallback_reason text, failure_diff_path text, failure_diff_sha256 text, diagnostic_code text, placement_kind text, worker_job_id text, worker_attempt integer, worker_id text);
CREATE TABLE external_tasks (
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
      , pending_writeback_job_id text, legacy_v12_submission integer not null default 0, artifact_commit_version integer, committed_artifact_descriptor_json text, legacy_writeback_proof_backfill_pending integer not null default 0, corrupt_payload_reason text, submission_origin text, submission_payload_sha256 text, committed_writeback_proof_json text);
CREATE TABLE follow_up_turns (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        role_id text not null,
        driver text not null,
        model text,
        user_text text not null,
        assistant_text text not null,
        created_at text not null
      );
CREATE TABLE gate_results (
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
CREATE TABLE human_decisions (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text not null references nodes(id) on delete cascade,
        gate_result_id text references gate_results(id) on delete set null,
        status text not null,
        actor text,
        note text,
        created_at text not null,
        decided_at text
      , request_note text);
CREATE TABLE jobs (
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
      , exit_evidence text, origin text, process_groups text, resume_options text);
CREATE TABLE legacy_ambiguous_doc_versions (
        run_id text not null references workflow_instances(id) on delete cascade,
        doc_family text not null,
        version integer not null,
        primary key (run_id, doc_family, version)
      );
CREATE TABLE local_budget_releases (
        idempotency_key text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        reservation_id text not null,
        node_id text,
        attempt_id text,
        kind text not null,
        local_exec_lease_id text,
        released_at text not null
      );
CREATE TABLE local_invocation_leases (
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
CREATE TABLE nodes (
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
      , node_order integer not null default 0, prompt text, name text, resolved_driver text, resolved_model text, resolved_effort text, frozen_role_json text, context_mode text not null default 'auto', doc_key text, expected_doc text, confirm_after integer not null default 0, attempt_generation integer not null default 1, rework_count integer not null default 0, duration_ms integer, token_input integer, token_cached integer, token_output integer, token_cache_write integer, cache_reuse_percent integer, cost_usd real, execution_target text not null default 'local', requires_capabilities text not null default '[]', pause_reason text, decision_version integer not null default 0, write_scope_json text not null default '[]', is_merge_node integer not null default 0, branch_name text, commit_sha text, override_driver text, binding_sources_json text, fallback_policy text, fallback_state_json text, remote_base_sha text, pending_writeback_job_id text, placement_json text, is_parallel_writable integer not null default 0, is_exclusive_execution integer not null default 0, write_scope_sha256 text, active_owner_kind text, active_owner_id text, manual_exit_isolation integer not null default 0, legacy_pause_reason_unclassified integer not null default 0, active_worker_job_id text, active_worker_attempt integer, resolved_worker_id text, attention_message text, last_consumed_worker_event_key text, local_exec_lease_id text, pending_writeback_attempt integer, pending_writeback_epoch integer, pending_writeback_pre_trip integer not null default 0, last_committed_writeback_proof_json text, input_source_commit text, effective_output_commit text, fanin_merged_commit text, pending_promotion_json text);
CREATE TABLE phases (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        name text not null,
        status text not null,
        phase_order integer not null,
        created_at text not null,
        updated_at text not null
      );
CREATE TABLE project_instance_meta (
        id integer primary key check (id = 1),
        workspace_db_id text not null,
        snapshot_lock_domain_id text not null,
        snapshot_lock_domain_path text not null,
        min_writer_schema_version integer not null default 13,
        created_at text not null
      );
CREATE TABLE project_memory_entries (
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
CREATE TABLE projection_checkpoints (
        session_id text not null references sessions(id) on delete cascade,
        projection_name text not null,
        last_seq integer not null,
        updated_at text not null,
        primary key (session_id, projection_name)
      );
CREATE TABLE projects (
        id text primary key,
        name text not null,
        repo_path text not null,
        created_at text not null
      );
CREATE TABLE provider_invocations (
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
CREATE TABLE retention_locks (
        id integer primary key check (id = 1),
        pid integer not null,
        token text not null,
        acquired_at text not null
      );
CREATE TABLE retention_purges (
        run_id text primary key,
        status text not null,
        quarantine_path text,
        reclaimed_bytes integer not null default 0,
        policy_json text not null,
        created_at text not null,
        completed_at text
      );
CREATE TABLE role_runs (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text not null references nodes(id) on delete cascade,
        role text not null,
        status text not null,
        started_at text not null,
        completed_at text,
        interrupted_at text
      , attempt_generation integer not null default 1);
CREATE TABLE role_sessions (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        role_id text not null,
        driver text not null,
        provider_thread_id text,
        anchor_node_id text,
        reuse_mode text not null default 'reuse',
        window_tokens integer not null default 0,
        window_limit integer not null default 200000,
        updated_at text not null, match_key text, last_used_at text, last_delivered_at text, invalidated integer not null default 0,
        unique(run_id, role_id)
      );
CREATE TABLE run_admissions (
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
CREATE TABLE run_budget_events (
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
      , reservation_id text, reservation_origin_version integer not null default 12, legacy_budget_id_backfill_pending integer not null default 0, corrupt_identity_reason text, resolved_unknown_tokens integer not null default 0, resolved_unknown_cost integer not null default 0, reserved_driver text, reserved_model text, trip_notification_id text);
CREATE TABLE run_budget_notifications (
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
      , source_kind text not null default 'legacy_v12', source_id text, fact_digest_sha256 text, corrupt_reason text, link_mismatch_reason text);
CREATE TABLE run_budget_releases (
        idempotency_key text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        reservation_id text not null,
        worker_job_id text not null,
        worker_attempt integer not null,
        invocation_id text not null,
        released_at text not null
      , reservation_origin_version integer not null default 12);
CREATE TABLE run_budget_reservations (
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
      , local_exec_lease_id text, reservation_origin_version integer not null default 12);
CREATE TABLE run_document_version_hwm (
        run_id text not null references workflow_instances(id) on delete cascade,
        doc_family text not null,
        max_version integer not null,
        primary key (run_id, doc_family)
      );
CREATE TABLE run_document_version_ledger (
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
CREATE TABLE run_locks (
        run_id text primary key references workflow_instances(id) on delete cascade,
        locked_by text not null,
        locked_at text not null
      );
CREATE TABLE run_provider_configs (
        run_id text primary key references workflow_instances(id) on delete cascade,
        provider text not null,
        config_summary text not null,
        created_at text not null
      );
CREATE TABLE schema_migrations (
        version integer primary key,
        applied_at text not null
      );
CREATE TABLE session_events (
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
CREATE TABLE sessions (
        id text primary key,
        workspace_id text not null references workspaces(id),
        title text,
        profile text not null,
        status text not null,
        run_id text,
        created_at text not null,
        updated_at text not null
      , acknowledged_at text);
CREATE TABLE task_attachments (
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
CREATE TABLE task_context_entries (
        id text primary key,
        run_id text not null references workflow_instances(id) on delete cascade,
        node_id text,
        kind text not null,
        content text not null,
        status text not null default 'active',
        created_at text not null
      , attempt_generation integer not null default 1);
CREATE TABLE user_preferences (
        key text primary key,
        value_json text not null,
        updated_at text not null
      );
CREATE TABLE workflow_instances (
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
      , mode text not null default 'static', pause_reason text, blueprint_json text, blueprint_status text, paused_at text, last_role_id text, decision_version integer not null default 0, source_commit text, merge_conflict_json text, probe_catalog_sha256 text, probe_catalog_at text, budget_json text, budget_trip_json text, quarantine_reason text, hub_project_id text, legacy_bound_job_ids_json text, legacy_excluded_job_ids_json text, dag_topology_invalid integer not null default 0, creation_ready integer not null default 1, creation_lease_id text, run_attention_message text, initial_base_commit text, pending_git_init_json text, suspended_pause_reason text, user_pause_active integer not null default 0, queue_freeze_since_at text, freeze_epoch integer not null default 0, run_execution_epoch integer not null default 1, resume_epoch integer not null default 1, budget_fact_version integer not null default 0, budget_stop_generation integer not null default 0, budget_stop_active integer not null default 0, budget_stop_requested_at text, acknowledged_unknown_tokens_max_rowid integer not null default 0, acknowledged_unknown_cost_max_rowid integer not null default 0, active_runner_pid integer, active_runner_instance_key text, active_runner_lease_id text, active_runner_heartbeat_at text, planning_lease_id text, followup_lease_id text, followup_owner_pid integer, followup_owner_instance_key text, followup_started_at text, consecutive_dispatch_errors integer not null default 0, recompute_requested_seq integer not null default 0, recompute_handled_seq integer not null default 0, recompute_runner_id text, recompute_runner_heartbeat_at text, pending_fanin_prepare_json text, pending_fanin_promotion_json text, pending_rework_reset_json text, last_git_intent_outcome_json text);
CREATE TABLE workspaces (
        id text primary key,
        root text not null,
        repo text,
        branch_policy text,
        permission_profile text,
        created_at text not null
      );
CREATE TABLE worktree_leases (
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
      , lease_kind text not null default 'node', opened_at text, opened_tree_digest text, human_touched integer not null default 0);
CREATE INDEX idx_artifacts_run_dockey on artifacts(run_id, doc_key, version);
CREATE INDEX idx_blueprint_versions_run on blueprint_versions(run_id, version);
CREATE INDEX idx_context_archives_run_id on context_archives(run_id, created_at);
CREATE UNIQUE INDEX idx_diff_review_batches_idem
        on diff_review_batches(run_id, idempotency_key)
        where idempotency_key is not null;
CREATE INDEX idx_diff_review_batches_run
        on diff_review_batches(run_id, created_at);
CREATE INDEX idx_diff_review_comments_run
        on diff_review_comments(run_id, status, file_path);
CREATE UNIQUE INDEX idx_doc_ledger_artifact_node_type_ver
        on run_document_version_ledger(run_id, node_id, type, version)
        where source_kind = 'artifact';
CREATE UNIQUE INDEX idx_doc_ledger_run_path
        on run_document_version_ledger(run_id, path);
CREATE INDEX idx_evidence_items_external on evidence_items(external_task_id);
CREATE INDEX idx_evidence_items_run on evidence_items(run_id, created_at);
CREATE INDEX idx_execution_attempts_node_id on execution_attempts(run_id, node_id, attempt_generation);
CREATE INDEX idx_execution_attempts_run_id on execution_attempts(run_id, started_at);
CREATE UNIQUE INDEX idx_execution_attempts_worker_exec
        on execution_attempts(worker_job_id, worker_attempt)
        where worker_job_id is not null and worker_attempt is not null;
CREATE INDEX idx_external_tasks_run_node on external_tasks(run_id, node_id, created_at);
CREATE INDEX idx_external_tasks_status on external_tasks(status, expires_at);
CREATE INDEX idx_follow_up_turns_run_id on follow_up_turns(run_id, created_at);
CREATE INDEX idx_jobs_status_created on jobs(status, created_at);
CREATE INDEX idx_local_budget_releases_res
        on local_budget_releases(reservation_id);
CREATE INDEX idx_local_invocation_leases_run
        on local_invocation_leases(run_id, exit_status);
CREATE INDEX idx_project_memory_active_pinned
        on project_memory_entries(active, pinned, updated_at);
CREATE INDEX idx_provider_invocations_attempt on provider_invocations(attempt_id);
CREATE INDEX idx_provider_invocations_run on provider_invocations(run_id, created_at);
CREATE INDEX idx_run_admissions_run_id on run_admissions(run_id);
CREATE INDEX idx_run_budget_events_reservation_id
        on run_budget_events(reservation_id);
CREATE INDEX idx_run_budget_events_run
        on run_budget_events(run_id);
CREATE INDEX idx_run_budget_notifications_pending
        on run_budget_notifications(delivered_at, claimed_until);
CREATE INDEX idx_run_budget_notifications_source
        on run_budget_notifications(source_kind, source_id);
CREATE INDEX idx_run_budget_releases_run
        on run_budget_releases(run_id);
CREATE INDEX idx_run_budget_reservations_run
        on run_budget_reservations(run_id);
CREATE INDEX idx_session_events_session_seq
        on session_events(session_id, seq);
CREATE INDEX idx_sessions_run_id on sessions(run_id);
CREATE INDEX idx_task_attachments_run_id on task_attachments(run_id);
CREATE INDEX idx_task_context_entries_run_id on task_context_entries(run_id, created_at);
CREATE TRIGGER trg_rbe_adj_insert
    before insert on run_budget_events
    when NEW.source = 'worker_usage_adjustment'
    begin
      select case when (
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
  ) is not true
        then raise(abort, 'INVALID_WORKER_USAGE_ADJUSTMENT_DIMENSION')
      end;
    end;
CREATE TRIGGER trg_rbe_adj_update
    before update on run_budget_events
    when NEW.source = 'worker_usage_adjustment'
    begin
      select case when (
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
  ) is not true
        then raise(abort, 'INVALID_WORKER_USAGE_ADJUSTMENT_DIMENSION')
      end;
    end;
CREATE TRIGGER trg_rbr_valid_insert
    before insert on run_budget_reservations
    begin
      select case when (
    typeof(NEW.attempt_units) = 'integer' AND NEW.attempt_units >= 0
    AND typeof(NEW.reassignment_units) = 'integer' AND NEW.reassignment_units >= 0
    AND typeof(NEW.fanout_slots) = 'integer' AND NEW.fanout_slots >= 0
    AND typeof(NEW.reserved_tokens) = 'integer' AND NEW.reserved_tokens >= 0
    AND typeof(NEW.reserved_cost_usd) IN ('integer', 'real') AND NEW.reserved_cost_usd >= 0
    AND (NEW.kind != 'worker_job' OR (NEW.attempt_units = 1 AND NEW.reassignment_units = 0 AND NEW.fanout_slots = 1))
    AND (NEW.kind != 'worker_reassign' OR (NEW.attempt_units = 0 AND NEW.reassignment_units = 1 AND NEW.fanout_slots = 0))
  ) is not true
        then raise(abort, 'BUDGET_RESERVATION_CORRUPT')
      end;
    end;
CREATE TRIGGER trg_rbr_valid_update
    before update on run_budget_reservations
    begin
      select case when (
    typeof(NEW.attempt_units) = 'integer' AND NEW.attempt_units >= 0
    AND typeof(NEW.reassignment_units) = 'integer' AND NEW.reassignment_units >= 0
    AND typeof(NEW.fanout_slots) = 'integer' AND NEW.fanout_slots >= 0
    AND typeof(NEW.reserved_tokens) = 'integer' AND NEW.reserved_tokens >= 0
    AND typeof(NEW.reserved_cost_usd) IN ('integer', 'real') AND NEW.reserved_cost_usd >= 0
    AND (NEW.kind != 'worker_job' OR (NEW.attempt_units = 1 AND NEW.reassignment_units = 0 AND NEW.fanout_slots = 1))
    AND (NEW.kind != 'worker_reassign' OR (NEW.attempt_units = 0 AND NEW.reassignment_units = 1 AND NEW.fanout_slots = 0))
  ) is not true
        then raise(abort, 'BUDGET_RESERVATION_CORRUPT')
      end;
    end;
CREATE TRIGGER "trg_v13_writer_delete_artifacts"
        before delete on "artifacts"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_audit_events"
        before delete on "audit_events"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_blueprint_versions"
        before delete on "blueprint_versions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_context_archives"
        before delete on "context_archives"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_delivery_pull_requests"
        before delete on "delivery_pull_requests"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_demands"
        before delete on "demands"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_diff_review_batches"
        before delete on "diff_review_batches"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_diff_review_comments"
        before delete on "diff_review_comments"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_evidence_items"
        before delete on "evidence_items"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_execution_attempts"
        before delete on "execution_attempts"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_external_tasks"
        before delete on "external_tasks"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_follow_up_turns"
        before delete on "follow_up_turns"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_gate_results"
        before delete on "gate_results"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_human_decisions"
        before delete on "human_decisions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_jobs"
        before delete on "jobs"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_legacy_ambiguous_doc_versions"
        before delete on "legacy_ambiguous_doc_versions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_local_budget_releases"
        before delete on "local_budget_releases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_local_invocation_leases"
        before delete on "local_invocation_leases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_nodes"
        before delete on "nodes"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_phases"
        before delete on "phases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_project_instance_meta"
        before delete on "project_instance_meta"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_project_memory_entries"
        before delete on "project_memory_entries"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_projection_checkpoints"
        before delete on "projection_checkpoints"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_projects"
        before delete on "projects"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_provider_invocations"
        before delete on "provider_invocations"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_retention_locks"
        before delete on "retention_locks"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_retention_purges"
        before delete on "retention_purges"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_role_runs"
        before delete on "role_runs"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_role_sessions"
        before delete on "role_sessions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_run_admissions"
        before delete on "run_admissions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_run_budget_events"
        before delete on "run_budget_events"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_run_budget_notifications"
        before delete on "run_budget_notifications"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_run_budget_releases"
        before delete on "run_budget_releases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_run_budget_reservations"
        before delete on "run_budget_reservations"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_run_document_version_hwm"
        before delete on "run_document_version_hwm"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_run_document_version_ledger"
        before delete on "run_document_version_ledger"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_run_locks"
        before delete on "run_locks"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_run_provider_configs"
        before delete on "run_provider_configs"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_schema_migrations"
        before delete on "schema_migrations"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_session_events"
        before delete on "session_events"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_sessions"
        before delete on "sessions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_task_attachments"
        before delete on "task_attachments"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_task_context_entries"
        before delete on "task_context_entries"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_user_preferences"
        before delete on "user_preferences"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_workflow_instances"
        before delete on "workflow_instances"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_workspaces"
        before delete on "workspaces"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_delete_worktree_leases"
        before delete on "worktree_leases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_artifacts"
        before insert on "artifacts"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_audit_events"
        before insert on "audit_events"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_blueprint_versions"
        before insert on "blueprint_versions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_context_archives"
        before insert on "context_archives"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_delivery_pull_requests"
        before insert on "delivery_pull_requests"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_demands"
        before insert on "demands"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_diff_review_batches"
        before insert on "diff_review_batches"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_diff_review_comments"
        before insert on "diff_review_comments"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_evidence_items"
        before insert on "evidence_items"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_execution_attempts"
        before insert on "execution_attempts"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_external_tasks"
        before insert on "external_tasks"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_follow_up_turns"
        before insert on "follow_up_turns"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_gate_results"
        before insert on "gate_results"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_human_decisions"
        before insert on "human_decisions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_jobs"
        before insert on "jobs"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_legacy_ambiguous_doc_versions"
        before insert on "legacy_ambiguous_doc_versions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_local_budget_releases"
        before insert on "local_budget_releases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_local_invocation_leases"
        before insert on "local_invocation_leases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_nodes"
        before insert on "nodes"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_phases"
        before insert on "phases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_project_instance_meta"
        before insert on "project_instance_meta"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_project_memory_entries"
        before insert on "project_memory_entries"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_projection_checkpoints"
        before insert on "projection_checkpoints"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_projects"
        before insert on "projects"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_provider_invocations"
        before insert on "provider_invocations"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_retention_locks"
        before insert on "retention_locks"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_retention_purges"
        before insert on "retention_purges"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_role_runs"
        before insert on "role_runs"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_role_sessions"
        before insert on "role_sessions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_run_admissions"
        before insert on "run_admissions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_run_budget_events"
        before insert on "run_budget_events"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_run_budget_notifications"
        before insert on "run_budget_notifications"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_run_budget_releases"
        before insert on "run_budget_releases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_run_budget_reservations"
        before insert on "run_budget_reservations"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_run_document_version_hwm"
        before insert on "run_document_version_hwm"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_run_document_version_ledger"
        before insert on "run_document_version_ledger"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_run_locks"
        before insert on "run_locks"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_run_provider_configs"
        before insert on "run_provider_configs"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_schema_migrations"
        before insert on "schema_migrations"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_session_events"
        before insert on "session_events"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_sessions"
        before insert on "sessions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_task_attachments"
        before insert on "task_attachments"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_task_context_entries"
        before insert on "task_context_entries"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_user_preferences"
        before insert on "user_preferences"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_workflow_instances"
        before insert on "workflow_instances"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_workspaces"
        before insert on "workspaces"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_insert_worktree_leases"
        before insert on "worktree_leases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_artifacts"
        before update on "artifacts"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_audit_events"
        before update on "audit_events"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_blueprint_versions"
        before update on "blueprint_versions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_context_archives"
        before update on "context_archives"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_delivery_pull_requests"
        before update on "delivery_pull_requests"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_demands"
        before update on "demands"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_diff_review_batches"
        before update on "diff_review_batches"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_diff_review_comments"
        before update on "diff_review_comments"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_evidence_items"
        before update on "evidence_items"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_execution_attempts"
        before update on "execution_attempts"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_external_tasks"
        before update on "external_tasks"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_follow_up_turns"
        before update on "follow_up_turns"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_gate_results"
        before update on "gate_results"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_human_decisions"
        before update on "human_decisions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_jobs"
        before update on "jobs"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_legacy_ambiguous_doc_versions"
        before update on "legacy_ambiguous_doc_versions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_local_budget_releases"
        before update on "local_budget_releases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_local_invocation_leases"
        before update on "local_invocation_leases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_nodes"
        before update on "nodes"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_phases"
        before update on "phases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_project_instance_meta"
        before update on "project_instance_meta"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_project_memory_entries"
        before update on "project_memory_entries"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_projection_checkpoints"
        before update on "projection_checkpoints"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_projects"
        before update on "projects"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_provider_invocations"
        before update on "provider_invocations"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_retention_locks"
        before update on "retention_locks"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_retention_purges"
        before update on "retention_purges"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_role_runs"
        before update on "role_runs"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_role_sessions"
        before update on "role_sessions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_run_admissions"
        before update on "run_admissions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_run_budget_events"
        before update on "run_budget_events"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_run_budget_notifications"
        before update on "run_budget_notifications"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_run_budget_releases"
        before update on "run_budget_releases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_run_budget_reservations"
        before update on "run_budget_reservations"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_run_document_version_hwm"
        before update on "run_document_version_hwm"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_run_document_version_ledger"
        before update on "run_document_version_ledger"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_run_locks"
        before update on "run_locks"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_run_provider_configs"
        before update on "run_provider_configs"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_schema_migrations"
        before update on "schema_migrations"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_session_events"
        before update on "session_events"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_sessions"
        before update on "sessions"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_task_attachments"
        before update on "task_attachments"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_task_context_entries"
        before update on "task_context_entries"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_user_preferences"
        before update on "user_preferences"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_workflow_instances"
        before update on "workflow_instances"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_workspaces"
        before update on "workspaces"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v13_writer_update_worktree_leases"
        before update on "worktree_leases"
        when tekon_project_writer_protocol_version() < 13
        begin
          select raise(abort, 'PROJECT_SCHEMA_V13_WRITER_REQUIRED');
        end;
INSERT INTO schema_migrations (version, applied_at) VALUES (13, '2026-12-31T17:39:34.639Z');
INSERT INTO project_instance_meta (id, workspace_db_id, snapshot_lock_domain_id, snapshot_lock_domain_path, min_writer_schema_version, created_at) VALUES (1, 'wsdb_533bf3c8-8fe4-4568-a31e-66a945c9df3c', '', '', 13, '2026-12-31T17:39:34.639Z');
PRAGMA foreign_keys = ON;
