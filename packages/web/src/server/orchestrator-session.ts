import {
  appendHubAuditEvent,
  appendOrchestratorTurn,
  attachRunToOrchestratorSession,
  canAccessProject,
  classifyOrchestratorSessionMessage,
  createOrReuseOrchestratorSession,
  createOwnerLocalPrincipal,
  getOrchestratorSessionWithTurns,
  hasScope,
  listHubWorkers,
  listOrchestratorSessions,
  redactSecrets,
  upsertImTaskRoute,
  type OrchestratorSessionSurface,
  type HubPrincipal,
  type ImChannelKind,
  type TaskDetailView,
  type TekonDatabase,
} from '@tekon/core';
import type { z } from 'zod';
import { sessionMessageInput, workbenchProcedureSpecs } from '../shared/workbench-contract.js';
import type { ApiCaller } from './api/context.js';
import { ApiError } from './api/errors.js';

type Message = z.infer<typeof sessionMessageInput>;
type SessionContext = {
  hubDb: TekonDatabase;
  principal: HubPrincipal;
  projectId: string;
  surface: OrchestratorSessionSurface;
  deviceId?: string | null;
  userHome?: string;
  origin: string;
  im?: { channel: ImChannelKind; chatId: string; bindingId: string };
  resolveApi: (projectId: string) => Promise<ApiCaller>;
};

export function taskView(task?: { status: string; pauseReason?: string | null } | null) {
  if (task?.status === 'passed') return 'delivery';
  if (task?.pauseReason === 'worker_attention' || task?.pauseReason === 'awaiting_worker_approval')
    return 'nodes';
  return 'console';
}
export function sessionLink(
  origin: string,
  projectId: string,
  runId: string | undefined,
  view: string,
) {
  const query = new URLSearchParams({
    project: projectId,
    ...(runId ? { task: runId } : {}),
    view,
  });
  return origin + '/?' + query;
}
export function openQuestions(
  questions: Pick<
    NonNullable<TaskDetailView['questions']>[number],
    'status' | 'expiresAt' | 'id' | 'questionText' | 'options'
  >[] = [],
) {
  return questions
    .filter((q) => q.status === 'open' && (!q.expiresAt || Date.parse(q.expiresAt) > Date.now()))
    .map(({ id, questionText, options, expiresAt }) => ({
      id,
      questionText: redactSecrets(questionText).content,
      options,
      expiresAt,
    }));
}
function projectRun(task: TaskDetailView) {
  const { runId, status, pauseReason, decisionVersion, blueprintStatus, budget, nodes } = task;
  return {
    runId,
    title: redactSecrets(task.title).content,
    status,
    pauseReason,
    decisionVersion,
    blueprintStatus,
    currentNodeName: nodes.find((n) => n.id === task.currentNodeId)?.name ?? null,
    completedNodes: nodes.filter((n) => n.status === 'passed').length,
    totalNodes: nodes.length,
    blueprintEnvelopeViolationsCount: task.blueprintEnvelopeViolations?.length ?? 0,
    openQuestions: openQuestions(task.questions),
    budgetSummary: budget
      ? {
          usedTokens: budget.usage.tokens,
          maxTokens: budget.limits?.maxTokens,
          usedCostUsd: budget.usage.costUsd,
          maxCostUsd: budget.limits?.maxCostUsd,
        }
      : undefined,
  };
}
function workerCounts({ hubDb, principal, projectId }: SessionContext) {
  const workers = listHubWorkers(hubDb, { viewer: principal }).filter(
    (w) => w.projectIds.includes('*') || w.projectIds.includes(projectId),
  );
  return {
    online: workers.filter((w) => w.status === 'online').length,
    offline: workers.filter((w) => w.status === 'offline').length,
    drained: workers.filter((w) => w.status === 'draining').length,
    unauthenticated: workers.filter((w) =>
      Object.values(w.capabilities.executorAuth ?? {}).includes('unauthenticated'),
    ).length,
  };
}
function report(run: ReturnType<typeof projectRun> | null, online: number) {
  const budget = run?.budgetSummary;
  return [
    run ? `${run.status} · 已完成 ${run.completedNodes}/${run.totalNodes} 步` : '尚未关联任务',
    run?.currentNodeName && '当前步骤 ' + run.currentNodeName,
    run?.pauseReason && '待处理 ' + run.pauseReason,
    run?.openQuestions.length && `${run.openQuestions.length} 个待答问题`,
    budget &&
      `已用 ${budget.usedTokens}/${budget.maxTokens ?? '不限'} tokens，$${budget.usedCostUsd.toFixed(2)}`,
    `${online} 个远端节点在线`,
  ]
    .filter(Boolean)
    .join(' · ');
}
function requireAccess(ctx: SessionContext, scope: 'read' | 'operate') {
  const { principal, projectId } = ctx;
  if (
    principal.kind === 'worker' ||
    principal.kind === 'orchestrator' ||
    !canAccessProject(principal, projectId)
  )
    throw new ApiError('FORBIDDEN', 'PROJECT_ACCESS_DENIED: 无权访问该主控会话。');
  if (!hasScope(principal, scope))
    throw new ApiError('FORBIDDEN', `SCOPE_DENIED: 需要 ${scope} 权限。`);
}
function sessionScope({ projectId, principal, im }: SessionContext) {
  return im
    ? { projectId, imChannel: im.channel, imChatId: im.chatId }
    : { projectId, ownerPrincipalId: principal.id };
}
function record(ctx: SessionContext, type: string, payload: Record<string, unknown>) {
  const { hubDb, principal, projectId, surface, deviceId, im } = ctx;
  appendHubAuditEvent(hubDb, {
    type,
    principalId: principal.id,
    principalKind: principal.kind,
    projectId,
    surface,
    deviceId,
    payload: { ...payload, ...(im ? { bindingId: im.bindingId } : {}) },
  });
}
function createSession(
  ctx: SessionContext,
  title?: string,
  reuseActive?: boolean,
  activeRunId?: string,
) {
  const { session, created } = createOrReuseOrchestratorSession(ctx.hubDb, {
    ...sessionScope(ctx),
    ownerPrincipalId: ctx.principal.id,
    surface: ctx.surface,
    imBindingId: ctx.im?.bindingId,
    title,
    reuseActive,
    activeRunId,
  });
  if (created) record(ctx, 'hub.session.created', { sessionId: session.id, runId: activeRunId });
  return session;
}
async function readTask(api: ApiCaller, runId: string) {
  return ((await api.task.get({ runId })) as { task: TaskDetailView }).task;
}

