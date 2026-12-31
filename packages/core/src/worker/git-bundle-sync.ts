import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import Database from 'better-sqlite3';

import {
  describeArtifactBytes,
  type ArtifactDescriptor,
} from '../artifact/transport.js';
import { ensurePrivateDir, ensurePrivateFileMode, resolveHubDir } from '../hub/hub-db.js';
import { scanTextForSecrets } from '../security/secrets.js';
import { checkWriteScopeCompliance } from '../workflow/write-scope.js';

export const MAX_WORKER_ARTIFACT_BYTES = 20 * 1024 * 1024; // 20 MiB (Worker -> Hub uploads: incremental writeback / WIP / evidence)
export const MAX_REPO_SNAPSHOT_BUNDLE_BYTES = 128 * 1024 * 1024; // 128 MiB (Hub -> Worker initial repo snapshot bundle)
export const MAX_WRITEBACK_COMMITS = 500;
export const MAX_WRITEBACK_OBJECTS = 5_000;
export const MAX_WRITEBACK_UNPACKED_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MAX_WRITEBACK_BLOB_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_WRITEBACK_DIFF_BYTES = 64 * 1024 * 1024; // 64 MiB
export const ZERO_GIT_OID = '0000000000000000000000000000000000000000';
const COMMIT_OID_RE = /^[0-9a-f]{40}$/u;
const SAFE_TARGET_BRANCH_RE =
  /^(?:tekon\/(?:(?:wip|manual)\/)?[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+|tekon-gen\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/g[1-9]\d*)$/u;

export function isValidWritebackTargetBranch(branch: string): boolean {
  const trimmed = branch.trim();
  if (!trimmed || trimmed.includes('..') || trimmed !== branch) return false;
  return SAFE_TARGET_BRANCH_RE.test(trimmed);
}
const HARDENED_GIT_CONFIG_ARGS = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'commit.gpgsign=false',
] as const;

function hardenedGitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
}

function execGitAsync(
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    maxBuffer?: number;
    encoding?: 'utf8' | 'buffer';
  } = {},
): Promise<string | Buffer> {
  const fullArgs = [...HARDENED_GIT_CONFIG_ARGS, ...args];
  return new Promise((res, rej) => {
    execFile(
      'git',
      fullArgs,
      {
        cwd: options.cwd,
        env: hardenedGitEnv(options.env),
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
        encoding: options.encoding === 'buffer' ? 'buffer' : 'utf8',
      },
      (err, stdout, stderr) => {
        if (err) {
          const stderrText =
            typeof stderr === 'string'
              ? stderr.trim()
              : Buffer.isBuffer(stderr)
                ? stderr.toString('utf8').trim()
                : '';
          const wrapped = new Error(
            stderrText ? `${err.message}: ${stderrText.slice(0, 400)}` : err.message,
          ) as NodeJS.ErrnoException;
          wrapped.code = (err as NodeJS.ErrnoException).code;
          rej(wrapped);
          return;
        }
        res(stdout);
      },
    );
  });
}

async function execGitText(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBuffer?: number } = {},
): Promise<string> {
  const out = await execGitAsync(args, { ...options, encoding: 'utf8' });
  return typeof out === 'string' ? out : out.toString('utf8');
}

async function execGitBuffer(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBuffer?: number } = {},
): Promise<Buffer> {
  const out = await execGitAsync(args, { ...options, encoding: 'buffer' });
  return Buffer.isBuffer(out) ? out : Buffer.from(out, 'utf8');
}

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/-]{1,128}$/u;

export function assertSafeGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    !SAFE_GIT_REF_RE.test(trimmed)
  ) {
    throw new Error(`INVALID_GIT_REF: 非法 Git 引用 '${ref}'。`);
  }
  return trimmed;
}

export function sanitizeArtifactFilename(raw: string): string {
  const clean = basename(raw.trim()).replace(/[^A-Za-z0-9._-]/gu, '_');
  if (!clean || clean === '.' || clean === '..' || clean.includes('..')) {
    throw new Error(`INVALID_ARTIFACT_FILENAME: 非法产物文件名 '${raw}'。`);
  }
  return clean.slice(0, 120);
}

