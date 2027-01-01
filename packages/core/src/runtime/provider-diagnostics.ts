import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

import { redactSecrets } from '../security/secrets.js';
import { isJobCancellationAbort } from '../session/job-runner.js';
import { classifyLocalFailureDiagnosticCode } from '../workflow/orchestrator-failure-policy.js';
import type { AgentRunDiagnostic } from './agent-adapter.js';
import type { CommandGatewayResult } from './command-gateway.js';
import { parseProviderStdout, parseProviderStdoutText } from './general-output.js';

/** Bytes read from the end of each provider log for display tailing. */
const TAIL_BYTES = 16 * 1024;
/** Bounded streaming chunk size & overlap for full-stderr authoritative failure scanning (R20-01 / R21-01). */
const STREAM_SCAN_CHUNK_BYTES = 64 * 1024;
const STREAM_SCAN_OVERLAP_CHARS = 1024;
const MAX_WORD_HOLDBACK_CHARS = 64;
const MAX_DETAIL_CHARS = 300;

/** Strict deterministic-over-transient precedence order for streaming multi-chunk failure scanning. */
const AUTHORITATIVE_CODE_PRECEDENCE: readonly string[] = [
  'cancelled',
  'approval-blocked',
  'not-installed',
  'invalid-config',
  'context-length-exceeded',
  'not-authenticated',
  'quota-exhausted',
  'model-unavailable',
  'no_progress_timeout',
  'execution-timeout',
  'server-timeout',
  'rate-limited',
  'provider-unavailable',
  'network-unreachable',
  'interrupted',
  'exit-nonzero',
];

const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_]/u;

export function isTransientDiagnosticCode(code: string): boolean {
  return (
    code === 'server-timeout' ||
    code === 'rate-limited' ||
    code === 'provider-unavailable' ||
    code === 'network-unreachable'
  );
}

function authoritativePrecedenceRank(code: string): number {
  const idx = AUTHORITATIVE_CODE_PRECEDENCE.indexOf(code);
  return idx >= 0 ? idx : AUTHORITATIVE_CODE_PRECEDENCE.length;
}

export function mergeAuthoritativeCode(current: string, candidate: string): string {
  return authoritativePrecedenceRank(candidate) < authoritativePrecedenceRank(current)
    ? candidate
    : current;
}

type ProviderName = 'claude-code' | 'codex' | 'agy' | 'dsh-headless' | 'custom';

// Each provider's own login errors. Bare words such as "authentication" or
// "401" also appear in unrelated failures, so they are not enough alone.
const AUTH_FAILURE: Record<string, RegExp> = {
  'claude-code':
    /not logged in|please run \/login|invalid api key|oauth token has expired|authentication_error|invalid x-api-key/iu,
  codex:
    /not logged in|run `?codex login|401 unauthorized|invalid api key|incorrect api key|missing (an )?api key/iu,
  agy:
    /not logged in|run `?agy login|unauthenticated|invalid credentials|login required|401 unauthorized/iu,
};

const LOGIN_HINT: Record<string, string> = {
  'claude-code':
    '执行 claude auth login（或在 claude 里输入 /login），或在启动 Tekon 的环境里配置 ANTHROPIC_API_KEY，然后执行 tekon resume',
  codex: '执行 codex login，或在启动 Tekon 的环境里配置 OPENAI_API_KEY，然后执行 tekon resume',
  agy: '执行 agy login 完成 Antigravity 登录，然后执行 tekon resume',
};

/**
 * Turns a provider process outcome into a stable, bounded diagnostic. Log
 * tails are read only to classify; only a non-zero exit keeps one redacted,
 * truncated line of provider output in `message`.
 */
