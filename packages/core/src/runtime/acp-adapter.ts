import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  accessSync,
  appendFileSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';

import { resolveTekonHome } from '../hub/hub-db.js';
import { redactSecrets } from '../security/secrets.js';
import { createSharedStreamingLineRedactor } from '../security/stream-line-redactor.js';
import {
  mergeAuthoritativeCode,
  scanFailureSignalsForAuthoritativeCode,
} from './provider-diagnostics.js';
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
  // MF-1 (P0): NEVER allow relative command paths (e.g. `./agent` or `bin/agent`) because
  // ACP spawns with `cwd = repoWorktree`, which would allow an untrusted repo to hijack execution!
  if (!isAbsolute(bin) && (bin.includes('/') || bin.includes('\\'))) {
    throw new Error(
      `ACP_INVALID_COMMAND: 禁止使用相对路径 ACP 命令 '${command}'，仅允许绝对路径或 PATH 裸命令名。`,
    );
  }
  for (const a of args) {
    if (typeof a !== 'string' || a.includes('\0') || a.length > 512) {
      throw new Error('ACP_INVALID_ARGS: ACP 参数包含非法字符或超长内容。');
    }
  }
}

function isExecutableRegularFile(candidatePath: string): string | null {
  try {
    const real = realpathSync(candidatePath);
    const st = statSync(real);
    if (!st.isFile()) return null;
    if (process.platform !== 'win32') {
      accessSync(real, fsConstants.X_OK);
    }
    return real;
  } catch {
    return null;
  }
}

function getDirInodeKey(dirPath: string): string | null {
  try {
    const st = statSync(dirPath, { bigint: true });
    if (st.dev === 0n && st.ino === 0n) return null;
    return `${st.dev.toString()}:${st.ino.toString()}`;
  } catch {
    return null;
  }
}

/**
 * R3-1: Compares filesystem directory identity (`dev + ino` via ancestor walk) in addition to
 * normalized path prefix so case-insensitive filesystems (macOS APFS / Windows NTFS) can NEVER
 * bypass `excludeDirs` by varying path casing!
 */
