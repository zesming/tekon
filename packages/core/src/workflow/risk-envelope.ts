import type {
  NodeContextMode,
  NodeExecutionTarget,
  NodePlacement,
  NodeWorkspace,
} from '../types/domain.js';
import type { FallbackPolicy } from './failover-executor.js';
import { normalizeWriteScopePattern } from './write-scope.js';

const GLOB_META = /[*?[\]{}]/u;

export type RiskEnvelopeViolationCode =
  | 'NO_CONFIRMED_BASELINE'
  | 'COMPLETED_NODE_MUTATED'
  | 'WRITE_PERMISSION_ESCALATED'
  | 'WRITE_SCOPE_EXPANDED'
  | 'EXECUTOR_ADDED'
  | 'TRUST_ZONE_ADDED'
  | 'EXECUTION_CONSTRAINT_DOWNGRADED'
  | 'GATE_DOWNGRADED'
  | 'DIAGNOSTIC_NOT_RETRYABLE'
  | 'REASSIGNMENT_REVIEW_REQUIRED'
  | 'NODE_REMOTE_JOB_UNVERIFIED'
  | 'BUDGET_EXCEEDED';

export interface RiskEnvelopeViolation {
  code: RiskEnvelopeViolationCode;
  nodeId?: string;
  message: string;
}

export interface EnvelopeNodeSpec {
  /** Logical blueprint node ID (e.g. `n1`, without `${runId}_` prefix). */
  id: string;
  roleId: string;
  workspace: NodeWorkspace;
  driver: string;
  model?: string;
  effort?: string;
  requires?: string[];
  writeScope?: string[];
  placement?: NodePlacement;
  dependsOn: string[];
  merge?: boolean;
  confirmAfter?: boolean;
  executionTarget?: NodeExecutionTarget;
  fallbackPolicy?: FallbackPolicy;
  fallbackDrivers?: string[];
  contextMode?: NodeContextMode;
  docKey?: string;
  expectedDoc?: string;
  /** Trust zone captured when a human confirmed the baseline. */
  workerTrustZone?: string | null;
}

export interface PersistedNodeProtectionInfo {
  /** Persisted DB node ID (e.g. `${runId}_n1`). */
  id: string;
  /** Logical blueprint node ID (e.g. `n1`). */
  blueprintNodeId: string;
  status: string;
  pauseReason: string | null;
  active: boolean;
  /** Current effective persisted execution definition, when available. */
  persistedSpec?: Omit<EnvelopeNodeSpec, 'id' | 'workerTrustZone'>;
}

export interface RemainingEnvelopeBudget {
  stopped: boolean;
  /** Remaining attempts allowed (null/undefined if unbounded). */
  remainingAttempts?: number | null;
  /** Max concurrent parallel layer width (null/undefined if unbounded). */
  maxFanOut?: number | null;
}

export interface RiskEnvelopeEvaluationResult {
  monotonic: boolean;
  violations: RiskEnvelopeViolation[];
}

const PROTECTED_PAUSE_REASONS = new Set([
  'awaiting_external',
  'confirm_checkpoint',
  'awaiting_worker_approval',
  'awaiting_serial_promotion',
  'fallback_choice',
]);

/**
 * Returns true if a persisted node must remain immutable across runtime blueprint revisions
 * (already passed, currently running/active, or waiting on an active human gate).
 */
export function isPersistedNodeProtected(node: PersistedNodeProtectionInfo): boolean {
  if (node.active) return true;
  if (node.status === 'passed' || node.status === 'running' || node.status === 'needs-revision') {
    return true;
  }
  if (node.status === 'paused' && node.pauseReason && PROTECTED_PAUSE_REASONS.has(node.pauseReason)) {
    return true;
  }
  return false;
}

/**
 * Strips `${runId}_` prefix from a persisted node ID to obtain its logical blueprint node ID.
 */
export function toLogicalBlueprintNodeId(runId: string, nodeId: string): string {
  const prefix = `${runId}_`;
  return nodeId.startsWith(prefix) ? nodeId.slice(prefix.length) : nodeId;
}

