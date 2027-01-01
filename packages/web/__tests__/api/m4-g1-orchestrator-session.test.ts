import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  addHubProject,
  bindImAccount,
  createOwnerSessionPrincipal,
  createWorkerEnrollment,
  redeemWorkerEnrollment,
  issueOrchestratorPrincipal,
  issueScopedToken,
  issueWorkerPrincipal,
  LarkCliImAdapter,
  listHubAuditEvents,
  listImTaskRoutes,
  migrateDatabase,
  openTekonDatabase,
  upsertImTaskRoute,
  verifyHubAuditChain,
} from '@tekon/core';
import { createWebServer, type RunningWebServer } from '../../src/server/http.js';

const dirs: string[] = [];
let server: RunningWebServer;
afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'tekon-g1-'));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'test');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@tekon.local', 'commit', '-m', 'test');
  mkdirSync(join(dir, '.tekon'));
  const db = openTekonDatabase(join(dir, '.tekon', 'tekon.sqlite'));
  migrateDatabase(db);
  db.close();
  return dir;
}

async function setup() {
  const projectRoot = repo();
  const snapshot = {
    probedAt: new Date().toISOString(),
    agents: ['claude-code', 'codex', 'antigravity'].map((id) => ({
      id,
      name: id,
      iconKey: id,
      source: 'built-in' as const,
      status: 'ready' as const,
      models: [],
      efforts: [],
    })),
  };
  server = await createWebServer({
    projectRoot,
    userHome: join(projectRoot, '.tekon', 'home'),
    port: 0,
    workbenchDiscovery: {
      getSnapshot: async () => snapshot,
      refresh: async () => snapshot,
      getAgent: async (id) => snapshot.agents.find((agent) => agent.id === id),
    },
    workbenchResolver: {
      defaultDriver: 'mock',
      has: () => true,
      resolve: (driver) => ({
        driver,
        adapter: {
          async runAgent({ runContext }) {
            return {
              provider: 'mock',
              exitCode: 0,
              durationMs: 1,
              outputFiles: [],
              assistantText: runContext.nodeId.startsWith('plan')
                ? JSON.stringify({
                    summary: '核对文件',
                    nodes: [
                      {
                        name: '调研',
                        roleId: 'explorer',
                        overrideDriver: 'mock',
                        expectedDoc: '报告',
                        reason: '核对',
                      },
                    ],
                  })
                : '已完成核对',
            };
          },
        },
      }),
    },
  });
  await server.listen();
  const { hubDb: db, defaultProjectId: projectId } = server.hub;
  const owner = createOwnerSessionPrincipal(db, { label: 'owner', projectIds: ['*'] });
  const common = { issuer: owner.principal, projectIds: [projectId] };
  const human = issueScopedToken(db, {
    ...common,
    label: 'human',
    scopes: ['read', 'operate', 'approve'],
  });
  const reader = issueScopedToken(db, { ...common, label: 'reader', scopes: ['read'] });
  const machine = issueOrchestratorPrincipal(db, { ...common, label: 'planner' });
  async function rpc(path: string, input: unknown, as = owner, project = projectId) {
    const response = await fetch(server.url + '/api/rpc', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + as.plaintextToken,
        'x-tekon-surface': 'pwa',
      },
      body: JSON.stringify({ path, input, projectId: project }),
    });
    const { result, error } = (await response.json()) as {
      result?: any;
      error?: { message: string };
    };
    return { status: response.status, result, error };
  }
  return { db, projectId, owner, human, reader, machine, rpc };
}
const ns = 'orchestratorSession.';
it('isolates human sessions by principal and project and audits all five machine denials', async () => {
  const { db, projectId, owner, human, reader, machine, rpc } = await setup();
  const other = addHubProject(db, { repoPath: repo(), name: 'other' });
  const worker = issueWorkerPrincipal(db, {
    label: 'worker',
    projectIds: [projectId],
    createdByPrincipalId: owner.principal.id,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  });
  const created = await rpc(ns + 'create', { title: '我的任务' });
  expect(created.status, created.error?.message).toBe(200);
  const sessionId = created.result.session.id;
  expect((await rpc(ns + 'list', {}, reader)).result.sessions).toEqual([]);
  expect((await rpc(ns + 'get', {}, reader)).result.session).toBeNull();
  for (const [name, input] of Object.entries({
    list: {},
    get: { sessionId },
    create: {},
    attachRun: { sessionId, runId: 'other' },
    sendMessage: { sessionId, text: '请帮我创建 PR' },
  })) {
    for (const identity of [worker, machine])
      expect((await rpc(ns + name, input, identity)).status).toBe(403);
    if (name !== 'get' && name !== 'list')
      expect((await rpc(ns + name, input, reader)).status).toBe(403);
    if ('sessionId' in input) {
      expect((await rpc(ns + name, input, human)).status).toBe(403);
      expect((await rpc(ns + name, input, owner, other.id)).status).toBe(403);
    }
  }
  expect((await rpc(ns + 'list', { projectId: other.id })).status).toBe(403);
  expect((await rpc(ns + 'list', { extra: true })).status).toBe(400);
  for (const [text, view] of [
    ['请帮我创建 PR', 'delivery'],
    ['批准跨边界', 'nodes'],
    ['放宽预算', 'console'],
    ['确认蓝图', 'console'],
  ]) {
    const r = await rpc(ns + 'sendMessage', { sessionId, text });
    expect(r.result.deniedCode).toBeTruthy();
    expect(r.result.webDeepLink).toContain('view=' + view);
  }
  expect((await rpc(ns + 'get', { sessionId, turnLimit: 1 })).result).toMatchObject({
    totalTurns: 8,
    truncated: true,
    liveContext: { activeRun: null },
  });
  expect(listHubAuditEvents(db, { type: 'hub.session.high_risk_blocked' })).toHaveLength(4);
  for (const type of ['hub.orchestrator.denied', 'hub.access.denied'])
    expect(listHubAuditEvents(db, { type }).length).toBeGreaterThanOrEqual(5);
  expect(verifyHubAuditChain(db).valid).toBe(true);
});

