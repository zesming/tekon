import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';

import { assertNoUntrustedSymlinkAncestors } from './git-bundle-sync.js';

export type ContainerRuntimeKind = 'docker' | 'podman' | 'container';

export type ContainerUserNamespaceMode = 'direct' | 'rootless' | 'userns-remap' | 'unknown';

export interface ContainerRuntimeProbe {
  kind: ContainerRuntimeKind;
  available: boolean;
  version: string | null;
  /** User-namespace mapping mode detected from daemon info (`direct` = unremapped rootful host UIDs). */
  userNamespaceMode?: ContainerUserNamespaceMode;
  reason?: string;
}

export interface ContainerRuntimePreflight {
  available: boolean;
  preferredRuntime: ContainerRuntimeKind | null;
  runtimes: ContainerRuntimeProbe[];
  reason: string;
}

export interface HardenedContainerSpec {
  runtime: ContainerRuntimeKind;
  image: string;
  hostWorkspaceDir: string;
  command: string[];
  readOnlyWorkspace?: boolean;
  networkMode?: 'none' | 'restricted';
  memoryLimitMb?: number;
  cpuLimit?: number;
  pidsLimit?: number;
  /** Explicit allowlist of non-secret env vars to pass into container (NEVER inherits host env!). */
  env?: Record<string, string>;
  /**
   * Optional explicit `uid:gid` passed to `--user`.
   * - Apple `container`: defaults to non-root `'65534:65534'` so Linux `RLIMIT_NPROC` (`--ulimit nproc`)
   *   is genuinely enforced by the guest kernel (UID 0 is exempt from `RLIMIT_NPROC`!).
   * - Rootful unremapped (`userNamespaceMode === 'direct'`) Linux `docker`/`podman`: defaults to current
   *   non-root host `uid:gid` so `--cap-drop=ALL` can access `0700` host worktrees without root-owned files.
   * - Rootless / `userns-remap` / `unknown` Docker: never blindly injects host UID/GID.
   * - Rootless Podman: uses `--userns=keep-id` on Linux non-root hosts.
   */
  hostUidGid?: string | null;
  /**
   * User-namespace mapping mode of the target container daemon, auto-probed by
   * `detectContainerRuntimes()` / `resolveContainerRuntimeProbeOrThrow()`.
   */
  userNamespaceMode?: ContainerUserNamespaceMode;
  /** Optional host platform/uid/gid override for deterministic unit testing of Linux mapping branches. */
  hostIdentity?: { platform?: string; uid?: number; gid?: number };
}

const SAFE_UID_GID_RE = /^\d{1,10}:\d{1,10}$/u;
const MAX_POSIX_ID = 2_147_483_647;
const APPLE_CONTAINER_DEFAULT_NONROOT_UID_GID = '65534:65534';

/**
 * MF-2: Numerically parses and validates `uid:gid`:
 * - Rejects leading zeros (`00:0`, `000:1000`), non-integer or out-of-range IDs (> 2_147_483_647)
 * - When `forbidZeroUid` is true (Apple `container`), rejects numerical UID 0 so `RLIMIT_NPROC` applies!
 */
export function parseSafeUidGid(
  raw: string,
  options?: { forbidZeroUid?: boolean },
): string {
  const trimmed = raw.trim();
  if (!SAFE_UID_GID_RE.test(trimmed)) {
    throw new Error(`CONTAINER_INVALID_USER: 非法容器用户标识 '${raw}'。`);
  }
  const [uStr, gStr] = trimmed.split(':') as [string, string];
  const uid = Number(uStr);
  const gid = Number(gStr);
  if (
    !Number.isSafeInteger(uid) ||
    !Number.isSafeInteger(gid) ||
    uid < 0 ||
    gid < 0 ||
    uid > MAX_POSIX_ID ||
    gid > MAX_POSIX_ID ||
    String(uid) !== uStr ||
    String(gid) !== gStr
  ) {
    throw new Error(
      `CONTAINER_INVALID_USER: 容器用户标识 '${raw}' 超出合法范围或包含前导零。`,
    );
  }
  if (options?.forbidZeroUid && uid === 0) {
    throw new Error(
      `CONTAINER_INVALID_USER: Apple container 必须使用非零 UID（拒绝 '${raw}' 以确保 RLIMIT_NPROC 生效）。`,
    );
  }
  return `${uid}:${gid}`;
}

