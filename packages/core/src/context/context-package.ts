import { createHash } from 'node:crypto';

import type { NodeContextMode, NodeWorkspace } from '../types/domain.js';
import type { InjectedSkillEntry } from '../tools/skill-registry.js';

export const DEFAULT_RESUME_TTL_MS = 5 * 60 * 1000;

export interface ContextDocEntry {
  id: string;
  docKey: string;
  title: string;
  version: number;
  sourceNodeId: string | null;
  pinned: boolean;
  summary: string;
  delivery: 'full' | 'index';
  filePath?: string;
  sha256?: string;
  createdAt?: string;
  content?: string;
}

export interface ContextGeneralEntry {
  id: string;
  kind:
    | 'goal'
    | 'handoff'
    | 'constraint'
    | 'rework_feedback'
    | 'compaction_summary'
    | 'followup'
    | 'human_answer';
  nodeId: string | null;
  content: string;
  status: 'active' | 'queued_next' | 'compacted' | 'superseded';
  attemptGeneration?: number;
  createdAt: string;
}

export interface ContextArchiveEntry {
  id: string;
  nodeId: string | null;
  kind: 'private_trace' | 'doc_snapshot' | 'compacted_history';
  title: string;
  summary: string;
  filePath: string;
  byteSize: number;
  mounted: boolean;
  createdAt: string;
  content?: string;
}

export type ResumeDisabledReason =
  | 'default_stateless'
  | 'user_reset'
  | 'worktree_isolated'
  | 'match_key_mismatch'
  | 'ttl_expired'
  | 'session_invalidated'
  | 'no_thread_id';

export interface SessionReuseProjection {
  mode: 'new' | 'isolated' | 'reuse' | 'reset';
  anchorNodeId?: string;
  anchorNodeOrder?: number;
  providerThreadId?: string;
  lastDeliveredAt?: string;
  resumeDisabledReason?: ResumeDisabledReason;
  cacheReusePercent?: number;
  windowPercent: number;
  windowTokens: number;
  windowLimit: number;
}

/**
 * Single Source of Truth for both:
 * 1. Exact prompt assembly fed into an AgentAdapter during execution;
 * 2. Context Inspector Drawer (`context.inspectNode`) shown to the user.
 */
export interface NodeContextPackage {
  runId: string;
  nodeId: string;
  nodeName: string;
  roleId: string;
  driver: string;
  model: string;
  effort: string;
  contextMode: NodeContextMode;
  session: SessionReuseProjection;
  generalEntries: ContextGeneralEntry[];
  queuedConstraints: ContextGeneralEntry[];
  documents: ContextDocEntry[];
  isolatedArchives: ContextArchiveEntry[];
  mountedArchives: ContextArchiveEntry[];
  injectedSkills?: InjectedSkillEntry[];
}

export interface BuildNodeContextInput {
  runId: string;
  nodeId: string;
  nodeName: string;
  nodeIndex: number;
  roleId: string;
  driver: string;
  model: string;
  effort: string;
  workspaceMode?: NodeWorkspace;
  systemPromptHash?: string;
  contextMode: NodeContextMode;
  roleIsolated: boolean;
  previousNodeId: string | null;
  resumeTtlMs?: number;
  nowMs?: number;
  sameRoleAnchor?: {
    nodeId: string;
    nodeOrder: number;
    providerThreadId?: string;
    reuseMode: 'reuse' | 'reset';
    matchKey?: string;
    lastUsedAt?: string;
    lastDeliveredAt?: string;
    invalidated?: boolean;
    cacheReusePercent?: number;
    windowTokens: number;
    windowLimit: number;
  };
  generalEntries: ContextGeneralEntry[];
  allLatestDocs: Array<{
    id: string;
    docKey: string;
    title: string;
    version: number;
    sourceNodeId: string | null;
    pinned: boolean;
    summary: string;
    filePath?: string;
    sha256?: string;
    createdAt?: string;
    content: string;
  }>;
  archives: ContextArchiveEntry[];
  windowTokens?: number;
  windowLimit?: number;
}

export function hashSystemPrompt(systemPrompt: string): string {
  return createHash('sha256').update(systemPrompt.trim()).digest('hex').slice(0, 16);
}

export function computeSessionMatchKey(input: {
  driver: string;
  model: string;
  effort: string;
  systemPromptHash?: string;
  workspaceMode?: NodeWorkspace;
}): string {
  return [
    input.driver,
    input.model,
    input.effort,
    input.systemPromptHash ?? 'default',
    input.workspaceMode ?? 'none',
  ].join('|');
}