function isInsideAnyDir(realTarget: string, excludedRealDirs: string[]): boolean {
  const excludedInodes = new Set<string>();
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
  for (const dir of excludedRealDirs) {
    const key = getDirInodeKey(dir);
    if (key) excludedInodes.add(key);
    const normTarget = caseInsensitive ? realTarget.toLowerCase() : realTarget;
    const normDir = caseInsensitive ? dir.toLowerCase() : dir;
    if (normTarget === normDir || normTarget.startsWith(`${normDir}${sep}`)) {
      return true;
    }
  }
  if (excludedInodes.size > 0) {
    let cur = realTarget;
    const seen = new Set<string>();
    while (!seen.has(cur)) {
      seen.add(cur);
      const key = getDirInodeKey(cur);
      if (key && excludedInodes.has(key)) return true;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return false;
}

/**
 * MF-1 (P0) + R3-1 + R3-2 + MF-6: Resolves a validated ACP command to a concrete canonical executable path:
 * - Rejects relative paths (`./agent`, `bin/agent`)
 * - Strips empty / relative PATH entries AND always excludes `process.cwd()` plus any explicit
 *   `excludeDirs` via `dev + ino` + case-aware ancestor matching (preventing case-folding & symlink bypasses!)
 * - Verifies regular file type + POSIX executable permission (`X_OK`)
 */
export function resolveTrustedAcpExecutable(
  command: string,
  options?: NodeJS.ProcessEnv | { env?: NodeJS.ProcessEnv; excludeDirs?: string[] },
): string | null {
  assertSafeAcpCommand(command, []);
  const env: NodeJS.ProcessEnv =
    options && ('env' in options || 'excludeDirs' in options)
      ? ((options as { env?: NodeJS.ProcessEnv }).env ?? process.env)
      : ((options as NodeJS.ProcessEnv | undefined) ?? process.env);
  const explicitExcludes =
    options && 'excludeDirs' in options && Array.isArray(options.excludeDirs)
      ? options.excludeDirs
      : [];
  const toRealDirs = (dirs: string[]): string[] => {
    const out: string[] = [];
    for (const d of dirs) {
      if (!d) continue;
      try {
        out.push(realpathSync(resolve(d)));
      } catch {
        out.push(resolve(d));
      }
    }
    return out;
  };

  const bin = command.trim();
  if (isAbsolute(bin)) {
    const real = isExecutableRegularFile(bin);
    if (!real) return null;
    const absExcludes = toRealDirs(explicitExcludes);
    if (absExcludes.length > 0 && isInsideAnyDir(real, absExcludes)) {
      return null;
    }
    return real;
  }

  // R3-2: For bare command resolution via PATH, ALWAYS exclude `process.cwd()` in addition to explicit worktrees!
  const pathExcludes = toRealDirs([process.cwd(), ...explicitExcludes]);
  const rawPath = env.PATH ?? '';
  const pathSep = process.platform === 'win32' ? ';' : ':';
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const rawEntry of rawPath.split(pathSep)) {
    const dir = rawEntry.trim();
    if (!dir || !isAbsolute(dir)) continue;
    for (const ext of exts) {
      const candidate = join(dir, ext ? `${bin}${ext}` : bin);
      const real = isExecutableRegularFile(candidate);
      if (!real) continue;
      if (pathExcludes.length > 0 && isInsideAnyDir(real, pathExcludes)) {
        continue;
      }
      return real;
    }
  }
  return null;
}

type ClassifiedJsonRpcFrame =
  | { kind: 'request'; id: number | string; method: string; params: Record<string, unknown> }
  | { kind: 'notification'; method: string; params: Record<string, unknown> }
  | { kind: 'response'; msg: Record<string, unknown> }
  | { kind: 'invalid'; reason: string };

/**
 * R4-2 + R4-3: Unified, crash-proof JSON-RPC 2.0 frame classifier shared by BOTH sync probe
 * and async stdio client:
 * - Validates top-level plain object (rejects `null`, primitives, arrays — never throws!)
 * - Rejects hybrid frames mixing `method` with `result` or `error`
 * - Cleanly distinguishes server-initiated requests/notifications from responses
 */
function classifyJsonRpcFrame(raw: unknown): ClassifiedJsonRpcFrame {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { kind: 'invalid', reason: 'ACP_INVALID_RESPONSE: JSON-RPC 帧顶层必须为普通对象。' };
  }
  const obj = raw as Record<string, unknown>;
  const hasMethod = Object.prototype.hasOwnProperty.call(obj, 'method') && obj.method !== undefined;
  const hasResult = Object.prototype.hasOwnProperty.call(obj, 'result') && obj.result !== undefined;
  const hasError = Object.prototype.hasOwnProperty.call(obj, 'error') && obj.error !== undefined;
  if (hasMethod && (hasResult || hasError)) {
    return {
      kind: 'invalid',
      reason: 'ACP_INVALID_RESPONSE: JSON-RPC 帧同时包含 method 与 result/error，违反协议规范。',
    };
  }
  if (hasMethod) {
    if (typeof obj.method !== 'string' || !obj.method.trim()) {
      return { kind: 'invalid', reason: 'ACP_INVALID_RESPONSE: JSON-RPC method 字段无效。' };
    }
    const params =
      obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params)
        ? (obj.params as Record<string, unknown>)
        : {};
    if (
      Object.prototype.hasOwnProperty.call(obj, 'id') &&
      obj.id !== undefined &&
      obj.id !== null
    ) {
      if (typeof obj.id !== 'number' && typeof obj.id !== 'string') {
        return { kind: 'invalid', reason: 'ACP_INVALID_RESPONSE: JSON-RPC 请求 id 类型无效。' };
      }
      return { kind: 'request', id: obj.id, method: obj.method, params };
    }
    return { kind: 'notification', method: obj.method, params };
  }
  return { kind: 'response', msg: obj };
}

