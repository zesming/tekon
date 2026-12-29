import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { ensurePrivateDir, ensurePrivateFileMode, resolveHubDir } from '../hub/hub-db.js';

export const MAX_WORKER_ARTIFACT_BYTES = 20 * 1024 * 1024; // 20 MiB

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

/**
 * P1-16: Verifies that `targetPath` and its ancestor directories do NOT traverse symbolic links
 * (including dangling symlinks — uses `lstatSync` directly, NEVER `existsSync`!),
 * without false-positiving on macOS OS-level `/var -> /private/var`, `/tmp -> /private/tmp`, `/etc -> /private/etc`.
 */
function assertNoSymlinkAncestors(targetPath: string, stopAtDir?: string): void {
  const OS_MOUNT_SYMLINKS = new Set(['/var', '/tmp', '/etc']);
  let cur = resolve(targetPath);
  const stop = stopAtDir ? resolve(stopAtDir) : null;
  const visited = new Set<string>();
  while (!visited.has(cur)) {
    visited.add(cur);
    if (!OS_MOUNT_SYMLINKS.has(cur) && isSymlinkEntry(cur)) {
      throw new Error(`GIT_BUNDLE_SYMLINK_ANCESTOR: 拒绝包含符号链接的路径 '${cur}'。`);
    }
    if (stop && cur === stop) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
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
  const maxBytes = Math.min(MAX_WORKER_ARTIFACT_BYTES, input.maxBytes ?? MAX_WORKER_ARTIFACT_BYTES);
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
      timeout: 30_000,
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
  const maxBytes = Math.min(MAX_WORKER_ARTIFACT_BYTES, input.maxBytes ?? MAX_WORKER_ARTIFACT_BYTES);
  if (st.size > maxBytes) {
    throw new Error('GIT_BUNDLE_TOO_LARGE: Git Bundle 超过 20MB 上限。');
  }
  const bundleBytes = readFileSync(input.bundlePath);
  if (bundleBytes.length > maxBytes) {
    throw new Error('GIT_BUNDLE_TOO_LARGE: Git Bundle 超过 20MB 上限。');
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
