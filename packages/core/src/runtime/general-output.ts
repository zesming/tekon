import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import { redactSecrets } from '../security/secrets.js';
import type { Artifact, ArtifactType } from '../types/domain.js';
import type { AgentRunInput, AgentRunResult } from './agent-adapter.js';

export interface ParsedProviderStdout {
  assistantText?: string;
  providerThreadId?: string;
  tokenUsage?: AgentRunResult['tokenUsage'];
  protocolError?: string;
}

export const DEFAULT_HANDOFF_MAX_CHARS = 1500;

/**
 * Truncates a handoff brief while preserving an explicit truncation marker so
 * downstream nodes and reviewers know content was shortened rather than complete.
 */
export function truncateHandoffBrief(
  text: string,
  maxChars = DEFAULT_HANDOFF_MAX_CHARS,
): { text: string; truncated: boolean } {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return { text: trimmed, truncated: false };
  }
  const marker = `\n\n[已截断：原文共 ${trimmed.length} 字，完整正文请查看节点文档或回溯记录]`;
  const keep = Math.max(0, maxChars - marker.length);
  return {
    text: `${trimmed.slice(0, keep).trimEnd()}${marker}`,
    truncated: true,
  };
}

const MAX_SESSION_ERROR_SCAN_CHARS = 4096;

/**
 * Detects whether a resume failure stderr or structured protocolError indicates
 * a missing or expired provider session/thread. Only such failures should
 * trigger a stateless retry; ordinary task/API/permission/auth/rate-limit
 * failures and raw business prose must NOT cause duplicate execution (T3 / MF-05).
 */
