import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { openTekonDatabase, type TekonDatabase } from '../db/connection.js';
import { appendHubAuditEvent } from '../hub/hub-db.js';
import {
  canAccessProject,
  hasScope,
  isHubGlobalAdmin,
  type HubPrincipal,
} from '../hub/principal-store.js';
import { getHubProject } from '../hub/project-registry.js';
import { redactSecrets } from '../security/secrets.js';
import { MAX_WORKER_ARTIFACT_BYTES } from './git-bundle-sync.js';
import {
  computePayloadSha256,
  ensureHubWorkerSigningKeyPair,
  signWorkerJobEnvelope,
  type WorkerJobEnvelope,
} from './worker-envelope.js';
import {
  DEFAULT_WORKER_LEASE_TTL_MS,
  getHubWorker,
} from './worker-registry.js';
import { isCrossTrustBoundaryWorker, workerSatisfiesRequest } from './worker-router.js';

export const MAX_WORKER_JOB_ARTIFACTS = 20;
export const MAX_TOTAL_WORKER_ARTIFACT_BYTES = 50 * 1024 * 1024; // 50 MiB
const SAFE_TRUST_ZONE_RE = /^[a-zA-Z0-9._-]{1,48}$/u;

export type WorkerJobKind = 'node_exec' | 'handoff_claim';
export type WorkerJobStatus =
  | 'queued'
  | 'leased'
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'cancelled';

export interface WorkerJobRecord {
  id: string;
  projectId: string;
  runId: string;
  nodeId: string;
  requestId: string | null;
  jobKind: WorkerJobKind;
  driver: string | null;
  targetWorkerId: string | null;
  assignedWorkerId: string | null;
  requiresCapabilities: string[];
  requiresWrite: boolean;
  targetOs: string | null;
  crossBoundaryApproved: boolean;
  approvedWorkerId: string | null;
  approvedTrustZone: string | null;
  approvedAttempt: number | null;
  status: WorkerJobStatus;
  payload: Record<string, unknown>;
  payloadJson: string;
  /** Hub-internal handoff token; NEVER exposed to workers or list DTOs (P1-09). */
  internalHandoffToken: string | null;
  envelopeSignature: string | null;
  leaseId: string | null;
  leaseExpiresAt: string | null;
  attempt: number;
  result: Record<string, unknown> | null;
  errorMessage: string | null;
  /** P1-10: Persistent cross-DB P1-A handoff commit intent & recovery metadata. */
  handoffCommitKey: string | null;
  handoffCommitState: 'pending' | 'submitted' | null;
  handoffCommitResultJson: string | null;
  createdByPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

/**
 * P1-09: Sanitized public DTO returned by `worker.listJobs` — strips raw payload, leaseId,
 * internalHandoffToken, envelopeSignature, and unredacted result bodies!
 */
export interface PublicWorkerJobView {
  id: string;
  projectId: string;
  runId: string;
  nodeId: string;
  requestId: string | null;
  jobKind: WorkerJobKind;
  driver: string | null;
  targetWorkerId: string | null;
  assignedWorkerId: string | null;
  requiresCapabilities: string[];
  requiresWrite: boolean;
  targetOs: string | null;
  crossBoundaryApproved: boolean;
  approvedWorkerId: string | null;
  approvedTrustZone: string | null;
  status: WorkerJobStatus;
  attempt: number;
  resultSummary: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface ClaimedWorkerJob {
  jobId: string;
  payloadJson: string;
  envelope: WorkerJobEnvelope;
  signatureBase64Url: string;
}

export interface WorkerArtifactRecord {
  id: string;
  jobId: string;
  workerId: string;
  attempt: number;
  kind: 'git_bundle' | 'evidence' | 'output_doc';
  filename: string;
  mimeType: string;
  sha256: string;
  sizeBytes: number;
  storagePath: string;
  createdAt: string;
}

function mapJobRow(row: Record<string, unknown>): WorkerJobRecord {
  const payloadJson = String(row.payload_json ?? '{}');
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(payloadJson) as Record<string, unknown>;
  } catch {
    payload = {};
  }
  let result: Record<string, unknown> | null = null;
  if (row.result_json) {
    try {
      result = JSON.parse(String(row.result_json)) as Record<string, unknown>;
    } catch {
      result = null;
    }
  }
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    runId: String(row.run_id),
    nodeId: String(row.node_id),
    requestId: row.request_id ? String(row.request_id) : null,
    jobKind: String(row.job_kind) as WorkerJobKind,
    driver: row.driver ? String(row.driver) : (typeof payload.driver === 'string' ? payload.driver : null),
    targetWorkerId: row.target_worker_id ? String(row.target_worker_id) : null,
    assignedWorkerId: row.assigned_worker_id ? String(row.assigned_worker_id) : null,
    requiresCapabilities: JSON.parse(String(row.requires_capabilities_json ?? '[]')) as string[],
    requiresWrite: Number(row.requires_write ?? 0) === 1,
    targetOs: row.target_os ? String(row.target_os) : null,
    crossBoundaryApproved: Number(row.cross_boundary_approved ?? 0) === 1,
    approvedWorkerId: row.approved_worker_id ? String(row.approved_worker_id) : null,
    approvedTrustZone: row.approved_trust_zone ? String(row.approved_trust_zone) : null,
    approvedAttempt:
      row.approved_attempt !== null && row.approved_attempt !== undefined
        ? Number(row.approved_attempt)
        : null,
    status: String(row.status) as WorkerJobStatus,
    payload,
    payloadJson,
    internalHandoffToken: row.internal_handoff_token ? String(row.internal_handoff_token) : null,
    envelopeSignature: row.envelope_signature ? String(row.envelope_signature) : null,
    leaseId: row.lease_id ? String(row.lease_id) : null,
    leaseExpiresAt: row.lease_expires_at ? String(row.lease_expires_at) : null,
    attempt: Number(row.attempt ?? 1),
    result,
    errorMessage: row.error_message ? String(row.error_message) : null,
    handoffCommitKey: row.handoff_commit_key ? String(row.handoff_commit_key) : null,
    handoffCommitState:
      row.handoff_commit_state === 'pending' || row.handoff_commit_state === 'submitted'
        ? row.handoff_commit_state
        : null,
    handoffCommitResultJson: row.handoff_commit_result_json
      ? String(row.handoff_commit_result_json)
      : null,
    createdByPrincipalId: row.created_by_principal_id ? String(row.created_by_principal_id) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : null,
  };
}

export function toPublicWorkerJobView(job: WorkerJobRecord): PublicWorkerJobView {
  const rawSummary =
    job.result && typeof job.result.summary === 'string'
      ? redactSecrets(job.result.summary).content.slice(0, 500)
      : null;
  return {
    id: job.id,
    projectId: job.projectId,
    runId: job.runId,
    nodeId: job.nodeId,
    requestId: job.requestId,
    jobKind: job.jobKind,
    driver: job.driver,
    targetWorkerId: job.targetWorkerId,
    assignedWorkerId: job.assignedWorkerId,
    requiresCapabilities: job.requiresCapabilities,
    requiresWrite: job.requiresWrite,
    targetOs: job.targetOs,
    crossBoundaryApproved: job.crossBoundaryApproved,
    approvedWorkerId: job.approvedWorkerId,
    approvedTrustZone: job.approvedTrustZone,
    status: job.status,
    attempt: job.attempt,
    resultSummary: rawSummary,
    errorMessage: job.errorMessage,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    completedAt: job.completedAt,
  };
}

