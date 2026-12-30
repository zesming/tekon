import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import type { TekonDatabase } from '../db/connection.js';
import { appendHubAuditEvent } from './hub-db.js';

export type PrincipalKind = 'owner-local' | 'owner-session' | 'issued-token' | 'worker';
export type PrincipalScope = 'read' | 'operate' | 'approve' | 'admin';

export const ALL_PRINCIPAL_SCOPES: readonly PrincipalScope[] = [
  'read',
  'operate',
  'approve',
  'admin',
] as const;

export const MAX_ISSUED_TOKEN_TTL_DAYS = 90;

export interface HubPrincipal {
  id: string;
  kind: PrincipalKind;
  label: string;
  userId?: string | null;
  scopes: PrincipalScope[];
  projectIds: string[]; // ['*'] means all Hub projects
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdByPrincipalId: string | null;
  createdAt: string;
}

export interface IssuedTokenResult {
  principal: HubPrincipal;
  /** Returned ONCE at issuance; only its SHA-256 hash is persisted. */
  plaintextToken: string;
}

export function hashBearerToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function timingSafeHexEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function mapPrincipalRow(row: Record<string, unknown>): HubPrincipal {
  return {
    id: String(row.id),
    kind: String(row.kind) as PrincipalKind,
    label: String(row.label),
    userId: row.user_id ? String(row.user_id) : null,
    scopes: JSON.parse(String(row.scopes_json ?? '[]')) as PrincipalScope[],
    projectIds: JSON.parse(String(row.project_ids_json ?? '[]')) as string[],
    expiresAt: String(row.expires_at),
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    createdByPrincipalId: row.created_by_principal_id
      ? String(row.created_by_principal_id)
      : null,
    createdAt: String(row.created_at),
  };
}

export function createOwnerLocalPrincipal(): HubPrincipal {
  const now = new Date().toISOString();
  return {
    id: 'prn_owner_local',
    kind: 'owner-local',
    label: 'Local CLI Owner',
    scopes: ['read', 'operate', 'approve', 'admin'],
    projectIds: ['*'],
    expiresAt: '9999-12-31T23:59:59.000Z',
    revokedAt: null,
    lastUsedAt: now,
    createdByPrincipalId: null,
    createdAt: now,
  };
}

