import type { IncomingMessage } from 'node:http';

import {
  canAccessProject,
  hasScope,
  isHubGlobalAdmin,
  isOwnerPrincipal,
  isPrincipalActive,
  verifyPrincipalToken,
  type HubPrincipal,
  type PrincipalScope,
  type TekonDatabase,
} from '@tekon/core';

import { assertSessionTokenFromFile } from './api/common.js';
import { ApiError } from './api/errors.js';

export interface ProcedureAuthPolicy {
  requiredScope: PrincipalScope;
  ownerSessionOnly?: boolean;
  requiresProject?: boolean;
}

const FORBIDDEN_QUERY_TOKEN_KEYS = new Set([
  'token',
  'session_token',
  'x-session-token',
  'access_token',
  'authorization',
  'bearer',
]);

/**
 * Rejects any authentication credential passed in URL query string (C-01).
 * Query-string tokens leak into browser history, proxy logs, and Referer headers.
 */
export function assertNoQueryStringToken(rawUrl: string | undefined): void {
  if (!rawUrl || !rawUrl.includes('?')) return;
  let searchParams: URLSearchParams;
  try {
    searchParams = new URL(rawUrl, 'http://localhost').searchParams;
  } catch {
    return;
  }
  for (const key of searchParams.keys()) {
    if (FORBIDDEN_QUERY_TOKEN_KEYS.has(key.toLowerCase())) {
      throw new ApiError(
        'BAD_REQUEST',
        'QUERY_TOKEN_FORBIDDEN: 禁止通过 URL 查询参数传递认证令牌，请改用 Authorization Bearer 或 X-Session-Token 请求头。',
      );
    }
  }
}

export function extractHeaderToken(request: IncomingMessage): string {
  const authHeader = request.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const sessionHeader = request.headers['x-session-token'];
  if (typeof sessionHeader === 'string' && sessionHeader.trim()) {
    return sessionHeader.trim();
  }
  return '';
}

export function authenticateRequestPrincipal(input: {
  request: IncomingMessage;
  hubDb: TekonDatabase;
  legacySessionPath: string;
  defaultProjectId: string;
}): HubPrincipal {
  assertNoQueryStringToken(input.request.url);
  const token = extractHeaderToken(input.request);
  if (!token) {
    throw new ApiError('UNAUTHORIZED', '缺少认证令牌（Authorization Bearer 或 X-Session-Token）。');
  }

  const hubPrincipal = verifyPrincipalToken(input.hubDb, token);
  if (hubPrincipal) {
    return hubPrincipal;
  }

  // Backward-compatible legacy single-repo web-session.json token:
  // Strictly pinned to defaultProjectId so it can never escape to other repos (C-01)!
  try {
    assertSessionTokenFromFile(input.legacySessionPath, token);
    const now = new Date().toISOString();
    return {
      id: `prn_legacy_${input.defaultProjectId}`,
      kind: 'owner-session',
      label: 'Legacy Repo Session',
      scopes: ['read', 'operate', 'approve', 'admin'],
      projectIds: [input.defaultProjectId],
      expiresAt: '9999-12-31T23:59:59.000Z',
      revokedAt: null,
      lastUsedAt: now,
      createdByPrincipalId: null,
      createdAt: now,
    };
  } catch {
    throw new ApiError('UNAUTHORIZED', '无效或已撤销的认证令牌。');
  }
}

export function isRequestPrincipalStillActive(
  hubDb: TekonDatabase,
  principal: HubPrincipal,
  legacySessionPath?: string,
  rawToken?: string,
): boolean {
  if (principal.id.startsWith('prn_legacy_')) {
    if (!legacySessionPath || !rawToken) return false;
    try {
      assertSessionTokenFromFile(legacySessionPath, rawToken);
      return true;
    } catch {
      return false;
    }
  }
  return isPrincipalActive(hubDb, principal.id);
}