export function isSessionNotFoundFailure(
  stderrText: string,
  protocolError = '',
): boolean {
  const combined = [stderrText, protocolError]
    .filter(Boolean)
    .join('\n')
    .trim()
    .slice(0, MAX_SESSION_ERROR_SCAN_CHARS);
  if (!combined) return false;
  if (
    /permission denied|\b(?:permission|permissions|token|tokens|bearer|auth|authentication|unauthenticated|unauthorized|forbidden|file|files|config|model|quota)\b|\b401\b|\b403\b|\b429\b|not logged in|api[_ -]?key|access denied|rate[_ -]?limit/iu.test(
      combined,
    )
  ) {
    return false;
  }
  return /(?:^|[\s:(\["'])(?:session[_ -]?not[_ -]?found|thread[_ -]?not[_ -]?found|conversation[_ -]?not[_ -]?found)(?:$|[\s:)\]"'.,])|no conversation found|could not find (?:the )?(?:session|thread|conversation)\b|no such (?:session|thread|conversation)\b|(?:invalid|unknown|expired)\s+(?:session|thread|conversation)(?:\s+id)?(?=$|[\s:)\]"'.,])|\b(?:session|thread|conversation)(?:\s+(?:id\s+)?(?:"[^"\r\n]{1,128}"|'[^'\r\n]{1,128}'|(?=[A-Za-z0-9._-]*[0-9_-])[A-Za-z0-9._-]{1,128}))?\s+(?:not found|does not exist|has expired|expired)\b/iu.test(
    combined,
  );
}

function normalizeClaudeUsage(
  usage: Record<string, unknown>,
  envelope?: Record<string, unknown>,
): AgentRunResult['tokenUsage'] | undefined {
  const inputTokens =
    typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined;
  const cachedInputTokens =
    typeof usage.cache_read_input_tokens === 'number'
      ? usage.cache_read_input_tokens
      : undefined;
  const cacheWriteTokens =
    typeof usage.cache_creation_input_tokens === 'number'
      ? usage.cache_creation_input_tokens
      : undefined;
  const outputTokens =
    typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined;
  const costUsd =
    typeof envelope?.total_cost_usd === 'number'
      ? envelope.total_cost_usd
      : typeof envelope?.cost_usd === 'number'
        ? envelope.cost_usd
        : undefined;

  if (
    inputTokens === undefined &&
    cachedInputTokens === undefined &&
    cacheWriteTokens === undefined &&
    outputTokens === undefined &&
    costUsd === undefined
  ) {
    return undefined;
  }

  // Claude semantics: input_tokens EXCLUDES cache_read_input_tokens and cache_creation_input_tokens
  const totalInputTokens =
    inputTokens !== undefined ||
    cachedInputTokens !== undefined ||
    cacheWriteTokens !== undefined
      ? (inputTokens ?? 0) + (cachedInputTokens ?? 0) + (cacheWriteTokens ?? 0)
      : undefined;
  const cacheReusePercent =
    totalInputTokens !== undefined &&
    totalInputTokens > 0 &&
    cachedInputTokens !== undefined
      ? Math.min(
          100,
          Math.max(0, Math.round((cachedInputTokens / totalInputTokens) * 100)),
        )
      : undefined;

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalInputTokens !== undefined ? { totalInputTokens } : {}),
    ...(cacheReusePercent !== undefined ? { cacheReusePercent } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function normalizeCodexUsage(
  usage: Record<string, unknown>,
  envelope?: Record<string, unknown>,
): AgentRunResult['tokenUsage'] | undefined {
  const inputTokens =
    typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined;
  const cachedInputTokens =
    typeof usage.cached_input_tokens === 'number'
      ? usage.cached_input_tokens
      : undefined;
  const outputTokens =
    typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined;
  const costUsd =
    typeof envelope?.total_cost_usd === 'number'
      ? envelope.total_cost_usd
      : typeof envelope?.cost_usd === 'number'
        ? envelope.cost_usd
        : undefined;

  if (
    inputTokens === undefined &&
    cachedInputTokens === undefined &&
    outputTokens === undefined &&
    costUsd === undefined
  ) {
    return undefined;
  }

  // Codex semantics: input_tokens ALREADY includes cached_input_tokens
  const totalInputTokens = inputTokens;
  const cacheReusePercent =
    totalInputTokens !== undefined &&
    totalInputTokens > 0 &&
    cachedInputTokens !== undefined
      ? Math.min(
          100,
          Math.max(0, Math.round((cachedInputTokens / totalInputTokens) * 100)),
        )
      : undefined;

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalInputTokens !== undefined ? { totalInputTokens } : {}),
    ...(cacheReusePercent !== undefined ? { cacheReusePercent } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function normalizeAgyUsage(
  usage: Record<string, unknown>,
): AgentRunResult['tokenUsage'] | undefined {
  const inputTokens =
    typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined;
  const cachedInputTokens =
    typeof usage.cache_read_tokens === 'number'
      ? usage.cache_read_tokens
      : undefined;
  const outputTokens =
    typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined;

  if (
    inputTokens === undefined &&
    cachedInputTokens === undefined &&
    outputTokens === undefined
  ) {
    return undefined;
  }

  // AGY reports total prompt input in input_tokens (with cache_read_tokens as cached subset)
  // or separate cache_read_tokens when cache_read_tokens > input_tokens.
  const totalInputTokens =
    inputTokens !== undefined && cachedInputTokens !== undefined
      ? Math.max(inputTokens, cachedInputTokens)
      : (inputTokens ?? cachedInputTokens);
  const cacheReusePercent =
    totalInputTokens !== undefined &&
    totalInputTokens > 0 &&
    cachedInputTokens !== undefined
      ? Math.min(
          100,
          Math.max(0, Math.round((cachedInputTokens / totalInputTokens) * 100)),
        )
      : undefined;

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalInputTokens !== undefined ? { totalInputTokens } : {}),
    ...(cacheReusePercent !== undefined ? { cacheReusePercent } : {}),
  };
}

function isAgyProtocolObject(obj: Record<string, unknown>): boolean {
  const hasUsage = typeof obj.usage === 'object' && obj.usage !== null;
  const hasAgyEnvelopeMeta =
    typeof obj.finished_reason === 'string' ||
    typeof obj.duration_seconds === 'number' ||
    typeof obj.num_turns === 'number' ||
    hasUsage;

  if (typeof obj.conversation_id === 'string') {
    if (
      typeof obj.status === 'string' &&
      (typeof obj.response === 'string' ||
        typeof obj.error === 'string' ||
        hasAgyEnvelopeMeta)
    ) {
      return true;
    }
    if (
      obj.conversation_id.length > 0 &&
      (typeof obj.response === 'string' || hasUsage)
    ) {
      return true;
    }
  }

  // Structured AGY error/result envelope that omits `conversation_id`
  // (still strictly distinct from ordinary business JSON like `{"status":"pending"}`).
  if (
    typeof obj.status === 'string' &&
    ((obj.status.toUpperCase() === 'ERROR' && typeof obj.error === 'string') ||
      (hasAgyEnvelopeMeta &&
        (typeof obj.response === 'string' || typeof obj.error === 'string')))
  ) {
    return true;
  }

  return false;
}

function isAgyResultPayload(obj: Record<string, unknown>): boolean {
  return (
    isAgyProtocolObject(obj) ||
    typeof obj.status === 'string' ||
    typeof obj.error === 'string' ||
    typeof obj.response === 'string' ||
    typeof obj.conversation_id === 'string'
  );
}

function isAgyStreamEvent(obj: Record<string, unknown>): boolean {
  if (typeof obj.event !== 'string') return false;
  if (
    obj.event === 'result' &&
    typeof obj.result === 'object' &&
    obj.result !== null &&
    isAgyResultPayload(obj.result as Record<string, unknown>)
  ) {
    return true;
  }
  if (
    obj.event === 'init' &&
    typeof obj.conversation_id === 'string' &&
    typeof obj.init === 'object' &&
    obj.init !== null
  ) {
    return true;
  }
  if (
    obj.event === 'step_update' &&
    typeof obj.step_update === 'object' &&
    obj.step_update !== null
  ) {
    return true;
  }
  return false;
}

function extractAgyRecord(obj: Record<string, unknown>): ParsedProviderStdout {
  if (
    obj.event === 'result' &&
    typeof obj.result === 'object' &&
    obj.result !== null
  ) {
    return extractAgyRecord(obj.result as Record<string, unknown>);
  }
  const out: ParsedProviderStdout = {};
  if (typeof obj.conversation_id === 'string' && obj.conversation_id) {
    out.providerThreadId = obj.conversation_id;
  }
  const deniedActions = Array.isArray(obj.denied_actions)
    ? obj.denied_actions
        .map((item) => {
          if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>;
            return String(rec.display_name ?? rec.action ?? '').trim();
          }
          return typeof item === 'string' ? item.trim() : '';
        })
        .filter(Boolean)
    : [];
  const responseText = typeof obj.response === 'string' ? obj.response.trim() : '';
  const numTurns = typeof obj.num_turns === 'number' ? obj.num_turns : undefined;
  const isError =
    typeof obj.status === 'string' && obj.status.toUpperCase() !== 'SUCCESS';
  const abortedByDenial =
    deniedActions.length > 0 &&
    (!responseText ||
      ((numTurns === undefined || numTurns <= 1) &&
        responseText.length < 500 &&
        !responseText.includes('```tekon-handoff')));

  if (isError) {
    const errMsg =
      (typeof obj.error === 'string' && obj.error.trim()) ||
      responseText ||
      `AGY status: ${obj.status}`;
    out.protocolError = errMsg;
  } else if (abortedByDenial) {
    out.protocolError = `AGY_ACTION_DENIED: 无头模式自动拒绝了工具权限（${deniedActions.join(', ')}），节点未能完成完整输出。`;
  } else if (responseText) {
    out.assistantText = responseText;
  }
  const usage = obj.usage as Record<string, unknown> | undefined;
  if (usage && typeof usage === 'object') {
    const normalized = normalizeAgyUsage(usage);
    if (normalized) {
      out.tokenUsage = normalized;
    }
  }
  return out;
}

function isClaudeProtocolObject(obj: Record<string, unknown>): boolean {
  if (typeof obj.session_id === 'string' && obj.session_id) return true;
  if (typeof obj.total_cost_usd === 'number') return true;
  if (
    typeof obj.usage === 'object' &&
    obj.usage !== null &&
    ('cache_read_input_tokens' in (obj.usage as Record<string, unknown>) ||
      'cache_creation_input_tokens' in (obj.usage as Record<string, unknown>))
  ) {
    return true;
  }
  if (
    typeof obj.type === 'string' &&
    ['system', 'assistant', 'user', 'result', 'stream_event'].includes(obj.type) &&
    ('result' in obj ||
      'message' in obj ||
      'session_id' in obj ||
      'usage' in obj ||
      'is_error' in obj)
  ) {
    return true;
  }
  return false;
}

function isCodexProtocolObject(obj: Record<string, unknown>): boolean {
  if (typeof obj.thread_id === 'string' && obj.thread_id) return true;
  if (
    typeof obj.type === 'string' &&
    (/^(thread|turn|item|error)\./u.test(obj.type) || obj.type === 'error')
  ) {
    return true;
  }
  if (
    typeof obj.usage === 'object' &&
    obj.usage !== null &&
    ('input_tokens' in (obj.usage as Record<string, unknown>) ||
      'cached_input_tokens' in (obj.usage as Record<string, unknown>) ||
      'output_tokens' in (obj.usage as Record<string, unknown>))
  ) {
    return true;
  }
  if (
    typeof obj.item === 'object' &&
    obj.item !== null &&
    typeof (obj.item as Record<string, unknown>).text === 'string'
  ) {
    return true;
  }
  return false;
}

/**
 * Single-pass O(N) extractor for top-level JSON objects that begin at a line
 * start OUTSIDE Markdown code fences (supporting NDJSON, CRLF, leading warning
 * lines, and multi-line pretty-printed objects). Never slices overlapping
 * suffixes repeatedly, so adversarial unbalanced `{` inputs stay linear time,
 * and business JSON inside ```json ... ``` Markdown blocks is never mistaken
 * for provider protocol envelopes (MF-04/MF-05).
 */
function extractTopLevelJsonObjects(text: string): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  const len = text.length;
  let i = 0;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  while (i < len) {
    // Skip leading horizontal whitespace on the current line
    while (i < len && (text[i] === ' ' || text[i] === '\t')) {
      i += 1;
    }
    if (i >= len) break;

    // Detect Markdown fenced code block boundaries (``` or ~~~)
    if (text[i] === '`' || text[i] === '~') {
      const ch = text[i]!;
      let count = 0;
      let k = i;
      while (k < len && text[k] === ch) {
        count += 1;
        k += 1;
      }
      if (count >= 3) {
        // Scan to end of line
        let lineEnd = k;
        while (lineEnd < len && text[lineEnd] !== '\n') {
          lineEnd += 1;
        }
        const restOfLine = text.slice(k, lineEnd).replace(/\r$/u, '').trim();
        if (!inFence) {
          inFence = true;
          fenceChar = ch;
          fenceLen = count;
        } else if (ch === fenceChar && count >= fenceLen && restOfLine === '') {
          inFence = false;
          fenceChar = '';
          fenceLen = 0;
        }
        i = lineEnd < len ? lineEnd + 1 : len;
        continue;
      }
    }

    if (inFence) {
      while (i < len && text[i] !== '\n') {
        i += 1;
      }
      if (i < len && text[i] === '\n') i += 1;
      continue;
    }

    if (text[i] === '{') {
      const start = i;
      let depth = 0;
      let inString = false;
      let escape = false;
      let end = -1;

      for (let j = start; j < len; j += 1) {
        const ch = text[j]!;
        if (inString) {
          if (escape) {
            escape = false;
          } else if (ch === '\\') {
            escape = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            end = j;
            break;
          }
        }
      }

      if (end === -1) {
        // Unbalanced `{` through EOF: stop scanning rather than re-scanning suffixes O(N^2).
        break;
      }

      try {
        const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          objects.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Not valid JSON (e.g. prose starting with '{')
      }

      i = end + 1;
      // Advance to the next line boundary
      while (i < len && text[i] !== '\n') {
        i += 1;
      }
      if (i < len && text[i] === '\n') i += 1;
      continue;
    }

    // Non-object line: skip to next newline
    while (i < len && text[i] !== '\n') {
      i += 1;
    }
    if (i < len && text[i] === '\n') i += 1;
  }

  return objects;
}

