import { z } from 'zod';

import type { TekonRepositories } from '../db/repositories.js';
import type {
  WorkflowInstance,
  WorkflowPauseReason,
  WorkflowStatus,
} from '../types/domain.js';
import { TekonDomainError, WorkflowTerminalError } from './errors.js';

export const WORKFLOW_NODE_STATUSES = [
  'pending',
  'running',
  'awaiting-gate',
  'passed',
  'needs-revision',
  'blocked',
  'paused',
  'interrupted',
  'skipped',
  'failed',
] as const;

export const workflowNodeStatusSchema = z.enum(WORKFLOW_NODE_STATUSES);
export type WorkflowNodeStatus = z.infer<typeof workflowNodeStatusSchema>;

export const LEGAL_WORKFLOW_NODE_TRANSITIONS: Record<
  WorkflowNodeStatus,
  readonly WorkflowNodeStatus[]
> = {
  pending: ['running', 'skipped', 'blocked', 'failed'],
  running: [
    'awaiting-gate',
    'passed',
    'needs-revision',
    'blocked',
    'paused',
    'interrupted',
    'failed',
  ],
  'awaiting-gate': [
    'passed',
    'needs-revision',
    'blocked',
    'paused',
    'interrupted',
    'failed',
  ],
  'needs-revision': ['running', 'blocked', 'paused', 'interrupted', 'failed'],
  blocked: ['running', 'failed'],
  paused: ['running', 'interrupted', 'failed'],
  interrupted: ['running', 'failed'],
  passed: ['needs-revision'],
  skipped: [],
  // PD-17 步 3：failed 节点的唯一出口是显式 retry 回到 running；不放开
  // 其他转换，裸 resume 仍走终态拒绝，避免误复活。
  failed: ['running'],
};

export interface WorkflowNodeTransitionEntry {
  from: WorkflowNodeStatus;
  to: WorkflowNodeStatus;
  at: string;
  reason?: string;
}

export interface WorkflowNodeSnapshot {
  status: WorkflowNodeStatus;
  revision?: number;
  updatedAt?: string;
  history?: readonly WorkflowNodeTransitionEntry[];
}

export type NodeTransitionReason =
  | 'placement_blocked'
  | 'attention_resume_reprobe'
  | 'downstream_reset'
  | 'rework_pollution_reset'
  | 'worker_approval_wait'
  | 'queue_ttl_expired'
  | 'worker_attention'
  | 'user_pause'
  | 'budget_exceeded'
  | 'approve_checkpoint'
  | 'serial_promotion_finalize'
  | 'external_handoff_complete'
  | 'budget_resume_reset'
  | 'engine_reassign_queued'
  | 'worker_approval_granted'
  | 'engine_anchor_queued'
  | 'retry_node'
  | 'rework_target'
  | 'fallback_choice'
  | 'paused_reason_switch';

export type PausedReasonTransitionKind =
  | 'handoff_complete_confirm'
  | 'serial_promotion_confirm'
  | 'engine_reassign_approval'
  | 'escalate_worker_attention'
  | 'budget_stop_project'
  | 'engine_unanchored_terminal_consume'
  | 'engine_same_attempt_cancel_consume'
  | 'engine_conflict_cancel_consume'
  | 'legacy_v12_pause_reason_backfill';

const GUARDED_NODE_TRANSITIONS: Record<
  NodeTransitionReason,
  ReadonlyArray<readonly [WorkflowNodeStatus, WorkflowNodeStatus]>
