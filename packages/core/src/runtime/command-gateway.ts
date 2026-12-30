import { randomUUID } from 'node:crypto';
import {
  createWriteStream,
  lstatSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import type { Transform, Writable } from 'node:stream';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import type { CommandInvocation } from '../types/domain.js';
import type { CommandPolicy } from '../types/config.js';
import type { TekonRepositories } from '../db/repositories.js';
import type { SubprocessRegistry } from '../session/subprocess-registry.js';
import {
  createSecretRedactionTransform,
  redactSecrets,
} from '../security/secrets.js';

export type SpawnImpl = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: 'pipe';
    detached: true;
  },
) => ChildProcessWithoutNullStreams;

export type CommandGatewayResult =
  | {
      status: 'executed';
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      timedOut: boolean;
      stdoutPath: string;
      stderrPath: string;
      progressPath?: string;
      timeoutReason?: 'total' | 'no-progress';
      durationMs: number;
    }
  | {
      status: 'rejected';
      reason: string;
      cancelled?: boolean;
      /** errno code of a spawn failure, e.g. ENOENT when the tool is missing. */
      errorCode?: string;
    }
  | { status: 'blocked-for-approval'; decisionId: string };

export interface CommandGatewayRunInput {
  command: CommandInvocation;
  cwd: string;
  policy: CommandPolicy;
  outputDir?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  envMode?: CommandEnvironmentMode;
  stdin?: string;
  runId?: string;
  nodeId?: string;
  progressIntervalMs?: number;
  noProgressTimeoutMs?: number;
  /**
   * 取消信号（阶段 1 取消传播链，设计 §2.8）。abort 时向子进程发送 SIGKILL；
   * 若 spawn 前信号已 aborted，则不起进程，直接返回带 `cancelled: true` 的 rejected 结果。
   */
  signal?: AbortSignal;
  /** 子进程注册表；与 registryKey 同时传入时，spawn 后注册、actual close 时注销。 */
  registry?: SubprocessRegistry;
  /** 注册表 key；生产后台使用 Job ID 隔离执行代次。 */
  registryKey?: string;
  /** 经脱敏后的增量行回调（按行切分，非空行推送）。 */
  onOutputLine?: (event: {
    stream: 'stdout' | 'stderr';
    line: string;
    timestamp: string;
  }) => void;
  onOutputActivity?: () => void;
}

export type CommandEnvironmentMode = 'safe-default' | 'inherit' | 'exact';

export interface CommandGateway {
  run(input: CommandGatewayRunInput): Promise<CommandGatewayResult>;
}

export function createCommandGateway(
  options: {
    repositories?: TekonRepositories;
    spawnImpl?: SpawnImpl;
  } = {},
): CommandGateway {
  const spawnImpl = options.spawnImpl ?? spawn;

  return {
    async run(input) {
      const rejection = evaluateCommandPolicy(
        input.command,
        input.policy,
        input.cwd,
      );
      if (rejection) {
        return { status: 'rejected', reason: rejection };
      }

      if (matchesAny(input.command, input.policy.requiresHumanApproval ?? [])) {
        if (!options.repositories || !input.runId || !input.nodeId) {
          return {
            status: 'rejected',
            reason: 'human approval requires repository and run context',
          };
        }

        const decisionId = `decision_${randomUUID()}`;
        await options.repositories.createHumanDecision({
          id: decisionId,
          runId: input.runId,
          nodeId: input.nodeId,
          status: 'pending',
          note: `Command requires approval: ${formatRedactedCommand(input.command)}`,
          createdAt: new Date().toISOString(),
        });
        return { status: 'blocked-for-approval', decisionId };
      }

      return runProcess({
        command: input.command,
        cwd: input.cwd,
        env: buildChildEnv({ env: input.env, envMode: input.envMode }),
        outputDir: input.outputDir ?? join(input.cwd, '.tekon', 'command-logs'),
        timeoutMs: input.timeoutMs ?? 60_000,
        progressIntervalMs: input.progressIntervalMs ?? 60_000,
        noProgressTimeoutMs: input.noProgressTimeoutMs,
        stdin: input.stdin,
        spawnImpl,
        signal: input.signal,
        registry: input.registry,
        registryKey: input.registryKey,
        onOutputLine: input.onOutputLine,
        onOutputActivity: input.onOutputActivity,
      });
    },
  };
}

