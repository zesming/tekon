import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

import type { AgentAdapterConfig } from '../types/config.js';
import type { Artifact, CommandInvocation } from '../types/domain.js';
import { assertSafeProviderOverrideValue } from '../role/override-safety.js';
import type {
  AgentAdapter,
  RoleProviderOverrides,
} from './agent-adapter.js';
import { AgentPostExecError, assertAgentProviderCapabilities } from './agent-adapter.js';
import type { CommandGateway } from './command-gateway.js';
import {
  ingestGeneralNodeOutput,
  isSessionNotFoundFailure,
  parseProviderStdout,
} from './general-output.js';
import {
  artifactDiagnosticFromError,
  createMissingRequiredArtifactsDiagnostic,
  ingestAgentManifestArtifacts,
} from './manifest-artifacts.js';
import { classifyProviderFailure, readTail } from './provider-diagnostics.js';

export interface BuiltAgyCommand extends CommandInvocation {
  stdin?: string;
}

/**
 * Maximum UTF-8 byte length allowed for the full `-p=<prompt>` argv element
 * (+ NUL terminator) in legacy `promptMode: 'arg-append'`, safely below
 * Linux's 128 KiB `MAX_ARG_STRLEN` single-argument limit (MF-03).
 */
export const MAX_AGY_ARGV_PROMPT_BYTES = 96 * 1024;