function isSymlinkEntry(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

const OS_MOUNT_SYMLINKS = new Set(['/var', '/tmp', '/etc']);
const MAX_TRUSTED_MOUNT_SYMLINK_HOPS = 8;

export interface SymlinkAncestorCheckOptions {
  /** Custom error formatter when an untrusted symlink is encountered. */
  formatError?: (symlinkPath: string) => string;
  /** Optional upper-bound directory at which to stop walking (initial path only; resolved mount targets always walk to `/`). */
  stopAtDir?: string;
  /** Injectable fs/process probes for deterministic unit tests. */
  lstatFn?: typeof lstatSync;
  statFn?: typeof statSync;
  readlinkFn?: typeof readlinkSync;
  getuidFn?: () => number;
}

/**
 * Verifies that `targetPath` and its ancestor directories do NOT traverse attacker-controlled symbolic links
 * (including dangling symlinks — uses `lstatSync` directly, NEVER `existsSync`!), while permitting:
 * 1. Well-known OS mount symlinks (`/var`, `/tmp`, `/etc` on macOS).
 * 2. Strict ANCESTOR root-owned OS/admin mount symlinks (e.g. cloud Linux `/home/<user> -> /data00/home/<user>`)
 *    ONLY when running as a non-root process (`getuid() !== 0`), the symlink itself is owned by `uid 0`,
 *    its parent directory is a non-symlink directory owned by `uid 0` with no group/world write bits
 *    (`(parent.mode & 0o022) === 0`), its resolved target exists as a real directory, AND the entire
 *    ancestor chain of the resolved target is itself verified free of untrusted symlinks.
 */
export function assertNoUntrustedSymlinkAncestors(
  targetPath: string,
  options: SymlinkAncestorCheckOptions = {},
): void {
  const formatError =
    options.formatError ??
    ((symlinkPath: string) => `GIT_BUNDLE_SYMLINK_ANCESTOR: 拒绝包含符号链接的路径 '${symlinkPath}'。`);
  const lstat = options.lstatFn ?? lstatSync;
  const stat = options.statFn ?? statSync;
  const readlink = options.readlinkFn ?? readlinkSync;
  const getuid =
    options.getuidFn ?? (typeof process.getuid === 'function' ? () => process.getuid!() : undefined);

  const absTarget = resolve(targetPath);
  const stop = options.stopAtDir ? resolve(options.stopAtDir) : null;
  const checked = new Set<string>();
  const pending: Array<{ path: string; allowStop: boolean; isLeafTarget: boolean }> = [
    { path: absTarget, allowStop: true, isLeafTarget: true },
  ];
  let trustedHops = 0;

  const isTrustedRootMountSymlink = (
    cur: string,
    st: Stats,
    isLeaf: boolean,
  ): string | null => {
    if (OS_MOUNT_SYMLINKS.has(cur)) return '';
    // Leaf target itself (e.g. bundle file, workdir, workspace root) can NEVER be a symlink!
    if (isLeaf) return null;
    // Only trust uid=0 symlinks when the current process is non-root (so non-root attackers cannot forge uid=0).
    if (!getuid || getuid() === 0) return null;
    if (st.uid !== 0) return null;
    const parent = dirname(cur);
    if (parent === cur) return null;
    let parentSt: Stats | undefined;
    try {
      parentSt = lstat(parent);
    } catch {
      return null;
    }
    if (
      !parentSt ||
      parentSt.isSymbolicLink() ||
      !parentSt.isDirectory() ||
      parentSt.uid !== 0 ||
      (parentSt.mode & 0o022) !== 0
    ) {
      return null;
    }
    let finalSt: Stats | undefined;
    try {
      finalSt = stat(cur);
    } catch {
      return null;
    }
    if (!finalSt?.isDirectory()) return null;
    let rawLinkTarget: string;
    try {
      rawLinkTarget = readlink(cur, 'utf8');
    } catch {
      return null;
    }
    return resolve(parent, rawLinkTarget);
  };

  while (pending.length > 0) {
    const item = pending.pop()!;
    let cur = item.path;
    let isLeaf = item.isLeafTarget;
    while (!checked.has(cur)) {
      checked.add(cur);
      let st: Stats | undefined;
      try {
        st = lstat(cur);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
      if (st?.isSymbolicLink()) {
        const nextTarget = isTrustedRootMountSymlink(cur, st, isLeaf);
        if (nextTarget === null) {
          throw new Error(formatError(cur));
        }
        if (nextTarget.length > 0) {
          trustedHops += 1;
          if (trustedHops > MAX_TRUSTED_MOUNT_SYMLINK_HOPS) {
            throw new Error(formatError(cur));
          }
          // Verify the resolved target AND all its ancestors up to `/`!
          pending.push({ path: nextTarget, allowStop: false, isLeafTarget: false });
        }
      }
      if (item.allowStop && stop && cur === stop) break;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
      isLeaf = false;
    }
  }
}

/**
 * P1-16: Verifies that `targetPath` and its ancestor directories do NOT traverse untrusted symbolic links.
 */
function assertNoSymlinkAncestors(targetPath: string, stopAtDir?: string): void {
  assertNoUntrustedSymlinkAncestors(targetPath, { stopAtDir });
}

function writeBufferAtomicallyPrivate(targetPath: string, bytes: Buffer): void {
  const abs = resolve(targetPath);
  assertNoSymlinkAncestors(abs);
  mkdirSync(dirname(abs), { recursive: true });
  const tmpPath = join(
    dirname(abs),
    `.tekon-bundle-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.tmp`,
  );
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const fd = openSync(tmpPath, flags, 0o600);
  try {
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
  try {
    if (isSymlinkEntry(abs)) {
      throw new Error(`GIT_BUNDLE_SYMLINK_DEST: 拒绝覆盖符号链接目标 '${abs}'。`);
    }
    renameSync(tmpPath, abs);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
  ensurePrivateFileMode(abs);
}

/**
 * P0-06 + P1-16: Creates a portable, self-contained Git bundle for ANY ref or bare commit SHA
 * (wrapping bare SHAs in an ephemeral `refs/tekon-tmp/bundle-*` named ref cleaned up in `finally`!)
 * with streaming stdout `maxBuffer` enforcement DURING generation!
 */
export function createGitBundleForRef(input: {
  repoPath: string;
  ref?: string;
  outBundlePath: string;
  maxBytes?: number;
}): { bundlePath: string; sha256: string; sizeBytes: number; headCommit: string } {
  const ref = assertSafeGitRef(input.ref ?? 'HEAD');
  const maxBytes = Math.min(
    MAX_REPO_SNAPSHOT_BUNDLE_BYTES,
    input.maxBytes ?? MAX_REPO_SNAPSHOT_BUNDLE_BYTES,
  );
  assertNoSymlinkAncestors(input.repoPath);
  assertNoSymlinkAncestors(input.outBundlePath);
  const headCommit = execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
    cwd: input.repoPath,
    encoding: 'utf8',
    timeout: 15_000,
  }).trim();

  // Always bundle via a controlled ephemeral named ref so BOTH `HEAD`, branches, AND bare historical
  // commit SHAs (where `git bundle create - <sha>` would otherwise fail with empty bundle!) succeed!
  const tempRef = `refs/tekon-tmp/bundle-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
  execFileSync('git', ['update-ref', tempRef, headCommit], {
    cwd: input.repoPath,
    stdio: 'pipe',
    timeout: 10_000,
  });

  let bytes: Buffer;
  try {
    bytes = execFileSync('git', ['bundle', 'create', '-', tempRef], {
      cwd: input.repoPath,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: maxBytes,
      timeout: 60_000,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOBUFS' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new Error(`GIT_BUNDLE_TOO_LARGE: 生成的 Git Bundle 超过 ${maxBytes} 字节上限，已在生成阶段中止。`);
    }
    throw err;
  } finally {
    try {
      execFileSync('git', ['update-ref', '-d', tempRef], {
        cwd: input.repoPath,
        stdio: 'ignore',
        timeout: 10_000,
      });
    } catch {
      // ignore cleanup error
    }
  }
  if (bytes.length > maxBytes) {
    throw new Error(
      `GIT_BUNDLE_TOO_LARGE: 生成的 Git Bundle (${bytes.length} 字节) 超过 ${maxBytes} 字节上限。`,
    );
  }
  writeBufferAtomicallyPrivate(input.outBundlePath, bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return {
    bundlePath: input.outBundlePath,
    sha256,
    sizeBytes: bytes.length,
    headCommit,
  };
}

/**
 * P1-16: Verifies a received Git bundle (no symlink ancestors on bundle OR destination,
 * size limit, optional SHA-256 & expected HEAD commit) and clones from an immutable private
 * temp copy of the verified bytes so Git is guaranteed to read the exact verified content!
 */
export function verifyAndExtractGitBundle(input: {
  bundlePath: string;
  destDir: string;
  expectedSha256?: string;
  expectedHeadCommit?: string;
  maxBytes?: number;
}): { destDir: string; headCommit: string; sha256: string } {
  // Check input bundle AND all its ancestor directories FIRST!
  assertNoSymlinkAncestors(input.bundlePath);
  if (!existsSync(input.bundlePath)) {
    throw new Error('GIT_BUNDLE_MISSING: Git Bundle 文件不存在。');
  }
  const st = lstatSync(input.bundlePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('GIT_BUNDLE_INVALID: 拒绝符号链接或非普通文件 Bundle。');
  }
  const maxBytes = Math.min(
    MAX_REPO_SNAPSHOT_BUNDLE_BYTES,
    input.maxBytes ?? MAX_REPO_SNAPSHOT_BUNDLE_BYTES,
  );
  if (st.size > maxBytes) {
    throw new Error(`GIT_BUNDLE_TOO_LARGE: Git Bundle 超过 ${maxBytes} 字节上限。`);
  }
  const bundleBytes = readFileSync(input.bundlePath);
  if (bundleBytes.length > maxBytes) {
    throw new Error(`GIT_BUNDLE_TOO_LARGE: Git Bundle 超过 ${maxBytes} 字节上限。`);
  }
  const actualSha = createHash('sha256').update(bundleBytes).digest('hex');
  if (input.expectedSha256 && actualSha !== input.expectedSha256) {
    throw new Error('GIT_BUNDLE_SHA_MISMATCH: Git Bundle SHA-256 校验不匹配。');
  }

  // Reject symlinked destination or parent directories
  assertNoSymlinkAncestors(input.destDir);
  const absDest = resolve(input.destDir);
  const destParent = dirname(absDest);
  mkdirSync(destParent, { recursive: true });
  if (isSymlinkEntry(absDest)) {
    throw new Error('GIT_BUNDLE_SYMLINK_DEST: 拒绝解压到符号链接目录。');
  }

  // Bind verified bytes to an exclusive private file before handing to `git clone` (eliminates TOCTOU!)
  const verifiedCopy = join(
    destParent,
    `.tekon-verified-bundle-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.bundle`,
  );
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const fd = openSync(verifiedCopy, flags, 0o600);
  try {
    writeFileSync(fd, bundleBytes);
  } finally {
    closeSync(fd);
  }

  try {
    // P0-06: Inspect exact advertised ref from bundle and fetch/checkout into clean repo so BOTH
    // `HEAD` bundles AND bare-SHA ephemeral-ref bundles check out the exact target commit!
    const headsOut = execFileSync('git', ['bundle', 'list-heads', verifiedCopy], {
      encoding: 'utf8',
      timeout: 10_000,
    }).trim();
    const firstLine = headsOut.split(/\r?\n/u).find((l) => l.trim().length > 0);
    const bundleRef = firstLine?.trim().split(/\s+/u)[1];
    if (!bundleRef) {
      throw new Error('GIT_BUNDLE_INVALID: Git Bundle 不包含任何有效引用。');
    }
    execFileSync('git', ['init', '-q', absDest], { stdio: 'pipe', timeout: 15_000 });
    execFileSync('git', ['-C', absDest, 'fetch', '-q', verifiedCopy, bundleRef], {
      stdio: 'pipe',
      timeout: 30_000,
    });
    execFileSync('git', ['-C', absDest, 'checkout', '-q', '-B', 'tekon-work', 'FETCH_HEAD'], {
      stdio: 'pipe',
      timeout: 15_000,
    });
  } finally {
    try {
      unlinkSync(verifiedCopy);
    } catch {
      // ignore
    }
  }

  const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: absDest,
    encoding: 'utf8',
    timeout: 10_000,
  }).trim();
  if (input.expectedHeadCommit && headCommit !== input.expectedHeadCommit) {
    throw new Error(
      `GIT_BUNDLE_COMMIT_MISMATCH: Bundle HEAD (${headCommit}) 与预期提交 (${input.expectedHeadCommit}) 不一致。`,
    );
  }
  return { destDir: absDest, headCommit, sha256: actualSha };
}

/**
 * P1-16: Safely persists a Worker-uploaded binary artifact under `~/.tekon/hub/worker-artifacts/<jobId>/`
 * verifying trusted hub root & `artifactsBase` have NO symlinks + atomic `O_CREAT|O_EXCL|O_NOFOLLOW` + rename.
 */
export function storeWorkerArtifactBytes(input: {
  userHome?: string;
  jobId: string;
  filename: string;
  content: Buffer;
  maxBytes?: number;
}): { filename: string; sha256: string; sizeBytes: number; storagePath: string } {
  const maxBytes = Math.min(MAX_WORKER_ARTIFACT_BYTES, input.maxBytes ?? MAX_WORKER_ARTIFACT_BYTES);
  if (input.content.length === 0) {
    throw new Error('WORKER_ARTIFACT_EMPTY: 上传产物内容不能为空。');
  }
  if (input.content.length > maxBytes) {
    throw new Error(`WORKER_ARTIFACT_TOO_LARGE: 上传产物超过 ${maxBytes} 字节上限。`);
  }
  const safeJobId = sanitizeArtifactFilename(input.jobId);
  const safeFilename = sanitizeArtifactFilename(input.filename);
  const sha256 = createHash('sha256').update(input.content).digest('hex');

  const hubDir = resolveHubDir(input.userHome);
  assertNoSymlinkAncestors(hubDir);
  const artifactsBase = join(hubDir, 'worker-artifacts');
  // Reject symlinked artifactsBase BEFORE ensurePrivateDir/realpath!
  if (isSymlinkEntry(artifactsBase)) {
    throw new Error('WORKER_ARTIFACT_SYMLINK: 拒绝符号链接产物根目录 worker-artifacts。');
  }
  ensurePrivateDir(artifactsBase);
  if (isSymlinkEntry(artifactsBase)) {
    throw new Error('WORKER_ARTIFACT_SYMLINK: 拒绝符号链接产物根目录 worker-artifacts。');
  }
  const rootDir = join(artifactsBase, safeJobId);
  if (isSymlinkEntry(rootDir)) {
    throw new Error('WORKER_ARTIFACT_SYMLINK: 拒绝符号链接产物目录。');
  }
  ensurePrivateDir(rootDir);
  if (isSymlinkEntry(rootDir)) {
    throw new Error('WORKER_ARTIFACT_SYMLINK: 拒绝符号链接产物目录。');
  }

  const realHub = realpathSync(hubDir);
  const realBase = realpathSync(artifactsBase);
  if (!realBase.startsWith(`${realHub}/`) && !realBase.startsWith(`${realHub}\\`)) {
    throw new Error('WORKER_ARTIFACT_PATH_ESCAPE: 产物根目录脱离可信 Hub 目录。');
  }
  const realRoot = realpathSync(rootDir);
  if (!realRoot.startsWith(`${realBase}/`) && !realRoot.startsWith(`${realBase}\\`)) {
    throw new Error('WORKER_ARTIFACT_PATH_ESCAPE: 产物目录越界。');
  }

  // P1-03: Unique per-upload filename prefix guarantees duplicate content uploads NEVER collide
  // with previously registered artifacts, so rollback `unlinkSync` can ONLY delete THIS upload's file!
  const uploadNonce = randomBytes(8).toString('hex');
  const finalPath = join(realRoot, `${uploadNonce}-${sha256.slice(0, 12)}-${safeFilename}`);
  const tmpPath = join(
    realRoot,
    `.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`,
  );

  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

  const fd = openSync(tmpPath, flags, 0o600);
  try {
    writeFileSync(fd, input.content);
  } finally {
    closeSync(fd);
  }

  try {
    if (isSymlinkEntry(finalPath)) {
      throw new Error('WORKER_ARTIFACT_SYMLINK: 拒绝覆盖符号链接目标。');
    }
    renameSync(tmpPath, finalPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }

  ensurePrivateFileMode(finalPath);
  return {
    filename: safeFilename,
    sha256,
    sizeBytes: input.content.length,
    storagePath: finalPath,
  };
}

// ── Isolated Worker Git-Dir Extraction, Incremental Bundle Creation & Zero-Gap Hub Landing ──

export interface GitDirIntegritySnapshot {
  gitDir: string;
  configSha256: string | null;
  commondirExists: boolean;
  hooksEntries: string[];
  infoEntries: string[];
}

function hashFileIfExistsStrict(filePath: string): string | null {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`WORKER_GIT_CONFIG_TAMPERED: Git 管理文件类型异常或为符号链接 '${basename(filePath)}'。`);
  }
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function listDirEntriesStrict(dirPath: string): string[] {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`WORKER_GIT_CONFIG_TAMPERED: Git 管理目录异常 '${basename(dirPath)}'。`);
  }
  const entries = readdirSync(dirPath).sort();
  const out: string[] = [];
  for (const name of entries) {
    const p = join(dirPath, name);
    const est = lstatSync(p);
    if (est.isSymbolicLink()) {
      throw new Error(`WORKER_GIT_CONFIG_TAMPERED: Git 管理目录含符号链接 '${name}'。`);
    }
    const digest = est.isFile()
      ? createHash('sha256').update(readFileSync(p)).digest('hex')
      : 'dir';
    out.push(`${name}:${digest}`);
  }
  return out;
}

export function snapshotGitDirIntegrity(gitDir: string): GitDirIntegritySnapshot {
  assertNoSymlinkAncestors(gitDir);
  const st = lstatSync(gitDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('WORKER_GIT_CONFIG_TAMPERED: gitDir 非普通目录。');
  }
  return {
    gitDir: resolve(gitDir),
    configSha256: hashFileIfExistsStrict(join(gitDir, 'config')),
    commondirExists: existsSync(join(gitDir, 'commondir')),
    hooksEntries: listDirEntriesStrict(join(gitDir, 'hooks')),
    infoEntries: listDirEntriesStrict(join(gitDir, 'info')),
  };
}

export function assertGitDirIntegrityIntact(snapshot: GitDirIntegritySnapshot): void {
  const current = snapshotGitDirIntegrity(snapshot.gitDir);
  if (
    current.configSha256 !== snapshot.configSha256 ||
    current.commondirExists !== snapshot.commondirExists ||
    JSON.stringify(current.hooksEntries) !== JSON.stringify(snapshot.hooksEntries) ||
    JSON.stringify(current.infoEntries) !== JSON.stringify(snapshot.infoEntries)
  ) {
    throw new Error(
      'WORKER_GIT_CONFIG_TAMPERED: 检测到 Git 管理目录（config/hooks/info/commondir）在执行期间被篡改，已 fail-closed 拒绝宿主机 Git 操作。',
    );
  }
}

/**
 * Extracts a verified Hub bundle with `--git-dir` STRICTLY OUTSIDE
 * the agent-visible `workTreeDir` so containers mounting only `workTreeDir` can NEVER access
 * or tamper with `.git/config`, `.git/hooks`, or `.git/commondir`!
 */
export function verifyAndExtractGitBundleIsolated(input: {
  bundlePath: string;
  gitDir: string;
  workTreeDir: string;
  expectedSha256?: string;
  expectedHeadCommit?: string;
  maxBytes?: number;
}): {
  gitDir: string;
  workTreeDir: string;
  headCommit: string;
  sha256: string;
  integritySnapshot: GitDirIntegritySnapshot;
} {
  assertNoSymlinkAncestors(input.bundlePath);
  if (!existsSync(input.bundlePath)) {
    throw new Error('GIT_BUNDLE_MISSING: Git Bundle 文件不存在。');
  }
  const st = lstatSync(input.bundlePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('GIT_BUNDLE_INVALID: 拒绝符号链接或非普通文件 Bundle。');
  }
  const maxBytes = Math.min(
    MAX_REPO_SNAPSHOT_BUNDLE_BYTES,
    input.maxBytes ?? MAX_REPO_SNAPSHOT_BUNDLE_BYTES,
  );
  if (st.size > maxBytes) {
    throw new Error(`GIT_BUNDLE_TOO_LARGE: Git Bundle 超过 ${maxBytes} 字节上限。`);
  }
  const bundleBytes = readFileSync(input.bundlePath);
  if (bundleBytes.length > maxBytes) {
    throw new Error(`GIT_BUNDLE_TOO_LARGE: Git Bundle 超过 ${maxBytes} 字节上限。`);
  }
  const actualSha = createHash('sha256').update(bundleBytes).digest('hex');
  if (input.expectedSha256 && actualSha !== input.expectedSha256) {
    throw new Error('GIT_BUNDLE_SHA_MISMATCH: Git Bundle SHA-256 校验不匹配。');
  }

  assertNoSymlinkAncestors(input.gitDir);
  assertNoSymlinkAncestors(input.workTreeDir);
  const absGitDir = resolve(input.gitDir);
  const absWorkTree = resolve(input.workTreeDir);
  ensurePrivateDir(absGitDir);
  ensurePrivateDir(absWorkTree);

  const verifiedCopy = join(
    dirname(absGitDir),
    `.tekon-iso-bundle-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.bundle`,
  );
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const fd = openSync(verifiedCopy, flags, 0o600);
  try {
    writeFileSync(fd, bundleBytes);
  } finally {
    closeSync(fd);
  }

  const gitEnv = hardenedGitEnv({
    GIT_DIR: absGitDir,
    GIT_WORK_TREE: absWorkTree,
  });

  try {
    const headsOut = execFileSync(
      'git',
      [...HARDENED_GIT_CONFIG_ARGS, 'bundle', 'list-heads', verifiedCopy],
      { encoding: 'utf8', env: gitEnv, timeout: 10_000 },
    ).trim();
    const firstLine = headsOut.split(/\r?\n/u).find((l) => l.trim().length > 0);
    const bundleRef = firstLine?.trim().split(/\s+/u)[1];
    if (!bundleRef) {
      throw new Error('GIT_BUNDLE_INVALID: Git Bundle 不包含任何有效引用。');
    }
    execFileSync('git', [...HARDENED_GIT_CONFIG_ARGS, 'init', '-q', '--bare', absGitDir], {
      stdio: 'pipe',
      env: hardenedGitEnv(),
      timeout: 15_000,
    });
    execFileSync('git', [...HARDENED_GIT_CONFIG_ARGS, 'config', 'core.bare', 'false'], {
      stdio: 'pipe',
      env: gitEnv,
      timeout: 10_000,
    });
    execFileSync('git', [...HARDENED_GIT_CONFIG_ARGS, 'fetch', '-q', verifiedCopy, bundleRef], {
      stdio: 'pipe',
      env: gitEnv,
      timeout: 30_000,
    });
    execFileSync(
      'git',
      [...HARDENED_GIT_CONFIG_ARGS, 'checkout', '-q', '-B', 'tekon-work', 'FETCH_HEAD'],
      { stdio: 'pipe', env: gitEnv, timeout: 15_000 },
    );
  } finally {
    try {
      unlinkSync(verifiedCopy);
    } catch {
      // ignore
    }
  }

  const headCommit = execFileSync('git', [...HARDENED_GIT_CONFIG_ARGS, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    env: gitEnv,
    timeout: 10_000,
  }).trim();
  if (input.expectedHeadCommit && headCommit !== input.expectedHeadCommit) {
    throw new Error(
      `GIT_BUNDLE_COMMIT_MISMATCH: Bundle HEAD (${headCommit}) 与预期提交 (${input.expectedHeadCommit}) 不一致。`,
    );
  }
  const integritySnapshot = snapshotGitDirIntegrity(absGitDir);
  return {
    gitDir: absGitDir,
    workTreeDir: absWorkTree,
    headCommit,
    sha256: actualSha,
    integritySnapshot,
  };
}

function assertChangedEntriesHaveNoSymlinks(absWorkTree: string, statusEntries: string[]): void {
  for (const entry of statusEntries) {
    const relPath = entry.slice(3);
    if (!relPath || relPath.startsWith('../') || relPath.includes('/../')) continue;
    const full = join(absWorkTree, relPath);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`WRITEBACK_PATH_UNSAFE: 改动路径包含符号链接 '${relPath}'，拒绝打包。`);
    }
  }
}

/**
 * Creates an incremental `baseCommit..HEAD` Git bundle on the Worker using isolated
 * `GIT_DIR` / `GIT_WORK_TREE` and hardened git config flags.
 */
export async function createIncrementalGitBundle(input: {
  gitDir?: string;
  workTreeDir: string;
  baseCommit: string;
  outBundlePath: string;
  autoCommitWorktree?: boolean;
  commitMessage?: string;
  integritySnapshot?: GitDirIntegritySnapshot;
  scanSecretsBeforeCommit?: boolean;
  maxBytes?: number;
}): Promise<
  | { hasChanges: false; baseCommit: string; headCommit: string }
  | {
      hasChanges: true;
      bundlePath: string;
      sha256: string;
      sizeBytes: number;
      baseCommit: string;
      headCommit: string;
      descriptor: ArtifactDescriptor;
    }
> {
  if (!COMMIT_OID_RE.test(input.baseCommit)) {
    throw new Error(`WRITEBACK_BASE_MISMATCH: 非法的 baseCommit OID '${input.baseCommit}'。`);
  }
  if (input.integritySnapshot) {
    assertGitDirIntegrityIntact(input.integritySnapshot);
  }
  assertNoSymlinkAncestors(input.workTreeDir);
  assertNoSymlinkAncestors(input.outBundlePath);
  const absWorkTree = resolve(input.workTreeDir);
  const env: NodeJS.ProcessEnv = {
    GIT_AUTHOR_NAME: 'Tekon Worker',
    GIT_AUTHOR_EMAIL: 'worker@tekon.local',
    GIT_COMMITTER_NAME: 'Tekon Worker',
    GIT_COMMITTER_EMAIL: 'worker@tekon.local',
    ...(input.gitDir
      ? { GIT_DIR: resolve(input.gitDir), GIT_WORK_TREE: absWorkTree }
      : {}),
  };
  const cwd = input.gitDir ? undefined : absWorkTree;

  if (input.autoCommitWorktree) {
    const statusBuf = await execGitBuffer(['status', '--porcelain=v1', '-uall', '-z'], { cwd, env });
    if (statusBuf.length > 0) {
      let statusOut: string;
      try {
        statusOut = new TextDecoder('utf-8', { fatal: true }).decode(statusBuf);
      } catch {
        throw new Error(
          input.scanSecretsBeforeCommit
            ? 'WIP_BINARY_UNSCANNABLE: 工作区变更路径包含非法 UTF-8 字节，拒绝打包未脱敏现场。'
            : 'WRITEBACK_PATH_UNSAFE: 工作区变更路径包含非法 UTF-8 字节，拒绝打包回写。',
        );
      }
      const entries = statusOut.split('\0').filter(Boolean);
      assertChangedEntriesHaveNoSymlinks(absWorkTree, entries);
      await execGitText(['add', '-A'], { cwd, env });
      const msg = (input.commitMessage?.trim() || 'tekon worker node changes').slice(0, 200);
      await execGitText(['commit', '--no-verify', '-q', '-m', msg], { cwd, env });
    }
  }

  const headCommit = (await execGitText(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd, env })).trim();
  if (headCommit === input.baseCommit) {
    return { hasChanges: false, baseCommit: input.baseCommit, headCommit };
  }

  try {
    await execGitText(['merge-base', '--is-ancestor', input.baseCommit, headCommit], { cwd, env });
  } catch {
    throw new Error('WRITEBACK_BASE_MISMATCH: Worker HEAD 未继承自预期 sourceCommit 基线。');
  }

  // Scan the ENTIRE outgoing commit range `baseCommit..headCommit` for WIP before creating bundle!
  let scannedCommits: string[] = [];
  if (input.scanSecretsBeforeCommit) {
    const revOut = (
      await execGitText(['rev-list', '--reverse', `${input.baseCommit}..${headCommit}`], { cwd, env })
    ).trim();
    const commits = revOut ? revOut.split(/\r?\n/u).filter(Boolean) : [];
    scannedCommits = commits;
    const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
    for (const c of commits) {
      const commitMsg = await readRawCommitMessageStrictUtf8(c, { cwd, env }, 'WIP_BINARY_UNSCANNABLE');
      const msgFindings = scanTextForSecrets(commitMsg, `wip-commit:${c.slice(0, 8)}`);
      if (msgFindings.length > 0) {
        throw new Error(
          `WIP_SECRET_DETECTED: 提交信息检测到潜在敏感凭据 (${msgFindings[0]!.ruleId})，拒绝打包未脱敏现场。`,
        );
      }
      const rawTreeBuf = await execGitBuffer(
        ['diff-tree', '-r', '--raw', '-z', '--no-renames', `${c}^`, c],
        { cwd, env, maxBuffer: 32 * 1024 * 1024 },
      );
      let rawTree: string;
      try {
        rawTree = strictUtf8.decode(rawTreeBuf);
      } catch {
        throw new Error(
          `WIP_BINARY_UNSCANNABLE: 变更文件路径包含非法 UTF-8 字节 (${c.slice(0, 8)})，拒绝打包未脱敏现场。`,
        );
      }
      const tokens = rawTree.split('\0');
      for (let idx = 0; idx + 1 < tokens.length; idx += 2) {
        const meta = tokens[idx]!;
        const filePath = tokens[idx + 1]!;
        if (!meta.startsWith(':')) continue;
        // Scan file path itself for embedded credentials/tokens
        const pathFindings = scanTextForSecrets(filePath, 'wip-path');
        if (pathFindings.length > 0) {
          throw new Error(
            `WIP_SECRET_DETECTED: 文件路径检测到潜在敏感凭据 (${pathFindings[0]!.ruleId})，拒绝打包未脱敏现场。`,
          );
        }
        const fields = meta.slice(1).split(/\s+/u);
        const newMode = fields[1] ?? '';
        const newOid = fields[3] ?? '';
        const status = fields[4] ?? '';
        if (newMode === '120000' || newMode === '160000') {
          throw new Error(`WRITEBACK_PATH_UNSAFE: 增量历史包含符号链接或子模块 (${filePath})，拒绝打包。`);
        }
        if (status === 'D' || !COMMIT_OID_RE.test(newOid) || newOid === ZERO_GIT_OID) continue;
        const blobSize = Number((await execGitText(['cat-file', '-s', newOid], { cwd, env })).trim());
        if (!Number.isFinite(blobSize) || blobSize > MAX_WRITEBACK_BLOB_BYTES) {
          throw new Error(`WIP_SECRET_DETECTED: 文件超过可扫描体积上限 (${filePath})，拒绝打包未脱敏现场。`);
        }
        const blobBuf = await execGitBuffer(['cat-file', 'blob', newOid], {
          cwd,
          env,
          maxBuffer: MAX_WRITEBACK_BLOB_BYTES + 1024,
        });
        if (blobBuf.includes(0)) {
          throw new Error(`WIP_BINARY_UNSCANNABLE: 检测到无法扫描凭据的二进制文件 (${filePath})，拒绝打包未脱敏现场。`);
        }
        let decodedText: string;
        try {
          decodedText = strictUtf8.decode(blobBuf);
        } catch {
          throw new Error(
            `WIP_BINARY_UNSCANNABLE: 文件包含非法 UTF-8 字节序列无法可靠扫描凭据 (${filePath})，拒绝打包未脱敏现场。`,
          );
        }
        const findings = scanTextForSecrets(decodedText, filePath);
        if (findings.length > 0) {
          throw new Error(
            `WIP_SECRET_DETECTED: 增量历史检测到潜在敏感凭据 (${findings[0]!.ruleId})，拒绝打包未脱敏现场。`,
          );
        }
      }
    }
  }

  const maxBytes = Math.min(MAX_WORKER_ARTIFACT_BYTES, input.maxBytes ?? MAX_WORKER_ARTIFACT_BYTES);
  const tempRef = `refs/tekon-tmp/inc-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
  await execGitText(['update-ref', tempRef, headCommit], { cwd, env });

  let bytes: Buffer;
  try {
    bytes = await execGitBuffer(['bundle', 'create', '-', `${input.baseCommit}..${tempRef}`], {
      cwd,
      env,
      maxBuffer: maxBytes,
      timeoutMs: 30_000,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOBUFS' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new Error(`GIT_BUNDLE_TOO_LARGE: 增量 Git Bundle 超过 ${maxBytes} 字节上限。`);
    }
    throw err;
  } finally {
    try {
      await execGitText(['update-ref', '-d', tempRef], { cwd, env });
    } catch {
      // ignore
    }
  }

  // Independently verify the final outgoing WIP bundle bytes (PACK limits, reachable object closure,
  // zero secrets, zero binaries, strict UTF-8!) BEFORE writing/uploading (R4-10)!
  if (input.scanSecretsBeforeCommit) {
    const outHeader = parseGitBundleHeader(bytes);
    if (
      outHeader.prerequisites.length !== 1 ||
      outHeader.prerequisites[0] !== input.baseCommit ||
      outHeader.refs.length !== 1 ||
      outHeader.refs[0]!.oid !== headCommit ||
      (scannedCommits.length > 0 && scannedCommits[scannedCommits.length - 1] !== headCommit)
    ) {
      throw new Error('WIP_BUNDLE_MISMATCH: 生成的 WIP Bundle 与已扫描的增量历史不一致，已拒收。');
    }
    const wipVerifyTmp = mkdtempSync(join(tmpdir(), 'tekon-wip-verify-'));
    try {
      const wipBundleFile = join(wipVerifyTmp, 'wip.bundle');
      writeFileSync(wipBundleFile, bytes, { mode: 0o600 });
      const wipSha = createHash('sha256').update(bytes).digest('hex');
      const isoVerified = await verifyIncrementalBundleInIsolation({
        repoPath: input.gitDir ?? input.workTreeDir,
        bundlePath: wipBundleFile,
        expectedSha256: wipSha,
        expectedBaseCommit: input.baseCommit,
        allowBinary: false,
        strictBaseOnlyAlternate: true,
      });
      isoVerified.cleanup();
    } finally {
      rmSync(wipVerifyTmp, { recursive: true, force: true });
    }
  }

  if (bytes.length > maxBytes) {
    throw new Error(`GIT_BUNDLE_TOO_LARGE: 增量 Git Bundle 超过 ${maxBytes} 字节上限。`);
  }
  writeBufferAtomicallyPrivate(input.outBundlePath, bytes);
  const descriptor = describeArtifactBytes('git_bundle', bytes, {
    type: 'inline',
  });
  return {
    hasChanges: true,
    bundlePath: input.outBundlePath,
    sha256: descriptor.sha256,
    sizeBytes: descriptor.sizeBytes,
    baseCommit: input.baseCommit,
    headCommit,
    descriptor,
  };
}

// ── Per-repo OS-kernel exclusive lock via better-sqlite3 BEGIN EXCLUSIVE ──

const inProcessRepoMutexes = new Map<string, Promise<void>>();

export async function withRepoWritebackLock<T>(
  repoPath: string,
  fn: (gitCommonDir: string) => Promise<T>,
  options: { busyTimeoutMs?: number } = {},
): Promise<T> {
  assertNoSymlinkAncestors(repoPath);
  const absRepo = resolve(repoPath);
  const rawCommonDir = (
    await execGitText(['rev-parse', '--git-common-dir'], { cwd: absRepo })
  ).trim();
  const gitCommonDir = resolve(absRepo, rawCommonDir);
  assertNoSymlinkAncestors(gitCommonDir);
  const lockKey = existsSync(gitCommonDir) ? realpathSync(gitCommonDir) : gitCommonDir;
  const lockDbPath = join(gitCommonDir, 'tekon-writeback.lock.sqlite');
  if (isSymlinkEntry(lockDbPath)) {
    throw new Error('WRITEBACK_LOCK_SYMLINK: 拒绝符号链接仓库锁文件。');
  }

  const prev = inProcessRepoMutexes.get(lockKey) ?? Promise.resolve();
  let releaseInProc!: () => void;
  const current = new Promise<void>((r) => {
    releaseInProc = r;
  });
  const chained = prev.then(() => current);
  inProcessRepoMutexes.set(lockKey, chained);

  await prev;
  let lockDb: Database.Database | null = null;
  try {
    lockDb = new Database(lockDbPath);
    ensurePrivateFileMode(lockDbPath);
    const busyMs = Math.max(500, Math.min(30_000, options.busyTimeoutMs ?? 15_000));
    lockDb.pragma(`busy_timeout = ${busyMs}`);
    lockDb.exec('BEGIN EXCLUSIVE');
    try {
      // R4-08: Clean up any quarantined staged packs left behind by a crashed/SIGKILLed commit
      // whose target ref never advanced past oldOid (zero-pollution main object DB guarantee)!
      await cleanupStaleQuarantinedPacks(absRepo, gitCommonDir);
      return await fn(gitCommonDir);
    } finally {
      try {
        lockDb.exec('ROLLBACK');
      } catch {
        // ignore if already rolled back
      }
    }
  } finally {
    if (lockDb) {
      try {
        lockDb.close();
      } catch {
        // ignore
      }
    }
    releaseInProc();
    if (inProcessRepoMutexes.get(lockKey) === chained) {
      inProcessRepoMutexes.delete(lockKey);
    }
  }
}

export interface ParsedBundleHeader {
  version: 2 | 3;
  prerequisites: string[];
  refs: Array<{ oid: string; ref: string }>;
}

export function parseGitBundleHeader(bundleBytes: Buffer): ParsedBundleHeader {
  // Bundle header is ASCII lines terminated by an empty line (`\n\n` or `\r\n\r\n`) before PACK
  const maxHeaderScan = Math.min(bundleBytes.length, 64 * 1024);
  const slice = bundleBytes.subarray(0, maxHeaderScan).toString('latin1');
  let headerEnd = slice.indexOf('\n\n');
  if (headerEnd === -1) {
    headerEnd = slice.indexOf('\r\n\r\n');
  }
  if (headerEnd === -1) {
    throw new Error('WRITEBACK_BUNDLE_INVALID: Git Bundle 缺少合法头部结束标记。');
  }
  const lines = slice.slice(0, headerEnd).split(/\r?\n/u);
  const first = lines[0]?.trim();
  const version =
    first === '# v2 git bundle' ? 2 : first === '# v3 git bundle' ? 3 : null;
  if (!version) {
    throw new Error('WRITEBACK_BUNDLE_INVALID: 不支持的 Git Bundle 版本头。');
  }
  const prerequisites: string[] = [];
  const refs: Array<{ oid: string; ref: string }> = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line) continue;
    if (line.startsWith('@')) {
      // v3 capability line (e.g. `@object-format=sha1`)
      if (line !== '@object-format=sha1') {
        throw new Error(`WRITEBACK_BUNDLE_INVALID: 不支持的 Git Bundle 能力声明 '${line}'。`);
      }
      continue;
    }
    if (line.startsWith('-')) {
      const oid = line.slice(1).split(/\s+/u)[0] ?? '';
      if (!COMMIT_OID_RE.test(oid)) {
        throw new Error('WRITEBACK_BUNDLE_INVALID: 非法的 prerequisite OID。');
      }
      prerequisites.push(oid);
      continue;
    }
    const parts = line.split(/\s+/u);
    if (parts.length < 2 || !COMMIT_OID_RE.test(parts[0]!)) {
      throw new Error('WRITEBACK_BUNDLE_INVALID: 非法的 Bundle ref 声明。');
    }
    refs.push({ oid: parts[0]!, ref: parts.slice(1).join(' ') });
  }
  return { version, prerequisites, refs };
}

function assertSafeWritebackPath(filePath: string, hasExplicitWriteScope: boolean): void {
  if (!filePath || filePath.includes('\0') || filePath.startsWith('/')) {
    throw new Error(`WRITEBACK_PATH_UNSAFE: 非法文件路径 '${filePath}'。`);
  }
  const segments = filePath.split('/');
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (
      !seg ||
      seg === '.' ||
      seg === '..' ||
      lower === '.git' ||
      lower.startsWith('git~') ||
      lower === '.gitmodules' ||
      lower === '.gitattributes'
    ) {
      throw new Error(`WRITEBACK_PATH_UNSAFE: 禁止修改敏感路径 '${filePath}'。`);
    }
  }
  if (segments[0]?.toLowerCase() === '.tekon') {
    throw new Error(`WRITEBACK_PATH_UNSAFE: 禁止修改框架目录 '.tekon/'。`);
  }
  if (
    !hasExplicitWriteScope &&
    segments[0]?.toLowerCase() === '.github' &&
    segments[1]?.toLowerCase() === 'workflows'
  ) {
    throw new Error(
      `WRITEBACK_PATH_UNSAFE: 未显式授权 writeScope 时禁止修改 CI 工作流文件 '${filePath}'。`,
    );
  }
}