function captureLarkCards() {
  const realStatus = LarkCliImAdapter.prototype.status;
  const cards = vi.spyOn(LarkCliImAdapter.prototype, 'sendStatusCard').mockResolvedValue({});
  vi.spyOn(LarkCliImAdapter.prototype, 'status').mockImplementation(function (
    this: LarkCliImAdapter,
  ) {
    return { ...realStatus.call(this), running: true, connected: true };
  });
  return cards;
}

it('keeps the same Lark Run through human Web confirmation, execution and delivery', async () => {
  const start = vi.spyOn(LarkCliImAdapter.prototype, 'start').mockResolvedValue();
  const { db, projectId, human, reader, rpc, owner } = await setup();
  const cards = captureLarkCards();
  for (const token of [human, reader])
    bindImAccount(db, {
      actor: owner.principal,
      channel: 'lark',
      externalUserId: token.principal.id,
      externalChatId: 'chat1',
      principalId: token.principal.id,
    });
  expect((await rpc('im.startLark', undefined)).status).toBe(200);
  const handlers = start.mock.calls[0][0];
  let i = 0;
  const send = async (text: string, actor = human) => {
    const res = await handlers.onMessage({
      channel: 'lark',
      chatId: 'chat1',
      chatType: 'group',
      mentionedBot: true,
      senderUserId: actor.principal.id,
      messageId: 'm' + ++i,
      eventId: 'e' + i,
      text,
      timestamp: new Date().toISOString(),
    });
    if (!res) throw Error('无回复');
    return res;
  };
  const result = await send('核对 README');
  expect(result.ok, result.text).toBe(true);
  const runId = result.card!.runId;
  const { workbenchRuntime } = await server.hub.getProjectApi(projectId);
  await workbenchRuntime.waitForIdle(runId);
  expect(listImTaskRoutes(db, projectId, runId)[0].chatId).toBe('chat1');
  await vi.waitFor(() =>
    expect(cards).toHaveBeenCalledWith(
      'chat1',
      expect.objectContaining({
        runId,
        pauseReason: 'blueprint_review',
        allowConfirmBlueprint: false,
        webDeepLink: expect.stringContaining('view=console'),
      }),
    ),
  );
  const count = () => db.prepare('select count(*) n from hub_orchestrator_turns').get();
  const before = count();
  const review = await send('状态', reader);
  expect(review.card).toMatchObject({
    runId,
    pauseReason: 'blueprint_review',
    allowConfirmBlueprint: false,
    requiresStrongWebAction: true,
  });
  expect(count()).toEqual(before);
  expect((await rpc(ns + 'list', {}, human)).result.sessions).toEqual([]);
  const decisionVersion = review.card!.decisionVersion;
  for (const denied of [
    await send('/approve-plan ' + runId + ' v' + decisionVersion),
    await handlers.onCardAction({
      channel: 'lark',
      chatId: 'chat1',
      operatorUserId: human.principal.id,
      eventId: 'action',
      messageId: 'old',
      action: 'task.confirmBlueprint',
      projectId,
      runId,
      decisionVersion,
    }),
  ]) {
    expect(denied).toMatchObject({
      ok: false,
      deniedCode: 'IM_HIGH_RISK_FORBIDDEN',
      text: expect.stringContaining('view=console'),
    });
    expect(denied).not.toHaveProperty('card');
  }
  expect((await send('恢复')).ok).toBe(false);
  expect(workbenchRuntime.getTaskDetail(runId).decisionVersion).toBe(decisionVersion);
  const approved = await rpc('task.confirmBlueprint', {
    runId,
    expectedDecisionVersion: decisionVersion,
  });
  expect(approved.status, approved.error?.message).toBe(200);
  await workbenchRuntime.waitForIdle(runId);
  await vi.waitFor(() =>
    expect(cards).toHaveBeenCalledWith(
      'chat1',
      expect.objectContaining({
        runId,
        status: 'passed',
        webDeepLink: expect.stringContaining('view=delivery'),
      }),
    ),
  );
  expect((await send('进度')).card).toMatchObject({
    runId,
    status: 'passed',
    webDeepLink: expect.stringContaining('view=delivery'),
  });
  const project = await server.hub.getProjectApi(projectId);
  const delivered = 'https://example.org/repo/pull/1';
  project.db
    .prepare(
      `insert into delivery_pull_requests
    (id,run_id,branch,base_branch,title,status,pr_url,attempt_count,created_at,updated_at)
    values ('delivery',?,'topic','main','Test','created',?,1,?,?)`,
    )
    .run(runId, delivered, new Date().toISOString(), new Date().toISOString());
  const dryRun = await rpc('delivery.dryRun', { runId }, reader);
  expect(dryRun.status, dryRun.error?.message).toBe(200);
  expect(dryRun.result).toMatchObject({
    runId,
    branch: 'topic',
    baseBranch: 'main',
    prUrl: delivered,
  });
  expect((await rpc('delivery.prepare', { runId }, reader)).status).toBe(403);
  expect(await send('请帮我创建 PR')).toMatchObject({
    ok: false,
    deniedCode: 'IM_HIGH_RISK_FORBIDDEN',
    text: expect.stringContaining('view=delivery'),
  });
  expect(verifyHubAuditChain(db).valid).toBe(true);
});