/**
 * Extracts assistant prose, session/thread ID, normalized token usage, and
 * structured protocol errors from raw stdout text (single unified parser for
 * Claude Code, Codex, and AGY across both json and stream-json formats).
 * Preserves non-protocol raw JSON payloads (e.g. dynamic blueprints, T5).
 */
export function parseProviderStdoutText(
  explicitProvider: 'claude-code' | 'codex' | 'agy' | undefined,
  raw: string,
): ParsedProviderStdout {
  const trimmed = raw.trim();
  if (!trimmed) return {};

  // Single JSON object fast path (handles single-line AND multi-line pretty-printed JSON)
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (
          explicitProvider === 'agy' ||
          (explicitProvider === undefined &&
            (isAgyProtocolObject(parsed) || isAgyStreamEvent(parsed)))
        ) {
          if (isAgyProtocolObject(parsed)) {
            return extractAgyRecord(parsed);
          }
          if (isAgyStreamEvent(parsed)) {
            if (parsed.event === 'result') {
              return extractAgyRecord(parsed);
            }
            return {
              ...(typeof parsed.conversation_id === 'string' && parsed.conversation_id
                ? { providerThreadId: parsed.conversation_id }
                : {}),
              protocolError:
                'AGY stream-json output ended without a final result event',
            };
          }
          return { assistantText: trimmed };
        }
        if (
          explicitProvider === 'claude-code' ||
          (explicitProvider === undefined && isClaudeProtocolObject(parsed))
        ) {
          if (isClaudeProtocolObject(parsed)) {
            return extractClaudeRecord(parsed);
          }
          // Raw non-protocol JSON (e.g. dynamic blueprint emitted directly)
          return { assistantText: trimmed };
        }
        if (explicitProvider === 'codex' || explicitProvider === undefined) {
          if (isCodexProtocolObject(parsed)) {
            return extractCodexLines([parsed]);
          }
          // T5: Single-line non-protocol JSON is the assistant's own JSON output!
          return { assistantText: trimmed };
        }
      }
    } catch {
      // Multi-object NDJSON or warning-prefixed output — fall through to O(N) scanner
    }
  }

  const parsedObjects = extractTopLevelJsonObjects(trimmed);

  if (explicitProvider === 'agy') {
    let sawStreamEnvelope = false;
    let initThreadId: string | undefined;
    let lastResult: ParsedProviderStdout | undefined;

    for (const obj of parsedObjects) {
      if (isAgyStreamEvent(obj)) {
        sawStreamEnvelope = true;
        if (
          obj.event === 'init' &&
          typeof obj.conversation_id === 'string' &&
          obj.conversation_id
        ) {
          initThreadId = obj.conversation_id;
        } else if (obj.event === 'result') {
          lastResult = extractAgyRecord(obj);
        }
      } else if (isAgyProtocolObject(obj)) {
        lastResult = extractAgyRecord(obj);
      }
    }

    if (lastResult) {
      return {
        ...(!lastResult.providerThreadId && initThreadId
          ? { providerThreadId: initThreadId }
          : {}),
        ...lastResult,
      };
    }

    if (sawStreamEnvelope) {
      return {
        ...(initThreadId ? { providerThreadId: initThreadId } : {}),
        protocolError:
          'AGY stream-json output ended without a final result event',
      };
    }
    return { assistantText: trimmed };
  }

  if (explicitProvider === 'claude-code') {
    const merged: ParsedProviderStdout = {};
    const textParts: string[] = [];
    let sawProtocol = false;
    for (const obj of parsedObjects) {
      if (!isClaudeProtocolObject(obj)) continue;
      sawProtocol = true;
      const rec = extractClaudeRecord(obj);
      if (rec.providerThreadId) merged.providerThreadId = rec.providerThreadId;
      if (rec.tokenUsage) merged.tokenUsage = rec.tokenUsage;
      if (rec.protocolError) merged.protocolError = rec.protocolError;
      if (rec.assistantText) textParts.push(rec.assistantText);
    }
    if (textParts.length > 0 && !merged.protocolError) {
      merged.assistantText = textParts[textParts.length - 1];
    } else if (!sawProtocol) {
      merged.assistantText = trimmed;
    }
    return merged;
  }

  // Codex JSONL (`codex exec --json`), auto-detected NDJSON, or plain text
  const protocolObjects: Record<string, unknown>[] = [];
  let sawClaudeProtocol = false;
  let sawAgyProtocol = false;
  for (const obj of parsedObjects) {
    if (
      explicitProvider === undefined &&
      (isAgyProtocolObject(obj) || isAgyStreamEvent(obj))
    ) {
      sawAgyProtocol = true;
      protocolObjects.push(obj);
    } else if (explicitProvider === undefined && isClaudeProtocolObject(obj)) {
      sawClaudeProtocol = true;
      protocolObjects.push(obj);
    } else if (isCodexProtocolObject(obj)) {
      protocolObjects.push(obj);
    }
  }

  if (sawAgyProtocol) {
    return parseProviderStdoutText('agy', trimmed);
  }

  if (sawClaudeProtocol) {
    const merged: ParsedProviderStdout = {};
    const textParts: string[] = [];
    for (const obj of protocolObjects) {
      const rec = extractClaudeRecord(obj);
      if (rec.providerThreadId) merged.providerThreadId = rec.providerThreadId;
      if (rec.tokenUsage) merged.tokenUsage = rec.tokenUsage;
      if (rec.protocolError) merged.protocolError = rec.protocolError;
      if (rec.assistantText) textParts.push(rec.assistantText);
    }
    if (textParts.length > 0 && !merged.protocolError) {
      merged.assistantText = textParts[textParts.length - 1];
    }
    return merged;
  }

  if (protocolObjects.length === 0) {
    return { assistantText: trimmed };
  }

  return extractCodexLines(protocolObjects);
}

