import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  HUB_SCHEMA_VERSION,
  HUB_WRITER_PROTOCOL_VERSION,
  PROJECT_WRITER_PROTOCOL_VERSION,
  appendOrchestratorTurn,
  bindImAccount,
  classifyOrchestratorSessionMessage,
  createImCommandRouter,
  createOrReuseOrchestratorSession,
  createOwnerLocalPrincipal,
  createOwnerSessionPrincipal,
  getOrchestratorSessionWithTurns,
  issueOrchestratorPrincipal,
  issueScopedToken,
  issueWorkerPrincipal,
  listHubAuditEvents,
  migrateDatabase,
  openHubDatabase,
  openTekonDatabase,
  parseImCommandText,
  resolveBoundImPrincipal,
  revokeHubPrincipal,
  upsertImTaskRoute,
  verifyHubAuditChain,
  type ImCommandExecutor,
} from '../../src/index.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tekon-m4-g1-core-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('M4-G1 orchestrator session', () => {
  it('migrates Hub schema to v8, keeps project schema v14, and installs v8 writer guards', () => {
    const dir = createTempDir();
    const dbPath = join(dir, 'hub.sqlite');
    const legacy = openTekonDatabase({ filename: dbPath });
    legacy.exec(`
      create table hub_schema_migrations (version integer primary key, applied_at text not null);
      insert into hub_schema_migrations values (7, datetime('now'));
      create trigger trg_v7_writer_insert_hub_schema_migrations before insert on hub_schema_migrations
        when tekon_hub_writer_protocol_version() < 7
        begin select raise(abort, 'HUB_SCHEMA_V7_WRITER_REQUIRED'); end;
    `);
    legacy.close();
    const hub = openHubDatabase({ dbPath, userHome: dir });
    expect(
      hub
        .prepare(
          "select count(*) n from sqlite_master where type='trigger' and name like 'trg_v7_writer_%'",
        )
        .get(),
    ).toEqual({ n: 0 });
    expect(
      hub.prepare('select min_writer_schema_version, upgraded_by_version from hub_meta').get(),
    ).toEqual({ min_writer_schema_version: 8, upgraded_by_version: '0.53.0' });
    const project = openTekonDatabase({ filename: join(dir, 'project.sqlite') });
    migrateDatabase(project);
    try {
      expect(HUB_SCHEMA_VERSION).toBe(8);
      expect(HUB_WRITER_PROTOCOL_VERSION).toBe(8);
      expect(PROJECT_WRITER_PROTOCOL_VERSION).toBe(14);
      expect(
        hub.prepare('select max(version) as version from hub_schema_migrations').get(),
      ).toEqual({ version: 8 });
      expect(
        hub
          .prepare(
            "select name from sqlite_master where type = 'trigger' and name = 'trg_v8_writer_insert_hub_orchestrator_sessions'",
          )
          .get(),
      ).toBeTruthy();
      expect(
        project.prepare('select max(version) as version from schema_migrations').get(),
      ).toEqual({ version: 14 });
    } finally {
      project.close();
      hub.close();
    }
  });

  it('persists isolated sessions and redacted, bounded turns across restart', () => {
    const dir = createTempDir();
    const dbPath = join(dir, 'hub.sqlite');
    let hub = openHubDatabase({ dbPath });
    const { session } = createOrReuseOrchestratorSession(hub, {
      projectId: 'project-a',
      ownerPrincipalId: 'principal-a',
      surface: 'web',
      title: 'initial title',
    });
    appendOrchestratorTurn(hub, {
      sessionId: session.id,
      role: 'user',
      surface: 'web',
      actorPrincipalId: 'principal-a',
      content: `token="${'a'.repeat(40)}"`,
      metadata: { webDeepLink: `token="${'b'.repeat(40)}"` },
    });
    appendOrchestratorTurn(hub, {
      sessionId: session.id,
      role: 'orchestrator',
      surface: 'web',
      content: 'x'.repeat(9_000),
    });
    hub.close();

    hub = openHubDatabase({ dbPath });
    try {
      const result = getOrchestratorSessionWithTurns(hub, {
        sessionId: session.id,
        projectId: 'project-a',
        ownerPrincipalId: 'principal-a',
      });
      expect(result.session?.id).toBe(session.id);
      expect(result.turns.map((turn) => turn.seq)).toEqual([1, 2]);
      expect(result.turns[0]?.content).not.toContain('a'.repeat(40));
      expect(JSON.stringify(result.turns[0]?.metadata)).not.toContain('b'.repeat(40));
      expect(result.turns[1]?.content.length).toBeLessThanOrEqual(8_192);
      expect(() =>
        getOrchestratorSessionWithTurns(hub, {
          sessionId: session.id,
          projectId: 'project-b',
          ownerPrincipalId: 'principal-a',
        }),
      ).toThrow(expect.objectContaining({ code: 'PROJECT_ACCESS_DENIED', httpStatus: 403 }));
    } finally {
      hub.close();
    }
  });

  it('routes action requests precisely, preserves status queries, and refuses implicit answers', () => {
    const activeRun = {
      runId: 'run-a',
      status: 'paused',
      pauseReason: 'awaiting_human_answer',
      decisionVersion: 4,
      openQuestions: [{ id: 'q_1', questionText: 'Choose a mode', options: ['fast', 'safe'] }],
    };
    const runningRun = { runId: 'run-a', status: 'running' };
    expect(
      classifyOrchestratorSessionMessage({
        text: '写一个解析 git push 日志的函数',
        activeRun: runningRun,
      }).kind,
    ).toBe('steer_run');
    expect(
      classifyOrchestratorSessionMessage({ text: '解析 git push 日志', activeRun: runningRun })
        .kind,
    ).toBe('steer_run');
    for (const text of ['帮我创建 PR', '请帮我创建 PR', '请直接创建 PR']) {
      expect(classifyOrchestratorSessionMessage({ text, activeRun })).toMatchObject({
        kind: 'high_risk_redirect',
        action: 'delivery.createPr',
        targetView: 'delivery',
      });
    }
    expect(
      classifyOrchestratorSessionMessage({ text: 'git push origin main', activeRun: runningRun }),
    ).toMatchObject({
      kind: 'high_risk_redirect',
      action: 'delivery.push',
      targetView: 'delivery',
    });
    expect(
      classifyOrchestratorSessionMessage({ text: 'approve worker', activeRun: runningRun }),
    ).toMatchObject({
      kind: 'high_risk_redirect',
      action: 'worker.approveCrossBoundary',
      targetView: 'nodes',
    });
    expect(
      classifyOrchestratorSessionMessage({ text: '上线', activeRun: runningRun }),
    ).toMatchObject({
      kind: 'high_risk_redirect',
      action: 'delivery.deploy',
      targetView: 'delivery',
    });
    expect(
      classifyOrchestratorSessionMessage({ text: '生成上线清单', activeRun: runningRun }).kind,
    ).toBe('steer_run');
    expect(classifyOrchestratorSessionMessage({ text: '进度', activeRun }).kind).toBe(
      'status_query',
    );
    expect(classifyOrchestratorSessionMessage({ text: '继续处理', activeRun }).kind).toBe(
      'question_pending',
    );
    expect(
      classifyOrchestratorSessionMessage({ text: '答复: yes', activeRun: runningRun }).kind,
    ).toBe('question_pending');
    expect(classifyOrchestratorSessionMessage({ text: '答复: safe', activeRun })).toMatchObject({
      kind: 'answer_question',
      questionId: 'q_1',
      answerText: 'safe',
    });
    expect(
      classifyOrchestratorSessionMessage({ text: '确认蓝图', activeRun: runningRun }),
    ).toMatchObject({
      kind: 'checkpoint_reminder',
      action: 'task.confirmBlueprint',
    });
    expect(
      classifyOrchestratorSessionMessage({ text: '批准继续', activeRun: runningRun }),
    ).toMatchObject({
      kind: 'checkpoint_reminder',
      action: 'task.approveCheckpoint',
    });
    expect(classifyOrchestratorSessionMessage({ text: 'pause', activeRun: null }).kind).toBe(
      'no_active_run',
    );
    expect(classifyOrchestratorSessionMessage({ text: 'resume', activeRun: null }).kind).toBe(
      'resume_unavailable',
    );
  });

  it.each(['请问当前进度是多少？', '当前进度到哪了？', '当前进度怎么样了？', '现在状态是什么？'])(
    'treats "%s" as a query without steering or starting a task',
    (text) => {
      const activeRun = { runId: 'old', status: 'running' };
      expect(classifyOrchestratorSessionMessage({ text, activeRun })).toEqual({
        kind: 'status_query',
      });
      expect(
        classifyOrchestratorSessionMessage({ text, activeRun: { ...activeRun, status: 'passed' } }),
      ).toEqual({ kind: 'status_query', targetView: 'delivery' });
    },
  );

  it.each([
    '合并当前分支到主干',
    '合并 feature/login 分支到 main',
    '合并这个 PR',
    'merge feature/login into main',
  ])('redirects "%s" to manual delivery review', (text) => {
    expect(
      classifyOrchestratorSessionMessage({ text, activeRun: { runId: 'old', status: 'running' } }),
    ).toEqual({ kind: 'high_risk_redirect', action: 'delivery.merge', targetView: 'delivery' });
  });

  it('keeps explicit goals and answers separate from controls and status queries', () => {
    const running = { runId: 'old', status: 'running' };
    const paused = { ...running, status: 'paused', pauseReason: 'user_pause' };
    const pending = {
      ...paused,
      pauseReason: 'awaiting_human_answer',
      openQuestions: [{ id: 'q_1', questionText: '显示什么？', options: ['进度'] }],
    };
    for (const text of ['暂停', '恢复', '新增展示当前进度的组件']) {
      const command = parseImCommandText(`/run ${text}`);
      if (command.kind !== 'run') throw new Error(`Expected explicit /run command: ${text}`);
      const activeRun = text === '恢复' ? paused : running;
      expect(
        classifyOrchestratorSessionMessage({
          text: command.prompt,
          activeRun,
          explicitMode: 'new_task',
        }),
      ).toEqual({ kind: 'create_task', prompt: text });
    }
    expect(
      classifyOrchestratorSessionMessage({ text: '新建任务：显示当前进度', activeRun: pending }),
    ).toEqual({ kind: 'create_task', prompt: '显示当前进度' });
    expect(
      classifyOrchestratorSessionMessage({ text: '答复：显示当前进度', activeRun: pending }),
    ).toEqual({ kind: 'answer_question', questionId: 'q_1', answerText: '显示当前进度' });
    for (const text of ['进度', '当前进度如何？', '预算用了多少？']) {
      expect(classifyOrchestratorSessionMessage({ text, activeRun: pending }).kind).toBe(
        'status_query',
      );
    }
    for (const text of ['合并两个 JSON 文件', '新增展示当前进度的组件']) {
      expect(classifyOrchestratorSessionMessage({ text, activeRun: null })).toEqual({
        kind: 'create_task',
        prompt: text,
      });
    }
    for (const text of [
      '请帮我合并 PR #12',
      '合并分支',
      '合并到主干',
      'merge into main',
      '新建任务：合并 PR',
    ]) {
      expect(
        classifyOrchestratorSessionMessage({ text, activeRun: running, explicitMode: 'new_task' }),
      ).toMatchObject({ kind: 'high_risk_redirect', action: 'delivery.merge' });
    }
    expect(
      classifyOrchestratorSessionMessage({
        text: '确认蓝图',
        activeRun: running,
        explicitMode: 'new_task',
      }).kind,
    ).toBe('checkpoint_reminder');
  });

  it('disambiguates open questions, protects blueprint review, and creates a new task after pass', () => {
    const questionRun = {
      runId: 'run-a',
      status: 'paused',
      pauseReason: 'awaiting_human_answer',
      openQuestions: [
        { id: 'q_1', questionText: 'First' },
        { id: 'q_2', questionText: 'Second' },
      ],
    };
    expect(
      classifyOrchestratorSessionMessage({ text: '答复: yes', activeRun: questionRun }),
    ).toMatchObject({
      kind: 'question_disambiguation',
      questionIds: ['q_1', 'q_2'],
    });
    const blueprintRun = { runId: 'run-a', status: 'paused', pauseReason: 'blueprint_review' };
    expect(
      classifyOrchestratorSessionMessage({ text: '把第二步改一下', activeRun: blueprintRun }).kind,
    ).toBe('checkpoint_reminder');
    expect(
      classifyOrchestratorSessionMessage({
        text: '重新规划: 换成更简单方案',
        activeRun: blueprintRun,
      }).kind,
    ).toBe('replan_blueprint');
    expect(
      classifyOrchestratorSessionMessage({
        text: '继续问: 为什么',
        activeRun: { runId: 'run-a', status: 'passed' },
      }).kind,
    ).toBe('follow_up');
    expect(
      classifyOrchestratorSessionMessage({
        text: '再做一件事',
        activeRun: { runId: 'run-a', status: 'passed' },
      }).kind,
    ).toBe('create_task');
  });
});

