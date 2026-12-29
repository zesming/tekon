import { createHash, randomUUID } from 'node:crypto';

import type { TekonDatabase } from '../db/connection.js';
import { redactSecrets } from '../security/secrets.js';
import type { DiffScopeKind } from './git-diff.js';

export type DiffCommentSide = 'old' | 'new';
export type DiffCommentStatus = 'draft' | 'open' | 'migrated' | 'outdated' | 'resolved';

export interface DiffReviewCommentRecord {
  id: string;
  runId: string;
  batchId: string | null;
  principalId: string | null;
  scopeKind: DiffScopeKind;
  nodeId: string | null;
  baseSha: string;
  headSha: string;
  liveDigest: string | null;
  filePath: string;
  side: DiffCommentSide;
  startLine: number;
  endLine: number;
  snippetRedacted: string;
  snippetSha256: string;
  body: string;
  status: DiffCommentStatus;
  migratedStartLine: number | null;
  migratedEndLine: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface DiffReviewBatchRecord {
  id: string;
  runId: string;
  targetNodeId: string;
  scopeKind: DiffScopeKind;
  baseSha: string;
  headSha: string;
  liveDigest: string | null;
  action: 'rework' | 'record';
  summaryNote: string | null;
  contentSha256: string;
  idempotencyKey: string | null;
  principalId: string | null;
  expectedDecisionVersion: number | null;
  triggeredAttemptGeneration: number | null;
  createdAt: string;
}

const MAX_COMMENT_BODY_CHARS = 4000;
const MAX_SNIPPET_CHARS = 4000;
const MAX_SNIPPET_LINES = 40;

export function computeSnippetSha256(snippet: string): string {
  const normalized = snippet
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .join('\n');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function mapCommentRow(row: Record<string, unknown>): DiffReviewCommentRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    batchId: row.batch_id ? String(row.batch_id) : null,
    principalId: row.principal_id ? String(row.principal_id) : null,
    scopeKind: String(row.scope_kind) as DiffScopeKind,
    nodeId: row.node_id ? String(row.node_id) : null,
    baseSha: String(row.base_sha),
    headSha: String(row.head_sha),
    liveDigest: row.live_digest ? String(row.live_digest) : null,
    filePath: String(row.file_path),
    side: String(row.side) as DiffCommentSide,
    startLine: Number(row.start_line),
    endLine: Number(row.end_line),
    snippetRedacted: String(row.snippet_redacted),
    snippetSha256: String(row.snippet_sha256),
    body: String(row.body),
    status: String(row.status) as DiffCommentStatus,
    migratedStartLine:
      row.migrated_start_line !== null && row.migrated_start_line !== undefined
        ? Number(row.migrated_start_line)
        : null,
    migratedEndLine:
      row.migrated_end_line !== null && row.migrated_end_line !== undefined
        ? Number(row.migrated_end_line)
        : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapBatchRow(row: Record<string, unknown>): DiffReviewBatchRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    targetNodeId: String(row.target_node_id),
    scopeKind: String(row.scope_kind) as DiffScopeKind,
    baseSha: String(row.base_sha),
    headSha: String(row.head_sha),
    liveDigest: row.live_digest ? String(row.live_digest) : null,
    action: String(row.action) as 'rework' | 'record',
    summaryNote: row.summary_note ? String(row.summary_note) : null,
    contentSha256: String(row.content_sha256),
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
    principalId: row.principal_id ? String(row.principal_id) : null,
    expectedDecisionVersion:
      row.expected_decision_version !== null && row.expected_decision_version !== undefined
        ? Number(row.expected_decision_version)
        : null,
    triggeredAttemptGeneration:
      row.triggered_attempt_generation !== null &&
      row.triggered_attempt_generation !== undefined
        ? Number(row.triggered_attempt_generation)
        : null,
    createdAt: String(row.created_at),
  };
}