> = {
  placement_blocked: [
    ['pending', 'blocked'],
    ['needs-revision', 'blocked'],
    ['interrupted', 'blocked'],
  ],
  attention_resume_reprobe: [['blocked', 'pending']],
  downstream_reset: [
    ['blocked', 'pending'],
    ['paused', 'pending'],
    ['pending', 'pending'],
    ['failed', 'pending'],
    ['interrupted', 'pending'],
    ['needs-revision', 'pending'],
    ['passed', 'pending'],
    ['skipped', 'pending'],
  ],
  rework_pollution_reset: [
    ['blocked', 'pending'],
    ['paused', 'pending'],
    ['pending', 'pending'],
    ['failed', 'pending'],
    ['interrupted', 'pending'],
    ['needs-revision', 'pending'],
    ['passed', 'pending'],
    ['skipped', 'pending'],
  ],
  worker_approval_wait: [
    ['pending', 'paused'],
    ['needs-revision', 'paused'],
    ['interrupted', 'paused'],
  ],
  queue_ttl_expired: [
    ['pending', 'paused'],
    ['needs-revision', 'paused'],
    ['interrupted', 'paused'],
  ],
  worker_attention: [
    ['pending', 'paused'],
    ['needs-revision', 'paused'],
    ['interrupted', 'paused'],
  ],
  user_pause: [
    ['pending', 'paused'],
    ['needs-revision', 'paused'],
    ['interrupted', 'paused'],
  ],
  budget_exceeded: [
    ['pending', 'paused'],
    ['needs-revision', 'paused'],
    ['interrupted', 'paused'],
  ],
  approve_checkpoint: [['paused', 'passed']],
  serial_promotion_finalize: [['paused', 'passed']],
  external_handoff_complete: [['paused', 'passed']],
  budget_resume_reset: [['paused', 'pending']],
  engine_reassign_queued: [['paused', 'pending']],
  worker_approval_granted: [['paused', 'pending']],
  engine_anchor_queued: [
    ['pending', 'pending'],
    ['needs-revision', 'pending'],
    ['interrupted', 'pending'],
  ],
  retry_node: [
    ['failed', 'needs-revision'],
    ['paused', 'needs-revision'],
    ['interrupted', 'needs-revision'],
    ['blocked', 'needs-revision'],
    ['needs-revision', 'needs-revision'],
  ],
  rework_target: [
    ['failed', 'needs-revision'],
    ['paused', 'needs-revision'],
    ['interrupted', 'needs-revision'],
    ['blocked', 'needs-revision'],
    ['needs-revision', 'needs-revision'],
    ['passed', 'needs-revision'],
  ],
  fallback_choice: [['paused', 'needs-revision']],
  paused_reason_switch: [['paused', 'paused']],
};

export interface WorkflowNodeTransitionOptions {
  at?: string;
  reason?: string;
  transitionReason?: NodeTransitionReason;
}

export function canTransitionWorkflowNode(
  from: WorkflowNodeStatus,
  to: WorkflowNodeStatus,
  transitionReason?: NodeTransitionReason,
): boolean {
  workflowNodeStatusSchema.parse(from);
  workflowNodeStatusSchema.parse(to);

  if (LEGAL_WORKFLOW_NODE_TRANSITIONS[from].includes(to)) {
    return true;
  }
  if (!transitionReason) {
    return false;
  }
  const guarded = GUARDED_NODE_TRANSITIONS[transitionReason];
  return guarded.some(([f, t]) => f === from && t === to);
}

export const canWorkflowTransition = canTransitionWorkflowNode;

export function assertWorkflowNodeTransition(
  from: WorkflowNodeStatus,
  to: WorkflowNodeStatus,
  transitionReason?: NodeTransitionReason,
): void {
  if (!canTransitionWorkflowNode(from, to, transitionReason)) {
    throw new Error(
      `illegal workflow transition: ${from} -> ${to}${transitionReason ? ` (${transitionReason})` : ''}`,
    );
  }
}

export const assertWorkflowTransition = assertWorkflowNodeTransition;

const ESCALATABLE_TO_WORKER_ATTENTION: ReadonlySet<WorkflowPauseReason> =
  new Set([
    'budget_exceeded',
    'user_pause',
    'awaiting_worker_approval',
    'queue_ttl_expired',
    'awaiting_external',
    'fallback_choice',
    'awaiting_serial_promotion',
  ]);

