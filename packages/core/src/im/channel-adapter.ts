import type { TekonDatabase } from '../db/connection.js';
import { appendHubAuditEvent } from '../hub/hub-db.js';
import { evaluateRiskGate } from '../hub/risk-policy.js';
import { hasScope, type HubPrincipal } from '../hub/principal-store.js';
import { redactSecrets } from '../security/secrets.js';
import {
  resolveBoundImPrincipal,
  upsertImTaskRoute,
  type ImBindingRecord,
  type ImChannelKind,
} from './im-bindings.js';

export interface ImStatusCardPayload {
  projectId: string;
  projectName: string;
  runId: string;
  /** Safe status title (NEVER raw user prompt — MF-B5!) */
  title: string;
  status: string;
  pauseReason?: string | null;
  currentNodeName?: string | null;
  /** Explicit allow-listed status summary (NEVER raw prompt fallback — MF-B5!) */
  summaryMarkdown: string;
  webDeepLink: string;
  decisionVersion?: number;
  allowApproveCheckpoint?: boolean;
  allowConfirmBlueprint?: boolean;
  allowPause?: boolean;
  allowResume?: boolean;
  requiresStrongWebAction?: boolean;
}

export interface ImIncomingMessage {
  channel: ImChannelKind;
  eventId: string;
  messageId: string;
  chatId: string;
  chatType?: 'p2p' | 'group' | 'unknown';
  senderType?: string;
  messageType?: string;
  mentionedBot?: boolean;
  senderUserId: string;
  text: string;
  timestamp: string;
}

export interface ImCardActionEvent {
  channel: ImChannelKind;
  eventId: string;
  messageId: string;
  chatId: string;
  chatType?: 'p2p' | 'group' | 'unknown';
  operatorUserId: string;
  action: string;
  runId?: string;
  projectId?: string;
  decisionVersion?: number;
  note?: string;
  updateToken?: string;
}

export interface ImCommandResponse {
  ok: boolean;
  text: string;
  card?: ImStatusCardPayload;
  deniedCode?: string;
}

export interface ImChannelAdapter {
  readonly channel: ImChannelKind;
  readonly isOutboundOnly: true;
  status(): { running: boolean; connected: boolean; lastError: string | null };
  start(handlers: {
    onMessage: (msg: ImIncomingMessage) => Promise<ImCommandResponse | void>;
    onCardAction: (evt: ImCardActionEvent) => Promise<ImCommandResponse | void>;
  }): Promise<void>;
  stop(): Promise<void>;
  sendText(chatId: string, text: string, replyToMessageId?: string): Promise<{ messageId?: string }>;
  sendStatusCard(chatId: string, card: ImStatusCardPayload, replyToMessageId?: string): Promise<{ messageId?: string }>;
  updateStatusCard?(updateToken: string, card: ImStatusCardPayload): Promise<void>;
}

export type ParsedImCommand =
  | { kind: 'help' }
  | { kind: 'unknown_slash'; raw: string }
  | { kind: 'list' }
  | { kind: 'status'; runId?: string; projectId?: string }
  | { kind: 'run'; explicit: true; prompt: string; templateId?: string; projectId?: string }
  | { kind: 'message'; text: string }
  | { kind: 'answer'; runId: string; questionId?: string; answerText: string; projectId?: string }
  | { kind: 'pause'; runId: string; projectId?: string }
  | { kind: 'resume'; runId: string; projectId?: string }
  | { kind: 'approve'; runId: string; decisionVersion?: number; projectId?: string }
  | { kind: 'confirm_blueprint'; runId: string; decisionVersion?: number; projectId?: string }
  | { kind: 'steer'; runId: string; note: string; projectId?: string }
  | { kind: 'high_risk_attempt'; action: string; runId?: string };

const HIGH_RISK_KEYWORDS =
  /^(?:\/?)(create-pr|createpr|push|merge|deploy|escape|danger|delete-project|add-project|approve-worker|cross-boundary|budget-override)\b/iu;

