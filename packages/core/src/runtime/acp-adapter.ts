import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';

import { resolveTekonHome } from '../hub/hub-db.js';
import { redactSecrets } from '../security/secrets.js';
import type { AgentAdapterConfig } from '../types/config.js';
import type { AgentAdapter, AgentRunInput, AgentRunResult } from './agent-adapter.js';
import type { CommandGateway } from './command-gateway.js';

const MAX_ACP_LINE_BYTES = 2 * 1024 * 1024; // 2 MiB per JSON-RPC frame
const MAX_ACP_OUTPUT_CHARS = 4 * 1024 * 1024; // 4 MiB total assistant text cap
const DEFAULT_ACP_INIT_TIMEOUT_MS = 10_000;
const SUPPORTED_ACP_PROTOCOL_VERSIONS = new Set<number>([1]);

/**
 * R2-5: Shared initialize response validator used by BOTH `probeAcpAgent` and `createAcpAdapter`
 * so probe and execution enforce identical protocol version compatibility!
 */
function validateAcpInitResponse(res: Record<string, unknown> | undefined | null): {
  protocolVersion: number;
  agentInfo: Record<string, unknown>;
  agentCapabilities: Record<string, unknown>;
} {
  if (!res || typeof res !== 'object') {
    throw new Error('ACP_INVALID_INIT: ACP 服务端 initialize 响应为空。');
  }
  const pv = res.protocolVersion;
  if (typeof pv !== 'number' || !Number.isInteger(pv) || !SUPPORTED_ACP_PROTOCOL_VERSIONS.has(pv)) {
    throw new Error(
      `ACP_UNSUPPORTED_PROTOCOL: ACP 服务端协议版本 '${String(pv)}' 不受支持（仅支持 ${[...SUPPORTED_ACP_PROTOCOL_VERSIONS].join(', ')}）。`,
    );
  }
  const agentInfo =
    res.agentInfo && typeof res.agentInfo === 'object'
      ? (res.agentInfo as Record<string, unknown>)
      : {};
  const agentCapabilities =
    res.agentCapabilities && typeof res.agentCapabilities === 'object'
      ? (res.agentCapabilities as Record<string, unknown>)
      : {};
  return { protocolVersion: pv, agentInfo, agentCapabilities };
}

export interface AcpServerSpec {
  id: string;
  name: string;
  command: string;
  args: string[];
  description?: string;
}

export interface AcpProbeResult {
  available: boolean;
  command: string;
  args: string[];
  protocolVersion: number | null;
  agentName: string | null;
  agentVersion: string | null;
  capabilities: Record<string, unknown>;
  error?: string;
}

const SAFE_ACP_BIN_RE = /^[A-Za-z0-9._/@:-]{1,200}$/u;

function assertSafeAcpCommand(command: string, args: string[]): void {
  const bin = command.trim();
  if (!bin || bin.startsWith('-') || !SAFE_ACP_BIN_RE.test(bin) || bin.includes('..')) {
    throw new Error(`ACP_INVALID_COMMAND: 非法的 ACP 执行命令 '${command}'。`);
  }
  for (const a of args) {
    if (typeof a !== 'string' || a.includes('\0') || a.length > 512) {
      throw new Error('ACP_INVALID_ARGS: ACP 参数包含非法字符或超长内容。');
    }
  }
}

/**
 * M3 Security Boundary: Custom ACP agents may ONLY be loaded from user-level `~/.tekon/agents.yaml`
 * (NEVER from untrusted project-local `.tekon/config.yaml`!) to prevent repository RCE.
 */