/**
 * Extracts assistant prose, session/thread ID, normalized token usage, and
 * structured protocol errors from a provider stdout log file.
 */
export function parseProviderStdout(stdoutPath: string): ParsedProviderStdout;
export function parseProviderStdout(
  provider: 'claude-code' | 'codex' | 'agy',
  stdoutPath: string,
): ParsedProviderStdout;
export function parseProviderStdout(
  providerOrPath: string,
  maybePath?: string,
): ParsedProviderStdout {
  const explicitProvider: 'claude-code' | 'codex' | 'agy' | undefined =
    maybePath !== undefined
      ? (providerOrPath as 'claude-code' | 'codex' | 'agy')
      : undefined;
  const stdoutPath = maybePath ?? providerOrPath;

  if (!existsSync(stdoutPath)) return {};
  let raw: string;
  try {
    raw = readFileSync(stdoutPath, 'utf8');
  } catch {
    return {};
  }
  return parseProviderStdoutText(explicitProvider, raw);
}

function extractCodexLines(
  objects: Record<string, unknown>[],
): ParsedProviderStdout {
  const merged: ParsedProviderStdout = {};
  const messages: string[] = [];
  for (const obj of objects) {
    if (typeof obj.thread_id === 'string' && obj.thread_id) {
      merged.providerThreadId = obj.thread_id;
    }
    if (obj.type === 'error' || obj.type === 'turn.failed') {
      const errObj =
        typeof obj.error === 'object' && obj.error !== null
          ? (obj.error as Record<string, unknown>)
          : undefined;
      const codeVal =
        errObj?.code !== undefined
          ? String(errObj.code)
          : obj.code !== undefined
            ? String(obj.code)
            : undefined;
      const rawMsg =
        (typeof obj.message === 'string' && obj.message.trim()) ||
        (typeof errObj?.message === 'string' && errObj.message.trim()) ||
        (typeof obj.error === 'string' && obj.error.trim()) ||
        undefined;
      // R21-03: Preserve structured Codex `error.code` (e.g. `insufficient_quota`, `invalid_api_key`,
      // `model_not_found`, `context_length_exceeded`) alongside `message` so deterministic codes are
      // NEVER shadowed by generic HTTP 429 messages during authoritative failure classification!
      const msg =
        codeVal && rawMsg
          ? rawMsg.toLowerCase().includes(codeVal.toLowerCase())
            ? rawMsg
            : `[${codeVal}] ${rawMsg}`
          : rawMsg ||
            (codeVal ? `Codex error (code ${codeVal})` : undefined) ||
            (errObj ? JSON.stringify(errObj) : undefined) ||
            'Codex reported an error';
      merged.protocolError = msg;
    }
    if (typeof obj.usage === 'object' && obj.usage !== null) {
      const usage = normalizeCodexUsage(
        obj.usage as Record<string, unknown>,
        obj,
      );
      if (usage) merged.tokenUsage = usage;
    }
    const item = obj.item as Record<string, unknown> | undefined;
    if (item && typeof item.text === 'string' && item.text.trim()) {
      messages.push(item.text.trim());
    } else if (
      obj.type !== 'error' &&
      obj.type !== 'turn.failed' &&
      typeof obj.message === 'string' &&
      obj.message.trim()
    ) {
      messages.push(obj.message.trim());
    }
  }
  if (messages.length > 0 && !merged.protocolError) {
    merged.assistantText = messages[messages.length - 1];
  }
  return merged;
}