export function createDiffCommentDraft(
  db: TekonDatabase,
  input: {
    runId: string;
    principalId?: string | null;
    scopeKind: DiffScopeKind;
    nodeId?: string | null;
    baseSha: string;
    headSha: string;
    liveDigest?: string | null;
    filePath: string;
    side: DiffCommentSide;
    startLine: number;
    endLine: number;
    snippet: string;
    body: string;
  },
): DiffReviewCommentRecord {
  const body = redactSecrets(input.body.trim()).content;
  if (!body || body.length > MAX_COMMENT_BODY_CHARS) {
    throw new Error(`DIFF_COMMENT_INVALID: 批注正文须为 1–${MAX_COMMENT_BODY_CHARS} 个字符。`);
  }
  if (input.startLine < 1 || input.endLine < input.startLine) {
    throw new Error('DIFF_LINE_RANGE_INVALID: 行号范围非法。');
  }
  const snippetLines = input.snippet.split(/\r?\n/u).slice(0, MAX_SNIPPET_LINES).join('\n');
  const snippetRedacted = redactSecrets(snippetLines).content.slice(0, MAX_SNIPPET_CHARS);
  const snippetSha256 = computeSnippetSha256(snippetRedacted);
  const id = `dcmt_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
  const now = new Date().toISOString();

  db.prepare(
    `insert into diff_review_comments
     (id, run_id, batch_id, principal_id, scope_kind, node_id, base_sha, head_sha, live_digest,
      file_path, side, start_line, end_line, snippet_redacted, snippet_sha256, body, status, created_at, updated_at)
     values (?, ?, null, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
  ).run(
    id,
    input.runId,
    input.principalId ?? null,
    input.scopeKind,
    input.nodeId ?? null,
    input.baseSha,
    input.headSha,
    input.liveDigest ?? null,
    input.filePath,
    input.side,
    input.startLine,
    input.endLine,
    snippetRedacted,
    snippetSha256,
    body,
    now,
    now,
  );

  return mapCommentRow(
    db.prepare('select * from diff_review_comments where id = ?').get(id) as Record<string, unknown>,
  );
}

export function listDiffComments(
  db: TekonDatabase,
  options: {
    runId: string;
    viewerPrincipalId?: string | null;
    filePath?: string;
    status?: DiffCommentStatus;
  },
): DiffReviewCommentRecord[] {
  const rows = db
    .prepare(
      `select * from diff_review_comments
       where run_id = ?
       order by created_at asc, id asc`,
    )
    .all(options.runId) as Array<Record<string, unknown>>;

  return rows
    .map(mapCommentRow)
    .filter((c) => {
      // Principal draft isolation (I-06): drafts are visible only to their creator!
      if (
        c.status === 'draft' &&
        options.viewerPrincipalId &&
        c.principalId &&
        c.principalId !== options.viewerPrincipalId
      ) {
        return false;
      }
      if (options.filePath && c.filePath !== options.filePath) return false;
      if (options.status && c.status !== options.status) return false;
      return true;
    });
}

export function updateDiffCommentDraft(
  db: TekonDatabase,
  input: { commentId: string; body: string; principalId?: string | null },
): DiffReviewCommentRecord {
  const row = db
    .prepare('select * from diff_review_comments where id = ?')
    .get(input.commentId) as Record<string, unknown> | undefined;
  if (!row) throw new Error(`DIFF_COMMENT_NOT_FOUND: 未找到批注 ${input.commentId}`);
  const existing = mapCommentRow(row);
  if (existing.status !== 'draft') {
    throw new Error('DIFF_COMMENT_IMMUTABLE: 已提交批注不可修改正文。');
  }
  if (input.principalId && existing.principalId && existing.principalId !== input.principalId) {
    throw new Error('DIFF_COMMENT_FORBIDDEN: 仅创建主体可编辑该草稿批注。');
  }
  const body = redactSecrets(input.body.trim()).content;
  if (!body || body.length > MAX_COMMENT_BODY_CHARS) {
    throw new Error(`DIFF_COMMENT_INVALID: 批注正文须为 1–${MAX_COMMENT_BODY_CHARS} 个字符。`);
  }
  const now = new Date().toISOString();
  db.prepare('update diff_review_comments set body = ?, updated_at = ? where id = ?').run(
    body,
    now,
    input.commentId,
  );
  return { ...existing, body, updatedAt: now };
}