export function classifyProviderFailure(input: {
  provider: ProviderName;
  command: string;
  result: CommandGatewayResult;
  /** The job's abort signal; its reason tells a user cancel from a shutdown. */
  signal?: AbortSignal;
  /** Working directory the provider was started in. */
  cwd?: string;
  /** Optional structured protocol error already extracted by parseProviderStdout. */
  protocolError?: string;
}): AgentRunDiagnostic {
  const { provider, command, result } = input;
  if (input.signal?.aborted) {
    const diag = isJobCancellationAbort(input.signal)
      ? diagnostic('cancelled', `${command} 已取消`, undefined)
      : diagnostic(
          'interrupted',
          `Tekon 停止时 ${command} 被中断`,
          '执行 tekon resume 继续这次运行',
        );
    diag.authoritativeCode = diag.code;
    return diag;
  }
  if (result.status === 'blocked-for-approval') {
    const diag = diagnostic(
      'approval-blocked',
      `${command} 的命令在等待审批（${result.decisionId}）`,
      '处理这条审批后，运行会继续或需要执行 tekon resume',
    );
    diag.authoritativeCode = 'approval-blocked';
    return diag;
  }
  if (result.status === 'rejected') {
    if (result.cancelled) {
      const diag = diagnostic('cancelled', `${command} 已取消`, undefined);
      diag.authoritativeCode = 'cancelled';
      return diag;
    }
    if (result.errorCode === 'ENOENT') {
      if (input.cwd && !existsSync(input.cwd)) {
        const diag = diagnostic(
          'invalid-config',
          `${command} 的工作目录不存在：${input.cwd}`,
          '确认运行的工作目录（worktree）还在，必要时用 tekon run 新建运行',
        );
        diag.authoritativeCode = 'invalid-config';
        return diag;
      }
      const diag = diagnostic(
        'not-installed',
        `找不到 ${command} 命令（Tekon 进程的 PATH 里没有）`,
        `安装 ${command} 并确认启动 Tekon 的终端里能执行它，然后执行 tekon resume`,
      );
      diag.authoritativeCode = 'not-installed';
      return diag;
    }
    const diag = diagnostic(
      'invalid-config',
      `${command} 没有启动：${detail(result.reason)}`,
      '检查 .tekon/config.yaml 和 provider 配置；恢复运行沿用启动时的 provider 配置，修改后用 tekon run 新建运行',
    );
    diag.authoritativeCode = 'invalid-config';
    return diag;
  }
  if (result.timedOut) {
    const diag =
      result.timeoutReason === 'no-progress'
        ? diagnostic(
            'timeout',
            `${command} 长时间没有进展，已停止`,
            '执行 tekon resume 重试；任务确实需要更久没有输出时，用更大的 --no-progress-timeout-ms 重新执行 tekon run',
            'no-progress',
          )
        : diagnostic(
            'timeout',
            `${command} 运行超时`,
            '执行 tekon resume 重试；任务确实需要更久时，用更大的 --timeout-ms 重新执行 tekon run',
            'timeout',
          );
    const timeoutBaseCode =
      result.timeoutReason === 'no-progress' ? 'no_progress_timeout' : 'execution-timeout';
    // R21-S2: Arbitrate timeout through the SAME deterministic-first precedence table so explicit
    // higher-precedence deterministic causes (e.g. `not-authenticated`, `quota-exhausted`, `not-installed`,
    // `approval-blocked`) take precedence over generic wall-clock timeout!
    const reportedErrTimeout =
      input.protocolError ??
      (provider === 'claude-code' || provider === 'agy' || provider === 'codex'
        ? parseProviderStdout(provider, result.stdoutPath).protocolError
        : undefined);
    const timeoutScan = scanFailureSignalsForAuthoritativeCode({
      provider,
      stderrPath: result.stderrPath,
      protocolError: reportedErrTimeout,
    });
    diag.authoritativeCode = mergeAuthoritativeCode(timeoutBaseCode, timeoutScan.authoritativeCode);
    return diag;
  }
  const stdoutTail = readTail(result.stdoutPath);
  const stderrTail = readTail(result.stderrPath);
  const reportedError =
    input.protocolError ??
    (provider === 'claude-code' || provider === 'agy' || provider === 'codex'
      ? parseProviderStdout(provider, result.stdoutPath).protocolError
      : undefined);
  // R18-05 / R19-01 / R20-01 / R20-02 / R21-01 / R21-02:
  // 1) Stream-scan the ENTIRE stderr file (in bounded 64 KiB word-boundary-safe, whitespace-normalized
  //    overlapping chunks, zero unbounded memory!) plus untruncated `reportedError` so deterministic markers
  //    anywhere in an arbitrarily large stderr log ALWAYS take precedence over transient tail markers,
  //    and chunk splits NEVER fabricate false word boundaries (`4291` -> `429`)!
  // 2) Fail closed (`incompleteRead = true` -> `exit-nonzero`) if a declared `stderrPath` is missing,
  //    unreadable, or returns premature EOF before `fstatSync(fd).size`!
  // 3) Strictly isolate ordinary `stdoutTail` from failure classification: whenever `displayReason`
  //    falls back to `stdoutTail`, mark `messageIsStdoutFallback = true`.
  const scan = scanFailureSignalsForAuthoritativeCode({
    provider,
    stderrPath: result.stderrPath,
    protocolError: reportedError,
  });
  const failureReasonLine = reportedError ?? lastLine(stderrTail);
  const stdoutFallbackLine = !failureReasonLine ? lastLine(stdoutTail) : undefined;
  const displayReason = failureReasonLine ?? stdoutFallbackLine;
  // R21-S2: Only emit the specialized `not-authenticated` login-hint diagnostic when `not-authenticated`
  // actually WON the unified deterministic precedence arbitration (never overriding `not-installed` / `approval-blocked`)!
  if (scan.hasFailureSignal && scan.providerAuthMatched && scan.authoritativeCode === 'not-authenticated') {
    // Login errors can carry account details; keep a fixed message.
    const authDiag = diagnostic(
      'not-authenticated',
      `${command} 未登录或凭据无效`,
      LOGIN_HINT[provider] ?? '完成 provider 登录或配置凭据，然后执行 tekon resume',
    );
    authDiag.authoritativeCode = 'not-authenticated';
    return authDiag;
  }
  const how = reportedError && result.exitCode === 0
    ? '报告错误'
    : result.exitCode === null
      ? `被信号 ${result.signal ?? '未知'} 终止`
      : `退出码 ${result.exitCode}`;
  const baseDiag = diagnostic(
    'exit-nonzero',
    `${command} ${how}${displayReason ? `：${detail(displayReason)}` : ''}`,
    '查看节点日志找到原因，修复后执行 tekon resume',
  );
  baseDiag.authoritativeCode = scan.authoritativeCode;
  if (failureReasonLine) {
    baseDiag.rawReason = redactSecrets(failureReasonLine)
      .content.replace(/\s+/gu, ' ')
      .trim()
      .slice(0, 16_384);
  }
  if (stdoutFallbackLine !== undefined || !scan.hasFailureSignal) {
    baseDiag.messageIsStdoutFallback = true;
  }
  return baseDiag;
}

