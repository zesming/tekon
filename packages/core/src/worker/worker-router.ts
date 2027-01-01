import type { TekonDatabase } from '../db/connection.js';
import { listHubWorkers, type HubWorkerRecord } from './worker-registry.js';

export interface WorkerRouteRequest {
  projectId: string;
  /** Level 1: Explicit target worker ID pin. */
  targetWorkerId?: string;
  /** Excludes a failed worker when choosing an automatic failover target. */
  excludeWorkerId?: string;
  /** Level 2: Required capabilities/tools (e.g. `['xcrun']`, `['adb']`, `['computer_use']`). */
  requiresCapabilities?: string[];
  /** Optional OS preference (`darwin`, `linux`, `win32`). */
  targetOs?: string;
  /** Optional executor/driver required (`claude-code`, `codex`, `agy`, `mock`). */
  driver?: string;
  /** Optional preferred worker labels (soft scoring in `prefer` mode). */
  preferredLabels?: string[];
  /** Hard required worker labels (`pin` mode) — matched strictly against `worker.capabilities.labels`. */
  requiredLabels?: string[];
  /** Require `execution_token_v1` in `worker.capabilities.protocolFeatures` (M4-G4 engine/new tasks). */
  requireExecutionTokenV1?: boolean;
  /** Whether the node needs write access to a worktree/workspace. */
  requiresWrite?: boolean;
  /** Whether the job requires incremental git bundle writeback (`writeback_v1`). */
  writebackRequired?: boolean;
  /** Whether the job requires bounded progress reporting (`progress_v1`). */
  requiresProgress?: boolean;
  /** Non-zero no-progress timeout implies `progress_v1` requirement. */
  noProgressTimeoutMs?: number;
  /** Hub's own trust zone (used to detect cross-trust-boundary execution). */
  hubTrustZone?: string;
}

export type WorkerRouteDecision =
  | {
      placement: 'worker';
      level: 1 | 2;
      worker: HubWorkerRecord;
      crossBoundaryApprovalRequired: boolean;
      reason: string;
    }
  | {
      placement: 'blocked';
      level: 1;
      worker: null;
      crossBoundaryApprovalRequired: false;
      reason: string;
    }
  | {
      placement: 'external_handoff';
      level: 4;
      worker: null;
      crossBoundaryApprovalRequired: false;
      reason: string;
    };

function workerCanAccessProject(db: TekonDatabase, worker: HubWorkerRecord, projectId: string): boolean {
  const row = db
    .prepare('select project_ids_json, expires_at from hub_principals where id = ? and revoked_at is null')
    .get(worker.principalId) as { project_ids_json: string; expires_at: string } | undefined;
  if (!row) return false;
  if (Date.parse(row.expires_at) <= Date.now()) return false;
  const projectIds = JSON.parse(row.project_ids_json) as string[];
  return projectIds.includes('*') || projectIds.includes(projectId);
}

/**
 * P0-05: Evaluates cross-trust-boundary strictly using Hub-authoritative `worker.trustZone`
 * (NEVER Worker's self-reported `policySummary`!).
 */
export function isCrossTrustBoundaryWorker(
  worker: Pick<HubWorkerRecord, 'trustZone' | 'os'>,
  options: { requiresWrite?: boolean; hubTrustZone?: string } = {},
): boolean {
  const hubZone = options.hubTrustZone ?? 'local-trusted';
  if (worker.trustZone !== hubZone) {
    return true;
  }
  if (options.requiresWrite && worker.os !== process.platform) {
    return true;
  }
  return false;
}

function normalizeLabel(label: string): string {
  return label.trim().toLowerCase();
}

