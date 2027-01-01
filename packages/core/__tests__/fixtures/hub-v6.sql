-- Auto-generated exact historical schema snapshot from main (cb4e051)
PRAGMA foreign_keys = OFF;
CREATE TABLE hub_audit_events (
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
      , device_id text, surface text, user_id text);
CREATE TABLE hub_devices (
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
CREATE TABLE hub_im_bindings (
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
CREATE TABLE hub_im_dedup (
        dedup_key text primary key,
        channel text not null,
        created_at text not null
      );
CREATE TABLE hub_im_task_routes (
        project_id text not null,
        run_id text not null,
        channel text not null,
        chat_id text not null,
        binding_id text not null,
        last_message_id text,
        updated_at text not null,
        primary key (project_id, run_id, channel, chat_id)
      );
CREATE TABLE hub_meta (
        id integer primary key check (id = 1),
        snapshot_lock_domain_id text not null,
        snapshot_lock_domain_path text not null,
        min_writer_schema_version integer not null default 6,
        upgraded_by_version text not null,
        created_at text not null
      );
CREATE TABLE hub_pairing_sessions (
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
CREATE TABLE hub_passkey_reg_challenges (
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
CREATE TABLE hub_principals (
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
      , user_id text);
CREATE TABLE hub_project_memberships (
        user_id text not null references hub_users(id) on delete cascade,
        project_id text not null,
        role text not null,
        granted_by_principal_id text,
        created_at text not null,
        updated_at text not null,
        primary key (user_id, project_id)
      );
CREATE TABLE hub_projects (
        id text primary key,
        name text not null,
        repo_path text not null unique,
        git_fingerprint text,
        status text not null default 'available',
        last_checked_at text not null,
        created_at text not null,
        updated_at text not null
      );
CREATE TABLE hub_push_subscriptions (
        id text primary key,
        device_id text references hub_devices(id) on delete cascade,
        principal_id text not null references hub_principals(id) on delete cascade,
        endpoint text not null unique,
        p256dh text not null,
        auth text not null,
        created_at text not null,
        updated_at text not null
      );
CREATE TABLE hub_schema_migrations (
        version integer primary key,
        applied_at text not null
      );
CREATE TABLE hub_settings (
        key text primary key,
        value_json text not null,
        updated_at text not null
      );
CREATE TABLE hub_stepup_challenges (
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
CREATE TABLE hub_stepup_grants (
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
CREATE TABLE hub_users (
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
CREATE TABLE hub_webauthn_credentials (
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
CREATE TABLE hub_worker_artifacts (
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
      , wip integer not null default 0, base_commit text, head_commit text);
CREATE TABLE hub_worker_budget_outbox (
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
      , accounting_exception_reason text, accounting_exception_at text, accounting_exception_acked_at text, accounting_exception_acked_by text, accounting_exception_acked_by_kind text, accounting_exception_ack_reason text, notification_id text, notification_conflict_evidence_json text, notification_exception_reason text);
CREATE TABLE hub_worker_enrollments (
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
CREATE TABLE hub_worker_job_attempts (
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
        created_at text not null,
        updated_at text not null,
        primary key (job_id, attempt)
      );
CREATE TABLE hub_worker_job_events (
        job_id text not null references hub_worker_jobs(id) on delete cascade,
        seq integer not null,
        attempt integer not null default 1,
        event_type text not null,
        payload_json text not null,
        created_at text not null,
        primary key (job_id, seq)
      );
CREATE TABLE hub_worker_jobs (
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
      , queue_ttl_ms integer, queue_deadline_at text, last_progress_at text, no_progress_timeout_ms integer not null default 0, attention_reason text, wip_upload_deadline_at text, writeback_required integer not null default 0, writeback_source_commit text, writeback_write_scope_json text, writeback_attempt_generation integer, writeback_commit_state text, writeback_target_ref text, writeback_old_oid text, writeback_new_oid text, writeback_artifact_sha256 text, writeback_handoff_payload_json text, dispatch_admitted integer not null default 0, wip_pull_lock_id text, budget_reservation_attempted integer not null default 0, wip_pull_lock_expires_at text, wip_pull_owner_pid integer, wip_pull_target_ref text, wip_pull_old_oid text, wip_pull_new_oid text, wip_pull_artifact_id text, managed_by text not null default 'manual', legacy_migrated integer not null default 0, workspace_db_id text, owner_workspace_db_id text, anchor_committed integer not null default 1, dispatch_key text, placement_json text, required_labels_json text, expected_run_execution_epoch integer, verified_write_scope_sha256 text, writeback_started_at text, writeback_deadline_at text, queue_ttl_remaining_ms integer, active_execution_token text, cancel_source text, stop_acked_attempt integer, stop_acked_lease_id text, stop_acked_stop_generation integer, stop_acked_at text);
CREATE TABLE hub_worker_outbox_notification_blocks (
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
CREATE TABLE hub_worker_outbox_quarantined_keys (
        idempotency_key text primary key not null,
        conflict_key text not null,
        detected_at text not null
      );
CREATE TABLE hub_worker_pending_classification_accounting (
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
CREATE TABLE hub_worker_reassign_intents (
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
      , reservation_state integer not null default 0, legacy_migrated integer not null default 0);
CREATE TABLE hub_workers (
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
CREATE INDEX idx_hub_audit_stream on hub_audit_events(stream_id, created_at, id);
CREATE INDEX idx_hub_devices_principal on hub_devices(principal_id);
CREATE INDEX idx_hub_im_bindings_lookup
        on hub_im_bindings(channel, external_user_id, enabled);
CREATE INDEX idx_hub_im_dedup_created on hub_im_dedup(created_at);
CREATE INDEX idx_hub_pairing_code_hash on hub_pairing_sessions(code_hash);
CREATE INDEX idx_hub_principals_hash on hub_principals(token_sha256);
CREATE INDEX idx_hub_project_memberships_project on hub_project_memberships(project_id);
CREATE INDEX idx_hub_users_status on hub_users(status, global_role);
CREATE INDEX idx_hub_worker_artifacts_job on hub_worker_artifacts(job_id);
CREATE UNIQUE INDEX idx_hub_worker_artifacts_single_wip
        on hub_worker_artifacts(job_id, attempt)
        where wip = 1;
CREATE INDEX idx_hub_worker_budget_outbox_pending
        on hub_worker_budget_outbox(settled_at, updated_at);
CREATE INDEX idx_hub_worker_enroll_hash on hub_worker_enrollments(code_hash);
CREATE INDEX idx_hub_worker_job_attempts_job
        on hub_worker_job_attempts(job_id, attempt);
CREATE INDEX idx_hub_worker_jobs_deadline
        on hub_worker_jobs(status, queue_deadline_at);
CREATE UNIQUE INDEX idx_hub_worker_jobs_dispatch_key
        on hub_worker_jobs(dispatch_key)
        where dispatch_key is not null;
CREATE UNIQUE INDEX idx_hub_worker_jobs_handoff_dedup
        on hub_worker_jobs(project_id, run_id, request_id)
        where request_id is not null;
CREATE INDEX idx_hub_worker_jobs_run on hub_worker_jobs(project_id, run_id);
CREATE INDEX idx_hub_worker_jobs_status on hub_worker_jobs(status, lease_expires_at);
CREATE INDEX idx_hub_worker_pending_class_job
        on hub_worker_pending_classification_accounting(job_id, resolved_at);
CREATE INDEX idx_hub_worker_reassign_intents_job
        on hub_worker_reassign_intents(job_id, status, expires_at);
CREATE INDEX idx_hub_workers_principal on hub_workers(principal_id);
CREATE INDEX idx_hub_workers_status on hub_workers(status, lease_expires_at);
CREATE TRIGGER trg_hub_v6_unanchored_claim
    before update of status on hub_worker_jobs
    when NEW.status = 'leased'
      and OLD.status = 'queued'
      and (NEW.anchor_committed != 1 or NEW.queue_ttl_remaining_ms is not null)
    begin
      select raise(abort, 'HUB_SCHEMA_V6_UNANCHORED_OR_FROZEN_CLAIM');
    end;
CREATE TRIGGER trg_outbox_no_null_key_insert
    before insert on hub_worker_budget_outbox
    when NEW.idempotency_key is null
    begin
      select raise(abort, 'HUB_OUTBOX_NULL_IDEMPOTENCY_KEY_FORBIDDEN');
    end;
CREATE TRIGGER trg_outbox_quarantined_no_delete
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
CREATE TRIGGER trg_outbox_quarantined_no_update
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
CREATE TRIGGER trg_quarantined_keys_no_delete
    before delete on hub_worker_outbox_quarantined_keys
    begin
      select raise(abort, 'HUB_QUARANTINED_KEYS_APPEND_ONLY');
    end;
CREATE TRIGGER trg_quarantined_keys_no_update
    before update on hub_worker_outbox_quarantined_keys
    begin
      select raise(abort, 'HUB_QUARANTINED_KEYS_APPEND_ONLY');
    end;
CREATE TRIGGER "trg_v6_writer_delete_hub_audit_events"
        before delete on "hub_audit_events"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_devices"
        before delete on "hub_devices"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_im_bindings"
        before delete on "hub_im_bindings"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_im_dedup"
        before delete on "hub_im_dedup"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_im_task_routes"
        before delete on "hub_im_task_routes"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_meta"
        before delete on "hub_meta"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_pairing_sessions"
        before delete on "hub_pairing_sessions"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_passkey_reg_challenges"
        before delete on "hub_passkey_reg_challenges"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_principals"
        before delete on "hub_principals"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_project_memberships"
        before delete on "hub_project_memberships"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_projects"
        before delete on "hub_projects"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_push_subscriptions"
        before delete on "hub_push_subscriptions"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_schema_migrations"
        before delete on "hub_schema_migrations"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_settings"
        before delete on "hub_settings"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_stepup_challenges"
        before delete on "hub_stepup_challenges"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_stepup_grants"
        before delete on "hub_stepup_grants"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_users"
        before delete on "hub_users"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_webauthn_credentials"
        before delete on "hub_webauthn_credentials"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_worker_artifacts"
        before delete on "hub_worker_artifacts"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_worker_budget_outbox"
        before delete on "hub_worker_budget_outbox"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_worker_enrollments"
        before delete on "hub_worker_enrollments"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_worker_job_attempts"
        before delete on "hub_worker_job_attempts"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_worker_job_events"
        before delete on "hub_worker_job_events"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_worker_jobs"
        before delete on "hub_worker_jobs"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_worker_outbox_notification_blocks"
        before delete on "hub_worker_outbox_notification_blocks"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_worker_outbox_quarantined_keys"
        before delete on "hub_worker_outbox_quarantined_keys"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_worker_pending_classification_accounting"
        before delete on "hub_worker_pending_classification_accounting"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_worker_reassign_intents"
        before delete on "hub_worker_reassign_intents"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_delete_hub_workers"
        before delete on "hub_workers"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_audit_events"
        before insert on "hub_audit_events"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_devices"
        before insert on "hub_devices"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_im_bindings"
        before insert on "hub_im_bindings"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_im_dedup"
        before insert on "hub_im_dedup"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_im_task_routes"
        before insert on "hub_im_task_routes"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_meta"
        before insert on "hub_meta"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_pairing_sessions"
        before insert on "hub_pairing_sessions"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_passkey_reg_challenges"
        before insert on "hub_passkey_reg_challenges"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_principals"
        before insert on "hub_principals"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_project_memberships"
        before insert on "hub_project_memberships"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_projects"
        before insert on "hub_projects"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_push_subscriptions"
        before insert on "hub_push_subscriptions"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_schema_migrations"
        before insert on "hub_schema_migrations"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_settings"
        before insert on "hub_settings"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_stepup_challenges"
        before insert on "hub_stepup_challenges"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_stepup_grants"
        before insert on "hub_stepup_grants"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_users"
        before insert on "hub_users"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_webauthn_credentials"
        before insert on "hub_webauthn_credentials"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_worker_artifacts"
        before insert on "hub_worker_artifacts"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_worker_budget_outbox"
        before insert on "hub_worker_budget_outbox"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_worker_enrollments"
        before insert on "hub_worker_enrollments"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_worker_job_attempts"
        before insert on "hub_worker_job_attempts"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_worker_job_events"
        before insert on "hub_worker_job_events"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_worker_jobs"
        before insert on "hub_worker_jobs"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_worker_outbox_notification_blocks"
        before insert on "hub_worker_outbox_notification_blocks"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_worker_outbox_quarantined_keys"
        before insert on "hub_worker_outbox_quarantined_keys"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_worker_pending_classification_accounting"
        before insert on "hub_worker_pending_classification_accounting"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_worker_reassign_intents"
        before insert on "hub_worker_reassign_intents"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_insert_hub_workers"
        before insert on "hub_workers"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_audit_events"
        before update on "hub_audit_events"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_devices"
        before update on "hub_devices"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_im_bindings"
        before update on "hub_im_bindings"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_im_dedup"
        before update on "hub_im_dedup"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_im_task_routes"
        before update on "hub_im_task_routes"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_meta"
        before update on "hub_meta"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_pairing_sessions"
        before update on "hub_pairing_sessions"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_passkey_reg_challenges"
        before update on "hub_passkey_reg_challenges"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_principals"
        before update on "hub_principals"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_project_memberships"
        before update on "hub_project_memberships"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_projects"
        before update on "hub_projects"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_push_subscriptions"
        before update on "hub_push_subscriptions"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_schema_migrations"
        before update on "hub_schema_migrations"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_settings"
        before update on "hub_settings"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_stepup_challenges"
        before update on "hub_stepup_challenges"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_stepup_grants"
        before update on "hub_stepup_grants"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_users"
        before update on "hub_users"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_webauthn_credentials"
        before update on "hub_webauthn_credentials"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_worker_artifacts"
        before update on "hub_worker_artifacts"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_worker_budget_outbox"
        before update on "hub_worker_budget_outbox"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_worker_enrollments"
        before update on "hub_worker_enrollments"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_worker_job_attempts"
        before update on "hub_worker_job_attempts"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_worker_job_events"
        before update on "hub_worker_job_events"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_worker_jobs"
        before update on "hub_worker_jobs"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_worker_outbox_notification_blocks"
        before update on "hub_worker_outbox_notification_blocks"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_worker_outbox_quarantined_keys"
        before update on "hub_worker_outbox_quarantined_keys"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_worker_pending_classification_accounting"
        before update on "hub_worker_pending_classification_accounting"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_worker_reassign_intents"
        before update on "hub_worker_reassign_intents"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
CREATE TRIGGER "trg_v6_writer_update_hub_workers"
        before update on "hub_workers"
        when tekon_hub_writer_protocol_version() < 6
        begin
          select raise(abort, 'HUB_SCHEMA_V6_WRITER_REQUIRED');
        end;
INSERT INTO hub_schema_migrations (version, applied_at) VALUES (6, '2026-12-31T17:39:34.596Z');
INSERT INTO hub_meta (id, snapshot_lock_domain_id, snapshot_lock_domain_path, min_writer_schema_version, upgraded_by_version, created_at) VALUES (1, '', '', 6, '0.50.0', '2026-12-31T17:39:34.596Z');
PRAGMA foreign_keys = ON;