it('projects live questions, preserves them across status and stale answers, and attributes Web and Lark replies', async () => {
  const start = vi.spyOn(LarkCliImAdapter.prototype, 'start').mockResolvedValue();
  const { db, projectId, machine, human, owner, rpc } = await setup();
  const send = (text: string, fields: Record<string, unknown> = {}) =>
    rpc(ns + 'sendMessage', { text, ...fields }, human);
  const created = await send('分析 README');
  expect(created.status, created.error?.message).toBe(200);
  const runId = created.result.session.activeRunId;
  const { workbenchRuntime } = await server.hub.getProjectApi(projectId);
  await workbenchRuntime.waitForIdle(runId);
  expect((await send('补充一些细节')).result.intentKind).toBe('checkpoint_reminder');
  expect((await send('重新规划：只检查标题')).result.intentKind).toBe('replan_blueprint');
  await workbenchRuntime.waitForIdle(runId);
  const version = () => workbenchRuntime.getTaskDetail(runId).decisionVersion;
  const ask = async (questionText: string) => {
    const r = await rpc(
      'orchestrator.askHuman',
      {
        runId,
        expectedDecisionVersion: version(),
        questionText,
        idempotencyKey: 'ask_test_' + version(),
      },
      machine,
    );
    expect(r.status, r.error?.message).toBe(200);
    return r.result.question.id;
  };
  const first = await ask('使用什么语言？');
  const v = version();
  for (const query of ['进度', '预算', '节点状态'])
    expect((await send(query)).result.intentKind).toBe('status_query');
  expect(version()).toBe(v);
  const second = await ask('输出什么格式？');
  expect((await send('回复：中文')).result.intentKind).toBe('question_disambiguation');
  expect(
    (await send('中文', { replyToQuestionId: first, expectedDecisionVersion: v })).status,
  ).toBe(409);
  const detail = await rpc(ns + 'get', { runId }, human);
  expect(detail.result.turns.at(-1).intentKind).toBe('action_error');
  expect(detail.result.liveContext.activeRun.openQuestions).toHaveLength(2);
  expect(
    (await send('中文', { replyToQuestionId: first, expectedDecisionVersion: version() })).status,
  ).toBe(200);
  bindImAccount(db, {
    actor: owner.principal,
    channel: 'lark',
    externalUserId: 'sender',
    principalId: human.principal.id,
  });
  await rpc('im.startLark', undefined);
  const res = await start.mock.calls[0][0].onMessage({
    channel: 'lark',
    chatId: 'private',
    chatType: 'p2p',
    senderUserId: 'sender',
    messageId: 'm',
    eventId: 'e',
    text: '/answer ' + runId + ' ' + second + ' Markdown 表格',
    timestamp: new Date().toISOString(),
  });
  expect(res?.ok, res?.text).toBe(true);
  expect(workbenchRuntime.getTaskDetail(runId).questions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: first,
        answerText: '中文',
        answeredByPrincipalId: human.principal.id,
      }),
      expect.objectContaining({
        id: second,
        answerText: 'Markdown 表格',
        answeredByPrincipalId: human.principal.id,
      }),
    ]),
  );
  expect(
    listHubAuditEvents(db, { type: 'hub.session.action_executed' }).map((e) => e.surface),
  ).toEqual(expect.arrayContaining(['im_lark', 'pwa']));
  expect(verifyHubAuditChain(db).valid).toBe(true);
});

