import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import type { TekonDatabase } from '../db/connection.js';
import { resolveSafeTekonPath } from '../artifact/store.js';
import { verifyRunAuditChainSync } from '../audit/logger.js';
import { redactSecrets } from '../security/secrets.js';

export type ExportDocumentSourceStatus =
  | 'ok'
  | 'archived'
  | 'missing'
  | 'oversized'
  | 'digest_mismatch'
  | 'invalid_path';

export interface ExportedBundleFileEntry {
  path: string;
  sha256: string;
  sizeBytes: number;
}

export interface RunBundleManifest {
  schemaVersion: 1;
  runId: string;
  exportedAt: string;
  readOnly: true;
  redacted: true;
  auditChainValid: boolean;
  auditEventCount: number;
  documentIssues: Array<{
    artifactId: string;
    docKey: string;
    sourceStatus: ExportDocumentSourceStatus;
  }>;
  files: ExportedBundleFileEntry[];
}

export interface ExportRunBundleResult {
  outDir: string;
  manifestPath: string;
  manifest: RunBundleManifest;
  redactionCount: number;
}

export interface VerifyRunBundleResult {
  valid: boolean;
  runId: string | null;
  checkedFiles: number;
  errors: string[];
}

const OS_MOUNT_SYMLINKS = new Set(['/var', '/tmp', '/etc']);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/iu;
const MAX_EXPORT_ARTIFACT_BYTES = 4 * 1024 * 1024;

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function canonicalizeTargetPath(rawPath: string): string {
  const abs = resolve(rawPath);
  const trailing: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    trailing.unshift(cur.slice(parent.length).replace(/^\/+/u, ''));
    cur = parent;
  }
  const realBase = existsSync(cur) ? realpathSync(cur) : cur;
  return trailing.length > 0 ? join(realBase, ...trailing) : realBase;
}