export async function dispatchSession(ctx: SessionContext, path: string, raw: unknown) {
  const { hubDb, projectId, resolveApi } = ctx;
  const scope = sessionScope(ctx);
  requireAccess(
    ctx,
    path === 'orchestratorSession.get' || path === 'orchestratorSession.list' ? 'read' : 'operate',
  );
  const input = raw as {
    projectId?: string;
    sessionId?: string;
    title?: string;
    reuseActive?: boolean;
    runId?: string;
    turnLimit?: number;
  };
  if (input.projectId && input.projectId !== projectId)
    throw new ApiError('FORBIDDEN', 'PROJECT_ACCESS_DENIED: 项目标识不一致。');
  if (path === 'orchestratorSession.list') {
    const filter = workbenchProcedureSpecs[path].input.parse(raw);
    return { sessions: listOrchestratorSessions(hubDb, { ...filter, ...scope }) };
  }
  if (path === 'orchestratorSession.sendMessage') {
    const { task, content, ...result } = await sendSessionMessage(
      ctx,
      sessionMessageInput.parse(input),
    );
    return result;
  }
  let sessionId = input.sessionId;
  if (
    sessionId &&
    !getOrchestratorSessionWithTurns(hubDb, { ...scope, sessionId, turnLimit: 1 }).session
  )
    throw new ApiError('NOT_FOUND', '未找到主控会话。');
  const api = await resolveApi(projectId);
  let task = input.runId ? await readTask(api, input.runId) : null;
  if (path === 'orchestratorSession.create') {
    sessionId = createSession(ctx, input.title, input.reuseActive).id;
  }
  if (path !== 'orchestratorSession.get' && sessionId && input.runId) {
    attachRunToOrchestratorSession(hubDb, { ...scope, sessionId, runId: input.runId });
    record(ctx, 'hub.session.run_attached', { sessionId, runId: input.runId });
  }
  const data = getOrchestratorSessionWithTurns(hubDb, {
    ...scope,
    sessionId,
    runId: sessionId ? undefined : input.runId,
    turnLimit: input.turnLimit,
  });
  if (!task && data.session?.activeRunId) task = await readTask(api, data.session.activeRunId);
  return {
    ...data,
    liveContext: {
      projectId,
      activeRun: task ? projectRun(task) : null,
      workers: workerCounts(ctx),
    },
  };
}

