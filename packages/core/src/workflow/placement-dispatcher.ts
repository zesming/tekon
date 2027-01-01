import {
  normalizePlacementLabels,
  validateNodePlacement,
  type NodeExecutionTarget,
  type NodePlacement,
  type NodeWorkspace,
} from '../types/domain.js';
import type { HubPrincipal } from '../hub/principal-store.js';
import type { WorkerJobRecord } from '../worker/worker-jobs.js';
import type { HubWorkerRecord } from '../worker/worker-registry.js';
import type { WorkerRouteDecision, WorkerRouteRequest } from '../worker/worker-router.js';

export type PlacementBlockedReasonCode =
  | 'WORKER_OFFLINE'
  | 'WORKER_AT_CAPACITY'
  | 'CAPABILITY_OR_LABEL_MISMATCH'
  | 'NO_MATCHING_WORKER'
  | 'LOCAL_FALLBACK_INCOMPATIBLE'
  | 'INPLACE_FORBIDDEN'
  | 'GIT_PROBE_FAILED';

export function formatPlacementBlockedMessage(
  mode: 'local' | 'pin' | 'prefer',
  reasonCode: PlacementBlockedReasonCode,
  detail: string,
): string {
  const safeDetail = detail.replace(/\s+/gu, ' ').trim().slice(0, 300);
  return `PLACEMENT_BLOCKED:${mode}:${reasonCode}:${safeDetail}`;
}

export function parsePlacementBlockedMessage(
  message: string | null | undefined,
): { mode: 'local' | 'pin' | 'prefer'; reasonCode: PlacementBlockedReasonCode; detail: string } | null {
  if (!message || !message.startsWith('PLACEMENT_BLOCKED:')) return null;
  const parts = message.split(':');
  if (parts.length < 4) return null;
  const mode = parts[1];
  const reasonCode = parts[2] as PlacementBlockedReasonCode;
  if (mode !== 'local' && mode !== 'pin' && mode !== 'prefer') return null;
  return {
    mode,
    reasonCode,
    detail: parts.slice(3).join(':'),
  };
}

/**
 * Pure core bridge interface implemented by Hub (in-process via ApiCaller.internal)
 * so `@tekon/core` WorkbenchRuntime never imports `@tekon/web` directly.
 */