const SAFE_OCI_IMAGE_RE =
  /^[a-z0-9][a-z0-9._/-]{0,180}(?::[A-Za-z0-9._-]{1,64})?(?:@sha256:[a-f0-9]{64})?$/u;
const SAFE_ENV_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const FORBIDDEN_ENV_PREFIXES = [
  'TEKON_',
  'AWS_',
  'GOOGLE_',
  'GCP_',
  'AZURE_',
  'GH_',
  'GITHUB_',
  'OPENAI_',
  'ANTHROPIC_',
  'GEMINI_',
  'LARK_',
  'SSH_',
  'NPM_TOKEN',
  'DOCKER_',
];

function assertNoSymlinkPath(targetPath: string): string {
  assertNoUntrustedSymlinkAncestors(targetPath, {
    formatError: (cur) => `CONTAINER_SYMLINK_PATH: 拒绝挂载包含符号链接的宿主机路径 '${cur}'。`,
  });
  if (!existsSync(targetPath)) {
    throw new Error(`CONTAINER_WORKSPACE_MISSING: 宿主机工作区目录不存在 '${targetPath}'。`);
  }
  return realpathSync(targetPath);
}

const MANAGED_WORKER_WORK_DIR_RE = /^tekon-wexec-[a-zA-Z0-9_-]+-a[1-9]\d*-[0-9a-f]{8}$/u;

function isManagedWorkerJobWorkspace(realWs: string, realTekonRoot: string): boolean {
  const workPrefix = `${realTekonRoot}${sep}worker${sep}work${sep}`;
  if (!realWs.startsWith(workPrefix)) return false;
  const rel = realWs.slice(workPrefix.length);
  const parts = rel.split(sep);
  return (
    parts.length === 2 &&
    MANAGED_WORKER_WORK_DIR_RE.test(parts[0]!) &&
    parts[1] === 'workspace'
  );
}

/**
 * M3 Strong Sandbox: Rejects mounting filesystem root, user HOME root, or sensitive credential dirs!
 * Permits ONLY the exact per-job isolated code checkout leaf (`~/.tekon/worker/work/tekon-wexec-.../workspace`),
 * keeping `~/.tekon`, `hub/`, `worker/`, `work/`, `<workDir>/`, `git-dir/`, `storage/`, and `failed/` blocked.
 */
export function assertSafeContainerWorkspace(
  hostWorkspaceDir: string,
  options: { homeDir?: string } = {},
): string {
  const realWs = assertNoSymlinkPath(hostWorkspaceDir);
  const osHome = resolve(homedir());
  let realOsHome = osHome;
  try {
    realOsHome = realpathSync(osHome);
  } catch {
    // ignore
  }
  const extraHome = options.homeDir ? resolve(options.homeDir) : null;
  let realExtraHome = extraHome;
  if (extraHome) {
    try {
      realExtraHome = realpathSync(extraHome);
    } catch {
      // ignore
    }
  }
  const forbiddenExact = new Set(
    ['/', '/etc', '/var', '/usr', '/bin', '/sbin', '/System', osHome, realOsHome].concat(
      extraHome && realExtraHome ? [extraHome, realExtraHome] : [],
    ),
  );
  if (forbiddenExact.has(realWs)) {
    throw new Error(
      `CONTAINER_UNSAFE_MOUNT: 拒绝挂载高危根目录或用户主目录 '${realWs}' 至容器。`,
    );
  }
  const tekonRoots = new Set<string>([`${realOsHome}${sep}.tekon`]);
  if (realExtraHome) tekonRoots.add(`${realExtraHome}${sep}.tekon`);
  const sensitiveSubpaths = [
    `${realOsHome}${sep}.ssh`,
    `${realOsHome}${sep}.aws`,
    `${realOsHome}${sep}.gnupg`,
    `${realOsHome}${sep}.kube`,
    `${realOsHome}${sep}.config`,
    ...tekonRoots,
    '/var/run',
    '/etc',
  ];
  for (const s of sensitiveSubpaths) {
    if (realWs === s || realWs.startsWith(`${s}${sep}`)) {
      if (tekonRoots.has(s) && isManagedWorkerJobWorkspace(realWs, s)) {
        continue;
      }
      throw new Error(
        `CONTAINER_SENSITIVE_MOUNT: 拒绝挂载敏感凭据或系统目录 '${realWs}' 至容器。`,
      );
    }
  }
  return realWs;
}

