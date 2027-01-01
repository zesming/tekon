import { randomBytes } from 'node:crypto';

import type { TekonDatabase } from '../db/connection.js';
import { TekonDomainError } from '../workflow/errors.js';
import { redactSecrets } from '../security/secrets.js';

export type OrchestratorSessionSurface = 'web' | 'pwa' | 'im_lark' | 'im_generic' | 'cli';
export type OrchestratorSessionStatus = 'active' | 'archived';
export type OrchestratorTurnRole = 'user' | 'orchestrator' | 'system';

export interface OrchestratorSessionRecord {
  id: string;
  projectId: string;
  ownerPrincipalId: string;
  activeRunId: string | null;
  surface: OrchestratorSessionSurface;
  imChannel: string | null;
  imChatId: string | null;
  imBindingId: string | null;
  title: string;
  status: OrchestratorSessionStatus;
  createdAt: string;
  updatedAt: string;
}

export interface OrchestratorTurnRecord {
  id: string;
  sessionId: string;
  seq: number;
  role: OrchestratorTurnRole;
  surface: OrchestratorSessionSurface;
  actorPrincipalId: string | null;
  linkedRunId: string | null;
  intentKind: string | null;
  content: string;
  metadata: Record<string, string | number | boolean | string[]>;
  createdAt: string;
}

function newId(prefix: 'osess_' | 'oturn_'): string {
  return `${prefix}${randomBytes(6).toString('hex')}`;
}

function redactAndLimit(value: string, maxLength: number): string {
  return redactSecrets(value).content.slice(0, maxLength);
}

function mapSession(row: Record<string, unknown>): OrchestratorSessionRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    ownerPrincipalId: String(row.owner_principal_id),
    activeRunId: row.active_run_id == null ? null : String(row.active_run_id),
    surface: String(row.surface) as OrchestratorSessionSurface,
    imChannel: row.im_channel == null ? null : String(row.im_channel),
    imChatId: row.im_chat_id == null ? null : String(row.im_chat_id),
    imBindingId: row.im_binding_id == null ? null : String(row.im_binding_id),
    title: String(row.title),
    status: String(row.status) as OrchestratorSessionStatus,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

const SAFE_METADATA_KEYS = new Set([
  'webDeepLink',
  'runId',
  'deniedCode',
  'targetView',
  'questionId',
  'questionIds',
  'errorCode',
  'action',
]);

function safeMetadata(
  input: Record<string, unknown> | undefined,
): Record<string, string | number | boolean | string[]> {
  const result: Record<string, string | number | boolean | string[]> = {};
  if (!input) return result;
  for (const [key, value] of Object.entries(input)) {
    if (!SAFE_METADATA_KEYS.has(key)) continue;
    if (typeof value === 'string') {
      result[key] = redactAndLimit(value, 1_024);
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      result[key] = value;
    } else if (typeof value === 'boolean') {
      result[key] = value;
    } else if (key === 'questionIds' && Array.isArray(value)) {
      result[key] = value
        .filter((item): item is string => typeof item === 'string')
        .slice(0, 20)
        .map((item) => redactAndLimit(item, 120));
    }
  }
  return result;
}