function assertPrincipalActiveInDb(db: TekonDatabase, principalId: string, nowMs: number): void {
  const row = db
    .prepare('select revoked_at, expires_at from hub_principals where id = ?')
    .get(principalId) as { revoked_at: string | null; expires_at: string } | undefined;
  if (!row || row.revoked_at || Date.parse(row.expires_at) <= nowMs) {
    throw new Error('FORBIDDEN: Worker 关联令牌已吊销或过期。');
  }
}

export function enqueueWorkerJob(
  db: TekonDatabase,
  input: {
    projectId: string;
    runId: string;
    nodeId: string;
    requestId?: string;
    jobKind: WorkerJobKind;
    driver?: string | null;
    targetWorkerId?: string | null;
    requiresCapabilities?: string[];
    requiresWrite?: boolean;
    targetOs?: string | null;
    /** Explicit cross-boundary approval binding (P0-05: defaults to unapproved `false` when remote!). */
    crossBoundaryApproved?: boolean;
    approvedWorkerId?: string | null;
    approvedTrustZone?: string | null;
    /** Hub-internal handoff token stored ONLY in internal_handoff_token column (P1-09). */
    internalHandoffToken?: string | null;
    payload: Record<string, unknown>;
    actor: HubPrincipal;
  },
): WorkerJobRecord {
  if (input.actor.kind === 'worker') {
    throw new Error('FORBIDDEN: Worker 凭据无权入队新任务。');
  }
  if (!hasScope(input.actor, 'operate')) {
    throw new Error('FORBIDDEN: 需要 operate 或更高权限才可入队远端 Worker 任务。');
  }
  if (!canAccessProject(input.actor, input.projectId)) {
    throw new Error(`FORBIDDEN: 无权访问项目 '${input.projectId}'。`);
  }
  // P1-10: handoff_claim jobs MUST carry valid requestId AND internalHandoffToken!
  if (input.jobKind === 'handoff_claim') {
    if (!input.requestId?.trim() || !input.internalHandoffToken?.trim()) {
      throw new Error(
        'HANDOFF_JOB_INVALID: handoff_claim 任务必须绑定有效的 requestId 与 Hub 内部交接令牌。',
      );
    }
  }

  // Strip any accidental handoffToken from public payload (P1-09)
  const sanitizedPayload = { ...input.payload };
  delete sanitizedPayload.handoffToken;

  const driver =
    input.driver?.trim() ||
    (typeof sanitizedPayload.driver === 'string' && sanitizedPayload.driver.trim()
      ? sanitizedPayload.driver.trim()
      : null);
  const nowIso = new Date().toISOString();
  const id = `wjob_${randomUUID().slice(0, 12)}`;
  const payloadJson = JSON.stringify(sanitizedPayload);
  const reqCaps = [...new Set(input.requiresCapabilities ?? [])];
  const approved = input.crossBoundaryApproved === true;

  // P0-05: Enforce strict mutual exclusivity & approval authorization right at Core API!
  const optApprovedWorker = input.approvedWorkerId?.trim() || null;
  const optApprovedZone = input.approvedTrustZone?.trim() || null;
  if (optApprovedWorker && optApprovedZone) {
    throw new Error(
      'INVALID_APPROVAL_SCOPE: 不能同时指定 approvedWorkerId 与 approvedTrustZone，请选择 Worker 级或信任域级审批。',
    );
  }
  let initialApprovedWorkerId: string | null = null;
  let initialApprovedTrustZone: string | null = null;
  if (approved) {
    const canApprove = hasScope(input.actor, 'approve') || hasScope(input.actor, 'admin');
    if (optApprovedZone) {
      if (!canApprove) {
        throw new Error('FORBIDDEN: 需要 approve 或 admin 权限才可在入队时批准跨信任边界任务。');
      }
      if (!SAFE_TRUST_ZONE_RE.test(optApprovedZone)) {
        throw new Error(`INVALID_TRUST_ZONE: 非法信任域标识 '${optApprovedZone}'。`);
      }
      initialApprovedTrustZone = optApprovedZone;
    } else {
      const boundWorkerId = optApprovedWorker || input.targetWorkerId?.trim() || null;
      if (boundWorkerId) {
        const w = getHubWorker(db, boundWorkerId);
        const isLocalSafe =
          Boolean(w && !w.revokedAt) &&
          (w!.projectIds.includes('*') || w!.projectIds.includes(input.projectId)) &&
          !isCrossTrustBoundaryWorker(w!, { requiresWrite: input.requiresWrite });
        if (!isLocalSafe && !canApprove) {
          throw new Error('FORBIDDEN: 需要 approve 或 admin 权限才可在入队时批准跨信任边界任务。');
        }
        initialApprovedWorkerId = boundWorkerId;
      } else {
        if (!canApprove) {
          throw new Error('FORBIDDEN: 需要 approve 或 admin 权限才可在入队时批准跨信任边界任务。');
        }
        initialApprovedTrustZone = 'remote-worker';
      }
    }
  }

  const tx = db.transaction(() => {
    // P1-08: Persistent idempotency on (project_id, run_id, request_id) — interrupted handoffs
    // can NEVER be silently re-enqueued; only explicit `resumeInterruptedWorkerJob` advances attempt!
    if (input.requestId) {
      const existing = db
        .prepare(
          `select id, status from hub_worker_jobs
           where project_id = ? and run_id = ? and request_id = ?`,
        )
        .get(input.projectId, input.runId, input.requestId) as
        | { id: string; status: string }
        | undefined;
      if (existing) {
        throw new Error(
          `WORKER_JOB_DUPLICATE: 交接请求 '${input.requestId}' 已存在任务 ${existing.id}（状态：${existing.status}），禁止重复自动入队。`,
        );
      }
    }

    db.prepare(
      `insert into hub_worker_jobs
        (id, project_id, run_id, node_id, request_id, job_kind, driver, target_worker_id,
         requires_capabilities_json, requires_write, target_os,
         cross_boundary_approved, approved_worker_id, approved_trust_zone, approved_attempt,
         status, payload_json, internal_handoff_token, attempt, created_by_principal_id, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, 1, ?, ?, ?)`,
    ).run(
      id,
      input.projectId,
      input.runId,
      input.nodeId,
      input.requestId ?? null,
      input.jobKind,
      driver,
      input.targetWorkerId ?? null,
      JSON.stringify(reqCaps),
      input.requiresWrite ? 1 : 0,
      input.targetOs ?? null,
      approved ? 1 : 0,
      initialApprovedWorkerId,
      initialApprovedTrustZone,
      approved ? 1 : null,
      payloadJson,
      input.internalHandoffToken ?? null,
      input.actor.id,
      nowIso,
      nowIso,
    );

    appendHubAuditEvent(db, {
      type: 'hub.worker.job_enqueued',
      principalId: input.actor.id,
      principalKind: input.actor.kind,
      projectId: input.projectId,
      payload: {
        jobId: id,
        runId: input.runId,
        nodeId: input.nodeId,
        jobKind: input.jobKind,
        driver,
        targetWorkerId: input.targetWorkerId ?? null,
        requiresWrite: Boolean(input.requiresWrite),
        crossBoundaryApproved: approved,
      },
    });

    return getWorkerJob(db, id)!;
  });

  return tx.immediate();
}

export function getWorkerJob(db: TekonDatabase, jobId: string): WorkerJobRecord | null {
  const row = db
    .prepare('select * from hub_worker_jobs where id = ?')
    .get(jobId) as Record<string, unknown> | undefined;
  return row ? mapJobRow(row) : null;
}