describe('M4-G1 IM boundaries', () => {
  it('accepts only active, restricted human issued tokens as bindings', () => {
    const hub = openHubDatabase({ dbPath: join(createTempDir(), 'hub.sqlite') });
    try {
      const owner = createOwnerLocalPrincipal();
      const ownerSession = createOwnerSessionPrincipal(hub);
      const human = issueScopedToken(hub, {
        label: 'human IM',
        scopes: ['read', 'operate'],
        projectIds: ['project-a'],
        issuer: ownerSession.principal,
      });
      expect(() =>
        bindImAccount(hub, {
          channel: 'lark',
          externalUserId: 'ou_human',
          principalId: human.principal.id,
          actor: owner,
        }),
      ).not.toThrow();
      const multiProjectHuman = issueScopedToken(hub, {
        label: 'multi project IM',
        scopes: ['operate'],
        projectIds: ['*'],
        issuer: ownerSession.principal,
      });
      expect(() =>
        bindImAccount(hub, {
          channel: 'lark',
          externalUserId: 'ou_multi',
          principalId: multiProjectHuman.principal.id,
          actor: owner,
        }),
      ).not.toThrow();

      const worker = issueWorkerPrincipal(hub, {
        label: 'worker',
        projectIds: ['project-a'],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        createdByPrincipalId: owner.id,
      });
      expect(() =>
        bindImAccount(hub, {
          channel: 'lark',
          externalUserId: 'ou_worker',
          principalId: worker.principal.id,
          actor: owner,
        }),
      ).toThrow(/IM_BINDING_PRINCIPAL_FORBIDDEN/u);
      hub
        .prepare(
          `insert into hub_projects (id, name, repo_path, status, last_checked_at, created_at, updated_at)
         values ('project-a', 'Project A', ?, 'available', ?, ?, ?)`,
        )
        .run(
          join(hub.filenamePath, '..'),
          new Date().toISOString(),
          new Date().toISOString(),
          new Date().toISOString(),
        );
      const orchestrator = issueOrchestratorPrincipal(hub, {
        label: 'orchestrator',
        projectIds: ['project-a'],
        issuer: owner,
      });
      expect(() =>
        bindImAccount(hub, {
          channel: 'lark',
          externalUserId: 'ou_orchestrator',
          principalId: orchestrator.principal.id,
          actor: owner,
        }),
      ).toThrow(/IM_BINDING_PRINCIPAL_FORBIDDEN/u);

      const revoked = issueScopedToken(hub, {
        label: 'revoked IM',
        scopes: ['read', 'operate'],
        projectIds: ['project-a'],
        issuer: ownerSession.principal,
      });
      bindImAccount(hub, {
        channel: 'lark',
        externalUserId: 'ou_revoked',
        principalId: revoked.principal.id,
        actor: owner,
      });
      revokeHubPrincipal(hub, revoked.principal.id, owner);
      expect(
        resolveBoundImPrincipal(hub, {
          channel: 'lark',
          externalUserId: 'ou_revoked',
          externalChatId: null,
          chatType: 'p2p',
        }),
      ).toBeNull();

      const bound = resolveBoundImPrincipal(hub, {
        channel: 'lark',
        externalUserId: 'ou_human',
        externalChatId: null,
        chatType: 'p2p',
      });
      expect(bound?.principal.id).toBe(human.principal.id);
    } finally {
      hub.close();
    }
  });

  it('parses /answer and explicit /run separately from natural language', () => {
    expect(parseImCommandText('/answer run_1 q_2 Use the safer option')).toEqual({
      kind: 'answer',
      runId: 'run_1',
      questionId: 'q_2',
      answerText: 'Use the safer option',
    });
    expect(parseImCommandText('/run --project proj-a Build a report')).toMatchObject({
      kind: 'run',
      explicit: true,
      projectId: 'proj-a',
      prompt: 'Build a report',
    });
    expect(parseImCommandText('Build a report')).toEqual({
      kind: 'message',
      text: 'Build a report',
    });
  });

  it('hard-denies text and stale card blueprint confirmations without calling executor', async () => {
    const hub = openHubDatabase({ dbPath: join(createTempDir(), 'hub.sqlite') });
    const owner = createOwnerLocalPrincipal();
    const human = issueScopedToken(hub, {
      label: 'human IM',
      scopes: ['read', 'operate', 'approve'],
      projectIds: ['project-a'],
      issuer: createOwnerSessionPrincipal(hub).principal,
    });
    bindImAccount(hub, {
      channel: 'lark',
      externalUserId: 'ou_human',
      principalId: human.principal.id,
      actor: owner,
    });
    const binding = resolveBoundImPrincipal(hub, {
      channel: 'lark',
      externalUserId: 'ou_human',
      externalChatId: null,
      chatType: 'p2p',
    })!.binding;
    upsertImTaskRoute(hub, {
      projectId: 'project-a',
      runId: 'run-a',
      channel: 'lark',
      chatId: 'chat-a',
      bindingId: binding.id,
    });
    const card = {
      projectId: 'project-a',
      projectName: 'A',
      runId: 'run-a',
      title: 'Task',
      status: 'paused',
      summaryMarkdown: 'Awaiting blueprint',
      webDeepLink: 'https://tekon.local',
      decisionVersion: 3,
    };
    const executor: ImCommandExecutor = {
      async listTasks() {
        return [];
      },
      async getStatusCard() {
        return card;
      },
      async startTask() {
        return card;
      },
      async pauseTask() {
        return card;
      },
      async resumeTask() {
        return card;
      },
      async approveCheckpoint() {
        return card;
      },
      async steerTask() {
        return card;
      },
      buildWebDeepLink(_runId, projectId, view) {
        return `https://tekon.local/?project=${projectId}&task=run-a&view=${view}`;
      },
    };

    const router = createImCommandRouter({ hubDb: hub, executor });
    try {
      const textResult = await router.handleMessage({
        channel: 'lark',
        eventId: 'ev-a',
        messageId: 'msg-a',
        chatId: 'chat-a',
        chatType: 'p2p',
        senderUserId: 'ou_human',
        text: '/approve-plan run-a v3',
        timestamp: new Date().toISOString(),
      });
      expect(textResult).toMatchObject({ ok: false, deniedCode: 'IM_HIGH_RISK_FORBIDDEN' });
      expect(textResult.text).toContain('project=project-a');
      expect(textResult.text).toContain('view=console');

      const cardResult = await router.handleCardAction({
        channel: 'lark',
        eventId: 'card-a',
        messageId: 'msg-card',
        chatId: 'chat-a',
        chatType: 'p2p',
        operatorUserId: 'ou_human',
        action: 'task.confirmBlueprint',
        runId: 'run-a',
        projectId: 'project-a',
        decisionVersion: 3,
      });
      expect(cardResult).toMatchObject({ ok: false, deniedCode: 'IM_HIGH_RISK_FORBIDDEN' });
      const workerDenied = await router.handleCardAction({
        channel: 'lark',
        eventId: 'card-b',
        messageId: 'msg-card',
        chatId: 'chat-a',
        chatType: 'p2p',
        operatorUserId: 'ou_human',
        action: 'worker.approveCrossBoundary',
        runId: 'run-a',
        projectId: 'project-a',
      });
      expect(workerDenied).toMatchObject({
        ok: false,
        deniedCode: 'IM_HIGH_RISK_FORBIDDEN',
        text: expect.stringContaining('view=nodes'),
      });
      expect(
        listHubAuditEvents(hub).filter((event) => event.type === 'hub.im.high_risk_denied'),
      ).toHaveLength(3);
      expect(verifyHubAuditChain(hub).valid).toBe(true);
    } finally {
      hub.close();
    }
  });
});
