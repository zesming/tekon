import type { HubPrincipal } from '../hub/principal-store.js';
import type { OrchestratorSoftPlacement, OrchestratorStatusProjection } from './orchestrator-commands.js';
import { classifyDiagnosticCodeForOrchestrator } from './orchestrator-failure-policy.js';
import { TekonDomainError } from './errors.js';

export interface WakeupTriggerContext {
  projectId: string;
  runId: string;
  reason: string;
}

export type WakeupActionKind =
  | 'skipped_disabled'
  | 'skipped_unauthorized'
  | 'skipped_no_actionable_node'
  | 'skipped_waiting_settlement'
  | 'auto_reassigned'
  | 'auto_retried'
  | 'escalated_to_human'
  | 'error';

export interface WakeupDecisionOutcome {
  projectId: string;
  runId: string;
  action: WakeupActionKind;
  nodeId?: string;
  diagnosticCode?: string | null;
  targetWorkerId?: string | null;
  questionId?: string | null;
  detail?: string;
}

export interface OrchestratorWakeupBackend {
  /** Returns active authorized `orchestrator` principal if auto-orchestration is enabled for this project, else null. */
  resolveAuthorizedPrincipal(projectId: string): {
    enabled: boolean;
    principal: HubPrincipal | null;
  };
  /** Rebuilds fresh stateless run state projection from SQLite (never cached memory). */
  queryRunProjection(input: {
    projectId: string;
    runId: string;
    principal: HubPrincipal;
  }): Promise<OrchestratorStatusProjection | null>;
  /** Returns the workerId of the last failed attempt for a node (to prefer a different worker on reassign). */
  getLastFailedWorkerId?(projectId: string, runId: string, nodeId: string): string | null;
  /** Invokes authoritative idempotent `orchestrator.reassignNode`. */
  reassignNode(input: {
    projectId: string;
    runId: string;
    nodeId: string;
    principal: HubPrincipal;
    idempotencyKey: string;
    expectedDecisionVersion: number;
    expectedAttemptGeneration: number;
    overridePlacement: OrchestratorSoftPlacement;
    reason: string;
  }): Promise<unknown>;
  /** Invokes authoritative idempotent `orchestrator.retryNode`. */
  retryNode(input: {
    projectId: string;
    runId: string;
    nodeId: string;
    principal: HubPrincipal;
    idempotencyKey: string;
    expectedDecisionVersion: number;
    expectedAttemptGeneration: number;
    reason: string;
  }): Promise<unknown>;
  /** Invokes authoritative idempotent `orchestrator.askHuman`. */
  askHuman(input: {
    projectId: string;
    runId: string;
    nodeId: string;
    principal: HubPrincipal;
    idempotencyKey: string;
    expectedDecisionVersion: number;
    questionText: string;
    options: string[];
  }): Promise<{ question?: { id?: string } }>;
  /** Optional observer hook for logging/testing. */
  onDecision?(outcome: WakeupDecisionOutcome): void;
}

const TRANSIENT_SETTLEMENT_WAIT_CODES = new Set([
  'WORKER_JOB_STILL_ACTIVE',
  'REMOTE_EXIT_UNVERIFIED',
  'REMOTE_BUDGET_UNSETTLED',
  'WRITEBACK_COMMIT_PENDING',
  'CHECKPOINT_STALE',
  'ATTEMPT_GENERATION_STALE',
]);

function isActionableNode(node: OrchestratorStatusProjection['nodes'][number]): boolean {
  if (node.status === 'failed' || node.status === 'interrupted') {
    return true;
  }
  if (
    (node.status === 'paused' || node.status === 'blocked') &&
    node.pauseReason === 'worker_attention'
  ) {
    return true;
  }
  return false;
}

function canReassignToRemoteWorker(
  frozenPlacement: Record<string, unknown> | null,
): boolean {
  if (!frozenPlacement) return false;
  const mode = frozenPlacement.mode;
  // Frozen `pin` or explicit `local` forbids soft remote placement override
  return mode === 'prefer';
}

function pickAlternateWorker(
  projection: OrchestratorStatusProjection,
  lastFailedWorkerId: string | null,
): OrchestratorStatusProjection['onlineWorkers'][number] | null {
  const candidates = projection.onlineWorkers.filter((w) => {
    if (w.status !== 'online') return false;
    if (w.activeJobs >= w.maxConcurrency) return false;
    // Skip workers where every reported executor is explicitly unauthenticated
    const authValues = Object.values(w.executorAuth ?? {});
    if (authValues.length > 0 && authValues.every((v) => v === 'unauthenticated')) {
      return false;
    }
    return true;
  });
  if (candidates.length === 0) return null;
  // Strongly prefer a different worker than the one that just failed
  const alternate = lastFailedWorkerId
    ? candidates.find((w) => w.workerId !== lastFailedWorkerId)
    : undefined;
  return alternate ?? candidates[0] ?? null;
}

function sanitizeIdempotencySegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 48);
}

/**
 * Single-owner per-run in-process event-driven orchestrator wakeup coordinator (M4-G3).
 *
 * Guarantees:
 * - At most one active evaluation per `(projectId, runId)` at any time.
 * - Coalesces bursty domain events into a single follow-up re-evaluation (at-least-once).
 * - Stateless per turn: always rebuilds facts from SQLite projection and acts ONLY via
 *   idempotent `orchestrator.*` commands using an explicitly Owner-authorized principal.
 */
export class OrchestratorWakeupCoordinator {
  private readonly activeKeys = new Set<string>();
  private readonly pendingTriggers = new Map<string, WakeupTriggerContext>();
  private readonly waiters = new Map<string, Array<() => void>>();

  constructor(private readonly backend: OrchestratorWakeupBackend) {}

  /**
   * Non-blocking event trigger (used by `SessionEventBus.subscribeAll` and lease-expiry hooks).
   */
  notify(trigger: WakeupTriggerContext): void {
    const key = `${trigger.projectId}:${trigger.runId}`;
    if (this.activeKeys.has(key)) {
      this.pendingTriggers.set(key, trigger);
      return;
    }
    void this.drainKey(key, trigger);
  }

  /**
   * Awaits a complete evaluation cycle for `(projectId, runId)` (used by startup sweep & tests).
   */
  async evaluateNow(trigger: WakeupTriggerContext): Promise<WakeupDecisionOutcome> {
    const key = `${trigger.projectId}:${trigger.runId}`;
    if (this.activeKeys.has(key)) {
      this.pendingTriggers.set(key, trigger);
      await this.waitForIdle(key);
    }
    return this.runSingleEvaluation(trigger);
  }

  async waitForIdle(key: string): Promise<void> {
    if (!this.activeKeys.has(key)) return;
    await new Promise<void>((resolve) => {
      const list = this.waiters.get(key) ?? [];
      list.push(resolve);
      this.waiters.set(key, list);
    });
  }

  private async drainKey(key: string, initial: WakeupTriggerContext): Promise<void> {
    this.activeKeys.add(key);
    let current: WakeupTriggerContext | undefined = initial;
    try {
      while (current) {
        await this.runSingleEvaluation(current);
        const next = this.pendingTriggers.get(key);
        if (next) {
          this.pendingTriggers.delete(key);
          current = next;
        } else {
          current = undefined;
        }
      }
    } finally {
      this.activeKeys.delete(key);
      const list = this.waiters.get(key);
      if (list) {
        this.waiters.delete(key);
        for (const fn of list) fn();
      }
    }
  }