export function assertSafeOciImage(image: string): string {
  const trimmed = image.trim();
  if (!trimmed || trimmed.startsWith('-') || trimmed.includes('..') || !SAFE_OCI_IMAGE_RE.test(trimmed)) {
    throw new Error(`CONTAINER_INVALID_IMAGE: 非法容器镜像名 '${image}'。`);
  }
  return trimmed;
}

export function parseContainerProbeOutput(
  kind: ContainerRuntimeKind,
  rawOut: string,
): {
  available: boolean;
  version: string | null;
  userNamespaceMode?: ContainerUserNamespaceMode;
  reason?: string;
} {
  const trimmed = rawOut.trim();
  if (!trimmed) {
    return {
      available: false,
      version: null,
      reason: `${kind} 探测返回空输出`,
    };
  }
  if (kind === 'container') {
    // MF-5: Require an EXPLICIT `status running` line — empty/unknown/stopped outputs MUST fail closed!
    if (/not running|stopped/iu.test(trimmed)) {
      return {
        available: false,
        version: null,
        userNamespaceMode: 'direct',
        reason: trimmed.split(/\r?\n/u)[0]?.slice(0, 120) || 'apiserver is not running',
      };
    }
    const statusMatch = /^\s*status\s+(\S+)/im.exec(trimmed);
    if (!statusMatch || statusMatch[1]!.toLowerCase() !== 'running') {
      return {
        available: false,
        version: null,
        userNamespaceMode: 'direct',
        reason: statusMatch
          ? `Apple container status is '${statusMatch[1]}' (expected 'running')`
          : 'Apple container 未返回明确的 running 状态',
      };
    }
    const verMatch =
      /^\s*server\.version\s+(\S+)/im.exec(trimmed) ??
      /^\s*client\.version\s+(\S+)/im.exec(trimmed);
    const ver = verMatch?.[1]?.slice(0, 64) || 'ready';
    return { available: true, version: ver, userNamespaceMode: 'direct' };
  }
  const firstLine = trimmed.split(/\r?\n/u)[0] ?? '';
  if (kind === 'docker') {
    const sepIdx = firstLine.indexOf('|');
    const verPart = sepIdx >= 0 ? firstLine.slice(0, sepIdx) : firstLine;
    const secPart = sepIdx >= 0 ? firstLine.slice(sepIdx + 1) : '';
    const ver = verPart.trim().slice(0, 64) || 'ready';
    const secTrim = secPart.trim();
    // MF-3 + R3-3 + R4-1: Slice after FIRST `|` only so trailing garbage like `27.1|["name=seccomp"]|broken`
    // is NEVER truncated before `JSON.parse`; strictly require non-empty string array else `unknown`!
    let userNamespaceMode: ContainerUserNamespaceMode = 'unknown';
    if (sepIdx >= 0 && secTrim.length > 0) {
      try {
        const parsedSec = JSON.parse(secTrim) as unknown;
        if (
          Array.isArray(parsedSec) &&
          parsedSec.length > 0 &&
          parsedSec.every((item): item is string => typeof item === 'string' && item.trim().length > 0)
        ) {
          if (parsedSec.some((item) => /\bname=rootless\b/iu.test(item))) {
            userNamespaceMode = 'rootless';
          } else if (parsedSec.some((item) => /\bname=userns\b/iu.test(item))) {
            userNamespaceMode = 'userns-remap';
          } else {
            userNamespaceMode = 'direct';
          }
        }
      } catch {
        userNamespaceMode = 'unknown';
      }
    }
    return { available: true, version: ver, userNamespaceMode };
  }
  if (kind === 'podman') {
    const sepIdx = firstLine.indexOf('|');
    const verPart = sepIdx >= 0 ? firstLine.slice(0, sepIdx) : firstLine;
    const rootlessPart = sepIdx >= 0 ? firstLine.slice(sepIdx + 1) : '';
    const ver = verPart.trim().slice(0, 64) || 'ready';
    const rl = rootlessPart.trim().toLowerCase();
    const userNamespaceMode: ContainerUserNamespaceMode =
      sepIdx < 0
        ? 'unknown'
        : rl === 'true'
          ? 'rootless'
          : rl === 'false'
            ? 'direct'
            : 'unknown';
    return { available: true, version: ver, userNamespaceMode };
  }
  return { available: true, version: firstLine.slice(0, 64) || 'ready', userNamespaceMode: 'unknown' };
}

