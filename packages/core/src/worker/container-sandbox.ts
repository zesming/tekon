import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';

export type ContainerRuntimeKind = 'docker' | 'podman' | 'container';

export interface ContainerRuntimeProbe {
  kind: ContainerRuntimeKind;
  available: boolean;
  version: string | null;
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

const OS_MOUNT_SYMLINKS = new Set(['/var', '/tmp', '/etc']);

function assertNoSymlinkPath(targetPath: string): string {
  let cur = resolve(targetPath);
  const visited = new Set<string>();
  while (!visited.has(cur)) {
    visited.add(cur);
    if (!OS_MOUNT_SYMLINKS.has(cur) && existsSync(cur)) {
      if (lstatSync(cur).isSymbolicLink()) {
        throw new Error(`CONTAINER_SYMLINK_PATH: 拒绝挂载包含符号链接的宿主机路径 '${cur}'。`);
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!existsSync(targetPath)) {
    throw new Error(`CONTAINER_WORKSPACE_MISSING: 宿主机工作区目录不存在 '${targetPath}'。`);
  }
  return realpathSync(targetPath);
}

/**
 * M3 Strong Sandbox: Rejects mounting filesystem root, user HOME root, or sensitive credential dirs!
 */
export function assertSafeContainerWorkspace(hostWorkspaceDir: string): string {
  const realWs = assertNoSymlinkPath(hostWorkspaceDir);
  const home = resolve(homedir());
  let realHome = home;
  try {
    realHome = realpathSync(home);
  } catch {
    // ignore
  }
  const forbiddenExact = new Set(['/', '/etc', '/var', '/usr', '/bin', '/sbin', '/System', home, realHome]);
  if (forbiddenExact.has(realWs)) {
    throw new Error(
      `CONTAINER_UNSAFE_MOUNT: 拒绝挂载高危根目录或用户主目录 '${realWs}' 至容器。`,
    );
  }
  const sensitiveSubpaths = [
    `${realHome}${sep}.ssh`,
    `${realHome}${sep}.tekon`,
    `${realHome}${sep}.aws`,
    `${realHome}${sep}.gnupg`,
    `${realHome}${sep}.kube`,
    `${realHome}${sep}.config`,
    '/var/run',
    '/etc',
  ];
  for (const s of sensitiveSubpaths) {
    if (realWs === s || realWs.startsWith(`${s}${sep}`)) {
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

/**
 * Honestly probes local container runtimes (`docker`, `podman`, Apple `container`).
 * NEVER fabricates availability when no runtime daemon is installed or reachable!
 */
export function detectContainerRuntimes(
  probeRunner?: (bin: string, args: string[]) => string,
): ContainerRuntimePreflight {
  const candidates: Array<{ kind: ContainerRuntimeKind; bin: string; checkArgs: string[] }> = [
    { kind: 'docker', bin: 'docker', checkArgs: ['info', '--format', '{{.ServerVersion}}'] },
    { kind: 'podman', bin: 'podman', checkArgs: ['info', '--format', '{{.Version.Version}}'] },
    { kind: 'container', bin: 'container', checkArgs: ['--version'] },
  ];
  const runtimes: ContainerRuntimeProbe[] = [];
  for (const c of candidates) {
    try {
      const out = probeRunner
        ? probeRunner(c.bin, c.checkArgs)
        : execFileSync(c.bin, c.checkArgs, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 2_500,
          });
      const ver = out.trim().split(/\r?\n/u)[0]?.slice(0, 64) || 'ready';
      runtimes.push({ kind: c.kind, available: true, version: ver });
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
  const candidates: Array<{ kind: ContainerRuntimeKind; bin: string; checkArgs: string[] }> = [
    { kind: 'docker', bin: 'docker', checkArgs: ['info', '--format', '{{.ServerVersion}}'] },
    { kind: 'podman', bin: 'podman', checkArgs: ['info', '--format', '{{.Version.Version}}'] },
    { kind: 'container', bin: 'container', checkArgs: ['--version'] },
  ];
  const runtimes = await Promise.all(
    candidates.map(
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
                const ver = String(stdout ?? '').trim().split(/\r?\n/u)[0]?.slice(0, 64) || 'ready';
                resolveProbe({ kind: c.kind, available: true, version: ver });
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

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_CONTAINER_CAPTURE_BYTES) {
        stdout += chunk.toString('utf8').slice(0, MAX_CONTAINER_CAPTURE_BYTES - stdout.length);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_CONTAINER_CAPTURE_BYTES) {
        stderr += chunk.toString('utf8').slice(0, MAX_CONTAINER_CAPTURE_BYTES - stderr.length);
      }
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      rejectExec(err);
    });

    child.on('close', (code) => {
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
  const networkFlag = spec.networkMode === 'restricted' ? 'bridge' : 'none';

  const args: string[] = [
    'run',
    '--rm',
    '--init',
    `--network=${networkFlag}`,
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=256m',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    `--pids-limit=${pids}`,
    `--memory=${memMb}m`,
    `--cpus=${cpus}`,
    '-v',
    `${realWorkspaceDir}:/workspace:${mountMode}`,
    '-w',
    '/workspace',
  ];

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
 * Fail-closed preflight guard for Worker `sandboxMode === 'container'`.
 * NEVER silently downgrades to host-process execution!
 */
export function resolveContainerRuntimeOrThrow(
  preferred: 'auto' | ContainerRuntimeKind = 'auto',
  probeRunner?: (bin: string, args: string[]) => string,
): ContainerRuntimeKind {
  const preflight = detectContainerRuntimes(probeRunner);
  if (preferred === 'auto') {
    if (!preflight.preferredRuntime) {
      throw new Error(
        `CONTAINER_RUNTIME_UNAVAILABLE: ${preflight.reason}`,
      );
    }
    return preflight.preferredRuntime;
  }
  const match = preflight.runtimes.find((r) => r.kind === preferred && r.available);
  if (!match) {
    throw new Error(
      `CONTAINER_RUNTIME_UNAVAILABLE: 指定容器运行时 '${preferred}' 不可用，拒绝静默降级至宿主机进程。`,
    );
  }
  return preferred;
}