  private async runSingleEvaluation(
    trigger: WakeupTriggerContext,
  ): Promise<WakeupDecisionOutcome> {
    const { projectId, runId } = trigger;
    const emit = (outcome: WakeupDecisionOutcome): WakeupDecisionOutcome => {
      this.backend.onDecision?.(outcome);
      return outcome;
    };

    try {
      const auth = this.backend.resolveAuthorizedPrincipal(projectId);
      if (!auth.enabled) {
        return emit({ projectId, runId, action: 'skipped_disabled' });
      }
      if (!auth.principal) {
        return emit({
          projectId,
          runId,
          action: 'skipped_unauthorized',
          detail: '自动主控主体未绑定、已吊销或无权访问该项目。',
        });
      }

      const projection = await this.backend.queryRunProjection({
        projectId,
        runId,
        principal: auth.principal,
      });
      if (!projection) {
        return emit({ projectId, runId, action: 'skipped_no_actionable_node' });
      }

      const { run } = projection;
      if (
        run.status === 'passed' ||
        run.status === 'cancelled' ||
        run.pauseReason === 'user_pause' ||
        run.pauseReason === 'budget_exceeded' ||
        run.pauseReason === 'blueprint_review' ||
        run.pauseReason === 'merge_conflict' ||
        run.pauseReason === 'confirm_checkpoint' ||
        run.pauseReason === 'awaiting_human_answer'
      ) {
        return emit({
          projectId,
          runId,
          action: 'skipped_no_actionable_node',
          detail: `Run state '${run.status}/${run.pauseReason ?? 'none'}' does not require wakeup action.`,
        });
      }

      if (projection.budget?.budgetStopActive) {
        return emit({
          projectId,
          runId,
          action: 'skipped_no_actionable_node',
          detail: 'Run budget stopped.',
        });
      }

      // Skip if there is already an open human question on this run
      if (projection.questions.items.some((q) => q.status === 'open')) {
        return emit({
          projectId,
          runId,
          action: 'skipped_no_actionable_node',
          detail: 'Run already has an open human question.',
        });
      }

      const target = projection.nodes.find(isActionableNode);
      if (!target) {
        return emit({ projectId, runId, action: 'skipped_no_actionable_node' });
      }

      const decision = classifyDiagnosticCodeForOrchestrator(target.diagnosticCode);
      const safeNodeSeg = sanitizeIdempotencySegment(target.nodeId);
      const attemptGen = target.attemptGeneration;

      if (decision.allowed && decision.category === 'transient') {
        const lastWorker = this.backend.getLastFailedWorkerId?.(projectId, runId, target.nodeId) ?? null;
        const alternate = canReassignToRemoteWorker(target.frozenPlacement)
          ? pickAlternateWorker(projection, lastWorker)
          : null;

        try {
          if (alternate) {
            await this.backend.reassignNode({
              projectId,
              runId,
              nodeId: target.nodeId,
              principal: auth.principal,
              idempotencyKey: `wk_reas_${safeNodeSeg}_g${attemptGen}`,
              expectedDecisionVersion: run.decisionVersion,
              expectedAttemptGeneration: attemptGen,
              overridePlacement: { mode: 'prefer', workerId: alternate.workerId },
              reason: `事件驱动自动改派：瞬时故障 (${decision.diagnosticCode})，改派至健康 Worker ${alternate.workerId}`,
            });
            return emit({
              projectId,
              runId,
              action: 'auto_reassigned',
              nodeId: target.nodeId,
              diagnosticCode: decision.diagnosticCode,
              targetWorkerId: alternate.workerId,
            });
          }

          await this.backend.retryNode({
            projectId,
            runId,
            nodeId: target.nodeId,
            principal: auth.principal,
            idempotencyKey: `wk_retry_${safeNodeSeg}_g${attemptGen}`,
            expectedDecisionVersion: run.decisionVersion,
            expectedAttemptGeneration: attemptGen,
            reason: `事件驱动自动重试：瞬时故障 (${decision.diagnosticCode})`,
          });
          return emit({
            projectId,
            runId,
            action: 'auto_retried',
            nodeId: target.nodeId,
            diagnosticCode: decision.diagnosticCode,
          });
        } catch (err) {
          const code = err instanceof TekonDomainError ? err.code : '';
          if (TRANSIENT_SETTLEMENT_WAIT_CODES.has(code)) {
            return emit({
              projectId,
              runId,
              action: 'skipped_waiting_settlement',
              nodeId: target.nodeId,
              diagnosticCode: decision.diagnosticCode,
              detail: `${code}: 等待远端退出或版本收敛后再处理。`,
            });
          }
          // Budget exhausted or non-retryable rejection -> fall through cleanly to human escalation!
          const escalationDetail = err instanceof Error ? err.message : String(err);
          const askRes = await this.backend.askHuman({
            projectId,
            runId,
            nodeId: target.nodeId,
            principal: auth.principal,
            idempotencyKey: `wk_esc_b_${safeNodeSeg}_g${attemptGen}`,
            expectedDecisionVersion: run.decisionVersion,
            questionText: `节点「${target.name}」发生瞬时故障（${decision.diagnosticCode}），自动重调度被控制面拦截（${code || escalationDetail.slice(0, 120)}），请人工决策如何继续。`,
            options: ['调整预算/配置后手动重试', '修订蓝图后继续', '取消任务'],
          });
          return emit({
            projectId,
            runId,
            action: 'escalated_to_human',
            nodeId: target.nodeId,
            diagnosticCode: decision.diagnosticCode,
            questionId: askRes.question?.id ?? null,
            detail: escalationDetail,
          });
        }
      }

      // Deterministic or unrecognized failure: NEVER retry or reassign — escalate to human via askHuman!
      const diagLabel = decision.diagnosticCode ?? 'unknown';
      const askRes = await this.backend.askHuman({
        projectId,
        runId,
        nodeId: target.nodeId,
        principal: auth.principal,
        idempotencyKey: `wk_esc_d_${safeNodeSeg}_g${attemptGen}`,
        expectedDecisionVersion: run.decisionVersion,
        questionText: `节点「${target.name}」因确定性故障（${diagLabel}）终止，主控禁止自动改派。${decision.reason}`,
        options: ['已修复环境/凭据，手动重试节点', '修订蓝图绕过该节点', '取消任务'],
      });
      return emit({
        projectId,
        runId,
        action: 'escalated_to_human',
        nodeId: target.nodeId,
        diagnosticCode: decision.diagnosticCode,
        questionId: askRes.question?.id ?? null,
      });
    } catch (err) {
      return emit({
        projectId,
        runId,
        action: 'error',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
