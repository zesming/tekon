import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { scanTextForSecrets } from '../security/secrets.js';
import { computeWorktreeContentDigest } from '../runtime/escape-hatch.js';

export type DiffScopeKind = 'node' | 'run' | 'live';

export interface DiffFileSummary {
  path: string;
  oldPath?: string;
  status: 'A' | 'M' | 'D' | 'R';
  additions: number;
  deletions: number;
  isBinary: boolean;
  isGenerated: boolean;
  hasSecretWarning: boolean;
}

export type RunDiffState = 'no_changes' | 'ready' | 'pending_remote_merge' | 'mixed_partial';

export interface DiffSummaryResult {
  scopeKind: DiffScopeKind;
  baseSha: string;
  headSha: string;
  initialBaseCommit?: string | null;
  diffState?: RunDiffState;
  hasUnmergedRemoteBranches?: boolean;
  liveDigest?: string;
  files: DiffFileSummary[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface DiffLineEntry {
  type: 'ctx' | 'add' | 'del';
  oldLine: number | null;
  newLine: number | null;
  text: string;
  secretWarning: boolean;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLineEntry[];
}

export interface DiffFileDetailResult {
  filePath: string;
  oldPath?: string;
  status: 'A' | 'M' | 'D' | 'R';
  isBinary: boolean;
  truncated: boolean;
  totalLines: number;
  hunks: DiffHunk[];
}

const GENERATED_PATTERNS = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/u,
  /\.min\.(js|css)$/u,
  /(^|\/)(dist|build)\//u,
];

const MAX_DIFF_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_LINES = 2000;

function isGeneratedPath(filePath: string): boolean {
  return GENERATED_PATTERNS.some((re) => re.test(filePath));
}

function runGitReadOnly(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

function listUntrackedFilesReadOnly(worktreePath: string): string[] {
  const raw = runGitReadOnly(worktreePath, [
    'status',
    '--porcelain=v1',
    '-uall',
    '-z',
  ]);
  const files: string[] = [];
  for (const token of raw.split('\0')) {
    if (!token) continue;
    if (token.startsWith('?? ')) {
      const p = token.slice(3);
      if (p && p !== '.tekon' && !p.startsWith('.tekon/')) {
        files.push(p);
      }
    }
  }
  return files.sort();
}

function assertSafePathInWorktree(worktreePath: string, relPath: string): string {
  const rootReal = realpathSync(worktreePath);
  const abs = resolve(rootReal, relPath);
  const rel = relative(rootReal, abs);
  if (!rel || rel.startsWith('..') || rel.startsWith('/')) {
    throw new Error(`DIFF_PATH_OUT_OF_BOUNDS: 路径越界：${relPath}`);
  }
  if (!existsSync(abs)) {
    throw new Error(`DIFF_FILE_NOT_FOUND: 文件不存在：${relPath}`);
  }
  if (lstatSync(abs).isSymbolicLink()) {
    throw new Error(`DIFF_SYMLINK_REJECTED: 禁止读取符号链接：${relPath}`);
  }
  return abs;
}

function parseNumstatAndStatus(
  cwd: string,
  diffArgs: string[],
): DiffFileSummary[] {
  // MF-16: Always use NUL-delimited (-z) git output for exact filename/rename handling!
  const nameStatusRaw = runGitReadOnly(cwd, ['diff', '--name-status', '-M', '-z', ...diffArgs]);
  const numstatRaw = runGitReadOnly(cwd, ['diff', '--numstat', '-M', '-z', ...diffArgs]);

  const statusMap = new Map<string, { status: 'A' | 'M' | 'D' | 'R'; oldPath?: string }>();
  const nsTokens = nameStatusRaw.split('\0');
  for (let i = 0; i < nsTokens.length; ) {
    const code = nsTokens[i++];
    if (!code) break;
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = nsTokens[i++];
      const newPath = nsTokens[i++];
      if (oldPath && newPath) {
        statusMap.set(newPath, { status: 'R', oldPath });
      }
    } else {
      const filePath = nsTokens[i++];
      if (filePath) {
        const st = code.startsWith('A') ? 'A' : code.startsWith('D') ? 'D' : 'M';
        statusMap.set(filePath, { status: st });
      }
    }
  }

  const files: DiffFileSummary[] = [];
  const numTokens = numstatRaw.split('\0');
  for (let i = 0; i < numTokens.length; ) {
    const rec = numTokens[i++];
    if (!rec) break;
    // MF-16: Split only on the first 2 tabs so filenames containing literal '\t' are preserved intact!
    const tab1 = rec.indexOf('\t');
    if (tab1 < 0) continue;
    const tab2 = rec.indexOf('\t', tab1 + 1);
    if (tab2 < 0) continue;
    const addStr = rec.slice(0, tab1);
    const delStr = rec.slice(tab1 + 1, tab2);
    const isBinary = addStr === '-' || delStr === '-';
    const additions = isBinary ? 0 : Number(addStr) || 0;
    const deletions = isBinary ? 0 : Number(delStr) || 0;
    let path = rec.slice(tab2 + 1);
    if (path === '') {
      // Rename entry under `-z`: empty 3rd column followed by oldPath\0newPath\0
      const _oldP = numTokens[i++];
      const newP = numTokens[i++];
      path = newP ?? _oldP ?? '';
    }
    if (!path || path === '.tekon' || path.startsWith('.tekon/')) continue;
    const meta = statusMap.get(path) ?? { status: 'M' as const };
    files.push({
      path,
      ...(meta.oldPath ? { oldPath: meta.oldPath } : {}),
      status: meta.status,
      additions,
      deletions,
      isBinary,
      isGenerated: isGeneratedPath(path),
      hasSecretWarning: false,
    });
  }
  return files;
}

export function computeGitDiffSummary(options: {
  repoPath: string;
  scopeKind: DiffScopeKind;
  baseSha: string;
  headSha: string;
  worktreePath?: string;
  ignoreWhitespace?: boolean;
}): DiffSummaryResult {
  const cwd = options.scopeKind === 'live' && options.worktreePath
    ? options.worktreePath
    : options.repoPath;
  const wsFlag = options.ignoreWhitespace ? ['-w'] : [];
  const diffArgs =
    options.scopeKind === 'live'
      ? [...wsFlag, options.baseSha]
      : [...wsFlag, `${options.baseSha}..${options.headSha}`];

  const files = parseNumstatAndStatus(cwd, diffArgs);

  let liveDigest: string | undefined;
  if (options.scopeKind === 'live' && options.worktreePath) {
    // MF-20: Use the exact same canonical computeWorktreeContentDigest as submitDiffReview!
    liveDigest = computeWorktreeContentDigest(options.worktreePath);
    const seen = new Set(files.map((f) => f.path));
    for (const rel of listUntrackedFilesReadOnly(options.worktreePath)) {
      if (seen.has(rel)) continue;
      try {
        const abs = assertSafePathInWorktree(options.worktreePath, rel);
        const buf = readFileSync(abs);
        const bin = isBinaryBuffer(buf);
        const text = bin ? '' : buf.toString('utf8');
        const additions = bin ? 0 : text.split(/\r?\n/u).length;
        const hasSecretWarning = !bin && scanTextForSecrets(text).length > 0;
        files.push({
          path: rel,
          status: 'A',
          additions,
          deletions: 0,
          isBinary: bin,
          isGenerated: isGeneratedPath(rel),
          hasSecretWarning,
        });
      } catch {
        // Skip unreadable untracked entry
      }
    }
  }

  const totalAdditions = files.reduce((s, f) => s + f.additions, 0);
  const totalDeletions = files.reduce((s, f) => s + f.deletions, 0);
  return {
    scopeKind: options.scopeKind,
    baseSha: options.baseSha,
    headSha: options.headSha,
    ...(liveDigest ? { liveDigest } : {}),
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
    totalAdditions,
    totalDeletions,
  };
}

function parseUnifiedPatchToHunks(
  patchText: string,
  maxLines: number,
): { hunks: DiffHunk[]; totalLines: number; truncated: boolean } {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let totalLines = 0;
  let emittedLines = 0;
  let truncated = false;

  for (const rawLine of patchText.split(/\r?\n/u)) {
    const hunkMatch = rawLine.match(
      /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/u,
    );
    if (hunkMatch) {
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[3]);
      current = {
        header: rawLine,
        oldStart: oldLine,
        oldCount: hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1,
        newStart: newLine,
        newCount: hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1,
        lines: [],
      };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    if (rawLine.startsWith('\\ No newline')) continue;

    let type: 'ctx' | 'add' | 'del' | null = null;
    let text = rawLine;
    let lineOld: number | null = null;
    let lineNew: number | null = null;

    if (rawLine.startsWith('+')) {
      type = 'add';
      text = rawLine.slice(1);
      lineNew = newLine++;
    } else if (rawLine.startsWith('-')) {
      type = 'del';
      text = rawLine.slice(1);
      lineOld = oldLine++;
    } else if (rawLine.startsWith(' ')) {
      type = 'ctx';
      text = rawLine.slice(1);
      lineOld = oldLine++;
      lineNew = newLine++;
    }
    if (!type) continue;

    totalLines++;
    if (emittedLines < maxLines) {
      current.lines.push({
        type,
        oldLine: lineOld,
        newLine: lineNew,
        text,
        secretWarning: scanTextForSecrets(text).length > 0,
      });
      emittedLines++;
    } else {
      truncated = true;
    }
  }

  return { hunks, totalLines, truncated };
}

export function computeGitDiffFileDetail(options: {
  repoPath: string;
  scopeKind: DiffScopeKind;
  baseSha: string;
  headSha: string;
  filePath: string;
  worktreePath?: string;
  contextLines?: number;
  ignoreWhitespace?: boolean;
  maxLines?: number;
}): DiffFileDetailResult {
  // Validate filePath belongs to the authorized Diff summary (I-07)!
  const summary = computeGitDiffSummary({
    repoPath: options.repoPath,
    scopeKind: options.scopeKind,
    baseSha: options.baseSha,
    headSha: options.headSha,
    worktreePath: options.worktreePath,
    ignoreWhitespace: options.ignoreWhitespace,
  });
  const matched = summary.files.find((f) => f.path === options.filePath);
  if (!matched) {
    throw new Error(
      `DIFF_FILE_UNAUTHORIZED: 文件 '${options.filePath}' 不属于当前授权的 Diff 范围。`,
    );
  }
  if (matched.isBinary) {
    return {
      filePath: matched.path,
      oldPath: matched.oldPath,
      status: matched.status,
      isBinary: true,
      truncated: false,
      totalLines: 0,
      hunks: [],
    };
  }

  const maxLines = Math.max(50, Math.min(options.maxLines ?? DEFAULT_MAX_LINES, 5000));
  const contextLines = Math.max(0, Math.min(options.contextLines ?? 3, 20));
  const cwd =
    options.scopeKind === 'live' && options.worktreePath
      ? options.worktreePath
      : options.repoPath;

  // Handle untracked file in live mode
  if (
    options.scopeKind === 'live' &&
    options.worktreePath &&
    matched.status === 'A' &&
    listUntrackedFilesReadOnly(options.worktreePath).includes(matched.path)
  ) {
    const abs = assertSafePathInWorktree(options.worktreePath, matched.path);
    const buf = readFileSync(abs);
    if (buf.byteLength > MAX_DIFF_FILE_BYTES || isBinaryBuffer(buf)) {
      return {
        filePath: matched.path,
        status: 'A',
        isBinary: isBinaryBuffer(buf),
        truncated: buf.byteLength > MAX_DIFF_FILE_BYTES,
        totalLines: 0,
        hunks: [],
      };
    }
    const allLines = buf.toString('utf8').split(/\r?\n/u);
    const truncated = allLines.length > maxLines;
    const shown = allLines.slice(0, maxLines);
    return {
      filePath: matched.path,
      status: 'A',
      isBinary: false,
      truncated,
      totalLines: allLines.length,
      hunks: [
        {
          header: `@@ -0,0 +1,${allLines.length} @@`,
          oldStart: 0,
          oldCount: 0,
          newStart: 1,
          newCount: allLines.length,
          lines: shown.map((text, idx) => ({
            type: 'add',
            oldLine: null,
            newLine: idx + 1,
            text,
            secretWarning: scanTextForSecrets(text).length > 0,
          })),
        },
      ],
    };
  }

  const wsFlag = options.ignoreWhitespace ? ['-w'] : [];
  const diffRange =
    options.scopeKind === 'live'
      ? [options.baseSha]
      : [`${options.baseSha}..${options.headSha}`];
  const patch = runGitReadOnly(cwd, [
    'diff',
    `-U${contextLines}`,
    '-M',
    ...wsFlag,
    ...diffRange,
    '--',
    ...(matched.oldPath
      ? [`${':(literal)'}${matched.oldPath}`, `${':(literal)'}${matched.path}`]
      : [`${':(literal)'}${matched.path}`]),
  ]);

  const parsed = parseUnifiedPatchToHunks(patch, maxLines);
  return {
    filePath: matched.path,
    oldPath: matched.oldPath,
    status: matched.status,
    isBinary: false,
    truncated: parsed.truncated,
    totalLines: parsed.totalLines,
    hunks: parsed.hunks,
  };
}