it('recovers a committed Run when the conversation reply fails, without resubmitting', async () => {
  const { db, rpc } = await setup();
  const sessionId = (await rpc(ns + 'create', {})).result.session.id;
  db.exec(`create temp trigger fail_reply before insert on hub_orchestrator_turns
    when new.role = 'orchestrator' begin select raise(abort,'reply unavailable'); end`);
  const failure = await rpc(ns + 'sendMessage', { sessionId, text: '检查说明' });
  db.exec('drop trigger fail_reply');
  expect(failure.status).toBe(500);
  expect(failure.error?.message).toContain('勿重复提交');
  const get = await rpc(ns + 'get', { sessionId });
  const runId = get.result.session.activeRunId;
  const api = await server.hub.getProjectApi();
  await api.workbenchRuntime.waitForIdle(runId);
  expect((await rpc('task.list', {})).result.tasks.map((t: { runId: string }) => t.runId)).toEqual([
    runId,
  ]);
  const second = await rpc(ns + 'create', {});
  const attached = await rpc(ns + 'attachRun', { sessionId: second.result.session.id, runId });
  expect(attached.result.liveContext.activeRun).toMatchObject({
    runId,
    pauseReason: 'blueprint_review',
  });
  expect(listHubAuditEvents(db, { type: 'hub.session.run_attached' })).toHaveLength(1);
});

