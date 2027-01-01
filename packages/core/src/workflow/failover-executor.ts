import type { ModelCircuitBreaker } from '../runtime/circuit-breaker.js';
import { checkFailoverCostMultiplier } from '../runtime/model-pricing.js';
import {
  supportsDynamicMcp,
  supportsReadOnlySandbox,
  type SanitizedProbeCatalog,
} from '../runtime/probe-projection.js';

export type FallbackPolicy = 'cross_provider' | 'same_provider' | 'pin' | 'ask';

export interface FallbackCandidate {
  driver: string;
  model: string;
  effort?: string;
}

export type AvailabilityDiagnosticCode =
  | 'rate-limited'
  | 'provider-unavailable'
  | 'network-unreachable'
  | 'model-unavailable'
  | 'not-installed'
  | 'not-authenticated'
  | 'invalid-config';

export type FailoverAction =
  | 'backoff-then-switch'
  | 'switch-immediately'
  | 'none';

export interface CandidateEvaluation {
  candidate: FallbackCandidate;
  eligible: boolean;
  skipReason?: string;
  costRatio?: number;
}

const MAX_RETRY_AFTER_MS = 60_000;

/**
 * Strictly classifies provider availability faults from ONLY `protocolError` and
 * non-zero exit `stderrTail` (<=16KB) — NEVER scans `assistantText` or tool logs
 * so test output mentioning "429" never causes a false failover (I-04).
 */
export function classifyAvailabilityDiagnostic(input: {
  protocolError?: string;
  stderrTail?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  cancelled?: boolean;
  isPermissionDenied?: boolean;
  isGateOrArtifactFailure?: boolean;
}): AvailabilityDiagnosticCode | null {
  if (
    input.cancelled ||
    input.timedOut ||
    input.isPermissionDenied ||
    input.isGateOrArtifactFailure
  ) {
    return null;
  }

  const source = [
    input.protocolError ?? '',
    input.exitCode !== 0 ? (input.stderrTail ?? '').slice(-16_384) : '',
  ]
    .filter(Boolean)
    .join('\n');

  if (!source.trim()) return null;

  // Hard exclusions: never treat permission/sandbox/context-window/approval errors as availability faults
  if (
    /AGY_ACTION_DENIED|AGY_APPROVAL_UNSUPPORTED|permission denied|approval required|context_length_exceeded|maximum context length|prompt is too long|AGY_PROMPT_TOO_LARGE/iu.test(
      source,
    )
  ) {
    return null;
  }

  // R17-04: Deterministic-over-transient precedence aligned with `orchestrator-failure-policy.ts`:
  // Explicit auth failures and quota/billing exhaustion MUST NEVER be classified as transient `rate-limited`!
  if (
    /not logged in|please run \/login|run `?codex login|run `?agy login|unauthenticated|authentication_error|authentication[ _-]?failed|auth[ _-]?failed|auth_error|unauthorized_error|invalid[ _-]?api[ _-]?key|incorrect[ _-]?api[ _-]?key|expired[ _-]?api[ _-]?key|api[ _-]?key.{0,20}expired|key.{0,15}expired|credentials?.{0,15}expired|invalid[ _-]?x-api-key|missing (an )?api[ _-]?key|invalid[ _-]?token|token[ _-]?expired|oauth token has expired|invalid credentials|login required|401 unauthorized|\bhttp\s+401\b|\bstatus(?:\s+code)?[:\s]+401\b|\b401\b[^\n]{0,40}(?:unauthori[sz]ed|auth|token|key|credential|forbidden)/iu.test(
      source,
    )
  ) {
    return 'not-authenticated';
  }

  if (
    /insufficient_quota|quota.{0,30}(?:exhausted|exceeded|depleted|reached|limit)|(?:exhausted|exceeded|depleted).{0,20}quota|billing|credit balance|hard limit|out of credits|spending limit|third-party quota reached/iu.test(
      source,
    )
  ) {
    return null;
  }

  if (
    /model[_ -]?not[_ -]?found|model.*unavailable|does not exist.*model|unknown model|not authorized.*model/iu.test(
      source,
    )
  ) {
    return 'model-unavailable';
  }

  if (/ENOENT|command not found|not installed/iu.test(source)) {
    return 'not-installed';
  }

  if (
    /\b429\b|rate[_ -]?limit|too many requests|RESOURCE_EXHAUSTED/iu.test(
      source,
    )
  ) {
    return 'rate-limited';
  }

  if (
    /\b(500|502|503|504)\b|overloaded_error|service[_ -]?unavailable|bad gateway|gateway timeout|internal server error|temporarily unavailable/iu.test(
      source,
    )
  ) {
    return 'provider-unavailable';
  }

  if (
    /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|network is unreachable|socket hang up|TLS handshake/iu.test(
      source,
    )
  ) {
    return 'network-unreachable';
  }

  return null;
}

export function getFailoverAction(
  code: AvailabilityDiagnosticCode | null,
  options: { fallbackOnAuthError?: boolean } = {},
): FailoverAction {
  if (!code) return 'none';
  switch (code) {
    case 'rate-limited':
    case 'provider-unavailable':
    case 'network-unreachable':
      return 'backoff-then-switch';
    case 'model-unavailable':
    case 'not-installed':
    case 'invalid-config':
      return 'switch-immediately';
    case 'not-authenticated':
      return (options.fallbackOnAuthError ?? true) ? 'switch-immediately' : 'none';
    default:
      return 'none';
  }
}