export function loadTrustedAcpAgentSpecs(userHome?: string): AcpServerSpec[] {
  const builtIn: AcpServerSpec[] = [
    {
      id: 'agy-acp',
      name: 'Antigravity ACP Server',
      command: 'agy',
      args: ['acp', '--stdio'],
      description: '本机 Antigravity Desktop 内置 ACP JSON-RPC 2.0 协议服务端',
    },
  ];
  const cfgPath = join(resolveTekonHome(userHome), 'agents.yaml');
  if (!existsSync(cfgPath)) return builtIn;
  try {
    const parsed = parseYaml(readFileSync(cfgPath, 'utf8')) as {
      acpAgents?: Array<{
        id?: unknown;
        name?: unknown;
        command?: unknown;
        args?: unknown;
        description?: unknown;
      }>;
    } | null;
    if (!parsed || !Array.isArray(parsed.acpAgents)) return builtIn;
    const out = [...builtIn];
    for (const item of parsed.acpAgents) {
      if (typeof item.id !== 'string' || typeof item.command !== 'string') continue;
      const args = Array.isArray(item.args)
        ? item.args.filter((x): x is string => typeof x === 'string')
        : [];
      try {
        assertSafeAcpCommand(item.command, args);
      } catch {
        continue;
      }
      const existingIdx = out.findIndex((s) => s.id === item.id);
      const spec: AcpServerSpec = {
        id: item.id.trim(),
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.id.trim(),
        command: item.command.trim(),
        args,
        description: typeof item.description === 'string' ? item.description.trim() : undefined,
      };
      if (existingIdx >= 0) out[existingIdx] = spec;
      else out.push(spec);
    }
    return out;
  } catch {
    return builtIn;
  }
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

class AcpStdioClient {
  private readonly proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buffer = '';
  private closed = false;
  private readonly pending = new Map<
    number,
    {
      resolve: (res: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly onNotification: (method: string, params: Record<string, unknown>) => void;
  private readonly onServerRequest: (
    id: number | string,
    method: string,
    params: Record<string, unknown>,
  ) => void;

  constructor(options: {
    command: string;
    args: string[];
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    onNotification: (method: string, params: Record<string, unknown>) => void;
    onServerRequest: (
      id: number | string,
      method: string,
      params: Record<string, unknown>,
    ) => void;
    onStderrLine?: (line: string) => void;
  }) {
    assertSafeAcpCommand(options.command, options.args);
    this.onNotification = options.onNotification;
    this.onServerRequest = options.onServerRequest;

    this.proc = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      if (this.buffer.length > MAX_ACP_LINE_BYTES * 2) {
        this.destroy(new Error('ACP_FRAME_TOO_LARGE: ACP 服务端输出单帧超过 2 MiB 上限。'));
        return;
      }
      let nl = this.buffer.indexOf('\n');
      while (nl !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line) this.handleLine(line);
        nl = this.buffer.indexOf('\n');
      }
    });

    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/u)) {
        if (line.trim()) options.onStderrLine?.(line.trim());
      }
    });

    this.proc.on('error', (err) => {
      this.destroy(err);
    });
    this.proc.on('exit', (code, sig) => {
      this.destroy(
        new Error(
          `ACP_PROCESS_EXITED: ACP 子进程已退出 (code=${code ?? 'null'}, signal=${sig ?? 'none'})。`,
        ),
      );
    });
  }

  private handleLine(line: string): void {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      // Server-initiated JSON-RPC request (e.g. `session/request_permission`, `fs/write_text_file`)
      this.onServerRequest(msg.id, msg.method, msg.params ?? {});
      return;
    }
    if (msg.method) {
      this.onNotification(msg.method, msg.params ?? {});
      return;
    }
    if (typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(
          new Error(
            `ACP_RPC_ERROR(${msg.error.code ?? -32000}): ${msg.error.message ?? 'Unknown ACP error'}`,
          ),
        );
      } else {
        entry.resolve(msg.result ?? {});
      }
    }
  }

  public request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error('ACP_CLOSED: ACP 客户端连接已关闭。'));
    }
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP_TIMEOUT: ACP 请求 '${method}' 超时 (${timeoutMs}ms)。`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(payload);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public notify(method: string, params: Record<string, unknown>): boolean {
    if (this.closed) return false;
    try {
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
      return true;
    } catch {
      return false;
    }
  }

  public respondError(id: number | string, code: number, message: string): void {
    if (this.closed) return;
    try {
      this.proc.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`,
      );
    } catch {
      // ignore
    }
  }

  public respondResult(id: number | string, result: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
    } catch {
      // ignore
    }
  }

  public destroy(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(reason ?? new Error('ACP_CLOSED: 连接已关闭。'));
    }
    this.pending.clear();
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    try {
      this.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

/**
 * Probes any ACP-compatible stdio agent server (such as real local `agy acp --stdio`)
 * by performing an authentic JSON-RPC 2.0 `initialize` handshake and immediately terminating cleanly.
 */
export async function probeAcpAgent(
  command = 'agy',
  args: string[] = ['acp', '--stdio'],
  timeoutMs = 5_000,
): Promise<AcpProbeResult> {
  try {
    assertSafeAcpCommand(command, args);
  } catch (err) {
    return {
      available: false,
      command,
      args,
      protocolVersion: null,
      agentName: null,
      agentVersion: null,
      capabilities: {},
      error: err instanceof Error ? err.message : String(err),
    };
  }
  let client: AcpStdioClient | null = null;
  try {
    client = new AcpStdioClient({
      command,
      args,
      onNotification: () => undefined,
      onServerRequest: (id) => {
        client?.respondError(id, -32601, 'Not supported during probe');
      },
    });
    const res = await client.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'tekon', version: '0.47.0' },
      },
      timeoutMs,
    );
    const validated = validateAcpInitResponse(res);
    return {
      available: true,
      command,
      args,
      protocolVersion: validated.protocolVersion,
      agentName: typeof validated.agentInfo.name === 'string' ? validated.agentInfo.name : command,
      agentVersion:
        typeof validated.agentInfo.version === 'string' ? validated.agentInfo.version : null,
      capabilities: validated.agentCapabilities,
    };
  } catch (err) {
    return {
      available: false,
      command,
      args,
      protocolVersion: null,
      agentName: null,
      agentVersion: null,
      capabilities: {},
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    client?.destroy();
  }
}