export function deleteDiffCommentDraft(
  db: TekonDatabase,
  input: { commentId: string; principalId?: string | null },
): boolean {
  const row = db
    .prepare('select * from diff_review_comments where id = ?')
    .get(input.commentId) as Record<string, unknown> | undefined;
  if (!row) return false;
  const existing = mapCommentRow(row);
  if (existing.status !== 'draft') {
    throw new Error('DIFF_COMMENT_IMMUTABLE: 已提交批注不可删除，请标记 resolved。');
  }
  if (input.principalId && existing.principalId && existing.principalId !== input.principalId) {
    throw new Error('DIFF_COMMENT_FORBIDDEN: 仅创建主体可删除该草稿批注。');
  }
  db.prepare('delete from diff_review_comments where id = ?').run(input.commentId);
  return true;
}

export function resolveDiffComment(
  db: TekonDatabase,
  commentId: string,
  principalId?: string | null,
): DiffReviewCommentRecord {
  const row = db
    .prepare('select * from diff_review_comments where id = ?')
    .get(commentId) as Record<string, unknown> | undefined;
  if (!row) throw new Error(`DIFF_COMMENT_NOT_FOUND: 未找到批注 ${commentId}`);
  const existing = mapCommentRow(row);
  // MF-20: Draft comments cannot be resolved directly (must be submitted or deleted by owner)!
  if (existing.status === 'draft') {
    throw new Error('DIFF_COMMENT_INVALID_STATE: 草稿批注不可直接标记已解决，请先提交审阅或删除草稿。');
  }
  const now = new Date().toISOString();
  db.prepare("update diff_review_comments set status = 'resolved', updated_at = ? where id = ?").run(
    now,
    commentId,
  );
  return { ...existing, status: 'resolved', updatedAt: now };
}

/**
 * Rolls back a newly committed review batch and restores its comments to draft
 * if the downstream rework transition fails (MF-20 atomicity guard).
 */
export function rollbackDiffReviewBatch(
  db: TekonDatabase,
  batchId: string,
): boolean {
  const now = new Date().toISOString();
  let rolledBack = false;
  db.transaction(() => {
    // MF-20: NEVER roll back a batch whose rework transaction has already durably committed!
    const pending = db
      .prepare(
        'select id from diff_review_batches where id = ? and triggered_attempt_generation is null',
      )
      .get(batchId) as { id: string } | undefined;
    if (!pending) {
      return;
    }
    db.prepare(
      "update diff_review_comments set batch_id = null, status = 'draft', updated_at = ? where batch_id = ?",
    ).run(now, batchId);
    const del = db
      .prepare(
        'delete from diff_review_batches where id = ? and triggered_attempt_generation is null',
      )
      .run(batchId);
    rolledBack = del.changes === 1;
  })();
  return rolledBack;
}

/**
 * Conditionally claims and records that the rework triggered by `batchId` has durably applied (MF-20).
 * Returns `true` ONLY if this call transitioned `triggered_attempt_generation` from NULL -> `attemptGeneration`,
 * preventing duplicate rework under concurrent or interleaved idempotent replays!
 */
export function markDiffReviewBatchReworkApplied(
  db: TekonDatabase,
  batchId: string,
  attemptGeneration: number,
): boolean {
  const info = db
    .prepare(
      'update diff_review_batches set triggered_attempt_generation = ? where id = ? and triggered_attempt_generation is null',
    )
    .run(attemptGeneration, batchId);
  return info.changes === 1;
}

export function formatReviewBatchFeedback(
  comments: DiffReviewCommentRecord[],
  summaryNote?: string | null,
): string {
  const lines: string[] = ['## 代码 Diff 行级审阅反馈（请按以下批注逐条修改）'];
  if (summaryNote?.trim()) {
    lines.push(`\n### 总评\n${redactSecrets(summaryNote.trim()).content}`);
  }
  lines.push('\n### 行级批注');
  for (let i = 0; i < comments.length; i++) {
    const c = comments[i]!;
    const range =
      c.startLine === c.endLine
        ? `L${c.startLine}`
        : `L${c.startLine}-L${c.endLine}`;
    lines.push(
      `\n${i + 1}. **\`${c.filePath}\` (${c.side} ${range})**\n` +
        `   - 批注：${c.body}\n` +
        (c.snippetRedacted
          ? `   - 锚定代码片段：\n\`\`\`\n${c.snippetRedacted}\n\`\`\``
          : ''),
    );
  }
  return lines.join('\n');
}