export interface VerifiedIncrementalBundleResult {
  tipOid: string;
  baseCommit: string;
  commitCount: number;
  commits: string[];
  changedPaths: string[];
  bundleSha256: string;
  bundleSizeBytes: number;
  isoObjectsDir: string;
  verifiedBundlePath: string;
  cleanup: () => void;
}

const ALLOWED_GIT_OBJ_TYPES = new Set(['commit', 'tree', 'blob', 'tag']);

/**
 * Extracts raw commit message bytes directly from `git cat-file commit <oid>` (never via
 * `git log --format=%B`, which silently transcodes non-UTF-8 `encoding` headers!) and decodes
 * strictly as UTF-8, rejecting non-UTF-8 encoding headers or invalid byte sequences.
 */
async function readRawCommitMessageStrictUtf8(
  commitOid: string,
  opts: { cwd?: string; env?: NodeJS.ProcessEnv },
  errorCode: 'WIP_BINARY_UNSCANNABLE' | 'WRITEBACK_BINARY_UNSCANNABLE',
): Promise<string> {
  const rawCommitBuf = await execGitBuffer(['cat-file', 'commit', commitOid], opts);
  const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
  let fullText: string;
  try {
    fullText = strictUtf8.decode(rawCommitBuf);
  } catch {
    throw new Error(
      `${errorCode}: 提交对象包含非法 UTF-8 原始字节 (${commitOid.slice(0, 8)})，无法安全扫描。`,
    );
  }
  const sepIdx = fullText.indexOf('\n\n');
  const headerPart = sepIdx >= 0 ? fullText.slice(0, sepIdx) : fullText;
  for (const line of headerPart.split('\n')) {
    if (line.startsWith('encoding ')) {
      const enc = line.slice('encoding '.length).trim().toLowerCase();
      if (enc && enc !== 'utf-8' && enc !== 'utf8') {
        throw new Error(
          `${errorCode}: 提交声明了非 UTF-8 编码 (${enc}, ${commitOid.slice(0, 8)})，无法安全扫描。`,
        );
      }
    }
  }
  return sepIdx >= 0 ? fullText.slice(sepIdx + 2) : '';
}

function readDeltaVarint(buf: Buffer, offset: number): { value: number; nextOffset: number } {
  let value = 0;
  let shift = 0;
  let pos = offset;
  for (;;) {
    if (pos >= buf.length) {
      throw new Error('WRITEBACK_BUNDLE_INVALID: PACK delta 头部 varint 截断。');
    }
    const b = buf[pos]!;
    pos += 1;
    if (shift >= 49) {
      throw new Error('WRITEBACK_BUNDLE_INVALID: PACK delta 头部 varint 溢出。');
    }
    value += (b & 0x7f) * 2 ** shift;
    if (!Number.isSafeInteger(value) || value > MAX_WRITEBACK_BLOB_BYTES) {
      throw new Error(
        `WRITEBACK_BLOB_TOO_LARGE: 解包前检测到 delta 还原目标超过 10 MiB 上限 (bytes=${value})。`,
      );
    }
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return { value, nextOffset: pos };
}

export interface PackPrecheckSummary {
  declaredPackObjects: number;
  totalInflatedBytes: number;
  totalRestoredBytes: number;
  inPackOids: Set<string>;
  refDeltaBaseOids: Set<string>;
  externalRefDeltaCandidateOids: Set<string>;
  ofsDeltaCount: number;
  refDeltaCount: number;
  /** Unresolved deltas that depend on external thin-pack bases; resolved after bounded external base fetch. */
  unresolvedRefDeltas?: Array<{ entryOffset: number; baseOid: string; deltaBuf: Buffer }>;
  unresolvedOfsDeltas?: Array<{ entryOffset: number; baseOffset: number; deltaBuf: Buffer }>;
  inPackByOffset?: Map<number, { typeName: string; content: Buffer; oid: string }>;
  inPackByOid?: Map<string, { typeName: string; content: Buffer; oid: string }>;
}

const PACK_TYPE_NAMES: Record<number, string> = {
  1: 'commit',
  2: 'tree',
  3: 'blob',
  4: 'tag',
};

/**
 * Pure-Buffer Git delta applier used strictly during pre-unpack PACK inspection so chained
 * in-pack OFS_DELTA / REF_DELTA objects (e.g. A -> B -> C) compute exact Git SHA-1 OIDs
 * and are NEVER misclassified as external alternate-DB bases!
 */
function applyGitDeltaInMemory(baseBuf: Buffer, deltaBuf: Buffer): Buffer {
  const srcVar = readDeltaVarint(deltaBuf, 0);
  if (srcVar.value !== baseBuf.length) {
    throw new Error(
      `WRITEBACK_BUNDLE_INVALID: PACK delta 源对象长度不匹配 (expected=${srcVar.value}, actual=${baseBuf.length})。`,
    );
  }
  const tgtVar = readDeltaVarint(deltaBuf, srcVar.nextOffset);
  const targetLen = tgtVar.value;
  if (targetLen > MAX_WRITEBACK_BLOB_BYTES) {
    throw new Error(
      `WRITEBACK_BLOB_TOO_LARGE: 解包前检测到 delta 还原目标超过 10 MiB 上限 (bytes=${targetLen})。`,
    );
  }
  const out = Buffer.allocUnsafe(targetLen);
  let pos = tgtVar.nextOffset;
  let outPos = 0;
  while (pos < deltaBuf.length) {
    const cmd = deltaBuf[pos]!;
    pos += 1;
    if ((cmd & 0x80) !== 0) {
      let cpOff = 0;
      let cpSize = 0;
      if (cmd & 0x01) cpOff |= deltaBuf[pos++]!;
      if (cmd & 0x02) cpOff |= deltaBuf[pos++]! << 8;
      if (cmd & 0x04) cpOff |= deltaBuf[pos++]! << 16;
      if (cmd & 0x08) cpOff |= (deltaBuf[pos++]! * 0x1000000);
      if (cmd & 0x10) cpSize |= deltaBuf[pos++]!;
      if (cmd & 0x20) cpSize |= deltaBuf[pos++]! << 8;
      if (cmd & 0x40) cpSize |= deltaBuf[pos++]! << 16;
      if (cpSize === 0) cpSize = 0x10000;
      if (cpOff < 0 || cpOff + cpSize > baseBuf.length || outPos + cpSize > targetLen) {
        throw new Error('WRITEBACK_BUNDLE_INVALID: PACK delta copy 指令越界。');
      }
      baseBuf.copy(out, outPos, cpOff, cpOff + cpSize);
      outPos += cpSize;
    } else if (cmd > 0) {
      if (pos + cmd > deltaBuf.length || outPos + cmd > targetLen) {
        throw new Error('WRITEBACK_BUNDLE_INVALID: PACK delta insert 指令越界。');
      }
      deltaBuf.copy(out, outPos, pos, pos + cmd);
      pos += cmd;
      outPos += cmd;
    } else {
      throw new Error('WRITEBACK_BUNDLE_INVALID: PACK delta 包含保留操作码 0x00。');
    }
  }
  if (outPos !== targetLen) {
    throw new Error(
      `WRITEBACK_BUNDLE_INVALID: PACK delta 还原长度不匹配 (expected=${targetLen}, actual=${outPos})。`,
    );
  }
  return out;
}

function hashGitObjectSha1(typeName: string, content: Buffer): string {
  return createHash('sha1').update(`${typeName} ${content.length}\0`).update(content).digest('hex');
}

/**
 * Pre-unpack raw Git PACK stream validator.
 * Parses PACK entries & inflated delta instruction/target sizes BEFORE `git bundle unbundle` ever spawns,
 * strictly enforcing `<= MAX_WRITEBACK_OBJECTS`, `<= MAX_WRITEBACK_BLOB_BYTES` per object/delta target,
 * `<= MAX_WRITEBACK_UNPACKED_BYTES` cumulative actual inflated bytes (including delta streams!) AND
 * cumulative restored bytes, and computing exact in-pack OIDs (including chained OFS_DELTA & REF_DELTA!)
 * so in-pack bases are NEVER misclassified or double-counted as external bases!
 */
export function inspectPackStreamLimitsBeforeUnpack(
  bundleBytes: Buffer,
  packOffset: number,
): PackPrecheckSummary {
  if (packOffset < 0 || packOffset + 12 > bundleBytes.length) {
    throw new Error('WRITEBACK_BUNDLE_INVALID: Bundle 缺少合法的 PACK 数据头。');
  }
  const packMagic = bundleBytes.subarray(packOffset, packOffset + 4).toString('ascii');
  if (packMagic !== 'PACK') {
    throw new Error('WRITEBACK_BUNDLE_INVALID: Bundle 数据段不是有效的 Git PACK 流。');
  }
  const packVersion = bundleBytes.readUInt32BE(packOffset + 4);
  if (packVersion !== 2 && packVersion !== 3) {
    throw new Error(`WRITEBACK_BUNDLE_INVALID: 不支持的 Git PACK 版本 (${packVersion})。`);
  }
  const declaredPackObjects = bundleBytes.readUInt32BE(packOffset + 8);
  if (declaredPackObjects > MAX_WRITEBACK_OBJECTS) {
    throw new Error(
      `WRITEBACK_OBJECT_COUNT_EXCEEDED: PACK 头部声明对象数超限 (objects=${declaredPackObjects} > ${MAX_WRITEBACK_OBJECTS})，已在解包前拒绝。`,
    );
  }
  let ofsDeltaCount = 0;
  let refDeltaCount = 0;
  const packDataEnd = bundleBytes.length - 20;
  let pos = packOffset + 12;
  let totalInflatedBytes = 0;
  let totalRestoredBytes = 0;
  const inPackOids = new Set<string>();
  const inPackByOffset = new Map<number, { typeName: string; content: Buffer; oid: string }>();
  const inPackByOid = new Map<string, { typeName: string; content: Buffer; oid: string }>();
  const pendingRefDeltas: Array<{ entryOffset: number; baseOid: string; deltaBuf: Buffer }> = [];
  const pendingOfsDeltas: Array<{ entryOffset: number; baseOffset: number; deltaBuf: Buffer }> = [];
  const refDeltaBaseOids = new Set<string>();

  for (let i = 0; i < declaredPackObjects; i++) {
    if (pos >= packDataEnd) {
      throw new Error('WRITEBACK_BUNDLE_INVALID: PACK 流在声明的对象数完成前截断。');
    }
    const entryOffset = pos - packOffset;
    let b = bundleBytes[pos]!;
    pos += 1;
    const objType = (b >> 4) & 0x07;
    let entrySize = b & 0x0f;
    let shift = 4;
    while ((b & 0x80) !== 0) {
      if (pos >= packDataEnd) {
        throw new Error('WRITEBACK_BUNDLE_INVALID: PACK 对象长度头截断。');
      }
      b = bundleBytes[pos]!;
      pos += 1;
      if (shift >= 46) {
        throw new Error('WRITEBACK_BUNDLE_INVALID: PACK 对象长度头溢出。');
      }
      entrySize += (b & 0x7f) * 2 ** shift;
      if (!Number.isSafeInteger(entrySize) || entrySize > MAX_WRITEBACK_BLOB_BYTES) {
        throw new Error(
          objType === 3
            ? `WRITEBACK_BLOB_TOO_LARGE: 解包前检测到单文件超过 10 MiB 上限 (bytes=${entrySize})。`
            : `WRITEBACK_TOO_LARGE: 解包前检测到单个 PACK 条目超过 10 MiB 上限 (bytes=${entrySize})。`,
        );
      }
      shift += 7;
    }

    if (objType === 3 && entrySize > MAX_WRITEBACK_BLOB_BYTES) {
      throw new Error(
        `WRITEBACK_BLOB_TOO_LARGE: 解包前检测到单文件超过 10 MiB 上限 (bytes=${entrySize})。`,
      );
    }
    if (entrySize > MAX_WRITEBACK_BLOB_BYTES) {
      throw new Error(
        `WRITEBACK_TOO_LARGE: 解包前检测到单个 PACK 条目超过 10 MiB 上限 (bytes=${entrySize})。`,
      );
    }

    let ofsDeltaDistance = 0;
    let refDeltaBaseHex: string | null = null;
    if (objType === 6) {
      ofsDeltaCount += 1;
      if (pos >= packDataEnd) {
        throw new Error('WRITEBACK_BUNDLE_INVALID: PACK OFS_DELTA 偏移头截断。');
      }
      let ob = bundleBytes[pos]!;
      pos += 1;
      ofsDeltaDistance = ob & 0x7f;
      while ((ob & 0x80) !== 0) {
        if (pos >= packDataEnd) {
          throw new Error('WRITEBACK_BUNDLE_INVALID: PACK OFS_DELTA 偏移头截断。');
        }
        ob = bundleBytes[pos]!;
        pos += 1;
        ofsDeltaDistance = (ofsDeltaDistance + 1) * 128 + (ob & 0x7f);
      }
    } else if (objType === 7) {
      refDeltaCount += 1;
      if (pos + 20 > packDataEnd) {
        throw new Error('WRITEBACK_BUNDLE_INVALID: PACK REF_DELTA 基对象 OID 截断。');
      }
      refDeltaBaseHex = bundleBytes.subarray(pos, pos + 20).toString('hex');
      refDeltaBaseOids.add(refDeltaBaseHex);
      pos += 20;
    } else if (objType < 1 || objType > 4) {
      throw new Error(`WRITEBACK_BUNDLE_INVALID: 非法的 PACK 对象类型 (${objType})。`);
    }

    // Bound BOTH actual inflated bytes (for ALL entry types including delta instruction streams!)
    // AND cumulative restored bytes strictly BEFORE calling inflateSync!
    const remainingInflateBudget = MAX_WRITEBACK_UNPACKED_BYTES - totalInflatedBytes;
    const remainingRestoredBudget = MAX_WRITEBACK_UNPACKED_BYTES - totalRestoredBytes;
    if (remainingInflateBudget < 0 || remainingRestoredBudget < 0) {
      throw new Error(
        `WRITEBACK_TOTAL_BYTES_EXCEEDED: 解包前检测到累计解压或还原体积超过 50 MiB 上限 (inflated=${totalInflatedBytes}, restored=${totalRestoredBytes})。`,
      );
    }
    const inflateCap =
      objType === 6 || objType === 7
        ? Math.min(MAX_WRITEBACK_BLOB_BYTES, remainingInflateBudget)
        : Math.min(MAX_WRITEBACK_BLOB_BYTES, remainingInflateBudget, remainingRestoredBudget);

    let inflated: { buffer: Buffer; engine: { bytesWritten: number } };
    try {
      inflated = inflateSync(bundleBytes.subarray(pos, packDataEnd), {
        info: true,
        maxOutputLength: inflateCap + 1,
      }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    } catch (infErr) {
      const code = (infErr as NodeJS.ErrnoException)?.code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        if (inflateCap < MAX_WRITEBACK_BLOB_BYTES) {
          throw new Error(
            'WRITEBACK_TOTAL_BYTES_EXCEEDED: 解包前检测到累计解压体积超过 50 MiB 上限。',
          );
        }
        throw new Error('WRITEBACK_BLOB_TOO_LARGE: 解包前检测到压缩炸弹或单对象还原超过 10 MiB 上限。');
      }
      throw new Error(
        `WRITEBACK_BUNDLE_INVALID: PACK zlib 解压预检失败 (${infErr instanceof Error ? infErr.message : String(infErr)})。`,
      );
    }
    pos += inflated.engine.bytesWritten;
    totalInflatedBytes += inflated.buffer.length;
    if (totalInflatedBytes > MAX_WRITEBACK_UNPACKED_BYTES) {
      throw new Error(
        `WRITEBACK_TOTAL_BYTES_EXCEEDED: 解包前检测到累计解压体积超过 50 MiB 上限 (bytes=${totalInflatedBytes})。`,
      );
    }

    let restoredSize = inflated.buffer.length;
    if (objType === 6 || objType === 7) {
      const srcVar = readDeltaVarint(inflated.buffer, 0);
      const tgtVar = readDeltaVarint(inflated.buffer, srcVar.nextOffset);
      restoredSize = tgtVar.value;
      if (restoredSize > MAX_WRITEBACK_BLOB_BYTES) {
        throw new Error(
          `WRITEBACK_BLOB_TOO_LARGE: 解包前检测到 delta 还原目标超过 10 MiB 上限 (bytes=${restoredSize})。`,
        );
      }
      if (objType === 6) {
        const baseOffset = entryOffset - ofsDeltaDistance;
        const baseObj = inPackByOffset.get(baseOffset);
        if (baseObj) {
          const restoredBuf = applyGitDeltaInMemory(baseObj.content, inflated.buffer);
          const oid = hashGitObjectSha1(baseObj.typeName, restoredBuf);
          const rec = { typeName: baseObj.typeName, content: restoredBuf, oid };
          inPackOids.add(oid);
          inPackByOffset.set(entryOffset, rec);
          inPackByOid.set(oid, rec);
        } else {
          pendingOfsDeltas.push({ entryOffset, baseOffset, deltaBuf: inflated.buffer });
        }
      } else if (refDeltaBaseHex) {
        const baseObj = inPackByOid.get(refDeltaBaseHex);
        if (baseObj) {
          const restoredBuf = applyGitDeltaInMemory(baseObj.content, inflated.buffer);
          const oid = hashGitObjectSha1(baseObj.typeName, restoredBuf);
          const rec = { typeName: baseObj.typeName, content: restoredBuf, oid };
          inPackOids.add(oid);
          inPackByOffset.set(entryOffset, rec);
          inPackByOid.set(oid, rec);
        } else {
          pendingRefDeltas.push({ entryOffset, baseOid: refDeltaBaseHex, deltaBuf: inflated.buffer });
        }
      }
    } else {
      const typeName = PACK_TYPE_NAMES[objType];
      if (typeName) {
        const oid = hashGitObjectSha1(typeName, inflated.buffer);
        const rec = { typeName, content: inflated.buffer, oid };
        inPackOids.add(oid);
        inPackByOffset.set(entryOffset, rec);
        inPackByOid.set(oid, rec);
      }
    }

    totalRestoredBytes += restoredSize;
    if (totalRestoredBytes > MAX_WRITEBACK_UNPACKED_BYTES) {
      throw new Error(
        `WRITEBACK_TOTAL_BYTES_EXCEEDED: 解包前检测到累计还原体积超过 50 MiB 上限 (bytes=${totalRestoredBytes})。`,
      );
    }
  }

  // Fixpoint resolve any out-of-order in-pack REF_DELTA / OFS_DELTA chains!
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (let idx = pendingOfsDeltas.length - 1; idx >= 0; idx -= 1) {
      const item = pendingOfsDeltas[idx]!;
      const baseObj = inPackByOffset.get(item.baseOffset);
      if (baseObj) {
        const restoredBuf = applyGitDeltaInMemory(baseObj.content, item.deltaBuf);
        const oid = hashGitObjectSha1(baseObj.typeName, restoredBuf);
        const rec = { typeName: baseObj.typeName, content: restoredBuf, oid };
        inPackOids.add(oid);
        inPackByOffset.set(item.entryOffset, rec);
        inPackByOid.set(oid, rec);
        pendingOfsDeltas.splice(idx, 1);
        progressed = true;
      }
    }
    for (let idx = pendingRefDeltas.length - 1; idx >= 0; idx -= 1) {
      const item = pendingRefDeltas[idx]!;
      const baseObj = inPackByOid.get(item.baseOid);
      if (baseObj) {
        const restoredBuf = applyGitDeltaInMemory(baseObj.content, item.deltaBuf);
        const oid = hashGitObjectSha1(baseObj.typeName, restoredBuf);
        const rec = { typeName: baseObj.typeName, content: restoredBuf, oid };
        inPackOids.add(oid);
        inPackByOffset.set(item.entryOffset, rec);
        inPackByOid.set(oid, rec);
        pendingRefDeltas.splice(idx, 1);
        progressed = true;
      }
    }
  }

  const externalRefDeltaCandidateOids = new Set<string>();
  for (const oid of refDeltaBaseOids) {
    if (!inPackOids.has(oid)) {
      externalRefDeltaCandidateOids.add(oid);
    }
  }
  return {
    declaredPackObjects,
    totalInflatedBytes,
    totalRestoredBytes,
    inPackOids,
    refDeltaBaseOids,
    externalRefDeltaCandidateOids,
    ofsDeltaCount,
    refDeltaCount,
    unresolvedRefDeltas: pendingRefDeltas,
    unresolvedOfsDeltas: pendingOfsDeltas,
    inPackByOffset,
    inPackByOid,
  };
}

