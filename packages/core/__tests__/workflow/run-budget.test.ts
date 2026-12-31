import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  canResumeBudgetPausedRun,
  createAcpAdapter,
  createAgyAdapter,
  createClaudeCodeAdapter,
  createCodexAdapter,
  createCommandGateway,
  createMockAgentAdapter,
  createProviderAdapterResolver,
  createRepositories,
  createWorkbenchRuntime,
  createWorkflowEngine,
  createWriteQueue,
  computeBudgetNotificationDigest,
  deliverPendingBudgetNotifications,
  extractTokenUsageFromError,
  getRunBudgetSnapshot,
  migrateDatabase,
  openTekonDatabase,
  releaseRunBudgetReservation,
  releaseWorkerBudgetReservationChecked,
  reserveRunBudgetSlot,
  runAgentWithStepEvents,
  RunBudgetExceededError,
  saveLinearWorkflow,
  saveRoleConfig,
  setRunBudgetLimits,
  settleRunBudgetEvent,
  type AgentDiscoveryRegistry,
  type ArtifactStore,
} from '../../src/index.js';

const tmpDirs: string[] = [];

function createProjectDb(): { dbPath: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tekon-budget-'));
  tmpDirs.push(dir);
  mkdirSync(join(dir, '.tekon'), { recursive: true });
  const dbPath = join(dir, '.tekon', 'tekon.sqlite');
  const db = openTekonDatabase({ filename: dbPath });
  try {
    migrateDatabase(db);
    const now = new Date().toISOString();
    db.prepare(`insert into demands (id, title, body, created_at) values ('dem_b1', 'budget', 'budget test', ?)`).run(now);
    db.prepare(`insert into projects (id, name, repo_path, created_at) values ('prj_b1', 'budget', ?, ?)`).run(dir, now);
    db.prepare(
      `insert into workflow_instances (id, project_id, demand_id, status, kind, created_at, updated_at)
       values ('run_b1', 'prj_b1', 'dem_b1', 'running', 'workflow', ?, ?)`,
    ).run(now, now);
  } finally {
    db.close();
  }
  return { dbPath, dir };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Run-level 5-dimension hard budget fuse', () => {
  it('enforces atomic single-dimension admission across two SQLite connections for maxAttempts and maxParallelFanout independently', () => {
    // 1. maxAttempts ONLY race
    const { dbPath: dbPathAttempts } = createProjectDb();
    const dbA = openTekonDatabase({ filename: dbPathAttempts });
    const dbB = openTekonDatabase({ filename: dbPathAttempts });
    try {
      // Empty budget update object must fail closed!
      expect(() => setRunBudgetLimits(dbA, 'run_b1', {})).toThrow(/INVALID_BUDGET_LIMITS/u);

      setRunBudgetLimits(dbA, 'run_b1', { maxAttempts: 1 });
      const r1 = reserveRunBudgetSlot(dbA, {
        runId: 'run_b1',
        kind: 'local_invocation',
        attemptUnits: 1,
        fanoutSlots: 1,
      });
      expect(r1.allowed).toBe(true);

      const r2 = reserveRunBudgetSlot(dbB, {
        runId: 'run_b1',
        kind: 'local_invocation',
        attemptUnits: 1,
        fanoutSlots: 1,
      });
      expect(r2.allowed).toBe(false);
      if (!r2.allowed) {
        expect(r2.trip.dimension).toBe('maxAttempts');
      }

      // Already-tripped budget_exceeded run refuses further admission even if attemptUnits is 0!
      const rAfterTrip = reserveRunBudgetSlot(dbA, {
        runId: 'run_b1',
        kind: 'local_invocation',
        attemptUnits: 0,
        fanoutSlots: 0,
      });
      expect(rAfterTrip.allowed).toBe(false);

      // Persisted pause state survives DB reopen!
      const row = dbB
        .prepare('select status, pause_reason from workflow_instances where id = ?')
        .get('run_b1') as { status: string; pause_reason: string | null };
      expect(row.status).toBe('paused');
      expect(row.pause_reason).toBe('budget_exceeded');

      // Cannot resume until budget is raised strictly above current usage
      settleRunBudgetEvent(dbA, {
        runId: 'run_b1',
        idempotencyKey: 'local:run_b1:att1:inv1',
        source: 'local_invocation',
        reservationId: r1.allowed ? r1.reservationId : null,
        attemptUnits: 1,
      });
      expect(canResumeBudgetPausedRun(dbA, 'run_b1').ok).toBe(false);

      setRunBudgetLimits(dbA, 'run_b1', { maxAttempts: 3 });
      expect(canResumeBudgetPausedRun(dbA, 'run_b1').ok).toBe(true);
    } finally {
      dbA.close();
      dbB.close();
    }

    // 2. maxParallelFanout ONLY race
    const { dbPath: dbPathFanout } = createProjectDb();
    const dbC = openTekonDatabase({ filename: dbPathFanout });
    const dbD = openTekonDatabase({ filename: dbPathFanout });
    try {
      setRunBudgetLimits(dbC, 'run_b1', { maxParallelFanout: 1 });
      const f1 = reserveRunBudgetSlot(dbC, {
        runId: 'run_b1',
        kind: 'local_invocation',
        attemptUnits: 1,
        fanoutSlots: 1,
      });
      expect(f1.allowed).toBe(true);

      const f2 = reserveRunBudgetSlot(dbD, {
        runId: 'run_b1',
        kind: 'local_invocation',
        attemptUnits: 1,
        fanoutSlots: 1,
      });
      expect(f2.allowed).toBe(false);
      if (!f2.allowed) {
        expect(f2.trip.dimension).toBe('maxParallelFanout');
      }
      // Cannot resume while active fanout reservation still occupies the full slot!
      expect(canResumeBudgetPausedRun(dbC, 'run_b1').ok).toBe(false);
    } finally {
      dbC.close();
      dbD.close();
    }
  });

  it('rejects unbounded calls under hard maxTokens/maxCostUsd and enforces bounded reservation + fail-closed unknown usage/pricing', async () => {
    const { dbPath } = createProjectDb();
    const db = openTekonDatabase({ filename: dbPath });
    try {
      setRunBudgetLimits(db, 'run_b1', {
        maxTokens: 1000,
        maxCostUsd: 0.5,
      });

      // 1. Unbounded external CLI call under hard maxTokens/maxCostUsd MUST be refused pre-execution!
      const unbounded = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        kind: 'local_invocation',
        attemptUnits: 1,
        maxCallTokens: null,
        maxCallCostUsd: null,
      });
      expect(unbounded.allowed).toBe(false);
      if (!unbounded.allowed) {
        expect(unbounded.trip.reason).toBe('UNBOUNDED_CALL_FOR_HARD_BUDGET');
      }

      // Reset to running for bounded reservation check
      db.prepare(`update workflow_instances set status = 'running', pause_reason = null, budget_trip_json = null, budget_stop_active = 0 where id = 'run_b1'`).run();

      // 2a. Model-less call declaring maxCallCostUsd MUST be rejected under maxCostUsd!
      const noModel = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        kind: 'local_invocation',
        attemptUnits: 1,
        maxCallTokens: 600,
        maxCallCostUsd: 0.3,
      });
      expect(noModel.allowed).toBe(false);
      if (!noModel.allowed) {
        expect(noModel.trip.reason).toBe('PRICING_OR_USAGE_UNKNOWN');
      }
      db.prepare(`update workflow_instances set status = 'running', pause_reason = null, budget_trip_json = null, budget_stop_active = 0 where id = 'run_b1'`).run();

      // 2b. Pure reassignment under maxTokens/maxCostUsd MUST NOT false-trip UNBOUNDED_CALL_FOR_HARD_BUDGET!
      const pureReassign = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        kind: 'worker_reassign',
        workerJobId: 'wjob_reassign_2b',
        workerAttempt: 1,
        invocationId: 'inv_reassign_2b',
        attemptUnits: 0,
        fanoutSlots: 0,
        reassignmentUnits: 1,
      });
      expect(pureReassign.allowed).toBe(true);
      if (pureReassign.allowed && pureReassign.reservationId) {
        releaseWorkerBudgetReservationChecked(db, {
          idempotencyKey: 'rel_pure_reassign_2b',
          runId: 'run_b1',
          reservationId: pureReassign.reservationId,
          workerJobId: 'wjob_reassign_2b',
          workerAttempt: 1,
          invocationId: 'inv_reassign_2b',
        });
      }

      // 2c. Bounded mock call reserving 600 tokens & $0.30 succeeds; concurrent second 600-token call rejected!
      const b1 = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        kind: 'worker_job',
        workerJobId: 'wjob_1',
        workerAttempt: 1,
        invocationId: 'inv_a',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 600,
        maxCallCostUsd: 0.3,
        driver: 'mock',
        model: 'mock-default',
      });
      expect(b1.allowed).toBe(true);

      const b2 = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        kind: 'worker_job',
        workerJobId: 'wjob_2',
        workerAttempt: 1,
        invocationId: 'inv_b',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 600,
        maxCallCostUsd: 0.3,
        driver: 'mock',
        model: 'mock-default',
      });
      expect(b2.allowed).toBe(false);
      if (!b2.allowed) {
        expect(b2.trip.dimension).toBe('maxTokens');
      }

      // 3. Settle b1 with non-zero usage (even on failed/retry call), releasing unused reservation
      const s1 = settleRunBudgetEvent(db, {
        runId: 'run_b1',
        idempotencyKey: 'worker_job:wjob_1:1:inv_a',
        source: 'worker_job',
        reservationId: b1.allowed ? b1.reservationId : null,
        workerJobId: 'wjob_1',
        workerAttempt: 1,
        invocationId: 'inv_a',
        attemptUnits: 1,
        usage: { inputTokens: 200, outputTokens: 100, costUsd: 0.05 },
      });
      expect(s1.recorded).toBe(true);
      expect(s1.tripped).toBe(false);
      expect(s1.usage.tokens).toBe(300);
      expect(s1.usage.costUsd).toBeCloseTo(0.05, 6);

      // Replaying exact same idempotencyKey with matching settlement identity is a no-op
      const replay = settleRunBudgetEvent(db, {
        runId: 'run_b1',
        idempotencyKey: 'worker_job:wjob_1:1:inv_a',
        source: 'worker_job',
        reservationId: b1.allowed ? b1.reservationId : null,
        workerJobId: 'wjob_1',
        workerAttempt: 1,
        invocationId: 'inv_a',
        attemptUnits: 1,
        usage: { inputTokens: 200, outputTokens: 100, costUsd: 0.05 },
      });
      expect(replay.recorded).toBe(false);
      expect(replay.usage.tokens).toBe(300);

      // Clear the earlier b2 trip so distinct invocationId `inv_b` can reserve & settle independently!
      db.prepare(`update workflow_instances set status = 'running', pause_reason = null, budget_trip_json = null, budget_stop_active = 0 where id = 'run_b1'`).run();
      const bInvB = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        kind: 'worker_job',
        workerJobId: 'wjob_1',
        workerAttempt: 1,
        invocationId: 'inv_b',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 200,
        maxCallCostUsd: 0.05,
        driver: 'codex',
        model: 'gpt-5',
      });
      expect(bInvB.allowed).toBe(true);
      const s2 = settleRunBudgetEvent(db, {
        runId: 'run_b1',
        idempotencyKey: 'worker_job:wjob_1:1:inv_b',
        source: 'worker_job',
        reservationId: bInvB.allowed ? bInvB.reservationId : null,
        workerJobId: 'wjob_1',
        workerAttempt: 1,
        invocationId: 'inv_b',
        attemptUnits: 1,
        usage: { inputTokens: 150, outputTokens: 50, costUsd: 0.03 },
      });
      expect(s2.recorded).toBe(true);
      expect(s2.usage.tokens).toBe(500);

      // 4. Unknown pricing fail-closed under maxCostUsd even at 0 tokens (with bound worker reservation)!
      setRunBudgetLimits(db, 'run_b1', { maxTokens: 1000 });
      db.prepare(`update workflow_instances set status = 'running', pause_reason = null, budget_trip_json = null, budget_stop_active = 0 where id = 'run_b1'`).run();
      const bUnknownZero = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        reservationId: 'wres:wjob_1:a1:inv_unknown_zero',
        kind: 'worker_job',
        workerJobId: 'wjob_1',
        workerAttempt: 1,
        invocationId: 'inv_unknown_zero',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 100,
        maxCallCostUsd: 0.01,
        driver: 'unknown-driver',
        model: 'unknown-model-xyz',
      });
      expect(bUnknownZero.allowed, JSON.stringify(bUnknownZero)).toBe(true);
      setRunBudgetLimits(db, 'run_b1', { maxTokens: 1000, maxCostUsd: 1.0 });
      // Reset back to running to verify `settleRunBudgetEvent` itself trips on 0-token unknown pricing
      db.prepare(`update workflow_instances set status = 'running', pause_reason = null, budget_trip_json = null, budget_stop_active = 0 where id = 'run_b1'`).run();
      const sUnknownZero = settleRunBudgetEvent(db, {
        runId: 'run_b1',
        idempotencyKey: 'worker_job:wjob_1:1:inv_unknown_zero',
        source: 'worker_job',
        reservationId: bUnknownZero.allowed ? bUnknownZero.reservationId : null,
        workerJobId: 'wjob_1',
        workerAttempt: 1,
        invocationId: 'inv_unknown_zero',
        attemptUnits: 1,
        usage: { inputTokens: 0, outputTokens: 0, driver: 'unknown-driver', model: 'unknown-model-xyz' },
      });
      expect(sUnknownZero.tripped).toBe(true);
      expect(sUnknownZero.trip?.reason).toBe('PRICING_OR_USAGE_UNKNOWN');
      expect(sUnknownZero.usage.unknownCostCount).toBe(1);

      // 4b. Operator updates limits to acknowledge the prior trip before resuming.
      //     Fresh event for attempt 1 carrying attempt 2's reservationId MUST THROW BUDGET_RESERVATION_MISMATCH
      //     (neither recording the mismatched event nor deleting attempt 2's reservation!)
      setRunBudgetLimits(db, 'run_b1', { maxTokens: 5000, maxCostUsd: 5.0 });
      db.prepare(`update workflow_instances set status = 'running', pause_reason = null, budget_trip_json = null, budget_stop_active = 0 where id = 'run_b1'`).run();
      const activeRes = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        reservationId: 'wres:wjob_1:a2:inv1',
        kind: 'worker_job',
        workerJobId: 'wjob_1',
        workerAttempt: 2,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 100,
        maxCallCostUsd: 0.01,
        driver: 'mock',
        model: 'mock-default',
      });
      expect(activeRes.allowed).toBe(true);
      expect(() =>
        settleRunBudgetEvent(db, {
          runId: 'run_b1',
          idempotencyKey: 'worker_job:wjob_1:1:inv_fresh_wrong_res',
          source: 'worker_job',
          reservationId: 'wres:wjob_1:a2:inv1',
          workerJobId: 'wjob_1',
          workerAttempt: 1,
          invocationId: 'inv_fresh_wrong_res',
          attemptUnits: 1,
          usage: { inputTokens: 10, outputTokens: 10, costUsd: 0.01 },
        }),
      ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
      // Newer attempt's active fanout reservation MUST STILL be intact!
      expect(getRunBudgetSnapshot(db, 'run_b1')!.usage.activeFanout).toBe(1);
      // Nonexistent run carrying another run's reservationId MUST NOT delete it either!
      settleRunBudgetEvent(db, {
        runId: 'run_does_not_exist',
        idempotencyKey: 'worker_job:wjob_1:2:inv1',
        source: 'worker_job',
        reservationId: 'wres:wjob_1:a2:inv1',
        workerJobId: 'wjob_1',
        workerAttempt: 2,
        invocationId: 'inv1',
        attemptUnits: 1,
      });
      expect(getRunBudgetSnapshot(db, 'run_b1')!.usage.activeFanout).toBe(1);
      // Direct unproved deletion of a worker reservation MUST be rejected (R4-14B)!
      expect(() => releaseRunBudgetReservation(db, 'wres:wjob_1:a2:inv1')).toThrow(
        /BUDGET_RESERVATION_MISMATCH/u,
      );
      releaseWorkerBudgetReservationChecked(db, {
        idempotencyKey: 'rel_wjob1_a2',
        runId: 'run_b1',
        reservationId: 'wres:wjob_1:a2:inv1',
        workerJobId: 'wjob_1',
        workerAttempt: 2,
        invocationId: 'inv1',
      });

      // 4b2. Exact replay on SAME idempotencyKey MUST NOT false-trip, while conflicting facts MUST throw!
      const bDedup = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        reservationId: 'wres:wjob_dedup:a1:inv1',
        kind: 'worker_job',
        workerJobId: 'wjob_dedup',
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 100,
        maxCallCostUsd: 0.05,
        driver: 'codex',
        model: 'gpt-5',
      });
      expect(bDedup.allowed).toBe(true);
      const sNorm = settleRunBudgetEvent(db, {
        runId: 'run_b1',
        idempotencyKey: 'worker_job:wjob_dedup:1:inv1',
        source: 'worker_job',
        reservationId: 'wres:wjob_dedup:a1:inv1',
        workerJobId: 'wjob_dedup',
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        usage: { inputTokens: 20, outputTokens: 10, costUsd: 0.01 },
      });
      expect(sNorm.recorded).toBe(true);
      expect(sNorm.tripped).toBe(false);
      const sExactReplay = settleRunBudgetEvent(db, {
        runId: 'run_b1',
        idempotencyKey: 'worker_job:wjob_dedup:1:inv1',
        source: 'worker_job',
        reservationId: 'wres:wjob_dedup:a1:inv1',
        workerJobId: 'wjob_dedup',
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        usage: { inputTokens: 20, outputTokens: 10, costUsd: 0.01 },
      });
      expect(sExactReplay.recorded).toBe(false);
      expect(sExactReplay.tripped).toBe(false);
      expect(() =>
        settleRunBudgetEvent(db, {
          runId: 'run_b1',
          idempotencyKey: 'worker_job:wjob_dedup:1:inv1',
          source: 'worker_job',
          reservationId: 'wres:wjob_dedup:a1:inv1',
          workerJobId: 'wjob_dedup',
          workerAttempt: 1,
          invocationId: 'inv1',
          attemptUnits: 1,
          usage: { inputTokens: 350, outputTokens: 10, costUsd: 0.09, driver: 'codex', model: 'gpt-5' },
        }),
      ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);

      // 4c. Cost-only usage WITHOUT token counts MUST fail closed (unknownCostCount increments)!
      const bCostOnly = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        reservationId: 'wres:wjob_1:a1:inv_cost_only',
        kind: 'worker_job',
        workerJobId: 'wjob_1',
        workerAttempt: 1,
        invocationId: 'inv_cost_only',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 100,
        maxCallCostUsd: 0.1,
        driver: 'codex',
        model: 'gpt-5',
      });
      expect(bCostOnly.allowed).toBe(true);
      const costOnlyNoTokens = settleRunBudgetEvent(db, {
        runId: 'run_b1',
        idempotencyKey: 'worker_job:wjob_1:1:inv_cost_only',
        source: 'worker_job',
        reservationId: 'wres:wjob_1:a1:inv_cost_only',
        workerJobId: 'wjob_1',
        workerAttempt: 1,
        invocationId: 'inv_cost_only',
        attemptUnits: 1,
        usage: { costUsd: 0.05 },
      });
      expect(costOnlyNoTokens.tripped).toBe(true);
      expect(costOnlyNoTokens.usage.unknownCostCount).toBeGreaterThanOrEqual(2);
      // Verify standard hash-chained audit_events row was actually persisted on budget trip!
      const auditCount = (
        db.prepare(`select count(*) as cnt from audit_events where run_id = 'run_b1' and type = 'budget.tripped'`).get() as {
          cnt: number;
        }
      ).cnt;
      expect(auditCount).toBeGreaterThanOrEqual(1);
      // Cannot resume from unknown consumption trip without EXPLICIT per-dimension operator acknowledgment!
      expect(canResumeBudgetPausedRun(db, 'run_b1').ok).toBe(false);
      // Plain budget update without explicit acknowledgeUnknownTokens/Cost MUST NOT silently acknowledge!
      const snapBeforeAck1 = setRunBudgetLimits(db, 'run_b1', { maxTokens: 10000, maxCostUsd: 10.0 });
      expect(canResumeBudgetPausedRun(db, 'run_b1').ok).toBe(false);
      // Explicit per-dimension acknowledgment requires expectedBudgetFactVersion and unblocks resume!
      setRunBudgetLimits(
        db,
        'run_b1',
        { maxTokens: 10000, maxCostUsd: 10.0 },
        {
          acknowledgeUnknownTokens: true,
          acknowledgeUnknownCost: true,
          expectedBudgetFactVersion: snapBeforeAck1.budgetFactVersion,
        },
      );
      expect(canResumeBudgetPausedRun(db, 'run_b1').ok).toBe(true);

      // 5. Missing usage fail-closed under maxTokens!
      setRunBudgetLimits(db, 'run_b1', { maxTokens: 5000 });
      db.prepare(`update workflow_instances set status = 'running', pause_reason = null, budget_trip_json = null, budget_stop_active = 0 where id = 'run_b1'`).run();
      const bMissingUsage = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        reservationId: 'wres:wjob_2:a1:inv_no_usage',
        kind: 'worker_job',
        workerJobId: 'wjob_2',
        workerAttempt: 1,
        invocationId: 'inv_no_usage',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 100,
      });
      expect(bMissingUsage.allowed).toBe(true);
      const sMissingUsage = settleRunBudgetEvent(db, {
        runId: 'run_b1',
        idempotencyKey: 'worker_job:wjob_2:1:inv_no_usage',
        source: 'worker_job',
        reservationId: 'wres:wjob_2:a1:inv_no_usage',
        workerJobId: 'wjob_2',
        workerAttempt: 1,
        invocationId: 'inv_no_usage',
        attemptUnits: 1,
        usage: null,
      });
      expect(sMissingUsage.tripped).toBe(true);
      expect(sMissingUsage.trip?.reason).toBe('USAGE_UNKNOWN');

      // 6. Remote interrupt conservative settlement trips budget_exceeded and clears fanout reservation!
      db.prepare(`update workflow_instances set status = 'running', pause_reason = null, budget_trip_json = null, budget_stop_active = 0 where id = 'run_b1'`).run();
      const bRemote = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        reservationId: 'wres:wjob_9:a1',
        kind: 'worker_job',
        workerJobId: 'wjob_9',
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 100,
      });
      expect(bRemote.allowed).toBe(true);
      const sInterrupt = settleRunBudgetEvent(db, {
        runId: 'run_b1',
        idempotencyKey: 'worker_job:wjob_9:1:inv1',
        source: 'worker_job',
        reservationId: 'wres:wjob_9:a1',
        workerJobId: 'wjob_9',
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        usage: null,
        unknownConsumptionReason: 'REMOTE_USAGE_UNKNOWN_AFTER_INTERRUPT',
      });
      expect(sInterrupt.tripped).toBe(true);
      expect(sInterrupt.trip?.reason).toBe('REMOTE_USAGE_UNKNOWN_AFTER_INTERRUPT');
      expect(sInterrupt.usage.activeFanout).toBe(0);

      // 7. Dynamic mid-run budget tightening sees active unbudgeted in-flight calls AND
      //    legacy updateWorkflowInstanceStatusIfActive NEVER overwrites budget_exceeded!
      const { dbPath: dbPathDyn } = createProjectDb();
      const dbDyn = openTekonDatabase({ filename: dbPathDyn });
      try {
        // Reserve while budget is still null
        const inFlight = reserveRunBudgetSlot(dbDyn, {
          runId: 'run_b1',
          kind: 'local_invocation',
          attemptUnits: 1,
          fanoutSlots: 1,
        });
        expect(inFlight.allowed).toBe(true);
        expect(inFlight.allowed && inFlight.reservationId).toBeTruthy();

        // Dynamically add maxParallelFanout = 1 mid-run -> 2nd concurrent call MUST be rejected!
        setRunBudgetLimits(dbDyn, 'run_b1', { maxParallelFanout: 1 });
        const second = reserveRunBudgetSlot(dbDyn, {
          runId: 'run_b1',
          kind: 'local_invocation',
          attemptUnits: 1,
          fanoutSlots: 1,
        });
        expect(second.allowed).toBe(false);

        // Legacy repository active status write AND CAS resume MUST NOT overwrite budget_exceeded!
        const repos = createRepositories(dbDyn, createWriteQueue({ isClosed: () => dbDyn.isClosed() }));
        await repos.updateWorkflowInstanceStatusIfActive('run_b1', 'interrupted');
        const casResumeBlocked = await repos.casWorkflowInstanceStatus('run_b1', 'paused', 'running');
        expect(casResumeBlocked.changed).toBe(false);
        const wfAfter = dbDyn
          .prepare('select status, pause_reason from workflow_instances where id = ?')
          .get('run_b1') as { status: string; pause_reason: string | null };
        expect(wfAfter.status).toBe('paused');
        expect(wfAfter.pause_reason).toBe('budget_exceeded');

        // Explicit cancel via CAS IS still allowed from budget_exceeded!
        const casCancelAllowed = await repos.casWorkflowInstanceStatus('run_b1', 'paused', 'cancelled');
        expect(casCancelAllowed.changed).toBe(true);

        // Corrupted OR whitespace-only budget_json throws RUN_BUDGET_CORRUPTED (never silently unlimited!)
        dbDyn.prepare(`update workflow_instances set budget_json = '{bad-json' where id = 'run_b1'`).run();
        expect(() => getRunBudgetSnapshot(dbDyn, 'run_b1')).toThrow(/RUN_BUDGET_CORRUPTED/u);
        dbDyn.prepare(`update workflow_instances set budget_json = '   ' where id = 'run_b1'`).run();
        expect(() => getRunBudgetSnapshot(dbDyn, 'run_b1')).toThrow(/RUN_BUDGET_CORRUPTED/u);
      } finally {
        dbDyn.close();
      }
    } finally {
      db.close();
    }
  });

  it('enforces strict mock/mock-default exemption, reservation pricing binding, cross-run reservation mismatch, single-CAS dynamic budget trip, and AGY fallback pre-check', async () => {
    const { dbPath, dir } = createProjectDb();
    const db = openTekonDatabase({ filename: dbPath });
    try {
      const now = new Date().toISOString();
      // Add a second valid Run B for cross-run reservation isolation tests
      db.prepare(`insert into demands (id, title, body, created_at) values ('dem_b2', 'b2', 'b2', ?)`).run(now);
      db.prepare(
        `insert into workflow_instances (id, project_id, demand_id, status, kind, created_at, updated_at)
         values ('run_b2', 'prj_b1', 'dem_b2', 'running', 'workflow', ?, ?)`,
      ).run(now, now);

      // 1. Strict mock exemption: driver='mock' with empty or unknown model MUST be rejected under maxCostUsd!
      setRunBudgetLimits(db, 'run_b1', { maxCostUsd: 1.0 });
      const mockEmpty = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        kind: 'local_invocation',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 100,
        maxCallCostUsd: 0.001,
        driver: 'mock',
        model: '',
      });
      expect(mockEmpty.allowed).toBe(false);
      expect(!mockEmpty.allowed && mockEmpty.trip.reason).toBe('PRICING_OR_USAGE_UNKNOWN');

      // Reset trip and verify unknown model on mock driver is also rejected
      db.prepare(`update workflow_instances set status = 'running', pause_reason = null, budget_trip_json = null, budget_stop_active = 0 where id = 'run_b1'`).run();
      const mockUnknown = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        kind: 'local_invocation',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 100,
        maxCallCostUsd: 0.001,
        driver: 'mock',
        model: 'custom-unpriced-model',
      });
      expect(mockUnknown.allowed).toBe(false);

      // Paid reservation (codex/gpt-5) MUST NOT allow settlement spoofing driver='mock' / model='mock-default'!
      db.prepare(`update workflow_instances set status = 'running', pause_reason = null, budget_trip_json = null, budget_stop_active = 0 where id = 'run_b1'`).run();
      const paidRes = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        reservationId: 'res_paid_1',
        kind: 'local_invocation',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 100,
        driver: 'codex',
        model: 'gpt-5',
      });
      expect(paidRes.allowed).toBe(true);
      expect(() =>
        settleRunBudgetEvent(db, {
          runId: 'run_b1',
          idempotencyKey: 'spoof_mock_settle',
          source: 'local_invocation',
          reservationId: 'res_paid_1',
          attemptUnits: 1,
          usage: { inputTokens: 60, outputTokens: 40, driver: 'mock', model: 'mock-default' },
        }),
      ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
      // Cleanly settle with real pricing identity
      const legitPaid = settleRunBudgetEvent(db, {
        runId: 'run_b1',
        idempotencyKey: 'spoof_mock_settle',
        source: 'local_invocation',
        reservationId: 'res_paid_1',
        attemptUnits: 1,
        usage: { inputTokens: 60, outputTokens: 40, driver: 'codex', model: 'gpt-5' },
      });
      expect(legitPaid.recorded).toBe(true);
      expect(legitPaid.usage.costUsd).toBeGreaterThan(0);

      // 2. Historical missing-model usage BEFORE maxCostUsd is configured MUST still record unknownCostCount=1
      //    so dynamically enabling maxCostUsd mid-run immediately trips!
      const sHist = settleRunBudgetEvent(db, {
        runId: 'run_b2',
        idempotencyKey: 'hist_missing_model',
        source: 'local_invocation',
        attemptUnits: 1,
        usage: { inputTokens: 1200, outputTokens: 900, driver: 'codex', model: null },
      });
      expect(sHist.recorded).toBe(true);
      expect(sHist.usage.unknownCostCount).toBe(1);

      // 3. Cross-run missing reservationId MUST THROW BUDGET_RESERVATION_MISMATCH BEFORE consuming idempotencyKey!
      const rA = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        reservationId: 'res_run_a_only',
        kind: 'local_invocation',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: 50,
        maxCallCostUsd: 0.001,
        driver: 'mock',
        model: 'mock-default',
      });
      const rB = reserveRunBudgetSlot(db, {
        runId: 'run_b2',
        reservationId: 'res_run_b_only',
        kind: 'local_invocation',
        attemptUnits: 1,
        fanoutSlots: 1,
        driver: 'mock',
        model: 'mock-default',
      });
      expect(rA.allowed && rB.allowed).toBe(true);
      expect(() =>
        settleRunBudgetEvent(db, {
          runId: 'run_b2',
          idempotencyKey: 'cross_run_idemp_1',
          source: 'local_invocation',
          reservationId: 'res_run_a_only',
          attemptUnits: 1,
          usage: { inputTokens: 10, outputTokens: 10, driver: 'mock', model: 'mock-default' },
        }),
      ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
      // Retrying Run B with its OWN valid reservationId and SAME idempotencyKey MUST succeed cleanly!
      const okB = settleRunBudgetEvent(db, {
        runId: 'run_b2',
        idempotencyKey: 'cross_run_idemp_1',
        source: 'local_invocation',
        reservationId: 'res_run_b_only',
        attemptUnits: 1,
        usage: { inputTokens: 10, outputTokens: 10, driver: 'mock', model: 'mock-default' },
      });
      expect(okB.recorded).toBe(true);
      expect(okB.usage.activeFanout).toBe(0);
      releaseRunBudgetReservation(db, 'res_run_a_only');

      // 4. Single-CAS dynamic budget update with active unbounded reservation succeeds (NO self-CHECKPOINT_STALE!)
      const { dbPath: dbPathCas } = createProjectDb();
      const dbCas = openTekonDatabase({ filename: dbPathCas });
      try {
        reserveRunBudgetSlot(dbCas, {
          runId: 'run_b1',
          reservationId: 'res_unbounded_cas',
          kind: 'local_invocation',
          attemptUnits: 1,
          fanoutSlots: 1,
        });
        const snapAfter = setRunBudgetLimits(
          dbCas,
          'run_b1',
          { maxTokens: 10 },
          { expectedDecisionVersion: 0, bumpDecisionVersion: true },
        );
        expect(snapAfter.limits?.maxTokens).toBe(10);
        expect(snapAfter.trip?.reason).toBe('UNBOUNDED_CALL_FOR_HARD_BUDGET');
        const rowCas = dbCas
          .prepare('select status, pause_reason, decision_version from workflow_instances where id = ?')
          .get('run_b1') as { status: string; pause_reason: string | null; decision_version: number };
        expect(rowCas.status).toBe('paused');
        expect(rowCas.pause_reason).toBe('budget_exceeded');
        expect(rowCas.decision_version).toBe(1);

        // Terminal run MUST NOT write bogus budget.tripped audit when UPDATE changes === 0!
        dbCas.prepare(`update workflow_instances set status = 'passed', pause_reason = null, budget_trip_json = null where id = 'run_b1'`).run();
        const auditsBefore = (
          dbCas.prepare(`select count(*) as cnt from audit_events where run_id = 'run_b1' and type = 'budget.tripped'`).get() as { cnt: number }
        ).cnt;
        const termAttempt = reserveRunBudgetSlot(dbCas, {
          runId: 'run_b1',
          kind: 'local_invocation',
          attemptUnits: 1,
          fanoutSlots: 1,
          maxCallTokens: 1000,
        });
        expect(termAttempt.allowed).toBe(false);
        const auditsAfter = (
          dbCas.prepare(`select count(*) as cnt from audit_events where run_id = 'run_b1' and type = 'budget.tripped'`).get() as { cnt: number }
        ).cnt;
        expect(auditsAfter).toBe(auditsBefore);
      } finally {
        dbCas.close();
      }

      // 5. AGY adapter session-not-found fallback invokes onBeforeFallbackInvocation BEFORE 2nd real call (enforcing maxAttempts=1!)
      let agyCalls = 0;
      const outDir = join(dir, 'agy-out');
      mkdirSync(outDir, { recursive: true });
      const agyAdapter = createAgyAdapter(
        {
          provider: 'agy',
          command: 'agy',
          permissionProfile: {
            sandbox: 'workspace-write',
            approval: 'on-failure',
            network: 'disabled',
            filesystemScope: [dir],
          },
        } as never,
        {
          run: async () => {
            agyCalls += 1;
            const stderrPath = join(outDir, `stderr-${agyCalls}.log`);
            const stdoutPath = join(outDir, `stdout-${agyCalls}.log`);
            const { writeFileSync } = await import('node:fs');
            writeFileSync(stderrPath, 'Error: conversation not found for thread_stale\n', 'utf8');
            writeFileSync(stdoutPath, '', 'utf8');
            return {
              status: 'executed' as const,
              exitCode: 1,
              timedOut: false,
              stdoutPath,
              stderrPath,
              durationMs: 5,
            };
          },
        } as never,
      );
      await expect(
        agyAdapter.runAgent({
          prompt: 'hello',
          resumeThreadId: 'thread_stale',
          fallbackPrompt: 'full prompt',
          outputDir: outDir,
          worktreeLease: {
            runId: 'run_b1',
            nodeId: 'n1',
            worktreePath: dir,
            branchName: 'main',
            createdAt: now,
          } as never,
          runContext: { runId: 'run_b1', nodeId: 'n1', role: 'coder', repoPath: dir, dataDir: join(dir, '.tekon') },
          commandPolicy: {} as never,
          onBeforeFallbackInvocation: async () => {
            throw new Error('RUN_BUDGET_EXCEEDED: maxAttempts=1');
          },
        }),
      ).rejects.toThrow(/RUN_BUDGET_EXCEEDED/u);
      // Strictly 1 gateway call executed — 2nd call was blocked BEFORE spawning!
      expect(agyCalls).toBe(1);
    } finally {
      db.close();
    }
  });

  it('persists budgetJson on direct engine.buildPreparedRun, enforces bidirectional mock/paid identity, tracks Claude full input tokens, blocks historical unknown cost across prior maxAttempts trip, and never reports tripped=true on cancelled runs', async () => {
    const { dbPath, dir } = createProjectDb();
    const db = openTekonDatabase({ filename: dbPath });
    try {
      // 1. Direct engine.buildPreparedRun emits budgetJson matching canonical plan budget
      const repos = createRepositories(db);
      const engine = createWorkflowEngine({
        repoPath: dir,
        dataDir: '.tekon',
        repositories: repos,
        adapter: createMockAgentAdapter(),
        agentProvider: 'mock',
        agentConfigSummary: { provider: 'mock' },
      });
      const prepared = await engine.buildPreparedRun({
        demandText: 'engine budget test',
        template: 'quick-fix',
        budget: { maxAttempts: 1 },
      });
      expect(prepared.budgetJson).toBeDefined();
      expect(JSON.parse(prepared.budgetJson!)).toEqual({ maxAttempts: 1 });

      // 2. Built-in adapters expose authoritative `providerName`
      expect(createMockAgentAdapter().providerName).toBe('mock');
      const perm = { sandbox: 'workspace-write', approval: 'on-failure', network: 'disabled', filesystemScope: [dir] };
      expect(createAgyAdapter({ provider: 'agy', command: 'agy', permissionProfile: perm } as never).providerName).toBe('agy');
      expect(createCodexAdapter({ provider: 'codex', command: 'codex', permissionProfile: perm } as never).providerName).toBe('codex');
      expect(createClaudeCodeAdapter({ provider: 'claude-code', command: 'claude', permissionProfile: perm } as never).providerName).toBe('claude-code');
      expect(createAcpAdapter({ provider: 'acp', command: 'agy', permissionProfile: perm } as never).providerName).toBe('acp');

      // 3. Bidirectional reservation pricing identity: mock -> paid MUST throw BUDGET_RESERVATION_MISMATCH!
      setRunBudgetLimits(db, 'run_b1', { maxAttempts: 5, maxCostUsd: 1.0 });
      const mockRes = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        kind: 'node',
        nodeId: 'n_bidir',
        attemptUnits: 1,
        fanoutSlots: 1,
        driver: 'mock',
        model: 'mock-default',
        maxCallTokens: 100,
        maxCallCostUsd: 0.0001,
      });
      expect(mockRes.allowed).toBe(true);
      expect(() =>
        settleRunBudgetEvent(db, {
          runId: 'run_b1',
          idempotencyKey: 'bidir_mock_to_paid',
          source: 'node',
          reservationId: mockRes.allowed ? mockRes.reservationId : null,
          attemptUnits: 1,
          usage: { inputTokens: 60, outputTokens: 40, driver: 'codex', model: 'gpt-5' },
        }),
      ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
      if (mockRes.allowed) releaseRunBudgetReservation(db, mockRes.reservationId);

      // 4. Claude full input token accounting: base(10) + cached(30) + cacheWrite(40) + output(20) = 100 tokens!
      const claudeRes = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        kind: 'node',
        nodeId: 'n_claude',
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallCostUsd: 0.1,
        driver: 'claude-code',
        model: 'claude-sonnet-4-5',
      });
      expect(claudeRes.allowed).toBe(true);
      settleRunBudgetEvent(db, {
        runId: 'run_b1',
        idempotencyKey: 'claude_full_tokens',
        source: 'node',
        reservationId: claudeRes.allowed ? claudeRes.reservationId : null,
        attemptUnits: 1,
        usage: {
          inputTokens: 10,
          cachedTokens: 30,
          cacheWriteTokens: 40,
          outputTokens: 20,
          costUsd: 0.01,
          driver: 'claude-code',
          model: 'claude-sonnet-4-5',
        },
      });
      expect(getRunBudgetSnapshot(db, 'run_b1')?.usage.tokens).toBe(100);

      // 5. Historical unknown cost NOT masked by prior maxAttempts trip when maxCostUsd is added later!
      const { dbPath: dbPathHist } = createProjectDb();
      const dbHist = openTekonDatabase({ filename: dbPathHist });
      try {
        // Record 1 historical unknown-cost attempt while NO cost limit exists yet
        setRunBudgetLimits(dbHist, 'run_b1', { maxAttempts: 1 });
        const r1 = reserveRunBudgetSlot(dbHist, {
          runId: 'run_b1',
          kind: 'node',
          nodeId: 'n1',
          attemptUnits: 1,
          fanoutSlots: 1,
          driver: 'codex',
          model: 'unknown-model',
        });
        expect(r1.allowed).toBe(true);
        settleRunBudgetEvent(dbHist, {
          runId: 'run_b1',
          idempotencyKey: 'hist_unknown_1',
          source: 'node',
          reservationId: r1.allowed ? r1.reservationId : null,
          attemptUnits: 1,
          usage: null,
        });
        // Trip maxAttempts
        const r2 = reserveRunBudgetSlot(dbHist, {
          runId: 'run_b1',
          kind: 'node',
          nodeId: 'n2',
          attemptUnits: 1,
          fanoutSlots: 1,
          driver: 'codex',
          model: 'gpt-5',
        });
        expect(r2.allowed).toBe(false);
        // Now raise maxAttempts to 5 AND add maxCostUsd: 1.0 -> MUST NOT allow resume because unknownCostCount=1 is unacknowledged!
        setRunBudgetLimits(dbHist, 'run_b1', { maxAttempts: 5, maxCostUsd: 1.0 });
        const resumeCheck = canResumeBudgetPausedRun(dbHist, 'run_b1');
        expect(resumeCheck.ok).toBe(false);
      } finally {
        dbHist.close();
      }

      // 6. Cancelled run settling missing usage MUST remain cancelled AND return tripped: false!
      db.prepare(`update workflow_instances set status = 'cancelled', pause_reason = null where id = 'run_b1'`).run();
      const cancelSettle = settleRunBudgetEvent(db, {
        runId: 'run_b1',
        idempotencyKey: 'cancelled_run_settle',
        source: 'node',
        attemptUnits: 1,
        usage: null,
      });
      expect(cancelSettle.tripped).toBe(false);
      const wfRow = db.prepare(`select status from workflow_instances where id = 'run_b1'`).get() as { status: string };
      expect(wfRow.status).toBe('cancelled');

      // 7. Constructor-level `createWorkflowEngine({ ..., budget })` persists budgetJson & canonical plan budget!
      const engineCtor = createWorkflowEngine({
        repoPath: dir,
        dataDir: '.tekon',
        repositories: repos,
        adapter: createMockAgentAdapter(),
        agentProvider: 'mock',
        agentConfigSummary: { provider: 'mock' },
        budget: { maxAttempts: 2 },
      });
      const preparedCtor = await engineCtor.buildPreparedRun({
        demandText: 'constructor budget test',
        template: 'quick-fix',
      });
      expect(preparedCtor.budgetJson).toBeDefined();
      expect(JSON.parse(preparedCtor.budgetJson!)).toEqual({ maxAttempts: 2 });

      // 8. Cross-dimension unknown isolation: known tokens + unknown model pricing does NOT trip maxTokens,
      //    and subsequently enabling maxCostUsd MUST trip PRICING_OR_USAGE_UNKNOWN and block resume!
      const { dbPath: dbPathCross } = createProjectDb();
      const dbCross = openTekonDatabase({ filename: dbPathCross });
      try {
        settleRunBudgetEvent(dbCross, {
          runId: 'run_b1',
          idempotencyKey: 'known_tokens_unpriced_model',
          source: 'local_invocation',
          attemptUnits: 1,
          usage: { inputTokens: 20, outputTokens: 10, driver: 'codex', model: 'unpriced-custom-v9' },
        });
        const snapMid = getRunBudgetSnapshot(dbCross, 'run_b1')!;
        expect(snapMid.usage.unknownTokensCount).toBe(0);
        expect(snapMid.usage.unknownCostCount).toBe(1);
        // Setting maxTokens: 1000 succeeds cleanly (tokens ARE known!)
        const snapTok = setRunBudgetLimits(dbCross, 'run_b1', { maxTokens: 1000 });
        expect(snapTok.trip).toBeNull();
        // Now adding maxCostUsd: 1.0 MUST trip PRICING_OR_USAGE_UNKNOWN and block resume!
        const snapCost = setRunBudgetLimits(dbCross, 'run_b1', { maxTokens: 1000, maxCostUsd: 1.0 });
        expect(snapCost.trip?.dimension).toBe('maxCostUsd');
        expect(snapCost.trip?.reason).toBe('PRICING_OR_USAGE_UNKNOWN');
        expect(canResumeBudgetPausedRun(dbCross, 'run_b1').ok).toBe(false);
      } finally {
        dbCross.close();
      }
    } finally {
      db.close();
    }
  });

  it('enforces input-over-constructor budget precedence, invalid budget rejection, reverse cross-dimension isolation, checked release proofs, newlyTripped dedup, and real two-process concurrency barrier', async () => {
    const { dbPath, dir } = createProjectDb();
    const db = openTekonDatabase({ filename: dbPath });
    try {
      const repos = createRepositories(db, createWriteQueue());

      // 1. Dual-source budget precedence (`input.budget` wins over constructor default) & strict invalid rejection!
      const engineDual = createWorkflowEngine({
        repoPath: dir,
        dataDir: '.tekon',
        repositories: repos,
        adapter: createMockAgentAdapter(),
        agentProvider: 'mock',
        agentConfigSummary: { provider: 'mock' },
        budget: { maxAttempts: 2 },
      });
      const preparedOverride = await engineDual.buildPreparedRun({
        demandText: 'input budget overrides constructor',
        template: 'quick-fix',
        budget: { maxAttempts: 1 },
      });
      expect(JSON.parse(preparedOverride.budgetJson!)).toEqual({ maxAttempts: 1 });
      const snapParsed =
        typeof preparedOverride.planSnapshot === 'string'
          ? (JSON.parse(preparedOverride.planSnapshot) as { budget?: unknown })
          : (preparedOverride.planSnapshot as { budget?: unknown });
      expect(snapParsed.budget).toEqual({ maxAttempts: 1 });

      // Invalid negative input budget MUST be rejected BEFORE plan creation!
      expect(() =>
        engineDual.buildPreparedRun({
          demandText: 'negative input budget',
          template: 'quick-fix',
          budget: { maxAttempts: -1 },
        }),
      ).toThrow(/INVALID_BUDGET_LIMITS/u);

      // Invalid negative constructor budget MUST also be rejected BEFORE plan creation!
      const engineBadCtor = createWorkflowEngine({
        repoPath: dir,
        dataDir: '.tekon',
        repositories: repos,
        adapter: createMockAgentAdapter(),
        agentProvider: 'mock',
        agentConfigSummary: { provider: 'mock' },
        budget: { maxAttempts: -1 },
      });
      expect(() =>
        engineBadCtor.buildPreparedRun({
          demandText: 'negative ctor budget',
          template: 'quick-fix',
        }),
      ).toThrow(/INVALID_BUDGET_LIMITS/u);

      // 2. Reverse cross-dimension unknown isolation: unknown tokens + cost -> enable maxCostUsd first ->
      //    switching to previously unconfigured maxTokens MUST NOT acknowledge unknownTokensCount!
      const { dbPath: dbPathRev } = createProjectDb();
      const dbRev = openTekonDatabase({ filename: dbPathRev });
      try {
        settleRunBudgetEvent(dbRev, {
          runId: 'run_b1',
          idempotencyKey: 'unknown_both_evt',
          source: 'local_invocation',
          attemptUnits: 1,
          usage: null,
        });
        const snap1 = setRunBudgetLimits(dbRev, 'run_b1', { maxCostUsd: 1 });
        expect(snap1.trip?.dimension).toBe('maxCostUsd');
        const snap2 = setRunBudgetLimits(dbRev, 'run_b1', { maxTokens: 1000 });
        expect(snap2.trip?.dimension).toBe('maxTokens');
        expect(snap2.trip?.reason).toBe('USAGE_UNKNOWN');
        expect(canResumeBudgetPausedRun(dbRev, 'run_b1').ok).toBe(false);
        // Plain update without explicit acknowledgeUnknownTokens MUST NOT silently acknowledge!
        const snapBeforeAck = setRunBudgetLimits(dbRev, 'run_b1', { maxTokens: 2000 });
        expect(canResumeBudgetPausedRun(dbRev, 'run_b1').ok).toBe(false);
        // Explicitly acknowledging unknown tokens requires expectedBudgetFactVersion and enables resume!
        const snap3 = setRunBudgetLimits(
          dbRev,
          'run_b1',
          { maxTokens: 2000 },
          {
            acknowledgeUnknownTokens: true,
            expectedBudgetFactVersion: snapBeforeAck.budgetFactVersion,
          },
        );
        expect(snap3.trip).toBeTruthy();
        expect(canResumeBudgetPausedRun(dbRev, 'run_b1').ok).toBe(true);
      } finally {
        dbRev.close();
      }

      // 3. Checked reservation release (`releaseWorkerBudgetReservationChecked`):
      //    rejects omitted invocationId, rejects missing reservation without proof, proves replay via `run_budget_releases`!
      const rOk = reserveRunBudgetSlot(db, {
        runId: 'run_b1',
        reservationId: 'wres:wjob_chk:a1:inv1',
        kind: 'worker_job',
        workerJobId: 'wjob_chk',
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
      });
      expect(rOk.allowed).toBe(true);
      expect(() =>
        releaseWorkerBudgetReservationChecked(db, {
          idempotencyKey: 'rel_omit_inv',
          runId: 'run_b1',
          reservationId: 'wres:wjob_chk:a1:inv1',
          workerJobId: 'wjob_chk',
          workerAttempt: 1,
          invocationId: '',
        }),
      ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
      expect(() =>
        releaseWorkerBudgetReservationChecked(db, {
          idempotencyKey: 'rel_missing_res',
          runId: 'run_b1',
          reservationId: 'wres:nonexistent:a1:inv1',
          workerJobId: 'nonexistent',
          workerAttempt: 1,
          invocationId: 'inv1',
        }),
      ).toThrow(/BUDGET_RESERVATION_NOT_FOUND/u);
      const firstRel = releaseWorkerBudgetReservationChecked(db, {
        idempotencyKey: 'rel_exact_chk',
        runId: 'run_b1',
        reservationId: 'wres:wjob_chk:a1:inv1',
        workerJobId: 'wjob_chk',
        workerAttempt: 1,
        invocationId: 'inv1',
      });
      expect(firstRel).toEqual({ released: true, idempotentReplay: false });
      const replayRel = releaseWorkerBudgetReservationChecked(db, {
        idempotencyKey: 'rel_exact_chk',
        runId: 'run_b1',
        reservationId: 'wres:wjob_chk:a1:inv1',
        workerJobId: 'wjob_chk',
        workerAttempt: 1,
        invocationId: 'inv1',
      });
      expect(replayRel).toEqual({ released: false, idempotentReplay: true });
      expect(() =>
        releaseWorkerBudgetReservationChecked(db, {
          idempotencyKey: 'rel_exact_chk',
          runId: 'run_b1',
          reservationId: 'wres:wjob_chk:a1:inv1',
          workerJobId: 'wjob_other',
          workerAttempt: 1,
          invocationId: 'inv1',
        }),
      ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);

      // 4. `newlyTripped` deduplication on already-tripped run
      const { dbPath: dbPathTrip } = createProjectDb();
      const dbTrip = openTekonDatabase({ filename: dbPathTrip });
      try {
        setRunBudgetLimits(dbTrip, 'run_b1', { maxAttempts: 1 });
        const a1 = reserveRunBudgetSlot(dbTrip, { runId: 'run_b1', kind: 'local_invocation', attemptUnits: 1 });
        expect(a1.allowed).toBe(true);
        const a2 = reserveRunBudgetSlot(dbTrip, { runId: 'run_b1', kind: 'local_invocation', attemptUnits: 1 });
        expect(a2.allowed).toBe(false);
        if (!a2.allowed) expect(a2.newlyTripped).toBe(true);
        const a3 = reserveRunBudgetSlot(dbTrip, { runId: 'run_b1', kind: 'local_invocation', attemptUnits: 1 });
        expect(a3.allowed).toBe(false);
        if (!a3.allowed) expect(a3.newlyTripped).toBe(false);
      } finally {
        dbTrip.close();
      }

      // 5. Real two-process synchronized concurrency barrier against SQLite IMMEDIATE budget admission!
      const { dbPath: dbPathBarrier, dir: barrierDir } = createProjectDb();
      const dbBar = openTekonDatabase({ filename: dbPathBarrier });
      setRunBudgetLimits(dbBar, 'run_b1', { maxAttempts: 1 });
      dbBar.close();

      const coreDistUrl = new URL('../../dist/index.js', import.meta.url).href;
      const barrierFile = join(barrierDir, 'go.signal');
      const ready1 = join(barrierDir, 'ready1');
      const ready2 = join(barrierDir, 'ready2');
      const script = `
        import { existsSync, writeFileSync } from 'node:fs';
        import { openTekonDatabase, reserveRunBudgetSlot } from ${JSON.stringify(coreDistUrl)};
        const [dbPath, readyFile, goFile, resId] = process.argv.slice(1);
        const db = openTekonDatabase({ filename: dbPath });
        writeFileSync(readyFile, '1');
        while (!existsSync(goFile)) { /* spin barrier */ }
        const r = reserveRunBudgetSlot(db, {
          runId: 'run_b1',
          reservationId: resId,
          kind: 'local_invocation',
          attemptUnits: 1,
        });
        db.close();
        process.stdout.write(JSON.stringify({ allowed: r.allowed, newlyTripped: r.allowed ? false : r.newlyTripped }));
      `;
      const children1: Array<ReturnType<typeof spawn>> = [];
      let earlyErr1: Error | null = null;
      const runChild = (readyPath: string, resId: string) =>
        new Promise<{ allowed: boolean; newlyTripped: boolean }>((res, rej) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', script, dbPathBarrier, readyPath, barrierFile, resId], {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          children1.push(child);
          let out = '';
          let err = '';
          child.stdout.on('data', (c) => { out += String(c); });
          child.stderr.on('data', (c) => { err += String(c); });
          child.on('exit', (code) => {
            if (code !== 0) {
              const e = new Error(`child failed (${code}): ${err}`);
              earlyErr1 = e;
              rej(e);
            } else {
              res(JSON.parse(out));
            }
          });
        });
      const p1 = runChild(ready1, 'bres_proc_1');
      const p2 = runChild(ready2, 'bres_proc_2');
      const waitDeadline = Date.now() + 10_000;
      while (Date.now() < waitDeadline && !earlyErr1 && (!existsSync(ready1) || !existsSync(ready2))) {
        await new Promise((r) => setTimeout(r, 15));
      }
      if (earlyErr1 || !existsSync(ready1) || !existsSync(ready2)) {
        for (const c of children1) {
          try {
            c.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        await Promise.allSettled([p1, p2]);
        if (earlyErr1) throw earlyErr1;
        throw new Error(`BARRIER_TIMEOUT: maxAttempts two-process barrier timed out`);
      }
      writeFileSync(barrierFile, 'GO');
      const [c1, c2] = await Promise.all([p1, p2]);
      expect([c1.allowed, c2.allowed].filter(Boolean).length).toBe(1);
      expect([c1.newlyTripped, c2.newlyTripped].filter(Boolean).length).toBe(1);
      const dbBarCheck = openTekonDatabase({ filename: dbPathBarrier });
      try {
        expect(getRunBudgetSnapshot(dbBarCheck, 'run_b1')!.usage.reservedAttempts).toBe(1);
      } finally {
        dbBarCheck.close();
      }

      // 6. Worker settlement omitting reservationId MUST throw BUDGET_RESERVATION_MISMATCH
      //    and MUST NOT delete concurrent reservations sharing the same worker triplet!
      const { dbPath: dbPathStrict } = createProjectDb();
      const dbStrict = openTekonDatabase({ filename: dbPathStrict });
      try {
        reserveRunBudgetSlot(dbStrict, {
          runId: 'run_b1',
          reservationId: 'wreassign:j_strict:a2:req1',
          kind: 'worker_reassign',
          workerJobId: 'j_strict',
          workerAttempt: 2,
          invocationId: 'reassign',
          reassignmentUnits: 1,
        });
        reserveRunBudgetSlot(dbStrict, {
          runId: 'run_b1',
          reservationId: 'wreassign:j_strict:a2:req2',
          kind: 'worker_reassign',
          workerJobId: 'j_strict',
          workerAttempt: 2,
          invocationId: 'reassign',
          reassignmentUnits: 1,
        });
        expect(() =>
          settleRunBudgetEvent(dbStrict, {
            runId: 'run_b1',
            idempotencyKey: 'worker_reassign:j_strict:2',
            source: 'worker_reassign',
            workerJobId: 'j_strict',
            workerAttempt: 2,
            invocationId: 'reassign',
            reassignmentUnits: 1,
          }),
        ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
        expect(getRunBudgetSnapshot(dbStrict, 'run_b1')!.usage.reservedReassignments).toBe(2);

        // Legacy `identity_json = null` row with cost_usd = 9 MUST reject replay omitting costUsd!
        dbStrict
          .prepare(
            `insert into run_budget_events (
               idempotency_key, run_id, source, attempt_units, reassignment_units,
               tokens, cost_usd, cost_known, tokens_known, identity_json, created_at
             ) values ('legacy_cost_9', 'run_b1', 'local_invocation', 1, 0, 70, 9.0, 1, 1, null, ?)`,
          )
          .run(new Date().toISOString());
        expect(() =>
          settleRunBudgetEvent(dbStrict, {
            runId: 'run_b1',
            idempotencyKey: 'legacy_cost_9',
            source: 'local_invocation',
            attemptUnits: 1,
            usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'mock-default' },
          }),
        ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);

        // 7. Project-DB durable `run_budget_notifications`: single-owner CAS prevents concurrent duplicate delivery!
        setRunBudgetLimits(dbStrict, 'run_b1', { maxAttempts: 1 });
        const tripAttempt = reserveRunBudgetSlot(dbStrict, {
          runId: 'run_b1',
          kind: 'local_invocation',
          attemptUnits: 1,
        });
        expect(tripAttempt.allowed).toBe(false);
        let concurrentCalls = 0;
        const [d1, d2] = await Promise.all([
          deliverPendingBudgetNotifications(dbStrict, {
            runId: 'run_b1',
            onDeliver: async (_n, h) => {
              concurrentCalls += 1;
              h.recordSessionEventSeq(42);
              await new Promise((r) => setTimeout(r, 30));
            },
          }),
          deliverPendingBudgetNotifications(dbStrict, {
            runId: 'run_b1',
            onDeliver: async (_n, h) => {
              concurrentCalls += 1;
              h.recordSessionEventSeq(42);
              await new Promise((r) => setTimeout(r, 30));
            },
          }),
        ]);
        expect(d1.delivered + d2.delivered).toBe(1);
        expect(concurrentCalls).toBe(1);

        // 8. Anonymous/partial worker_job settlement AND reservation kind/units mismatch MUST throw BUDGET_RESERVATION_MISMATCH (R4-19)!
        expect(() =>
          settleRunBudgetEvent(dbStrict, {
            runId: 'run_b1',
            idempotencyKey: 'worker_job:anon:1:inv1',
            source: 'worker_job',
            attemptUnits: 1,
            usage: { inputTokens: 10, outputTokens: 5, driver: 'mock', model: 'mock-default' },
          }),
        ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);

        // Bind reservation kind & units strictly: settling attemptUnits=0 or source='worker_reassign' against a
        // `worker_job` reservation (attempt_units=1) MUST fail atomically & preserve the reservation!
        const { dbPath: unitDbPath } = createProjectDb();
        const uDb = openTekonDatabase({ filename: unitDbPath });
        try {
          setRunBudgetLimits(uDb, 'run_b1', { maxAttempts: 1 });
          const uRes = reserveRunBudgetSlot(uDb, {
            runId: 'run_b1',
            reservationId: 'wres:wjob_unit:a1:inv1',
            kind: 'worker_job',
            workerJobId: 'wjob_unit',
            workerAttempt: 1,
            invocationId: 'inv1',
            attemptUnits: 1,
            fanoutSlots: 1,
          });
          expect(uRes.allowed).toBe(true);
          expect(() =>
            settleRunBudgetEvent(uDb, {
              runId: 'run_b1',
              idempotencyKey: 'worker_job:wjob_unit:1:inv1',
              source: 'worker_job',
              reservationId: 'wres:wjob_unit:a1:inv1',
              workerJobId: 'wjob_unit',
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 0,
              usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'mock-default' },
            }),
          ).toThrow(/BUDGET_INVALID_UNITS/u);
          expect(() =>
            settleRunBudgetEvent(uDb, {
              runId: 'run_b1',
              idempotencyKey: 'worker_job:wjob_unit:1:inv1',
              source: 'worker_job',
              reservationId: 'wres:wjob_unit:a1:inv1',
              workerJobId: 'wjob_unit',
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 1.5,
              reassignmentUnits: -1,
              usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'mock-default' },
            }),
          ).toThrow(/BUDGET_INVALID_UNITS/u);
          expect(() =>
            settleRunBudgetEvent(uDb, {
              runId: 'run_b1',
              idempotencyKey: 'worker_job:wjob_unit:1:inv1',
              source: 'worker_job',
              reservationId: 'wres:wjob_unit:a1:inv1',
              workerJobId: 'wjob_unit',
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 2,
              usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'mock-default' },
            }),
          ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
          // Reject zero-unit worker_job and invalid worker_reassign reservations without mutating ledger/reservations!
          expect(() =>
            reserveRunBudgetSlot(uDb, {
              runId: 'run_b1',
              reservationId: 'wres:wjob_zero:a1:inv1',
              kind: 'worker_job',
              workerJobId: 'wjob_zero',
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 0,
              fanoutSlots: 1,
              driver: 'mock',
              model: 'mock-default',
            }),
          ).toThrow(/BUDGET_INVALID_UNITS/u);
          expect(() =>
            reserveRunBudgetSlot(uDb, {
              runId: 'run_b1',
              reservationId: 'wres:wjob_rea_bad:a1:reassign',
              kind: 'worker_reassign',
              workerJobId: 'wjob_rea_bad',
              workerAttempt: 1,
              invocationId: 'reassign',
              attemptUnits: 1,
              reassignmentUnits: 1,
              fanoutSlots: 0,
            }),
          ).toThrow(/BUDGET_INVALID_UNITS/u);
          expect(() =>
            settleRunBudgetEvent(uDb, {
              runId: 'run_b1',
              idempotencyKey: 'worker_reassign:wjob_unit:1',
              source: 'worker_reassign',
              reservationId: 'wres:wjob_unit:a1:inv1',
              workerJobId: 'wjob_unit',
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 0,
              reassignmentUnits: 1,
            }),
          ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
          // Reject non-canonical worker settlement idempotencyKey
          expect(() =>
            settleRunBudgetEvent(uDb, {
              runId: 'run_b1',
              idempotencyKey: 'worker_job:wjob_unit:1:wrong_inv',
              source: 'worker_job',
              reservationId: 'wres:wjob_unit:a1:inv1',
              workerJobId: 'wjob_unit',
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 1,
              usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'mock-default' },
            }),
          ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
          // Reject zero-fanout worker_job & missing workerAttempt without mutating DB!
          expect(() =>
            reserveRunBudgetSlot(uDb, {
              runId: 'run_b1',
              reservationId: 'wres:wjob_zero_fan:a1:inv1',
              kind: 'worker_job',
              workerJobId: 'wjob_zero_fan',
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 1,
              fanoutSlots: 0,
              driver: 'mock',
              model: 'mock-default',
            }),
          ).toThrow(/BUDGET_INVALID_UNITS/u);
          expect(() =>
            reserveRunBudgetSlot(uDb, {
              runId: 'run_b1',
              reservationId: 'wres:wjob_no_att:a1:inv1',
              kind: 'worker_job',
              workerJobId: 'wjob_no_att',
              invocationId: 'inv1',
              attemptUnits: 1,
              fanoutSlots: 1,
              driver: 'mock',
              model: 'mock-default',
            }),
          ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
          // Reservation MUST still be intact so a second valid call is STILL rejected!
          const uSecond = reserveRunBudgetSlot(uDb, {
            runId: 'run_b1',
            reservationId: 'wres:wjob_unit2:a1:inv1',
            kind: 'worker_job',
            workerJobId: 'wjob_unit2',
            workerAttempt: 1,
            invocationId: 'inv1',
            attemptUnits: 1,
            fanoutSlots: 1,
          });
          expect(uSecond.allowed).toBe(false);
          expect(getRunBudgetSnapshot(uDb, 'run_b1')!.usage.reservedAttempts).toBe(1);
          expect(getRunBudgetSnapshot(uDb, 'run_b1')!.usage.attempts).toBe(0);

          // Explicit usage.model=null under mock/mock-default reservation rejected;
          // settled OR released reservationId MUST NEVER be re-reserved (same OR different invocationId)!
          const { dbPath: mNullDbPath } = createProjectDb();
          const mNullDb = openTekonDatabase({ filename: mNullDbPath });
          try {
            setRunBudgetLimits(mNullDb, 'run_b1', { maxAttempts: 5, maxCostUsd: 1, maxParallelFanout: 2 });
            const rMock = reserveRunBudgetSlot(mNullDb, {
              runId: 'run_b1',
              reservationId: 'wres:wjob_mn:a1:inv1',
              kind: 'worker_job',
              workerJobId: 'wjob_mn',
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 1,
              fanoutSlots: 1,
              maxCallTokens: 100,
              maxCallCostUsd: 0.0001,
              driver: 'mock',
              model: 'mock-default',
            });
            expect(rMock.allowed).toBe(true);
            expect(() =>
              settleRunBudgetEvent(mNullDb, {
                runId: 'run_b1',
                idempotencyKey: 'worker_job:wjob_mn:1:inv1',
                source: 'worker_job',
                reservationId: 'wres:wjob_mn:a1:inv1',
                workerJobId: 'wjob_mn',
                workerAttempt: 1,
                invocationId: 'inv1',
                attemptUnits: 1,
                usage: { inputTokens: 50, outputTokens: 20, model: null },
              }),
            ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
            const sValid = settleRunBudgetEvent(mNullDb, {
              runId: 'run_b1',
              idempotencyKey: 'worker_job:wjob_mn:1:inv1',
              source: 'worker_job',
              reservationId: 'wres:wjob_mn:a1:inv1',
              workerJobId: 'wjob_mn',
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 1,
              usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'mock-default' },
            });
            expect(sValid.recorded).toBe(true);
            expect(() =>
              releaseWorkerBudgetReservationChecked(mNullDb, {
                idempotencyKey: 'worker_release:wjob_mn:1:inv2',
                runId: 'run_b1',
                reservationId: 'wres:wjob_mn:a1:inv1',
                workerJobId: 'wjob_mn',
                workerAttempt: 1,
                invocationId: 'inv2',
                allowAbsentIfNeverConfirmed: true,
              }),
            ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
            // Re-reserving settled reservationId (with inv2 OR inv1) MUST throw BUDGET_RESERVATION_MISMATCH!
            expect(() =>
              reserveRunBudgetSlot(mNullDb, {
                runId: 'run_b1',
                reservationId: 'wres:wjob_mn:a1:inv1',
                kind: 'worker_job',
                workerJobId: 'wjob_mn',
                workerAttempt: 1,
                invocationId: 'inv2',
                attemptUnits: 1,
                fanoutSlots: 1,
                maxCallTokens: 100,
                maxCallCostUsd: 0.0001,
                driver: 'mock',
                model: 'mock-default',
              }),
            ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
            expect(() =>
              reserveRunBudgetSlot(mNullDb, {
                runId: 'run_b1',
                reservationId: 'wres:wjob_mn:a1:inv1',
                kind: 'worker_job',
                workerJobId: 'wjob_mn',
                workerAttempt: 1,
                invocationId: 'inv1',
                attemptUnits: 1,
                fanoutSlots: 1,
                maxCallTokens: 100,
                maxCallCostUsd: 0.0001,
                driver: 'mock',
                model: 'mock-default',
              }),
            ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
            // Released reservationId MUST ALSO never be re-reserved!
            const rRel = reserveRunBudgetSlot(mNullDb, {
              runId: 'run_b1',
              reservationId: 'wres:wjob_rel_once:a1:inv1',
              kind: 'worker_job',
              workerJobId: 'wjob_rel_once',
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 1,
              fanoutSlots: 1,
              maxCallTokens: 100,
              maxCallCostUsd: 0.0001,
              driver: 'mock',
              model: 'mock-default',
            });
            expect(rRel.allowed).toBe(true);
            releaseWorkerBudgetReservationChecked(mNullDb, {
              idempotencyKey: 'worker_release:wjob_rel_once:1:inv1',
              runId: 'run_b1',
              reservationId: 'wres:wjob_rel_once:a1:inv1',
              workerJobId: 'wjob_rel_once',
              workerAttempt: 1,
              invocationId: 'inv1',
            });
            expect(() =>
              reserveRunBudgetSlot(mNullDb, {
                runId: 'run_b1',
                reservationId: 'wres:wjob_rel_once:a1:inv1',
                kind: 'worker_job',
                workerJobId: 'wjob_rel_once',
                workerAttempt: 1,
                invocationId: 'inv1',
                attemptUnits: 1,
                fanoutSlots: 1,
                maxCallTokens: 100,
                maxCallCostUsd: 0.0001,
                driver: 'mock',
                model: 'mock-default',
              }),
            ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);
            expect(getRunBudgetSnapshot(mNullDb, 'run_b1')!.usage.activeFanout).toBe(0);
          } finally {
            mNullDb.close();
          }
        } finally {
          uDb.close();
        }

        // 8b. Lease-expired notification confirmation CAS (`changes === 1` on recordSessionEventSeq & markDone):
        const { dbPath: leaseDbPath } = createProjectDb();
        const lDb = openTekonDatabase({ filename: leaseDbPath });
        try {
          setRunBudgetLimits(lDb, 'run_b1', { maxAttempts: 1 });
          reserveRunBudgetSlot(lDb, { runId: 'run_b1', kind: 'local_invocation', attemptUnits: 1 });
          reserveRunBudgetSlot(lDb, { runId: 'run_b1', kind: 'local_invocation', attemptUnits: 1 });
          let seqErr: unknown = null;
          const leaseRes = await deliverPendingBudgetNotifications(lDb, {
            runId: 'run_b1',
            claimOwner: 'stale_owner',
            onDeliver: async (_notif, helpers) => {
              lDb
                .prepare(`update run_budget_notifications set claimed_by = 'new_owner' where run_id = 'run_b1'`)
                .run();
              try {
                helpers.recordSessionEventSeq(42);
              } catch (e) {
                seqErr = e;
              }
            },
          });
          expect(String(seqErr)).toMatch(/BUDGET_NOTIFICATION_LEASE_LOST/u);
          expect(leaseRes.delivered).toBe(0);
          expect(leaseRes.failed).toBe(1);
          const nStillNull = lDb
            .prepare(`select delivered_at, session_event_seq from run_budget_notifications where run_id = 'run_b1'`)
            .get() as { delivered_at: string | null; session_event_seq: number | null };
          expect(nStillNull.delivered_at).toBeNull();
          expect(nStillNull.session_event_seq).toBeNull();

          // R4-21 (21-B): Multi-item notification claim with slow item A (>5s lease) + concurrent 2nd claimer
          // MUST renew item A and deliver item B EXACTLY ONCE (zero duplicate B side-effects)!
          const nowMulti = new Date().toISOString();
          const tripA = {
            dimension: 'maxAttempts' as const,
            reason: 'RUN_BUDGET_ATTEMPTS_EXCEEDED',
            limit: 1,
            current: 1,
            projected: 2,
            trippedAt: nowMulti,
          };
          const tripB = {
            dimension: 'maxAttempts' as const,
            reason: 'RUN_BUDGET_ATTEMPTS_EXCEEDED',
            limit: 2,
            current: 2,
            projected: 3,
            trippedAt: nowMulti,
          };
          const digestA = computeBudgetNotificationDigest({
            notificationId: 'notif_multi_a',
            runId: 'run_b1',
            decisionVersion: 10,
            trip: tripA,
            sourceKind: 'reserve_reject',
            sourceId: null,
          });
          const digestB = computeBudgetNotificationDigest({
            notificationId: 'notif_multi_b',
            runId: 'run_b1',
            decisionVersion: 11,
            trip: tripB,
            sourceKind: 'reserve_reject',
            sourceId: null,
          });
          lDb.prepare(`delete from run_budget_notifications`).run();
          lDb
            .prepare(
              `insert into run_budget_notifications (
                 id, run_id, decision_version, trip_json, source_kind, source_id, fact_digest_sha256, created_at, updated_at
               ) values
                 ('notif_multi_a', 'run_b1', 10, ?, 'reserve_reject', null, ?, ?, ?),
                 ('notif_multi_b', 'run_b1', 11, ?, 'reserve_reject', null, ?, ?, ?)`,
            )
            .run(
              JSON.stringify(tripA),
              digestA,
              nowMulti,
              nowMulti,
              JSON.stringify(tripB),
              digestB,
              nowMulti,
              nowMulti,
            );
          const deliveredLog: string[] = [];
          const claimer1P = deliverPendingBudgetNotifications(lDb, {
            runId: 'run_b1',
            claimOwner: 'owner_1',
            leaseMs: 5_000,
            onDeliver: async (notif) => {
              deliveredLog.push(`1:${notif.id}`);
              if (notif.id === 'notif_multi_a') {
                await new Promise((r) => setTimeout(r, 5_350));
              }
            },
          });
          await new Promise((r) => setTimeout(r, 5_150));
          const claimer2Res = await deliverPendingBudgetNotifications(lDb, {
            runId: 'run_b1',
            claimOwner: 'owner_2',
            leaseMs: 5_000,
            onDeliver: async (notif) => {
              deliveredLog.push(`2:${notif.id}`);
            },
          });
          const claimer1Res = await claimer1P;
          expect(claimer1Res.failed).toBe(0);
          expect(claimer2Res.failed).toBe(0);
          expect(deliveredLog.filter((x) => x.endsWith(':notif_multi_a')).length).toBe(1);
          expect(deliveredLog.filter((x) => x.endsWith(':notif_multi_b')).length).toBe(1);
        } finally {
          lDb.close();
        }

        // 8c. Post-exec error with message prefix `RUN_BUDGET_EXCEEDED` MUST STILL settle 70 tokens
        //     via typed `RunBudgetExceededError` guard, AND Workbench direct execution path preserves 70 tokens
        //     (`tokens_known=1`) for Codex, Claude Code, AND AGY on frozen `STORE_FAILED`!
        const { dbPath: stepErrDbPath, dir: stepErrDir } = createProjectDb();
        const stepErrDb = openTekonDatabase({ filename: stepErrDbPath });
        try {
          setRunBudgetLimits(stepErrDb, 'run_b1', { maxAttempts: 5, maxParallelFanout: 1 });
          const fakeStore: ArtifactStore = {
            writeArtifact: async () => {
              throw Object.freeze(new Error('RUN_BUDGET_EXCEEDED: synthetic artifact store error'));
            },
            readArtifact: async () => {
              throw new Error('not used');
            },
            listArtifacts: async () => [],
          } as unknown as ArtifactStore;
          const stepShimDir = join(stepErrDir, 'step-shim');
          mkdirSync(stepShimDir, { recursive: true });
          const wsStep = join(stepErrDir, 'ws');
          const outRootStep = join(stepErrDir, 'storage');
          const outStep = join(outRootStep, '.tekon', 'runs', 'run_b1', 'n_1');
          mkdirSync(wsStep, { recursive: true });
          mkdirSync(outStep, { recursive: true });
          writeFileSync(
            join(stepShimDir, 'codex'),
            `#!/bin/sh\ncat >/dev/null\necho '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}'\necho '{"type":"turn.completed","usage":{"input_tokens":50,"output_tokens":20}}'\n`,
            { mode: 0o755 },
          );
          writeFileSync(
            join(stepShimDir, 'claude'),
            `#!/bin/sh\ncat >/dev/null\necho '{"type":"result","subtype":"success","result":"done","usage":{"input_tokens":50,"output_tokens":20}}'\n`,
            { mode: 0o755 },
          );
          writeFileSync(
            join(stepShimDir, 'agy'),
            `#!/bin/sh\ncat >/dev/null\necho '{"conversation_id":"conv_1","status":"SUCCESS","response":"done","usage":{"input_tokens":50,"output_tokens":20}}'\n`,
            { mode: 0o755 },
          );
          const prevP = process.env.PATH ?? '';
          process.env.PATH = `${stepShimDir}:${prevP}`;
          try {
            const stepResolver = createProviderAdapterResolver({
              repoPath: wsStep,
              defaultDriver: 'codex',
              artifactOutputRoots: [outRootStep],
              gateway: createCommandGateway(),
            });
            for (const [drv, tool] of [
              ['codex', 'codex'],
              ['claude-code', 'claude'],
              ['agy', 'agy'],
            ] as const) {
              const adp = stepResolver.resolve(drv).adapter;
              let caught: unknown = null;
              try {
                await runAgentWithStepEvents(
                  adp,
                  {
                    roleConfig: { role: 'coder', name: 'coder' },
                    prompt: 'test',
                    worktreeLease: {
                      id: `wl_se_${drv}`,
                      runId: 'run_b1',
                      nodeId: 'n_1',
                      role: 'coder',
                      repoPath: wsStep,
                      branchName: 'main',
                      worktreePath: wsStep,
                      baseHead: 'HEAD',
                      createdAt: new Date().toISOString(),
                    },
                    outputDir: outStep,
                    commandPolicy: {
                      allow: [{ tool, args: [] }],
                      deny: [],
                      requiresHumanApproval: [],
                      cwdScope: [wsStep],
                      network: 'disabled',
                    },
                    runContext: { runId: 'run_b1', nodeId: 'n_1', projectId: 'prj_b1' },
                    artifactStore: fakeStore,
                    requiredArtifactTypes: ['design_doc'],
                    allowGeneralFallback: true,
                    readOnlyWorkspace: true,
                  },
                  { runId: 'run_b1', nodeId: 'n_1', role: 'coder' },
                  undefined,
                  {
                    reserve: (inp) => reserveRunBudgetSlot(stepErrDb, inp),
                    settle: (inp) => settleRunBudgetEvent(stepErrDb, inp),
                  },
                );
              } catch (e) {
                caught = e;
              }
              expect(caught).toBeTruthy();
              expect(caught instanceof RunBudgetExceededError).toBe(false);
              expect(extractTokenUsageFromError(caught)).toMatchObject({
                inputTokens: 50,
                outputTokens: 20,
              });
            }

            // Real WorkbenchRuntime direct execution path with frozen STORE_FAILED across Codex, Claude Code, and AGY!
            const wbRepoRaw = join(stepErrDir, 'wb-repo');
            mkdirSync(join(wbRepoRaw, '.tekon', 'roles', 'wb-coder'), { recursive: true });
            mkdirSync(join(wbRepoRaw, '.tekon', 'workflows'), { recursive: true });
            const wbRepo = realpathSync(wbRepoRaw);
            const wbDb = openTekonDatabase({ filename: join(wbRepo, '.tekon', 'tekon.sqlite') });
            migrateDatabase(wbDb);
            try {
              const wbSnap = {
                probedAt: new Date().toISOString(),
                agents: [
                  { id: 'codex', name: 'Codex', iconKey: 'codex', status: 'ready' as const, models: ['gpt-5'], efforts: ['medium'], source: 'built-in' as const },
                  { id: 'claude-code', name: 'Claude Code', iconKey: 'claude-code', status: 'ready' as const, models: ['claude-sonnet-4-5'], efforts: ['default'], source: 'built-in' as const },
                  { id: 'agy', name: 'AGY', iconKey: 'agy', status: 'ready' as const, models: ['gemini-3-pro'], efforts: ['medium'], source: 'built-in' as const },
                ],
              };
              const fakeDisc: AgentDiscoveryRegistry = {
                getSnapshot: async () => wbSnap,
                refresh: async () => wbSnap,
                getAgent: async (id: string) => wbSnap.agents.find((a) => a.id === id),
              };
              const wbRealResolver = createProviderAdapterResolver({
                repoPath: wbRepo,
                defaultDriver: 'codex',
                gateway: createCommandGateway(),
              });
              const wrapFrozenStoreFail = (drv: 'codex' | 'claude-code' | 'agy') => {
                const baseAdp = wbRealResolver.resolve(drv).adapter;
                return {
                  ...baseAdp,
                  runAgent: async (inp: Parameters<typeof baseAdp.runAgent>[0]) =>
                    baseAdp.runAgent({
                      ...inp,
                      requiredArtifactTypes: ['design_doc'],
                      artifactStore: {
                        writeArtifact: async () => {
                          throw Object.freeze(new Error('STORE_FAILED: disk full'));
                        },
                        readArtifact: async () => {
                          throw new Error('not used');
                        },
                        listArtifacts: async () => [],
                      } as unknown as ArtifactStore,
                    }),
                };
              };
              const wbBuiltinRoles = join(stepErrDir, 'wb-builtin-roles');
              const wbBuiltinWfs = join(stepErrDir, 'wb-builtin-wfs');
              mkdirSync(wbBuiltinRoles, { recursive: true });
              mkdirSync(wbBuiltinWfs, { recursive: true });
              const wbRuntime = createWorkbenchRuntime({
                db: wbDb,
                writeQueue: createWriteQueue(),
                repoPath: wbRepo,
                builtInRolesDir: wbBuiltinRoles,
                builtInWorkflowsDir: wbBuiltinWfs,
                discovery: fakeDisc,
                resolver: createProviderAdapterResolver({
                  repoPath: wbRepo,
                  defaultDriver: 'codex',
                  adapters: {
                    codex: wrapFrozenStoreFail('codex'),
                    'claude-code': wrapFrozenStoreFail('claude-code'),
                    agy: wrapFrozenStoreFail('agy'),
                  },
                }),
              });
              for (const drv of ['codex', 'claude-code', 'agy'] as const) {
                const roleId = `wb-${drv}`;
                saveRoleConfig(
                  { repoPath: wbRepo, builtInRolesDir: wbBuiltinRoles },
                  {
                    id: roleId,
                    name: roleId,
                    driver: drv,
                    systemPrompt: 'write output',
                  },
                );
                const tplId = `tpl-wb-${drv}`;
                saveLinearWorkflow(
                  { repoPath: wbRepo, builtInWorkflowsDir: wbBuiltinWfs },
                  {
                    id: tplId,
                    name: tplId,
                    description: 'wb frozen error test',
                    nodes: [{ id: 'n1', name: 'N1', role: roleId, workspace: 'none' }],
                  },
                );
                const created = await wbRuntime.createTask({
                  mode: 'static',
                  templateId: tplId,
                  prompt: `wb test ${drv}`,
                });
                await wbRuntime.waitForIdle(created.runId);
                const evRows = wbDb
                  .prepare(`select tokens, tokens_known, attempt_units from run_budget_events where run_id = ?`)
                  .all(created.runId) as Array<{ tokens: number; tokens_known: number; attempt_units: number }>;
                const attRows = wbDb
                  .prepare(`select status, error_message from execution_attempts where run_id = ?`)
                  .all(created.runId);
                expect(evRows.length, `Workbench ${drv} budget events (${JSON.stringify(attRows)})`).toBe(1);
                expect(evRows[0], `Workbench ${drv} (${JSON.stringify(attRows)})`).toEqual({ tokens: 70, tokens_known: 1, attempt_units: 1 });
              }
            } finally {
              wbDb.close();
            }
          } finally {
            process.env.PATH = prevP;
          }
          const snapAfterStepErr = getRunBudgetSnapshot(stepErrDb, 'run_b1')!;
          expect(snapAfterStepErr.usage.attempts).toBe(3);
          expect(snapAfterStepErr.usage.tokens).toBe(210);
          expect(snapAfterStepErr.usage.reservedAttempts).toBe(0);
          expect(snapAfterStepErr.usage.activeFanout).toBe(0);
        } finally {
          stepErrDb.close();
        }

        // 9. Multi-dimensional real two-process SQLite concurrency barrier (deterministic ready-file sync!):
        //    proves maxParallelFanout, maxTokens, and maxCostUsd each admit AT MOST ONE process under real contention!
        const { dbPath: multiDbPath, dir: multiDir } = createProjectDb();
        const mDb = openTekonDatabase({ filename: multiDbPath });
        migrateDatabase(mDb);
        const nowM = new Date().toISOString();
        mDb.prepare(
          `insert into workflow_instances (id, project_id, demand_id, status, kind, created_at, updated_at)
           values ('run_mp_fanout', 'prj_b1', 'dem_b1', 'running', 'workflow', ?, ?),
                  ('run_mp_tokens', 'prj_b1', 'dem_b1', 'running', 'workflow', ?, ?),
                  ('run_mp_cost', 'prj_b1', 'dem_b1', 'running', 'workflow', ?, ?)`,
        ).run(nowM, nowM, nowM, nowM, nowM, nowM);
        setRunBudgetLimits(mDb, 'run_mp_fanout', { maxParallelFanout: 1 });
        setRunBudgetLimits(mDb, 'run_mp_tokens', { maxTokens: 100 });
        setRunBudgetLimits(mDb, 'run_mp_cost', { maxCostUsd: 0.05 });
        mDb.close();

        const runTwoProcessBarrier = async (scenario: {
          runId: string;
          fanoutSlots: number;
          maxCallTokens: number | null;
          maxCallCostUsd: number | null;
        }): Promise<number> => {
          const coreDist = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
          const goFile = join(multiDir, `go-${scenario.runId}`);
          const ready0 = join(multiDir, `ready-${scenario.runId}-0`);
          const ready1 = join(multiDir, `ready-${scenario.runId}-1`);
          const children: Array<ReturnType<typeof spawn>> = [];
          let earlyFailure: Error | null = null;
          const spawnChild = (readyFile: string) =>
            new Promise<boolean>((resolveChild, rejectChild) => {
              const childCode = `
                import { existsSync, writeFileSync } from 'node:fs';
                import { openTekonDatabase, reserveRunBudgetSlot } from ${JSON.stringify(coreDist)};
                const db = openTekonDatabase({ filename: ${JSON.stringify(multiDbPath)} });
                writeFileSync(${JSON.stringify(readyFile)}, 'ready');
                while (!existsSync(${JSON.stringify(goFile)})) {
                  await new Promise((r) => setTimeout(r, 5));
                }
                const res = reserveRunBudgetSlot(db, {
                  runId: ${JSON.stringify(scenario.runId)},
                  kind: 'local_invocation',
                  attemptUnits: 0,
                  fanoutSlots: ${scenario.fanoutSlots},
                  maxCallTokens: ${scenario.maxCallTokens === null ? 'null' : scenario.maxCallTokens},
                  maxCallCostUsd: ${scenario.maxCallCostUsd === null ? 'null' : scenario.maxCallCostUsd},
                  driver: 'codex',
                  model: 'gpt-5',
                });
                process.stdout.write(JSON.stringify({ allowed: res.allowed }) + '\\n');
                db.close();
              `;
              const p = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
                stdio: ['ignore', 'pipe', 'pipe'],
              });
              children.push(p);
              let out = '';
              let err = '';
              p.stdout.on('data', (c: Buffer) => { out += c.toString('utf8'); });
              p.stderr.on('data', (c: Buffer) => { err += c.toString('utf8'); });
              p.on('close', (code) => {
                if (code !== 0) {
                  const e = new Error(`child exited ${code}: ${err}`);
                  earlyFailure = e;
                  rejectChild(e);
                  return;
                }
                const parsed = JSON.parse(out.trim()) as { allowed: boolean };
                resolveChild(parsed.allowed);
              });
            });
          const p0 = spawnChild(ready0);
          const p1 = spawnChild(ready1);
          const deadline = Date.now() + 10_000;
          while (!(existsSync(ready0) && existsSync(ready1)) && !earlyFailure && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 10));
          }
          if (earlyFailure || !(existsSync(ready0) && existsSync(ready1))) {
            for (const c of children) {
              try {
                c.kill('SIGKILL');
              } catch {
                // ignore
              }
            }
            await Promise.allSettled([p0, p1]);
            if (earlyFailure) {
              throw earlyFailure;
            }
            throw new Error(
              `BARRIER_TIMEOUT: two-process readiness barrier timed out (ready0=${existsSync(ready0)}, ready1=${existsSync(ready1)})`,
            );
          }
          writeFileSync(goFile, 'go');
          const [a, b] = await Promise.all([p0, p1]);
          return (a ? 1 : 0) + (b ? 1 : 0);
        };

        expect(await runTwoProcessBarrier({ runId: 'run_mp_fanout', fanoutSlots: 1, maxCallTokens: null, maxCallCostUsd: null })).toBe(1);
        expect(await runTwoProcessBarrier({ runId: 'run_mp_tokens', fanoutSlots: 0, maxCallTokens: 60, maxCallCostUsd: null })).toBe(1);
        expect(await runTwoProcessBarrier({ runId: 'run_mp_cost', fanoutSlots: 0, maxCallTokens: null, maxCallCostUsd: 0.03 })).toBe(1);

        // R4-14A: Re-admitting an already-settled worker_job triplet (J, 1, inv1) with a NEW reservationId MUST throw!
        const dbR13 = openTekonDatabase({ filename: createProjectDb().dbPath });
        try {
          dbR13.prepare(
            `insert into workflow_instances (id, project_id, demand_id, status, kind, created_at, updated_at)
             values ('run_r13_2', 'prj_b1', 'dem_b1', 'running', 'workflow', ?, ?)`,
          ).run(new Date().toISOString(), new Date().toISOString());
          const r14a = reserveRunBudgetSlot(dbR13, {
            runId: 'run_b1',
            reservationId: 'wres_r14a_first',
            kind: 'worker_job',
            workerJobId: 'wjob_r14a',
            workerAttempt: 1,
            invocationId: 'inv1',
            attemptUnits: 1,
            fanoutSlots: 1,
            driver: 'mock',
            model: 'mock-default',
          });
          expect(r14a.allowed).toBe(true);
          settleRunBudgetEvent(dbR13, {
            runId: 'run_b1',
            idempotencyKey: 'worker_job:wjob_r14a:1:inv1',
            source: 'worker_job',
            reservationId: 'wres_r14a_first',
            workerJobId: 'wjob_r14a',
            workerAttempt: 1,
            invocationId: 'inv1',
            attemptUnits: 1,
            usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'mock-default' },
          });
          expect(() =>
            reserveRunBudgetSlot(dbR13, {
              runId: 'run_b1',
              reservationId: 'wres_r14a_second_different_id',
              kind: 'worker_job',
              workerJobId: 'wjob_r14a',
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 1,
              fanoutSlots: 1,
              driver: 'mock',
              model: 'mock-default',
            }),
          ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);

          // R4-14B: Cross-run contradictory release proof referencing another run's settled reservationId MUST throw!
          expect(() =>
            releaseWorkerBudgetReservationChecked(dbR13, {
              idempotencyKey: 'rel_cross_run_contradictory',
              runId: 'run_r13_2',
              reservationId: 'wres_r14a_first',
              workerJobId: 'wjob_other_run',
              workerAttempt: 1,
              invocationId: 'inv1',
              allowAbsentIfNeverConfirmed: true,
            }),
          ).toThrow(/BUDGET_RESERVATION_MISMATCH/u);

          // R4-21B: Two pre-reserved Worker calls under maxTokens=200 both settling with
          // REMOTE_USAGE_UNKNOWN_AFTER_INTERRUPT (without intervening resume) MUST produce ONLY ONE
          // state transition & ONE notification (`budget_trip:run_r13_2:v1`, NOT v2)!
          setRunBudgetLimits(dbR13, 'run_r13_2', { maxTokens: 200 });
          const pre1 = reserveRunBudgetSlot(dbR13, {
            runId: 'run_r13_2',
            reservationId: 'wres_21b_1',
            kind: 'worker_job',
            workerJobId: 'wjob_21b_1',
            workerAttempt: 1,
            invocationId: 'inv1',
            attemptUnits: 1,
            fanoutSlots: 1,
            maxCallTokens: 100,
            driver: 'mock',
            model: 'mock-default',
          });
          const pre2 = reserveRunBudgetSlot(dbR13, {
            runId: 'run_r13_2',
            reservationId: 'wres_21b_2',
            kind: 'worker_job',
            workerJobId: 'wjob_21b_2',
            workerAttempt: 1,
            invocationId: 'inv1',
            attemptUnits: 1,
            fanoutSlots: 1,
            maxCallTokens: 100,
            driver: 'mock',
            model: 'mock-default',
          });
          expect(pre1.allowed).toBe(true);
          expect(pre2.allowed).toBe(true);
          const s21b1 = settleRunBudgetEvent(dbR13, {
            runId: 'run_r13_2',
            idempotencyKey: 'worker_job:wjob_21b_1:1:inv1',
            source: 'worker_job',
            reservationId: 'wres_21b_1',
            workerJobId: 'wjob_21b_1',
            workerAttempt: 1,
            invocationId: 'inv1',
            attemptUnits: 1,
            usage: null,
            unknownConsumptionReason: 'REMOTE_USAGE_UNKNOWN_AFTER_INTERRUPT',
          });
          const s21b2 = settleRunBudgetEvent(dbR13, {
            runId: 'run_r13_2',
            idempotencyKey: 'worker_job:wjob_21b_2:1:inv1',
            source: 'worker_job',
            reservationId: 'wres_21b_2',
            workerJobId: 'wjob_21b_2',
            workerAttempt: 1,
            invocationId: 'inv1',
            attemptUnits: 1,
            usage: null,
            unknownConsumptionReason: 'REMOTE_USAGE_UNKNOWN_AFTER_INTERRUPT',
          });
          expect(s21b1.tripped).toBe(true);
          expect(s21b2.tripped).toBe(false);
          expect(s21b2.recorded).toBe(true);
          const notifRows21b = dbR13
            .prepare('select id from run_budget_notifications where run_id = ? order by id asc')
            .all('run_r13_2') as Array<{ id: string }>;
          expect(notifRows21b).toHaveLength(1);
          expect(notifRows21b[0]!.id).toMatch(/^budget_trip_[0-9a-f-]+$/u);
          const decVer21b = (
            dbR13.prepare('select decision_version from workflow_instances where id = ?').get('run_r13_2') as {
              decision_version: number;
            }
          ).decision_version;
          expect(decVer21b).toBe(1);

          // R4-21 (NULL pause_reason regression): Run paused via normal CAS (`status='paused', pause_reason=NULL`)
          // under maxTokens=200 settling two pre-reserved calls with REMOTE_USAGE_UNKNOWN_AFTER_INTERRUPT MUST
          // trip on the 1st settlement (`tripped=true, pause_reason='budget_exceeded', decision_version=1, 1 notif`),
          // NOT skip on SQL three-valued logic, and MUST block resume & subsequent re-admission!
          dbR13.prepare(
            `insert into workflow_instances (id, project_id, demand_id, status, pause_reason, kind, created_at, updated_at)
             values ('run_r14_null_pause', 'prj_b1', 'dem_b1', 'running', null, 'workflow', ?, ?)`,
          ).run(new Date().toISOString(), new Date().toISOString());
          setRunBudgetLimits(dbR13, 'run_r14_null_pause', { maxTokens: 200 });
          expect(
            reserveRunBudgetSlot(dbR13, {
              runId: 'run_r14_null_pause',
              reservationId: 'wres_nullp_1',
              kind: 'worker_job',
              workerJobId: 'wjob_nullp_1',
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 1,
              fanoutSlots: 1,
              maxCallTokens: 100,
              driver: 'mock',
              model: 'mock-default',
            }).allowed,
          ).toBe(true);
          expect(
            reserveRunBudgetSlot(dbR13, {
              runId: 'run_r14_null_pause',
              reservationId: 'wres_nullp_2',
              kind: 'worker_job',
              workerJobId: 'wjob_nullp_2',
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 1,
              fanoutSlots: 1,
              maxCallTokens: 100,
              driver: 'mock',
              model: 'mock-default',
            }).allowed,
          ).toBe(true);
          // Transition into normal user/CAS pause (`status='paused', pause_reason=NULL`)!
          dbR13
            .prepare(`update workflow_instances set status = 'paused', pause_reason = null where id = 'run_r14_null_pause'`)
            .run();
          const sNullP1 = settleRunBudgetEvent(dbR13, {
            runId: 'run_r14_null_pause',
            idempotencyKey: 'worker_job:wjob_nullp_1:1:inv1',
            source: 'worker_job',
            reservationId: 'wres_nullp_1',
            workerJobId: 'wjob_nullp_1',
            workerAttempt: 1,
            invocationId: 'inv1',
            attemptUnits: 1,
            usage: null,
            unknownConsumptionReason: 'REMOTE_USAGE_UNKNOWN_AFTER_INTERRUPT',
          });
          const sNullP2 = settleRunBudgetEvent(dbR13, {
            runId: 'run_r14_null_pause',
            idempotencyKey: 'worker_job:wjob_nullp_2:1:inv1',
            source: 'worker_job',
            reservationId: 'wres_nullp_2',
            workerJobId: 'wjob_nullp_2',
            workerAttempt: 1,
            invocationId: 'inv1',
            attemptUnits: 1,
            usage: null,
            unknownConsumptionReason: 'REMOTE_USAGE_UNKNOWN_AFTER_INTERRUPT',
          });
          expect(sNullP1.tripped).toBe(true);
          expect(sNullP2.tripped).toBe(false);
          const wfNullP = dbR13
            .prepare('select status, pause_reason, decision_version from workflow_instances where id = ?')
            .get('run_r14_null_pause') as { status: string; pause_reason: string | null; decision_version: number };
          expect(wfNullP).toEqual({ status: 'paused', pause_reason: 'budget_exceeded', decision_version: 1 });
          const notifsNullP = dbR13
            .prepare('select id from run_budget_notifications where run_id = ?')
            .all('run_r14_null_pause') as Array<{ id: string }>;
          expect(notifsNullP).toHaveLength(1);
          expect(notifsNullP[0]!.id).toMatch(/^budget_trip_[0-9a-f-]+$/u);
          expect(canResumeBudgetPausedRun(dbR13, 'run_r14_null_pause').ok).toBe(false);
          expect(
            reserveRunBudgetSlot(dbR13, {
              runId: 'run_r14_null_pause',
              reservationId: 'wres_nullp_3',
              kind: 'worker_job',
              workerJobId: 'wjob_nullp_3',
              workerAttempt: 1,
              invocationId: 'inv1',
              attemptUnits: 1,
              fanoutSlots: 1,
              maxCallTokens: 50,
              driver: 'mock',
              model: 'mock-default',
            }).allowed,
          ).toBe(false);
        } finally {
          dbR13.close();
        }
      } finally {
        dbStrict.close();
      }
    } finally {
      db.close();
    }
  }, 30_000);
});
