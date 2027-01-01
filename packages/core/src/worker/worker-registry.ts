import { randomBytes, randomUUID } from 'node:crypto';

import type { TekonDatabase } from '../db/connection.js';
import { appendHubAuditEvent } from '../hub/hub-db.js';
import {
  canAccessProject,
  hashBearerToken,
  hasScope,
  isHubGlobalAdmin,
  issueWorkerPrincipal,
  revokeHubPrincipal,
  type HubPrincipal,
  type PrincipalKind,
  type PrincipalScope,
} from '../hub/principal-store.js';
import { ensureHubWorkerSigningKeyPair } from './worker-envelope.js';
import type { WorkerPolicySummary } from './worker-policy.js';

export type WorkerStatus = 'online' | 'draining' | 'offline' | 'revoked';
export type WorkerExecutorAuthState = 'authenticated' | 'unauthenticated' | 'unknown';

const VALID_AUTH_STATES = new Set<WorkerExecutorAuthState>([
  'authenticated',
  'unauthenticated',
  'unknown',
]);
const SAFE_PROTOCOL_FEATURE_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/u;

export interface WorkerCapabilities {
  executors: string[];
  models: Record<string, string[]>;
  tools: string[];
  capabilities: string[];
  hasGui: boolean;
  computerUse: boolean;
  labels: string[];
  /** Per-executor authentication readiness reported via heartbeat (sanitized by Hub). */
  executorAuth?: Record<string, WorkerExecutorAuthState>;
  /** Supported protocol capabilities advertised by Worker (e.g. `writeback_v1`, `progress_v1`, `wip_v1`). */
  protocolFeatures?: string[];
}

export function sanitizeWorkerCapabilities(
  raw: Partial<WorkerCapabilities> | null | undefined,
): WorkerCapabilities {
  const executors = Array.isArray(raw?.executors)
    ? [...new Set(raw.executors.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim().slice(0, 64)))]
    : [];
  const executorSet = new Set(executors);
  const models: Record<string, string[]> = {};
  if (raw?.models && typeof raw.models === 'object' && !Array.isArray(raw.models)) {
    for (const [k, v] of Object.entries(raw.models)) {
      if (typeof k === 'string' && Array.isArray(v)) {
        models[k.slice(0, 64)] = v
          .filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
          .slice(0, 64);
      }
    }
  }
  const tools = Array.isArray(raw?.tools)
    ? [...new Set(raw.tools.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim().slice(0, 64)))]
    : [];
  const capabilities = Array.isArray(raw?.capabilities)
    ? [...new Set(raw.capabilities.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim().slice(0, 64)))]
    : [];
  const labels = Array.isArray(raw?.labels)
    ? [...new Set(raw.labels.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim().slice(0, 64)))]
    : [];

  const executorAuth: Record<string, WorkerExecutorAuthState> = {};
  if (raw?.executorAuth && typeof raw.executorAuth === 'object' && !Array.isArray(raw.executorAuth)) {
    for (const [key, val] of Object.entries(raw.executorAuth)) {
      if (executorSet.has(key) && typeof val === 'string' && VALID_AUTH_STATES.has(val as WorkerExecutorAuthState)) {
        executorAuth[key] = val as WorkerExecutorAuthState;
      }
    }
  }

  const protocolFeatures = Array.isArray(raw?.protocolFeatures)
    ? [
        ...new Set(
          raw.protocolFeatures
            .filter((x): x is string => typeof x === 'string' && SAFE_PROTOCOL_FEATURE_RE.test(x.trim()))
            .map((x) => x.trim()),
        ),
      ].slice(0, 32)
    : [];

  return {
    executors,
    models,
    tools,
    capabilities,
    hasGui: Boolean(raw?.hasGui),
    computerUse: Boolean(raw?.computerUse),
    labels,
    ...(Object.keys(executorAuth).length > 0 ? { executorAuth } : {}),
    ...(protocolFeatures.length > 0 ? { protocolFeatures } : {}),
  };
}

