/**
 * Authoritative control-plane failure classification policy for `orchestrator` commands (M4-G2).
 *
 * Strict fail-closed contract:
 * - ONLY explicitly allowlisted transient control-plane diagnostic codes may be retried/reassigned
 *   by an `orchestrator` principal (`rate-limited`, `provider-unavailable`, `network-unreachable`,
 *   `server-timeout`, `lease_expired`).
 * - Deterministic failures (not-installed, not-authenticated, invalid-config, policy_denied,
 *   executor_unauthenticated, quota-exhausted, no_progress_timeout, execution-timeout,
 *   worker_offline, writeback_failed, etc.) and ANY unrecognized/null diagnostic MUST fail closed
 *   and escalate to a human operator.
 * - Deterministic signals ALWAYS take precedence over transient signals when classifying local
 *   provider outcomes.
 * - Worker-reported failure codes may ONLY narrow classification toward deterministic human
 *   escalation (`executor_unauthenticated`, `policy_denied`) and NEVER claim transient retryability.
 */

export type OrchestratorFailureCategory = 'transient' | 'deterministic' | 'unrecognized';

export const ORCHESTRATOR_TRANSIENT_DIAGNOSTIC_CODES = new Set<string>([
  'rate-limited',
  'provider-unavailable',
  'network-unreachable',
  'server-timeout',
  'lease_expired',
]);

export const ORCHESTRATOR_DETERMINISTIC_DIAGNOSTIC_CODES = new Set<string>([
  'not-installed',
  'not-authenticated',
  'invalid-config',
  'approval-blocked',
  'model-unavailable',
  'quota-exhausted',
  'exit-nonzero',
  'exit-error',
  'cancelled',
  'no_progress_timeout',
  'execution-timeout',
  'timeout',
  'worker_offline',
  'executor_unauthenticated',
  'policy_denied',
  'worker_revoked',
  'protocol_incompatible',
  'writeback_failed',
  'writeback_conflict',
  'budget_exceeded',
  'run_quarantined',
  'operator_attention',
  'queue_ttl_expired',
  'worker_unclassified_failure',
  'interrupted',
]);

export const WORKER_ALLOWED_DETERMINISTIC_FAILURE_CODES = new Set<string>([
  'executor_unauthenticated',
  'policy_denied',
]);

export interface OrchestratorFailureDecision {
  allowed: boolean;
  category: OrchestratorFailureCategory;
  diagnosticCode: string | null;
  reason: string;
}

/**
 * Classifies an authoritative persisted diagnostic code (NEVER freeform text or orchestrator `reason`).
 */
export function classifyDiagnosticCodeForOrchestrator(
  diagnosticCode: string | null | undefined,
): OrchestratorFailureDecision {
  const normalized = typeof diagnosticCode === 'string' ? diagnosticCode.trim() : '';
  if (!normalized) {
    return {
      allowed: false,
      category: 'unrecognized',
      diagnosticCode: null,
      reason: '缺少控制面权威失败诊断码，默认转人工处理，不允许主控自动重试或改派。',
    };
  }
  if (ORCHESTRATOR_TRANSIENT_DIAGNOSTIC_CODES.has(normalized)) {
    return {
      allowed: true,
      category: 'transient',
      diagnosticCode: normalized,
      reason: `权威诊断码 '${normalized}' 属于允许重调度的瞬时类故障。`,
    };
  }
  if (ORCHESTRATOR_DETERMINISTIC_DIAGNOSTIC_CODES.has(normalized)) {
    return {
      allowed: false,
      category: 'deterministic',
      diagnosticCode: normalized,
      reason: `权威诊断码 '${normalized}' 属于确定性故障或需人工介入状态，禁止主控重试或改派，请转人工处理。`,
    };
  }
  return {
    allowed: false,
    category: 'unrecognized',
    diagnosticCode: normalized,
    reason: `未识别的诊断码 '${normalized}'，按 fail-closed 原则禁止主控重试或改派，请转人工处理。`,
  };
}

/**
 * Strict one-way sanitizer for Worker-reported structured failure codes:
 * Workers can ONLY report deterministic escalation codes (`executor_unauthenticated` | `policy_denied`);
 * any transient self-claim or unknown code is collapsed to `worker_unclassified_failure` (fail-closed).
 */
export function sanitizeRemoteWorkerFailureCode(
  rawCode: unknown,
): 'executor_unauthenticated' | 'policy_denied' | 'worker_unclassified_failure' {
  if (typeof rawCode === 'string') {
    const trimmed = rawCode.trim();
    if (trimmed === 'executor_unauthenticated' || trimmed === 'policy_denied') {
      return trimmed;
    }
  }
  return 'worker_unclassified_failure';
}

const PERMISSION_APPROVAL_RE =
  /AGY_ACTION_DENIED|AGY_APPROVAL_UNSUPPORTED|permission denied|approval required/iu;
const CONTEXT_LENGTH_RE =
  /context_length_exceeded|maximum context length|prompt is too long|AGY_PROMPT_TOO_LARGE/iu;