export function listWorkerJobs(
  db: TekonDatabase,
  options: {
    projectId?: string;
    runId?: string;
    status?: WorkerJobStatus;
    limit?: number;
    viewer?: HubPrincipal;
  } = {},
): WorkerJobRecord[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (options.projectId) {
    clauses.push('project_id = ?');
    params.push(options.projectId);
  }
  if (options.runId) {
    clauses.push('run_id = ?');
    params.push(options.runId);
  }
  if (options.status) {
    clauses.push('status = ?');
    params.push(options.status);
  }
  const where = clauses.length > 0 ? `where ${clauses.join(' and ')}` : '';
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const rows = db
    .prepare(`select * from hub_worker_jobs ${where} order by created_at desc limit ?`)
    .all(...params, limit) as Array<Record<string, unknown>>;
  const jobs = rows.map(mapJobRow);
  const viewer = options.viewer;
  // P0-03: Only TRUE Hub Global Admin skips project filtering (legacy single-repo sessions stay pinned!).
  if (!viewer || (isHubGlobalAdmin(viewer) && !viewer.id.startsWith('prn_legacy_'))) {
    return jobs;
  }
  return jobs.filter((j) => canAccessProject(viewer, j.projectId));
}

/**
 * P0-05: Binds cross-boundary approval explicitly to `(targetWorkerId | trustZone, attempt)`!
 */
export function approveCrossBoundaryWorkerJob(
  db: TekonDatabase,
  jobId: string,
  actor: HubPrincipal,
  options: { targetWorkerId?: string; trustZone?: string } = {},
): WorkerJobRecord {
  if (actor.kind === 'worker' || (!hasScope(actor, 'approve') && !hasScope(actor, 'admin'))) {
    throw new Error('FORBIDDEN: 需要 approve 或 admin 权限批准跨信任边界任务。');
  }
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    const job = getWorkerJob(db, jobId);
    if (!job) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (!canAccessProject(actor, job.projectId)) {
      throw new Error('FORBIDDEN: 无权操作该项目下的远端任务。');
    }
    if (job.status !== 'queued') {
      throw new Error(`WORKER_JOB_STATE_INVALID: 仅 queued 任务可批准跨边界执行（当前 ${job.status}）。`);
    }

    // P0-05: Worker-level approval and Trust-Zone-level approval are MUTUALLY EXCLUSIVE!
    const optWorker = options.targetWorkerId?.trim() || null;
    const optZone = options.trustZone?.trim() || null;
    if (optWorker && optZone) {
      throw new Error(
        'INVALID_APPROVAL_SCOPE: 不能同时指定 targetWorkerId 与 trustZone，请选择 Worker 级或信任域级审批。',
      );
    }

    let bindWorkerId: string | null = null;
    let bindTrustZone: string | null = null;
    if (optWorker || (!optZone && job.targetWorkerId)) {
      bindWorkerId = optWorker ?? job.targetWorkerId;
      const w = bindWorkerId ? getHubWorker(db, bindWorkerId) : null;
      if (!w || w.revokedAt) {
        throw new Error(`WORKER_NOT_FOUND: 审批目标 Worker '${bindWorkerId}' 不存在或已吊销。`);
      }
      if (!w.projectIds.includes('*') && !w.projectIds.includes(job.projectId)) {
        throw new Error(`FORBIDDEN: 目标 Worker '${bindWorkerId}' 未被授权访问项目 '${job.projectId}'。`);
      }
      bindTrustZone = null; // Strictly bound to this single Worker — NEVER widened to the whole trustZone!
    } else {
      bindTrustZone = optZone ?? 'remote-worker';
      if (!SAFE_TRUST_ZONE_RE.test(bindTrustZone)) {
        throw new Error(`INVALID_TRUST_ZONE: 非法信任域标识 '${bindTrustZone}'。`);
      }
      bindWorkerId = null;
    }

    db.prepare(
      `update hub_worker_jobs
       set cross_boundary_approved = 1,
           approved_worker_id = ?,
           approved_trust_zone = ?,
           approved_attempt = ?,
           updated_at = ?
       where id = ? and status = 'queued'`,
    ).run(bindWorkerId, bindTrustZone, job.attempt, nowIso, jobId);

    appendHubAuditEvent(db, {
      type: 'hub.worker.job_cross_boundary_approved',
      principalId: actor.id,
      principalKind: actor.kind,
      projectId: job.projectId,
      payload: {
        jobId,
        runId: job.runId,
        nodeId: job.nodeId,
        approvedWorkerId: bindWorkerId,
        approvedTrustZone: bindTrustZone,
        approvedAttempt: job.attempt,
      },
    });
    return getWorkerJob(db, jobId)!;
  });
  return tx.immediate();
}

/**
 * Atomic IMMEDIATE job claim by an outbound Worker:
 * - P0-01: Signs ALL security-relevant fields into `WorkerJobEnvelope`
 * - P0-05: Dynamically re-evaluates Hub-authoritative `worker.trustZone` inside the claim tx!
 * - P1-13: Filters by Worker's project scope and paginates past non-matching jobs (zero starvation!)
 */