/**
 * Single decision function for same-role session reuse (P0-A / T1):
 * - Default (`auto` / `full`) is stateless (`reset`) to rely on provider KV prefix cache
 *   without stale thread accumulation or double-input overhead.
 * - Explicit `contextMode === 'reuse'` opts in, unless overridden by `anchorReuseMode === 'reset'`.
 */
export function resolveSameRoleReuseMode(
  contextMode: NodeContextMode,
  anchorReuseMode: 'reuse' | 'reset',
): 'reuse' | 'reset' {
  if (anchorReuseMode === 'reset') return 'reset';
  if (contextMode === 'reuse') return 'reuse';
  return 'reset';
}

/**
 * Pure deterministic context package builder shared identically by execution
 * and UI inspection (Single-Source-of-Truth invariant).
 */
export function buildNodeContextPackage(
  input: BuildNodeContextInput,
): NodeContextPackage {
  const isIsolated = input.contextMode === 'isolated' || input.roleIsolated;
  const nowMs = input.nowMs ?? Date.now();
  const resumeTtlMs = input.resumeTtlMs ?? DEFAULT_RESUME_TTL_MS;

  // Determine session strategy with strict 4-condition eligibility (T1/T2)
  let session: SessionReuseProjection;
  const windowLimit = input.sameRoleAnchor?.windowLimit ?? input.windowLimit ?? 200_000;
  const windowTokens = input.sameRoleAnchor?.windowTokens ?? input.windowTokens ?? 0;
  const windowPercent = Math.min(
    100,
    Math.round((windowTokens / Math.max(1, windowLimit)) * 100),
  );

  if (isIsolated) {
    session = {
      mode: 'isolated',
      windowPercent,
      windowTokens,
      windowLimit,
    };
  } else if (input.sameRoleAnchor) {
    const anchor = input.sameRoleAnchor;
    let mode = resolveSameRoleReuseMode(input.contextMode, anchor.reuseMode);
    let resumeDisabledReason: ResumeDisabledReason | undefined;

    if (mode !== 'reuse') {
      resumeDisabledReason =
        anchor.reuseMode === 'reset' ? 'user_reset' : 'default_stateless';
    } else if (input.workspaceMode === 'worktree') {
      // T2: worktree nodes allocate fresh directories per node; resume is conservatively disabled
      mode = 'reset';
      resumeDisabledReason = 'worktree_isolated';
    } else if (anchor.invalidated) {
      mode = 'reset';
      resumeDisabledReason = 'session_invalidated';
    } else if (!anchor.providerThreadId) {
      mode = 'reset';
      resumeDisabledReason = 'no_thread_id';
    } else {
      // Check match key whenever anchor recorded one (SF-2)
      if (anchor.matchKey) {
        const expectedKey = computeSessionMatchKey({
          driver: input.driver,
          model: input.model,
          effort: input.effort,
          systemPromptHash: input.systemPromptHash,
          workspaceMode: input.workspaceMode,
        });
        if (anchor.matchKey !== expectedKey) {
          mode = 'reset';
          resumeDisabledReason = 'match_key_mismatch';
        }
      }
      // Check TTL when lastUsedAt is available
      if (mode === 'reuse' && anchor.lastUsedAt) {
        const lastUsedMs = Date.parse(anchor.lastUsedAt);
        if (Number.isFinite(lastUsedMs) && nowMs - lastUsedMs > resumeTtlMs) {
          mode = 'reset';
          resumeDisabledReason = 'ttl_expired';
        }
      }
    }

    const reuse = mode === 'reuse';
    session = {
      mode,
      anchorNodeId: anchor.nodeId,
      anchorNodeOrder: anchor.nodeOrder,
      providerThreadId: reuse ? anchor.providerThreadId : undefined,
      lastDeliveredAt: reuse ? anchor.lastDeliveredAt : undefined,
      ...(resumeDisabledReason ? { resumeDisabledReason } : {}),
      cacheReusePercent: reuse ? anchor.cacheReusePercent : undefined,
      windowPercent,
      windowTokens,
      windowLimit,
    };
  } else {
    session = {
      mode: 'new',
      windowPercent,
      windowTokens,
      windowLimit,
    };
  }

  // Active general context vs queued constraints (exclude compacted & superseded)
  // T13: Isolated nodes (e.g. reviewer) never inherit peer handoffs or mounted traces!
  // R4-3: Node-targeted constraints (`kind === 'constraint' && e.nodeId`) stay strictly scoped to their target node!
  const activeGeneral = input.generalEntries.filter((e) => {
    if (e.status !== 'active') return false;
    if (isIsolated && e.kind === 'handoff') return false;
    if (e.kind === 'constraint' && e.nodeId && e.nodeId !== input.nodeId) return false;
    return true;
  });
  const queuedConstraints = input.generalEntries.filter(
    (e) => e.status === 'queued_next',
  );

  // Solidified documents: pinned or direct upstream docs (or contextMode='full') are
  // delivered in full; unpinned attachments & older docs downgrade to index-only (T10).
  const documents: ContextDocEntry[] = input.allLatestDocs.map((doc) => {
    const isDirectUpstream =
      input.previousNodeId !== null && doc.sourceNodeId === input.previousNodeId;
    const delivery: 'full' | 'index' =
      doc.pinned || isDirectUpstream || input.contextMode === 'full'
        ? 'full'
        : 'index';
    return {
      id: doc.id,
      docKey: doc.docKey,
      title: doc.title,
      version: doc.version,
      sourceNodeId: doc.sourceNodeId,
      pinned: doc.pinned,
      summary: doc.summary,
      delivery,
      ...(doc.filePath ? { filePath: doc.filePath } : {}),
      ...(doc.sha256 ? { sha256: doc.sha256 } : {}),
      ...(doc.createdAt ? { createdAt: doc.createdAt } : {}),
      ...(delivery === 'full' ? { content: doc.content } : {}),
    };
  });

  // Deterministic stable prefix sort: pinned first, then docKey lexicographical (KV cache friendly)
  documents.sort((a, b) => {
    const pinDiff = Number(b.pinned) - Number(a.pinned);
    if (pinDiff !== 0) return pinDiff;
    return a.docKey.localeCompare(b.docKey);
  });

  // Private traces and historical archives are strictly isolated unless mounted=true
  // T13: Isolated nodes never inject mounted archives from peer nodes either
  const mountedArchives = isIsolated
    ? []
    : input.archives.filter((a) => a.mounted);
  const isolatedArchives = isIsolated
    ? [...input.archives]
    : input.archives.filter((a) => !a.mounted);

  return {
    runId: input.runId,
    nodeId: input.nodeId,
    nodeName: input.nodeName,
    roleId: input.roleId,
    driver: input.driver,
    model: input.model,
    effort: input.effort,
    contextMode: input.contextMode,
    session,
    generalEntries: activeGeneral,
    queuedConstraints,
    documents,
    isolatedArchives,
    mountedArchives,
  };
}