export interface HubWorkerRecord {
  id: string;
  principalId: string;
  name: string;
  os: string;
  arch: string;
  hostname: string;
  /** Hub-authoritative trust zone assigned at enrollment (Worker can NEVER self-modify via heartbeat!). */
  trustZone: string;
  projectIds: string[];
  capabilities: WorkerCapabilities;
  policySummary: WorkerPolicySummary;
  status: WorkerStatus;
  maxConcurrency: number;
  activeJobs: number;
  lastHeartbeatAt: string;
  leaseExpiresAt: string;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerEnrollmentRecord {
  id: string;
  label: string;
  projectIds: string[];
  trustZone: string;
  expiresAt: string;
  redeemedAt: string | null;
  redeemedWorkerId: string | null;
  createdByPrincipalId: string | null;
  createdAt: string;
}

export const DEFAULT_WORKER_LEASE_TTL_MS = 30_000;
export const DEFAULT_ENROLLMENT_TTL_MINUTES = 10;
const SAFE_TRUST_ZONE_RE = /^[a-zA-Z0-9._-]{1,64}$/u;

function readPrincipalProjectIds(db: TekonDatabase, principalId: string): string[] {
  const row = db
    .prepare('select project_ids_json from hub_principals where id = ?')
    .get(principalId) as { project_ids_json: string } | undefined;
  if (!row) return [];
  try {
    return JSON.parse(row.project_ids_json) as string[];
  } catch {
    return [];
  }
}

function mapWorkerRow(db: TekonDatabase, row: Record<string, unknown>): HubWorkerRecord {
  const rawCaps = JSON.parse(String(row.capabilities_json ?? '{}')) as Partial<WorkerCapabilities>;
  const rawPolicy = JSON.parse(String(row.policy_summary_json ?? '{}')) as Partial<WorkerPolicySummary>;
  const principalId = String(row.principal_id);
  return {
    id: String(row.id),
    principalId,
    name: String(row.name),
    os: String(row.os),
    arch: String(row.arch),
    hostname: String(row.hostname),
    trustZone: String(row.trust_zone ?? 'remote-worker'),
    projectIds: readPrincipalProjectIds(db, principalId),
    capabilities: sanitizeWorkerCapabilities(rawCaps),
    policySummary: {
      readOnly: Boolean(rawPolicy.readOnly),
      sandboxMode:
        rawPolicy.sandboxMode === 'container'
          ? 'container'
          : rawPolicy.sandboxMode === 'read-only'
            ? 'read-only'
            : 'host-process',
      maxConcurrency: Number(rawPolicy.maxConcurrency ?? row.max_concurrency ?? 2),
      allowedExecutors: Array.isArray(rawPolicy.allowedExecutors) ? rawPolicy.allowedExecutors : [],
      allowedProjectCount: Number(rawPolicy.allowedProjectCount ?? 1),
      allowsAllProjects: Boolean(rawPolicy.allowsAllProjects),
    },
    status: String(row.status) as WorkerStatus,
    maxConcurrency: Number(row.max_concurrency ?? 2),
    activeJobs: Number(row.active_jobs ?? 0),
    lastHeartbeatAt: String(row.last_heartbeat_at),
    leaseExpiresAt: String(row.lease_expires_at),
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/**
 * P0-03 & P1-02: Checks whether `actor` has full administrative authority over `targetProjectIds`.
 * Global Hub Admin (`owner-local` or non-legacy `owner-session` with `['*']`) covers everything;
 * project-scoped admins (including legacy single-repo sessions!) MUST cover EVERY project in `targetProjectIds`!
 */
export function actorCoversProjectScope(actor: HubPrincipal, targetProjectIds: string[]): boolean {
  if (isHubGlobalAdmin(actor) && !actor.id.startsWith('prn_legacy_')) {
    return true;
  }
  if (actor.projectIds.includes('*') && !actor.id.startsWith('prn_legacy_')) {
    return true;
  }
  if (targetProjectIds.length === 0 || targetProjectIds.includes('*')) {
    return false;
  }
  const allowed = new Set(actor.projectIds);
  return targetProjectIds.every((pid) => allowed.has(pid));
}

/**
 * Generates a single-use CAS Worker enrollment code (`wrk_...`).
 * P0-03: Uses `actorCoversProjectScope` so legacy single-repo sessions CANNOT escalate to `['*']` or other repos!
 * P0-05: Assigns Hub-authoritative `trustZone` (default `'remote-worker'`; only Global Admin may assign `'local-trusted'`).
 */
export function createWorkerEnrollment(
  db: TekonDatabase,
  input: {
    label: string;
    projectIds?: string[];
    trustZone?: string;
    ttlMinutes?: number;
    issuer: HubPrincipal;
  },
): { enrollment: WorkerEnrollmentRecord; enrollmentCode: string } {
  const { issuer } = input;
  if (issuer.kind === 'worker') {
    throw new Error('FORBIDDEN: Worker 凭据无权签发新的 Worker 注册码。');
  }
  if (issuer.id.startsWith('prn_legacy_')) {
    throw new Error(
      'FORBIDDEN: 旧版单仓库兼容会话无法用于签发 Worker 注册码，请使用本机 Owner 会话或 Hub 管理员会话。',
    );
  }
  if (!hasScope(issuer, 'admin')) {
    throw new Error('FORBIDDEN: 仅 Hub 管理员可生成 Worker 接入注册码。');
  }
  const label = input.label.trim();
  if (!label) {
    throw new Error('INVALID_WORKER_LABEL: Worker 名称备注不能为空。');
  }
  if (input.projectIds !== undefined && input.projectIds.length === 0) {
    throw new Error('INVALID_WORKER_PROJECTS: 授权项目列表不能为空。');
  }
  const projectIds = input.projectIds ? [...new Set(input.projectIds)] : [...issuer.projectIds];
  if (projectIds.length === 0) {
    throw new Error('INVALID_WORKER_PROJECTS: 授权项目列表不能为空。');
  }
  if (!actorCoversProjectScope(issuer, projectIds)) {
    throw new Error(
      'FORBIDDEN: 禁止向 Worker 签发超出自身授权范围的项目权限（单仓库会话不可签发 * 或跨仓库权限）。',
    );
  }

  const trustZone = input.trustZone?.trim() || 'remote-worker';
  if (!SAFE_TRUST_ZONE_RE.test(trustZone)) {
    throw new Error(`INVALID_TRUST_ZONE: 非法信任域标识 '${trustZone}'。`);
  }
  if (trustZone === 'local-trusted' && !(isHubGlobalAdmin(issuer) && !issuer.id.startsWith('prn_legacy_'))) {
    throw new Error('FORBIDDEN: 仅本机全局管理员可将 Worker 标记为 local-trusted 信任域。');
  }

  const ttlMinutes = Math.min(60, Math.max(1, input.ttlMinutes ?? DEFAULT_ENROLLMENT_TTL_MINUTES));
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000).toISOString();
  const id = `wenr_${randomUUID().slice(0, 12)}`;
  const enrollmentCode = `wrk_${randomBytes(18).toString('hex')}`;
  const codeHash = hashBearerToken(enrollmentCode);

  db.prepare(
    `insert into hub_worker_enrollments
      (id, code_hash, label, project_ids_json, trust_zone, expires_at, created_by_principal_id, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    codeHash,
    label,
    JSON.stringify(projectIds),
    trustZone,
    expiresAt,
    issuer.id,
    now.toISOString(),
  );

  appendHubAuditEvent(db, {
    type: 'hub.worker.enrollment_created',
    principalId: issuer.id,
    principalKind: issuer.kind,
    payload: { enrollmentId: id, label, projectIds, trustZone, expiresAt },
  });

  return {
    enrollment: {
      id,
      label,
      projectIds,
      trustZone,
      expiresAt,
      redeemedAt: null,
      redeemedWorkerId: null,
      createdByPrincipalId: issuer.id,
      createdAt: now.toISOString(),
    },
    enrollmentCode,
  };
}

/**
 * Atomic single-use CAS redemption of a `wrk_...` enrollment code by an outbound `tekon worker`.
 * - P0-04: Issues a dedicated `kind: 'worker'` Principal (blocked from Hub control-plane RPCs & SSE!).
 * - P1-01: Re-verifies real issuer inside IMMEDIATE tx (not revoked, not expired, still admin & covers projects)
 *          and caps the issued Worker principal's expiry to `min(now + 90d, realIssuer.expiresAt)`!
 */
export function redeemWorkerEnrollment(
  db: TekonDatabase,
  input: {
    code: string;
    name?: string;
    os: string;
    arch: string;
    hostname: string;
    capabilities: WorkerCapabilities;
    policySummary: WorkerPolicySummary;
    maxConcurrency?: number;
    leaseTtlMs?: number;
    userHome?: string;
  },
): {
  worker: HubWorkerRecord;
  principal: HubPrincipal;
  token: string;
  hubSigningPublicKeyPem: string;
  hubSigningKeyFingerprint: string;
} {
  const code = input.code.trim();
  if (!code.startsWith('wrk_') || code.length < 20) {
    throw new Error('WORKER_ENROLL_INVALID: 无效的 Worker 注册码格式。');
  }
  const codeHash = hashBearerToken(code);
  const now = new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const leaseTtlMs = Math.max(5_000, Math.min(300_000, input.leaseTtlMs ?? DEFAULT_WORKER_LEASE_TTL_MS));
  const leaseExpiresAt = new Date(nowMs + leaseTtlMs).toISOString();
  const signingKey = ensureHubWorkerSigningKeyPair({ userHome: input.userHome });

  const tx = db.transaction(() => {
    const row = db
      .prepare('select * from hub_worker_enrollments where code_hash = ?')
      .get(codeHash) as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error('WORKER_ENROLL_INVALID: Worker 注册码不存在或已失效。');
    }
    if (row.redeemed_at) {
      throw new Error('WORKER_ENROLL_USED: Worker 注册码已被使用（单次有效）。');
    }
    if (Date.parse(String(row.expires_at)) <= nowMs) {
      throw new Error('WORKER_ENROLL_EXPIRED: Worker 注册码已过期，请重新生成。');
    }

    const projectIds = JSON.parse(String(row.project_ids_json ?? '[]')) as string[];
    const trustZone = String(row.trust_zone ?? 'remote-worker');
    const issuerId = row.created_by_principal_id ? String(row.created_by_principal_id) : null;

    // P1-01: Re-verify the REAL issuer inside the redemption transaction (never exempt prn_legacy_*!)
    if (!issuerId) {
      throw new Error('WORKER_ENROLL_ISSUER_INVALID: 注册码缺少可验证的签发主体。');
    }
    if (issuerId.startsWith('prn_legacy_')) {
      throw new Error('WORKER_ENROLL_ISSUER_INVALID: 旧版单仓库兼容会话签发的注册码无法复验，拒绝兑换。');
    }
    let maxWorkerExpiresMs = nowMs + 90 * 86_400_000;
    if (issuerId !== 'prn_owner_local') {
      const issuerRow = db
        .prepare('select * from hub_principals where id = ?')
        .get(issuerId) as Record<string, unknown> | undefined;
      if (!issuerRow) {
        throw new Error('WORKER_ENROLL_ISSUER_INVALID: 签发该注册码的管理员主体已不存在。');
      }
      if (issuerRow.revoked_at) {
        throw new Error('WORKER_ENROLL_ISSUER_REVOKED: 签发该注册码的管理员已被吊销，注册码已失效。');
      }
      const issuerExpMs = Date.parse(String(issuerRow.expires_at));
      if (!Number.isFinite(issuerExpMs) || issuerExpMs <= nowMs) {
        throw new Error('WORKER_ENROLL_ISSUER_EXPIRED: 签发该注册码的管理员凭据已过期，注册码已失效。');
      }
      const issuerPrincipal: HubPrincipal = {
        id: String(issuerRow.id),
        kind: String(issuerRow.kind) as PrincipalKind,
        label: String(issuerRow.label),
        scopes: JSON.parse(String(issuerRow.scopes_json ?? '[]')) as PrincipalScope[],
        projectIds: JSON.parse(String(issuerRow.project_ids_json ?? '[]')) as string[],
        expiresAt: String(issuerRow.expires_at),
        revokedAt: null,
        lastUsedAt: null,
        createdByPrincipalId: null,
        createdAt: String(issuerRow.created_at),
      };
      if (!hasScope(issuerPrincipal, 'admin') || !actorCoversProjectScope(issuerPrincipal, projectIds)) {
        throw new Error('WORKER_ENROLL_ISSUER_SCOPE_LOST: 签发人已不再具备对应项目的管理权限。');
      }
      maxWorkerExpiresMs = Math.min(maxWorkerExpiresMs, issuerExpMs);
    }

    const workerId = `wkr_${randomUUID().slice(0, 12)}`;
    const claimed = db
      .prepare(
        `update hub_worker_enrollments
         set redeemed_at = ?, redeemed_worker_id = ?
         where id = ? and redeemed_at is null`,
      )
      .run(nowIso, workerId, String(row.id));
    if (claimed.changes !== 1) {
      throw new Error('WORKER_ENROLL_USED: Worker 注册码已被并发兑换。');
    }

    const workerName = (input.name?.trim() || String(row.label)).slice(0, 80);
    const maxConcurrency = Math.min(
      16,
      Math.max(1, Math.min(input.maxConcurrency ?? 2, input.policySummary.maxConcurrency || 2)),
    );

    const issued = issueWorkerPrincipal(db, {
      label: `Worker: ${workerName} (${input.os}/${input.arch})`,
      projectIds,
      expiresAt: new Date(maxWorkerExpiresMs).toISOString(),
      createdByPrincipalId: issuerId,
    });

    db.prepare(
      `insert into hub_workers
        (id, principal_id, name, os, arch, hostname, trust_zone, capabilities_json, policy_summary_json,
         status, max_concurrency, active_jobs, last_heartbeat_at, lease_expires_at, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', ?, 0, ?, ?, ?, ?)`,
    ).run(
      workerId,
      issued.principal.id,
      workerName,
      input.os.slice(0, 32),
      input.arch.slice(0, 32),
      input.hostname.slice(0, 120),
      trustZone,
      JSON.stringify(sanitizeWorkerCapabilities(input.capabilities)),
      JSON.stringify(input.policySummary),
      maxConcurrency,
      nowIso,
      leaseExpiresAt,
      nowIso,
      nowIso,
    );

    const workerRow = db
      .prepare('select * from hub_workers where id = ?')
      .get(workerId) as Record<string, unknown>;

    appendHubAuditEvent(db, {
      type: 'hub.worker.enrolled',
      principalId: issued.principal.id,
      principalKind: issued.principal.kind,
      payload: {
        workerId,
        name: workerName,
        os: input.os,
        arch: input.arch,
        projectIds,
        trustZone,
        readOnly: input.policySummary.readOnly,
        expiresAt: issued.principal.expiresAt,
      },
    });

    return {
      worker: mapWorkerRow(db, workerRow),
      principal: issued.principal,
      token: issued.plaintextToken,
      hubSigningPublicKeyPem: signingKey.publicKeyPem,
      hubSigningKeyFingerprint: signingKey.keyFingerprint,
    };
  });

  return tx.immediate();
}

export function getHubWorker(db: TekonDatabase, workerId: string): HubWorkerRecord | null {
  const row = db
    .prepare('select * from hub_workers where id = ?')
    .get(workerId) as Record<string, unknown> | undefined;
  return row ? mapWorkerRow(db, row) : null;
}

export function findHubWorkerByPrincipalId(
  db: TekonDatabase,
  principalId: string,
): HubWorkerRecord | null {
  const row = db
    .prepare('select * from hub_workers where principal_id = ?')
    .get(principalId) as Record<string, unknown> | undefined;
  return row ? mapWorkerRow(db, row) : null;
}

/**
 * P0-03 & P1-02: Lists workers visible to the viewer (strictly scoped even for legacy single-repo sessions!).
 */
export function listHubWorkers(
  db: TekonDatabase,
  options: { includeRevoked?: boolean; viewer?: HubPrincipal } = {},
): HubWorkerRecord[] {
  const rows = (
    options.includeRevoked
      ? db.prepare('select * from hub_workers order by created_at desc').all()
      : db
          .prepare('select * from hub_workers where revoked_at is null order by created_at desc')
          .all()
  ) as Array<Record<string, unknown>>;
  const workers = rows.map((r) => mapWorkerRow(db, r));
  const viewer = options.viewer;
  if (!viewer || (isHubGlobalAdmin(viewer) && !viewer.id.startsWith('prn_legacy_'))) {
    return workers;
  }
  return workers.filter((w) =>
    w.projectIds.some((pid) => pid === '*' || canAccessProject(viewer, pid)),
  );
}

/**
 * Heartbeat updates liveness, capabilities, and local policy summary — NEVER Hub-assigned `trust_zone` (P0-05)!
 */
export function heartbeatWorker(
  db: TekonDatabase,
  input: {
    workerId: string;
    principalId: string;
    capabilities?: WorkerCapabilities;
    policySummary?: WorkerPolicySummary;
    activeJobs?: number;
    leaseTtlMs?: number;
  },
): HubWorkerRecord {
  const now = new Date();
  const nowIso = now.toISOString();
  const leaseTtlMs = Math.max(5_000, Math.min(300_000, input.leaseTtlMs ?? DEFAULT_WORKER_LEASE_TTL_MS));
  const leaseExpiresAt = new Date(now.getTime() + leaseTtlMs).toISOString();

  const tx = db.transaction(() => {
    const row = db
      .prepare('select * from hub_workers where id = ?')
      .get(input.workerId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error('WORKER_NOT_FOUND: 找不到对应的 Worker。');
    }
    if (String(row.principal_id) !== input.principalId) {
      throw new Error('FORBIDDEN: 当前令牌与该 Worker 身份不匹配。');
    }
    const pRow = db
      .prepare('select revoked_at, expires_at from hub_principals where id = ?')
      .get(input.principalId) as { revoked_at: string | null; expires_at: string } | undefined;
    if (!pRow || pRow.revoked_at || Date.parse(pRow.expires_at) <= now.getTime()) {
      throw new Error('WORKER_REVOKED: Worker 关联令牌已吊销或过期。');
    }
    if (row.revoked_at || String(row.status) === 'revoked') {
      throw new Error('WORKER_REVOKED: 该 Worker 已被吊销，请重新注册。');
    }
    const nextStatus: WorkerStatus = String(row.status) === 'draining' ? 'draining' : 'online';
    const nextCaps = input.capabilities
      ? JSON.stringify(sanitizeWorkerCapabilities(input.capabilities))
      : String(row.capabilities_json);
    const nextPolicy = input.policySummary
      ? JSON.stringify(input.policySummary)
      : String(row.policy_summary_json);
    const nextMaxConc = input.policySummary
      ? Math.min(16, Math.max(1, input.policySummary.maxConcurrency))
      : Number(row.max_concurrency);

    db.prepare(
      `update hub_workers
       set status = ?, capabilities_json = ?, policy_summary_json = ?, max_concurrency = ?,
           last_heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
       where id = ?`,
    ).run(nextStatus, nextCaps, nextPolicy, nextMaxConc, nowIso, leaseExpiresAt, nowIso, input.workerId);

    const updated = db
      .prepare('select * from hub_workers where id = ?')
      .get(input.workerId) as Record<string, unknown>;
    return mapWorkerRow(db, updated);
  });

  return tx.immediate();
}

function assertActorCanManageWorker(
  db: TekonDatabase,
  worker: HubWorkerRecord,
  actor: HubPrincipal,
  verb: string,
): void {
  if (actor.kind === 'worker' || !hasScope(actor, 'admin')) {
    throw new Error(`FORBIDDEN: 仅 Hub 管理员可${verb} Worker。`);
  }
  if (!actorCoversProjectScope(actor, worker.projectIds)) {
    throw new Error(
      `FORBIDDEN: 无权${verb}超出自身项目范围的 Worker（共享或多项目 Worker 须由全局管理员操作）。`,
    );
  }
}

export function drainHubWorker(
  db: TekonDatabase,
  workerId: string,
  actor: HubPrincipal,
): HubWorkerRecord {
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    const worker = getHubWorker(db, workerId);
    if (!worker || worker.revokedAt) {
      throw new Error('WORKER_NOT_FOUND: Worker 不存在或已吊销。');
    }
    assertActorCanManageWorker(db, worker, actor, '排空');
    db.prepare(`update hub_workers set status = 'draining', updated_at = ? where id = ?`).run(
      nowIso,
      workerId,
    );
    appendHubAuditEvent(db, {
      type: 'hub.worker.drained',
      principalId: actor.id,
      principalKind: actor.kind,
      payload: { workerId },
    });
    return getHubWorker(db, workerId)!;
  });
  return tx.immediate();
}