/**
 * Incremental whitespace normalizer that collapses arbitrary horizontal whitespace runs (`[ \t]+` -> `' '`)
 * and repeated newlines (`(\r?\n)+` -> `'\n'`) across chunk boundaries so cross-chunk patterns like
 * `HTTP <600 spaces> 401` ALWAYS fit inside the 1024-char overlap window while preserving single line breaks
 * for `[^\n]` bounded patterns!
 */
function createStreamWhitespaceNormalizer() {
  let prevWs: 'none' | 'space' | 'newline' = 'none';
  return (raw: string): string => {
    if (!raw) return '';
    let out = '';
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i]!;
      if (ch === '\r') continue;
      if (ch === '\n') {
        if (prevWs !== 'newline') {
          out += '\n';
          prevWs = 'newline';
        }
      } else if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
        if (prevWs === 'none') {
          out += ' ';
          prevWs = 'space';
        }
      } else {
        out += ch;
        prevWs = 'none';
      }
    }
    return out;
  };
}

/**
 * Streams an entire stderr file in bounded 64 KiB word-boundary-safe overlapping chunks (plus optional `protocolError`)
 * and returns the highest-precedence authoritative diagnostic code (deterministic markers ALWAYS win
 * over transient markers regardless of file size!).
 * - Never fabricates synthetic `\b` word boundaries at chunk start or end (`4291` split as `429|1` stays `exit-nonzero`).
 * - Collapses long whitespace runs across chunks so cross-chunk `HTTP <spaces> 401` matches deterministically.
 * - Fails closed (`incompleteRead = true`, `authoritativeCode = 'exit-nonzero'`) if a declared `stderrPath`
 *   is missing, unreadable, or yields premature EOF before `fstatSync(fd).size` (never relaxing to transient!).
 */
