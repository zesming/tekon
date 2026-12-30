import { randomUUID } from 'node:crypto';

import type { TekonDatabase } from '../db/connection.js';
import { appendHubAuditEvent } from '../hub/hub-db.js';
import {
  canAccessProject,
  hasScope,
  isHubGlobalAdmin,
  isOwnerPrincipal,
  issueScopedToken,
  revokeHubPrincipal,
  type HubPrincipal,
  type PrincipalScope,
} from './principal-store.js';

export type HubRbacRole = 'owner' | 'admin' | 'maintainer' | 'operator' | 'viewer';

export const HUB_RBAC_ROLE_RANK: Record<HubRbacRole, number> = {
  viewer: 1,
  operator: 2,
  maintainer: 3,
  admin: 4,
  owner: 5,
};

export const HUB_RBAC_ROLE_SCOPES: Record<HubRbacRole, PrincipalScope[]> = {
  viewer: ['read'],
  operator: ['read', 'operate'],
  maintainer: ['read', 'operate', 'approve'],
  admin: ['read', 'operate', 'approve', 'admin'],
  owner: ['read', 'operate', 'approve', 'admin'],
};

export interface HubUserRecord {
  id: string;
  username: string;
  displayName: string;
  email: string | null;
  globalRole: HubRbacRole;
  status: 'active' | 'disabled';
  memberships: Array<{
    projectId: string;
    role: HubRbacRole;
    updatedAt: string;
  }>;
  createdByPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
  disabledAt: string | null;
}

const SAFE_USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,47}$/u;
const SAFE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const VALID_ROLES = new Set<HubRbacRole>(['owner', 'admin', 'maintainer', 'operator', 'viewer']);

export function assertValidRbacRole(raw: string): HubRbacRole {
  if (!VALID_ROLES.has(raw as HubRbacRole)) {
    throw new Error(`INVALID_RBAC_ROLE: 不支持的团队角色 '${raw}'。`);
  }
  return raw as HubRbacRole;
}

function isActorHubOwner(actor: HubPrincipal): boolean {
  return isOwnerPrincipal(actor) && !actor.id.startsWith('prn_legacy_');
}

function isActorGlobalAdmin(actor: HubPrincipal): boolean {
  return isHubGlobalAdmin(actor) && !actor.id.startsWith('prn_legacy_');
}

function mapUserRow(db: TekonDatabase, row: Record<string, unknown>): HubUserRecord {
  const userId = String(row.id);
  const memRows = db
    .prepare(
      `select project_id, role, updated_at from hub_project_memberships
       where user_id = ? order by project_id asc`,
    )
    .all(userId) as Array<{ project_id: string; role: string; updated_at: string }>;
  return {
    id: userId,
    username: String(row.username),
    displayName: String(row.display_name),
    email: row.email ? String(row.email) : null,
    globalRole: String(row.global_role) as HubRbacRole,
    status: row.status === 'disabled' ? 'disabled' : 'active',
    memberships: memRows.map((m) => ({
      projectId: m.project_id,
      role: m.role as HubRbacRole,
      updatedAt: m.updated_at,
    })),
    createdByPrincipalId: row.created_by_principal_id ? String(row.created_by_principal_id) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    disabledAt: row.disabled_at ? String(row.disabled_at) : null,
  };
}

export function getHubUser(db: TekonDatabase, userId: string): HubUserRecord | null {
  const row = db
    .prepare('select * from hub_users where id = ?')
    .get(userId) as Record<string, unknown> | undefined;
  return row ? mapUserRow(db, row) : null;
}

export function getHubUserByUsername(db: TekonDatabase, username: string): HubUserRecord | null {
  const row = db
    .prepare('select * from hub_users where username = ?')
    .get(username.trim().toLowerCase()) as Record<string, unknown> | undefined;
  return row ? mapUserRow(db, row) : null;
}

