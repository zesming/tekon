import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  basename,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} from 'node:path';

import { CODEX_PROFILE_NAME } from '../config/tekon-config.js';
import type { AgentAdapterConfig } from '../types/config.js';
import type { Artifact, CommandInvocation } from '../types/domain.js';
import type { CommandGateway } from './command-gateway.js';
import {
  classifyProviderFailure,
  readTail,
} from './provider-diagnostics.js';
import type { AgentAdapter } from './agent-adapter.js';
import type { RoleProviderOverrides } from './agent-adapter.js';
import { assertSafeProviderOverrideValue } from '../role/override-safety.js';
import { AgentPostExecError, assertAgentProviderCapabilities } from './agent-adapter.js';
import {
  ingestGeneralNodeOutput,
  isSessionNotFoundFailure,
  parseProviderStdout,
} from './general-output.js';
import {
  artifactDiagnosticFromError,
  createMissingRequiredArtifactsDiagnostic,
  ingestAgentManifestArtifacts,
  missingRequiredArtifactTypes,
} from './manifest-artifacts.js';

export interface BuiltCodexCommand extends CommandInvocation {
  stdin?: string;
}

const CONTROLLED_CODEX_GLOBAL_ARGS = [
  '--sandbox',
  'workspace-write',
  '--ask-for-approval',
  'on-request',
] as const;
const CODEX_EXEC_SUBCOMMAND = 'exec';

// Codex runs with an exact environment, merged in a fixed order: this allow
// list, then the configured passthrough names, then Tekon's own variables
// (written last by the adapter, so passthrough can never replace them).
const CODEX_PROVIDER_SAFE_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'SHELL',
  'USER',
  'LOGNAME',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  'NODE_EXTRA_CA_CERTS',
] as const;

export function buildCodexProviderEnv(
  source: NodeJS.ProcessEnv = process.env,
  passthroughEnv: readonly string[] = [],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [...CODEX_PROVIDER_SAFE_ENV_KEYS, ...passthroughEnv]) {
    const value = source[key];
    if (value) env[key] = value;
  }
  return env;
}

export function buildCodexCommand(
  config: AgentAdapterConfig,
  input: {
    artifactOutputDir?: string;
    prompt: string;
    runContext?: { nodeId: string; runId: string };
    resumeThreadId?: string;
    readOnlyWorkspace?: boolean;
  },
  providerOverrides?: RoleProviderOverrides,
): BuiltCodexCommand {
  const userArgs = config.args ?? [];
  const command = config.command ?? 'codex';
  const isRealCodexCommand = isCodexCommand(command);
  if (isRealCodexCommand) {
    assertSafeCodexArgs(userArgs);
  }
  const overrideArgs = buildCodexOverrideArgs(providerOverrides);
  const jsonArgs =
    config.outputFormat === 'json' || config.outputFormat === 'stream-json'
      ? ['--json']
      : [];
  const resumeArgs: string[] = [];
  if (input.resumeThreadId) {
    assertSafeProviderOverrideValue('model', input.resumeThreadId);
    resumeArgs.push('resume', input.resumeThreadId);
  }
  const nonRealSandboxArgs = input.readOnlyWorkspace
    ? (['--sandbox', 'read-only', '--ask-for-approval', 'on-request'] as const)
    : CONTROLLED_CODEX_GLOBAL_ARGS;
  const args = isRealCodexCommand
    ? [
        ...controlledCodexGlobalArgs(config, {
          artifactOutputDir: input.artifactOutputDir,
          runContext: input.runContext,
          readOnlyWorkspace: input.readOnlyWorkspace,
        }),
        CODEX_EXEC_SUBCOMMAND,
        ...resumeArgs,
        ...jsonArgs,
        ...overrideArgs,
        ...userArgs,
      ]
    : [
        ...userArgs,
        CODEX_EXEC_SUBCOMMAND,
        ...resumeArgs,
        ...jsonArgs,
        ...nonRealSandboxArgs,
        ...overrideArgs,
      ];

  if (config.promptMode === 'arg-append') {
    args.push(input.prompt);
  } else if (config.promptMode === 'file') {
    throw new Error('codex promptMode=file is not supported');
  }

  return {
    tool: command,
    args,
    stdin: config.promptMode === 'stdin' ? input.prompt : undefined,
  };
}