const CONTAINER_PROBE_CANDIDATES: ReadonlyArray<{
  kind: ContainerRuntimeKind;
  bin: string;
  checkArgs: string[];
}> = [
  { kind: 'docker', bin: 'docker', checkArgs: ['info', '--format', '{{.ServerVersion}}|{{json .SecurityOptions}}'] },
  { kind: 'podman', bin: 'podman', checkArgs: ['info', '--format', '{{.Version.Version}}|{{.Host.Security.Rootless}}'] },
  { kind: 'container', bin: 'container', checkArgs: ['system', 'status'] },
];

/**
 * Honestly probes local container runtimes (`docker`, `podman`, Apple `container`).
 * NEVER fabricates availability when no runtime daemon is installed or reachable!
 */
export function detectContainerRuntimes(
  probeRunner?: (bin: string, args: string[]) => string,
): ContainerRuntimePreflight {
  const runtimes: ContainerRuntimeProbe[] = [];
  for (const c of CONTAINER_PROBE_CANDIDATES) {
    try {
      const out = probeRunner
        ? probeRunner(c.bin, c.checkArgs)
        : execFileSync(c.bin, c.checkArgs, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 2_500,
          });
      const parsed = parseContainerProbeOutput(c.kind, out);
      runtimes.push({
        kind: c.kind,
        available: parsed.available,
        version: parsed.version,
        ...(parsed.userNamespaceMode ? { userNamespaceMode: parsed.userNamespaceMode } : {}),
        ...(parsed.reason ? { reason: parsed.reason } : {}),
      });
    } catch (err) {
      runtimes.push({
        kind: c.kind,
        available: false,
        version: null,
        reason: err instanceof Error ? err.message.split(/\r?\n/u)[0]?.slice(0, 120) : 'unavailable',
      });
    }
  }
  const preferred = runtimes.find((r) => r.available)?.kind ?? null;
  return {
    available: preferred !== null,
    preferredRuntime: preferred,
    runtimes,
    reason: preferred
      ? `检测到可用容器强隔离运行时：${preferred}`
      : '本机未检测到可用的 Docker / Podman / Apple container 运行时（容器强隔离模式将按 fail-closed 拒绝降级执行）。',
  };
}

let cachedPreflight: { value: ContainerRuntimePreflight; expiresAt: number } | null = null;
const PREFLIGHT_CACHE_TTL_MS = 30_000;

/**
 * Non-blocking cached container runtime preflight for HTTP RPC paths so the event loop is never blocked.
 */
export async function detectContainerRuntimesAsync(options?: {
  forceRefresh?: boolean;
}): Promise<ContainerRuntimePreflight> {
  if (!options?.forceRefresh && cachedPreflight && Date.now() < cachedPreflight.expiresAt) {
    return cachedPreflight.value;
  }
  const runtimes = await Promise.all(
    CONTAINER_PROBE_CANDIDATES.map(
      (c) =>
        new Promise<ContainerRuntimeProbe>((resolveProbe) => {
          execFile(
            c.bin,
            c.checkArgs,
            { encoding: 'utf8', timeout: 2_500, maxBuffer: 256 * 1024 },
            (err, stdout) => {
              if (err) {
                resolveProbe({
                  kind: c.kind,
                  available: false,
                  version: null,
                  reason: err.message.split(/\r?\n/u)[0]?.slice(0, 120) || 'unavailable',
                });
              } else {
                const parsed = parseContainerProbeOutput(c.kind, String(stdout ?? ''));
                resolveProbe({
                  kind: c.kind,
                  available: parsed.available,
                  version: parsed.version,
                  ...(parsed.userNamespaceMode ? { userNamespaceMode: parsed.userNamespaceMode } : {}),
                  ...(parsed.reason ? { reason: parsed.reason } : {}),
                });
              }
            },
          );
        }),
    ),
  );
  const preferred = runtimes.find((r) => r.available)?.kind ?? null;
  const value: ContainerRuntimePreflight = {
    available: preferred !== null,
    preferredRuntime: preferred,
    runtimes,
    reason: preferred
      ? `检测到可用容器强隔离运行时：${preferred}`
      : '本机未检测到可用的 Docker / Podman / Apple container 运行时（容器强隔离模式将按 fail-closed 拒绝降级执行）。',
  };
  cachedPreflight = { value, expiresAt: Date.now() + PREFLIGHT_CACHE_TTL_MS };
  return value;
}