export function scanFailureSignalsForAuthoritativeCode(input: {
  provider?: ProviderName;
  stderrPath?: string;
  protocolError?: string;
}): {
  authoritativeCode: string;
  hasFailureSignal: boolean;
  providerAuthMatched: boolean;
  incompleteRead: boolean;
} {
  const providerAuthRe = input.provider ? AUTH_FAILURE[input.provider] : undefined;
  let bestCode = 'exit-nonzero';
  let hasFailureSignal = false;
  let providerAuthMatched = false;

  const inspectWindow = (windowText: string): void => {
    if (!windowText) return;
    if (!hasFailureSignal && windowText.trim().length > 0) {
      hasFailureSignal = true;
    }
    if (providerAuthRe?.test(windowText)) {
      providerAuthMatched = true;
      bestCode = mergeAuthoritativeCode(bestCode, 'not-authenticated');
    }
    const chunkCode = classifyLocalFailureDiagnosticCode({
      providerDiagnosticCode: 'exit-nonzero',
      errorText: windowText,
    });
    bestCode = mergeAuthoritativeCode(bestCode, chunkCode);
  };

  if (input.protocolError && input.protocolError.trim().length > 0) {
    const normProto = createStreamWhitespaceNormalizer()(input.protocolError);
    inspectWindow(normProto);
  }

  const declaredStderrPath =
    typeof input.stderrPath === 'string' && input.stderrPath.trim().length > 0
      ? input.stderrPath
      : undefined;

  if (declaredStderrPath) {
    let fd: number | undefined;
    try {
      fd = openSync(declaredStderrPath, 'r');
      const expectedSize = fstatSync(fd).size;
      if (expectedSize > 0) {
        const buf = Buffer.allocUnsafe(Math.min(expectedSize, STREAM_SCAN_CHUNK_BYTES));
        const decoder = new StringDecoder('utf8');
        const normalizeWs = createStreamWhitespaceNormalizer();
        let offset = 0;
        let carry = '';
        let carryPrecededByWord = false;
        while (offset < expectedSize) {
          const toRead = Math.min(buf.length, expectedSize - offset);
          const bytesRead = readSync(fd, buf, 0, toRead, offset);
          if (bytesRead <= 0) {
            // R21-02: Premature EOF before `expectedSize` -> fail-closed (never relax to transient)!
            return {
              authoritativeCode: isTransientDiagnosticCode(bestCode) ? 'exit-nonzero' : bestCode,
              hasFailureSignal,
              providerAuthMatched: bestCode === 'not-authenticated' && providerAuthMatched,
              incompleteRead: true,
            };
          }
          offset += bytesRead;
          const isEof = offset >= expectedSize;
          let decoded = normalizeWs(decoder.write(buf.subarray(0, bytesRead)));
          if (isEof) {
            const trailing = decoder.end();
            if (trailing) decoded += normalizeWs(trailing);
          }
          const combined = carry + decoded;
          if (combined.length > 0) {
            if (isEof) {
              const scanStr = carryPrecededByWord ? `a${combined}` : combined;
              inspectWindow(scanStr);
            } else {
              // R21-01: Hold back incomplete trailing ASCII word chars so non-EOF split NEVER
              // fabricates a fake right-edge `\b` (e.g., `4291` split as `429` | `1`)!
              let safeEnd = combined.length;
              let held = 0;
              while (
                safeEnd > 0 &&
                held < MAX_WORD_HOLDBACK_CHARS &&
                ASCII_WORD_CHAR_RE.test(combined[safeEnd - 1]!)
              ) {
                safeEnd -= 1;
                held += 1;
              }
              if (safeEnd > 0) {
                const cutInsideWord =
                  safeEnd < combined.length && ASCII_WORD_CHAR_RE.test(combined[safeEnd]!);
                const prefix = carryPrecededByWord ? 'a' : '';
                const suffix = cutInsideWord ? 'a' : '';
                inspectWindow(`${prefix}${combined.slice(0, safeEnd)}${suffix}`);
              }
              const nextCarryLen = Math.max(STREAM_SCAN_OVERLAP_CHARS, combined.length - safeEnd);
              if (combined.length > nextCarryLen) {
                const cutIdx = combined.length - nextCarryLen;
                carryPrecededByWord = ASCII_WORD_CHAR_RE.test(combined[cutIdx - 1]!);
                carry = combined.slice(cutIdx);
              } else {
                // Entire combined buffer kept as carry -> preserve original `carryPrecededByWord`
                carry = combined;
              }
            }
          }
        }
      }
    } catch {
      // R21-02: Missing declared stderr file or I/O error -> fail-closed (never allow transient retryability!)
      return {
        authoritativeCode: isTransientDiagnosticCode(bestCode) ? 'exit-nonzero' : bestCode,
        hasFailureSignal,
        providerAuthMatched: bestCode === 'not-authenticated' && providerAuthMatched,
        incompleteRead: true,
      };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  return {
    authoritativeCode: bestCode,
    hasFailureSignal,
    providerAuthMatched,
    incompleteRead: false,
  };
}

/** Claude's `--output-format json` result line, when it reports an error. */
export function lastClaudeError(stdoutText: string): string | undefined {
  return parseProviderStdoutText('claude-code', stdoutText).protocolError;
}

/** AGY's `--output-format json` / `stream-json` result, when it reports a non-SUCCESS status. */
export function lastAgyError(stdoutText: string): string | undefined {
  return parseProviderStdoutText('agy', stdoutText).protocolError;
}

/** Reads the redacted end of a provider log; missing files read as empty. */
export function readTail(path: string | undefined): string {
  return readBoundedLog(path, TAIL_BYTES);
}

function readBoundedLog(path: string | undefined, maxBytes: number): string {
  if (!path) return '';
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    // Drop a possibly cut first line so classification sees whole lines.
    const text = buffer.toString('utf8');
    return size > length ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function lastLine(text: string): string | undefined {
  const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  return lines.at(-1);
}

function detail(text: string): string {
  const redacted = redactSecrets(text).content.replace(/\s+/gu, ' ').trim();
  return redacted.length > MAX_DETAIL_CHARS
    ? `${redacted.slice(0, MAX_DETAIL_CHARS - 1)}…`
    : redacted;
}

function diagnostic(
  code: AgentRunDiagnostic['code'],
  message: string,
  hint: string | undefined,
  timeoutReason?: 'timeout' | 'no-progress',
): AgentRunDiagnostic {
  return {
    code,
    message,
    ...(hint ? { hint } : {}),
    ...(timeoutReason ? { timeoutReason } : {}),
  };
}