/**
 * R3-5 + R4-2: Shared strict JSON-RPC 2.0 response validator used by BOTH sync probe and async client.
 * Enforces `jsonrpc === "2.0"`, matching `id`, mutual exclusion of `result` & `error`, object `result`,
 * and safe primitive type checking on `error.code` / `error.message` (never coerces hostile objects!).
 */
function parseStrictJsonRpcResult(
  msg: Record<string, unknown>,
  expectedId?: number,
): { ok: true; result: Record<string, unknown> } | { ok: false; error: Error } {
  if (msg.jsonrpc !== '2.0') {
    return {
      ok: false,
      error: new Error('ACP_INVALID_RESPONSE: JSON-RPC 响应缺少合法的 jsonrpc="2.0" 字段。'),
    };
  }
  if (expectedId !== undefined && msg.id !== expectedId) {
    const idRepr =
      typeof msg.id === 'number' || typeof msg.id === 'string' || msg.id === null
        ? String(msg.id)
        : typeof msg.id;
    return {
      ok: false,
      error: new Error(`ACP_INVALID_RESPONSE: JSON-RPC 响应 id 不匹配 (${idRepr} != ${expectedId})。`),
    };
  }
  const hasResult = Object.prototype.hasOwnProperty.call(msg, 'result') && msg.result !== undefined;
  const hasError = Object.prototype.hasOwnProperty.call(msg, 'error') && msg.error !== undefined;
  if (hasResult && hasError) {
    return {
      ok: false,
      error: new Error('ACP_INVALID_RESPONSE: JSON-RPC 响应同时包含 result 与 error 字段，违反协议互斥约束。'),
    };
  }
  if (hasError) {
    const errObj =
      msg.error && typeof msg.error === 'object' && !Array.isArray(msg.error)
        ? (msg.error as Record<string, unknown>)
        : {};
    const safeCode =
      typeof errObj.code === 'number' && Number.isFinite(errObj.code) ? errObj.code : -32000;
    const safeMessage =
      typeof errObj.message === 'string' && errObj.message.trim()
        ? errObj.message
        : 'Unknown ACP error';
    return {
      ok: false,
      error: new Error(`ACP_RPC_ERROR(${safeCode}): ${safeMessage}`),
    };
  }
  if (!hasResult || msg.result === null || typeof msg.result !== 'object' || Array.isArray(msg.result)) {
    return {
      ok: false,
      error: new Error('ACP_INVALID_RESPONSE: ACP JSON-RPC 响应缺少有效的对象类型 result 字段。'),
    };
  }
  return { ok: true, result: msg.result as Record<string, unknown> };
}

/**
 * MF-6 + R3-2 + R3-4 + R3-5: Bounded synchronous ACP JSON-RPC 2.0 `initialize` handshake for Worker capability probing.
 * - Uses `resolveTrustedAcpExecutable` (always excluding `process.cwd()` & explicit `excludeDirs`)
 * - Uses `killSignal: 'SIGKILL'` so a process ignoring `SIGTERM` CANNOT hang Worker startup/enrollment!
 * - Validates strict JSON-RPC 2.0 response (`jsonrpc === "2.0"`, `result`/`error` mutual exclusion) + ACP v1 init schema.
 */