export interface ContainerExecutionResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  cancelled: boolean;
  timedOut: boolean;
  binary: ContainerRuntimeKind;
  args: string[];
}

export type ContainerExecutionRunner = (
  spec: HardenedContainerSpec,
  options?: {
    stdinText?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
) => Promise<ContainerExecutionResult>;

const MAX_CONTAINER_CAPTURE_BYTES = 4 * 1024 * 1024;

/**
 * Executes a workload inside a hardened OCI container using `buildHardenedContainerArgs()`.
 * Passes optional prompt via stdin (`-i`), enforces bounded stdout/stderr, and terminates cleanly on abort/timeout.
 */
export async function executeInHardenedContainer(
  spec: HardenedContainerSpec,
  options: {
    stdinText?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    onOutputLine?: (stream: 'stdout' | 'stderr', line: string) => void;
    onOutputChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
    onOutputActivity?: () => void;
  } = {},
): Promise<ContainerExecutionResult> {
  const built = buildHardenedContainerArgs(spec);
  const finalArgs = options.stdinText !== undefined ? [built.args[0]!, '-i', ...built.args.slice(1)] : built.args;

  return new Promise<ContainerExecutionResult>((resolveExec, rejectExec) => {
    if (options.signal?.aborted) {
      resolveExec({
        exitCode: null,
        stdout: '',
        stderr: 'aborted before container spawn',
        cancelled: true,
        timedOut: false,
        binary: built.binary,
        args: finalArgs,
      });
      return;
    }

    const child = spawn(built.binary, finalArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      // Strip sensitive host environment when spawning runtime CLI; keep minimal PATH/HOME/DOCKER_HOST
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
        ...(process.env.CONTAINER_HOST ? { CONTAINER_HOST: process.env.CONTAINER_HOST } : {}),
      },
    });

    let stdout = '';
    let stderr = '';
    let cancelled = false;
    let timedOut = false;

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      const hard = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1500);
      hard.unref();
    };

    const onAbort = () => {
      cancelled = true;
      killChild();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | null = null;
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, options.timeoutMs);
      timer.unref();
    }

    const MAX_LINE_BUF_CHARS = 16 * 1024;
    let stdoutLineBuf = '';
    let stderrLineBuf = '';
    let suppressStdoutOversized = false;
    let suppressStderrOversized = false;
    const emitLines = (stream: 'stdout' | 'stderr', chunkText: string) => {
      if (options.onOutputChunk) {
        options.onOutputChunk(stream, chunkText);
        return;
      }
      if (!options.onOutputLine) return;
      const isStdout = stream === 'stdout';
      let suppressed = isStdout ? suppressStdoutOversized : suppressStderrOversized;
      let buf = isStdout ? stdoutLineBuf : stderrLineBuf;
      let combined = buf + chunkText;
      const parts = combined.split(/\r?\n/u);
      let tail = parts.pop() ?? '';
      for (const line of parts) {
        if (suppressed) {
          // Discard remainder of the already-suppressed runaway line; reset on real newline!
          suppressed = false;
          continue;
        }
        if (line.trim()) options.onOutputLine(stream, line.slice(0, MAX_LINE_BUF_CHARS));
      }
      if (suppressed) {
        tail = '';
      } else if (tail.length > MAX_LINE_BUF_CHARS) {
        // NEVER slice an unterminated long line into fake separate lines! Emit ONE safe placeholder
        // and suppress the rest of this single runaway line until a real `\n` arrives.
        options.onOutputLine(stream, '[REDACTED:OVERSIZED_UNTERMINATED_LINE]');
        tail = '';
        suppressed = true;
      }
      if (isStdout) {
        stdoutLineBuf = tail;
        suppressStdoutOversized = suppressed;
      } else {
        stderrLineBuf = tail;
        suppressStderrOversized = suppressed;
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      try {
        options.onOutputActivity?.();
      } catch {
        // ignore
      }
      const text = chunk.toString('utf8');
      emitLines('stdout', text);
      if (stdout.length < MAX_CONTAINER_CAPTURE_BYTES) {
        stdout += text.slice(0, MAX_CONTAINER_CAPTURE_BYTES - stdout.length);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      try {
        options.onOutputActivity?.();
      } catch {
        // ignore
      }
      const text = chunk.toString('utf8');
      emitLines('stderr', text);
      if (stderr.length < MAX_CONTAINER_CAPTURE_BYTES) {
        stderr += text.slice(0, MAX_CONTAINER_CAPTURE_BYTES - stderr.length);
      }
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      rejectExec(err);
    });

    child.on('close', (code) => {
      if (!options.onOutputChunk && options.onOutputLine) {
        if (!suppressStdoutOversized && stdoutLineBuf.trim()) options.onOutputLine('stdout', stdoutLineBuf);
        if (!suppressStderrOversized && stderrLineBuf.trim()) options.onOutputLine('stderr', stderrLineBuf);
      }
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolveExec({
        exitCode: code,
        stdout,
        stderr,
        cancelled,
        timedOut,
        binary: built.binary,
        args: finalArgs,
      });
    });

    if (options.stdinText !== undefined) {
      child.stdin.write(options.stdinText, 'utf8');
    }
    child.stdin.end();
  });
}