export function createOwnerSessionPrincipal(
  db: TekonDatabase,
  options: { label?: string; token?: string; projectIds?: string[]; ttlDays?: number } = {},
): IssuedTokenResult {
  const plaintextToken = options.token ?? randomBytes(32).toString('hex');
  const tokenHash = hashBearerToken(plaintextToken);
  const now = new Date();
  const ttlDays = options.ttlDays ?? 30;
  const expiresAt = new Date(now.getTime() + ttlDays * 86400_000).toISOString();
  const id = `prn_owner_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
  const label = options.label?.trim() || 'Hub Owner Session';
  const scopes: PrincipalScope[] = ['read', 'operate', 'approve', 'admin'];
  const projectIds = options.projectIds?.length ? options.projectIds : ['*'];

  db.prepare(
    `insert into hub_principals
     (id, kind, label, token_sha256, scopes_json, project_ids_json, expires_at, revoked_at, last_used_at, created_by_principal_id, created_at)
     values (?, ?, ?, ?, ?, ?, ?, null, null, null, ?)`,
  ).run(
    id,
    'owner-session',
    label,
    tokenHash,
    JSON.stringify(scopes),
    JSON.stringify(projectIds),
    expiresAt,
    now.toISOString(),
  );

  return {
    principal: mapPrincipalRow(
      db.prepare('select * from hub_principals where id = ?').get(id) as Record<string, unknown>,
    ),
    plaintextToken,
  };
}

/**
 * Issues a scoped, revocable token (C-01):
 * - NEVER mints `owner-session` or `owner-local`.
 * - Enforces non-escalation: requested scopes, projectIds, and TTL MUST be a
 *   strict subset of the issuing principal's own authorization!
 */
export function issueScopedToken(
  db: TekonDatabase,
  input: {
    label: string;
    scopes: PrincipalScope[];
    projectIds: string[];
    ttlDays?: number;
    issuer: HubPrincipal;
    userId?: string | null;
  },
): IssuedTokenResult {
  if (!hasScope(input.issuer, 'admin')) {
    throw new Error('SCOPE_DENIED: 签发范围令牌需要 admin 权限。');
  }
  const label = input.label.trim();
  if (!label || label.length > 100) {
    throw new Error('TOKEN_LABEL_INVALID: 令牌名称须为 1–100 个字符。');
  }

  const dedupScopes = [...new Set(input.scopes)];
  if (dedupScopes.length === 0) {
    throw new Error('TOKEN_SCOPE_EMPTY: 至少需要指定一个 scope。');
  }
  for (const s of dedupScopes) {
    if (!ALL_PRINCIPAL_SCOPES.includes(s)) {
      throw new Error(`TOKEN_SCOPE_INVALID: 非法 scope '${s}'。`);
    }
    if (!hasScope(input.issuer, s)) {
      throw new Error(`TOKEN_ESCALATION_DENIED: 签发主体缺少 scope '${s}'，禁止权限放大。`);
    }
  }

  const dedupProjects = [...new Set(input.projectIds.map((p) => p.trim()).filter(Boolean))];
  if (dedupProjects.length === 0) {
    throw new Error('TOKEN_PROJECT_EMPTY: 至少需要指定一个项目 ID 或 "*"。');
  }
  const issuerHasAll = input.issuer.projectIds.includes('*');
  if (dedupProjects.includes('*')) {
    if (!issuerHasAll) {
      throw new Error('TOKEN_ESCALATION_DENIED: 有限项目管理员禁止签发全局 "*" 范围令牌。');
    }
  } else if (!issuerHasAll) {
    for (const pid of dedupProjects) {
      if (!input.issuer.projectIds.includes(pid)) {
        throw new Error(
          `TOKEN_ESCALATION_DENIED: 签发主体无权访问项目 '${pid}'，禁止跨项目授权。`,
        );
      }
    }
  }

  const ttlDays = input.ttlDays ?? 7;
  if (!Number.isFinite(ttlDays) || ttlDays <= 0 || ttlDays > MAX_ISSUED_TOKEN_TTL_DAYS) {
    throw new Error(
      `TOKEN_TTL_INVALID: 令牌有效期必须在 1–${MAX_ISSUED_TOKEN_TTL_DAYS} 天之间。`,
    );
  }

  const now = Date.now();
  const requestedExpiry = now + ttlDays * 86400_000;
  const issuerExpiry = Date.parse(input.issuer.expiresAt);
  const effectiveExpiry = Number.isFinite(issuerExpiry)
    ? Math.min(requestedExpiry, issuerExpiry)
    : requestedExpiry;
  if (effectiveExpiry <= now) {
    throw new Error('TOKEN_ISSUER_EXPIRED: 签发主体已过期，无法签发新令牌。');
  }

  const plaintextToken = `tkn_hub_${randomBytes(24).toString('hex')}`;
  const tokenHash = hashBearerToken(plaintextToken);
  const id = `prn_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(effectiveExpiry).toISOString();

  db.prepare(
    `insert into hub_principals
     (id, kind, label, user_id, token_sha256, scopes_json, project_ids_json, expires_at, revoked_at, last_used_at, created_by_principal_id, created_at)
     values (?, 'issued-token', ?, ?, ?, ?, ?, ?, null, null, ?, ?)`,
  ).run(
    id,
    label,
    input.userId ?? null,
    tokenHash,
    JSON.stringify(dedupScopes),
    JSON.stringify(dedupProjects.includes('*') ? ['*'] : dedupProjects),
    expiresAt,
    input.issuer.id,
    createdAt,
  );

  appendHubAuditEvent(db, {
    type: 'hub.token.created',
    principalId: input.issuer.id,
    principalKind: input.issuer.kind,
    projectId: dedupProjects.length === 1 && dedupProjects[0] !== '*' ? dedupProjects[0] : null,
    payload: {
      issuedPrincipalId: id,
      label,
      scopes: dedupScopes,
      projectIds: dedupProjects.includes('*') ? ['*'] : dedupProjects,
      expiresAt,
    },
  });

  return {
    principal: mapPrincipalRow(
      db.prepare('select * from hub_principals where id = ?').get(id) as Record<string, unknown>,
    ),
    plaintextToken,
  };
}