function assertSafeExportDir(outDir: string, repoPath?: string): string {
  const resolved = resolve(outDir);
  let cur = resolved;
  const seen = new Set<string>();
  while (!seen.has(cur)) {
    seen.add(cur);
    if (!OS_MOUNT_SYMLINKS.has(cur) && existsSync(cur)) {
      if (lstatSync(cur).isSymbolicLink()) {
        throw new Error(`EXPORT_SYMLINK_PATH: 拒绝导出至包含符号链接的路径 '${cur}'。`);
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const canonicalOut = canonicalizeTargetPath(resolved);
  const home = resolve(homedir());
  let realHome = home;
  try {
    realHome = realpathSync(home);
  } catch {
    // ignore
  }
  const forbidden = new Set(['/', '/etc', '/usr', '/bin', '/sbin', '/System', home, realHome]);
  if (forbidden.has(resolved) || forbidden.has(canonicalOut)) {
    throw new Error(`EXPORT_UNSAFE_DIR: 拒绝直接导出至系统或用户根目录 '${resolved}'。`);
  }
  const sensitivePrefixes = [
    join(realHome, '.ssh'),
    join(realHome, '.tekon', 'hub'),
    join(realHome, '.aws'),
    join(realHome, '.gnupg'),
    join(realHome, '.kube'),
  ];
  for (const p of sensitivePrefixes) {
    if (canonicalOut === p || canonicalOut.startsWith(`${p}${sep}`)) {
      throw new Error(`EXPORT_SENSITIVE_DIR: 拒绝导出至敏感凭据或 Hub 状态目录 '${resolved}'。`);
    }
  }
  if (repoPath) {
    const realRepo = existsSync(repoPath) ? realpathSync(repoPath) : resolve(repoPath);
    const forbiddenRepoDirs = [join(realRepo, '.git'), join(realRepo, '.tekon', 'runs')];
    for (const f of forbiddenRepoDirs) {
      if (canonicalOut === f || canonicalOut.startsWith(`${f}${sep}`)) {
        throw new Error(`EXPORT_FORBIDDEN_REPO_SUBDIR: 拒绝导出至仓库内部目录 '${f}'。`);
      }
    }
  }
  if (existsSync(resolved)) {
    const st = lstatSync(resolved);
    if (!st.isDirectory()) {
      throw new Error(`EXPORT_NOT_DIRECTORY: 目标路径 '${resolved}' 不是目录。`);
    }
    const existing = readdirSync(resolved);
    if (existing.length > 0) {
      throw new Error(
        `EXPORT_DIR_NOT_EMPTY: 导出目录 '${resolved}' 非空，请指定新的空目录以防覆盖已有文件。`,
      );
    }
  }
  return resolved;
}

function writeFileNoFollow(filePath: string, content: string): ExportedBundleFileEntry {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const buf = Buffer.from(content, 'utf8');
  const fd = openSync(filePath, flags, 0o600);
  try {
    writeFileSync(fd, buf);
  } finally {
    closeSync(fd);
  }
  return {
    path: filePath,
    sha256: sha256Buffer(buf),
    sizeBytes: buf.byteLength,
  };
}

/**
 * MF-5 + R2-4: Reserves space for the collision suffix BEFORE truncating the stem, deduplicates
 * case-insensitively (`toLowerCase()`) for macOS/Windows APFS/NTFS safety, and guarantees uniqueness
 * across all candidates including the final fallback.
 */
function safeDocFilename(
  docKey: string,
  version: number,
  artifactId: string,
  usedNamesLower: Set<string>,
): string {
  const cleanStem =
    docKey
      .replace(/[^A-Za-z0-9._-]+/gu, '_')
      .replace(/^_+|_+$/gu, '')
      .slice(0, 40) || 'doc';
  const claim = (name: string): string | null => {
    const key = name.toLowerCase();
    if (usedNamesLower.has(key)) return null;
    usedNamesLower.add(key);
    return name;
  };

  const base = claim(`${cleanStem}.v${version}.md`);
  if (base) return base;

  const shortId = createHash('sha256').update(artifactId, 'utf8').digest('hex').slice(0, 8);
  const byId = claim(`${cleanStem}_${shortId}.v${version}.md`);
  if (byId) return byId;

  for (let i = 1; i <= 100; i++) {
    const candidate = claim(`${cleanStem}_${shortId}_${i}.v${version}.md`);
    if (candidate) return candidate;
  }

  for (let salt = 0; salt < 1000; salt++) {
    const hash = createHash('sha256')
      .update(`${artifactId}:${usedNamesLower.size}:${salt}`)
      .digest('hex')
      .slice(0, 12);
    const fb = claim(`doc_${hash}.v${version}.md`);
    if (fb) return fb;
  }
  throw new Error(`EXPORT_FILENAME_EXHAUSTED: 无法为产物 '${artifactId}' 分配唯一文件名。`);
}

function resolveArtifactSourcePath(
  storedPath: string,
  repoPath?: string,
): { absPath: string | null; invalid: boolean } {
  const trimmed = storedPath.trim();
  if (!trimmed) return { absPath: null, invalid: false };
  if (isAbsolute(trimmed)) {
    if (!repoPath) return { absPath: trimmed, invalid: false };
    const realRepo = existsSync(repoPath) ? realpathSync(repoPath) : resolve(repoPath);
    const canon = canonicalizeTargetPath(trimmed);
    const rel = relative(realRepo, canon);
    if (rel.startsWith('..') || rel.startsWith('/')) {
      return { absPath: null, invalid: true };
    }
    return { absPath: trimmed, invalid: false };
  }
  if (!repoPath) return { absPath: null, invalid: true };
  try {
    return { absPath: resolveSafeTekonPath(repoPath, trimmed), invalid: false };
  } catch {
    return { absPath: null, invalid: true };
  }
}

/**
 * M3 (#18): Exports a read-only, secret-redacted, cryptographically verifiable Run evidence bundle.
 * - Captures all SQLite tables & audit verification inside a single consistent read transaction.
 * - Resolves repo-relative artifact paths via `resolveSafeTekonPath` and validates pre-redaction SHA-256.
 * - NEVER exports `.recovery.local.json`, raw `handoffToken`, or raw unredacted secrets!
 * - Produces a deterministic `manifest.json` with SHA-256 digests of every exported file.
 */
export function exportReadOnlyRunBundle(
  db: TekonDatabase,
  input: {
    runId: string;
    outDir: string;
    repoPath?: string;
  },
): ExportRunBundleResult {
  const runId = input.runId.trim();
  if (!runId) {
    throw new Error('EXPORT_RUN_ID_REQUIRED: 必须指定要导出的 runId。');
  }

  // SF-1: Capture a consistent database snapshot in a single read transaction!
  const snapshot = db.transaction(() => {
    const runRow = db
      .prepare(
        `select wi.*, d.title as demand_title, d.body as demand_body, p.name as project_name, p.repo_path as project_repo_path
         from workflow_instances wi
         left join demands d on d.id = wi.demand_id
         left join projects p on p.id = wi.project_id
         where wi.id = ?`,
      )
      .get(runId) as Record<string, unknown> | undefined;
    if (!runRow) {
      throw new Error(`RUN_NOT_FOUND: 未找到任务 '${runId}'。`);
    }

    const nodes = db
      .prepare(
        `select id, role, name, status, workspace, resolved_driver, resolved_model, resolved_effort,
                doc_key, attempt_generation, rework_count, duration_ms, token_input, token_cached,
                token_output, cost_usd, branch_name, commit_sha, created_at, updated_at
         from nodes where run_id = ? order by node_order asc, created_at asc`,
      )
      .all(runId) as Array<Record<string, unknown>>;

    const attempts = db
      .prepare(
        `select id, node_id, kind, role_id, attempt_generation, status, driver, model, effort,
                source_commit, input_tokens, cached_input_tokens, cache_write_tokens, output_tokens,
                cache_reuse_percent, cost_usd, duration_ms, error_message, diagnostic_code,
                started_at, completed_at
         from execution_attempts where run_id = ? order by started_at asc`,
      )
      .all(runId) as Array<Record<string, unknown>>;

    const artifacts = db
      .prepare(
        `select id, node_id, type, doc_key, title, version, path, sha256, size_bytes, summary, archived, created_at
         from artifacts where run_id = ? order by created_at asc`,
      )
      .all(runId) as Array<Record<string, unknown>>;

    const auditEvents = db
      .prepare(
        `select id, run_id, type, payload, prev_hash, hash, principal_id, principal_kind, created_at
         from audit_events where run_id = ? order by created_at asc, id asc`,
      )
      .all(runId) as Array<Record<string, unknown>>;

    const auditCheck = verifyRunAuditChainSync(db, runId);
    return { runRow, nodes, attempts, artifacts, auditEvents, auditCheck };
  })();

  const effectiveRepoPath =
    input.repoPath ??
    (typeof snapshot.runRow.project_repo_path === 'string' && snapshot.runRow.project_repo_path
      ? snapshot.runRow.project_repo_path
      : undefined);

  const targetDir = assertSafeExportDir(input.outDir, effectiveRepoPath);
  if (!existsSync(targetDir)) {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  }

  let redactionCount = 0;
  const redactStr = (text: string): string => {
    const res = redactSecrets(text);
    redactionCount += res.findings.length;
    return res.content;
  };
  const redactJson = (val: unknown): unknown => {
    const raw = JSON.stringify(val ?? null, null, 2);
    return JSON.parse(redactStr(raw));
  };

  const written: ExportedBundleFileEntry[] = [];
  const addExportFile = (relPath: string, content: string) => {
    const abs = join(targetDir, relPath);
    const entry = writeFileNoFollow(abs, content);
    written.push({
      path: relPath,
      sha256: entry.sha256,
      sizeBytes: entry.sizeBytes,
    });
  };

  // 1. Run summary metadata (redacted)
  const runMeta = redactJson({
    runId,
    projectName: snapshot.runRow.project_name ?? null,
    status: snapshot.runRow.status,
    mode: snapshot.runRow.mode ?? 'static',
    sourceCommit: snapshot.runRow.source_commit ?? null,
    demandTitle: snapshot.runRow.demand_title ?? '',
    demandBody: snapshot.runRow.demand_body ?? '',
    createdAt: snapshot.runRow.created_at,
    updatedAt: snapshot.runRow.updated_at,
    nodes: snapshot.nodes,
    attempts: snapshot.attempts,
  });
  addExportFile('run.json', `${JSON.stringify(runMeta, null, 2)}\n`);

  // 2. Audit events chain (redacted payloads; preserves hash metadata)
  const sanitizedAudit = snapshot.auditEvents.map((ev) => ({
    id: ev.id,
    type: ev.type,
    principalId: ev.principal_id ?? null,
    principalKind: ev.principal_kind ?? null,
    payload: redactJson(
      typeof ev.payload === 'string' ? JSON.parse(ev.payload) : ev.payload,
    ),
    prevHash: ev.prev_hash ?? null,
    hash: ev.hash,
    createdAt: ev.created_at,
  }));
  addExportFile(
    'audit-chain.json',
    `${JSON.stringify({ verification: snapshot.auditCheck, events: sanitizedAudit }, null, 2)}\n`,
  );

  // 3. Redacted artifact documents with safe repo-relative path resolution & pre-redaction SHA-256 verification
  const usedDocNames = new Set<string>();
  const docIndex: Array<Record<string, unknown>> = [];
  const documentIssues: RunBundleManifest['documentIssues'] = [];

  for (const art of snapshot.artifacts) {
    const artifactId = String(art.id ?? '');
    const docKey = String(art.doc_key ?? art.type ?? 'doc');
    const version = Number(art.version ?? 1);
    const fname = safeDocFilename(docKey, version, artifactId, usedDocNames);
    const storedPath = String(art.path ?? '');
    const expectedSha = typeof art.sha256 === 'string' ? art.sha256.trim() : '';
    const isArchived = Number(art.archived ?? 0) === 1;

    let content = '';
    let sourceStatus: ExportDocumentSourceStatus = 'missing';

    const resolvedSource = resolveArtifactSourcePath(storedPath, effectiveRepoPath);
    if (resolvedSource.invalid) {
      sourceStatus = 'invalid_path';
    } else if (resolvedSource.absPath && existsSync(resolvedSource.absPath)) {
      try {
        const st = lstatSync(resolvedSource.absPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          sourceStatus = 'invalid_path';
        } else if (st.size > MAX_EXPORT_ARTIFACT_BYTES) {
          sourceStatus = 'oversized';
        } else {
          const rawBuf = readFileSync(resolvedSource.absPath);
          const actualSha = sha256Buffer(rawBuf);
          // R2-3: Require a valid 64-hex expected SHA-256 matching the raw file digest to mark `ok`!
          if (!expectedSha || !SHA256_HEX_RE.test(expectedSha) || actualSha !== expectedSha.toLowerCase()) {
            sourceStatus = 'digest_mismatch';
          } else {
            sourceStatus = 'ok';
            content = redactStr(rawBuf.toString('utf8'));
          }
        }
      } catch {
        sourceStatus = isArchived ? 'archived' : 'missing';
      }
    } else {
      sourceStatus = isArchived ? 'archived' : 'missing';
    }

    if (sourceStatus !== 'ok') {
      documentIssues.push({ artifactId, docKey, sourceStatus });
      const fallbackSummary = art.summary ? redactStr(String(art.summary)) : '';
      content = [
        `<!-- tekon-export-status: ${sourceStatus} -->`,
        fallbackSummary || `[Document unavailable: ${sourceStatus}]`,
        '',
      ].join('\n');
    }

    const relDocPath = `documents/${fname}`;
    addExportFile(relDocPath, content);
    docIndex.push({
      id: artifactId,
      nodeId: art.node_id,
      docKey,
      title: redactStr(String(art.title ?? docKey)),
      version,
      exportedPath: relDocPath,
      sourceStatus,
      originalSha256: expectedSha || null,
      createdAt: art.created_at,
    });
  }
  addExportFile('documents/index.json', `${JSON.stringify(docIndex, null, 2)}\n`);

  // 4. Human-readable README summary
  const summaryLines = [
    `# Tekon Read-Only Run Export: ${runId}`,
    '',
    `- **Status**: ${String(snapshot.runRow.status)}`,
    `- **Audit Chain**: ${snapshot.auditCheck.valid ? 'VALID' : 'BROKEN'} (${snapshot.auditEvents.length} events)`,
    `- **Nodes**: ${snapshot.nodes.length}`,
    `- **Attempts**: ${snapshot.attempts.length}`,
    `- **Documents**: ${docIndex.length} (issues: ${documentIssues.length})`,
    `- **Redactions Applied**: ${redactionCount}`,
    '',
    '> This bundle is read-only and secret-redacted. Verify integrity with `tekon export verify <dir>` or `verifyExportedRunBundle()`.',
    '',
  ];
  addExportFile('README.md', summaryLines.join('\n'));

  written.sort((a, b) => a.path.localeCompare(b.path));

  const manifest: RunBundleManifest = {
    schemaVersion: 1,
    runId,
    exportedAt: new Date().toISOString(),
    readOnly: true,
    redacted: true,
    auditChainValid: snapshot.auditCheck.valid,
    auditEventCount: snapshot.auditEvents.length,
    documentIssues,
    files: written,
  };
  const manifestPath = join(targetDir, 'manifest.json');
  writeFileNoFollow(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  return {
    outDir: targetDir,
    manifestPath,
    manifest,
    redactionCount,
  };
}

/**
 * Verifies every file listed in an exported bundle's `manifest.json` against its SHA-256 digest,
 * rejecting symlinks, path traversal, missing files, or tampered contents.
 */
export function verifyExportedRunBundle(bundleDir: string): VerifyRunBundleResult {
  const errors: string[] = [];
  const resolved = resolve(bundleDir);
  const manifestPath = join(resolved, 'manifest.json');
  if (!existsSync(manifestPath)) {
    return { valid: false, runId: null, checkedFiles: 0, errors: ['manifest.json 不存在'] };
  }
  let manifest: RunBundleManifest;
  try {
    if (lstatSync(manifestPath).isSymbolicLink()) {
      return {
        valid: false,
        runId: null,
        checkedFiles: 0,
        errors: ['manifest.json 为符号链接，拒绝校验'],
      };
    }
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as RunBundleManifest;
  } catch (err) {
    return {
      valid: false,
      runId: null,
      checkedFiles: 0,
      errors: [`manifest.json 解析失败: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
  if (manifest.schemaVersion !== 1 || !manifest.runId || !Array.isArray(manifest.files)) {
    return {
      valid: false,
      runId: manifest.runId ?? null,
      checkedFiles: 0,
      errors: ['manifest.json 结构无效'],
    };
  }

  let checkedFiles = 0;
  for (const entry of manifest.files) {
    if (!entry.path || entry.path.includes('..') || entry.path.startsWith('/')) {
      errors.push(`非法文件路径: ${entry.path}`);
      continue;
    }
    const target = resolve(resolved, entry.path);
    const rel = relative(resolved, target);
    if (rel.startsWith('..') || rel.startsWith('/')) {
      errors.push(`路径越界: ${entry.path}`);
      continue;
    }
    if (!existsSync(target)) {
      errors.push(`缺失文件: ${entry.path}`);
      continue;
    }
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      errors.push(`非法文件类型或符号链接: ${entry.path}`);
      continue;
    }
    const buf = readFileSync(target);
    const actualSha = sha256Buffer(buf);
    if (actualSha !== entry.sha256) {
      errors.push(`SHA-256 校验不匹配: ${entry.path}`);
      continue;
    }
    if (statSync(target).size !== entry.sizeBytes) {
      errors.push(`文件大小不匹配: ${entry.path}`);
      continue;
    }
    checkedFiles += 1;
  }

  return {
    valid: errors.length === 0,
    runId: manifest.runId,
    checkedFiles,
    errors,
  };
}