/**
 * Builds strict OCI hardened container CLI arguments:
 * - `--rm`
 * - `--network=none` by default
 * - `--read-only` rootfs + bounded `noexec,nosuid` `/tmp` tmpfs
 * - `--cap-drop=ALL` & `--security-opt=no-new-privileges:true`
 * - `--pids-limit`, `--memory`, `--cpus`
 * - Validated single workspace bind mount (`/workspace:ro` or `:rw`) — ZERO host credential mounts!
 */
export function buildHardenedContainerArgs(spec: HardenedContainerSpec): {
  binary: ContainerRuntimeKind;
  args: string[];
  realWorkspaceDir: string;
} {
  const image = assertSafeOciImage(spec.image);
  const realWorkspaceDir = assertSafeContainerWorkspace(spec.hostWorkspaceDir);
  if (!Array.isArray(spec.command) || spec.command.length === 0) {
    throw new Error('CONTAINER_COMMAND_REQUIRED: 容器执行命令不能为空。');
  }

  const memMb = Math.max(128, Math.min(16_384, Math.floor(spec.memoryLimitMb ?? 2048)));
  const cpus = Math.max(0.25, Math.min(16, spec.cpuLimit ?? 2));
  const pids = Math.max(32, Math.min(2048, Math.floor(spec.pidsLimit ?? 256)));
  const mountMode = spec.readOnlyWorkspace === true ? 'ro' : 'rw';
  const isAppleContainer = spec.runtime === 'container';
  const networkFlag =
    spec.networkMode === 'restricted' ? (isAppleContainer ? 'default' : 'bridge') : 'none';

  const args: string[] = [
    'run',
    '--rm',
    '--init',
    `--network=${networkFlag}`,
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=256m',
    '--cap-drop=ALL',
  ];

  if (isAppleContainer) {
    // MF-2: Apple `container` isolates in a hardware Virtualization.framework Linux microVM and uses
    // `--ulimit nproc` (no `--pids-limit`). Linux exempts real UID 0 from `RLIMIT_NPROC`, so we
    // ALWAYS enforce a canonically validated non-root `--user` (default `65534:65534`, rejecting UID 0
    // including leading zeros like `00:0`) so `RLIMIT_NPROC` is genuinely enforced by the guest kernel!
    const appleUser = parseSafeUidGid(
      spec.hostUidGid ?? APPLE_CONTAINER_DEFAULT_NONROOT_UID_GID,
      { forbidZeroUid: true },
    );
    const appleCpus = Math.max(1, Math.round(cpus));
    args.push(
      '--user',
      appleUser,
      '--ulimit',
      `nproc=${pids}:${pids}`,
      `--memory=${memMb}m`,
      `--cpus=${appleCpus}`,
    );
  } else {
    args.push(
      '--security-opt=no-new-privileges:true',
      `--pids-limit=${pids}`,
      `--memory=${memMb}m`,
      `--cpus=${cpus}`,
    );
    // MF-3: Strictly distinguish direct rootful, rootless, userns-remap, and unknown daemons!
    const effPlatform = spec.hostIdentity?.platform ?? process.platform;
    const effUid =
      spec.hostIdentity?.uid ??
      (typeof process.getuid === 'function' ? process.getuid() : undefined);
    const effGid =
      spec.hostIdentity?.gid ??
      (typeof process.getgid === 'function' ? process.getgid() : undefined);
    const hostNonRootUidGid =
      effPlatform === 'linux' &&
      typeof effUid === 'number' &&
      typeof effGid === 'number' &&
      effUid > 0
        ? parseSafeUidGid(`${effUid}:${effGid}`)
        : null;

    if (spec.hostUidGid !== undefined) {
      if (spec.hostUidGid !== null) {
        args.push('--user', parseSafeUidGid(spec.hostUidGid));
      }
    } else if (spec.runtime === 'podman') {
      if (spec.userNamespaceMode === 'rootless' && hostNonRootUidGid) {
        args.push('--userns=keep-id');
      } else if (spec.userNamespaceMode === 'direct' && hostNonRootUidGid) {
        args.push('--user', hostNonRootUidGid);
      }
    } else if (spec.runtime === 'docker') {
      // ONLY auto-inject host `--user uid:gid` when daemon is confirmed `userNamespaceMode === 'direct'`
      // (unremapped rootful Docker). Rootless, userns-remap, and unknown daemons are NEVER blindly injected!
      if (spec.userNamespaceMode === 'direct' && hostNonRootUidGid) {
        args.push('--user', hostNonRootUidGid);
      }
    }
  }

  args.push('-v', `${realWorkspaceDir}:/workspace:${mountMode}`, '-w', '/workspace');

  // Explicitly allowlisted non-secret env vars only (NEVER inherit host process.env!)
  if (spec.env) {
    for (const [k, v] of Object.entries(spec.env)) {
      if (!SAFE_ENV_KEY_RE.test(k)) {
        throw new Error(`CONTAINER_INVALID_ENV_KEY: 非法容器环境变量名 '${k}'。`);
      }
      if (FORBIDDEN_ENV_PREFIXES.some((p) => k.startsWith(p))) {
        throw new Error(
          `CONTAINER_FORBIDDEN_ENV: 禁止向容器透传高敏宿主环境变量 '${k}'。`,
        );
      }
      args.push('-e', `${k}=${v}`);
    }
  }

  args.push(image, ...spec.command);
  return { binary: spec.runtime, args, realWorkspaceDir };
}

