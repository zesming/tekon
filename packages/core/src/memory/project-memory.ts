import { randomUUID } from 'node:crypto';

import type { TekonDatabase } from '../db/connection.js';
import { redactSecrets, scanTextForSecrets } from '../security/secrets.js';

export type ProjectMemoryCategory = 'architecture' | 'convention' | 'pitfall' | 'decision';

export interface ProjectMemoryEntry {
  id: string;
  category: ProjectMemoryCategory;
  title: string;
  content: string;
  tags: string[];
  sourceRunId: string | null;
  sourceNodeId: string | null;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

const VALID_CATEGORIES = new Set<ProjectMemoryCategory>([
  'architecture',
  'convention',
  'pitfall',
  'decision',
]);
const MAX_MEMORY_CONTENT_BYTES = 8 * 1024; // 8 KiB per entry
const MAX_ACTIVE_MEMORIES_PER_PROJECT = 500;

function mapRow(row: Record<string, unknown>): ProjectMemoryEntry {
  let tags: string[] = [];
  try {
    const p = JSON.parse(String(row.tags_json ?? '[]'));
    if (Array.isArray(p)) tags = p.filter((x): x is string => typeof x === 'string');
  } catch {
    tags = [];
  }
  return {
    id: String(row.id),
    category: String(row.category) as ProjectMemoryCategory,
    title: String(row.title),
    content: String(row.content),
    tags,
    sourceRunId: row.source_run_id ? String(row.source_run_id) : null,
    sourceNodeId: row.source_node_id ? String(row.source_node_id) : null,
    pinned: Number(row.pinned ?? 0) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function listProjectMemories(
  db: TekonDatabase,
  options: { category?: ProjectMemoryCategory; limit?: number; pinnedOnly?: boolean } = {},
): ProjectMemoryEntry[] {
  const clauses = ['active = 1'];
  const params: unknown[] = [];
  if (options.category) {
    clauses.push('category = ?');
    params.push(options.category);
  }
  if (options.pinnedOnly) {
    clauses.push('pinned = 1');
  }
  const limit = Math.min(200, Math.max(1, options.limit ?? 100));
  const rows = db
    .prepare(
      `select * from project_memory_entries
       where ${clauses.join(' and ')}
       order by pinned desc, updated_at desc
       limit ?`,
    )
    .all(...params, limit) as Array<Record<string, unknown>>;
  return rows.map(mapRow);
}

/**
 * M3 Cross-Run Project Memory: Persists architecture facts, conventions, resolved pitfalls, or decisions
 * with strict secret scanning (refuses raw credentials!), size cap (<=8 KiB), and entry quota (<=500).
 */
export function addProjectMemory(
  db: TekonDatabase,
  input: {
    category: ProjectMemoryCategory;
    title: string;
    content: string;
    tags?: string[];
    sourceRunId?: string | null;
    sourceNodeId?: string | null;
    pinned?: boolean;
  },
): ProjectMemoryEntry {
  if (!VALID_CATEGORIES.has(input.category)) {
    throw new Error(`INVALID_MEMORY_CATEGORY: 不支持的项目记忆分类 '${String(input.category)}'。`);
  }
  const title = input.title.trim();
  const content = input.content.trim();
  if (!title || title.length > 160) {
    throw new Error('INVALID_MEMORY_TITLE: 记忆标题不能为空且不超过 160 字符。');
  }
  if (!content) {
    throw new Error('INVALID_MEMORY_CONTENT: 记忆正文不能为空。');
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_MEMORY_CONTENT_BYTES) {
    throw new Error(
      `MEMORY_TOO_LARGE: 单条项目记忆超过 ${MAX_MEMORY_CONTENT_BYTES} 字节上限。`,
    );
  }

  // Secret scan before persisting — reject raw secrets cleanly!
  const findings = [
    ...scanTextForSecrets(title, 'memory/title'),
    ...scanTextForSecrets(content, 'memory/content'),
  ];
  if (findings.length > 0) {
    throw new Error(
      `MEMORY_SECRET_DETECTED: 项目记忆包含敏感凭据（${findings.map((f) => f.ruleId).join(',')}），已拦截写入。`,
    );
  }

  const countRow = db
    .prepare('select count(*) as cnt from project_memory_entries where active = 1')
    .get() as { cnt: number };
  if (countRow.cnt >= MAX_ACTIVE_MEMORIES_PER_PROJECT) {
    throw new Error(
      `MEMORY_LIMIT_EXCEEDED: 单项目活跃记忆条数已达上限 (${MAX_ACTIVE_MEMORIES_PER_PROJECT})，请先清理旧条目。`,
    );
  }

  const cleanTags = [
    ...new Set(
      (input.tags ?? [])
        .map((t) => t.trim().toLowerCase().slice(0, 32))
        .filter((t) => /^[a-z0-9._-]+$/u.test(t)),
    ),
  ].slice(0, 12);

  const id = `mem_${randomUUID().slice(0, 12)}`;
  const nowIso = new Date().toISOString();
  const safeTitle = redactSecrets(title).content;
  const safeContent = redactSecrets(content).content;

  db.prepare(
    `insert into project_memory_entries
      (id, category, title, content, tags_json, source_run_id, source_node_id, pinned, active, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(
    id,
    input.category,
    safeTitle,
    safeContent,
    JSON.stringify(cleanTags),
    input.sourceRunId ?? null,
    input.sourceNodeId ?? null,
    input.pinned ? 1 : 0,
    nowIso,
    nowIso,
  );

  const row = db
    .prepare('select * from project_memory_entries where id = ?')
    .get(id) as Record<string, unknown>;
  return mapRow(row);
}

export function togglePinProjectMemory(
  db: TekonDatabase,
  id: string,
  pinned?: boolean,
): ProjectMemoryEntry {
  const row = db
    .prepare('select * from project_memory_entries where id = ? and active = 1')
    .get(id) as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error(`MEMORY_NOT_FOUND: 找不到项目记忆条目 '${id}'。`);
  }
  const nextPin = pinned !== undefined ? (pinned ? 1 : 0) : Number(row.pinned) === 1 ? 0 : 1;
  const nowIso = new Date().toISOString();
  db.prepare('update project_memory_entries set pinned = ?, updated_at = ? where id = ?').run(
    nextPin,
    nowIso,
    id,
  );
  return mapRow(
    db.prepare('select * from project_memory_entries where id = ?').get(id) as Record<string, unknown>,
  );
}

export function removeProjectMemory(db: TekonDatabase, id: string): boolean {
  const nowIso = new Date().toISOString();
  const res = db
    .prepare('update project_memory_entries set active = 0, updated_at = ? where id = ? and active = 1')
    .run(nowIso, id);
  return res.changes === 1;
}

/**
 * Selects bounded, relevant cross-run memory entries for opt-in node context injection:
 * pinned entries first, then keyword/tag overlap with current task prompt.
 */
export function buildProjectMemoryContextBlock(
  db: TekonDatabase,
  options: { query?: string; maxBytes?: number; maxEntries?: number } = {},
): { text: string; entryIds: string[] } {
  const maxBytes = Math.min(16 * 1024, Math.max(512, options.maxBytes ?? 4096));
  const maxEntries = Math.min(30, Math.max(1, options.maxEntries ?? 10));
  const all = listProjectMemories(db, { limit: 200 });
  if (all.length === 0) return { text: '', entryIds: [] };

  const rawQuery = (options.query ?? '').trim();
  const tokens = rawQuery
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5_-]+/u)
    .filter((t) => t.length >= 2);
  const scored = all
    .map((entry) => {
      let keywordScore = 0;
      const hay = `${entry.title} ${entry.content} ${entry.tags.join(' ')}`.toLowerCase();
      for (const tok of tokens) {
        if (hay.includes(tok)) keywordScore += 10;
      }
      return { entry, keywordScore };
    })
    // SF-2 + R2 Note 3: Pinned entries always qualify; unpinned entries qualify only when query is empty
    // OR when query produced real keyword matches (punctuation-only query keeps pinned entries only!).
    .filter(({ entry, keywordScore }) => entry.pinned || (rawQuery.length === 0) || keywordScore > 0);

  scored.sort((a, b) => {
    if (a.entry.pinned !== b.entry.pinned) return a.entry.pinned ? -1 : 1;
    if (b.keywordScore !== a.keywordScore) return b.keywordScore - a.keywordScore;
    return b.entry.updatedAt.localeCompare(a.entry.updatedAt);
  });

  const lines: string[] = ['## 项目跨任务记忆（Project Memory）'];
  const entryIds: string[] = [];
  let usedBytes = Buffer.byteLength(lines[0]!, 'utf8');

  for (const { entry } of scored) {
    if (entryIds.length >= maxEntries) break;
    const block = `- [${entry.category}${entry.pinned ? '/pinned' : ''}] **${entry.title}**: ${entry.content}`;
    const bLen = Buffer.byteLength(block, 'utf8') + 1;
    if (usedBytes + bLen > maxBytes) continue;
    lines.push(block);
    entryIds.push(entry.id);
    usedBytes += bLen;
  }

  return entryIds.length > 0
    ? { text: lines.join('\n'), entryIds }
    : { text: '', entryIds: [] };
}