export function createOrReuseOrchestratorSession(
  db: TekonDatabase,
  input: {
    projectId: string;
    ownerPrincipalId: string;
    surface: OrchestratorSessionSurface;
    title?: string;
    activeRunId?: string | null;
    imChannel?: string | null;
    imChatId?: string | null;
    imBindingId?: string | null;
    reuseActive?: boolean;
  },
): { session: OrchestratorSessionRecord; created: boolean } {
  if (!input.projectId.trim() || !input.ownerPrincipalId.trim()) {
    throw new TekonDomainError(
      'ORCHESTRATOR_SESSION_INPUT_INVALID',
      '会话必须关联项目和主体。',
      400,
    );
  }
  const isImSession = Boolean(input.imChannel && input.imChatId);
  if (Boolean(input.imChannel) !== Boolean(input.imChatId)) {
    throw new TekonDomainError(
      'ORCHESTRATOR_SESSION_INPUT_INVALID',
      'IM 会话必须同时提供渠道和聊天 ID。',
      400,
    );
  }
  const now = new Date().toISOString();
  if (input.reuseActive) {
    const existing = isImSession
      ? (db
          .prepare(
            `select * from hub_orchestrator_sessions
           where project_id = ? and im_channel = ? and im_chat_id = ? and status = 'active'
           order by updated_at desc, rowid desc limit 1`,
          )
          .get(input.projectId, input.imChannel, input.imChatId) as
          | Record<string, unknown>
          | undefined)
      : (db
          .prepare(
            `select * from hub_orchestrator_sessions
           where project_id = ? and owner_principal_id = ? and im_chat_id is null and status = 'active'
           order by updated_at desc, rowid desc limit 1`,
          )
          .get(input.projectId, input.ownerPrincipalId) as Record<string, unknown> | undefined);
    if (existing) {
      const session = mapSession(existing);
      if (input.activeRunId) {
        db.prepare(
          'update hub_orchestrator_sessions set active_run_id = ?, updated_at = ? where id = ?',
        ).run(input.activeRunId, now, session.id);
        session.activeRunId = input.activeRunId;
        session.updatedAt = now;
      }
      return { session, created: false };
    }
  }
  const session: OrchestratorSessionRecord = {
    id: newId('osess_'),
    projectId: input.projectId,
    ownerPrincipalId: input.ownerPrincipalId,
    activeRunId: input.activeRunId ?? null,
    surface: input.surface,
    imChannel: isImSession ? input.imChannel! : null,
    imChatId: isImSession ? input.imChatId! : null,
    imBindingId: input.imBindingId ?? null,
    title: redactAndLimit(input.title?.trim() || '主控会话', 120),
    status: 'active',
    createdAt: now,
    updatedAt: now,
  };
  db.prepare(
    `insert into hub_orchestrator_sessions
     (id, project_id, owner_principal_id, active_run_id, surface, im_channel, im_chat_id,
      im_binding_id, title, status, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    session.id,
    session.projectId,
    session.ownerPrincipalId,
    session.activeRunId,
    session.surface,
    session.imChannel,
    session.imChatId,
    session.imBindingId,
    session.title,
    session.status,
    session.createdAt,
    session.updatedAt,
  );
  return { session, created: true };
}

export function listOrchestratorSessions(
  db: TekonDatabase,
  input: {
    projectId: string;
    ownerPrincipalId?: string;
    imChannel?: string;
    imChatId?: string;
    runId?: string;
    status?: OrchestratorSessionStatus;
    limit?: number;
  },
): OrchestratorSessionRecord[] {
  const clauses = ['project_id = ?'];
  const values: Array<string | number> = [input.projectId];
  if (input.ownerPrincipalId) {
    clauses.push('owner_principal_id = ?', 'im_chat_id is null');
    values.push(input.ownerPrincipalId);
  } else if (input.imChannel && input.imChatId) {
    clauses.push('im_channel = ?', 'im_chat_id = ?');
    values.push(input.imChannel, input.imChatId);
  } else {
    throw new TekonDomainError(
      'ORCHESTRATOR_SESSION_ACCESS_REQUIRED',
      '需要会话主体或 IM 聊天范围。',
      403,
    );
  }
  if (input.runId) {
    clauses.push('active_run_id = ?');
    values.push(input.runId);
  }
  if (input.status) {
    clauses.push('status = ?');
    values.push(input.status);
  }
  const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 20)));
  const rows = db
    .prepare(
      `select * from hub_orchestrator_sessions where ${clauses.join(' and ')}
     order by updated_at desc, rowid desc limit ?`,
    )
    .all(...values, limit) as Array<Record<string, unknown>>;
  return rows.map(mapSession);
}

function assertSessionAccess(
  session: OrchestratorSessionRecord,
  input: { projectId: string; ownerPrincipalId?: string; imChannel?: string; imChatId?: string },
): void {
  if (session.projectId !== input.projectId) {
    throw new TekonDomainError('PROJECT_ACCESS_DENIED', '会话不属于当前授权项目。', 403);
  }
  const ownerAccess = Boolean(
    input.ownerPrincipalId &&
    session.imChatId === null &&
    session.ownerPrincipalId === input.ownerPrincipalId,
  );
  const imAccess = Boolean(
    input.imChannel &&
    input.imChatId &&
    session.imChannel === input.imChannel &&
    session.imChatId === input.imChatId,
  );
  if (!ownerAccess && !imAccess) {
    throw new TekonDomainError('PROJECT_ACCESS_DENIED', '当前主体无权访问此会话。', 403);
  }
}

export function getOrchestratorSessionWithTurns(
  db: TekonDatabase,
  input: {
    sessionId?: string;
    projectId: string;
    ownerPrincipalId?: string;
    imChannel?: string;
    imChatId?: string;
    runId?: string;
    turnLimit?: number;
  },
): {
  session: OrchestratorSessionRecord | null;
  turns: OrchestratorTurnRecord[];
  totalTurns: number;
  truncated: boolean;
} {
  let session: OrchestratorSessionRecord | null = null;
  if (input.sessionId) {
    const row = db
      .prepare('select * from hub_orchestrator_sessions where id = ?')
      .get(input.sessionId) as Record<string, unknown> | undefined;
    if (!row) return { session: null, turns: [], totalTurns: 0, truncated: false };
    session = mapSession(row);
    assertSessionAccess(session, input);
    if (input.runId && session.activeRunId !== input.runId) {
      return { session: null, turns: [], totalTurns: 0, truncated: false };
    }
  } else {
    const sessions = listOrchestratorSessions(db, {
      projectId: input.projectId,
      ownerPrincipalId: input.ownerPrincipalId,
      imChannel: input.imChannel,
      imChatId: input.imChatId,
      runId: input.runId,
      status: 'active',
      limit: 1,
    });
    session = sessions[0] ?? null;
  }
  if (!session) return { session: null, turns: [], totalTurns: 0, truncated: false };
  const totalRow = db
    .prepare('select count(*) as count from hub_orchestrator_turns where session_id = ?')
    .get(session.id) as { count: number };
  const totalTurns = Number(totalRow.count);
  const turnLimit = Math.max(1, Math.min(200, Math.floor(input.turnLimit ?? 60)));
  const rows = db
    .prepare(
      `select * from hub_orchestrator_turns where session_id = ?
     order by seq desc limit ?`,
    )
    .all(session.id, turnLimit) as Array<Record<string, unknown>>;
  const turns = rows.reverse().map(
    (row): OrchestratorTurnRecord => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      seq: Number(row.seq),
      role: String(row.role) as OrchestratorTurnRole,
      surface: String(row.surface) as OrchestratorSessionSurface,
      actorPrincipalId: row.actor_principal_id == null ? null : String(row.actor_principal_id),
      linkedRunId: row.linked_run_id == null ? null : String(row.linked_run_id),
      intentKind: row.intent_kind == null ? null : String(row.intent_kind),
      content: String(row.content),
      metadata: JSON.parse(String(row.metadata_json ?? '{}')) as OrchestratorTurnRecord['metadata'],
      createdAt: String(row.created_at),
    }),
  );
  return { session, turns, totalTurns, truncated: totalTurns > turns.length };
}

export function attachRunToOrchestratorSession(
  db: TekonDatabase,
  input: {
    sessionId: string;
    projectId: string;
    runId: string;
    ownerPrincipalId?: string;
    imChannel?: string;
    imChatId?: string;
  },
): OrchestratorSessionRecord {
  const row = db
    .prepare('select * from hub_orchestrator_sessions where id = ?')
    .get(input.sessionId) as Record<string, unknown> | undefined;
  if (!row) throw new TekonDomainError('ORCHESTRATOR_SESSION_NOT_FOUND', '未找到主控会话。', 404);
  const session = mapSession(row);
  assertSessionAccess(session, input);
  const now = new Date().toISOString();
  db.prepare(
    'update hub_orchestrator_sessions set active_run_id = ?, updated_at = ? where id = ?',
  ).run(input.runId, now, input.sessionId);
  return { ...session, activeRunId: input.runId, updatedAt: now };
}

export function appendOrchestratorTurn(
  db: TekonDatabase,
  input: {
    sessionId: string;
    role: OrchestratorTurnRole;
    surface: OrchestratorSessionSurface;
    actorPrincipalId?: string | null;
    linkedRunId?: string | null;
    intentKind?: string | null;
    content: string;
    metadata?: Record<string, unknown>;
    updateActiveRun?: boolean;
  },
): OrchestratorTurnRecord {
  const turnId = newId('oturn_');
  const createdAt = new Date().toISOString();
  const content = redactAndLimit(input.content, 8_192);
  const metadata = safeMetadata(input.metadata);
  const metadataJson = redactAndLimit(JSON.stringify(metadata), 8_192);
  const insert = db.transaction(() => {
    const session = db
      .prepare('select id from hub_orchestrator_sessions where id = ?')
      .get(input.sessionId);
    if (!session)
      throw new TekonDomainError('ORCHESTRATOR_SESSION_NOT_FOUND', '未找到主控会话。', 404);
    const row = db
      .prepare(
        'select coalesce(max(seq), 0) + 1 as next_seq from hub_orchestrator_turns where session_id = ?',
      )
      .get(input.sessionId) as { next_seq: number };
    const seq = Number(row.next_seq);
    db.prepare(
      `insert into hub_orchestrator_turns
       (id, session_id, seq, role, surface, actor_principal_id, linked_run_id, intent_kind,
        content, metadata_json, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      turnId,
      input.sessionId,
      seq,
      input.role,
      input.surface,
      input.actorPrincipalId ?? null,
      input.linkedRunId ?? null,
      input.intentKind ?? null,
      content,
      metadataJson,
      createdAt,
    );
    if (input.linkedRunId && input.updateActiveRun !== false) {
      db.prepare(
        'update hub_orchestrator_sessions set active_run_id = ?, updated_at = ? where id = ?',
      ).run(input.linkedRunId, createdAt, input.sessionId);
    } else {
      db.prepare('update hub_orchestrator_sessions set updated_at = ? where id = ?').run(
        createdAt,
        input.sessionId,
      );
    }
    return seq;
  });
  const seq = insert.immediate();
  return {
    id: turnId,
    sessionId: input.sessionId,
    seq,
    role: input.role,
    surface: input.surface,
    actorPrincipalId: input.actorPrincipalId ?? null,
    linkedRunId: input.linkedRunId ?? null,
    intentKind: input.intentKind ?? null,
    content,
    metadata,
    createdAt,
  };
}

