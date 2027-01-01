import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { getRpcProjectId, rpc } from '../../lib/rpc-client.js';
import { WbIcons } from './AgentIcon.js';

interface DiffFileSummary {
  path: string;
  oldPath?: string;
  status: 'A' | 'M' | 'D' | 'R';
  additions: number;
  deletions: number;
  isBinary: boolean;
  isGenerated: boolean;
  hasSecretWarning: boolean;
}

interface DiffSummary {
  scopeKind: 'run' | 'node' | 'live';
  baseSha: string;
  headSha: string;
  initialBaseCommit?: string | null;
  diffState?: 'no_changes' | 'ready' | 'pending_remote_merge' | 'mixed_partial';
  hasUnmergedRemoteBranches?: boolean;
  liveDigest?: string;
  files: DiffFileSummary[];
  totalAdditions: number;
  totalDeletions: number;
}

interface DiffLine {
  type: 'ctx' | 'add' | 'del';
  oldLine: number | null;
  newLine: number | null;
  text: string;
  secretWarning: boolean;
}

interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

interface DiffFileDetail {
  filePath: string;
  status: 'A' | 'M' | 'D' | 'R';
  isBinary: boolean;
  truncated: boolean;
  totalLines: number;
  hunks: DiffHunk[];
}

interface DiffComment {
  id: string;
  filePath: string;
  side: 'old' | 'new';
  startLine: number;
  endLine: number;
  migratedStartLine?: number | null;
  snippetRedacted: string;
  body: string;
  status: 'draft' | 'open' | 'resolved' | 'migrated' | 'outdated';
}