export function claimNextWorkerJob(
  db: TekonDatabase,
  input: {
    workerId: string;
    principalId: string;
    leaseTtlMs?: number;
    userHome?: string;
    hubTrustZone?: string;
    nowMs?: number;
  },
): ClaimedWorkerJob | null {
  const signingKey = ensureHubWorkerSigningKeyPair({ userHome: input.userHome });
  const now = input.nowMs ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const leaseTtlMs = Math.max(5_000, Math.min(300_000, input.leaseTtlMs ?? DEFAULT_WORKER_LEASE_TTL_MS));
  const leaseExpiresAt = new Date(now + leaseTtlMs).toISOString();

  const tx = db.transaction(() => {
    assertPrincipalActiveInDb(db, input.principalId, now);
    const worker = getHubWorker(db, input.workerId);
    if (!worker || worker.revokedAt) {
      throw new Error('WORKER_NOT_FOUND: Worker 不存在或已被吊销。');
    }
    if (worker.principalId !== input.principalId) {
      throw new Error('FORBIDDEN: 令牌身份与请求 Worker ID 不匹配。');
    }
    if (worker.status !== 'online' || Date.parse(worker.leaseExpiresAt) <= now) {
      return null;
    }
    if (worker.activeJobs >= worker.maxConcurrency) {
      return null;
    }

    // P1-13: Narrow SQL by worker's authorized projectIds + readOnly/OS pre-filters and use
    // starvation-free keyset pagination (NO 2,000-row cap!) so unmatchable jobs never starve later jobs!
    const hasWildcard = worker.projectIds.includes('*');
    if (!hasWildcard && worker.projectIds.length === 0) return null;

    const projectFilterSql = hasWildcard
      ? ''
      : `and project_id in (${worker.projectIds.map(() => '?').join(', ')})`;
    const readOnlyFilterSql = worker.policySummary.readOnly ? 'and requires_write = 0' : '';
    const baseParams: unknown[] = [
      worker.id,
      worker.os.toLowerCase(),
      ...(hasWildcard ? [] : worker.projectIds),
    ];

    const pageSize = 100;
    let cursorCreatedAt: string | null = null;
    let cursorId: string | null = null;
    for (;;) {
      const cursorSql =
        cursorCreatedAt !== null && cursorId !== null
          ? 'and (created_at > ? or (created_at = ? and id > ?))'
          : '';
      const cursorParams =
        cursorCreatedAt !== null && cursorId !== null
          ? [cursorCreatedAt, cursorCreatedAt, cursorId]
          : [];
      const candidates = db
        .prepare(
          `select * from hub_worker_jobs
           where status = 'queued'
             and (target_worker_id is null or target_worker_id = ?)
             and (target_os is null or lower(target_os) = ?)
             ${readOnlyFilterSql}
             ${projectFilterSql}
             ${cursorSql}
           order by created_at asc, id asc
           limit ?`,
        )
        .all(...baseParams, ...cursorParams, pageSize) as Array<Record<string, unknown>>;

      if (candidates.length === 0) return null;

      for (const row of candidates) {
        const job = mapJobRow(row);
        const check = workerSatisfiesRequest(
          db,
          worker,
          {
            projectId: job.projectId,
            requiresCapabilities: job.requiresCapabilities,
            requiresWrite: job.requiresWrite,
            targetOs: job.targetOs ?? undefined,
            driver: job.driver ?? undefined,
          },
          now,
        );
        if (!check.ok) continue;

        // P0-05: Dynamically verify cross-trust-boundary approval inside the claim tx!
        // Worker-level approval (`approvedWorkerId !== null`) ONLY authorizes that exact Worker!
        const crossBoundary = isCrossTrustBoundaryWorker(worker, {
          requiresWrite: job.requiresWrite,
          hubTrustZone: input.hubTrustZone,
        });
        if (crossBoundary) {
          const attemptMatch = job.approvedAttempt === job.attempt;
          const scopeMatch =
            job.approvedWorkerId !== null
              ? job.approvedWorkerId === worker.id
              : job.approvedTrustZone !== null && job.approvedTrustZone === worker.trustZone;
          if (!job.crossBoundaryApproved || !attemptMatch || !scopeMatch) {
            continue;
          }
        }

        const leaseId = `lease_${randomBytes(12).toString('hex')}`;
        const envelope: WorkerJobEnvelope = {
          version: 1,
          jobId: job.id,
          workerId: worker.id,
          projectId: job.projectId,
          runId: job.runId,
          nodeId: job.nodeId,
          requestId: job.requestId,
          jobKind: job.jobKind,
          driver: job.driver,
          targetOs: job.targetOs,
          requiresCapabilities: [...job.requiresCapabilities],
          leaseId,
          attempt: job.attempt,
          requiresWrite: job.requiresWrite,
          issuedAt: nowIso,
          expiresAt: leaseExpiresAt,
          payloadSha256: computePayloadSha256(job.payloadJson),
        };
        const signatureBase64Url = signWorkerJobEnvelope(envelope, signingKey.privateKeyPem);

        const claimed = db
          .prepare(
            `update hub_worker_jobs
             set status = 'leased', assigned_worker_id = ?, lease_id = ?, lease_expires_at = ?,
                 envelope_signature = ?, updated_at = ?
             where id = ? and status = 'queued'`,
          )
          .run(worker.id, leaseId, leaseExpiresAt, signatureBase64Url, nowIso, job.id);
        if (claimed.changes !== 1) continue;

        db.prepare(
          `update hub_workers
           set active_jobs = active_jobs + 1, last_heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
           where id = ?`,
        ).run(nowIso, leaseExpiresAt, nowIso, worker.id);

        appendHubAuditEvent(db, {
          type: 'hub.worker.job_leased',
          principalId: worker.principalId,
          principalKind: 'worker',
          projectId: job.projectId,
          payload: {
            jobId: job.id,
            workerId: worker.id,
            leaseId,
            runId: job.runId,
            nodeId: job.nodeId,
            attempt: job.attempt,
            trustZone: worker.trustZone,
          },
        });

        return {
          jobId: job.id,
          payloadJson: job.payloadJson,
          envelope,
          signatureBase64Url,
        };
      }

      if (candidates.length < pageSize) break;
      const lastRow = candidates[candidates.length - 1]!;
      cursorCreatedAt = String(lastRow.created_at);
      cursorId = String(lastRow.id);
    }

    return null;
  });

  return tx.immediate();
}

function expireJobIfPastLease(
  db: TekonDatabase,
  jobId: string,
  workerId: string,
  nowIso: string,
): void {
  const res = db
    .prepare(
      `update hub_worker_jobs
       set status = 'interrupted', error_message = ?, updated_at = ?
       where id = ? and assigned_worker_id = ? and status in ('leased', 'running')
         and lease_expires_at is not null and lease_expires_at <= ?`,
    )
    .run('任务租约已过期，安全转入 interrupted。', nowIso, jobId, workerId, nowIso);
  if (res.changes === 1) {
    db.prepare(
      `update hub_workers set active_jobs = max(0, active_jobs - 1), updated_at = ? where id = ?`,
    ).run(nowIso, workerId);
  }
}

/**
 * P0-02 + P1-03: Exclusive first-start CAS (`leased -> running`), rejecting duplicates and expired leases!
 */
export function startWorkerJobLease(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    leaseTtlMs?: number;
    nowMs?: number;
  },
): WorkerJobRecord {
  const now = input.nowMs ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const leaseTtlMs = Math.max(5_000, Math.min(300_000, input.leaseTtlMs ?? DEFAULT_WORKER_LEASE_TTL_MS));
  const nextExpiresAt = new Date(now + leaseTtlMs).toISOString();

  const tx = db.transaction(() => {
    assertPrincipalActiveInDb(db, input.principalId, now);
    const worker = getHubWorker(db, input.workerId);
    if (!worker || worker.revokedAt || worker.principalId !== input.principalId) {
      throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
    }
    const existing = getWorkerJob(db, input.jobId);
    if (!existing) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (existing.status === 'running' && existing.leaseId === input.leaseId) {
      throw new Error('WORKER_LEASE_ALREADY_STARTED: 该租约已启动执行，拒绝重复启动。');
    }
    const res = db
      .prepare(
        `update hub_worker_jobs
         set status = 'running', lease_expires_at = ?, updated_at = ?
         where id = ? and assigned_worker_id = ? and lease_id = ?
           and status = 'leased' and lease_expires_at > ?`,
      )
      .run(nextExpiresAt, nowIso, input.jobId, input.workerId, input.leaseId, nowIso);
    if (res.changes !== 1) {
      expireJobIfPastLease(db, input.jobId, input.workerId, nowIso);
      return null;
    }
    db.prepare(
      `update hub_workers set last_heartbeat_at = ?, lease_expires_at = ?, updated_at = ? where id = ?`,
    ).run(nowIso, nextExpiresAt, nowIso, input.workerId);
    return getWorkerJob(db, input.jobId)!;
  });
  const started = tx.immediate();
  if (!started) {
    throw new Error('WORKER_LEASE_LOST: 任务租约已过期或失效，拒绝启动执行。');
  }
  return started;
}

/**
 * P0-02 + P1-03 + P1-04: Periodic lease renewal for an already-`running` job (strictly checks `lease_expires_at > now`!).
 */
export function renewWorkerJobLease(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    leaseTtlMs?: number;
    nowMs?: number;
  },
): WorkerJobRecord {
  const now = input.nowMs ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const leaseTtlMs = Math.max(5_000, Math.min(300_000, input.leaseTtlMs ?? DEFAULT_WORKER_LEASE_TTL_MS));
  const leaseExpiresAt = new Date(now + leaseTtlMs).toISOString();

  const tx = db.transaction(() => {
    assertPrincipalActiveInDb(db, input.principalId, now);
    const worker = getHubWorker(db, input.workerId);
    if (!worker || worker.revokedAt || worker.principalId !== input.principalId) {
      throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
    }
    const res = db
      .prepare(
        `update hub_worker_jobs
         set lease_expires_at = ?, updated_at = ?
         where id = ? and assigned_worker_id = ? and lease_id = ?
           and status = 'running' and lease_expires_at > ?`,
      )
      .run(leaseExpiresAt, nowIso, input.jobId, input.workerId, input.leaseId, nowIso);
    if (res.changes !== 1) {
      expireJobIfPastLease(db, input.jobId, input.workerId, nowIso);
      return null;
    }
    db.prepare(
      `update hub_workers set last_heartbeat_at = ?, lease_expires_at = ?, updated_at = ? where id = ?`,
    ).run(nowIso, leaseExpiresAt, nowIso, input.workerId);
    return getWorkerJob(db, input.jobId)!;
  });
  const renewed = tx.immediate();
  if (!renewed) {
    throw new Error('WORKER_LEASE_LOST: 任务租约已过期或被中断，请立即停止执行。');
  }
  return renewed;
}