export function parseImCommandText(rawText: string): ParsedImCommand {
  const cleaned = rawText
    .replace(/<at[^>]*>[^<]*<\/at>/gu, ' ')
    .replace(/^@\S+\s*/u, '')
    .trim();

  if (!cleaned || /^\/?(help|帮助|\?)$/iu.test(cleaned)) {
    return { kind: 'help' };
  }
  const highRiskMatch = HIGH_RISK_KEYWORDS.exec(cleaned);
  if (highRiskMatch) {
    const rest = cleaned.slice(highRiskMatch[0].length).trim();
    const runId = rest.split(/\s+/u)[0] || undefined;
    return {
      kind: 'high_risk_attempt',
      action: normalizeHighRiskAction(highRiskMatch[1]!),
      runId,
    };
  }
  if (/^\/(list|tasks|任务列表)$/iu.test(cleaned)) {
    return { kind: 'list' };
  }
  const answerM = /^\/answer\s+(\S+)\s+(.+)$/isu.exec(cleaned);
  if (answerM) {
    const runId = answerM[1]!;
    const rest = answerM[2]!.trim();
    const questionM = /^(q_[A-Za-z0-9_-]+)\s+([\s\S]+)$/u.exec(rest);
    return questionM
      ? { kind: 'answer', runId, questionId: questionM[1]!, answerText: questionM[2]!.trim() }
      : { kind: 'answer', runId, answerText: rest };
  }
  const statusM = /^\/(?:status|状态)(?:\s+(\S+))?$/iu.exec(cleaned);
  if (statusM) {
    return { kind: 'status', runId: statusM[1] };
  }
  const pauseM = /^\/(?:pause|暂停)\s+(\S+)$/iu.exec(cleaned);
  if (pauseM) {
    return { kind: 'pause', runId: pauseM[1]! };
  }
  const resumeM = /^\/(?:resume|恢复|继续)\s+(\S+)$/iu.exec(cleaned);
  if (resumeM) {
    return { kind: 'resume', runId: resumeM[1]! };
  }
  const bpM = /^\/(?:approve-plan|confirm-plan|确认计划)\s+(\S+)(?:\s+v(\d+))?$/iu.exec(cleaned);
  if (bpM) {
    return {
      kind: 'confirm_blueprint',
      runId: bpM[1]!,
      decisionVersion: bpM[2] ? Number(bpM[2]) : undefined,
    };
  }
  const approveM = /^\/(?:approve|批准|确认)\s+(\S+)(?:\s+v(\d+))?$/iu.exec(cleaned);
  if (approveM) {
    return {
      kind: 'approve',
      runId: approveM[1]!,
      decisionVersion: approveM[2] ? Number(approveM[2]) : undefined,
    };
  }
  const steerM = /^\/(?:steer|补充|指令)\s+(\S+)\s+(.+)$/isu.exec(cleaned);
  if (steerM) {
    return { kind: 'steer', runId: steerM[1]!, note: steerM[2]!.trim() };
  }
  const runM =
    /^\/(?:run|start|执行|发起)(?:\s+--project\s+(\S+))?(?:\s+--template\s+(\S+))?\s+(.+)$/isu.exec(
      cleaned,
    );
  if (runM) {
    return { kind: 'run', explicit: true, projectId: runM[1], templateId: runM[2], prompt: runM[3]!.trim() };
  }
  // MF-B10: Reject unrecognized /slash commands instead of falling back to startTask!
  if (cleaned.startsWith('/')) {
    return { kind: 'unknown_slash', raw: cleaned.split(/\s+/u)[0] ?? cleaned };
  }
  return { kind: 'message', text: cleaned };
}

function normalizeHighRiskAction(keyword: string): string {
  const k = keyword.toLowerCase();
  if (k === 'create-pr' || k === 'createpr') return 'delivery.createPr';
  if (k === 'push') return 'delivery.push';
  if (k === 'merge') return 'delivery.merge';
  if (k === 'escape') return 'escape.open';
  if (k === 'danger') return 'danger_full_access';
  if (k === 'delete-project') return 'hub.removeProject';
  if (k === 'add-project') return 'hub.addProject';
  if (k === 'approve-worker' || k === 'cross-boundary') return 'worker.approveCrossBoundary';
  if (k === 'budget-override') return 'task.updateBudget';
  return `delivery.${k}`;
}