export interface PlacementHubBridge {
  readonly projectId: string;
  readonly workspaceDbId: string;
  readonly hubTrustZone?: string;
  getWorkerTrustZone?(workerId: string): string | null;
  routeWorker(req: WorkerRouteRequest): WorkerRouteDecision | Promise<WorkerRouteDecision>;
  enqueueEngineJob(input: {
    projectId: string;
    workspaceDbId: string;
    runId: string;
    nodeId: string;
    attemptGeneration: number;
    expectedRunExecutionEpoch: number;
    driver?: string | null;
    targetWorkerId?: string | null;
    placement: NodePlacement;
    requiresCapabilities?: string[];
    requiresWrite?: boolean;
    targetOs?: string | null;
    crossBoundaryApproved?: boolean;
    approvedWorkerId?: string | null;
    queueTtlMs?: number | null;
    noProgressTimeoutMs?: number | null;
    writebackRequired?: boolean;
    writebackSourceCommit?: string | null;
    writebackWriteScope?: string[];
    verifiedWriteScopeSha256?: string | null;
    payload: Record<string, unknown>;
    actor?: HubPrincipal;
  }): { job: WorkerJobRecord; created: boolean } | Promise<{ job: WorkerJobRecord; created: boolean }>;
  findEngineJobByDispatchKey(
    dispatchKey: string,
  ): WorkerJobRecord | null | Promise<WorkerJobRecord | null>;
  commitEngineJobAnchor(input: {
    jobId: string;
    attempt: number;
  }): boolean | Promise<boolean>;
  cancelUnanchoredEngineJob?(input: {
    jobId: string;
    attempt: number;
    reason?: string;
  }): boolean | Promise<boolean>;
  getWorkerJob(jobId: string): WorkerJobRecord | null | Promise<WorkerJobRecord | null>;
  getWorkerAttempt?(
    jobId: string,
    attempt: number,
  ):
    | {
        requiresApproval: boolean;
        stopRequestedGeneration: number | null;
        stopExitVerified: boolean;
        operatorExitAckedAt: string | null;
        diagnosticCode?: string | null;
      }
    | null
    | Promise<{
        requiresApproval: boolean;
        stopRequestedGeneration: number | null;
        stopExitVerified: boolean;
        operatorExitAckedAt: string | null;
        diagnosticCode?: string | null;
      } | null>;
  listWorkerJobsForRun(
    projectId: string,
    runId: string,
  ): WorkerJobRecord[] | Promise<WorkerJobRecord[]>;
  freezeQueuedJobsForRun(input: {
    projectId: string;
    runId: string;
    freezeEpoch: number;
    frozenAtIso?: string | null;
    reblockAtIso?: string | null;
    reblockCandidatesIso?: readonly string[] | null;
    excludeHandoffClaims?: boolean;
  }): string[] | Promise<string[]>;
  unfreezeQueuedJobsForRun(input: {
    projectId: string;
    runId: string;
    freezeEpoch: number;
    frozenAtIso?: string | null;
    reblockCandidatesIso?: readonly string[] | null;
    onlyHandoffClaims?: boolean;
  }): string[] | Promise<string[]>;
  cancelJobsForRun(input: {
    projectId: string;
    runId: string;
    cancelSource: 'operator' | 'budget';
    stopGeneration?: number | null;
    reason?: string;
    initiatedBy?: { principalId: string; principalKind: string };
  }):
    | { cancelledJobIds: string[]; skippedPendingJobIds: string[] }
    | Promise<{ cancelledJobIds: string[]; skippedPendingJobIds: string[] }>;
  flushOutboxForRun?(projectId: string, runId: string): Promise<void>;
  verifyJobAttemptsBudgetSettled?(
    jobId: string,
    options?: { requirePhysicalExitVerified?: boolean },
  ):
    | { ok: true }
    | { ok: false; code: string; reason: string }
    | Promise<{ ok: true } | { ok: false; code: string; reason: string }>;
}

export interface LocalEligibilityCheckInput {
  targetOs?: string;
  driver?: string | null;
  requiresCapabilities?: string[];
}

export interface ResolveNodePlacementInput {
  projectId: string;
  executionTarget?: NodeExecutionTarget;
  placement?: NodePlacement;
  workspace?: NodeWorkspace;
  driver?: string | null;
  requiresCapabilities?: string[];
  requiresWrite?: boolean;
  writebackRequired?: boolean;
  noProgressTimeoutMs?: number;
  hubBridge?: PlacementHubBridge | null;
  checkLocalEligibility?: (
    input: LocalEligibilityCheckInput,
  ) => { ok: boolean; reason?: string } | Promise<{ ok: boolean; reason?: string }>;
}

export type PlacementResolutionResult =
  | {
      target: 'external_handoff';
      reason: string;
    }
  | {
      target: 'local';
      allowImplicitExternalHandoff: boolean;
      reason: string;
    }
  | {
      target: 'remote_worker';
      worker: HubWorkerRecord;
      crossBoundaryApprovalRequired: boolean;
      reason: string;
    }
  | {
      target: 'placement_blocked';
      mode: 'local' | 'pin' | 'prefer';
      reasonCode: PlacementBlockedReasonCode;
      detail: string;
      attentionMessage: string;
    };

function classifyRouteBlockedCode(reason: string): PlacementBlockedReasonCode {
  if (/离线|状态为|租约已过期|不可用/u.test(reason)) return 'WORKER_OFFLINE';
  if (/满载/u.test(reason)) return 'WORKER_AT_CAPACITY';
  if (/标签|能力|执行器|只读|系统为|协议/u.test(reason)) return 'CAPABILITY_OR_LABEL_MISMATCH';
  return 'NO_MATCHING_WORKER';
}