it('notifies a waiting human in the inbox and Lark without accepting a status query as an answer', async () => {
  const start = vi.spyOn(LarkCliImAdapter.prototype, 'start').mockResolvedValue();
  const { db, rpc, human, machine, owner, projectId } = await setup();
  const cards = captureLarkCards();
  const binding = bindImAccount(db, {
    actor: owner.principal,
    channel: 'lark',
    externalUserId: 'sender',
    principalId: human.principal.id,
  });
  await rpc('im.startLark', undefined);
  const { db: project } = await server.hub.getProjectApi(projectId);
  const runId = 'run_waiting';
  const now = new Date().toISOString();
  project
    .prepare('insert or ignore into projects(id,name,repo_path,created_at) values(?,?,?,?)')
    .run(projectId, 'test', dirs[0], now);
  project
    .prepare(
      "insert into demands (id,title,body,source,created_at) values ('d_wait','Check','Review','workbench',?)",
    )
    .run(now);
  project
    .prepare(
      `insert into workflow_instances (id, project_id, demand_id,status,kind,mode,blueprint_status,decision_version,planning_generation,created_at,updated_at)
    values (?,?,'d_wait','running','workflow','dynamic','locked',1,1,?,?)`,
    )
    .run(runId, projectId, now, now);
  project
    .prepare("insert into workspaces (id,root,created_at) values ('ws_wait',?,?)")
    .run(dirs[0], now);
  project
    .prepare(
      "insert into sessions (id,workspace_id,profile,status,run_id,created_at,updated_at) values ('sess_wait','ws_wait','workbench','running',?,?,?)",
    )
    .run(runId, now, now);
  upsertImTaskRoute(db, {
    projectId,
    runId,
    channel: 'lark',
    chatId: 'private',
    bindingId: binding.id,
  });
  const ask = await rpc(
    'orchestrator.askHuman',
    {
      runId,
      expectedDecisionVersion: 1,
      questionText: '需要中文版吗？',
      idempotencyKey: 'ask_inbox_test',
    },
    machine,
  );
  await vi.waitFor(() =>
    expect(cards).toHaveBeenCalledWith(
      'private',
      expect.objectContaining({
        runId,
        pauseReason: 'awaiting_human_answer',
        summaryMarkdown: expect.stringContaining('需要中文版吗？'),
      }),
    ),
  );
  expect(ask.result?.pauseReason, ask.error?.message).toBe('awaiting_human_answer');
  expect((await rpc('inbox.list', undefined)).result.items).toContainEqual(
    expect.objectContaining({ runId, pauseReason: 'awaiting_human_answer' }),
  );
  const res = await start.mock.calls[0][0].onMessage({
    channel: 'lark',
    chatId: 'private',
    chatType: 'p2p',
    senderUserId: 'sender',
    messageId: 'm',
    eventId: 'e',
    text: '/status ' + runId,
    timestamp: new Date().toISOString(),
  });
  expect(res?.card?.summaryMarkdown).toContain('需要中文版吗？');
  expect(res?.card?.summaryMarkdown).toContain('/answer ' + runId);
  const message = (text: string) => rpc(ns + 'sendMessage', { runId, text });
  expect((await message('进度')).result.intentKind).toBe('status_query');
  expect((await message('答复：' + 'a'.repeat(4001))).status).toBe(400);
  expect((await rpc('task.get', { runId })).result.task).toMatchObject({
    decisionVersion: ask.result.decisionVersion,
    questions: [{ status: 'open' }],
  });
});

it('keeps the explicitly selected project and Run in each Lark chat across gateway restarts', async () => {
  const start = vi.spyOn(LarkCliImAdapter.prototype, 'start').mockResolvedValue();
  const { db, owner, projectId, rpc } = await setup();
  const other = addHubProject(db, { repoPath: repo(), name: 'second' });
  const token = issueScopedToken(db, {
    issuer: owner.principal,
    label: 'multi',
    scopes: ['read', 'operate'],
    projectIds: [projectId, other.id],
  });
  bindImAccount(db, {
    actor: owner.principal,
    channel: 'lark',
    externalUserId: 'multi',
    principalId: token.principal.id,
  });
  let id = 0;
  const send = async (chatId: string, text: string) =>
    start.mock.calls.at(-1)![0].onMessage({
      channel: 'lark',
      senderUserId: 'multi',
      chatType: 'p2p',
      chatId,
      text,
      messageId: 'm' + ++id,
      eventId: 'e' + id,
      timestamp: new Date().toISOString(),
    });
  await rpc('im.startLark', undefined);
  expect((await send('chat-a', '检查 README'))?.ok).toBe(false);
  const a = await send('chat-a', '/run --project ' + other.id + ' 核对说明');
  expect(a?.card?.projectId, a?.text).toBe(other.id);
  const runId = a!.card!.runId;
  const api = await server.hub.getProjectApi(other.id);
  await api.workbenchRuntime.waitForIdle(runId);
  const b = await send('chat-b', '/run --project ' + other.id + ' 第二次核对');
  expect(b?.card?.runId).not.toBe(runId);
  await api.workbenchRuntime.waitForIdle(b!.card!.runId);
  await rpc('im.stopLark', undefined);
  await rpc('im.startLark', undefined);
  for (const query of ['状态', '进度', '/status']) {
    expect((await send('chat-a', query))?.card).toMatchObject({ projectId: other.id, runId });
  }
  expect((await send('chat-b', '进度'))?.card?.runId).toBe(b?.card?.runId);
  const imSession = db
    .prepare('select id from hub_orchestrator_sessions where im_chat_id = ?')
    .get('chat-a') as { id: string };
  expect((await rpc(ns + 'get', { sessionId: imSession.id }, token, other.id)).status).toBe(403);
  expect((await rpc('delivery.dryRun', { runId }, token, other.id)).status).toBe(200);
});