const PROCEDURE_POLICY_OVERRIDES: Record<string, ProcedureAuthPolicy> = {
  // Hub management
  'hub.listProjects': { requiredScope: 'read', requiresProject: false },
  'hub.addProject': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'hub.renameProject': { requiredScope: 'admin', requiresProject: false },
  'hub.rebindProject': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'hub.removeProject': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'hub.getSettings': { requiredScope: 'read', requiresProject: false },
  'hub.updateSettings': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },

  // Tokens
  'token.list': { requiredScope: 'admin', requiresProject: false },
  'token.create': { requiredScope: 'admin', requiresProject: false },
  'token.revoke': { requiredScope: 'admin', requiresProject: false },

  // L1 Tools
  'tool.listSkills': { requiredScope: 'read', requiresProject: false },
  'tool.addSkill': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'tool.removeSkill': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'tool.listMcps': { requiredScope: 'read', requiresProject: false },
  'tool.addMcp': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'tool.removeMcp': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'tool.doctorMcps': { requiredScope: 'read', requiresProject: false },

  // Failover & circuit breakers
  'failover.listCircuitBreakers': { requiredScope: 'read', requiresProject: false },
  'failover.resetCircuitBreaker': { requiredScope: 'operate', requiresProject: false },

  // High-risk owner-only host actions (C-01)
  'escape.open': { requiredScope: 'operate', ownerSessionOnly: true, requiresProject: true },
  'escape.links': { requiredScope: 'read', requiresProject: true },
  'delivery.createPr': { requiredScope: 'approve', ownerSessionOnly: true, requiresProject: true },

  // Diff review
  'diff.summary': { requiredScope: 'read', requiresProject: true },
  'diff.file': { requiredScope: 'read', requiresProject: true },
  'diff.listComments': { requiredScope: 'read', requiresProject: true },
  'diff.listBatches': { requiredScope: 'read', requiresProject: true },
  'diff.createComment': { requiredScope: 'operate', requiresProject: true },
  'diff.updateComment': { requiredScope: 'operate', requiresProject: true },
  'diff.deleteComment': { requiredScope: 'operate', requiresProject: true },
  'diff.resolveComment': { requiredScope: 'operate', requiresProject: true },
  'diff.submitReview': { requiredScope: 'operate', requiresProject: true },

  // Approval checkpoints
  'task.approveCheckpoint': { requiredScope: 'approve', requiresProject: true },
  'task.confirmBlueprint': { requiredScope: 'approve', requiresProject: true },
  'task.updateBudget': { requiredScope: 'approve', requiresProject: true },
  'task.resolveMergeConflict': { requiredScope: 'operate', requiresProject: true },
  'task.steer': { requiredScope: 'operate', requiresProject: true },
  'gate.approve': { requiredScope: 'approve', requiresProject: true },
  'gate.reject': { requiredScope: 'approve', requiresProject: true },

  // M1b: Anywhere Control, Device Pairing, Passkey Step-Up, Web Push, Inbox & IM Gateway
  'device.createPairing': { requiredScope: 'admin', requiresProject: false },
  'device.list': { requiredScope: 'admin', requiresProject: false },
  'device.revoke': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'device.createPasskeyRegChallenge': { requiredScope: 'approve', requiresProject: false },
  'device.completePasskeyRegistration': { requiredScope: 'approve', requiresProject: false },
  'device.listPasskeys': { requiredScope: 'read', requiresProject: false },
  'device.createStepUpChallenge': { requiredScope: 'approve', requiresProject: false },
  'device.verifyStepUp': { requiredScope: 'approve', requiresProject: false },
  'push.getVapidKey': { requiredScope: 'read', requiresProject: false },
  'push.subscribe': { requiredScope: 'read', requiresProject: false },
  'push.unsubscribe': { requiredScope: 'read', requiresProject: false },
  'inbox.list': { requiredScope: 'read', requiresProject: false },
  'im.status': { requiredScope: 'read', requiresProject: false },
  'im.updateConfig': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'im.listBindings': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'im.bind': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'im.unbind': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'im.startLark': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'im.stopLark': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'im.sendTest': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },

  // M2: Cross-Device Worker Mesh & L2 Tool Sync
  'worker.list': { requiredScope: 'read', requiresProject: false },
  'worker.listJobs': { requiredScope: 'read', requiresProject: false },
  'worker.routePreview': { requiredScope: 'read', requiresProject: false },
  'worker.enqueueJob': { requiredScope: 'operate', requiresProject: false },
  'worker.cancelJob': { requiredScope: 'operate', requiresProject: false },
  'worker.jobProgress': { requiredScope: 'read', requiresProject: false },
  'worker.pullWip': { requiredScope: 'operate', requiresProject: false },
  'worker.resumeJob': { requiredScope: 'operate', requiresProject: false },
  'worker.sweepLeases': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'worker.approveCrossBoundary': { requiredScope: 'approve', requiresProject: false },
  'worker.acknowledgeAttemptExit': { requiredScope: 'operate', requiresProject: false },
  'worker.acknowledgeLegacyAttempt': { requiredScope: 'operate', requiresProject: false },
  'worker.acknowledgeAccountingException': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'worker.reconcileNotificationLink': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'worker.createEnrollment': { requiredScope: 'admin', requiresProject: false },
  'worker.drain': { requiredScope: 'admin', requiresProject: false },
  'worker.resume': { requiredScope: 'admin', requiresProject: false },
  'worker.revoke': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'tool.listCli': { requiredScope: 'read', requiresProject: false },
  'tool.addCli': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'tool.removeCli': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'tool.syncPlan': { requiredScope: 'read', requiresProject: false },

  // M3: Open Ecosystem (ACP), Container Sandbox, Multi-User RBAC, Memory, Eval, Export & Retention
  'acp.list': { requiredScope: 'read', requiresProject: false },
  'acp.probe': { requiredScope: 'operate', ownerSessionOnly: true, requiresProject: false },
  'sandbox.preflight': { requiredScope: 'read', requiresProject: false },
  'user.list': { requiredScope: 'admin', requiresProject: false },
  'user.create': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'user.grantProjectRole': { requiredScope: 'admin', requiresProject: false },
  'user.revokeProjectRole': { requiredScope: 'admin', requiresProject: false },
  'user.disable': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: false },
  'user.issueToken': { requiredScope: 'admin', requiresProject: false },
  'memory.list': { requiredScope: 'read', requiresProject: true },
  'memory.add': { requiredScope: 'operate', requiresProject: true },
  'memory.togglePin': { requiredScope: 'operate', requiresProject: true },
  'memory.remove': { requiredScope: 'operate', requiresProject: true },
  'eval.recommendModels': { requiredScope: 'read', requiresProject: true },
  'export.runBundle': { requiredScope: 'operate', ownerSessionOnly: true, requiresProject: true },
  'export.verifyBundle': { requiredScope: 'read', ownerSessionOnly: true, requiresProject: false },
  'retention.plan': { requiredScope: 'read', requiresProject: true },
  'retention.apply': { requiredScope: 'admin', ownerSessionOnly: true, requiresProject: true },
};