function extractClaudeRecord(obj: Record<string, unknown>): ParsedProviderStdout {
  const out: ParsedProviderStdout = {};
  if (typeof obj.session_id === 'string' && obj.session_id) {
    out.providerThreadId = obj.session_id;
  }
  if (obj.is_error === true) {
    out.protocolError =
      typeof obj.result === 'string' && obj.result.trim()
        ? obj.result.trim()
        : 'Claude reported an error';
  } else if (typeof obj.result === 'string' && obj.result.trim()) {
    out.assistantText = obj.result.trim();
  }
  const usage = obj.usage as Record<string, unknown> | undefined;
  if (usage && typeof usage === 'object') {
    const normalized = normalizeClaudeUsage(usage, obj);
    if (normalized) {
      out.tokenUsage = normalized;
    }
  } else if (typeof obj.total_cost_usd === 'number') {
    out.tokenUsage = { costUsd: obj.total_cost_usd };
  }
  return out;
}

export interface GeneralOutputIngestion {
  artifacts: Artifact[];
  handoffBrief?: string;
  /** True when a read-only node with required artifacts emitted only a tekon-handoff block with no document body. */
  missingDocumentBody?: boolean;
}

/**
 * Slim v2 artifact protocol & graceful fallback for general linear workflow nodes:
 * 1. Reads optional `<outputDir>/handoff.json` for structured handoff summary.
 * 2. Reads optional `<outputDir>/<docKey>.md` for each requested artifact type.
 * 3. Falls back to `assistantText` when no file was explicitly written.
 */