/**
 * 5-Level `placement × executionTarget` Placement Dispatcher (tech.md §2.1):
 * 1. `executionTarget === 'external' | 'human'` -> P1-A external handoff (highest priority)
 * 2. `placement === undefined` -> local execution with legacy implicit external handoff preserved
 * 3. `placement.mode === 'local'` -> strict local execution (disables implicit external handoff!)
 * 4. `placement.mode === 'prefer'` -> remote Worker first; fallback to local ONLY if local satisfies
 *    OS/driver/requires; if BOTH unavailable -> `placement_blocked` (`PLACEMENT_BLOCKED:prefer:...`), NEVER P1-A!
 * 5. `placement.mode === 'pin'` -> remote Worker ONLY with hard `requiredLabels` + `execution_token_v1`;
 *    if unavailable -> `placement_blocked` (`PLACEMENT_BLOCKED:pin:...`), NEVER P1-A!
 */
export async function resolveNodePlacement(
  input: ResolveNodePlacementInput,
): Promise<PlacementResolutionResult> {
  // Priority 1: Explicit external/human executionTarget always wins
  if (input.executionTarget === 'external' || input.executionTarget === 'human') {
    return {
      target: 'external_handoff',
      reason: `节点显式声明 executionTarget=${input.executionTarget}，走 P1-A 外部交接。`,
    };
  }

  // Priority 2: Undeclared placement -> default local with legacy compatibility
  if (!input.placement) {
    return {
      target: 'local',
      allowImplicitExternalHandoff: true,
      reason: '未声明 placement，默认本机执行并保持既有兼容行为。',
    };
  }

  const placement = input.placement;

  // Priority 3: Explicit local placement -> strict local (checks OS/driver/requires, ZERO implicit external handoff! Closes B-MF-03!)
  if (placement.mode === 'local') {
    if (placement.targetOs && placement.targetOs.toLowerCase() !== process.platform.toLowerCase()) {
      const detail = `显式 local 节点的 targetOs (${placement.targetOs}) 与本机 OS (${process.platform}) 不匹配。`;
      return {
        target: 'placement_blocked',
        mode: 'local',
        reasonCode: 'LOCAL_FALLBACK_INCOMPATIBLE',
        detail,
        attentionMessage: formatPlacementBlockedMessage('local', 'LOCAL_FALLBACK_INCOMPATIBLE', detail),
      };
    }
    if (input.checkLocalEligibility) {
      const localCheck = await input.checkLocalEligibility({
        targetOs: placement.targetOs,
        driver: input.driver,
        requiresCapabilities: input.requiresCapabilities,
      });
      if (!localCheck.ok) {
        const detail = localCheck.reason ?? '显式 local 节点所需本机驱动或能力不满足。';
        return {
          target: 'placement_blocked',
          mode: 'local',
          reasonCode: 'LOCAL_FALLBACK_INCOMPATIBLE',
          detail,
          attentionMessage: formatPlacementBlockedMessage('local', 'LOCAL_FALLBACK_INCOMPATIBLE', detail),
        };
      }
    }
    return {
      target: 'local',
      allowImplicitExternalHandoff: false,
      reason: '显式声明 placement.mode=local，严格本机执行且禁用隐式外部交接。',
    };
  }

  // Validate placement invariants (e.g. in-place remote forbidden, pin constraint present)
  try {
    validateNodePlacement(placement, {
      workspace: input.workspace,
      requires: input.requiresCapabilities,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const reasonCode: PlacementBlockedReasonCode = detail.includes('WORKER_INPLACE_FORBIDDEN')
      ? 'INPLACE_FORBIDDEN'
      : 'CAPABILITY_OR_LABEL_MISMATCH';
    return {
      target: 'placement_blocked',
      mode: placement.mode,
      reasonCode,
      detail,
      attentionMessage: formatPlacementBlockedMessage(placement.mode, reasonCode, detail),
    };
  }

  const normalizedLabels = normalizePlacementLabels(placement.preferredLabels ?? []);
  const routeReq: WorkerRouteRequest = {
    projectId: input.projectId,
    ...(placement.workerId ? { targetWorkerId: placement.workerId } : {}),
    ...(placement.targetOs ? { targetOs: placement.targetOs } : {}),
    ...(input.driver ? { driver: input.driver } : {}),
    ...(input.requiresCapabilities?.length
      ? { requiresCapabilities: input.requiresCapabilities }
      : {}),
    ...(placement.mode === 'pin'
      ? { requiredLabels: normalizedLabels }
      : { preferredLabels: normalizedLabels }),
    requireExecutionTokenV1: true,
    requiresWrite: Boolean(input.requiresWrite),
    writebackRequired: Boolean(input.writebackRequired),
    noProgressTimeoutMs: placement.noProgressTimeoutMs ?? input.noProgressTimeoutMs ?? 0,
    hubTrustZone: input.hubBridge?.hubTrustZone,
  };

  let decision: WorkerRouteDecision | null = null;
  if (input.hubBridge) {
    decision = await input.hubBridge.routeWorker(routeReq);
  }

  if (decision && decision.placement === 'worker' && decision.worker) {
    return {
      target: 'remote_worker',
      worker: decision.worker,
      crossBoundaryApprovalRequired: decision.crossBoundaryApprovalRequired,
      reason: decision.reason,
    };
  }

  // Priority 5: `pin` NEVER falls back to local or P1-A external handoff!
  if (placement.mode === 'pin') {
    const detail = decision?.reason ?? 'Hub Worker 调度桥未连接或无可用匹配远端 Worker。';
    const reasonCode = decision ? classifyRouteBlockedCode(decision.reason) : 'NO_MATCHING_WORKER';
    return {
      target: 'placement_blocked',
      mode: 'pin',
      reasonCode,
      detail,
      attentionMessage: formatPlacementBlockedMessage('pin', reasonCode, detail),
    };
  }

  // Priority 4: `prefer` -> check local OS/driver/capabilities before falling back to local
  if (placement.targetOs && placement.targetOs.toLowerCase() !== process.platform.toLowerCase()) {
    const detail = `远端不可用且本机 OS (${process.platform}) 不匹配 prefer.targetOs (${placement.targetOs})。`;
    return {
      target: 'placement_blocked',
      mode: 'prefer',
      reasonCode: 'LOCAL_FALLBACK_INCOMPATIBLE',
      detail,
      attentionMessage: formatPlacementBlockedMessage('prefer', 'LOCAL_FALLBACK_INCOMPATIBLE', detail),
    };
  }
  if (input.checkLocalEligibility) {
    const localCheck = await input.checkLocalEligibility({
      targetOs: placement.targetOs,
      driver: input.driver,
      requiresCapabilities: input.requiresCapabilities,
    });
    if (!localCheck.ok) {
      const detail =
        localCheck.reason ??
        `远端不可用且本机能力不满足 prefer 节点需求。`;
      return {
        target: 'placement_blocked',
        mode: 'prefer',
        reasonCode: 'LOCAL_FALLBACK_INCOMPATIBLE',
        detail,
        attentionMessage: formatPlacementBlockedMessage('prefer', 'LOCAL_FALLBACK_INCOMPATIBLE', detail),
      };
    }
  }

  return {
    target: 'local',
    allowImplicitExternalHandoff: false,
    reason: 'prefer 模式无可用匹配远端 Worker，本机满足要求，自动回退至本机执行。',
  };
}

export function createPlacementDispatcher(bridge: PlacementHubBridge | null) {
  return {
    bridge,
    resolve(input: Omit<ResolveNodePlacementInput, 'hubBridge' | 'projectId'> & { projectId?: string }) {
      return resolveNodePlacement({
        ...input,
        projectId: input.projectId ?? bridge?.projectId ?? '',
        hubBridge: bridge,
      });
    },
  };
}

export type PlacementDispatcher = ReturnType<typeof createPlacementDispatcher>;
