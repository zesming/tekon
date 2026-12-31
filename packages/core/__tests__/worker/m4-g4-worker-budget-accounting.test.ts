import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  acknowledgeWorkerAccountingException,
  acknowledgeWorkerAttemptExit,
  approveCrossBoundaryWorkerJob,
  buildCanonicalExecAttemptKeys,
  buildSanitizedPushPayload,
  cancelWorkerJob,
  claimNextWorkerJob,
  commitEngineWorkerJobAnchor,
  convergeProjectManualExitIsolation,
  createOwnerLocalPrincipal,
  createWorkerEnrollment,
  enqueueEngineWorkerJob,
  extractWorkerJobUsageForOutbox,
  flushPendingWorkerBudgetOutbox,
  freezeQueuedWorkerJobsForRun,
  getProjectWorkspaceDbId,
  getRunBudgetSnapshot,
  getWorkerAttemptObservationSnapshot,
  getWorkerJobStopStatus,
  handleWorkerJobStopAckLocked,
  markWorkerJobDispatchAdmitted,
  migrateDatabase,
  openHubDatabase,
  openTekonDatabase,
  readWorkerJobAttempt,
  reconcileNotificationLinkMismatch,
  recordHubNotificationConflictLocked,
  recoverAllLegacyV12LocalReservations,
  redeemWorkerEnrollment,
  renewWorkerJobLeaseWithStopCheck,
  requestWorkerJobAttemptStopInTx,
  reserveRunBudgetSlot,
  resolveAttemptSharedEffectivePricing,
  setRunBudgetLimits,
  settleRunBudgetEvent,
  startWorkerJobLease,
  unfreezeQueuedWorkerJobsForRun,
  verifyAllJobAttemptsBudgetSettledReadOnly,
  verifyWorkerEventAndOutboxIdentityReadOnly,
  WORKER_PROTOCOL_FEATURES,
  workerSatisfiesRequest,
  type HubPrincipal,
} from '../../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'tekon-s3-'): string {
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

function setupHubAndProject() {
  const dir = makeTempDir();
  const hubDb = openHubDatabase({ dbPath: join(dir, 'hub.sqlite'), skipHubLockCheck: true });
  const projDb = openTekonDatabase(join(dir, 'project.sqlite'));
  migrateDatabase(projDb);
  const wsDbId = getProjectWorkspaceDbId(projDb);
  const now = new Date().toISOString();
  projDb.exec(`
    INSERT INTO projects (id, name, repo_path, created_at) VALUES ('proj_1', 'P1', '${dir}', '${now}');
    INSERT INTO demands (id, title, body, created_at) VALUES ('dem_1', 'D1', 'body', '${now}');
    INSERT INTO workflow_instances (id, project_id, demand_id, status, created_at, updated_at)
    VALUES ('run_1', 'proj_1', 'dem_1', 'running', '${now}', '${now}');
  `);

  const admin: HubPrincipal = createOwnerLocalPrincipal();

  const enrollTok = createWorkerEnrollment(hubDb, {
    label: 'linux-worker',
    projectIds: ['proj_1'],
    trustZone: 'remote-worker',
    issuer: admin,
  });
  const enrolled = redeemWorkerEnrollment(hubDb, {
    code: enrollTok.enrollmentCode,
    name: 'dbc-linux',
    hostname: 'dbc',
    os: 'linux',
    arch: 'x64',
    capabilities: {
      executors: ['mock', 'codex'],
      models: {},
      tools: ['git', 'gpu-tool'],
      capabilities: ['docker'],
      hasGui: false,
      computerUse: false,
      labels: ['gpu', 'linux-fast'],
      protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
    },
    policySummary: {
      allowedExecutors: ['mock', 'codex'],
      readOnly: false,
      sandboxMode: 'host',
      maxConcurrency: 2,
    },
    userHome: dir,
  });

  return { dir, hubDb, projDb, wsDbId, admin, worker: enrolled.worker, workerPrincipalId: enrolled.worker.principalId };
}