/**
 * Reads an agent-emitted file under `outputDir` fail-closed: rejects symlinks,
 * non-regular files, and any resolved path escaping `realpathSync(outputDir)`.
 */
function readSafeOutputFile(outputDir: string, fileName: string): string | undefined {
  if (!existsSync(outputDir)) return undefined;
  let rootReal: string;
  try {
    rootReal = realpathSync(outputDir);
  } catch {
    return undefined;
  }
  const candidatePath = resolve(outputDir, fileName);
  if (!existsSync(candidatePath)) return undefined;
  const stat = lstatSync(candidatePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(
      `UNSAFE_AGENT_OUTPUT_FILE: 拒绝读取非普通文件或符号链接 '${fileName}'。`,
    );
  }
  const candidateReal = realpathSync(candidatePath);
  if (
    candidateReal !== rootReal &&
    !candidateReal.startsWith(`${rootReal}${sep}`)
  ) {
    throw new Error(
      `UNSAFE_AGENT_OUTPUT_FILE: 输出文件 '${fileName}' 越界逃逸输出目录。`,
    );
  }
  return readFileSync(candidateReal, 'utf8');
}

interface InlineHandoffExtraction {
  summary?: string;
  docTitle?: string;
  docSummary?: string;
  cleanedBody: string;
}