export function verifyPrincipalToken(
  db: TekonDatabase,
  rawToken: string,
): HubPrincipal | null {
  if (!rawToken || rawToken.length < 16) return null;
  const digest = hashBearerToken(rawToken);
  const row = db
    .prepare('select * from hub_principals where token_sha256 = ?')
    .get(digest) as Record<string, unknown> | undefined;
  if (!row) return null;
  if (!timingSafeHexEquals(String(row.token_sha256), digest)) return null;

  const principal = mapPrincipalRow(row);
  if (principal.revokedAt) return null;
  if (Date.now() >= Date.parse(principal.expiresAt)) return null;
  if (principal.userId) {
    const userRow = db
      .prepare('select status from hub_users where id = ?')
      .get(principal.userId) as { status?: string } | undefined;
    if (!userRow || userRow.status !== 'active') return null;
  }

  const now = new Date().toISOString();
  db.prepare('update hub_principals set last_used_at = ? where id = ?').run(
    now,
    principal.id,
  );
  return { ...principal, lastUsedAt: now };
}

export function isPrincipalActive(db: TekonDatabase, principalId: string): boolean {
  if (principalId === 'prn_owner_local') return true;
  const row = db
    .prepare('select revoked_at, expires_at, user_id from hub_principals where id = ?')
    .get(principalId) as { revoked_at: string | null; expires_at: string; user_id?: string | null } | undefined;
  if (!row) return false;
  if (row.revoked_at) return false;
  if (Date.now() >= Date.parse(row.expires_at)) return false;
  if (row.user_id) {
    const userRow = db
      .prepare('select status from hub_users where id = ?')
      .get(row.user_id) as { status?: string } | undefined;
    if (!userRow || userRow.status !== 'active') return false;
  }
  return true;
}

export function listHubPrincipals(
  db: TekonDatabase,
  options: { viewer?: HubPrincipal; includeRevoked?: boolean; kind?: PrincipalKind } = {},
): HubPrincipal[] {
  const rows = db
    .prepare('select * from hub_principals order by created_at desc')
    .all() as Array<Record<string, unknown>>;
  let items = rows.map(mapPrincipalRow);
  if (!options.includeRevoked) {
    items = items.filter((p) => !p.revokedAt);
  }
  if (options.kind) {
    items = items.filter((p) => p.kind === options.kind);
  }
  if (options.viewer && !options.viewer.projectIds.includes('*')) {
    const allowed = new Set(options.viewer.projectIds);
    items = items.filter(
      (p) =>
        p.id === options.viewer!.id ||
        (!p.projectIds.includes('*') && p.projectIds.every((pid) => allowed.has(pid))),
    );
  }
  return items;
}

/**
 * P0-04: Issues a dedicated `kind: 'worker'` Principal scoped strictly to Worker HTTP transport
 * (rejected by all Hub control-plane RPCs and SSE streams). Caps expiry to `maxExpiresAt`.
 */