/**
 * Fail-closed preflight guard returning the full resolved runtime probe (including `isRootless`)
 * for Worker `sandboxMode === 'container'`. NEVER silently downgrades to host-process execution!
 */
export function resolveContainerRuntimeProbeOrThrow(
  preferred: 'auto' | ContainerRuntimeKind = 'auto',
  probeRunner?: (bin: string, args: string[]) => string,
): ContainerRuntimeProbe {
  const preflight = detectContainerRuntimes(probeRunner);
  if (preferred === 'auto') {
    const match = preflight.runtimes.find((r) => r.available);
    if (!match) {
      throw new Error(`CONTAINER_RUNTIME_UNAVAILABLE: ${preflight.reason}`);
    }
    return match;
  }
  const match = preflight.runtimes.find((r) => r.kind === preferred && r.available);
  if (!match) {
    throw new Error(
      `CONTAINER_RUNTIME_UNAVAILABLE: 指定容器运行时 '${preferred}' 不可用，拒绝静默降级至宿主机进程。`,
    );
  }
  return match;
}

/**
 * Fail-closed preflight guard for Worker `sandboxMode === 'container'`.
 * NEVER silently downgrades to host-process execution!
 */
export function resolveContainerRuntimeOrThrow(
  preferred: 'auto' | ContainerRuntimeKind = 'auto',
  probeRunner?: (bin: string, args: string[]) => string,
): ContainerRuntimeKind {
  return resolveContainerRuntimeProbeOrThrow(preferred, probeRunner).kind;
}