const AGY_PROVIDER_SAFE_ENV_KEYS = [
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
  'GOOGLE_API_KEY',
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

const AGY_PROVIDER_ENV_PREFIXES = [
  'AGY_',
  'ANTIGRAVITY_',
  'GEMINI_',
] as const;

const VALID_AGY_EFFORTS = new Set([
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

export function buildAgyProviderEnv(
  source: NodeJS.ProcessEnv = process.env,
  passthroughEnv: readonly string[] = [],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    const allowed =
      (AGY_PROVIDER_SAFE_ENV_KEYS as readonly string[]).includes(key) ||
      AGY_PROVIDER_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
      passthroughEnv.includes(key);
    if (allowed && value) {
      env[key] = value;
    }
  }
  return env;
}

function assertSafeAgyArgs(args: readonly string[]): void {
  for (const arg of args) {
    if (/dangerously[-_]?skip[-_]?permissions/iu.test(arg)) {
      throw new Error('agy bypass permissions mode is not allowed');
    }
    if (arg === '--') {
      throw new Error('agy argument terminator is controlled by Tekon');
    }
  }
  // Enforce strict fail-closed arg control by provider identity (MF-02),
  // regardless of custom command path/basename (e.g. `agy-alt`).
  if (args.length > 0) {
    throw new Error(
      `agy argument ${args[0]} is not allowed; agy arguments are controlled by Tekon`,
    );
  }
}

function splitPlatformSegments(pathValue: string): string[] {
  const splitRe = sep === '\\' ? /[\\/]+/u : /\/+/u;
  return pathValue.split(splitRe).filter(Boolean);
}

function isPathInside(parent: string, candidate: string): boolean {
  const rel = relative(resolve(parent), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Resolves the deepest existing ancestor of `targetPath` via `realpathSync`
 * and re-attaches any not-yet-created suffix segments. Handles macOS `/tmp` ->
 * `/private/tmp` aliases as well as synthetic non-existent unit-test paths.
 */
function resolveRealPrefix(targetPath: string): string {
  let current = resolve(targetPath);
  const missing: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    const rel = relative(parent, current);
    if (rel) missing.unshift(rel);
    current = parent;
  }
  let realBase = current;
  try {
    if (existsSync(current)) {
      realBase = realpathSync(current);
    }
  } catch {
    // keep current if unreadable
  }
  return missing.length > 0 ? join(realBase, ...missing) : realBase;
}

function pathIncludesSymlink(scopeRoot: string, relativeTail: string): boolean {
  if (!relativeTail) return false;
  let currentPath = resolve(scopeRoot);
  for (const segment of splitPlatformSegments(relativeTail)) {
    currentPath = join(currentPath, segment);
    try {
      if (lstatSync(currentPath).isSymbolicLink()) {
        return true;
      }
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        return false;
      }
      throw error;
    }
  }
  return false;
}

function findRelativeTailInsideScope(
  scopeRaw: string,
  scopeReal: string,
  normalizedCandidate: string,
): string {
  // Walk all the way up and keep the SHALLOWEST (top-most) ancestor whose
  // realpath equals `scopeReal`. Not returning early on an inner match ensures
  // a self-referential symlink like `/scope/link -> /scope` in `/scope/link/x`
  // yields `link/x` so `pathIncludesSymlink` inspects and rejects `link`.
  let cursor = resolve(normalizedCandidate);
  const tailSegments: string[] = [];
  let shallowestTail: string | undefined;
  while (true) {
    let matchesScope = cursor === scopeRaw || cursor === scopeReal;
    if (!matchesScope) {
      try {
        if (existsSync(cursor) && realpathSync(cursor) === scopeReal) {
          matchesScope = true;
        }
      } catch {
        // keep walking upward
      }
    }
    if (matchesScope) {
      shallowestTail = tailSegments.length > 0 ? join(...tailSegments) : '';
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    const seg = relative(parent, cursor);
    if (seg) tailSegments.unshift(seg);
    cursor = parent;
  }
  return (
    shallowestTail ??
    relative(scopeReal, resolveRealPrefix(normalizedCandidate))
  );
}

function assertSafeAgyAddDir(
  config: AgentAdapterConfig,
  addDir: string,
): string {
  if (!isAbsolute(addDir)) {
    throw new Error('agy writable --add-dir must be an absolute path');
  }
  if (splitPlatformSegments(addDir).includes('..')) {
    throw new Error(
      'agy writable --add-dir cannot contain path traversal segments (..)',
    );
  }
  const normalized = normalize(addDir);
  const realCandidate = resolveRealPrefix(normalized);
  const scopes = [
    ...config.permissionProfile.filesystemScope,
    ...(config.artifactOutputRoots ?? []),
  ];

  let matchedScope: { raw: string; real: string } | undefined;
  for (const scope of scopes) {
    const scopeReal = resolveRealPrefix(scope);
    if (isPathInside(scopeReal, realCandidate)) {
      matchedScope = { raw: resolve(scope), real: scopeReal };
      break;
    }
  }

  if (!matchedScope) {
    throw new Error(
      'agy writable --add-dir must stay within the configured repository/run filesystemScope',
    );
  }

  const relativeTail = findRelativeTailInsideScope(
    matchedScope.raw,
    matchedScope.real,
    normalized,
  );

  if (pathIncludesSymlink(matchedScope.real, relativeTail)) {
    throw new Error('agy writable --add-dir cannot traverse symlinks');
  }
  return realCandidate;
}

export function buildAgyCommand(
  config: AgentAdapterConfig,
  input: {
    prompt: string;
    addDir?: string;
    resumeThreadId?: string;
    readOnlyWorkspace?: boolean;
  },
  providerOverrides?: RoleProviderOverrides,
): BuiltAgyCommand {
  const command = config.command ?? 'agy';
  assertSafeAgyArgs(config.args ?? []);
  const args: string[] = [];

  if (config.promptMode === 'file') {
    throw new Error('agy promptMode=file is not supported');
  }

  const useStreamJsonStdin = config.promptMode === 'stdin';
  if (useStreamJsonStdin) {
    if (config.outputFormat !== 'stream-json') {
      throw new Error(
        `AGY_UNSUPPORTED_FORMAT: agy promptMode=stdin requires outputFormat=stream-json (got ${config.outputFormat})`,
      );
    }
    args.push('--input-format', 'stream-json', '--output-format', 'stream-json');
  } else if (config.outputFormat === 'json') {
    args.push('--output-format', 'json');
  } else if (config.outputFormat === 'stream-json') {
    args.push('--output-format', 'stream-json');
  }

  if (input.resumeThreadId) {
    assertSafeProviderOverrideValue('model', input.resumeThreadId);
    args.push('--resume', input.resumeThreadId);
  }

  if (providerOverrides?.model !== undefined) {
    assertSafeProviderOverrideValue('model', providerOverrides.model);
    args.push('--model', providerOverrides.model);
  }

  if (
    providerOverrides?.effort !== undefined &&
    providerOverrides.effort !== 'default'
  ) {
    assertSafeProviderOverrideValue('effort', providerOverrides.effort);
    if (!VALID_AGY_EFFORTS.has(providerOverrides.effort)) {
      throw new Error(
        `ROLE_OVERRIDE_UNSUPPORTED: agy 适配器不支持 effort=${providerOverrides.effort}（允许值: none/low/medium/high/xhigh/max）。`,
      );
    }
    args.push('--effort', providerOverrides.effort);
  }

  // MF-02: Union config.permissionProfile.sandbox === 'read-only' with
  // input.readOnlyWorkspace so the strictest read-only posture always wins.
  const effectiveReadOnly =
    Boolean(input.readOnlyWorkspace) ||
    config.permissionProfile.sandbox === 'read-only';

  const READ_ONLY_COMMAND_ALLOW = [
    'command(git status)',
    'command(git status *)',
    'command(git diff)',
    'command(git diff *)',
    'command(git log)',
    'command(git log *)',
    'command(git show *)',
    'command(ls)',
    'command(ls *)',
    'command(wc *)',
  ];

  if (effectiveReadOnly) {
    // Headless `--sandbox` without `--mode accept-edits|auto` keeps
    // `permission_mode: request-review` so all file writes/edits and arbitrary
    // commands are auto-denied, while `--settings permissions.allow` permits
    // exact read-only inspection commands (verified on agy 1.6.5 where
    // `--mode plan` ignored permissions.allow and forced plan-artifact output).
    const readOnlySettings = JSON.stringify({
      permissions: {
        allow: READ_ONLY_COMMAND_ALLOW,
      },
    });
    args.push('--disable-slash-commands', '--sandbox', '--settings', readOnlySettings);
  } else if (config.permissionProfile.approval === 'on-request') {
    // MF-02 fail-closed: agy CLI only exposes `--mode plan|accept-edits|auto`
    // and has no CLI flag that guarantees interactive per-edit confirmation
    // without risking inheriting external auto-edit settings.
    throw new Error(
      'AGY_APPROVAL_UNSUPPORTED: agy CLI 在可写工作区下不支持可强制校验的 approval=on-request 模式（--mode 仅支持 plan/accept-edits/auto）；请改用只读节点（readOnlyWorkspace / sandbox=read-only）或显式配置 approval=on-failure。',
    );
  } else {
    const writableSettings = JSON.stringify({
      permissions: {
        allow: [
          ...READ_ONLY_COMMAND_ALLOW,
          'command(pnpm *)',
          'command(npm *)',
          'command(npx *)',
          'command(node *)',
        ],
      },
    });
    args.push(
      '--disable-slash-commands',
      '--mode',
      'accept-edits',
      '--settings',
      writableSettings,
    );
    if (input.addDir) {
      args.push('--add-dir', assertSafeAgyAddDir(config, input.addDir));
    }
  }

  if (useStreamJsonStdin) {
    return {
      tool: command,
      args,
      stdin: `${JSON.stringify({ event: 'user', message: { content: input.prompt } })}\n`,
    };
  }

  const promptArg = `-p=${input.prompt}`;
  const promptArgBytes = Buffer.byteLength(promptArg, 'utf8') + 1;
  if (promptArgBytes > MAX_AGY_ARGV_PROMPT_BYTES) {
    throw new Error(
      `AGY_PROMPT_TOO_LARGE: agy argv 参数大小（${promptArgBytes} 字节，含 -p= 与 NUL）超过跨平台安全上限 ${MAX_AGY_ARGV_PROMPT_BYTES} 字节，请改用 promptMode=stdin（stream-json）或精简上下文后重试。`,
    );
  }

  // Always attach the prompt with `-p=<prompt>` so leading dashes in prompt text
  // are never interpreted as CLI flags by agy's flag parser.
  args.push(promptArg);

  return {
    tool: command,
    args,
  };
}

export function createAgyAdapter(
  config: AgentAdapterConfig,
  gateway: CommandGateway,
): AgentAdapter {
  assertAgentProviderCapabilities(config);

  return {
    providerName: 'agy',
    async runAgent(input) {
      const startedAt = Date.now();
      const manifestPath = join(input.outputDir, 'artifact-manifest.json');

      const executeOnce = async (
        resumeThreadId?: string,
        promptOverride?: string,
      ) => {
        const command = buildAgyCommand(
          config,
          {
            prompt: promptOverride ?? input.prompt,
            addDir: input.outputDir,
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
              ...buildAgyProviderEnv(process.env, config.passthroughEnv),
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
      let { command, result } = await executeOnce(input.resumeThreadId);

      let parsedStdout =
        result.status === 'executed'
          ? parseProviderStdout('agy', result.stdoutPath)
          : undefined;

      // T3 + MF-05: Fall back to stateless full prompt only on explicit
      // session/conversation-not-found errors from stderr or structured protocolError
      // (covering both non-zero exit and exit-0 protocol errors).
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
            ? parseProviderStdout('agy', result.stdoutPath)
            : undefined;
      }

      if (result.status !== 'executed') {
        return {
          provider: 'agy',
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          outputFiles: [],
          timedOut: false,
          cancelled: result.status === 'rejected' && Boolean(result.cancelled),
          diagnostic: classifyProviderFailure({
            provider: 'agy',
            command: command.tool,
            result,
            signal: input.signal,
            cwd: input.worktreeLease.worktreePath,
          }),
        };
      }

      if (result.exitCode !== 0 || result.timedOut) {
        return {
          provider: 'agy',
          exitCode: result.exitCode === 0 ? 1 : result.exitCode,
          durationMs: result.durationMs,
          outputFiles: [result.stdoutPath, result.stderrPath],
          timedOut: result.timedOut,
          cancelled: Boolean(input.signal?.aborted),
          ...(parsedStdout?.tokenUsage ? { tokenUsage: parsedStdout.tokenUsage } : {}),
          diagnostic: classifyProviderFailure({
            provider: 'agy',
            command: command.tool,
            result,
            signal: input.signal,
            cwd: input.worktreeLease.worktreePath,
            protocolError: parsedStdout?.protocolError,
          }),
        };
      }

      if (parsedStdout?.protocolError) {
        return {
          provider: 'agy',
          exitCode: 1,
          durationMs: result.durationMs,
          outputFiles: [result.stdoutPath, result.stderrPath],
          timedOut: result.timedOut,
          ...(parsedStdout?.tokenUsage ? { tokenUsage: parsedStdout.tokenUsage } : {}),
          diagnostic: classifyProviderFailure({
            provider: 'agy',
            command: command.tool,
            result,
            protocolError: parsedStdout.protocolError,
          }),
        };
      }

      let artifacts: Artifact[] = [];
      let artifactOutputFiles: string[] = [];
      let handoffBrief: string | undefined;

      if (
        input.readOnlyWorkspace ||
        (input.allowGeneralFallback && !existsSync(manifestPath))
      ) {
        let ingested: Awaited<ReturnType<typeof ingestGeneralNodeOutput>>;
        try {
          ingested = await ingestGeneralNodeOutput({
            runInput: input,
            assistantText: parsedStdout?.assistantText,
          });
        } catch (error) {
          if (parsedStdout?.tokenUsage) {
            throw new AgentPostExecError(error, parsedStdout.tokenUsage);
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
              provider: 'agy',
              exitCode: 1,
              durationMs: result.durationMs,
              outputFiles: [result.stdoutPath, result.stderrPath],
              artifacts,
              ...(parsedStdout?.tokenUsage
                ? { tokenUsage: parsedStdout.tokenUsage }
                : {}),
              timedOut: result.timedOut,
              diagnostic,
            };
          }
        }
      } else if (input.artifactStore) {
        try {
          artifacts = await ingestAgentManifestArtifacts({
            runInput: input,
            manifestPath,
          });
          artifactOutputFiles = artifacts.map((artifact) => artifact.path);
        } catch (error) {
          return {
            provider: 'agy',
            exitCode: 1,
            durationMs: result.durationMs,
            outputFiles: [result.stdoutPath, result.stderrPath],
            ...(parsedStdout?.tokenUsage
              ? { tokenUsage: parsedStdout.tokenUsage }
              : {}),
            timedOut: result.timedOut,
            diagnostic: artifactDiagnosticFromError(error),
          };
        }
      }

      if (!input.allowGeneralFallback) {
        const diagnostic = createMissingRequiredArtifactsDiagnostic({
          required: input.requiredArtifactTypes,
          artifacts,
        });
        if (diagnostic) {
          return {
            provider: 'agy',
            exitCode: 1,
            durationMs: result.durationMs,
            outputFiles: [
              result.stdoutPath,
              result.stderrPath,
              ...artifactOutputFiles,
            ],
            artifacts,
            ...(parsedStdout?.tokenUsage
              ? { tokenUsage: parsedStdout.tokenUsage }
              : {}),
            timedOut: result.timedOut,
            diagnostic,
          };
        }
      }

      return {
        provider: 'agy',
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        outputFiles: [
          result.stdoutPath,
          result.stderrPath,
          ...artifactOutputFiles,
        ],
        artifacts,
        ...(parsedStdout?.assistantText
          ? { assistantText: parsedStdout.assistantText }
          : {}),
        ...(parsedStdout?.providerThreadId
          ? { providerThreadId: parsedStdout.providerThreadId }
          : {}),
        ...(parsedStdout?.tokenUsage
          ? { tokenUsage: parsedStdout.tokenUsage }
          : {}),
        ...(handoffBrief ? { handoffBrief } : {}),
        ...(sessionResumeFallback ? { sessionResumeFallback: true } : {}),
        timedOut: result.timedOut,
      };
    },
  };
}