describe('Slice 3: Worker router, budget accounting, executionToken, stop-ack & notifications', () => {
  it('T1 & T3: enforces anchor_committed=1, queue_ttl_remaining_ms IS NULL, hard requiredLabels & execution_token_v1', () => {
    const { dir, hubDb, projDb, wsDbId, admin, worker, workerPrincipalId } = setupHubAndProject();
    try {
      // Required labels match strictly against `capabilities.labels` (NOT tools/capabilities!)
      expect(
        workerSatisfiesRequest(hubDb, worker, {
          projectId: 'proj_1',
          requiredLabels: ['GPU', 'linux-fast'],
          requireExecutionTokenV1: true,
        }).ok,
      ).toBe(true);
      expect(
        workerSatisfiesRequest(hubDb, worker, {
          projectId: 'proj_1',
          requiredLabels: ['gpu-tool'], // present in `tools`, NOT in `labels` -> MUST fail!
          requireExecutionTokenV1: true,
        }).ok,
      ).toBe(false);

      // Enqueue engine job -> anchor_committed = 0 initially (Attach-First!)
      const { job, created } = enqueueEngineWorkerJob(hubDb, {
        projectId: 'proj_1',
        workspaceDbId: wsDbId,
        runId: 'run_1',
        nodeId: 'impl',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        targetWorkerId: worker.id,
        placement: { mode: 'pin', workerId: worker.id, preferredLabels: ['GPU'] },
        requiresWrite: false,
        crossBoundaryApproved: true,
        approvedWorkerId: worker.id,
        payload: { prompt: 'hello', driver: 'mock', model: 'mock-default' },
        actor: admin,
      });
      expect(created).toBe(true);
      expect(job.anchorCommitted).toBe(false);
      expect(job.requiredLabels).toEqual(['gpu']);

      // Idempotent dispatch_key returns existing job
      const dup = enqueueEngineWorkerJob(hubDb, {
        projectId: 'proj_1',
        workspaceDbId: wsDbId,
        runId: 'run_1',
        nodeId: 'impl',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        targetWorkerId: worker.id,
        placement: { mode: 'pin', workerId: worker.id, preferredLabels: ['GPU'] },
        requiresWrite: false,
        payload: { prompt: 'hello', driver: 'mock', model: 'mock-default' },
        actor: admin,
      });
      expect(dup.created).toBe(false);
      expect(dup.job.id).toBe(job.id);

      // Poll MUST NOT claim while anchor_committed = 0
      expect(
        claimNextWorkerJob(hubDb, {
          workerId: worker.id,
          principalId: workerPrincipalId,
          userHome: dir,
        }),
      ).toBeNull();

      // Commit anchor -> freeze queue -> Poll STILL MUST NOT claim while frozen!
      expect(commitEngineWorkerJobAnchor(hubDb, { jobId: job.id, attempt: 1 })).toBe(true);
      const frozen = freezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_1',
        runId: 'run_1',
        freezeEpoch: 1,
      });
      expect(frozen).toEqual([job.id]);
      expect(
        claimNextWorkerJob(hubDb, {
          workerId: worker.id,
          principalId: workerPrincipalId,
          userHome: dir,
        }),
      ).toBeNull();

      // Unfreeze -> Poll succeeds!
      const unfrozen = unfreezeQueuedWorkerJobsForRun(hubDb, {
        projectId: 'proj_1',
        runId: 'run_1',
        freezeEpoch: 1,
      });
      expect(unfrozen).toEqual([job.id]);
      const claimed = claimNextWorkerJob(hubDb, {
        workerId: worker.id,
        principalId: workerPrincipalId,
        userHome: dir,
      });
      expect(claimed).not.toBeNull();
      expect(claimed!.jobId).toBe(job.id);
    } finally {
      hubDb.close();
      projDb.close();
    }
  });

  it('T4: enforces 3-element binding on engine cross-boundary approval (400 missing, 409 stale/conflict)', () => {
    const { hubDb, projDb, wsDbId, admin, worker } = setupHubAndProject();
    try {
      const { job } = enqueueEngineWorkerJob(hubDb, {
        projectId: 'proj_1',
        workspaceDbId: wsDbId,
        runId: 'run_1',
        nodeId: 'impl',
        attemptGeneration: 2,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        targetWorkerId: worker.id,
        placement: { mode: 'pin', workerId: worker.id, preferredLabels: ['gpu'] },
        requiresWrite: false,
        crossBoundaryApproved: false,
        payload: { prompt: 'hello', driver: 'mock', model: 'mock-default' },
        actor: admin,
      });

      // Missing binding -> 400
      expect(() =>
        approveCrossBoundaryWorkerJob(hubDb, job.id, admin, { targetWorkerId: worker.id }),
      ).toThrow(/ENGINE_APPROVAL_BINDING_REQUIRED/);

      // Missing explicit target -> 400
      expect(() =>
        approveCrossBoundaryWorkerJob(hubDb, job.id, admin, {
          expectedAttempt: 1,
          expectedNodeAttemptGeneration: 2,
        }),
      ).toThrow(/ENGINE_APPROVAL_TARGET_REQUIRED/);

      // Stale attempt -> 409
      expect(() =>
        approveCrossBoundaryWorkerJob(hubDb, job.id, admin, {
          expectedAttempt: 99,
          expectedNodeAttemptGeneration: 2,
          targetWorkerId: worker.id,
        }),
      ).toThrow(/APPROVAL_ATTEMPT_STALE/);

      // Stale generation -> 409
      expect(() =>
        approveCrossBoundaryWorkerJob(hubDb, job.id, admin, {
          expectedAttempt: 1,
          expectedNodeAttemptGeneration: 1,
          targetWorkerId: worker.id,
        }),
      ).toThrow(/APPROVAL_GENERATION_STALE/);

      // Exact 3-element match -> succeeds!
      const approved = approveCrossBoundaryWorkerJob(hubDb, job.id, admin, {
        expectedAttempt: 1,
        expectedNodeAttemptGeneration: 2,
        targetWorkerId: worker.id,
      });
      expect(approved.crossBoundaryApproved).toBe(true);
      expect(approved.approvedWorkerId).toBe(worker.id);
      expect(approved.approvedAttempt).toBe(1);
    } finally {
      hubDb.close();
      projDb.close();
    }
  });

  it('T11 & T12: executionToken stop-ack, per-dimension worker_usage_adjustment, standalone costUsd, expectedBudgetFactVersion & Web Push Topic', () => {
    const { dir, hubDb, projDb, wsDbId, admin, worker, workerPrincipalId } = setupHubAndProject();
    try {
      // Standalone costUsd-only usage extraction preserves costUsd without tokens
      const costOnly = extractWorkerJobUsageForOutbox(
        { driver: 'codex', payload: { model: 'gpt-5' } },
        { usage: { costUsd: 1.5, driver: 'codex', model: 'gpt-5' } },
      );
      expect(costOnly).toEqual({ costUsd: 1.5, driver: 'codex', model: 'gpt-5' });

      // Web Push payload carries idempotencyKey
      const push = buildSanitizedPushPayload({
        type: 'needs_you',
        projectId: 'proj_1',
        runId: 'run_1',
        status: 'budget_exceeded',
        idempotencyKey: 'budget_trip_abc123',
      });
      expect(push.idempotencyKey).toBe('budget_trip_abc123');

      // Set hard limits and verify expectedBudgetFactVersion CAS
      const snap0 = getRunBudgetSnapshot(projDb, 'run_1')!;
      const snap1 = setRunBudgetLimits(
        projDb,
        'run_1',
        { maxTokens: 10_000, maxCostUsd: 10 },
        { expectedBudgetFactVersion: snap0.budgetFactVersion },
      );
      expect(snap1.budgetFactVersion).toBe((snap0.budgetFactVersion ?? 0) + 1);
      expect(() =>
        setRunBudgetLimits(
          projDb,
          'run_1',
          { maxTokens: 20_000 },
          { expectedBudgetFactVersion: snap0.budgetFactVersion },
        ),
      ).toThrow(/BUDGET_FACT_VERSION_STALE/);

      // Enqueue, commit anchor, claim, reserve budget, admit & start with executionToken
      const { job } = enqueueEngineWorkerJob(hubDb, {
        projectId: 'proj_1',
        workspaceDbId: wsDbId,
        runId: 'run_1',
        nodeId: 'impl',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'codex',
        targetWorkerId: worker.id,
        placement: { mode: 'pin', workerId: worker.id },
        requiresWrite: false,
        crossBoundaryApproved: true,
        approvedWorkerId: worker.id,
        payload: { prompt: 'hello', driver: 'codex', model: 'gpt-5' },
        actor: admin,
      });
      commitEngineWorkerJobAnchor(hubDb, { jobId: job.id, attempt: 1 });
      const claimed = claimNextWorkerJob(hubDb, {
        workerId: worker.id,
        principalId: workerPrincipalId,
        userHome: dir,
      })!;
      const keys = buildCanonicalExecAttemptKeys(job.id, 1);

      const res = reserveRunBudgetSlot(projDb, {
        runId: 'run_1',
        reservationId: keys.execResId,
        kind: 'worker_job',
        workerJobId: job.id,
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 1000,
        driver: 'codex',
        model: 'gpt-5',
        serverControlledReservationOrigin: 'hub_v6_attempt',
      });
      expect(res.allowed).toBe(true);
      markWorkerJobDispatchAdmitted(hubDb, {
        jobId: job.id,
        attempt: 1,
        leaseId: claimed.envelope.leaseId,
        workerId: worker.id,
      });

      const started = startWorkerJobLease(hubDb, {
        jobId: job.id,
        workerId: worker.id,
        principalId: workerPrincipalId,
        leaseId: claimed.envelope.leaseId,
      });
      expect(started.activeExecutionToken).toMatch(/^exectok_/);

      // Request budget stop (generation 1) -> renew surfaces stop signal & /stop-status reports it
      requestWorkerJobAttemptStopInTx(hubDb, {
        jobId: job.id,
        attempt: 1,
        stopGeneration: 1,
        nowIso: new Date().toISOString(),
      });
      const renewCheck = renewWorkerJobLeaseWithStopCheck(hubDb, {
        jobId: job.id,
        workerId: worker.id,
        principalId: workerPrincipalId,
        leaseId: claimed.envelope.leaseId,
      });
      expect(renewCheck.stopRequested).toBe(true);
      expect(renewCheck.stopGeneration).toBe(1);

      const stopStatus = getWorkerJobStopStatus(hubDb, {
        jobId: job.id,
        workerId: worker.id,
        leaseId: claimed.envelope.leaseId,
      });
      expect(stopStatus).toMatchObject({ found: true, stopRequested: true, stopGeneration: 1 });

      // Cancel job with budget source & settle conservative unknown base event
      cancelWorkerJob(hubDb, {
        jobId: job.id,
        actor: admin,
        cancelSource: 'budget',
        stopGeneration: 1,
      });
      settleRunBudgetEvent(projDb, {
        runId: 'run_1',
        idempotencyKey: keys.execKey,
        source: 'worker_job',
        reservationId: keys.execResId,
        workerJobId: job.id,
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        usage: null,
        unknownConsumptionReason: 'REMOTE_USAGE_UNKNOWN_AFTER_INTERRUPT',
      });
      expect(getRunBudgetSnapshot(projDb, 'run_1')!.usage.unknownTokensCount).toBe(1);
      expect(getRunBudgetSnapshot(projDb, 'run_1')!.usage.unknownCostCount).toBe(1);

      // Wrong executionToken on /stop-ack -> 403 EXECUTION_TOKEN_REQUIRED_OR_MISMATCH
      expect(() =>
        handleWorkerJobStopAckLocked(hubDb, projDb, {
          jobId: job.id,
          workerId: worker.id,
          leaseId: claimed.envelope.leaseId,
          stopGeneration: 1,
          executionToken: 'exectok_forged',
          physicalExitVerified: true,
        }),
      ).toThrow(/EXECUTION_TOKEN_REQUIRED_OR_MISMATCH/);

      // Float tokens -> 422 STOP_ACK_USAGE_INVALID
      expect(() =>
        handleWorkerJobStopAckLocked(hubDb, projDb, {
          jobId: job.id,
          workerId: worker.id,
          leaseId: claimed.envelope.leaseId,
          stopGeneration: 1,
          executionToken: started.activeExecutionToken,
          physicalExitVerified: false,
          usage: { inputTokens: 12.5, outputTokens: 10 },
        }),
      ).toThrow(/STOP_ACK_USAGE_INVALID/);

      // Valid /stop-ack #1 reporting tokens dimension only (physicalExitVerified=false)
      const ack1 = handleWorkerJobStopAckLocked(hubDb, projDb, {
        jobId: job.id,
        workerId: worker.id,
        leaseId: claimed.envelope.leaseId,
        stopGeneration: 1,
        executionToken: started.activeExecutionToken,
        physicalExitVerified: false,
        usage: { inputTokens: 300, outputTokens: 200, driver: 'codex', model: 'gpt-5' },
      });
      expect(ack1.ok).toBe(true);
      expect(ack1.enqueuedAdjustmentKeys).toEqual([keys.tokensAdjKey]);
      expect(getRunBudgetSnapshot(projDb, 'run_1')!.usage.tokens).toBe(500);
      expect(getRunBudgetSnapshot(projDb, 'run_1')!.usage.unknownTokensCount).toBe(0);
      expect(getRunBudgetSnapshot(projDb, 'run_1')!.usage.unknownCostCount).toBe(1);

      // Conflicting model on cost dimension -> 409 STOP_ACK_USAGE_CONFLICT
      expect(() =>
        handleWorkerJobStopAckLocked(hubDb, projDb, {
          jobId: job.id,
          workerId: worker.id,
          leaseId: claimed.envelope.leaseId,
          stopGeneration: 1,
          executionToken: started.activeExecutionToken,
          physicalExitVerified: false,
          usage: { costUsd: 0.05, driver: 'codex', model: 'other-model' },
        }),
      ).toThrow(/STOP_ACK_USAGE_CONFLICT/);

      // Valid /stop-ack #2 filling cost dimension with matching model -> resolves cost unknown too!
      const ack2 = handleWorkerJobStopAckLocked(hubDb, projDb, {
        jobId: job.id,
        workerId: worker.id,
        leaseId: claimed.envelope.leaseId,
        stopGeneration: 1,
        executionToken: started.activeExecutionToken,
        physicalExitVerified: false,
        usage: { costUsd: 0.05, driver: 'codex', model: 'gpt-5' },
      });
      expect(ack2.enqueuedAdjustmentKeys).toEqual([keys.costAdjKey]);
      expect(getRunBudgetSnapshot(projDb, 'run_1')!.usage.unknownCostCount).toBe(0);
      expect(getRunBudgetSnapshot(projDb, 'run_1')!.usage.costUsd).toBeCloseTo(0.05, 6);

      // Before operator acks exit, physical exit check fails; after ack, passes!
      hubDb
        .prepare('update hub_worker_budget_outbox set settled_at = ? where idempotency_key = ?')
        .run(new Date().toISOString(), keys.execKey);
      expect(
        verifyAllJobAttemptsBudgetSettledReadOnly(hubDb, projDb, job.id, {
          requirePhysicalExitVerified: true,
        }).ok,
      ).toBe(false);

      // Missing observation snapshot MUST be rejected (A5-MF-15 / C5-MF-12)
      expect(() =>
        acknowledgeWorkerAttemptExit(hubDb, {
          jobId: job.id,
          attempt: 1,
          actor: admin,
          reason: 'missing snapshot',
        }),
      ).toThrow(/ATTEMPT_SNAPSHOT_REQUIRED/u);

      const attSnap = readWorkerJobAttempt(hubDb, job.id, 1)!;
      acknowledgeWorkerAttemptExit(hubDb, {
        jobId: job.id,
        attempt: 1,
        actor: admin,
        reason: 'Verified process terminated on dbc',
        expectedStatus: 'cancelled',
        expectedLeaseId: attSnap.lease_id,
        expectedStopGeneration: attSnap.stop_requested_generation,
      });
      expect(
        verifyAllJobAttemptsBudgetSettledReadOnly(hubDb, projDb, job.id, {
          requirePhysicalExitVerified: true,
        }).ok,
      ).toBe(true);
    } finally {
      hubDb.close();
      projDb.close();
    }
  });

  it('verifies 5-kind worker event identity, foreign_workspace_owned isolation, conflictDetail & reconcileNotificationLinkMismatch', async () => {
    const { hubDb, projDb, wsDbId, admin, worker } = setupHubAndProject();
    try {
      const { job } = enqueueEngineWorkerJob(hubDb, {
        projectId: 'proj_1',
        workspaceDbId: wsDbId,
        runId: 'run_1',
        nodeId: 'impl',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        targetWorkerId: worker.id,
        placement: { mode: 'pin', workerId: worker.id },
        requiresWrite: false,
        crossBoundaryApproved: true,
        approvedWorkerId: worker.id,
        payload: { prompt: 'hello', driver: 'mock', model: 'mock-default' },
        actor: admin,
      });
      const keys = buildCanonicalExecAttemptKeys(job.id, 1);

      // Set up settled event + outbox
      setRunBudgetLimits(projDb, 'run_1', { maxAttempts: 1 });
      reserveRunBudgetSlot(projDb, {
        runId: 'run_1',
        reservationId: keys.execResId,
        kind: 'worker_job',
        workerJobId: job.id,
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
        driver: 'mock',
        model: 'mock-default',
      });
      const settled = settleRunBudgetEvent(projDb, {
        runId: 'run_1',
        idempotencyKey: keys.execKey,
        source: 'worker_job',
        reservationId: keys.execResId,
        workerJobId: job.id,
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        usage: { inputTokens: 10, outputTokens: 5, driver: 'mock', model: 'mock-default' },
      });
      expect(settled.recorded).toBe(true);

      const evRow = projDb
        .prepare('select rowid, * from run_budget_events where idempotency_key = ?')
        .get(keys.execKey) as any;
      const now = new Date().toISOString();
      hubDb
        .prepare(
          `insert into hub_worker_budget_outbox (
             idempotency_key, project_id, run_id, job_id, attempt, invocation_id,
             reservation_id, source, attempt_units, reassignment_units,
             settled_at, notification_pending, created_at, updated_at
           ) values (?, 'proj_1', 'run_1', ?, 1, 'inv1', ?, 'worker_job', 1, 0, ?, 1, ?, ?)`,
        )
        .run(keys.execKey, job.id, keys.execResId, now, now, now);

      const outboxRow = hubDb
        .prepare('select rowid, * from hub_worker_budget_outbox where idempotency_key = ?')
        .get(keys.execKey) as any;

      // Same workspace -> verified
      const verified = verifyWorkerEventAndOutboxIdentityReadOnly(
        hubDb,
        projDb,
        'proj_1',
        wsDbId,
        evRow,
        outboxRow,
      );
      expect(verified.kind).toBe('verified');

      // Different workspace W2 -> foreign_workspace_owned (NOT foreign_or_collision!)
      const foreignWs = verifyWorkerEventAndOutboxIdentityReadOnly(
        hubDb,
        projDb,
        'proj_1',
        'ws_other_machine',
        evRow,
        outboxRow,
      );
      expect(foreignWs.kind).toBe('foreign_workspace_owned');

      // Record notification conflict with conflictDetail without overwriting frozen notification_id
      recordHubNotificationConflictLocked(hubDb, {
        idempotencyKey: keys.execKey,
        reason: 'NOTIFICATION_LINK_MISMATCH',
        observedNotificationId: 'notif_orig_1',
        conflictDetail: {
          targetRunId: 'run_other',
          targetSourceKind: 'settlement_event',
          targetSourceId: 'other_ev',
        },
      });
      // Second conflict with different observedNotificationId MUST NOT overwrite `notif_orig_1`
      recordHubNotificationConflictLocked(hubDb, {
        idempotencyKey: keys.execKey,
        reason: 'NOTIFICATION_LINK_MISMATCH',
        observedNotificationId: 'notif_other_2',
      });
      const afterConflict = hubDb
        .prepare(
          'select notification_id, notification_exception_reason, notification_conflict_evidence_json from hub_worker_budget_outbox where idempotency_key = ?',
        )
        .get(keys.execKey) as any;
      expect(afterConflict.notification_id).toBe('notif_orig_1');
      expect(afterConflict.notification_exception_reason).toBe('NOTIFICATION_LINK_MISMATCH');
      expect(afterConflict.notification_conflict_evidence_json).toContain('run_other');

      // confirm_no_notification requires acknowledgeOriginalNotificationId when notification_id is non-null
      expect(() =>
        reconcileNotificationLinkMismatch(hubDb, projDb, {
          projectId: 'proj_1',
          selfWsId: wsDbId,
          runId: 'run_1',
          idempotencyKey: keys.execKey,
          resolutionMode: 'confirm_no_notification',
          expectedNotificationId: 'notif_orig_1',
          expectedExceptionReason: 'NOTIFICATION_LINK_MISMATCH',
          actor: admin,
          reason: 'Confirmed no trip notification was needed',
        }),
      ).toThrow(/ORIGINAL_NOTIFICATION_ACK_REQUIRED/);

      const rec = reconcileNotificationLinkMismatch(hubDb, projDb, {
        projectId: 'proj_1',
        selfWsId: wsDbId,
        runId: 'run_1',
        idempotencyKey: keys.execKey,
        resolutionMode: 'confirm_no_notification',
        expectedNotificationId: 'notif_orig_1',
        expectedExceptionReason: 'NOTIFICATION_LINK_MISMATCH',
        acknowledgeOriginalNotificationId: 'notif_orig_1',
        actor: admin,
        reason: 'Confirmed no trip notification was needed',
      });
      expect(rec.reconciled).toBe(true);

      // Accounting exception acknowledgment + flushPendingWorkerBudgetOutbox skips permanent exceptions
      hubDb
        .prepare(
          `update hub_worker_budget_outbox set accounting_exception_reason = 'SETTLEMENT_FACT_CONFLICT', settled_at = null where idempotency_key = ?`,
        )
        .run(keys.execKey);
      const flushRes = await flushPendingWorkerBudgetOutbox(hubDb, {
        resolveProjectDb: async () => ({ db: projDb }),
      });
      expect(flushRes.processed).toBe(0);

      const ackedExc = acknowledgeWorkerAccountingException(hubDb, {
        idempotencyKey: keys.execKey,
        actor: admin,
        expectedExceptionReason: 'SETTLEMENT_FACT_CONFLICT',
        reason: 'Reviewed and reconciled manually',
      });
      expect(ackedExc.idempotencyKey).toBe(keys.execKey);

      // Shared pricing helper catches conflicts
      expect(
        resolveAttemptSharedEffectivePricing({
          jobPricing: { driver: 'codex', model: 'gpt-5' },
          incomingPricing: { driver: 'codex', model: 'claude-4' },
        }).ok,
      ).toBe(false);

      // Token sum overflow MUST throw BUDGET_USAGE_OVERFLOW instead of settling as 0 (MF-02)
      const ovfResId = `wres:${job.id}:a99:inv1`;
      projDb
        .prepare(
          `insert into run_budget_reservations (
             id, run_id, kind, worker_job_id, worker_attempt, invocation_id,
             attempt_units, reassignment_units, fanout_slots, reserved_tokens, reserved_cost_usd,
             driver, model, created_at
           ) values (?, 'run_1', 'worker_job', ?, 99, 'inv1', 1, 0, 1, 0, 0, 'codex', 'gpt-5', ?)`,
        )
        .run(ovfResId, job.id, new Date().toISOString());
      expect(() =>
        settleRunBudgetEvent(projDb, {
          idempotencyKey: `worker_job:${job.id}:99:inv1`,
          runId: 'run_1',
          source: 'worker_job',
          reservationId: ovfResId,
          workerJobId: job.id,
          workerAttempt: 99,
          invocationId: 'inv1',
          attemptUnits: 1,
          usage: {
            driver: 'codex',
            model: 'gpt-5',
            inputTokens: Number.MAX_SAFE_INTEGER,
            outputTokens: 1,
          },
        }),
      ).toThrow(/BUDGET_USAGE_OVERFLOW/u);
      projDb.prepare('delete from run_budget_reservations where id = ?').run(ovfResId);

      // Protected observation snapshot + legacy v12 reservation recovery + manual exit isolation helper (MF-05 / MF-13)
      const obsSnap = getWorkerAttemptObservationSnapshot(hubDb, {
        jobId: job.id,
        attempt: 1,
        actor: admin,
      });
      expect(obsSnap.jobId).toBe(job.id);
      expect(obsSnap.attempt).toBe(1);

      projDb
        .prepare(
          `insert into run_budget_reservations (
             id, run_id, kind, attempt_units, reassignment_units, fanout_slots,
             reserved_tokens, reserved_cost_usd, local_exec_lease_id, created_at
           ) values ('res_v12_test', 'run_1', 'local_invocation', 1, 0, 0, 0, 0, 'legacy_v12_pre_migration', ?)`,
        )
        .run(new Date().toISOString());
      const v12Rec = recoverAllLegacyV12LocalReservations(projDb);
      expect(v12Rec.recoveredCount).toBe(1);
      const leaseRow = projDb
        .prepare(`select exit_status from local_invocation_leases where reservation_id = 'res_v12_test'`)
        .get() as { exit_status: string } | undefined;
      expect(leaseRow?.exit_status).toBe('unverified_isolated');
      // Verify legacy reservation slot was released and unknown-consumption event settled (MF-13)
      expect(
        projDb.prepare(`select 1 from run_budget_reservations where id = 'res_v12_test'`).get(),
      ).toBeUndefined();
      expect(
        projDb.prepare(`select tokens_known, cost_known from run_budget_events where idempotency_key = 'legacy_v12_recover:res_v12_test'`).get(),
      ).toEqual({ tokens_known: 0, cost_known: 0 });

      projDb
        .prepare(
          `insert or ignore into phases (id, run_id, name, status, phase_order, created_at, updated_at)
           values ('p1', 'run_1', 'P1', 'running', 1, ?, ?)`,
        )
        .run(new Date().toISOString(), new Date().toISOString());
      projDb
        .prepare(
          `insert into nodes (id, run_id, phase_id, role, status, inputs, outputs, dependencies, gates, workspace, attempt_generation, active_owner_kind, active_owner_id, manual_exit_isolation, created_at, updated_at)
           values ('n_manual_iso', 'run_1', 'p1', 'coder', 'paused', '[]', '[]', '[]', '[]', 'none', 1, 'manual_worker', ?, 1, ?, ?)`,
        )
        .run(job.id, new Date().toISOString(), new Date().toISOString());
      expect(
        convergeProjectManualExitIsolation(projDb, {
          runId: 'run_1',
          nodeId: 'n_manual_iso',
          jobId: job.id,
        }).updated,
      ).toBe(true);
      const clearedNode = projDb
        .prepare(`select active_owner_kind, manual_exit_isolation from nodes where id = 'n_manual_iso'`)
        .get() as { active_owner_kind: string | null; manual_exit_isolation: number };
      expect(clearedNode.active_owner_kind).toBeNull();
      expect(clearedNode.manual_exit_isolation).toBe(0);
    } finally {
      hubDb.close();
      projDb.close();
    }
  });
});