/**
 * Atomically creates a review batch and binds drafts (with idempotency key & live digest check, I-06).
 */
export function commitDiffReviewBatch(
  db: TekonDatabase,
  input: {
    runId: string;
    targetNodeId: string;
    scopeKind: DiffScopeKind;
    baseSha: string;
    headSha: string;
    liveDigest?: string | null;
    action: 'rework' | 'record';
    summaryNote?: string;
    idempotencyKey?: string;
    principalId?: string | null;
    expectedDecisionVersion?: number;
    commentIds?: string[];
  },
): {
  batch: DiffReviewBatchRecord;
  comments: DiffReviewCommentRecord[];
  formattedFeedback: string;
  replayed: boolean;
} {
  if (input.idempotencyKey) {
    const existingBatch = db
      .prepare(
        'select * from diff_review_batches where run_id = ? and idempotency_key = ?',
      )
      .get(input.runId, input.idempotencyKey) as Record<string, unknown> | undefined;
    if (existingBatch) {
      const batch = mapBatchRow(existingBatch);
      // MF-20: Enforce semantic consistency on idempotent replay!
      if (
        batch.action !== input.action ||
        batch.targetNodeId !== input.targetNodeId ||
        batch.scopeKind !== input.scopeKind
      ) {
        throw new Error(
          `IDEMPOTENCY_KEY_CONFLICT: 幂等键 '${input.idempotencyKey}' 已绑定不同的审阅意图（原 action=${batch.action}, targetNodeId=${batch.targetNodeId}, scopeKind=${batch.scopeKind}）。`,
        );
      }
      const batchComments = (
        db
          .prepare('select * from diff_review_comments where batch_id = ? order by created_at asc')
          .all(batch.id) as Array<Record<string, unknown>>
      ).map(mapCommentRow);
      return {
        batch,
        comments: batchComments,
        formattedFeedback: formatReviewBatchFeedback(batchComments, batch.summaryNote),
        replayed: true,
      };
    }
  }

  const tx = db.transaction(() => {
    // MF-20: Strictly bind submitted drafts to matching scope, node, base/head SHA, and principal!
    const drafts = listDiffComments(db, {
      runId: input.runId,
      viewerPrincipalId: input.principalId,
      status: 'draft',
    }).filter((d) => {
      if (input.commentIds?.length && !input.commentIds.includes(d.id)) {
        return false;
      }
      if (d.scopeKind !== input.scopeKind) return false;
      if (d.baseSha !== input.baseSha || d.headSha !== input.headSha) return false;
      if (input.scopeKind === 'node' && d.nodeId && d.nodeId !== input.targetNodeId) {
        return false;
      }
      if (input.principalId && d.principalId && d.principalId !== input.principalId) {
        return false;
      }
      return true;
    });

    if (drafts.length === 0 && !input.summaryNote?.trim()) {
      throw new Error('DIFF_REVIEW_EMPTY: 请至少添加一条匹配当前变更范围的批注或填写总评后再提交。');
    }

    // Verify live diff digest matches draft anchors if live scope (I-06 / MF-20)
    if (input.scopeKind === 'live' && input.liveDigest) {
      const stale = drafts.find(
        (d) => d.liveDigest && d.liveDigest !== input.liveDigest,
      );
      if (stale) {
        throw new Error(
          'DIFF_LIVE_DIGEST_CHANGED: 实时工作区内容已发生变化，请刷新 Diff 确认锚点后再提交。',
        );
      }
    }

    const summaryRedacted = input.summaryNote?.trim()
      ? redactSecrets(input.summaryNote.trim()).content
      : null;
    const formattedFeedback = formatReviewBatchFeedback(drafts, summaryRedacted);
    const contentSha256 = createHash('sha256')
      .update(formattedFeedback, 'utf8')
      .digest('hex');
    const batchId = `drb_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
    const now = new Date().toISOString();

    db.prepare(
      `insert into diff_review_batches
       (id, run_id, target_node_id, scope_kind, base_sha, head_sha, live_digest, action,
        summary_note, content_sha256, idempotency_key, principal_id, expected_decision_version, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      batchId,
      input.runId,
      input.targetNodeId,
      input.scopeKind,
      input.baseSha,
      input.headSha,
      input.liveDigest ?? null,
      input.action,
      summaryRedacted,
      contentSha256,
      input.idempotencyKey ?? null,
      input.principalId ?? null,
      input.expectedDecisionVersion ?? null,
      now,
    );

    const updateStmt = db.prepare(
      "update diff_review_comments set batch_id = ?, status = 'open', updated_at = ? where id = ?",
    );
    for (const d of drafts) {
      updateStmt.run(batchId, now, d.id);
    }

    const batch = mapBatchRow(
      db.prepare('select * from diff_review_batches where id = ?').get(batchId) as Record<
        string,
        unknown
      >,
    );
    const updatedComments = drafts.map((d) => ({
      ...d,
      batchId,
      status: 'open' as const,
      updatedAt: now,
    }));
    return { batch, comments: updatedComments, formattedFeedback, replayed: false };
  });

  return tx.immediate();
}