const NOT_INSTALLED_RE =
  /\bENOENT\b|command not found|not installed/iu;
const AUTH_ERR_RE =
  /not logged in|please run \/login|run `?codex login|run `?agy login|unauthenticated|authentication_error|authentication[ _-]?failed|auth[ _-]?failed|auth_error|unauthorized_error|invalid[ _-]?api[ _-]?key|incorrect[ _-]?api[ _-]?key|expired[ _-]?api[ _-]?key|api[ _-]?key.{0,20}expired|key.{0,15}expired|credentials?.{0,15}expired|invalid[ _-]?x-api-key|missing (an )?api[ _-]?key|invalid[ _-]?token|token[ _-]?expired|oauth token has expired|invalid credentials|login required|401 unauthorized|\bhttp\s+401\b|\bstatus(?:\s+code)?[:\s]+401\b|\b401\b[^\n]{0,40}(?:unauthori[sz]ed|auth|token|key|credential|forbidden)/iu;
const QUOTA_EXHAUSTED_RE =
  /insufficient_quota|quota.{0,30}(?:exhausted|exceeded|depleted|reached|limit)|(?:exhausted|exceeded|depleted).{0,20}quota|billing|credit balance|hard limit|out of credits|spending limit|third-party quota reached/iu;
const MODEL_UNAVAILABLE_RE =
  /model[ _-]?not[ _-]?found|model[^\n]{0,40}unavailable|does not exist[^\n]{0,40}model|unknown model|deprecated model|unsupported model|does not have access to model|not authorized[^\n]{0,40}model/iu;
const SERVER_TIMEOUT_RE =
  /\b504\b|gateway timeout|upstream timeout|request timed out|api timeout|ETIMEDOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT/iu;
const RATE_LIMIT_RE =
  /\b429\b|too many requests|rate[ _-]?limit|throttl/iu;
const PROVIDER_5XX_RE =
  /\b50[023]\b|\b529\b|overloaded|service unavailable|bad gateway|internal server error/iu;
const NETWORK_ERR_RE =
  /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|network unreachable|fetch failed|TLS handshake/iu;

/**
 * Classifies a local provider execution failure into an authoritative control-plane diagnostic code
 * with strict deterministic-over-transient precedence:
 * 1) cancelled / approval-blocked / not-installed / invalid-config / context-length-exceeded
 * 2) not-authenticated (ALWAYS overrides 429/timeout)
 * 3) quota-exhausted (ALWAYS overrides generic 429 rate-limited)
 * 4) model-unavailable
 * 5) no_progress_timeout / execution-timeout (local command timeouts, NEVER mapped to server-timeout)
 * 6) server-timeout / rate-limited / provider-unavailable / network-unreachable
 * 7) exit-nonzero (fail-closed)
 */
export function classifyLocalFailureDiagnosticCode(input: {
  providerDiagnosticCode?: string | null;
  timeoutReason?: 'timeout' | 'no-progress' | null;
  errorText?: string | null;
}): string {
  const code = input.providerDiagnosticCode?.trim() ?? '';
  const text = input.errorText ?? '';

  if (
    code === 'cancelled' ||
    code === 'approval-blocked' ||
    code === 'not-installed' ||
    code === 'invalid-config' ||
    code === 'context-length-exceeded'
  ) {
    return code;
  }
  if (PERMISSION_APPROVAL_RE.test(text)) {
    return 'approval-blocked';
  }
  if (NOT_INSTALLED_RE.test(text)) {
    return 'not-installed';
  }
  if (CONTEXT_LENGTH_RE.test(text)) {
    return 'context-length-exceeded';
  }
  if (code === 'not-authenticated' || AUTH_ERR_RE.test(text)) {
    return 'not-authenticated';
  }
  if (code === 'quota-exhausted' || QUOTA_EXHAUSTED_RE.test(text)) {
    return 'quota-exhausted';
  }
  if (code === 'model-unavailable' || MODEL_UNAVAILABLE_RE.test(text)) {
    return 'model-unavailable';
  }
  if (input.timeoutReason === 'no-progress' || code === 'no_progress_timeout') {
    return 'no_progress_timeout';
  }
  if (code === 'timeout' || code === 'execution-timeout' || input.timeoutReason === 'timeout') {
    // Local command wall-clock timeout ALWAYS takes deterministic precedence over transient upstream signals.
    return 'execution-timeout';
  }
  if (code === 'server-timeout' || SERVER_TIMEOUT_RE.test(text)) {
    return 'server-timeout';
  }
  if (code === 'rate-limited' || RATE_LIMIT_RE.test(text)) {
    return 'rate-limited';
  }
  if (code === 'provider-unavailable' || PROVIDER_5XX_RE.test(text)) {
    return 'provider-unavailable';
  }
  if (code === 'network-unreachable' || NETWORK_ERR_RE.test(text)) {
    return 'network-unreachable';
  }
  if (code === 'interrupted') {
    return 'interrupted';
  }
  return 'exit-nonzero';
}