export function createCodexAdapter(
  config: AgentAdapterConfig,
  gateway: CommandGateway,
): AgentAdapter {
  assertAgentProviderCapabilities(config);

  return {
    providerName: 'codex',
    async runAgent(input) {
      const startedAt = Date.now();
      const manifestPath = join(input.outputDir, 'artifact-manifest.json');
      const mcpEnvExtra: Record<string, string> = {};
      let isolatedCodexHome: string | undefined;

      const executeOnce = async (
        resumeThreadId?: string,
        promptOverride?: string,
      ) => {
        const command = buildCodexCommand(
          config,
          {
            artifactOutputDir: input.outputDir,
            prompt: promptOverride ?? input.prompt,
            runContext: {
              nodeId: input.runContext.nodeId,
              runId: input.runContext.runId,
            },
            resumeThreadId,
            readOnlyWorkspace: input.readOnlyWorkspace,
          },
          input.providerOverrides,
        );
        const launchGateway = () =>
          gateway.run({
            command,
            cwd: input.worktreeLease.worktreePath,
            policy: input.commandPolicy,
            outputDir: input.outputDir,
            timeoutMs: config.timeoutMs,
            progressIntervalMs: config.progressHeartbeatMs,
            noProgressTimeoutMs: config.noProgressTimeoutMs,
            envMode: 'exact',
            env: {
              ...buildCodexProviderEnv(process.env, config.passthroughEnv),
              ...mcpEnvExtra,
              ...(isolatedCodexHome ? { CODEX_HOME: isolatedCodexHome } : {}),
              TEKON_OUTPUT_DIR: input.outputDir,
              TEKON_ARTIFACT_MANIFEST: manifestPath,
              TEKON_RUN_ID: input.runContext.runId,
              TEKON_NODE_ID: input.runContext.nodeId,
            },
            stdin: command.stdin,
            signal: input.signal,
            runId: input.runContext.runId,
            nodeId: input.runContext.nodeId,
            onOutputLine: input.onOutputLine,
            onOutputActivity: input.onOutputActivity,
          });
        let result: Awaited<ReturnType<typeof gateway.run>>;
        if (input.runWithLaunchBarrier) {
          const launched = await input.runWithLaunchBarrier(launchGateway);
          if (!launched.admitted) {
            result = {
              status: 'rejected',
              reason: 'cancelled by launch barrier',
              cancelled: true,
            };
          } else {
            result = await launched.result;
          }
        } else {
          result = await launchGateway();
        }
        return { command, result };
      };

      let sessionResumeFallback = false;
      let command: ReturnType<typeof buildCodexCommand>;
      let result: Awaited<ReturnType<typeof gateway.run>>;
      let parsedStdout: ReturnType<typeof parseProviderStdout> | undefined;

      try {
        // MF-08: Create isolated CODEX_HOME in private OS temp (0o700) outside project/artifact outputDir
        // inside try/finally so auth material never lands in artifact archives and is always cleaned up.
        if (input.mountedMcps && input.mountedMcps.length > 0) {
          isolatedCodexHome = mkdtempSync(join(tmpdir(), `tekon-codex-home-${randomUUID().slice(0, 6)}-`));
          chmodSync(isolatedCodexHome, 0o700);
          const hostCodexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
          const hostAuthPath = join(hostCodexHome, 'auth.json');
          if (existsSync(hostAuthPath)) {
            const targetAuth = join(isolatedCodexHome, 'auth.json');
            copyFileSync(hostAuthPath, targetAuth);
            chmodSync(targetAuth, 0o600);
          }
          const tomlLines: string[] = [];
          for (const srv of input.mountedMcps) {
            tomlLines.push(`[mcp_servers.${JSON.stringify(srv.id)}]`);
            tomlLines.push(`command = ${JSON.stringify(srv.command)}`);
            tomlLines.push(`args = [${srv.args.map((a) => JSON.stringify(a)).join(', ')}]`);
            tomlLines.push('');
            for (const envName of srv.envNames) {
              const val = process.env[envName];
              if (val !== undefined) mcpEnvExtra[envName] = val;
            }
          }
          writeFileSync(
            join(isolatedCodexHome, 'config.toml'),
            tomlLines.join('\n'),
            { encoding: 'utf8', mode: 0o600 },
          );
        }

        ({ command, result } = await executeOnce(input.resumeThreadId));

        parsedStdout =
          result.status === 'executed'
            ? parseProviderStdout('codex', result.stdoutPath)
            : undefined;

        // T3 + MF-05: Only fall back to stateless invocation when the failure
        // explicitly indicates a missing/expired session/thread from stderr or
        // structured protocolError (covering exit-0 protocol errors too).
        if (
          input.resumeThreadId &&
          !input.signal?.aborted &&
          result.status === 'executed' &&
          !result.timedOut &&
          (result.exitCode !== 0 || Boolean(parsedStdout?.protocolError)) &&
          isSessionNotFoundFailure(
            readTail(result.stderrPath) ?? '',
            parsedStdout?.protocolError,
          )
        ) {
          if (input.onBeforeFallbackInvocation) {
            await input.onBeforeFallbackInvocation({
              tokenUsage: parsedStdout?.tokenUsage,
              exitCode: result.exitCode,
            });
          }
          sessionResumeFallback = true;
          ({ command, result } = await executeOnce(
            undefined,
            input.fallbackPrompt ?? input.prompt,
          ));
          parsedStdout =
            result.status === 'executed'
              ? parseProviderStdout('codex', result.stdoutPath)
              : undefined;
        }
      } finally {
        if (isolatedCodexHome && existsSync(isolatedCodexHome)) {
          try {
            rmSync(isolatedCodexHome, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup
          }
        }
      }

      if (result.status !== 'executed') {
        return {
          provider: 'codex',
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          outputFiles: [],
          timedOut: false,
          cancelled: result.status === 'rejected' && Boolean(result.cancelled),
          diagnostic: classifyProviderFailure({
            provider: 'codex',
            command: command.tool,
            result,
            signal: input.signal,
            cwd: input.worktreeLease.worktreePath,
          }),
        };
      }

      const processFailure =
        result.exitCode !== 0 || result.timedOut
          ? classifyProviderFailure({
              provider: 'codex',
              command: command.tool,
              result,
              signal: input.signal,
              cwd: input.worktreeLease.worktreePath,
            })
          : undefined;

      const resolvedStdout = parsedStdout ?? {};

      // MF-04: Always fail on structured Codex protocolError (`type: "error"` /
      // `type: "turn.failed"`) even when exitCode === 0 (including after retry).
      if (
        result.exitCode === 0 &&
        !result.timedOut &&
        resolvedStdout.protocolError
      ) {
        return {
          provider: 'codex',
          exitCode: 1,
          durationMs: result.durationMs,
          outputFiles: [result.stdoutPath, result.stderrPath],
          tokenUsage: resolvedStdout.tokenUsage,
          timedOut: result.timedOut,
          ...(sessionResumeFallback ? { sessionResumeFallback: true } : {}),
          diagnostic: classifyProviderFailure({
            provider: 'codex',
            command: command.tool,
            result,
            protocolError: resolvedStdout.protocolError,
          }),
        };
      }

      // MF-09: Read-only nodes MUST NEVER enter manifest ingestion or flip
      // non-zero exit / timeout into success.
      if (input.readOnlyWorkspace && (result.exitCode !== 0 || result.timedOut)) {
        return {
          provider: 'codex',
          exitCode: result.exitCode === 0 ? 1 : result.exitCode,
          durationMs: result.durationMs,
          outputFiles: [result.stdoutPath, result.stderrPath],
          artifacts: [],
          tokenUsage: resolvedStdout.tokenUsage,
          ...(sessionResumeFallback ? { sessionResumeFallback: true } : {}),
          cancelled: Boolean(input.signal?.aborted),
          timedOut: result.timedOut,
          ...(processFailure ? { diagnostic: processFailure } : {}),
        };
      }

      let artifacts: Artifact[] = [];
      let artifactOutputFiles: string[] = [];
      let handoffBrief: string | undefined;
      let artifactIngestionFailed = false;
      const requiredArtifactTypes = input.requiredArtifactTypes ?? [];
      const hasNonZeroExitCode =
        typeof result.exitCode === 'number' && result.exitCode !== 0;
      const shouldTryArtifactIngestion =
        !input.readOnlyWorkspace &&
        (result.exitCode === 0 || result.timedOut || hasNonZeroExitCode);

      if (
        result.exitCode === 0 &&
        (input.readOnlyWorkspace ||
          (input.allowGeneralFallback && !existsSync(manifestPath)))
      ) {
        let ingested: Awaited<ReturnType<typeof ingestGeneralNodeOutput>>;
        try {
          ingested = await ingestGeneralNodeOutput({
            runInput: input,
            assistantText: resolvedStdout.assistantText,
          });
        } catch (error) {
          if (resolvedStdout.tokenUsage) {
            throw new AgentPostExecError(error, resolvedStdout.tokenUsage);
          }
          throw error;
        }
        artifacts = ingested.artifacts;
        artifactOutputFiles = artifacts.map((a) => a.path);
        handoffBrief = ingested.handoffBrief;
        if (ingested.missingDocumentBody) {
          const diagnostic = createMissingRequiredArtifactsDiagnostic({
            required: input.requiredArtifactTypes,
            artifacts,
          });
          if (diagnostic) {
            return {
              provider: 'codex',
              exitCode: 1,
              durationMs: result.durationMs,
              outputFiles: [result.stdoutPath, result.stderrPath],
              artifacts,
              ...(resolvedStdout.tokenUsage
                ? { tokenUsage: resolvedStdout.tokenUsage }
                : {}),
              timedOut: result.timedOut,
              diagnostic,
            };
          }
        }
      } else if (shouldTryArtifactIngestion && input.artifactStore) {
        try {
          artifacts = await ingestAgentManifestArtifacts({
            runInput: input,
            manifestPath,
          });
          artifactOutputFiles = artifacts.map((artifact) => artifact.path);
        } catch (error) {
          const diagnostic =
            processFailure ?? artifactDiagnosticFromError(error);
          artifactIngestionFailed = true;
          if (result.timedOut) {
            return {
              provider: 'codex',
              exitCode: result.exitCode,
              durationMs: result.durationMs,
              outputFiles: [result.stdoutPath, result.stderrPath],
              ...(resolvedStdout.tokenUsage
                ? { tokenUsage: resolvedStdout.tokenUsage }
                : {}),
              timedOut: result.timedOut,
              ...(diagnostic ? { diagnostic } : {}),
            };
          }
          return {
            provider: 'codex',
            exitCode: 1,
            durationMs: result.durationMs,
            outputFiles: [result.stdoutPath, result.stderrPath],
            ...(resolvedStdout.tokenUsage
              ? { tokenUsage: resolvedStdout.tokenUsage }
              : {}),
            timedOut: result.timedOut,
            ...(diagnostic ? { diagnostic } : {}),
          };
        }
      }

      const missingRequiredTypes = input.allowGeneralFallback
        ? []
        : missingRequiredArtifactTypes(requiredArtifactTypes, artifacts);
      const missingRequiredDiagnostic = input.allowGeneralFallback
        ? undefined
        : createMissingRequiredArtifactsDiagnostic({
            required: requiredArtifactTypes,
            artifacts,
          });
      const hasCompleteRequiredArtifacts =
        !input.readOnlyWorkspace &&
        requiredArtifactTypes.length > 0 &&
        missingRequiredArtifactTypes(requiredArtifactTypes, artifacts).length === 0;
      if (
        (result.timedOut || hasNonZeroExitCode) &&
        !artifactIngestionFailed &&
        !resolvedStdout.protocolError &&
        hasCompleteRequiredArtifacts
      ) {
        return {
          provider: 'codex',
          exitCode: 0,
          durationMs: result.durationMs,
          outputFiles: [
            result.stdoutPath,
            result.stderrPath,
            ...artifactOutputFiles,
          ],
          artifacts,
          ...(resolvedStdout.assistantText
            ? { assistantText: resolvedStdout.assistantText }
            : {}),
          ...(resolvedStdout.providerThreadId
            ? { providerThreadId: resolvedStdout.providerThreadId }
            : {}),
          ...(resolvedStdout.tokenUsage
            ? { tokenUsage: resolvedStdout.tokenUsage }
            : {}),
          ...(handoffBrief ? { handoffBrief } : {}),
          ...(sessionResumeFallback ? { sessionResumeFallback: true } : {}),
          timedOut: false,
        };
      }

      if (result.exitCode === 0 && missingRequiredTypes.length > 0) {
        return {
          provider: 'codex',
          exitCode: 1,
          durationMs: result.durationMs,
          outputFiles: [
            result.stdoutPath,
            result.stderrPath,
            ...artifactOutputFiles,
          ],
          artifacts,
          ...(resolvedStdout.tokenUsage
            ? { tokenUsage: resolvedStdout.tokenUsage }
            : {}),
          timedOut: result.timedOut,
          ...(missingRequiredDiagnostic
            ? { diagnostic: missingRequiredDiagnostic }
            : {}),
        };
      }

      return {
        provider: 'codex',
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        outputFiles: [
          result.stdoutPath,
          result.stderrPath,
          ...artifactOutputFiles,
        ],
        artifacts,
        ...(resolvedStdout.assistantText
          ? { assistantText: resolvedStdout.assistantText }
          : {}),
        ...(resolvedStdout.providerThreadId
          ? { providerThreadId: resolvedStdout.providerThreadId }
          : {}),
        ...(resolvedStdout.tokenUsage
          ? { tokenUsage: resolvedStdout.tokenUsage }
          : {}),
        ...(handoffBrief ? { handoffBrief } : {}),
        ...(sessionResumeFallback ? { sessionResumeFallback: true } : {}),
        cancelled: Boolean(input.signal?.aborted),
        timedOut: result.timedOut,
        ...(processFailure || missingRequiredDiagnostic
          ? { diagnostic: processFailure ?? missingRequiredDiagnostic }
          : {}),
      };
    },
  };
}

function isCodexCommand(command: string): boolean {
  return basename(command) === 'codex';
}

function buildCodexOverrideArgs(
  overrides: RoleProviderOverrides | undefined,
): string[] {
  if (!overrides) return [];
  const args: string[] = [];
  if (overrides.model !== undefined) {
    // 字符白名单已在 resolveRoleProviderOverrides 统一校验，这里再断言一次
    // 保证纯函数 buildCodexCommand 被直接调用时同样 fail-closed。
    assertSafeProviderOverrideValue('model', overrides.model);
    args.push('--model', overrides.model);
  }
  if (overrides.effort !== undefined) {
    assertSafeProviderOverrideValue('effort', overrides.effort);
    args.push('-c', `model_reasoning_effort=${overrides.effort}`);
  }
  return args;
}

function controlledCodexGlobalArgs(
  config: AgentAdapterConfig,
  input: {
    artifactOutputDir?: string;
    runContext?: { nodeId: string; runId: string };
    readOnlyWorkspace?: boolean;
  },
): string[] {
  const profileArgs = config.profile
    ? ['--profile', assertSafeCodexProfile(config.profile)]
    : [];
  const outputDir = assertSafeCodexArtifactOutputDir(
    config,
    input.artifactOutputDir,
    input.runContext,
  );
  const sandboxArgs = input.readOnlyWorkspace
    ? (['--sandbox', 'read-only', '--ask-for-approval', 'on-request'] as const)
    : CONTROLLED_CODEX_GLOBAL_ARGS;
  return [
    ...profileArgs,
    ...sandboxArgs,
    '--add-dir',
    outputDir,
  ];
}

function assertSafeCodexProfile(profile: string): string {
  if (!CODEX_PROFILE_NAME.test(profile)) {
    throw new Error('codex profile must be a safe profile name');
  }
  return profile;
}

function assertSafeCodexArtifactOutputDir(
  config: AgentAdapterConfig,
  outputDir: string | undefined,
  runContext: { nodeId: string; runId: string } | undefined,
): string {
  if (!outputDir) {
    throw new Error('codex artifact output directory is required');
  }
  const normalizedOutputDir = normalize(outputDir);
  const allowedStorageRoots = [
    ...config.permissionProfile.filesystemScope,
    ...(config.artifactOutputRoots ?? []),
  ];
  const matchedRoot = allowedStorageRoots.find(
    (scope) => tekonRunStoragePath(scope, normalizedOutputDir) !== undefined,
  );
  const runStoragePath = matchedRoot
    ? tekonRunStoragePath(matchedRoot, normalizedOutputDir)
    : undefined;
  if (!isAbsolute(normalizedOutputDir) || !runStoragePath || !matchedRoot) {
    throw new Error(
      'codex artifact output directory must be under Tekon run storage',
    );
  }
  if (!runContext) {
    throw new Error('codex run context is required');
  }
  if (
    runStoragePath.runId !== runContext.runId ||
    runStoragePath.nodeId !== runContext.nodeId
  ) {
    throw new Error(
      'codex artifact output directory must match the current run and node',
    );
  }
  if (
    pathIncludesSymlink(matchedRoot, normalizedOutputDir) ||
    config.permissionProfile.filesystemScope.some((scope) =>
      pathIncludesSymlink(scope, normalizedOutputDir),
    )
  ) {
    throw new Error('codex artifact output directory cannot include symlinks');
  }
  return normalizedOutputDir;
}

function tekonRunStoragePath(
  scope: string,
  candidate: string,
): { nodeId: string; runId: string } | undefined {
  if (!isPathInside(scope, candidate)) {
    return undefined;
  }
  const segments = normalize(relative(resolve(scope), resolve(candidate)))
    .split(/[\\/]+/u)
    .filter(Boolean);
  if (
    segments[0] === '.tekon' &&
    segments[1] === 'runs' &&
    segments.length === 4 &&
    Boolean(segments[2]) &&
    Boolean(segments[3])
  ) {
    return { runId: segments[2], nodeId: segments[3] };
  }
  return undefined;
}

function isPathInside(parent: string, candidate: string): boolean {
  const relativePath = relative(resolve(parent), resolve(candidate));
  return (
    relativePath === '' ||
    (relativePath.length > 0 &&
      !relativePath.startsWith('..') &&
      !isAbsolute(relativePath))
  );
}

function pathIncludesSymlink(parent: string, candidate: string): boolean {
  if (!isPathInside(parent, candidate)) {
    return false;
  }
  let currentPath = resolve(parent);
  for (const segment of normalize(relative(currentPath, resolve(candidate)))
    .split(/[\\/]+/u)
    .filter(Boolean)) {
    currentPath = join(currentPath, segment);
    try {
      if (lstatSync(currentPath).isSymbolicLink()) {
        return true;
      }
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }
  return false;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function assertSafeCodexArgs(args: readonly string[]): void {
  if (
    args.some(
      (arg) =>
        arg === '--' ||
        arg === '--sandbox' ||
        arg === '-s' ||
        arg.startsWith('-s') ||
        arg.startsWith('--sandbox=') ||
        arg === '--ask-for-approval' ||
        arg === '-a' ||
        arg.startsWith('-a') ||
        arg.startsWith('--ask-for-approval=') ||
        arg === '--approval-policy' ||
        arg.startsWith('--approval-policy=') ||
        arg === '--config' ||
        arg === '-c' ||
        arg.startsWith('-c') ||
        arg.startsWith('--config=') ||
        arg === '--enable' ||
        arg.startsWith('--enable=') ||
        arg === '--disable' ||
        arg.startsWith('--disable=') ||
        arg === '--remote' ||
        arg.startsWith('--remote=') ||
        arg === '--remote-auth-token-env' ||
        arg.startsWith('--remote-auth-token-env=') ||
        arg === '--cd' ||
        arg === '-C' ||
        arg.startsWith('-C') ||
        arg.startsWith('--cd=') ||
        arg === '--add-dir' ||
        arg.startsWith('--add-dir=') ||
        arg === '--profile' ||
        arg === '-p' ||
        arg.startsWith('-p') ||
        arg.startsWith('--profile=') ||
        arg === '--image' ||
        arg === '-i' ||
        arg.startsWith('-i') ||
        arg.startsWith('--image=') ||
        arg === '--output-last-message' ||
        arg === '-o' ||
        arg.startsWith('-o') ||
        arg.startsWith('--output-last-message=') ||
        arg === '--output-schema' ||
        arg.startsWith('--output-schema=') ||
        arg === '--ignore-rules' ||
        arg === '--ignore-user-config' ||
        arg === '--skip-git-repo-check' ||
        arg === '--ephemeral' ||
        arg === '--search' ||
        arg === '--oss' ||
        arg === '--local-provider' ||
        arg.startsWith('--local-provider=') ||
        arg === 'resume' ||
        arg === 'review' ||
        arg === 'help' ||
        arg === '--dangerously-bypass-approvals-and-sandbox' ||
        arg === '--dangerously-bypass-hook-trust' ||
        arg === '--yolo' ||
        arg.includes('danger-full-access') ||
        arg.includes('bypass'),
    )
  ) {
    throw new Error(
      'codex sandbox, approval, filesystem, and config boundaries are controlled by Tekon',
    );
  }
}
