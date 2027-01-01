import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import type { AgentAdapterConfig, CommandPolicy } from '../types/config.js';
import type { Artifact, CommandInvocation } from '../types/domain.js';
import type { CommandGateway } from './command-gateway.js';
import type { AgentAdapter, RoleProviderOverrides } from './agent-adapter.js';
import { AgentPostExecError, assertAgentProviderCapabilities } from './agent-adapter.js';
import { buildClaudeProviderEnv } from './claude-code-support.js';
import { compileClaudePermissions } from './claude-code-permissions.js';
import {
  ingestGeneralNodeOutput,
  isSessionNotFoundFailure,
  parseProviderStdout,
} from './general-output.js';
import {
  createMissingRequiredArtifactsDiagnostic,
  artifactDiagnosticFromError,
  ingestAgentManifestArtifacts,
} from './manifest-artifacts.js';
import { assertSafeProviderOverrideValue } from '../role/override-safety.js';
import {
  classifyProviderFailure,
  readTail,
} from './provider-diagnostics.js';

const READ_ONLY_CLAUDE_ALLOW_RULES = new Set([
  'Bash(git status)',
  'Bash(git diff)',
  'Bash(git log)',
]);

export interface BuiltClaudeCodeCommand extends CommandInvocation {
  stdin?: string;
}

export function buildClaudeCodeCommand(
  config: AgentAdapterConfig,
  input: {
    prompt: string;
    promptFile?: string;
    addDir?: string;
    resumeThreadId?: string;
    readOnlyWorkspace?: boolean;
  },
  commandPolicy?: CommandPolicy,
  providerOverrides?: RoleProviderOverrides,
): BuiltClaudeCodeCommand {
  assertSafeClaudeArgs(config.args ?? []);

  const args = [...(config.args ?? [])];

  if (config.outputFormat === 'json') {
    args.push('--output-format', 'json');
  } else if (config.outputFormat === 'stream-json') {
    args.push('--output-format', 'stream-json', '--verbose');
  }

  if (input.resumeThreadId) {
    assertSafeProviderOverrideValue('model', input.resumeThreadId);
    args.push('--resume', input.resumeThreadId);
  }

  // PD-10：角色级覆盖作为 Tekon 控制位注入（与用户 args 分离，保持单一
  // 权威）。Claude Code 没有稳定的 effort CLI 边界，非 default 值显式拒绝。
  if (
    providerOverrides?.effort !== undefined &&
    providerOverrides.effort !== 'default'
  ) {
    throw new Error(
      `ROLE_OVERRIDE_UNSUPPORTED: claude-code 适配器不支持 effort 覆盖（角色声明 effort=${providerOverrides.effort}）；请移除该字段或改用支持的 provider。`,
    );
  }
  if (providerOverrides?.model !== undefined) {
    // 与 codex 同一白名单：即使纯函数被绕过 resolve 直接调用，也不让
    // 含选项前缀/空白/Shell 元字符的值进入 --model。
    assertSafeProviderOverrideValue('model', providerOverrides.model);
    args.push('--model', providerOverrides.model);
  }

  if (input.addDir) {
    args.push('--add-dir', input.addDir);
  }

  const permissions = compileClaudePermissions(
    config.permissionProfile,
    commandPolicy,
  );
  // MF-07: In read-only workspace mode, strip writable script allow rules
  // (npm/pnpm test/build/lint/typecheck) and retain only read-only git commands.
  const allowTools = input.readOnlyWorkspace
    ? permissions.allow.filter((rule) => READ_ONLY_CLAUDE_ALLOW_RULES.has(rule))
    : permissions.allow;
  const denyTools = input.readOnlyWorkspace
    ? [...new Set([...permissions.deny, 'Edit', 'Write', 'NotebookEdit'])]
    : permissions.deny;
  appendToolRules(args, '--allowedTools', allowTools);
  appendToolRules(args, '--disallowedTools', denyTools);
  if (permissions.ask.length > 0) {
    args.push(
      '--settings',
      JSON.stringify({ permissions: { ask: permissions.ask } }),
    );
  }

  args.push('--permission-mode', permissionModeFor(config));

  if (config.promptMode === 'arg-append') {
    // Claude's tool flags accept a variadic list. Use the generated argv
    // terminator so a prompt beginning with `--` remains positional data and
    // cannot be consumed as another permission rule.
    args.push('--', input.prompt);
  } else if (config.promptMode === 'file') {
    if (!input.promptFile) {
      throw new Error('promptMode=file requires promptFile');
    }
    args.push('--prompt-file', input.promptFile);
  }

  return {
    tool: config.command ?? 'claude',
    args,
    stdin: config.promptMode === 'stdin' ? input.prompt : undefined,
  };
}

