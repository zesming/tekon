import { createHash, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

import { appendAuditEventTxn } from '../audit/logger.js';
import {
  openTekonDatabase,
  PROJECT_WRITER_PROTOCOL_VERSION,
  withOrchestratorAuthLock,
  withOrchestratorAuthLockSync,
  withProjectLifecycleLock,
  type TekonDatabase,
} from '../db/connection.js';
import type { WriteQueue } from '../db/write-queue.js';
import { getProjectWorkspaceDbId, PROJECT_SCHEMA_VERSION } from '../db/migrations.js';
import { appendHubAuditEvent } from '../hub/hub-db.js';
import {
  canAccessProject,
  isPrincipalActive,
  type HubPrincipal,
} from '../hub/principal-store.js';
import { assertRegisteredProjectRepoIdentity } from '../hub/project-registry.js';
import { isJobBoundToWorkspace } from '../worker/worker-budget-accounting.js';
import { listHubWorkers } from '../worker/worker-registry.js';
import {
  cancelWorkerJobsForRun,
  freezeQueuedWorkerJobsForRun,
  requeueUnstartedLeasedJobForQuestionInTx,
  unfreezeQueuedWorkerJobsForRun,
} from '../worker/worker-jobs.js';
import { TekonDomainError } from './errors.js';
import {
  classifyDiagnosticCodeForOrchestrator,
  type OrchestratorFailureCategory,
} from './orchestrator-failure-policy.js';
import { getRunBudgetSnapshot, type RunBudgetSnapshot } from './run-budget.js';
import {
  capUntrustedRemoteOutputCollection,
  wrapUntrustedRemoteData,
  wrapUntrustedRemoteFile,
  wrapUntrustedUnavailableArtifact,
  type UntrustedOriginKind,
  type UntrustedRemoteDataEnvelope,
} from './untrusted-data.js';

export const ORCHESTRATOR_IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9_-]{8,128}$/u;
export const ORCHESTRATOR_QUERY_LEDGER_MAX_JSON_BYTES = 256 * 1024; // 256 KiB total UTF-8 JSON budget

/**
 * Strict soft-preference placement override schema allowed on `orchestrator.retryNode`
 * and `orchestrator.reassignNode`. Explicitly forbids `local`, `pin`, and frozen timeout fields.
 */
export const orchestratorSoftPlacementSchema = z
  .object({
    mode: z.literal('prefer'),
    workerId: z.string().trim().min(1).max(128).optional(),
    targetOs: z.enum(['darwin', 'linux', 'win32']).optional(),
    preferredLabels: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  })
  .strict();

export type OrchestratorSoftPlacement = z.infer<typeof orchestratorSoftPlacementSchema>;

/**
 * Single authoritative diagnostic reader strictly bound to the node's CURRENT `attempt_generation`'s
 * latest `execution_attempts` row. NEVER falls back to stale `nodes.last_diagnostic_code`.
 */
export function readAuthoritativeNodeDiagnosticSync(
  projDb: TekonDatabase,
  runId: string,
  nodeId: string,
  attemptGeneration: number,
): {
  diagnosticCode: string | null;
  placementKind: string | null;
  workerJobId: string | null;
  hasAttempt: boolean;
} {
  const row = projDb
    .prepare(
      `select diagnostic_code, placement_kind, worker_job_id
       from execution_attempts
       where run_id = ? and node_id = ? and attempt_generation = ?
       order by started_at desc, rowid desc
       limit 1`,
    )
    .get(runId, nodeId, attemptGeneration) as
    | { diagnostic_code: string | null; placement_kind: string | null; worker_job_id: string | null }
    | undefined;
  if (!row) {
    return { diagnosticCode: null, placementKind: null, workerJobId: null, hasAttempt: false };
  }
  const code = row.diagnostic_code && row.diagnostic_code.trim().length > 0
    ? row.diagnostic_code.trim()
    : null;
  return {
    diagnosticCode: code,
    placementKind: row.placement_kind ?? null,
    workerJobId: row.worker_job_id,
    hasAttempt: true,
  };
}

export type OrchestratorCommandType =
  | 'query_status'
  | 'propose_blueprint'
  | 'revise_blueprint'
  | 'retry_node'
  | 'reassign_node'
  | 'pause_run'
  | 'cancel_run'
  | 'ask_human';

export type RemoteStopObservation =
  | 'not_applicable'
  | 'awaiting_remote_observation'
  | 'confirmed_stopped';

export interface RunQuestionView {
  id: string;
  runId: string;
  nodeId: string | null;
  askedByPrincipalId: string;
  askedByPrincipalKind: string;
  questionText: string;
  options: string[];
  status: 'open' | 'answered' | 'expired' | 'cancelled';
  expiresAt: string | null;
  answerText: string | null;
  selectedOption: string | null;
  answeredByPrincipalId: string | null;
  answeredByPrincipalKind: string | null;
  answeredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrchestratorStatusProjection {
  run: {
    runId: string;
    projectId: string;
    mode: string;
    executor: string;
    status: string;
    pauseReason: string | null;
    decisionVersion: number;
    planningGeneration: number;
    blueprintStatus: string | null;
    blueprintOriginPrincipalId: string | null;
    blueprintOriginSource: string | null;
    sourceCommit: string | null;
    updatedAt: string;
  };
  nodes: Array<{
    nodeId: string;
    name: string;
    role: string;
    status: string;
    pauseReason: string | null;
    attemptGeneration: number;
    frozenPlacement: Record<string, unknown> | null;
    ephemeralPlacementOverride: Record<string, unknown> | null;
    diagnosticCode: string | null;
    diagnosticSource: string | null;
    failureCategory: OrchestratorFailureCategory | null;
  }>;
  nodesTotalCount?: number;
  nodesTruncated?: boolean;
  blueprint: {
    current: Record<string, unknown> | null;
    history: Array<{
      id: string;
      version: number;
      source: string;
      summary: string | null;
      note: string | null;
      createdAt: string;
    }>;
    historyTotalCount: number;
    historyTruncated: boolean;
  };
  questions: {
    items: RunQuestionView[];
    totalCount: number;
    truncated: boolean;
  };
  budget: RunBudgetSnapshot | null;
  remoteStopObservation: RemoteStopObservation;
  onlineWorkers: Array<{
    workerId: string;
    name: string;
    os: string;
    arch: string;
    trustZone: string;
    status: string;
    maxConcurrency: number;
    activeJobs: number;
    executors: string[];
    executorAuth: Record<string, string>;
    labels: string[];
  }>;
  onlineWorkersTotalCount?: number;
  onlineWorkersTruncated?: boolean;
  untrustedRemoteOutputs: {
    items: UntrustedRemoteDataEnvelope[];
    totalCount: number;
    collectionTruncated: boolean;
  };
}

export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJsonStringify).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`).join(',')}}`;
}

export function computeOrchestratorPayloadHash(payload: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJsonStringify(payload), 'utf8').digest('hex');
}

export function assertValidOrchestratorIdempotencyKey(key: unknown): string {
  if (typeof key !== 'string' || !ORCHESTRATOR_IDEMPOTENCY_KEY_REGEX.test(key)) {
    throw new TekonDomainError(
      'IDEMPOTENCY_KEY_INVALID',
      'IDEMPOTENCY_KEY_INVALID: 幂等键必须为 8–128 位 ASCII 字母、数字、下划线或短横线。',
      400,
    );
  }
  return key;
}

/**
 * Verifies inside Layer 2 (`withOrchestratorAuthLockSync`) that:
 * 1) The `orchestrator` principal is still active (not revoked/expired/disabled).
 * 2) The principal still has access to `projectId`.
 * 3) The registered Hub project identity matches the exact open `projDb` handle & `openRepoPath`
 *    (blocking stale handles after concurrent `rebindHubProjectPath` or `removeHubProject`).
 */