/**
 * P1-03 + P1-10 + P1-11: Validates an active non-expired `running` lease (without finalizing yet)
 * so Hub can submit & verify P1-A handoffs BEFORE marking the Worker Job `completed`.
 */
export function assertWorkerJobRunningLease(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    nowMs?: number;
  },
): WorkerJobRecord {
  const now = input.nowMs ?? Date.now();
  const nowIso = new Date(now).toISOString();
  assertPrincipalActiveInDb(db, input.principalId, now);
  const worker = getHubWorker(db, input.workerId);
  if (!worker || worker.revokedAt || worker.principalId !== input.principalId) {
    throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
  }
  const job = getWorkerJob(db, input.jobId);
  if (!job) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
  if (
    job.assignedWorkerId !== input.workerId ||
    job.leaseId !== input.leaseId ||
    job.status !== 'running' ||
    !job.leaseExpiresAt ||
    job.leaseExpiresAt <= nowIso
  ) {
    expireJobIfPastLease(db, input.jobId, input.workerId, nowIso);
    throw new Error('WORKER_LEASE_LOST: 任务租约已过期、未启动或被中断，拒绝操作。');
  }
  return job;
}

export function completeWorkerJob(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    status: 'completed' | 'failed';
    result?: Record<string, unknown>;
    errorMessage?: string;
    /** Set ONLY by Hub immediately after P1-A handoff.submit already committed, preventing split-brain. */
    allowHandoffCommitted?: boolean;
    nowMs?: number;
  },
): WorkerJobRecord {
  if (input.status !== 'completed' && input.status !== 'failed') {
    throw new Error(`INVALID_JOB_STATUS: 非法的完成状态 '${String(input.status)}'。`);
  }
  const now = input.nowMs ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const safeErr = input.errorMessage
    ? redactSecrets(input.errorMessage).content.slice(0, 2000)
    : null;
  const safeResult = input.result
    ? (JSON.parse(redactSecrets(JSON.stringify(input.result)).content) as Record<string, unknown>)
    : null;

  const tx = db.transaction(() => {
    const existing = getWorkerJob(db, input.jobId);
    if (!existing) {
      throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    }
    // P1-11: Restrict `allowHandoffCommitted` STRICTLY to `status === 'completed'` on a `handoff_claim`
    // job that has persisted cross-DB commit evidence (`handoffCommitKey` + `handoffCommitState`)!
    const validHandoffCommitted =
      input.allowHandoffCommitted === true &&
      input.status === 'completed' &&
      existing.jobKind === 'handoff_claim' &&
      Boolean(existing.handoffCommitKey) &&
      (existing.handoffCommitState === 'pending' || existing.handoffCommitState === 'submitted');
    if (input.allowHandoffCommitted === true && !validHandoffCommitted) {
      throw new Error(
        'INVALID_HANDOFF_COMMIT_STATE: 仅存在持久化交接提交依据的 handoff_claim 成功路径允许使用提交后收敛标志。',
      );
    }

    if (!validHandoffCommitted) {
      assertPrincipalActiveInDb(db, input.principalId, now);
    }
    const worker = getHubWorker(db, input.workerId);
    if (
      !worker ||
      (!validHandoffCommitted && worker.revokedAt) ||
      worker.principalId !== input.principalId
    ) {
      throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
    }
    // P1-11: UNCONDITIONALLY validate `result.artifactIds` on BOTH `completed` AND `failed` (zero bypasses!)
    if (input.result?.artifactIds !== undefined) {
      verifyWorkerJobArtifactRefs(db, existing, input.result.artifactIds);
    }
    // P1-03 + P1-10: Strict lease_expires_at > nowIso & status === 'running'
    // (or 'leased' ONLY for immediate local failure; or 'interrupted' ONLY when persisted P1-A commit succeeded!).
    const allowedStatuses =
      validHandoffCommitted
        ? "('running', 'interrupted')"
        : input.status === 'failed'
          ? "('leased', 'running')"
          : "('running')";
    const expiryGuardSql = validHandoffCommitted ? '' : 'and lease_expires_at > ?';
    const commitStateVal = validHandoffCommitted ? 'submitted' : null;
    const queryParams: unknown[] = [
      input.status,
      safeResult ? JSON.stringify(safeResult) : null,
      safeErr,
      nowIso,
      nowIso,
      ...(commitStateVal ? [commitStateVal] : []),
      input.jobId,
      input.workerId,
      input.leaseId,
      ...(expiryGuardSql ? [nowIso] : []),
    ];
    const commitStateSetSql = commitStateVal ? ', handoff_commit_state = ?' : '';
    const res = db
      .prepare(
        `update hub_worker_jobs
         set status = ?, result_json = ?, error_message = ?, completed_at = ?, updated_at = ?${commitStateSetSql}
         where id = ? and assigned_worker_id = ? and lease_id = ?
           and status in ${allowedStatuses} ${expiryGuardSql}`,
      )
      .run(...queryParams);
    if (res.changes !== 1) {
      expireJobIfPastLease(db, input.jobId, input.workerId, nowIso);
      return null;
    }
    if (existing.status === 'leased' || existing.status === 'running') {
      db.prepare(
        `update hub_workers set active_jobs = max(0, active_jobs - 1), updated_at = ? where id = ?`,
      ).run(nowIso, input.workerId);
    }

    appendHubAuditEvent(db, {
      type: input.status === 'completed' ? 'hub.worker.job_completed' : 'hub.worker.job_failed',
      principalId: worker.principalId,
      principalKind: 'worker',
      projectId: existing.projectId,
      payload: {
        jobId: existing.id,
        workerId: worker.id,
        leaseId: input.leaseId,
        runId: existing.runId,
        nodeId: existing.nodeId,
        attempt: existing.attempt,
        status: input.status,
      },
    });
    return getWorkerJob(db, input.jobId)!;
  });
  const done = tx.immediate();
  if (!done) {
    throw new Error('WORKER_LEASE_LOST: 任务租约已过期、未启动或已被中断，结果被安全拒收。');
  }
  return done;
}

/**
 * Red Line #7 + P0-05 + P1-10: Explicit operator/user resume of an `interrupted` job.
 * - Resets cross-boundary approval bindings AND clears previous attempt's handoff commit metadata!
 * - For `handoff_claim` jobs, STRICTLY requires `handoffReconcileVerified === true` (via `resumeOrReconcileWorkerJob`)
 *   so neither CLI nor any Core caller can ever bypass cross-DB three-state reconciliation!
 */