export function createClaudeCodeAdapter(
  config: AgentAdapterConfig,
  gateway: CommandGateway,
): AgentAdapter {
  assertAgentProviderCapabilities(config);

  return {
    providerName: 'claude-code',
    async runAgent(input) {
      const startedAt = Date.now();
      const manifestPath = join(input.outputDir, 'artifact-manifest.json');

      const mcpEnvExtra: Record<string, string> = {};
      let tempMcpConfigPath: string | undefined;
      if (input.mountedMcps && input.mountedMcps.length > 0) {
        mkdirSync(input.outputDir, { recursive: true });
        tempMcpConfigPath = join(
          input.outputDir,
          `mcp-config-${randomUUID().slice(0, 8)}.json`,
        );
        const mcpServers: Record<string, { command: string; args: string[] }> = {};
        for (const srv of input.mountedMcps) {
          mcpServers[srv.id] = { command: srv.command, args: [...srv.args] };
          for (const envName of srv.envNames) {
            const val = process.env[envName];
            if (val !== undefined) mcpEnvExtra[envName] = val;
          }
        }
        writeFileSync(
          tempMcpConfigPath,
          JSON.stringify({ mcpServers }, null, 2),
          { encoding: 'utf8', mode: 0o600 },
        );
      }

      const executeOnce = async (
        resumeThreadId?: string,
        promptOverride?: string,
      ) => {
        const command = buildClaudeCodeCommand(
          config,
          {
            prompt: promptOverride ?? input.prompt,
            addDir: input.outputDir,
            resumeThreadId,
            readOnlyWorkspace: input.readOnlyWorkspace,
          },
          input.commandPolicy,
          input.providerOverrides,
        );
        if (tempMcpConfigPath) {
          command.args.push('--mcp-config', tempMcpConfigPath, '--strict-mcp-config');
        }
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
              ...buildClaudeProviderEnv(process.env, config.passthroughEnv),
              ...mcpEnvExtra,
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
      let command: ReturnType<typeof buildClaudeCodeCommand>;
      let result: Awaited<ReturnType<typeof gateway.run>>;
      let parsedStdout: ReturnType<typeof parseProviderStdout> | undefined;

      try {
        ({ command, result } = await executeOnce(input.resumeThreadId));

        parsedStdout =
          result.status === 'executed'
            ? parseProviderStdout('claude-code', result.stdoutPath)
            : undefined;

        // T3 + MF-05: Only fall back to stateless invocation when the failure
        // explicitly indicates a missing/expired session from stderr or structured
        // protocolError (covering both non-zero exit and exit-0 protocol errors).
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
              ? parseProviderStdout('claude-code', result.stdoutPath)
              : undefined;
        }
      } finally {
        if (tempMcpConfigPath && existsSync(tempMcpConfigPath)) {
          try {
            unlinkSync(tempMcpConfigPath);
          } catch {
            // Best-effort cleanup
          }
        }
      }

      if (result.status !== 'executed') {
        return {
          provider: 'claude-code',
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          outputFiles: [],
          timedOut: false,
          cancelled: result.status === 'rejected' && Boolean(result.cancelled),
          diagnostic: classifyProviderFailure({
            provider: 'claude-code',
            command: command.tool,
            result,
            signal: input.signal,
            cwd: input.worktreeLease.worktreePath,
          }),
        };
      }

      if (result.exitCode !== 0 || result.timedOut) {
        return {
          provider: 'claude-code',
          exitCode: result.exitCode === 0 ? 1 : result.exitCode,
          durationMs: result.durationMs,
          outputFiles: [result.stdoutPath, result.stderrPath],
          tokenUsage: parsedStdout?.tokenUsage,
          timedOut: result.timedOut,
          cancelled: Boolean(input.signal?.aborted),
          diagnostic: classifyProviderFailure({
            provider: 'claude-code',
            command: command.tool,
            result,
            signal: input.signal,
            cwd: input.worktreeLease.worktreePath,
            protocolError: parsedStdout?.protocolError,
          }),
        };
      }

      // MF-04: Always fail on structured protocolError (`is_error: true`) even
      // when exitCode === 0 and allowGeneralFallback === true.
      if (parsedStdout?.protocolError) {
        return {
          provider: 'claude-code',
          exitCode: 1,
          durationMs: result.durationMs,
          outputFiles: [result.stdoutPath, result.stderrPath],
          tokenUsage: parsedStdout?.tokenUsage,
          timedOut: result.timedOut,
          diagnostic: classifyProviderFailure({
            provider: 'claude-code',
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
              provider: 'claude-code',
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
          const diagnostic = artifactDiagnosticFromError(error);
          return {
            provider: 'claude-code',
            exitCode: 1,
            durationMs: result.durationMs,
            outputFiles: [result.stdoutPath, result.stderrPath],
            ...(parsedStdout?.tokenUsage
              ? { tokenUsage: parsedStdout.tokenUsage }
              : {}),
            timedOut: result.timedOut,
            ...(diagnostic ? { diagnostic } : {}),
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
            provider: 'claude-code',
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
        provider: 'claude-code',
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

function permissionModeFor(config: AgentAdapterConfig): string {
  if (config.permissionProfile.approval === 'on-request') {
    return 'default';
  }
  return 'acceptEdits';
}

function assertSafeClaudeArgs(args: readonly string[]): void {
  for (const arg of args) {
    if (arg === '--') {
      throw new Error('claude argument terminator is controlled by Tekon');
    }

    const option = arg.startsWith('--') ? arg.split('=', 1)[0] : arg;
    if (CLAUDE_PERMISSION_OPTIONS.has(option)) {
      if (option.includes('permission-mode') || option === '--permissionMode') {
        throw new Error('claude permission mode is controlled by Tekon');
      }
      throw new Error('claude permission arguments are controlled by Tekon');
    }

    if (
      arg === 'bypassPermissions' ||
      arg.includes('bypassPermissions') ||
      arg.includes('dangerously-skip-permissions') ||
      arg.includes('dangerouslySkipPermissions') ||
      arg.includes('allow-dangerously-skip-permissions') ||
      arg.includes('allowDangerouslySkipPermissions')
    ) {
      throw new Error('claude bypass permissions mode is not allowed');
    }
  }
}

const CLAUDE_PERMISSION_OPTIONS = new Set([
  '--allowedTools',
  '--allowed-tools',
  '--disallowedTools',
  '--disallowed-tools',
  '--settings',
  '--setting-sources',
  '--settingSources',
  '--permission-mode',
  '--permissionMode',
  '--permission-prompt',
  '--permissionPrompt',
  '--permission-prompt-tool',
  '--permissionPromptTool',
  '--tools',
  '--add-dir',
  '--addDir',
  '--agents',
]);

function appendToolRules(
  args: string[],
  option: '--allowedTools' | '--disallowedTools',
  rules: readonly string[],
): void {
  if (rules.length === 0) {
    return;
  }
  args.push(option, ...rules);
}