/**
 * Conservative fail-closed subset check for writeScope patterns:
 * returns true ONLY when `candidateRaw` is provably contained within at least one pattern in `baselinePatterns`.
 */
export function isWriteScopePatternCovered(candidateRaw: string, baselinePatterns: string[]): boolean {
  let candidate: string;
  try {
    candidate = normalizeWriteScopePattern(candidateRaw);
  } catch {
    return false;
  }

  for (const baseRaw of baselinePatterns) {
    let base: string;
    try {
      base = normalizeWriteScopePattern(baseRaw);
    } catch {
      continue;
    }
    if (candidate === base) {
      return true;
    }
    // Case 1: Baseline is a pure static directory/file prefix (no glob metacharacters) ->
    // covers any candidate strictly under `base/`.
    if (!GLOB_META.test(base)) {
      if (candidate.startsWith(`${base}/`)) {
        return true;
      }
      continue;
    }
    // Case 2: Baseline is `<staticDir>/**` where `<staticDir>` has NO glob metacharacters ->
    // covers `<staticDir>` and any candidate under `<staticDir>/`.
    if (base.endsWith('/**')) {
      const staticDir = base.slice(0, -3);
      if (staticDir.length > 0 && !GLOB_META.test(staticDir)) {
        if (candidate === staticDir || candidate.startsWith(`${staticDir}/`)) {
          return true;
        }
      }
    }
  }
  return false;
}

function normalizeScopeList(scope?: string[]): string[] {
  if (!scope || scope.length === 0) return [];
  return scope
    .map((s) => {
      try {
        return normalizeWriteScopePattern(s);
      } catch {
        return s.trim();
      }
    })
    .sort();
}

function sameStringArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizePlacementSignature(p?: NodePlacement): string {
  if (!p) return 'local';
  const labels = p.preferredLabels ? [...p.preferredLabels].sort() : [];
  return JSON.stringify({
    mode: p.mode,
    workerId: p.workerId ?? null,
    targetOs: p.targetOs ?? null,
    preferredLabels: labels,
    queueTtlMs: p.queueTtlMs,
    noProgressTimeoutMs: p.noProgressTimeoutMs,
  });
}

function executionTarget(node: Pick<EnvelopeNodeSpec, 'executionTarget'>): NodeExecutionTarget {
  return node.executionTarget ?? 'local';
}

function fallbackPolicy(node: Pick<EnvelopeNodeSpec, 'fallbackPolicy'>): FallbackPolicy {
  return node.fallbackPolicy ?? 'cross_provider';
}

// Snapshot the potential cross-provider set, independent of transient probe readiness.
export function automaticFallbackDrivers(
  driver: string,
  policy: FallbackPolicy | undefined,
  fallbacks: { driver: string }[] = [],
): string[] {
  if (policy && policy !== 'cross_provider') return [];
  return [...new Set(fallbacks.map((f) => f.driver).filter((d) => d !== driver))].sort();
}

const FALLBACK_RESTRICTION: Record<FallbackPolicy, number> = {
  cross_provider: 0,
  same_provider: 1,
  ask: 2,
  pin: 3,
};

function isNodeDescendantOf(
  nodeId: string,
  ancestorId: string,
  nodesById: Map<string, EnvelopeNodeSpec>,
): boolean {
  const visited = new Set<string>();
  const pending = [...(nodesById.get(nodeId)?.dependsOn ?? [])];
  while (pending.length > 0) {
    const dependencyId = pending.pop()!;
    if (dependencyId === ancestorId) return true;
    if (visited.has(dependencyId)) continue;
    visited.add(dependencyId);
    pending.push(...(nodesById.get(dependencyId)?.dependsOn ?? []));
  }
  return false;
}