export function workerSatisfiesStaticEligibility(
  db: TekonDatabase,
  worker: HubWorkerRecord,
  req: WorkerRouteRequest,
  nowMs = Date.now(),
): { ok: boolean; reason?: string; code?: string } {
  if (worker.revokedAt || worker.status !== 'online') {
    return {
      ok: false,
      code: 'WORKER_OFFLINE',
      reason: `Worker '${worker.name}' 状态为 ${worker.status}`,
    };
  }
  if (Date.parse(worker.leaseExpiresAt) <= nowMs) {
    return {
      ok: false,
      code: 'WORKER_OFFLINE',
      reason: `Worker '${worker.name}' 心跳租约已过期`,
    };
  }
  if (!workerCanAccessProject(db, worker, req.projectId)) {
    return {
      ok: false,
      code: 'NO_MATCHING_WORKER',
      reason: `Worker '${worker.name}' 未被授权访问项目 ${req.projectId}`,
    };
  }
  if (req.requiresWrite && worker.policySummary.readOnly) {
    return {
      ok: false,
      code: 'CAPABILITY_OR_LABEL_MISMATCH',
      reason: `Worker '${worker.name}' 本地策略为只读模式，拒绝写任务`,
    };
  }
  if (req.targetOs && worker.os.toLowerCase() !== req.targetOs.toLowerCase()) {
    return {
      ok: false,
      code: 'CAPABILITY_OR_LABEL_MISMATCH',
      reason: `Worker '${worker.name}' 系统为 ${worker.os}，不匹配 ${req.targetOs}`,
    };
  }
  // P1-07: Empty `allowedExecutors` means DENY ALL (never allow all!).
  if (worker.policySummary.allowedExecutors.length === 0) {
    return {
      ok: false,
      code: 'CAPABILITY_OR_LABEL_MISMATCH',
      reason: `Worker '${worker.name}' 本地策略未允许任何执行器`,
    };
  }
  if (req.driver) {
    const allowedByPolicy = worker.policySummary.allowedExecutors.includes(req.driver);
    const hasExecutor =
      worker.capabilities.executors.includes(req.driver) || req.driver === 'mock';
    if (!allowedByPolicy || !hasExecutor) {
      return {
        ok: false,
        code: 'CAPABILITY_OR_LABEL_MISMATCH',
        reason: `Worker '${worker.name}' 不具备执行器 ${req.driver}`,
      };
    }
    if (worker.capabilities.executorAuth?.[req.driver] === 'unauthenticated') {
      return {
        ok: false,
        code: 'CAPABILITY_OR_LABEL_MISMATCH',
        reason: `Worker '${worker.name}' 的执行器 ${req.driver} 未登录`,
      };
    }
  }
  const features = worker.capabilities.protocolFeatures ?? [];
  if (req.requireExecutionTokenV1 !== false && !features.includes('execution_token_v1')) {
    return {
      ok: false,
      code: 'CAPABILITY_OR_LABEL_MISMATCH',
      reason: `Worker '${worker.name}' 不支持执行令牌协议 (execution_token_v1)`,
    };
  }
  if (req.writebackRequired && !features.includes('writeback_v1')) {
    return {
      ok: false,
      code: 'CAPABILITY_OR_LABEL_MISMATCH',
      reason: `Worker '${worker.name}' 不支持代码增量回写协议 (writeback_v1)`,
    };
  }
  if (
    (req.requiresProgress || (req.noProgressTimeoutMs ?? 0) > 0) &&
    !features.includes('progress_v1')
  ) {
    return {
      ok: false,
      code: 'CAPABILITY_OR_LABEL_MISMATCH',
      reason: `Worker '${worker.name}' 不支持实时进度上报协议 (progress_v1)`,
    };
  }
  const requiredLabels = (req.requiredLabels ?? [])
    .map(normalizeLabel)
    .filter((l) => l.length > 0);
  if (requiredLabels.length > 0) {
    // Strictly match against `worker.capabilities.labels` only (never mix with capabilities/tools!)
    const workerLabels = new Set((worker.capabilities.labels ?? []).map(normalizeLabel));
    for (const lbl of requiredLabels) {
      if (!workerLabels.has(lbl)) {
        return {
          ok: false,
          code: 'CAPABILITY_OR_LABEL_MISMATCH',
          reason: `Worker '${worker.name}' 缺少必需标签 '${lbl}'`,
        };
      }
    }
  }
  const required = req.requiresCapabilities ?? [];
  if (required.length > 0) {
    const advertised = new Set([
      ...worker.capabilities.capabilities,
      ...worker.capabilities.tools,
      ...worker.capabilities.labels,
      ...(worker.capabilities.hasGui ? ['gui'] : []),
      ...(worker.capabilities.computerUse ? ['computer_use'] : []),
    ]);
    for (const cap of required) {
      if (!advertised.has(cap)) {
        return {
          ok: false,
          code: 'CAPABILITY_OR_LABEL_MISMATCH',
          reason: `Worker '${worker.name}' 缺少所需能力 '${cap}'`,
        };
      }
    }
  }
  return { ok: true };
}