export function resumeHubWorker(
  db: TekonDatabase,
  workerId: string,
  actor: HubPrincipal,
): HubWorkerRecord {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const tx = db.transaction(() => {
    const worker = getHubWorker(db, workerId);
    if (!worker || worker.revokedAt) {
      throw new Error('WORKER_NOT_FOUND: Worker 不存在或已吊销。');
    }
    assertActorCanManageWorker(db, worker, actor, '恢复');
    const nextStatus: WorkerStatus =
      Date.parse(worker.leaseExpiresAt) > now ? 'online' : 'offline';
    db.prepare(`update hub_workers set status = ?, updated_at = ? where id = ?`).run(
      nextStatus,
      nowIso,
      workerId,
    );
    appendHubAuditEvent(db, {
      type: 'hub.worker.resumed',
      principalId: actor.id,
      principalKind: actor.kind,
      payload: { workerId, status: nextStatus },
    });
    return getHubWorker(db, workerId)!;
  });
  return tx.immediate();
}

/**
 * Atomically revokes a Worker, revokes its bearer Principal, and marks all active leased/running
 * jobs on that Worker as `interrupted` (Red Line #7 + P1-02 + P1-12).
 */
export function revokeHubWorker(
  db: TekonDatabase,
  workerId: string,
  actor: HubPrincipal,
): { workerId: string; interruptedJobs: number } {
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    const worker = getHubWorker(db, workerId);
    if (!worker) {
      throw new Error('WORKER_NOT_FOUND: 找不到对应的 Worker。');
    }
    assertActorCanManageWorker(db, worker, actor, '吊销');
    const principalId = worker.principalId;
    db.prepare(
      `update hub_workers
       set status = 'revoked', revoked_at = ?, active_jobs = 0, updated_at = ?
       where id = ?`,
    ).run(nowIso, nowIso, workerId);
    const wipDeadlineIso = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const toInterrupt = db
      .prepare(
        `select id, project_id, run_id, attempt, status, dispatch_admitted, budget_reservation_attempted, payload_json
         from hub_worker_jobs
         where assigned_worker_id = ? and status in ('leased', 'running')
           and (handoff_commit_state is null or handoff_commit_state != 'pending')
           and (writeback_commit_state is null or writeback_commit_state not in ('pending', 'project_recorded'))`,
      )
      .all(workerId) as Array<{
      id: string;
      project_id: string;
      run_id: string;
      attempt: number;
      status: string;
      dispatch_admitted: number;
      budget_reservation_attempted: number;
      payload_json: string;
    }>;
    const interrupted = db
      .prepare(
        `update hub_worker_jobs
         set status = 'interrupted',
             error_message = ?,
             wip_upload_deadline_at = coalesce(wip_upload_deadline_at, ?),
             updated_at = ?
         where assigned_worker_id = ? and status in ('leased', 'running')
           and (handoff_commit_state is null or handoff_commit_state != 'pending')
           and (writeback_commit_state is null or writeback_commit_state not in ('pending', 'project_recorded'))`,
      )
      .run(
        'Worker 已被吊销，任务进入 interrupted 等待人工显式恢复。',
        wipDeadlineIso,
        nowIso,
        workerId,
      );
    for (const row of toInterrupt) {
      let isStandalone = false;
      try {
        isStandalone = (JSON.parse(row.payload_json) as Record<string, unknown>)?.standaloneManual === true;
      } catch {
        isStandalone = false;
      }
      if (!isStandalone) {
        const attRow = db
          .prepare('select executed, reservation_state from hub_worker_job_attempts where job_id = ? and attempt = ?')
          .get(row.id, row.attempt) as { executed: number | null; reservation_state: number | null } | undefined;
        const wasActuallyExecuted = attRow ? attRow.executed === 1 : row.status === 'running';
        if (wasActuallyExecuted) {
          db.prepare(
            `insert or ignore into hub_worker_budget_outbox (
               idempotency_key, project_id, run_id, job_id, attempt,
               invocation_id, reservation_id, source, attempt_units, reassignment_units,
               usage_json, unknown_reason, created_at, updated_at
             ) values (?, ?, ?, ?, ?, 'inv1', ?, 'worker_job', 1, 0, null, '__INTERRUPT__', ?, ?)`,
          ).run(
            `worker_job:${row.id}:${row.attempt}:inv1`,
            row.project_id,
            row.run_id,
            row.id,
            row.attempt,
            `wres:${row.id}:a${row.attempt}:inv1`,
            nowIso,
            nowIso,
          );
        } else if (Number(row.budget_reservation_attempted ?? 0) > 0 || Number(attRow?.reservation_state ?? 0) >= 1) {
          db.prepare(
            `insert or ignore into hub_worker_budget_outbox (
               idempotency_key, project_id, run_id, job_id, attempt,
               invocation_id, reservation_id, source, attempt_units, reassignment_units,
               usage_json, unknown_reason, created_at, updated_at
             ) values (?, ?, ?, ?, ?, 'inv1', ?, 'release_reservation', 0, 0, null, ?, ?, ?)`,
          ).run(
            `worker_release:${row.id}:${row.attempt}:inv1`,
            row.project_id,
            row.run_id,
            row.id,
            row.attempt,
            `wres:${row.id}:a${row.attempt}:inv1`,
            Number(row.budget_reservation_attempted) === 1 ? 'MAYBE_UNPERSISTED' : null,
            nowIso,
            nowIso,
          );
        }
      }
    }
    revokeHubPrincipal(db, principalId, actor);

    appendHubAuditEvent(db, {
      type: 'hub.worker.revoked',
      principalId: actor.id,
      principalKind: actor.kind,
      payload: { workerId, principalId, interruptedJobs: interrupted.changes },
    });
    return { workerId, interruptedJobs: interrupted.changes };
  });
  return tx.immediate();
}