const ALLOWED_INLINE_HANDOFF_KEYS = new Set([
  'summary',
  'docTitle',
  'docSummary',
]);

/**
 * Extracts ONLY a trailing dedicated fenced ```tekon-handoff { "summary": ... } ```
 * metadata block emitted by read-only nodes, returning parsed metadata and the
 * clean Markdown body with only that trailing metadata fence stripped.
 *
 * Safety invariants (MF-08 / MF-09):
 * - Matches ONLY the dedicated ```tekon-handoff fence; ordinary ```json business
 *   code blocks and prose mentions of `handoff.json` / `---` are NEVER touched.
 * - Restricts keys strictly to {summary, docTitle, docSummary} (all strings).
 * - When the response contains ONLY the metadata block with no preceding prose,
 *   returns `cleanedBody: ''` so metadata is NEVER solidified as document content.
 */
export function extractInlineHandoffBlock(
  assistantText: string,
): InlineHandoffExtraction {
  const trimmed = assistantText.trim();
  const closingMatch = trimmed.match(/\r?\n```[ \t]*$/u);
  if (!closingMatch || closingMatch.index === undefined) {
    return { cleanedBody: trimmed };
  }
  const beforeClose = trimmed.slice(0, closingMatch.index);
  // Find the LAST opening ```tekon-handoff fence line before the closing ```
  const openRegex = /(?:^|\r?\n)```tekon-handoff[ \t]*\r?\n/gu;
  let lastOpen: { start: number; contentStart: number } | null = null;
  let m: RegExpExecArray | null;
  while ((m = openRegex.exec(beforeClose)) !== null) {
    lastOpen = {
      start: m.index,
      contentStart: m.index + m[0].length,
    };
  }
  if (!lastOpen) {
    return { cleanedBody: trimmed };
  }
  const jsonPayload = beforeClose.slice(lastOpen.contentStart);
  // Must not span across an intermediate closing fence
  if (/(?:^|\r?\n)```/u.test(jsonPayload)) {
    return { cleanedBody: trimmed };
  }
  try {
    const parsed = JSON.parse(jsonPayload) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { cleanedBody: trimmed };
    }
    const keys = Object.keys(parsed);
    if (
      keys.length === 0 ||
      !keys.every((k) => ALLOWED_INLINE_HANDOFF_KEYS.has(k))
    ) {
      return { cleanedBody: trimmed };
    }
    if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) {
      return { cleanedBody: trimmed };
    }
    if (
      parsed.docTitle !== undefined &&
      typeof parsed.docTitle !== 'string'
    ) {
      return { cleanedBody: trimmed };
    }
    if (
      parsed.docSummary !== undefined &&
      typeof parsed.docSummary !== 'string'
    ) {
      return { cleanedBody: trimmed };
    }
    const body = trimmed.slice(0, lastOpen.start).trimEnd();
    return {
      summary: parsed.summary.trim(),
      ...(typeof parsed.docTitle === 'string' && parsed.docTitle.trim()
        ? { docTitle: parsed.docTitle.trim() }
        : {}),
      ...(typeof parsed.docSummary === 'string' && parsed.docSummary.trim()
        ? { docSummary: parsed.docSummary.trim() }
        : {}),
      cleanedBody: body,
    };
  } catch {
    return { cleanedBody: trimmed };
  }
}

export async function ingestGeneralNodeOutput(input: {
  runInput: AgentRunInput;
  assistantText?: string;
  docTitle?: string;
}): Promise<GeneralOutputIngestion> {
  const { runInput, assistantText, docTitle } = input;
  let handoffBrief: string | undefined;
  let parsedDocTitle = docTitle;
  let parsedDocSummary: string | undefined;
  let effectiveAssistantBody = assistantText?.trim();
  let inlineHandoffExtracted = false;

  const isReadOnly = runInput.readOnlyWorkspace === true;
  // MF-09: In read-only mode enforce strict stdout-only contract — never read
  // stale/empty `handoff.json` or `<docKey>.md` files left in outputDir.
  const handoffRaw = isReadOnly
    ? undefined
    : readSafeOutputFile(runInput.outputDir, 'handoff.json');
  if (handoffRaw !== undefined) {
    try {
      const parsed = JSON.parse(handoffRaw) as {
        summary?: unknown;
        docTitle?: unknown;
        docSummary?: unknown;
      };
      if (typeof parsed.summary === 'string' && parsed.summary.trim()) {
        handoffBrief = truncateHandoffBrief(
          redactSecrets(parsed.summary.trim()).content,
        ).text;
      }
      if (typeof parsed.docTitle === 'string' && parsed.docTitle.trim()) {
        parsedDocTitle = redactSecrets(parsed.docTitle.trim()).content;
      }
      if (typeof parsed.docSummary === 'string' && parsed.docSummary.trim()) {
        parsedDocSummary = redactSecrets(parsed.docSummary.trim()).content;
      }
    } catch {
      // malformed handoff.json falls back cleanly to assistantText
    }
  } else if (isReadOnly && effectiveAssistantBody) {
    const inline = extractInlineHandoffBlock(effectiveAssistantBody);
    if (inline.summary) {
      inlineHandoffExtracted = true;
      handoffBrief = truncateHandoffBrief(
        redactSecrets(inline.summary).content,
      ).text;
      if (inline.docTitle) {
        parsedDocTitle = redactSecrets(inline.docTitle).content;
      }
      if (inline.docSummary) {
        parsedDocSummary = redactSecrets(inline.docSummary).content;
      }
      effectiveAssistantBody = inline.cleanedBody;
    }
  }

  if (!handoffBrief && effectiveAssistantBody) {
    handoffBrief = truncateHandoffBrief(
      redactSecrets(effectiveAssistantBody).content,
    ).text;
  }

  const artifacts: Artifact[] = [];
  const requiredTypes: ArtifactType[] = runInput.requiredArtifactTypes ?? [];
  let missingDocumentBody = false;
  if (
    isReadOnly &&
    requiredTypes.length > 0 &&
    (!effectiveAssistantBody || !effectiveAssistantBody.trim())
  ) {
    missingDocumentBody = true;
  }
  if (runInput.artifactStore) {
    for (const type of requiredTypes) {
      const fileRaw = isReadOnly
        ? undefined
        : readSafeOutputFile(runInput.outputDir, `${type}.md`);
      let content: string | undefined;
      if (fileRaw !== undefined) {
        content = fileRaw;
      } else if (effectiveAssistantBody && effectiveAssistantBody.length > 0) {
        content = effectiveAssistantBody;
      } else if (isReadOnly || inlineHandoffExtracted) {
        missingDocumentBody = true;
      }
      if (content && content.trim()) {
        const stored = await runInput.artifactStore.writeArtifact({
          runId: runInput.runContext.runId,
          nodeId: runInput.runContext.nodeId,
          type,
          docKey: type,
          title: parsedDocTitle,
          summary: parsedDocSummary,
          content,
        });
        artifacts.push(stored);
      } else if (isReadOnly) {
        missingDocumentBody = true;
      }
    }
  }

  return {
    artifacts,
    handoffBrief,
    ...(missingDocumentBody ? { missingDocumentBody: true } : {}),
  };
}