export function probeAcpAgentSync(
  command: string,
  args: string[] = ['acp', '--stdio'],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; excludeDirs?: string[] },
): AcpProbeResult {
  try {
    assertSafeAcpCommand(command, args);
    const resolvedBin = resolveTrustedAcpExecutable(command, {
      env: options?.env ?? process.env,
      excludeDirs: options?.excludeDirs,
    });
    if (!resolvedBin) {
      return {
        available: false,
        command,
        args,
        protocolVersion: null,
        agentName: null,
        agentVersion: null,
        capabilities: {},
        error: `ACP_COMMAND_NOT_FOUND: 未在可信路径中找到可执行 ACP 程序 '${command}'。`,
      };
    }
    const initLine = `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'tekon', version: '0.47.1' },
      },
    })}\n`;
    const out = execFileSync(resolvedBin, args, {
      input: initLine,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: options?.timeoutMs ?? 2_500,
      killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024,
      env: options?.env ?? process.env,
    });
    for (const rawLine of String(out ?? '').split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const frame = classifyJsonRpcFrame(parsed);
      if (frame.kind === 'request' || frame.kind === 'notification') {
        // Skip server-initiated reverse requests / notifications (consistent with async AcpStdioClient!)
        continue;
      }
      if (frame.kind === 'invalid') {
        return {
          available: false,
          command,
          args,
          protocolVersion: null,
          agentName: null,
          agentVersion: null,
          capabilities: {},
          error: frame.reason,
        };
      }
      if (frame.msg.id !== 1) continue;
      const checked = parseStrictJsonRpcResult(frame.msg, 1);
      if (!checked.ok) {
        return {
          available: false,
          command,
          args,
          protocolVersion: null,
          agentName: null,
          agentVersion: null,
          capabilities: {},
          error: checked.error.message,
        };
      }
      const validated = validateAcpInitResponse(checked.result);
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
    }
    return {
      available: false,
      command,
      args,
      protocolVersion: null,
      agentName: null,
      agentVersion: null,
      capabilities: {},
      error: 'ACP_INVALID_INIT: 目标程序未返回有效的 ACP v1 initialize 响应。',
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
      error: err instanceof Error ? err.message.split(/\r?\n/u)[0]?.slice(0, 160) : String(err),
    };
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

/**
 * Resolves the default trusted ACP server spec from `~/.tekon/agents.yaml` (`defaultAcpAgent`),
 * falling back to built-in `agy-acp` (`agy acp --stdio`).
 */
export function resolveDefaultAcpAgentSpec(userHome?: string): AcpServerSpec {
  const specs = loadTrustedAcpAgentSpecs(userHome);
  const cfgPath = join(resolveTekonHome(userHome), 'agents.yaml');
  if (existsSync(cfgPath)) {
    try {
      const parsed = parseYaml(readFileSync(cfgPath, 'utf8')) as {
        defaultAcpAgent?: unknown;
      } | null;
      if (typeof parsed?.defaultAcpAgent === 'string' && parsed.defaultAcpAgent.trim()) {
        const match = specs.find((s) => s.id === parsed.defaultAcpAgent!.toString().trim());
        if (match) return match;
      }
    } catch {
      // fall through to built-in default
    }
  }
  return specs[0]!;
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
    excludeDirs?: string[];
    onNotification: (method: string, params: Record<string, unknown>) => void;
    onServerRequest: (
      id: number | string,
      method: string,
      params: Record<string, unknown>,
    ) => void;
    onStderrLine?: (line: string) => void;
    onStderrChunk?: (chunk: string) => void;
    onStdoutChunk?: (chunk: string) => void;
  }) {
    assertSafeAcpCommand(options.command, options.args);
    const excludeDirs = [
      ...(options.cwd ? [options.cwd] : []),
      ...(options.excludeDirs ?? []),
    ];
    const resolvedBin = resolveTrustedAcpExecutable(options.command, {
      env: options.env ?? process.env,
      excludeDirs,
    });
    if (!resolvedBin) {
      throw new Error(
        `ACP_COMMAND_NOT_FOUND: 未在可信路径中找到 ACP 可执行文件 '${options.command}'。`,
      );
    }
    this.onNotification = options.onNotification;
    this.onServerRequest = options.onServerRequest;

    this.proc = spawn(resolvedBin, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Guard stdio pipes against unhandled `EPIPE` / stream error crashes when child closes stdin early
    this.proc.stdin.on('error', (err) => {
      this.destroy(err);
    });
    this.proc.stdout.on('error', (err) => {
      this.destroy(err);
    });
    this.proc.stderr.on('error', (err) => {
      this.destroy(err);
    });

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      options.onStdoutChunk?.(chunk);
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
      // Preserve exact raw transport chunk boundaries & newlines so stateful stderr redactors
      // reliably reassemble split PEM headers and cross-chunk secrets!
      options.onStderrChunk?.(chunk);
      if (options.onStderrLine) {
        for (const line of chunk.split(/\r?\n/u)) {
          if (line.trim()) options.onStderrLine(line.trim());
        }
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
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    const frame = classifyJsonRpcFrame(raw);
    if (frame.kind === 'invalid') {
      // R4-2 + R5-P1-2: Fail closed immediately on ANY invalid JSON-RPC frame (with or without `id`,
      // including `null`, `[]`, and hybrid frames) so async and sync probes share 100% identical semantics!
      this.destroy(new Error(frame.reason));
      return;
    }
    if (frame.kind === 'request') {
      try {
        this.onServerRequest(frame.id, frame.method, frame.params);
      } catch (err) {
        this.destroy(err instanceof Error ? err : new Error('ACP_HANDLER_ERROR'));
      }
      return;
    }
    if (frame.kind === 'notification') {
      try {
        this.onNotification(frame.method, frame.params);
      } catch (err) {
        this.destroy(err instanceof Error ? err : new Error('ACP_HANDLER_ERROR'));
      }
      return;
    }
    const msg = frame.msg;
    if (typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      const checked = parseStrictJsonRpcResult(msg, msg.id);
      if (!checked.ok) {
        entry.reject(checked.error);
      } else {
        entry.resolve(checked.result);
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
  options?: { env?: NodeJS.ProcessEnv; excludeDirs?: string[] },
): Promise<AcpProbeResult> {
  try {
    assertSafeAcpCommand(command, args);
    const resolvedBin = resolveTrustedAcpExecutable(command, {
      env: options?.env ?? process.env,
      excludeDirs: options?.excludeDirs,
    });
    if (!resolvedBin) {
      return {
        available: false,
        command,
        args,
        protocolVersion: null,
        agentName: null,
        agentVersion: null,
        capabilities: {},
        error: `ACP_COMMAND_NOT_FOUND: 未在可信路径中找到可执行 ACP 程序 '${command}'。`,
      };
    }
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
      env: options?.env,
      excludeDirs: options?.excludeDirs,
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
        clientInfo: { name: 'tekon', version: '0.47.1' },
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
    params.update && typeof params.update === 'object' && !Array.isArray(params.update)
      ? (params.update as Record<string, unknown>)
      : params;
  const kind =
    typeof update.sessionUpdate === 'string'
      ? update.sessionUpdate
      : typeof update.type === 'string'
        ? update.type
        : '';
  if (kind === 'agent_message_chunk' || kind === 'text' || kind === 'message') {
    const content = update.content;
    if (typeof content === 'string') return content;
    if (content && typeof content === 'object' && !Array.isArray(content)) {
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
export function createAcpDeltaRedactor(onRedactedLine: (line: string) => void): {
  push: (delta: string) => void;
  flush: () => void;
} {
  const shared = createSharedStreamingLineRedactor(onRedactedLine);
  return {
    push: shared.push,
    flush: shared.flush,
  };
}

export function createAcpAdapter(
  config: AgentAdapterConfig,
  _gateway?: CommandGateway,
  options?: AcpAdapterOptions,
): AgentAdapter {
  const command = options?.command ?? config.command ?? 'agy';
  // MF-6: Preserve intentional empty `config.args` (only default to `['acp', '--stdio']` when undefined)
  const baseArgs = options?.args ?? (Array.isArray(config.args) ? config.args : ['acp', '--stdio']);
  const timeoutMs = options?.timeoutMs ?? config.timeoutMs ?? 300_000;

  return {
    providerName: config.provider || 'acp',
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
      const stderrLogPath = join(input.outputDir, 'acp-stderr.log');
      let hasStderrLog = false;

      let assistantText = '';
      let activeSessionId: string | null = null;
      let inputTokens: number | undefined;
      let cachedInputTokens: number | undefined;
      let outputTokens: number | undefined;
      let unregisterSteer: (() => void) | null = null;

      let client: AcpStdioClient | null = null;
      const acpRedactor = createAcpDeltaRedactor((safeLine) => {
        input.onOutputLine?.({
          stream: 'stdout',
          line: safeLine,
          timestamp: new Date().toISOString(),
        });
      });
      const acpStderrRedactor = createAcpDeltaRedactor((safeLine) => {
        input.onOutputLine?.({
          stream: 'stderr',
          line: safeLine,
          timestamp: new Date().toISOString(),
        });
      });
      const onAbort = () => {
        if (activeSessionId && client) {
          client.notify('session/cancel', { sessionId: activeSessionId });
        }
        client?.destroy(new Error('ACP_CANCELLED: 收到取消信号。'));
      };
      input.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        const createAcpClient = () =>
          new AcpStdioClient({
            command,
            args: effectiveArgs,
            cwd: input.worktreeLease.worktreePath,
            onNotification: (method, params) => {
              if (method === 'session/update') {
                const delta = extractTextFromSessionUpdate(params);
                if (delta) {
                  input.onOutputActivity?.();
                  if (assistantText.length < MAX_ACP_OUTPUT_CHARS) {
                    assistantText += delta.slice(0, MAX_ACP_OUTPUT_CHARS - assistantText.length);
                  }
                  acpRedactor.push(delta);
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
                // Fail-closed permission prompt: ONLY select an explicit reject option with a valid non-empty string
                // `optionId` returned verbatim (no `.trim()`), and cancel if any non-reject option shares that ID!
                const opts = Array.isArray(params.options)
                  ? params.options.filter(
                      (o): o is Record<string, unknown> =>
                        Boolean(o) && typeof o === 'object' && !Array.isArray(o),
                    )
                  : [];
                const seenIds = new Set<string>();
                let hasDuplicateOptionId = false;
                for (const o of opts) {
                  if (typeof o.optionId === 'string') {
                    if (seenIds.has(o.optionId)) {
                      hasDuplicateOptionId = true;
                      break;
                    }
                    seenIds.add(o.optionId);
                  }
                }
                const rejectOpt = hasDuplicateOptionId
                  ? undefined
                  : opts.find(
                      (o) =>
                        typeof o.kind === 'string' &&
                        o.kind.includes('reject') &&
                        typeof o.optionId === 'string' &&
                        o.optionId.length > 0,
                    );
                client?.respondResult(id, {
                  outcome: rejectOpt
                    ? { outcome: 'selected', optionId: rejectOpt.optionId as string }
                    : { outcome: 'cancelled' },
                });
                return;
              }
              client?.respondError(id, -32601, `Method '${method}' not supported by Tekon ACP client`);
            },
            onStdoutChunk: () => {
              input.onOutputActivity?.();
            },
            onStderrChunk: (chunk) => {
              input.onOutputActivity?.();
              acpStderrRedactor.push(chunk);
              try {
                appendFileSync(stderrLogPath, chunk, 'utf8');
                hasStderrLog = true;
              } catch {
                // best-effort stderr persistence for authoritative failure classification
              }
            },
          });

        // R20-04 / R21-07: Acquire launch barrier BEFORE spawning the ACP child process AND re-check
        // `input.signal?.aborted` both before and immediately after spawn so shutdown during lock wait
        // NEVER launches or leaks an ACP child process!
        if (input.signal?.aborted) {
          return {
            provider: 'acp',
            exitCode: null,
            durationMs: Date.now() - startedAt,
            outputFiles: [],
            cancelled: true,
          };
        }
        if (input.runWithLaunchBarrier) {
          const spawnBarrier = await input.runWithLaunchBarrier(() => {
            if (input.signal?.aborted) {
              return null;
            }
            return createAcpClient();
          });
          if (!spawnBarrier.admitted || !spawnBarrier.result) {
            return {
              provider: 'acp',
              exitCode: null,
              durationMs: Date.now() - startedAt,
              outputFiles: [],
              cancelled: true,
            };
          }
          client = spawnBarrier.result;
          if (input.signal?.aborted) {
            client.destroy(new Error('ACP_CANCELLED: 收到取消信号。'));
            return {
              provider: 'acp',
              exitCode: null,
              durationMs: Date.now() - startedAt,
              outputFiles: [],
              cancelled: true,
            };
          }
        } else {
          client = createAcpClient();
        }

        const initRes = await client.request(
          'initialize',
          {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: 'tekon', version: '0.47.1' },
          },
          Math.min(DEFAULT_ACP_INIT_TIMEOUT_MS, timeoutMs),
        );
        const validatedInit = validateAcpInitResponse(initRes);
        const agentCaps = validatedInit.agentCapabilities;
        const supportsLiveSteer =
          agentCaps.steer === true || agentCaps.sessionSteer === true;
        // MF-4: Strictly follow ACP v1 schema — ONLY `sessionCapabilities.resume` (object or true)
        // authorizes `session/resume`; `loadSession` authorizes `session/load` and NEVER implies resume!
        const hasValidResumeDecl = (capsObj: unknown): boolean => {
          if (!capsObj || typeof capsObj !== 'object' || Array.isArray(capsObj)) return false;
          const val = (capsObj as Record<string, unknown>).resume;
          return val === true || (val !== null && typeof val === 'object' && !Array.isArray(val));
        };
        const supportsResume =
          hasValidResumeDecl(agentCaps.sessionCapabilities) ||
          hasValidResumeDecl(agentCaps.session_capabilities);

        let resumeFallback = false;
        let resumedOk = false;
        let sessionRes: Record<string, unknown>;
        const requestedResumeId = input.resumeThreadId?.trim() || '';
        if (requestedResumeId && supportsResume) {
          try {
            sessionRes = await client.request(
              'session/resume',
              {
                sessionId: requestedResumeId,
                cwd: input.worktreeLease.worktreePath,
                mcpServers: [],
              },
              Math.min(15_000, timeoutMs),
            );
            resumedOk = true;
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
          if (requestedResumeId && !supportsResume) {
            resumeFallback = true;
          }
          sessionRes = await client.request(
            'session/new',
            {
              cwd: input.worktreeLease.worktreePath,
              mcpServers: [],
            },
            Math.min(15_000, timeoutMs),
          );
        }

        // MF-4: Strict sessionId validation:
        // - `session/resume` (ACP v1): valid object response may omit `sessionId` (uses requestedResumeId),
        //   but if `sessionId` IS returned, it MUST match `requestedResumeId` (reject silent session switching!).
        // - `session/new`: MUST return a non-empty string `sessionId`.
        let sessionId: string | null = null;
        if (resumedOk) {
          if (Object.prototype.hasOwnProperty.call(sessionRes, 'sessionId') && sessionRes.sessionId !== undefined) {
            if (typeof sessionRes.sessionId !== 'string' || !sessionRes.sessionId.trim()) {
              throw new Error('ACP_INVALID_SESSION: ACP session/resume 返回了无效的 sessionId。');
            }
            if (sessionRes.sessionId.trim() !== requestedResumeId) {
              throw new Error(
                `ACP_SESSION_MISMATCH: ACP session/resume 返回了不一致的 sessionId ('${sessionRes.sessionId.trim()}' != '${requestedResumeId}')，拒绝错位执行。`,
              );
            }
            sessionId = sessionRes.sessionId.trim();
          } else {
            sessionId = requestedResumeId;
          }
        } else {
          sessionId =
            typeof sessionRes?.sessionId === 'string' && sessionRes.sessionId.trim()
              ? sessionRes.sessionId.trim()
              : null;
        }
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
        const dispatchPrompt = () =>
          client!.request(
            'session/prompt',
            {
              sessionId,
              prompt: [{ type: 'text', text: effectivePrompt }],
              ...(input.providerOverrides?.model ? { model: input.providerOverrides.model } : {}),
              ...(input.providerOverrides?.effort ? { effort: input.providerOverrides.effort } : {}),
            },
            timeoutMs,
          );
        // R20-04 / R21-07: Re-acquire launch barrier right at the irrevocable `session/prompt` submission
        // boundary (after async `initialize` and `session/new` / `session/resume` / fallback) AND re-check
        // `input.signal?.aborted` so shutdown/abort during lock wait NEVER dispatches `session/prompt`!
        if (input.signal?.aborted) {
          return {
            provider: 'acp',
            exitCode: null,
            durationMs: Date.now() - startedAt,
            outputFiles: [],
            cancelled: true,
          };
        }
        let promptPromise: Promise<Record<string, unknown>>;
        if (input.runWithLaunchBarrier) {
          const promptBarrier = await input.runWithLaunchBarrier(() => {
            if (input.signal?.aborted) {
              return null;
            }
            return dispatchPrompt();
          });
          if (!promptBarrier.admitted || !promptBarrier.result) {
            return {
              provider: 'acp',
              exitCode: null,
              durationMs: Date.now() - startedAt,
              outputFiles: [],
              cancelled: true,
            };
          }
          promptPromise = promptBarrier.result;
        } else {
          promptPromise = dispatchPrompt();
        }
        const promptRes = await promptPromise;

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

        acpRedactor.flush();
        acpStderrRedactor.flush();
        // Only emit tokenUsage when BOTH inputTokens & outputTokens are known numbers (never coerce missing side to 0!)
        const resolvedUsage =
          typeof inputTokens === 'number' &&
          Number.isFinite(inputTokens) &&
          typeof outputTokens === 'number' &&
          Number.isFinite(outputTokens)
            ? {
                inputTokens,
                ...(typeof cachedInputTokens === 'number' && Number.isFinite(cachedInputTokens)
                  ? { cachedInputTokens }
                  : {}),
                outputTokens,
              }
            : undefined;

        if (stopReason === 'cancelled') {
          return {
            provider: 'acp',
            exitCode: null,
            durationMs: Date.now() - startedAt,
            outputFiles: [transcriptPath],
            assistantText: redactedOut,
            providerThreadId: sessionId,
            sessionResumeFallback: resumeFallback,
            tokenUsage: resolvedUsage,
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
            tokenUsage: resolvedUsage,
            timedOut: false,
            diagnostic: {
              code: reasonLabel === 'refusal' ? 'approval-blocked' : 'exit-nonzero',
              authoritativeCode: reasonLabel === 'refusal' ? 'approval-blocked' : 'exit-nonzero',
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
          tokenUsage: resolvedUsage,
          timedOut: false,
        };
      } catch (err) {
        acpRedactor.flush();
        acpStderrRedactor.flush();
        const msg = err instanceof Error ? err.message : String(err);
        const isCancelled = Boolean(input.signal?.aborted) || msg.includes('ACP_CANCELLED');
        const isTimeout = msg.includes('ACP_TIMEOUT');
        const caughtUsage =
          typeof inputTokens === 'number' &&
          Number.isFinite(inputTokens) &&
          typeof outputTokens === 'number' &&
          Number.isFinite(outputTokens)
            ? {
                inputTokens,
                ...(typeof cachedInputTokens === 'number' && Number.isFinite(cachedInputTokens)
                  ? { cachedInputTokens }
                  : {}),
                outputTokens,
              }
            : undefined;
        // R21-03: Compute authoritative failure classification BEFORE 600-char display truncation
        // using BOTH full untruncated `msg` AND persisted ACP `stderrLogPath`!
        const acpScan = isCancelled
          ? null
          : scanFailureSignalsForAuthoritativeCode({
              stderrPath: hasStderrLog ? stderrLogPath : undefined,
              protocolError: msg,
            });
        const authoritativeCode = isCancelled
          ? 'cancelled'
          : isTimeout
            ? mergeAuthoritativeCode('execution-timeout', acpScan!.authoritativeCode)
            : acpScan!.authoritativeCode;
        return {
          provider: 'acp',
          exitCode: isCancelled ? null : 1,
          durationMs: Date.now() - startedAt,
          outputFiles: hasStderrLog ? [transcriptPath, stderrLogPath] : [],
          tokenUsage: caughtUsage,
          cancelled: isCancelled,
          timedOut: isTimeout,
          diagnostic: {
            code: isCancelled ? 'cancelled' : isTimeout ? 'timeout' : 'exit-nonzero',
            authoritativeCode,
            rawReason: redactSecrets(msg).content.replace(/\s+/gu, ' ').trim().slice(0, 16_384),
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
