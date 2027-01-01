import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { arch as osArch, hostname as osHostname, platform as osPlatform, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import type { ArtifactDescriptor } from '../artifact/transport.js';
import { ensurePrivateDir, ensurePrivateFileMode, resolveTekonHome } from '../hub/hub-db.js';
import {
  probeAcpAgentSync,
  resolveDefaultAcpAgentSpec,
} from '../runtime/acp-adapter.js';
import { extractTokenUsageFromError } from '../runtime/agent-adapter.js';
import { probeProvider, type ProbedProvider } from '../runtime/provider-probe.js';
import { createProviderAdapterResolver } from '../runtime/provider-resolver.js';
import { redactSecrets } from '../security/secrets.js';
import { createSharedStreamingLineRedactor } from '../security/stream-line-redactor.js';
import { commandPolicySchema } from '../types/config.js';
import {
  assertSafeContainerWorkspace,
  assertSafeOciImage,
  executeInHardenedContainer,
  parseContainerProbeOutput,
  resolveContainerRuntimeProbeOrThrow,
  type ContainerExecutionRunner,
} from './container-sandbox.js';
import {
  assertStrictPrivateFile,
  verifyWorkerJobEnvelope,
  type WorkerJobEnvelope,
} from './worker-envelope.js';
import {
  assertNoUntrustedSymlinkAncestors,
  createIncrementalGitBundle,
  verifyAndExtractGitBundle,
  verifyAndExtractGitBundleIsolated,
  type GitDirIntegritySnapshot,
} from './git-bundle-sync.js';
import {
  assertJobAllowedByWorkerPolicy,
  loadWorkerLocalPolicy,
  summarizeWorkerPolicy,
  type PersistedEnrollmentConstraints,
  type WorkerLocalPolicy,
} from './worker-policy.js';
import type { WorkerCapabilities, WorkerExecutorAuthState } from './worker-registry.js';

export const WORKER_PROTOCOL_FEATURES = [
  'writeback_v1',
  'progress_v1',
  'wip_v1',
  'execution_token_v1',
] as const;
export const DEFAULT_FAILURE_RETENTION_TTL_MS = 24 * 60 * 60 * 1000;
const WIP_UPLOAD_TIMEOUT_MS = 15_000;

export interface SavedWorkerCredentials {
  workerId: string;
  name: string;
  /** Trusted Hub origin pinned at enrollment (P1-14: never silently redirect credentials to another host!). */
  hubUrl: string;
  token: string;
  hubSigningPublicKeyPem: string;
  hubSigningKeyFingerprint: string;
  /** Enrollment-time safety constraints persisted so restarts cannot weaken them (P1-07). */
  enforcedConstraints?: PersistedEnrollmentConstraints;
  enrolledAt: string;
}

export interface WorkerJobExecutionInput {
  jobId: string;
  projectId: string;
  runId: string;
  nodeId: string;
  requestId: string | null;
  jobKind: 'node_exec' | 'handoff_claim';
  driver: string | null;
  leaseId: string;
  attempt: number;
  requiresWrite: boolean;
  requiresCapabilities: string[];
  payload: Record<string, unknown>;
  envelope: WorkerJobEnvelope;
  /** P1-04: Aborted immediately on lease loss, worker revocation, or daemon shutdown! */
  signal: AbortSignal;
  /** Optional streaming progress line callback wired by TekonWorkerDaemon. */
  onProgressLine?: (stream: 'stdout' | 'stderr', line: string) => void;
  /** Optional raw output activity signal (fired even on newline-free deltas) so active streams never trip no-progress timeout. */
  onOutputActivity?: () => void;
}

export interface WorkerJobUsageReport {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number | null;
  driver?: string;
  model?: string;
}

export interface WorkerJobWritebackOutput {
  mode: 'bundle' | 'no_changes';
  baseCommit: string;
  headCommit?: string;
  bundleBase64?: string;
  descriptor?: ArtifactDescriptor;
}

export interface WorkerJobExecutionOutput {
  summary: string;
  documentContent?: string;
  evidenceFiles?: Array<{
    title: string;
    filename: string;
    mimeType: string;
    base64: string;
  }>;
  usage?: WorkerJobUsageReport;
  writeback?: WorkerJobWritebackOutput;
  onPostExecFailure?: (reason: string) => Promise<void>;
  cleanupWorkDir?: () => void;
  extra?: Record<string, unknown>;
}

export interface WorkerWipUploadPayload {
  filename: string;
  base64: string;
  baseCommit: string;
  headCommit: string;
}

export function resolveWorkerWorkRoot(userHome?: string): string {
  return join(resolveTekonHome(userHome), 'worker', 'work');
}

export function resolveWorkerFailedRoot(userHome?: string): string {
  return join(resolveTekonHome(userHome), 'worker', 'failed');
}

/**
 * Cleans BOTH expired `~/.tekon/worker/failed/*` directories AND orphaned
 * `~/.tekon/worker/work/*` directories left behind by crashed Worker processes (rejecting symlinks).
 */
const SAFE_JOB_ID_FOR_DIR_RE = /^[a-zA-Z0-9_-]{1,80}$/u;
const MANAGED_FAILED_DIR_RE = /^[a-zA-Z0-9_-]+-a[1-9]\d*(?:-[0-9a-f]{6})?$/u;
const MANAGED_WORK_DIR_RE = /^tekon-wexec-[a-zA-Z0-9_-]+-a[1-9]\d*-[0-9a-f]{8}$/u;
const HEX6_SUFFIX_RE = /^-[0-9a-f]{6}$/u;
const HEX8_SUFFIX_RE = /^-[0-9a-f]{8}$/u;

/**
 * Shared production CommandGateway policy builder for Worker Provider execution:
 * grants explicit least-privilege allowlist ONLY for the selected Provider binary,
 * keeping `cwdScope`, `deny`, `requiresHumanApproval`, and `network: 'disabled'` strictly enforced.
 */
export function buildWorkerProviderCommandPolicy(driver: string, workspacePath: string) {
  const providerToolAllowMap: Record<string, string[]> = {
    codex: ['codex'],
    'claude-code': ['claude'],
    agy: ['agy'],
    'dsh-headless': ['dsh'],
  };
  const allowedTools = (providerToolAllowMap[driver] ?? []).map((tool) => ({
    tool,
    args: [] as string[],
  }));
  return commandPolicySchema.parse({
    allow: allowedTools,
    deny: [],
    requiresHumanApproval: [],
    cwdScope: [workspacePath],
    network: 'disabled',
  });
}

/**
 * Stateful streaming line redactor supporting BOTH:
 * - `push(chunk)`: raw streaming chunks that may split lines/PEM headers across chunk boundaries
 * - `pushLine(line)`: complete lines (already split by `\n`, e.g. from CommandGateway / container-sandbox)
 *   that emit immediately while preserving cross-line multi-line PEM block redaction state!
 */
export function createStreamingLineRedactor(
  onRedactedLine: (safeLine: string) => void,
): { push: (chunk: string) => void; pushLine: (completeLine: string) => void; flush: () => void } {
  return createSharedStreamingLineRedactor(onRedactedLine, { maxEmittedLineChars: 400 });
}

function assertNoSymlinkAncestors(targetPath: string): void {
  assertNoUntrustedSymlinkAncestors(targetPath, {
    formatError: (cur) => `WORKER_UNSAFE_SYMLINK_ANCESTOR: 路径包含符号链接祖先 '${cur}'。`,
  });
}

function isPidAlive(pid: number): boolean {
  // R4-11: Reject out-of-range PIDs (e.g. 2^32) as unsafe/alive; ONLY explicit ESRCH proves dead!
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

function verifyOwnedWorkDir(
  workDir: string,
  expectedPid: number,
  expectedJobId: string,
  expectedAttempt: number,
  expectedIdentity?: { dev: number; ino: number },
): boolean {
  try {
    const st = lstatSync(workDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (expectedIdentity && (st.dev !== expectedIdentity.dev || st.ino !== expectedIdentity.ino)) {
      return false;
    }
    const ownerPath = join(workDir, '.tekon-owner.json');
    const ost = lstatSync(ownerPath);
    if (ost.isSymbolicLink() || !ost.isFile()) return false;
    const meta = JSON.parse(readFileSync(ownerPath, 'utf8')) as {
      pid?: unknown;
      jobId?: unknown;
      attempt?: unknown;
    };
    return (
      meta.pid === expectedPid &&
      meta.jobId === expectedJobId &&
      meta.attempt === expectedAttempt
    );
  } catch {
    return false;
  }
}

/** Typed error thrown exclusively by local Worker job executors (distinct from Hub transport errors). */
export class WorkerExecutorError extends Error {
  readonly fromExecutor = true;
  readonly diagnosticCode?: string;
  readonly usage?: WorkerJobUsageReport;
  constructor(message: string, diagnosticCode?: string, usage?: WorkerJobUsageReport) {
    super(message);
    this.name = 'WorkerExecutorError';
    this.diagnosticCode = diagnosticCode;
    this.usage = usage;
  }
}

function assertExclusiveQuarantineRoot(quarantineRoot: string): boolean {
  try {
    if (!existsSync(quarantineRoot)) {
      mkdirSync(quarantineRoot, { mode: 0o700 });
    }
    const qst = lstatSync(quarantineRoot);
    if (qst.isSymbolicLink() || !qst.isDirectory()) return false;
    if (typeof process.getuid === 'function' && qst.uid !== process.getuid()) {
      return false;
    }
    if ((qst.mode & 0o077) !== 0) {
      try {
        chmodSync(quarantineRoot, 0o700);
      } catch {
        return false;
      }
      const qst2 = lstatSync(quarantineRoot);
      if ((qst2.mode & 0o077) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Atomic quarantine-rename-verify-delete:
 * 1. Verifies initial `(dev, ino)` on `dirPath`
 * 2. Creates a private per-operation `0700` parent directory inside an exclusively-owned quarantine root
 *    and atomically moves `dirPath` into `<opQuarantineParent>/target` (eliminating same-name swap race!)
 * 3. Re-verifies `(dev, ino)`, ownership/retention metadata, AND a final pre-unlink `(dev, ino)` check
 * 4. ONLY deletes the quarantined target if ALL checks hold; if swapped, preserves it!
 */
function safeRemoveVerifiedDir(
  dirPath: string,
  expectedIdentity: { dev: number; ino: number },
  reverifyMarkerOnDir?: (movedDirPath: string) => boolean,
): boolean {
  let opQuarantineParent: string | null = null;
  let quarantinePath: string | null = null;
  try {
    const stBefore = lstatSync(dirPath);
    if (stBefore.isSymbolicLink() || !stBefore.isDirectory()) return false;
    if (stBefore.dev !== expectedIdentity.dev || stBefore.ino !== expectedIdentity.ino) {
      return false;
    }
    const parent = dirname(dirPath);
    const quarantineRoot = join(parent, '.tekon-cleanup-quarantine');
    if (!assertExclusiveQuarantineRoot(quarantineRoot)) return false;
    opQuarantineParent = join(
      quarantineRoot,
      `q-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`,
    );
    mkdirSync(opQuarantineParent, { mode: 0o700 });
    quarantinePath = join(opQuarantineParent, 'target');
    renameSync(dirPath, quarantinePath);
    const stAfter = lstatSync(quarantinePath);
    if (
      stAfter.isSymbolicLink() ||
      !stAfter.isDirectory() ||
      stAfter.dev !== expectedIdentity.dev ||
      stAfter.ino !== expectedIdentity.ino
    ) {
      // Directory identity changed during rename window — restore if original slot is empty and abort deletion!
      try {
        if (!existsSync(dirPath)) renameSync(quarantinePath, dirPath);
      } catch {
        // preserve quarantined dir safely
      }
      return false;
    }
    if (reverifyMarkerOnDir && !reverifyMarkerOnDir(quarantinePath)) {
      try {
        if (!existsSync(dirPath)) renameSync(quarantinePath, dirPath);
      } catch {
        // preserve quarantined dir safely
      }
      return false;
    }
    // Final `(dev, ino)` re-check immediately before recursive delete (guards against concurrent quarantine swap!)
    const stFinal = lstatSync(quarantinePath);
    if (
      stFinal.isSymbolicLink() ||
      !stFinal.isDirectory() ||
      stFinal.dev !== expectedIdentity.dev ||
      stFinal.ino !== expectedIdentity.ino
    ) {
      return false;
    }
    rmSync(quarantinePath, { recursive: true, force: true });
    try {
      rmdirSync(opQuarantineParent);
    } catch {
      // ignore if non-empty
    }
    return true;
  } catch {
    return false;
  }
}

const QUARANTINE_OP_DIR_RE = /^q-(\d+)-\d+-[0-9a-f]{8}$/u;

function sweepAbandonedQuarantineDirs(
  parentRoot: string,
  kind: 'failed' | 'work',
  nowMs: number,
  removedList: string[],
): void {
  const quarantineRoot = join(parentRoot, '.tekon-cleanup-quarantine');
  if (!existsSync(quarantineRoot)) return;
  if (!assertExclusiveQuarantineRoot(quarantineRoot)) return;
  for (const qEntry of readdirSync(quarantineRoot)) {
    const m = QUARANTINE_OP_DIR_RE.exec(qEntry);
    if (!m) continue;
    const ownerPid = Number(m[1]);
    if (isPidAlive(ownerPid)) continue;
    const qPath = join(quarantineRoot, qEntry);
    let qst: ReturnType<typeof lstatSync>;
    try {
      qst = lstatSync(qPath);
    } catch {
      continue;
    }
    if (qst.isSymbolicLink() || !qst.isDirectory()) continue;
    const nestedTarget = join(qPath, 'target');
    const candidateDir = existsSync(nestedTarget) ? nestedTarget : qPath;
    let cst: ReturnType<typeof lstatSync>;
    try {
      cst = lstatSync(candidateDir);
    } catch {
      continue;
    }
    if (cst.isSymbolicLink() || !cst.isDirectory()) continue;
    let owned = false;
    if (kind === 'failed') {
      try {
        const metaPath = join(candidateDir, 'retained.json');
        const mStat = lstatSync(metaPath);
        if (!mStat.isSymbolicLink() && mStat.isFile()) {
          const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
            jobId?: unknown;
            attempt?: unknown;
            expiresAt?: string;
          };
          const expMs = meta.expiresAt ? Date.parse(meta.expiresAt) : NaN;
          owned =
            typeof meta.jobId === 'string' &&
            SAFE_JOB_ID_FOR_DIR_RE.test(meta.jobId) &&
            typeof meta.attempt === 'number' &&
            Number.isInteger(meta.attempt) &&
            meta.attempt >= 1 &&
            Number.isFinite(expMs) &&
            expMs <= nowMs;
        }
      } catch {
        owned = false;
      }
    } else {
      try {
        const ownerPath = join(candidateDir, '.tekon-owner.json');
        const oStat = lstatSync(ownerPath);
        if (!oStat.isSymbolicLink() && oStat.isFile()) {
          const meta = JSON.parse(readFileSync(ownerPath, 'utf8')) as {
            pid?: unknown;
            jobId?: unknown;
            attempt?: unknown;
          };
          owned =
            typeof meta.pid === 'number' &&
            Number.isInteger(meta.pid) &&
            !isPidAlive(meta.pid) &&
            typeof meta.jobId === 'string' &&
            SAFE_JOB_ID_FOR_DIR_RE.test(meta.jobId) &&
            typeof meta.attempt === 'number' &&
            Number.isInteger(meta.attempt) &&
            meta.attempt >= 1;
        }
      } catch {
        owned = false;
      }
    }
    if (!owned) continue;
    try {
      const cstFinal = lstatSync(candidateDir);
      if (cstFinal.isSymbolicLink() || cstFinal.dev !== cst.dev || cstFinal.ino !== cst.ino) {
        continue;
      }
      rmSync(candidateDir, { recursive: true, force: true });
      if (candidateDir !== qPath) {
        try {
          rmdirSync(qPath);
        } catch {
          // ignore
        }
      }
      removedList.push(`quarantine:${qEntry}`);
    } catch {
      // keep for next sweep
    }
  }
}

export function cleanupWorkerLocalDirs(options: {
  userHome?: string;
  nowMs?: number;
  activeWorkDirs?: ReadonlySet<string>;
  orphanWorkGraceMs?: number;
} = {}): { removedFailed: string[]; removedOrphanWork: string[] } {
  const nowMs = options.nowMs ?? Date.now();
  const removedFailed: string[] = [];
  const removedOrphanWork: string[] = [];

  const failedRoot = resolveWorkerFailedRoot(options.userHome);
  if (existsSync(failedRoot)) {
    try {
      assertNoSymlinkAncestors(failedRoot);
      const rootStat = lstatSync(failedRoot);
      if (!rootStat.isSymbolicLink() && rootStat.isDirectory()) {
        for (const entry of readdirSync(failedRoot)) {
          if (!MANAGED_FAILED_DIR_RE.test(entry)) continue;
          const dirPath = join(failedRoot, entry);
          let st: ReturnType<typeof lstatSync>;
          try {
            st = lstatSync(dirPath);
          } catch {
            continue;
          }
          if (st.isSymbolicLink() || !st.isDirectory()) continue;
          const dirIdentity = { dev: st.dev, ino: st.ino };
          const verifyFailedMeta = (targetDir: string): boolean => {
            try {
              const metaPath = join(targetDir, 'retained.json');
              const mStat = lstatSync(metaPath);
              if (mStat.isSymbolicLink() || !mStat.isFile()) return false;
              const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
                jobId?: unknown;
                attempt?: unknown;
                expiresAt?: string;
              };
              const expMs = meta.expiresAt ? Date.parse(meta.expiresAt) : NaN;
              if (
                typeof meta.jobId !== 'string' ||
                !SAFE_JOB_ID_FOR_DIR_RE.test(meta.jobId) ||
                typeof meta.attempt !== 'number' ||
                !Number.isInteger(meta.attempt) ||
                meta.attempt < 1 ||
                !Number.isFinite(expMs) ||
                expMs > nowMs
              ) {
                return false;
              }
              const canonicalBase = `${meta.jobId}-a${meta.attempt}`;
              return (
                entry === canonicalBase ||
                (entry.startsWith(canonicalBase) &&
                  HEX6_SUFFIX_RE.test(entry.slice(canonicalBase.length)))
              );
            } catch {
              return false;
            }
          };
          if (verifyFailedMeta(dirPath) && safeRemoveVerifiedDir(dirPath, dirIdentity, verifyFailedMeta)) {
            removedFailed.push(entry);
          }
        }
        sweepAbandonedQuarantineDirs(failedRoot, 'failed', nowMs, removedFailed);
      }
    } catch {
      // Skip unsafe/symlinked root cleanly
    }
  }

  const workRoot = resolveWorkerWorkRoot(options.userHome);
  const graceMs = options.orphanWorkGraceMs ?? 60_000;
  void graceMs;
  if (existsSync(workRoot)) {
    try {
      assertNoSymlinkAncestors(workRoot);
      const rootStat = lstatSync(workRoot);
      if (!rootStat.isSymbolicLink() && rootStat.isDirectory()) {
        for (const entry of readdirSync(workRoot)) {
          if (!MANAGED_WORK_DIR_RE.test(entry)) continue;
          if (options.activeWorkDirs?.has(entry)) continue;
          const dirPath = join(workRoot, entry);
          let st: ReturnType<typeof lstatSync>;
          try {
            st = lstatSync(dirPath);
          } catch {
            continue;
          }
          if (st.isSymbolicLink() || !st.isDirectory()) continue;
          const dirIdentity = { dev: st.dev, ino: st.ino };
          const verifyDeadOrphanOwner = (targetDir: string): boolean => {
            try {
              const ownerPath = join(targetDir, '.tekon-owner.json');
              const oStat = lstatSync(ownerPath);
              if (oStat.isSymbolicLink() || !oStat.isFile()) return false;
              const ownerMeta = JSON.parse(readFileSync(ownerPath, 'utf8')) as {
                pid?: unknown;
                jobId?: unknown;
                attempt?: unknown;
              };
              if (
                typeof ownerMeta.pid !== 'number' ||
                !Number.isInteger(ownerMeta.pid) ||
                ownerMeta.pid <= 0 ||
                ownerMeta.pid > 0x7fffffff ||
                typeof ownerMeta.jobId !== 'string' ||
                !SAFE_JOB_ID_FOR_DIR_RE.test(ownerMeta.jobId) ||
                typeof ownerMeta.attempt !== 'number' ||
                !Number.isInteger(ownerMeta.attempt) ||
                ownerMeta.attempt < 1
              ) {
                return false;
              }
              const expectedPrefix = `tekon-wexec-${ownerMeta.jobId}-a${ownerMeta.attempt}`;
              if (
                !entry.startsWith(expectedPrefix) ||
                !HEX8_SUFFIX_RE.test(entry.slice(expectedPrefix.length))
              ) {
                return false;
              }
              return !isPidAlive(ownerMeta.pid);
            } catch {
              return false;
            }
          };
          if (
            verifyDeadOrphanOwner(dirPath) &&
            safeRemoveVerifiedDir(dirPath, dirIdentity, verifyDeadOrphanOwner)
          ) {
            removedOrphanWork.push(entry);
          }
        }
        sweepAbandonedQuarantineDirs(workRoot, 'work', nowMs, removedOrphanWork);
      }
    } catch {
      // Skip unsafe/symlinked root cleanly
    }
  }

  return { removedFailed, removedOrphanWork };
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * P1-14: Enforces HTTPS for all non-loopback Hub URLs and rejects embedded credentials.
 */
export function assertTrustedHubUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`WORKER_HUB_URL_INVALID: 非法的 Hub URL '${rawUrl}'。`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('WORKER_HUB_URL_INVALID: Hub URL 禁止包含内嵌认证凭据。');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('WORKER_HUB_URL_INVALID: Hub URL 必须为 http:// 或 https://。');
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:' && !LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `WORKER_HUB_TLS_REQUIRED: 连接非回环 Hub (${host}) 必须使用 https://，禁止明文 HTTP 传输 Worker 凭据。`,
    );
  }
  return parsed;
}

export function resolveWorkerCredentialsPath(userHome?: string): string {
  return join(resolveTekonHome(userHome), 'worker-credentials.json');
}

export function saveWorkerCredentials(
  creds: SavedWorkerCredentials,
  userHome?: string,
): string {
  const dir = resolveTekonHome(userHome);
  // Reject symlinked Tekon home directory before creating/writing
  try {
    if (lstatSync(dir).isSymbolicLink()) {
      throw new Error(`WORKER_CREDENTIALS_SYMLINK: 拒绝符号链接配置目录 '${dir}'。`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  ensurePrivateDir(dir);
  const path = resolveWorkerCredentialsPath(userHome);

  // P1-15: Detect existing OR dangling symlinks via `lstatSync` (NEVER `existsSync`!)
  const assertNotSymlinkTarget = () => {
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink()) {
        throw new Error(`WORKER_CREDENTIALS_SYMLINK: 拒绝覆盖符号链接凭据文件 '${path}'。`);
      }
      if (!st.isFile()) {
        throw new Error(`WORKER_CREDENTIALS_INVALID: 目标路径 '${path}' 不是普通文件。`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  };

  assertNotSymlinkTarget();

  const tmpPath = join(
    dir,
    `.worker-credentials.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`,
  );
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const fd = openSync(tmpPath, flags, 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(creds, null, 2)}\n`, 'utf8');
  } catch (err) {
    closeSync(fd);
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
  closeSync(fd);

  try {
    // Re-check target immediately before atomic POSIX rename (never reopen target with writeFileSync!)
    assertNotSymlinkTarget();
    renameSync(tmpPath, path);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
  assertStrictPrivateFile(path, 'Worker 凭据文件');
  return path;
}

/**
 * P1-15: Strictly validates symlink absence (including dangling symlinks) & `0o600` permissions before reading credentials.
 */
export function loadWorkerCredentials(userHome?: string): SavedWorkerCredentials | null {
  const path = resolveWorkerCredentialsPath(userHome);
  try {
    lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
  assertStrictPrivateFile(path, 'Worker 凭据文件');
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<SavedWorkerCredentials>;
  if (!parsed.workerId || !parsed.hubUrl || !parsed.token || !parsed.hubSigningPublicKeyPem) {
    throw new Error('WORKER_CREDENTIALS_CORRUPTED: Worker 凭据文件缺少必需字段。');
  }
  assertTrustedHubUrl(parsed.hubUrl);
  return parsed as SavedWorkerCredentials;
}

const KNOWN_CAPABILITY_PROBES: ReadonlyArray<{ bin: string; capability: string; args: string[] }> = [
  { bin: 'git', capability: 'git', args: ['--version'] },
  { bin: 'node', capability: 'node', args: ['--version'] },
  { bin: 'xcrun', capability: 'xcrun', args: ['--version'] },
  { bin: 'adb', capability: 'adb', args: ['version'] },
  { bin: 'hdc', capability: 'hdc', args: ['-v'] },
  { bin: 'docker', capability: 'docker', args: ['--version'] },
  { bin: 'podman', capability: 'podman', args: ['--version'] },
  { bin: 'container', capability: 'container', args: ['system', 'status'] },
  { bin: 'gh', capability: 'gh', args: ['--version'] },
];

const KNOWN_EXECUTOR_PROBES: ReadonlyArray<{ bin: string; executor: string }> = [
  { bin: 'claude', executor: 'claude-code' },
  { bin: 'codex', executor: 'codex' },
  { bin: 'agy', executor: 'agy' },
];

const CONTAINER_SUPPORTED_EXECUTORS = new Set(['claude-code', 'codex', 'agy', 'mock']);

function commandAvailable(
  bin: string,
  args: string[],
  probeRunner?: (bin: string, args: string[]) => string,
): boolean {
  try {
    const out = probeRunner
      ? probeRunner(bin, args)
      : execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 1_500 });
    // MF-5: Share exact Apple `container` running-status parser between preflight and Worker probe!
    if (bin === 'container') {
      return parseContainerProbeOutput('container', String(out ?? '')).available;
    }
    return true;
  } catch {
    return false;
  }
}

export function probeLocalWorkerCapabilities(
  policy: WorkerLocalPolicy,
  options: {
    extraLabels?: string[];
    extraTools?: string[];
    skipSystemProbe?: boolean;
    userHome?: string;
    probeRunner?: (bin: string, args: string[]) => string;
  } = {},
): WorkerCapabilities {
  const tools: string[] = [];
  const executors: string[] = [];
  const isContainerMode = policy.sandboxMode === 'container';
  if (!options.skipSystemProbe) {
    for (const p of KNOWN_CAPABILITY_PROBES) {
      if (commandAvailable(p.bin, p.args, options.probeRunner)) {
        tools.push(p.capability);
      }
    }
    for (const e of KNOWN_EXECUTOR_PROBES) {
      if (
        policy.allowedExecutors.includes(e.executor) &&
        (!isContainerMode || CONTAINER_SUPPORTED_EXECUTORS.has(e.executor)) &&
        commandAvailable(e.bin, ['--version'], options.probeRunner)
      ) {
        executors.push(e.executor);
      }
    }
    // MF-6: NEVER advertise 'acp' in container mode (where container executor rejects 'acp'),
    // and perform a bounded ACP v1 `initialize` handshake via `probeAcpAgentSync` (which verifies
    // regular executable file + genuine ACP v1 protocol response so non-executable/non-ACP files fail!)
    if (!isContainerMode && policy.allowedExecutors.includes('acp')) {
      const acpSpec = resolveDefaultAcpAgentSpec(options.userHome);
      const acpProbe = probeAcpAgentSync(acpSpec.command, acpSpec.args, {
        timeoutMs: 2_500,
        env: process.env,
      });
      if (acpProbe.available) {
        executors.push('acp');
      }
    }
  }
  if (policy.allowedExecutors.includes('mock')) {
    executors.push('mock');
  }
  for (const t of options.extraTools ?? []) {
    if (!tools.includes(t)) tools.push(t);
  }
  const filteredTools = policy.allowedTools.includes('*')
    ? tools
    : tools.filter((t) => policy.allowedTools.includes(t));

  const platform = osPlatform();
  const hasGui =
    platform === 'darwin' ||
    platform === 'win32' ||
    Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

  const labels = [...new Set([...policy.labels, ...(options.extraLabels ?? []), platform, osArch()])];
  const capabilities = [...new Set([...filteredTools, ...(hasGui ? ['gui'] : [])])];
  const uniqueExecutors = [...new Set(executors)];
  const executorAuth: Record<string, WorkerExecutorAuthState> = {};
  for (const ex of uniqueExecutors) {
    executorAuth[ex] = ex === 'mock' ? 'authenticated' : 'unknown';
  }

  return {
    executors: uniqueExecutors,
    models: {},
    tools: filteredTools,
    capabilities,
    hasGui,
    computerUse: hasGui && filteredTools.includes('xcrun'),
    labels,
    executorAuth,
    protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
  };
}

/**
 * Async capability & executor auth probe.
 * - `claude-code`: strong auth status via `probeProvider`
 * - `codex` / `agy`: explicit API key -> `authenticated`, explicit `none` -> `unauthenticated`,
 *   weak file/dir existence (`stored-login`) -> `unknown`
 * - Preserves runtime-confirmed `unauthenticated` locks so 5-min refresh with weak evidence
 *   never re-admits a broken executor into the routing pool!
 */
export async function probeLocalWorkerCapabilitiesAsync(
  policy: WorkerLocalPolicy,
  options: {
    extraLabels?: string[];
    extraTools?: string[];
    skipSystemProbe?: boolean;
    userHome?: string;
    probeRunner?: (bin: string, args: string[]) => string;
    runtimeUnauthenticated?: ReadonlySet<string>;
    probeProviderFn?: typeof probeProvider;
  } = {},
): Promise<WorkerCapabilities> {
  const base = probeLocalWorkerCapabilities(policy, options);
  const authMap: Record<string, WorkerExecutorAuthState> = { ...(base.executorAuth ?? {}) };
  const doProbe = options.probeProviderFn ?? probeProvider;

  if (!options.skipSystemProbe) {
    for (const ex of base.executors) {
      if (ex === 'mock') {
        authMap[ex] = 'authenticated';
        continue;
      }
      if (ex === 'acp') {
        authMap[ex] = options.runtimeUnauthenticated?.has(ex) ? 'unauthenticated' : 'unknown';
        continue;
      }
      if (ex === 'claude-code' || ex === 'codex' || ex === 'agy') {
        try {
          const p = await doProbe(ex as ProbedProvider, { timeoutMs: 4_000 });
          let mapped: WorkerExecutorAuthState;
          if (p.auth === 'none') {
            mapped = 'unauthenticated';
          } else if (
            p.auth === 'api-key' ||
            p.auth === 'auth-token' ||
            p.auth === 'oauth-token' ||
            p.auth === 'subscription'
          ) {
            mapped = 'authenticated';
          } else {
            // Weak evidence (`stored-login` file presence or `unknown`) maps to `unknown`
            mapped = 'unknown';
          }
          // Never let weak `unknown` override a runtime-confirmed `unauthenticated` failure!
          if (options.runtimeUnauthenticated?.has(ex) && mapped !== 'authenticated') {
            authMap[ex] = 'unauthenticated';
          } else {
            authMap[ex] = mapped;
          }
        } catch {
          authMap[ex] = options.runtimeUnauthenticated?.has(ex) ? 'unauthenticated' : 'unknown';
        }
      }
    }
  } else {
    for (const ex of base.executors) {
      if (options.runtimeUnauthenticated?.has(ex)) {
        authMap[ex] = 'unauthenticated';
      }
    }
  }

  return {
    ...base,
    executorAuth: authMap,
    protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
  };
}

export interface EnrollWorkerClientOptions {
  hubUrl: string;
  code: string;
  name?: string;
  userHome?: string;
  policy?: WorkerLocalPolicy;
  capabilities?: WorkerCapabilities;
  fetchFn?: typeof fetch;
}

/**
 * Performs outbound one-time enrollment of this machine against a trusted Tekon Hub.
 */
export async function enrollWorkerWithHub(
  options: EnrollWorkerClientOptions,
): Promise<SavedWorkerCredentials> {
  const trustedUrl = assertTrustedHubUrl(options.hubUrl);
  const baseUrl = trustedUrl.origin;
  const doFetch = options.fetchFn ?? fetch;
  const policy = options.policy ?? loadWorkerLocalPolicy({ userHome: options.userHome });
  const capabilities =
    options.capabilities ?? probeLocalWorkerCapabilities(policy, { userHome: options.userHome });

  const resp = await doFetch(`${baseUrl}/api/worker/enroll`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: options.code.trim(),
      name: options.name?.trim() || `${osHostname()}-${osPlatform()}`,
      os: osPlatform(),
      arch: osArch(),
      hostname: osHostname(),
      capabilities,
      policySummary: summarizeWorkerPolicy(policy),
      maxConcurrency: policy.maxConcurrency,
    }),
  });
  const body = (await resp.json()) as {
    error?: { message?: string };
    worker?: { id: string; name: string };
    token?: string;
    hubSigningPublicKeyPem?: string;
    hubSigningKeyFingerprint?: string;
  };
  if (!resp.ok || !body.worker || !body.token || !body.hubSigningPublicKeyPem) {
    throw new Error(body.error?.message || `Worker 注册失败 (HTTP ${resp.status})`);
  }

  const creds: SavedWorkerCredentials = {
    workerId: body.worker.id,
    name: body.worker.name,
    hubUrl: baseUrl,
    token: body.token,
    hubSigningPublicKeyPem: body.hubSigningPublicKeyPem,
    hubSigningKeyFingerprint: body.hubSigningKeyFingerprint ?? '',
    enforcedConstraints: {
      readOnly: policy.readOnly || policy.sandboxMode === 'read-only',
      maxConcurrency: policy.maxConcurrency,
    },
    enrolledAt: new Date().toISOString(),
  };
  saveWorkerCredentials(creds, options.userHome);
  return creds;
}

/**
 * P0-06 + P1-16: Real production Worker executor backed by Tekon's ProviderAdapterResolver.
 * - NEVER fabricates fake success!
 * - Extracts verified Git bundles into an isolated temp directory when provided
 * - Respects Worker local `readOnly` policy ceiling & AbortSignal cancellation
 * - Explicitly fails with `WORKER_EXECUTOR_UNSUPPORTED` when no real local driver is executable
 */
export function createProductionWorkerExecutor(options: {
  policy: WorkerLocalPolicy;
  workRoot?: string;
  userHome?: string;
  /** Optional Hub Git Bundle fetcher wired by TekonWorkerDaemon for cross-device code sync (P0-06). */
  fetchGitBundle?: (
    job: WorkerJobExecutionInput,
  ) => Promise<{ base64: string; sha256: string; headCommit: string } | null>;
  /** Optional bounded WIP uploader wired by TekonWorkerDaemon. */
  uploadWipBundle?: (
    job: WorkerJobExecutionInput,
    wip: WorkerWipUploadPayload,
  ) => Promise<void>;
  /** Optional active work directory tracker for orphan cleanup safety. */
  activeWorkDirs?: Set<string>;
  /** Injectable container execution runner (defaults to real hardened OCI runtime). */
  containerRunner?: ContainerExecutionRunner;
  /** Injectable container runtime probe runner (used by container-mode tests). */
  containerProbeRunner?: (bin: string, args: string[]) => string;
}): (input: WorkerJobExecutionInput) => Promise<WorkerJobExecutionOutput> {
  return async (job: WorkerJobExecutionInput): Promise<WorkerJobExecutionOutput> => {
    if (job.signal.aborted) {
      throw new Error('WORKER_JOB_ABORTED: 任务执行前已收到取消信号。');
    }
    const driver = job.driver;
    if (!driver) {
      throw new Error(
        `WORKER_EXECUTOR_UNSUPPORTED: 任务 ${job.jobId} (${job.jobKind}) 未声明可执行本地 driver，生产执行器拒绝空转虚报成功。`,
      );
    }
    if (!options.policy.allowedExecutors.includes(driver)) {
      throw new Error(`WORKER_POLICY_EXECUTOR_DENIED: 本地策略禁止执行器 '${driver}'。`);
    }
    const prompt = typeof job.payload.prompt === 'string' ? job.payload.prompt.trim() : '';
    if (!prompt) {
      throw new Error('WORKER_JOB_PROMPT_MISSING: 任务载荷缺少 prompt，拒绝空转执行。');
    }

    const workRoot = options.workRoot ?? resolveWorkerWorkRoot(options.userHome);
    assertNoSymlinkAncestors(workRoot);
    ensurePrivateDir(workRoot);
    let workDirName = '';
    let workDir = '';
    let workDirIdentity: { dev: number; ino: number } | undefined;
    for (let retry = 0; retry < 5; retry += 1) {
      const candidateName = `tekon-wexec-${job.jobId}-a${job.attempt}-${randomBytes(4).toString('hex')}`;
      const candidateDir = join(workRoot, candidateName);
      try {
        // Exclusive directory creation (no recursive!) prevents colliding with any pre-existing dir or symlink!
        mkdirSync(candidateDir, { mode: 0o700 });
        const createdSt = lstatSync(candidateDir);
        workDirName = candidateName;
        workDir = candidateDir;
        workDirIdentity = { dev: createdSt.dev, ino: createdSt.ino };
        break;
      } catch (mkErr) {
        if ((mkErr as NodeJS.ErrnoException)?.code === 'EEXIST' && retry < 4) continue;
        throw mkErr;
      }
    }
    try {
      chmodSync(workDir, 0o700);
      writeFileSync(
        join(workDir, '.tekon-owner.json'),
        JSON.stringify({
          pid: process.pid,
          jobId: job.jobId,
          attempt: job.attempt,
          createdAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
      options.activeWorkDirs?.add(workDirName);
    } catch (initErr) {
      options.activeWorkDirs?.delete(workDirName);
      try {
        if (
          workDirIdentity &&
          verifyOwnedWorkDir(workDir, process.pid, job.jobId, job.attempt, workDirIdentity)
        ) {
          safeRemoveVerifiedDir(workDir, workDirIdentity, (moved) =>
            verifyOwnedWorkDir(moved, process.pid, job.jobId, job.attempt),
          );
        } else if (workDirIdentity) {
          // Owner file not yet established: ONLY allow non-recursive rmdir of the exact empty dir we created!
          const st = lstatSync(workDir);
          if (
            !st.isSymbolicLink() &&
            st.isDirectory() &&
            st.dev === workDirIdentity.dev &&
            st.ino === workDirIdentity.ino
          ) {
            rmdirSync(workDir);
          }
        }
      } catch {
        // ignore
      }
      throw initErr;
    }

    const recentLogLines: string[] = [];
    const emitSafeLine = (stream: 'stdout' | 'stderr', safe: string) => {
      recentLogLines.push(`[${stream}] ${safe}`);
      if (recentLogLines.length > 200) recentLogLines.shift();
      job.onProgressLine?.(stream, safe);
    };
    const streamRedactors = {
      stdout: createStreamingLineRedactor((safe) => emitSafeLine('stdout', safe)),
      stderr: createStreamingLineRedactor((safe) => emitSafeLine('stderr', safe)),
    };
    // Complete-line callback (CommandGateway / container-sandbox already strip `\n`) emits immediately
    // while preserving cross-line PEM state so continuous short lines never falsely trigger no-progress timeout!
    const pushLogLine = (stream: 'stdout' | 'stderr', line: string) => {
      streamRedactors[stream].pushLine(line);
    };
    const flushRemainingLogs = () => {
      streamRedactors.stdout.flush();
      streamRedactors.stderr.flush();
    };

    const effectiveReadOnly =
      options.policy.readOnly || options.policy.sandboxMode === 'read-only' || !job.requiresWrite;
    const writebackRequired = job.payload.writebackRequired === true && !effectiveReadOnly;
    let workspacePath = join(workDir, 'workspace');
    let isolatedGitDir: string | null = null;
    let gitIntegritySnapshot: GitDirIntegritySnapshot | null = null;
    let sourceCommit: string | null =
      typeof job.payload.sourceCommit === 'string' && job.payload.sourceCommit.trim()
        ? job.payload.sourceCommit.trim()
        : null;

    const retainFailureAndUploadWip = async (reason: string) => {
      flushRemainingLogs();
      if (effectiveReadOnly || !isolatedGitDir || !sourceCommit) return;
      const failedRoot = resolveWorkerFailedRoot(options.userHome);
      assertNoSymlinkAncestors(failedRoot);
      ensurePrivateDir(failedRoot);
      const dirBaseName = `${job.jobId}-a${job.attempt}`;
      if (!MANAGED_FAILED_DIR_RE.test(dirBaseName)) return;
      // NEVER recursively delete any pre-existing directory during failure retention!
      // Exclusively allocate a fresh unique directory (`mkdirSync` without `recursive`) so a symlink
      // or replaced pre-existing directory is ALWAYS preserved untouched.
      let retainedDir = '';
      for (let retry = 0; retry < 6; retry += 1) {
        const candidateName =
          retry === 0 ? dirBaseName : `${dirBaseName}-${randomBytes(3).toString('hex')}`;
        const candidateDir = join(failedRoot, candidateName);
        try {
          mkdirSync(candidateDir, { mode: 0o700 });
          retainedDir = candidateDir;
          break;
        } catch (mkErr) {
          if ((mkErr as NodeJS.ErrnoException)?.code === 'EEXIST' && retry < 5) continue;
          throw mkErr;
        }
      }
      try {
        chmodSync(retainedDir, 0o700);
      } catch {
        // ignore
      }
      const expiresAt = new Date(Date.now() + DEFAULT_FAILURE_RETENTION_TTL_MS).toISOString();
      const safeLogs = redactSecrets(recentLogLines.join('\n')).content;
      const logsPath = join(retainedDir, 'logs.redacted.txt');
      writeFileSync(logsPath, safeLogs, { mode: 0o600 });
      ensurePrivateFileMode(logsPath);

      let wipSaved = false;
      let wipSkippedReason: string | undefined;
      let wipUpload: WorkerWipUploadPayload | null = null;
      try {
        const wipBundlePath = join(retainedDir, 'wip.bundle');
        const created = await createIncrementalGitBundle({
          gitDir: isolatedGitDir,
          workTreeDir: workspacePath,
          baseCommit: sourceCommit,
          outBundlePath: wipBundlePath,
          autoCommitWorktree: true,
          commitMessage: `tekon wip (${job.jobId} attempt ${job.attempt})`,
          integritySnapshot: gitIntegritySnapshot ?? undefined,
          scanSecretsBeforeCommit: true,
        });
        if (created.hasChanges) {
          wipSaved = true;
          wipUpload = {
            filename: `wip-${job.jobId}-a${job.attempt}.bundle`,
            base64: readFileSync(created.bundlePath).toString('base64'),
            baseCommit: created.baseCommit,
            headCommit: created.headCommit,
          };
        } else {
          wipSkippedReason = 'NO_CHANGES';
        }
      } catch (wipErr) {
        const msg = wipErr instanceof Error ? wipErr.message : String(wipErr);
        wipSkippedReason = msg.startsWith('WIP_SECRET_DETECTED')
          ? 'SECRET_DETECTED'
          : msg.startsWith('WORKER_GIT_CONFIG_TAMPERED')
            ? 'GIT_CONFIG_TAMPERED'
            : redactSecrets(msg).content.slice(0, 160);
      }

      const metaPath = join(retainedDir, 'retained.json');
      writeFileSync(
        metaPath,
        JSON.stringify(
          {
            jobId: job.jobId,
            attempt: job.attempt,
            sourceCommit,
            expiresAt,
            reason: redactSecrets(reason).content.slice(0, 300),
            wipSaved,
            ...(wipSkippedReason ? { wipSkippedReason } : {}),
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      ensurePrivateFileMode(metaPath);

      if (wipUpload && options.uploadWipBundle) {
        // Bounded 15s background upload: local 0o700 retention already succeeded, never block slot release!
        void options.uploadWipBundle(job, wipUpload).catch(() => undefined);
      }
    };

    try {
      // Ensure workspacePath inside unified cleanup try/catch so init failure cleans up workDir & activeWorkDirs!
      ensurePrivateDir(workspacePath);
      // Extract Hub Git Bundle with isolated external `gitdir`!
      if (job.payload.hasGitBundle === true) {
        if (!options.fetchGitBundle) {
          throw new Error('WORKER_BUNDLE_FETCH_UNAVAILABLE: 任务要求同步代码 Bundle，但执行器未配置 Bundle 拉取通道。');
        }
        const fetched = await options.fetchGitBundle(job);
        if (!fetched || !fetched.base64 || !fetched.sha256 || !fetched.headCommit) {
          throw new Error('WORKER_BUNDLE_MISSING: Hub 未返回有效的代码 Git Bundle，拒绝在空目录执行。');
        }
        const incomingPath = join(workDir, 'incoming.bundle');
        const bFlags =
          fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
        const bFd = openSync(incomingPath, bFlags, 0o600);
        try {
          writeFileSync(bFd, Buffer.from(fetched.base64, 'base64'));
        } finally {
          closeSync(bFd);
        }
        const expectedCommit = sourceCommit ?? fetched.headCommit;
        sourceCommit = expectedCommit;
        const gitDirPath = join(workDir, 'gitdir');
        const extracted = verifyAndExtractGitBundleIsolated({
          bundlePath: incomingPath,
          gitDir: gitDirPath,
          workTreeDir: workspacePath,
          expectedSha256: fetched.sha256,
          expectedHeadCommit: expectedCommit,
        });
        isolatedGitDir = extracted.gitDir;
        gitIntegritySnapshot = extracted.integritySnapshot;
        workspacePath = extracted.workTreeDir;
        try {
          unlinkSync(incomingPath);
        } catch {
          // ignore
        }
      } else if (typeof job.payload.bundlePath === 'string' && job.payload.bundlePath.trim()) {
        const extracted = verifyAndExtractGitBundle({
          bundlePath: job.payload.bundlePath.trim(),
          destDir: join(workDir, 'repo'),
          expectedSha256:
            typeof job.payload.bundleSha256 === 'string' ? job.payload.bundleSha256 : undefined,
          expectedHeadCommit:
            typeof job.payload.expectedCommitSha === 'string'
              ? job.payload.expectedCommitSha
              : undefined,
        });
        workspacePath = extracted.destDir;
        sourceCommit = sourceCommit ?? extracted.headCommit;
      }

      const buildWritebackIfRequired = async (): Promise<WorkerJobWritebackOutput | undefined> => {
        if (!writebackRequired || !sourceCommit) return undefined;
        const outBundle = join(workDir, 'writeback.bundle');
        const created = await createIncrementalGitBundle({
          gitDir: isolatedGitDir ?? undefined,
          workTreeDir: workspacePath,
          baseCommit: sourceCommit,
          outBundlePath: outBundle,
          autoCommitWorktree: true,
          commitMessage: `tekon node ${job.nodeId} (${job.jobId})`,
          integritySnapshot: gitIntegritySnapshot ?? undefined,
        });
        if (!created.hasChanges) {
          return {
            mode: 'no_changes',
            baseCommit: created.baseCommit,
          };
        }
        const rawBytes = readFileSync(created.bundlePath);
        return {
          mode: 'bundle',
          baseCommit: created.baseCommit,
          headCommit: created.headCommit,
          bundleBase64: rawBytes.toString('base64'),
          descriptor: created.descriptor,
        };
      };

      let cleaned = false;
      const cleanupWorkDir = () => {
        if (cleaned) return;
        cleaned = true;
        options.activeWorkDirs?.delete(workDirName);
        if (
          workDirIdentity &&
          safeRemoveVerifiedDir(workDir, workDirIdentity, (movedDir) =>
            verifyOwnedWorkDir(movedDir, process.pid, job.jobId, job.attempt, workDirIdentity),
          )
        ) {
          return;
        }
        console.error(
          `[worker] refused to delete unverified workDir ${workDirName} (ownership or inode identity mismatch)`,
        );
      };
      const onPostExecFailure = async (reason: string) => {
        if (cleaned) return;
        await retainFailureAndUploadWip(reason);
      };

      if (options.policy.sandboxMode === 'container') {
        const runtimeProbe = resolveContainerRuntimeProbeOrThrow(
          options.policy.containerRuntime ?? 'auto',
          options.containerProbeRunner,
        );
        const runtimeKind = runtimeProbe.kind;
        const safeWs = assertSafeContainerWorkspace(workspacePath, {
          homeDir: options.userHome ?? process.env.TEKON_USER_HOME,
        });
        if (!options.policy.containerImage) {
          throw new Error(
            'CONTAINER_IMAGE_REQUIRED: 已启用强容器沙箱（sandboxMode: container），但未配置 containerImage。',
          );
        }
        const safeImage = assertSafeOciImage(options.policy.containerImage);

        const containerCommand =
          driver === 'claude-code'
            ? ['claude', '-p']
            : driver === 'codex'
              ? ['codex', 'exec', '-']
              : driver === 'agy'
                ? ['agy', 'chat', '-']
                : driver === 'mock'
                  ? ['cat']
                  : null;
        if (!containerCommand) {
          throw new Error(
            `CONTAINER_DRIVER_UNSUPPORTED: 强容器沙箱暂不支持执行器 '${driver}'，拒绝降级至宿主机进程。`,
          );
        }

        const runner = options.containerRunner ?? executeInHardenedContainer;
        const containerRes = await runner(
          {
            runtime: runtimeKind,
            image: safeImage,
            hostWorkspaceDir: safeWs,
            command: containerCommand,
            readOnlyWorkspace: effectiveReadOnly,
            networkMode: options.policy.allowContainerNetwork ? 'restricted' : 'none',
            userNamespaceMode: runtimeProbe.userNamespaceMode,
          },
          {
            stdinText: prompt,
            signal: job.signal,
            timeoutMs: 30 * 60 * 1000,
            onOutputLine: pushLogLine,
            onOutputChunk: (stream, chunk) => streamRedactors[stream].push(chunk),
            onOutputActivity: () => job.onOutputActivity?.(),
          },
        );
        if (containerRes.cancelled || job.signal.aborted) {
          throw new Error('WORKER_JOB_ABORTED: 容器任务在执行期间被中断。');
        }
        if (containerRes.timedOut) {
          throw new Error('CONTAINER_EXEC_TIMEOUT: 容器强沙箱任务执行超时。');
        }
        if (containerRes.exitCode !== 0) {
          const safeStderr = redactSecrets(containerRes.stderr.trim()).content.slice(0, 400);
          throw new Error(
            `CONTAINER_EXEC_FAILED: 容器执行失败 (exit=${containerRes.exitCode}): ${safeStderr}`,
          );
        }
        const outText = containerRes.stdout.trim();
        if (!outText) {
          throw new Error(`CONTAINER_EXEC_EMPTY: 容器内执行器 ${driver} 未返回有效输出。`);
        }
        const writeback = await buildWritebackIfRequired();
        flushRemainingLogs();
        return {
          summary: outText.slice(0, 600),
          documentContent: outText,
          ...(writeback ? { writeback } : {}),
          extra: {
            sandboxMode: 'container',
            containerRuntime: runtimeKind,
            readOnlyWorkspace: effectiveReadOnly,
          },
          onPostExecFailure,
          cleanupWorkDir,
        };
      }

      const safePathSeg = (seg: string, label: string): string => {
        const trimmed = seg.trim();
        if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\]/u.test(trimmed)) {
          throw new Error(`WORKER_INVALID_PATH_SEGMENT: 非法的 ${label} 路径标识 '${seg}'。`);
        }
        return trimmed;
      };
      const workerStorageRoot = join(workDir, 'storage');
      const outputDir = join(
        workerStorageRoot,
        '.tekon',
        'runs',
        safePathSeg(job.runId, 'runId'),
        safePathSeg(job.nodeId, 'nodeId'),
      );
      ensurePrivateDir(workerStorageRoot);
      ensurePrivateDir(outputDir);
      const resolver = createProviderAdapterResolver({
        repoPath: workspacePath,
        defaultDriver: driver,
        userHome: options.userHome,
        artifactOutputRoots: [workerStorageRoot],
      });
      const resolved = resolver.resolve(driver);

      const roleId = typeof job.payload.roleId === 'string' ? job.payload.roleId : 'worker';
      const commandPolicy = buildWorkerProviderCommandPolicy(driver, workspacePath);
      const result = await resolved.adapter.runAgent({
        roleConfig: { role: roleId, name: roleId },
        prompt,
        worktreeLease: {
          id: `wlease_${job.jobId}`,
          runId: job.runId,
          nodeId: job.nodeId,
          role: roleId,
          repoPath: workspacePath,
          branchName: `worker-${job.jobId}`,
          worktreePath: workspacePath,
          baseHead: sourceCommit ?? 'HEAD',
          createdAt: new Date().toISOString(),
        },
        outputDir,
        commandPolicy,
        runContext: {
          runId: job.runId,
          nodeId: job.nodeId,
          projectId: job.projectId,
          repoPath: workspacePath,
          dataDir: workDir,
        },
        signal: job.signal,
        allowGeneralFallback: true,
        readOnlyWorkspace: effectiveReadOnly,
        onOutputLine: (ev) => pushLogLine(ev.stream, ev.line),
        onOutputActivity: () => job.onOutputActivity?.(),
        providerOverrides: {
          model: typeof job.payload.model === 'string' ? job.payload.model : undefined,
          effort: typeof job.payload.effort === 'string' ? job.payload.effort : undefined,
        },
      });

      const hasValidTokens =
        result.tokenUsage != null &&
        typeof result.tokenUsage.inputTokens === 'number' &&
        Number.isFinite(result.tokenUsage.inputTokens) &&
        result.tokenUsage.inputTokens >= 0 &&
        typeof result.tokenUsage.outputTokens === 'number' &&
        Number.isFinite(result.tokenUsage.outputTokens) &&
        result.tokenUsage.outputTokens >= 0;
      const hasValidCostUsd =
        result.tokenUsage != null &&
        typeof result.tokenUsage.costUsd === 'number' &&
        Number.isFinite(result.tokenUsage.costUsd) &&
        result.tokenUsage.costUsd >= 0;
      const hasKnownUsage = hasValidTokens || hasValidCostUsd;
      const usage: WorkerJobUsageReport | undefined = hasKnownUsage
        ? {
            ...(hasValidTokens
              ? {
                  inputTokens: result.tokenUsage!.inputTokens!,
                  outputTokens: result.tokenUsage!.outputTokens!,
                  ...(result.tokenUsage!.cachedInputTokens !== undefined
                    ? { cachedTokens: result.tokenUsage!.cachedInputTokens }
                    : {}),
                  ...(result.tokenUsage!.cacheWriteTokens !== undefined
                    ? { cacheWriteTokens: result.tokenUsage!.cacheWriteTokens }
                    : {}),
                }
              : {}),
            ...(hasValidCostUsd
              ? { costUsd: result.tokenUsage!.costUsd! }
              : hasValidTokens
                ? { costUsd: result.tokenUsage!.costUsd ?? null }
                : {}),
            driver,
            model: typeof job.payload.model === 'string' ? job.payload.model : undefined,
          }
        : undefined;

      if (job.signal.aborted) {
        throw new WorkerExecutorError('WORKER_JOB_ABORTED: 任务在执行期间被中断。', 'cancelled', usage);
      }
      if (result.exitCode !== 0) {
        const diagCode = result.diagnostic?.code ? `[${result.diagnostic.code}] ` : '';
        const rawErrMsg = `${diagCode}${result.diagnostic?.message || `执行器 ${driver} 退出码非零 (${result.exitCode})`}`;
        throw new WorkerExecutorError(
          redactSecrets(rawErrMsg).content,
          result.diagnostic?.code,
          usage,
        );
      }
      let text = result.assistantText?.trim() || '';
      try {
        if (!text && result.outputFiles?.length) {
          const firstOut = result.outputFiles[0];
          if (firstOut && existsSync(firstOut)) {
            text = readFileSync(firstOut, 'utf8').trim();
          }
        }
        if (!text) {
          const mockTranscript = join(outputDir, 'mock-agent-transcript.txt');
          if (existsSync(mockTranscript)) {
            text = readFileSync(mockTranscript, 'utf8').trim();
          }
        }
      } catch (readErr) {
        const readMsg = readErr instanceof Error ? readErr.message : String(readErr);
        throw new WorkerExecutorError(readMsg, 'output-read-failed', usage);
      }
      if (!text) {
        throw new WorkerExecutorError(`执行器 ${driver} 未返回任何有效输出。`, 'empty-output', usage);
      }
      flushRemainingLogs();
      let writeback: WorkerJobWritebackOutput | undefined;
      try {
        writeback = await buildWritebackIfRequired();
      } catch (wbErr) {
        // Preserve already-observed real usage across post-exec writeback failures (R4-17)!
        const wbMsg = wbErr instanceof Error ? wbErr.message : String(wbErr);
        throw new WorkerExecutorError(wbMsg, 'writeback-build-failed', usage);
      }
      return {
        summary: text.slice(0, 600),
        documentContent: text,
        ...(usage ? { usage } : {}),
        ...(writeback ? { writeback } : {}),
        onPostExecFailure,
        cleanupWorkDir,
      };
    } catch (err) {
      flushRemainingLogs();
      const reason = redactSecrets(err instanceof Error ? err.message : String(err)).content;
      try {
        await retainFailureAndUploadWip(reason);
      } catch (retErr) {
        // SF-R4-02: Directly emit redacted diagnostic reason (independent of progress buffer) without masking original error!
        const retMsg = redactSecrets(retErr instanceof Error ? retErr.message : String(retErr)).content.slice(0, 200);
        job.onProgressLine?.('stderr', `[retention-failed] ${retMsg}`);
        console.error(`[tekon-worker] retention-failed (${job.jobId}-a${job.attempt}): ${retMsg}`);
      } finally {
        options.activeWorkDirs?.delete(workDirName);
        if (workDirIdentity) {
          safeRemoveVerifiedDir(workDir, workDirIdentity, (movedDir) =>
            verifyOwnedWorkDir(movedDir, process.pid, job.jobId, job.attempt, workDirIdentity),
          );
        }
      }
      throw err;
    }
  };
}

export interface TekonWorkerDaemonOptions {
  credentials: SavedWorkerCredentials;
  policy?: WorkerLocalPolicy;
  capabilities?: WorkerCapabilities;
  /** Enable periodic capability & auth re-probing even when an initial snapshot is passed (e.g. CLI). */
  enablePeriodicCapabilityRefresh?: boolean;
  extraLabels?: string[];
  userHome?: string;
  heartbeatIntervalMs?: number;
  pollIntervalMs?: number;
  /** Job lease renewal interval while executing (defaults to 8_000ms). */
  leaseRenewIntervalMs?: number;
  /** Keep Node event loop alive while running (true for CLI daemon; false for unit tests). */
  keepAlive?: boolean;
  fetchFn?: typeof fetch;
  /** Explicit job executor (defaults to real `createProductionWorkerExecutor`, NEVER fake success!). */
  executeJob?: (input: WorkerJobExecutionInput) => Promise<WorkerJobExecutionOutput>;
  onLog?: (line: string) => void;
}

/**
 * Cross-OS Outbound `tekon worker` Daemon (macOS / Linux / Windows):
 * - Opens ZERO inbound ports (strictly outbound HTTP/HTTPS polling + heartbeats)
 * - Pins credentials strictly to enrolled Hub origin (`redirect: 'error'`, non-loopback HTTPS required)
 * - Verifies Ed25519 signature + payload SHA-256 and uses ONLY verified envelope + parsed payloadJson (P0-01)
 * - Exclusive `POST /api/worker/job/start` CAS + local lease deduplication (P0-02)
 * - Per-job periodic lease renewal + AbortSignal cancellation on lease loss/stop (P1-04)
 * - Atomic pre-poll concurrency slot reservation supporting true multi-concurrency (P1-06)
 * - Evidence uploaded once via `/api/worker/job/artifact` and referenced by `artifactIds` on complete (P1-11)
 */
export class TekonWorkerDaemon {
  private readonly creds: SavedWorkerCredentials;
  private readonly hubBaseUrl: string;
  private readonly policy: WorkerLocalPolicy;
  private readonly userHome?: string;
  private capabilities: WorkerCapabilities;
  private readonly periodicCapabilityRefreshEnabled: boolean;
  private readonly extraLabels: string[];
  private readonly runtimeUnauthenticated = new Set<string>();
  private readonly activeWorkDirs = new Set<string>();
  private readonly heartbeatIntervalMs: number;
  private readonly pollIntervalMs: number;
  private readonly leaseRenewIntervalMs: number;
  private readonly progressIntervalMs: number;
  private readonly keepAlive: boolean;
  private readonly doFetch: typeof fetch;
  private readonly executeJobFn: (input: WorkerJobExecutionInput) => Promise<WorkerJobExecutionOutput>;
  private readonly onLog: (line: string) => void;

  private running = false;
  private stopped = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private capabilityRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private reservedSlots = 0;
  private inFlight = new Set<Promise<void>>();
  private inFlightPolls = new Set<Promise<void>>();
  private activePollAbortControllers = new Set<AbortController>();
  private activeAbortControllers = new Set<AbortController>();
  private consumedLeases = new Set<string>();
  private readonly hasCustomExecutor: boolean;

  constructor(options: TekonWorkerDaemonOptions) {
    this.creds = options.credentials;
    this.userHome = options.userHome;
    this.hubBaseUrl = assertTrustedHubUrl(options.credentials.hubUrl).origin;
    const basePolicy = options.policy ?? loadWorkerLocalPolicy({
      userHome: options.userHome,
      enforcedConstraints: options.credentials.enforcedConstraints,
    });
    // P1-07: Always intersect with enrollment-time persisted constraints!
    const ec = options.credentials.enforcedConstraints;
    this.policy = ec
      ? {
          ...basePolicy,
          readOnly: basePolicy.readOnly || ec.readOnly,
          sandboxMode:
            basePolicy.sandboxMode === 'container'
              ? 'container'
              : basePolicy.readOnly || ec.readOnly
                ? 'read-only'
                : basePolicy.sandboxMode,
          maxConcurrency: Math.min(basePolicy.maxConcurrency, ec.maxConcurrency),
        }
      : basePolicy;
    this.periodicCapabilityRefreshEnabled =
      options.enablePeriodicCapabilityRefresh ?? !Boolean(options.capabilities);
    this.extraLabels = options.extraLabels ?? [];
    this.capabilities =
      options.capabilities ??
      probeLocalWorkerCapabilities(this.policy, {
        extraLabels: this.extraLabels,
        userHome: options.userHome,
      });
    this.heartbeatIntervalMs = Math.max(1_000, options.heartbeatIntervalMs ?? 10_000);
    this.pollIntervalMs = Math.max(100, options.pollIntervalMs ?? 1_500);
    this.leaseRenewIntervalMs = Math.max(200, options.leaseRenewIntervalMs ?? 8_000);
    this.progressIntervalMs = Math.min(5_000, Math.max(250, Math.floor(this.leaseRenewIntervalMs / 2)));
    this.keepAlive = options.keepAlive ?? false;
    this.doFetch = options.fetchFn ?? fetch;
    this.onLog = options.onLog ?? (() => undefined);
    this.hasCustomExecutor = typeof options.executeJob === 'function';
    this.executeJobFn =
      options.executeJob ??
      createProductionWorkerExecutor({
        policy: this.policy,
        userHome: options.userHome,
        activeWorkDirs: this.activeWorkDirs,
        fetchGitBundle: (job) => this.fetchJobGitBundle(job),
        uploadWipBundle: (job, wip) => this.uploadJobWipBundle(job, wip),
      });
  }

  private async uploadJobWipBundle(
    job: WorkerJobExecutionInput,
    wip: WorkerWipUploadPayload,
  ): Promise<void> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), WIP_UPLOAD_TIMEOUT_MS);
    if (!this.keepAlive && typeof timer.unref === 'function') timer.unref();
    try {
      await this.doFetch(`${this.hubBaseUrl}/api/worker/job/wip`, {
        method: 'POST',
        redirect: 'error',
        headers: this.headers(),
        signal: ac.signal,
        body: JSON.stringify({
          jobId: job.jobId,
          workerId: this.creds.workerId,
          leaseId: job.leaseId,
          filename: wip.filename,
          base64: wip.base64,
          baseCommit: wip.baseCommit,
          headCommit: wip.headCommit,
        }),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private pendingStopAckDir(): string {
    return join(resolveTekonHome(this.userHome), 'worker', 'pending-stop-acks');
  }

  private persistPendingStopAck(record: {
    hubBaseUrl?: string;
    workerId?: string;
    jobId: string;
    attempt: number;
    leaseId: string;
    stopGeneration: number | null;
    executionToken?: string;
    physicalExitVerified: boolean;
    usage?: WorkerJobUsageReport;
    usageUnverifiable?: boolean;
    permanentError?: string;
  }): void {
    const dir = this.pendingStopAckDir();
    ensurePrivateDir(dir);
    const safeName = `${record.jobId.replace(/[^a-zA-Z0-9._-]/gu, '_')}-a${record.attempt}.json`;
    const target = join(dir, safeName);
    const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const payload = {
      ...record,
      hubBaseUrl: record.hubBaseUrl ?? this.hubBaseUrl,
      workerId: record.workerId ?? this.creds.workerId,
      persistedAt: new Date().toISOString(),
    };
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    ensurePrivateFileMode(tmp);
    renameSync(tmp, target);
  }

  private removePendingStopAck(jobId: string, attempt: number): void {
    try {
      const safeName = `${jobId.replace(/[^a-zA-Z0-9._-]/gu, '_')}-a${attempt}.json`;
      unlinkSync(join(this.pendingStopAckDir(), safeName));
    } catch {
      // ignore if absent
    }
  }

  private async deliverStopAckWithRetry(input: {
    jobId: string;
    attempt: number;
    leaseId: string;
    stopGeneration: number | null;
    executionToken?: string;
    physicalExitVerified: boolean;
    usage?: WorkerJobUsageReport;
    usageUnverifiable?: boolean;
    maxAttempts?: number;
  }): Promise<boolean> {
    // Persist pending stop-ack BEFORE first network send so mid-send crashes never lose the proof!
    try {
      this.persistPendingStopAck(input);
    } catch (persistErr) {
      this.onLog(
        `[worker] failed to persist pending stop-ack for ${input.jobId}#${input.attempt}: ${persistErr instanceof Error ? persistErr.message : String(persistErr)}`,
      );
    }

    let stopGen = input.stopGeneration;
    if (stopGen === null) {
      try {
        let stResp = await this.doFetch(`${this.hubBaseUrl}/api/worker/job/stop-status`, {
          method: 'POST',
          redirect: 'error',
          headers: this.headers(),
          signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({
            jobId: input.jobId,
            workerId: this.creds.workerId,
            leaseId: input.leaseId,
            attempt: input.attempt,
          }),
        });
        if (stResp.status === 405) {
          stResp = await this.doFetch(
            `${this.hubBaseUrl}/api/worker/job/stop-status?jobId=${encodeURIComponent(input.jobId)}&workerId=${encodeURIComponent(this.creds.workerId)}&leaseId=${encodeURIComponent(input.leaseId)}&attempt=${encodeURIComponent(String(input.attempt))}`,
            {
              method: 'GET',
              redirect: 'error',
              headers: this.headers(),
              signal: AbortSignal.timeout(10_000),
            },
          );
        }
        if (stResp.ok) {
          const stBody = (await stResp.json().catch(() => ({}))) as {
            found?: boolean;
            stopRequested?: boolean;
            stopGeneration?: number | null;
          };
          if (stBody.found === false || stBody.stopRequested === false) {
            this.removePendingStopAck(input.jobId, input.attempt);
            return true;
          }
          if (
            stBody.stopRequested &&
            typeof stBody.stopGeneration === 'number' &&
            Number.isInteger(stBody.stopGeneration)
          ) {
            stopGen = stBody.stopGeneration;
          }
        }
      } catch {
        // Transient network/timeout error -> persisted file replays on next tick/startup
      }
    }
    if (stopGen === null) {
      return false;
    }

    const tries = input.maxAttempts ?? 4;
    for (let ackTry = 0; ackTry < tries; ackTry += 1) {
      try {
        const ackResp = await this.doFetch(`${this.hubBaseUrl}/api/worker/job/stop-ack`, {
          method: 'POST',
          redirect: 'error',
          headers: this.headers(),
          signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({
            jobId: input.jobId,
            attempt: input.attempt,
            workerId: this.creds.workerId,
            leaseId: input.leaseId,
            stopGeneration: stopGen,
            ...(input.executionToken ? { executionToken: input.executionToken } : {}),
            physicalExitVerified: input.physicalExitVerified,
            ...(input.usage ? { usage: input.usage } : { usageUnverifiable: true }),
          }),
        });
        if (ackResp.ok) {
          const ackBody = (await ackResp.json().catch(() => ({}))) as {
            ok?: boolean;
            stopAckPersisted?: boolean;
          };
          if (ackBody.stopAckPersisted === true || ackBody.ok === true) {
            this.removePendingStopAck(input.jobId, input.attempt);
            return true;
          }
        } else if (ackResp.status >= 400 && ackResp.status < 500 && ackResp.status !== 429) {
          // Permanent client/conflict rejection: persist diagnostic instead of deleting as success!
          const errText = await ackResp.text().catch(() => `HTTP ${ackResp.status}`);
          try {
            this.persistPendingStopAck({
              ...input,
              stopGeneration: stopGen,
              permanentError: `HTTP ${ackResp.status}: ${errText.slice(0, 300)}`,
            });
          } catch {
            // ignore
          }
          return false;
        }
      } catch {
        // retryable transient network/timeout failure
      }
      if (ackTry + 1 < tries) {
        await new Promise((r) => setTimeout(r, 150 * (ackTry + 1)));
      }
    }
    try {
      this.persistPendingStopAck({ ...input, stopGeneration: stopGen });
    } catch {
      // ignore
    }
    return false;
  }

  private async replayPendingStopAcks(): Promise<void> {
    const dir = this.pendingStopAckDir();
    if (!existsSync(dir)) return;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {
      return;
    }
    for (const file of entries) {
      try {
        const raw = readFileSync(join(dir, file), 'utf8');
        const rec = JSON.parse(raw) as {
          jobId?: string;
          attempt?: number;
          leaseId?: string;
          stopGeneration?: number | null;
          executionToken?: string;
          physicalExitVerified?: boolean;
          usage?: WorkerJobUsageReport;
          usageUnverifiable?: boolean;
          hubBaseUrl?: string;
          workerId?: string;
          permanentError?: string;
        };
        if (rec.permanentError) {
          // Preserve permanent client/conflict rejection diagnostics without hammering Hub! (A4-MF-18)
          continue;
        }
        if (rec.hubBaseUrl && rec.hubBaseUrl !== this.hubBaseUrl) {
          continue;
        }
        if (rec.workerId && rec.workerId !== this.creds.workerId) {
          continue;
        }
        if (!rec.jobId || !rec.leaseId || typeof rec.attempt !== 'number') {
          unlinkSync(join(dir, file));
          continue;
        }
        await this.deliverStopAckWithRetry({
          jobId: rec.jobId,
          attempt: rec.attempt,
          leaseId: rec.leaseId,
          stopGeneration: typeof rec.stopGeneration === 'number' ? rec.stopGeneration : null,
          executionToken: rec.executionToken,
          physicalExitVerified: rec.physicalExitVerified === true,
          usage: rec.usage,
          usageUnverifiable: rec.usageUnverifiable,
          maxAttempts: 2,
        });
      } catch {
        // Keep file for next retry
      }
    }
  }

  private async postJobProgress(
    jobId: string,
    leaseId: string,
    events: Array<{ type: string; ts: string; payload: Record<string, unknown> }>,
    abortController: AbortController,
    onStopSignal?: (stopGeneration: number | null) => void,
  ): Promise<void> {
    if (events.length === 0 || abortController.signal.aborted) return;
    try {
      const resp = await this.doFetch(`${this.hubBaseUrl}/api/worker/job/progress`, {
        method: 'POST',
        redirect: 'error',
        headers: this.headers(),
        signal: abortController.signal,
        body: JSON.stringify({
          jobId,
          workerId: this.creds.workerId,
          leaseId,
          events,
        }),
      });
      if (!resp.ok) {
        const body = (await resp.json().catch(() => ({}))) as {
          cancelRequested?: boolean;
          stopRequested?: boolean;
          stopGeneration?: number;
          error?: { message?: string };
        };
        if (
          body.stopRequested === true ||
          typeof body.stopGeneration === 'number'
        ) {
          const gen =
            typeof body.stopGeneration === 'number' && Number.isInteger(body.stopGeneration)
              ? body.stopGeneration
              : null;
          onStopSignal?.(gen);
        }
        if (
          body.stopRequested === true ||
          body.cancelRequested === true ||
          body.error?.message?.startsWith('WORKER_JOB_CANCELLED')
        ) {
          this.onLog(`[worker] cancel signal received via progress for ${jobId}, aborting`);
          abortController.abort(new Error('WORKER_JOB_CANCELLED: 任务已收到取消指令，立即中止。'));
        }
      }
    } catch {
      // Progress reporting failure (e.g. 404 on legacy Hub or transient net blip) never aborts job!
    }
  }

  public markExecutorUnauthenticated(driver: string): void {
    if (!driver) return;
    this.runtimeUnauthenticated.add(driver);
    this.capabilities = {
      ...this.capabilities,
      executorAuth: {
        ...(this.capabilities.executorAuth ?? {}),
        [driver]: 'unauthenticated',
      },
    };
  }

  private async fetchJobGitBundle(
    job: WorkerJobExecutionInput,
  ): Promise<{ base64: string; sha256: string; headCommit: string }> {
    const resp = await this.doFetch(`${this.hubBaseUrl}/api/worker/job/bundle`, {
      method: 'POST',
      redirect: 'error',
      headers: this.headers(),
      signal: job.signal,
      body: JSON.stringify({
        jobId: job.jobId,
        workerId: this.creds.workerId,
        leaseId: job.leaseId,
      }),
    });
    // P0-06: Fail closed on ANY non-2xx status (including 404!) or malformed/empty payload!
    if (!resp.ok) {
      const errBody = (await resp.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new Error(
        errBody.error?.message || `WORKER_BUNDLE_FETCH_FAILED: 拉取 Git Bundle 失败 (HTTP ${resp.status})`,
      );
    }
    const body = (await resp.json()) as {
      bundle?: { base64?: string; sha256?: string; headCommit?: string };
    };
    if (!body.bundle?.base64 || !body.bundle?.sha256 || !body.bundle?.headCommit) {
      throw new Error('WORKER_BUNDLE_MISSING: Hub 返回了空的或不完整的 Git Bundle 载荷。');
    }
    return {
      base64: body.bundle.base64,
      sha256: body.bundle.sha256,
      headCommit: body.bundle.headCommit,
    };
  }

  public isRunning(): boolean {
    return this.running;
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'x-session-token': this.creds.token,
    };
  }

  async sendHeartbeat(): Promise<{ status: string }> {
    const resp = await this.doFetch(`${this.hubBaseUrl}/api/worker/heartbeat`, {
      method: 'POST',
      redirect: 'error',
      headers: this.headers(),
      body: JSON.stringify({
        workerId: this.creds.workerId,
        capabilities: this.capabilities,
        policySummary: summarizeWorkerPolicy(this.policy),
        activeJobs: this.reservedSlots,
      }),
    });
    const body = (await resp.json()) as { worker?: { status: string }; error?: { message?: string } };
    if (!resp.ok || !body.worker) {
      throw new Error(body.error?.message || `Heartbeat failed (${resp.status})`);
    }
    return { status: body.worker.status };
  }

  /**
   * P1-04 + P1-06: Atomically reserves a concurrency slot BEFORE issuing `/api/worker/poll`,
   * tracks in-flight polls so `stop()` aborts them cleanly and NEVER starts a job after `stop()`!
   */
  async pollOnce(options: { awaitCompletion?: boolean } = {}): Promise<boolean> {
    if (this.stopped || this.reservedSlots >= this.policy.maxConcurrency) {
      return false;
    }
    this.reservedSlots += 1;
    let handoffToJob = false;
    const pollAc = new AbortController();
    this.activePollAbortControllers.add(pollAc);

    let resolvePollTrack!: () => void;
    const pollTrack = new Promise<void>((r) => {
      resolvePollTrack = r;
    });
    this.inFlightPolls.add(pollTrack);

    try {
      const resp = await this.doFetch(`${this.hubBaseUrl}/api/worker/poll`, {
        method: 'POST',
        redirect: 'error',
        headers: this.headers(),
        signal: pollAc.signal,
        body: JSON.stringify({ workerId: this.creds.workerId }),
      });
      // P1-04: If `stop()` was called while poll was in flight, refuse to start any job!
      if (this.stopped || pollAc.signal.aborted) {
        return false;
      }
      if (!resp.ok) {
        return false;
      }
      const body = (await resp.json()) as {
        claimed: {
          jobId?: string;
          payloadJson?: string;
          envelope?: WorkerJobEnvelope;
          signatureBase64Url?: string;
        } | null;
      };
      if (this.stopped || pollAc.signal.aborted) {
        return false;
      }
      if (!body.claimed || !body.claimed.envelope || !body.claimed.signatureBase64Url || !body.claimed.payloadJson) {
        return false;
      }

      const { envelope, signatureBase64Url, payloadJson } = body.claimed;
      handoffToJob = true;
      const taskPromise = this.handleClaimedJob(envelope, signatureBase64Url, payloadJson);
      this.inFlight.add(taskPromise);
      void taskPromise.finally(() => {
        this.inFlight.delete(taskPromise);
      });
      if (options.awaitCompletion !== false) {
        await taskPromise;
      }
      return true;
    } catch (err) {
      if (this.stopped || pollAc.signal.aborted) {
        return false;
      }
      throw err;
    } finally {
      this.activePollAbortControllers.delete(pollAc);
      this.inFlightPolls.delete(pollTrack);
      resolvePollTrack();
      if (!handoffToJob) {
        this.reservedSlots = Math.max(0, this.reservedSlots - 1);
      }
    }
  }

  private async handleClaimedJob(
    envelope: WorkerJobEnvelope,
    signatureBase64Url: string,
    payloadJson: string,
  ): Promise<void> {
    const abortController = new AbortController();
    this.activeAbortControllers.add(abortController);
    let renewTimer: ReturnType<typeof setInterval> | null = null;
    let progressTimer: ReturnType<typeof setInterval> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let verifiedJobId: string | null = null;
    let verifiedAttempt = 1;
    let verifiedLeaseId: string | null = null;
    let verifiedDriver: string | null = null;
    let verifiedModel: string | null = null;
    let failedInsideExecutor = false;
    let capturedExecUsage: WorkerJobUsageReport | undefined;
    let executionToken: string | undefined;
    let observedStopGeneration: number | null = null;
    let budgetStopSignaled = false;

    const armLocalDeadline = (expiresAtIso: string | undefined): boolean => {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (abortController.signal.aborted) return false;
      const parsed = expiresAtIso ? Date.parse(expiresAtIso) : NaN;
      if (!Number.isFinite(parsed)) {
        abortController.abort(new Error('WORKER_LEASE_LOST: 缺少有效的租约截止时间，已中止执行。'));
        return false;
      }
      const remaining = parsed - Date.now();
      // P1-04: If lease is ALREADY expired at arrival, abort SYNCHRONOUSLY (zero 50ms grace window!)
      if (remaining <= 0) {
        this.onLog(
          `[worker] lease deadline already expired for ${verifiedJobId ?? 'job'}, refusing execution`,
        );
        abortController.abort(
          new Error('WORKER_LEASE_LOST: 租约截止时间已过期，拒绝执行任务。'),
        );
        return false;
      }
      deadlineTimer = setTimeout(() => {
        if (!abortController.signal.aborted) {
          this.onLog(
            `[worker] local lease deadline elapsed for ${verifiedJobId ?? 'job'} without confirmed renewal, aborting`,
          );
          abortController.abort(
            new Error('WORKER_LEASE_LOST: 本地租约截止时间已到且无法确认续租，已中止执行。'),
          );
        }
      }, remaining);
      if (!this.keepAlive && typeof deadlineTimer.unref === 'function') {
        deadlineTimer.unref();
      }
      return true;
    };

    try {
      if (this.stopped) return;
      // P0-01: Verify Ed25519 signature + SHA-256 FIRST; derive ALL execution inputs EXCLUSIVELY from `verified`!
      const verified = verifyWorkerJobEnvelope({
        envelope,
        signatureBase64Url,
        payloadJson,
        hubPublicKeyPem: this.creds.hubSigningPublicKeyPem,
        expectedWorkerId: this.creds.workerId,
      });
      const env = verified.envelope;
      verifiedJobId = env.jobId;
      verifiedAttempt = env.attempt;
      verifiedLeaseId = env.leaseId;
      verifiedDriver = env.driver;
      verifiedModel =
        typeof verified.payload.model === 'string' && verified.payload.model.trim()
          ? verified.payload.model.trim()
          : env.driver === 'mock'
            ? 'mock-default'
            : null;

      // P0-02: Local deduplication on (jobId, attempt, leaseId)
      const dedupKey = `${env.jobId}:${env.attempt}:${env.leaseId}`;
      if (this.consumedLeases.has(dedupKey)) {
        this.onLog(`[worker] duplicate delivery ignored: ${dedupKey}`);
        return;
      }
      this.consumedLeases.add(dedupKey);
      if (this.consumedLeases.size > 2000) {
        const first = this.consumedLeases.values().next().value;
        if (first) this.consumedLeases.delete(first);
      }

      // Red Line #4 + P1-07: Enforce local policy ceiling strictly from verified envelope fields!
      assertJobAllowedByWorkerPolicy(this.policy, {
        projectId: env.projectId,
        jobKind: env.jobKind,
        requiresWrite: env.requiresWrite,
        driver: env.driver,
        requiresCapabilities: env.requiresCapabilities,
      });

      if (this.stopped) return;

      // P0-02: Exclusive start transition (`leased -> running`); MUST succeed with HTTP 2xx before running!
      const startResp = await this.doFetch(`${this.hubBaseUrl}/api/worker/job/start`, {
        method: 'POST',
        redirect: 'error',
        headers: this.headers(),
        signal: abortController.signal,
        body: JSON.stringify({
          jobId: env.jobId,
          workerId: this.creds.workerId,
          leaseId: env.leaseId,
        }),
      });
      if (!startResp.ok) {
        const errBody = (await startResp.json().catch(() => ({}))) as { error?: { message?: string } };
        throw new Error(
          errBody.error?.message || `WORKER_LEASE_START_REJECTED: 启动租约被拒 (HTTP ${startResp.status})`,
        );
      }
      const startBody = (await startResp.json().catch(() => ({}))) as {
        leaseExpiresAt?: string;
        executionToken?: string;
      };
      executionToken =
        typeof startBody.executionToken === 'string' && startBody.executionToken.trim()
          ? startBody.executionToken.trim()
          : undefined;
      if (this.stopped) return;

      // P1-04: Arm local lease deadline synchronously; if already expired on arrival, throw IMMEDIATELY (0 executor calls!)
      if (!armLocalDeadline(startBody.leaseExpiresAt ?? env.expiresAt)) {
        throw new Error('WORKER_LEASE_LOST: 启动租约返回时已过期，拒绝启动执行器。');
      }

      // P1-04: Periodic lease renewal while executing; abort immediately on rejection OR when local deadline elapses!
      renewTimer = setInterval(() => {
        if (abortController.signal.aborted || this.stopped) return;
        void this.doFetch(`${this.hubBaseUrl}/api/worker/job/renew`, {
          method: 'POST',
          redirect: 'error',
          headers: this.headers(),
          signal: abortController.signal,
          body: JSON.stringify({
            jobId: env.jobId,
            workerId: this.creds.workerId,
            leaseId: env.leaseId,
          }),
        })
          .then(async (r) => {
            if (!r.ok) {
              const rb = (await r.json().catch(() => ({}))) as {
                cancelRequested?: boolean;
                stopRequested?: boolean;
                stopGeneration?: number;
                error?: { message?: string };
              };
              if (typeof rb.stopGeneration === 'number' && Number.isInteger(rb.stopGeneration)) {
                observedStopGeneration = rb.stopGeneration;
                budgetStopSignaled = true;
              }
              if (
                rb.stopRequested === true ||
                rb.cancelRequested === true ||
                rb.error?.message?.startsWith('WORKER_JOB_CANCELLED')
              ) {
                this.onLog(`[worker] cancel/stop signal received via renew (${r.status}) for ${env.jobId}, aborting`);
                abortController.abort(new Error('WORKER_JOB_CANCELLED: 任务已被取消或预算停止，立即中止执行。'));
                return;
              }
              this.onLog(`[worker] lease renewal rejected (${r.status}) for ${env.jobId}, aborting`);
              abortController.abort(new Error(`WORKER_LEASE_LOST: 续租被拒 (${r.status})`));
              return;
            }
            const rb = (await r.json().catch(() => ({}))) as {
              leaseExpiresAt?: string;
              stopRequested?: boolean;
              stopGeneration?: number;
            };
            if (rb.stopRequested === true) {
              if (typeof rb.stopGeneration === 'number' && Number.isInteger(rb.stopGeneration)) {
                observedStopGeneration = rb.stopGeneration;
              }
              budgetStopSignaled = true;
              this.onLog(`[worker] budget stop signal received via renew for ${env.jobId}, aborting`);
              abortController.abort(new Error('WORKER_JOB_CANCELLED: 收到预算停止信号，立即中止执行。'));
              return;
            }
            if (rb.leaseExpiresAt) {
              armLocalDeadline(rb.leaseExpiresAt);
            }
          })
          .catch(() => {
            // Network outage: do NOT extend local deadline; `deadlineTimer` will abort deterministically at expiry!
          });
      }, this.leaseRenewIntervalMs);
      if (!this.keepAlive && typeof renewTimer.unref === 'function') {
        renewTimer.unref();
      }

      // Throttled bounded progress batching reusing `agent-step-events` names.
      // Track BOTH redacted line count AND raw output activity chunks so continuous newline-free
      // streaming (e.g. ACP token deltas) NEVER falsely trips `no_progress_timeout`!
      let pendingLines = 0;
      let pendingActivityChunks = 0;
      let latestTail = '';
      const handleProgressStopSignal = (gen: number | null) => {
        budgetStopSignaled = true;
        if (gen !== null) observedStopGeneration = gen;
      };
      void this.postJobProgress(
        env.jobId,
        env.leaseId,
        [
          {
            type: 'step/start',
            ts: new Date().toISOString(),
            payload: { nodeId: env.nodeId, driver: env.driver, attempt: env.attempt },
          },
        ],
        abortController,
        handleProgressStopSignal,
      );
      const jobNoProgMs =
        typeof verified.payload.noProgressTimeoutMs === 'number' &&
        verified.payload.noProgressTimeoutMs > 0
          ? verified.payload.noProgressTimeoutMs
          : 0;
      const effectiveProgressIntervalMs =
        jobNoProgMs > 0
          ? Math.min(this.progressIntervalMs, Math.max(250, Math.floor(jobNoProgMs / 3)))
          : this.progressIntervalMs;
      progressTimer = setInterval(() => {
        if (
          abortController.signal.aborted ||
          this.stopped ||
          (pendingLines === 0 && pendingActivityChunks === 0)
        ) {
          return;
        }
        const lines = pendingLines;
        const activityChunks = pendingActivityChunks;
        const tail = latestTail;
        pendingLines = 0;
        pendingActivityChunks = 0;
        latestTail = '';
        void this.postJobProgress(
          env.jobId,
          env.leaseId,
          [
            {
              type: 'output/progress',
              ts: new Date().toISOString(),
              payload:
                lines > 0
                  ? { lines, ...(activityChunks > 0 ? { activityChunks } : {}), tail: tail.slice(0, 200) }
                  : { lines: 0, activityChunks, status: 'streaming' },
            },
          ],
          abortController,
          handleProgressStopSignal,
        );
      }, effectiveProgressIntervalMs);
      if (!this.keepAlive && typeof progressTimer.unref === 'function') {
        progressTimer.unref();
      }

      let postExecFailureHook: ((reason: string) => Promise<void>) | undefined;
      let deferredCleanup: (() => void) | undefined;
      try {
      let output: Awaited<ReturnType<typeof this.executeJobFn>>;
      try {
        output = await this.executeJobFn({
          jobId: env.jobId,
          projectId: env.projectId,
          runId: env.runId,
          nodeId: env.nodeId,
          requestId: env.requestId,
          jobKind: env.jobKind,
          driver: env.driver,
          leaseId: env.leaseId,
          attempt: env.attempt,
          requiresWrite: env.requiresWrite,
          requiresCapabilities: [...env.requiresCapabilities],
          payload: verified.payload,
          envelope: env,
          signal: abortController.signal,
          onProgressLine: (_stream, line) => {
            pendingLines += 1;
            latestTail = line;
          },
          onOutputActivity: () => {
            pendingActivityChunks += 1;
          },
        });
      } catch (execErr) {
        failedInsideExecutor = true;
        throw execErr;
      }
      capturedExecUsage = output.usage;
      postExecFailureHook = output.onPostExecFailure;
      deferredCleanup = output.cleanupWorkDir;

      if (abortController.signal.aborted) {
        const reasonErr = abortController.signal.reason;
        const reasonMsg =
          reasonErr instanceof Error ? reasonErr.message : 'WORKER_JOB_ABORTED: 任务被中止，放弃提交。';
        throw new Error(reasonMsg);
      }

      // Always emit `step/end` (even for silent jobs with 0 output lines)
      const finalEvents: Array<{ type: string; ts: string; payload: Record<string, unknown> }> = [];
      if (pendingLines > 0 || pendingActivityChunks > 0) {
        finalEvents.push({
          type: 'output/progress',
          ts: new Date().toISOString(),
          payload:
            pendingLines > 0
              ? {
                  lines: pendingLines,
                  ...(pendingActivityChunks > 0 ? { activityChunks: pendingActivityChunks } : {}),
                  tail: latestTail.slice(0, 200),
                }
              : { lines: 0, activityChunks: pendingActivityChunks, status: 'streaming' },
        });
      }
      finalEvents.push({
        type: 'step/end',
        ts: new Date().toISOString(),
        payload: { nodeId: env.nodeId, status: 'passed' },
      });
      await this.postJobProgress(
        env.jobId,
        env.leaseId,
        finalEvents,
        abortController,
        handleProgressStopSignal,
      );
      if (abortController.signal.aborted) {
        const reasonErr = abortController.signal.reason;
        const reasonMsg =
          reasonErr instanceof Error ? reasonErr.message : 'WORKER_JOB_ABORTED: 任务在收尾阶段被取消。';
        throw new Error(reasonMsg);
      }

      // P1-11: Upload binary evidence ONCE via /api/worker/job/artifact and send ONLY artifactIds on complete!
      const artifactIds: string[] = [];
      for (const ev of output.evidenceFiles ?? []) {
        const upResp = await this.doFetch(`${this.hubBaseUrl}/api/worker/job/artifact`, {
          method: 'POST',
          redirect: 'error',
          headers: this.headers(),
          signal: abortController.signal,
          body: JSON.stringify({
            jobId: env.jobId,
            workerId: this.creds.workerId,
            leaseId: env.leaseId,
            kind: 'evidence',
            filename: ev.filename,
            mimeType: ev.mimeType,
            base64: ev.base64,
          }),
        });
        if (!upResp.ok) {
          const upErr = (await upResp.json().catch(() => ({}))) as { error?: { message?: string } };
          throw new Error(
            upErr.error?.message || `WORKER_ARTIFACT_UPLOAD_FAILED: 证据上传失败 (HTTP ${upResp.status})`,
          );
        }
        const upBody = (await upResp.json()) as { artifact?: { id: string } };
        if (!upBody.artifact?.id) {
          throw new Error('WORKER_ARTIFACT_UPLOAD_FAILED: Hub 未返回产物 ID。');
        }
        artifactIds.push(upBody.artifact.id);
      }

      // Upload incremental writeback git_bundle artifact if produced
      let writebackPayload: Record<string, unknown> | undefined;
      if (output.writeback) {
        if (output.writeback.mode === 'no_changes') {
          writebackPayload = {
            mode: 'no_changes',
            baseCommit: output.writeback.baseCommit,
          };
        } else if (output.writeback.bundleBase64 && output.writeback.headCommit) {
          if (abortController.signal.aborted) {
            throw new Error('WORKER_JOB_CANCELLED: 任务已取消，中止回写上传。');
          }
          const wbResp = await this.doFetch(`${this.hubBaseUrl}/api/worker/job/artifact`, {
            method: 'POST',
            redirect: 'error',
            headers: this.headers(),
            signal: abortController.signal,
            body: JSON.stringify({
              jobId: env.jobId,
              workerId: this.creds.workerId,
              leaseId: env.leaseId,
              kind: 'git_bundle',
              filename: `writeback-${env.jobId}-a${env.attempt}.bundle`,
              mimeType: 'application/x-git-bundle',
              base64: output.writeback.bundleBase64,
              baseCommit: output.writeback.baseCommit,
              headCommit: output.writeback.headCommit,
            }),
          });
          if (!wbResp.ok) {
            const wbErr = (await wbResp.json().catch(() => ({}))) as { error?: { message?: string } };
            throw new Error(
              wbErr.error?.message || `WRITEBACK_UPLOAD_FAILED: 回写 Bundle 上传失败 (HTTP ${wbResp.status})`,
            );
          }
          const wbBody = (await wbResp.json()) as { artifact?: { id: string; descriptor?: ArtifactDescriptor } };
          if (!wbBody.artifact?.id) {
            throw new Error('WRITEBACK_UPLOAD_FAILED: Hub 未返回回写产物 ID。');
          }
          writebackPayload = {
            mode: 'bundle',
            artifactId: wbBody.artifact.id,
            baseCommit: output.writeback.baseCommit,
            headCommit: output.writeback.headCommit,
            // Use Hub-authoritative hub_worker_artifact descriptor (with matching location!)
            ...(wbBody.artifact.descriptor ? { descriptor: wbBody.artifact.descriptor } : {}),
          };
        }
      }

      if (abortController.signal.aborted) {
        throw new Error('WORKER_JOB_CANCELLED: 任务已取消，放弃最终提交。');
      }
      const completeResp = await this.doFetch(`${this.hubBaseUrl}/api/worker/job/complete`, {
        method: 'POST',
        redirect: 'error',
        headers: this.headers(),
        signal: abortController.signal,
        body: JSON.stringify({
          jobId: env.jobId,
          workerId: this.creds.workerId,
          leaseId: env.leaseId,
          ...(executionToken ? { executionToken } : {}),
          status: 'completed',
          result: {
            summary: output.summary,
            documentContent: output.documentContent,
            artifactIds,
            ...(output.usage ? { usage: output.usage } : {}),
            ...(writebackPayload ? { writeback: writebackPayload } : {}),
            executorIdentity: `worker:${this.creds.name} (${osPlatform()}/${osArch()})`,
            ...(output.extra ?? {}),
          },
        }),
      });
      if (!completeResp.ok) {
        const compErr = (await completeResp.json().catch(() => ({}))) as {
          stopRequested?: boolean;
          stopGeneration?: number;
          error?: { message?: string };
        };
        if (compErr.stopRequested === true || typeof compErr.stopGeneration === 'number') {
          budgetStopSignaled = true;
          if (typeof compErr.stopGeneration === 'number' && Number.isInteger(compErr.stopGeneration)) {
            observedStopGeneration = compErr.stopGeneration;
          }
        }
        throw new Error(
          compErr.error?.message || `WORKER_COMPLETE_REJECTED: 提交完成状态被拒 (HTTP ${completeResp.status})`,
        );
      }
      this.onLog(`[worker] completed job ${env.jobId} (${env.nodeId})`);
      } catch (postErr) {
        if (postExecFailureHook) {
          try {
            await postExecFailureHook(postErr instanceof Error ? postErr.message : String(postErr));
          } catch (retErr) {
            const safeRetErr = redactSecrets(
              retErr instanceof Error ? retErr.message : String(retErr),
            ).content.slice(0, 240);
            this.onLog(`[worker] failure retention error for job ${env.jobId}: ${safeRetErr}`);
            console.error(`[worker] failure retention error for job ${env.jobId}: ${safeRetErr}`);
          }
        }
        throw postErr;
      } finally {
        deferredCleanup?.();
      }
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = redactSecrets(rawMsg).content;
      this.onLog(`[worker] failed job ${verifiedJobId ?? 'unknown'}: ${safeMsg}`);
      // SF-R4-01: Typed WorkerExecutorError diagnostic takes STRICT precedence (never regex-match unclassified code!);
      // only untyped legacy errors caught inside executor fall back to marker regex!
      const isExecutorAuthError =
        Boolean(verifiedDriver) &&
        (err instanceof WorkerExecutorError
          ? err.diagnosticCode === 'not-authenticated'
          : failedInsideExecutor &&
            /\[not-authenticated\]|PROVIDER_NOT_AUTHENTICATED/u.test(rawMsg) &&
            !rawMsg.startsWith('WORKER_') &&
            !rawMsg.startsWith('WRITEBACK_') &&
            !rawMsg.startsWith('FORBIDDEN'));
      if (isExecutorAuthError && verifiedDriver) {
        this.markExecutorUnauthenticated(verifiedDriver);
        void this.sendHeartbeat().catch(() => undefined);
      }
      let failureUsage: WorkerJobUsageReport | undefined =
        err instanceof WorkerExecutorError && err.usage ? err.usage : capturedExecUsage;
      if (!failureUsage) {
        const postExecTok = extractTokenUsageFromError(err);
        const postHasTokens =
          postExecTok != null &&
          typeof postExecTok.inputTokens === 'number' &&
          Number.isFinite(postExecTok.inputTokens) &&
          postExecTok.inputTokens >= 0 &&
          typeof postExecTok.outputTokens === 'number' &&
          Number.isFinite(postExecTok.outputTokens) &&
          postExecTok.outputTokens >= 0;
        const postHasCost =
          postExecTok != null &&
          typeof postExecTok.costUsd === 'number' &&
          Number.isFinite(postExecTok.costUsd) &&
          postExecTok.costUsd >= 0;
        if (postHasTokens || postHasCost) {
          failureUsage = {
            ...(postHasTokens
              ? {
                  inputTokens: postExecTok!.inputTokens!,
                  outputTokens: postExecTok!.outputTokens!,
                  ...(postExecTok!.cachedInputTokens !== undefined
                    ? { cachedTokens: postExecTok!.cachedInputTokens }
                    : {}),
                  ...(postExecTok!.cacheWriteTokens !== undefined
                    ? { cacheWriteTokens: postExecTok!.cacheWriteTokens }
                    : {}),
                }
              : {}),
            ...(postHasCost ? { costUsd: postExecTok!.costUsd! } : {}),
            ...(verifiedDriver ? { driver: verifiedDriver } : {}),
            ...(verifiedModel ? { model: verifiedModel } : {}),
          };
        }
      }
      // Honest physicalExitVerified boundary: custom injected executeJob backends cannot prove descendant exit by driver name alone!
      const physicalExitVerified =
        !this.hasCustomExecutor &&
        verifiedDriver === 'mock' &&
        this.policy.sandboxMode !== 'container';
      if (
        verifiedJobId &&
        verifiedLeaseId &&
        (budgetStopSignaled ||
          rawMsg.startsWith('WORKER_JOB_CANCELLED') ||
          rawMsg.startsWith('WORKER_JOB_ABORTED'))
      ) {
        try {
          await this.deliverStopAckWithRetry({
            jobId: verifiedJobId,
            attempt: verifiedAttempt,
            leaseId: verifiedLeaseId,
            stopGeneration: observedStopGeneration,
            executionToken,
            physicalExitVerified,
            usage: failureUsage,
            usageUnverifiable: !failureUsage,
          });
        } catch (stopAckErr) {
          this.onLog(
            `[worker] stop-ack failed for ${verifiedJobId}: ${stopAckErr instanceof Error ? stopAckErr.message : String(stopAckErr)}`,
          );
        }
      }
      // Report local execution & local writeback generation failures immediately; skip ONLY Hub commit-pending/lost-lease rejections!
      const isHubCommitOrLeaseError =
        rawMsg.startsWith('WORKER_LEASE_START_REJECTED') ||
        rawMsg.startsWith('WORKER_LEASE_ALREADY_STARTED') ||
        rawMsg.startsWith('WORKER_LEASE_LOST') ||
        rawMsg.startsWith('WORKER_JOB_CANCELLED') ||
        rawMsg.startsWith('WORKER_COMPLETE_REJECTED') ||
        rawMsg.startsWith('WORKER_JOB_COMMIT_PENDING') ||
        rawMsg.startsWith('WRITEBACK_COMMIT_OUTCOME_UNKNOWN') ||
        rawMsg.startsWith('RUN_AWAITING_HUMAN_ANSWER') ||
        rawMsg.startsWith('RUN_PAUSED_REQUEUED');
      const isLocalPolicyDeniedError =
        rawMsg.startsWith('WORKER_POLICY_DENIED') ||
        (err instanceof WorkerExecutorError && err.diagnosticCode === 'policy_denied');
      const failureCode: 'executor_unauthenticated' | 'policy_denied' | undefined =
        isLocalPolicyDeniedError
          ? 'policy_denied'
          : isExecutorAuthError
            ? 'executor_unauthenticated'
            : undefined;
      if (verifiedJobId && verifiedLeaseId && !isHubCommitOrLeaseError) {
        try {
          const failResp = await this.doFetch(`${this.hubBaseUrl}/api/worker/job/complete`, {
            method: 'POST',
            redirect: 'error',
            headers: this.headers(),
            signal: AbortSignal.timeout(15_000),
            body: JSON.stringify({
              jobId: verifiedJobId,
              workerId: this.creds.workerId,
              leaseId: verifiedLeaseId,
              ...(executionToken ? { executionToken } : {}),
              status: 'failed',
              errorMessage: safeMsg,
              ...(failureCode ? { failureCode } : {}),
              ...(failureUsage ? { result: { usage: failureUsage } } : {}),
            }),
          });
          // Parse failure /complete response too so a budget stop first returned here STILL delivers Stop-Ack! (A5-MF-14)
          if (!failResp.ok) {
            const failBody = (await failResp.json().catch(() => ({}))) as {
              stopRequested?: boolean;
              stopGeneration?: number | null;
            };
            if (failBody.stopRequested === true) {
              const stopGenFromFail =
                typeof failBody.stopGeneration === 'number' && Number.isInteger(failBody.stopGeneration)
                  ? failBody.stopGeneration
                  : observedStopGeneration;
              await this.deliverStopAckWithRetry({
                jobId: verifiedJobId,
                attempt: verifiedAttempt,
                leaseId: verifiedLeaseId,
                stopGeneration: stopGenFromFail,
                executionToken,
                physicalExitVerified,
                usage: failureUsage,
                usageUnverifiable: !failureUsage,
              });
            }
          }
        } catch {
          // Best-effort failure report; Hub lease sweeper will mark interrupted if unreachable.
        }
      }
    } finally {
      if (renewTimer) clearInterval(renewTimer);
      if (progressTimer) clearInterval(progressTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      this.activeAbortControllers.delete(abortController);
      this.reservedSlots = Math.max(0, this.reservedSlots - 1);
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.stopped = false;
    this.running = true;
    try {
      cleanupWorkerLocalDirs({ userHome: this.userHome, activeWorkDirs: this.activeWorkDirs });
    } catch {
      // Best-effort startup cleanup
    }
    if (this.periodicCapabilityRefreshEnabled) {
      try {
        this.capabilities = await probeLocalWorkerCapabilitiesAsync(this.policy, {
          extraLabels: this.extraLabels,
          userHome: this.userHome,
          runtimeUnauthenticated: this.runtimeUnauthenticated,
        });
        for (const [drv, state] of Object.entries(this.capabilities.executorAuth ?? {})) {
          if (state === 'authenticated') this.runtimeUnauthenticated.delete(drv);
        }
      } catch {
        // Keep sync baseline capabilities
      }
    }
    try {
      await this.sendHeartbeat();
    } catch (err) {
      // P1-05: Roll back `running` cleanly on startup heartbeat failure so caller can retry!
      this.running = false;
      throw err;
    }
    void this.replayPendingStopAcks().catch(() => undefined);
    this.onLog(`[worker] connected to ${this.hubBaseUrl} as ${this.creds.workerId}`);

    this.heartbeatTimer = setInterval(() => {
      if (!this.running) return;
      void this.sendHeartbeat().catch((err) => {
        this.onLog(`[worker] heartbeat warning: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, this.heartbeatIntervalMs);
    // P1-05: Only unref timers when `keepAlive === false`; real CLI daemon stays alive!
    if (!this.keepAlive && typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }

    if (this.periodicCapabilityRefreshEnabled) {
      this.capabilityRefreshTimer = setInterval(() => {
        if (!this.running) return;
        void probeLocalWorkerCapabilitiesAsync(this.policy, {
          extraLabels: this.extraLabels,
          userHome: this.userHome,
          runtimeUnauthenticated: this.runtimeUnauthenticated,
        })
          .then((caps) => {
            this.capabilities = caps;
            for (const [drv, state] of Object.entries(caps.executorAuth ?? {})) {
              if (state === 'authenticated') this.runtimeUnauthenticated.delete(drv);
            }
          })
          .catch(() => undefined);
      }, 5 * 60 * 1000);
      if (typeof this.capabilityRefreshTimer.unref === 'function') {
        this.capabilityRefreshTimer.unref();
      }
    }

    this.cleanupTimer = setInterval(() => {
      if (!this.running) return;
      try {
        cleanupWorkerLocalDirs({ userHome: this.userHome, activeWorkDirs: this.activeWorkDirs });
      } catch {
        // ignore
      }
    }, 60 * 60 * 1000);
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref();
    }

    const schedulePoll = () => {
      if (!this.running) return;
      this.pollTimer = setTimeout(async () => {
        if (!this.running) return;
        try {
          // Dispatch concurrently up to `policy.maxConcurrency` without blocking poll loop (P1-06)
          while (this.running && this.reservedSlots < this.policy.maxConcurrency) {
            const gotJob = await this.pollOnce({ awaitCompletion: false });
            if (!gotJob) break;
          }
        } catch (err) {
          this.onLog(`[worker] poll warning: ${err instanceof Error ? err.message : String(err)}`);
        }
        schedulePoll();
      }, this.pollIntervalMs);
      if (!this.keepAlive && typeof this.pollTimer.unref === 'function') {
        this.pollTimer.unref();
      }
    };
    schedulePoll();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.running = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.capabilityRefreshTimer) {
      clearInterval(this.capabilityRefreshTimer);
      this.capabilityRefreshTimer = null;
    }
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    // P1-04: Abort all in-flight polls AND running jobs, then await both sets cleanly!
    for (const ac of this.activePollAbortControllers) {
      ac.abort(new Error('WORKER_SHUTDOWN: Worker 正在关闭。'));
    }
    for (const ac of this.activeAbortControllers) {
      ac.abort(new Error('WORKER_SHUTDOWN: Worker 正在关闭。'));
    }
    await Promise.allSettled([...this.inFlightPolls, ...this.inFlight]);
  }
}