export interface ImCommandExecutor {
  listTasks(
    principal: HubPrincipal,
  ): Promise<Array<{ runId: string; status: string; projectId: string; projectName: string; currentNodeName?: string | null }>>;
  getStatusCard(
    principal: HubPrincipal,
    runId?: string,
    projectId?: string,
  ): Promise<ImStatusCardPayload | null>;
  startTask(
    principal: HubPrincipal,
    input: { prompt: string; templateId?: string; projectId?: string; binding: ImBindingRecord },
  ): Promise<ImStatusCardPayload>;
  pauseTask(
    principal: HubPrincipal,
    runId: string,
    binding: ImBindingRecord,
    projectId?: string,
  ): Promise<ImStatusCardPayload>;
  resumeTask(
    principal: HubPrincipal,
    runId: string,
    binding: ImBindingRecord,
    projectId?: string,
  ): Promise<ImStatusCardPayload>;
  approveCheckpoint(
    principal: HubPrincipal,
    runId: string,
    decisionVersion: number,
    binding: ImBindingRecord,
    projectId?: string,
  ): Promise<ImStatusCardPayload>;
  steerTask(
    principal: HubPrincipal,
    runId: string,
    note: string,
    binding: ImBindingRecord,
    projectId?: string,
  ): Promise<ImStatusCardPayload>;
  answerQuestion?(
    principal: HubPrincipal,
    input: {
      runId: string;
      questionId?: string;
      answerText: string;
      binding: ImBindingRecord;
      projectId?: string;
      channel: ImChannelKind;
      chatId: string;
    },
  ): Promise<ImCommandResponse>;
  sendSessionMessage?(
    principal: HubPrincipal,
    input: {
      channel: ImChannelKind;
      chatId: string;
      text: string;
      binding: ImBindingRecord;
      projectId?: string;
      runId?: string;
      replyToQuestionId?: string;
      mode?: 'auto' | 'new_task' | 'follow_up';
      templateId?: string;
    },
  ): Promise<ImCommandResponse>;
  buildWebDeepLink(runId?: string, projectId?: string, view?: 'console' | 'nodes' | 'delivery'): string;
}

/**
 * MF-B11: Persistent SQLite deduplication claim using `hub_im_dedup` primary key constraint.
 * Returns `true` if this key was ALREADY processed (duplicate); `false` if freshly claimed.
 */
function claimPersistentDedupKey(
  db: TekonDatabase,
  channel: ImChannelKind,
  dedupKey: string,
): boolean {
  const nowIso = new Date().toISOString();
  const info = db
    .prepare('insert or ignore into hub_im_dedup (dedup_key, channel, created_at) values (?, ?, ?)')
    .run(dedupKey, channel, nowIso);
  if (info.changes === 0) {
    return true;
  }
  // Best-effort retention pruning (> 7 days)
  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('delete from hub_im_dedup where created_at < ?').run(cutoff);
  return false;
}

/**
 * Unified IM command & card-action router enforcing:
 * - Red Line #3: strict allowlist principal resolution (unbound senders hard-rejected & audited)
 * - MF-B10: group chat requires explicit chatId binding AND bot mention; unknown /slash commands rejected
 * - MF-B11: persistent SQLite dedup keyed by `channel:msg:<messageId>` / `channel:card:<eventId>`
 * - MF-B12: card actions pass explicit `(projectId, runId)`; approvals strictly require `decisionVersion`
 * - MF-B14: supports `blueprint_review` approval and persists `hub_im_task_routes`
 * - Red Line #5: high-risk actions hard-denied in IM with Web/PWA deep-link
 * - Red Line #7 / MF-B17: EVERY IM mutation recorded in `hub_audit_events` with surface & binding attribution
 */