export interface OrchestratorSessionQuestion {
  id: string;
  questionText: string;
  options?: string[];
  expiresAt?: string | null;
}

export type OrchestratorSessionIntent =
  | { kind: 'high_risk_redirect'; action: string; targetView: 'delivery' | 'nodes' | 'console' }
  | {
      kind: 'checkpoint_reminder';
      action?: 'task.confirmBlueprint' | 'task.approveCheckpoint';
      targetView: 'console';
    }
  | { kind: 'question_disambiguation'; questionIds: string[] }
  | { kind: 'question_pending'; questionIds: string[] }
  | { kind: 'question_unavailable'; questionId: string }
  | { kind: 'answer_too_long'; questionId: string }
  | { kind: 'answer_question'; questionId: string; answerText: string }
  | { kind: 'status_query'; targetView?: 'delivery' }
  | { kind: 'pause_run'; runId: string }
  | { kind: 'resume_run'; runId: string; resumeMode: 'user_pause' }
  | { kind: 'resume_unavailable' }
  | { kind: 'replan_blueprint'; runId: string; instruction: string }
  | { kind: 'create_task'; prompt: string }
  | { kind: 'follow_up'; runId: string; prompt: string }
  | { kind: 'steer_run'; runId: string; note: string }
  | { kind: 'no_active_run' };