it('starts a new Lark /run without controlling the previous Run or consuming its question', async () => {
  const start = vi.spyOn(LarkCliImAdapter.prototype, 'start').mockResolvedValue();
  const { db, owner, human, machine, rpc } = await setup();
  bindImAccount(db, {
    actor: owner.principal,
    channel: 'lark',
    externalUserId: 'sender',
    principalId: human.principal.id,
  });
  await rpc('im.startLark', undefined);
  let seq = 0;
  const send = (text: string) =>
    start.mock.calls[0][0].onMessage({
      channel: 'lark',
      chatId: 'private',
      chatType: 'p2p',
      senderUserId: 'sender',
      messageId: 'm' + ++seq,
      eventId: 'e' + seq,
      text,
      timestamp: new Date().toISOString(),
    });
  const { workbenchRuntime } = await server.hub.getProjectApi();
  const runId = (await send('核对 README'))!.card!.runId;
  await workbenchRuntime.waitForIdle(runId);
  const current = () => workbenchRuntime.getTaskDetail(runId);
  const ask = await rpc(
    'orchestrator.askHuman',
    {
      runId,
      expectedDecisionVersion: current().decisionVersion,
      questionText: '报告使用什么语言？',
      idempotencyKey: 'ask_before_new_task',
    },
    machine,
  );
  expect(ask.status, ask.error?.message).toBe(200);
  const { status, pauseReason, decisionVersion, questions } = current();
  expect(questions).toMatchObject([{ status: 'open' }]);
  const next = await send('/run 暂停');
  expect(next?.ok, next?.text).toBe(true);
  const nextId = next!.card!.runId;
  expect(nextId).not.toBe(runId);
  await workbenchRuntime.waitForIdle(nextId);
  expect(workbenchRuntime.getTaskDetail(nextId).prompt).toBe('暂停');
  expect(current()).toMatchObject({ status, pauseReason, decisionVersion, questions });
  expect((await send('进度'))?.card?.runId).toBe(nextId);
});

it('uses the job’s required labels when previewing a reassignment target', async () => {
  const { db, projectId, owner, rpc } = await setup();
  const { enrollmentCode } = createWorkerEnrollment(db, {
    issuer: owner.principal,
    label: 'linux',
    projectIds: [projectId],
  });
  const { worker } = redeemWorkerEnrollment(db, {
    code: enrollmentCode,
    userHome: server.hub.userHome,
    os: 'linux',
    arch: 'x64',
    hostname: 'linux',
    capabilities: {
      executors: ['mock'],
      models: {},
      tools: [],
      capabilities: [],
      hasGui: false,
      computerUse: false,
      labels: ['docs'],
      protocolFeatures: ['execution_token_v1'],
    },
    policySummary: {
      readOnly: true,
      maxConcurrency: 1,
      allowedExecutors: ['mock'],
      sandboxMode: 'host-process',
      allowedProjectCount: 1,
      allowsAllProjects: false,
    },
  });
  const preview = async (label: string) =>
    (
      await rpc('worker.routePreview', {
        projectId,
        targetWorkerId: worker.id,
        requiredLabels: [label],
      })
    ).result.decision;
  expect((await preview('docs')).worker.id).toBe(worker.id);
  expect((await preview('gpu')).placement).toBe('blocked');
});
