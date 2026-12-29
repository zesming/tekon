import { randomUUID } from 'node:crypto';

import type { TekonDatabase } from '../db/connection.js';
import { appendHubAuditEvent } from '../hub/hub-db.js';
import {
  isHubGlobalAdmin,
  isPrincipalActive,
  type HubPrincipal,
  type PrincipalScope,
} from '../hub/principal-store.js';

export type ImChannelKind = 'lark' | 'telegram' | 'slack' | 'wecom';

export interface ImBindingRecord {
  id: string;
  channel: ImChannelKind;
  externalUserId: string;
  externalChatId: string | null;
  principalId: string;
  displayName: string;
  enabled: boolean;
  createdByPrincipalId: string | null;
  createdAt: string;
  revokedAt: string | null;
}

export interface ImTaskRouteRecord {
  projectId: string;
  runId: string;
  channel: ImChannelKind;
  chatId: string;
  bindingId: string;
  lastMessageId: string | null;
  updatedAt: string;
}

const VALID_CHANNELS = new Set<ImChannelKind>(['lark', 'telegram', 'slack', 'wecom']);

function mapBindingRow(row: Record<string, unknown>): ImBindingRecord {
  return {
    id: String(row.id),
    channel: String(row.channel) as ImChannelKind,
    externalUserId: String(row.external_user_id),
    externalChatId: row.external_chat_id ? String(row.external_chat_id) : null,
    principalId: String(row.principal_id),
    displayName: String(row.display_name),
    enabled: Boolean(row.enabled),
    createdByPrincipalId: row.created_by_principal_id
      ? String(row.created_by_principal_id)
      : null,
    createdAt: String(row.created_at),
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
  };
}

/**
 * Binds an external IM identity (e.g. Feishu open_id + optional chat_id) to a scoped Hub Principal.
 * Red Line #3: Only Hub Global Admin may bind IM allowlist identities.
 */