export function resolveProcedurePolicy(path: string): ProcedureAuthPolicy {
  if (PROCEDURE_POLICY_OVERRIDES[path]) {
    return PROCEDURE_POLICY_OVERRIDES[path]!;
  }
  const [, proc = ''] = path.split('.');
  const isRead =
    proc === 'list' ||
    proc === 'listDetailed' ||
    proc === 'get' ||
    proc === 'detail' ||
    proc === 'overview' ||
    proc === 'summary' ||
    proc === 'health' ||
    proc === 'events' ||
    proc === 'attempts' ||
    proc === 'attemptDetail' ||
    proc === 'auditSummary' ||
    proc === 'inspectNode' ||
    proc === 'listArchives' ||
    proc === 'getArchive' ||
    proc === 'diff' ||
    proc === 'export' ||
    proc === 'plan' ||
    proc === 'ciStatus';
  return {
    requiredScope: isRead ? 'read' : 'operate',
    requiresProject: true,
  };
}

export function authorizePrincipalForProcedure(input: {
  principal: HubPrincipal;
  path: string;
  projectId?: string;
  rawInput?: unknown;
  hasValidStepUp?: boolean;
}): void {
  // P0-04: Worker bearer tokens are strictly isolated to `/api/worker/*` transport —
  // NEVER allowed to invoke Hub control-plane RPCs!
  if (input.principal.kind === 'worker') {
    throw new ApiError(
      'FORBIDDEN',
      'WORKER_PRINCIPAL_RPC_FORBIDDEN: Worker 凭据仅限访问 /api/worker/* 专用传输端点，禁止调用 Hub 控制面 RPC。',
    );
  }
  const policy = resolveProcedurePolicy(input.path);
  const isLegacySingleRepo = input.principal.id.startsWith('prn_legacy_');

  // MF-01 + M1b Red Line #5: Hub-global owner-only actions require true Hub Global Admin;
  // project-scoped high-risk actions (`delivery.createPr`) allow paired devices ONLY with verified Passkey step-up!
  if (policy.ownerSessionOnly) {
    if (!policy.requiresProject) {
      if (isLegacySingleRepo || !isHubGlobalAdmin(input.principal)) {
        throw new ApiError(
          'FORBIDDEN',
          `HUB_OWNER_REQUIRED: 全局管理操作 '${input.path}' 仅允许本机 Hub Owner 会话执行（单仓库旧凭证不可越权）。`,
        );
      }
    } else if (!isOwnerPrincipal(input.principal)) {
      const allowsStepUp = input.path === 'delivery.createPr' && input.hasValidStepUp === true;
      if (!allowsStepUp) {
        throw new ApiError(
          'FORBIDDEN',
          input.path === 'delivery.createPr'
            ? `STEP_UP_REQUIRED: 操作 '${input.path}' 需要本机 Owner 会话或通过 Passkey 二次强认证。`
            : `OWNER_SESSION_REQUIRED: 操作 '${input.path}' 仅允许本机 Owner 会话执行。`,
        );
      }
    }
  }

  // MF-02: Saving a global role (~/.tekon/roles/) requires Hub Global Admin!
  if (input.path === 'role.save') {
    const scope = (input.rawInput as { scope?: unknown } | null)?.scope;
    if (scope === 'global' && (isLegacySingleRepo || !isHubGlobalAdmin(input.principal))) {
      throw new ApiError(
        'FORBIDDEN',
        'HUB_OWNER_REQUIRED: 修改全局角色 (~/.tekon/roles/) 仅允许本机 Hub Owner 会话执行。',
      );
    }
  }

  if (!hasScope(input.principal, policy.requiredScope)) {
    throw new ApiError(
      'FORBIDDEN',
      `SCOPE_DENIED: 操作 '${input.path}' 需要 '${policy.requiredScope}' 权限。`,
    );
  }
  if (policy.requiresProject && input.projectId) {
    if (!canAccessProject(input.principal, input.projectId)) {
      throw new ApiError(
        'FORBIDDEN',
        `PROJECT_ACCESS_DENIED: 当前令牌无权访问项目 '${input.projectId}'。`,
      );
    }
  }
}