export function CodeDiffView({
  runId,
  nodes,
  decisionVersion,
  hasActiveWorktree,
  onClose,
  onSubmitted,
  onNotify,
  embedded = false,
}: {
  runId: string;
  nodes: Array<{ id: string; name: string; role: string }>;
  decisionVersion: number;
  hasActiveWorktree: boolean;
  onClose: () => void;
  onSubmitted: () => Promise<void>;
  onNotify: (msg: string) => void;
  embedded?: boolean;
}) {
  const [scopeKind, setScopeKind] = useState<'run' | 'node' | 'live'>(
    hasActiveWorktree ? 'live' : 'run',
  );
  const [scopeNodeId, setScopeNodeId] = useState<string>(nodes[0]?.id ?? '');
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [summary, setSummary] = useState<DiffSummary | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileDetail, setFileDetail] = useState<DiffFileDetail | null>(null);
  const [comments, setComments] = useState<DiffComment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Inline comment composer state
  const [composerAnchor, setComposerAnchor] = useState<{
    side: 'old' | 'new';
    line: number;
    snippet: string;
  } | null>(null);
  const [commentBody, setCommentBody] = useState('');
  const [reworkTargetNodeId, setReworkTargetNodeId] = useState<string>(
    nodes.find((n) => n.role === 'coder')?.id ?? nodes[0]?.id ?? '',
  );
  const [summaryNote, setSummaryNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const loadSeqRef = useRef(0);
  const projectId = getRpcProjectId();
  const activeRun = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeRun.current = runId;
    return () => {
      activeRun.current = null;
      loadSeqRef.current += 1;
    };
  }, [projectId, runId]);
  const isCurrent = () => activeRun.current === runId && getRpcProjectId() === projectId;

  const loadSummaryAndComments = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [sumRes, comRes] = await Promise.all([
        rpc.call('diff.summary', {
          runId,
          scopeKind,
          ...(scopeKind === 'node' && scopeNodeId ? { nodeId: scopeNodeId } : {}),
          ignoreWhitespace,
        }),
        rpc.call('diff.listComments', { runId }),
      ]);
      if (seq !== loadSeqRef.current) return;
      const typedSum = sumRes as unknown as DiffSummary;
      setSummary(typedSum);
      setComments((comRes.comments ?? []) as unknown as DiffComment[]);
      setSelectedFile((prev) => {
        if (prev && typedSum.files.some((f) => f.path === prev)) return prev;
        return typedSum.files[0]?.path ?? null;
      });
    } catch (err) {
      if (seq === loadSeqRef.current) {
        setError(err instanceof Error ? err.message : '加载代码 Diff 失败');
      }
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [runId, scopeKind, scopeNodeId, ignoreWhitespace]);

  useEffect(() => {
    loadSeqRef.current += 1;
    setScopeKind(hasActiveWorktree ? 'live' : 'run');
    setScopeNodeId(nodes[0]?.id ?? '');
    setIgnoreWhitespace(false);
    setSummary(null);
    setSelectedFile(null);
    setFileDetail(null);
    setComments([]);
    setError(null);
    setLoading(true);
    setComposerAnchor(null);
    setCommentBody('');
    setReworkTargetNodeId(nodes.find((node) => node.role === 'coder')?.id ?? nodes[0]?.id ?? '');
    setSummaryNote('');
    setSubmitting(false);
  // This reset is bound to the run identity. The parent may recreate `nodes`
  // on unrelated renders, so those values must not discard an in-progress review.
  }, [runId]);

  useEffect(() => {
    void loadSummaryAndComments();
  }, [loadSummaryAndComments]);

  useEffect(() => {
    if (!selectedFile) {
      setFileDetail(null);
      return;
    }
    let cancelled = false;
    void rpc
      .call('diff.file', {
        runId,
        filePath: selectedFile,
        scopeKind,
        ...(scopeKind === 'node' && scopeNodeId ? { nodeId: scopeNodeId } : {}),
        ignoreWhitespace,
      })
      .then((res) => {
        if (!cancelled) setFileDetail(res as unknown as DiffFileDetail);
      })
      .catch((err) => {
        if (!cancelled) onNotify(err instanceof Error ? err.message : '加载文件 Diff 失败');
      });
    return () => {
      cancelled = true;
    };
  }, [runId, selectedFile, scopeKind, scopeNodeId, ignoreWhitespace, onNotify]);

  async function handleAddDraftComment() {
    if (!composerAnchor || !selectedFile || !summary || !commentBody.trim()) return;
    try {
      await rpc.call('diff.createComment', {
        runId,
        scopeKind,
        nodeId: scopeKind === 'node' ? scopeNodeId : null,
        baseSha: summary.baseSha,
        headSha: summary.headSha,
        liveDigest: summary.liveDigest ?? null,
        filePath: selectedFile,
        side: composerAnchor.side,
        startLine: composerAnchor.line,
        endLine: composerAnchor.line,
        snippet: composerAnchor.snippet,
        body: commentBody.trim(),
      });
      if (!isCurrent()) return;
      setComposerAnchor(null);
      setCommentBody('');
      await loadSummaryAndComments();
      if (isCurrent()) onNotify('已添加行级批注草稿');
    } catch (err) {
      if (isCurrent()) onNotify(err instanceof Error ? err.message : '添加批注失败');
    }
  }

  async function handleDeleteComment(commentId: string) {
    try {
      await rpc.call('diff.deleteComment', { commentId });
      if (isCurrent()) await loadSummaryAndComments();
    } catch (err) {
      if (isCurrent()) onNotify(err instanceof Error ? err.message : '删除失败');
    }
  }

  async function handleResolveComment(commentId: string) {
    try {
      await rpc.call('diff.resolveComment', { commentId });
      if (isCurrent()) await loadSummaryAndComments();
    } catch (err) {
      if (isCurrent()) onNotify(err instanceof Error ? err.message : '标记已解决失败');
    }
  }

  async function handleSubmitReview(action: 'rework' | 'record') {
    if (!summary || !reworkTargetNodeId || submitting) return;
    setSubmitting(true);
    try {
      const idempotencyKey =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? `diffrev-${crypto.randomUUID()}`
          : `diffrev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await rpc.call('diff.submitReview', {
        runId,
        targetNodeId: reworkTargetNodeId,
        scopeKind,
        baseSha: summary.baseSha,
        headSha: summary.headSha,
        liveDigest: summary.liveDigest ?? null,
        action,
        summaryNote: summaryNote.trim() || undefined,
        idempotencyKey,
        expectedDecisionVersion: decisionVersion,
      });
      if (!isCurrent()) return;
      setSummaryNote('');
      await loadSummaryAndComments();
      if (!isCurrent()) return;
      await onSubmitted();
      if (!isCurrent()) return;
      onNotify(action === 'rework' ? '已提交批注并打回返工' : '已保存代码审阅记录');
      if (action === 'rework') onClose();
    } catch (err) {
      if (isCurrent()) onNotify(err instanceof Error ? err.message : '提交审阅失败');
    } finally {
      if (isCurrent()) setSubmitting(false);
    }
  }

  async function handleEscapeOpen(target: 'ide' | 'terminal') {
    try {
      const res = await rpc.call('escape.open', { runId, target });
      onNotify(`已在${target === 'ide' ? ' IDE ' : '终端'}打开：${res.worktreePath}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '打开 Worktree 失败');
    }
  }

  async function handleCopyRemoteLink() {
    try {
      const res = (await rpc.call('escape.links', { runId })) as {
        vscodeRemoteUri?: string;
        sshCommand?: string;
        worktreePath?: string;
      };
      const text = res.vscodeRemoteUri || res.sshCommand || res.worktreePath || '';
      if (text) {
        await navigator.clipboard?.writeText(text);
        onNotify(`已复制连接指令：${text.slice(0, 64)}`);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '获取连接失败');
    }
  }

  const draftCount = comments.filter((c) => c.status === 'draft').length;
  const fileComments = comments.filter((c) => c.filePath === selectedFile);

  return (
    <div className={embedded ? 'wb-diff-embedded' : 'wb-diff-overlay'} data-testid="code-diff-view">
      <div className={`wb-diff-modal${embedded ? ' wb-diff-modal-embedded' : ''}`}>
        <div className="wb-diff-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 14 }}>代码变更与行级审阅</strong>
            <select
              className="wb-select"
              style={{ width: 'auto', minWidth: 120 }}
              value={scopeKind}
              onChange={(e) => setScopeKind(e.target.value as 'run' | 'node' | 'live')}
              aria-label="Diff 范围"
            >
              <option value="run">整次运行变更</option>
              <option value="node">单节点变更</option>
              {hasActiveWorktree ? <option value="live">实时 Worktree</option> : null}
            </select>
            {scopeKind === 'node' ? (
              <select
                className="wb-select"
                style={{ width: 'auto', minWidth: 140 }}
                value={scopeNodeId}
                onChange={(e) => setScopeNodeId(e.target.value)}
                aria-label="选择节点"
              >
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name}
                  </option>
                ))}
              </select>
            ) : null}
            <label style={{ fontSize: 12, color: 'var(--text-s)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input
                type="checkbox"
                checked={ignoreWhitespace}
                onChange={(e) => setIgnoreWhitespace(e.target.checked)}
              />
              忽略空白
            </label>
            {summary ? (
              <span className="wb-mono" style={{ fontSize: 12, color: 'var(--text-t)' }}>
                {summary.files.length} 文件 ·{' '}
                <span style={{ color: 'var(--ok-t)' }}>+{summary.totalAdditions}</span>{' '}
                <span style={{ color: 'var(--fail-t)' }}>-{summary.totalDeletions}</span>
              </span>
            ) : null}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {hasActiveWorktree ? (
              <>
                <button
                  type="button"
                  className="wb-btn wb-btn-xs"
                  onClick={() => void handleEscapeOpen('ide')}
                >
                  在 IDE 打开
                </button>
                <button
                  type="button"
                  className="wb-btn wb-btn-xs"
                  onClick={() => void handleEscapeOpen('terminal')}
                >
                  终端打开
                </button>
                <button
                  type="button"
                  className="wb-btn wb-btn-xs"
                  onClick={() => void handleCopyRemoteLink()}
                  title="复制远程 SSH / VS Code Remote 链接"
                >
                  复制远程链接
                </button>
              </>
            ) : null}
            {!embedded ? <button
              type="button"
              className="wb-icon-btn wb-icon-btn-sm"
              onClick={onClose}
              aria-label="关闭 Diff 视图"
            >
              ×
            </button> : null}
          </div>
        </div>

        <div className="wb-diff-body">
          {loading ? (
            <div style={{ padding: 24, color: 'var(--text-s)' }}>正在加载 Git Diff…</div>
          ) : error ? (
            <div style={{ padding: 24, color: 'var(--fail-t)' }}>{error}</div>
          ) : !summary || summary.files.length === 0 ? (
            <div style={{ padding: 24, color: 'var(--text-s)' }}>
              {summary?.diffState === 'pending_remote_merge' || summary?.hasUnmergedRemoteBranches
                ? '存在远端 Worker 节点提交尚未汇入交付分支，等待下游 Fan-in 合并或节点收尾后即可查看完整变更。'
                : '当前范围内没有代码文件变更。'}
            </div>
          ) : (
            <>
              <aside className="wb-diff-files">
                {summary.diffState === 'mixed_partial' || summary.hasUnmergedRemoteBranches ? (
                  <div
                    data-testid="diff-partial-remote-banner"
                    style={{
                      padding: '8px 10px',
                      marginBottom: 8,
                      fontSize: 12,
                      borderRadius: 6,
                      background: 'rgba(245, 158, 11, 0.12)',
                      color: 'var(--warn-t, #b45309)',
                      border: '1px solid rgba(245, 158, 11, 0.35)',
                    }}
                  >
                    部分交付：仍有远端 Worker 节点提交尚未汇入交付分支，当前仅展示已汇入的变更。
                  </div>
                ) : null}
                {summary.files.map((f) => {
                  const fCount = comments.filter((c) => c.filePath === f.path).length;
                  return (
                    <button
                      key={f.path}
                      type="button"
                      className={`wb-diff-file-item ${selectedFile === f.path ? 'active' : ''}`}
                      onClick={() => {
                        setSelectedFile(f.path);
                        setComposerAnchor(null);
                      }}
                    >
                      <span className={`wb-diff-st st-${f.status}`}>{f.status}</span>
                      <span className="wb-diff-fname" title={f.path}>
                        {f.path}
                      </span>
                      <span className="wb-mono" style={{ fontSize: 11, color: 'var(--text-t)', flexShrink: 0 }}>
                        +{f.additions}/-{f.deletions}
                        {fCount > 0 ? ` 💬${fCount}` : ''}
                      </span>
                    </button>
                  );
                })}
              </aside>

              <section className="wb-diff-pane">
                {fileDetail?.isBinary ? (
                  <div style={{ padding: 20, color: 'var(--text-s)' }}>二进制文件变更（不展示文本 Diff）。</div>
                ) : fileDetail ? (
                  fileDetail.hunks.map((hunk, hIdx) => (
                    <div key={hIdx} className="wb-diff-hunk">
                      <div className="wb-diff-hunk-hdr">{hunk.header}</div>
                      {hunk.lines.map((line, lIdx) => {
                        const side: 'old' | 'new' = line.type === 'del' ? 'old' : 'new';
                        const lineNum = side === 'old' ? line.oldLine : line.newLine;
                        const matchingComments = fileComments.filter(
                          (c) =>
                            c.side === side &&
                            (c.migratedStartLine ?? c.startLine) === lineNum,
                        );
                        const isComposingHere =
                          composerAnchor?.side === side && composerAnchor?.line === lineNum;
                        return (
                          <div key={lIdx}>
                            <div
                              className={`wb-diff-line ln-${line.type}`}
                              onClick={() => {
                                if (lineNum != null) {
                                  setComposerAnchor({
                                    side,
                                    line: lineNum,
                                    snippet: line.text,
                                  });
                                }
                              }}
                              title="点击此行添加批注"
                            >
                              <span className="wb-diff-lno">{line.oldLine ?? ''}</span>
                              <span className="wb-diff-lno">{line.newLine ?? ''}</span>
                              <span className="wb-diff-sign">
                                {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                              </span>
                              <span className="wb-diff-code">{line.text}</span>
                            </div>

                            {matchingComments.map((c) => (
                              <div key={c.id} className={`wb-diff-comment st-${c.status}`}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                                  <span style={{ fontSize: 11, color: 'var(--text-t)' }}>
                                    L{c.migratedStartLine ?? c.startLine} · {c.status}
                                  </span>
                                  <div style={{ display: 'flex', gap: 4 }}>
                                    {c.status !== 'resolved' ? (
                                      <button
                                        type="button"
                                        className="wb-btn wb-btn-xs"
                                        onClick={() => void handleResolveComment(c.id)}
                                      >
                                        已解决
                                      </button>
                                    ) : null}
                                    {c.status === 'draft' ? (
                                      <button
                                        type="button"
                                        className="wb-btn wb-btn-xs"
                                        onClick={() => void handleDeleteComment(c.id)}
                                      >
                                        删除
                                      </button>
                                    ) : null}
                                  </div>
                                </div>
                                <div style={{ fontSize: 12.5, marginTop: 4 }}>{c.body}</div>
                              </div>
                            ))}

                            {isComposingHere ? (
                              <div className="wb-diff-composer">
                                <textarea
                                  className="wb-input"
                                  rows={2}
                                  placeholder={`针对 ${selectedFile} L${lineNum} 添加批注…`}
                                  value={commentBody}
                                  onChange={(e) => setCommentBody(e.target.value)}
                                  autoFocus
                                />
                                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 6 }}>
                                  <button
                                    type="button"
                                    className="wb-btn wb-btn-xs"
                                    onClick={() => {
                                      setComposerAnchor(null);
                                      setCommentBody('');
                                    }}
                                  >
                                    取消
                                  </button>
                                  <button
                                    type="button"
                                    className="wb-btn wb-btn-xs wb-btn-primary"
                                    disabled={!commentBody.trim()}
                                    onClick={() => void handleAddDraftComment()}
                                  >
                                    保存草稿批注
                                  </button>
                                </div>
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  ))
                ) : null}
              </section>
            </>
          )}
        </div>

        <div className="wb-diff-foot">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, color: 'var(--text-s)' }}>
              待提交草稿批注：{draftCount} 条
            </span>
            <select
              className="wb-select"
              style={{ width: 'auto', minWidth: 140 }}
              value={reworkTargetNodeId}
              onChange={(e) => setReworkTargetNodeId(e.target.value)}
              aria-label="打回目标节点"
            >
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  打回目标：{n.name}
                </option>
              ))}
            </select>
            <input
              className="wb-input"
              style={{ flex: 1, minWidth: 180 }}
              placeholder="可选：填写审阅总评…"
              value={summaryNote}
              onChange={(e) => setSummaryNote(e.target.value)}
            />
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="wb-btn wb-btn-xs"
              disabled={submitting || (draftCount === 0 && !summaryNote.trim())}
              onClick={() => void handleSubmitReview('record')}
            >
              仅保存记录
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-xs wb-btn-primary"
              disabled={submitting || (draftCount === 0 && !summaryNote.trim())}
              onClick={() => void handleSubmitReview('rework')}
            >
              提交批注并打回返工
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