export function resumeInterruptedWorkerJob(
  db: TekonDatabase,
  input: {
    jobId: string;
    actor: HubPrincipal;
    targetWorkerId?: string | null;
    /** Internal guard set ONLY after cross-DB three-state reconciliation confirmed `not_committed`. */
    handoffReconcileVerified?: boolean;
  },
): WorkerJobRecord {
  if (input.actor.kind === 'worker' || !hasScope(input.actor, 'operate')) {
    throw new Error('FORBIDDEN: 需要 operate 或更高权限才可显式恢复中断任务。');
  }
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    const job = getWorkerJob(db, input.jobId);
    if (!job) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (!canAccessProject(input.actor, job.projectId)) {
      throw new Error('FORBIDDEN: 无权访问该项目下的远端任务。');
    }
    if (job.status !== 'interrupted') {
      throw new Error(
        `WORKER_JOB_NOT_INTERRUPTED: 仅 interrupted 状态的任务允许显式恢复（当前状态：${job.status}）。`,
      );
    }
    if (job.jobKind === 'handoff_claim' && input.handoffReconcileVerified !== true) {
      throw new Error(
        'HANDOFF_RECONCILE_REQUIRED: handoff_claim 任务恢复前必须先经项目库三态核验（请使用 resumeOrReconcileWorkerJob）。',
      );
    }
    const nextTarget =
      input.targetWorkerId !== undefined ? input.targetWorkerId : job.targetWorkerId;
    // P0-05 + P1-10: Invalidate prior cross-boundary approval AND clear stale commit metadata for the new attempt!
    db.prepare(
      `update hub_worker_jobs
       set status = 'queued', assigned_worker_id = null, lease_id = null, lease_expires_at = null,
           envelope_signature = null, target_worker_id = ?, attempt = attempt + 1,
           cross_boundary_approved = 0, approved_worker_id = null, approved_trust_zone = null, approved_attempt = null,
           handoff_commit_key = null, handoff_commit_state = null, handoff_commit_result_json = null,
           error_message = null, updated_at = ?
       where id = ? and status = 'interrupted'`,
    ).run(nextTarget, nowIso, job.id);

    appendHubAuditEvent(db, {
      type: 'hub.worker.job_resumed',
      principalId: input.actor.id,
      principalKind: input.actor.kind,
      projectId: job.projectId,
      payload: {
        jobId: job.id,
        runId: job.runId,
        nodeId: job.nodeId,
        nextAttempt: job.attempt + 1,
        targetWorkerId: nextTarget,
      },
    });

    return getWorkerJob(db, job.id)!;
  });
  return tx.immediate();
}

export type ReconcileHandoffOutcome =
  | { outcome: 'committed'; job: WorkerJobRecord }
  | { outcome: 'not_committed' }
  | { outcome: 'unknown'; reason: string };

/**
 * P1-10: Shared three-state cross-DB reconciliation helper used by BOTH CLI and Hub Web server!
 * Directly inspects the authoritative project SQLite `external_tasks` table (or an injected reader):
 * - `committed`: ONLY when `status === 'completed'` AND `idempotency_key === job.handoffCommitKey`
 * - `unknown`: project DB unreachable/missing, `status === 'submitted'` (in-flight/rollbackable),
 *   or `status === 'completed'` with mismatched `idempotency_key` -> BLOCKS re-execution!
 * - `not_committed`: `status` is explicitly `offered` / `rejected` / `expired` -> safe to resume!
 */
export function reconcileWorkerJobHandoffFromProjectDb(
  hubDb: TekonDatabase,
  job: WorkerJobRecord,
  options: {
    actor?: HubPrincipal;
    /** Optional custom reader (used by Hub when Project API is already mounted). */
    readExternalTask?: () => {
      status?: string;
      idempotencyKey?: string | null;
      summary?: string | null;
    } | null;
  } = {},
): ReconcileHandoffOutcome {
  if (job.jobKind !== 'handoff_claim' || !job.requestId) {
    return { outcome: 'not_committed' };
  }
  let extTask: {
    status?: string;
    idempotencyKey?: string | null;
    summary?: string | null;
  } | null = null;

  try {
    if (options.readExternalTask) {
      extTask = options.readExternalTask();
    } else {
      const proj = getHubProject(hubDb, job.projectId);
      if (!proj?.repoPath) {
        return {
          outcome: 'unknown',
          reason: `Hub 未找到项目 '${job.projectId}' 的本地仓库映射，无法校验交接提交状态`,
        };
      }
      const projDbPath = join(proj.repoPath, '.tekon', 'tekon.sqlite');
      if (!existsSync(projDbPath)) {
        return {
          outcome: 'unknown',
          reason: `项目数据库不存在 (${projDbPath})，无法校验交接提交状态`,
        };
      }
      const projDb = openTekonDatabase({ filename: projDbPath });
      try {
        const row = projDb
          .prepare(
            `select status, idempotency_key, summary
             from external_tasks
             where run_id = ? and request_id = ?`,
          )
          .get(job.runId, job.requestId) as
          | { status: string; idempotency_key: string | null; summary: string | null }
          | undefined;
        extTask = row
          ? {
              status: row.status,
              idempotencyKey: row.idempotency_key,
              summary: row.summary,
            }
          : null;
      } finally {
        projDb.close();
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      outcome: 'unknown',
      reason: `无法连接项目库校验交接状态 (${msg})`,
    };
  }

  if (!extTask) {
    return {
      outcome: 'unknown',
      reason: `项目库中未找到交接请求 '${job.requestId}'，无法确认提交状态`,
    };
  }
  if (extTask.status === 'submitted') {
    return {
      outcome: 'unknown',
      reason: `交接请求 '${job.requestId}' 正处于 submitted 中间态（可能回滚），暂不允许恢复重跑`,
    };
  }
  if (extTask.status === 'completed') {
    if (!job.handoffCommitKey || extTask.idempotencyKey !== job.handoffCommitKey) {
      return {
        outcome: 'unknown',
        reason: `交接请求 '${job.requestId}' 已完成但幂等键不匹配（项目库='${extTask.idempotencyKey ?? 'none'}'，任务='${job.handoffCommitKey ?? 'none'}'），禁止重复执行或误标完成`,
      };
    }
    const reconciled = reconcileWorkerJobHandoffCompleted(hubDb, {
      jobId: job.id,
      expectedAttempt: job.attempt,
      expectedCommitKey: job.handoffCommitKey,
      summary: extTask.summary ?? null,
      actor: options.actor,
    });
    if (!reconciled) {
      return {
        outcome: 'unknown',
        reason: `任务 ${job.id} 在恢复写回期间已并发变化`,
      };
    }
    return { outcome: 'committed', job: reconciled };
  }
  // P1-10: Strict fail-closed allowlist for `not_committed`!
  // Only `offered` / `rejected` / `expired` are definitively safe to resume;
  // `verified`, `cancelled`, missing, or unknown states MUST return `unknown` so they can NEVER re-run!
  if (
    extTask.status === 'offered' ||
    extTask.status === 'rejected' ||
    extTask.status === 'expired'
  ) {
    return { outcome: 'not_committed' };
  }
  return {
    outcome: 'unknown',
    reason: `交接请求 '${job.requestId}' 当前状态为 '${extTask.status ?? 'missing'}'，无法确认未提交，禁止恢复重跑`,
  };
}

/**
 * P1-10: Unified safe resume entry point shared by CLI (`tekon worker resume-job`) and Web (`worker.resumeJob`).
 * Always performs three-state cross-DB verification for `handoff_claim` jobs BEFORE re-queueing!
 */
export function resumeOrReconcileWorkerJob(
  hubDb: TekonDatabase,
  input: {
    jobId: string;
    actor: HubPrincipal;
    targetWorkerId?: string | null;
    readExternalTask?: () => {
      status?: string;
      idempotencyKey?: string | null;
      summary?: string | null;
    } | null;
  },
): { job: WorkerJobRecord; reconciled: boolean } {
  if (input.actor.kind === 'worker' || !hasScope(input.actor, 'operate')) {
    throw new Error('FORBIDDEN: 需要 operate 或更高权限才可显式恢复中断任务。');
  }
  const existing = getWorkerJob(hubDb, input.jobId);
  if (!existing) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
  if (!canAccessProject(input.actor, existing.projectId)) {
    throw new Error('FORBIDDEN: 无权访问该项目下的远端任务。');
  }
  if (existing.jobKind === 'handoff_claim') {
    const rec = reconcileWorkerJobHandoffFromProjectDb(hubDb, existing, {
      actor: input.actor,
      readExternalTask: input.readExternalTask,
    });
    if (rec.outcome === 'committed') {
      return { job: rec.job, reconciled: true };
    }
    if (rec.outcome === 'unknown') {
      throw new Error(`HANDOFF_RECONCILE_UNKNOWN: ${rec.reason}`);
    }
    const resumed = resumeInterruptedWorkerJob(hubDb, {
      jobId: input.jobId,
      actor: input.actor,
      targetWorkerId: input.targetWorkerId,
      handoffReconcileVerified: true,
    });
    return { job: resumed, reconciled: false };
  }
  const resumed = resumeInterruptedWorkerJob(hubDb, {
    jobId: input.jobId,
    actor: input.actor,
    targetWorkerId: input.targetWorkerId,
  });
  return { job: resumed, reconciled: false };
}

/**
 * P1-10: Persists cross-DB P1-A handoff commit intent (`handoff_commit_key`, `handoff_commit_state = 'pending'`,
 * redacted result snapshot) AND atomically extends the lease inside ONE IMMEDIATE transaction BEFORE
 * invoking `api.handoff.submit`, guaranteeing deterministic crash recovery!
 */
export function markWorkerJobHandoffCommitPending(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    result: Record<string, unknown>;
    leaseTtlMs?: number;
    nowMs?: number;
  },
): { job: WorkerJobRecord; commitKey: string } {
  const safeResult = JSON.parse(
    redactSecrets(JSON.stringify(input.result)).content,
  ) as Record<string, unknown>;
  const leaseTtlMs = Math.max(10_000, Math.min(300_000, input.leaseTtlMs ?? 30_000));

  const tx = db.transaction((): { job: WorkerJobRecord; commitKey: string } | null => {
    const now = input.nowMs ?? Date.now();
    const nowIso = new Date(now).toISOString();
    const nextExpiresAt = new Date(now + leaseTtlMs).toISOString();

    assertPrincipalActiveInDb(db, input.principalId, now);
    const worker = getHubWorker(db, input.workerId);
    if (!worker || worker.revokedAt || worker.principalId !== input.principalId) {
      throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
    }
    const existing = getWorkerJob(db, input.jobId);
    if (!existing) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (existing.jobKind !== 'handoff_claim' || !existing.requestId) {
      throw new Error('HANDOFF_JOB_INVALID: 仅绑定 requestId 的 handoff_claim 任务支持交接提交意图持久化。');
    }
    // Preserve existing commit key if retrying after transient fault so P1-A idempotencyKey stays identical!
    const commitKey = existing.handoffCommitKey || `wjob:${existing.id}:attempt:${existing.attempt}`;
    const res = db
      .prepare(
        `update hub_worker_jobs
         set lease_expires_at = ?,
             handoff_commit_key = ?,
             handoff_commit_state = 'pending',
             handoff_commit_result_json = ?,
             updated_at = ?
         where id = ? and assigned_worker_id = ? and lease_id = ?
           and status = 'running' and lease_expires_at > ?`,
      )
      .run(
        nextExpiresAt,
        commitKey,
        JSON.stringify(safeResult),
        nowIso,
        input.jobId,
        input.workerId,
        input.leaseId,
        nowIso,
      );
    if (res.changes !== 1) {
      expireJobIfPastLease(db, input.jobId, input.workerId, nowIso);
      return null;
    }
    return { job: getWorkerJob(db, input.jobId)!, commitKey };
  });

  const out = tx.immediate();
  if (!out) {
    throw new Error('WORKER_LEASE_LOST: 任务租约已过期或失效，拒绝持久化交接提交意图。');
  }
  return out;
}