export function assertOrchestratorAuthorizedForOpenHandleSync(input: {
  hubDb: TekonDatabase;
  projDb: TekonDatabase;
  principal: HubPrincipal;
  projectId: string;
  openRepoPath: string;
}): { registeredRepoPath: string; workspaceDbId: string } {
  if (input.principal.kind !== 'orchestrator') {
    throw new TekonDomainError(
      'ORCHESTRATOR_PRINCIPAL_REQUIRED',
      'ORCHESTRATOR_PRINCIPAL_REQUIRED: 该命令仅允许 orchestrator 主体调用。',
      403,
    );
  }
  if (!isPrincipalActive(input.hubDb, input.principal.id)) {
    throw new TekonDomainError(
      'TOKEN_REVOKED_OR_EXPIRED',
      'TOKEN_REVOKED_OR_EXPIRED: 主控令牌已吊销或过期。',
      401,
    );
  }
  if (!canAccessProject(input.principal, input.projectId)) {
    throw new TekonDomainError(
      'PROJECT_ACCESS_DENIED',
      `PROJECT_ACCESS_DENIED: 当前主控令牌无权访问项目 '${input.projectId}'。`,
      403,
    );
  }
  let reg: ReturnType<typeof assertRegisteredProjectRepoIdentity>;
  try {
    reg = assertRegisteredProjectRepoIdentity(input.hubDb, input.projectId, {
      requireInitializedDb: true,
    });
  } catch (err) {
    throw new TekonDomainError(
      'PROJECT_REBOUND_OR_REMOVED',
      `PROJECT_REBOUND_OR_REMOVED: 项目 '${input.projectId}' 注册绑定已失效或已移除 (${err instanceof Error ? err.message : String(err)})。`,
      409,
    );
  }
  const openReal = existsSync(input.openRepoPath)
    ? realpathSync(input.openRepoPath)
    : resolve(input.openRepoPath);
  const regReal = existsSync(reg.repoPath) ? realpathSync(reg.repoPath) : resolve(reg.repoPath);
  if (openReal !== regReal) {
    throw new TekonDomainError(
      'PROJECT_REBOUND_OR_REMOVED',
      `PROJECT_REBOUND_OR_REMOVED: 项目 '${input.projectId}' 已重新绑定到新路径，拒绝使用旧数据库句柄提交。`,
      409,
    );
  }
  let wsId: string;
  try {
    wsId = getProjectWorkspaceDbId(input.projDb);
  } catch (err) {
    throw new TekonDomainError(
      'PROJECT_REBOUND_OR_REMOVED',
      `PROJECT_REBOUND_OR_REMOVED: 无法从已打开句柄读取项目工作区标识 (${err instanceof Error ? err.message : String(err)})。`,
      409,
    );
  }
  // Verify open handle filename AND actual on-disk workspace_db_id identity match registered dbPath (for non-memory DBs)
  if (
    input.projDb.filenamePath !== ':memory:' &&
    !input.projDb.filenamePath.startsWith('file::memory:')
  ) {
    const openDbReal = existsSync(input.projDb.filenamePath)
      ? realpathSync(input.projDb.filenamePath)
      : resolve(input.projDb.filenamePath);
    const regDbReal = existsSync(reg.dbPath) ? realpathSync(reg.dbPath) : resolve(reg.dbPath);
    if (openDbReal !== regDbReal) {
      throw new TekonDomainError(
        'PROJECT_REBOUND_OR_REMOVED',
        `PROJECT_REBOUND_OR_REMOVED: 项目 '${input.projectId}' 数据库路径已变化，拒绝使用旧句柄。`,
        409,
      );
    }
    let checkDb: TekonDatabase | null = null;
    try {
      checkDb = openTekonDatabase({ filename: regDbReal, readonly: true, fileMustExist: true });
      const diskWsRow = checkDb
        .prepare(`select workspace_db_id from project_instance_meta where id = 1`)
        .get() as { workspace_db_id: string } | undefined;
      const diskWsId = diskWsRow?.workspace_db_id?.trim() || null;
      if (!diskWsId || diskWsId !== wsId) {
        throw new TekonDomainError(
          'PROJECT_REBOUND_OR_REMOVED',
          `PROJECT_REBOUND_OR_REMOVED: 项目 '${input.projectId}' 同路径下的数据库实例已替换（已打开句柄 workspace_db_id='${wsId}' 与当前落盘实例 '${diskWsId ?? 'missing'}' 不一致），拒绝使用旧句柄提交。`,
          409,
        );
      }
    } catch (err) {
      if (err instanceof TekonDomainError) throw err;
      throw new TekonDomainError(
        'PROJECT_REBOUND_OR_REMOVED',
        `PROJECT_REBOUND_OR_REMOVED: 项目 '${input.projectId}' 当前注册路径数据库不可验证 (${err instanceof Error ? err.message : String(err)})。`,
        409,
      );
    } finally {
      if (checkDb) {
        try {
          checkDb.close();
        } catch {
          // ignore
        }
      }
    }
  }
  return { registeredRepoPath: regReal, workspaceDbId: wsId };
}

/**
 * Aggregates honest remote stop observation across ALL remote jobs and historical attempts
 * for `(projectId, workspaceDbId, runId)` in Hub DB.
 */
export function computeRemoteStopObservation(
  hubDb: TekonDatabase,
  input: { projectId: string; workspaceDbId: string; runId: string },
): {
  observation: RemoteStopObservation;
  jobs: Array<{
    jobId: string;
    nodeId: string;
    status: string;
    attempt: number;
    assignedWorkerId: string | null;
    stopExitVerified: boolean;
    operatorExitAcked: boolean;
    executed: number | null;
  }>;
} {
  const hasJobs = hubDb
    .prepare("select 1 from sqlite_master where type = 'table' and name = 'hub_worker_jobs'")
    .get();
  if (!hasJobs) {
    return { observation: 'not_applicable', jobs: [] };
  }
  const rawJobRows = hubDb
    .prepare(
      `select id, node_id, status, attempt, assigned_worker_id, writeback_commit_state, handoff_commit_state,
              workspace_db_id, owner_workspace_db_id, legacy_migrated, payload_json
       from hub_worker_jobs
       where project_id = ? and run_id = ?
       order by created_at asc, id asc`,
    )
    .all(input.projectId, input.runId) as Array<{
    id: string;
    node_id: string;
    status: string;
    attempt: number;
    assigned_worker_id: string | null;
    writeback_commit_state: string | null;
    handoff_commit_state: string | null;
    workspace_db_id: string | null;
    owner_workspace_db_id: string | null;
    legacy_migrated: number | null;
    payload_json: string | null;
  }>;

  const jobRows = rawJobRows.filter((row) => {
    try {
      const p = row.payload_json ? (JSON.parse(row.payload_json) as { standaloneManual?: unknown }) : null;
      if (p?.standaloneManual === true) return false;
    } catch {
      // treat unparseable payload as non-standalone
    }
    return isJobBoundToWorkspace(
      {
        ownerWorkspaceDbId: row.owner_workspace_db_id,
        workspaceDbId: row.workspace_db_id,
        legacyMigrated: Number(row.legacy_migrated ?? 0) === 1,
      },
      input.workspaceDbId,
    );
  });

  if (jobRows.length === 0) {
    return { observation: 'not_applicable', jobs: [] };
  }

  let allConfirmedStopped = true;
  const jobsSummary: Array<{
    jobId: string;
    nodeId: string;
    status: string;
    attempt: number;
    assignedWorkerId: string | null;
    stopExitVerified: boolean;
    operatorExitAcked: boolean;
    executed: number | null;
  }> = [];

  for (const job of jobRows) {
    const isTerminalStatus =
      job.status === 'completed' ||
      job.status === 'failed' ||
      job.status === 'cancelled' ||
      job.status === 'interrupted' ||
      job.status === 'expired';
    const hasPendingCommit =
      job.writeback_commit_state === 'pending' ||
      job.writeback_commit_state === 'project_recorded' ||
      job.handoff_commit_state === 'pending';

    const attempts = hubDb
      .prepare(
        `select attempt, executed, stop_exit_verified, operator_exit_acked_at
         from hub_worker_job_attempts
         where job_id = ?
         order by attempt asc`,
      )
      .all(job.id) as Array<{
      attempt: number;
      executed: number | null;
      stop_exit_verified: number | null;
      operator_exit_acked_at: string | null;
    }>;

    // Require contiguous attempt history 1..job.attempt with every single attempt proven stopped!
    const attByNum = new Map(attempts.map((a) => [Number(a.attempt), a]));
    const latestAtt = attByNum.get(Number(job.attempt));
    let jobAllAttemptsVerified = Number(job.attempt) >= 1 && attempts.length >= Number(job.attempt);
    if (jobAllAttemptsVerified) {
      for (let a = 1; a <= Number(job.attempt); a += 1) {
        const att = attByNum.get(a);
        if (!att) {
          jobAllAttemptsVerified = false;
          break;
        }
        const attStopped =
          att.executed === 0 ||
          Number(att.stop_exit_verified ?? 0) === 1 ||
          Boolean(att.operator_exit_acked_at);
        if (!attStopped) {
          jobAllAttemptsVerified = false;
          break;
        }
      }
    }
    if (!isTerminalStatus || hasPendingCommit || !jobAllAttemptsVerified) {
      allConfirmedStopped = false;
    }

    jobsSummary.push({
      jobId: job.id,
      nodeId: job.node_id,
      status: job.status,
      attempt: job.attempt,
      assignedWorkerId: job.assigned_worker_id,
      stopExitVerified: Number(latestAtt?.stop_exit_verified ?? 0) === 1,
      operatorExitAcked: Boolean(latestAtt?.operator_exit_acked_at),
      executed: latestAtt?.executed ?? null,
    });
  }

  return {
    observation: allConfirmedStopped ? 'confirmed_stopped' : 'awaiting_remote_observation',
    jobs: jobsSummary,
  };
}

