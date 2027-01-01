import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  cancelUnanchoredEngineWorkerJob,
  capUntrustedRemoteOutputCollection,
  claimNextWorkerJob,
  classifyAvailabilityDiagnostic,
  classifyDiagnosticCodeForOrchestrator,
  classifyLocalFailureDiagnosticCode,
  commitEngineWorkerJobAnchor,
  completeWorkerJob,
  computeOrchestratorPayloadHash,
  createWorkerEnrollment,
  enqueueEngineWorkerJob,
  enqueueOrchestratorOutboxInTx,
  enqueueWorkerJob,
  flushOrchestratorPostCommitOutbox,
  freezeQueuedWorkerJobsForRun,
  getFailoverAction,
  getProjectWorkspaceDbId,
  migrateDatabase,
  openHubDatabase,
  openTekonDatabase,
  redeemWorkerEnrollment,
  renewWorkerJobLease,
  requeueUnstartedLeasedJobForQuestionInTx,
  reserveRunBudgetSlot,
  sanitizeRemoteWorkerFailureCode,
  settleRunBudgetEvent,
  startWorkerJobLease,
  sweepExpiredWorkerLeases,
  unfreezeQueuedWorkerJobsForRun,
  wrapUntrustedRemoteData,
  type HubPrincipal,
} from '../../src/index.js';
import { classifyProviderFailure, scanFailureSignalsForAuthoritativeCode } from '../../src/runtime/provider-diagnostics.js';
import { parseProviderStdoutText } from '../../src/runtime/general-output.js';

const OWNER_ACTOR: HubPrincipal = {
  id: 'prn_owner_local',
  kind: 'owner-local',
  label: 'Owner',
  scopes: ['read', 'operate', 'approve', 'admin'],
  projectIds: ['*'],
  userId: null,
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  revokedAt: null,
  lastUsedAt: null,
};