/**
 * PD-04：单一命令裁决函数，Gateway 执行与 CLI preflight 共用同一判定，
 * 避免"预检 resolved、运行时被拒"的双标。返回 null 表示放行，否则为拒绝原因。
 */
export function evaluateCommandPolicy(
  command: CommandInvocation,
  policy: CommandPolicy,
  cwd: string,
): string | null {
  return validateCommand(command, cwd, policy);
}

/**
 * 10a-2：审批维度判定（evaluateCommandPolicy 不评估 requiresHumanApproval，
 * 审批检查在 gateway.run 内）。导出供 preflight 复用，禁止另写一份导致
 * 预检与运行期的审批结论漂移。返回 true 表示该命令需人工审批。
 */
export function requiresApproval(
  command: CommandInvocation,
  policy: CommandPolicy,
): boolean {
  return matchesAny(command, policy.requiresHumanApproval ?? []);
}

function validateCommand(
  command: CommandInvocation,
  cwd: string,
  policy: CommandPolicy,
): string | null {
  if (
    hasShellMetacharacters(command.tool) ||
    command.args.some(isShellControlToken)
  ) {
    return 'shell metacharacters are not allowed in argv commands';
  }

  if (
    hasPathSeparator(command.tool) &&
    !policy.allow.some((entry) => entry.tool === command.tool)
  ) {
    return 'path-like command tools must be explicitly allowlisted';
  }

  if (isDangerousRemove(command)) {
    return 'recursive forced remove is always rejected';
  }

  if (isForcePush(command)) {
    return 'force push is always rejected';
  }

  if (policy.network !== 'enabled' && isKnownNetworkCommand(command)) {
    return 'network command is not allowed by policy';
  }

  if (
    isAbsolute(command.tool) &&
    !policy.allow.some((entry) => entry.tool === command.tool)
  ) {
    return 'absolute command paths must be explicitly allowlisted';
  }

  if (!isCwdAllowed(cwd, policy.cwdScope)) {
    return 'cwd is outside command policy scope';
  }

  if (matchesAny(command, policy.deny)) {
    return 'command matches deny policy';
  }

  if (policy.allow.length === 0) {
    return 'command policy allow list must be explicit';
  }

  if (!matchesAny(command, policy.allow)) {
    return 'command does not match allow policy';
  }

  return null;
}