/** Checks the persisted definitions of nodes whose execution facts are protected. */
export function protectedNodeViolations(
  persistedNodes: PersistedNodeProtectionInfo[],
  candidateNodes: EnvelopeNodeSpec[],
  baselineNodes?: EnvelopeNodeSpec[] | null,
): RiskEnvelopeViolation[] {
  const violations: RiskEnvelopeViolation[] = [];
  const candidateById = new Map(candidateNodes.map((node) => [node.id, node]));
  const baselineById = new Map((baselineNodes ?? []).map((node) => [node.id, node]));

  for (const persisted of persistedNodes) {
    if (!isPersistedNodeProtected(persisted)) continue;
    const logicalId = persisted.blueprintNodeId;
    const candidate = candidateById.get(logicalId);
    const reference = persisted.persistedSpec ?? baselineById.get(logicalId);
    if (!candidate || !reference) {
      violations.push({
        code: 'COMPLETED_NODE_MUTATED',
        nodeId: logicalId,
        message: candidate
          ? `受保护节点 '${logicalId}' 缺少可验证的执行定义，需人工审阅。`
          : `受保护节点 '${logicalId}'（状态 ${persisted.status}）不可被删除。`,
      });
      continue;
    }

    const changed =
      candidate.roleId !== reference.roleId ||
      candidate.contextMode !== reference.contextMode ||
      candidate.docKey !== reference.docKey ||
      candidate.expectedDoc !== reference.expectedDoc ||
      !sameStringArray(candidate.fallbackDrivers ?? [], reference.fallbackDrivers ?? []) ||
      candidate.workspace !== reference.workspace ||
      candidate.driver !== reference.driver ||
      candidate.model !== reference.model ||
      candidate.effort !== reference.effort ||
      !sameStringArray([...(candidate.requires ?? [])].sort(), [...(reference.requires ?? [])].sort()) ||
      !sameStringArray(
        normalizeScopeList(candidate.writeScope),
        normalizeScopeList(reference.writeScope),
      ) ||
      normalizePlacementSignature(candidate.placement) !==
        normalizePlacementSignature(reference.placement) ||
      !sameStringArray([...candidate.dependsOn].sort(), [...reference.dependsOn].sort()) ||
      Boolean(candidate.merge) !== Boolean(reference.merge) ||
      Boolean(candidate.confirmAfter) !== Boolean(reference.confirmAfter) ||
      executionTarget(candidate) !== executionTarget(reference) ||
      fallbackPolicy(candidate) !== fallbackPolicy(reference);
    if (changed) {
      violations.push({
        code: 'COMPLETED_NODE_MUTATED',
        nodeId: logicalId,
        message: `受保护节点 '${logicalId}'（状态 ${persisted.status}）不可修改执行定义。`,
      });
    }
  }
  return violations;
}

function computeMaxParallelLayerWidth(nodes: EnvelopeNodeSpec[]): number {
  if (nodes.length === 0) return 0;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depth = new Map<string, number>();
  const visiting = new Set<string>();

  const getDepth = (id: string): number => {
    const cached = depth.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const node = byId.get(id);
    if (!node || node.dependsOn.length === 0) {
      visiting.delete(id);
      depth.set(id, 0);
      return 0;
    }
    let maxParent = -1;
    for (const dep of node.dependsOn) {
      if (byId.has(dep)) {
        maxParent = Math.max(maxParent, getDepth(dep));
      }
    }
    visiting.delete(id);
    const d = maxParent + 1;
    depth.set(id, d);
    return d;
  };

  const layerCounts = new Map<number, number>();
  for (const n of nodes) {
    const d = getDepth(n.id);
    layerCounts.set(d, (layerCounts.get(d) ?? 0) + 1);
  }
  let maxWidth = 0;
  for (const c of layerCounts.values()) {
    if (c > maxWidth) maxWidth = c;
  }
  return maxWidth;
}

/**
 * Evaluates whether `candidateNodes` stay monotonically within the human-approved `baselineNodes`
 * risk envelope (blueprint §9.3 #4). Fail-closed: any expansion or unverifiable change produces
 * a structured violation that forces human `blueprint_review`.
 */
