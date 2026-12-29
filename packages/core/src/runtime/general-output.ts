import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import { redactSecrets } from '../security/secrets.js';
import type { Artifact, ArtifactType } from '../types/domain.js';
import type { AgentRunInput, AgentRunResult } from './agent-adapter.js';

export interface ParsedProviderStdout {
  assistantText?: string;
  providerThreadId?: string;
  tokenUsage?: AgentRunResult['tokenUsage'];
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

/**
 * Detects whether a resume failure stderr/stdout indicates a missing or expired
 * provider session/thread. Only such failures should trigger a stateless retry;
 * ordinary task/API/permission failures must NOT cause duplicate execution (T3).
 */
export function isSessionNotFoundFailure(
  stderrText: string,
  stdoutText = '',
): boolean {
  const combined = `${stderrText}\n${stdoutText}`;
  return /session[_ -]?not[_ -]?found|thread[_ -]?not[_ -]?found|no conversation found|conversation not found|invalid session|unknown session|expired session|cannot resume|could not find (?:session|thread|conversation)|resume.*not found/iu.test(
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
    ('result' in obj || 'message' in obj || 'session_id' in obj || 'usage' in obj)
  ) {
    return true;
  }
  return false;
}

function isCodexProtocolObject(obj: Record<string, unknown>): boolean {
  if (typeof obj.thread_id === 'string' && obj.thread_id) return true;
  if (
    typeof obj.type === 'string' &&
    /^(thread|turn|item|error)\./u.test(obj.type)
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
 * Extracts assistant prose, session/thread ID, and normalized token usage
 * (including prompt cache read/write tokens & costUsd) from Claude Code
 * json/stream-json or Codex jsonl stdout.
 * Preserves non-protocol raw JSON payloads (e.g. dynamic blueprints, T5).
 */
export function parseProviderStdout(stdoutPath: string): ParsedProviderStdout;
export function parseProviderStdout(
  provider: 'claude-code' | 'codex',
  stdoutPath: string,
): ParsedProviderStdout;
export function parseProviderStdout(
  providerOrPath: string,
  maybePath?: string,
): ParsedProviderStdout {
  const explicitProvider: 'claude-code' | 'codex' | undefined =
    maybePath !== undefined
      ? (providerOrPath as 'claude-code' | 'codex')
      : undefined;
  const stdoutPath = maybePath ?? providerOrPath;

  if (!existsSync(stdoutPath)) return {};
  let raw: string;
  try {
    raw = readFileSync(stdoutPath, 'utf8');
  } catch {
    return {};
  }
  const trimmed = raw.trim();
  if (!trimmed) return {};

  // Single JSON object check (Claude `--output-format json` or raw JSON payload)
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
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
          return extractCodexLines([parsed], trimmed);
        }
        // T5: Single-line non-protocol JSON is the assistant's own JSON output!
        return { assistantText: trimmed };
      }
    } catch {
      // Multi-line NDJSON — fall through
    }
  }

  if (explicitProvider === 'claude-code') {
    const merged: ParsedProviderStdout = {};
    const textParts: string[] = [];
    let sawProtocol = false;
    for (const line of trimmed.split(/\r?\n/u)) {
      const s = line.trim();
      if (!s.startsWith('{')) continue;
      try {
        const obj = JSON.parse(s) as Record<string, unknown>;
        if (!isClaudeProtocolObject(obj)) continue;
        sawProtocol = true;
        const rec = extractClaudeRecord(obj);
        if (rec.providerThreadId) merged.providerThreadId = rec.providerThreadId;
        if (rec.tokenUsage) merged.tokenUsage = rec.tokenUsage;
        if (rec.assistantText) textParts.push(rec.assistantText);
      } catch {
        // skip non-JSON line
      }
    }
    if (textParts.length > 0) {
      merged.assistantText = textParts[textParts.length - 1];
    } else if (!sawProtocol) {
      merged.assistantText = trimmed;
    }
    return merged;
  }

  // Codex JSONL (`codex exec --json`), auto-detected NDJSON, or plain text
  const protocolObjects: Record<string, unknown>[] = [];
  let sawClaudeProtocol = false;
  for (const line of trimmed.split(/\r?\n/u)) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    try {
      const obj = JSON.parse(s) as Record<string, unknown>;
      if (explicitProvider === undefined && isClaudeProtocolObject(obj)) {
        sawClaudeProtocol = true;
        protocolObjects.push(obj);
      } else if (isCodexProtocolObject(obj)) {
        protocolObjects.push(obj);
      }
    } catch {
      // ignore non-json
    }
  }

  if (sawClaudeProtocol) {
    const merged: ParsedProviderStdout = {};
    const textParts: string[] = [];
    for (const obj of protocolObjects) {
      const rec = extractClaudeRecord(obj);
      if (rec.providerThreadId) merged.providerThreadId = rec.providerThreadId;
      if (rec.tokenUsage) merged.tokenUsage = rec.tokenUsage;
      if (rec.assistantText) textParts.push(rec.assistantText);
    }
    if (textParts.length > 0) {
      merged.assistantText = textParts[textParts.length - 1];
    }
    return merged;
  }

  if (protocolObjects.length === 0) {
    return { assistantText: trimmed };
  }

  return extractCodexLines(protocolObjects, trimmed);
}

function extractCodexLines(
  objects: Record<string, unknown>[],
  rawTrimmed: string,
): ParsedProviderStdout {
  const merged: ParsedProviderStdout = {};
  const messages: string[] = [];
  for (const obj of objects) {
    if (typeof obj.thread_id === 'string' && obj.thread_id) {
      merged.providerThreadId = obj.thread_id;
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
    } else if (typeof obj.message === 'string' && obj.message.trim()) {
      messages.push(obj.message.trim());
    }
  }
  if (messages.length > 0) {
    merged.assistantText = messages[messages.length - 1];
  } else if (!merged.providerThreadId && !merged.tokenUsage) {
    merged.assistantText = rawTrimmed;
  }
  return merged;
}

function extractClaudeRecord(obj: Record<string, unknown>): ParsedProviderStdout {
  const out: ParsedProviderStdout = {};
  if (typeof obj.session_id === 'string' && obj.session_id) {
    out.providerThreadId = obj.session_id;
  }
  if (typeof obj.result === 'string' && obj.result.trim()) {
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

export async function ingestGeneralNodeOutput(input: {
  runInput: AgentRunInput;
  assistantText?: string;
  docTitle?: string;
}): Promise<GeneralOutputIngestion> {
  const { runInput, assistantText, docTitle } = input;
  let handoffBrief: string | undefined;
  let parsedDocTitle = docTitle;
  let parsedDocSummary: string | undefined;

  const handoffRaw = readSafeOutputFile(runInput.outputDir, 'handoff.json');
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
  }

  if (!handoffBrief && assistantText?.trim()) {
    handoffBrief = truncateHandoffBrief(
      redactSecrets(assistantText.trim()).content,
    ).text;
  }

  const artifacts: Artifact[] = [];
  if (runInput.artifactStore) {
    const types: ArtifactType[] = runInput.requiredArtifactTypes ?? [];
    for (const type of types) {
      const fileRaw = readSafeOutputFile(runInput.outputDir, `${type}.md`);
      let content: string | undefined;
      if (fileRaw !== undefined) {
        content = fileRaw;
      } else if (assistantText && assistantText.trim().length >= 20) {
        content = assistantText.trim();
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
      }
    }
  }

  return { artifacts, handoffBrief };
}