export function parseRetryAfterMs(text?: string): number | null {
  if (!text) return null;
  const secMatch = text.match(/retry[- ]after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(?:s|sec|seconds)?/iu);
  if (secMatch?.[1]) {
    const ms = Math.round(Number(secMatch[1]) * 1000);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(ms, MAX_RETRY_AFTER_MS);
    }
  }
  const dateMatch = text.match(/retry[- ]after\s*[:=]\s*([A-Z][a-z]{2},\s+[^\r\n]+)/u);
  if (dateMatch?.[1]) {
    const targetMs = Date.parse(dateMatch[1]);
    if (Number.isFinite(targetMs)) {
      const delta = targetMs - Date.now();
      if (delta > 0) return Math.min(delta, MAX_RETRY_AFTER_MS);
    }
  }
  return null;
}

/**
 * Evaluates all ordered fallback candidates against the 7 safety & policy invariants (D3 / I-05):
 * 1. Fallback policy (`pin` blocks all; `same_provider` restricts driver)
 * 2. Local probe readiness & model/effort compatibility
 * 3. Sandbox/isolation non-downgrade (never downgrade read-only node or non-Goal to `dsh-headless`)
 * 4. Required MCP mounting capability
 * 5. Required node capabilities
 * 6. Cost multiplier guardrail (`maxCostMultiplier`, fail-closed on unknown price)
 * 7. Hub-level circuit breaker state
 */
export function evaluateFallbackCandidates(input: {
  primary: FallbackCandidate;
  candidates: FallbackCandidate[];
  policy: FallbackPolicy;
  maxCostMultiplier: number;
  readOnlyWorkspace: boolean;
  requiresDynamicMcp: boolean;
  requiredCapabilities?: string[];
  allowDsh?: boolean;
  catalog?: SanitizedProbeCatalog;
  circuitBreaker?: ModelCircuitBreaker;
  alreadyTriedKeys?: Set<string>;
  userPricing?: Record<string, { inputPerMillionUsd: number; outputPerMillionUsd: number }>;
}): CandidateEvaluation[] {
  if (input.policy === 'pin' || input.policy === 'ask') {
    return input.candidates.map((candidate) => ({
      candidate,
      eligible: false,
      skipReason: input.policy === 'pin' ? 'policy-pin' : 'policy-ask-requires-human',
    }));
  }

  const results: CandidateEvaluation[] = [];
  const seen = new Set<string>([
    `${input.primary.driver}::${input.primary.model}`,
    ...(input.alreadyTriedKeys ?? []),
  ]);

  for (const candidate of input.candidates) {
    const key = `${candidate.driver}::${candidate.model}`;
    if (seen.has(key)) {
      results.push({ candidate, eligible: false, skipReason: 'duplicate-or-tried' });
      continue;
    }
    seen.add(key);

    if (input.policy === 'same_provider' && candidate.driver !== input.primary.driver) {
      results.push({ candidate, eligible: false, skipReason: 'policy-same-provider' });
      continue;
    }

    if (!input.allowDsh && candidate.driver === 'dsh-headless') {
      results.push({ candidate, eligible: false, skipReason: 'dsh-disallowed' });
      continue;
    }

    if (input.readOnlyWorkspace && !supportsReadOnlySandbox(candidate.driver)) {
      results.push({ candidate, eligible: false, skipReason: 'readonly-sandbox-unsupported' });
      continue;
    }

    if (input.requiresDynamicMcp && !supportsDynamicMcp(candidate.driver)) {
      results.push({ candidate, eligible: false, skipReason: 'required-mcp-unsupported' });
      continue;
    }

    if (input.catalog) {
      const driverSpec = input.catalog.drivers.find((d) => d.driver === candidate.driver);
      if (!driverSpec) {
        results.push({ candidate, eligible: false, skipReason: 'driver-not-ready' });
        continue;
      }
      if (
        candidate.model &&
        driverSpec.models.length > 0 &&
        !driverSpec.models.some((m) => m.id === candidate.model)
      ) {
        results.push({ candidate, eligible: false, skipReason: 'model-not-supported' });
        continue;
      }
      if (
        candidate.effort &&
        candidate.effort !== 'default' &&
        driverSpec.models.length > 0
      ) {
        const ms = driverSpec.models.find((m) => m.id === candidate.model);
        if (ms && ms.efforts.length > 0 && !ms.efforts.includes(candidate.effort)) {
          results.push({ candidate, eligible: false, skipReason: 'effort-not-supported' });
          continue;
        }
      }
      if (input.requiredCapabilities?.length) {
        const capSet = new Set(driverSpec.capabilities);
        const missingCap = input.requiredCapabilities.find((c) => !capSet.has(c));
        if (missingCap) {
          results.push({
            candidate,
            eligible: false,
            skipReason: `missing-capability:${missingCap}`,
          });
          continue;
        }
      }
    }

    if (input.circuitBreaker?.isOpen(candidate.driver, candidate.model)) {
      results.push({ candidate, eligible: false, skipReason: 'circuit-open' });
      continue;
    }

    const costCheck = checkFailoverCostMultiplier({
      primaryDriver: input.primary.driver,
      primaryModel: input.primary.model,
      candidateDriver: candidate.driver,
      candidateModel: candidate.model,
      maxCostMultiplier: input.maxCostMultiplier,
      userPricing: input.userPricing,
    });
    if (!costCheck.ok) {
      results.push({
        candidate,
        eligible: false,
        skipReason: costCheck.reason,
        costRatio: costCheck.ratio,
      });
      continue;
    }

    results.push({
      candidate,
      eligible: true,
      costRatio: costCheck.ratio,
    });
  }

  return results;
}

export async function sleepCancelable(
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (ms <= 0) return true;
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