const BUDGET_PROJECTABLE_FROM: ReadonlySet<WorkflowPauseReason> = new Set([
  'awaiting_worker_approval',
  'worker_attention',
  'user_pause',
  'queue_ttl_expired',
  'budget_exceeded',
]);

const LEGACY_V12_BACKFILL_TARGETS: ReadonlySet<WorkflowPauseReason> = new Set([
  'awaiting_external',
  'worker_attention',
  'confirm_checkpoint',
  'fallback_choice',
  'user_pause',
  'budget_exceeded',
]);

export function assertPausedReasonTransition(
  fromReason: WorkflowPauseReason | null,
  toReason: WorkflowPauseReason,
  kind: PausedReasonTransitionKind,
  context?: { legacyPauseReasonUnclassified?: boolean },
): void {
  let ok = false;
  switch (kind) {
    case 'handoff_complete_confirm':
      ok = fromReason === 'awaiting_external' && toReason === 'confirm_checkpoint';
      break;
    case 'serial_promotion_confirm':
      ok =
        fromReason === 'awaiting_serial_promotion' &&
        toReason === 'confirm_checkpoint';
      break;
    case 'engine_reassign_approval':
      ok =
        fromReason === 'worker_attention' &&
        toReason === 'awaiting_worker_approval';
      break;
    case 'escalate_worker_attention':
      ok =
        fromReason !== null &&
        fromReason !== 'confirm_checkpoint' &&
        ESCALATABLE_TO_WORKER_ATTENTION.has(fromReason) &&
        toReason === 'worker_attention';
      break;
    case 'budget_stop_project':
      ok =
        fromReason !== null &&
        BUDGET_PROJECTABLE_FROM.has(fromReason) &&
        toReason === 'budget_exceeded';
      break;
    case 'engine_unanchored_terminal_consume':
    case 'engine_same_attempt_cancel_consume':
    case 'engine_conflict_cancel_consume':
      ok = fromReason === 'worker_attention' && toReason === 'worker_attention';
      break;
    case 'legacy_v12_pause_reason_backfill':
      ok =
        fromReason === null &&
        context?.legacyPauseReasonUnclassified === true &&
        LEGACY_V12_BACKFILL_TARGETS.has(toReason);
      break;
  }
  if (!ok) {
    throw new TekonDomainError(
      'ILLEGAL_PAUSED_REASON_TRANSITION',
      `ILLEGAL_PAUSED_REASON_TRANSITION: ${String(fromReason)} -> ${toReason} (${kind})`,
      409,
      { fromReason, toReason, kind },
    );
  }
}

export function transitionWorkflowNode<T extends WorkflowNodeSnapshot>(
  current: T,
  to: WorkflowNodeStatus,
  options: WorkflowNodeTransitionOptions = {},
): T & {
  status: WorkflowNodeStatus;
  revision: number;
  updatedAt: string;
  history: WorkflowNodeTransitionEntry[];
} {
  assertWorkflowNodeTransition(current.status, to, options.transitionReason);

  const at = options.at ?? new Date().toISOString();
  const revision =
    to === 'needs-revision'
      ? (current.revision ?? 0) + 1
      : (current.revision ?? 0);
  const entry: WorkflowNodeTransitionEntry = {
    from: current.status,
    to,
    at,
    ...(options.reason ? { reason: options.reason } : {}),
  };

  return {
    ...current,
    status: to,
    revision,
    updatedAt: at,
    history: [...(current.history ?? []), entry],
  };
}

// ---------------------------------------------------------------------------
// Workflow instance (run-level) state machine
// ---------------------------------------------------------------------------

export const LEGAL_WORKFLOW_TRANSITIONS: Record<
  WorkflowStatus,
  readonly WorkflowStatus[]