export function createImCommandRouter(options: {
  hubDb: TekonDatabase;
  executor: ImCommandExecutor;
}) {
  const resolveOrDeny = (
    channel: ImChannelKind,
    userId: string,
    chatId: string,
    chatType?: 'p2p' | 'group' | 'unknown',
    cardRoute?: { projectId?: string; runId?: string },
  ):
    | { ok: true; binding: ImBindingRecord; principal: HubPrincipal }
    | { ok: false; response: ImCommandResponse } => {
    const resolved = resolveBoundImPrincipal(options.hubDb, {
      channel,
      externalUserId: userId,
      externalChatId: chatId,
      chatType,
      cardRoute,
    });
    if (!resolved) {
      appendHubAuditEvent(options.hubDb, {
        type: 'hub.im.unauthorized',
        surface: channel === 'lark' ? 'im_lark' : 'im_generic',
        payload: { channel, externalUserId: userId, externalChatId: chatId, chatType: chatType ?? 'p2p' },
      });
      return {
        ok: false,
        response: {
          ok: false,
          deniedCode: 'IM_PRINCIPAL_NOT_BOUND',
          text: '⛔ 未授权的 IM 身份或群聊。请先在本机通过 `tekon im bind` 或 Web「设置 → 远程与 IM」完成白名单绑定。',
        },
      };
    }
    return { ok: true, ...resolved };
  };

  const resolveRouteProjectId = (
    channel: ImChannelKind,
    chatId: string,
    bindingId: string,
    runId: string,
    projectId?: string,
  ): string | undefined => {
    if (projectId) return projectId;
    const rows = options.hubDb
      .prepare(
        `select distinct project_id from hub_im_task_routes
         where channel = ? and chat_id = ? and binding_id = ? and run_id = ?`,
      )
      .all(channel, chatId, bindingId, runId) as Array<{ project_id: string }>;
    return rows.length === 1 ? rows[0]!.project_id : undefined;
  };

  const resolveChatProjectId = (
    channel: ImChannelKind,
    chatId: string,
    bindingId: string,
  ): string | undefined => {
    const rows = options.hubDb
      .prepare('select distinct project_id from hub_im_task_routes where channel = ? and chat_id = ? and binding_id = ?')
      .all(channel, chatId, bindingId) as Array<{ project_id: string }>;
    return rows.length === 1 ? rows[0]!.project_id : undefined;
  };

  const riskTargetView = (action: string): 'console' | 'nodes' | 'delivery' => {
    if (action.startsWith('worker.')) return 'nodes';
    if (action.startsWith('delivery.')) return 'delivery';
    return 'console';
  };

  const denyBlueprintConfirmation = (
    principal: HubPrincipal,
    binding: ImBindingRecord,
    channel: ImChannelKind,
    chatId: string,
    runId: string,
    projectId?: string,
  ): ImCommandResponse => {
    const targetProjectId = resolveRouteProjectId(channel, chatId, binding.id, runId, projectId);
    const actionSurface = channel === 'lark' ? 'im_lark' : 'im_generic';
    appendHubAuditEvent(options.hubDb, {
      type: 'hub.im.high_risk_denied',
      principalId: principal.id,
      principalKind: principal.kind,
      projectId: targetProjectId ?? null,
      surface: actionSurface,
      payload: {
        bindingId: binding.id,
        action: 'task.confirmBlueprint',
        runId,
        reason: 'blueprint_confirmation_web_required',
      },
    });
    return {
      ok: false,
      deniedCode: 'IM_HIGH_RISK_FORBIDDEN',
      text: `⛔ 蓝图只能在 Web / PWA 中人工确认。\n请打开主控台：${options.executor.buildWebDeepLink(runId, targetProjectId, 'console')}`,
    };
  };

  return {
    async handleMessage(msg: ImIncomingMessage): Promise<ImCommandResponse> {
      // MF-B10: Ignore bot/app senders & non-text message types silently
      if (msg.senderType && msg.senderType !== 'user') {
        return { ok: true, text: '' };
      }
      if (msg.messageType && msg.messageType !== 'text') {
        return { ok: true, text: '' };
      }
      // MF-B10 & R3-06: Group chats require explicit bot mention; unknown/missing chatType fails closed unless explicitly p2p!
      const effectiveChatType = msg.chatType ?? 'unknown';
      if (effectiveChatType === 'group' && !msg.mentionedBot) {
        return { ok: true, text: '' };
      }
      if (effectiveChatType === 'unknown') {
        appendHubAuditEvent(options.hubDb, {
          type: 'hub.im.unauthorized',
          surface: msg.channel === 'lark' ? 'im_lark' : 'im_generic',
          payload: {
            channel: msg.channel,
            externalUserId: msg.senderUserId,
            externalChatId: msg.chatId,
            chatType: 'unknown',
            reason: 'chat_type_unknown',
          },
        });
        return {
          ok: false,
          deniedCode: 'IM_CHAT_TYPE_UNKNOWN',
          text: '⛔ 无法确认当前消息的聊天类型（缺少 chat_type），已安全拒绝。',
        };
      }

      // MF-B11: Message idempotency key MUST be `channel:msg:<messageId>` (per lark-cli contract!)
      const msgKey = msg.messageId?.trim() || msg.eventId?.trim();
      if (!msgKey) {
        return { ok: false, deniedCode: 'IM_EVENT_KEY_MISSING', text: '' };
      }
      if (claimPersistentDedupKey(options.hubDb, msg.channel, `${msg.channel}:msg:${msgKey}`)) {
        return { ok: true, text: '' };
      }

      const auth = resolveOrDeny(msg.channel, msg.senderUserId, msg.chatId, effectiveChatType);
      if (!auth.ok) return auth.response;

      const surface = msg.channel === 'lark' ? ('im_lark' as const) : ('im_generic' as const);
      const cmd = parseImCommandText(msg.text);

      if (cmd.kind === 'unknown_slash') {
        return {
          ok: false,
          deniedCode: 'IM_UNKNOWN_COMMAND',
          text: '未知指令 ' + cmd.raw + '，请发送 /help 查看支持的指令列表。',
        };
      }

      if (cmd.kind === 'help') {
        return {
          ok: true,
          text: [
            '**Tekon IM 随身指令**',
            '- `/list` — 查看当前活动与最近任务',
            '- `/status [runId]` — 查看任务详情卡片',
            '- `/answer <runId> [问题ID] <答复>` — 答复主控提问',
            '- `/run [--project <id>] [--template <id>] <需求描述>` — 发起新任务',
            '- `/pause <runId>` · `/resume <runId>` — 暂停/恢复任务',
            '- `/approve <runId> v<版本号>` — 批准常规确认点（需带版本号防误批）',
            '- 蓝图必须在 Web / PWA 主控台中人工确认，IM 不提供确认入口',
            '- `/steer <runId> <补充约束>` — 在下一节点边界注入约束',
            '- 提示：push / 创建 PR / 合入等高危动作禁止在 IM 批准，需跳转强认证 Web/PWA 完成。',
          ].join('\n'),
        };
      }

      if (cmd.kind === 'high_risk_attempt') {
        const targetProjectId = cmd.runId
          ? resolveRouteProjectId(msg.channel, msg.chatId, auth.binding.id, cmd.runId)
          : resolveChatProjectId(msg.channel, msg.chatId, auth.binding.id);
        const targetView = riskTargetView(cmd.action);
        const decision = evaluateRiskGate({
          action: cmd.action,
          surface,
          principal: auth.principal,
        });
        appendHubAuditEvent(options.hubDb, {
          type: 'hub.im.high_risk_denied',
          principalId: auth.principal.id,
          principalKind: auth.principal.kind,
          surface,
          payload: {
            bindingId: auth.binding.id,
            action: cmd.action,
            runId: cmd.runId ?? null,
            targetView,
          },
        });
        return {
          ok: false,
          deniedCode: decision.code ?? 'IM_HIGH_RISK_FORBIDDEN',
          text: `⛔ ${decision.message}\n请在已强认证的 Web / PWA 控制面操作：${options.executor.buildWebDeepLink(cmd.runId, targetProjectId, targetView)}`,
        };
      }

      if (cmd.kind === 'confirm_blueprint') {
        return denyBlueprintConfirmation(auth.principal, auth.binding, msg.channel, msg.chatId, cmd.runId, cmd.projectId);
      }

      try {
        if (cmd.kind === 'list') {
          if (!hasScope(auth.principal, 'read')) {
            return { ok: false, deniedCode: 'SCOPE_DENIED', text: '⛔ 绑定令牌缺少 read 权限。' };
          }
          const items = await options.executor.listTasks(auth.principal);
          if (items.length === 0) {
            return { ok: true, text: '当前没有任务记录。发送 `/run <需求>` 即可发起新任务。' };
          }
          // MF-B5: List only safe structured identifiers & status (no raw prompt excerpts!)
          const lines = items
            .slice(0, 10)
            .map(
              (t) =>
                '- ' + t.runId + ' [' + t.status + '] · ' + t.projectName + (t.currentNodeName ? ' (' + t.currentNodeName + ')' : ''),
            );
          return { ok: true, text: `**近期任务 (${items.length})**\n${lines.join('\n')}` };
        }

        if (cmd.kind === 'status') {
          if (!hasScope(auth.principal, 'read')) {
            return { ok: false, deniedCode: 'SCOPE_DENIED', text: '⛔ 绑定令牌缺少 read 权限。' };
          }
          if (!cmd.runId && options.executor.sendSessionMessage) {
            return await options.executor.sendSessionMessage(auth.principal, {
              channel: msg.channel,
              chatId: msg.chatId,
              text: '状态',
              binding: auth.binding,
              projectId: cmd.projectId,
            });
          }
          const card = await options.executor.getStatusCard(auth.principal, cmd.runId, cmd.projectId);
          if (!card) {
            return { ok: false, text: '未找到指定任务。' };
          }
          if (hasScope(auth.principal, 'operate')) upsertImTaskRoute(options.hubDb, {
            projectId: card.projectId,
            runId: card.runId,
            channel: msg.channel,
            chatId: msg.chatId,
            bindingId: auth.binding.id,
          });
          return { ok: true, text: `任务 ${card.runId} 状态：${card.status}`, card };
        }

        if (cmd.kind === 'run' || cmd.kind === 'message') {
          const explicit = cmd.kind === 'run';
          const prompt = explicit ? cmd.prompt : cmd.text;
          const projectId = explicit ? cmd.projectId : undefined;
          const templateId = explicit ? cmd.templateId : undefined;
          if ((explicit || !options.executor.sendSessionMessage) && !hasScope(auth.principal, 'operate')) {
            return { ok: false, deniedCode: 'SCOPE_DENIED', text: '⛔ 绑定令牌缺少 operate 权限，无法发起任务。' };
          }
          if (options.executor.sendSessionMessage) {
            return await options.executor.sendSessionMessage(auth.principal, {
              channel: msg.channel,
              chatId: msg.chatId,
              text: prompt,
              binding: auth.binding,
              projectId,
              mode: explicit ? 'new_task' : 'auto',
              templateId,
            });
          }
          const card = await options.executor.startTask(auth.principal, {
            prompt,
            templateId,
            projectId,
            binding: auth.binding,
          });
          upsertImTaskRoute(options.hubDb, {
            projectId: card.projectId,
            runId: card.runId,
            channel: msg.channel,
            chatId: msg.chatId,
            bindingId: auth.binding.id,
          });
          appendHubAuditEvent(options.hubDb, {
            type: 'hub.im.task_started',
            principalId: auth.principal.id,
            principalKind: auth.principal.kind,
            projectId: card.projectId,
            surface,
            payload: { bindingId: auth.binding.id, runId: card.runId, chatId: msg.chatId },
          });
          return { ok: true, text: `已受理任务 ${card.runId}`, card };
        }

        if (cmd.kind === 'answer') {
          if (!hasScope(auth.principal, 'operate')) {
            return { ok: false, deniedCode: 'SCOPE_DENIED', text: '⛔ 绑定令牌缺少 operate 权限，无法答复问题。' };
          }
          if (options.executor.answerQuestion) {
            return await options.executor.answerQuestion(auth.principal, {
              runId: cmd.runId,
              questionId: cmd.questionId,
              answerText: cmd.answerText,
              binding: auth.binding,
              projectId: cmd.projectId,
              channel: msg.channel,
              chatId: msg.chatId,
            });
          }
          if (options.executor.sendSessionMessage) {
            return await options.executor.sendSessionMessage(auth.principal, {
              channel: msg.channel,
              chatId: msg.chatId,
              text: '答复：' + cmd.answerText,
              binding: auth.binding,
              projectId: cmd.projectId,
              runId: cmd.runId,
              replyToQuestionId: cmd.questionId,
            });
          }
          return { ok: false, deniedCode: 'IM_SESSION_UNAVAILABLE', text: '当前 IM 执行器不支持答复主控提问。' };
        }

        if (cmd.kind === 'pause') {
          if (!hasScope(auth.principal, 'operate')) {
            return { ok: false, deniedCode: 'SCOPE_DENIED', text: '⛔ 绑定令牌缺少 operate 权限。' };
          }
          const card = await options.executor.pauseTask(auth.principal, cmd.runId, auth.binding, cmd.projectId);
          appendHubAuditEvent(options.hubDb, {
            type: 'hub.im.task_paused',
            principalId: auth.principal.id,
            principalKind: auth.principal.kind,
            projectId: card.projectId,
            surface,
            payload: { bindingId: auth.binding.id, runId: card.runId, chatId: msg.chatId },
          });
          return { ok: true, text: `已记录暂停请求：${card.runId}`, card };
        }

        if (cmd.kind === 'resume') {
          if (!hasScope(auth.principal, 'operate')) {
            return { ok: false, deniedCode: 'SCOPE_DENIED', text: '⛔ 绑定令牌缺少 operate 权限。' };
          }
          const card = await options.executor.resumeTask(auth.principal, cmd.runId, auth.binding, cmd.projectId);
          appendHubAuditEvent(options.hubDb, {
            type: 'hub.im.task_resumed',
            principalId: auth.principal.id,
            principalKind: auth.principal.kind,
            projectId: card.projectId,
            surface,
            payload: { bindingId: auth.binding.id, runId: card.runId, chatId: msg.chatId },
          });
          return { ok: true, text: `已恢复任务：${card.runId}`, card };
        }

        if (cmd.kind === 'approve') {
          if (!hasScope(auth.principal, 'approve')) {
            return { ok: false, deniedCode: 'SCOPE_DENIED', text: '⛔ 绑定令牌缺少 approve 权限。' };
          }
          // MF-B12: Require explicit decisionVersion on text /approve to prevent stale delayed approval!
          if (cmd.decisionVersion === undefined || !Number.isInteger(cmd.decisionVersion)) {
            return {
              ok: false,
              deniedCode: 'DECISION_VERSION_REQUIRED',
              text: '⛔ 文本审批必须携带决策版本号以防止延迟误批，例如：/approve ' + cmd.runId + ' v1（或直接点击最新状态卡片上的批准按钮）。',
            };
          }
          const card = await options.executor.approveCheckpoint(
            auth.principal,
            cmd.runId,
            cmd.decisionVersion,
            auth.binding,
            cmd.projectId,
          );
          appendHubAuditEvent(options.hubDb, {
            type: 'hub.im.checkpoint_approved',
            principalId: auth.principal.id,
            principalKind: auth.principal.kind,
            projectId: card.projectId,
            surface,
            payload: {
              bindingId: auth.binding.id,
              runId: card.runId,
              decisionVersion: cmd.decisionVersion,
            },
          });
          return { ok: true, text: `已批准常规确认点：${card.runId}`, card };
        }

        if (cmd.kind === 'steer') {
          if (!hasScope(auth.principal, 'operate')) {
            return { ok: false, deniedCode: 'SCOPE_DENIED', text: '⛔ 绑定令牌缺少 operate 权限。' };
          }
          const card = await options.executor.steerTask(
            auth.principal,
            cmd.runId,
            cmd.note,
            auth.binding,
            cmd.projectId,
          );
          appendHubAuditEvent(options.hubDb, {
            type: 'hub.im.steer_injected',
            principalId: auth.principal.id,
            principalKind: auth.principal.kind,
            projectId: card.projectId,
            surface,
            payload: { bindingId: auth.binding.id, runId: card.runId },
          });
          return { ok: true, text: `已在下一节点边界注入约束：${card.runId}`, card };
        }

        return { ok: false, text: '未知指令，请发送 `/help` 查看用法。' };
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const errorCode = typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
          ? err.code
          : /\bSCOPE_DENIED\b/u.test(detail) ? 'SCOPE_DENIED' : undefined;
        return { ok: false, deniedCode: errorCode, text: `操作失败：${redactSecrets(detail).content}` };
      }
    },

    async handleCardAction(evt: ImCardActionEvent): Promise<ImCommandResponse> {
      // MF-B11: Persistent card callback dedup requires stable eventId
      const stableCardKey = evt.eventId?.trim();
      if (!stableCardKey) {
        return { ok: false, deniedCode: 'IM_EVENT_KEY_MISSING', text: '缺少卡片回调事件 ID。' };
      }
      if (claimPersistentDedupKey(options.hubDb, evt.channel, `${evt.channel}:card:${stableCardKey}`)) {
        return { ok: true, text: '' };
      }

      const auth = resolveOrDeny(
        evt.channel,
        evt.operatorUserId,
        evt.chatId,
        evt.chatType ?? 'unknown',
        { projectId: evt.projectId, runId: evt.runId },
      );
      if (!auth.ok) return auth.response;

      const surface = evt.channel === 'lark' ? ('im_lark' as const) : ('im_generic' as const);
      if (evt.action === 'task.confirmBlueprint' && evt.runId) {
        return denyBlueprintConfirmation(
          auth.principal,
          auth.binding,
          evt.channel,
          evt.chatId,
          evt.runId,
          evt.projectId,
        );
      }
      const decision = evaluateRiskGate({
        action: evt.action,
        surface,
        principal: auth.principal,
      });
      if (!decision.allowed) {
        appendHubAuditEvent(options.hubDb, {
          type: 'hub.im.high_risk_denied',
          principalId: auth.principal.id,
          principalKind: auth.principal.kind,
          projectId: evt.projectId ?? null,
          surface,
          payload: {
            bindingId: auth.binding.id,
            action: evt.action,
            runId: evt.runId ?? null,
          },
        });
        return {
          ok: false,
          deniedCode: decision.code,
          text: `⛔ ${decision.message}\n强认证链接：${options.executor.buildWebDeepLink(evt.runId, evt.projectId, riskTargetView(evt.action))}`,
        };
      }

      // MF-B12: Card actions MUST carry explicit projectId & runId!
      if (!evt.runId || !evt.projectId) {
        return { ok: false, text: '卡片动作缺少明确的 projectId 或 runId。' };
      }
      try {
        if (evt.action === 'task.pause') {
          if (!hasScope(auth.principal, 'operate')) {
            return { ok: false, deniedCode: 'SCOPE_DENIED', text: '⛔ 缺少 operate 权限。' };
          }
          const card = await options.executor.pauseTask(auth.principal, evt.runId, auth.binding, evt.projectId);
          appendHubAuditEvent(options.hubDb, {
            type: 'hub.im.task_paused',
            principalId: auth.principal.id,
            principalKind: auth.principal.kind,
            projectId: card.projectId,
            surface,
            payload: { bindingId: auth.binding.id, runId: card.runId, source: 'card' },
          });
          return { ok: true, text: '已暂停', card };
        }
        if (evt.action === 'task.resume') {
          if (!hasScope(auth.principal, 'operate')) {
            return { ok: false, deniedCode: 'SCOPE_DENIED', text: '⛔ 缺少 operate 权限。' };
          }
          const card = await options.executor.resumeTask(auth.principal, evt.runId, auth.binding, evt.projectId);
          appendHubAuditEvent(options.hubDb, {
            type: 'hub.im.task_resumed',
            principalId: auth.principal.id,
            principalKind: auth.principal.kind,
            projectId: card.projectId,
            surface,
            payload: { bindingId: auth.binding.id, runId: card.runId, source: 'card' },
          });
          return { ok: true, text: '已恢复', card };
        }
        if (evt.action === 'task.approveCheckpoint') {
          if (!hasScope(auth.principal, 'approve')) {
            return { ok: false, deniedCode: 'SCOPE_DENIED', text: '⛔ 缺少 approve 权限。' };
          }
          if (evt.decisionVersion === undefined || !Number.isInteger(evt.decisionVersion)) {
            return { ok: false, deniedCode: 'DECISION_VERSION_REQUIRED', text: '⛔ 卡片审批缺少决策版本号。' };
          }
          const card = await options.executor.approveCheckpoint(
            auth.principal,
            evt.runId,
            evt.decisionVersion,
            auth.binding,
            evt.projectId,
          );
          appendHubAuditEvent(options.hubDb, {
            type: 'hub.im.checkpoint_approved',
            principalId: auth.principal.id,
            principalKind: auth.principal.kind,
            projectId: card.projectId,
            surface,
            payload: {
              bindingId: auth.binding.id,
              runId: card.runId,
              decisionVersion: evt.decisionVersion,
              source: 'card',
            },
          });
          return { ok: true, text: '已批准确认点', card };
        }
        if (evt.action === 'task.steer' && evt.note?.trim()) {
          if (!hasScope(auth.principal, 'operate')) {
            return { ok: false, deniedCode: 'SCOPE_DENIED', text: '⛔ 缺少 operate 权限。' };
          }
          const card = await options.executor.steerTask(
            auth.principal,
            evt.runId,
            evt.note.trim(),
            auth.binding,
            evt.projectId,
          );
          appendHubAuditEvent(options.hubDb, {
            type: 'hub.im.steer_injected',
            principalId: auth.principal.id,
            principalKind: auth.principal.kind,
            projectId: card.projectId,
            surface,
            payload: { bindingId: auth.binding.id, runId: card.runId, source: 'card' },
          });
          return { ok: true, text: '已注入约束', card };
        }
        return { ok: false, text: `不支持的卡片动作：${evt.action}` };
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const errorCode = typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
          ? err.code
          : /\bSCOPE_DENIED\b/u.test(detail) ? 'SCOPE_DENIED' : undefined;
        return { ok: false, deniedCode: errorCode, text: `执行失败：${redactSecrets(detail).content}` };
      }
    },
  };
}