export function listHubUsers(
  db: TekonDatabase,
  options: { includeDisabled?: boolean } = {},
): HubUserRecord[] {
  const sql = options.includeDisabled
    ? 'select * from hub_users order by created_at asc'
    : "select * from hub_users where status = 'active' order by created_at asc";
  const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;
  return rows.map((r) => mapUserRow(db, r));
}

/**
 * M3 RBAC: Creates a team user with strict privilege non-escalation:
 * - Only Hub Owner (non-legacy) may create `owner` or `admin` users.
 * - Global Admin may create `viewer`, `operator`, or `maintainer` users.
 */
export function createHubUser(
  db: TekonDatabase,
  input: {
    username: string;
    displayName: string;
    email?: string;
    globalRole: HubRbacRole;
    actor: HubPrincipal;
  },
): HubUserRecord {
  if (input.actor.kind === 'worker' || !hasScope(input.actor, 'admin')) {
    throw new Error('FORBIDDEN: 需要管理员权限创建团队用户。');
  }
  const role = assertValidRbacRole(input.globalRole);
  if ((role === 'owner' || role === 'admin') && !isActorHubOwner(input.actor)) {
    throw new Error('FORBIDDEN: 仅 Hub Owner 可创建 owner 或 admin 角色用户。');
  }
  if (!isActorGlobalAdmin(input.actor)) {
    throw new Error('FORBIDDEN: 仅全局管理员可创建团队用户。');
  }

  const username = input.username.trim().toLowerCase();
  if (!SAFE_USERNAME_RE.test(username)) {
    throw new Error(`INVALID_USERNAME: 用户名 '${input.username}' 仅支持小写字母、数字、._-（2-48 字符）。`);
  }
  const displayName = input.displayName.trim();
  if (!displayName || displayName.length > 80) {
    throw new Error('INVALID_DISPLAY_NAME: 显示名称不能为空且不超过 80 字符。');
  }
  const email = input.email?.trim() || null;
  if (email && !SAFE_EMAIL_RE.test(email)) {
    throw new Error(`INVALID_EMAIL: 邮箱格式无效 '${email}'。`);
  }

  const id = `usr_${randomUUID().slice(0, 12)}`;
  const nowIso = new Date().toISOString();

  const tx = db.transaction(() => {
    const dup = db.prepare('select id from hub_users where username = ?').get(username);
    if (dup) {
      throw new Error(`USER_EXISTS: 用户名 '${username}' 已存在。`);
    }
    db.prepare(
      `insert into hub_users
        (id, username, display_name, email, global_role, status, created_by_principal_id, created_at, updated_at)
       values (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    ).run(id, username, displayName, email, role, input.actor.id, nowIso, nowIso);

    appendHubAuditEvent(db, {
      type: 'hub.user.created',
      principalId: input.actor.id,
      principalKind: input.actor.kind,
      payload: { userId: id, username, globalRole: role },
    });
    return getHubUser(db, id)!;
  });
  return tx.immediate();
}

/**
 * Grants or updates a user's project-level RBAC role with strict non-escalation:
 * - Only Hub Owner may grant `owner` or `admin` project roles.
 * - Project Admin may grant `viewer | operator | maintainer` ONLY on projects they cover.
 */
export function grantProjectRole(
  db: TekonDatabase,
  input: {
    userId: string;
    projectId: string;
    role: HubRbacRole;
    actor: HubPrincipal;
  },
): HubUserRecord {
  if (input.actor.kind === 'worker' || !hasScope(input.actor, 'admin')) {
    throw new Error('FORBIDDEN: 需要管理员权限授予项目成员角色。');
  }
  const role = assertValidRbacRole(input.role);
  const projectId = input.projectId.trim();
  if (!projectId) throw new Error('INVALID_PROJECT_ID: 项目 ID 不能为空。');
  if (projectId === '*' && !isActorHubOwner(input.actor)) {
    throw new Error('FORBIDDEN: 仅 Hub Owner 可授予通配符 (*) 项目角色。');
  }
  if (!canAccessProject(input.actor, projectId)) {
    throw new Error(`FORBIDDEN: 无权管理项目 '${projectId}' 的成员角色。`);
  }
  if ((role === 'owner' || role === 'admin') && !isActorHubOwner(input.actor)) {
    throw new Error('FORBIDDEN: 仅 Hub Owner 可授予 owner 或 admin 角色。');
  }

  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    const user = getHubUser(db, input.userId);
    if (!user || user.status !== 'active') {
      throw new Error(`USER_NOT_FOUND: 用户 '${input.userId}' 不存在或已禁用。`);
    }
    db.prepare(
      `insert into hub_project_memberships (user_id, project_id, role, granted_by_principal_id, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?)
       on conflict(user_id, project_id) do update set
         role = excluded.role,
         granted_by_principal_id = excluded.granted_by_principal_id,
         updated_at = excluded.updated_at`,
    ).run(user.id, projectId, role, input.actor.id, nowIso, nowIso);

    appendHubAuditEvent(db, {
      type: 'hub.user.project_role_granted',
      principalId: input.actor.id,
      principalKind: input.actor.kind,
      projectId,
      payload: { userId: user.id, username: user.username, projectId, role },
    });
    return getHubUser(db, user.id)!;
  });
  return tx.immediate();
}

export function revokeProjectRole(
  db: TekonDatabase,
  input: {
    userId: string;
    projectId: string;
    actor: HubPrincipal;
  },
): HubUserRecord {
  if (input.actor.kind === 'worker' || !hasScope(input.actor, 'admin')) {
    throw new Error('FORBIDDEN: 需要管理员权限撤销项目成员角色。');
  }
  const projectId = input.projectId.trim();
  if (!canAccessProject(input.actor, projectId)) {
    throw new Error(`FORBIDDEN: 无权管理项目 '${projectId}' 的成员角色。`);
  }
  const tx = db.transaction(() => {
    const user = getHubUser(db, input.userId);
    if (!user) throw new Error(`USER_NOT_FOUND: 用户 '${input.userId}' 不存在。`);
    db.prepare('delete from hub_project_memberships where user_id = ? and project_id = ?').run(
      user.id,
      projectId,
    );
    appendHubAuditEvent(db, {
      type: 'hub.user.project_role_revoked',
      principalId: input.actor.id,
      principalKind: input.actor.kind,
      projectId,
      payload: { userId: user.id, username: user.username, projectId },
    });
    return getHubUser(db, user.id)!;
  });
  return tx.immediate();
}

/**
 * Computes effective RBAC role & scopes for a user across requested projectIds (taking the
 * minimum privilege across requested projects so multi-project tokens NEVER escalate a viewer
 * in Project B using maintainer rights from Project A!).
 */
export function resolveUserEffectiveRoleForProjects(
  user: HubUserRecord,
  projectIds: string[],
): { effectiveRole: HubRbacRole; scopes: PrincipalScope[] } {
  if (projectIds.length === 0) {
    throw new Error('INVALID_PROJECT_SCOPE: 授权项目列表不能为空。');
  }
  if (projectIds.includes('*')) {
    return {
      effectiveRole: user.globalRole,
      scopes: [...HUB_RBAC_ROLE_SCOPES[user.globalRole]],
    };
  }
  let minRank = Infinity;
  let effectiveRole: HubRbacRole = 'viewer';
  for (const pid of projectIds) {
    const mem = user.memberships.find((m) => m.projectId === pid || m.projectId === '*');
    const projRole =
      mem && HUB_RBAC_ROLE_RANK[mem.role] > HUB_RBAC_ROLE_RANK[user.globalRole]
        ? mem.role
        : user.globalRole;
    const rank = HUB_RBAC_ROLE_RANK[projRole];
    if (rank < minRank) {
      minRank = rank;
      effectiveRole = projRole;
    }
  }
  return {
    effectiveRole,
    scopes: [...HUB_RBAC_ROLE_SCOPES[effectiveRole]],
  };
}

/**
 * Issues a user-bound Principal token whose scopes are STRICTLY derived from the user's RBAC role
 * (never exceeding either the user's RBAC role OR the issuer's own scopes!).
 */
export function issueUserPrincipalToken(
  db: TekonDatabase,
  input: {
    userId: string;
    projectIds: string[];
    label?: string;
    ttlDays?: number;
    issuer: HubPrincipal;
  },
): { principal: HubPrincipal; plaintextToken: string; effectiveRole: HubRbacRole } {
  if (input.issuer.kind === 'worker' || !hasScope(input.issuer, 'admin')) {
    throw new Error('FORBIDDEN: 需要管理员权限为用户签发访问令牌。');
  }
  const user = getHubUser(db, input.userId);
  if (!user || user.status !== 'active') {
    throw new Error(`USER_NOT_FOUND: 用户 '${input.userId}' 不存在或已禁用。`);
  }
  if (user.globalRole === 'owner' && !isActorHubOwner(input.issuer)) {
    throw new Error('FORBIDDEN: 仅 Hub Owner 可为 owner 用户签发令牌。');
  }
  const projectIds = [...new Set(input.projectIds.map((p) => p.trim()).filter(Boolean))];
  const { effectiveRole, scopes } = resolveUserEffectiveRoleForProjects(user, projectIds);
  const issued = issueScopedToken(db, {
    label: input.label?.trim() || `${user.displayName} (${effectiveRole})`,
    scopes,
    projectIds,
    ttlDays: input.ttlDays ?? 30,
    issuer: input.issuer,
    userId: user.id,
  });
  return {
    principal: issued.principal,
    plaintextToken: issued.plaintextToken,
    effectiveRole,
  };
}

/**
 * Atomically disables a Hub user AND revokes ALL of their issued principals (and any bound Workers)
 * inside a single IMMEDIATE transaction! Protects against disabling the last active owner.
 */
export function disableHubUser(
  db: TekonDatabase,
  userId: string,
  actor: HubPrincipal,
): { user: HubUserRecord; revokedPrincipals: number } {
  if (actor.kind === 'worker' || !isActorGlobalAdmin(actor)) {
    throw new Error('FORBIDDEN: 仅全局管理员可禁用团队用户。');
  }
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    const user = getHubUser(db, userId);
    if (!user) throw new Error(`USER_NOT_FOUND: 用户 '${userId}' 不存在。`);
    if (user.globalRole === 'owner' && !isActorHubOwner(actor)) {
      throw new Error('FORBIDDEN: 仅 Hub Owner 可禁用 owner 角色用户。');
    }
    if (user.globalRole === 'owner' && user.status === 'active') {
      const activeOwners = db
        .prepare("select count(*) as cnt from hub_users where global_role = 'owner' and status = 'active'")
        .get() as { cnt: number };
      if (activeOwners.cnt <= 1 && actor.id !== 'prn_owner_local') {
        throw new Error('LAST_OWNER_PROTECTED: 不能禁用最后一个活跃的 Owner 用户。');
      }
    }

    db.prepare(
      `update hub_users set status = 'disabled', disabled_at = ?, updated_at = ? where id = ?`,
    ).run(nowIso, nowIso, user.id);

    const pRows = db
      .prepare('select id from hub_principals where user_id = ? and revoked_at is null')
      .all(user.id) as Array<{ id: string }>;
    for (const pr of pRows) {
      revokeHubPrincipal(db, pr.id, actor);
    }

    appendHubAuditEvent(db, {
      type: 'hub.user.disabled',
      principalId: actor.id,
      principalKind: actor.kind,
      payload: {
        userId: user.id,
        username: user.username,
        revokedPrincipals: pRows.length,
      },
    });
    return {
      user: getHubUser(db, user.id)!,
      revokedPrincipals: pRows.length,
    };
  });
  return tx.immediate();
}