export function issueWorkerPrincipal(
  db: TekonDatabase,
  options: {
    label: string;
    projectIds: string[];
    expiresAt: string;
    createdByPrincipalId: string | null;
  },
): IssuedTokenResult {
  const plaintextToken = `tkw_${randomBytes(24).toString('hex')}`;
  const tokenHash = hashBearerToken(plaintextToken);
  const nowIso = new Date().toISOString();
  const id = `prn_wkr_${randomUUID().slice(0, 12)}`;
  const scopes: PrincipalScope[] = ['read', 'operate'];
  db.prepare(
    `insert into hub_principals
      (id, kind, label, token_sha256, scopes_json, project_ids_json, expires_at, created_by_principal_id, created_at)
     values (?, 'worker', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    options.label.slice(0, 100),
    tokenHash,
    JSON.stringify(scopes),
    JSON.stringify(options.projectIds),
    options.expiresAt,
    options.createdByPrincipalId,
    nowIso,
  );
  const row = db
    .prepare('select * from hub_principals where id = ?')
    .get(id) as Record<string, unknown>;
  return { principal: mapPrincipalRow(row), plaintextToken };
}

export function revokeHubPrincipal(
  db: TekonDatabase,
  principalId: string,
  actor: HubPrincipal,
): HubPrincipal {
  if (!hasScope(actor, 'admin')) {
    throw new Error('SCOPE_DENIED: 吊销令牌需要 admin 权限。');
  }
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    const row = db
      .prepare('select * from hub_principals where id = ?')
      .get(principalId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error(`TOKEN_NOT_FOUND: 未找到令牌 ${principalId}`);
    }
    const target = mapPrincipalRow(row);
    if (
      target.kind === 'owner-session' &&
      actor.kind !== 'owner-session' &&
      actor.kind !== 'owner-local'
    ) {
      throw new Error('OWNER_SESSION_REQUIRED: 仅本机 owner 可吊销 owner-session。');
    }
    if (!actor.projectIds.includes('*')) {
      const allowed = new Set(actor.projectIds);
      if (target.projectIds.includes('*') || !target.projectIds.every((pid) => allowed.has(pid))) {
        throw new Error('PROJECT_SCOPE_DENIED: 无权吊销超出自身项目范围的令牌。');
      }
    }

    db.prepare('update hub_principals set revoked_at = ? where id = ?').run(now, principalId);

    // P1-12: Unify token.revoke & worker.revoke atomically — if this Principal belongs to a Worker,
    // immediately mark the Worker revoked, zero active_jobs, and interrupt all active leases!
    const hasWorkersTable = db
      .prepare("select name from sqlite_master where type = 'table' and name = 'hub_workers'")
      .get();
    if (hasWorkersTable) {
      const boundWorkers = db
        .prepare('select id from hub_workers where principal_id = ?')
        .all(principalId) as Array<{ id: string }>;
      for (const bw of boundWorkers) {
        const toInterrupt = db
          .prepare(
            `select id, project_id, run_id, attempt, dispatch_admitted, budget_reservation_attempted, payload_json
             from hub_worker_jobs
             where assigned_worker_id = ?
               and status in ('leased', 'running')
               and (handoff_commit_state is null or handoff_commit_state != 'pending')
               and (writeback_commit_state is null or writeback_commit_state not in ('pending', 'project_recorded'))`,
          )
          .all(bw.id) as Array<{
          id: string;
          project_id: string;
          run_id: string;
          attempt: number;
          dispatch_admitted: number;
          budget_reservation_attempted: number;
          payload_json: string;
        }>;
        db.prepare(
          `update hub_worker_jobs
           set status = 'interrupted', error_message = ?, updated_at = ?
           where assigned_worker_id = ?
             and status in ('leased', 'running')
             and (handoff_commit_state is null or handoff_commit_state != 'pending')
             and (writeback_commit_state is null or writeback_commit_state not in ('pending', 'project_recorded'))`,
        ).run('Worker 关联令牌已吊销，在途任务进入 interrupted 等待人工显式恢复。', now, bw.id);
        const hasOutbox = db
          .prepare("select 1 from sqlite_master where type = 'table' and name = 'hub_worker_budget_outbox'")
          .get();
        if (hasOutbox) {
          for (const row of toInterrupt) {
            let isStandalone = false;
            try {
              isStandalone = (JSON.parse(row.payload_json) as Record<string, unknown>)?.standaloneManual === true;
            } catch {
              isStandalone = false;
            }
            if (!isStandalone) {
              if (row.dispatch_admitted === 1) {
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
                  now,
                  now,
                );
              } else if (Number(row.budget_reservation_attempted ?? 0) > 0) {
                // Undispatched lease interrupted by principal revocation AFTER reservation attempt -> enqueue release_reservation!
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
                  now,
                  now,
                );
              }
            }
          }
        }
        const remaining = (
          db
            .prepare(
              `select count(*) as cnt from hub_worker_jobs
               where assigned_worker_id = ? and status in ('leased', 'running')`,
            )
            .get(bw.id) as { cnt: number }
        ).cnt;
        db.prepare(
          `update hub_workers
           set status = 'revoked', revoked_at = coalesce(revoked_at, ?), active_jobs = ?, updated_at = ?
           where id = ?`,
        ).run(now, remaining, now, bw.id);
      }
    }

    appendHubAuditEvent(db, {
      type: 'hub.token.revoked',
      principalId: actor.id,
      principalKind: actor.kind,
      payload: { revokedPrincipalId: principalId, label: target.label, kind: target.kind },
    });
    return { ...target, revokedAt: now };
  });
  return tx.immediate();
}

export function hasScope(principal: HubPrincipal, required: PrincipalScope): boolean {
  if (principal.scopes.includes('admin')) return true;
  if (required === 'read') {
    return (
      principal.scopes.includes('read') ||
      principal.scopes.includes('operate') ||
      principal.scopes.includes('approve')
    );
  }
  return principal.scopes.includes(required);
}

export function canAccessProject(principal: HubPrincipal, projectId: string): boolean {
  return principal.projectIds.includes('*') || principal.projectIds.includes(projectId);
}

export function isOwnerPrincipal(principal: HubPrincipal): boolean {
  return principal.kind === 'owner-session' || principal.kind === 'owner-local';
}

export function isHubGlobalAdmin(principal: HubPrincipal): boolean {
  return (
    isOwnerPrincipal(principal) &&
    hasScope(principal, 'admin') &&
    principal.projectIds.includes('*')
  );
}