export function bindImAccount(
  db: TekonDatabase,
  input: {
    channel: ImChannelKind;
    externalUserId: string;
    externalChatId?: string | null;
    principalId: string;
    displayName?: string;
    actor: HubPrincipal;
  },
): ImBindingRecord {
  if (!isHubGlobalAdmin(input.actor)) {
    throw new Error('HUB_OWNER_REQUIRED: 绑定 IM 身份白名单需要本机 Hub Owner 管理员权限。');
  }
  if (!VALID_CHANNELS.has(input.channel)) {
    throw new Error(`IM_CHANNEL_INVALID: 不支持的 IM 渠道 '${input.channel}'。`);
  }
  const externalUserId = input.externalUserId.trim();
  if (!externalUserId || externalUserId.length > 128) {
    throw new Error('IM_USER_ID_INVALID: externalUserId 不能为空且不超过 128 字符。');
  }
  const externalChatId = input.externalChatId?.trim() || null;
  const principalId = input.principalId.trim();

  // Verify target principal exists and is NOT owner-session (IM bindings must always map to scoped tokens!)
  const prnRow = db
    .prepare('select id, kind, revoked_at, expires_at from hub_principals where id = ?')
    .get(principalId) as
    | { id: string; kind: string; revoked_at: string | null; expires_at: string }
    | undefined;
  if (!prnRow || prnRow.revoked_at || Date.now() >= Date.parse(prnRow.expires_at)) {
    throw new Error(`PRINCIPAL_NOT_FOUND: 目标令牌 '${principalId}' 不存在或已失效。`);
  }
  if (prnRow.kind === 'owner-session' || prnRow.kind === 'owner-local') {
    throw new Error(
      'IM_OWNER_BINDING_FORBIDDEN: 禁止将 IM 身份直接绑定到 Owner 会话，请先签发受限作用域令牌。',
    );
  }

  const id = `imb_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
  const now = new Date().toISOString();
  const displayName = input.displayName?.trim().slice(0, 80) || `${input.channel}:${externalUserId.slice(0, 16)}`;

  db.prepare(
    `insert into hub_im_bindings
     (id, channel, external_user_id, external_chat_id, principal_id, display_name, enabled, created_by_principal_id, created_at, revoked_at)
     values (?, ?, ?, ?, ?, ?, 1, ?, ?, null)`,
  ).run(id, input.channel, externalUserId, externalChatId, principalId, displayName, input.actor.id, now);

  appendHubAuditEvent(db, {
    type: 'hub.im.bound',
    principalId: input.actor.id,
    principalKind: input.actor.kind,
    surface: input.channel === 'lark' ? 'im_lark' : 'im_generic',
    payload: {
      bindingId: id,
      channel: input.channel,
      externalUserId,
      externalChatId,
      targetPrincipalId: principalId,
    },
  });

  return mapBindingRow(
    db.prepare('select * from hub_im_bindings where id = ?').get(id) as Record<string, unknown>,
  );
}

export function listImBindings(
  db: TekonDatabase,
  options: { channel?: ImChannelKind; includeRevoked?: boolean; actor?: HubPrincipal } = {},
): ImBindingRecord[] {
  // MF-B9: Enforce Hub Global Admin when actor is supplied
  if (options.actor && !isHubGlobalAdmin(options.actor)) {
    throw new Error('HUB_OWNER_REQUIRED: 查看全局 IM 身份白名单需要本机 Hub Owner 管理员权限。');
  }
  const rows = (
    options.channel
      ? db
          .prepare('select * from hub_im_bindings where channel = ? order by created_at desc')
          .all(options.channel)
      : db.prepare('select * from hub_im_bindings order by created_at desc').all()
  ) as Array<Record<string, unknown>>;
  const mapped = rows.map(mapBindingRow);
  return options.includeRevoked ? mapped : mapped.filter((b) => b.enabled && !b.revokedAt);
}

export function unbindImAccount(
  db: TekonDatabase,
  bindingId: string,
  actor: HubPrincipal,
): ImBindingRecord {
  // MF-B9: Enforce Hub Global Admin consistently in both Core and HTTP!
  if (!isHubGlobalAdmin(actor)) {
    throw new Error('HUB_OWNER_REQUIRED: 解除 IM 身份白名单需要本机 Hub Owner 管理员权限。');
  }
  const row = db
    .prepare('select * from hub_im_bindings where id = ?')
    .get(bindingId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error(`IM_BINDING_NOT_FOUND: 未找到 IM 绑定 ${bindingId}`);
  }
  const now = new Date().toISOString();
  db.prepare('update hub_im_bindings set enabled = 0, revoked_at = ? where id = ?').run(
    now,
    bindingId,
  );
  const rec = mapBindingRow(row);
  appendHubAuditEvent(db, {
    type: 'hub.im.unbound',
    principalId: actor.id,
    principalKind: actor.kind,
    surface: rec.channel === 'lark' ? 'im_lark' : 'im_generic',
    payload: { bindingId, channel: rec.channel, externalUserId: rec.externalUserId },
  });
  return { ...rec, enabled: false, revokedAt: now };
}

/**
 * Resolves an incoming IM sender (and optional chat) against the strict allowlist.
 * MF-B10: Group chats (`chatType === 'group'`) MUST match an explicit `externalChatId` binding!
 * Returns null if unbound, disabled, chat-mismatched, or the linked principal is revoked/expired.
 */
export function resolveBoundImPrincipal(
  db: TekonDatabase,
  input: {
    channel: ImChannelKind;
    externalUserId: string;
    externalChatId?: string | null;
    chatType?: 'p2p' | 'group' | 'unknown';
    /** For card callbacks lacking chat_type (MF-B10 #7): verify persisted card route `(projectId, runId, chatId)`. */
    cardRoute?: { projectId?: string; runId?: string };
  },
): { binding: ImBindingRecord; principal: HubPrincipal } | null {
  const rows = db
    .prepare(
      `select * from hub_im_bindings
       where channel = ? and external_user_id = ? and enabled = 1 and revoked_at is null
       order by created_at desc`,
    )
    .all(input.channel, input.externalUserId.trim()) as Array<Record<string, unknown>>;

  const isGroup = input.chatType === 'group';
  const isUnknownChat = input.chatType === 'unknown';

  for (const row of rows) {
    const binding = mapBindingRow(row);
    // MF-B10 (#7): Group chats REQUIRE explicit externalChatId authorization; unknown chat_type
    // (e.g. Feishu card.action.trigger) REQUIRES explicit externalChatId OR a verified persisted card route!
    if (isGroup) {
      if (!binding.externalChatId || binding.externalChatId !== (input.externalChatId ?? null)) {
        continue;
      }
    } else if (isUnknownChat) {
      const explicitChatOk =
        Boolean(binding.externalChatId) && binding.externalChatId === (input.externalChatId ?? null);
      let verifiedRouteOk = false;
      if (
        !explicitChatOk &&
        !binding.externalChatId &&
        input.externalChatId &&
        input.cardRoute?.projectId &&
        input.cardRoute?.runId
      ) {
        const routeRow = db
          .prepare(
            `select 1 from hub_im_task_routes
             where project_id = ? and run_id = ? and channel = ? and chat_id = ? and binding_id = ?
             limit 1`,
          )
          .get(
            input.cardRoute.projectId,
            input.cardRoute.runId,
            input.channel,
            input.externalChatId,
            binding.id,
          );
        verifiedRouteOk = Boolean(routeRow);
      }
      if (!explicitChatOk && !verifiedRouteOk) {
        continue;
      }
    } else if (binding.externalChatId && binding.externalChatId !== (input.externalChatId ?? null)) {
      continue;
    }
    if (!isPrincipalActive(db, binding.principalId)) {
      continue;
    }
    const prnRow = db
      .prepare('select * from hub_principals where id = ?')
      .get(binding.principalId) as Record<string, unknown> | undefined;
    if (!prnRow) continue;
    const principal: HubPrincipal = {
      id: String(prnRow.id),
      kind: String(prnRow.kind) as HubPrincipal['kind'],
      label: String(prnRow.label),
      scopes: JSON.parse(String(prnRow.scopes_json ?? '[]')) as PrincipalScope[],
      projectIds: JSON.parse(String(prnRow.project_ids_json ?? '[]')) as string[],
      expiresAt: String(prnRow.expires_at),
      revokedAt: prnRow.revoked_at ? String(prnRow.revoked_at) : null,
      lastUsedAt: prnRow.last_used_at ? String(prnRow.last_used_at) : null,
      createdByPrincipalId: prnRow.created_by_principal_id
        ? String(prnRow.created_by_principal_id)
        : null,
      createdAt: String(prnRow.created_at),
    };
    return { binding, principal };
  }
  return null;
}

/**
 * MF-B14: Persists the association between a task (projectId, runId) and an IM chat/binding
 * so blueprint-ready and task-completion updates can be pushed back after re-verifying auth.
 */
export function upsertImTaskRoute(
  db: TekonDatabase,
  input: {
    projectId: string;
    runId: string;
    channel: ImChannelKind;
    chatId: string;
    bindingId: string;
    lastMessageId?: string | null;
  },
): void {
  const now = new Date().toISOString();
  db.prepare(
    `insert into hub_im_task_routes
     (project_id, run_id, channel, chat_id, binding_id, last_message_id, updated_at)
     values (?, ?, ?, ?, ?, ?, ?)
     on conflict(project_id, run_id, channel, chat_id) do update set
       binding_id = excluded.binding_id,
       last_message_id = coalesce(excluded.last_message_id, hub_im_task_routes.last_message_id),
       updated_at = excluded.updated_at`,
  ).run(
    input.projectId,
    input.runId,
    input.channel,
    input.chatId,
    input.bindingId,
    input.lastMessageId ?? null,
    now,
  );
}

export function listImTaskRoutes(
  db: TekonDatabase,
  projectId: string,
  runId: string,
): ImTaskRouteRecord[] {
  const rows = db
    .prepare(
      `select * from hub_im_task_routes
       where project_id = ? and run_id = ?
       order by updated_at desc`,
    )
    .all(projectId, runId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    projectId: String(r.project_id),
    runId: String(r.run_id),
    channel: String(r.channel) as ImChannelKind,
    chatId: String(r.chat_id),
    bindingId: String(r.binding_id),
    lastMessageId: r.last_message_id ? String(r.last_message_id) : null,
    updatedAt: String(r.updated_at),
  }));
}