/**
 * P1-10: Reconciles a Hub `handoff_claim` job directly to `completed` with strict CAS preconditions
 * `(id, attempt, handoff_commit_key, status)` ONLY after project DB confirms `external_tasks.status === 'completed'`
 * with matching `idempotencyKey === expectedCommitKey`! Returns `null` if job concurrently changed!
 */
export function reconcileWorkerJobHandoffCompleted(
  db: TekonDatabase,
  input: {
    jobId: string;
    expectedAttempt: number;
    expectedCommitKey: string;
    summary?: string | null;
    actor?: HubPrincipal;
  },
): WorkerJobRecord | null {
  if (!input.expectedCommitKey?.trim()) {
    throw new Error('HANDOFF_RECONCILE_KEY_REQUIRED: 跨库恢复必须提供匹配的 handoffCommitKey。');
  }
  const tx = db.transaction((): WorkerJobRecord | null => {
    const nowIso = new Date().toISOString();
    const existing = getWorkerJob(db, input.jobId);
    if (!existing) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (existing.status === 'completed' && existing.handoffCommitKey === input.expectedCommitKey) {
      return existing;
    }

    const preservedResult =
      existing.handoffCommitResultJson ??
      (input.summary ? JSON.stringify({ summary: redactSecrets(input.summary).content.slice(0, 500) }) : null);

    // Strict CAS precondition on (id, attempt, handoff_commit_key, status) so stale reconciliation never overwrites newer state!
    const res = db
      .prepare(
        `update hub_worker_jobs
         set status = 'completed',
             handoff_commit_state = 'submitted',
             result_json = coalesce(result_json, ?),
             error_message = null,
             completed_at = coalesce(completed_at, ?),
             updated_at = ?
         where id = ? and attempt = ? and handoff_commit_key = ?
           and status in ('running', 'interrupted', 'failed')`,
      )
      .run(
        preservedResult,
        nowIso,
        nowIso,
        existing.id,
        input.expectedAttempt,
        input.expectedCommitKey,
      );
    if (res.changes !== 1) {
      return null;
    }

    if (
      existing.assignedWorkerId &&
      (existing.status === 'leased' || existing.status === 'running')
    ) {
      db.prepare(
        `update hub_workers set active_jobs = max(0, active_jobs - 1), updated_at = ? where id = ?`,
      ).run(nowIso, existing.assignedWorkerId);
    }

    appendHubAuditEvent(db, {
      type: 'hub.worker.job_reconciled_completed',
      principalId: input.actor?.id ?? null,
      principalKind: input.actor?.kind ?? null,
      projectId: existing.projectId,
      payload: {
        jobId: existing.id,
        runId: existing.runId,
        nodeId: existing.nodeId,
        requestId: existing.requestId,
        attempt: input.expectedAttempt,
        handoffCommitKey: input.expectedCommitKey,
        previousStatus: existing.status,
      },
    });
    return getWorkerJob(db, existing.id)!;
  });
  return tx.immediate();
}

/**
 * Red Line #7 + P1-03 + P1-11: Atomically verifies active running lease (with post-lock timestamp!)
 * + per-job resource budgets, inserts artifact metadata, AND writes the attributable
 * `hub.worker.artifact_uploaded` hash-chain audit event inside ONE SQLite IMMEDIATE transaction!
 * `principalId` and `leaseId` are STRICTLY REQUIRED (zero unauthenticated/lease-less bypass!).
 */