/**
 * Continues in-pack delta chain resolution (`A(external) -> B(in-pack) -> C(in-pack)`) after
 * bounded external base objects have been read from the alternate object store.
 * Returns ONLY the true external base OIDs that are NOT produced by the pack itself!
 */
export function resolveChainedDeltasWithExternalBases(
  precheck: PackPrecheckSummary,
  externalBases: ReadonlyMap<string, { typeName: string; content: Buffer }>,
): { inPackOids: Set<string>; trueExternalBaseOids: Set<string> } {
  const inPackOids = new Set(precheck.inPackOids);
  const byOffset = new Map(precheck.inPackByOffset ?? []);
  const byOid = new Map<string, { typeName: string; content: Buffer; oid: string }>(
    precheck.inPackByOid ?? [],
  );
  for (const [oid, base] of externalBases.entries()) {
    if (!byOid.has(oid)) {
      byOid.set(oid, { typeName: base.typeName, content: base.content, oid });
    }
  }
  const pendingRef = [...(precheck.unresolvedRefDeltas ?? [])];
  const pendingOfs = [...(precheck.unresolvedOfsDeltas ?? [])];
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (let i = pendingOfs.length - 1; i >= 0; i -= 1) {
      const item = pendingOfs[i]!;
      const base = byOffset.get(item.baseOffset);
      if (base) {
        const restored = applyGitDeltaInMemory(base.content, item.deltaBuf);
        const oid = hashGitObjectSha1(base.typeName, restored);
        const rec = { typeName: base.typeName, content: restored, oid };
        inPackOids.add(oid);
        byOffset.set(item.entryOffset, rec);
        byOid.set(oid, rec);
        pendingOfs.splice(i, 1);
        progressed = true;
      }
    }
    for (let i = pendingRef.length - 1; i >= 0; i -= 1) {
      const item = pendingRef[i]!;
      const base = byOid.get(item.baseOid);
      if (base) {
        const restored = applyGitDeltaInMemory(base.content, item.deltaBuf);
        const oid = hashGitObjectSha1(base.typeName, restored);
        const rec = { typeName: base.typeName, content: restored, oid };
        inPackOids.add(oid);
        byOffset.set(item.entryOffset, rec);
        byOid.set(oid, rec);
        pendingRef.splice(i, 1);
        progressed = true;
      }
    }
  }
  const trueExternalBaseOids = new Set<string>();
  for (const oid of precheck.refDeltaBaseOids) {
    if (!inPackOids.has(oid)) {
      trueExternalBaseOids.add(oid);
    }
  }
  return { inPackOids, trueExternalBaseOids };
}

const STAGING_MARKER_FILENAME = 'tekon-wb-staging.json';
const PACK_FILE_NAME_RE = /^pack-[0-9a-f]{40}\.(?:pack|idx|rev)$/u;

function listExactPackFiles(objectsPackDir: string): string[] {
  if (!existsSync(objectsPackDir)) return [];
  const names: string[] = [];
  for (const name of readdirSync(objectsPackDir)) {
    if (PACK_FILE_NAME_RE.test(name)) {
      names.push(name);
    }
  }
  // Install order: .pack first, .rev next, .idx last so Git never sees an index before its pack data!
  const rank = (n: string) => (n.endsWith('.pack') ? 0 : n.endsWith('.rev') ? 1 : 2);
  return names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function unlinkExactPacks(objectsPackDir: string, exactPackNames: string[]): void {
  // Uninstall order: .idx & .rev first, .pack last so Git never sees an index referencing a deleted pack!
  const rank = (n: string) => (n.endsWith('.idx') ? 0 : n.endsWith('.rev') ? 1 : 2);
  const ordered = [...exactPackNames].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  for (const name of ordered) {
    if (!PACK_FILE_NAME_RE.test(name)) continue;
    const p = join(objectsPackDir, name);
    if (isSymlinkEntry(p)) {
      throw new Error(`WRITEBACK_STAGING_CLEANUP_FAILED: 拒绝删除符号链接 pack 文件 '${name}'。`);
    }
    try {
      unlinkSync(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        // NEVER ignore unlink failures — keep staging marker intact for manual inspection!
        throw new Error(
          `WRITEBACK_STAGING_CLEANUP_FAILED: 清理暂存 pack 文件 '${name}' 失败 (${err instanceof Error ? err.message : String(err)})。`,
        );
      }
    }
  }
}

function inspectPackMemberOnDisk(
  filePath: string,
): 'missing' | 'regular_nonempty' | 'invalid' {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.size <= 0) return 'invalid';
    return 'regular_nonempty';
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
    return 'invalid';
  }
}

/**
 * Shared pack-group disk integrity validator used by BOTH stale-marker cleanup AND post-commit marker removal.
 * Ensures every declared pack group has paired `.pack` + `.idx` and matches disk presence for `.pack`/`.idx`/`.rev`
 * as valid non-empty regular files (never symlinks, directories, or 0-byte truncated files!) with ZERO undeclared `.rev`.
 */
function verifyDeclaredPackGroupsOnDisk(
  packDir: string,
  packFiles: string[],
  options?: { allowAllMissing?: boolean },
): string[] {
  const groups = new Map<string, { hasPack: boolean; hasIdx: boolean; hasRev: boolean }>();
  for (const f of packFiles) {
    const m = /^(pack-[0-9a-f]{40})\.(pack|idx|rev)$/u.exec(f);
    if (!m) {
      throw new Error(`WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 非法 pack 文件名 '${f}'。`);
    }
    const base = m[1]!;
    const ext = m[2]!;
    const g = groups.get(base) ?? { hasPack: false, hasIdx: false, hasRev: false };
    if (ext === 'pack') g.hasPack = true;
    if (ext === 'idx') g.hasIdx = true;
    if (ext === 'rev') g.hasRev = true;
    groups.set(base, g);
  }
  if (groups.size === 0) {
    throw new Error('WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 暂存标记不包含任何完整 pack 文件组。');
  }
  const idxFiles: string[] = [];
  for (const [base, g] of groups.entries()) {
    if (!g.hasPack || !g.hasIdx) {
      throw new Error(
        `WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: pack 组 '${base}' 缺少成对的 .pack/.idx 清单项，拒绝删除。`,
      );
    }
    const packState = inspectPackMemberOnDisk(join(packDir, `${base}.pack`));
    const idxState = inspectPackMemberOnDisk(join(packDir, `${base}.idx`));
    const revState = inspectPackMemberOnDisk(join(packDir, `${base}.rev`));
    if (
      options?.allowAllMissing &&
      packState === 'missing' &&
      idxState === 'missing' &&
      revState === 'missing'
    ) {
      continue;
    }
    const revOk = g.hasRev ? revState === 'regular_nonempty' : revState === 'missing';
    if (packState !== 'regular_nonempty' || idxState !== 'regular_nonempty' || !revOk) {
      throw new Error(
        `WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: pack 组 '${base}' 在磁盘上残缺、损坏、非普通文件或存在未声明同组文件 (pack=${packState}, idx=${idxState}, rev=${revState}, declaredRev=${g.hasRev})，拒绝删除并保留标记。`,
      );
    }
    idxFiles.push(`${base}.idx`);
  }
  return idxFiles;
}

/**
 * Mathematically proves whether ANY object (commit, intermediate commit, tree, blob, tag, OR
 * thin-pack delta base!) inside the given pack files is reachable from ANY ref in `absRepo`.
 * Throws `WRITEBACK_STAGING_OWNERSHIP_UNPROVEN` on missing `.idx`, empty `packOids`, or verification error
 * so unproven packs AND their staging marker are BOTH preserved!
 */
async function checkPackObjectsReferencedByAnyRef(
  absRepo: string,
  packDir: string,
  packFiles: string[],
): Promise<'referenced' | 'unreferenced'> {
  const idxFiles = verifyDeclaredPackGroupsOnDisk(packDir, packFiles, {
    allowAllMissing: true,
  });
  if (idxFiles.length === 0) {
    return 'unreferenced';
  }
  const packOids = new Set<string>();
  for (const idxName of idxFiles) {
    const idxPath = join(packDir, idxName);
    let idxOidCount = 0;
    try {
      await streamGitStdoutLines(['verify-pack', '-v', idxPath], {
        cwd: absRepo,
        maxLineChars: 256,
        onLine: (rawLine) => {
          const oid = rawLine.trim().split(/\s+/u)[0];
          if (oid && COMMIT_OID_RE.test(oid)) {
            packOids.add(oid);
            idxOidCount += 1;
          }
        },
      });
    } catch (err) {
      throw new Error(
        `WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 无法验证 pack 索引 '${idxName}' (${err instanceof Error ? err.message : String(err)})，已保守保留对象与标记。`,
      );
    }
    if (idxOidCount === 0) {
      throw new Error(
        `WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: pack 索引 '${idxName}' 解析结果为空，无法证明无对象依赖，已保守保留。`,
      );
    }
  }
  let referenced = false;
  try {
    await streamGitStdoutLines(['rev-list', '--objects', '--all'], {
      cwd: absRepo,
      maxLineChars: 256,
      onLine: (rawLine) => {
        const oid = rawLine.trim().split(/\s+/u)[0];
        if (oid && packOids.has(oid)) {
          referenced = true;
          return false; // Early stop immediately on first referenced OID!
        }
        return undefined;
      },
    });
  } catch (err) {
    throw new Error(
      `WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 无法枚举仓库可达对象集合 (${err instanceof Error ? err.message : String(err)})，已保守保留对象与标记。`,
    );
  }
  return referenced ? 'referenced' : 'unreferenced';
}

async function cleanupStaleQuarantinedPacks(absRepo: string, gitCommonDir: string): Promise<void> {
  const markerPath = join(gitCommonDir, STAGING_MARKER_FILENAME);
  if (!existsSync(markerPath)) return;
  if (isSymlinkEntry(markerPath)) {
    throw new Error('WRITEBACK_STAGING_MARKER_CORRUPTED: 隔离暂存标记为符号链接，已 fail-closed 保留对象。');
  }
  let raw: {
    phase?: unknown;
    targetRef?: unknown;
    oldOid?: unknown;
    tipOid?: unknown;
    packCommits?: unknown;
    plannedPacks?: unknown;
    confirmedPacks?: unknown;
  };
  try {
    raw = JSON.parse(readFileSync(markerPath, 'utf8')) as typeof raw;
  } catch (err) {
    throw new Error(
      `WRITEBACK_STAGING_MARKER_CORRUPTED: 无法读取隔离暂存标记 (${err instanceof Error ? err.message : String(err)})，已保留对象以待人工核查。`,
    );
  }
  // Conservative ownership rule: ONLY markers with `phase === 'installed'` AND explicit `confirmedPacks`
  // represent complete proven pack-group installation! Legacy markers or mid-install markers are NEVER deleted!
  if (
    typeof raw.targetRef !== 'string' ||
    typeof raw.oldOid !== 'string' ||
    typeof raw.tipOid !== 'string'
  ) {
    throw new Error('WRITEBACK_STAGING_MARKER_CORRUPTED: 隔离暂存标记缺少合法引用信息，已保留对象。');
  }
  if (
    raw.phase !== 'installed' ||
    !Array.isArray(raw.confirmedPacks) ||
    raw.confirmedPacks.length === 0 ||
    !raw.confirmedPacks.every((p): p is string => typeof p === 'string' && PACK_FILE_NAME_RE.test(p))
  ) {
    throw new Error(
      'WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 暂存标记为旧格式或安装阶段中断，无法证明完整 pack 组归属，已保守保留对象及暂存标记待人工核查。',
    );
  }
  const confirmedList = raw.confirmedPacks;
  const packDir = join(gitCommonDir, 'objects', 'pack');
  // ALWAYS verify pack-group disk completeness & ownership BEFORE deleting marker (even when actualOid !== oldOid!)
  // so an incomplete group (e.g. orphan `.rev`) NEVER has its recovery marker prematurely removed (R4-08)!
  const refStatus = await checkPackObjectsReferencedByAnyRef(absRepo, packDir, confirmedList);
  const actualOid = (await readGitRefOid(absRepo, raw.targetRef)) ?? ZERO_GIT_OID;
  if (actualOid !== raw.oldOid) {
    // Target ref moved past oldOid AND pack-group integrity is verified -> keep objects, remove marker cleanly!
    unlinkSync(markerPath);
    return;
  }
  if (refStatus === 'unreferenced') {
    unlinkExactPacks(packDir, confirmedList);
  }
  unlinkSync(markerPath);
}