export function listDiffReviewBatches(
  db: TekonDatabase,
  runId: string,
): DiffReviewBatchRecord[] {
  const rows = db
    .prepare('select * from diff_review_batches where run_id = ? order by created_at desc')
    .all(runId) as Array<Record<string, unknown>>;
  return rows.map(mapBatchRow);
}

/**
 * Re-anchors open comments belonging ONLY to `targetNodeId` after a rework commit (I-06):
 * - Unique snippet_sha256 match in new file content -> `migrated` + new line range.
 * - Zero matches or >=2 ambiguous matches -> `outdated`.
 */
export function migrateDiffCommentsAfterRework(
  db: TekonDatabase,
  options: {
    runId: string;
    targetNodeId: string;
    readNewFileContent: (filePath: string) => string | null;
  },
): { migrated: number; outdated: number } {
  const openRows = db
    .prepare(
      `select c.* from diff_review_comments c
       inner join diff_review_batches b on b.id = c.batch_id
       where c.run_id = ? and b.target_node_id = ? and c.status = 'open'`,
    )
    .all(options.runId, options.targetNodeId) as Array<Record<string, unknown>>;

  let migrated = 0;
  let outdated = 0;
  const now = new Date().toISOString();

  const updateMigrated = db.prepare(
    `update diff_review_comments
     set status = 'migrated', migrated_start_line = ?, migrated_end_line = ?, updated_at = ?
     where id = ?`,
  );
  const updateOutdated = db.prepare(
    "update diff_review_comments set status = 'outdated', updated_at = ? where id = ?",
  );

  for (const row of openRows) {
    const comment = mapCommentRow(row);
    const newText = options.readNewFileContent(comment.filePath);
    if (!newText) {
      updateOutdated.run(now, comment.id);
      outdated++;
      continue;
    }
    const snippetLineCount = Math.max(1, comment.snippetRedacted.split(/\r?\n/u).length);
    const fileLines = newText.split(/\r?\n/u);
    const matches: Array<{ start: number; end: number }> = [];
    for (let i = 0; i <= fileLines.length - snippetLineCount; i++) {
      const candidate = fileLines.slice(i, i + snippetLineCount).join('\n');
      if (computeSnippetSha256(candidate) === comment.snippetSha256) {
        matches.push({ start: i + 1, end: i + snippetLineCount });
      }
    }
    if (matches.length === 1) {
      updateMigrated.run(matches[0]!.start, matches[0]!.end, now, comment.id);
      migrated++;
    } else {
      updateOutdated.run(now, comment.id);
      outdated++;
    }
  }

  return { migrated, outdated };
}