// 只有以下人类领域动作可由对话调用。先取权威快照，再独立提交领域操作和会话记录。
export async function sendSessionMessage(ctx: SessionContext, input: Message) {
  const { principal, projectId, hubDb, surface, im, userHome } = ctx;
  requireAccess(ctx, 'read');
  const scope = sessionScope(ctx);
  const existing = getOrchestratorSessionWithTurns(hubDb, {
    ...scope,
    sessionId: input.sessionId,
    runId: im || input.sessionId ? undefined : input.runId,
    turnLimit: 1,
  }).session;
  if (input.sessionId && !existing) throw new ApiError('NOT_FOUND', '未找到主控会话。');
  const api = await ctx.resolveApi(projectId);
  const runId = input.runId ?? existing?.activeRunId ?? undefined;
  let task = runId ? await readTask(api, runId) : null;
  const activeRun = task ? projectRun(task) : null;
  const { text, mode, replyToQuestionId } = input;
  const intent = classifyOrchestratorSessionMessage({
    text,
    activeRun,
    explicitMode: mode,
    replyToQuestionId,
  });
  const intentKind = intent.kind;
  const blocked =
    intent.kind === 'high_risk_redirect' ||
    (intent.kind === 'checkpoint_reminder' && !!intent.action);
  const readOnly = !hasScope(principal, 'operate');
  if (readOnly && (!im || (!blocked && intentKind !== 'status_query')))
    throw new ApiError('FORBIDDEN', 'SCOPE_DENIED: 需要 operate 权限。');
  const session = existing ?? (readOnly ? null : createSession(ctx, text, !!im, runId));
  const audit = { sessionId: session?.id, runId, intentKind };
  const turn = { sessionId: session?.id ?? '', surface, linkedRunId: runId, intentKind };
  const userTurn =
    session && !readOnly
      ? appendOrchestratorTurn(hubDb, {
          ...turn,
          role: 'user',
          actorPrincipalId: principal.id,
          content: text,
          updateActiveRun: false,
        })
      : null;
  const expectedDecisionVersion = input.expectedDecisionVersion ?? activeRun?.decisionVersion;
  let content: string;
  let changed = false;
  const execute = async (
    method:
      | 'create'
      | 'pause'
      | 'resume'
      | 'replanBlueprint'
      | 'answerQuestion'
      | 'steer'
      | 'followUp',
    args: object,
  ) => {
    const result = (await api.task[method](args, {
      principal,
      projectId,
      surface,
      hubDb,
      userHome,
      systemActor: createOwnerLocalPrincipal(),
    })) as { task: TaskDetailView };
    task = result.task;
    changed = true;
    record(ctx, 'hub.session.action_executed', { ...audit, runId: task.runId });
    if (session && session.activeRunId !== task.runId) {
      attachRunToOrchestratorSession(hubDb, { ...scope, sessionId: session.id, runId: task.runId });
    }
    if (im) upsertImTaskRoute(hubDb, { projectId, runId: task.runId, ...im });
  };
  try {
    switch (intent.kind) {
      case 'high_risk_redirect':
        content = '此操作需要你在 Web 或 PWA 中亲自确认。';
        break;
      case 'checkpoint_reminder':
        content =
          task?.pauseReason === 'blueprint_review'
            ? '请在主控台确认蓝图，或输入「重新规划：调整要求」。'
            : '请在主控台查看并处理当前阻塞。';
        break;
      case 'status_query':
        content = report(activeRun, workerCounts(ctx).online);
        break;
      case 'question_pending':
      case 'question_disambiguation':
        content = [
          activeRun?.openQuestions.length
            ? im
              ? '请使用 /answer 和对应的问题编号答复。'
              : '请在提问卡片中选择问题答复。'
            : '没有待回答的问题，请刷新任务。',
          ...(activeRun?.openQuestions ?? []).map((q) => q.id + ' ' + q.questionText),
        ].join('\n');
        break;
      case 'answer_too_long':
        throw new ApiError('BAD_REQUEST', '答复不能超过 4000 字。');
      case 'question_unavailable':
        throw new ApiError('CONFLICT', '问题已关闭或已过期，请刷新。');
      case 'answer_question': {
        const parsed = workbenchProcedureSpecs['task.answerQuestion'].input.safeParse({
          runId,
          questionId: intent.questionId,
          answerText: intent.answerText,
          expectedDecisionVersion,
        });
        if (!parsed.success)
          throw new ApiError('BAD_REQUEST', '请指定开放问题，答复限 1 到 4000 字。');
        await execute('answerQuestion', parsed.data);
        content = '已提交答复。';
        break;
      }
      case 'create_task':
        await execute('create', {
          mode: input.templateId ? 'static' : 'dynamic',
          templateId: input.templateId,
          prompt: intent.prompt,
        });
        content = input.templateId ? '已提交任务。' : '正在规划蓝图，生成后请在主控台确认。';
        break;
      case 'replan_blueprint':
        await execute('replanBlueprint', { runId, instruction: intent.instruction });
        content = '正在重新规划。';
        break;
      case 'follow_up':
        await execute('followUp', { runId, prompt: intent.prompt });
        content = '已提交追问。';
        break;
      case 'pause_run':
        await execute('pause', { runId });
        content = '已请求暂停。';
        break;
      case 'resume_run':
        if (task?.status !== 'paused' || task.pauseReason !== 'user_pause')
          throw new ApiError('CONFLICT', '只能恢复人工暂停的任务。');
        await execute('resume', { runId, resumeMode: 'user_pause', expectedDecisionVersion });
        content = '已恢复任务。';
        break;
      case 'steer_run':
        await execute('steer', { runId, note: intent.note });
        content = '已补充约束，将在下一节点生效。';
        break;
      case 'resume_unavailable':
        throw new ApiError('CONFLICT', '只能恢复人工暂停的任务。');
      case 'no_active_run':
        throw new ApiError('BAD_REQUEST', '没有可操作的任务。');
    }
  } catch (err) {
    const message = changed
      ? '操作已执行，请先检查任务列表，避免重复提交。'
      : redactSecrets(err instanceof Error ? err.message : String(err)).content;
    if (userTurn)
      appendOrchestratorTurn(hubDb, {
        ...turn,
        role: 'orchestrator',
        intentKind: 'action_error',
        content: message,
        updateActiveRun: false,
      });
    throw new ApiError(err instanceof ApiError ? err.code : 'BAD_REQUEST', message);
  }
  const targetView = ('targetView' in intent && intent.targetView) || taskView(task);
  const webDeepLink = sessionLink(ctx.origin, projectId, task?.runId, targetView);
  const deniedCode = blocked
    ? im
      ? 'IM_HIGH_RISK_FORBIDDEN'
      : 'HIGH_RISK_ACTION_REDIRECT'
    : undefined;
  if (blocked) {
    record(ctx, 'hub.session.high_risk_blocked', { ...audit, action: intent.action });
    if (im) record(ctx, 'hub.im.high_risk_denied', { ...audit, action: intent.action });
  }
  let assistantTurn;
  if (userTurn) {
    try {
      assistantTurn = appendOrchestratorTurn(hubDb, {
        ...turn,
        role: 'orchestrator',
        linkedRunId: task?.runId,
        content,
        metadata: { webDeepLink, targetView, deniedCode },
        updateActiveRun: false,
      });
    } catch (err) {
      if (changed)
        throw new ApiError(
          'INTERNAL_ERROR',
          `任务 ${task?.runId} 已更新，请检查任务列表，勿重复提交。`,
        );
      throw err;
    }
  }
  return {
    session: session
      ? { ...session, activeRunId: changed ? task?.runId : session.activeRunId }
      : null,
    userTurn,
    assistantTurn,
    intentKind,
    deniedCode,
    webDeepLink,
    linkedTask: task ? projectRun(task) : null,
    task,
    content: redactSecrets(content).content,
  };
}
