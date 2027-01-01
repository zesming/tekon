import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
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
  /** Whether ask_human already succeeded for this generation, including before restart. */
  hasEscalated?(projectId: string, runId: string, key: string): boolean;
  findAlternateWorkerId?(input: {
    projectId: string;
    runId: string;
    nodeId: string;
    attemptGeneration: number;
  }): string | null;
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
  'NODE_REMOTE_JOB_ACTIVE',
  'NODE_OWNERSHIP_ACTIVE',
  'REMOTE_STOP_IN_FLIGHT',
  'WORKER_BUDGET_SETTLEMENT_PENDING',
  'WORKER_BUDGET_RESERVATION_ACTIVE',
  'WORKER_ADJUSTMENT_SETTLEMENT_PENDING',
  'WORKER_REASSIGN_INTENT_PENDING',
  'WRITEBACK_COMMIT_PENDING',
  'CHECKPOINT_STALE',
  'ATTEMPT_GENERATION_STALE',
]);

function isActionableNode(node: OrchestratorStatusProjection['nodes'][number]): boolean {
  if (node.status === 'failed' || node.status === 'interrupted') {
    return true;
  }
  if ((node.status === 'paused' || node.status === 'blocked') && node.pauseReason === 'worker_attention') {
    return true;
  }
  return false;
}

function wakeupKey(runId: string, node: OrchestratorStatusProjection['nodes'][number]): string {
  const id = createHash('sha256')
    .update(JSON.stringify([runId, node.nodeId]))
    .digest('hex');
  return `${id}_g${node.attemptGeneration}`;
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
  // Settlement and remote reconciliation may emit inside the project lifecycle lock.
  // Each notification starts an independent command that acquires that lock normally.
  private readonly runOutsidePublisher = AsyncLocalStorage.snapshot();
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
    void this.runOutsidePublisher(() => this.evaluateNow(trigger));
  }

  /**
   * Awaits a complete evaluation cycle for `(projectId, runId)` (used by startup sweep & tests).
   */
  async evaluateNow(trigger: WakeupTriggerContext): Promise<WakeupDecisionOutcome> {
    const key = `${trigger.projectId}:${trigger.runId}`;
    while (this.activeKeys.has(key)) {
      await this.waitForIdle(key);
    }
    this.activeKeys.add(key);
    try {
      return await this.runSingleEvaluation(trigger);
    } finally {
      this.activeKeys.delete(key);
      const next = this.pendingTriggers.get(key);
      if (next) {
        this.pendingTriggers.delete(key);
        void this.evaluateNow(next);
      } else {
        this.notifyWaiters(key);
      }
    }
  }

  async waitForIdle(key: string): Promise<void> {
    if (!this.activeKeys.has(key)) return;
    await new Promise<void>((resolve) => {
      const list = this.waiters.get(key) ?? [];
      list.push(resolve);
      this.waiters.set(key, list);
    });
  }

  async waitForAllIdle(): Promise<void> {
    while (this.activeKeys.size > 0) {
      await Promise.all([...this.activeKeys].map((key) => this.waitForIdle(key)));
    }
  }

  private notifyWaiters(key: string): void {
    const list = this.waiters.get(key);
    if (list) {
      this.waiters.delete(key);
      for (const fn of list) fn();
    }
  }

  private async runSingleEvaluation(trigger: WakeupTriggerContext): Promise<WakeupDecisionOutcome> {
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

      const target = projection.nodes.find(
        (node) =>
          isActionableNode(node) &&
          !this.backend.hasEscalated?.(projectId, runId, `wk_esc_${wakeupKey(runId, node)}`),
      );
      if (!target) {
        return emit({ projectId, runId, action: 'skipped_no_actionable_node' });
      }

      const decision = classifyDiagnosticCodeForOrchestrator(target.diagnosticCode);
      const key = wakeupKey(runId, target);
      const attemptGen = target.attemptGeneration;

      if (decision.allowed && decision.category === 'transient') {
        const alternate =
          target.frozenPlacement?.mode === 'prefer'
            ? this.backend.findAlternateWorkerId?.({
                projectId,
                runId,
                nodeId: target.nodeId,
                attemptGeneration: attemptGen,
              })
            : null;

        try {
          if (alternate) {
            await this.backend.reassignNode({
              projectId,
              runId,
              nodeId: target.nodeId,
              principal: auth.principal,
              idempotencyKey: `wk_reas_${key}`,
              expectedDecisionVersion: run.decisionVersion,
              expectedAttemptGeneration: attemptGen,
              overridePlacement: { mode: 'prefer', workerId: alternate },
              reason: `事件驱动自动改派：瞬时故障 (${decision.diagnosticCode})，改派至健康 Worker ${alternate}`,
            });
            return emit({
              projectId,
              runId,
              action: 'auto_reassigned',
              nodeId: target.nodeId,
              diagnosticCode: decision.diagnosticCode,
              targetWorkerId: alternate,
            });
          }

          await this.backend.retryNode({
            projectId,
            runId,
            nodeId: target.nodeId,
            principal: auth.principal,
            idempotencyKey: `wk_retry_${key}`,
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
          if (code === 'RUN_BUDGET_EXCEEDED') {
            const latest = await this.backend.queryRunProjection({
              projectId,
              runId,
              principal: auth.principal,
            });
            if (latest?.budget?.budgetStopActive || latest?.run.pauseReason === 'budget_exceeded') {
              return emit({ projectId, runId, action: 'skipped_no_actionable_node' });
            }
          }
          // A soft budget rejection or unverified process exit requires a human decision.
          const escalationDetail = err instanceof Error ? err.message : String(err);
          const askRes = await this.backend.askHuman({
            projectId,
            runId,
            nodeId: target.nodeId,
            principal: auth.principal,
            idempotencyKey: `wk_esc_${key}`,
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
        idempotencyKey: `wk_esc_${key}`,
        expectedDecisionVersion: run.decisionVersion,
        questionText: `节点「${target.name}」因确定性故障（${diagLabel}）终止，主控禁止自动改派。${decision.reason}`,
        options: ['已修复环境/凭据，手动重试节点', '提交修订供人工确认', '取消任务'],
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