function normalizeIntentText(text: string): string {
  return text
    .trim()
    .replace(/[。.!！?？]+$/u, '')
    .trim();
}

function matchHighRiskAction(
  value: string,
): { action: string; targetView: 'delivery' | 'nodes' | 'console' } | null {
  const polite = String.raw`(?:(?:请|麻烦|帮我|请帮我|直接|立即|自动)\s*){0,4}`;
  if (
    new RegExp(
      String.raw`^${polite}(?:创建|发起|新建|提交|open|create)\s*(?:一个\s*)?pr\b`,
      'iu',
    ).test(value)
  ) {
    return { action: 'delivery.createPr', targetView: 'delivery' };
  }
  if (
    new RegExp(String.raw`^${polite}(?:执行\s*)?(?:git\s+)?push(?:\s+\S+){0,2}$`, 'iu').test(
      value,
    ) ||
    /^(?:(?:请|麻烦|帮我|请帮我|直接|立即|自动)\s*){0,4}推送(?:代码|分支|到远端)(?:\s+\S+)?$/iu.test(
      value,
    )
  ) {
    return { action: 'delivery.push', targetView: 'delivery' };
  }
  if (
    new RegExp(
      String.raw`^${polite}(?:合并|合入|merge)\s*(?:(?:当前|这个|该|此)\s*|[\w./-]+\s+)?(?:分支|branch\b|pr\b|(?:到|into\s+)?\s*(?:main\b|master\b|主干|主分支))`,
      'iu',
    ).test(value)
  ) {
    return { action: 'delivery.merge', targetView: 'delivery' };
  }
  if (
    new RegExp(
      String.raw`^${polite}(?:上线|发布到生产|部署到生产|deploy(?:\s+to\s+production)?)$`,
      'iu',
    ).test(value)
  ) {
    return { action: 'delivery.deploy', targetView: 'delivery' };
  }
  if (
    new RegExp(
      String.raw`^${polite}(?:批准|同意|放行|approve)\s*(?:跨边界|跨信任域|远端\s*worker|worker|cross[- ]?boundary)`,
      'iu',
    ).test(value)
  ) {
    return { action: 'worker.approveCrossBoundary', targetView: 'nodes' };
  }
  if (
    new RegExp(String.raw`^${polite}(?:放宽|提高|取消|覆盖|override)\s*(?:预算|budget)`, 'iu').test(
      value,
    )
  ) {
    return { action: 'task.updateBudget', targetView: 'console' };
  }
  if (
    /^(?:danger[-_ ]full[-_ ]access|(?:请|麻烦|帮我|直接|立即)?\s*(?:打开|进入)\s*(?:逃生舱|本地\s*ide))$/iu.test(
      value,
    )
  ) {
    return { action: 'escape.open', targetView: 'console' };
  }
  return null;
}