/**
 * Layer A (Step 1): Pure isolated verification of an incremental Git bundle with ZERO writes to main repo.
 * - Strict single-ref + single exact prerequisite === expectedBaseCommit
 * - Pre-unpack PACK stream size/delta/count validation BEFORE `git bundle unbundle`
 * - Exact thin-pack `deltaBaseClosure` verification (rejects ANY unscanned extra object!)
 * - Commit-by-commit full history path/mode/writeScope/blob/secret scan (no merge commits!)
 */
export async function verifyIncrementalBundleInIsolation(input: {
  repoPath: string;
  bundlePath: string;
  expectedSha256: string;
  expectedBaseCommit: string;
  allowedWriteScopes?: string[];
  maxBytes?: number;
  maxCommits?: number;
  allowBinary?: boolean;
  /** When true (e.g. Worker self-verifying outgoing WIP against its own repo), delta bases from alternate DB MUST be reachable from expectedBaseCommit! */
  strictBaseOnlyAlternate?: boolean;
}): Promise<VerifiedIncrementalBundleResult> {
  if (!COMMIT_OID_RE.test(input.expectedBaseCommit)) {
    throw new Error('WRITEBACK_BASE_MISMATCH: 非法的预期基线 commit OID。');
  }
  assertNoSymlinkAncestors(input.repoPath);
  assertNoSymlinkAncestors(input.bundlePath);
  if (!existsSync(input.bundlePath)) {
    throw new Error('WRITEBACK_BUNDLE_INVALID: Git Bundle 文件不存在。');
  }
  const st = lstatSync(input.bundlePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('WRITEBACK_BUNDLE_INVALID: 拒绝符号链接或非普通文件 Bundle。');
  }
  const maxBytes = Math.min(MAX_WORKER_ARTIFACT_BYTES, input.maxBytes ?? MAX_WORKER_ARTIFACT_BYTES);
  if (st.size <= 0 || st.size > maxBytes) {
    throw new Error(`WRITEBACK_TOO_LARGE: Git Bundle 大小超出限制 (${st.size} > ${maxBytes})。`);
  }
  const bundleBytes = readFileSync(input.bundlePath);
  if (bundleBytes.length > maxBytes) {
    throw new Error('WRITEBACK_TOO_LARGE: Git Bundle 超过 20 MiB 上限。');
  }
  const actualSha = createHash('sha256').update(bundleBytes).digest('hex');
  if (actualSha.toLowerCase() !== input.expectedSha256.toLowerCase()) {
    throw new Error('WRITEBACK_BUNDLE_INVALID: Git Bundle SHA-256 校验不匹配。');
  }

  // Parse bundle header strictly BEFORE unpacking anything
  const header = parseGitBundleHeader(bundleBytes);
  if (header.refs.length !== 1) {
    throw new Error(
      `WRITEBACK_BUNDLE_INVALID: 增量 Bundle 必须恰好包含 1 个引用（实际 ${header.refs.length}）。`,
    );
  }
  if (
    header.prerequisites.length !== 1 ||
    header.prerequisites[0] !== input.expectedBaseCommit
  ) {
    throw new Error(
      `WRITEBACK_BASE_MISMATCH: Bundle prerequisite 必须严格等于预期 sourceCommit (${input.expectedBaseCommit})。`,
    );
  }
  const packOffset = (() => {
    const idxLf = bundleBytes.indexOf(Buffer.from('\n\n'));
    if (idxLf >= 0) return idxLf + 2;
    const idxCrLf = bundleBytes.indexOf(Buffer.from('\r\n\r\n'));
    if (idxCrLf >= 0) return idxCrLf + 4;
    return -1;
  })();
  // Enforce object count, per-object/delta-target <= 10 MiB, and cumulative <= 50 MiB BEFORE `git bundle unbundle`!
  const packPrecheck = inspectPackStreamLimitsBeforeUnpack(bundleBytes, packOffset);

  const tipOid = header.refs[0]!.oid;

  const absRepo = resolve(input.repoPath);
  const rawCommonDir = (
    await execGitText(['rev-parse', '--git-common-dir'], { cwd: absRepo })
  ).trim();
  const mainObjectsDir = join(resolve(absRepo, rawCommonDir), 'objects');

  // Verify baseCommit actually exists in main repo
  try {
    await execGitText(['cat-file', '-e', `${input.expectedBaseCommit}^{commit}`], { cwd: absRepo });
  } catch {
    throw new Error(`WRITEBACK_BASE_MISMATCH: 主仓库不存在预期基线提交 ${input.expectedBaseCommit}。`);
  }

  // Helper to resolve baseCommit-reachable OIDs on demand (used for strict WIP base-only checks)
  let baseReachableOidsCache: Set<string> | null = null;
  const ensureBaseReachableOids = async (): Promise<Set<string>> => {
    if (baseReachableOidsCache) return baseReachableOidsCache;
    const set = new Set<string>();
    await streamGitStdoutLines(['rev-list', '--objects', input.expectedBaseCommit], {
      cwd: absRepo,
      maxLineChars: 256,
      onLine: (line) => {
        const oid = line.trim().split(/\s+/u)[0];
        if (oid && COMMIT_OID_RE.test(oid)) set.add(oid);
      },
    });
    baseReachableOidsCache = set;
    return set;
  };

  // Account for ONLY true external thin-pack REF_DELTA bases (excluding in-pack bases!) in main repo BEFORE running `git bundle unbundle`!
  if (packPrecheck.externalRefDeltaCandidateOids.size > 0) {
    const queryOids = [...packPrecheck.externalRefDeltaCandidateOids];
    const baseQueryInput = `${queryOids.join('\n')}\n`;
    const baseInfoOut = await new Promise<string>((resolveOut, rejectOut) => {
      const proc = spawn(
        'git',
        [...HARDENED_GIT_CONFIG_ARGS, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
        {
          cwd: absRepo,
          env: hardenedGitEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        rejectOut(new Error('WRITEBACK_TOTAL_BYTES_EXCEEDED: 外部基对象预检超时。'));
      }, 30_000);
      timer.unref();
      proc.stdout.on('data', (c: Buffer) => {
        out += c.toString('utf8');
      });
      proc.stderr.on('data', (c: Buffer) => {
        err += c.toString('utf8');
      });
      proc.on('error', (e) => {
        clearTimeout(timer);
        rejectOut(e);
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) rejectOut(new Error(`WRITEBACK_BUNDLE_INVALID: 外部基对象预检失败: ${err.trim()}`));
        else resolveOut(out);
      });
      proc.stdin.end(baseQueryInput);
    });
    const querySet = new Set(queryOids);
    const seenOids = new Set<string>();
    const existingCandidates = new Map<string, { type: string; size: number }>();
    for (const rawLine of baseInfoOut.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.endsWith(' missing')) {
        const missingOid = line.slice(0, -' missing'.length).trim();
        if (!COMMIT_OID_RE.test(missingOid) || !querySet.has(missingOid) || seenOids.has(missingOid)) {
          throw new Error(`WRITEBACK_BUNDLE_INVALID: 外部基对象预检返回异常响应 (${line.slice(0, 120)})。`);
        }
        seenOids.add(missingOid);
        continue;
      }
      const parts = line.split(/\s+/u);
      if (parts.length !== 3 || !COMMIT_OID_RE.test(parts[0]!) || !querySet.has(parts[0]!) || seenOids.has(parts[0]!)) {
        throw new Error(`WRITEBACK_BUNDLE_INVALID: 外部基对象预检返回非法格式 (${line.slice(0, 120)})。`);
      }
      const baseOid = parts[0]!;
      const baseType = parts[1]!;
      const baseSize = Number(parts[2]);
      if (!ALLOWED_GIT_OBJ_TYPES.has(baseType) || !Number.isInteger(baseSize) || baseSize < 0) {
        throw new Error(`WRITEBACK_BUNDLE_INVALID: 外部基对象类型或大小非法 (${line.slice(0, 120)})。`);
      }
      seenOids.add(baseOid);
      if (baseType === 'blob' && baseSize > MAX_WRITEBACK_BLOB_BYTES) {
        throw new Error(
          `WRITEBACK_BLOB_TOO_LARGE: 解包前检测到 thin-pack 外部基对象超过 10 MiB 上限 (bytes=${baseSize})。`,
        );
      }
      existingCandidates.set(baseOid, { type: baseType, size: baseSize });
    }
    if (seenOids.size !== querySet.size) {
      throw new Error(
        `WRITEBACK_BUNDLE_INVALID: 外部基对象预检响应不完整 (expected=${querySet.size}, actual=${seenOids.size})。`,
      );
    }

    // Resolve external-base-rooted chained deltas (`A(external) -> B(in-pack) -> C(in-pack)`) BEFORE
    // counting or enforcing `strictBaseOnlyAlternate` so in-pack B is NEVER misclassified as an external base!
    let finalExternalBaseOids = new Set(existingCandidates.keys());
    if (
      existingCandidates.size > 0 &&
      ((packPrecheck.unresolvedRefDeltas?.length ?? 0) > 0 ||
        (packPrecheck.unresolvedOfsDeltas?.length ?? 0) > 0)
    ) {
      let totalFetchBytes = 0;
      const toFetch: string[] = [];
      for (const [oid, info] of existingCandidates.entries()) {
        if (totalFetchBytes + info.size <= MAX_WRITEBACK_UNPACKED_BYTES) {
          totalFetchBytes += info.size;
          toFetch.push(oid);
        }
      }
      if (toFetch.length > 0) {
        const fetchedBases = await new Promise<Map<string, { typeName: string; content: Buffer }>>(
          (resolveFetch, rejectFetch) => {
            const proc = spawn('git', [...HARDENED_GIT_CONFIG_ARGS, 'cat-file', '--batch'], {
              cwd: absRepo,
              env: hardenedGitEnv(),
              stdio: ['pipe', 'pipe', 'pipe'],
            });
            const chunks: Buffer[] = [];
            let err = '';
            const timer = setTimeout(() => {
              try {
                proc.kill('SIGKILL');
              } catch {
                // ignore
              }
              rejectFetch(new Error('WRITEBACK_TOTAL_BYTES_EXCEEDED: 链式外部基对象读取超时。'));
            }, 30_000);
            timer.unref();
            proc.stdout.on('data', (c: Buffer) => chunks.push(c));
            proc.stderr.on('data', (c: Buffer) => {
              err += c.toString('utf8');
            });
            proc.on('error', (e) => {
              clearTimeout(timer);
              rejectFetch(e);
            });
            proc.on('close', (code) => {
              clearTimeout(timer);
              if (code !== 0) {
                rejectFetch(new Error(`WRITEBACK_BUNDLE_INVALID: 读取外部基对象失败: ${err.trim()}`));
                return;
              }
              const raw = Buffer.concat(chunks);
              const outMap = new Map<string, { typeName: string; content: Buffer }>();
              const expectedFetchSet = new Set(toFetch);
              const seenFetchOids = new Set<string>();
              let pos = 0;
              while (pos < raw.length) {
                const nl = raw.indexOf(0x0a, pos);
                if (nl === -1) {
                  rejectFetch(new Error('WRITEBACK_BUNDLE_INVALID: cat-file --batch 输出头被截断。'));
                  return;
                }
                const hdr = raw.subarray(pos, nl).toString('ascii').trim();
                pos = nl + 1;
                if (hdr.endsWith(' missing')) {
                  const missingOid = hdr.slice(0, -' missing'.length).trim();
                  rejectFetch(
                    new Error(
                      `WRITEBACK_BUNDLE_INVALID: cat-file --batch 意外报告已预检外部基缺失 (${missingOid})。`,
                    ),
                  );
                  return;
                }
                const hp = hdr.split(/\s+/u);
                if (hp.length !== 3) {
                  rejectFetch(new Error('WRITEBACK_BUNDLE_INVALID: cat-file --batch 输出头格式异常。'));
                  return;
                }
                const oid = hp[0]!;
                const typeName = hp[1]!;
                const sz = Number(hp[2]);
                if (!expectedFetchSet.has(oid) || seenFetchOids.has(oid)) {
                  rejectFetch(
                    new Error(
                      `WRITEBACK_BUNDLE_INVALID: cat-file --batch 返回未知或重复的外部基对象 (${oid})。`,
                    ),
                  );
                  return;
                }
                const expectedInfo = existingCandidates.get(oid);
                if (
                  !expectedInfo ||
                  typeName !== expectedInfo.type ||
                  !Number.isInteger(sz) ||
                  sz !== expectedInfo.size ||
                  pos + sz >= raw.length ||
                  raw[pos + sz] !== 0x0a
                ) {
                  rejectFetch(
                    new Error(
                      'WRITEBACK_BUNDLE_INVALID: cat-file --batch 对象体类型、长度与预检不符或缺少结尾换行。',
                    ),
                  );
                  return;
                }
                seenFetchOids.add(oid);
                outMap.set(oid, { typeName, content: raw.subarray(pos, pos + sz) });
                pos += sz + 1; // trailing LF after each cat-file --batch object body
              }
              if (pos !== raw.length || seenFetchOids.size !== expectedFetchSet.size) {
                rejectFetch(
                  new Error(
                    `WRITEBACK_BUNDLE_INVALID: cat-file --batch 响应不完整 (expected=${expectedFetchSet.size}, actual=${seenFetchOids.size})。`,
                  ),
                );
                return;
              }
              resolveFetch(outMap);
            });
            proc.stdin.end(`${toFetch.join('\n')}\n`);
          },
        );
        const chained = resolveChainedDeltasWithExternalBases(packPrecheck, fetchedBases);
        finalExternalBaseOids = new Set(
          [...chained.trueExternalBaseOids].filter((oid) => existingCandidates.has(oid)),
        );
      }
    }

    let externalBasesCount = 0;
    let externalBasesBytes = 0;
    for (const baseOid of finalExternalBaseOids) {
      const info = existingCandidates.get(baseOid)!;
      if (input.strictBaseOnlyAlternate) {
        const allowedBaseSet = await ensureBaseReachableOids();
        if (!allowedBaseSet.has(baseOid)) {
          throw new Error(
            `WRITEBACK_MISSING_OBJECTS: WIP Bundle 缺失作为 REF_DELTA 基对象的增量对象 (${baseOid})，无法脱离发送端独立还原。`,
          );
        }
      }
      externalBasesCount += 1;
      externalBasesBytes += info.size;
      if (packPrecheck.declaredPackObjects + externalBasesCount > MAX_WRITEBACK_OBJECTS) {
        throw new Error(
          `WRITEBACK_OBJECT_COUNT_EXCEEDED: 计入 thin-pack 外部基对象后对象总数超限 (${packPrecheck.declaredPackObjects + externalBasesCount} > ${MAX_WRITEBACK_OBJECTS})，已在解包前拒绝。`,
        );
      }
      if (
        packPrecheck.totalRestoredBytes + externalBasesBytes > MAX_WRITEBACK_UNPACKED_BYTES ||
        packPrecheck.totalInflatedBytes + externalBasesBytes > MAX_WRITEBACK_UNPACKED_BYTES
      ) {
        const worst = Math.max(
          packPrecheck.totalRestoredBytes + externalBasesBytes,
          packPrecheck.totalInflatedBytes + externalBasesBytes,
        );
        throw new Error(
          `WRITEBACK_TOTAL_BYTES_EXCEEDED: 计入 thin-pack 外部基对象后累计解压/还原体积超限 (${worst} > ${MAX_WRITEBACK_UNPACKED_BYTES})，已在解包前拒绝。`,
        );
      }
    }
  }

  const isoRoot = mkdtempSync(join(tmpdir(), 'tekon-wb-iso-'));
  const cleanup = () => {
    try {
      rmSync(isoRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };
  const isoObjectsDir = join(isoRoot, 'objects');
  const verifiedBundlePath = join(isoRoot, 'verified.bundle');
  // Establish try/finally ownership IMMEDIATELY after mkdtempSync so any init/open/write error cleans isoRoot! (B3-MF-35)
  try {
    try {
      chmodSync(isoRoot, 0o700);
    } catch {
      // ignore
    }
    mkdirSync(isoObjectsDir, { recursive: true, mode: 0o700 });
    const fd = openSync(
      verifiedBundlePath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0),
      0o600,
    );
    try {
      writeFileSync(fd, bundleBytes);
    } finally {
      closeSync(fd);
    }
  } catch (initErr) {
    cleanup();
    throw initErr;
  }

  const isoEnv: NodeJS.ProcessEnv = {
    GIT_OBJECT_DIRECTORY: isoObjectsDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: mainObjectsDir,
  };

  try {
    // Verify and unbundle strictly into isoObjectsDir (mainObjectsDir is read-only alternate!)
    try {
      await execGitText(['bundle', 'verify', verifiedBundlePath], { cwd: absRepo, env: isoEnv });
    } catch (err) {
      throw new Error(
        `WRITEBACK_BUNDLE_INVALID: Git Bundle 校验失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    try {
      await execGitText(
        [
          '-c',
          'transfer.unpackLimit=1',
          '-c',
          `pack.maxInputSize=${maxBytes}`,
          '-c',
          `core.bigFileThreshold=${MAX_WRITEBACK_BLOB_BYTES}`,
          'bundle',
          'unbundle',
          verifiedBundlePath,
        ],
        { cwd: absRepo, env: isoEnv },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/max.*input.*size|pack.*too large/iu.test(msg)) {
        throw new Error(`WRITEBACK_TOO_LARGE: 解包输入超过资源上限: ${msg}`);
      }
      throw new Error(`WRITEBACK_BUNDLE_INVALID: 隔离解包失败: ${msg}`);
    }

    // Collect EVERY unpacked object in isoObjectsDir (pack indexes + loose objects)
    const unpackedOids = new Set<string>();
    const deltaBaseOf = new Map<string, string>();

    const packDir = join(isoObjectsDir, 'pack');
    if (existsSync(packDir)) {
      for (const entry of readdirSync(packDir)) {
        if (!entry.endsWith('.idx')) continue;
        const idxPath = join(packDir, entry);
        await streamGitStdoutLines(['verify-pack', '-v', idxPath], {
          cwd: absRepo,
          env: isoEnv,
          maxLineChars: 512,
          onLine: (rawLine) => {
            const line = rawLine.trim();
            if (!line || line.startsWith('non delta:') || line.startsWith('chain length') || line.includes(': ok')) {
              return;
            }
            const parts = line.split(/\s+/u);
            if (parts.length < 5 || !COMMIT_OID_RE.test(parts[0]!)) return;
            const oid = parts[0]!;
            unpackedOids.add(oid);
            // Delta entry format: `<oid> <type> <size> <size-in-pack> <offset> <depth> <base-oid>`
            if (parts.length >= 7 && COMMIT_OID_RE.test(parts[6]!)) {
              deltaBaseOf.set(oid, parts[6]!);
            }
          },
        });
      }
    }
    // Check any loose objects in isoObjectsDir/??/*
    for (const entry of readdirSync(isoObjectsDir)) {
      if (!/^[0-9a-f]{2}$/u.test(entry)) continue;
      const sub = join(isoObjectsDir, entry);
      if (!statSync(sub).isDirectory()) continue;
      for (const leaf of readdirSync(sub)) {
        const oid = `${entry}${leaf}`;
        if (!COMMIT_OID_RE.test(oid)) continue;
        unpackedOids.add(oid);
      }
    }

    if (unpackedOids.size > MAX_WRITEBACK_OBJECTS) {
      throw new Error(
        `WRITEBACK_OBJECT_COUNT_EXCEEDED: 解包对象数超限 (objects=${unpackedOids.size} > ${MAX_WRITEBACK_OBJECTS})。`,
      );
    }

    // Measure TRUE restored (inflated) object sizes via `git cat-file --batch-check`
    // Strictly validate EVERY expected OID returns a valid type & non-negative integer size!
    let totalRestoredBytes = 0;
    if (unpackedOids.size > 0) {
      const batchInput = `${[...unpackedOids].join('\n')}\n`;
      const sizesOut = await new Promise<string>((resolveOut, rejectOut) => {
        const proc = spawn(
          'git',
          [...HARDENED_GIT_CONFIG_ARGS, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
          {
            cwd: absRepo,
            env: hardenedGitEnv(isoEnv),
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );
        let out = '';
        let err = '';
        const timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          rejectOut(new Error('WRITEBACK_TOTAL_BYTES_EXCEEDED: 计算还原对象体积超时。'));
        }, 30_000);
        timer.unref();
        proc.stdout.on('data', (c: Buffer) => {
          out += c.toString('utf8');
        });
        proc.stderr.on('data', (c: Buffer) => {
          err += c.toString('utf8');
        });
        proc.on('error', (e) => {
          clearTimeout(timer);
          rejectOut(e);
        });
        proc.on('close', (code) => {
          clearTimeout(timer);
          if (code !== 0) {
            rejectOut(new Error(`WRITEBACK_BUNDLE_INVALID: 对象体积检查失败: ${err.trim()}`));
          } else {
            resolveOut(out);
          }
        });
        proc.stdin.end(batchInput);
      });
      const checkedOids = new Set<string>();
      for (const rawLine of sizesOut.split(/\r?\n/u)) {
        const line = rawLine.trim();
        if (!line) continue;
        const parts = line.split(/\s+/u);
        if (parts.length !== 3 || !COMMIT_OID_RE.test(parts[0]!)) {
          throw new Error(`WRITEBACK_BUNDLE_INVALID: 无法可靠计量解包对象大小 (${line.slice(0, 120)})。`);
        }
        const oid = parts[0]!;
        const objType = parts[1]!;
        const restoredSize = Number(parts[2]);
        if (!ALLOWED_GIT_OBJ_TYPES.has(objType)) {
          throw new Error(`WRITEBACK_BUNDLE_INVALID: 非法或缺失对象类型 (${oid}: ${objType})。`);
        }
        if (!unpackedOids.has(oid) || checkedOids.has(oid)) {
          throw new Error(`WRITEBACK_BUNDLE_INVALID: 对象体积检查结果含重复或未预期 OID (${oid})。`);
        }
        if (!Number.isInteger(restoredSize) || restoredSize < 0) {
          throw new Error(`WRITEBACK_BUNDLE_INVALID: 对象大小非法 (${oid}: ${parts[2]})。`);
        }
        checkedOids.add(oid);
        if (objType === 'blob' && restoredSize > MAX_WRITEBACK_BLOB_BYTES) {
          throw new Error(
            `WRITEBACK_BLOB_TOO_LARGE: 单个还原文件体积超过 10 MiB 上限 (oid=${oid.slice(0, 12)}, bytes=${restoredSize})。`,
          );
        }
        totalRestoredBytes += restoredSize;
        if (totalRestoredBytes > MAX_WRITEBACK_UNPACKED_BYTES) {
          throw new Error(
            `WRITEBACK_TOTAL_BYTES_EXCEEDED: 还原对象累计总体积超过 50 MiB 上限 (bytes=${totalRestoredBytes})。`,
          );
        }
      }
      if (checkedOids.size !== unpackedOids.size) {
        throw new Error(
          `WRITEBACK_BUNDLE_INVALID: 解包对象体积核验不完整 (expected=${unpackedOids.size}, verified=${checkedOids.size})。`,
        );
      }
    }

    // Verify commit graph: strictly linear chain starting from expectedBaseCommit
    const maxCommits = Math.min(MAX_WRITEBACK_COMMITS, input.maxCommits ?? MAX_WRITEBACK_COMMITS);
    const revOut = (
      await execGitText(
        ['rev-list', '--reverse', `${input.expectedBaseCommit}..${tipOid}`],
        { cwd: absRepo, env: isoEnv },
      )
    ).trim();
    const commits = revOut ? revOut.split(/\r?\n/u).filter(Boolean) : [];
    if (commits.length === 0) {
      throw new Error('WRITEBACK_BASE_MISMATCH: Bundle 不包含基于 sourceCommit 的任何新提交。');
    }
    if (commits.length > maxCommits) {
      throw new Error(
        `WRITEBACK_TOO_LARGE: 增量提交数 (${commits.length}) 超过上限 (${maxCommits})。`,
      );
    }

    for (let i = 0; i < commits.length; i++) {
      const c = commits[i]!;
      const parentsLine = (
        await execGitText(['rev-list', '--parents', '-n', '1', c], { cwd: absRepo, env: isoEnv })
      ).trim();
      const parts = parentsLine.split(/\s+/u);
      const parents = parts.slice(1);
      if (parents.length !== 1) {
        throw new Error(
          `WRITEBACK_MERGE_COMMIT_FORBIDDEN: 拒绝含合并提交或根提交的增量历史 (${c})。`,
        );
      }
      if (i === 0 && parents[0] !== input.expectedBaseCommit) {
        throw new Error(
          `WRITEBACK_BASE_MISMATCH: 首个增量提交父节点 (${parents[0]}) 不等于 sourceCommit (${input.expectedBaseCommit})。`,
        );
      }
    }

    // Bidirectional exact thin-pack object closure verification:
    // 1) Every unpacked OID MUST be in reachable(base..tip) OR in deltaBaseClosure(reachable) & in main repo.
    // 2) Every OID in reachable(base..tip) MUST exist in unpackedOids (proving the bundle is self-contained
    //    above baseCommit and did NOT silently borrow missing new objects from main/Worker alternate DB!).
    const reachableOids = new Set<string>();
    await streamGitStdoutLines(
      ['rev-list', '--objects', `${input.expectedBaseCommit}..${tipOid}`],
      {
        cwd: absRepo,
        env: isoEnv,
        maxLineChars: 256,
        onLine: (line) => {
          const oid = line.trim().split(/\s+/u)[0];
          if (oid && COMMIT_OID_RE.test(oid)) reachableOids.add(oid);
        },
      },
    );

    for (const oid of reachableOids) {
      if (!unpackedOids.has(oid)) {
        throw new Error(
          `WRITEBACK_MISSING_OBJECTS: Bundle 缺失增量可达对象 (${oid})，无法脱离发送端独立还原，已拒收。`,
        );
      }
    }

    const allowedDeltaBases = new Set<string>();
    const queue = [...reachableOids];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      const base = deltaBaseOf.get(cur);
      if (!base || reachableOids.has(base) || allowedDeltaBases.has(base)) continue;
      // Thin-pack fix-up base MUST already exist in main repo's trusted object DB!
      try {
        await execGitText(['cat-file', '-e', base], { cwd: absRepo });
      } catch {
        throw new Error(
          `WRITEBACK_UNREACHABLE_OBJECTS: 检测到非主仓合法基线的 delta 基础对象 (${base})。`,
        );
      }
      if (input.strictBaseOnlyAlternate) {
        const allowedBaseSet = await ensureBaseReachableOids();
        if (!allowedBaseSet.has(base)) {
          throw new Error(
            `WRITEBACK_UNREACHABLE_OBJECTS: WIP Bundle 引用了不在基线提交历史中的 delta 基础对象 (${base})。`,
          );
        }
      }
      allowedDeltaBases.add(base);
      queue.push(base);
    }

    for (const oid of unpackedOids) {
      if (!reachableOids.has(oid) && !allowedDeltaBases.has(oid)) {
        throw new Error(
          `WRITEBACK_UNREACHABLE_OBJECTS: Bundle 包含未扫描的不可达对象 (${oid})，已拒收。`,
        );
      }
    }

    // Commit-by-commit full history scan (paths, modes, writeScope, commit message, blobs & diff lines!)
    const allowedScopes = input.allowedWriteScopes ?? [];
    const hasExplicitScope = allowedScopes.length > 0;
    const allChangedPaths = new Set<string>();

    for (const c of commits) {
      // 1. Scan raw commit message bytes directly from `git cat-file commit` (strict UTF-8, no Git transcoding!)
      const msg = await readRawCommitMessageStrictUtf8(
        c,
        { cwd: absRepo, env: isoEnv },
        'WRITEBACK_BINARY_UNSCANNABLE',
      );
      const msgSecrets = scanTextForSecrets(msg, `commit:${c.slice(0, 8)}`);
      if (msgSecrets.length > 0) {
        throw new Error(
          `WRITEBACK_SECRET_DETECTED: 提交信息检测到潜在敏感凭据 (${msgSecrets[0]!.ruleId})。`,
        );
      }

      // 2. Inspect raw diff-tree for modes, paths, writeScope, and touched blob OIDs (strict UTF-8!)
      const rawTreeBuf = await execGitBuffer(
        ['diff-tree', '-r', '--raw', '-z', '--no-renames', `${c}^`, c],
        { cwd: absRepo, env: isoEnv, maxBuffer: 32 * 1024 * 1024 },
      );
      let rawTree: string;
      try {
        rawTree = new TextDecoder('utf-8', { fatal: true }).decode(rawTreeBuf);
      } catch {
        throw new Error(
          `WRITEBACK_PATH_UNSAFE: 提交变更路径包含非法 UTF-8 字节 (${c.slice(0, 8)})，拒绝回写。`,
        );
      }
      const tokens = rawTree.split('\0');
      const commitPaths: string[] = [];
      const blobsToScan: Array<{ oid: string; path: string }> = [];
      for (let idx = 0; idx + 1 < tokens.length; idx += 2) {
        const meta = tokens[idx]!;
        const filePath = tokens[idx + 1]!;
        if (!meta.startsWith(':')) continue;
        // Format: `:<oldMode> <newMode> <oldOid> <newOid> <status>`
        const fields = meta.slice(1).split(/\s+/u);
        const oldMode = fields[0] ?? '';
        const newMode = fields[1] ?? '';
        const newOid = fields[3] ?? '';
        const status = fields[4] ?? '';
        if (
          oldMode === '120000' ||
          newMode === '120000' ||
          oldMode === '160000' ||
          newMode === '160000'
        ) {
          throw new Error(
            `WRITEBACK_PATH_UNSAFE: 拒绝符号链接或子模块变更 (${filePath}, mode=${newMode})。`,
          );
        }
        assertSafeWritebackPath(filePath, hasExplicitScope);
        commitPaths.push(filePath);
        allChangedPaths.add(filePath);
        if (status !== 'D' && COMMIT_OID_RE.test(newOid) && newOid !== ZERO_GIT_OID) {
          blobsToScan.push({ oid: newOid, path: filePath });
        }
      }

      if (hasExplicitScope) {
        const compliance = checkWriteScopeCompliance(commitPaths, allowedScopes);
        if (!compliance.ok) {
          throw new Error(
            `WRITEBACK_SCOPE_VIOLATION: 存在 ${compliance.violations.length} 条超出节点 writeScope 的改动路径。`,
          );
        }
      }

      // 3. Scan every added/modified blob (size cap, binary reject, full-text secret scan)
      for (const blob of blobsToScan) {
        const blobSize = Number(
          (await execGitText(['cat-file', '-s', blob.oid], { cwd: absRepo, env: isoEnv })).trim(),
        );
        if (!Number.isFinite(blobSize) || blobSize > MAX_WRITEBACK_BLOB_BYTES) {
          throw new Error(
            `WRITEBACK_TOO_LARGE: 单文件体积超过 10 MiB 上限 (${blob.path})。`,
          );
        }
        const blobBuf = await execGitBuffer(['cat-file', 'blob', blob.oid], {
          cwd: absRepo,
          env: isoEnv,
          maxBuffer: MAX_WRITEBACK_BLOB_BYTES + 1024,
        });
        if (blobBuf.includes(0)) {
          if (!input.allowBinary) {
            throw new Error(
              `WRITEBACK_BINARY_UNSCANNABLE: 拒绝包含不可扫描二进制文件的代码回写 (${blob.path})。`,
            );
          }
          continue;
        }
        let blobText: string;
        try {
          blobText = new TextDecoder('utf-8', { fatal: true }).decode(blobBuf);
        } catch {
          if (!input.allowBinary) {
            throw new Error(
              `WRITEBACK_BINARY_UNSCANNABLE: 拒绝包含非 UTF-8 二进制/乱码文件的代码回写 (${blob.path})。`,
            );
          }
          continue;
        }
        const blobSecrets = scanTextForSecrets(blobText, blob.path);
        if (blobSecrets.length > 0) {
          throw new Error(
            `WRITEBACK_SECRET_DETECTED: 新增/修改文件内容检测到敏感凭据 (${blobSecrets[0]!.ruleId})。`,
          );
        }
      }

      // 4. Also scan unified diff added lines (`+`) bounded by MAX_WRITEBACK_DIFF_BYTES
      let diffText: string;
      try {
        diffText = await execGitText(
          ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '-U0', `${c}^`, c],
          { cwd: absRepo, env: isoEnv, maxBuffer: MAX_WRITEBACK_DIFF_BYTES },
        );
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOBUFS' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          throw new Error('WRITEBACK_TOO_LARGE: 提交差异超过 64 MiB 上限。');
        }
        throw err;
      }
      const addedLines = diffText
        .split(/\r?\n/u)
        .filter((l) => l.startsWith('+') && !l.startsWith('+++ '))
        .map((l) => l.slice(1))
        .join('\n');
      if (addedLines) {
        const diffSecrets = scanTextForSecrets(addedLines, `diff:${c.slice(0, 8)}`);
        if (diffSecrets.length > 0) {
          throw new Error(
            `WRITEBACK_SECRET_DETECTED: 提交差异新增行检测到敏感凭据 (${diffSecrets[0]!.ruleId})。`,
          );
        }
      }
    }

    return {
      tipOid,
      baseCommit: input.expectedBaseCommit,
      commitCount: commits.length,
      commits,
      changedPaths: [...allChangedPaths].sort(),
      bundleSha256: actualSha,
      bundleSizeBytes: bundleBytes.length,
      isoObjectsDir,
      verifiedBundlePath,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export interface LandedWritebackResult {
  landedRef: string;
  oldOid: string;
  newOid: string;
  commitCount: number;
  changedPaths: string[];
  descriptor: ArtifactDescriptor;
}

async function runZeroGapGitRefCommit(input: {
  repoPath: string;
  gitCommonDir: string;
  fullRef: string;
  tipOid: string;
  oldOid: string;
  packCommits: string[];
  isoObjectsDir: string;
  verifiedBundlePath: string;
  /** Optional authorization re-check executed AFTER `prepare: ok` (under Git lock!) immediately BEFORE `commit`. */
  beforeCommit?: () => Promise<void> | void;
  /** Optional hook invoked right after `prepare: ok` (for testing external lock contention). */
  onPrepared?: () => Promise<void> | void;
  /** Optional hook invoked after exact verified packs are installed, before `commit` (for testing concurrent fetch/crash recovery). */
  onPacksInstalled?: () => Promise<void> | void;
}): Promise<void> {
  const objectsPackDir = join(input.gitCommonDir, 'objects', 'pack');
  const isoPackDir = join(input.isoObjectsDir, 'pack');
  const markerPath = join(input.gitCommonDir, STAGING_MARKER_FILENAME);

  return new Promise<void>((res, rej) => {
    const child = spawn(
      'git',
      [...HARDENED_GIT_CONFIG_ARGS, 'update-ref', '--no-deref', '--stdin'],
      {
        cwd: input.repoPath,
        env: hardenedGitEnv({
          GIT_ALTERNATE_OBJECT_DIRECTORIES: input.isoObjectsDir,
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    let installStarted = false;
    let commitSent = false;
    let confirmedInstalledPacks: string[] = [];
    let requiredPackFiles: string[] = [];
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;
    let phase: 'prepare' | 'commit' | 'abort' = 'prepare';

    const terminateCleanly = async (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const waitExit = (proc: ReturnType<typeof spawn> | null) =>
        new Promise<void>((done) => {
          if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
            done();
            return;
          }
          const force = setTimeout(() => {
            try {
              proc.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 1500);
          force.unref();
          proc.once('close', () => {
            clearTimeout(force);
            done();
          });
        });

      // Ask update-ref to abort gracefully so Git removes its native `.lock` file cleanly
      if (child.exitCode === null) {
        try {
          if (!child.stdin.writableEnded) {
            child.stdin.write('abort\n');
            child.stdin.end();
          }
        } catch {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
        }
        await waitExit(child);
      }
      // If ref never moved past oldOid and NO object in our installed pack group is reachable from ANY ref,
      // remove ONLY our complete proven pack group!
      if (installStarted) {
        try {
          const curOid = (await readGitRefOid(input.repoPath, input.fullRef)) ?? ZERO_GIT_OID;
          if (curOid === input.oldOid && confirmedInstalledPacks.length > 0) {
            const refStatus = await checkPackObjectsReferencedByAnyRef(
              input.repoPath,
              objectsPackDir,
              confirmedInstalledPacks,
            );
            if (refStatus === 'unreferenced') {
              unlinkExactPacks(objectsPackDir, confirmedInstalledPacks);
            }
            if (existsSync(markerPath)) {
              unlinkSync(markerPath);
            }
          }
        } catch {
          // leave staging marker intact for manual inspection / next OS-locked recovery if unproven or cleanup failed!
        }
      }
      rej(err);
    };

    const timer = setTimeout(() => {
      if (!settled) {
        const err =
          commitSent || installStarted
            ? new Error('WRITEBACK_COMMIT_OUTCOME_UNKNOWN: Git 引用事务与对象导入超时，提交结果待对账确认。')
            : new Error('WRITEBACK_REF_TIMEOUT: Git 引用事务准备阶段超时。');
        void terminateCleanly(err);
      }
    }, 30_000);
    timer.unref();

    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      if (phase === 'prepare' && stdoutBuf.includes('prepare: ok')) {
        phase = 'commit';
        void (async () => {
          try {
            if (input.onPrepared) await input.onPrepared();
            if (settled) return;

            const isoPacks = listExactPackFiles(isoPackDir);
            if (!isoPacks.some((n) => n.endsWith('.pack')) || !isoPacks.some((n) => n.endsWith('.idx'))) {
              throw new Error(
                'WRITEBACK_BUNDLE_INVALID: 隔离解包缺少确定性 pack/idx 文件，拒绝向主对象库导入。',
              );
            }
            requiredPackFiles = [...isoPacks];
            mkdirSync(objectsPackDir, { recursive: true });
            const plannedPacks = isoPacks.filter((name) => !existsSync(join(objectsPackDir, name)));
            const commitsToRecord = input.packCommits.length > 0 ? input.packCommits : [input.tipOid];

            const writeMarker = (stagePhase: 'installing' | 'installed', confirmed: string[]) => {
              writeBufferAtomicallyPrivate(
                markerPath,
                Buffer.from(
                  JSON.stringify({
                    phase: stagePhase,
                    targetRef: input.fullRef,
                    oldOid: input.oldOid,
                    tipOid: input.tipOid,
                    packCommits: commitsToRecord,
                    plannedPacks,
                    confirmedPacks: confirmed,
                  }),
                  'utf8',
                ),
              );
            };

            // Separate planned vs confirmed ownership: persist `phase: 'installing'` with empty `confirmedPacks` BEFORE copying!
            if (plannedPacks.length > 0) {
              writeMarker('installing', []);
            }

            installStarted = true;
            const confirmed: string[] = [];
            for (const name of plannedPacks) {
              const srcPath = join(isoPackDir, name);
              const destPath = join(objectsPackDir, name);
              const tmpPath = join(
                objectsPackDir,
                `.tmp-tekon-wb-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`,
              );
              const bytes = readFileSync(srcPath);
              const flags =
                fsConstants.O_WRONLY |
                fsConstants.O_CREAT |
                fsConstants.O_EXCL |
                (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
              const fd = openSync(tmpPath, flags, 0o444);
              try {
                writeFileSync(fd, bytes);
              } finally {
                closeSync(fd);
              }
              try {
                // Atomic POSIX hardlink fails with EEXIST if a concurrent Git process created the exact same pack!
                linkSync(tmpPath, destPath);
                confirmed.push(name);
                confirmedInstalledPacks = [...confirmed];
                // Immediately record proven ownership of THIS pack before moving on (fail-closed!)
                writeMarker('installing', confirmed);
              } catch (linkErr) {
                if ((linkErr as NodeJS.ErrnoException)?.code !== 'EEXIST') {
                  throw linkErr;
                }
                // Pre-existing identical content-addressed pack: never claim ownership of it!
              } finally {
                try {
                  unlinkSync(tmpPath);
                } catch {
                  // ignore
                }
              }
            }

            if (plannedPacks.length > 0) {
              if (confirmed.length === 0) {
                unlinkSync(markerPath);
              } else {
                writeMarker('installed', confirmed);
              }
            }

            if (input.onPacksInstalled) await input.onPacksInstalled();
            if (settled) return;

            // Under Git's native `<ref>.lock`, re-verify 4-state direct ref (NOT symref!) AND authorization right before commit!
            try {
              const symTarget = execFileSync(
                'git',
                [...HARDENED_GIT_CONFIG_ARGS, 'symbolic-ref', '-q', input.fullRef],
                {
                  cwd: input.repoPath,
                  env: hardenedGitEnv(),
                  encoding: 'utf8',
                  stdio: ['ignore', 'pipe', 'pipe'],
                },
              ).trim();
              if (symTarget) {
                throw new Error(
                  `DIRECT_REF_IS_SYMREF: 持锁复核发现目标引用 '${input.fullRef}' 为符号引用 (-> ${symTarget})，已中止回写提交。`,
                );
              }
            } catch (symErr) {
              if (symErr instanceof Error && symErr.message.startsWith('DIRECT_REF_IS_SYMREF')) {
                throw symErr;
              }
              const se = symErr as { status?: number | null; code?: number | string };
              if (se.status !== 1 && se.code !== 1) {
                throw new Error(
                  `GIT_REF_READ_FAILED: 持锁复核 '${input.fullRef}' 失败: ${symErr instanceof Error ? symErr.message : String(symErr)}`,
                );
              }
            }
            if (input.beforeCommit) {
              await input.beforeCommit();
            }
            if (settled) return;

            commitSent = true;
            child.stdin.write('commit\n');
            child.stdin.end();
          } catch (err) {
            phase = 'abort';
            const detail = err instanceof Error ? err.message : String(err);
            const wrapped = commitSent
              ? new Error(`WRITEBACK_COMMIT_OUTCOME_UNKNOWN: 对象导入或提交阶段异常 (${detail})，提交结果待对账确认。`)
              : err instanceof Error
                ? err
                : new Error(`WRITEBACK_UNBUNDLE_FAILED: ${detail}`);
            void terminateCleanly(wrapped);
          }
        })();
      }
    });

    child.on('error', (err) => {
      void terminateCleanly(
        commitSent || installStarted
          ? new Error(`WRITEBACK_COMMIT_OUTCOME_UNKNOWN: Git 进程异常 (${err.message})。`)
          : err,
      );
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code === 0 && stdoutBuf.includes('commit: ok')) {
        settled = true;
        clearTimeout(timer);
        // R4-08: ALWAYS verify the full pack group relied on by this commit (BOTH newly installed
        // AND reused existing packs!), and when we installed packs, REQUIRE the on-disk marker to exist
        // with an exact matching confirmedPacks manifest before unlinking it!
        void (async () => {
          try {
            const markerPresent = existsSync(markerPath);
            if (confirmedInstalledPacks.length > 0 && !markerPresent) {
              throw new Error(
                'WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 已安装 pack 但提交成功后暂存标记意外缺失，无法证明对象落盘归属。',
              );
            }
            let markerDeclaredPacks: string[] = [];
            if (markerPresent) {
              if (isSymlinkEntry(markerPath)) {
                throw new Error(
                  'WRITEBACK_STAGING_MARKER_CORRUPTED: 暂存标记为符号链接，已保留以待人工核查。',
                );
              }
              const parsedMarker = JSON.parse(readFileSync(markerPath, 'utf8')) as {
                phase?: unknown;
                confirmedPacks?: unknown;
              };
              if (
                parsedMarker.phase !== 'installed' ||
                !Array.isArray(parsedMarker.confirmedPacks) ||
                parsedMarker.confirmedPacks.length === 0 ||
                !parsedMarker.confirmedPacks.every(
                  (p): p is string => typeof p === 'string' && PACK_FILE_NAME_RE.test(p),
                )
              ) {
                throw new Error(
                  'WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 提交成功后暂存标记状态或已安装清单不完整，已保留标记待人工核查。',
                );
              }
              markerDeclaredPacks = [...parsedMarker.confirmedPacks];
              if (confirmedInstalledPacks.length > 0) {
                const expectedSorted = [...confirmedInstalledPacks].sort();
                const markerSorted = [...markerDeclaredPacks].sort();
                if (
                  expectedSorted.length !== markerSorted.length ||
                  expectedSorted.some((v, i) => v !== markerSorted[i])
                ) {
                  throw new Error(
                    'WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 磁盘暂存标记清单与本次已安装 pack 集合不一致，已保留标记待人工核查。',
                  );
                }
              }
            }
            const packsToVerify = [
              ...new Set([...confirmedInstalledPacks, ...markerDeclaredPacks, ...requiredPackFiles]),
            ];
            if (packsToVerify.length === 0) {
              throw new Error(
                'WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 缺少可校验的目标 pack 组清单，无法证明提交完整性。',
              );
            }
            const idxFiles = verifyDeclaredPackGroupsOnDisk(objectsPackDir, packsToVerify, {
              allowAllMissing: false,
            });
            for (const idxName of idxFiles) {
              const idxPath = join(objectsPackDir, idxName);
              let hasAnyOid = false;
              try {
                await streamGitStdoutLines(['verify-pack', '-v', idxPath], {
                  cwd: input.repoPath,
                  onLine: (line) => {
                    if (!hasAnyOid && COMMIT_OID_RE.test(line.trim().split(/\s+/u)[0] ?? '')) {
                      hasAnyOid = true;
                    }
                  },
                });
              } catch (vpErr) {
                throw new Error(
                  `WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 提交后 verify-pack 校验 '${idxName}' 失败 (${vpErr instanceof Error ? vpErr.message : String(vpErr)})，已保留标记待人工核查。`,
                );
              }
              if (!hasAnyOid) {
                throw new Error(
                  `WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 提交后 verify-pack '${idxName}' 未包含任何有效对象，已保留标记待人工核查。`,
                );
              }
            }
            if (markerPresent) {
              unlinkSync(markerPath);
            }
            res();
          } catch (markerErr) {
            const detail = markerErr instanceof Error ? markerErr.message : String(markerErr);
            // R4-08: Persist a fail-closed `verification_failed` marker even when reusing existing packs
            // (where no `installed` marker existed), so retries and Hub crash reconciliation NEVER
            // blindly trust ref OID equality while pack integrity remains unproven!
            if (!existsSync(markerPath)) {
              try {
                writeBufferAtomicallyPrivate(
                  markerPath,
                  Buffer.from(
                    JSON.stringify({
                      phase: 'verification_failed',
                      targetRef: input.fullRef,
                      oldOid: input.oldOid,
                      tipOid: input.tipOid,
                      packCommits: input.packCommits.length > 0 ? input.packCommits : [input.tipOid],
                      confirmedPacks: requiredPackFiles,
                      error: detail.slice(0, 500),
                    }),
                    'utf8',
                  ),
                );
              } catch {
                // fail-closed below even if marker write itself fails
              }
            }
            rej(
              new Error(
                `WRITEBACK_COMMIT_OUTCOME_UNKNOWN: 引用提交返回 ok 但已安装 pack 组完整性复验失败 (${detail})，已保留暂存标记待人工核查与对账。`,
              ),
            );
          }
        })();
        return;
      }
      const errText = stderrBuf.trim() || stdoutBuf.trim() || `exit=${String(code)}`;
      const err =
        commitSent || installStarted
          ? new Error(
              `WRITEBACK_COMMIT_OUTCOME_UNKNOWN: 提交收尾异常 (${errText.slice(0, 300)})，需按实际引用对账。`,
            )
          : /cannot lock ref|is at|expected|but expected|already exists/iu.test(errText)
            ? new Error(`WRITEBACK_REF_CONFLICT: 目标分支引用并发冲突: ${errText.slice(0, 300)}`)
            : new Error(`WRITEBACK_REF_FAILED: 更新目标分支失败: ${errText.slice(0, 300)}`);
      void terminateCleanly(err);
    });

    child.stdin.write(
      `start\nupdate ${input.fullRef} ${input.tipOid} ${input.oldOid}\nprepare\n`,
    );
  });
}

/**
 * Layer A (Step 2): Lands an ALREADY isolated-verified incremental bundle onto `refs/heads/<targetBranch>`
 * under OS-kernel SQLite exclusive lock + zero-gap `git update-ref --no-deref --stdin`.
 * Splitting Step 1 and Step 2 allows Hub to persist server-verified `tipOid` in Fact 1 BEFORE landing!
 */
export async function landVerifiedIncrementalBundle(
  verified: VerifiedIncrementalBundleResult,
  input: {
    repoPath: string;
    targetBranch: string;
    /** Optional expected pre-landing oldOid persisted in Fact 1; verified strictly under repo lock! */
    expectedOldOid?: string;
    /** Optional pre-commit check invoked AFTER acquiring OS repo lock (e.g. Fact 2 lease & intent check). */
    assertStillAuthorized?: (info: {
      targetRef: string;
      oldOid: string;
      newOid: string;
    }) => Promise<void> | void;
    /** Optional test hook invoked while `prepare: ok` holds Git ref lock. */
    onPrepared?: () => Promise<void> | void;
    /** Optional test hook invoked after exact verified packs are installed, before `commit`. */
    onPacksInstalled?: () => Promise<void> | void;
  },
): Promise<LandedWritebackResult & { alreadyLanded?: boolean }> {
  // Validate RAW input.targetBranch WITHOUT trimming leading/trailing whitespace!
  const branch = input.targetBranch;
  if (!isValidWritebackTargetBranch(branch)) {
    throw new Error(`WRITEBACK_REF_INVALID: 非法的目标分支名 '${input.targetBranch}'。`);
  }
  const fullRef = `refs/heads/${branch}`;
  const absRepo = resolve(input.repoPath);

  return withRepoWritebackLock(absRepo, async (gitCommonDir) => {
    // 4-state symref guard (strictly distinguish exit=1 non-symref vs read error!)
    try {
      const symTarget = (await execGitText(['symbolic-ref', '-q', fullRef], { cwd: absRepo })).trim();
      if (symTarget) {
        throw new Error(`WRITEBACK_REF_INVALID: 拒绝向符号引用 '${fullRef}' (-> ${symTarget}) 回写代码。`);
      }
    } catch (symErr) {
      if (symErr instanceof Error && symErr.message.startsWith('WRITEBACK_REF_INVALID')) {
        throw symErr;
      }
      const se = symErr as { code?: number | string };
      if (se.code !== 1) {
        throw new Error(
          `GIT_REF_READ_FAILED: 检查引用 '${fullRef}' 失败: ${symErr instanceof Error ? symErr.message : String(symErr)}`,
        );
      }
    }

    // Inspect current oldOid of fullRef (strictly distinguishing missing ref vs repo read error!)
    const existingOid = await readGitRefOid(absRepo, fullRef);
    const oldOid = existingOid ?? ZERO_GIT_OID;

    // Strictly bind locked oldOid against Fact 1 expectedOldOid BEFORE any early return!
    if (input.expectedOldOid && oldOid !== input.expectedOldOid) {
      throw new Error(
        `WRITEBACK_REF_CONFLICT: 目标分支 '${branch}' 在加锁后发生并发变化 (actual=${oldOid.slice(0, 8)}, expected=${input.expectedOldOid.slice(0, 8)})。`,
      );
    }

    if (input.assertStillAuthorized) {
      await input.assertStillAuthorized({
        targetRef: fullRef,
        oldOid,
        newOid: verified.tipOid,
      });
    }

    // Provable idempotent no-op when target ref already points to exact verified tipOid —
    // ONLY AFTER re-proving commit reachability AND pack integrity on disk (R4-08)!
    if (oldOid === verified.tipOid) {
      await verifyLandedCommitPackIntegrity(absRepo, verified.tipOid, {
        gitCommonDir,
        baseOid: verified.baseCommit,
      });
      return {
        landedRef: fullRef,
        oldOid,
        newOid: verified.tipOid,
        commitCount: 0,
        changedPaths: verified.changedPaths,
        descriptor: {
          kind: 'git_bundle',
          sha256: verified.bundleSha256,
          sizeBytes: verified.bundleSizeBytes,
          location: { type: 'git_ref', ref: fullRef, commit: verified.tipOid },
        },
        alreadyLanded: true,
      };
    }

    // Fast-forward check BEFORE touching main objects (using isolated alt-object env!)
    if (oldOid !== ZERO_GIT_OID) {
      const isoAltEnv: NodeJS.ProcessEnv = {
        GIT_ALTERNATE_OBJECT_DIRECTORIES: verified.isoObjectsDir,
      };
      try {
        await execGitText(['merge-base', '--is-ancestor', oldOid, verified.tipOid], {
          cwd: absRepo,
          env: isoAltEnv,
        });
      } catch {
        throw new Error(
          `WRITEBACK_NON_FAST_FORWARD: 目标分支 '${branch}' (${oldOid.slice(0, 8)}) 无法快进至 ${verified.tipOid.slice(0, 8)}，已拒收。`,
        );
      }
    }

    // Zero-gap atomic ref lock + exact deterministic pack install + under-lock re-auth + commit
    await runZeroGapGitRefCommit({
      repoPath: absRepo,
      gitCommonDir,
      fullRef,
      tipOid: verified.tipOid,
      oldOid,
      packCommits: verified.commits,
      isoObjectsDir: verified.isoObjectsDir,
      verifiedBundlePath: verified.verifiedBundlePath,
      beforeCommit: input.assertStillAuthorized
        ? () =>
            input.assertStillAuthorized!({
              targetRef: fullRef,
              oldOid,
              newOid: verified.tipOid,
            })
        : undefined,
      onPrepared: input.onPrepared,
      onPacksInstalled: input.onPacksInstalled,
    });

    return {
      landedRef: fullRef,
      oldOid,
      newOid: verified.tipOid,
      commitCount: verified.commitCount,
      changedPaths: verified.changedPaths,
      descriptor: {
        kind: 'git_bundle',
        sha256: verified.bundleSha256,
        sizeBytes: verified.bundleSizeBytes,
        location: { type: 'git_ref', ref: fullRef, commit: verified.tipOid },
      },
    };
  });
}

/**
 * Combined Layer A helper: isolated verification + zero-gap ref landing.
 */
export async function verifyAndLandIncrementalBundle(input: {
  repoPath: string;
  bundlePath: string;
  expectedSha256: string;
  expectedBaseCommit: string;
  targetBranch: string;
  allowedWriteScopes?: string[];
  maxBytes?: number;
  maxCommits?: number;
  allowBinary?: boolean;
  assertStillAuthorized?: (info: {
    targetRef: string;
    oldOid: string;
    newOid: string;
  }) => Promise<void> | void;
  onPrepared?: () => Promise<void> | void;
  onPacksInstalled?: () => Promise<void> | void;
}): Promise<LandedWritebackResult> {
  // Validate RAW input.targetBranch WITHOUT trimming!
  const branch = input.targetBranch;
  if (!isValidWritebackTargetBranch(branch)) {
    throw new Error(`WRITEBACK_REF_INVALID: 非法的目标分支名 '${input.targetBranch}'。`);
  }
  const absRepo = resolve(input.repoPath);

  const verified = await verifyIncrementalBundleInIsolation({
    repoPath: absRepo,
    bundlePath: input.bundlePath,
    expectedSha256: input.expectedSha256,
    expectedBaseCommit: input.expectedBaseCommit,
    allowedWriteScopes: input.allowedWriteScopes,
    maxBytes: input.maxBytes,
    maxCommits: input.maxCommits,
    allowBinary: input.allowBinary,
  });

  try {
    return await landVerifiedIncrementalBundle(verified, {
      repoPath: absRepo,
      targetBranch: branch,
      assertStillAuthorized: input.assertStillAuthorized,
      onPrepared: input.onPrepared,
      onPacksInstalled: input.onPacksInstalled,
    });
  } finally {
    verified.cleanup();
  }
}

/**
 * Bounded O(1)-memory streaming Git stdout line reader (`spawn`, NO fixed `maxBuffer` ceiling!)
 * with full Git execution hardening (`HARDENED_GIT_CONFIG_ARGS` + `hardenedGitEnv`, NEW-01)
 * and bounded per-line prefix buffering (`maxLineChars`, R4-08) so arbitrarily many lines OR
 * arbitrarily long file paths NEVER cause OOM or `maxBuffer exceeded`.
 * Returning `false` from `onLine` terminates streaming early and resolves cleanly.
 */
export async function streamGitStdoutLines(
  args: string[],
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    maxLineChars?: number;
    onLine: (line: string) => boolean | void;
  },
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxLineChars = Math.max(64, options.maxLineChars ?? 4096);
  const fullArgs = [...HARDENED_GIT_CONFIG_ARGS, ...args];
  await new Promise<void>((res, rej) => {
    const child = spawn('git', fullArgs, {
      cwd: options.cwd,
      env: hardenedGitEnv(options.env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let settled = false;
    let earlyStopped = false;
    let pendingLine = '';
    let discardingRemainder = false;
    let stderrTail = '';
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rej(err);
      else res();
    };
    const emitLine = (raw: string) => {
      if (earlyStopped || settled) return;
      const cleaned = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (cleaned.length === 0) return;
      try {
        if (options.onLine(cleaned) === false) {
          earlyStopped = true;
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
          finish();
        }
      } catch (cbErr) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish(cbErr instanceof Error ? cbErr : new Error(String(cbErr)));
      }
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(new Error(`git ${args[0] ?? ''} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (earlyStopped || settled) return;
      let start = 0;
      while (start < chunk.length && !earlyStopped && !settled) {
        const nl = chunk.indexOf('\n', start);
        if (nl === -1) {
          if (!discardingRemainder) {
            const room = maxLineChars - pendingLine.length;
            if (room > 0) {
              pendingLine += chunk.slice(start, start + room);
            }
            if (chunk.length - start >= room && pendingLine.length >= maxLineChars) {
              discardingRemainder = true;
            }
          }
          break;
        }
        if (!discardingRemainder) {
          const room = maxLineChars - pendingLine.length;
          if (room > 0) {
            pendingLine += chunk.slice(start, Math.min(nl, start + room));
          }
        }
        const completed = pendingLine;
        pendingLine = '';
        discardingRemainder = false;
        start = nl + 1;
        emitLine(completed);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-4096);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (earlyStopped || settled) return;
      if (pendingLine.length > 0) {
        const completed = pendingLine;
        pendingLine = '';
        discardingRemainder = false;
        emitLine(completed);
        if (earlyStopped || settled) return;
      }
      if (code === 0) {
        finish();
      } else {
        finish(new Error(stderrTail.trim() || `git ${args[0] ?? ''} exited with code ${String(code)}`));
      }
    });
  });
}