export function workerSatisfiesRequest(
  db: TekonDatabase,
  worker: HubWorkerRecord,
  req: WorkerRouteRequest,
  nowMs = Date.now(),
): { ok: boolean; reason?: string; code?: string } {
  const staticCheck = workerSatisfiesStaticEligibility(db, worker, req, nowMs);
  if (!staticCheck.ok) {
    return staticCheck;
  }
  if (worker.activeJobs >= worker.maxConcurrency) {
    return {
      ok: false,
      code: 'WORKER_AT_CAPACITY',
      reason: `Worker '${worker.name}' 已满载 (${worker.activeJobs}/${worker.maxConcurrency})`,
    };
  }
  return { ok: true };
}

/**
 * 4-Level Capability & Placement Router (Journey B):
 * - Level 1: Explicit `targetWorkerId` pin
 * - Level 2: Dynamic capability + OS + label + lowest load ratio selection
 * - Level 3: Hub-authoritative cross-trust-boundary approval flag (`crossBoundaryApprovalRequired`)
 * - Level 4: Graceful fallback to P1-A `external_handoff` when no online capable worker exists
 */
export function routeToWorker(
  db: TekonDatabase,
  req: WorkerRouteRequest,
  nowMs = Date.now(),
): WorkerRouteDecision {
  // P1-02: Scope candidate Workers strictly to those authorized for `req.projectId` BEFORE any
  // lookup or error formatting so out-of-scope Worker existence/name/status/load can NEVER leak!
  const workers = listHubWorkers(db, { includeRevoked: false }).filter((w) =>
    workerCanAccessProject(db, w, req.projectId),
  );

  // Level 1: Explicit worker pin — NEVER silently fall back or substitute another Worker!
  if (req.targetWorkerId) {
    const pinned = workers.find((w) => w.id === req.targetWorkerId);
    if (!pinned) {
      return {
        placement: 'blocked',
        level: 1,
        worker: null,
        crossBoundaryApprovalRequired: false,
        reason: `指定的 Worker '${req.targetWorkerId}' 不可用或无权访问当前项目，已阻断派发（不自动替换）。`,
      };
    }
    const check = workerSatisfiesRequest(db, pinned, req, nowMs);
    if (!check.ok) {
      return {
        placement: 'blocked',
        level: 1,
        worker: null,
        crossBoundaryApprovalRequired: false,
        reason: `${check.reason}，已阻断派发（不自动替换）。`,
      };
    }
    return {
      placement: 'worker',
      level: 1,
      worker: pinned,
      crossBoundaryApprovalRequired: isCrossTrustBoundaryWorker(pinned, {
        requiresWrite: req.requiresWrite,
        hubTrustZone: req.hubTrustZone,
      }),
      reason: `按显式绑定命中 Worker「${pinned.name}」(${pinned.os}/${pinned.arch})`,
    };
  }

  // Level 2: Dynamic capability match scored by preferred labels + load ratio
  const eligible = workers.filter(
    (w) => w.id !== req.excludeWorkerId && workerSatisfiesRequest(db, w, req, nowMs).ok,
  );
  if (eligible.length === 0) {
    const reqDesc = (req.requiresCapabilities ?? []).join(', ') || req.targetOs || 'any';
    return {
      placement: 'external_handoff',
      level: 4,
      worker: null,
      crossBoundaryApprovalRequired: false,
      reason: `当前无满足条件（${reqDesc}）的在线 Worker，自动回退至 P1-A 外部交接。`,
    };
  }

  const prefLabels = new Set(
    (req.preferredLabels ?? []).map(normalizeLabel).filter((l) => l.length > 0),
  );
  eligible.sort((a, b) => {
    const aLabelHits = a.capabilities.labels.filter((l) => prefLabels.has(normalizeLabel(l))).length;
    const bLabelHits = b.capabilities.labels.filter((l) => prefLabels.has(normalizeLabel(l))).length;
    if (aLabelHits !== bLabelHits) return bLabelHits - aLabelHits;
    const aLoad = a.activeJobs / Math.max(1, a.maxConcurrency);
    const bLoad = b.activeJobs / Math.max(1, b.maxConcurrency);
    if (aLoad !== bLoad) return aLoad - bLoad;
    return a.id.localeCompare(b.id);
  });

  const chosen = eligible[0]!;
  return {
    placement: 'worker',
    level: 2,
    worker: chosen,
    crossBoundaryApprovalRequired: isCrossTrustBoundaryWorker(chosen, {
      requiresWrite: req.requiresWrite,
      hubTrustZone: req.hubTrustZone,
    }),
    reason: `按能力标签动态路由至 Worker「${chosen.name}」(${chosen.os}/${chosen.arch})`,
  };
}
