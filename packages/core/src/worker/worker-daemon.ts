import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { arch as osArch, hostname as osHostname, platform as osPlatform, tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensurePrivateDir, resolveTekonHome } from '../hub/hub-db.js';
import {
  probeAcpAgentSync,
  resolveDefaultAcpAgentSpec,
} from '../runtime/acp-adapter.js';
import { createProviderAdapterResolver } from '../runtime/provider-resolver.js';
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
import { verifyAndExtractGitBundle } from './git-bundle-sync.js';
import {
  assertJobAllowedByWorkerPolicy,
  loadWorkerLocalPolicy,
  summarizeWorkerPolicy,
  type PersistedEnrollmentConstraints,
  type WorkerLocalPolicy,
} from './worker-policy.js';
import type { WorkerCapabilities } from './worker-registry.js';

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
  extra?: Record<string, unknown>;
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

  return {
    executors: [...new Set(executors)],
    models: {},
    tools: filteredTools,
    capabilities,
    hasGui,
    computerUse: hasGui && filteredTools.includes('xcrun'),
    labels,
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

    const workDir = mkdtempSync(join(options.workRoot ?? tmpdir(), `tekon-wexec-${job.jobId}-`));
    try {
      let workspacePath = workDir;
      // P0-06 + P1-16: Cross-device verified Git bundle transfer — FAIL CLOSED when `hasGitBundle === true`!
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
        const extracted = verifyAndExtractGitBundle({
          bundlePath: incomingPath,
          destDir: join(workDir, 'repo'),
          expectedSha256: fetched.sha256,
          expectedHeadCommit:
            typeof job.payload.sourceCommit === 'string' && job.payload.sourceCommit.trim()
              ? job.payload.sourceCommit.trim()
              : fetched.headCommit,
        });
        workspacePath = extracted.destDir;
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
      }

      const effectiveReadOnly =
        options.policy.readOnly || options.policy.sandboxMode === 'read-only' || !job.requiresWrite;

      if (options.policy.sandboxMode === 'container') {
        // M3 Strong Sandbox (P0-MF1): Execute strictly INSIDE the hardened OCI container — NEVER fall through to host process!
        const runtimeProbe = resolveContainerRuntimeProbeOrThrow(
          options.policy.containerRuntime ?? 'auto',
          options.containerProbeRunner,
        );
        const runtimeKind = runtimeProbe.kind;
        const safeWs = assertSafeContainerWorkspace(workspacePath);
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
          },
        );
        if (containerRes.cancelled || job.signal.aborted) {
          throw new Error('WORKER_JOB_ABORTED: 容器任务在执行期间被中断。');
        }
        if (containerRes.timedOut) {
          throw new Error('CONTAINER_EXEC_TIMEOUT: 容器强沙箱任务执行超时。');
        }
        if (containerRes.exitCode !== 0) {
          throw new Error(
            `CONTAINER_EXEC_FAILED: 容器执行失败 (exit=${containerRes.exitCode}): ${containerRes.stderr.trim().slice(0, 400)}`,
          );
        }
        const outText = containerRes.stdout.trim();
        if (!outText) {
          throw new Error(`CONTAINER_EXEC_EMPTY: 容器内执行器 ${driver} 未返回有效输出。`);
        }
        return {
          summary: outText.slice(0, 600),
          documentContent: outText,
          extra: {
            sandboxMode: 'container',
            containerRuntime: runtimeKind,
            readOnlyWorkspace: effectiveReadOnly,
          },
        };
      }

      const resolver = createProviderAdapterResolver({
        repoPath: workspacePath,
        defaultDriver: driver,
        userHome: options.userHome,
      });
      const resolved = resolver.resolve(driver);

      const roleId = typeof job.payload.roleId === 'string' ? job.payload.roleId : 'worker';
      const outputDir = join(workDir, 'output');
      ensurePrivateDir(outputDir);
      const commandPolicy = commandPolicySchema.parse({
        allow: [],
        deny: [],
        requiresHumanApproval: [],
        cwdScope: [workspacePath],
        network: 'disabled',
      });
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
          baseHead: 'HEAD',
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
        providerOverrides: {
          model: typeof job.payload.model === 'string' ? job.payload.model : undefined,
          effort: typeof job.payload.effort === 'string' ? job.payload.effort : undefined,
        },
      });

      if (job.signal.aborted) {
        throw new Error('WORKER_JOB_ABORTED: 任务在执行期间被中断。');
      }
      if (result.exitCode !== 0) {
        throw new Error(
          result.diagnostic?.message || `执行器 ${driver} 退出码非零 (${result.exitCode})`,
        );
      }
      let text = result.assistantText?.trim() || '';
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
      if (!text) {
        throw new Error(`执行器 ${driver} 未返回任何有效输出。`);
      }
      return {
        summary: text.slice(0, 600),
        documentContent: text,
      };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  };
}