/**
 * Re-proves landed commit object reachability AND pack group integrity (`verifyDeclaredPackGroupsOnDisk`
 * + streaming `git verify-pack -v`) BEFORE same-ref retries (`alreadyLanded`), Hub crash reconciliation,
 * or WIP reconciliation may confirm a commit as landed (R4-08). Uses O(1)-memory streaming Git execution
 * so large repositories with 500k+ objects NEVER hit fixed `maxBuffer` limits.
 */
export async function verifyLandedCommitPackIntegrity(
  repoPath: string,
  targetOid: string,
  options?: { gitCommonDir?: string; baseOid?: string | null },
): Promise<void> {
  if (!COMMIT_OID_RE.test(targetOid)) {
    throw new Error(`WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 非法提交 OID '${targetOid}'，拒绝确认落地。`);
  }
  const absRepo = resolve(repoPath);
  const gitCommonDir =
    options?.gitCommonDir ??
    resolve(absRepo, (await execGitText(['rev-parse', '--git-common-dir'], { cwd: absRepo })).trim());
  const markerPath = join(gitCommonDir, STAGING_MARKER_FILENAME);
  if (existsSync(markerPath)) {
    throw new Error(
      'WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 仓库存在未清理或复验失败的暂存标记，拒绝仅凭引用 OID 确认落地。',
    );
  }
  const revRange =
    options?.baseOid &&
    COMMIT_OID_RE.test(options.baseOid) &&
    options.baseOid !== ZERO_GIT_OID &&
    options.baseOid !== targetOid
      ? `${options.baseOid}..${targetOid}`
      : targetOid;
  let objCount = 0;
  try {
    await streamGitStdoutLines(['rev-list', '--objects', revRange], {
      cwd: absRepo,
      onLine: (line) => {
        if (COMMIT_OID_RE.test(line.trim().split(/\s+/u)[0] ?? '')) {
          objCount += 1;
        }
      },
    });
    if (objCount === 0) {
      throw new Error('rev-list returned empty object set');
    }
  } catch (err) {
    throw new Error(
      `WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 提交 '${targetOid.slice(0, 8)}' 对象可达性核验失败 (${err instanceof Error ? err.message : String(err)})，拒绝确认落地。`,
    );
  }
  const objectsPackDir = join(gitCommonDir, 'objects', 'pack');
  const packFiles = listExactPackFiles(objectsPackDir);
  if (packFiles.length > 0) {
    const idxFiles = verifyDeclaredPackGroupsOnDisk(objectsPackDir, packFiles, {
      allowAllMissing: false,
    });
    for (const idxName of idxFiles) {
      const idxPath = join(objectsPackDir, idxName);
      let hasAnyOid = false;
      try {
        await streamGitStdoutLines(['verify-pack', '-v', idxPath], {
          cwd: absRepo,
          onLine: (line) => {
            if (!hasAnyOid && COMMIT_OID_RE.test(line.trim().split(/\s+/u)[0] ?? '')) {
              hasAnyOid = true;
            }
          },
        });
      } catch (vpErr) {
        throw new Error(
          `WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 仓库 pack '${idxName}' 完整性复验失败 (${vpErr instanceof Error ? vpErr.message : String(vpErr)})，拒绝确认落地。`,
        );
      }
      if (!hasAnyOid) {
        throw new Error(
          `WRITEBACK_STAGING_OWNERSHIP_UNPROVEN: 仓库 pack '${idxName}' 未包含有效对象，拒绝确认落地。`,
        );
      }
    }
  }
}