function extractTextFromSessionUpdate(params: Record<string, unknown>): string {
  const update =
    params.update && typeof params.update === 'object'
      ? (params.update as Record<string, unknown>)
      : params;
  const kind = String(update.sessionUpdate ?? update.type ?? '');
  if (kind === 'agent_message_chunk' || kind === 'text' || kind === 'message') {
    const content = update.content;
    if (typeof content === 'string') return content;
    if (content && typeof content === 'object') {
      const text = (content as Record<string, unknown>).text;
      if (typeof text === 'string') return text;
    }
    if (typeof update.text === 'string') return update.text;
  }
  return '';
}

const READ_ONLY_FORBIDDEN_SERVER_METHODS = new Set([
  'fs/write_text_file',
  'terminal/create',
  'session/request_permission',
]);

export interface AcpAdapterOptions {
  /** Trusted ACP command (defaults to `agy`). */
  command?: string;
  /** Trusted ACP args (defaults to `['acp', '--stdio']`). */
  args?: string[];
  timeoutMs?: number;
}

/**
 * M3 Universal ACP (Agent Client Protocol) Adapter:
 * - JSON-RPC 2.0 NDJSON over stdio (`initialize` -> `session/new` or `session/resume` -> `session/prompt`)
 * - Streams `session/update` chunks via `onOutputLine`
 * - Registers live mid-turn steer delivery on `input.onRegisterLiveSteer` (#14)
 * - Fail-closed server-request permission gate when `readOnlyWorkspace === true`
 * - Clean `session/cancel` propagation on `AbortSignal`
 */