function openQuestions(
  questions: OrchestratorSessionQuestion[] | undefined,
  now: number,
): OrchestratorSessionQuestion[] {
  return (questions ?? []).filter((question) => {
    if (!question.expiresAt) return true;
    const expiry = Date.parse(question.expiresAt);
    return Number.isFinite(expiry) && expiry > now;
  });
}

export function classifyOrchestratorSessionMessage(input: {
  text: string;
  activeRun: null | {
    runId: string;
    status: string;
    pauseReason?: string | null;
    decisionVersion?: number;
    openQuestions?: OrchestratorSessionQuestion[];
  };
  explicitMode?: 'auto' | 'new_task' | 'follow_up';
  replyToQuestionId?: string;
}): OrchestratorSessionIntent {
  const rawText = input.text.trim();
  const text = normalizeIntentText(rawText);
  const lower = text.toLocaleLowerCase();
  const activeRun = input.activeRun;
  const goalPrefix = /^(?:新建任务|发起任务)\s*[:：]\s*/u.exec(rawText);
  const goal = goalPrefix ? rawText.slice(goalPrefix[0].length) : rawText;
  const actionText = goalPrefix ? normalizeIntentText(goal) : text;
  const highRisk = matchHighRiskAction(actionText);
  if (highRisk) return { kind: 'high_risk_redirect', ...highRisk };

  const blueprintApproval =
    /^(?:(?:请|麻烦|帮我|请帮我|直接|自动)\s*){0,4}(?:确认|批准|同意|通过)\s*(?:当前|这个|该|此|这份)?\s*(?:蓝图|计划|执行计划|blueprint)(?:$|[\s，。！？:：])/iu.test(
      actionText,
    );
  if (blueprintApproval)
    return { kind: 'checkpoint_reminder', action: 'task.confirmBlueprint', targetView: 'console' };
  const checkpointApproval =
    /^(?:(?:请|麻烦|帮我|请帮我|直接|自动)\s*){0,4}(?:(?:直接\s*)?批准|同意|通过|确认)(?:继续)?\s*(?:(?:当前|这个|该|此|这个任务的)?\s*(?:检查点|确认点|checkpoint))?(?:$|[\s，。！？:：])/iu.test(
      actionText,
    );
  if (checkpointApproval)
    return { kind: 'checkpoint_reminder', action: 'task.approveCheckpoint', targetView: 'console' };

  if (input.explicitMode === 'new_task' || goalPrefix) {
    return { kind: 'create_task', prompt: goal || rawText };
  }

  const questions = openQuestions(activeRun?.openQuestions, Date.now());
  const explicitQuestion = input.replyToQuestionId?.trim();
  const answerPrefix = /^(?:答复|回复|回答|answer)\s*[:：]\s*/iu.exec(text);
  const answerText = answerPrefix ? rawText.slice(answerPrefix[0].length).trim() : rawText;
  const answer = (questionId: string): OrchestratorSessionIntent =>
    answerText.length > 4_000
      ? { kind: 'answer_too_long', questionId }
      : { kind: 'answer_question', questionId, answerText };
  if (explicitQuestion) {
    return questions.some((question) => question.id === explicitQuestion)
      ? answer(explicitQuestion)
      : { kind: 'question_unavailable', questionId: explicitQuestion };
  }
  const questionIds = questions.map((question) => question.id);
  if (answerPrefix) {
    if (!questions.length) return { kind: 'question_pending', questionIds };
    if (questions.length > 1) return { kind: 'question_disambiguation', questionIds };
    return answer(questions[0]!.id);
  }
  const statusQuery =
    /^(?:状态|进度|做到哪(?:了)?|预算|节点(?:状态)?|查看状态|查看进度|status|progress|workers?)$/iu.test(
      text,
    ) ||
    /^(?:请问|查看)?(?:当前进度|现在状态|预算用了多少|目前做到哪)(?:如何|怎么样|是多少|是什么|到哪[里儿]?)?了?$/u.test(
      text,
    );
  if (statusQuery)
    return {
      kind: 'status_query',
      ...(activeRun && ['passed', 'failed', 'cancelled'].includes(activeRun.status)
        ? { targetView: 'delivery' as const }
        : {}),
    };
  if (/^(?:暂停|pause)$/iu.test(text)) {
    if (activeRun?.status === 'running') return { kind: 'pause_run', runId: activeRun.runId };
    return activeRun
      ? { kind: 'checkpoint_reminder', targetView: 'console' }
      : { kind: 'no_active_run' };
  }
  if (/^(?:恢复|继续执行|resume)$/iu.test(text)) {
    if (!activeRun || activeRun.status !== 'paused') return { kind: 'resume_unavailable' };
    if (activeRun.pauseReason === 'user_pause')
      return { kind: 'resume_run', runId: activeRun.runId, resumeMode: 'user_pause' };
    return { kind: 'checkpoint_reminder', targetView: 'console' };
  }

  if (questions.length > 0) {
    const exactOption = questions.some((question) =>
      question.options?.some((option) => option.trim().toLocaleLowerCase() === lower),
    );
    if (!exactOption) return { kind: 'question_pending', questionIds };
    if (questions.length > 1) return { kind: 'question_disambiguation', questionIds };
    return answer(questions[0]!.id);
  }

  if (activeRun?.status === 'paused' && activeRun.pauseReason === 'blueprint_review') {
    if (/^(?:重新规划|调整计划|修改步骤|replan)\s*[:：]?/iu.test(text)) {
      const rawInstruction = rawText
        .replace(/^(?:重新规划|调整计划|修改步骤|replan)\s*[:：]?\s*/iu, '')
        .trim();
      return {
        kind: 'replan_blueprint',
        runId: activeRun.runId,
        instruction: rawInstruction || rawText,
      };
    }
    return { kind: 'checkpoint_reminder', targetView: 'console' };
  }

  if (!activeRun || ['failed', 'cancelled'].includes(activeRun.status)) {
    return { kind: 'create_task', prompt: rawText };
  }
  if (activeRun.status === 'passed') {
    if (input.explicitMode === 'follow_up' || /^(?:追问|继续问|follow-up)\s*[:：]/iu.test(text)) {
      return {
        kind: 'follow_up',
        runId: activeRun.runId,
        prompt: rawText.replace(/^(?:追问|继续问|follow-up)\s*[:：]\s*/iu, '').trim() || rawText,
      };
    }
    return { kind: 'create_task', prompt: rawText };
  }
  if (activeRun.status === 'running' || activeRun.status === 'paused') {
    return { kind: 'steer_run', runId: activeRun.runId, note: rawText };
  }
  return { kind: 'no_active_run' };
}