function renderIndexLine(d: ContextDocEntry): string {
  const meta: string[] = [`${d.docKey} v${d.version}`];
  if (d.filePath) meta.push(`path: \`${d.filePath}\``);
  if (d.sha256) meta.push(`sha256: \`${d.sha256.slice(0, 12)}\``);
  return `- **${d.title}** (${meta.join(', ')})：${d.summary}`;
}

function renderOutputContract(input: {
  pkg: NodeContextPackage;
  overridePrompt?: string;
  docKey?: string;
  expectedDoc?: string;
  readOnlyWorkspace?: boolean;
}): string {
  const { pkg, overridePrompt, docKey, expectedDoc, readOnlyWorkspace } = input;
  const nodeDirectives: string[] = [
    `# 当前节点任务：${pkg.nodeName} (${pkg.nodeId})`,
  ];
  if (overridePrompt?.trim()) {
    nodeDirectives.push(`## 节点补充指令\n${overridePrompt.trim()}`);
  }
  if (docKey) {
    const lines = readOnlyWorkspace
      ? [
          '## 输出契约（Tekon 只读模式）',
          '- 当前节点处于只读沙箱模式：Write / Edit / NotebookEdit 工具已由 Tekon 禁用以保护仓库源码，请勿尝试写文件、创建内部计划文件或通过终端命令写文件。',
          '- 浏览与检索仓库时请优先使用内置只读文件工具（如 `read_file` / `view_file` / `list_dir` / `find_by_name` / `grep_search`），不要调用 `run_command` / `Bash` 等终端命令以免触发无头只读权限拦截。',
          `- 请直接输出本节点的完整固化文档正文（${expectedDoc ?? docKey}，纯 Markdown），Tekon 运行时会自动将其落盘固化为 \`${docKey}.md\`。`,
          '- 请在回复末尾单独附带一个 `tekon-handoff` 专用围栏代码块作为下游交接摘要，格式为：',
          '```tekon-handoff',
          '{"summary":"≤500字核心结论与风险","docTitle":"文档标题","docSummary":"一句话摘要"}',
          '```',
          '- 运行时仅会解析并剥离末尾的 `tekon-handoff` 代码块，不会修改正文中的普通 `json` 代码块；请务必提供实际文档正文，不要只输出交接块。',
          '- 切勿在文档或输出中写入任何真实密钥、Token 或凭据。',
        ]
      : [
          '## 输出契约（Tekon Artifact Protocol）',
          `- 请将本节点的完整固化文档（${expectedDoc ?? docKey}）写入 \`$TEKON_OUTPUT_DIR/${docKey}.md\`（纯 Markdown）。`,
          '- 请将面向下游节点的精炼交接摘要写入 `$TEKON_OUTPUT_DIR/handoff.json`，格式为：`{"summary":"≤500字核心结论与风险","docTitle":"文档标题","docSummary":"一句话摘要"}`。',
          '- 切勿在文档或输出中写入任何真实密钥、Token 或凭据。',
        ];
    nodeDirectives.push(lines.join('\n'));
  } else {
    nodeDirectives.push(
      readOnlyWorkspace
        ? '## 输出契约（Tekon 只读模式）\n- 当前节点处于只读沙箱模式（Write/Edit 已禁用），请勿写文件，直接输出结构化清晰结论即可；如需指定下游交接摘要，可在末尾附带 `tekon-handoff` 代码块。'
        : '## 输出契约\n- 请直接输出结构化清晰结论，并可将精炼交接摘要写入 `$TEKON_OUTPUT_DIR/handoff.json`。',
    );
  }
  return nodeDirectives.join('\n\n');
}