export function createAcpAdapter(
  config: AgentAdapterConfig,
  _gateway?: CommandGateway,
  options?: AcpAdapterOptions,
): AgentAdapter {
  const command = options?.command ?? config.command ?? 'agy';
  const baseArgs = options?.args ?? (config.args.length > 0 ? config.args : ['acp', '--stdio']);
  const timeoutMs = options?.timeoutMs ?? config.timeoutMs ?? 300_000;

  return {
    async runAgent(input: AgentRunInput): Promise<AgentRunResult> {
      const startedAt = Date.now();
      if (input.signal?.aborted) {
        return {
          provider: 'acp',
          exitCode: null,
          durationMs: 0,
          outputFiles: [],
          cancelled: true,
        };
      }

      const effectiveArgs = [...baseArgs];
      if (input.readOnlyWorkspace && command === 'agy' && !effectiveArgs.includes('--sandbox')) {
        effectiveArgs.push('--sandbox');
      }

      mkdirSync(input.outputDir, { recursive: true });
      const transcriptPath = join(input.outputDir, 'acp-transcript.md');

      let assistantText = '';
      let activeSessionId: string | null = null;
      let inputTokens: number | undefined;
      let cachedInputTokens: number | undefined;
      let outputTokens: number | undefined;
      let unregisterSteer: (() => void) | null = null;

      let client: AcpStdioClient | null = null;
      const onAbort = () => {
        if (activeSessionId && client) {
          client.notify('session/cancel', { sessionId: activeSessionId });
        }
        client?.destroy(new Error('ACP_CANCELLED: 收到取消信号。'));
      };
      input.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        client = new AcpStdioClient({
          command,
          args: effectiveArgs,
          cwd: input.worktreeLease.worktreePath,
          onNotification: (method, params) => {
            if (method === 'session/update') {
              const delta = extractTextFromSessionUpdate(params);
              if (delta && assistantText.length < MAX_ACP_OUTPUT_CHARS) {
                assistantText += delta.slice(0, MAX_ACP_OUTPUT_CHARS - assistantText.length);
                input.onOutputLine?.({
                  stream: 'stdout',
                  line: redactSecrets(delta).content,
                  timestamp: new Date().toISOString(),
                });
              }
              const usage =
                params.usage && typeof params.usage === 'object'
                  ? (params.usage as Record<string, unknown>)
                  : params.update &&
                      typeof params.update === 'object' &&
                      (params.update as Record<string, unknown>).usage &&
                      typeof (params.update as Record<string, unknown>).usage === 'object'
                    ? ((params.update as Record<string, unknown>).usage as Record<string, unknown>)
                    : null;
              if (usage) {
                if (typeof usage.inputTokens === 'number') inputTokens = usage.inputTokens;
                if (typeof usage.cachedInputTokens === 'number') {
                  cachedInputTokens = usage.cachedInputTokens;
                }
                if (typeof usage.outputTokens === 'number') outputTokens = usage.outputTokens;
              }
            }
          },
          onServerRequest: (id, method, params) => {
            // Fail-closed: NEVER grant write/terminal/permission requests in read-only workspace!
            if (input.readOnlyWorkspace && READ_ONLY_FORBIDDEN_SERVER_METHODS.has(method)) {
              client?.respondError(
                id,
                -32001,
                `READ_ONLY_SANDBOX_DENIED: 只读工作区拒绝 ACP 服务端请求 '${method}'。`,
              );
              return;
            }
            if (method === 'session/request_permission') {
              // Fail-closed permission prompt unless explicitly configured otherwise
              const opts = Array.isArray(params.options)
                ? (params.options as Array<Record<string, unknown>>)
                : [];
              const rejectOpt = opts.find((o) => String(o.kind ?? '').includes('reject'));
              client?.respondResult(id, {
                outcome: rejectOpt
                  ? { outcome: 'selected', optionId: String(rejectOpt.optionId ?? 'reject') }
                  : { outcome: 'cancelled' },
              });
              return;
            }
            client?.respondError(id, -32601, `Method '${method}' not supported by Tekon ACP client`);
          },
          onStderrLine: (line) => {
            input.onOutputLine?.({
              stream: 'stderr',
              line: redactSecrets(line).content,
              timestamp: new Date().toISOString(),
            });
          },
        });

        const initRes = await client.request(
          'initialize',
          {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: 'tekon', version: '0.47.0' },
          },
          Math.min(DEFAULT_ACP_INIT_TIMEOUT_MS, timeoutMs),
        );
        const validatedInit = validateAcpInitResponse(initRes);
        const agentCaps = validatedInit.agentCapabilities;
        const supportsLiveSteer =
          agentCaps.steer === true || agentCaps.sessionSteer === true;

        let resumeFallback = false;
        let sessionRes: Record<string, unknown>;
        if (input.resumeThreadId) {
          try {
            sessionRes = await client.request(
              'session/resume',
              {
                sessionId: input.resumeThreadId,
                cwd: input.worktreeLease.worktreePath,
              },
              Math.min(15_000, timeoutMs),
            );
          } catch {
            resumeFallback = true;
            sessionRes = await client.request(
              'session/new',
              {
                cwd: input.worktreeLease.worktreePath,
                mcpServers: [],
              },
              Math.min(15_000, timeoutMs),
            );
          }
        } else {
          sessionRes = await client.request(
            'session/new',
            {
              cwd: input.worktreeLease.worktreePath,
              mcpServers: [],
            },
            Math.min(15_000, timeoutMs),
          );
        }

        const sessionId =
          typeof sessionRes?.sessionId === 'string' && sessionRes.sessionId.trim()
            ? sessionRes.sessionId.trim()
            : null;
        if (!sessionId) {
          throw new Error('ACP_INVALID_SESSION: ACP 服务端未返回有效的 sessionId，拒绝继续执行。');
        }
        activeSessionId = sessionId;

        // M3 (#14 / MF-7): ONLY register live mid-turn steer when provider negotiated steer support,
        // and require explicit JSON-RPC acknowledgement from `session/steer`!
        if (input.onRegisterLiveSteer && supportsLiveSteer) {
          unregisterSteer = input.onRegisterLiveSteer(async (instruction: string) => {
            if (!client || !activeSessionId) return false;
            try {
              const ack = await client.request(
                'session/steer',
                {
                  sessionId: activeSessionId,
                  prompt: [{ type: 'text', text: instruction }],
                },
                5_000,
              );
              return Boolean(ack && (ack.acknowledged === true || ack.status === 'accepted'));
            } catch {
              return false;
            }
          });
        }

        const effectivePrompt =
          resumeFallback && input.fallbackPrompt ? input.fallbackPrompt : input.prompt;
        const promptRes = await client.request(
          'session/prompt',
          {
            sessionId,
            prompt: [{ type: 'text', text: effectivePrompt }],
            ...(input.providerOverrides?.model ? { model: input.providerOverrides.model } : {}),
            ...(input.providerOverrides?.effort ? { effort: input.providerOverrides.effort } : {}),
          },
          timeoutMs,
        );

        if (!assistantText && typeof promptRes?.outputText === 'string') {
          assistantText = promptRes.outputText;
        }
        if (promptRes?.usage && typeof promptRes.usage === 'object') {
          const u = promptRes.usage as Record<string, unknown>;
          if (typeof u.inputTokens === 'number') inputTokens = u.inputTokens;
          if (typeof u.cachedInputTokens === 'number') cachedInputTokens = u.cachedInputTokens;
          if (typeof u.outputTokens === 'number') outputTokens = u.outputTokens;
        }

        // MF-6: Strictly evaluate `stopReason` — NEVER treat cancelled, refused, truncated, or abnormal turns as exitCode 0!
        const stopReason = typeof promptRes?.stopReason === 'string' ? promptRes.stopReason : '';
        const redactedOut = redactSecrets(assistantText).content;
        writeFileSync(transcriptPath, redactedOut, 'utf8');

        if (stopReason === 'cancelled') {
          return {
            provider: 'acp',
            exitCode: null,
            durationMs: Date.now() - startedAt,
            outputFiles: [transcriptPath],
            assistantText: redactedOut,
            providerThreadId: sessionId,
            sessionResumeFallback: resumeFallback,
            cancelled: true,
            timedOut: false,
            diagnostic: {
              code: 'cancelled',
              message: 'ACP 服务端报告本次执行已取消 (stopReason=cancelled)。',
            },
          };
        }

        if (stopReason !== 'end_turn' && stopReason !== 'stop_sequence') {
          const reasonLabel = stopReason || 'missing_stop_reason';
          return {
            provider: 'acp',
            exitCode: 1,
            durationMs: Date.now() - startedAt,
            outputFiles: [transcriptPath],
            assistantText: redactedOut,
            providerThreadId: sessionId,
            sessionResumeFallback: resumeFallback,
            timedOut: false,
            diagnostic: {
              code: reasonLabel === 'refusal' ? 'approval-blocked' : 'exit-nonzero',
              message: `ACP 回合未正常结束 (stopReason=${reasonLabel})，拒绝按成功节点放行。`,
              hint: '请检查模型上下文长度、安全拒绝原因或重试该节点。',
            },
          };
        }

        return {
          provider: 'acp',
          exitCode: 0,
          durationMs: Date.now() - startedAt,
          outputFiles: [transcriptPath],
          assistantText: redactedOut,
          providerThreadId: sessionId,
          sessionResumeFallback: resumeFallback,
          tokenUsage:
            inputTokens !== undefined || outputTokens !== undefined
              ? {
                  inputTokens: inputTokens ?? 0,
                  cachedInputTokens: cachedInputTokens ?? 0,
                  outputTokens: outputTokens ?? 0,
                }
              : undefined,
          timedOut: false,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isCancelled = Boolean(input.signal?.aborted) || msg.includes('ACP_CANCELLED');
        const isTimeout = msg.includes('ACP_TIMEOUT');
        return {
          provider: 'acp',
          exitCode: isCancelled ? null : 1,
          durationMs: Date.now() - startedAt,
          outputFiles: [],
          cancelled: isCancelled,
          timedOut: isTimeout,
          diagnostic: {
            code: isCancelled ? 'cancelled' : isTimeout ? 'timeout' : 'exit-nonzero',
            message: redactSecrets(msg).content.slice(0, 600),
            hint:
              '请检查本机 ACP Agent 是否已安装并登录（可运行 `tekon doctor` 或检查 `~/.tekon/agents.yaml`）。',
          },
        };
      } finally {
        unregisterSteer?.();
        input.signal?.removeEventListener('abort', onAbort);
        client?.destroy();
      }
    },
  };
}