export interface TekonWorkerDaemonOptions {
  credentials: SavedWorkerCredentials;
  policy?: WorkerLocalPolicy;
  capabilities?: WorkerCapabilities;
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
  private readonly capabilities: WorkerCapabilities;
  private readonly heartbeatIntervalMs: number;
  private readonly pollIntervalMs: number;
  private readonly leaseRenewIntervalMs: number;
  private readonly keepAlive: boolean;
  private readonly doFetch: typeof fetch;
  private readonly executeJobFn: (input: WorkerJobExecutionInput) => Promise<WorkerJobExecutionOutput>;
  private readonly onLog: (line: string) => void;

  private running = false;
  private stopped = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private reservedSlots = 0;
  private inFlight = new Set<Promise<void>>();
  private inFlightPolls = new Set<Promise<void>>();
  private activePollAbortControllers = new Set<AbortController>();
  private activeAbortControllers = new Set<AbortController>();
  private consumedLeases = new Set<string>();

  constructor(options: TekonWorkerDaemonOptions) {
    this.creds = options.credentials;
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
    this.capabilities =
      options.capabilities ??
      probeLocalWorkerCapabilities(this.policy, { userHome: options.userHome });
    this.heartbeatIntervalMs = Math.max(1_000, options.heartbeatIntervalMs ?? 10_000);
    this.pollIntervalMs = Math.max(100, options.pollIntervalMs ?? 1_500);
    this.leaseRenewIntervalMs = Math.max(200, options.leaseRenewIntervalMs ?? 8_000);
    this.keepAlive = options.keepAlive ?? false;
    this.doFetch = options.fetchFn ?? fetch;
    this.onLog = options.onLog ?? (() => undefined);
    this.executeJobFn =
      options.executeJob ??
      createProductionWorkerExecutor({
        policy: this.policy,
        userHome: options.userHome,
        fetchGitBundle: (job) => this.fetchJobGitBundle(job),
      });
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
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let verifiedJobId: string | null = null;
    let verifiedLeaseId: string | null = null;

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
      verifiedLeaseId = env.leaseId;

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
      const startBody = (await startResp.json().catch(() => ({}))) as { leaseExpiresAt?: string };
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
              this.onLog(`[worker] lease renewal rejected (${r.status}) for ${env.jobId}, aborting`);
              abortController.abort(new Error(`WORKER_LEASE_LOST: 续租被拒 (${r.status})`));
              return;
            }
            const rb = (await r.json().catch(() => ({}))) as { leaseExpiresAt?: string };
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

      const output = await this.executeJobFn({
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
      });

      if (abortController.signal.aborted) {
        throw new Error('WORKER_JOB_ABORTED: 任务因租约失效或停机被中止，放弃提交。');
      }

      // P1-11: Upload binary evidence ONCE via /api/worker/job/artifact and send ONLY artifactIds on complete!
      const artifactIds: string[] = [];
      for (const ev of output.evidenceFiles ?? []) {
        const upResp = await this.doFetch(`${this.hubBaseUrl}/api/worker/job/artifact`, {
          method: 'POST',
          redirect: 'error',
          headers: this.headers(),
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

      const completeResp = await this.doFetch(`${this.hubBaseUrl}/api/worker/job/complete`, {
        method: 'POST',
        redirect: 'error',
        headers: this.headers(),
        body: JSON.stringify({
          jobId: env.jobId,
          workerId: this.creds.workerId,
          leaseId: env.leaseId,
          status: 'completed',
          result: {
            summary: output.summary,
            documentContent: output.documentContent,
            artifactIds,
            executorIdentity: `worker:${this.creds.name} (${osPlatform()}/${osArch()})`,
            ...(output.extra ?? {}),
          },
        }),
      });
      if (!completeResp.ok) {
        const compErr = (await completeResp.json().catch(() => ({}))) as { error?: { message?: string } };
        throw new Error(
          compErr.error?.message || `WORKER_COMPLETE_REJECTED: 提交完成状态被拒 (HTTP ${completeResp.status})`,
        );
      }
      this.onLog(`[worker] completed job ${env.jobId} (${env.nodeId})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.onLog(`[worker] failed job ${verifiedJobId ?? 'unknown'}: ${msg}`);
      // Only report failure if we actually verified the envelope & lease isn't already lost/rejected on start
      if (
        verifiedJobId &&
        verifiedLeaseId &&
        !msg.startsWith('WORKER_LEASE_START_REJECTED') &&
        !msg.startsWith('WORKER_LEASE_ALREADY_STARTED') &&
        !msg.startsWith('WORKER_LEASE_LOST') &&
        !msg.startsWith('WORKER_COMPLETE_REJECTED')
      ) {
        try {
          await this.doFetch(`${this.hubBaseUrl}/api/worker/job/complete`, {
            method: 'POST',
            redirect: 'error',
            headers: this.headers(),
            body: JSON.stringify({
              jobId: verifiedJobId,
              workerId: this.creds.workerId,
              leaseId: verifiedLeaseId,
              status: 'failed',
              errorMessage: msg,
            }),
          });
        } catch {
          // Best-effort failure report; Hub lease sweeper will mark interrupted if unreachable.
        }
      }
    } finally {
      if (renewTimer) clearInterval(renewTimer);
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
      await this.sendHeartbeat();
    } catch (err) {
      // P1-05: Roll back `running` cleanly on startup heartbeat failure so caller can retry!
      this.running = false;
      throw err;
    }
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