function hasShellMetacharacters(value: string): boolean {
  return /[;&|`$<>]/u.test(value);
}

function hasPathSeparator(value: string): boolean {
  return /[\\/]/u.test(value);
}

function isShellControlToken(value: string): boolean {
  return /^(?:;|&|&&|\||\|\||<|>|>>|2>|2>>)$/u.test(value);
}

export function matchesAny(
  command: CommandInvocation,
  patterns: CommandInvocation[],
): boolean {
  return patterns.some((pattern) => {
    const toolMatches =
      pattern.tool === command.tool ||
      (!hasPathSeparator(command.tool) &&
        pattern.tool === basename(command.tool));
    if (!toolMatches) {
      return false;
    }
    if (
      pattern.match === 'exact' &&
      command.args.length !== pattern.args.length
    ) {
      return false;
    }
    return pattern.args.every((arg, index) => command.args[index] === arg);
  });
}

function isDangerousRemove(command: CommandInvocation): boolean {
  if (basename(command.tool) !== 'rm') {
    return false;
  }

  const hasRecursive = command.args.some(
    (arg) =>
      arg === '-r' ||
      arg === '-R' ||
      arg === '--recursive' ||
      /^-[^-]*r/i.test(arg),
  );
  const hasForce = command.args.some(
    (arg) => arg === '-f' || arg === '--force' || /^-[^-]*f/i.test(arg),
  );
  return hasRecursive && hasForce;
}

function isForcePush(command: CommandInvocation): boolean {
  if (basename(command.tool) !== 'git' || command.args[0] !== 'push') {
    return false;
  }

  return command.args.some((arg) => arg === '-f' || arg.startsWith('--force'));
}

function isKnownNetworkCommand(command: CommandInvocation): boolean {
  const tool = basename(command.tool);

  if (['curl', 'wget', 'ssh', 'scp', 'sftp', 'npx'].includes(tool)) {
    return true;
  }

  if (tool === 'git') {
    return [
      'fetch',
      'pull',
      'push',
      'clone',
      'ls-remote',
      'submodule',
    ].includes(command.args[0] ?? '');
  }

  if (tool === 'npm' || tool === 'pnpm') {
    return ['install', 'add', 'update', 'dlx', 'exec'].includes(
      command.args[0] ?? '',
    );
  }

  if (tool === 'gh') {
    return ['api', 'pr', 'repo', 'run'].includes(command.args[0] ?? '');
  }

  return false;
}

export function isCwdAllowed(cwd: string, scopes: string[]): boolean {
  const resolvedCwd = resolve(cwd);
  return scopes.some((scope) => {
    const resolvedScope = resolve(scope);
    return (
      resolvedCwd === resolvedScope ||
      resolvedCwd.startsWith(`${resolvedScope}${sep}`)
    );
  });
}

const SAFE_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'SHELL',
] as const;

function buildChildEnv(input: {
  env?: NodeJS.ProcessEnv;
  envMode?: CommandEnvironmentMode;
}): NodeJS.ProcessEnv {
  if (input.envMode === 'inherit') {
    return { ...process.env, ...(input.env ?? {}) };
  }

  if (input.envMode === 'exact') {
    return { ...(input.env ?? {}) };
  }

  const safeEnv: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key]) {
      safeEnv[key] = process.env[key];
    }
  }

  return { ...safeEnv, ...(input.env ?? {}) };
}

async function runProcess(input: {
  command: CommandInvocation;
  cwd: string;
  env: NodeJS.ProcessEnv;
  outputDir: string;
  timeoutMs: number;
  noProgressTimeoutMs?: number;
  progressIntervalMs: number;
  stdin?: string;
  spawnImpl: SpawnImpl;
  signal?: AbortSignal;
  registry?: SubprocessRegistry;
  registryKey?: string;
  onOutputLine?: (event: {
    stream: 'stdout' | 'stderr';
    line: string;
    timestamp: string;
  }) => void;
  onOutputActivity?: () => void;
}): Promise<CommandGatewayResult> {
  if (input.signal?.aborted) {
    return {
      status: 'rejected',
      reason: 'command cancelled before spawn',
      cancelled: true,
    };
  }
  mkdirSync(input.outputDir, { recursive: true });
  const commandId = `${Date.now()}-${randomUUID()}`;
  const stdoutPath = join(input.outputDir, `${commandId}.stdout.log`);
  const stderrPath = join(input.outputDir, `${commandId}.stderr.log`);
  const progressPath = join(input.outputDir, `${commandId}.progress.json`);
  const stdout = createWriteStream(stdoutPath);
  const stderr = createWriteStream(stderrPath);
  const stdoutRedactor = createSecretRedactionTransform();
  const stderrRedactor = createSecretRedactionTransform();
  const stdoutLog = monitorWritable(stdout);
  const stderrLog = monitorWritable(stderr);
  const stdoutRedaction = monitorTransform(stdoutRedactor);
  const stderrRedaction = monitorTransform(stderrRedactor);
  const outputDirMonitor = createOutputDirActivityMonitor({
    outputDir: input.outputDir,
    excludedPaths: [stdoutPath, stderrPath, progressPath],
  });
  const startedAt = Date.now();
  let timedOut = false;
  const progress = createProgressTracker({
    command: input.command,
    progressPath,
    startedAt,
    timeoutMs: input.timeoutMs,
    noProgressTimeoutMs: input.noProgressTimeoutMs,
  });
  progress.write('running');

  let child: ChildProcessWithoutNullStreams;
  try {
    child = input.spawnImpl(input.command.tool, input.command.args, {
      cwd: input.cwd,
      env: input.env,
      stdio: 'pipe',
      detached: true,
    });
  } catch (error) {
    progress.finish('rejected');
    await Promise.allSettled([
      endTransform(stdoutRedactor),
      endTransform(stderrRedactor),
      endStream(stdout),
      endStream(stderr),
    ]);
    return {
      status: 'rejected',
      reason: error instanceof Error ? error.message : String(error),
      ...errnoCode(error),
    };
  }

  const registryHandle =
    input.registry && input.registryKey
      ? {
          pid: child.pid,
          startedAt: Date.now(),
          kill: (signal: NodeJS.Signals) => killChildProcess(child, signal),
        }
      : null;
  if (registryHandle && input.registry && input.registryKey) {
    input.registry.register(input.registryKey, registryHandle);
  }

  child.stdout.on('data', (chunk: unknown) => {
    progress.recordOutput('stdout', chunk);
    try {
      input.onOutputActivity?.();
    } catch {
      // ignore
    }
  });
  child.stderr.on('data', (chunk: unknown) => {
    progress.recordOutput('stderr', chunk);
    try {
      input.onOutputActivity?.();
    } catch {
      // ignore
    }
  });
  child.stdout.pipe(stdoutRedactor).pipe(stdout);
  child.stderr.pipe(stderrRedactor).pipe(stderr);
  if (input.onOutputLine) {
    const emitLine = input.onOutputLine;
    const attachLineEmitter = (
      streamName: 'stdout' | 'stderr',
      source: Transform,
    ) => {
      let buffer = '';
      source.on('data', (chunk: unknown) => {
        buffer += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
        const lines = buffer.split(/\r?\n/u);
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (line) {
            try {
              emitLine({
                stream: streamName,
                line: line.slice(0, 2000),
                timestamp: new Date().toISOString(),
              });
            } catch {
              // callback errors must never break child process capture
            }
          }
        }
      });
      source.on('end', () => {
        const tail = buffer.trim();
        if (tail) {
          try {
            emitLine({
              stream: streamName,
              line: tail.slice(0, 2000),
              timestamp: new Date().toISOString(),
            });
          } catch {
            // ignore
          }
        }
      });
    };
    attachLineEmitter('stdout', stdoutRedactor);
    attachLineEmitter('stderr', stderrRedactor);
  }
  return new Promise((resolvePromise) => {
    let settled = false;
    let stdinError: Error | null = null;
    let forceKillTimeout: ReturnType<typeof setTimeout> | null = null;
    let hardSettleTimeout: ReturnType<typeof setTimeout> | null = null;
    let timeoutReason: 'total' | 'no-progress' | undefined;
    let noProgressCandidateActivityAt: number | null = null;
    let abortHandler: (() => void) | null = null;
    let abortHandled = false;
    const terminationGraceMs = getTerminationGraceMs(input.timeoutMs);
    const recordOutputDirProgress = () => {
      const activity = outputDirMonitor.sample();
      if (activity) {
        progress.recordOutputDirActivity(activity.stats, activity.changed);
      }
    };
    const triggerTimeout = (reason: 'total' | 'no-progress') => {
      if (settled || timedOut) {
        return;
      }
      timedOut = true;
      timeoutReason = reason;
      progress.write('timed-out', reason);
      killChildProcess(child, 'SIGTERM');
      forceKillTimeout = setTimeout(() => {
        killChildProcess(child, 'SIGKILL');
        hardSettleTimeout = setTimeout(() => {
          child.stdout.unpipe(stdoutRedactor);
          child.stderr.unpipe(stderrRedactor);
          settle({
            status: 'executed',
            exitCode: null,
            signal: 'SIGKILL',
            timedOut: true,
            timeoutReason: reason,
            stdoutPath,
            stderrPath,
            progressPath,
            durationMs: Date.now() - startedAt,
          });
        }, terminationGraceMs);
      }, terminationGraceMs);
    };
    const progressInterval = setInterval(() => {
      recordOutputDirProgress();
      progress.heartbeat();
    }, input.progressIntervalMs);
    progressInterval.unref?.();
    const noProgressInterval = input.noProgressTimeoutMs
      ? setInterval(
          () => {
            recordOutputDirProgress();
            if (!input.noProgressTimeoutMs) {
              return;
            }

            const observedActivityAt = progress.lastActivityAt();
            if (Date.now() - observedActivityAt < input.noProgressTimeoutMs) {
              noProgressCandidateActivityAt = null;
              return;
            }

            // Timers and filesystem writes can become runnable in the same
            // event-loop turn. Require the same inactivity watermark on two
            // consecutive samples so boundary activity receives one final
            // observation instead of being falsely labelled as no progress.
            if (noProgressCandidateActivityAt !== observedActivityAt) {
              noProgressCandidateActivityAt = observedActivityAt;
              return;
            }

            triggerTimeout('no-progress');
          },
          Math.min(input.progressIntervalMs, input.noProgressTimeoutMs),
        )
      : null;
    noProgressInterval?.unref?.();
    const timeout = setTimeout(() => {
      triggerTimeout('total');
    }, input.timeoutMs);
    const settle = (result: CommandGatewayResult) => {
      if (settled) {
        return;
      }
      settled = true;
      if (input.signal && abortHandler) {
        input.signal.removeEventListener('abort', abortHandler);
        abortHandler = null;
      }
      clearInterval(progressInterval);
      if (noProgressInterval) {
        clearInterval(noProgressInterval);
      }
      clearTimeout(timeout);
      if (forceKillTimeout) {
        clearTimeout(forceKillTimeout);
      }
      if (hardSettleTimeout) {
        clearTimeout(hardSettleTimeout);
      }
      recordOutputDirProgress();
      const finalResult =
        result.status === 'executed'
          ? ({ ...result, progressPath } satisfies CommandGatewayResult)
          : result;
      progress.finish(progressStatusForResult(finalResult));
      Promise.allSettled([
        stdoutRedaction.end(),
        stderrRedaction.end(),
        stdoutLog.end(),
        stderrLog.end(),
      ]).then((streamResults) => {
        if (finalResult.status === 'executed') {
          const streamError =
            stdoutRedaction.error ??
            stderrRedaction.error ??
            stdoutLog.error ??
            stderrLog.error ??
            getRejectedReason(streamResults);
          if (streamError) {
            resolvePromise({
              status: 'rejected',
              reason: `failed to write command logs: ${formatErrorMessage(streamError)}`,
            });
            return;
          }
        }

        resolvePromise(finalResult);
      });
    };

    child.once('error', (error: Error) => {
      settle({
        status: 'rejected',
        reason: error.message,
        ...errnoCode(error),
      });
    });
    child.once('close', (exitCode, signal) => {
      if (registryHandle && input.registry && input.registryKey) {
        input.registry.confirmClosed(input.registryKey, registryHandle);
        input.registry.unregister(input.registryKey, registryHandle);
      }

      // A process that exits non-zero before reading all of stdin (a
      // missing login, a bad flag) breaks the pipe; its exit code and
      // stderr are the real reason, so keep them.
      const exitedEarly = exitCode !== 0 && exitCode !== null;
      if (input.stdin !== undefined && stdinError && !exitedEarly) {
        settle({
          status: 'rejected',
          reason: `failed to write command stdin: ${stdinError.message}`,
        });
        return;
      }
      settle({
        status: 'executed',
        exitCode,
        signal,
        timedOut,
        timeoutReason,
        stdoutPath,
        stderrPath,
        progressPath,
        durationMs: Date.now() - startedAt,
      });
    });
    child.stdin.prependListener('error', (error: Error) => {
      stdinError = error;
    });
    if (input.signal) {
      abortHandler = () => {
        if (settled || abortHandled) {
          return;
        }
        abortHandled = true;
        killChildProcess(child, 'SIGKILL');
      };
      input.signal.addEventListener('abort', abortHandler, { once: true });
      // AbortSignal does not replay an abort that happened between the initial
      // pre-spawn check and listener registration. Re-check after all child
      // lifecycle listeners are installed so that narrow window still kills
      // and settles the spawned process.
      if (input.signal.aborted) {
        abortHandler();
      }
    }
    if (input.stdin === undefined) {
      child.stdin.end();
    } else {
      child.stdin.end(input.stdin);
    }
  });
}

type ProgressStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'timed-out'
  | 'rejected';

interface OutputDirActivityStats {
  fileCount: number;
  totalBytes: number;
  latestMtimeMs: number | null;
}

const PROGRESS_OUTPUT_WRITE_INTERVAL_MS = 1000;

function createProgressTracker(input: {
  command: CommandInvocation;
  progressPath: string;
  startedAt: number;
  timeoutMs: number;
  noProgressTimeoutMs?: number;
}) {
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let heartbeatCount = 0;
  let lastOutputAt: string | null = null;
  let lastStatus: ProgressStatus = 'running';
  let timeoutReason: 'total' | 'no-progress' | null = null;
  let lastActivityAt = input.startedAt;
  let lastOutputDirActivityAt: string | null = null;
  let outputDirFileCount = 0;
  let outputDirBytes = 0;
  let outputDirLatestMtimeMs: number | null = null;
  let lastWrittenAt = 0;

  const snapshot = (status: ProgressStatus) => ({
    status,
    command: redactProgressCommand(input.command),
    startedAt: new Date(input.startedAt).toISOString(),
    updatedAt: new Date().toISOString(),
    lastOutputAt,
    elapsedMs: Date.now() - input.startedAt,
    timeoutMs: input.timeoutMs,
    noProgressTimeoutMs: input.noProgressTimeoutMs,
    timeoutReason,
    stdoutBytes,
    stderrBytes,
    lastOutputDirActivityAt,
    outputDirFileCount,
    outputDirBytes,
    outputDirLatestMtimeMs,
    heartbeatCount,
  });

  const write = (status: ProgressStatus, reason?: 'total' | 'no-progress') => {
    lastStatus = status;
    if (reason) {
      timeoutReason = reason;
    }
    lastWrittenAt = Date.now();
    try {
      writeFileSync(
        input.progressPath,
        JSON.stringify(snapshot(status), null, 2),
      );
    } catch {
      // Progress evidence is best-effort; stdout/stderr logs remain authoritative.
    }
  };

  return {
    write,
    recordOutput(stream: 'stdout' | 'stderr', chunk: unknown) {
      if (stream === 'stdout') {
        stdoutBytes += chunkByteLength(chunk);
      } else {
        stderrBytes += chunkByteLength(chunk);
      }
      lastOutputAt = new Date().toISOString();
      lastActivityAt = Date.now();
      // Output can arrive in many small chunks; heartbeats and finish() write
      // the latest counts regardless.
      if (lastActivityAt - lastWrittenAt >= PROGRESS_OUTPUT_WRITE_INTERVAL_MS) {
        write(lastStatus);
      }
    },
    recordOutputDirActivity(stats: OutputDirActivityStats, changed: boolean) {
      outputDirFileCount = stats.fileCount;
      outputDirBytes = stats.totalBytes;
      outputDirLatestMtimeMs = stats.latestMtimeMs;
      if (!changed) {
        return;
      }
      lastOutputDirActivityAt = new Date().toISOString();
      lastActivityAt = Date.now();
      write(lastStatus);
    },
    lastActivityAt() {
      return lastActivityAt;
    },
    heartbeat() {
      heartbeatCount += 1;
      write(lastStatus);
    },
    finish(status: ProgressStatus) {
      write(status);
    },
  };
}

function createOutputDirActivityMonitor(input: {
  outputDir: string;
  excludedPaths: string[];
}): {
  sample(): { stats: OutputDirActivityStats; changed: boolean } | null;
} {
  const excludedPaths = new Set(
    input.excludedPaths.map((path) => resolve(path)),
  );
  let previousSignature = outputDirActivitySignature(
    readOutputDirActivityStats(input.outputDir, excludedPaths),
  );

  return {
    sample() {
      const stats = readOutputDirActivityStats(input.outputDir, excludedPaths);
      if (!stats) {
        return null;
      }
      const nextSignature = outputDirActivitySignature(stats);
      const changed = nextSignature !== previousSignature;
      previousSignature = nextSignature;
      return { stats, changed };
    },
  };
}

function readOutputDirActivityStats(
  outputDir: string,
  excludedPaths: ReadonlySet<string>,
): OutputDirActivityStats | null {
  try {
    return collectOutputDirActivityStats(resolve(outputDir), excludedPaths);
  } catch {
    return null;
  }
}

function collectOutputDirActivityStats(
  directory: string,
  excludedPaths: ReadonlySet<string>,
): OutputDirActivityStats {
  let fileCount = 0;
  let totalBytes = 0;
  let latestMtimeMs: number | null = null;

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    const resolvedPath = resolve(entryPath);
    if (excludedPaths.has(resolvedPath)) {
      continue;
    }

    if (entry.isDirectory()) {
      const childStats = collectOutputDirActivityStats(
        entryPath,
        excludedPaths,
      );
      fileCount += childStats.fileCount;
      totalBytes += childStats.totalBytes;
      latestMtimeMs = maxNullableNumber(
        latestMtimeMs,
        childStats.latestMtimeMs,
      );
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    const stats = lstatSync(entryPath);
    fileCount += 1;
    totalBytes += stats.size;
    latestMtimeMs = maxNullableNumber(latestMtimeMs, stats.mtimeMs);
  }

  return { fileCount, totalBytes, latestMtimeMs };
}

function outputDirActivitySignature(stats: OutputDirActivityStats | null) {
  if (!stats) {
    return 'unreadable';
  }
  return [stats.fileCount, stats.totalBytes, stats.latestMtimeMs ?? 0].join(
    ':',
  );
}

function maxNullableNumber(
  left: number | null,
  right: number | null,
): number | null {
  if (left === null) {
    return right;
  }
  if (right === null) {
    return left;
  }
  return Math.max(left, right);
}

function redactProgressCommand(command: CommandInvocation): CommandInvocation {
  return {
    tool: redactProgressValue(command.tool),
    args: redactProgressArgs(command.args),
  };
}

function formatRedactedCommand(command: CommandInvocation): string {
  return [
    redactProgressValue(command.tool),
    ...redactProgressArgs(command.args),
  ]
    .join(' ')
    .trim();
}

function redactProgressArgs(args: string[]): string[] {
  const redacted: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const sensitiveAssignment = redactSensitiveAssignment(arg);
    if (sensitiveAssignment) {
      redacted.push(sensitiveAssignment);
      continue;
    }
    if (isSensitiveFlag(arg) && index + 1 < args.length) {
      redacted.push(redactProgressValue(arg));
      index += 1;
      redacted.push('[REDACTED_SECRET]');
      continue;
    }
    redacted.push(redactProgressValue(arg));
  }
  return redacted;
}

function redactSensitiveAssignment(value: string): string | null {
  const optionMatch =
    /^(--?[A-Za-z0-9_.-]*(?:api[_-]?key|token|secret|password|passwd|pwd)[A-Za-z0-9_.-]*=)(.+)$/iu.exec(
      value,
    );
  if (optionMatch) {
    return `${optionMatch[1]}[REDACTED_SECRET]`;
  }

  const envMatch =
    /^([A-Za-z_][A-Za-z0-9_]*(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD)[A-Za-z0-9_]*=)(.+)$/u.exec(
      value,
    );
  if (envMatch) {
    return `${envMatch[1]}[REDACTED_SECRET]`;
  }

  return null;
}

function isSensitiveFlag(value: string): boolean {
  return /^--?[A-Za-z0-9_.-]*(?:api[_-]?key|token|secret|password|passwd|pwd)[A-Za-z0-9_.-]*$/iu.test(
    value,
  );
}

function redactProgressValue(value: string): string {
  return redactSecrets(value).content;
}

function progressStatusForResult(result: CommandGatewayResult): ProgressStatus {
  if (result.status === 'rejected') {
    return 'rejected';
  }
  if (result.status !== 'executed') {
    return 'failed';
  }
  if (result.timedOut) {
    return 'timed-out';
  }
  return result.exitCode === 0 ? 'completed' : 'failed';
}

function chunkByteLength(chunk: unknown): number {
  if (Buffer.isBuffer(chunk)) {
    return chunk.length;
  }
  if (typeof chunk === 'string') {
    return Buffer.byteLength(chunk);
  }
  return Buffer.byteLength(String(chunk));
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getRejectedReason(results: PromiseSettledResult<void>[]): unknown {
  return results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  )?.reason;
}

function getTerminationGraceMs(timeoutMs: number): number {
  return Math.min(1_000, Math.max(10, Math.floor(timeoutMs / 10)));
}

function killChildProcess(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): void {
  if (child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to the direct child if process-group signaling is unavailable.
    }
  }

  try {
    child.kill(signal);
  } catch {
    // Timeout handling should always converge through the bounded hard-settle path.
  }
}

function monitorWritable(stream: Writable): {
  readonly error: Error | null;
  end(): Promise<void>;
} {
  let streamError: Error | null = null;
  stream.on('error', (error: Error) => {
    streamError ??= error;
  });

  return {
    get error() {
      return streamError;
    },
    async end() {
      if (streamError || stream.destroyed || stream.writableFinished) {
        return;
      }

      await endStream(stream);
    },
  };
}

function monitorTransform(stream: Transform): {
  readonly error: Error | null;
  end(): Promise<void>;
} {
  let streamError: Error | null = null;
  stream.on('error', (error: Error) => {
    streamError ??= error;
  });

  return {
    get error() {
      return streamError;
    },
    async end() {
      if (streamError || stream.destroyed || stream.writableEnded) {
        return;
      }

      await endTransform(stream);
    },
  };
}

async function endTransform(stream: Transform): Promise<void> {
  if (stream.destroyed || stream.writableEnded) {
    return;
  }

  await new Promise<void>((resolvePromise, reject) => {
    const cleanup = () => {
      stream.off('end', onEnd);
      stream.off('finish', onFinish);
      stream.off('error', onError);
    };
    const resolveOnce = () => {
      cleanup();
      resolvePromise();
    };
    const onEnd = resolveOnce;
    const onFinish = resolveOnce;
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    stream.once('end', onEnd);
    stream.once('finish', onFinish);
    stream.once('error', onError);
    stream.end();
  });
}

async function endStream(stream: Writable): Promise<void> {
  if (stream.destroyed || stream.writableFinished) {
    return;
  }

  await new Promise<void>((resolvePromise, reject) => {
    const cleanup = () => {
      stream.off?.('finish', onFinish);
      stream.off?.('error', onError);
    };
    const onFinish = () => {
      cleanup();
      resolvePromise();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    stream.once?.('finish', onFinish);
    stream.once?.('error', onError);
    if (!stream.writableEnded) {
      stream.end();
    }
  });
}

function errnoCode(error: unknown): { errorCode?: string } {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? { errorCode: code } : {};
}