/**
 * Red Line #7: Sweeps expired Worker heartbeats, expired Job leases,
 * expired pin queue TTLs (without touching active_jobs), and race-free no-progress timeouts.
 */
export function sweepExpiredWorkerLeases(
  db: TekonDatabase,
  nowMs = Date.now(),
  options?: {
    /** Projects whose freeze/unfreeze pre-flush did not fully drain; skip queue-TTL expiry for them to prevent false attention audits. */
    skipQueuedExpiryProjectIds?: ReadonlySet<string>;
    /**
     * R18-02: Projects whose freeze/requeue pre-flush did not fully drain; protect unstarted `leased` jobs
     * (`executed !== 1`) from premature `interrupted / lease_expired` + `release_reservation`.
     * Defaults to `skipQueuedExpiryProjectIds` when omitted.
     */
    skipUnstartedLeaseExpiryProjectIds?: ReadonlySet<string>;
    /**
     * Explicit allowlist of projects that completed locked freeze+unfreeze outbox pre-flush immediately before this sweep.
     * When provided, Run-freeze-eligible queued jobs (`standaloneManual != 1`, covering BOTH engine jobs AND project-bound manual jobs)
     * ONLY expire for projects in this set (while `standaloneManual = 1` jobs expire normally).
     */
    eligibleQueuedExpiryProjectIds?: ReadonlySet<string>;
    /**
     * R11-02: Per-project ISO cutoff timestamps captured INSIDE each project's lifecycle lock immediately after
     * draining its freeze+unfreeze outbox. For Run-freeze-eligible queued jobs (`standaloneManual != 1`),
     * ONLY projects present in this map may expire, and ONLY when `queue_deadline_at <= projectCutoffIso`
     * (eliminating cross-project lock-wait races between Project A's pre-flush and Project B's lock delay!).
     */
    eligibleQueuedExpiryCutoffsByProjectId?: ReadonlyMap<string, string>;
    /**
     * R20-03: Synchronous live check invoked right before expiring an unstarted `leased` job (`executed !== 1`).
     * When returning true (e.g. project DB currently holds an uncompleted `freeze_queued_jobs`/`unfreeze_queued_jobs`
     * outbox row committed after `eligibleQueuedExpiryCutoffsByProjectId`), skip premature `lease_expired` so
     * pending requeue outbox replay can recover the job cleanly without releasing its budget reservation!
     */
    isUnstartedLeaseProtected?: (job: {
      projectId: string;
      runId: string;
      jobId: string;
      attempt: number;
      leaseId: string | null;
    }) => boolean;
  },
): {
  offlineWorkers: string[];
  interruptedJobIds: string[];
  expiredQueuedJobIds: string[];
  noProgressJobIds: string[];
} {
  const nowIso = new Date(nowMs).toISOString();
  const wipDeadlineIso = new Date(nowMs + 15 * 60 * 1000).toISOString();
  const tx = db.transaction(() => {
    const expiredWorkers = db
      .prepare(
        `select id from hub_workers
         where status = 'online' and revoked_at is null and lease_expires_at <= ?`,
      )
      .all(nowIso) as Array<{ id: string }>;

    const offlineWorkers: string[] = [];
    for (const w of expiredWorkers) {
      db.prepare(`update hub_workers set status = 'offline', updated_at = ? where id = ?`).run(
        nowIso,
        w.id,
      );
      offlineWorkers.push(w.id);
      appendHubAuditEvent(db, {
        type: 'hub.worker.offline',
        principalId: null,
        principalKind: null,
        payload: { workerId: w.id, reason: 'heartbeat_lease_expired' },
      });
    }

    const expiredJobs = db
      .prepare(
        `select id, attempt, status, lease_id, lease_expires_at, assigned_worker_id, project_id, run_id, node_id, dispatch_admitted, budget_reservation_attempted, payload_json
         from hub_worker_jobs
         where status in ('leased', 'running')
           and lease_expires_at is not null
           and lease_expires_at <= ?
           and (handoff_commit_state is null or handoff_commit_state != 'pending')
           and (writeback_commit_state is null or writeback_commit_state not in ('pending', 'project_recorded'))`,
      )
      .all(nowIso) as Array<{
      id: string;
      attempt: number;
      status: string;
      lease_id: string | null;
      lease_expires_at: string | null;
      assigned_worker_id: string | null;
      project_id: string;
      run_id: string;
      node_id: string;
      dispatch_admitted: number;
      budget_reservation_attempted: number;
      payload_json: string;
    }>;

    const interruptedJobIds: string[] = [];
    const skipUnstartedLeaseProjects =
      options?.skipUnstartedLeaseExpiryProjectIds ?? options?.skipQueuedExpiryProjectIds;
    const hasScopedCutoffMap = options?.eligibleQueuedExpiryCutoffsByProjectId !== undefined;
    const hasScopedProjectSet = options?.eligibleQueuedExpiryProjectIds !== undefined;
    for (const j of expiredJobs) {
      let isStandalonePre = false;
      try {
        isStandalonePre = (JSON.parse(j.payload_json) as Record<string, unknown>)?.standaloneManual === true;
      } catch {
        isStandalonePre = false;
      }
      // R18-02 / R19-02: Unified unstarted-lease protection across Web sweeper, unmounted projects,
      // and CLI `worker list/status`: NEVER prematurely convert a Run-managed unstarted `leased` job
      // (`executed !== 1`) into irreversible `interrupted / lease_expired` + `release_reservation`
      // unless its project completed locked freeze/requeue outbox pre-flush with cutoff >= `lease_expires_at`!
      if (j.status === 'leased' && !isStandalonePre) {
        const preAtt = db
          .prepare('select executed from hub_worker_job_attempts where job_id = ? and attempt = ?')
          .get(j.id, j.attempt) as { executed: number | null } | undefined;
        const isUnstartedLease = !preAtt || preAtt.executed !== 1;
        if (isUnstartedLease) {
          if (
            options?.isUnstartedLeaseProtected?.({
              projectId: j.project_id,
              runId: j.run_id,
              jobId: j.id,
              attempt: j.attempt,
              leaseId: j.lease_id,
            })
          ) {
            continue;
          }
          if (skipUnstartedLeaseProjects?.has(j.project_id)) {
            continue;
          }
          if (hasScopedCutoffMap) {
            const cutoffIso = options!.eligibleQueuedExpiryCutoffsByProjectId!.get(j.project_id);
            if (!cutoffIso || !j.lease_expires_at || j.lease_expires_at > cutoffIso) {
              continue;
            }
          } else if (hasScopedProjectSet) {
            if (!options!.eligibleQueuedExpiryProjectIds!.has(j.project_id)) {
              continue;
            }
          }
        }
      }
      const upd = db
        .prepare(
          `update hub_worker_jobs
           set status = 'interrupted',
               attention_reason = 'lease_expired',
               error_message = ?,
               wip_upload_deadline_at = coalesce(wip_upload_deadline_at, ?),
               updated_at = ?
           where id = ?
             and attempt = ?
             and status in ('leased', 'running')
             and lease_expires_at is not null
             and lease_expires_at <= ?
             and (handoff_commit_state is null or handoff_commit_state != 'pending')
             and (writeback_commit_state is null or writeback_commit_state not in ('pending', 'project_recorded'))`,
        )
        .run(
          'Worker 心跳/租约超时或网络分区，任务安全转入 interrupted，需人工显式恢复（不静默重跑）。',
          wipDeadlineIso,
          nowIso,
          j.id,
          j.attempt,
          nowIso,
        );
      if (upd.changes !== 1) continue;
      db.prepare(
        `update hub_worker_job_attempts
         set diagnostic_code = 'lease_expired', updated_at = ?
         where job_id = ? and attempt = ?`,
      ).run(nowIso, j.id, j.attempt);
      if (j.assigned_worker_id) {
        db.prepare(
          `update hub_workers
           set active_jobs = max(0, active_jobs - 1), updated_at = ?
           where id = ?`,
        ).run(nowIso, j.assigned_worker_id);
      }
      let isStandalone = false;
      try {
        isStandalone = (JSON.parse(j.payload_json) as Record<string, unknown>)?.standaloneManual === true;
      } catch {
        isStandalone = false;
      }
      if (!isStandalone) {
        const attRow = db
          .prepare('select executed, reservation_state from hub_worker_job_attempts where job_id = ? and attempt = ?')
          .get(j.id, j.attempt) as { executed: number | null; reservation_state: number | null } | undefined;
        const wasActuallyExecuted = attRow ? attRow.executed === 1 : j.status === 'running';
        if (wasActuallyExecuted) {
          db.prepare(
            `insert or ignore into hub_worker_budget_outbox (
               idempotency_key, project_id, run_id, job_id, attempt,
               invocation_id, reservation_id, source, attempt_units, reassignment_units,
               usage_json, unknown_reason, created_at, updated_at
             ) values (?, ?, ?, ?, ?, 'inv1', ?, 'worker_job', 1, 0, null, '__INTERRUPT__', ?, ?)`,
          ).run(
            `worker_job:${j.id}:${j.attempt}:inv1`,
            j.project_id,
            j.run_id,
            j.id,
            j.attempt,
            `wres:${j.id}:a${j.attempt}:inv1`,
            nowIso,
            nowIso,
          );
        } else if (Number(j.budget_reservation_attempted ?? 0) > 0 || Number(attRow?.reservation_state ?? 0) >= 1) {
          // Undispatched or unstarted lease expired AFTER reservation was attempted: enqueue durable `release_reservation` (0 attempts)!
          db.prepare(
            `insert or ignore into hub_worker_budget_outbox (
               idempotency_key, project_id, run_id, job_id, attempt,
               invocation_id, reservation_id, source, attempt_units, reassignment_units,
               usage_json, unknown_reason, created_at, updated_at
             ) values (?, ?, ?, ?, ?, 'inv1', ?, 'release_reservation', 0, 0, null, ?, ?, ?)`,
          ).run(
            `worker_release:${j.id}:${j.attempt}:inv1`,
            j.project_id,
            j.run_id,
            j.id,
            j.attempt,
            `wres:${j.id}:a${j.attempt}:inv1`,
            Number(j.budget_reservation_attempted) === 1 ? 'MAYBE_UNPERSISTED' : null,
            nowIso,
            nowIso,
          );
        }
      }
      interruptedJobIds.push(j.id);
      appendHubAuditEvent(db, {
        type: 'hub.worker.job_interrupted',
        principalId: null,
        principalKind: null,
        projectId: j.project_id,
        payload: {
          jobId: j.id,
          workerId: j.assigned_worker_id,
          runId: j.run_id,
          nodeId: j.node_id,
          attempt: j.attempt,
          reason: 'lease_expired',
        },
      });
    }

    // Queued pin TTL expiration — NEVER touches hub_workers.active_jobs, frozen jobs,
    // or engine jobs awaiting cross-boundary approval / Project anchor commit (closes B-MF-14 / C-MF-12!)
    // R12-S1: Read raw `payload_json` and classify in JS inside try/catch so a single malformed persisted
    // payload in any project NEVER throws `malformed JSON` or rolls back unrelated lease sweeps!
    const expiredQueued = db
      .prepare(
        `select j.id, j.attempt, j.project_id, j.run_id, j.node_id, j.target_worker_id, j.managed_by,
                j.queue_deadline_at, j.payload_json
         from hub_worker_jobs j
         left join hub_worker_job_attempts a on a.job_id = j.id and a.attempt = j.attempt
         where j.status = 'queued'
           and j.queue_ttl_remaining_ms is null
           and j.queue_deadline_at is not null
           and j.queue_deadline_at <= ?
           and not (
             j.managed_by = 'engine'
             and (
               j.anchor_committed = 0
               or (coalesce(a.requires_approval, 0) = 1 and j.cross_boundary_approved = 0)
             )
           )`,
      )
      .all(nowIso) as Array<{
      id: string;
      attempt: number;
      project_id: string;
      run_id: string;
      node_id: string;
      target_worker_id: string | null;
      managed_by: string;
      queue_deadline_at: string;
      payload_json: string | null;
    }>;

    const expiredQueuedJobIds: string[] = [];
    for (const q of expiredQueued) {
      if (options?.skipQueuedExpiryProjectIds?.has(q.project_id)) {
        continue;
      }
      // R11-03 / R12-S1: Guarded JSON classification — malformed payload is safely excluded from queued expiry
      // while preserving unrelated lease/queue processing; valid non-standaloneManual jobs (both engine AND
      // project-bound manual) participate in Run freeze semantics!
      let isStandaloneManual = false;
      if (q.payload_json !== null && q.payload_json !== undefined) {
        try {
          const parsed = JSON.parse(q.payload_json) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            continue;
          }
          isStandaloneManual = (parsed as Record<string, unknown>).standaloneManual === true;
        } catch {
          continue;
        }
      }
      const isRunFreezeEligible = !isStandaloneManual;
      let effectiveDeadlineCutoffIso = nowIso;
      if (isRunFreezeEligible) {
        if (options?.eligibleQueuedExpiryCutoffsByProjectId !== undefined) {
          const projCutoff = options.eligibleQueuedExpiryCutoffsByProjectId.get(q.project_id);
          if (!projCutoff || q.queue_deadline_at > projCutoff) {
            continue;
          }
          effectiveDeadlineCutoffIso = projCutoff;
        } else if (
          options?.eligibleQueuedExpiryProjectIds !== undefined &&
          !options.eligibleQueuedExpiryProjectIds.has(q.project_id)
        ) {
          continue;
        }
      }
      const upd = db
        .prepare(
          `update hub_worker_jobs
           set status = 'needs_worker_attention',
               attention_reason = 'queue_ttl_expired',
               error_message = 'WORKER_PIN_QUEUE_TIMEOUT: 指定 Worker 在排队时限内未接单，已转为待人工处理。',
               updated_at = ?
           where id = ?
             and attempt = ?
             and status = 'queued'
             and queue_ttl_remaining_ms is null
             and queue_deadline_at is not null
             and queue_deadline_at <= ?`,
        )
        .run(nowIso, q.id, q.attempt, effectiveDeadlineCutoffIso);
      if (upd.changes !== 1) continue;
      db.prepare(
        `update hub_worker_job_attempts
         set diagnostic_code = 'queue_ttl_expired', updated_at = ?
         where job_id = ? and attempt = ?`,
      ).run(nowIso, q.id, q.attempt);
      expiredQueuedJobIds.push(q.id);
      appendHubAuditEvent(db, {
        type: 'hub.worker.job_attention',
        principalId: null,
        principalKind: null,
        projectId: q.project_id,
        payload: {
          jobId: q.id,
          runId: q.run_id,
          nodeId: q.node_id,
          attempt: q.attempt,
          targetWorkerId: q.target_worker_id,
          attentionReason: 'queue_ttl_expired',
        },
      });
    }

    // Race-free no-progress timeout CAS inside the same IMMEDIATE transaction
    const runningWithTimeout = db
      .prepare(
        `select id, attempt, lease_id, assigned_worker_id, project_id, run_id, node_id,
                dispatch_admitted, payload_json,
                no_progress_timeout_ms, coalesce(last_progress_at, updated_at) as effective_progress_at
         from hub_worker_jobs
         where status = 'running'
           and no_progress_timeout_ms > 0
           and (handoff_commit_state is null or handoff_commit_state != 'pending')
           and (writeback_commit_state is null or writeback_commit_state not in ('pending', 'project_recorded'))`,
      )
      .all() as Array<{
      id: string;
      attempt: number;
      lease_id: string | null;
      assigned_worker_id: string | null;
      project_id: string;
      run_id: string;
      node_id: string;
      dispatch_admitted: number;
      payload_json: string;
      no_progress_timeout_ms: number;
      effective_progress_at: string;
    }>;

    const noProgressJobIds: string[] = [];
    for (const r of runningWithTimeout) {
      if (!r.lease_id) continue;
      const thresholdIso = new Date(nowMs - r.no_progress_timeout_ms).toISOString();
      if (r.effective_progress_at > thresholdIso) continue;
      const upd = db
        .prepare(
          `update hub_worker_jobs
           set status = 'needs_worker_attention',
               attention_reason = 'no_progress_timeout',
               error_message = ?,
               wip_upload_deadline_at = coalesce(wip_upload_deadline_at, ?),
               updated_at = ?
           where id = ?
             and attempt = ?
             and lease_id = ?
             and status = 'running'
             and no_progress_timeout_ms > 0
             and coalesce(last_progress_at, updated_at) <= ?
             and (handoff_commit_state is null or handoff_commit_state != 'pending')
             and (writeback_commit_state is null or writeback_commit_state not in ('pending', 'project_recorded'))`,
        )
        .run(
          `WORKER_NO_PROGRESS_TIMEOUT: 远端任务超过 ${r.no_progress_timeout_ms}ms 无进度更新，已转为待人工处理。`,
          wipDeadlineIso,
          nowIso,
          r.id,
          r.attempt,
          r.lease_id,
          thresholdIso,
        );
      if (upd.changes !== 1) continue;
      db.prepare(
        `update hub_worker_job_attempts
         set diagnostic_code = 'no_progress_timeout', updated_at = ?
         where job_id = ? and attempt = ?`,
      ).run(nowIso, r.id, r.attempt);
      if (r.assigned_worker_id) {
        db.prepare(
          `update hub_workers
           set active_jobs = max(0, active_jobs - 1), updated_at = ?
           where id = ?`,
        ).run(nowIso, r.assigned_worker_id);
      }
      let isStandalone = false;
      try {
        isStandalone = (JSON.parse(r.payload_json) as Record<string, unknown>)?.standaloneManual === true;
      } catch {
        isStandalone = false;
      }
      if (r.dispatch_admitted === 1 && !isStandalone) {
        db.prepare(
          `insert or ignore into hub_worker_budget_outbox (
             idempotency_key, project_id, run_id, job_id, attempt,
             invocation_id, reservation_id, source, attempt_units, reassignment_units,
             usage_json, unknown_reason, created_at, updated_at
           ) values (?, ?, ?, ?, ?, 'inv1', ?, 'worker_job', 1, 0, null, '__INTERRUPT__', ?, ?)`,
        ).run(
          `worker_job:${r.id}:${r.attempt}:inv1`,
          r.project_id,
          r.run_id,
          r.id,
          r.attempt,
          `wres:${r.id}:a${r.attempt}:inv1`,
          nowIso,
          nowIso,
        );
      }
      noProgressJobIds.push(r.id);
      appendHubAuditEvent(db, {
        type: 'hub.worker.job_attention',
        principalId: null,
        principalKind: null,
        projectId: r.project_id,
        payload: {
          jobId: r.id,
          workerId: r.assigned_worker_id,
          runId: r.run_id,
          nodeId: r.node_id,
          attempt: r.attempt,
          attentionReason: 'no_progress_timeout',
          noProgressTimeoutMs: r.no_progress_timeout_ms,
        },
      });
    }

    return { offlineWorkers, interruptedJobIds, expiredQueuedJobIds, noProgressJobIds };
  });
  return tx.immediate();
}