describe('M4-G2 Wave 2: orchestrator failure policy, untrusted data, budget & worker hooks', () => {
  it('classifies transient whitelist vs deterministic & unrecognized diagnostic codes strictly', () => {
    for (const code of [
      'rate-limited',
      'provider-unavailable',
      'network-unreachable',
      'server-timeout',
      'lease_expired',
    ]) {
      const decision = classifyDiagnosticCodeForOrchestrator(code);
      expect(decision.category).toBe('transient');
      expect(decision.allowed).toBe(true);
    }

    for (const code of [
      'not-installed',
      'not-authenticated',
      'invalid-config',
      'approval-blocked',
      'model-unavailable',
      'quota-exhausted',
      'exit-nonzero',
      'cancelled',
      'no_progress_timeout',
      'execution-timeout',
      'worker_offline',
      'executor_unauthenticated',
      'policy_denied',
      'worker_revoked',
      'protocol_incompatible',
      'writeback_conflict',
      'writeback_failed',
      'budget_exceeded',
      'run_quarantined',
      'operator_attention',
      'queue_ttl_expired',
      'worker_unclassified_failure',
    ]) {
      const decision = classifyDiagnosticCodeForOrchestrator(code);
      expect(decision.category).toBe('deterministic');
      expect(decision.allowed).toBe(false);
    }

    for (const code of [null, undefined, '', 'custom-unknown-code']) {
      const decision = classifyDiagnosticCodeForOrchestrator(code);
      expect(decision.category).toBe('unrecognized');
      expect(decision.allowed).toBe(false);
    }
  });

  it('enforces deterministic-beats-transient mixed-signal precedence for local failures', () => {
    // Auth failure beats 429 & timeout
    expect(
      classifyLocalFailureDiagnosticCode({
        errorText: 'HTTP 429 rate limit and 401 unauthorized invalid api key',
      }),
    ).toBe('not-authenticated');

    // Quota exhaustion beats plain 429 rate-limited
    expect(
      classifyLocalFailureDiagnosticCode({
        errorText: 'HTTP 429 Too Many Requests: insufficient_quota exceeded billing limit',
      }),
    ).toBe('quota-exhausted');

    // Plain 429 is transient rate-limited
    expect(
      classifyLocalFailureDiagnosticCode({
        errorText: 'HTTP 429 Too Many Requests: please retry after 5s',
      }),
    ).toBe('rate-limited');

    // no-progress timeout vs execution timeout vs upstream server-timeout
    expect(
      classifyLocalFailureDiagnosticCode({
        timeoutReason: 'no-progress',
        errorText: '504 Gateway Timeout',
      }),
    ).toBe('no_progress_timeout');
    expect(
      classifyLocalFailureDiagnosticCode({
        timeoutReason: 'timeout',
        errorText: '504 Gateway Timeout',
      }),
    ).toBe('execution-timeout');
    expect(
      classifyLocalFailureDiagnosticCode({
        errorText: 'upstream 504 Gateway Timeout from API',
      }),
    ).toBe('server-timeout');

    // R15-07: Mixed HTTP 401 / auth failed / quota exhausted + HTTP 429 MUST ALWAYS fail deterministically!
    expect(
      classifyLocalFailureDiagnosticCode({
        providerDiagnosticCode: 'exit-nonzero',
        errorText: 'HTTP 401: authentication failed after HTTP 429',
      }),
    ).toBe('not-authenticated');
    expect(
      classifyLocalFailureDiagnosticCode({
        providerDiagnosticCode: 'exit-nonzero',
        errorText: 'HTTP 429: quota exhausted',
      }),
    ).toBe('quota-exhausted');
    expect(
      classifyLocalFailureDiagnosticCode({
        providerDiagnosticCode: 'exit-nonzero',
        errorText: 'HTTP 429: quota-exhausted',
      }),
    ).toBe('quota-exhausted');
    expect(
      classifyLocalFailureDiagnosticCode({
        providerDiagnosticCode: 'exit-nonzero',
        errorText: 'HTTP 429: insufficient_quota',
      }),
    ).toBe('quota-exhausted');

    // R16-03: Natural-language quota exhaustion, snake_case invalid_api_key, and long 429 messages truncated past 300 chars
    expect(
      classifyLocalFailureDiagnosticCode({
        providerDiagnosticCode: 'exit-nonzero',
        errorText: 'HTTP 429: Your current quota is exhausted',
      }),
    ).toBe('quota-exhausted');
    expect(
      classifyLocalFailureDiagnosticCode({
        providerDiagnosticCode: 'exit-nonzero',
        errorText: 'HTTP 429: invalid_api_key',
      }),
    ).toBe('not-authenticated');
    const long429WithLateQuota = `HTTP 429 Too Many Requests: ${'x'.repeat(420)} final detail: quota exhausted`;
    const provDiag = classifyProviderFailure({
      provider: 'codex',
      command: 'codex',
      protocolError: long429WithLateQuota,
      result: {
        exitCode: 1,
        signal: null,
        timedOut: false,
        cancelled: false,
        durationMs: 100,
        stdoutPath: undefined,
        stderrPath: undefined,
      },
    });
    expect(provDiag.rawReason).toContain('quota exhausted');
    expect(
      classifyLocalFailureDiagnosticCode({
        providerDiagnosticCode: provDiag.code,
        errorText: `${provDiag.rawReason ?? ''}\n${provDiag.message}`,
      }),
    ).toBe('quota-exhausted');

    // R17-04: Expired API key + 429 & deterministic-first alignment in classifyAvailabilityDiagnostic
    expect(
      classifyLocalFailureDiagnosticCode({
        providerDiagnosticCode: 'exit-nonzero',
        errorText: 'HTTP 429: API key has expired',
      }),
    ).toBe('not-authenticated');
    expect(
      classifyAvailabilityDiagnostic({
        protocolError: 'HTTP 429: API key has expired',
        exitCode: 1,
      }),
    ).toBe('not-authenticated');
    expect(
      getFailoverAction(
        classifyAvailabilityDiagnostic({
          protocolError: 'HTTP 429: invalid_api_key',
          exitCode: 1,
        }),
        { fallbackOnAuthError: false },
      ),
    ).toBe('none');
    expect(
      getFailoverAction(
        classifyAvailabilityDiagnostic({
          protocolError: 'HTTP 429: Your current quota is exhausted',
          exitCode: 1,
        }),
        { fallbackOnAuthError: false },
      ),
    ).toBe('none');

    // Unrecognized free text fails closed to exit-nonzero
    expect(
      classifyLocalFailureDiagnosticCode({
        errorText: 'TypeError: cannot read property foo of undefined',
      }),
    ).toBe('exit-nonzero');
  });

  it('sanitizes remote worker failure codes to strict deterministic subset (never trusts transient claims)', () => {
    expect(sanitizeRemoteWorkerFailureCode('executor_unauthenticated')).toBe(
      'executor_unauthenticated',
    );
    expect(sanitizeRemoteWorkerFailureCode('policy_denied')).toBe('policy_denied');

    // Worker CANNOT self-report transient codes to trigger orchestrator auto-retry
    expect(sanitizeRemoteWorkerFailureCode('rate-limited')).toBe('worker_unclassified_failure');
    expect(sanitizeRemoteWorkerFailureCode('lease_expired')).toBe('worker_unclassified_failure');
    expect(sanitizeRemoteWorkerFailureCode('network-unreachable')).toBe('worker_unclassified_failure');
    expect(sanitizeRemoteWorkerFailureCode('server-timeout')).toBe('worker_unclassified_failure');
    expect(sanitizeRemoteWorkerFailureCode('provider-unavailable')).toBe('worker_unclassified_failure');
    expect(sanitizeRemoteWorkerFailureCode('')).toBe('worker_unclassified_failure');
    expect(sanitizeRemoteWorkerFailureCode(null)).toBe('worker_unclassified_failure');
  });

  it('wraps untrusted remote data safely with UTF-8 boundary truncation and collection cap', () => {
    const cjk = '你好世界🚀'.repeat(100);
    const wrapped = wrapUntrustedRemoteData({
      origin: 'remote_worker',
      fieldKind: 'worker_result_document',
      sourceRef: { workerId: 'wrk_1', jobId: 'wjob_1' },
      rawContent: cjk,
      maxBytes: 64,
    });
    expect(wrapped.trustLevel).toBe('untrusted');
    expect(wrapped.origin).toBe('remote_worker');
    expect(wrapped.instructionHandling).toBe('DATA_ONLY_NEVER_EXECUTE');
    expect(wrapped.hashScope).toBe('persisted_utf8_pre_truncation');
    expect(wrapped.rawSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(wrapped.truncated).toBe(true);
    // Must not contain U+FFFD replacement character from split multi-byte UTF-8 sequence
    expect(wrapped.content).not.toContain('\uFFFD');
    expect(Buffer.byteLength(wrapped.content, 'utf8')).toBeLessThanOrEqual(64);

    // Collection cap drops/truncates gracefully without crashing
    const items = Array.from({ length: 10 }, (_, idx) =>
      wrapUntrustedRemoteData({
        origin: 'unknown_legacy',
        fieldKind: 'artifact_content',
        sourceRef: { artifactId: `art_${idx}` },
        rawContent: 'x'.repeat(200),
      }),
    );
    const capped = capUntrustedRemoteOutputCollection(items, { maxTotalBytes: 500 });
    expect(capped.collectionTruncated).toBe(true);
    expect(capped.totalCount).toBe(10);
    const totalBytes = capped.items.reduce(
      (sum, it) => sum + Buffer.byteLength(it.content, 'utf8'),
      0,
    );
    expect(totalBytes).toBeLessThanOrEqual(500);
    expect(capped.items.length).toBeLessThan(items.length);
  });

  it('produces canonical deterministic payload_sha256 independent of object key order', () => {
    const h1 = computeOrchestratorPayloadHash({ b: 2, a: 1, nested: { y: true, x: 'ok' } });
    const h2 = computeOrchestratorPayloadHash({ nested: { x: 'ok', y: true }, a: 1, b: 2 });
    const h3 = computeOrchestratorPayloadHash({ a: 1, b: 3, nested: { x: 'ok', y: true } });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });

  it('supports orchestrator_reassign reservation & settlement and trips maxReassignments', () => {
    const db = openTekonDatabase({ filename: ':memory:' });
    migrateDatabase(db);
    const now = new Date().toISOString();
    db.prepare('insert into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)').run(
      'proj_1',
      'Demo',
      '/tmp/demo',
      now,
    );
    db.prepare('insert into demands (id, title, body, created_at) values (?, ?, ?, ?)').run(
      'dem_1',
      'Test',
      'Body',
      now,
    );
    db.prepare(
      `insert into workflow_instances (
         id, project_id, demand_id, status, kind, budget_json, created_at, updated_at
       ) values (?, ?, ?, 'running', 'workflow', ?, ?, ?)`,
    ).run('run_1', 'proj_1', 'dem_1', JSON.stringify({ maxReassignments: 1 }), now, now);

    // Invalid unit mix throws BUDGET_INVALID_UNITS
    expect(() =>
      reserveRunBudgetSlot(db, {
        runId: 'run_1',
        kind: 'orchestrator_reassign',
        reservationId: 'ores:bad1',
        attemptUnits: 1,
        reassignmentUnits: 1,
        fanoutSlots: 0,
      }),
    ).toThrow(/BUDGET_INVALID_UNITS/);

    // First reassignment succeeds & settles cleanly
    const r1 = reserveRunBudgetSlot(db, {
      runId: 'run_1',
      kind: 'orchestrator_reassign',
      reservationId: 'ores:cmd_1',
      attemptUnits: 0,
      reassignmentUnits: 1,
      fanoutSlots: 0,
    });
    expect(r1.allowed).toBe(true);
    expect(r1.reservationId).toBe('ores:cmd_1');

    const s1 = settleRunBudgetEvent(db, {
      runId: 'run_1',
      source: 'orchestrator_reassign',
      idempotencyKey: 'orch_reassign:run_1:node_1:g2',
      reservationId: 'ores:cmd_1',
      attemptUnits: 0,
      reassignmentUnits: 1,
    });
    expect(s1.recorded).toBe(true);
    expect(s1.usage.reassignments).toBe(1);

    // Second reassignment trips maxReassignments
    const r2 = reserveRunBudgetSlot(db, {
      runId: 'run_1',
      kind: 'orchestrator_reassign',
      reservationId: 'ores:cmd_2',
      attemptUnits: 0,
      reassignmentUnits: 1,
      fanoutSlots: 0,
    });
    expect(r2.allowed).toBe(false);
    expect(r2.trip?.dimension).toBe('maxReassignments');
    db.close();
  });

  it('persists Hub-authoritative diagnostic_code on completeWorkerJob & lease expiry, and requeues unstarted leased jobs for human question', () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'tekon-orch-w2-'));
    const hubDb = openHubDatabase({ userHome: tmpHome });
    try {
    const now = new Date().toISOString();
    hubDb
      .prepare(
        `insert into hub_projects (id, name, repo_path, created_at, updated_at, last_checked_at)
         values ('proj_1', 'Demo', ?, ?, ?, ?)`,
      )
      .run(join(tmpHome, 'demo'), now, now, now);

    const enrollTok = createWorkerEnrollment(hubDb, {
      label: 'worker-a',
      projectIds: ['proj_1'],
      trustZone: 'local-trusted',
      issuer: OWNER_ACTOR,
    });
    const enrolled = redeemWorkerEnrollment(hubDb, {
      code: enrollTok.enrollmentCode,
      name: 'worker-a',
      os: 'linux',
      arch: 'x64',
      hostname: 'test-host',
      userHome: tmpHome,
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: [],
        capabilities: [],
        hasGui: false,
        computerUse: false,
        labels: [],
        executorAuth: { mock: 'authenticated' },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: {
        readOnly: false,
        maxConcurrency: 2,
        allowedExecutors: ['mock'],
        sandboxMode: 'host-process',
        allowedProjectCount: 1,
        allowsAllProjects: false,
      },
    });

    // 1. Worker reports transient code 'rate-limited' -> Hub ignores and stores 'worker_unclassified_failure'
    const job1 = enqueueWorkerJob(hubDb, {
      projectId: 'proj_1',
      runId: 'run_1',
      nodeId: 'node_1',
      jobKind: 'node_exec',
      managedBy: 'engine',
      driver: 'mock',
      requiresWrite: false,
      payload: { prompt: 'hi', driver: 'mock', model: 'mock-default' },
      workspaceDbId: 'ws_1',
      actor: OWNER_ACTOR,
    });
    const claimed1 = claimNextWorkerJob(hubDb, {
      workerId: enrolled.worker.id,
      principalId: enrolled.principal.id,
      userHome: tmpHome,
    });
    expect(claimed1?.jobId).toBe(job1.id);
    completeWorkerJob(hubDb, {
      jobId: job1.id,
      workerId: enrolled.worker.id,
      principalId: enrolled.principal.id,
      leaseId: claimed1!.envelope.leaseId,
      status: 'failed',
      errorMessage: '429 rate limited',
      failureCode: 'rate-limited',
    });
    const att1 = hubDb
      .prepare('select diagnostic_code from hub_worker_job_attempts where job_id = ? and attempt = 1')
      .get(job1.id) as { diagnostic_code: string | null };
    expect(att1.diagnostic_code).toBe('worker_unclassified_failure');

    // 2. Worker reports 'policy_denied' -> Hub persists deterministic 'policy_denied'
    const job2 = enqueueWorkerJob(hubDb, {
      projectId: 'proj_1',
      runId: 'run_1',
      nodeId: 'node_2',
      jobKind: 'node_exec',
      managedBy: 'engine',
      driver: 'mock',
      requiresWrite: false,
      payload: { prompt: 'hi', driver: 'mock', model: 'mock-default' },
      workspaceDbId: 'ws_1',
      actor: OWNER_ACTOR,
    });
    const claimed2 = claimNextWorkerJob(hubDb, {
      workerId: enrolled.worker.id,
      principalId: enrolled.principal.id,
      userHome: tmpHome,
    });
    completeWorkerJob(hubDb, {
      jobId: job2.id,
      workerId: enrolled.worker.id,
      principalId: enrolled.principal.id,
      leaseId: claimed2!.envelope.leaseId,
      status: 'failed',
      errorMessage: 'WORKER_POLICY_DENIED: readOnly',
      failureCode: 'policy_denied',
    });
    const att2 = hubDb
      .prepare('select diagnostic_code from hub_worker_job_attempts where job_id = ? and attempt = 1')
      .get(job2.id) as { diagnostic_code: string | null };
    expect(att2.diagnostic_code).toBe('policy_denied');

    // 3. Requeue unstarted leased job for human question preserves reservation_state = 2 & restores active_jobs
    const { job: job3 } = enqueueEngineWorkerJob(hubDb, {
      projectId: 'proj_1',
      workspaceDbId: 'ws_1',
      runId: 'run_1',
      nodeId: 'node_3',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer' },
      requiresWrite: false,
      payload: { prompt: 'hi', driver: 'mock', model: 'mock-default' },
      actor: OWNER_ACTOR,
    });
    commitEngineWorkerJobAnchor(hubDb, { jobId: job3.id, attempt: 1 });
    const claimed3 = claimNextWorkerJob(hubDb, {
      workerId: enrolled.worker.id,
      principalId: enrolled.principal.id,
      userHome: tmpHome,
    });
    expect(claimed3?.jobId).toBe(job3.id);
    hubDb
      .prepare('update hub_worker_job_attempts set reservation_state = 2 where job_id = ? and attempt = 1')
      .run(job3.id);
    const reqRes = requeueUnstartedLeasedJobForQuestionInTx(hubDb, {
      jobId: job3.id,
      attempt: 1,
      leaseId: claimed3!.envelope.leaseId,
      workerId: enrolled.worker.id,
      freezeEpoch: 3,
      hasActiveProjectReservation: true,
    });
    expect(reqRes.requeued).toBe(true);
    const workerAfter = hubDb
      .prepare('select active_jobs from hub_workers where id = ?')
      .get(enrolled.worker.id) as { active_jobs: number };
    expect(workerAfter.active_jobs).toBe(0);
    const job3Row = hubDb
      .prepare('select status, lease_id, queue_ttl_remaining_ms, budget_reservation_attempted from hub_worker_jobs where id = ?')
      .get(job3.id) as {
      status: string;
      lease_id: string | null;
      queue_ttl_remaining_ms: number | null;
      budget_reservation_attempted: number;
    };
    expect(job3Row.status).toBe('queued');
    expect(job3Row.lease_id).toBeNull();
    expect(job3Row.queue_ttl_remaining_ms).not.toBeNull();
    expect(job3Row.budget_reservation_attempted).toBe(2);
    const att3 = hubDb
      .prepare('select frozen_in_epoch, reservation_state, executed from hub_worker_job_attempts where job_id = ? and attempt = 1')
      .get(job3.id) as { frozen_in_epoch: number; reservation_state: number; executed: number };
    expect(att3).toEqual({ frozen_in_epoch: 3, reservation_state: 2, executed: 0 });

    // Frozen job cannot be claimed until unfrozen
    expect(
      claimNextWorkerJob(hubDb, {
        workerId: enrolled.worker.id,
        principalId: enrolled.principal.id,
        userHome: tmpHome,
      }),
    ).toBeNull();

    // Unfreezing epoch 3 makes job3 claimable again!
    const unfrozen = unfreezeQueuedWorkerJobsForRun(hubDb, {
      projectId: 'proj_1',
      runId: 'run_1',
      freezeEpoch: 3,
      workspaceDbId: 'ws_1',
    });
    expect(unfrozen).toEqual([job3.id]);
    const reclaimed3 = claimNextWorkerJob(hubDb, {
      workerId: enrolled.worker.id,
      principalId: enrolled.principal.id,
      userHome: tmpHome,
    });
    expect(reclaimed3?.jobId).toBe(job3.id);

    // 4. Lease expiration writes 'lease_expired' onto both attention_reason and diagnostic_code
    const expiredIso = new Date(Date.now() - 10_000).toISOString();
    hubDb
      .prepare('update hub_worker_jobs set lease_expires_at = ? where id = ?')
      .run(expiredIso, job3.id);
    const swept = sweepExpiredWorkerLeases(hubDb, Date.now());
    expect(swept.interruptedJobIds).toContain(job3.id);
    const job3Expired = hubDb
      .prepare('select status, attention_reason from hub_worker_jobs where id = ?')
      .get(job3.id) as { status: string; attention_reason: string | null };
    expect(job3Expired).toEqual({ status: 'interrupted', attention_reason: 'lease_expired' });
    const att3Expired = hubDb
      .prepare('select diagnostic_code from hub_worker_job_attempts where job_id = ? and attempt = 1')
      .get(job3.id) as { diagnostic_code: string | null };
    expect(att3Expired.diagnostic_code).toBe('lease_expired');

    hubDb.close();
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('closes R15-04, R15-06 & R15-S2: claim-time TTL preservation on requeue, renewal-first lease_expired diagnostic, and partial unfreeze finite-TTL idempotency', () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'tekon-r15-unit-'));
    try {
      const hubDb = openHubDatabase({ userHome: tmpHome });
      const nowInit = new Date().toISOString();
      hubDb
        .prepare(
          `insert into hub_projects (id, name, repo_path, created_at, updated_at, last_checked_at)
           values ('proj_r15', 'R15', ?, ?, ?, ?)`,
        )
        .run(join(tmpHome, 'r15-repo'), nowInit, nowInit, nowInit);
      const enroll = createWorkerEnrollment(hubDb, {
        label: 'r15-worker',
        projectIds: ['proj_r15'],
        trustZone: 'local-trusted',
        issuer: OWNER_ACTOR,
      });
      const enrolled = redeemWorkerEnrollment(hubDb, {
        code: enroll.enrollmentCode,
        name: 'r15-worker',
        os: 'darwin',
        arch: 'arm64',
        hostname: 'r15-host',
        userHome: tmpHome,
        capabilities: {
          executors: ['codex'],
          models: {},
          tools: [],
          capabilities: [],
          hasGui: false,
          computerUse: false,
          labels: [],
          executorAuth: { codex: 'authenticated' },
          protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
        },
        policySummary: {
          allowedExecutors: ['codex'],
          maxConcurrency: 4,
          readOnly: false,
          sandboxMode: 'host-process',
          allowedProjectCount: 1,
          allowsAllProjects: false,
        },
      });

      // 1. R15-04: 30s TTL job claimed at t=29.5s (500ms remaining!), frozen at t=31s, requeued at t=32s, unfrozen at t=40s
      const t0 = Date.now() - 60_000;
      const { job: job04 } = enqueueEngineWorkerJob(hubDb, {
        projectId: 'proj_r15',
        workspaceDbId: 'ws_r15',
        runId: 'run_r15_04',
        nodeId: 'n_04',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'codex',
        targetWorkerId: enrolled.worker.id,
        queueTtlMs: 30_000,
        placement: { mode: 'pin', workerId: enrolled.worker.id, queueTtlMs: 30_000 },
        requiresWrite: false,
        crossBoundaryApproved: true,
        approvedWorkerId: enrolled.worker.id,
        payload: { prompt: 'r15-04', driver: 'codex', model: 'gpt-5' },
        actor: OWNER_ACTOR,
      });
      commitEngineWorkerJobAnchor(hubDb, { jobId: job04.id, attempt: 1 });
      // Align job creation and 30s deadline to exact t0
      hubDb
        .prepare('update hub_worker_jobs set created_at = ?, queue_deadline_at = ? where id = ?')
        .run(new Date(t0).toISOString(), new Date(t0 + 30_000).toISOString(), job04.id);
      hubDb
        .prepare('update hub_worker_job_attempts set created_at = ?, queued_at = ? where job_id = ?')
        .run(new Date(t0).toISOString(), new Date(t0).toISOString(), job04.id);
      hubDb
        .prepare('update hub_workers set lease_expires_at = ? where id = ?')
        .run(new Date(t0 + 300_000).toISOString(), enrolled.worker.id);

      const claimed04 = claimNextWorkerJob(hubDb, {
        workerId: enrolled.worker.id,
        principalId: enrolled.principal.id,
        userHome: tmpHome,
        nowMs: t0 + 29_500,
      });
      expect(claimed04?.jobId).toBe(job04.id);
      const req04 = requeueUnstartedLeasedJobForQuestionInTx(hubDb, {
        jobId: job04.id,
        attempt: 1,
        leaseId: claimed04!.envelope.leaseId,
        workerId: enrolled.worker.id,
        freezeEpoch: 1,
        hasActiveProjectReservation: true,
        frozenAtIso: new Date(t0 + 31_000).toISOString(),
        nowMs: t0 + 32_000,
      });
      expect(req04.requeued).toBe(true);
      const frozen04Row = hubDb
        .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(job04.id) as { status: string; queue_ttl_remaining_ms: number | null };
      expect(frozen04Row).toEqual({ status: 'queued', queue_ttl_remaining_ms: 500 });

      // Unfreeze at t=40s -> MUST stay `queued` (NOT `queue_ttl_expired`) with deadline = t0 + 40.5s!
      const unfrozen04 = unfreezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r15',
        runId: 'run_r15_04',
        freezeEpoch: 1,
        workspaceDbId: 'ws_r15',
        frozenAtIso: new Date(t0 + 31_000).toISOString(),
        nowMs: t0 + 40_000,
      });
      expect(unfrozen04).toEqual([job04.id]);
      const postUnfreeze04 = hubDb
        .prepare('select status, queue_ttl_remaining_ms, queue_deadline_at from hub_worker_jobs where id = ?')
        .get(job04.id) as { status: string; queue_ttl_remaining_ms: number | null; queue_deadline_at: string | null };
      expect(postUnfreeze04.status).toBe('queued');
      expect(postUnfreeze04.queue_ttl_remaining_ms).toBeNull();
      expect(Date.parse(postUnfreeze04.queue_deadline_at!)).toBe(t0 + 40_500);

      // 2. R15-06: Renewal-first lease expiration writes identical `attention_reason='lease_expired'` & `diagnostic_code='lease_expired'`!
      const job06 = enqueueWorkerJob(hubDb, {
        projectId: 'proj_r15',
        workspaceDbId: 'ws_r15',
        runId: 'run_r15_06',
        nodeId: 'n_06',
        jobKind: 'node_exec',
        driver: 'codex',
        targetWorkerId: enrolled.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: enrolled.worker.id,
        payload: { prompt: 'r15-06' },
        actor: OWNER_ACTOR,
      });
      hubDb
        .prepare('update hub_workers set lease_expires_at = ? where id = ?')
        .run(new Date(Date.now() + 300_000).toISOString(), enrolled.worker.id);
      const claim06 = claimNextWorkerJob(hubDb, {
        workerId: enrolled.worker.id,
        principalId: enrolled.principal.id,
        userHome: tmpHome,
      });
      expect(claim06?.jobId).toBe(job06.id);
      startWorkerJobLease(hubDb, {
        jobId: job06.id,
        workerId: enrolled.worker.id,
        principalId: enrolled.principal.id,
        leaseId: claim06!.envelope.leaseId,
      });
      // Expire lease in DB and hit `renewWorkerJobLease` BEFORE sweeper ever runs!
      hubDb
        .prepare('update hub_worker_jobs set lease_expires_at = ? where id = ?')
        .run(new Date(Date.now() - 5_000).toISOString(), job06.id);
      expect(() =>
        renewWorkerJobLease(hubDb, {
          jobId: job06.id,
          workerId: enrolled.worker.id,
          principalId: enrolled.principal.id,
          leaseId: claim06!.envelope.leaseId,
        }),
      ).toThrow(/WORKER_LEASE_LOST/);
      expect(
        hubDb
          .prepare('select status, attention_reason from hub_worker_jobs where id = ?')
          .get(job06.id),
      ).toEqual({ status: 'interrupted', attention_reason: 'lease_expired' });
      expect(
        hubDb
          .prepare('select diagnostic_code from hub_worker_job_attempts where job_id = ? and attempt = 1')
          .get(job06.id),
      ).toEqual({ diagnostic_code: 'lease_expired' });

      // 3. R15-S2: Finite-TTL (30s) handoff_claim frozen at t=10s, partially unfrozen at t=30s -> ONCE, deadline=t+50s, re-freezable in same epoch!
      const jobS2 = enqueueWorkerJob(hubDb, {
        projectId: 'proj_r15',
        workspaceDbId: 'ws_r15',
        runId: 'run_r15_s2',
        nodeId: 'n_s2',
        requestId: 'req_r15_s2',
        internalHandoffToken: 'tok_r15_s2',
        jobKind: 'handoff_claim',
        driver: 'codex',
        targetWorkerId: enrolled.worker.id,
        queueTtlMs: 30_000,
        crossBoundaryApproved: true,
        approvedWorkerId: enrolled.worker.id,
        payload: { prompt: 'r15-s2' },
        actor: OWNER_ACTOR,
      });
      hubDb
        .prepare('update hub_worker_jobs set created_at = ?, queue_deadline_at = ? where id = ?')
        .run(new Date(t0).toISOString(), new Date(t0 + 30_000).toISOString(), jobS2.id);
      hubDb
        .prepare('update hub_worker_job_attempts set created_at = ?, queued_at = ? where job_id = ?')
        .run(new Date(t0).toISOString(), new Date(t0).toISOString(), jobS2.id);
      const frozenS2 = freezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r15',
        runId: 'run_r15_s2',
        freezeEpoch: 1,
        workspaceDbId: 'ws_r15',
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        nowMs: t0 + 10_000,
      });
      expect(frozenS2).toEqual([jobS2.id]);
      const partialUnfrozenS2 = unfreezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r15',
        runId: 'run_r15_s2',
        freezeEpoch: 1,
        workspaceDbId: 'ws_r15',
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        onlyHandoffClaims: true,
        nowMs: t0 + 30_000,
      });
      // Returned ONCE (not twice!), deadline = t0 + 50s (not t0 + 60s!), unfrozen_after_epoch still 0!
      expect(partialUnfrozenS2).toEqual([jobS2.id]);
      const rowS2 = hubDb
        .prepare('select queue_ttl_remaining_ms, queue_deadline_at from hub_worker_jobs where id = ?')
        .get(jobS2.id) as { queue_ttl_remaining_ms: number | null; queue_deadline_at: string };
      expect(rowS2.queue_ttl_remaining_ms).toBeNull();
      expect(Date.parse(rowS2.queue_deadline_at)).toBe(t0 + 50_000);
      // R16-S2: Replaying the EXACT same partial unfreeze at t0+31s with old frozenAtIso=t0+10s MUST be 100% idempotent!
      const replayUnfrozenS2 = unfreezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r15',
        runId: 'run_r15_s2',
        freezeEpoch: 1,
        workspaceDbId: 'ws_r15',
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        onlyHandoffClaims: true,
        nowMs: t0 + 31_000,
      });
      expect(replayUnfrozenS2).toEqual([]);
      const rowS2Replay = hubDb
        .prepare('select queue_deadline_at from hub_worker_jobs where id = ?')
        .get(jobS2.id) as { queue_deadline_at: string };
      expect(Date.parse(rowS2Replay.queue_deadline_at)).toBe(t0 + 50_000);
      // R16-S2: Subsequent blocking freeze in the SAME freeze_epoch=1 at t0+35s even with OLD frozenAtIso=t0+10s
      // MUST re-freeze 1 row with remaining = 15s (50s - 35s), NOT restoring 30s!
      const refrozenS2 = freezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r15',
        runId: 'run_r15_s2',
        freezeEpoch: 1,
        workspaceDbId: 'ws_r15',
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        nowMs: t0 + 35_000,
      });
      expect(refrozenS2).toEqual([jobS2.id]);
      const rowS2Refrozen = hubDb
        .prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(jobS2.id) as { queue_ttl_remaining_ms: number | null };
      expect(rowS2Refrozen.queue_ttl_remaining_ms).toBe(15_000);

      // 4. R17-S1: After partial unfreeze at t0+30s (deadline=t0+50s):
      //    (a) claim at t0+35s -> requeue at t0+37s with old anchor t0+10s -> remaining MUST be 15s (NOT 30s!)
      //    (b) normal expiry at t0+51s -> freeze at t0+52s with old anchor t0+10s -> MUST stay expired (NOT resurrected!)
      const jobS1a = enqueueWorkerJob(hubDb, {
        projectId: 'proj_r15',
        workspaceDbId: 'ws_r15',
        runId: 'run_r17_s1a',
        nodeId: 'n_s1a',
        requestId: 'req_r17_s1a',
        internalHandoffToken: 'tok_r17_s1a',
        jobKind: 'handoff_claim',
        driver: 'codex',
        targetWorkerId: enrolled.worker.id,
        queueTtlMs: 30_000,
        crossBoundaryApproved: true,
        approvedWorkerId: enrolled.worker.id,
        payload: { prompt: 'r17-s1a' },
        actor: OWNER_ACTOR,
      });
      hubDb
        .prepare('update hub_worker_jobs set created_at = ?, queue_deadline_at = ? where id = ?')
        .run(new Date(t0).toISOString(), new Date(t0 + 30_000).toISOString(), jobS1a.id);
      hubDb
        .prepare('update hub_worker_job_attempts set created_at = ?, queued_at = ? where job_id = ?')
        .run(new Date(t0).toISOString(), new Date(t0).toISOString(), jobS1a.id);
      freezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r15',
        runId: 'run_r17_s1a',
        freezeEpoch: 1,
        workspaceDbId: 'ws_r15',
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        nowMs: t0 + 10_000,
      });
      unfreezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r15',
        runId: 'run_r17_s1a',
        freezeEpoch: 1,
        workspaceDbId: 'ws_r15',
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        onlyHandoffClaims: true,
        nowMs: t0 + 30_000,
      });
      // Claim at t0+35s (15s remaining until t0+50s) & requeue at t0+37s with old anchor t0+10s -> MUST be 15_000!
      hubDb
        .prepare('update hub_workers set lease_expires_at = ?, active_jobs = 0 where id = ?')
        .run(new Date(t0 + 300_000).toISOString(), enrolled.worker.id);
      hubDb
        .prepare(`update hub_worker_jobs set status = 'cancelled' where id in (?, ?)`)
        .run(job04.id, jobS2.id);
      const claimS1a = claimNextWorkerJob(hubDb, {
        workerId: enrolled.worker.id,
        principalId: enrolled.principal.id,
        userHome: tmpHome,
        nowMs: t0 + 35_000,
      });
      expect(claimS1a?.jobId).toBe(jobS1a.id);
      requeueUnstartedLeasedJobForQuestionInTx(hubDb, {
        jobId: jobS1a.id,
        attempt: 1,
        leaseId: claimS1a!.envelope.leaseId,
        workerId: enrolled.worker.id,
        freezeEpoch: 1,
        hasActiveProjectReservation: false,
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        nowMs: t0 + 37_000,
      });
      expect(
        (hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(jobS1a.id) as { queue_ttl_remaining_ms: number }).queue_ttl_remaining_ms,
      ).toBe(15_000);

      // (b) Normal expiry after partial unfreeze (t0+51s > deadline t0+50s) MUST NOT be resurrected at t0+52s!
      unfreezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r15',
        runId: 'run_r17_s1a',
        freezeEpoch: 1,
        workspaceDbId: 'ws_r15',
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        onlyHandoffClaims: true,
        nowMs: t0 + 35_000,
      });
      hubDb
        .prepare(
          `update hub_worker_jobs set status = 'needs_worker_attention', attention_reason = 'queue_ttl_expired', queue_ttl_remaining_ms = null where id = ?`,
        )
        .run(jobS1a.id);
      const freezeAfterNormalExp = freezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r15',
        runId: 'run_r17_s1a',
        freezeEpoch: 1,
        workspaceDbId: 'ws_r15',
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        nowMs: t0 + 52_000,
      });
      expect(freezeAfterNormalExp).toEqual([]);
      expect(
        (hubDb.prepare('select status from hub_worker_jobs where id = ?').get(jobS1a.id) as { status: string }).status,
      ).toBe('needs_worker_attention');

      // 5. R17-08: `cancelUnanchoredEngineWorkerJob` never cancels anchored jobs, clears dispatch_key on unanchored cancel,
      //    and `commitEngineWorkerJobAnchor` refuses cancelled jobs!
      const { job: job1708a } = enqueueEngineWorkerJob(hubDb, {
        projectId: 'proj_r15',
        workspaceDbId: 'ws_r15',
        runId: 'run_r17_08',
        nodeId: 'n_1708',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'codex',
        targetWorkerId: enrolled.worker.id,
        queueTtlMs: 30_000,
        placement: { mode: 'pin', workerId: enrolled.worker.id, queueTtlMs: 30_000 },
        requiresWrite: false,
        crossBoundaryApproved: true,
        approvedWorkerId: enrolled.worker.id,
        payload: { prompt: 'r17-08', driver: 'codex', model: 'gpt-5' },
        actor: OWNER_ACTOR,
      });
      // Unanchored cancel succeeds, clears dispatch_key, and blocks anchor commit on the cancelled job!
      expect(
        cancelUnanchoredEngineWorkerJob(hubDb, { jobId: job1708a.id, attempt: 1, reason: 'paused before anchor' }),
      ).toBe(true);
      expect(commitEngineWorkerJobAnchor(hubDb, { jobId: job1708a.id, attempt: 1 })).toBe(false);
      // Same-generation re-enqueue after resume creates a BRAND-NEW queued job (NOT reusing dead cancelled job!)
      const { job: job1708b, created: created1708b } = enqueueEngineWorkerJob(hubDb, {
        projectId: 'proj_r15',
        workspaceDbId: 'ws_r15',
        runId: 'run_r17_08',
        nodeId: 'n_1708',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'codex',
        targetWorkerId: enrolled.worker.id,
        queueTtlMs: 30_000,
        placement: { mode: 'pin', workerId: enrolled.worker.id, queueTtlMs: 30_000 },
        requiresWrite: false,
        crossBoundaryApproved: true,
        approvedWorkerId: enrolled.worker.id,
        payload: { prompt: 'r17-08', driver: 'codex', model: 'gpt-5' },
        actor: OWNER_ACTOR,
      });
      expect(created1708b).toBe(true);
      expect(job1708b.id).not.toBe(job1708a.id);
      expect(job1708b.status).toBe('queued');
      // Once anchored (`anchor_committed = 1`), `cancelUnanchoredEngineWorkerJob` MUST refuse (returns false) and keep job queued!
      expect(commitEngineWorkerJobAnchor(hubDb, { jobId: job1708b.id, attempt: 1 })).toBe(true);
      expect(
        cancelUnanchoredEngineWorkerJob(hubDb, { jobId: job1708b.id, attempt: 1, reason: 'stale race' }),
      ).toBe(false);
      expect(
        (hubDb.prepare('select status, anchor_committed from hub_worker_jobs where id = ?').get(job1708b.id)),
      ).toEqual({ status: 'queued', anchor_committed: 1 });

      hubDb.close();
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('closes R18-01, R18-02, R18-05 & R18-S1: secondary crash & partial-unfreeze requeue convergence, incomplete-flush unstarted lease protection, source-level stdout isolation & >16KB deterministic preservation, and delayed reblock TTL', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'tekon-r18-unit-'));
    try {
      // 1. R18-05: Source-level stdout isolation & untruncated >16KB deterministic classification
      const outPath1 = join(tmpDir, 'out_plain.log');
      const errPath1 = join(tmpDir, 'err_empty.log');
      writeFileSync(outPath1, 'Running suite...\n429 tests passed\n');
      writeFileSync(errPath1, '');
      const diagPlainStdout = classifyProviderFailure({
        provider: 'codex',
        command: 'codex',
        result: {
          status: 'executed',
          exitCode: 1,
          signal: null,
          timedOut: false,
          durationMs: 10,
          stdoutPath: outPath1,
          stderrPath: errPath1,
        },
      });
      expect(diagPlainStdout.authoritativeCode).toBe('exit-nonzero');
      expect(diagPlainStdout.messageIsStdoutFallback).toBe(true);
      expect(diagPlainStdout.rawReason).toBeUndefined();
      expect(classifyDiagnosticCodeForOrchestrator(diagPlainStdout.authoritativeCode).allowed).toBe(false);

      const longQuotaMsg = `HTTP 429: ${'x'.repeat(16_450)} quota exhausted for billing account`;
      const diagLongQuota = classifyProviderFailure({
        provider: 'codex',
        command: 'codex',
        protocolError: longQuotaMsg,
        result: {
          status: 'executed',
          exitCode: 1,
          signal: null,
          timedOut: false,
          durationMs: 10,
          stdoutPath: outPath1,
          stderrPath: errPath1,
        },
      });
      expect(diagLongQuota.authoritativeCode).toBe('quota-exhausted');
      expect(classifyDiagnosticCodeForOrchestrator(diagLongQuota.authoritativeCode).allowed).toBe(false);

      // 2. R18-01, R18-02 & R18-S1 with real Hub + Project DBs
      const hubDb = openHubDatabase({ userHome: tmpDir });
      const projDb = openTekonDatabase(join(tmpDir, 'project.db'));
      migrateDatabase(projDb);
      const wsId = getProjectWorkspaceDbId(projDb);
      const nowIso = new Date().toISOString();
      projDb
        .prepare('insert into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)')
        .run('proj_r18', 'R18', tmpDir, nowIso);
      projDb
        .prepare('insert into demands (id, title, body, created_at) values (?, ?, ?, ?)')
        .run('dem_r18', 'R18', 'R18', nowIso);
      const enroll = createWorkerEnrollment(hubDb, {
        label: 'r18-w',
        capabilities: ['codex'],
        projectIds: ['proj_r18'],
        issuer: OWNER_ACTOR,
      });
      const redeemed = redeemWorkerEnrollment(hubDb, {
        code: enroll.enrollmentCode,
        name: 'r18-w',
        os: 'linux',
        arch: 'arm64',
        hostname: 'r18-host',
        userHome: tmpDir,
        capabilities: {
          executors: ['codex'],
          models: {},
          tools: [],
          capabilities: [],
          hasGui: false,
          computerUse: false,
          labels: [],
          executorAuth: { codex: 'authenticated' },
          protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
        },
        policySummary: {
          allowedExecutors: ['codex'],
          maxConcurrency: 4,
          readOnly: false,
          sandboxMode: 'host-process',
          allowedProjectCount: 1,
          allowsAllProjects: false,
        },
      });
      hubDb
        .prepare('update hub_workers set lease_expires_at = ? where id = ?')
        .run(new Date(Date.now() + 300_000).toISOString(), redeemed.worker.id);

      // R18-01A: Secondary crash after requeue committed (job queued with queue_ttl_remaining_ms = -1) + Run resumed to running!
      projDb
        .prepare(
          `insert into workflow_instances (
             id, project_id, demand_id, status, kind,
             freeze_epoch, queue_freeze_since_at, user_pause_active, created_at, updated_at
           ) values ('run_r18_01a', 'proj_r18', 'dem_r18', 'running', 'workflow', 1, null, 0, ?, ?)`,
        )
        .run(nowIso, nowIso);
      const { job: j01a } = enqueueEngineWorkerJob(hubDb, {
        projectId: 'proj_r18',
        workspaceDbId: wsId,
        runId: 'run_r18_01a',
        nodeId: 'n_01a',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'codex',
        targetWorkerId: redeemed.worker.id,
        placement: { mode: 'pin', workerId: redeemed.worker.id },
        requiresWrite: false,
        crossBoundaryApproved: true,
        approvedWorkerId: redeemed.worker.id,
        payload: { prompt: 'r18-01a', driver: 'codex', model: 'gpt-5' },
        actor: OWNER_ACTOR,
      });
      commitEngineWorkerJobAnchor(hubDb, { jobId: j01a.id, attempt: 1 });
      const cl01a = claimNextWorkerJob(hubDb, {
        workerId: redeemed.worker.id,
        principalId: redeemed.principal.id,
        userHome: tmpDir,
      });
      expect(cl01a?.jobId).toBe(j01a.id);
      // Simulate first replay committed Hub requeue (-1 sentinel) and crashed BEFORE unfreeze / outbox completion!
      const req1 = requeueUnstartedLeasedJobForQuestionInTx(hubDb, {
        jobId: j01a.id,
        attempt: 1,
        leaseId: cl01a!.envelope.leaseId,
        workerId: redeemed.worker.id,
        freezeEpoch: 1,
        hasActiveProjectReservation: false,
        frozenAtIso: nowIso,
      });
      expect(req1.requeued).toBe(true);
      enqueueOrchestratorOutboxInTx(projDb, {
        dedupKey: `r18_01a_sec_crash:${j01a.id}`,
        commandId: 'cmd_r18_01a',
        runId: 'run_r18_01a',
        actionKind: 'freeze_queued_jobs',
        payload: {
          freezeEpoch: 1,
          frozenAtIso: nowIso,
          requeueTarget: {
            jobId: j01a.id,
            attempt: 1,
            leaseId: cl01a!.envelope.leaseId,
            workerId: redeemed.worker.id,
            hasActiveProjectReservation: false,
          },
        },
        nowIso,
      });
      const fl01a = flushOrchestratorPostCommitOutbox(projDb, hubDb, {
        projectId: 'proj_r18',
        systemActor: OWNER_ACTOR,
      });
      expect(fl01a.completed).toBe(1);
      expect(
        hubDb.prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(j01a.id),
      ).toEqual({ status: 'queued', queue_ttl_remaining_ms: null });
      hubDb.prepare(`update hub_worker_jobs set status = 'cancelled' where id = ?`).run(j01a.id);

      // R18-01B: `handoff_claim` where Run returned to pure `awaiting_external` BEFORE requeue outbox replayed!
      projDb
        .prepare(
          `insert into workflow_instances (
             id, project_id, demand_id, status, pause_reason, kind,
             freeze_epoch, queue_freeze_since_at, user_pause_active, created_at, updated_at
           ) values ('run_r18_01b', 'proj_r18', 'dem_r18', 'paused', 'awaiting_external', 'workflow', 1, ?, 0, ?, ?)`,
        )
        .run(nowIso, nowIso, nowIso);
      const j01b = enqueueWorkerJob(hubDb, {
        projectId: 'proj_r18',
        workspaceDbId: wsId,
        runId: 'run_r18_01b',
        nodeId: 'n_01b',
        jobKind: 'handoff_claim',
        requestId: 'req_r18_01b',
        internalHandoffToken: 'tok_r18_01b',
        driver: 'codex',
        targetWorkerId: redeemed.worker.id,
        requiresWrite: false,
        crossBoundaryApproved: true,
        approvedWorkerId: redeemed.worker.id,
        payload: { prompt: 'r18-01b', driver: 'codex', model: 'gpt-5' },
        actor: OWNER_ACTOR,
      });
      const cl01b = claimNextWorkerJob(hubDb, {
        workerId: redeemed.worker.id,
        principalId: redeemed.principal.id,
        userHome: tmpDir,
      });
      expect(cl01b?.jobId).toBe(j01b.id);
      enqueueOrchestratorOutboxInTx(projDb, {
        dedupKey: `r18_01b_handoff:${j01b.id}`,
        commandId: 'cmd_r18_01b',
        runId: 'run_r18_01b',
        actionKind: 'freeze_queued_jobs',
        payload: {
          freezeEpoch: 1,
          frozenAtIso: nowIso,
          requeueTarget: {
            jobId: j01b.id,
            attempt: 1,
            leaseId: cl01b!.envelope.leaseId,
            workerId: redeemed.worker.id,
            hasActiveProjectReservation: false,
          },
        },
        nowIso,
      });
      const fl01b = flushOrchestratorPostCommitOutbox(projDb, hubDb, {
        projectId: 'proj_r18',
        systemActor: OWNER_ACTOR,
      });
      expect(fl01b.completed).toBe(1);
      expect(
        hubDb.prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(j01b.id),
      ).toEqual({ status: 'queued', queue_ttl_remaining_ms: null });

      // R18-02: Incomplete freeze outbox project protects unstarted leased job from premature lease_expired!
      const cl02 = claimNextWorkerJob(hubDb, {
        workerId: redeemed.worker.id,
        principalId: redeemed.principal.id,
        userHome: tmpDir,
      });
      expect(cl02).not.toBeNull();
      const pastIso = new Date(Date.now() - 60_000).toISOString();
      hubDb
        .prepare('update hub_worker_jobs set lease_expires_at = ? where id = ?')
        .run(pastIso, cl02!.jobId);
      const sweptProtected = sweepExpiredWorkerLeases(hubDb, Date.now(), {
        skipQueuedExpiryProjectIds: new Set(['proj_r18']),
      });
      expect(sweptProtected.interruptedJobIds).not.toContain(cl02!.jobId);
      expect(
        (hubDb.prepare('select status from hub_worker_jobs where id = ?').get(cl02!.jobId) as { status: string }).status,
      ).toBe('leased');
      // R19-02: CLI `worker list/status` (empty `eligibleQueuedExpiryCutoffsByProjectId`) & unmounted projects
      // MUST ALSO protect Run-managed unstarted leased jobs from premature `interrupted / lease_expired`!
      const sweptCliUnmounted = sweepExpiredWorkerLeases(hubDb, Date.now(), {
        eligibleQueuedExpiryCutoffsByProjectId: new Map(),
      });
      expect(sweptCliUnmounted.interruptedJobIds).not.toContain(cl02!.jobId);
      expect(
        (hubDb.prepare('select status from hub_worker_jobs where id = ?').get(cl02!.jobId) as { status: string }).status,
      ).toBe('leased');
      // Clean up leased job back to queued so it doesn't hold worker slot
      requeueUnstartedLeasedJobForQuestionInTx(hubDb, {
        jobId: cl02!.jobId,
        attempt: cl02!.attempt,
        leaseId: cl02!.envelope.leaseId,
        workerId: redeemed.worker.id,
        freezeEpoch: 99,
        hasActiveProjectReservation: false,
      });

      // R18-S1: Delayed freeze delivery after partial unfreeze preserves exact reblock remaining TTL (15s, NOT 0s!)
      const t0 = Date.parse('2026-06-01T00:00:00.000Z');
      const jS1 = enqueueWorkerJob(hubDb, {
        projectId: 'proj_r18',
        workspaceDbId: wsId,
        runId: 'run_r18_s1',
        nodeId: 'n_s1',
        jobKind: 'handoff_claim',
        requestId: 'req_r18_s1',
        internalHandoffToken: 'tok_r18_s1',
        driver: 'codex',
        targetWorkerId: redeemed.worker.id,
        queueTtlMs: 30_000,
        requiresWrite: false,
        payload: { prompt: 'r18-s1', driver: 'codex', model: 'gpt-5' },
        actor: OWNER_ACTOR,
      });
      hubDb
        .prepare('update hub_worker_jobs set created_at = ?, queue_deadline_at = ? where id = ?')
        .run(new Date(t0).toISOString(), new Date(t0 + 30_000).toISOString(), jS1.id);
      hubDb
        .prepare('update hub_worker_job_attempts set created_at = ? where job_id = ? and attempt = 1')
        .run(new Date(t0).toISOString(), jS1.id);
      // t=10s: first freeze (20s remaining)
      freezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r18',
        runId: 'run_r18_s1',
        freezeEpoch: 1,
        workspaceDbId: wsId,
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        nowMs: t0 + 10_000,
      });
      // t=30s: partial unfreeze (deadline becomes t+50s)
      unfreezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r18',
        runId: 'run_r18_s1',
        freezeEpoch: 1,
        workspaceDbId: wsId,
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        onlyHandoffClaims: true,
        nowMs: t0 + 30_000,
      });
      // t=35s: Project re-pauses (reblockAtIso = t+35s), outbox delivered LATE at t=60s!
      freezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r18',
        runId: 'run_r18_s1',
        freezeEpoch: 1,
        workspaceDbId: wsId,
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        reblockAtIso: new Date(t0 + 35_000).toISOString(),
        nowMs: t0 + 60_000,
      });
      expect(
        (hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(jS1.id) as { queue_ttl_remaining_ms: number }).queue_ttl_remaining_ms,
      ).toBe(15_000);
      // t=61s: full unfreeze -> stays queued with 15s remaining (NOT expired!)
      unfreezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r18',
        runId: 'run_r18_s1',
        freezeEpoch: 1,
        workspaceDbId: wsId,
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        nowMs: t0 + 61_000,
      });
      expect(
        hubDb.prepare('select status, queue_ttl_remaining_ms, queue_deadline_at from hub_worker_jobs where id = ?').get(jS1.id),
      ).toEqual({
        status: 'queued',
        queue_ttl_remaining_ms: null,
        queue_deadline_at: new Date(t0 + 76_000).toISOString(),
      });

      // R19-S2: Old freeze outbox (t+10s) AND newer re-pause outbox (t+35s) replayed together in one batch
      // MUST resolve the latest reblockAtIso (t+35s) so old outbox NEVER drains remaining TTL to 0!
      const runS2 = 'run_r19_s2';
      projDb
        .prepare(
          `insert into workflow_instances (
             id, project_id, demand_id, status, pause_reason, kind,
             freeze_epoch, queue_freeze_since_at, user_pause_active, created_at, updated_at
           ) values (?, 'proj_r18', 'dem_r18', 'paused', 'user_pause', 'workflow', 1, ?, 1, ?, ?)`,
        )
        .run(runS2, new Date(t0 + 10_000).toISOString(), nowIso, nowIso);
      const jS2 = enqueueWorkerJob(hubDb, {
        projectId: 'proj_r18',
        workspaceDbId: wsId,
        runId: runS2,
        nodeId: 'n_s2',
        jobKind: 'handoff_claim',
        requestId: 'req_r19_s2',
        internalHandoffToken: 'tok_r19_s2',
        driver: 'codex',
        targetWorkerId: redeemed.worker.id,
        queueTtlMs: 30_000,
        requiresWrite: false,
        payload: { prompt: 'r19-s2', driver: 'codex', model: 'gpt-5' },
        actor: OWNER_ACTOR,
      });
      hubDb
        .prepare('update hub_worker_jobs set created_at = ?, queue_deadline_at = ? where id = ?')
        .run(new Date(t0).toISOString(), new Date(t0 + 30_000).toISOString(), jS2.id);
      hubDb
        .prepare('update hub_worker_job_attempts set created_at = ? where job_id = ? and attempt = 1')
        .run(new Date(t0).toISOString(), jS2.id);
      // t=10s freeze + t=30s partial unfreeze (deadline becomes t+50s)
      freezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r18',
        runId: runS2,
        freezeEpoch: 1,
        workspaceDbId: wsId,
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        nowMs: t0 + 10_000,
      });
      unfreezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_r18',
        runId: runS2,
        freezeEpoch: 1,
        workspaceDbId: wsId,
        frozenAtIso: new Date(t0 + 10_000).toISOString(),
        onlyHandoffClaims: true,
        nowMs: t0 + 30_000,
      });
      // Enqueue BOTH old freeze outbox (t+10s) and new re-pause outbox (t+35s) before flushing!
      enqueueOrchestratorOutboxInTx(projDb, {
        dedupKey: `r19_s2_old:${jS2.id}`,
        commandId: 'cmd_r19_s2_old',
        runId: runS2,
        actionKind: 'freeze_queued_jobs',
        payload: {
          freezeEpoch: 1,
          frozenAtIso: new Date(t0 + 10_000).toISOString(),
          reblockAtIso: new Date(t0 + 10_000).toISOString(),
        },
        nowIso: new Date(t0 + 10_000).toISOString(),
      });
      enqueueOrchestratorOutboxInTx(projDb, {
        dedupKey: `r19_s2_new:${jS2.id}`,
        commandId: 'cmd_r19_s2_new',
        runId: runS2,
        actionKind: 'freeze_queued_jobs',
        payload: {
          freezeEpoch: 1,
          frozenAtIso: new Date(t0 + 10_000).toISOString(),
          reblockAtIso: new Date(t0 + 35_000).toISOString(),
        },
        nowIso: new Date(t0 + 35_000).toISOString(),
      });
      const flS2 = flushOrchestratorPostCommitOutbox(projDb, hubDb, {
        projectId: 'proj_r18',
        systemActor: OWNER_ACTOR,
        nowMs: t0 + 60_000,
      });
      expect(flS2.completed).toBe(2);
      expect(
        (hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(jS2.id) as { queue_ttl_remaining_ms: number }).queue_ttl_remaining_ms,
      ).toBe(15_000);

      projDb.close();
      hubDb.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('closes R20-01/02/03/07: full-file streaming stderr classification, stdout isolation, not-installed precedence, unstarted lease protection, and repeated-pause continuous freeze TTL preservation', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'tekon-r20-policy-'));
    try {
      // 1. R20-01: Streaming scan preserves deterministic markers past 512 KiB AND across 64 KiB chunk boundaries!
      const hugeStderrPath = join(tmpDir, 'huge-525k.stderr');
      const emptyStdoutPath = join(tmpDir, 'empty.stdout');
      writeFileSync(emptyStdoutPath, '', 'utf8');
      writeFileSync(
        hugeStderrPath,
        `Error: quota exhausted on billing account\n${'x'.repeat(525_000)}\nHTTP 429 Too Many Requests\n`,
        'utf8',
      );
      const hugeDiag = classifyProviderFailure({
        provider: 'codex',
        command: 'codex',
        result: {
          status: 'executed',
          exitCode: 1,
          signal: null,
          durationMs: 10,
          timedOut: false,
          stdoutPath: emptyStdoutPath,
          stderrPath: hugeStderrPath,
        },
      });
      expect(hugeDiag.authoritativeCode).toBe('quota-exhausted');

      const dshStderrPath = join(tmpDir, 'dsh-17k.stderr');
      writeFileSync(
        dshStderrPath,
        `quota exhausted for project\n${'y'.repeat(17_000)}\nHTTP 429 rate limit\n`,
        'utf8',
      );
      const dshDiag = classifyProviderFailure({
        provider: 'dsh-headless',
        command: 'dsh',
        result: {
          status: 'executed',
          exitCode: 1,
          signal: null,
          durationMs: 10,
          timedOut: false,
          stdoutPath: emptyStdoutPath,
          stderrPath: dshStderrPath,
        },
      });
      expect(dshDiag.authoritativeCode).toBe('quota-exhausted');

      // Marker straddling exact 64 KiB chunk boundary
      const boundaryStderrPath = join(tmpDir, 'boundary-64k.stderr');
      writeFileSync(
        boundaryStderrPath,
        `${'a'.repeat(65_530)}insufficient_quota\n${'b'.repeat(20_000)}\nHTTP 429\n`,
        'utf8',
      );
      const boundaryDiag = classifyProviderFailure({
        provider: 'codex',
        command: 'codex',
        result: {
          status: 'executed',
          exitCode: 1,
          signal: null,
          durationMs: 10,
          timedOut: false,
          stdoutPath: emptyStdoutPath,
          stderrPath: boundaryStderrPath,
        },
      });
      expect(boundaryDiag.authoritativeCode).toBe('quota-exhausted');

      // 2. R20-02: Mixed 17KB stderr (empty 16KB tail after first-line drop) + stdout "429 tests passed"
      //    MUST stay `exit-nonzero` with `messageIsStdoutFallback: true`!
      const mixedStderrPath = join(tmpDir, 'mixed-17k.stderr');
      const mixedStdoutPath = join(tmpDir, 'mixed-429.stdout');
      writeFileSync(mixedStderrPath, `fatal: bad arguments\n${'x'.repeat(17_000)}\n`, 'utf8');
      writeFileSync(mixedStdoutPath, '429 tests passed\n', 'utf8');
      const mixedDiag = classifyProviderFailure({
        provider: 'codex',
        command: 'codex',
        result: {
          status: 'executed',
          exitCode: 1,
          signal: null,
          durationMs: 10,
          timedOut: false,
          stdoutPath: mixedStdoutPath,
          stderrPath: mixedStderrPath,
        },
      });
      expect(mixedDiag.authoritativeCode).toBe('exit-nonzero');
      expect(mixedDiag.messageIsStdoutFallback).toBe(true);

      // `command not found\nHTTP 429` MUST classify deterministically as `not-installed`!
      const notInstStderrPath = join(tmpDir, 'not-inst-429.stderr');
      writeFileSync(notInstStderrPath, 'zsh: command not found: codex\nHTTP 429\n', 'utf8');
      const notInstDiag = classifyProviderFailure({
        provider: 'codex',
        command: 'codex',
        result: {
          status: 'executed',
          exitCode: 127,
          signal: null,
          durationMs: 10,
          timedOut: false,
          stdoutPath: emptyStdoutPath,
          stderrPath: notInstStderrPath,
        },
      });
      expect(notInstDiag.authoritativeCode).toBe('not-installed');
      expect(
        classifyLocalFailureDiagnosticCode({
          providerDiagnosticCode: 'exit-nonzero',
          errorText: 'command not found\nHTTP 429',
        }),
      ).toBe('not-installed');

      // 3. R20-03 & R20-07: Repeated pause TTL preservation across ALL 4 outbox patterns AND unstarted lease guards!
      const projDb = openTekonDatabase(join(tmpDir, 'proj.sqlite'));
      migrateDatabase(projDb);
      const hubDb = openHubDatabase({ userHome: tmpDir });
      const wsId = getProjectWorkspaceDbId(projDb);
      const nowSeedIso = new Date().toISOString();
      projDb
        .prepare('insert into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)')
        .run('proj_r20', 'R20', tmpDir, nowSeedIso);
      projDb
        .prepare('insert into demands (id, title, body, created_at) values (?, ?, ?, ?)')
        .run('dem_r20', 'R20', 'R20', nowSeedIso);
      const enr = createWorkerEnrollment(hubDb, {
        label: 'r20-worker',
        projectIds: ['proj_r20'],
        trustZone: 'local-lan',
        issuer: OWNER_ACTOR,
      });
      const red = redeemWorkerEnrollment(hubDb, {
        code: enr.enrollmentCode,
        name: 'r20-worker',
        os: 'darwin',
        arch: 'arm64',
        hostname: 'r20-host',
        userHome: tmpDir,
        capabilities: {
          executors: ['codex'],
          models: { codex: ['gpt-5'] },
          tools: [],
          capabilities: [],
          hasGui: false,
          computerUse: false,
          labels: [],
          executorAuth: { codex: 'authenticated' },
          protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
        },
        policySummary: {
          allowedExecutors: ['codex'],
          maxConcurrency: 4,
          readOnly: false,
          sandboxMode: 'host-process',
          allowedProjectCount: 1,
          allowsAllProjects: false,
        },
      });
      hubDb
        .prepare('update hub_workers set lease_expires_at = ? where id = ?')
        .run(new Date(Date.now() + 300_000).toISOString(), red.worker.id);

      // 3a. R20-07: Verify ALL 4 combinations ([10,35], [35], [35,55], [10,35,55]) preserve exact 15,000 ms TTL!
      const baseT = Date.now() - 120_000;
      const patterns: Array<{ label: string; reblocksSec: number[] }> = [
        { label: 'old_and_new', reblocksSec: [10, 35] },
        { label: 'single_new', reblocksSec: [35] },
        { label: 'repeated_after_unfreeze', reblocksSec: [35, 55] },
        { label: 'all_three', reblocksSec: [10, 35, 55] },
      ];
      for (const pat of patterns) {
        const runId = `run_r20_07_${pat.label}`;
        const t0Iso = new Date(baseT).toISOString();
        projDb
          .prepare(
            `insert into workflow_instances (
               id, project_id, demand_id, status, pause_reason, kind,
               freeze_epoch, queue_freeze_since_at, user_pause_active, created_at, updated_at
             ) values (?, 'proj_r20', 'dem_r20', 'paused', 'user_pause', 'workflow', 1, ?, 1, ?, ?)`,
          )
          .run(runId, new Date(baseT + 10_000).toISOString(), t0Iso, t0Iso);
        const j = enqueueWorkerJob(hubDb, {
          projectId: 'proj_r20',
          workspaceDbId: wsId,
          runId,
          nodeId: `n_${pat.label}`,
          jobKind: 'handoff_claim',
          requestId: `req_${pat.label}`,
          internalHandoffToken: `tok_${pat.label}`,
          driver: 'codex',
          targetWorkerId: red.worker.id,
          queueTtlMs: 30_000,
          requiresWrite: false,
          payload: { prompt: pat.label, driver: 'codex', model: 'gpt-5' },
          actor: OWNER_ACTOR,
        });
        hubDb
          .prepare('update hub_worker_jobs set created_at = ?, queue_deadline_at = ? where id = ?')
          .run(t0Iso, new Date(baseT + 30_000).toISOString(), j.id);
        hubDb
          .prepare('update hub_worker_job_attempts set created_at = ? where job_id = ? and attempt = 1')
          .run(t0Iso, j.id);
        // t=10s freeze (rem=20s) + t=30s partial unfreeze (deadline becomes t+50s, partial_unfreeze_at=t+30s)
        freezeQueuedWorkerJobsForRun(hubDb, {
          projectId: 'proj_r20',
          runId,
          freezeEpoch: 1,
          workspaceDbId: wsId,
          frozenAtIso: new Date(baseT + 10_000).toISOString(),
          nowMs: baseT + 10_000,
        });
        unfreezeQueuedWorkerJobsForRun(hubDb, {
          projectId: 'proj_r20',
          runId,
          freezeEpoch: 1,
          workspaceDbId: wsId,
          frozenAtIso: new Date(baseT + 10_000).toISOString(),
          onlyHandoffClaims: true,
          nowMs: baseT + 30_000,
        });
        // Enqueue outbox rows for each reblock timestamp, then replay at t=61s!
        for (const sec of pat.reblocksSec) {
          enqueueOrchestratorOutboxInTx(projDb, {
            dedupKey: `r20_07:${pat.label}:t${sec}`,
            commandId: `cmd_${pat.label}_t${sec}`,
            runId,
            actionKind: 'freeze_queued_jobs',
            payload: {
              freezeEpoch: 1,
              frozenAtIso: new Date(baseT + 10_000).toISOString(),
              reblockAtIso: new Date(baseT + sec * 1_000).toISOString(),
            },
            nowIso: new Date(baseT + sec * 1_000).toISOString(),
          });
        }
        const fl = flushOrchestratorPostCommitOutbox(projDb, hubDb, {
          projectId: 'proj_r20',
          systemActor: OWNER_ACTOR,
          runId,
          nowMs: baseT + 61_000,
        });
        expect(fl.completed).toBe(pat.reblocksSec.length);
        const frozenRow = hubDb
          .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
          .get(j.id) as { status: string; queue_ttl_remaining_ms: number };
        expect(frozenRow).toEqual({ status: 'queued', queue_ttl_remaining_ms: 15_000 });
        // Resume -> unfreeze restores claimable queued state (NEVER queue_ttl_expired!)
        unfreezeQueuedWorkerJobsForRun(hubDb, {
          projectId: 'proj_r20',
          runId,
          freezeEpoch: 1,
          workspaceDbId: wsId,
          frozenAtIso: new Date(baseT + 10_000).toISOString(),
          nowMs: baseT + 65_000,
        });
        const resumedRow = hubDb
          .prepare('select status, attention_reason, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
          .get(j.id) as { status: string; attention_reason: string | null; queue_ttl_remaining_ms: number | null };
        expect(resumedRow).toEqual({
          status: 'queued',
          attention_reason: null,
          queue_ttl_remaining_ms: null,
        });
      }

      // 3b. R20-03: Post-cutoff `isUnstartedLeaseProtected` + `shouldSkipUnstartedLeaseExpiry` protect
      //     unstarted leased jobs with pending requeue outbox from premature `lease_expired` + `release_reservation`!
      // Clear earlier R20-07 queued jobs so `claimNextWorkerJob` claims `jLease` deterministically
      hubDb.prepare(`update hub_worker_jobs set status = 'cancelled' where project_id = 'proj_r20' and status = 'queued'`).run();
      const runLease = 'run_r20_03_unit';
      const { job: jLease } = enqueueEngineWorkerJob(hubDb, {
        projectId: 'proj_r20',
        workspaceDbId: wsId,
        runId: runLease,
        nodeId: 'n_r20_03',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'codex',
        targetWorkerId: red.worker.id,
        placement: { mode: 'pin', workerId: red.worker.id },
        requiresWrite: false,
        crossBoundaryApproved: true,
        approvedWorkerId: red.worker.id,
        payload: { prompt: 'r20-03', driver: 'codex', model: 'gpt-5' },
        actor: OWNER_ACTOR,
      });
      commitEngineWorkerJobAnchor(hubDb, { jobId: jLease.id, attempt: 1 });
      const claimed = claimNextWorkerJob(hubDb, {
        workerId: red.worker.id,
        principalId: red.principal.id,
        userHome: tmpDir,
      });
      expect(claimed?.jobId).toBe(jLease.id);
      hubDb
        .prepare('update hub_worker_job_attempts set reservation_state = 2 where job_id = ? and attempt = 1')
        .run(jLease.id);
      const pastIso = new Date(Date.now() - 10_000).toISOString();
      hubDb
        .prepare('update hub_worker_jobs set lease_expires_at = ?, budget_reservation_attempted = 2 where id = ?')
        .run(pastIso, jLease.id);

      // Even if project cutoff >= lease_expires_at, `isUnstartedLeaseProtected` returning true protects it!
      const sweepRes = sweepExpiredWorkerLeases(hubDb, Date.now(), {
        eligibleQueuedExpiryCutoffsByProjectId: new Map([['proj_r20', new Date().toISOString()]]),
        isUnstartedLeaseProtected: ({ jobId }) => jobId === jLease.id,
      });
      expect(sweepRes.interruptedJobIds).not.toContain(jLease.id);
      expect(
        (hubDb.prepare('select status from hub_worker_jobs where id = ?').get(jLease.id) as { status: string }).status,
      ).toBe('leased');

      // `startWorkerJobLease` with `shouldSkipUnstartedLeaseExpiry: () => true` refuses to call `expireJobIfPastLease`!
      expect(() =>
        startWorkerJobLease(hubDb, {
          jobId: jLease.id,
          workerId: red.worker.id,
          principalId: red.principal.id,
          leaseId: claimed!.envelope.leaseId,
          shouldSkipUnstartedLeaseExpiry: () => true,
        }),
      ).toThrow(/REQUEUE_OUTBOX_PENDING/u);
      expect(
        (hubDb.prepare('select status from hub_worker_jobs where id = ?').get(jLease.id) as { status: string }).status,
      ).toBe('leased');
      expect(
        (
          hubDb
            .prepare(
              `select count(*) as c from hub_worker_budget_outbox
               where job_id = ? and source = 'release_reservation'`,
            )
            .get(jLease.id) as { c: number }
        ).c,
      ).toBe(0);

      projDb.close();
      hubDb.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('closes R21-01/02/03A/04/05/08/S2: word-boundary-safe streaming chunks, missing/incomplete stderr fail-closed, Codex error.code preservation, unified deterministic exclusions & precedence, lease-bound expiry, and resume-before-replay missed-freeze compensation', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'tekon-r21-policy-'));
    try {
      const emptyStdout = join(tmpDir, 'empty.stdout');
      writeFileSync(emptyStdout, '', 'utf8');

      // 1. R21-01: Chunk boundary splits MUST NEVER fabricate `\b429\b` from `4291` or `\b503\b` from `5030`!
      for (const token of ['4291', '5030']) {
        for (const padLen of [65_531, 65_532, 65_533]) {
          const p = join(tmpDir, `wb_${token}_${padLen}.stderr`);
          writeFileSync(p, `${'x'.repeat(padLen)} ${token}\n`, 'utf8');
          const d = classifyProviderFailure({
            provider: 'codex',
            command: 'codex',
            result: {
              status: 'executed',
              exitCode: 1,
              signal: null,
              durationMs: 10,
              timedOut: false,
              stdoutPath: emptyStdout,
              stderrPath: p,
            },
          });
          expect(d.authoritativeCode, `${token} at pad=${padLen}`).toBe('exit-nonzero');
        }
      }
      // Cross-chunk long whitespace inside `HTTP <600 spaces> 401` MUST still match `not-authenticated` over `HTTP 429`!
      const longWsPath = join(tmpDir, 'long-ws-401.stderr');
      writeFileSync(
        longWsPath,
        `${'x'.repeat(65_530)} HTTP${' '.repeat(600)}401\nHTTP 429 Too Many Requests\n`,
        'utf8',
      );
      const longWsDiag = classifyProviderFailure({
        provider: 'codex',
        command: 'codex',
        result: {
          status: 'executed',
          exitCode: 1,
          signal: null,
          durationMs: 10,
          timedOut: false,
          stdoutPath: emptyStdout,
          stderrPath: longWsPath,
        },
      });
      expect(longWsDiag.authoritativeCode).toBe('not-authenticated');

      // 2. R21-02: Missing declared stderr path + transient HTTP 429 protocolError MUST fail closed!
      const missingStderrScan = scanFailureSignalsForAuthoritativeCode({
        provider: 'codex',
        stderrPath: join(tmpDir, 'does-not-exist.stderr'),
        protocolError: 'HTTP 429 Too Many Requests',
      });
      expect(missingStderrScan.incompleteRead).toBe(true);
      expect(missingStderrScan.authoritativeCode).toBe('exit-nonzero');

      // 3. R21-03 Path A: Codex structured `error.code: insufficient_quota` + `message: HTTP 429` -> `quota-exhausted`!
      const codexParsed = parseProviderStdoutText(
        'codex',
        JSON.stringify({
          type: 'turn.failed',
          error: { code: 'insufficient_quota', message: 'HTTP 429 Too Many Requests' },
        }),
      );
      expect(codexParsed.protocolError).toContain('insufficient_quota');
      const codexQuotaPath = join(tmpDir, 'codex-empty.stderr');
      writeFileSync(codexQuotaPath, '', 'utf8');
      const codexStructDiag = classifyProviderFailure({
        provider: 'codex',
        command: 'codex',
        protocolError: codexParsed.protocolError,
        result: {
          status: 'executed',
          exitCode: 1,
          signal: null,
          durationMs: 10,
          timedOut: false,
          stdoutPath: emptyStdout,
          stderrPath: codexQuotaPath,
        },
      });
      expect(codexStructDiag.authoritativeCode).toBe('quota-exhausted');

      // 4. R21-04 & R21-S2: Unified deterministic exclusions & single precedence arbitration
      const exclCases: Array<{ label: string; text: string; expected: string }> = [
        { label: 'agy_action_denied', text: 'AGY_ACTION_DENIED: write\nHTTP 429', expected: 'approval-blocked' },
        { label: 'approval_required', text: 'approval required for shell\nHTTP 429', expected: 'approval-blocked' },
        { label: 'prompt_too_long', text: 'prompt is too long (200k)\nHTTP 429', expected: 'context-length-exceeded' },
        { label: 'model_unavailable', text: 'requested model is unavailable\nHTTP 429', expected: 'model-unavailable' },
        { label: 'not_inst_over_auth', text: 'command not found: codex\ninvalid api key', expected: 'not-installed' },
      ];
      for (const ec of exclCases) {
        const sp = join(tmpDir, `excl_${ec.label}.stderr`);
        writeFileSync(sp, ec.text, 'utf8');
        const diag = classifyProviderFailure({
          provider: 'codex',
          command: 'codex',
          result: {
            status: 'executed',
            exitCode: 1,
            signal: null,
            durationMs: 10,
            timedOut: false,
            stdoutPath: emptyStdout,
            stderrPath: sp,
          },
        });
        expect(diag.authoritativeCode, ec.label).toBe(ec.expected);
        expect(classifyDiagnosticCodeForOrchestrator(diag.authoritativeCode!).allowed).toBe(false);
      }
      // R21-S2: Local timeout + invalid api key -> `not-authenticated` wins over `execution-timeout`!
      const timeoutAuthStderr = join(tmpDir, 'timeout-auth.stderr');
      writeFileSync(timeoutAuthStderr, 'Error: invalid api key\n', 'utf8');
      const timeoutAuthDiag = classifyProviderFailure({
        provider: 'codex',
        command: 'codex',
        result: {
          status: 'executed',
          exitCode: null,
          signal: 'SIGTERM',
          durationMs: 5_000,
          timedOut: true,
          timeoutReason: 'timeout',
          stdoutPath: emptyStdout,
          stderrPath: timeoutAuthStderr,
        },
      });
      expect(timeoutAuthDiag.authoritativeCode).toBe('not-authenticated');

      // 5. R21-05 & R21-08 Gap A: Stale-lease start / unstarted renew protection AND resume-before-replay TTL!
      const projDb = openTekonDatabase(join(tmpDir, 'proj.sqlite'));
      migrateDatabase(projDb);
      const hubDb = openHubDatabase({ userHome: tmpDir });
      const wsId = getProjectWorkspaceDbId(projDb);
      const nowSeedIso = new Date().toISOString();
      projDb
        .prepare('insert into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)')
        .run('proj_r21', 'R21', tmpDir, nowSeedIso);
      projDb
        .prepare('insert into demands (id, title, body, created_at) values (?, ?, ?, ?)')
        .run('dem_r21', 'R21', 'R21', nowSeedIso);
      const enr = createWorkerEnrollment(hubDb, {
        label: 'r21-worker',
        projectIds: ['proj_r21'],
        trustZone: 'local-lan',
        issuer: OWNER_ACTOR,
      });
      const red = redeemWorkerEnrollment(hubDb, {
        code: enr.enrollmentCode,
        name: 'r21-worker',
        os: 'darwin',
        arch: 'arm64',
        hostname: 'r21-host',
        userHome: tmpDir,
        capabilities: {
          executors: ['codex'],
          models: { codex: ['gpt-5'] },
          tools: [],
          capabilities: [],
          hasGui: false,
          computerUse: false,
          labels: [],
          executorAuth: { codex: 'authenticated' },
          protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
        },
        policySummary: {
          allowedExecutors: ['codex'],
          maxConcurrency: 4,
          readOnly: false,
          sandboxMode: 'host-process',
          allowedProjectCount: 1,
          allowsAllProjects: false,
        },
      });
      hubDb
        .prepare('update hub_workers set lease_expires_at = ? where id = ?')
        .run(new Date(Date.now() + 300_000).toISOString(), red.worker.id);

      // 5a. R21-05: Stale old-lease `startWorkerJobLease` & unstarted `renewWorkerJobLease` NEVER expire active unstarted lease!
      const { job: j2105 } = enqueueEngineWorkerJob(hubDb, {
        projectId: 'proj_r21',
        workspaceDbId: wsId,
        runId: 'run_r21_05',
        nodeId: 'n_2105',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'codex',
        targetWorkerId: red.worker.id,
        placement: { mode: 'pin', workerId: red.worker.id },
        requiresWrite: false,
        crossBoundaryApproved: true,
        approvedWorkerId: red.worker.id,
        payload: { prompt: 'r21-05', driver: 'codex', model: 'gpt-5' },
        actor: OWNER_ACTOR,
      });
      commitEngineWorkerJobAnchor(hubDb, { jobId: j2105.id, attempt: 1 });
      const cl2105 = claimNextWorkerJob(hubDb, {
        workerId: red.worker.id,
        principalId: red.principal.id,
        userHome: tmpDir,
      });
      expect(cl2105?.jobId).toBe(j2105.id);
      hubDb
        .prepare('update hub_worker_job_attempts set reservation_state = 2 where job_id = ? and attempt = 1')
        .run(j2105.id);
      hubDb
        .prepare('update hub_worker_jobs set lease_expires_at = ?, budget_reservation_attempted = 2 where id = ?')
        .run(new Date(Date.now() - 5_000).toISOString(), j2105.id);
      // Stale old leaseId calling startWorkerJobLease MUST NOT expire current lease!
      expect(() =>
        startWorkerJobLease(hubDb, {
          jobId: j2105.id,
          workerId: red.worker.id,
          principalId: red.principal.id,
          leaseId: 'stale_old_lease_id_r2105',
        }),
      ).toThrow(/WORKER_LEASE_LOST/u);
      // Calling renewWorkerJobLease on unstarted leased job MUST NOT expire it!
      expect(() =>
        renewWorkerJobLease(hubDb, {
          jobId: j2105.id,
          workerId: red.worker.id,
          principalId: red.principal.id,
          leaseId: cl2105!.envelope.leaseId,
        }),
      ).toThrow(/WORKER_LEASE_LOST/u);
      expect(
        (hubDb.prepare('select status from hub_worker_jobs where id = ?').get(j2105.id) as { status: string }).status,
      ).toBe('leased');
      expect(
        (
          hubDb
            .prepare(
              `select count(*) as c from hub_worker_budget_outbox where job_id = ? and source = 'release_reservation'`,
            )
            .get(j2105.id) as { c: number }
        ).c,
      ).toBe(0);

      // 5b. R21-08 Gap A: Resume BEFORE delayed freeze/unfreeze outbox replays across ALL 4 patterns
      //     ([10,35], [35], [35,55], [10,35,55]) -> preserves exact 15s remaining TTL & survives sweep!
      const baseT = Date.now() - 120_000;
      const resumeFirstPatterns: Array<{ label: string; reblocksSec: number[] }> = [
        { label: 'old_and_new', reblocksSec: [10, 35] },
        { label: 'single_new', reblocksSec: [35] },
        { label: 'repeated_after_unfreeze', reblocksSec: [35, 55] },
        { label: 'all_three', reblocksSec: [10, 35, 55] },
      ];
      for (const pat of resumeFirstPatterns) {
        const runId = `run_r21_08_${pat.label}`;
        const t0Iso = new Date(baseT).toISOString();
        // Run has ALREADY resumed back to pure `awaiting_external` (user_pause_active = 0) at t=60s!
        projDb
          .prepare(
            `insert into workflow_instances (
               id, project_id, demand_id, status, pause_reason, kind,
               freeze_epoch, queue_freeze_since_at, user_pause_active, created_at, updated_at
             ) values (?, 'proj_r21', 'dem_r21', 'paused', 'awaiting_external', 'workflow', 1, ?, 0, ?, ?)`,
          )
          .run(runId, new Date(baseT + 10_000).toISOString(), t0Iso, t0Iso);
        const j = enqueueWorkerJob(hubDb, {
          projectId: 'proj_r21',
          workspaceDbId: wsId,
          runId,
          nodeId: `n_2108_${pat.label}`,
          jobKind: 'handoff_claim',
          requestId: `req_2108_${pat.label}`,
          internalHandoffToken: `tok_2108_${pat.label}`,
          driver: 'codex',
          targetWorkerId: red.worker.id,
          queueTtlMs: 30_000,
          requiresWrite: false,
          payload: { prompt: pat.label, driver: 'codex', model: 'gpt-5' },
          actor: OWNER_ACTOR,
        });
        hubDb
          .prepare('update hub_worker_jobs set created_at = ?, queue_deadline_at = ? where id = ?')
          .run(t0Iso, new Date(baseT + 30_000).toISOString(), j.id);
        hubDb
          .prepare('update hub_worker_job_attempts set created_at = ? where job_id = ? and attempt = 1')
          .run(t0Iso, j.id);
        // t=10s freeze (rem=20s) + t=30s partial unfreeze (deadline=t+50s, partial_unfreeze_at=t+30s)
        freezeQueuedWorkerJobsForRun(hubDb, {
          projectId: 'proj_r21',
          runId,
          freezeEpoch: 1,
          workspaceDbId: wsId,
          frozenAtIso: new Date(baseT + 10_000).toISOString(),
          nowMs: baseT + 10_000,
        });
        unfreezeQueuedWorkerJobsForRun(hubDb, {
          projectId: 'proj_r21',
          runId,
          freezeEpoch: 1,
          workspaceDbId: wsId,
          frozenAtIso: new Date(baseT + 10_000).toISOString(),
          onlyHandoffClaims: true,
          nowMs: baseT + 30_000,
        });
        // Delayed freeze outbox rows from t=35 / t=55 + partial-unfreeze outbox from t=60 replay at t=61s!
        for (const sec of pat.reblocksSec) {
          enqueueOrchestratorOutboxInTx(projDb, {
            dedupKey: `r21_08_frz:${pat.label}:t${sec}`,
            commandId: `cmd_2108_frz_${pat.label}_t${sec}`,
            runId,
            actionKind: 'freeze_queued_jobs',
            payload: {
              freezeEpoch: 1,
              frozenAtIso: new Date(baseT + 10_000).toISOString(),
              reblockAtIso: new Date(baseT + sec * 1_000).toISOString(),
            },
            nowIso: new Date(baseT + sec * 1_000).toISOString(),
          });
        }
        enqueueOrchestratorOutboxInTx(projDb, {
          dedupKey: `r21_08_unfrz:${pat.label}:t60`,
          commandId: `cmd_2108_unfrz_${pat.label}`,
          runId,
          actionKind: 'unfreeze_queued_jobs',
          payload: {
            expectedFreezeEpoch: 1,
            frozenAtIso: new Date(baseT + 10_000).toISOString(),
            onlyHandoffClaims: true,
          },
          nowIso: new Date(baseT + 60_000).toISOString(),
        });
        const fl = flushOrchestratorPostCommitOutbox(projDb, hubDb, {
          projectId: 'proj_r21',
          systemActor: OWNER_ACTOR,
          runId,
          nowMs: baseT + 61_000,
        });
        expect(fl.completed).toBe(pat.reblocksSec.length + 1);
        const afterReplay = hubDb
          .prepare('select status, attention_reason, queue_deadline_at from hub_worker_jobs where id = ?')
          .get(j.id) as { status: string; attention_reason: string | null; queue_deadline_at: string };
        expect(afterReplay.status).toBe('queued');
        expect(afterReplay.attention_reason).toBeNull();
        // Deadline MUST be t+61s + 15s = t+76s (exact 15,000 ms preserved!)
        expect(Date.parse(afterReplay.queue_deadline_at)).toBe(baseT + 76_000);
        // Sweep at t+62s MUST keep job `queued` (NEVER `queue_ttl_expired`)!
        const sw = sweepExpiredWorkerLeases(hubDb, baseT + 62_000, {
          eligibleQueuedExpiryCutoffsByProjectId: new Map([['proj_r21', new Date(baseT + 62_000).toISOString()]]),
        });
        expect(sw.expiredQueuedJobIds).not.toContain(j.id);
        expect(
          (hubDb.prepare('select status from hub_worker_jobs where id = ?').get(j.id) as { status: string }).status,
        ).toBe('queued');
        // Idempotency check: re-running unfreeze at t+63s MUST NOT extend deadline again!
        unfreezeQueuedWorkerJobsForRun(hubDb, {
          projectId: 'proj_r21',
          runId,
          freezeEpoch: 1,
          workspaceDbId: wsId,
          frozenAtIso: new Date(baseT + 10_000).toISOString(),
          reblockCandidatesIso: pat.reblocksSec.map((s) => new Date(baseT + s * 1_000).toISOString()),
          onlyHandoffClaims: true,
          nowMs: baseT + 63_000,
        });
        expect(
          Date.parse(
            (hubDb.prepare('select queue_deadline_at from hub_worker_jobs where id = ?').get(j.id) as { queue_deadline_at: string })
              .queue_deadline_at,
          ),
        ).toBe(baseT + 76_000);
      }

      projDb.close();
      hubDb.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