/**
 * Renders the exact prompt text sent to the AgentAdapter from `NodeContextPackage`.
 * - When `pkg.session.mode === 'reuse'` with an active `providerThreadId`, emits a
 *   **Delta Prompt** (only new/updated docs and entries since `lastDeliveredAt` +
 *   current node directive) to avoid duplicating the entire prefix (T1).
 * - Otherwise renders a deterministic, stable-prefix stateless prompt optimized
 *   for provider prompt KV cache.
 * - Private isolated archives (`pkg.isolatedArchives`) are NEVER included.
 */
export function renderNodeContextPrompt(input: {
  pkg: NodeContextPackage;
  systemPrompt: string;
  overridePrompt?: string;
  docKey?: string;
  expectedDoc?: string;
  readOnlyWorkspace?: boolean;
}): string {
  const { pkg, systemPrompt, overridePrompt, docKey, expectedDoc, readOnlyWorkspace } =
    input;

  const isDeltaReuse =
    pkg.session.mode === 'reuse' && Boolean(pkg.session.providerThreadId);

  if (isDeltaReuse) {
    const sections: string[] = [];
    const anchorTs = pkg.session.lastDeliveredAt
      ? Date.parse(pkg.session.lastDeliveredAt)
      : Number.NaN;
    const isAfterAnchor = (ts?: string): boolean => {
      if (!Number.isFinite(anchorTs)) return true;
      if (!ts) return true;
      const parsed = Date.parse(ts);
      return !Number.isFinite(parsed) || parsed > anchorTs;
    };

    const deltaFullDocs = pkg.documents.filter(
      (d) => d.delivery === 'full' && isAfterAnchor(d.createdAt),
    );
    const deltaIndexDocs = pkg.documents.filter(
      (d) => d.delivery === 'index' && isAfterAnchor(d.createdAt),
    );

    if (deltaFullDocs.length > 0) {
      sections.push(
        `# 增量固化文档（自上次会话以来新增/更新）\n\n${deltaFullDocs
          .map(
            (d) =>
              `## ${d.title} (${d.docKey} v${d.version}${d.pinned ? ' · Pin' : ''})\n\n${d.content ?? d.summary}`,
          )
          .join('\n\n---\n\n')}`,
      );
    }

    if (deltaIndexDocs.length > 0) {
      sections.push(
        `# 增量文档索引（按需参考）\n\n${deltaIndexDocs.map(renderIndexLine).join('\n')}`,
      );
    }

    const deltaGeneral = pkg.generalEntries.filter(
      (e) => e.kind !== 'goal' && isAfterAnchor(e.createdAt),
    );
    if (deltaGeneral.length > 0) {
      const labelMap: Record<ContextGeneralEntry['kind'], string> = {
        goal: '目标',
        handoff: '上游交接摘要',
        constraint: '用户补充约束',
        rework_feedback: '打回修改意见',
        compaction_summary: '历史里程碑压缩摘要',
        followup: '后续追问',
        human_answer: '人类答复',
      };
      sections.push(
        `# 增量通用上下文\n\n${deltaGeneral
          .map(
            (e) =>
              `### ${labelMap[e.kind]}${e.nodeId ? ` (${e.nodeId})` : ''}\n${e.content}`,
          )
          .join('\n\n')}`,
      );
    }

    const deltaArchives = pkg.mountedArchives.filter((a) =>
      isAfterAnchor(a.createdAt),
    );
    if (deltaArchives.length > 0) {
      sections.push(
        `# 新增挂载的历史归档\n\n${deltaArchives
          .map((a) => `### ${a.title}\n${a.content ?? a.summary}`)
          .join('\n\n')}`,
      );
    }

    sections.push(
      renderOutputContract({
        pkg,
        overridePrompt,
        docKey,
        expectedDoc,
        readOnlyWorkspace,
      }),
    );

    return sections.join('\n\n---\n\n');
  }

  const sections: string[] = [];

  // 1. Stable prefix: Role system prompt + frozen global Skills
  sections.push(`# 角色设定 (${pkg.roleId})\n\n${systemPrompt.trim()}`);
  if (pkg.injectedSkills && pkg.injectedSkills.length > 0) {
    sections.push(
      `# 角色受控 Skills（稳定前缀）\n\n${pkg.injectedSkills
        .map((sk) => `## ${sk.name} (\`${sk.id}\`)\n\n${sk.contentRedacted}`)
        .join('\n\n---\n\n')}`,
    );
  }

  // 2. Stable prefix: Task goal & pinned documents first (maximizes provider prompt cache)
  const goals = pkg.generalEntries.filter((e) => e.kind === 'goal');
  if (goals.length > 0) {
    sections.push(
      `# 任务目标\n\n${goals.map((g) => g.content).join('\n\n')}`,
    );
  }

  const fullDocs = pkg.documents.filter((d) => d.delivery === 'full');
  const indexDocs = pkg.documents.filter((d) => d.delivery === 'index');

  if (fullDocs.length > 0) {
    sections.push(
      `# 固化文档（全文输入）\n\n${fullDocs
        .map(
          (d) =>
            `## ${d.title} (${d.docKey} v${d.version}${d.pinned ? ' · Pin' : ''})\n\n${d.content ?? d.summary}`,
        )
        .join('\n\n---\n\n')}`,
    );
  }

  if (indexDocs.length > 0) {
    sections.push(
      `# 历史固化文档索引（按需参考）\n\n${indexDocs.map(renderIndexLine).join('\n')}`,
    );
  }

  // 3. Dynamic general context: compaction summary, handoffs, constraints, rework feedback
  const nonGoalGeneral = pkg.generalEntries.filter((e) => e.kind !== 'goal');
  if (nonGoalGeneral.length > 0) {
    const labelMap: Record<ContextGeneralEntry['kind'], string> = {
      goal: '目标',
      handoff: '上游交接摘要',
      constraint: '用户补充约束',
      rework_feedback: '打回修改意见',
      compaction_summary: '历史里程碑压缩摘要',
      followup: '后续追问',
      human_answer: '人类答复',
    };
    sections.push(
      `# 通用上下文（沟通流）\n\n${nonGoalGeneral
        .map(
          (e) =>
            `### ${labelMap[e.kind]}${e.nodeId ? ` (${e.nodeId})` : ''}\n${e.content}`,
        )
        .join('\n\n')}`,
    );
  }

  // 4. Explicitly user-mounted archives ONLY (never isolatedArchives!)
  if (pkg.mountedArchives.length > 0) {
    sections.push(
      `# 用户手动挂载的历史归档\n\n${pkg.mountedArchives
        .map((a) => `### ${a.title}\n${a.content ?? a.summary}`)
        .join('\n\n')}`,
    );
  }

  // 5. Current node task & slim Artifact Protocol
  sections.push(
    renderOutputContract({
      pkg,
      overridePrompt,
      docKey,
      expectedDoc,
      readOnlyWorkspace,
    }),
  );

  return sections.join('\n\n---\n\n');
}