/**
 * Reads the commit OID of an exact full ref (`refs/heads/...`).
 * Returns `null` ONLY when the ref genuinely does not exist; throws `GIT_REF_READ_FAILED`
 * on repository corruption, permission, or I/O errors so crash recovery never misclassifies errors!
 */
export async function readGitRefOid(repoPath: string, fullRef: string): Promise<string | null> {
  const absRepo = resolve(repoPath);
  try {
    const out = (
      await execGitText(['show-ref', '--verify', '--hash', fullRef], { cwd: absRepo })
    ).trim();
    if (!COMMIT_OID_RE.test(out)) {
      throw new Error(`GIT_REF_READ_FAILED: 引用 '${fullRef}' 返回非法 OID '${out}'。`);
    }
    return out;
  } catch (err) {
    const execErr = err as { code?: number | string; stderr?: string; message?: string };
    const stderr = String(execErr.stderr ?? execErr.message ?? '');
    if (
      execErr.code === 1 ||
      /not a valid ref|fatal:.*not a valid ref/iu.test(stderr)
    ) {
      return null;
    }
    throw new Error(`GIT_REF_READ_FAILED: 读取 Git 引用 '${fullRef}' 失败: ${stderr.trim()}`);
  }
}

export const TEKON_GENERATION_BRANCH_RE =
  /^(?:tekon-gen\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/g([1-9][0-9]*)|tekon\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+))$/u;