export function listRunQuestionsSync(
  db: TekonDatabase,
  runId: string,
  options: { nowIso?: string; limit?: number } = {},
): { items: RunQuestionView[]; totalCount: number; truncated: boolean } {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const historyLimit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const totalRow = db
    .prepare('select count(*) as cnt from run_questions where run_id = ?')
    .get(runId) as { cnt: number };
  const totalCount = Number(totalRow?.cnt ?? 0);

  // Always return ALL unexpired open questions first so older blocking questions can NEVER disappear
  // behind historical answered/expired questions; separately cap closed/expired history!
  const openRows = db
    .prepare(
      `select * from run_questions
       where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
       order by created_at asc, id asc`,
    )
    .all(runId, nowIso) as Array<Record<string, unknown>>;

  const historyRows = db
    .prepare(
      `select * from run_questions
       where run_id = ? and not (status = 'open' and (expires_at is null or expires_at > ?))
       order by created_at desc, id desc
       limit ?`,
    )
    .all(runId, nowIso, historyLimit) as Array<Record<string, unknown>>;

  const rows = [...openRows, ...historyRows];

  const items: RunQuestionView[] = rows.map((r) => {
    const rawStatus = String(r.status) as RunQuestionView['status'];
    const expiresAt = r.expires_at ? String(r.expires_at) : null;
    const effectiveStatus: RunQuestionView['status'] =
      rawStatus === 'open' && expiresAt && Date.parse(expiresAt) <= nowMs
        ? 'expired'
        : rawStatus;
    let parsedOptions: string[] = [];
    try {
      const raw = JSON.parse(String(r.options_json ?? '[]'));
      if (Array.isArray(raw)) {
        parsedOptions = raw.filter((x): x is string => typeof x === 'string');
      }
    } catch {
      parsedOptions = [];
    }
    return {
      id: String(r.id),
      runId: String(r.run_id),
      nodeId: r.node_id ? String(r.node_id) : null,
      askedByPrincipalId: String(r.asked_by_principal_id),
      askedByPrincipalKind: String(r.asked_by_principal_kind),
      questionText: String(r.question_text),
      options: parsedOptions,
      status: effectiveStatus,
      expiresAt,
      answerText: r.answer_text ? String(r.answer_text) : null,
      selectedOption: r.selected_option ? String(r.selected_option) : null,
      answeredByPrincipalId: r.answered_by_principal_id ? String(r.answered_by_principal_id) : null,
      answeredByPrincipalKind: r.answered_by_principal_kind
        ? String(r.answered_by_principal_kind)
        : null,
      answeredAt: r.answered_at ? String(r.answered_at) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  });

  return {
    items,
    totalCount,
    truncated: totalCount > items.length,
  };
}

/**
 * Pure persistent read-only projection for `orchestrator.queryStatus`.
 * Reads ONLY from persistent SQLite tables (Project DB + Hub DB), NEVER calls `getTaskDetail`
 * and NEVER starts or mounts a runtime.
 */
/**
 * Shared pure task executor classifier used identically by both `WorkbenchRuntime`
 * and `orchestrator.queryStatus` / `orchestrator-runtime-ops`.
 */
export function classifyTaskExecutor(input: {
  runId: string;
  demandSource: string | null;
  planSnapshot: string | null;
  hasJobs?: number;
}): 'workbench' | 'legacy' {
  if (input.hasJobs && input.hasJobs > 0) {
    return 'legacy';
  }
  if (input.demandSource === 'workbench') {
    return 'workbench';
  }
  if (input.planSnapshot) {
    try {
      const snap = JSON.parse(input.planSnapshot) as {
        version?: unknown;
        source?: unknown;
        executor?: unknown;
      };
      if (snap.version === 4 || snap.source === 'workbench' || snap.executor === 'workbench') {
        return 'workbench';
      }
    } catch {
      // fall through to legacy
    }
  }
  return 'legacy';
}

export function detectRunExecutorSync(projDb: TekonDatabase, runId: string): 'workbench' | 'legacy' | null {
  const row = projDb
    .prepare(
      `select wi.id as run_id, d.source as demand_source, wi.plan_snapshot as plan_snapshot,
              (select count(*) from jobs j join sessions s on s.id = j.session_id where s.run_id = wi.id) as job_count
       from workflow_instances wi
       left join demands d on d.id = wi.demand_id
       where wi.id = ?`,
    )
    .get(runId) as
    | {
        run_id: string;
        demand_source: string | null;
        plan_snapshot: string | null;
        job_count: number;
      }
    | undefined;
  if (!row) return null;
  return classifyTaskExecutor({
    runId: row.run_id,
    demandSource: row.demand_source,
    planSnapshot: row.plan_snapshot,
    hasJobs: Number(row.job_count ?? 0),
  });
}

export function buildOrchestratorStatusProjection(input: {
  projDb: TekonDatabase;
  hubDb: TekonDatabase;
  projectId: string;
  repoPath: string;
  runId: string;
  nowIso?: string;
}): OrchestratorStatusProjection {
  const { projDb, hubDb, projectId, repoPath, runId } = input;
  const nowIso = input.nowIso ?? new Date().toISOString();

  const wf = projDb
    .prepare(
      `select id, mode, status, pause_reason, decision_version, planning_generation,
              blueprint_status, blueprint_json, blueprint_origin_principal_id,
              blueprint_origin_source, source_commit, updated_at
       from workflow_instances where id = ?`,
    )
    .get(runId) as Record<string, unknown> | undefined;
  if (!wf) {
    throw new TekonDomainError('TASK_NOT_FOUND', `TASK_NOT_FOUND: 找不到任务 '${runId}'。`, 404);
  }
  const executor = detectRunExecutorSync(projDb, runId) ?? 'legacy';
  if (executor !== 'workbench') {
    throw new TekonDomainError(
      'LEGACY_TASK_READONLY',
      `LEGACY_TASK_READONLY: 任务 '${runId}' 属于旧版执行器，不支持主控命令面。`,
      409,
    );
  }

  const wsId = getProjectWorkspaceDbId(projDb);

  const nodeRows = projDb
    .prepare(
      `select id, name, role, status, pause_reason, attempt_generation,
              placement_json, ephemeral_placement_override_json,
              last_diagnostic_code, last_diagnostic_source
       from nodes where run_id = ?
       order by rowid asc`,
    )
    .all(runId) as Array<Record<string, unknown>>;

  const nodes = nodeRows.map((n) => {
    const nodeId = String(n.id);
    const attemptGen = Number(n.attempt_generation ?? 1);
    const authDiag = readAuthoritativeNodeDiagnosticSync(projDb, runId, nodeId, attemptGen);
    const diagCode = authDiag.diagnosticCode;
    const failureDecision = diagCode ? classifyDiagnosticCodeForOrchestrator(diagCode) : null;

    let frozenPlacement: Record<string, unknown> | null = null;
    if (n.placement_json) {
      try {
        frozenPlacement = JSON.parse(String(n.placement_json)) as Record<string, unknown>;
      } catch {
        frozenPlacement = null;
      }
    }
    let ephemeralOverride: Record<string, unknown> | null = null;
    if (n.ephemeral_placement_override_json) {
      try {
        const parsed = JSON.parse(String(n.ephemeral_placement_override_json)) as {
          attemptGeneration?: number;
          placement?: Record<string, unknown>;
        };
        if (parsed.attemptGeneration === attemptGen && parsed.placement) {
          ephemeralOverride = parsed.placement;
        }
      } catch {
        ephemeralOverride = null;
      }
    }
    return {
      nodeId,
      name: n.name ? String(n.name) : nodeId,
      role: String(n.role),
      status: String(n.status),
      pauseReason: n.pause_reason ? String(n.pause_reason) : null,
      attemptGeneration: attemptGen,
      frozenPlacement,
      ephemeralPlacementOverride: ephemeralOverride,
      diagnosticCode: diagCode,
      diagnosticSource: diagCode
        ? authDiag.placementKind === 'worker'
          ? 'remote_hub'
          : 'local_provider'
        : null,
      failureCategory: failureDecision ? failureDecision.category : null,
    };
  });

  // Blueprint & bounded history (max 50)
  let currentBp: Record<string, unknown> | null = null;
  if (wf.blueprint_json) {
    try {
      currentBp = JSON.parse(String(wf.blueprint_json)) as Record<string, unknown>;
    } catch {
      currentBp = null;
    }
  }
  const bpTotalRow = projDb
    .prepare('select count(*) as cnt from blueprint_versions where run_id = ?')
    .get(runId) as { cnt: number };
  const bpTotal = Number(bpTotalRow?.cnt ?? 0);
  const bpRows = projDb
    .prepare(
      `select id, version, source, summary, note, created_at
       from blueprint_versions where run_id = ?
       order by version desc limit 50`,
    )
    .all(runId) as Array<Record<string, unknown>>;

  const questions = listRunQuestionsSync(projDb, runId, { nowIso, limit: 50 });
  const budget = getRunBudgetSnapshot(projDb, runId);
  const stopObs = computeRemoteStopObservation(hubDb, {
    projectId,
    workspaceDbId: wsId,
    runId,
  });

  // Project-authorized online Workers ONLY (never leak cross-project Workers or credentials)
  const onlineWorkers = listHubWorkers(hubDb, { includeRevoked: false })
    .filter((w) => {
      if (w.status !== 'online') return false;
      return w.projectIds.includes('*') || w.projectIds.includes(projectId);
    })
    .map((w) => ({
      workerId: w.id,
      name: w.name,
      os: w.os,
      arch: w.arch,
      trustZone: w.trustZone,
      status: w.status,
      maxConcurrency: w.maxConcurrency,
      activeJobs: w.activeJobs,
      executors: Array.isArray(w.capabilities?.executors) ? w.capabilities.executors : [],
      executorAuth: { ...(w.capabilities?.executorAuth ?? {}) },
      labels: Array.isArray(w.capabilities?.labels) ? w.capabilities.labels : [],
    }));

  // Collect ALL untrusted remote / external / unknown_legacy outputs with exact pre-truncation rawSha256
  const rawUntrusted: UntrustedRemoteDataEnvelope[] = [];

  // 1) Artifacts with origin_kind != 'local'
  const artifactRows = projDb
    .prepare(
      `select id, node_id, doc_key, path, summary, origin_kind, origin_worker_id, origin_job_id
       from artifacts
       where run_id = ? and coalesce(origin_kind, 'unknown_legacy') != 'local'
       order by created_at desc, id desc`,
    )
    .all(runId) as Array<Record<string, unknown>>;

  for (const a of artifactRows) {
    const rawOrigin = normalizeUntrustedOrigin(a.origin_kind);
    const normArtW =
      typeof a.origin_worker_id === 'string' && a.origin_worker_id.trim().length > 0
        ? a.origin_worker_id.trim()
        : null;
    const normArtJ =
      typeof a.origin_job_id === 'string' && a.origin_job_id.trim().length > 0
        ? a.origin_job_id.trim()
        : null;
    const origin =
      rawOrigin === 'remote_worker' && (!normArtW || !normArtJ) ? 'unknown_legacy' : rawOrigin;
    const relPath = String(a.path ?? '');
    const fullPath = relPath ? resolve(repoPath, relPath) : '';
    const sourceRef = {
      artifactId: String(a.id),
      nodeId: a.node_id ? String(a.node_id) : null,
      docKey: a.doc_key ? String(a.doc_key) : null,
      workerId: origin === 'unknown_legacy' ? null : normArtW,
      jobId: origin === 'unknown_legacy' ? null : normArtJ,
    };
    const wrappedFile =
      fullPath && existsSync(fullPath)
        ? wrapUntrustedRemoteFile({
            origin,
            fieldKind: 'artifact_content',
            sourceRef,
            filePath: fullPath,
          })
        : null;
    if (wrappedFile) {
      rawUntrusted.push(wrappedFile);
    } else {
      // File missing or unreadable: emit explicit unavailable marker (NEVER pretend summary is file content!)
      rawUntrusted.push(
        wrapUntrustedUnavailableArtifact({
          origin,
          sourceRef,
        }),
      );
      if (a.summary && String(a.summary).length > 0) {
        rawUntrusted.push(
          wrapUntrustedRemoteData({
            origin,
            fieldKind: 'artifact_summary',
            sourceRef,
            rawContent: String(a.summary),
          }),
        );
      }
    }
  }

  // 2) Remote Worker Jobs: result_json (summary/documentContent) AND independent error_message (even when result_json IS NULL!)
  const hasJobsTable = hubDb
    .prepare("select 1 from sqlite_master where type = 'table' and name = 'hub_worker_jobs'")
    .get();
  if (hasJobsTable) {
    const rawJobRows = hubDb
      .prepare(
        `select id, node_id, attempt, assigned_worker_id, result_json, error_message,
                workspace_db_id, owner_workspace_db_id, legacy_migrated, payload_json
         from hub_worker_jobs
         where project_id = ? and run_id = ?
         order by updated_at desc, id desc`,
      )
      .all(projectId, runId) as Array<Record<string, unknown>>;

    const jobRows = rawJobRows.filter((j) => {
      try {
        const p = j.payload_json ? (JSON.parse(String(j.payload_json)) as { standaloneManual?: unknown }) : null;
        if (p?.standaloneManual === true) return false;
      } catch {
        // ignore
      }
      return isJobBoundToWorkspace(
        {
          ownerWorkspaceDbId: j.owner_workspace_db_id ? String(j.owner_workspace_db_id) : null,
          workspaceDbId: j.workspace_db_id ? String(j.workspace_db_id) : null,
          legacyMigrated: Number(j.legacy_migrated ?? 0) === 1,
        },
        wsId,
      );
    });

    for (const j of jobRows) {
      const baseRef = {
        jobId: String(j.id),
        nodeId: j.node_id ? String(j.node_id) : null,
        attempt: Number(j.attempt ?? 1),
        workerId: j.assigned_worker_id ? String(j.assigned_worker_id) : null,
      };
      if (j.result_json) {
        try {
          const parsed = JSON.parse(String(j.result_json)) as Record<string, unknown>;
          if (typeof parsed.summary === 'string' && parsed.summary.length > 0) {
            rawUntrusted.push(
              wrapUntrustedRemoteData({
                origin: 'remote_worker',
                fieldKind: 'worker_result_summary',
                sourceRef: baseRef,
                rawContent: parsed.summary,
              }),
            );
          }
          if (typeof parsed.documentContent === 'string' && parsed.documentContent.length > 0) {
            rawUntrusted.push(
              wrapUntrustedRemoteData({
                origin: 'remote_worker',
                fieldKind: 'worker_result_document',
                sourceRef: baseRef,
                rawContent: parsed.documentContent,
              }),
            );
          }
        } catch {
          // ignore malformed JSON
        }
      }
      if (typeof j.error_message === 'string' && j.error_message.length > 0) {
        rawUntrusted.push(
          wrapUntrustedRemoteData({
            origin: 'remote_worker',
            fieldKind: 'worker_error_message',
            sourceRef: baseRef,
            rawContent: j.error_message,
          }),
        );
      }
    }
  }

  // 3) Context entries with origin_kind != 'local'
  const ctxRows = projDb
    .prepare(
      `select id, node_id, content, origin_kind, origin_worker_id, origin_job_id
       from task_context_entries
       where run_id = ? and coalesce(origin_kind, 'unknown_legacy') != 'local'
       order by created_at desc, id desc`,
    )
    .all(runId) as Array<Record<string, unknown>>;

  for (const c of ctxRows) {
    const rawOrigin = normalizeUntrustedOrigin(c.origin_kind);
    const normW =
      typeof c.origin_worker_id === 'string' && c.origin_worker_id.trim().length > 0
        ? c.origin_worker_id.trim()
        : null;
    const normJ =
      typeof c.origin_job_id === 'string' && c.origin_job_id.trim().length > 0
        ? c.origin_job_id.trim()
        : null;
    // R6-07: Conservative provenance projection — incomplete/blank remote_worker refs downgrade to unknown_legacy with null refs!
    const safeOrigin =
      rawOrigin === 'remote_worker' && (!normW || !normJ) ? 'unknown_legacy' : rawOrigin;
    rawUntrusted.push(
      wrapUntrustedRemoteData({
        origin: safeOrigin,
        fieldKind: 'context_entry',
        sourceRef: {
          contextEntryId: String(c.id),
          nodeId: c.node_id ? String(c.node_id) : null,
          workerId: safeOrigin === 'unknown_legacy' ? null : normW,
          jobId: safeOrigin === 'unknown_legacy' ? null : normJ,
        },
        rawContent: String(c.content ?? ''),
      }),
    );
  }

  const untrustedRemoteOutputs = capUntrustedRemoteOutputCollection(rawUntrusted);

  const projection: OrchestratorStatusProjection = {
    run: {
      runId: String(wf.id),
      projectId,
      mode: wf.mode ? String(wf.mode) : 'static',
      executor,
      status: String(wf.status),
      pauseReason: wf.pause_reason ? String(wf.pause_reason) : null,
      decisionVersion: Number(wf.decision_version ?? 0),
      planningGeneration: Number(wf.planning_generation ?? 0),
      blueprintStatus: wf.blueprint_status ? String(wf.blueprint_status) : null,
      blueprintOriginPrincipalId: wf.blueprint_origin_principal_id
        ? String(wf.blueprint_origin_principal_id)
        : null,
      blueprintOriginSource: wf.blueprint_origin_source
        ? String(wf.blueprint_origin_source)
        : null,
      sourceCommit: wf.source_commit ? String(wf.source_commit) : null,
      updatedAt: String(wf.updated_at),
    },
    nodes,
    nodesTotalCount: nodes.length,
    nodesTruncated: false,
    blueprint: {
      current: currentBp,
      history: bpRows.map((b) => ({
        id: String(b.id),
        version: Number(b.version),
        source: String(b.source),
        summary: b.summary ? String(b.summary) : null,
        note: b.note ? String(b.note) : null,
        createdAt: String(b.created_at),
      })),
      historyTotalCount: bpTotal,
      historyTruncated: bpTotal > bpRows.length,
    },
    questions,
    budget,
    remoteStopObservation: stopObs.observation,
    onlineWorkers,
    onlineWorkersTotalCount: onlineWorkers.length,
    onlineWorkersTruncated: false,
    untrustedRemoteOutputs,
  };

  return enforceProjectionJsonByteBudget(projection, ORCHESTRATOR_QUERY_LEDGER_MAX_JSON_BYTES);
}

/**
 * Enforces the strict total UTF-8 JSON byte limit (default 256 KiB) on the serialized
 * `OrchestratorStatusProjection` persisted in `orchestrator_command_ledger`.
 * Trim priority: 1) untrustedRemoteOutputs (from tail, preserving rawSha256 & setting truncated/collectionTruncated),
 * 2) blueprint.history (from tail), 3) closed/historical questions (preserving open questions first).
 */
export function enforceProjectionJsonByteBudget(
  projection: OrchestratorStatusProjection,
  maxBytes: number = ORCHESTRATOR_QUERY_LEDGER_MAX_JSON_BYTES,
): OrchestratorStatusProjection {
  const byteSize = () => Buffer.byteLength(JSON.stringify(projection), 'utf8');
  if (byteSize() <= maxBytes) return projection;

  // R4-S1: O(log N) binary-search prefix trimmer (never O(N^2) pop+stringify inside auth lock!)
  const trimListBinarySearch = <T>(
    list: T[],
    assign: (next: T[]) => void,
    markTruncated: () => void,
  ): boolean => {
    if (list.length === 0) return byteSize() <= maxBytes;
    const orig = list.slice();
    // Fast check: even empty list still exceeds maxBytes -> clear immediately in O(1)
    assign([]);
    markTruncated();
    if (byteSize() > maxBytes) {
      return false;
    }
    let lo = 0;
    let hi = orig.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      assign(orig.slice(0, mid));
      if (byteSize() <= maxBytes) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    assign(orig.slice(0, best));
    if (best < orig.length) markTruncated();
    return byteSize() <= maxBytes;
  };

  // 1) Trim untrustedRemoteOutputs items from the end
  if (
    trimListBinarySearch(
      projection.untrustedRemoteOutputs.items,
      (next) => {
        projection.untrustedRemoteOutputs.items = next;
      },
      () => {
        projection.untrustedRemoteOutputs.collectionTruncated = true;
      },
    )
  ) {
    return projection;
  }

  // 2) Trim blueprint.history entries from the end
  if (
    trimListBinarySearch(
      projection.blueprint.history,
      (next) => {
        projection.blueprint.history = next;
      },
      () => {
        projection.blueprint.historyTruncated = true;
      },
    )
  ) {
    return projection;
  }

  // 3) Trim questions (keep open questions first via O(N) stable partition, then binary search!)
  if (projection.questions.items.length > 0) {
    const openQs = projection.questions.items.filter((q) => q.status === 'open');
    const closedQs = projection.questions.items.filter((q) => q.status !== 'open');
    if (
      trimListBinarySearch(
        [...openQs, ...closedQs],
        (next) => {
          projection.questions.items = next;
        },
        () => {
          projection.questions.truncated = true;
        },
      )
    ) {
      return projection;
    }
  }

  // 4) Hard fallback: bound oversized `blueprint.current`
  if (projection.blueprint.current !== null && byteSize() > maxBytes) {
    const bpObj = projection.blueprint.current;
    const rawNodes = Array.isArray(bpObj.nodes) ? bpObj.nodes : [];
    const rawSummary = typeof bpObj.summary === 'string' ? bpObj.summary.slice(0, 512) : null;
    projection.blueprint.current = {
      truncated: true,
      nodeCount: rawNodes.length,
      summary: rawSummary,
    };
    projection.blueprint.historyTruncated = true;
  }
  if (byteSize() <= maxBytes) return projection;

  // 5) Hard fallback: trim `onlineWorkers` with explicit completeness flags (R3-S1 / R4-S1)
  if (
    trimListBinarySearch(
      projection.onlineWorkers,
      (next) => {
        projection.onlineWorkers = next;
      },
      () => {
        projection.onlineWorkersTruncated = true;
      },
    )
  ) {
    return projection;
  }

  // 6) Hard fallback: trim `nodes` (prefer keeping non-passed/non-skipped nodes via O(N) partition + binary search!)
  if (projection.nodes.length > 0) {
    const activeNodes = projection.nodes.filter((n) => n.status !== 'passed' && n.status !== 'skipped');
    const doneNodes = projection.nodes.filter((n) => n.status === 'passed' || n.status === 'skipped');
    trimListBinarySearch(
      [...activeNodes, ...doneNodes],
      (next) => {
        projection.nodes = next;
      },
      () => {
        projection.nodesTruncated = true;
      },
    );
  }
  // 7) Final hard invariant check on serialized UTF-8 byte length (R3-S1)
  if (byteSize() > maxBytes) {
    projection.blueprint.current = null;
    projection.blueprint.historyTruncated = true;
    projection.budget = null;
    if (byteSize() > maxBytes) {
      throw new TekonDomainError(
        'PROJECTION_SIZE_LIMIT_EXCEEDED',
        `PROJECTION_SIZE_LIMIT_EXCEEDED: 查询投影裁剪后仍超过 ${maxBytes} 字节上限。`,
        500,
      );
    }
  }
  return projection;
}

function normalizeUntrustedOrigin(raw: unknown): UntrustedOriginKind {
  if (raw === 'remote_worker' || raw === 'external_handoff') return raw;
  return 'unknown_legacy';
}

export function enqueueOrchestratorOutboxInTx(
  projDb: TekonDatabase,
  input: {
    dedupKey: string;
    commandId: string;
    runId: string;
    actionKind:
      | 'hub_audit_mirror'
      | 'cancel_remote_jobs'
      | 'freeze_queued_jobs'
      | 'unfreeze_queued_jobs';
    payload: Record<string, unknown>;
    nowIso?: string;
  },
): string {
  const id = `oout_${randomUUID()}`;
  const nowIso = input.nowIso ?? new Date().toISOString();
  projDb
    .prepare(
      `insert or ignore into orchestrator_post_commit_outbox
       (id, dedup_key, command_id, run_id, action_kind, payload_json, attempts, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(
      id,
      input.dedupKey,
      input.commandId,
      input.runId,
      input.actionKind,
      JSON.stringify(input.payload),
      nowIso,
      nowIso,
    );
  return id;
}

/**
 * R20-07: Collect ALL valid `reblockAtIso` timestamps persisted across `freeze_queued_jobs` outbox
 * rows for `(runId, freezeEpoch)` (plus optional extra current timestamp), sorted ascending.
 * `freezeQueuedWorkerJobsForRun` / `requeueUnstartedLeasedJobForQuestionInTx` then select the
 * earliest candidate `>= partial_unfreeze_at` per job so repeated pauses in the same continuous
 * freeze cycle NEVER advance the freeze reference or drain remaining TTL!
 */
export function collectFreezeEpochReblockCandidates(
  projDb: TekonDatabase,
  runId: string,
  freezeEpoch: number,
  extraReblockIso?: string | null,
): string[] {
  const candidates: Array<{ ms: number; iso: string }> = [];
  const seen = new Set<string>();
  const add = (iso: unknown): void => {
    if (typeof iso !== 'string' || !iso || seen.has(iso)) return;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return;
    seen.add(iso);
    candidates.push({ ms, iso });
  };
  add(extraReblockIso);
  const siblingFreezeRows = projDb
    .prepare(
      `select payload_json from orchestrator_post_commit_outbox
       where run_id = ? and action_kind = 'freeze_queued_jobs'`,
    )
    .all(runId) as Array<{ payload_json: string }>;
  for (const sfr of siblingFreezeRows) {
    try {
      const sp = JSON.parse(sfr.payload_json) as Record<string, unknown>;
      if (Number(sp.freezeEpoch ?? 0) !== freezeEpoch) continue;
      add(sp.reblockAtIso);
    } catch {
      // ignore malformed sibling payload
    }
  }
  candidates.sort((a, b) => a.ms - b.ms);
  return candidates.map((c) => c.iso);
}

/**
 * Drains pending `orchestrator_post_commit_outbox` rows idempotently into Hub DB.
 * Safe to invoke immediately after commit, on Hub startup, on periodic sweep, and on command replay.
 */
export function flushOrchestratorPostCommitOutbox(
  projDb: TekonDatabase,
  hubDb: TekonDatabase,
  options: {
    projectId: string;
    systemActor: HubPrincipal;
    commandId?: string;
    runId?: string;
    actionKinds?: Array<
      'hub_audit_mirror' | 'cancel_remote_jobs' | 'freeze_queued_jobs' | 'unfreeze_queued_jobs'
    >;
    excludeActionKinds?: Array<
      'hub_audit_mirror' | 'cancel_remote_jobs' | 'freeze_queued_jobs' | 'unfreeze_queued_jobs'
    >;
    limit?: number;
    /** Optional deterministic clock override (R21-S4) forwarded to Hub freeze/unfreeze/requeue helpers. */
    nowMs?: number;
  },
): { processed: number; completed: number; failed: number } {
  const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
  const where: string[] = ['completed_at is null'];
  const params: unknown[] = [];
  if (options.commandId) {
    where.push('command_id = ?');
    params.push(options.commandId);
  }
  if (options.runId) {
    where.push('run_id = ?');
    params.push(options.runId);
  }
  if (options.actionKinds && options.actionKinds.length > 0) {
    where.push(`action_kind in (${options.actionKinds.map(() => '?').join(', ')})`);
    params.push(...options.actionKinds);
  }
  if (options.excludeActionKinds && options.excludeActionKinds.length > 0) {
    where.push(`action_kind not in (${options.excludeActionKinds.map(() => '?').join(', ')})`);
    params.push(...options.excludeActionKinds);
  }
  params.push(limit);

  const rows = projDb
    .prepare(
      `select id, dedup_key, command_id, run_id, action_kind, payload_json
       from orchestrator_post_commit_outbox
       where ${where.join(' and ')}
       order by created_at asc, id asc
       limit ?`,
    )
    .all(...params) as Array<{
    id: string;
    dedup_key: string;
    command_id: string;
    run_id: string;
    action_kind: string;
    payload_json: string;
  }>;

  let completed = 0;
  let failed = 0;
  const wsId = getProjectWorkspaceDbId(projDb);

  for (const row of rows) {
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    try {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      if (row.action_kind === 'hub_audit_mirror') {
        appendHubAuditEvent(hubDb, {
          type: String(payload.type ?? 'hub.orchestrator.command_accepted'),
          principalId: payload.principalId ? String(payload.principalId) : null,
          principalKind: payload.principalKind ? String(payload.principalKind) : null,
          projectId: options.projectId,
          surface: payload.surface ? String(payload.surface) : null,
          dedupKey: row.dedup_key,
          payload: (payload.auditPayload as Record<string, unknown>) ?? payload,
        });
      } else if (row.action_kind === 'cancel_remote_jobs') {
        const initiatedBy =
          payload.initiatedBy && typeof payload.initiatedBy === 'object'
            ? (payload.initiatedBy as { principalId: string; principalKind: string })
            : undefined;
        cancelWorkerJobsForRun(hubDb, {
          projectId: options.projectId,
          runId: row.run_id,
          actor: options.systemActor,
          workspaceDbId: wsId,
          reason: typeof payload.reason === 'string' ? payload.reason : 'Orchestrator requested run cancellation',
          cancelSource: 'operator',
          initiatedBy,
        });
      } else if (row.action_kind === 'freeze_queued_jobs') {
        const freezeEpoch = Number(payload.freezeEpoch ?? 0);
        const liveWf = projDb
          .prepare(
            'select status, pause_reason, user_pause_active, queue_freeze_since_at, freeze_epoch from workflow_instances where id = ?',
          )
          .get(row.run_id) as
          | {
              status: string;
              pause_reason: string | null;
              user_pause_active: number | null;
              queue_freeze_since_at: string | null;
              freeze_epoch: number | null;
            }
          | undefined;
        // Guard against stale delayed freeze outbox re-freezing an already-resumed Run!
        // R4-01 / R14-03 / R17-01: Pass authoritative `queue_freeze_since_at` AND live `excludeHandoffClaims` ONLY when
        // Run is paused solely on `awaiting_external` (no user_pause_active AND no open unexpired question!).
        // Also replay any durable `requeueTarget` intent (from a crash between Project freeze commit and Hub requeue)!
        const reqTarget =
          payload.requeueTarget && typeof payload.requeueTarget === 'object'
            ? (payload.requeueTarget as {
                jobId?: string;
                attempt?: number;
                leaseId?: string;
                workerId?: string;
                hasActiveProjectReservation?: boolean;
              })
            : null;
        // R18-S1 / R19-S2 / R20-07: Collect ALL `reblockAtIso` candidates across all `freeze_queued_jobs`
        // outbox rows in `(run_id, freezeEpoch)` so Hub selects the EARLIEST candidate `>= partial_unfreeze_at`
        // per job (preventing both stale pre-unfreeze rows AND redundant later pauses from draining TTL)!
        const reblockAtIso: string | null =
          typeof payload.reblockAtIso === 'string' ? payload.reblockAtIso : null;
        const reblockCandidatesIso = collectFreezeEpochReblockCandidates(
          projDb,
          row.run_id,
          freezeEpoch,
          reblockAtIso,
        );
        const hasOpenQ = Boolean(
          projDb
            .prepare(
              `select 1 from run_questions
               where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
               limit 1`,
            )
            .get(row.run_id, nowIso),
        );
        const liveFreezeEpoch = Number(liveWf?.freeze_epoch ?? 0);
        const isPureAwaitingExternal = Boolean(
          liveWf &&
            liveWf.status === 'paused' &&
            liveWf.pause_reason === 'awaiting_external' &&
            Number(liveWf.user_pause_active ?? 0) !== 1 &&
            !hasOpenQ,
        );
        const stillInMatchingFreeze = Boolean(
          liveWf &&
            (liveWf.status === 'paused' || Number(liveWf.user_pause_active ?? 0) === 1) &&
            liveWf.queue_freeze_since_at &&
            liveFreezeEpoch === freezeEpoch,
        );
        const inNewerFreezeCycle = Boolean(
          liveWf &&
            (liveWf.status === 'paused' || Number(liveWf.user_pause_active ?? 0) === 1) &&
            liveWf.queue_freeze_since_at &&
            liveFreezeEpoch > freezeEpoch,
        );
        const isRunFullyUnfrozen = Boolean(
          liveWf &&
            liveWf.status === 'running' &&
            Number(liveWf.user_pause_active ?? 0) !== 1 &&
            !liveWf.queue_freeze_since_at &&
            !hasOpenQ,
        );
        if (
          reqTarget &&
          typeof reqTarget.jobId === 'string' &&
          typeof reqTarget.attempt === 'number' &&
          typeof reqTarget.leaseId === 'string' &&
          typeof reqTarget.workerId === 'string'
        ) {
          const canonicalResIdOutbox = `wres:${reqTarget.jobId}:a${reqTarget.attempt}:inv1`;
          const liveHasProjRes =
            reqTarget.hasActiveProjectReservation === true ||
            Boolean(
              projDb
                .prepare('select 1 from run_budget_reservations where id = ? and run_id = ? limit 1')
                .get(canonicalResIdOutbox, row.run_id),
            );
          const reqRes = requeueUnstartedLeasedJobForQuestionInTx(hubDb, {
            jobId: reqTarget.jobId,
            attempt: reqTarget.attempt,
            leaseId: reqTarget.leaseId,
            workerId: reqTarget.workerId,
            freezeEpoch,
            hasActiveProjectReservation: liveHasProjRes,
            frozenAtIso:
              liveWf?.queue_freeze_since_at ??
              (typeof payload.frozenAtIso === 'string' ? payload.frozenAtIso : nowIso),
            reblockAtIso,
            reblockCandidatesIso,
            nowMs,
          });
          // R18-01 / R18-02: Always converge based on the target job's ACTUAL persisted Hub state
          // (NEVER depend on whether `reqRes.requeued` happened to flip a row in this specific replay)!
          const targetJobRow = hubDb
            .prepare(
              `select j.status, j.job_kind, j.lease_id, j.assigned_worker_id, j.queue_ttl_remaining_ms,
                      a.executed, a.frozen_in_epoch
               from hub_worker_jobs j
               left join hub_worker_job_attempts a on a.job_id = j.id and a.attempt = j.attempt
               where j.id = ? and j.attempt = ?`,
            )
            .get(reqTarget.jobId, reqTarget.attempt) as
            | {
                status: string;
                job_kind: string;
                lease_id: string | null;
                assigned_worker_id: string | null;
                queue_ttl_remaining_ms: number | null;
                executed: number | null;
                frozen_in_epoch: number | null;
              }
            | undefined;
          if (
            !reqRes.requeued &&
            targetJobRow &&
            targetJobRow.status === 'leased' &&
            targetJobRow.lease_id === reqTarget.leaseId &&
            Number(targetJobRow.executed ?? 0) !== 1
          ) {
            // Requeue CAS missed while the exact unstarted lease is still active: keep outbox pending for retry!
            throw new Error(
              `REQUEUE_CAS_RETRY: 目标未启动租约 '${reqTarget.jobId}' 仍处于 leased 状态，保留出箱稍后重试。`,
            );
          }
          if (
            targetJobRow &&
            targetJobRow.status === 'queued' &&
            targetJobRow.queue_ttl_remaining_ms !== null
          ) {
            const targetFrozenEpoch = Math.max(
              freezeEpoch,
              Number(targetJobRow.frozen_in_epoch ?? 0),
            );
            if (isRunFullyUnfrozen) {
              // Secondary-crash or delayed-replay convergence: Run already resumed -> unfreeze job unconditionally!
              unfreezeQueuedWorkerJobsForRun(hubDb, {
                projectId: options.projectId,
                runId: row.run_id,
                freezeEpoch: Math.max(targetFrozenEpoch, liveFreezeEpoch),
                workspaceDbId: wsId,
                frozenAtIso: typeof payload.frozenAtIso === 'string' ? payload.frozenAtIso : nowIso,
                reblockCandidatesIso,
                nowMs,
              });
            } else if (isPureAwaitingExternal && targetJobRow.job_kind === 'handoff_claim') {
              // Partial-unfreeze-first convergence: Run returned to pure `awaiting_external` -> unfreeze `handoff_claim`!
              unfreezeQueuedWorkerJobsForRun(hubDb, {
                projectId: options.projectId,
                runId: row.run_id,
                freezeEpoch: Math.max(targetFrozenEpoch, liveFreezeEpoch),
                workspaceDbId: wsId,
                frozenAtIso:
                  liveWf?.queue_freeze_since_at ??
                  (typeof payload.frozenAtIso === 'string' ? payload.frozenAtIso : nowIso),
                reblockCandidatesIso,
                onlyHandoffClaims: true,
                nowMs,
              });
            } else if (inNewerFreezeCycle && liveWf?.queue_freeze_since_at) {
              // Advance frozen_in_epoch cleanly into the live newer freeze cycle
              const liveNewerCandidates = collectFreezeEpochReblockCandidates(
                projDb,
                row.run_id,
                liveFreezeEpoch,
                reblockAtIso,
              );
              freezeQueuedWorkerJobsForRun(hubDb, {
                projectId: options.projectId,
                runId: row.run_id,
                freezeEpoch: liveFreezeEpoch,
                workspaceDbId: wsId,
                frozenAtIso: liveWf.queue_freeze_since_at,
                reblockAtIso,
                reblockCandidatesIso: liveNewerCandidates,
                excludeHandoffClaims: isPureAwaitingExternal,
                nowMs,
              });
            }
          }
        }
        if (stillInMatchingFreeze && liveWf?.queue_freeze_since_at) {
          freezeQueuedWorkerJobsForRun(hubDb, {
            projectId: options.projectId,
            runId: row.run_id,
            freezeEpoch,
            workspaceDbId: wsId,
            frozenAtIso: liveWf.queue_freeze_since_at,
            reblockAtIso,
            reblockCandidatesIso,
            excludeHandoffClaims: isPureAwaitingExternal,
            nowMs,
          });
          // R18-01 / R21-08: When Run is currently in pure `awaiting_external`, also guarantee any previously frozen
          // (or missed-freeze after partial unfreeze!) `handoff_claim` jobs from `<= freezeEpoch` are unfrozen & compensated!
          if (isPureAwaitingExternal) {
            unfreezeQueuedWorkerJobsForRun(hubDb, {
              projectId: options.projectId,
              runId: row.run_id,
              freezeEpoch,
              workspaceDbId: wsId,
              frozenAtIso: liveWf.queue_freeze_since_at,
              reblockCandidatesIso,
              onlyHandoffClaims: true,
              nowMs,
            });
          }
        } else if (inNewerFreezeCycle && liveWf?.queue_freeze_since_at) {
          const liveNewerCandidates = collectFreezeEpochReblockCandidates(
            projDb,
            row.run_id,
            liveFreezeEpoch,
            reblockAtIso,
          );
          freezeQueuedWorkerJobsForRun(hubDb, {
            projectId: options.projectId,
            runId: row.run_id,
            freezeEpoch: liveFreezeEpoch,
            workspaceDbId: wsId,
            frozenAtIso: liveWf.queue_freeze_since_at,
            reblockAtIso,
            reblockCandidatesIso: liveNewerCandidates,
            excludeHandoffClaims: isPureAwaitingExternal,
            nowMs,
          });
        }
      } else if (row.action_kind === 'unfreeze_queued_jobs') {
        const expectedFreezeEpoch = Number(payload.expectedFreezeEpoch ?? 0);
        const frozenAtIso = typeof payload.frozenAtIso === 'string' ? payload.frozenAtIso : null;
        const onlyHandoffClaims = payload.onlyHandoffClaims === true;
        const liveWf = projDb
          .prepare(
            'select status, pause_reason, user_pause_active, queue_freeze_since_at, freeze_epoch from workflow_instances where id = ?',
          )
          .get(row.run_id) as
          | {
              status: string;
              pause_reason: string | null;
              user_pause_active: number | null;
              queue_freeze_since_at: string | null;
              freeze_epoch: number | null;
            }
          | undefined;
        if (onlyHandoffClaims) {
          // R14-02: Partial unfreeze for `handoff_claim` when Run returned to pure `awaiting_external`
          // (no user_pause_active AND no remaining open question) while keeping `node_exec` siblings frozen!
          const hasOpenQ = Boolean(
            projDb
              .prepare(
                `select 1 from run_questions
                 where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
                 limit 1`,
              )
              .get(row.run_id, nowIso),
          );
          if (
            liveWf &&
            liveWf.status === 'paused' &&
            liveWf.pause_reason === 'awaiting_external' &&
            Number(liveWf.user_pause_active ?? 0) !== 1 &&
            !hasOpenQ &&
            Number(liveWf.freeze_epoch ?? 0) === expectedFreezeEpoch
          ) {
            const unfreezeReblockCandidates = collectFreezeEpochReblockCandidates(
              projDb,
              row.run_id,
              expectedFreezeEpoch,
            );
            unfreezeQueuedWorkerJobsForRun(hubDb, {
              projectId: options.projectId,
              runId: row.run_id,
              freezeEpoch: expectedFreezeEpoch,
              workspaceDbId: wsId,
              frozenAtIso,
              reblockCandidatesIso: unfreezeReblockCandidates,
              onlyHandoffClaims: true,
              nowMs,
            });
          }
        } else if (
          !liveWf?.queue_freeze_since_at &&
          Number(liveWf?.freeze_epoch ?? 0) === expectedFreezeEpoch
        ) {
          // Only full-unfreeze if Run is no longer in that freeze cycle!
          // R5-01 / R21-08: Pass BOTH `frozenAtIso` AND `reblockCandidatesIso` so even if a post-partial-unfreeze
          // re-pause freeze outbox was never delivered before resume/replay, TTL is still compensated!
          const unfreezeReblockCandidates = collectFreezeEpochReblockCandidates(
            projDb,
            row.run_id,
            expectedFreezeEpoch,
          );
          unfreezeQueuedWorkerJobsForRun(hubDb, {
            projectId: options.projectId,
            runId: row.run_id,
            freezeEpoch: expectedFreezeEpoch,
            workspaceDbId: wsId,
            frozenAtIso,
            reblockCandidatesIso: unfreezeReblockCandidates,
            nowMs,
          });
        }
      }

      projDb
        .prepare(
          `update orchestrator_post_commit_outbox
           set completed_at = ?, attempts = attempts + 1, last_error = null, updated_at = ?
           where id = ?`,
        )
        .run(nowIso, nowIso, row.id);
      completed += 1;
    } catch (err) {
      failed += 1;
      const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      try {
        projDb
          .prepare(
            `update orchestrator_post_commit_outbox
             set attempts = attempts + 1, last_error = ?, updated_at = ?
             where id = ?`,
          )
          .run(errMsg, nowIso, row.id);
      } catch {
        // ignore secondary update error
      }
    }
  }

  return { processed: rows.length, completed, failed };
}

/**
 * Executes `orchestrator.queryStatus` cleanly on either an already-mounted Project DB handle
 * OR a lightweight temporary `fileMustExist: true` handle (ZERO `mountProject` / `jobRunner.start` /
 * `scanAndRecoverAdmissions` side effects!).
 */
export async function executeOrchestratorQueryStatus(input: {
  hubDb: TekonDatabase;
  projectId: string;
  principal: HubPrincipal;
  surface?: string | null;
  userHome?: string;
  systemActor: HubPrincipal;
  mountedProject?: { db: TekonDatabase; repoPath: string; writeQueue?: WriteQueue } | null;
  runId: string;
  idempotencyKey: string;
  expectedDecisionVersion: number | null;
}): Promise<{
  commandId: string;
  replayed: boolean;
  projection: OrchestratorStatusProjection;
}> {
  const recordPreTxHubDenial = (code: string, message: string): void => {
    appendHubAuditEvent(input.hubDb, {
      type: 'hub.orchestrator.denied',
      principalId: input.principal.id,
      principalKind: input.principal.kind,
      projectId: input.projectId,
      surface: input.surface ?? null,
      payload: {
        targetPath: 'orchestrator.queryStatus',
        runId: input.runId,
        idempotencyKey: input.idempotencyKey,
        reasonCode: code,
        message: message.slice(0, 300),
      },
    });
  };

  let idempotencyKey: string;
  try {
    idempotencyKey = assertValidOrchestratorIdempotencyKey(input.idempotencyKey);
  } catch (err) {
    const code = err instanceof TekonDomainError ? err.code : 'INVALID_IDEMPOTENCY_KEY';
    const msg = err instanceof Error ? err.message : String(err);
    recordPreTxHubDenial(code, msg);
    throw err;
  }
  if (
    input.expectedDecisionVersion !== null &&
    (!Number.isInteger(input.expectedDecisionVersion) || input.expectedDecisionVersion < 0)
  ) {
    const msg = 'INVALID_EXPECTED_VERSION: expectedDecisionVersion 必须为非负整数或显式 null。';
    recordPreTxHubDenial('INVALID_EXPECTED_VERSION', msg);
    throw new TekonDomainError('INVALID_EXPECTED_VERSION', msg, 400);
  }

  const payloadSha = computeOrchestratorPayloadHash({
    projectId: input.projectId,
    runId: input.runId,
    commandType: 'query_status',
    expectedDecisionVersion: input.expectedDecisionVersion,
  });

  // Resolve DB handle WITHOUT mounting or creating a missing DB!
  let tempDb: TekonDatabase | null = null;
  let projDb: TekonDatabase;
  let openRepoPath: string;
  if (input.mountedProject) {
    projDb = input.mountedProject.db;
    openRepoPath = input.mountedProject.repoPath;
  } else {
    let reg: ReturnType<typeof assertRegisteredProjectRepoIdentity>;
    try {
      reg = assertRegisteredProjectRepoIdentity(input.hubDb, input.projectId, {
        requireInitializedDb: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = msg.startsWith('PROJECT_DB_MISSING')
        ? 'PROJECT_DB_MISSING'
        : 'PROJECT_REBOUND_OR_REMOVED';
      recordPreTxHubDenial(code, msg);
      throw new TekonDomainError(code, msg, 409);
    }
    openRepoPath = reg.repoPath;
    try {
      tempDb = openTekonDatabase({ filename: reg.dbPath, fileMustExist: true });
    } catch (err) {
      const msg = `PROJECT_DB_MISSING: 项目 '${input.projectId}' 数据库不可用或已消失，禁止自动建库 (${err instanceof Error ? err.message : String(err)})。`;
      recordPreTxHubDenial('PROJECT_DB_MISSING', msg);
      throw new TekonDomainError('PROJECT_DB_MISSING', msg, 409);
    }
    const verRow = tempDb
      .prepare('select max(version) as max_ver from schema_migrations')
      .get() as { max_ver: number | null } | undefined;
    if ((verRow?.max_ver ?? 0) < PROJECT_SCHEMA_VERSION) {
      tempDb.close();
      const msg = `PROJECT_SCHEMA_UPGRADE_REQUIRED: 项目 '${input.projectId}' 数据库尚未升级至 v${PROJECT_SCHEMA_VERSION}（当前 v${verRow?.max_ver ?? 0}），只读查询不触发自动迁移。`;
      recordPreTxHubDenial('PROJECT_SCHEMA_UPGRADE_REQUIRED', msg);
      throw new TekonDomainError('PROJECT_SCHEMA_UPGRADE_REQUIRED', msg, 409);
    }
    if ((verRow?.max_ver ?? 0) > PROJECT_WRITER_PROTOCOL_VERSION) {
      tempDb.close();
      const msg = 'SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN: 项目数据库版本高于当前支持版本。';
      recordPreTxHubDenial('SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN', msg);
      throw new TekonDomainError('SCHEMA_TOO_NEW_DOWNGRADE_FORBIDDEN', msg, 409);
    }
    projDb = tempDb;
  }

  try {
    type TxOutcome =
      | {
          kind: 'accepted';
          commandId: string;
          projection: OrchestratorStatusProjection;
        }
      | {
          kind: 'replayed';
          commandId: string;
          projection: OrchestratorStatusProjection;
        }
      | {
          kind: 'rejected';
          commandId: string | null;
          code: string;
          message: string;
          httpStatus: number;
          runExists: boolean;
        };

    const runQueryTx = (): TxOutcome => {
      try {
        assertOrchestratorAuthorizedForOpenHandleSync({
          hubDb: input.hubDb,
          projDb,
          principal: input.principal,
          projectId: input.projectId,
          openRepoPath,
        });
      } catch (err) {
        const code = err instanceof TekonDomainError ? err.code : 'PROJECT_REBOUND_OR_REMOVED';
        const msg = err instanceof Error ? err.message : String(err);
        recordPreTxHubDenial(code, msg);
        throw err;
      }

      const tx = projDb.transaction((): TxOutcome => {
        const nowIso = new Date().toISOString();
        const wfRow = projDb
          .prepare('select id, decision_version from workflow_instances where id = ?')
          .get(input.runId) as
          | { id: string; decision_version: number | null }
          | undefined;
        const wfExists = wfRow
          ? {
              id: wfRow.id,
              executor: detectRunExecutorSync(projDb, input.runId),
              decision_version: wfRow.decision_version,
            }
          : undefined;

        // 1) Idempotency lookup FIRST (before live decision_version check!)
        const existing = projDb
          .prepare(
            `select command_id, payload_sha256, accepted_response_json
             from orchestrator_command_ledger
             where principal_id = ? and project_id = ? and command_type = 'query_status' and idempotency_key = ?`,
          )
          .get(input.principal.id, input.projectId, idempotencyKey) as
          | { command_id: string; payload_sha256: string; accepted_response_json: string }
          | undefined;

        if (existing) {
          if (existing.payload_sha256 === payloadSha) {
            const replayId = `rpl_${randomUUID()}`;
            appendAuditEventTxn(projDb, {
              runId: input.runId,
              type: 'orchestrator.command.replayed',
              principalId: input.principal.id,
              principalKind: input.principal.kind,
              payload: {
                commandType: 'query_status',
                commandId: existing.command_id,
                replayEventId: replayId,
                idempotencyKey,
              },
              createdAt: nowIso,
            });
            enqueueOrchestratorOutboxInTx(projDb, {
              dedupKey: `orch_replay:${replayId}`,
              commandId: existing.command_id,
              runId: input.runId,
              actionKind: 'hub_audit_mirror',
              payload: {
                type: 'hub.orchestrator.command_replayed',
                principalId: input.principal.id,
                principalKind: input.principal.kind,
                surface: input.surface ?? null,
                auditPayload: {
                  targetPath: 'orchestrator.queryStatus',
                  commandType: 'query_status',
                  commandId: existing.command_id,
                  replayEventId: replayId,
                  runId: input.runId,
                  idempotencyKey,
                },
              },
              nowIso,
            });
            return {
              kind: 'replayed',
              commandId: existing.command_id,
              projection: JSON.parse(existing.accepted_response_json) as OrchestratorStatusProjection,
            };
          }
          const rejectId = `rej_${randomUUID()}`;
          if (wfExists) {
            appendAuditEventTxn(projDb, {
              runId: input.runId,
              type: 'orchestrator.command.rejected',
              principalId: input.principal.id,
              principalKind: input.principal.kind,
              payload: {
                commandType: 'query_status',
                idempotencyKey,
                reasonCode: 'IDEMPOTENCY_CONFLICT',
              },
              createdAt: nowIso,
            });
            enqueueOrchestratorOutboxInTx(projDb, {
              dedupKey: `orch_reject:${rejectId}`,
              commandId: rejectId,
              runId: input.runId,
              actionKind: 'hub_audit_mirror',
              payload: {
                type: 'hub.orchestrator.denied',
                principalId: input.principal.id,
                principalKind: input.principal.kind,
                surface: input.surface ?? null,
                auditPayload: {
                  targetPath: 'orchestrator.queryStatus',
                  runId: input.runId,
                  idempotencyKey,
                  reasonCode: 'IDEMPOTENCY_CONFLICT',
                },
              },
              nowIso,
            });
          }
          return {
            kind: 'rejected',
            commandId: wfExists ? rejectId : null,
            code: 'IDEMPOTENCY_CONFLICT',
            message: `IDEMPOTENCY_CONFLICT: 幂等键 '${idempotencyKey}' 已被不同请求载荷占用。`,
            httpStatus: 409,
            runExists: Boolean(wfExists),
          };
        }

        if (!wfExists) {
          return {
            kind: 'rejected',
            commandId: null,
            code: 'TASK_NOT_FOUND',
            message: `TASK_NOT_FOUND: 找不到任务 '${input.runId}'。`,
            httpStatus: 404,
            runExists: false,
          };
        }
        if ((wfExists.executor ?? 'legacy') !== 'workbench') {
          const rejectId = `rej_${randomUUID()}`;
          appendAuditEventTxn(projDb, {
            runId: input.runId,
            type: 'orchestrator.command.rejected',
            principalId: input.principal.id,
            principalKind: input.principal.kind,
            payload: {
              commandType: 'query_status',
              idempotencyKey,
              reasonCode: 'LEGACY_TASK_READONLY',
            },
            createdAt: nowIso,
          });
          enqueueOrchestratorOutboxInTx(projDb, {
            dedupKey: `orch_reject:${rejectId}`,
            commandId: rejectId,
            runId: input.runId,
            actionKind: 'hub_audit_mirror',
            payload: {
              type: 'hub.orchestrator.denied',
              principalId: input.principal.id,
              principalKind: input.principal.kind,
              surface: input.surface ?? null,
              auditPayload: {
                targetPath: 'orchestrator.queryStatus',
                runId: input.runId,
                idempotencyKey,
                reasonCode: 'LEGACY_TASK_READONLY',
              },
            },
            nowIso,
          });
          return {
            kind: 'rejected',
            commandId: rejectId,
            code: 'LEGACY_TASK_READONLY',
            message: `LEGACY_TASK_READONLY: 任务 '${input.runId}' 属于旧版执行器，不支持主控命令面。`,
            httpStatus: 409,
            runExists: true,
          };
        }

        const liveVer = Number(wfExists.decision_version ?? 0);
        if (input.expectedDecisionVersion !== null && input.expectedDecisionVersion !== liveVer) {
          const rejectId = `rej_${randomUUID()}`;
          appendAuditEventTxn(projDb, {
            runId: input.runId,
            type: 'orchestrator.command.rejected',
            principalId: input.principal.id,
            principalKind: input.principal.kind,
            payload: {
              commandType: 'query_status',
              idempotencyKey,
              expectedDecisionVersion: input.expectedDecisionVersion,
              actualDecisionVersion: liveVer,
              reasonCode: 'DECISION_VERSION_CONFLICT',
            },
            createdAt: nowIso,
          });
          enqueueOrchestratorOutboxInTx(projDb, {
            dedupKey: `orch_reject:${rejectId}`,
            commandId: rejectId,
            runId: input.runId,
            actionKind: 'hub_audit_mirror',
            payload: {
              type: 'hub.orchestrator.denied',
              principalId: input.principal.id,
              principalKind: input.principal.kind,
              surface: input.surface ?? null,
              auditPayload: {
                targetPath: 'orchestrator.queryStatus',
                runId: input.runId,
                idempotencyKey,
                expectedDecisionVersion: input.expectedDecisionVersion,
                actualDecisionVersion: liveVer,
                reasonCode: 'DECISION_VERSION_CONFLICT',
              },
            },
            nowIso,
          });
          return {
            kind: 'rejected',
            commandId: rejectId,
            code: 'DECISION_VERSION_CONFLICT',
            message: `DECISION_VERSION_CONFLICT: 期望决策版本 v${input.expectedDecisionVersion} 与当前版本 v${liveVer} 不一致，请使用 expectedDecisionVersion: null 重新发现。`,
            httpStatus: 409,
            runExists: true,
          };
        }

        const projection = buildOrchestratorStatusProjection({
          projDb,
          hubDb: input.hubDb,
          projectId: input.projectId,
          repoPath: openRepoPath,
          runId: input.runId,
          nowIso,
        });
        const serializedProjection = JSON.stringify(projection);
        if (Buffer.byteLength(serializedProjection, 'utf8') > ORCHESTRATOR_QUERY_LEDGER_MAX_JSON_BYTES) {
          throw new TekonDomainError(
            'PROJECTION_SIZE_LIMIT_EXCEEDED',
            `PROJECTION_SIZE_LIMIT_EXCEEDED: 查询投影超过 ${ORCHESTRATOR_QUERY_LEDGER_MAX_JSON_BYTES} 字节上限。`,
            500,
          );
        }
        const commandId = `ocmd_${randomUUID()}`;
        projDb
          .prepare(
            `insert into orchestrator_command_ledger (
               principal_id, project_id, command_type, idempotency_key, command_id, run_id,
               payload_sha256, expected_decision_version, expected_attempt_generation,
               resulting_decision_version, accepted_response_json, created_at
             ) values (?, ?, 'query_status', ?, ?, ?, ?, ?, null, ?, ?, ?)`,
          )
          .run(
            input.principal.id,
            input.projectId,
            idempotencyKey,
            commandId,
            input.runId,
            payloadSha,
            input.expectedDecisionVersion,
            liveVer,
            serializedProjection,
            nowIso,
          );
        appendAuditEventTxn(projDb, {
          runId: input.runId,
          type: 'orchestrator.command.accepted',
          principalId: input.principal.id,
          principalKind: input.principal.kind,
          payload: {
            commandType: 'query_status',
            commandId,
            idempotencyKey,
            expectedDecisionVersion: input.expectedDecisionVersion,
            resultingDecisionVersion: liveVer,
          },
          createdAt: nowIso,
        });
        enqueueOrchestratorOutboxInTx(projDb, {
          dedupKey: `orch_cmd:${commandId}`,
          commandId,
          runId: input.runId,
          actionKind: 'hub_audit_mirror',
          payload: {
            type: 'hub.orchestrator.command_accepted',
            principalId: input.principal.id,
            principalKind: input.principal.kind,
            surface: input.surface ?? null,
            auditPayload: {
              targetPath: 'orchestrator.queryStatus',
              commandType: 'query_status',
              commandId,
              runId: input.runId,
              idempotencyKey,
              expectedDecisionVersion: input.expectedDecisionVersion,
              resultingDecisionVersion: liveVer,
            },
          },
          nowIso,
        });
        return { kind: 'accepted', commandId, projection };
      });
      return tx.immediate();
    };

    // Strict lock ordering:
    // - Mounted project: Layer 1 (withProjectLifecycleLock) -> Layer 2 (withOrchestratorAuthLock) -> Layer 3 (writeQueue -> Project TX)
    // - Unmounted (zero-mount): Layer 2 (withOrchestratorAuthLockSync) -> Layer 3 (Project TX)
    let outcome: TxOutcome;
    if (input.mountedProject) {
      const mq = input.mountedProject.writeQueue;
      outcome = await withProjectLifecycleLock(openRepoPath, () =>
        withOrchestratorAuthLock(
          input.userHome,
          () => (mq ? mq.enqueue(() => runQueryTx()) : runQueryTx()),
          { hubDbPath: input.hubDb.filenamePath },
        ),
      );
    } else {
      outcome = withOrchestratorAuthLockSync(
        input.userHome,
        () => runQueryTx(),
        { hubDbPath: input.hubDb.filenamePath },
      );
    }

    // Read-only queryStatus MUST ONLY flush its OWN hub_audit_mirror outbox record — NEVER drain another command's business outbox!
    if (outcome.commandId) {
      flushOrchestratorPostCommitOutbox(projDb, input.hubDb, {
        projectId: input.projectId,
        systemActor: input.systemActor,
        commandId: outcome.commandId,
        actionKinds: ['hub_audit_mirror'],
      });
    }

    if (outcome.kind === 'rejected') {
      if (!outcome.runExists) {
        appendHubAuditEvent(input.hubDb, {
          type: 'hub.orchestrator.denied',
          principalId: input.principal.id,
          principalKind: input.principal.kind,
          projectId: input.projectId,
          surface: input.surface ?? null,
          payload: {
            targetPath: 'orchestrator.queryStatus',
            runId: input.runId,
            idempotencyKey,
            reasonCode: outcome.code,
          },
        });
      }
      throw new TekonDomainError(outcome.code, outcome.message, outcome.httpStatus);
    }

    return {
      commandId: outcome.commandId,
      replayed: outcome.kind === 'replayed',
      projection: outcome.projection,
    };
  } finally {
    if (tempDb) {
      try {
        tempDb.close();
      } catch {
        // ignore
      }
    }
  }
}