> = {
  pending: ['running', 'cancelled'],
  running: [
    'paused',
    'blocked',
    'passed',
    'failed',
    'interrupted',
    'cancelled',
  ],
  paused: ['running', 'blocked', 'cancelled'],
  blocked: ['running', 'failed', 'cancelled'],
  interrupted: ['running', 'failed', 'cancelled'],
  passed: [],
  // PD-17 步 3：failed 运行只能经显式 retry 回到 running；isTerminalWorkflowStatus
  // 仍把它列为终态，所以裸 resume 继续拒绝，只有 retryRun 走这条开口。
  failed: ['running'],
  cancelled: [],
};

const TERMINAL_WORKFLOW_STATUSES: ReadonlySet<WorkflowStatus> = new Set([
  'passed',
  'failed',
  'cancelled',
]);

export function isTerminalWorkflowStatus(status: WorkflowStatus): boolean {
  return TERMINAL_WORKFLOW_STATUSES.has(status);
}

export function canTransitionWorkflowInstance(
  from: WorkflowStatus,
  to: WorkflowStatus,
): boolean {
  return LEGAL_WORKFLOW_TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertWorkflowInstanceTransition(
  from: WorkflowStatus,
  to: WorkflowStatus,
): void {
  if (!canTransitionWorkflowInstance(from, to)) {
    throw new Error(
      `illegal workflow instance transition: ${from} -> ${to}`,
    );
  }
}

/**
 * M2: idempotent terminal writer — the single entry point for writing a
 * workflow run to a terminal status (passed/failed/cancelled).
 *
 * Behavior:
 * 1. Re-read the instance; not found → throw.
 * 2. Already in the target status → `{written: false}` (no db write, no
 *    audit, no validator).
 * 3. Already in a *different* terminal status → WorkflowTerminalError
 *    (never a generic assert error, so callers can converge cancel-vs-
 *    complete races cleanly).
 * 4. MUST-FIX1: `paused -> passed` returns `{written: false}` — a
 *    concurrent pause won the race; the run stays paused for resume.
 * 5. Otherwise assert the transition, then CAS-write with the re-read
 *    `from` status (Gap A). `changes=0` means another writer won the
 *    race: re-read and re-judge from step 1, up to 3 attempts.
 */
export async function writeWorkflowTerminal(
  repositories: TekonRepositories,
  runId: string,
  to: 'passed' | 'failed' | 'cancelled',
  currentNodeId?: string | null,
): Promise<{ written: boolean; workflow: WorkflowInstance }> {
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const current = await repositories.getWorkflowInstance(runId);
    if (!current) {
      throw new Error(`workflow instance not found: ${runId}`);
    }
    const from = current.status;

    if (from === to) {
      return { written: false, workflow: current };
    }
    if (TERMINAL_WORKFLOW_STATUSES.has(from)) {
      throw new WorkflowTerminalError(runId, from);
    }
    // MUST-FIX1: concurrent pause won; leave the run paused for resume.
    if (from === 'paused' && to === 'passed') {
      return { written: false, workflow: current };
    }

    assertWorkflowInstanceTransition(from, to);

    const result = await repositories.casWorkflowInstanceStatus(
      runId,
      from,
      to,
      currentNodeId,
    );
    if (result.changed && result.workflow) {
      return { written: true, workflow: result.workflow };
    }
    // CAS lost the race (changes=0): re-read and re-judge.
  }

  // All attempts conflicted: another writer terminated (or paused) the run.
  const latest = await repositories.getWorkflowInstance(runId);
  if (latest) {
    if (latest.status === to) {
      return { written: false, workflow: latest };
    }
    if (TERMINAL_WORKFLOW_STATUSES.has(latest.status)) {
      throw new WorkflowTerminalError(runId, latest.status);
    }
    if (latest.status === 'paused' && to === 'passed') {
      return { written: false, workflow: latest };
    }
    throw new WorkflowTerminalError(runId, latest.status);
  }
  throw new Error(`workflow instance not found: ${runId}`);
}