export function evaluateBlueprintRiskEnvelope(input: {
  runId: string;
  baselineNodes: EnvelopeNodeSpec[] | null | undefined;
  candidateNodes: EnvelopeNodeSpec[];
  persistedNodes: PersistedNodeProtectionInfo[];
  resolveWorkerTrustZone?: (workerId: string) => string | null;
  remainingBudget?: RemainingEnvelopeBudget | null;
}): RiskEnvelopeEvaluationResult {
  const violations: RiskEnvelopeViolation[] = [];

  if (!input.baselineNodes || input.baselineNodes.length === 0) {
    return {
      monotonic: false,
      violations: [
        {
          code: 'NO_CONFIRMED_BASELINE',
          message: '缺少人工已确认的基线蓝图，无法执行风险包络单调校验，需人工审阅。',
        },
      ],
    };
  }

  const baselineById = new Map(input.baselineNodes.map((n) => [n.id, n]));
  const candidateById = new Map(input.candidateNodes.map((n) => [n.id, n]));

  // 1) Protected persisted nodes remain unchanged, including nodes added by earlier auto revisions.
  const protectedIds = new Set<string>();
  for (const p of input.persistedNodes) {
    if (!isPersistedNodeProtected(p)) continue;
    protectedIds.add(p.blueprintNodeId);
  }
  violations.push(
    ...protectedNodeViolations(input.persistedNodes, input.candidateNodes, input.baselineNodes),
  );

  // Preserve existing gate dependencies. New writers have no approved position before a gate.
  for (const gate of input.baselineNodes) {
    if (!gate.confirmAfter) continue;
    const gateState = input.persistedNodes.find((node) => node.blueprintNodeId === gate.id);
    if (gateState?.status === 'passed') continue;
    const candidateGate = candidateById.get(gate.id);
    if (!candidateGate?.confirmAfter) {
      violations.push({
        code: 'GATE_DOWNGRADED',
        nodeId: gate.id,
        message: `尚未通过的人工确认节点 '${gate.id}' 不可删除或关闭确认门禁。`,
      });
      continue;
    }
    for (const node of input.candidateNodes) {
      const requiresGate = baselineById.has(node.id)
        ? isNodeDescendantOf(node.id, gate.id, baselineById)
        : node.workspace !== 'none';
      if (requiresGate && !isNodeDescendantOf(node.id, gate.id, candidateById)) {
        violations.push({
          code: 'GATE_DOWNGRADED',
          nodeId: gate.id,
          message: `节点 '${node.id}' 已解除尚未通过的人工确认节点 '${gate.id}' 依赖。`,
        });
      }
    }
  }

  // Baseline capability envelope aggregates
  const baselineHasAnyWritable = input.baselineNodes.some((n) => n.workspace !== 'none');
  const baselineHasInPlace = input.baselineNodes.some((n) => n.workspace === 'in-place');
  const baselineHasUnrestrictedWrite = input.baselineNodes.some(
    (n) => n.workspace !== 'none' && (!n.writeScope || n.writeScope.length === 0),
  );
  const baselineWritePatterns: string[] = [];
  for (const n of input.baselineNodes) {
    if (n.workspace !== 'none' && n.writeScope) {
      baselineWritePatterns.push(...n.writeScope);
    }
  }

  const baselineDrivers = new Set(input.baselineNodes.map((n) => n.driver.trim()).filter(Boolean));
  const baselineFallbackDrivers = new Set(input.baselineNodes.flatMap((n) => n.fallbackDrivers ?? []));
  const baselineExecutionTargets = new Set(input.baselineNodes.map(executionTarget));
  const baselineFallbackRestriction = Math.min(
    ...input.baselineNodes.map((node) => FALLBACK_RESTRICTION[fallbackPolicy(node)]),
  );

  // Trust zone & remote placement envelope
  const baselineOnlyLocal = input.baselineNodes.every((n) => n.placement?.mode === 'local');
  const baselineAllowsOpenRemote = input.baselineNodes.some(
    (n) => n.placement && n.placement.mode === 'prefer' && !n.placement.workerId,
  );
  const baselineTrustZones = new Set<string>(['local']);
  const baselinePinnedWorkers = new Set<string>();
  const baselineHasAnyRemote = input.baselineNodes.some(
    (n) => n.placement && n.placement.mode !== 'local',
  );
  for (const n of input.baselineNodes) {
    if (!n.placement || n.placement.mode === 'local') continue;
    if (n.placement.workerId) {
      if (n.placement.mode === 'pin') {
        baselinePinnedWorkers.add(n.placement.workerId);
      }
      const tz =
        n.workerTrustZone !== undefined
          ? n.workerTrustZone
          : input.resolveWorkerTrustZone?.(n.placement.workerId);
      if (tz) baselineTrustZones.add(tz);
    }
  }

  for (const cand of input.candidateNodes) {
    const baseNode = baselineById.get(cand.id);

    // 2) Effective execution target, pinning, target OS and failover policy cannot be relaxed.
    const candidateTarget = executionTarget(cand);
    const baselineTarget = baseNode ? executionTarget(baseNode) : null;
    if (
      (baselineTarget !== null && candidateTarget !== baselineTarget) ||
      (baselineTarget === null && !baselineExecutionTargets.has(candidateTarget))
    ) {
      violations.push({
        code: 'EXECUTION_CONSTRAINT_DOWNGRADED',
        nodeId: cand.id,
        message: `节点 '${cand.id}' 改变了已确认的执行目标 '${baselineTarget ?? [...baselineExecutionTargets].join('/')}'。`,
      });
    }
    const basePlacement = baseNode?.placement;
    const candidatePlacement = cand.placement;
    if (
      (basePlacement?.mode === 'pin' &&
        (candidatePlacement?.mode !== 'pin' ||
          candidatePlacement.workerId !== basePlacement.workerId)) ||
      (basePlacement?.mode === 'local' && candidatePlacement?.mode !== 'local') ||
      (basePlacement?.targetOs !== undefined && candidatePlacement?.targetOs !== basePlacement.targetOs)
    ) {
      violations.push({
        code: 'EXECUTION_CONSTRAINT_DOWNGRADED',
        nodeId: cand.id,
        message: `节点 '${cand.id}' 放宽了已确认的本机、固定 Worker 或操作系统约束。`,
      });
    }
    const candidateFallbackRestriction = FALLBACK_RESTRICTION[fallbackPolicy(cand)];
    const baseFallbackRestriction = baseNode
      ? FALLBACK_RESTRICTION[fallbackPolicy(baseNode)]
      : baselineFallbackRestriction;
    if (candidateFallbackRestriction < baseFallbackRestriction) {
      violations.push({
        code: 'EXECUTION_CONSTRAINT_DOWNGRADED',
        nodeId: cand.id,
        message: `节点 '${cand.id}' 放宽了已确认的容灾策略。`,
      });
    }

    // 3) Write permission monotonicity
    if (cand.workspace !== 'none') {
      if (!baselineHasAnyWritable) {
        violations.push({
          code: 'WRITE_PERMISSION_ESCALATED',
          nodeId: cand.id,
          message: `节点 '${cand.id}' 引入写权限 (${cand.workspace})，但已确认基线全为只读节点。`,
        });
      } else if (baseNode && baseNode.workspace === 'none') {
        violations.push({
          code: 'WRITE_PERMISSION_ESCALATED',
          nodeId: cand.id,
          message: `节点 '${cand.id}' 从只读升级为可写 (${cand.workspace})。`,
        });
      } else if (cand.workspace === 'in-place') {
        // Never allow upgrading an existing worktree node to in-place, nor introducing in-place when baseline had none
        if (!baselineHasInPlace || (baseNode && baseNode.workspace === 'worktree')) {
          violations.push({
            code: 'WRITE_PERMISSION_ESCALATED',
            nodeId: cand.id,
            message: `节点 '${cand.id}' 升级为 in-place 写权限，超出基线隔离边界。`,
          });
        }
      }

      // 4) WriteScope subset monotonicity
      if (!baselineHasUnrestrictedWrite) {
        if (!cand.writeScope || cand.writeScope.length === 0) {
          violations.push({
            code: 'WRITE_SCOPE_EXPANDED',
            nodeId: cand.id,
            message: `节点 '${cand.id}' 未声明 writeScope，将扩大已批准的受限写域。`,
          });
        } else {
          for (const pat of cand.writeScope) {
            if (!isWriteScopePatternCovered(pat, baselineWritePatterns)) {
              violations.push({
                code: 'WRITE_SCOPE_EXPANDED',
                nodeId: cand.id,
                message: `节点 '${cand.id}' 的写域 '${pat}' 超出基线已批准范围。`,
              });
            }
          }
        }
      }
    }

    // 5) Executor / driver monotonicity
    const candDriver = cand.driver.trim();
    if (!baselineDrivers.has(candDriver)) {
      violations.push({
        code: 'EXECUTOR_ADDED',
        nodeId: cand.id,
        message: `节点 '${cand.id}' 引入基线未授权的执行器 '${candDriver}'。`,
      });
    }

    for (const driver of cand.fallbackDrivers ?? []) {
      if (
        baseNode ? !baseNode.fallbackDrivers?.includes(driver) : !baselineFallbackDrivers.has(driver)
      ) {
        violations.push({
          code: 'EXECUTOR_ADDED',
          nodeId: cand.id,
          message: `节点 '${cand.id}' 引入未经确认的自动容灾执行器 '${driver}'。`,
        });
      }
    }

    // 6) Trust zone & remote placement monotonicity
    const p = cand.placement;
    if (!baseNode && baselineOnlyLocal && p?.mode !== 'local') {
      violations.push({
        code: 'TRUST_ZONE_ADDED',
        nodeId: cand.id,
        message: `基线仅允许显式本机执行，新增节点 '${cand.id}' 也须指定 local。`,
      });
    } else if (p && p.mode !== 'local') {
      if (!baselineHasAnyRemote) {
        violations.push({
          code: 'TRUST_ZONE_ADDED',
          nodeId: cand.id,
          message: `节点 '${cand.id}' 新增远端放置 (${p.mode})，但基线仅限本地执行。`,
        });
      } else if (p.workerId) {
        const tz = input.resolveWorkerTrustZone?.(p.workerId);
        if (!tz || !baselineTrustZones.has(tz)) {
          violations.push({
            code: 'TRUST_ZONE_ADDED',
            nodeId: cand.id,
            message: `节点 '${cand.id}' 指向信任域 '${tz ?? 'unknown'}'（Worker '${p.workerId}'），超出基线已批准信任域。`,
          });
        }
        if (p.mode === 'pin' && !baselinePinnedWorkers.has(p.workerId)) {
          violations.push({
            code: 'TRUST_ZONE_ADDED',
            nodeId: cand.id,
            message: `节点 '${cand.id}' 新增对 Worker '${p.workerId}' 的 pin 强绑定。`,
          });
        }
      } else if (!baselineAllowsOpenRemote) {
        // Widening specific-worker remote placement to an open `prefer` without workerId could route across trust zones!
        violations.push({
          code: 'TRUST_ZONE_ADDED',
          nodeId: cand.id,
          message: `节点 '${cand.id}' 将远端放置放宽为未限定 Worker 的 ${p.mode}，可能跨入未批准信任域。`,
        });
      }
    }
  }

  // 7) Remaining Run budget & fan-out envelope
  if (input.remainingBudget) {
    if (input.remainingBudget.stopped) {
      violations.push({
        code: 'BUDGET_EXCEEDED',
        message: '任务已触发预算熔断，禁止自动应用修订蓝图。',
      });
    } else {
      const remainingNodeCount = input.candidateNodes.filter((n) => !protectedIds.has(n.id)).length;
      if (
        typeof input.remainingBudget.remainingAttempts === 'number' &&
        remainingNodeCount > input.remainingBudget.remainingAttempts
      ) {
        violations.push({
          code: 'BUDGET_EXCEEDED',
          message: `待执行节点数 (${remainingNodeCount}) 超出剩余 attempt 预算 (${input.remainingBudget.remainingAttempts})。`,
        });
      }
      if (typeof input.remainingBudget.maxFanOut === 'number') {
        const width = computeMaxParallelLayerWidth(input.candidateNodes);
        if (width > input.remainingBudget.maxFanOut) {
          violations.push({
            code: 'BUDGET_EXCEEDED',
            message: `修订蓝图最大并行度 (${width}) 超出预算 maxFanOut (${input.remainingBudget.maxFanOut})。`,
          });
        }
      }
    }
  }

  return {
    monotonic: violations.length === 0,
    violations,
  };
}