export function recordWorkerArtifact(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    projectId?: string;
    attempt?: number;
    kind: 'git_bundle' | 'evidence' | 'output_doc';
    filename: string;
    mimeType: string;
    sha256: string;
    sizeBytes: number;
    storagePath: string;
    nowMs?: number;
  },
): WorkerArtifactRecord {
  if (!input.principalId?.trim()) {
    throw new Error('FORBIDDEN: 产物登记必须提供有效的 Worker Principal 身份。');
  }
  if (!input.leaseId?.trim()) {
    throw new Error('WORKER_LEASE_REQUIRED: 产物登记必须绑定有效的运行中租约 leaseId。');
  }
  const id = `wart_${randomUUID().slice(0, 12)}`;

  const tx = db.transaction((): WorkerArtifactRecord | null => {
    // P1-03: Read authoritative check timestamp AFTER acquiring the SQLite IMMEDIATE write lock!
    const now = input.nowMs ?? Date.now();
    const nowIso = new Date(now).toISOString();

    assertPrincipalActiveInDb(db, input.principalId, now);
    const worker = getHubWorker(db, input.workerId);
    if (!worker || worker.revokedAt || worker.principalId !== input.principalId) {
      throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
    }
    const job = getWorkerJob(db, input.jobId);
    if (!job) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (
      job.assignedWorkerId !== input.workerId ||
      job.leaseId !== input.leaseId ||
      job.status !== 'running' ||
      !job.leaseExpiresAt ||
      job.leaseExpiresAt <= nowIso
    ) {
      expireJobIfPastLease(db, input.jobId, input.workerId, nowIso);
      return null;
    }
    const attempt = job.attempt;
    const projectId = job.projectId;

    // P1-11: Enforce per-job artifact count & cumulative byte budgets atomically inside tx!
    const stats = db
      .prepare(
        `select count(*) as cnt, coalesce(sum(size_bytes), 0) as total_bytes
         from hub_worker_artifacts
         where job_id = ? and attempt = ?`,
      )
      .get(input.jobId, attempt) as { cnt: number; total_bytes: number };
    if (stats.cnt >= MAX_WORKER_JOB_ARTIFACTS) {
      throw new Error(
        `WORKER_ARTIFACT_LIMIT_EXCEEDED: 单次任务产物数量已达上限 (${MAX_WORKER_JOB_ARTIFACTS})。`,
      );
    }
    if (stats.total_bytes + input.sizeBytes > MAX_TOTAL_WORKER_ARTIFACT_BYTES) {
      throw new Error(
        `WORKER_ARTIFACT_TOTAL_EXCEEDED: 单次任务产物总大小超过 ${MAX_TOTAL_WORKER_ARTIFACT_BYTES} 字节上限。`,
      );
    }

    db.prepare(
      `insert into hub_worker_artifacts
        (id, job_id, worker_id, attempt, kind, filename, mime_type, sha256, size_bytes, storage_path, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.jobId,
      input.workerId,
      attempt,
      input.kind,
      input.filename,
      input.mimeType,
      input.sha256,
      input.sizeBytes,
      input.storagePath,
      nowIso,
    );
    appendHubAuditEvent(db, {
      type: 'hub.worker.artifact_uploaded',
      principalId: input.principalId,
      principalKind: 'worker',
      projectId,
      surface: 'worker',
      payload: {
        artifactId: id,
        jobId: input.jobId,
        workerId: input.workerId,
        attempt,
        kind: input.kind,
        filename: input.filename,
        sha256: input.sha256,
        sizeBytes: input.sizeBytes,
      },
    });
    return {
      id,
      jobId: input.jobId,
      workerId: input.workerId,
      attempt,
      kind: input.kind,
      filename: input.filename,
      mimeType: input.mimeType,
      sha256: input.sha256,
      sizeBytes: input.sizeBytes,
      storagePath: input.storagePath,
      createdAt: nowIso,
    };
  });

  const recorded = tx.immediate();
  if (!recorded) {
    throw new Error('WORKER_LEASE_LOST: 任务租约已过期或失效，产物登记被拒。');
  }
  return recorded;
}

/**
 * P1-11: Strict validation & integrity verification of `result.artifactIds` for BOTH `node_exec`
 * and `handoff_claim` jobs:
 * - Rejects non-array, non-string elements, duplicates, and >20 refs (never silently filters!)
 * - Verifies ownership `(jobId, assignedWorkerId, attempt)`
 * - Verifies disk file is regular non-symlink, size matches `sizeBytes`, total <= 50 MiB,
 *   and re-computed SHA-256 matches `sha256`!
 */
export function verifyWorkerJobArtifactRefs(
  db: TekonDatabase,
  job: WorkerJobRecord,
  rawArtifactIds: unknown,
): Array<{ record: WorkerArtifactRecord; bytes: Buffer }> {
  if (rawArtifactIds === undefined) return [];
  if (!Array.isArray(rawArtifactIds)) {
    throw new Error('WORKER_ARTIFACT_INVALID: artifactIds 必须为字符串数组。');
  }
  if (rawArtifactIds.length > MAX_WORKER_JOB_ARTIFACTS) {
    throw new Error(
      `WORKER_ARTIFACT_LIMIT_EXCEEDED: 单次提交引用的产物数超过上限 (${MAX_WORKER_JOB_ARTIFACTS})。`,
    );
  }
  const seen = new Set<string>();
  const normalizedIds: string[] = [];
  for (const item of rawArtifactIds) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error('WORKER_ARTIFACT_INVALID: artifactIds 包含非法或非字符串元素。');
    }
    const id = item.trim();
    if (seen.has(id)) {
      throw new Error(`WORKER_ARTIFACT_DUPLICATE: artifactIds 包含重复引用 '${id}'。`);
    }
    seen.add(id);
    normalizedIds.push(id);
  }
  if (normalizedIds.length === 0) return [];

  const jobArtifacts = listWorkerArtifacts(db, job.id);
  let totalBytes = 0;
  const verified: Array<{ record: WorkerArtifactRecord; bytes: Buffer }> = [];

  for (const artId of normalizedIds) {
    const rec = jobArtifacts.find(
      (a) =>
        a.id === artId &&
        a.workerId === job.assignedWorkerId &&
        a.attempt === job.attempt,
    );
    if (!rec) {
      throw new Error(
        `WORKER_ARTIFACT_INVALID: 产物引用 '${artId}' 不属于当前任务/Worker/尝试代次。`,
      );
    }
    if (rec.sizeBytes <= 0 || rec.sizeBytes > MAX_WORKER_ARTIFACT_BYTES) {
      throw new Error(`WORKER_ARTIFACT_INVALID: 产物 '${artId}' 大小超出允许范围。`);
    }
    totalBytes += rec.sizeBytes;
    if (totalBytes > MAX_TOTAL_WORKER_ARTIFACT_BYTES) {
      throw new Error(
        `WORKER_ARTIFACT_TOTAL_EXCEEDED: 引用产物总大小超过 ${MAX_TOTAL_WORKER_ARTIFACT_BYTES} 字节上限。`,
      );
    }
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(rec.storagePath);
    } catch {
      throw new Error(`WORKER_ARTIFACT_MISSING: 产物 '${artId}' 磁盘文件缺失。`);
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`WORKER_ARTIFACT_INVALID: 产物 '${artId}' 非普通文件或为符号链接。`);
    }
    if (st.size !== rec.sizeBytes) {
      throw new Error(
        `WORKER_ARTIFACT_CORRUPTED: 产物 '${artId}' 磁盘大小 (${st.size}) 与登记值 (${rec.sizeBytes}) 不一致。`,
      );
    }
    const bytes = readFileSync(rec.storagePath);
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (actualSha !== rec.sha256) {
      throw new Error(`WORKER_ARTIFACT_CORRUPTED: 产物 '${artId}' SHA-256 校验不匹配。`);
    }
    verified.push({ record: rec, bytes });
  }

  return verified;
}

export function listWorkerArtifacts(db: TekonDatabase, jobId: string): WorkerArtifactRecord[] {
  const rows = db
    .prepare('select * from hub_worker_artifacts where job_id = ? order by created_at asc')
    .all(jobId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    jobId: String(r.job_id),
    workerId: String(r.worker_id),
    attempt: Number(r.attempt ?? 1),
    kind: String(r.kind) as WorkerArtifactRecord['kind'],
    filename: String(r.filename),
    mimeType: String(r.mime_type),
    sha256: String(r.sha256),
    sizeBytes: Number(r.size_bytes),
    storagePath: String(r.storage_path),
    createdAt: String(r.created_at),
  }));
}