const SAFE_GENERATION_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/u;

/**
 * Namespace-safe generation branch name (`tekon-gen/<runId>/<nodeId>/g<gen>`).
 * Enforces strict single-segment IDs matching TEKON_GENERATION_BRANCH_RE (no `/`, whitespace, or `..`!).
 */
export function buildGenerationBranchName(
  runId: string,
  nodeId: string,
  generation: number,
): string {
  if (
    !SAFE_GENERATION_SEGMENT_RE.test(runId) ||
    runId.includes('..') ||
    runId.startsWith('.') ||
    runId.endsWith('.')
  ) {
    throw new Error(`INVALID_RUN_ID_SEGMENT: 非法的 runId 分支段 '${runId}'。`);
  }
  if (
    !SAFE_GENERATION_SEGMENT_RE.test(nodeId) ||
    nodeId.includes('..') ||
    nodeId.startsWith('.') ||
    nodeId.endsWith('.')
  ) {
    throw new Error(`INVALID_NODE_ID_SEGMENT: 非法的 nodeId 分支段 '${nodeId}'。`);
  }
  if (!Number.isInteger(generation) || generation < 1) {
    throw new Error(`INVALID_GENERATION: generation 必须为正整数，收到 ${String(generation)}。`);
  }
  const branch = `tekon-gen/${runId}/${nodeId}/g${generation}`;
  if (!TEKON_GENERATION_BRANCH_RE.test(branch) || !isValidWritebackTargetBranch(branch)) {
    throw new Error(`WRITEBACK_REF_INVALID: 生成的代次分支名 '${branch}' 未通过严格白名单校验。`);
  }
  return branch;
}

/**
 * Inspects a direct Git ref (`refs/heads/...`) without dereferencing symrefs.
 * Throws `DIRECT_REF_IS_SYMREF` if the ref is a symbolic ref!
 */
export async function inspectDirectRefState(
  repoPath: string,
  fullRef: string,
): Promise<{ exists: boolean; oid: string | null }> {
  const absRepo = resolve(repoPath);
  // Check if ref is a symbolic ref first — only exit code 1 means "not a symref"!
  try {
    const symTarget = (
      await execGitText(['symbolic-ref', '-q', fullRef], { cwd: absRepo })
    ).trim();
    if (symTarget) {
      throw new Error(
        `DIRECT_REF_IS_SYMREF: 目标引用 '${fullRef}' 为符号引用 (-> ${symTarget})，禁止作为直接交付引用操作。`,
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('DIRECT_REF_IS_SYMREF')) {
      throw err;
    }
    const execErr = err as { code?: number | string };
    if (execErr.code !== 1) {
      throw new Error(
        `GIT_REF_READ_FAILED: 检查引用 '${fullRef}' 是否为符号引用失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const oid = await readGitRefOid(absRepo, fullRef);
  return { exists: oid !== null, oid };
}

export async function readDirectDeliveryRefLocked(
  repoPath: string,
  fullRef: string,
): Promise<string | null> {
  const state = await inspectDirectRefState(repoPath, fullRef);
  return state.oid;
}

/**
 * True interactive non-dereferencing Git ref CAS update (`git update-ref --no-deref --stdin`).
 * Sends `start`, `update <ref> <newOid> <oldOid>`, `prepare`, waits for Git's `prepare: ok`
 * (meaning Git itself now holds the ref `.lock` file!), verifies 4 states (`direct`, `symref`,
 * `missing`, `read_error`) UNDER Git's lock via `symbolic-ref -q`, and only then sends `commit`
 * (or `abort` on any violation!). Expects caller to hold Layer 2 `withRepoWritebackLock(repoPath)`.
 */
export async function executeGitUpdateRefCasInteractiveLocked(
  repoPath: string,
  input: {
    ref: string;
    newOid: string;
    expectedOldOid: string | null;
    /** Optional atomic source-ref verify inside the SAME Git transaction. */
    verifySourceRef?: { ref: string; expectedOid: string };
    /** Optional async hook executed under Git's ref lock immediately before `commit`. */
    beforeCommit?: () => Promise<void> | void;
  },
): Promise<void> {
  const absRepo = resolve(repoPath);
  if (!input.ref.startsWith('refs/heads/')) {
    throw new Error(`INVALID_DELIVERY_REF: 仅允许更新 refs/heads/* 引用，收到 '${input.ref}'。`);
  }
  if (!COMMIT_OID_RE.test(input.newOid)) {
    throw new Error(`INVALID_NEW_OID: 非法目标 OID '${input.newOid}'。`);
  }
  const oldArg =
    input.expectedOldOid === null
      ? '0000000000000000000000000000000000000000'
      : input.expectedOldOid;
  if (!COMMIT_OID_RE.test(oldArg)) {
    throw new Error(`INVALID_OLD_OID: 非法期望旧 OID '${oldArg}'。`);
  }

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(
      'git',
      [...HARDENED_GIT_CONFIG_ARGS, 'update-ref', '--no-deref', '--stdin'],
      {
        cwd: absRepo,
        env: hardenedGitEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stdoutBuf = '';
    let stderrBuf = '';
    let phase: 'prepare' | 'commit' | 'abort' = 'prepare';
    let settled = false;
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      rejectPromise(err);
    };
    const finishOk = () => {
      if (settled) return;
      settled = true;
      resolvePromise();
    };

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });
    child.on('error', (err) => finishErr(err));
    child.on('close', (code) => {
      if (settled) return;
      if (phase === 'commit' && code === 0) {
        finishOk();
      } else {
        finishErr(
          new Error(
            `GIT_UPDATE_REF_CAS_FAILED: 交互式引用 CAS 更新失败 (exit=${code ?? 'null'}): ${stderrBuf.trim() || stdoutBuf.trim()}`,
          ),
        );
      }
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      if (phase === 'prepare' && /^prepare: ok$/mu.test(stdoutBuf)) {
        // Git now holds `<ref>.lock`! Perform 4-state symref check UNDER Git's lock (closes B-MF-17!)
        let symCheckErr: Error | null = null;
        try {
          const symTarget = execFileSync(
            'git',
            [...HARDENED_GIT_CONFIG_ARGS, 'symbolic-ref', '-q', input.ref],
            {
              cwd: absRepo,
              env: hardenedGitEnv(),
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          ).trim();
          if (symTarget) {
            symCheckErr = new Error(
              `DIRECT_REF_IS_SYMREF: 持锁复核发现目标引用 '${input.ref}' 为符号引用 (-> ${symTarget})，已中止事务。`,
            );
          }
        } catch (err) {
          const execErr = err as { status?: number | null; code?: number | string };
          if (execErr.status !== 1 && execErr.code !== 1) {
            symCheckErr = new Error(
              `GIT_REF_READ_FAILED: 持锁复核 '${input.ref}' 符号引用失败: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        if (symCheckErr) {
          phase = 'abort';
          try {
            child.stdin?.write('abort\n');
            child.stdin?.end();
          } catch {
            // ignore
          }
          finishErr(symCheckErr);
          return;
        }
        const finalizeCommit = () => {
          phase = 'commit';
          child.stdin?.write('commit\n');
          child.stdin?.end();
        };
        if (input.beforeCommit) {
          void Promise.resolve(input.beforeCommit()).then(
            () => {
              if (!settled) finalizeCommit();
            },
            (cbErr) => {
              phase = 'abort';
              try {
                child.stdin?.write('abort\n');
                child.stdin?.end();
              } catch {
                // ignore
              }
              finishErr(cbErr instanceof Error ? cbErr : new Error(String(cbErr)));
            },
          );
          return;
        }
        finalizeCommit();
      }
    });

    const verifyCmd = input.verifySourceRef
      ? `verify ${input.verifySourceRef.ref} ${input.verifySourceRef.expectedOid}\n`
      : '';
    child.stdin?.write(`start\n${verifyCmd}update ${input.ref} ${input.newOid} ${oldArg}\nprepare\n`);
  });
}

/**
 * Synchronous non-dereferencing Git ref CAS update (`git update-ref --no-deref --stdin`).
 * Verifies the ref is NOT a symbolic ref first and runs an atomic start/update/prepare/commit transaction.
 * Expects caller to hold Layer 2 `withRepoWritebackLock(repoPath)`.
 */
export function executeGitUpdateRefCasLocked(
  repoPath: string,
  input: {
    ref: string;
    newOid: string;
    expectedOldOid: string | null;
  },
): void {
  const absRepo = resolve(repoPath);
  if (!input.ref.startsWith('refs/heads/')) {
    throw new Error(`INVALID_DELIVERY_REF: 仅允许更新 refs/heads/* 引用，收到 '${input.ref}'。`);
  }
  if (!COMMIT_OID_RE.test(input.newOid)) {
    throw new Error(`INVALID_NEW_OID: 非法目标 OID '${input.newOid}'。`);
  }
  const oldArg =
    input.expectedOldOid === null
      ? '0000000000000000000000000000000000000000'
      : input.expectedOldOid;
  if (!COMMIT_OID_RE.test(oldArg)) {
    throw new Error(`INVALID_OLD_OID: 非法期望旧 OID '${oldArg}'。`);
  }
  try {
    const symTarget = execFileSync(
      'git',
      [...HARDENED_GIT_CONFIG_ARGS, 'symbolic-ref', '-q', input.ref],
      { cwd: absRepo, env: hardenedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    if (symTarget) {
      throw new Error(
        `DIRECT_REF_IS_SYMREF: 目标引用 '${input.ref}' 为符号引用 (-> ${symTarget})，拒绝更新。`,
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('DIRECT_REF_IS_SYMREF')) {
      throw err;
    }
    const execErr = err as { status?: number | null; code?: number | string };
    if (execErr.status !== 1 && execErr.code !== 1) {
      throw new Error(
        `GIT_REF_READ_FAILED: 更新前检查 '${input.ref}' 符号引用失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  execFileSync('git', [...HARDENED_GIT_CONFIG_ARGS, 'update-ref', '--no-deref', '--stdin'], {
    cwd: absRepo,
    env: hardenedGitEnv(),
    input: `start\nupdate ${input.ref} ${input.newOid} ${oldArg}\nprepare\ncommit\n`,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/**
 * Shared commit-by-commit `writeScope` & linear ancestry verifier for BOTH local parallel writable nodes
 * AND remote writeback commits (strict ancestor, single-parent linear chain, NUL-delimited `-z` diff-tree! Closes B-MF-20!).
 */
export function verifyCommitChainAndWriteScope(
  repoPath: string,
  input: {
    baseCommit: string;
    headCommit: string;
    writeScope: string[];
    requireNonEmptyWriteScope?: boolean;
  },
): { ok: true; commitCount: number; changedFiles: string[] } | { ok: false; violations: string[]; reason: string } {
  const absRepo = resolve(repoPath);
  if (!COMMIT_OID_RE.test(input.baseCommit) || !COMMIT_OID_RE.test(input.headCommit)) {
    return {
      ok: false,
      violations: [],
      reason: 'WRITE_SCOPE_INVALID_OID: baseCommit 与 headCommit 必须为合法 40 位提交 OID。',
    };
  }
  if (input.writeScope.length === 0 && input.requireNonEmptyWriteScope !== false) {
    return { ok: false, violations: [], reason: 'WRITE_SCOPE_EMPTY: 并行可写节点必须声明非空 writeScope。' };
  }
  if (input.baseCommit === input.headCommit) {
    return { ok: true, commitCount: 0, changedFiles: [] };
  }
  // Verify strict ancestry (`baseCommit` must be ancestor of `headCommit` — prevents HEAD rewind!)
  try {
    execFileSync(
      'git',
      [...HARDENED_GIT_CONFIG_ARGS, 'merge-base', '--is-ancestor', input.baseCommit, input.headCommit],
      { cwd: absRepo, env: hardenedGitEnv(), stdio: ['ignore', 'ignore', 'pipe'] },
    );
  } catch {
    return {
      ok: false,
      violations: [],
      reason: `WRITE_SCOPE_ANCESTRY_INVALID: headCommit (${input.headCommit.slice(0, 8)}) 并非基于冻结基线 (${input.baseCommit.slice(0, 8)}) 线性演进。`,
    };
  }
  const revListOut = execFileSync(
    'git',
    [...HARDENED_GIT_CONFIG_ARGS, 'rev-list', '--reverse', '--parents', `${input.baseCommit}..${input.headCommit}`],
    { cwd: absRepo, env: hardenedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
  const commitLines = revListOut ? revListOut.split(/\r?\n/u).filter(Boolean) : [];
  if (commitLines.length === 0) {
    return {
      ok: false,
      violations: [],
      reason: 'WRITE_SCOPE_EMPTY_CHAIN: 未检测到从基线出发的有效提交链。',
    };
  }
  const allChanged = new Set<string>();
  const violations: string[] = [];

  for (let idx = 0; idx < commitLines.length; idx += 1) {
    const parts = commitLines[idx]!.trim().split(/\s+/u);
    const sha = parts[0]!;
    const parents = parts.slice(1);
    if (parents.length !== 1) {
      return {
        ok: false,
        violations: [`${sha.slice(0, 8)}:merge-or-root`],
        reason: `WRITE_SCOPE_NONLINEAR_HISTORY: 检测到非法合并提交或根提交 (${sha.slice(0, 8)}, parents=${parents.length})。`,
      };
    }
    if (idx === 0 && parents[0] !== input.baseCommit) {
      return {
        ok: false,
        violations: [`${sha.slice(0, 8)}:parent-mismatch`],
        reason: `WRITE_SCOPE_BASE_MISMATCH: 首提交父节点 (${parents[0]!.slice(0, 8)}) 与冻结基线 (${input.baseCommit.slice(0, 8)}) 不一致。`,
      };
    }
    // NUL-delimited `--raw -z --no-renames` handles spaces, quotes, special chars, and both sides of moves/deletes!
    const rawZ = execFileSync(
      'git',
      [
        ...HARDENED_GIT_CONFIG_ARGS,
        'diff-tree',
        '--root',
        '-r',
        '--raw',
        '-z',
        '--no-abbrev',
        '--no-renames',
        sha,
      ],
      { cwd: absRepo, env: hardenedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const tokens = rawZ.split('\0');
    const files: string[] = [];
    // First token is `<sha>` (commit header), followed by pairs: `<meta>\0<path>\0`
    for (let ti = 1; ti < tokens.length; ti += 2) {
      const meta = tokens[ti];
      const pathToken = tokens[ti + 1];
      if (!meta || !pathToken) continue;
      files.push(pathToken);
      allChanged.add(pathToken);
    }
    const check = checkWriteScopeCompliance(files, input.writeScope);
    if (!check.ok) {
      for (const v of check.violations) {
        violations.push(`${sha.slice(0, 8)}:${v}`);
      }
    }
  }

  if (violations.length > 0) {
    return {
      ok: false,
      violations,
      reason: `WRITE_SCOPE_VIOLATION: 检测到越界修改文件 (${violations.slice(0, 5).join(', ')})。`,
    };
  }
  return { ok: true, commitCount: commitLines.length, changedFiles: [...allChanged].sort() };
}
