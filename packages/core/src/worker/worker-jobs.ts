import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { openTekonDatabase, type TekonDatabase } from '../db/connection.js';
import { parseJsonObjectStrict } from '../db/json-strict.js';
import { getProjectWorkspaceDbId } from '../db/migrations.js';
import {
  isCrossTargetCollisionRow,
  quarantineForeignOrCrossTargetRowsInTx,
  type RawOutboxRowForCollision,
} from '../hub/outbox-collision.js';
import {
  DEFAULT_ENGINE_WORKER_QUEUE_TTL_MS,
  nodePlacementSchema,
  normalizePlacementLabels,
  type NodePlacement,
  type WorkerAttentionReason,
} from '../types/domain.js';
import { TekonDomainError } from '../workflow/errors.js';
import { sanitizeRemoteWorkerFailureCode } from '../workflow/orchestrator-failure-policy.js';
import {
  computeWorkerAttemptApprovalRequired,
  markWorkerJobAttemptAdmittedInTx,
  markWorkerJobAttemptExecutedInTx,
  readWorkerJobAttempt,
  requestWorkerJobAttemptStopInTx,
  syncWorkerJobAttemptOnClaimInTx,
  upsertWorkerJobAttemptOnEnqueueInTx,
} from './worker-budget-accounting.js';
import {
  assertArtifactDescriptorMatches,
  describeArtifactBytes,
  toWorkerArtifactDescriptor,
  type ArtifactDescriptor,
} from '../artifact/transport.js';
import { appendHubAuditEvent } from '../hub/hub-db.js';
import {
  canAccessProject,
  hasScope,
  isHubGlobalAdmin,
  type HubPrincipal,
} from '../hub/principal-store.js';
import { assertRegisteredProjectRepoIdentity, getHubProject } from '../hub/project-registry.js';
import { redactSecrets, scanTextForSecrets } from '../security/secrets.js';
import {
  computeCanonicalUsageTokens,
  deliverPendingBudgetNotifications,
  getRunBudgetSnapshot,
  releaseRunBudgetReservation,
  releaseWorkerBudgetReservationChecked,
  settleRunBudgetEvent,
} from '../workflow/run-budget.js';
import { normalizeWriteScopePattern } from '../workflow/write-scope.js';
import {
  MAX_WORKER_ARTIFACT_BYTES,
  readGitRefOid,
  verifyLandedCommitPackIntegrity,
  withRepoWritebackLock,
} from './git-bundle-sync.js';
import {
  computePayloadSha256,
  ensureHubWorkerSigningKeyPair,
  signWorkerJobEnvelope,
  type WorkerJobEnvelope,
} from './worker-envelope.js';
import {
  DEFAULT_WORKER_LEASE_TTL_MS,
  getHubWorker,
} from './worker-registry.js';
import { isCrossTrustBoundaryWorker, workerSatisfiesRequest } from './worker-router.js';
import { isJobBoundToWorkspace } from './worker-budget-accounting.js';

export interface WorkerBudgetOutboxInput {
  idempotencyKey: string;
  projectId: string;
  runId: string;
  jobId: string;
  attempt: number;
  invocationId?: string | null;
  reservationId?: string | null;
  source: 'worker_job' | 'worker_reassign' | 'release_reservation' | 'worker_usage_adjustment';
  attemptUnits: number;
  reassignmentUnits?: number;
  usage?: {
    inputTokens?: number | null;
    outputTokens?: number | null;
    cachedTokens?: number | null;
    cacheWriteTokens?: number | null;
    costUsd?: number | null;
    driver?: string | null;
    model?: string | null;
  } | null;
  unknownReason?: string | null;
  nowIso?: string;
}

export function hasInvalidPricingIdentity(
  usage: { driver?: unknown; model?: unknown } | null | undefined,
): boolean {
  if (!usage || typeof usage !== 'object') return false;
  return (
    usage.driver === '__INVALID_IDENTITY__' || usage.model === '__INVALID_IDENTITY__'
  );
}

/**
 * Verifies that a completion's reported `usage.driver` / `usage.model` is BOTH valid-format
 * AND consistent with the job's frozen reserved pricing identity (catching valid-format mismatches
 * like `driver: 'mock', model: 'other-model'` against reserved `mock/mock-default` BEFORE committing!).
 */
export function checkCompletionUsagePricingMismatch(
  job: Pick<WorkerJobRecord, 'driver' | 'payload'>,
  rawUsage: unknown,
): { ok: true } | { ok: false; code: 'BUDGET_INVALID_IDENTITY' | 'BUDGET_RESERVATION_MISMATCH'; message: string } {
  if (rawUsage === undefined) return { ok: true };
  if (rawUsage === null || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) {
    return {
      ok: false,
      code: 'BUDGET_INVALID_IDENTITY',
      message: 'BUDGET_INVALID_IDENTITY: result.usage 必须为合法对象。',
    };
  }
  const u = rawUsage as Record<string, unknown>;
  const reserved = resolveEffectivePricingIdentity({
    jobDriver: job.payload.driver !== undefined ? job.payload.driver : (job.driver ?? undefined),
    jobPayloadModel: job.payload.model,
  });
  if (reserved.invalid) {
    return {
      ok: false,
      code: 'BUDGET_INVALID_IDENTITY',
      message: 'BUDGET_INVALID_IDENTITY: 任务冻结的默认计价身份非法。',
    };
  }
  const reported = resolveEffectivePricingIdentity({
    usageDriver: u.driver,
    usageModel: u.model,
    jobDriver: reserved.driver ?? undefined,
    jobPayloadModel: reserved.model ?? undefined,
  });
  if (reported.invalid) {
    return {
      ok: false,
      code: 'BUDGET_INVALID_IDENTITY',
      message: 'BUDGET_INVALID_IDENTITY: 上报的 usage.driver/model 格式非法（含显式 null 或保留哨兵）。',
    };
  }
  if (reserved.driver !== null && reported.driver !== null && reserved.driver !== reported.driver) {
    return {
      ok: false,
      code: 'BUDGET_RESERVATION_MISMATCH',
      message: `BUDGET_RESERVATION_MISMATCH: 上报驱动 '${reported.driver}' 与任务预留驱动 '${reserved.driver}' 不一致。`,
    };
  }
  if (reserved.model !== null && reported.model !== null && reserved.model !== reported.model) {
    return {
      ok: false,
      code: 'BUDGET_RESERVATION_MISMATCH',
      message: `BUDGET_RESERVATION_MISMATCH: 上报模型 '${reported.model}' 与任务预留模型 '${reserved.model}' 不一致。`,
    };
  }
  return { ok: true };
}

/**
 * Shared canonical usage extractor for ALL Worker outbox settlement sites:
 * - Preserves `cachedTokens` and `cacheWriteTokens` (e.g. Claude full input token accounting!)
 * - Preserves actual reported `usage.driver` / `usage.model` verbatim (falling back to job defaults
 *   only when omitted) so `settleRunBudgetEvent` catches ANY bidirectional mock/paid identity mismatch!
 */
export function extractWorkerJobUsageForOutbox(
  job: Pick<WorkerJobRecord, 'driver' | 'payload'>,
  resultObj: Record<string, unknown> | null | undefined,
): WorkerBudgetOutboxInput['usage'] {
  if (!resultObj || typeof resultObj !== 'object') return null;
  const rawUsage =
    resultObj.usage && typeof resultObj.usage === 'object' && !Array.isArray(resultObj.usage)
      ? (resultObj.usage as Record<string, unknown>)
      : null;
  if (!rawUsage) return null;
  const inTok =
    typeof rawUsage.inputTokens === 'number' && Number.isFinite(rawUsage.inputTokens)
      ? rawUsage.inputTokens
      : null;
  const outTok =
    typeof rawUsage.outputTokens === 'number' && Number.isFinite(rawUsage.outputTokens)
      ? rawUsage.outputTokens
      : null;
  const costUsd =
    typeof rawUsage.costUsd === 'number' && Number.isFinite(rawUsage.costUsd) && rawUsage.costUsd >= 0
      ? rawUsage.costUsd
      : null;
  const hasTokens = inTok !== null && outTok !== null;
  if (!hasTokens && costUsd === null) return null;
  const cachedTok =
    hasTokens && typeof rawUsage.cachedTokens === 'number' && Number.isFinite(rawUsage.cachedTokens)
      ? rawUsage.cachedTokens
      : undefined;
  const cacheWriteTok =
    hasTokens &&
    typeof rawUsage.cacheWriteTokens === 'number' &&
    Number.isFinite(rawUsage.cacheWriteTokens)
      ? rawUsage.cacheWriteTokens
      : undefined;
  const { driver: reportedDriver, model: reportedModel } = resolveEffectivePricingIdentity({
    usageDriver: rawUsage.driver,
    usageModel: rawUsage.model,
    jobDriver: job.payload.driver !== undefined ? job.payload.driver : (job.driver ?? undefined),
    jobPayloadModel: job.payload.model,
  });
  return {
    ...(hasTokens ? { inputTokens: inTok, outputTokens: outTok } : {}),
    ...(cachedTok !== undefined ? { cachedTokens: cachedTok } : {}),
    ...(cacheWriteTok !== undefined ? { cacheWriteTokens: cacheWriteTok } : {}),
    costUsd,
    // Omit driver/model when null (omitted non-mock model) so downstream identity checks distinguish
    // an omitted model (`undefined`, preserving known tokens with `cost_known=0`) from an explicit invalid `null`!
    ...(reportedDriver !== null ? { driver: reportedDriver } : {}),
    ...(reportedModel !== null ? { model: reportedModel } : {}),
  };
}

/**
 * Unified terminal/convergence outbox usage resolver shared across ALL terminal Worker job transitions
 * (complete, fail, handoff reconcile, uncommitted handoff interrupt, writeback rollback/conflict/post_commit_conflict/Fact 4):
 * - Preserves known tokens for non-mock drivers when model is omitted (`tokens_known=1, cost_known=0`, R4-17).
 * - Converts any mismatched or malformed persisted/reported pricing identity into conservative
 *   `{ usage: null, unknownReason: 'INVALID_REPORTED_PRICING_IDENTITY' }` so outbox ALWAYS settles cleanly
 *   without infinite `BUDGET_RESERVATION_MISMATCH` loops or stuck `activeFanout` (R4-18).
 */
/**
 * Unified Fact 1 payload usage validator for BOTH rollback/conflict paths (`worker-jobs.ts`)
 * AND commit-recovery paths (`hub-manager.ts`) (R4-18):
 * If a legacy Fact 1 payload contains BOTH top-level `usage` and `canonicalResult.usage` with
 * conflicting pricing/token fields, reports `{ conflict: true, usageSource: null }` so ALL
 * terminal/recovery paths produce the exact same conservative settlement (`INVALID_REPORTED_PRICING_IDENTITY`).
 */
export function extractAuthoritativeFact1UsageSource(
  parsedFact1: Record<string, unknown> | null | undefined,
  job?: Pick<WorkerJobRecord, 'driver' | 'payload'>,
): { conflict: boolean; usageSource: Record<string, unknown> | null } {
  if (!parsedFact1 || typeof parsedFact1 !== 'object' || Array.isArray(parsedFact1)) {
    return { conflict: false, usageSource: null };
  }
  const hasTopKey = 'usage' in parsedFact1 && parsedFact1.usage !== undefined;
  const topUsage =
    hasTopKey && parsedFact1.usage !== null && typeof parsedFact1.usage === 'object' && !Array.isArray(parsedFact1.usage)
      ? (parsedFact1.usage as Record<string, unknown>)
      : null;
  const canonObj =
    parsedFact1.canonicalResult &&
    typeof parsedFact1.canonicalResult === 'object' &&
    !Array.isArray(parsedFact1.canonicalResult)
      ? (parsedFact1.canonicalResult as Record<string, unknown>)
      : null;
  const hasCanonKey = canonObj !== null && 'usage' in canonObj && canonObj.usage !== undefined;
  const canonUsage =
    hasCanonKey && canonObj!.usage !== null && typeof canonObj!.usage === 'object' && !Array.isArray(canonObj!.usage)
      ? (canonObj!.usage as Record<string, unknown>)
      : null;

  if ((hasTopKey && !topUsage) || (hasCanonKey && !canonUsage)) {
    return { conflict: true, usageSource: null };
  }
  // Independently validate BOTH raw usage slots BEFORE comparing them so explicit `null` in EITHER
  // slot (e.g. top omitted + canonical `model: null`) is ALWAYS caught symmetrically (R4-18)!
  const checkRawUsageSlot = (u: Record<string, unknown>): boolean => {
    if (
      ('driver' in u && u.driver !== undefined && sanitizePricingIdentityField(u.driver, 'driver').status === 'invalid') ||
      ('model' in u && u.model !== undefined && sanitizePricingIdentityField(u.model, 'model').status === 'invalid') ||
      hasInvalidPricingIdentity(u)
    ) {
      return false;
    }
    if (job && !checkCompletionUsagePricingMismatch(job, u).ok) {
      return false;
    }
    return true;
  };
  if (topUsage && !checkRawUsageSlot(topUsage)) {
    return { conflict: true, usageSource: null };
  }
  if (canonUsage && !checkRawUsageSlot(canonUsage)) {
    return { conflict: true, usageSource: null };
  }
  if (topUsage && canonUsage) {
    // Strict `===` WITHOUT `?? undefined`: explicit `null` NEVER equals omitted `undefined`!
    const sameField = (k: string) => topUsage[k] === canonUsage[k];
    const matches =
      sameField('driver') &&
      sameField('model') &&
      sameField('inputTokens') &&
      sameField('outputTokens') &&
      sameField('cachedTokens') &&
      sameField('cacheWriteTokens') &&
      sameField('costUsd');
    if (!matches) {
      return { conflict: true, usageSource: null };
    }
  }
  if (topUsage) return { conflict: false, usageSource: { usage: topUsage } };
  if (canonUsage) return { conflict: false, usageSource: { usage: canonUsage } };
  return { conflict: false, usageSource: parsedFact1 };
}

export function resolveTerminalWorkerJobOutboxUsage(
  job: Pick<WorkerJobRecord, 'driver' | 'payload'>,
  rawResult: Record<string, unknown> | null | undefined,
  options?: {
    defaultInterruptUnknown?: boolean;
    precheckFailed?: boolean;
  },
): { usage: WorkerBudgetOutboxInput['usage']; unknownReason: string | null } {
  const rawUsageVal =
    rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)
      ? rawResult.usage
      : undefined;
  const extracted = extractWorkerJobUsageForOutbox(job, rawResult);
  const rawCheck =
    rawUsageVal !== undefined
      ? checkCompletionUsagePricingMismatch(job, rawUsageVal)
      : ({ ok: true } as const);
  const extractedCheck =
    extracted !== null
      ? checkCompletionUsagePricingMismatch(job, extracted)
      : ({ ok: true } as const);
  const invalidIdentity =
    options?.precheckFailed === true ||
    hasInvalidPricingIdentity(extracted) ||
    !rawCheck.ok ||
    !extractedCheck.ok;
  if (invalidIdentity) {
    return {
      usage: null,
      unknownReason: 'INVALID_REPORTED_PRICING_IDENTITY',
    };
  }
  return {
    usage: extracted,
    unknownReason: extracted ? null : options?.defaultInterruptUnknown ? '__INTERRUPT__' : null,
  };
}

/**
 * Resolves and freezes an interrupt settlement's `unknown_reason` onto `hub_worker_budget_outbox`
 * BEFORE settling into project DB, shared identically by BOTH sync (`settleInterruptedWorkerJobsBudget`)
 * and async (`flushPendingWorkerBudgetOutbox`) paths (R4-19):
 * 1. If project DB ALREADY contains a settled `run_budget_events` row for `idempotencyKey`,
 *    recovers & freezes THAT authoritative historical `unknownConsumptionReason`.
 * 2. Otherwise, CAS-freezes `'__INTERRUPT__' -> (reason | '__NONE__')` and re-reads the winning
 *    frozen value on CAS loss so concurrent/replayed settlements NEVER drift!
 */
function resolveAndFreezeInterruptReason(
  hubDb: TekonDatabase,
  projDb: TekonDatabase,
  idempotencyKey: string,
  runId: string,
  rawUnknownReason: string | null,
): string | null {
  if (rawUnknownReason === '__NONE__') return null;
  if (rawUnknownReason !== '__INTERRUPT__') return rawUnknownReason;

  // 1. Historical project-settled, Hub-unconfirmed recovery: honor the already-committed ledger fact!
  const existingEv = projDb
    .prepare('select identity_json from run_budget_events where idempotency_key = ?')
    .get(idempotencyKey) as { identity_json: string | null } | undefined;
  let candidate: string | null;
  if (existingEv?.identity_json) {
    try {
      const parsed = JSON.parse(existingEv.identity_json) as { unknownConsumptionReason?: unknown };
      candidate =
        typeof parsed.unknownConsumptionReason === 'string' && parsed.unknownConsumptionReason.length > 0
          ? parsed.unknownConsumptionReason
          : null;
    } catch {
      candidate = null;
    }
  } else {
    const snap = getRunBudgetSnapshot(projDb, runId);
    const hasMeteredBudget = Boolean(
      snap?.limits && (snap.limits.maxTokens != null || snap.limits.maxCostUsd != null),
    );
    candidate = hasMeteredBudget ? 'REMOTE_USAGE_UNKNOWN_AFTER_INTERRUPT' : null;
  }

  const frozenToken = candidate ?? '__NONE__';
  const upd = hubDb
    .prepare(
      `update hub_worker_budget_outbox set unknown_reason = ?, updated_at = ?
       where idempotency_key = ? and unknown_reason = '__INTERRUPT__'`,
    )
    .run(frozenToken, new Date().toISOString(), idempotencyKey);
  if (upd.changes === 1) {
    return candidate;
  }
  // CAS lost: another worker/sync path froze the reason first — re-read the winning frozen value!
  const winner = hubDb
    .prepare('select unknown_reason from hub_worker_budget_outbox where idempotency_key = ?')
    .get(idempotencyKey) as { unknown_reason: string | null } | undefined;
  if (!winner || winner.unknown_reason === null || winner.unknown_reason === '__NONE__') {
    return null;
  }
  return winner.unknown_reason === '__INTERRUPT__' ? candidate : winner.unknown_reason;
}

/**
 * Persists an immutable remote budget settlement fact inside the active Hub SQLite transaction
 * so project DB downtime or process crash NEVER loses budget accounting (R4-15).
 */
export function enqueueWorkerBudgetSettlementInTx(
  hubDb: TekonDatabase,
  input: WorkerBudgetOutboxInput,
): void {
  const nowIso = input.nowIso ?? new Date().toISOString();
  hubDb
    .prepare(
      `insert or ignore into hub_worker_budget_outbox (
         idempotency_key, project_id, run_id, job_id, attempt,
         invocation_id, reservation_id, source, attempt_units, reassignment_units,
         usage_json, unknown_reason, created_at, updated_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.idempotencyKey,
      input.projectId,
      input.runId,
      input.jobId,
      input.attempt,
      input.invocationId ?? null,
      input.reservationId ?? null,
      input.source,
      input.attemptUnits,
      input.reassignmentUnits ?? 0,
      input.usage ? JSON.stringify(input.usage) : null,
      input.unknownReason ?? null,
      nowIso,
      nowIso,
    );
}

/**
 * Flushes pending durable budget settlement outbox entries into their authoritative project DBs.
 * Retries idempotently across Hub restarts and temporary project DB unavailability.
 */
/**
 * Atomically promotes any `pending_base` stop-ack dimension adjustments stored on
 * `hub_worker_job_attempts` once the base `worker_job` event is settled in Project DB.
 * Shared by both async outbox flush and synchronous CLI/core settlement! (MF-01)
 */
function promotePendingBaseAdjustmentsInTx(
  hubDb: TekonDatabase,
  input: {
    projectId: string;
    runId: string;
    jobId: string;
    attempt: number;
    settledBaseEv: {
      tokens: number;
      cost_usd: number;
      tokens_known: number;
      cost_known: number;
      reserved_driver: string | null;
    };
    nowIso: string;
  },
): void {
  const { projectId, runId, jobId, attempt, settledBaseEv, nowIso } = input;
  const settledAtt = readWorkerJobAttempt(hubDb, jobId, attempt);
  if (
    !settledAtt ||
    (settledAtt.stop_acked_tokens_state !== 'pending_base' &&
      settledAtt.stop_acked_cost_state !== 'pending_base')
  ) {
    return;
  }
  const frozenPricing = settledAtt.stop_acked_pricing_json
    ? parseJsonObjectStrict(settledAtt.stop_acked_pricing_json)
    : null;
  const pDriver =
    frozenPricing?.ok && typeof frozenPricing.value.driver === 'string'
      ? frozenPricing.value.driver
      : (settledBaseEv.reserved_driver ?? undefined);
  const pModel =
    frozenPricing?.ok && typeof frozenPricing.value.model === 'string'
      ? frozenPricing.value.model
      : undefined;
  const keysForAdj = {
    tokensAdjKey: `worker_usage_adj:${jobId}:${attempt}:inv1:tokens`,
    costAdjKey: `worker_usage_adj:${jobId}:${attempt}:inv1:cost`,
  };
  if (settledAtt.stop_acked_tokens_state === 'pending_base' && settledAtt.stop_acked_tokens_json) {
    const pt = parseJsonObjectStrict(settledAtt.stop_acked_tokens_json);
    const tokCalc = pt.ok ? computeCanonicalUsageTokens(pDriver, pt.value) : null;
    if (pt.ok && tokCalc?.ok) {
      const repTok = tokCalc.tokens;
      if (Number(settledBaseEv.tokens_known) === 1) {
        const nextSt = repTok === Number(settledBaseEv.tokens) ? 'base_already_known' : 'conflict';
        hubDb
          .prepare('update hub_worker_job_attempts set stop_acked_tokens_state = ?, updated_at = ? where job_id = ? and attempt = ?')
          .run(nextSt, nowIso, jobId, attempt);
      } else if (repTok >= Number(settledBaseEv.tokens)) {
        const nextUsageObj = {
          inputTokens: Number(pt.value.inputTokens),
          outputTokens: Number(pt.value.outputTokens),
          ...(pt.value.cachedTokens != null ? { cachedTokens: Number(pt.value.cachedTokens) } : {}),
          ...(pt.value.cacheWriteTokens != null ? { cacheWriteTokens: Number(pt.value.cacheWriteTokens) } : {}),
          ...(pDriver ? { driver: pDriver } : {}),
          ...(pModel ? { model: pModel } : {}),
        };
        const nextUsageJson = JSON.stringify(nextUsageObj);
        const existingAdj = hubDb
          .prepare('select usage_json, project_id, run_id, job_id, attempt from hub_worker_budget_outbox where idempotency_key = ?')
          .get(keysForAdj.tokensAdjKey) as
          | { usage_json: string | null; project_id: string; run_id: string; job_id: string; attempt: number }
          | undefined;
        if (
          existingAdj &&
          (existingAdj.usage_json !== nextUsageJson ||
            existingAdj.project_id !== projectId ||
            existingAdj.run_id !== runId ||
            existingAdj.job_id !== jobId ||
            Number(existingAdj.attempt) !== attempt)
        ) {
          hubDb
            .prepare(
              `insert or ignore into hub_worker_outbox_quarantined_keys (idempotency_key, conflict_key, detected_at)
               values (?, ?, ?)`,
            )
            .run(keysForAdj.tokensAdjKey, `pending_base_tokens_conflict:${jobId}:${attempt}`, nowIso);
          hubDb
            .prepare(`update hub_worker_job_attempts set stop_acked_tokens_state = 'conflict', updated_at = ? where job_id = ? and attempt = ?`)
            .run(nowIso, jobId, attempt);
        } else {
          enqueueWorkerBudgetSettlementInTx(hubDb, {
            idempotencyKey: keysForAdj.tokensAdjKey,
            projectId,
            runId,
            jobId,
            attempt,
            invocationId: 'inv1',
            source: 'worker_usage_adjustment',
            attemptUnits: 0,
            usage: nextUsageObj,
            nowIso,
          });
          hubDb
            .prepare(`update hub_worker_job_attempts set stop_acked_tokens_state = 'adjustment_enqueued', updated_at = ? where job_id = ? and attempt = ?`)
            .run(nowIso, jobId, attempt);
        }
      } else {
        hubDb
          .prepare(`update hub_worker_job_attempts set stop_acked_tokens_state = 'conflict', updated_at = ? where job_id = ? and attempt = ?`)
          .run(nowIso, jobId, attempt);
      }
    }
  }
  if (settledAtt.stop_acked_cost_state === 'pending_base' && settledAtt.stop_acked_cost_json) {
    const pc = parseJsonObjectStrict(settledAtt.stop_acked_cost_json);
    if (pc.ok && typeof pc.value.costUsd === 'number' && Number.isFinite(pc.value.costUsd)) {
      const repCost = pc.value.costUsd;
      if (Number(settledBaseEv.cost_known) === 1) {
        const nextSt =
          Math.abs(repCost - Number(settledBaseEv.cost_usd)) <= 1e-9
            ? 'base_already_known'
            : 'conflict';
        hubDb
          .prepare('update hub_worker_job_attempts set stop_acked_cost_state = ?, updated_at = ? where job_id = ? and attempt = ?')
          .run(nextSt, nowIso, jobId, attempt);
      } else if (repCost + 1e-9 >= Number(settledBaseEv.cost_usd)) {
        const nextCostUsageObj = {
          costUsd: repCost,
          ...(pDriver ? { driver: pDriver } : {}),
          ...(pModel ? { model: pModel } : {}),
        };
        const nextCostUsageJson = JSON.stringify(nextCostUsageObj);
        const existingCostAdj = hubDb
          .prepare('select usage_json, project_id, run_id, job_id, attempt from hub_worker_budget_outbox where idempotency_key = ?')
          .get(keysForAdj.costAdjKey) as
          | { usage_json: string | null; project_id: string; run_id: string; job_id: string; attempt: number }
          | undefined;
        if (
          existingCostAdj &&
          (existingCostAdj.usage_json !== nextCostUsageJson ||
            existingCostAdj.project_id !== projectId ||
            existingCostAdj.run_id !== runId ||
            existingCostAdj.job_id !== jobId ||
            Number(existingCostAdj.attempt) !== attempt)
        ) {
          hubDb
            .prepare(
              `insert or ignore into hub_worker_outbox_quarantined_keys (idempotency_key, conflict_key, detected_at)
               values (?, ?, ?)`,
            )
            .run(keysForAdj.costAdjKey, `pending_base_cost_conflict:${jobId}:${attempt}`, nowIso);
          hubDb
            .prepare(`update hub_worker_job_attempts set stop_acked_cost_state = 'conflict', updated_at = ? where job_id = ? and attempt = ?`)
            .run(nowIso, jobId, attempt);
        } else {
          enqueueWorkerBudgetSettlementInTx(hubDb, {
            idempotencyKey: keysForAdj.costAdjKey,
            projectId,
            runId,
            jobId,
            attempt,
            invocationId: 'inv1',
            source: 'worker_usage_adjustment',
            attemptUnits: 0,
            usage: nextCostUsageObj,
            nowIso,
          });
          hubDb
            .prepare(`update hub_worker_job_attempts set stop_acked_cost_state = 'adjustment_enqueued', updated_at = ? where job_id = ? and attempt = ?`)
            .run(nowIso, jobId, attempt);
        }
      } else {
        hubDb
          .prepare(`update hub_worker_job_attempts set stop_acked_cost_state = 'conflict', updated_at = ? where job_id = ? and attempt = ?`)
          .run(nowIso, jobId, attempt);
      }
    }
  }
}

const orphanPendingBaseCursorByScope = new Map<string, { jobId: string; attempt: number }>();

export async function flushPendingWorkerBudgetOutbox(
  hubDb: TekonDatabase,
  options: {
    onSettled?: (projectId: string, runId: string) => void;
    limit?: number;
    projectId?: string;
    runId?: string;
    resolveProjectDb?: (projectId: string) => Promise<{
      db: TekonDatabase;
      close?: () => void;
      onTripped?: (
        runId: string,
        claimed?: {
          notif: import('../workflow/run-budget.js').PendingBudgetNotificationRecord;
          recordSessionEventSeq: (seq: number) => void;
        },
      ) => Promise<void> | void;
    }>;
  } = {},
): Promise<{ processed: number; settled: number; failed: number }> {
  const targeted = Boolean(options.projectId && options.runId);
  const limit = targeted
    ? Math.max(1, Math.min(100_000, options.limit ?? 10_000))
    : Math.max(1, Math.min(100, options.limit ?? 30));
  const scopeClauses: string[] = [];
  const scopeParams: unknown[] = [];
  if (options.projectId) {
    scopeClauses.push('and project_id = ?');
    scopeParams.push(options.projectId);
  }
  if (options.runId) {
    scopeClauses.push('and run_id = ?');
    scopeParams.push(options.runId);
  }
  const scopeSql = scopeClauses.join(' ');
  const notifFilterSql = options.resolveProjectDb
    ? `(
             notification_pending = 1
             and notification_exception_reason is null
             and not exists (
               select 1 from hub_worker_outbox_notification_blocks nb
               where nb.idempotency_key = hub_worker_budget_outbox.idempotency_key
             )
           )`
    : '0';
  const rows = hubDb
    .prepare(
      `select rowid, * from hub_worker_budget_outbox
       where idempotency_key is not null
         and accounting_exception_reason is null
         ${scopeSql}
         and not exists (
           select 1 from hub_worker_outbox_quarantined_keys q
           where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
         )
         and (
           settled_at is null
           or ${notifFilterSql}
         )
       order by
         case when settled_at is null then 0 else 1 end asc,
         case when last_error is null then 0 else 1 end asc,
         updated_at asc,
         case source
           when 'worker_job' then 0
           when 'release_reservation' then 1
           when 'worker_reassign' then 2
           when 'worker_usage_adjustment' then 3
           else 4
         end asc
       limit ?`,
    )
    .all(...scopeParams, limit) as Array<Record<string, unknown>>;

  let settledCount = 0;
  let failedCount = 0;
  for (const row of rows) {
    // Step 0: Hub-only pre-check for cross-target collisions BEFORE workspace resolution or any error write!
    const collisionCandidate: RawOutboxRowForCollision = {
      rowid: Number(row.rowid),
      idempotency_key: row.idempotency_key !== null && row.idempotency_key !== undefined ? String(row.idempotency_key) : null,
      project_id: String(row.project_id),
      run_id: String(row.run_id),
      job_id: String(row.job_id),
      attempt: Number(row.attempt ?? 1),
      invocation_id: row.invocation_id ? String(row.invocation_id) : null,
      reservation_id: row.reservation_id ? String(row.reservation_id) : null,
      source: String(row.source),
    };
    if (isCrossTargetCollisionRow(hubDb, collisionCandidate)) {
      hubDb.transaction(() => {
        quarantineForeignOrCrossTargetRowsInTx(
          hubDb,
          [collisionCandidate],
          {
            projectId: collisionCandidate.project_id,
            runId: collisionCandidate.run_id,
            jobId: collisionCandidate.job_id,
            attempt: collisionCandidate.attempt,
          },
          new Date().toISOString(),
        );
      }).immediate();
      failedCount += 1;
      continue;
    }

    const idempotencyKey = String(row.idempotency_key);
    const projectId = String(row.project_id);
    const runId = String(row.run_id);
    const jobId = String(row.job_id);
    const attempt = Number(row.attempt ?? 1);
    const invocationId = row.invocation_id ? String(row.invocation_id) : null;
    const reservationId = row.reservation_id ? String(row.reservation_id) : null;
    const alreadySettled = row.settled_at !== null && row.settled_at !== undefined;
    const notifPending = Number(row.notification_pending ?? 0) === 1;
    const rawSource = String(row.source);
    if (
      rawSource !== 'worker_job' &&
      rawSource !== 'worker_reassign' &&
      rawSource !== 'release_reservation' &&
      rawSource !== 'worker_usage_adjustment'
    ) {
      // Permanently classify malformed outbox source so it never starves valid batches (closes A-MF-22!)
      const nowErrIso = new Date().toISOString();
      hubDb
        .prepare(
          `update hub_worker_budget_outbox
           set accounting_exception_reason = 'INVALID_OUTBOX_SCHEMA',
               last_error = ?,
               updated_at = ?
           where idempotency_key = ? and accounting_exception_reason is null`,
        )
        .run(`Unknown outbox source: ${rawSource.slice(0, 64)}`, nowErrIso, idempotencyKey);
      failedCount += 1;
      continue;
    }
    const source = rawSource;
    const attemptUnits = Number(row.attempt_units ?? 0);
    const reassignmentUnits = Number(row.reassignment_units ?? 0);
    const unknownReason = row.unknown_reason ? String(row.unknown_reason) : null;
    let parsedUsage: WorkerBudgetOutboxInput['usage'] = null;
    if (row.usage_json !== null && row.usage_json !== undefined && String(row.usage_json).trim() !== '') {
      const parsedU = parseJsonObjectStrict(String(row.usage_json));
      let usageFieldsValid = parsedU.ok;
      if (parsedU.ok) {
        const u = parsedU.value;
        const isOptSafeInt = (v: unknown) =>
          v === undefined || v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0);
        const isOptFiniteNum = (v: unknown) =>
          v === undefined || v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
        if (
          !isOptSafeInt(u.inputTokens) ||
          !isOptSafeInt(u.outputTokens) ||
          !isOptSafeInt(u.cachedTokens) ||
          !isOptSafeInt(u.cacheWriteTokens) ||
          !isOptFiniteNum(u.costUsd)
        ) {
          usageFieldsValid = false;
        }
      }
      if (!parsedU.ok || !usageFieldsValid) {
        const nowErrIso = new Date().toISOString();
        hubDb
          .prepare(
            `update hub_worker_budget_outbox
             set accounting_exception_reason = 'INVALID_OUTBOX_USAGE_JSON',
                 last_error = 'Corrupt or mistyped usage_json in outbox row',
                 updated_at = ?
             where idempotency_key = ?
               and accounting_exception_reason is null
               and not exists (
                 select 1 from hub_worker_outbox_quarantined_keys q
                 where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
               )`,
          )
          .run(nowErrIso, idempotencyKey);
        failedCount += 1;
        continue;
      }
      parsedUsage = parsedU.value as WorkerBudgetOutboxInput['usage'];
    }

    let handle: {
      db: TekonDatabase;
      close?: () => void;
      onTripped?: (
        r: string,
        claimed?: {
          notif: import('../workflow/run-budget.js').PendingBudgetNotificationRecord;
          recordSessionEventSeq: (seq: number) => void;
        },
      ) => Promise<void> | void;
    } | null = null;
    try {
      if (options.resolveProjectDb) {
        handle = await options.resolveProjectDb(projectId);
      } else {
        const verified = assertRegisteredProjectRepoIdentity(hubDb, projectId, {
          requireInitializedDb: true,
        });
        const projDb = openTekonDatabase({ filename: verified.dbPath });
        handle = { db: projDb, close: () => projDb.close() };
      }
      const projDb = handle.db;

      // Re-verify Hub quarantine & FULL authoritative outbox row (including usage_json & units!) AFTER async resolveProjectDb()
      const postAwaitQuarantined = hubDb
        .prepare('select 1 from hub_worker_outbox_quarantined_keys where idempotency_key = ?')
        .get(idempotencyKey);
      if (postAwaitQuarantined) {
        continue;
      }
      const postAwaitRow = hubDb
        .prepare(
          `select settled_at, notification_pending, notification_id,
                  accounting_exception_reason, notification_exception_reason,
                  project_id, run_id, job_id, attempt, invocation_id, reservation_id,
                  source, attempt_units, reassignment_units, usage_json, unknown_reason
           from hub_worker_budget_outbox where idempotency_key = ?`,
        )
        .get(idempotencyKey) as
        | {
            settled_at: string | null;
            notification_pending: number;
            notification_id: string | null;
            accounting_exception_reason: string | null;
            notification_exception_reason: string | null;
            project_id: string;
            run_id: string;
            job_id: string;
            attempt: number;
            invocation_id: string | null;
            reservation_id: string | null;
            source: string;
            attempt_units: number;
            reassignment_units: number;
            usage_json: string | null;
            unknown_reason: string | null;
          }
        | undefined;
      if (!postAwaitRow || postAwaitRow.accounting_exception_reason !== null) {
        continue;
      }
      if (
        postAwaitRow.project_id !== projectId ||
        postAwaitRow.run_id !== runId ||
        postAwaitRow.job_id !== jobId ||
        Number(postAwaitRow.attempt ?? 1) !== attempt ||
        postAwaitRow.source !== source
      ) {
        continue;
      }
      const freshAlreadySettled = Boolean(postAwaitRow.settled_at);
      const freshNotifPending = Number(postAwaitRow.notification_pending ?? 0) === 1;
      if (freshAlreadySettled && !freshNotifPending) {
        continue;
      }
      // Re-parse usage_json & units from fresh post-await row so concurrent mutations never use stale pre-await payload!
      const freshAttemptUnits = Number(postAwaitRow.attempt_units ?? 0);
      const freshReassignmentUnits = Number(postAwaitRow.reassignment_units ?? 0);
      const freshUnknownReason = postAwaitRow.unknown_reason ? String(postAwaitRow.unknown_reason) : null;
      const freshReservationId = postAwaitRow.reservation_id ? String(postAwaitRow.reservation_id) : null;
      const freshInvocationId = postAwaitRow.invocation_id ? String(postAwaitRow.invocation_id) : null;
      let freshParsedUsage: WorkerBudgetOutboxInput['usage'] = null;
      if (postAwaitRow.usage_json !== null && postAwaitRow.usage_json !== undefined && String(postAwaitRow.usage_json).trim() !== '') {
        const parsedFreshU = parseJsonObjectStrict(String(postAwaitRow.usage_json));
        let freshValid = parsedFreshU.ok;
        if (parsedFreshU.ok) {
          const u = parsedFreshU.value;
          const isOptSafeInt = (v: unknown) =>
            v === undefined || v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0);
          const isOptFiniteNum = (v: unknown) =>
            v === undefined || v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
          if (
            !isOptSafeInt(u.inputTokens) ||
            !isOptSafeInt(u.outputTokens) ||
            !isOptSafeInt(u.cachedTokens) ||
            !isOptSafeInt(u.cacheWriteTokens) ||
            !isOptFiniteNum(u.costUsd)
          ) {
            freshValid = false;
          }
        }
        if (!parsedFreshU.ok || !freshValid) {
          const nowErrIso = new Date().toISOString();
          hubDb
            .prepare(
              `update hub_worker_budget_outbox
               set accounting_exception_reason = 'INVALID_OUTBOX_USAGE_JSON',
                   last_error = 'Corrupt or mistyped usage_json in post-await outbox row',
                   updated_at = ?
               where idempotency_key = ?
                 and accounting_exception_reason is null
                 and not exists (
                   select 1 from hub_worker_outbox_quarantined_keys q
                   where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
                 )`,
            )
            .run(nowErrIso, idempotencyKey);
          failedCount += 1;
          continue;
        }
        freshParsedUsage = parsedFreshU.value as WorkerBudgetOutboxInput['usage'];
      }

      // Verify Project workspace_db_id matches Hub Job owner_workspace_db_id!
      // Reject contradictory dual workspace columns, reject missing ownership on non-legacy v6 jobs,
      // and NEVER permanently pollute legitimate foreign-workspace rows! (A4-MF-04)
      const hubJobRow = hubDb
        .prepare('select owner_workspace_db_id, workspace_db_id, legacy_migrated, payload_json from hub_worker_jobs where id = ?')
        .get(jobId) as
        | {
            owner_workspace_db_id: string | null;
            workspace_db_id: string | null;
            legacy_migrated: number | null;
            payload_json: string | null;
          }
        | undefined;
      // Use canonical `isJobBoundToWorkspace` so single-null v6 columns & contradictory dual columns are ALWAYS rejected! (A5-MF-04)
      if (hubJobRow) {
        const isLegacyMigratedJob = Number(hubJobRow.legacy_migrated ?? 0) === 1;
        const missingOwn = !hubJobRow.owner_workspace_db_id;
        const missingWs = !isLegacyMigratedJob && !hubJobRow.workspace_db_id;
        const contradictoryWs =
          Boolean(hubJobRow.owner_workspace_db_id && hubJobRow.workspace_db_id) &&
          hubJobRow.owner_workspace_db_id !== hubJobRow.workspace_db_id;
        if (contradictoryWs || missingOwn || missingWs) {
          const nowErrIso = new Date().toISOString();
          if (isLegacyMigratedJob && !contradictoryWs) {
            hubDb
              .prepare(
                `update hub_worker_budget_outbox
                 set last_error = 'LEGACY_WORKSPACE_UNCLAIMED', updated_at = ?
                 where idempotency_key = ?`,
              )
              .run(nowErrIso, idempotencyKey);
          } else {
            hubDb
              .prepare(
                `update hub_worker_budget_outbox
                 set accounting_exception_reason = ?,
                     last_error = ?,
                     updated_at = ?
                 where idempotency_key = ?
                   and accounting_exception_reason is null
                   and not exists (
                     select 1 from hub_worker_outbox_quarantined_keys q
                     where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
                   )`,
              )
              .run(
                contradictoryWs ? 'WORKSPACE_OWNERSHIP_CONFLICT' : 'WORKSPACE_OWNERSHIP_MISSING',
                `Invalid workspace ownership: owner=${hubJobRow.owner_workspace_db_id ?? 'null'}, ws=${hubJobRow.workspace_db_id ?? 'null'}`,
                nowErrIso,
                idempotencyKey,
              );
          }
          failedCount += 1;
          continue;
        }
        let actualWsId: string | null = null;
        try {
          actualWsId = getProjectWorkspaceDbId(projDb);
        } catch {
          actualWsId = null;
        }
        if (
          !actualWsId ||
          !isJobBoundToWorkspace(
            {
              ownerWorkspaceDbId: hubJobRow.owner_workspace_db_id,
              workspaceDbId: hubJobRow.workspace_db_id,
              legacyMigrated: isLegacyMigratedJob,
            },
            actualWsId,
          )
        ) {
          const nowErrIso = new Date().toISOString();
          hubDb
            .prepare(
              `update hub_worker_budget_outbox
               set last_error = ?,
                   updated_at = ?
               where idempotency_key = ?
                 and accounting_exception_reason is null
                 and not exists (
                   select 1 from hub_worker_outbox_quarantined_keys q
                   where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
                 )`,
            )
            .run(
              `FOREIGN_WORKSPACE_DEFERRED: expected ${hubJobRow.owner_workspace_db_id}, got ${actualWsId ?? 'null'}`,
              nowErrIso,
              idempotencyKey,
            );
          failedCount += 1;
          continue;
        }
      }

      // Helper for single-layer claimed notification delivery without double-claiming or duplicate retries!
      const deliverRunNotificationSingleLayer = async (
        expectLegacyFallback: boolean,
      ): Promise<'delivered' | 'claimed_by_other'> => {
        if (!handle?.onTripped) return 'claimed_by_other';
        const deliv = await deliverPendingBudgetNotifications(projDb, {
          runId,
          onDeliver: async (notif, helpers) => {
            await handle!.onTripped!(notif.runId, {
              notif,
              recordSessionEventSeq: helpers.recordSessionEventSeq,
            });
          },
        });
        if (deliv.failed > 0) {
          throw new Error('BUDGET_NOTIFICATION_DELIVERY_FAILED');
        }
        if (deliv.delivered > 0) {
          return 'delivered';
        }
        if (deliv.claimed > 0 && deliv.delivered === 0) {
          throw new Error('BUDGET_NOTIFICATION_LEASE_LOST');
        }
        // `claimed === 0`: distinguish (a) currently claimed by a concurrent flush (`stillPending`),
        // (b) already delivered by another flush (`alreadyDelivered`), and (c) legacy DB with 0 rows!
        const hasNotifTable = Boolean(
          projDb
            .prepare("select 1 from sqlite_master where type = 'table' and name = 'run_budget_notifications'")
            .get(),
        );
        if (hasNotifTable) {
          const stillPending = Boolean(
            projDb
              .prepare('select 1 from run_budget_notifications where run_id = ? and delivered_at is null limit 1')
              .get(runId),
          );
          if (stillPending) {
            return 'claimed_by_other';
          }
          const alreadyDelivered = Boolean(
            projDb
              .prepare('select 1 from run_budget_notifications where run_id = ? and delivered_at is not null limit 1')
              .get(runId),
          );
          if (alreadyDelivered) {
            return 'delivered';
          }
        }
        if (expectLegacyFallback) {
          await handle.onTripped(runId);
        }
        return 'delivered';
      };

      // Notification-only retry path: ledger is ALREADY settled, retry ONLY the tripped notification!
      // Verify exact frozen notification_id matches run_id & causal source (reject unrelated limit_update / foreign run!).
      if (freshAlreadySettled && freshNotifPending) {
        if (!handle.onTripped) {
          continue;
        }
        const frozenNotifId = postAwaitRow.notification_id;
        if (frozenNotifId) {
          const exactNotif = projDb
            .prepare('select id, run_id, source_kind, source_id, delivered_at from run_budget_notifications where id = ?')
            .get(frozenNotifId) as
            | {
                id: string;
                run_id: string;
                source_kind: string | null;
                source_id: string | null;
                delivered_at: string | null;
              }
            | undefined;
          // Positively require BIDIRECTIONAL causal match: settlement_event + source_id + source event trip_notification_id! (A5-MF-17)
          const srcEvNotif = projDb
            .prepare('select trip_notification_id from run_budget_events where idempotency_key = ?')
            .get(idempotencyKey) as { trip_notification_id: string | null } | undefined;
          const causalityMismatch =
            !exactNotif ||
            exactNotif.run_id !== runId ||
            exactNotif.source_kind !== 'settlement_event' ||
            exactNotif.source_id !== idempotencyKey ||
            (srcEvNotif !== undefined && srcEvNotif.trip_notification_id !== frozenNotifId);
          if (causalityMismatch) {
            const nowErrIso = new Date().toISOString();
            hubDb
              .prepare(
                `update hub_worker_budget_outbox
                 set notification_exception_reason = ?,
                     last_error = ?,
                     updated_at = ?
                 where idempotency_key = ?
                   and not exists (
                     select 1 from hub_worker_outbox_quarantined_keys q
                     where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
                   )`,
              )
              .run(
                exactNotif ? 'NOTIFICATION_CAUSALITY_MISMATCH' : 'PROJECT_NOTIFICATION_ROW_MISSING',
                exactNotif
                  ? `Frozen notification '${frozenNotifId}' belongs to run=${exactNotif.run_id}, source=${exactNotif.source_kind}/${exactNotif.source_id}`
                  : 'Frozen notification_id missing in Project DB',
                nowErrIso,
                idempotencyKey,
              );
            failedCount += 1;
            continue;
          }
          if (exactNotif.delivered_at) {
            hubDb
              .prepare(
                `update hub_worker_budget_outbox
                 set notification_pending = 0, last_error = null, updated_at = ?
                 where idempotency_key = ?
                   and not exists (
                     select 1 from hub_worker_outbox_quarantined_keys q
                     where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
                   )`,
              )
              .run(new Date().toISOString(), idempotencyKey);
            continue;
          }
        }
        const notifState = await deliverRunNotificationSingleLayer(!frozenNotifId);
        if (notifState === 'delivered') {
          if (frozenNotifId) {
            const verifyDeliv = projDb
              .prepare('select delivered_at from run_budget_notifications where id = ? and run_id = ?')
              .get(frozenNotifId, runId) as { delivered_at: string | null } | undefined;
            if (!verifyDeliv?.delivered_at) {
              continue;
            }
          }
          const nowIso = new Date().toISOString();
          hubDb
            .prepare(
              `update hub_worker_budget_outbox
               set notification_pending = 0, last_error = null, updated_at = ?
               where idempotency_key = ?
                 and not exists (
                   select 1 from hub_worker_outbox_quarantined_keys q
                   where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
                 )`,
            )
            .run(nowIso, idempotencyKey);
        }
        continue;
      }

      // Mutual exclusion guard: execution (`worker_job`) and release (`worker_release`) for the same (job, attempt)
      // MUST NEVER both consume the reservation; quarantine both on conflict! (A5-MF-03)
      if (
        (source === 'worker_job' || source === 'release_reservation') &&
        (freshInvocationId === 'inv1' || freshInvocationId === null)
      ) {
        const execKeyPair = `worker_job:${jobId}:${attempt}:inv1`;
        const relKeyPair = `worker_release:${jobId}:${attempt}:inv1`;
        const oppositeKey = source === 'worker_job' ? relKeyPair : execKeyPair;
        const hasOpposite = Boolean(
          hubDb
            .prepare('select 1 from hub_worker_budget_outbox where idempotency_key = ?')
            .get(oppositeKey),
        );
        if (hasOpposite) {
          const qNow = new Date().toISOString();
          hubDb
            .transaction(() => {
              hubDb
                .prepare(
                  `insert or ignore into hub_worker_outbox_quarantined_keys (idempotency_key, conflict_key, detected_at)
                   values (?, ?, ?)`,
                )
                .run(execKeyPair, `exec_release_conflict:${jobId}:${attempt}`, qNow);
              hubDb
                .prepare(
                  `insert or ignore into hub_worker_outbox_quarantined_keys (idempotency_key, conflict_key, detected_at)
                   values (?, ?, ?)`,
                )
                .run(relKeyPair, `exec_release_conflict:${jobId}:${attempt}`, qNow);
            })
            .immediate();
          failedCount += 1;
          continue;
        }
      }

      // Dedicated durable reservation-release entry for undispatched poll failures / lease expiries / revocations:
      // strictly verify full 5-tuple identity & durable release proof inside project DB IMMEDIATE transaction!
      if (source === 'release_reservation') {
        // Strict absent-reservation proof: reassign release REQUIRES intent.status === 'aborted' AND reservation_state === 1!
        let allowAbsentVerified = false;
        if (freshUnknownReason === 'MAYBE_UNPERSISTED') {
          if (freshInvocationId === 'reassign') {
            const intentRow = freshReservationId
              ? (hubDb
                  .prepare(
                    `select status, reservation_state from hub_worker_reassign_intents
                     where reservation_id = ? and job_id = ? and next_attempt = ?`,
                  )
                  .get(freshReservationId, jobId, attempt) as
                  | { status: string; reservation_state: number }
                  | undefined)
              : undefined;
            allowAbsentVerified = Boolean(
              intentRow &&
                intentRow.status === 'aborted' &&
                Number(intentRow.reservation_state) === 1,
            );
          } else {
            const attForRel = readWorkerJobAttempt(hubDb, jobId, attempt);
            allowAbsentVerified = Boolean(
              attForRel &&
                attForRel.executed === 0 &&
                Number(attForRel.reservation_state ?? 0) === 1,
            );
          }
        }
        releaseWorkerBudgetReservationChecked(projDb, {
          idempotencyKey,
          runId,
          reservationId: freshReservationId ?? '',
          workerJobId: jobId,
          workerAttempt: attempt,
          invocationId: freshInvocationId ?? '',
          allowAbsentIfNeverConfirmed: allowAbsentVerified,
        });
        const nowIso = new Date().toISOString();
        hubDb
          .prepare(
            `update hub_worker_budget_outbox set settled_at = ?, notification_pending = 0, last_error = null, updated_at = ?
             where idempotency_key = ?
               and not exists (
                 select 1 from hub_worker_outbox_quarantined_keys q
                 where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
               )`,
          )
          .run(nowIso, nowIso, idempotencyKey);
        settledCount += 1;
        options.onSettled?.(projectId, runId);
        continue;
      }

      if (source === 'worker_usage_adjustment') {
        // Base permanent exception or quarantine MUST block ALL adjustment rows for the same (job, attempt)!
        const baseKey = `worker_job:${jobId}:${attempt}:inv1`;
        const baseBlocked = hubDb
          .prepare(
            `select accounting_exception_reason from hub_worker_budget_outbox
             where idempotency_key = ? and accounting_exception_reason is not null`,
          )
          .get(baseKey) as { accounting_exception_reason: string } | undefined;
        const baseQuarantined = hubDb
          .prepare('select 1 from hub_worker_outbox_quarantined_keys where idempotency_key = ?')
          .get(baseKey);
        if (baseBlocked || baseQuarantined) {
          const nowErrIso = new Date().toISOString();
          hubDb
            .prepare(
              `update hub_worker_budget_outbox
               set accounting_exception_reason = 'BASE_ACCOUNTING_EXCEPTION_BLOCKED',
                   last_error = ?,
                   updated_at = ?
               where idempotency_key = ?
                 and accounting_exception_reason is null
                 and not exists (
                   select 1 from hub_worker_outbox_quarantined_keys q
                   where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
                 )`,
            )
            .run(
              `Blocked by base outbox exception: ${baseBlocked?.accounting_exception_reason ?? 'QUARANTINED'}`,
              nowErrIso,
              idempotencyKey,
            );
          failedCount += 1;
          continue;
        }
        // Independently verify adjustment payload against frozen attempt dimensions BEFORE writing to Project DB! (A5-MF-01)
        const adjAttFreeze = readWorkerJobAttempt(hubDb, jobId, attempt);
        if (adjAttFreeze) {
          const isCostAdj = idempotencyKey.endsWith(':cost');
          const isTokAdj = idempotencyKey.endsWith(':tokens');
          let adjPayloadConflict = false;
          if (isCostAdj && adjAttFreeze.stop_acked_cost_json) {
            const pc = parseJsonObjectStrict(adjAttFreeze.stop_acked_cost_json);
            if (
              !pc.ok ||
              typeof pc.value.costUsd !== 'number' ||
              typeof freshParsedUsage?.costUsd !== 'number' ||
              Math.abs(pc.value.costUsd - freshParsedUsage.costUsd) > 1e-9
            ) {
              adjPayloadConflict = true;
            }
          }
          if (isTokAdj && adjAttFreeze.stop_acked_tokens_json) {
            const pt = parseJsonObjectStrict(adjAttFreeze.stop_acked_tokens_json);
            if (
              !pt.ok ||
              Number(pt.value.inputTokens) !== Number(freshParsedUsage?.inputTokens) ||
              Number(pt.value.outputTokens) !== Number(freshParsedUsage?.outputTokens)
            ) {
              adjPayloadConflict = true;
            }
          }
          if (adjPayloadConflict) {
            const qNow = new Date().toISOString();
            hubDb
              .prepare(
                `insert or ignore into hub_worker_outbox_quarantined_keys (idempotency_key, conflict_key, detected_at)
                 values (?, ?, ?)`,
              )
              .run(idempotencyKey, `flush_adj_mismatch:${jobId}:${attempt}`, qNow);
            failedCount += 1;
            continue;
          }
        }
        const res = settleRunBudgetEvent(projDb, {
          runId,
          idempotencyKey,
          source: 'worker_usage_adjustment',
          workerJobId: jobId,
          workerAttempt: attempt,
          invocationId: freshInvocationId ?? 'inv1',
          attemptUnits: 0,
          reassignmentUnits: 0,
          usage: freshParsedUsage,
        });
        if (res.runFound === false) {
          throw new Error(`RUN_NOT_FOUND: 运行 '${runId}' 不存在于项目库中。`);
        }
        const nowIso = new Date().toISOString();
        const notifId =
          res.tripNotification?.kind === 'present' ? res.tripNotification.notification.id : null;
        const notifPendingNext =
          res.tripNotification?.kind === 'present' && res.tripNotification.deliveredAt === null
            ? 1
            : 0;
        hubDb
          .prepare(
            `update hub_worker_budget_outbox
             set settled_at = ?,
                 notification_id = coalesce(notification_id, ?),
                 notification_pending = ?,
                 last_error = null,
                 updated_at = ?
             where idempotency_key = ?
               and accounting_exception_reason is null
               and not exists (
                 select 1 from hub_worker_outbox_quarantined_keys q
                 where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
               )`,
          )
          .run(nowIso, notifId, notifPendingNext, nowIso, idempotencyKey);
        settledCount += 1;
        options.onSettled?.(projectId, runId);
        continue;
      }

      let effectiveUsage = freshParsedUsage;
      let effectiveUnknownReason = resolveAndFreezeInterruptReason(
        hubDb,
        projDb,
        idempotencyKey,
        runId,
        freshUnknownReason,
      );
      if (source === 'worker_job' && effectiveUsage !== null) {
        const jobRec = getWorkerJob(hubDb, jobId);
        if (
          jobRec &&
          jobRec.runId === runId &&
          jobRec.projectId === projectId &&
          (!checkCompletionUsagePricingMismatch(jobRec, effectiveUsage).ok ||
            hasInvalidPricingIdentity(effectiveUsage))
        ) {
          const repairIso = new Date().toISOString();
          hubDb
            .prepare(
              `update hub_worker_budget_outbox
               set usage_json = null,
                   unknown_reason = 'INVALID_REPORTED_PRICING_IDENTITY',
                   updated_at = ?
               where idempotency_key = ? and settled_at is null`,
            )
            .run(repairIso, idempotencyKey);
          effectiveUsage = null;
          effectiveUnknownReason = 'INVALID_REPORTED_PRICING_IDENTITY';
        }
      }
      const res = settleRunBudgetEvent(projDb, {
        idempotencyKey,
        runId,
        source,
        ...(freshReservationId ? { reservationId: freshReservationId } : {}),
        workerJobId: jobId,
        workerAttempt: attempt,
        invocationId: freshInvocationId,
        attemptUnits: freshAttemptUnits,
        reassignmentUnits: freshReassignmentUnits,
        usage: effectiveUsage,
        unknownConsumptionReason: effectiveUnknownReason,
      });
      if (res.runFound === false) {
        throw new Error(`RUN_NOT_FOUND: 项目库中不存在运行 '${runId}'，拒绝标记出箱已结算。`);
      }
      const resNotifId =
        res.tripNotification?.kind === 'present' ? res.tripNotification.notification.id : null;
      const hasPendingProjNotif = Boolean(
        projDb
          .prepare(
            `select 1 from run_budget_notifications
             where run_id = ? and delivered_at is null limit 1`,
          )
          .get(runId),
      );
      const needsNotif = res.tripped || hasPendingProjNotif;
      const nowIso = new Date().toISOString();

      // Atomic SINGLE Hub transaction: mark base settled_at AND consume any `pending_base` stop-ack adjustments together!
      const settledBaseEv =
        source === 'worker_job'
          ? (projDb
              .prepare('select tokens, cost_usd, tokens_known, cost_known, reserved_driver from run_budget_events where idempotency_key = ?')
              .get(idempotencyKey) as
              | {
                  tokens: number;
                  cost_usd: number;
                  tokens_known: number;
                  cost_known: number;
                  reserved_driver: string | null;
                }
              | undefined)
          : undefined;
      hubDb
        .transaction(() => {
          const baseUpd = hubDb
            .prepare(
              `update hub_worker_budget_outbox
               set settled_at = ?,
                   notification_id = coalesce(notification_id, ?),
                   notification_pending = ?,
                   last_error = null,
                   updated_at = ?
               where idempotency_key = ?
                 and accounting_exception_reason is null
                 and not exists (
                   select 1 from hub_worker_outbox_quarantined_keys q
                   where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
                 )`,
            )
            .run(nowIso, resNotifId, needsNotif ? 1 : 0, nowIso, idempotencyKey);
          if (baseUpd.changes !== 1) return;

          if (source === 'worker_job' && settledBaseEv) {
            promotePendingBaseAdjustmentsInTx(hubDb, {
              projectId,
              runId,
              jobId,
              attempt,
              settledBaseEv,
              nowIso,
            });
          }
        })
        .immediate();
      settledCount += 1;
      options.onSettled?.(projectId, runId);

      if (needsNotif && handle.onTripped) {
        const notifState = await deliverRunNotificationSingleLayer(res.tripped);
        if (notifState === 'delivered') {
          hubDb
            .prepare(
              `update hub_worker_budget_outbox
               set notification_pending = 0, last_error = null, updated_at = ?
               where idempotency_key = ?
                 and not exists (
                   select 1 from hub_worker_outbox_quarantined_keys q
                   where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
                 )`,
            )
            .run(new Date().toISOString(), idempotencyKey);
        }
      }
    } catch (err) {
      failedCount += 1;
      const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      const isPermanentOverflow =
        (err instanceof TekonDomainError && err.code === 'BUDGET_USAGE_OVERFLOW') ||
        errMsg.includes('BUDGET_USAGE_OVERFLOW');
      if (isPermanentOverflow) {
        // Record permanent accounting exception instead of infinite retry loop! (MF-02)
        hubDb
          .prepare(
            `update hub_worker_budget_outbox
             set accounting_exception_reason = 'BUDGET_USAGE_OVERFLOW',
                 last_error = ?,
                 updated_at = ?
             where idempotency_key = ?
               and accounting_exception_reason is null
               and not exists (
                 select 1 from hub_worker_outbox_quarantined_keys q
                 where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
               )`,
          )
          .run(errMsg, new Date().toISOString(), idempotencyKey);
      } else {
        hubDb
          .prepare(
            `update hub_worker_budget_outbox set last_error = ?, updated_at = ?
             where idempotency_key = ?
               and accounting_exception_reason is null
               and not exists (
                 select 1 from hub_worker_outbox_quarantined_keys q
                 where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
               )`,
          )
          .run(errMsg, new Date().toISOString(), idempotencyKey);
      }
    } finally {
      handle?.close?.();
    }
  }
  // Sweep already-settled base `worker_job` attempts still having `pending_base` stop-ack adjustments,
  // scoped by options.projectId/runId with rotating cursor pagination so stuck rows never starve subsequent ones! (MF-01)
  const opConds: string[] = [
    'o.settled_at is not null',
    'o.accounting_exception_reason is null',
    "(a.stop_acked_tokens_state = 'pending_base' or a.stop_acked_cost_state = 'pending_base')",
  ];
  const opParams: unknown[] = [];
  if (options.projectId) {
    opConds.push('j.project_id = ?');
    opParams.push(options.projectId);
  }
  if (options.runId) {
    opConds.push('j.run_id = ?');
    opParams.push(options.runId);
  }
  const cursorScopeKey = `${options.projectId ?? '*'}::${options.runId ?? '*'}`;
  const curCursor = orphanPendingBaseCursorByScope.get(cursorScopeKey);
  const cursorCond = curCursor ? ' and (a.job_id > ? or (a.job_id = ? and a.attempt > ?))' : '';
  const cursorParam = curCursor ? [curCursor.jobId, curCursor.jobId, curCursor.attempt] : [];
  let orphanPendingBaseAttempts = hubDb
    .prepare(
      `select a.job_id, a.attempt, j.project_id, j.run_id
       from hub_worker_job_attempts a
       join hub_worker_jobs j on j.id = a.job_id
       join hub_worker_budget_outbox o
         on o.idempotency_key = ('worker_job:' || a.job_id || ':' || a.attempt || ':inv1')
       where ${opConds.join(' and ')}${cursorCond}
       order by a.job_id asc, a.attempt asc
       limit ?`,
    )
    .all(...opParams, ...cursorParam, limit) as Array<{
    job_id: string;
    attempt: number;
    project_id: string;
    run_id: string;
  }>;
  if (orphanPendingBaseAttempts.length === 0 && curCursor) {
    orphanPendingBaseCursorByScope.delete(cursorScopeKey);
    orphanPendingBaseAttempts = hubDb
      .prepare(
        `select a.job_id, a.attempt, j.project_id, j.run_id
         from hub_worker_job_attempts a
         join hub_worker_jobs j on j.id = a.job_id
         join hub_worker_budget_outbox o
           on o.idempotency_key = ('worker_job:' || a.job_id || ':' || a.attempt || ':inv1')
         where ${opConds.join(' and ')}
         order by a.job_id asc, a.attempt asc
         limit ?`,
      )
      .all(...opParams, limit) as Array<{
      job_id: string;
      attempt: number;
      project_id: string;
      run_id: string;
    }>;
  }
  if (orphanPendingBaseAttempts.length >= limit) {
    const lastOp = orphanPendingBaseAttempts[orphanPendingBaseAttempts.length - 1]!;
    orphanPendingBaseCursorByScope.set(cursorScopeKey, {
      jobId: lastOp.job_id,
      attempt: Number(lastOp.attempt),
    });
  } else {
    orphanPendingBaseCursorByScope.delete(cursorScopeKey);
  }
  for (const op of orphanPendingBaseAttempts) {
    let opHandle: { db: TekonDatabase; close?: () => void } | null = null;
    try {
      const opJob = getWorkerJob(hubDb, op.job_id);
      if (!opJob) continue;
      opHandle = options.resolveProjectDb ? await options.resolveProjectDb(op.project_id) : null;
      if (!opHandle) continue;
      const liveWsId = getProjectWorkspaceDbId(opHandle.db);
      if (!isJobBoundToWorkspace(opJob, liveWsId)) continue;
      const baseKey = `worker_job:${op.job_id}:${op.attempt}:inv1`;
      const baseEv = opHandle.db
        .prepare('select tokens, cost_usd, tokens_known, cost_known, reserved_driver from run_budget_events where idempotency_key = ?')
        .get(baseKey) as
        | {
            tokens: number;
            cost_usd: number;
            tokens_known: number;
            cost_known: number;
            reserved_driver: string | null;
          }
        | undefined;
      if (!baseEv) continue;
      const nowIso = new Date().toISOString();
      hubDb
        .transaction(() => {
          promotePendingBaseAdjustmentsInTx(hubDb, {
            projectId: op.project_id,
            runId: op.run_id,
            jobId: op.job_id,
            attempt: Number(op.attempt),
            settledBaseEv: baseEv,
            nowIso,
          });
        })
        .immediate();
      settledCount += 1;
      options.onSettled?.(op.project_id, op.run_id);
    } catch {
      // retry next flush
    } finally {
      opHandle?.close?.();
    }
  }
  return { processed: rows.length + orphanPendingBaseAttempts.length, settled: settledCount, failed: failedCount };
}

export function settleInterruptedWorkerJobsBudget(
  hubDb: TekonDatabase,
  jobIds: string[],
): void {
  const nowIso = new Date().toISOString();
  for (const jobId of jobIds) {
    const j = getWorkerJob(hubDb, jobId);
    if (!j) continue;
    if (j.payload.standaloneManual === true) continue;
    if (!j.assignedWorkerId && !j.leaseId) continue;
    // Classify strictly from frozen attempt execution fact (never bill unstarted leased jobs as executed!)
    const att = readWorkerJobAttempt(hubDb, j.id, j.attempt);
    const wasExecuted = att ? att.executed === 1 : j.status === 'running';
    if (wasExecuted) {
      enqueueWorkerBudgetSettlementInTx(hubDb, {
        idempotencyKey: `worker_job:${j.id}:${j.attempt}:inv1`,
        projectId: j.projectId,
        runId: j.runId,
        jobId: j.id,
        attempt: j.attempt,
        invocationId: 'inv1',
        reservationId: `wres:${j.id}:a${j.attempt}:inv1`,
        source: 'worker_job',
        attemptUnits: 1,
        usage: null,
        unknownReason: '__INTERRUPT__',
        nowIso,
      });
    } else if (j.budgetReservationAttempted || (att && Number(att.reservation_state ?? 0) >= 1)) {
      const resState = att ? Number(att.reservation_state ?? 0) : j.budgetReservationState;
      enqueueWorkerBudgetSettlementInTx(hubDb, {
        idempotencyKey: `worker_release:${j.id}:${j.attempt}:inv1`,
        projectId: j.projectId,
        runId: j.runId,
        jobId: j.id,
        attempt: j.attempt,
        invocationId: 'inv1',
        reservationId: `wres:${j.id}:a${j.attempt}:inv1`,
        source: 'release_reservation',
        attemptUnits: 0,
        usage: null,
        unknownReason: resState === 1 ? 'MAYBE_UNPERSISTED' : null,
        nowIso,
      });
    }
  }
  // Best-effort synchronous local flush for CLI / direct core callers (respecting workspace_db_id!)
  for (const jobId of jobIds) {
    const j = getWorkerJob(hubDb, jobId);
    if (!j || j.payload.standaloneManual === true) continue;
    const att = readWorkerJobAttempt(hubDb, j.id, j.attempt);
    const wasExecuted = att ? att.executed === 1 : j.status === 'running';
    const key = wasExecuted
      ? `worker_job:${j.id}:${j.attempt}:inv1`
      : `worker_release:${j.id}:${j.attempt}:inv1`;
    const pending = hubDb
      .prepare('select unknown_reason, source from hub_worker_budget_outbox where idempotency_key = ? and settled_at is null and accounting_exception_reason is null')
      .get(key) as { unknown_reason: string | null; source: string } | undefined;
    if (!pending) continue;
    const expectedWsId = j.ownerWorkspaceDbId ?? j.workspaceDbId ?? null;
    if (!expectedWsId) continue;
    try {
      const verified = assertRegisteredProjectRepoIdentity(hubDb, j.projectId, {
        requireInitializedDb: true,
      });
      const projDb = openTekonDatabase({ filename: verified.dbPath });
      try {
        const actualWsId = getProjectWorkspaceDbId(projDb);
        if (actualWsId !== expectedWsId) continue;
        const reservationId = `wres:${j.id}:a${j.attempt}:inv1`;
        if (pending.source === 'release_reservation') {
          releaseWorkerBudgetReservationChecked(projDb, {
            idempotencyKey: key,
            runId: j.runId,
            reservationId,
            workerJobId: j.id,
            workerAttempt: j.attempt,
            invocationId: 'inv1',
            allowAbsentIfNeverConfirmed:
              pending.unknown_reason === 'MAYBE_UNPERSISTED' &&
              Boolean(att && att.executed === 0 && Number(att.reservation_state ?? 0) === 1),
          });
          hubDb
            .prepare(
              `update hub_worker_budget_outbox
               set settled_at = ?, notification_pending = 0, last_error = null, updated_at = ?
               where idempotency_key = ?`,
            )
            .run(nowIso, nowIso, key);
          continue;
        }
        const effectiveUnknownReason = resolveAndFreezeInterruptReason(
          hubDb,
          projDb,
          key,
          j.runId,
          pending.unknown_reason ?? '__INTERRUPT__',
        );
        const res = settleRunBudgetEvent(projDb, {
          idempotencyKey: key,
          runId: j.runId,
          source: 'worker_job',
          reservationId,
          workerJobId: j.id,
          workerAttempt: j.attempt,
          invocationId: 'inv1',
          attemptUnits: 1,
          usage: null,
          unknownConsumptionReason: effectiveUnknownReason,
        });
        if (res.runFound === false) {
          throw new Error(`RUN_NOT_FOUND: 项目库中不存在运行 '${j.runId}'。`);
        }
        const hasPendingProjNotif = Boolean(
          projDb
            .prepare('select 1 from run_budget_notifications where run_id = ? and delivered_at is null limit 1')
            .get(j.runId),
        );
        const settledBaseEvSync = projDb
          .prepare('select tokens, cost_usd, tokens_known, cost_known, reserved_driver from run_budget_events where idempotency_key = ?')
          .get(key) as
          | {
              tokens: number;
              cost_usd: number;
              tokens_known: number;
              cost_known: number;
              reserved_driver: string | null;
            }
          | undefined;
        // Atomically mark base settled AND promote any `pending_base` stop-ack adjustments in ONE Hub tx! (MF-01)
        hubDb
          .transaction(() => {
            const baseUpd = hubDb
              .prepare(
                `update hub_worker_budget_outbox
                 set settled_at = ?, notification_pending = ?, last_error = null, updated_at = ?
                 where idempotency_key = ?
                   and accounting_exception_reason is null
                   and not exists (
                     select 1 from hub_worker_outbox_quarantined_keys q
                     where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
                   )`,
              )
              .run(nowIso, res.tripped || hasPendingProjNotif ? 1 : 0, nowIso, key);
            if (baseUpd.changes === 1 && settledBaseEvSync) {
              promotePendingBaseAdjustmentsInTx(hubDb, {
                projectId: j.projectId,
                runId: j.runId,
                jobId: j.id,
                attempt: j.attempt,
                settledBaseEv: settledBaseEvSync,
                nowIso,
              });
            }
          })
          .immediate();
      } finally {
        projDb.close();
      }
    } catch (err) {
      hubDb
        .prepare('update hub_worker_budget_outbox set last_error = ?, updated_at = ? where idempotency_key = ?')
        .run((err instanceof Error ? err.message : String(err)).slice(0, 500), nowIso, key);
    }
  }
}

const SAFE_DRIVER_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/u;
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9._:/-]{1,128}$/u;
const SAFE_REF_NAME_RE = /^[A-Za-z0-9._/-]{1,200}$/u;
const SAFE_SHA256_RE = /^[0-9a-f]{64}$/iu;
const SENSITIVE_KEY_RE =
  /token|secret|password|passwd|api[_-]?key|authorization|credential|private[_-]?key|cookie/iu;

/**
 * Checks BOTH blocking secret rules AND redaction-only rules (`redactSecrets(s).content === s`)
 * so redaction-only synthetic tokens (e.g. `wrk_...`) NEVER leak into identity/descriptor fields!
 */
function isSecretFreeExact(s: string): boolean {
  return scanTextForSecrets(s, 'identity').length === 0 && redactSecrets(s).content === s;
}

export function sanitizePricingIdentityField(
  raw: unknown,
  kind: 'driver' | 'model',
): { status: 'missing' } | { status: 'valid'; value: string } | { status: 'invalid'; sentinel: '__INVALID_IDENTITY__' } {
  if (raw === undefined) {
    return { status: 'missing' };
  }
  const re = kind === 'driver' ? SAFE_DRIVER_ID_RE : SAFE_MODEL_ID_RE;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (
      trimmed.length > 0 &&
      !trimmed.startsWith('__INVALID_') &&
      re.test(trimmed) &&
      isSecretFreeExact(trimmed)
    ) {
      return { status: 'valid', value: trimmed };
    }
  }
  return { status: 'invalid', sentinel: '__INVALID_IDENTITY__' };
}

/**
 * Canonical pricing identity resolution covering BOTH explicit usage AND default job payload fields (R4-04, R4-18).
 * Any explicitly supplied non-string (including explicit `null`), whitespace, malformed, reserved sentinel,
 * or secret-bearing value becomes `'__INVALID_IDENTITY__'` and NEVER silently falls back to trusted
 * `mock`/`mock-default` or leaks raw secret text!
 */
export function resolveEffectivePricingIdentity(input: {
  usageDriver?: unknown;
  usageModel?: unknown;
  jobDriver?: unknown;
  jobPayloadModel?: unknown;
}): { driver: string | null; model: string | null; invalid: boolean } {
  const ud = sanitizePricingIdentityField(input.usageDriver, 'driver');
  // `hub_worker_jobs.driver` is a nullable SQLite column (omitted driver stored as SQL NULL);
  // explicit JSON `payload.driver: null` is caught at enqueue before reaching the DB column.
  const normalizedJobDriver = input.jobDriver === null ? undefined : input.jobDriver;
  const jd = sanitizePricingIdentityField(normalizedJobDriver, 'driver');
  let driver: string | null;
  let invalid = false;
  if (ud.status === 'invalid') {
    driver = ud.sentinel;
    invalid = true;
  } else if (ud.status === 'valid') {
    driver = ud.value;
  } else if (jd.status === 'invalid') {
    driver = jd.sentinel;
    invalid = true;
  } else if (jd.status === 'valid') {
    driver = jd.value;
  } else {
    driver = null;
  }

  const um = sanitizePricingIdentityField(input.usageModel, 'model');
  const jm = sanitizePricingIdentityField(input.jobPayloadModel, 'model');
  let model: string | null;
  if (um.status === 'invalid') {
    model = um.sentinel;
    invalid = true;
  } else if (um.status === 'valid') {
    model = um.value;
  } else if (jm.status === 'invalid') {
    model = jm.sentinel;
    invalid = true;
  } else if (jm.status === 'valid') {
    model = jm.value;
  } else if (driver === 'mock') {
    model = 'mock-default';
  } else {
    model = null;
  }
  return { driver, model, invalid };
}

function redactJsonValueDeep(val: unknown): unknown {
  if (typeof val === 'string') {
    return redactSecrets(val).content;
  }
  if (Array.isArray(val)) {
    return val.map((item) => redactJsonValueDeep(item));
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactJsonValueDeep(v);
      }
    }
    return out;
  }
  return val;
}

function sanitizeArtifactDescriptorStrict(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const d = raw as Record<string, unknown>;
  const kind =
    d.kind === 'git_bundle' || d.kind === 'evidence' || d.kind === 'output_doc' || d.kind === 'inline'
      ? d.kind
      : null;
  const sha256 = typeof d.sha256 === 'string' && SAFE_SHA256_RE.test(d.sha256) ? d.sha256.toLowerCase() : null;
  const sizeBytes =
    typeof d.sizeBytes === 'number' && Number.isInteger(d.sizeBytes) && d.sizeBytes >= 0
      ? d.sizeBytes
      : null;
  if (!kind || !sha256 || sizeBytes === null) return null;
  const locRaw =
    d.location && typeof d.location === 'object' && !Array.isArray(d.location)
      ? (d.location as Record<string, unknown>)
      : null;
  let cleanLoc: Record<string, unknown> | undefined;
  if (locRaw) {
    if (locRaw.type === 'inline') {
      cleanLoc = { type: 'inline' };
    } else if (
      locRaw.type === 'git_ref' &&
      typeof locRaw.ref === 'string' &&
      SAFE_REF_NAME_RE.test(locRaw.ref) &&
      isSecretFreeExact(locRaw.ref) &&
      typeof locRaw.commit === 'string' &&
      SAFE_COMMIT_OID_RE.test(locRaw.commit)
    ) {
      cleanLoc = { type: 'git_ref', ref: locRaw.ref, commit: locRaw.commit };
    } else if (
      (locRaw.type === 'hub_worker_artifact' || locRaw.type === 'worker_artifact') &&
      typeof locRaw.artifactId === 'string' &&
      SAFE_DRIVER_ID_RE.test(locRaw.artifactId) &&
      isSecretFreeExact(locRaw.artifactId)
    ) {
      cleanLoc = { type: locRaw.type, artifactId: locRaw.artifactId };
    } else if (
      locRaw.type === 'evidence_store' &&
      typeof locRaw.relPath === 'string' &&
      locRaw.relPath.length <= 260 &&
      isSecretFreeExact(locRaw.relPath)
    ) {
      cleanLoc = { type: 'evidence_store', relPath: locRaw.relPath };
    }
  }
  return {
    kind,
    sha256,
    sizeBytes,
    ...(cleanLoc ? { location: cleanLoc } : {}),
  };
}

/**
 * Strict whitelist canonicalizer for Worker completion/pending results (R4-04, R4-07).
 * Strips ALL unknown/extra top-level AND nested fields (including inside `writeback.descriptor` & `usage`),
 * validates/redacts every persisted string, and computes `inlineDescriptor` on post-redaction UTF-8 bytes.
 */
export function sanitizeWorkerCompletionResult(
  raw: Record<string, unknown> | null | undefined,
  options?: { forFailure?: boolean },
): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const forFailure = options?.forFailure === true;
  const out: Record<string, unknown> = {};
  if (typeof raw.summary === 'string') {
    out.summary = redactSecrets(raw.summary).content;
  }
  if (typeof raw.executorIdentity === 'string') {
    const trimmedExec = raw.executorIdentity.trim().slice(0, 128);
    if (trimmedExec && isSecretFreeExact(trimmedExec)) {
      out.executorIdentity = trimmedExec;
    }
  }
  if (!forFailure && typeof raw.documentContent === 'string') {
    const cleanDoc = redactSecrets(raw.documentContent).content;
    out.documentContent = cleanDoc;
    out.inlineDescriptor = describeArtifactBytes(
      'inline',
      Buffer.from(cleanDoc, 'utf8'),
      { type: 'inline' },
    );
  }
  if (!forFailure && Array.isArray(raw.artifactIds)) {
    out.artifactIds = raw.artifactIds.filter(
      (x): x is string =>
        typeof x === 'string' && SAFE_DRIVER_ID_RE.test(x) && isSecretFreeExact(x),
    );
  }
  if (raw.usage && typeof raw.usage === 'object' && !Array.isArray(raw.usage)) {
    const u = raw.usage as Record<string, unknown>;
    const cleanUsage: Record<string, unknown> = {};
    if (typeof u.inputTokens === 'number' && Number.isFinite(u.inputTokens)) cleanUsage.inputTokens = u.inputTokens;
    if (typeof u.outputTokens === 'number' && Number.isFinite(u.outputTokens)) cleanUsage.outputTokens = u.outputTokens;
    if (typeof u.cachedTokens === 'number' && Number.isFinite(u.cachedTokens)) cleanUsage.cachedTokens = u.cachedTokens;
    if (typeof u.cacheWriteTokens === 'number' && Number.isFinite(u.cacheWriteTokens)) cleanUsage.cacheWriteTokens = u.cacheWriteTokens;
    if (typeof u.costUsd === 'number' && Number.isFinite(u.costUsd)) cleanUsage.costUsd = u.costUsd;
    if (u.driver !== undefined) {
      const checkedDriver = sanitizePricingIdentityField(u.driver, 'driver');
      cleanUsage.driver =
        checkedDriver.status === 'valid' ? checkedDriver.value : '__INVALID_IDENTITY__';
    }
    if (u.model !== undefined) {
      const checkedModel = sanitizePricingIdentityField(u.model, 'model');
      cleanUsage.model =
        checkedModel.status === 'valid' ? checkedModel.value : '__INVALID_IDENTITY__';
    }
    if (Object.keys(cleanUsage).length > 0) out.usage = cleanUsage;
  }
  if (!forFailure && raw.writeback && typeof raw.writeback === 'object' && !Array.isArray(raw.writeback)) {
    const wb = raw.writeback as Record<string, unknown>;
    const cleanWb: Record<string, unknown> = {};
    if (wb.mode === 'no_changes') {
      cleanWb.mode = 'no_changes';
      if (typeof wb.baseCommit === 'string' && SAFE_COMMIT_OID_RE.test(wb.baseCommit)) {
        cleanWb.baseCommit = wb.baseCommit;
      }
    } else if (wb.mode === 'bundle') {
      cleanWb.mode = 'bundle';
      if (
        typeof wb.artifactId === 'string' &&
        SAFE_DRIVER_ID_RE.test(wb.artifactId) &&
        isSecretFreeExact(wb.artifactId)
      ) {
        cleanWb.artifactId = wb.artifactId;
      }
      if (typeof wb.baseCommit === 'string' && SAFE_COMMIT_OID_RE.test(wb.baseCommit)) {
        cleanWb.baseCommit = wb.baseCommit;
      }
      if (typeof wb.headCommit === 'string' && SAFE_COMMIT_OID_RE.test(wb.headCommit)) {
        cleanWb.headCommit = wb.headCommit;
      }
      if (typeof wb.branch === 'string' && SAFE_REF_NAME_RE.test(wb.branch)) {
        cleanWb.branch = redactSecrets(wb.branch).content;
      }
      if (typeof wb.ref === 'string' && SAFE_REF_NAME_RE.test(wb.ref)) {
        cleanWb.ref = redactSecrets(wb.ref).content;
      }
      if (typeof wb.commitCount === 'number' && Number.isInteger(wb.commitCount) && wb.commitCount >= 0) {
        cleanWb.commitCount = wb.commitCount;
      }
      if (Array.isArray(wb.changedPaths)) {
        cleanWb.changedPaths = wb.changedPaths
          .filter((p): p is string => typeof p === 'string' && p.length <= 300)
          .map((p) => redactSecrets(p).content);
      }
      const cleanDesc = sanitizeArtifactDescriptorStrict(wb.descriptor);
      if (cleanDesc) {
        cleanWb.descriptor = cleanDesc;
      }
    }
    if (Object.keys(cleanWb).length > 0) out.writeback = cleanWb;
  }
  return out;
}
export const MAX_WORKER_JOB_ARTIFACTS = 20;
export const MAX_TOTAL_WORKER_ARTIFACT_BYTES = 50 * 1024 * 1024; // 50 MiB
export const DEFAULT_WIP_UPLOAD_WINDOW_MS = 15 * 60 * 1000;
export const MAX_WORKER_JOB_EVENTS = 200;
export const MAX_PROGRESS_BATCH_EVENTS = 20;
export const MAX_PROGRESS_EVENT_BYTES = 4096;
export const MIN_QUEUE_TTL_MS = 1_000;
export const MAX_QUEUE_TTL_MS = 24 * 60 * 60 * 1000;
const SAFE_TRUST_ZONE_RE = /^[a-zA-Z0-9._-]{1,48}$/u;
export function parseWriteScopeJsonStrict(raw: unknown): string[] {
  if (raw === null || raw === undefined) {
    return [];
  }
  if (typeof raw === 'string' && !raw.trim()) {
    throw new Error('WRITEBACK_SCOPE_CORRUPTED: 节点写域配置为空白字符串，拒绝降级为无限制。');
  }
  let parsed: unknown;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('WRITEBACK_SCOPE_CORRUPTED: 节点写域配置 JSON 已损坏，拒绝降级为无限制。');
    }
  } else {
    parsed = raw;
  }
  if (!Array.isArray(parsed)) {
    throw new Error('WRITEBACK_SCOPE_CORRUPTED: 节点写域配置必须为字符串数组，拒绝降级为无限制。');
  }
  const out: string[] = [];
  for (const item of parsed) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error('WRITEBACK_SCOPE_CORRUPTED: 节点写域配置包含非法非字符串或空白条目，拒绝降级。');
    }
    const norm = normalizeWriteScopePattern(item.trim());
    if (!norm) {
      throw new Error(`WRITEBACK_SCOPE_CORRUPTED: 节点写域规则 '${item}' 非法。`);
    }
    out.push(norm);
  }
  return out;
}

function parseWriteScopeRowSafe(raw: unknown): { scope: string[]; corrupted: boolean } {
  try {
    return { scope: parseWriteScopeJsonStrict(raw), corrupted: false };
  } catch {
    return { scope: [], corrupted: true };
  }
}
const SAFE_COMMIT_OID_RE = /^[0-9a-f]{40}$/u;
const ALLOWED_PROGRESS_EVENT_TYPES = new Set([
  'step/start',
  'step/end',
  'tool/call',
  'tool/result',
  'assistant/message',
  'agent/error',
  'output/progress',
]);

export type WorkerJobKind = 'node_exec' | 'handoff_claim';
export type WorkerJobStatus =
  | 'queued'
  | 'leased'
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'needs_worker_attention'
  | 'cancelled';

export type WritebackCommitState =
  | 'pending'
  | 'project_recorded'
  | 'landed'
  | 'rolled_back'
  | 'conflict'
  | 'post_commit_conflict';

export interface WorkerJobEventRecord {
  jobId: string;
  seq: number;
  attempt: number;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface WorkerJobRecord {
  id: string;
  projectId: string;
  runId: string;
  nodeId: string;
  requestId: string | null;
  jobKind: WorkerJobKind;
  driver: string | null;
  targetWorkerId: string | null;
  assignedWorkerId: string | null;
  requiresCapabilities: string[];
  requiresWrite: boolean;
  targetOs: string | null;
  crossBoundaryApproved: boolean;
  approvedWorkerId: string | null;
  approvedTrustZone: string | null;
  approvedAttempt: number | null;
  status: WorkerJobStatus;
  payload: Record<string, unknown>;
  payloadJson: string;
  /** Hub-internal handoff token; NEVER exposed to workers or list DTOs (P1-09). */
  internalHandoffToken: string | null;
  envelopeSignature: string | null;
  leaseId: string | null;
  leaseExpiresAt: string | null;
  attempt: number;
  result: Record<string, unknown> | null;
  errorMessage: string | null;
  /** P1-10: Persistent cross-DB P1-A handoff commit intent & recovery metadata. */
  handoffCommitKey: string | null;
  handoffCommitState: 'pending' | 'submitted' | null;
  handoffCommitResultJson: string | null;
  /** Queue TTL, no-progress timeout, attention reason, immutable WIP deadline. */
  queueTtlMs: number | null;
  queueDeadlineAt: string | null;
  lastProgressAt: string | null;
  noProgressTimeoutMs: number;
  attentionReason: WorkerAttentionReason | null;
  wipUploadDeadlineAt: string | null;
  /** Hub-authoritative writeback binding & persistent commit intent. */
  writebackRequired: boolean;
  writebackSourceCommit: string | null;
  writebackWriteScope: string[];
  writebackWriteScopeCorrupted?: boolean;
  writebackAttemptGeneration: number | null;
  writebackCommitState: WritebackCommitState | null;
  writebackTargetRef: string | null;
  writebackOldOid: string | null;
  writebackNewOid: string | null;
  writebackArtifactSha256: string | null;
  writebackHandoffPayloadJson: string | null;
  /** Set true once Poll admission succeeded or job entered running (prevents undispatched leased jobs from billing!). */
  dispatchAdmitted: boolean;
  /** Set true right before attempting cross-DB project reservation during Poll admission. */
  budgetReservationAttempted: boolean;
  budgetReservationState: 0 | 1 | 2;
  /** Non-null while an active WIP pull is landing this job's WIP artifact (blocks concurrent resume/rebind). */
  wipPullLockId: string | null;
  wipPullLockExpiresAt: string | null;
  wipPullOwnerPid: number | null;
  wipPullTargetRef: string | null;
  wipPullOldOid: string | null;
  wipPullNewOid: string | null;
  wipPullArtifactId: string | null;
  // Hub Schema v6 (M4-G4 First-Class Placement)
  managedBy: 'manual' | 'engine';
  legacyMigrated: boolean;
  workspaceDbId: string | null;
  ownerWorkspaceDbId: string | null;
  anchorCommitted: boolean;
  dispatchKey: string | null;
  placement: NodePlacement | null;
  placementCorrupted?: boolean;
  requiredLabels: string[];
  requiredLabelsCorrupted?: boolean;
  expectedRunExecutionEpoch: number | null;
  verifiedWriteScopeSha256: string | null;
  queueTtlRemainingMs: number | null;
  activeExecutionToken: string | null;
  cancelSource: string | null;
  stopAckedAttempt: number | null;
  stopAckedLeaseId: string | null;
  stopAckedStopGeneration: number | null;
  stopAckedAt: string | null;
  createdByPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

/**
 * P1-09: Sanitized public DTO returned by `worker.listJobs` — strips raw payload, leaseId,
 * internalHandoffToken, envelopeSignature, and unredacted result bodies!
 */
export interface PublicWorkerJobView {
  id: string;
  projectId: string;
  runId: string;
  nodeId: string;
  requestId: string | null;
  jobKind: WorkerJobKind;
  driver: string | null;
  targetWorkerId: string | null;
  assignedWorkerId: string | null;
  requiresCapabilities: string[];
  requiresWrite: boolean;
  targetOs: string | null;
  crossBoundaryApproved: boolean;
  approvedWorkerId: string | null;
  approvedTrustZone: string | null;
  status: WorkerJobStatus;
  attempt: number;
  resultSummary: string | null;
  errorMessage: string | null;
  queueDeadlineAt: string | null;
  lastProgressAt: string | null;
  noProgressTimeoutMs: number;
  attentionReason: WorkerAttentionReason | null;
  writebackRequired: boolean;
  writebackCommitState: WritebackCommitState | null;
  writebackTargetRef: string | null;
  writebackNewOid: string | null;
  managedBy?: 'manual' | 'engine';
  anchorCommitted?: boolean;
  requiredLabels?: string[];
  writebackAttemptGeneration?: number | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface ClaimedWorkerJob {
  jobId: string;
  payloadJson: string;
  envelope: WorkerJobEnvelope;
  signatureBase64Url: string;
}

export interface WorkerArtifactRecord {
  id: string;
  jobId: string;
  workerId: string;
  attempt: number;
  kind: 'git_bundle' | 'evidence' | 'output_doc';
  filename: string;
  mimeType: string;
  sha256: string;
  sizeBytes: number;
  storagePath: string;
  wip: boolean;
  baseCommit: string | null;
  headCommit: string | null;
  descriptor: ArtifactDescriptor;
  createdAt: string;
}

export function isWorkerJobCommitInProgress(
  job: Pick<WorkerJobRecord, 'handoffCommitState' | 'writebackCommitState'>,
): boolean {
  return (
    job.handoffCommitState === 'pending' ||
    job.writebackCommitState === 'pending' ||
    job.writebackCommitState === 'project_recorded'
  );
}

function mapJobRow(row: Record<string, unknown>): WorkerJobRecord {
  const payloadJson = String(row.payload_json ?? '{}');
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(payloadJson) as Record<string, unknown>;
  } catch {
    payload = {};
  }
  let result: Record<string, unknown> | null = null;
  if (row.result_json) {
    try {
      result = JSON.parse(String(row.result_json)) as Record<string, unknown>;
    } catch {
      result = null;
    }
  }
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    runId: String(row.run_id),
    nodeId: String(row.node_id),
    requestId: row.request_id ? String(row.request_id) : null,
    jobKind: String(row.job_kind) as WorkerJobKind,
    driver: row.driver ? String(row.driver) : (typeof payload.driver === 'string' ? payload.driver : null),
    targetWorkerId: row.target_worker_id ? String(row.target_worker_id) : null,
    assignedWorkerId: row.assigned_worker_id ? String(row.assigned_worker_id) : null,
    requiresCapabilities: JSON.parse(String(row.requires_capabilities_json ?? '[]')) as string[],
    requiresWrite: Number(row.requires_write ?? 0) === 1,
    targetOs: row.target_os ? String(row.target_os) : null,
    crossBoundaryApproved: Number(row.cross_boundary_approved ?? 0) === 1,
    approvedWorkerId: row.approved_worker_id ? String(row.approved_worker_id) : null,
    approvedTrustZone: row.approved_trust_zone ? String(row.approved_trust_zone) : null,
    approvedAttempt:
      row.approved_attempt !== null && row.approved_attempt !== undefined
        ? Number(row.approved_attempt)
        : null,
    status: String(row.status) as WorkerJobStatus,
    payload,
    payloadJson,
    internalHandoffToken: row.internal_handoff_token ? String(row.internal_handoff_token) : null,
    envelopeSignature: row.envelope_signature ? String(row.envelope_signature) : null,
    leaseId: row.lease_id ? String(row.lease_id) : null,
    leaseExpiresAt: row.lease_expires_at ? String(row.lease_expires_at) : null,
    attempt: Number(row.attempt ?? 1),
    result,
    errorMessage: row.error_message ? String(row.error_message) : null,
    handoffCommitKey: row.handoff_commit_key ? String(row.handoff_commit_key) : null,
    handoffCommitState:
      row.handoff_commit_state === 'pending' || row.handoff_commit_state === 'submitted'
        ? row.handoff_commit_state
        : null,
    handoffCommitResultJson: row.handoff_commit_result_json
      ? String(row.handoff_commit_result_json)
      : null,
    queueTtlMs:
      row.queue_ttl_ms !== null && row.queue_ttl_ms !== undefined
        ? Number(row.queue_ttl_ms)
        : null,
    queueDeadlineAt: row.queue_deadline_at ? String(row.queue_deadline_at) : null,
    lastProgressAt: row.last_progress_at ? String(row.last_progress_at) : null,
    noProgressTimeoutMs: Number(row.no_progress_timeout_ms ?? 0),
    attentionReason: row.attention_reason
      ? (String(row.attention_reason) as WorkerAttentionReason)
      : null,
    wipUploadDeadlineAt: row.wip_upload_deadline_at ? String(row.wip_upload_deadline_at) : null,
    writebackRequired: Number(row.writeback_required ?? 0) === 1,
    writebackSourceCommit: row.writeback_source_commit ? String(row.writeback_source_commit) : null,
    ...(() => {
      const parsed = parseWriteScopeRowSafe(row.writeback_write_scope_json);
      return {
        writebackWriteScope: parsed.scope,
        writebackWriteScopeCorrupted: parsed.corrupted,
      };
    })(),
    writebackAttemptGeneration:
      row.writeback_attempt_generation !== null && row.writeback_attempt_generation !== undefined
        ? Number(row.writeback_attempt_generation)
        : null,
    writebackCommitState: row.writeback_commit_state
      ? (String(row.writeback_commit_state) as WritebackCommitState)
      : null,
    writebackTargetRef: row.writeback_target_ref ? String(row.writeback_target_ref) : null,
    writebackOldOid: row.writeback_old_oid ? String(row.writeback_old_oid) : null,
    writebackNewOid: row.writeback_new_oid ? String(row.writeback_new_oid) : null,
    writebackArtifactSha256: row.writeback_artifact_sha256
      ? String(row.writeback_artifact_sha256)
      : null,
    writebackHandoffPayloadJson: row.writeback_handoff_payload_json
      ? String(row.writeback_handoff_payload_json)
      : null,
    dispatchAdmitted: Number(row.dispatch_admitted ?? 0) === 1,
    budgetReservationAttempted: Number(row.budget_reservation_attempted ?? 0) > 0,
    budgetReservationState: (
      Number(row.budget_reservation_attempted ?? 0) >= 2
        ? 2
        : Number(row.budget_reservation_attempted ?? 0) === 1
          ? 1
          : 0
    ) as 0 | 1 | 2,
    wipPullLockId: row.wip_pull_lock_id ? String(row.wip_pull_lock_id) : null,
    wipPullLockExpiresAt: row.wip_pull_lock_expires_at ? String(row.wip_pull_lock_expires_at) : null,
    wipPullOwnerPid:
      row.wip_pull_owner_pid !== null && row.wip_pull_owner_pid !== undefined
        ? Number(row.wip_pull_owner_pid)
        : null,
    wipPullTargetRef: row.wip_pull_target_ref ? String(row.wip_pull_target_ref) : null,
    wipPullOldOid: row.wip_pull_old_oid ? String(row.wip_pull_old_oid) : null,
    wipPullNewOid: row.wip_pull_new_oid ? String(row.wip_pull_new_oid) : null,
    wipPullArtifactId: row.wip_pull_artifact_id ? String(row.wip_pull_artifact_id) : null,
    managedBy: String(row.managed_by ?? 'manual') === 'engine' ? 'engine' : 'manual',
    legacyMigrated: Number(row.legacy_migrated ?? 0) === 1,
    workspaceDbId: row.workspace_db_id ? String(row.workspace_db_id) : null,
    ownerWorkspaceDbId: row.owner_workspace_db_id ? String(row.owner_workspace_db_id) : null,
    anchorCommitted: Number(row.anchor_committed ?? 1) === 1,
    dispatchKey: row.dispatch_key ? String(row.dispatch_key) : null,
    ...(() => {
      let placement: NodePlacement | null = null;
      let placementCorrupted = false;
      if (row.placement_json) {
        try {
          const parsed = JSON.parse(String(row.placement_json));
          const validated = nodePlacementSchema.safeParse(parsed);
          if (!validated.success) {
            placementCorrupted = true;
          } else {
            placement = validated.data;
          }
        } catch {
          placementCorrupted = true;
        }
      }
      let requiredLabels: string[] = [];
      let requiredLabelsCorrupted = false;
      if (row.required_labels_json) {
        try {
          const parsed = JSON.parse(String(row.required_labels_json));
          if (
            !Array.isArray(parsed) ||
            parsed.some((item) => typeof item !== 'string' || item.trim().length === 0)
          ) {
            requiredLabelsCorrupted = true;
          } else {
            requiredLabels = normalizePlacementLabels(parsed);
          }
        } catch {
          requiredLabelsCorrupted = true;
        }
      }
      // Cross-validate frozen placement against target_worker_id, target_os, and required_labels_json
      if (placement && !placementCorrupted && placement.mode === 'pin') {
        const rowTarget = row.target_worker_id ? String(row.target_worker_id) : null;
        if (placement.workerId && rowTarget !== placement.workerId) {
          placementCorrupted = true;
        }
        const rowOs = row.target_os ? String(row.target_os) : null;
        if (placement.targetOs && rowOs !== placement.targetOs) {
          placementCorrupted = true;
        }
        const expectedPinLabels = normalizePlacementLabels(placement.preferredLabels ?? []);
        if (!requiredLabelsCorrupted) {
          const sameLabels =
            expectedPinLabels.length === requiredLabels.length &&
            expectedPinLabels.every((lbl, idx) => requiredLabels[idx] === lbl);
          if (!sameLabels) {
            requiredLabelsCorrupted = true;
          }
        }
      }
      return {
        placement,
        placementCorrupted,
        requiredLabels,
        requiredLabelsCorrupted,
      };
    })(),
    expectedRunExecutionEpoch:
      row.expected_run_execution_epoch !== null && row.expected_run_execution_epoch !== undefined
        ? Number(row.expected_run_execution_epoch)
        : null,
    verifiedWriteScopeSha256: row.verified_write_scope_sha256
      ? String(row.verified_write_scope_sha256)
      : null,
    queueTtlRemainingMs:
      row.queue_ttl_remaining_ms !== null &&
      row.queue_ttl_remaining_ms !== undefined &&
      Number(row.queue_ttl_remaining_ms) >= 0
        ? Number(row.queue_ttl_remaining_ms)
        : null,
    activeExecutionToken: row.active_execution_token ? String(row.active_execution_token) : null,
    cancelSource: row.cancel_source ? String(row.cancel_source) : null,
    stopAckedAttempt:
      row.stop_acked_attempt !== null && row.stop_acked_attempt !== undefined
        ? Number(row.stop_acked_attempt)
        : null,
    stopAckedLeaseId: row.stop_acked_lease_id ? String(row.stop_acked_lease_id) : null,
    stopAckedStopGeneration:
      row.stop_acked_stop_generation !== null && row.stop_acked_stop_generation !== undefined
        ? Number(row.stop_acked_stop_generation)
        : null,
    stopAckedAt: row.stop_acked_at ? String(row.stop_acked_at) : null,
    createdByPrincipalId: row.created_by_principal_id ? String(row.created_by_principal_id) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : null,
  };
}

export function toPublicWorkerJobView(job: WorkerJobRecord): PublicWorkerJobView {
  const rawSummary =
    job.result && typeof job.result.summary === 'string'
      ? redactSecrets(job.result.summary).content.slice(0, 500)
      : null;
  return {
    id: job.id,
    projectId: job.projectId,
    runId: job.runId,
    nodeId: job.nodeId,
    requestId: job.requestId,
    jobKind: job.jobKind,
    driver: job.driver,
    targetWorkerId: job.targetWorkerId,
    assignedWorkerId: job.assignedWorkerId,
    requiresCapabilities: job.requiresCapabilities,
    requiresWrite: job.requiresWrite,
    targetOs: job.targetOs,
    crossBoundaryApproved: job.crossBoundaryApproved,
    approvedWorkerId: job.approvedWorkerId,
    approvedTrustZone: job.approvedTrustZone,
    status: job.status,
    attempt: job.attempt,
    resultSummary: rawSummary,
    errorMessage: job.errorMessage,
    queueDeadlineAt: job.queueDeadlineAt,
    lastProgressAt: job.lastProgressAt,
    noProgressTimeoutMs: job.noProgressTimeoutMs,
    attentionReason: job.attentionReason,
    writebackRequired: job.writebackRequired,
    writebackCommitState: job.writebackCommitState,
    writebackTargetRef: job.writebackTargetRef,
    writebackNewOid: job.writebackNewOid,
    managedBy: job.managedBy,
    anchorCommitted: job.anchorCommitted,
    requiredLabels: job.requiredLabels,
    writebackAttemptGeneration: job.writebackAttemptGeneration,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    completedAt: job.completedAt,
  };
}

function assertPrincipalActiveInDb(db: TekonDatabase, principalId: string, nowMs: number): void {
  const row = db
    .prepare('select revoked_at, expires_at from hub_principals where id = ?')
    .get(principalId) as { revoked_at: string | null; expires_at: string } | undefined;
  if (!row || row.revoked_at || Date.parse(row.expires_at) <= nowMs) {
    throw new Error('FORBIDDEN: Worker 关联令牌已吊销或过期。');
  }
}

export function enqueueWorkerJob(
  db: TekonDatabase,
  input: {
    projectId: string;
    runId: string;
    nodeId: string;
    requestId?: string;
    jobKind: WorkerJobKind;
    driver?: string | null;
    targetWorkerId?: string | null;
    requiresCapabilities?: string[];
    requiresWrite?: boolean;
    targetOs?: string | null;
    /** Explicit cross-boundary approval binding (P0-05: defaults to unapproved `false` when remote!). */
    crossBoundaryApproved?: boolean;
    approvedWorkerId?: string | null;
    approvedTrustZone?: string | null;
    /** Hub-internal handoff token stored ONLY in internal_handoff_token column (P1-09). */
    internalHandoffToken?: string | null;
    /** Optional queue deadline TTL in ms for pinned/queued jobs. */
    queueTtlMs?: number | null;
    /** Optional no-progress timeout in ms (0 disables; >0 requires progress_v1). */
    noProgressTimeoutMs?: number | null;
    /** Hub-authoritative incremental git writeback fields. */
    writebackRequired?: boolean;
    writebackSourceCommit?: string | null;
    writebackWriteScope?: string[];
    writebackAttemptGeneration?: number | null;
    /** Optional workspace DB ID frozen on project-bound manual/handoff jobs. */
    workspaceDbId?: string | null;
    /** Optional active Run freeze epoch when admitting a project-bound job during an active Run freeze (R12-03). */
    initialFreeze?: { freezeEpoch: number } | null;
    payload: Record<string, unknown>;
    actor: HubPrincipal;
    nowMs?: number;
  },
): WorkerJobRecord {
  if (input.actor.kind === 'worker') {
    throw new Error('FORBIDDEN: Worker 凭据无权入队新任务。');
  }
  if (!hasScope(input.actor, 'operate')) {
    throw new Error('FORBIDDEN: 需要 operate 或更高权限才可入队远端 Worker 任务。');
  }
  if (!canAccessProject(input.actor, input.projectId)) {
    throw new Error(`FORBIDDEN: 无权访问项目 '${input.projectId}'。`);
  }
  // P1-10: handoff_claim jobs MUST carry valid requestId AND internalHandoffToken!
  if (input.jobKind === 'handoff_claim') {
    if (!input.requestId?.trim() || !input.internalHandoffToken?.trim()) {
      throw new Error(
        'HANDOFF_JOB_INVALID: handoff_claim 任务必须绑定有效的 requestId 与 Hub 内部交接令牌。',
      );
    }
  }

  const normalizedWriteScope = (input.writebackWriteScope ?? []).map((p) =>
    normalizeWriteScopePattern(p),
  );
  const writebackRequired = Boolean(input.writebackRequired && input.requiresWrite);
  const writebackSourceCommit = input.writebackSourceCommit?.trim() || null;
  if (writebackRequired) {
    if (!writebackSourceCommit || !SAFE_COMMIT_OID_RE.test(writebackSourceCommit)) {
      throw new Error(
        'WRITEBACK_SOURCE_COMMIT_INVALID: 启用代码回写任务必须绑定合法的 40 位 sourceCommit OID。',
      );
    }
  }
  const queueTtlMs =
    typeof input.queueTtlMs === 'number' && Number.isFinite(input.queueTtlMs) && input.queueTtlMs > 0
      ? Math.max(MIN_QUEUE_TTL_MS, Math.min(MAX_QUEUE_TTL_MS, Math.floor(input.queueTtlMs)))
      : null;
  const noProgressTimeoutMs =
    typeof input.noProgressTimeoutMs === 'number' &&
    Number.isFinite(input.noProgressTimeoutMs) &&
    input.noProgressTimeoutMs > 0
      ? Math.max(1_000, Math.min(MAX_QUEUE_TTL_MS, Math.floor(input.noProgressTimeoutMs)))
      : 0;

  // Strip any accidental handoffToken from public payload (P1-09)
  const sanitizedPayload: Record<string, unknown> = { ...input.payload };
  delete sanitizedPayload.handoffToken;
  if (writebackRequired) {
    sanitizedPayload.writebackRequired = true;
    sanitizedPayload.hasGitBundle = true;
    sanitizedPayload.sourceCommit = writebackSourceCommit;
    if (normalizedWriteScope.length > 0) {
      sanitizedPayload.writeScope = normalizedWriteScope;
    }
  }
  if (noProgressTimeoutMs > 0) {
    sanitizedPayload.noProgressTimeoutMs = noProgressTimeoutMs;
  }

  // Validate BOTH top-level `input.driver` AND `payload.driver` / `payload.model` independently
  // and reject ANY invalid format, sentinel, secret, explicit null, OR top-level vs payload conflict!
  if (input.driver === null || sanitizedPayload.driver === null) {
    throw new Error('BUDGET_INVALID_IDENTITY: 任务驱动 driver 不可为 null，拒绝入队。');
  }
  const topDriverChecked = sanitizePricingIdentityField(input.driver, 'driver');
  const payloadDriverChecked = sanitizePricingIdentityField(sanitizedPayload.driver, 'driver');
  if (topDriverChecked.status === 'invalid' || payloadDriverChecked.status === 'invalid') {
    throw new Error(
      'BUDGET_INVALID_IDENTITY: 任务顶层 driver 或 payload.driver 格式非法或包含敏感片段，拒绝入队。',
    );
  }
  if (
    topDriverChecked.status === 'valid' &&
    payloadDriverChecked.status === 'valid' &&
    topDriverChecked.value !== payloadDriverChecked.value
  ) {
    throw new Error(
      `BUDGET_INVALID_IDENTITY: 任务顶层 driver ('${topDriverChecked.value}') 与 payload.driver ('${payloadDriverChecked.value}') 冲突，拒绝入队。`,
    );
  }
  const canonicalDriverInput =
    topDriverChecked.status === 'valid'
      ? topDriverChecked.value
      : payloadDriverChecked.status === 'valid'
        ? payloadDriverChecked.value
        : undefined;
  const enqueueIdentity = resolveEffectivePricingIdentity({
    jobDriver: canonicalDriverInput,
    jobPayloadModel: sanitizedPayload.model,
  });
  if (enqueueIdentity.invalid) {
    throw new Error(
      'BUDGET_INVALID_IDENTITY: 任务载荷中的 driver/model 格式非法或包含敏感片段，拒绝入队。',
    );
  }
  const driver = enqueueIdentity.driver;
  if (driver !== null && sanitizedPayload.driver !== undefined) {
    sanitizedPayload.driver = driver;
  }
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const queueDeadlineAt = queueTtlMs ? new Date(nowMs + queueTtlMs).toISOString() : null;
  const id = `wjob_${randomUUID().slice(0, 12)}`;
  const payloadJson = JSON.stringify(sanitizedPayload);
  const reqCaps = [...new Set(input.requiresCapabilities ?? [])];
  const approved = input.crossBoundaryApproved === true;

  // P0-05: Enforce strict mutual exclusivity & approval authorization right at Core API!
  const optApprovedWorker = input.approvedWorkerId?.trim() || null;
  const optApprovedZone = input.approvedTrustZone?.trim() || null;
  if (optApprovedWorker && optApprovedZone) {
    throw new Error(
      'INVALID_APPROVAL_SCOPE: 不能同时指定 approvedWorkerId 与 approvedTrustZone，请选择 Worker 级或信任域级审批。',
    );
  }
  let initialApprovedWorkerId: string | null = null;
  let initialApprovedTrustZone: string | null = null;
  if (approved) {
    const canApprove = hasScope(input.actor, 'approve') || hasScope(input.actor, 'admin');
    if (optApprovedZone) {
      if (!canApprove) {
        throw new Error('FORBIDDEN: 需要 approve 或 admin 权限才可在入队时批准跨信任边界任务。');
      }
      if (!SAFE_TRUST_ZONE_RE.test(optApprovedZone)) {
        throw new Error(`INVALID_TRUST_ZONE: 非法信任域标识 '${optApprovedZone}'。`);
      }
      initialApprovedTrustZone = optApprovedZone;
    } else {
      const boundWorkerId = optApprovedWorker || input.targetWorkerId?.trim() || null;
      if (boundWorkerId) {
        const w = getHubWorker(db, boundWorkerId);
        const isLocalSafe =
          Boolean(w && !w.revokedAt) &&
          (w!.projectIds.includes('*') || w!.projectIds.includes(input.projectId)) &&
          !isCrossTrustBoundaryWorker(w!, { requiresWrite: input.requiresWrite });
        if (!isLocalSafe && !canApprove) {
          throw new Error('FORBIDDEN: 需要 approve 或 admin 权限才可在入队时批准跨信任边界任务。');
        }
        initialApprovedWorkerId = boundWorkerId;
      } else {
        if (!canApprove) {
          throw new Error('FORBIDDEN: 需要 approve 或 admin 权限才可在入队时批准跨信任边界任务。');
        }
        initialApprovedTrustZone = 'remote-worker';
      }
    }
  }

  const tx = db.transaction(() => {
    // P1-08: Persistent idempotency on (project_id, run_id, request_id) — interrupted handoffs
    // can NEVER be silently re-enqueued; only explicit `resumeInterruptedWorkerJob` advances attempt!
    if (input.requestId) {
      const existing = db
        .prepare(
          `select id, status from hub_worker_jobs
           where project_id = ? and run_id = ? and request_id = ?`,
        )
        .get(input.projectId, input.runId, input.requestId) as
        | { id: string; status: string }
        | undefined;
      if (existing) {
        throw new Error(
          `WORKER_JOB_DUPLICATE: 交接请求 '${input.requestId}' 已存在任务 ${existing.id}（状态：${existing.status}），禁止重复自动入队。`,
        );
      }
    }

    // Resolve workspace_db_id automatically for non-standalone project-bound jobs so ownership is ALWAYS frozen at enqueue!
    let frozenWsId: string | null = input.workspaceDbId?.trim() || null;
    if (!frozenWsId && sanitizedPayload.standaloneManual !== true) {
      try {
        const verifiedProj = assertRegisteredProjectRepoIdentity(db, input.projectId, {
          requireInitializedDb: true,
        });
        const roProj = openTekonDatabase({ filename: verifiedProj.dbPath, readonly: true, fileMustExist: true });
        try {
          frozenWsId = getProjectWorkspaceDbId(roProj);
        } finally {
          roProj.close();
        }
      } catch {
        // Project DB may not be registered in synthetic hub-only unit tests
      }
    }

    const applyInitialFreeze =
      Boolean(input.initialFreeze && Number(input.initialFreeze.freezeEpoch) > 0) &&
      sanitizedPayload.standaloneManual !== true;
    const initialQueueTtlRemainingMs = applyInitialFreeze
      ? queueDeadlineAt !== null && queueTtlMs !== null
        ? queueTtlMs
        : FROZEN_NO_DEADLINE_SENTINEL
      : null;
    const initialFrozenInEpoch = applyInitialFreeze
      ? Number(input.initialFreeze!.freezeEpoch)
      : null;

    db.prepare(
      `insert into hub_worker_jobs
        (id, project_id, run_id, node_id, request_id, job_kind, driver, target_worker_id,
         requires_capabilities_json, requires_write, target_os,
         cross_boundary_approved, approved_worker_id, approved_trust_zone, approved_attempt,
         status, payload_json, internal_handoff_token, attempt,
         queue_ttl_ms, queue_deadline_at, queue_ttl_remaining_ms, no_progress_timeout_ms,
         writeback_required, writeback_source_commit, writeback_write_scope_json, writeback_attempt_generation,
         workspace_db_id, owner_workspace_db_id,
         created_by_principal_id, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.projectId,
      input.runId,
      input.nodeId,
      input.requestId ?? null,
      input.jobKind,
      driver,
      input.targetWorkerId ?? null,
      JSON.stringify(reqCaps),
      input.requiresWrite ? 1 : 0,
      input.targetOs ?? null,
      approved ? 1 : 0,
      initialApprovedWorkerId,
      initialApprovedTrustZone,
      approved ? 1 : null,
      payloadJson,
      input.internalHandoffToken ?? null,
      queueTtlMs,
      queueDeadlineAt,
      initialQueueTtlRemainingMs,
      noProgressTimeoutMs,
      writebackRequired ? 1 : 0,
      writebackSourceCommit,
      normalizedWriteScope.length > 0 ? JSON.stringify(normalizedWriteScope) : null,
      input.writebackAttemptGeneration ?? null,
      frozenWsId,
      frozenWsId,
      input.actor.id,
      nowIso,
      nowIso,
    );

    upsertWorkerJobAttemptOnEnqueueInTx(db, {
      jobId: id,
      attempt: 1,
      requiresApproval:
        !approved &&
        Boolean(
          input.targetWorkerId &&
            computeWorkerAttemptApprovalRequired(db, {
              targetWorkerId: input.targetWorkerId,
              requiresWrite: Boolean(input.requiresWrite),
            }),
        ),
      queueTtlMs: queueTtlMs ?? 0,
      nowIso,
      frozenInEpoch: initialFrozenInEpoch,
    });

    appendHubAuditEvent(db, {
      type: 'hub.worker.job_enqueued',
      principalId: input.actor.id,
      principalKind: input.actor.kind,
      projectId: input.projectId,
      payload: {
        jobId: id,
        runId: input.runId,
        nodeId: input.nodeId,
        jobKind: input.jobKind,
        driver,
        targetWorkerId: input.targetWorkerId ?? null,
        requiresWrite: Boolean(input.requiresWrite),
        crossBoundaryApproved: approved,
      },
    });

    return getWorkerJob(db, id)!;
  });

  return tx.immediate();
}

/**
 * M4-G4 Attach-First engine worker job creation:
 * - Creates a `managed_by = 'engine'`, `anchor_committed = 0` job with idempotent `dispatch_key`.
 * - Freezes `required_labels_json` when `placement.mode === 'pin'`, `workspace_db_id`,
 *   `owner_workspace_db_id`, `expected_run_execution_epoch`, and `verified_write_scope_sha256`.
 * - Never claimable by Workers until `commitEngineWorkerJobAnchor` flips `anchor_committed = 1`!
 */
export function enqueueEngineWorkerJob(
  db: TekonDatabase,
  input: {
    projectId: string;
    workspaceDbId: string;
    runId: string;
    nodeId: string;
    attemptGeneration: number;
    expectedRunExecutionEpoch: number;
    driver?: string | null;
    targetWorkerId?: string | null;
    placement: NodePlacement;
    requiresCapabilities?: string[];
    requiresWrite?: boolean;
    targetOs?: string | null;
    crossBoundaryApproved?: boolean;
    approvedWorkerId?: string | null;
    queueTtlMs?: number | null;
    noProgressTimeoutMs?: number | null;
    writebackRequired?: boolean;
    writebackSourceCommit?: string | null;
    writebackWriteScope?: string[];
    verifiedWriteScopeSha256?: string | null;
    payload: Record<string, unknown>;
    actor: HubPrincipal;
    hubTrustZone?: string;
    nowMs?: number;
  },
): { job: WorkerJobRecord; created: boolean } {
  const dispatchKey = `engine:${input.workspaceDbId}:${input.projectId}:${input.runId}:${input.nodeId}:g${input.attemptGeneration}`;
  const existing = findEngineWorkerJobByDispatchKey(db, dispatchKey);
  // R17-08: If a prior pre-anchor aborted job was cancelled BEFORE ever being anchored (`anchorCommitted === false`),
  // release its `dispatch_key` so a normal pause/resume at the same `attemptGeneration` creates a fresh queued job
  // instead of binding to a dead cancelled job!
  if (existing && existing.status === 'cancelled' && !existing.anchorCommitted) {
    db.prepare(
      `update hub_worker_jobs set dispatch_key = null, updated_at = ?
       where id = ? and status = 'cancelled' and anchor_committed = 0`,
    ).run(new Date(input.nowMs ?? Date.now()).toISOString(), existing.id);
  } else if (existing) {
    // Re-verify immutable placement, requiredLabels, targetOs & driver identity before reusing dispatch_key! (A5-MF-06)
    const canonPlacement = nodePlacementSchema.parse(input.placement);
    const reqTarget =
      canonPlacement.mode === 'pin' && canonPlacement.workerId
        ? canonPlacement.workerId
        : (input.targetWorkerId ?? null);
    const reqLabels =
      canonPlacement.mode === 'pin'
        ? normalizePlacementLabels(canonPlacement.preferredLabels ?? [])
        : [];
    const exLabels = normalizePlacementLabels(existing.requiredLabels ?? []);
    const labelsDiffer =
      reqLabels.length !== exLabels.length || reqLabels.some((l, idx) => l !== exLabels[idx]);
    const reqOs =
      canonPlacement.mode === 'pin' && canonPlacement.targetOs
        ? canonPlacement.targetOs
        : (canonPlacement.targetOs ?? input.targetOs ?? null);
    if (
      (reqTarget ?? null) !== (existing.targetWorkerId ?? null) ||
      (input.driver ?? null) !== (existing.driver ?? null) ||
      (reqOs ?? null) !== (existing.targetOs ?? null) ||
      labelsDiffer
    ) {
      throw new TekonDomainError(
        'DISPATCH_KEY_IDENTITY_CONFLICT',
        `DISPATCH_KEY_IDENTITY_CONFLICT: 既有派发键 '${dispatchKey}' 的不可变身份或标签与新请求冲突。`,
        409,
      );
    }
    return { job: existing, created: false };
  }

  // Strictly validate placement schema & derive canonical targetWorkerId / requiredLabels (closes A-MF-13!)
  const canonicalPlacement = nodePlacementSchema.parse(input.placement);
  const canonicalTargetWorkerId =
    canonicalPlacement.mode === 'pin' && canonicalPlacement.workerId
      ? (() => {
          if (input.targetWorkerId && input.targetWorkerId !== canonicalPlacement.workerId) {
            throw new TekonDomainError(
              'PIN_TARGET_MISMATCH',
              `PIN_TARGET_MISMATCH: 顶层 targetWorkerId ('${input.targetWorkerId}') 与 placement.workerId ('${canonicalPlacement.workerId}') 不一致。`,
              400,
            );
          }
          return canonicalPlacement.workerId;
        })()
      : (input.targetWorkerId ?? null);

  const canonicalTargetOs =
    canonicalPlacement.mode === 'pin' && canonicalPlacement.targetOs
      ? (() => {
          if (input.targetOs && input.targetOs !== canonicalPlacement.targetOs) {
            throw new TekonDomainError(
              'PIN_TARGET_OS_MISMATCH',
              `PIN_TARGET_OS_MISMATCH: 顶层 targetOs ('${input.targetOs}') 与 placement.targetOs ('${canonicalPlacement.targetOs}') 不一致。`,
              400,
            );
          }
          return canonicalPlacement.targetOs;
        })()
      : (canonicalPlacement.targetOs ?? input.targetOs ?? null);

  const requiredLabels =
    canonicalPlacement.mode === 'pin'
      ? normalizePlacementLabels(canonicalPlacement.preferredLabels ?? [])
      : [];
  const queueTtlMs =
    typeof input.queueTtlMs === 'number' && Number.isFinite(input.queueTtlMs) && input.queueTtlMs > 0
      ? Math.max(MIN_QUEUE_TTL_MS, Math.min(MAX_QUEUE_TTL_MS, Math.floor(input.queueTtlMs)))
      : DEFAULT_ENGINE_WORKER_QUEUE_TTL_MS;
  const noProgressTimeoutMs =
    typeof input.noProgressTimeoutMs === 'number' &&
    Number.isFinite(input.noProgressTimeoutMs) &&
    input.noProgressTimeoutMs > 0
      ? Math.max(1_000, Math.min(MAX_QUEUE_TTL_MS, Math.floor(input.noProgressTimeoutMs)))
      : 0;

  const normalizedWriteScope = (input.writebackWriteScope ?? []).map((p) =>
    normalizeWriteScopePattern(p),
  );
  const writebackRequired = Boolean(input.writebackRequired && input.requiresWrite);
  const writebackSourceCommit = input.writebackSourceCommit?.trim() || null;
  if (writebackRequired && (!writebackSourceCommit || !SAFE_COMMIT_OID_RE.test(writebackSourceCommit))) {
    throw new TekonDomainError(
      'WRITEBACK_SOURCE_COMMIT_INVALID',
      'WRITEBACK_SOURCE_COMMIT_INVALID: 启用代码回写任务必须绑定合法的 40 位 sourceCommit OID。',
      400,
    );
  }

  const sanitizedPayload: Record<string, unknown> = { ...input.payload };
  delete sanitizedPayload.handoffToken;
  delete sanitizedPayload.standaloneManual;
  if (writebackRequired) {
    sanitizedPayload.writebackRequired = true;
    sanitizedPayload.hasGitBundle = true;
    sanitizedPayload.sourceCommit = writebackSourceCommit;
    if (normalizedWriteScope.length > 0) {
      sanitizedPayload.writeScope = normalizedWriteScope;
    }
  } else if (sanitizedPayload.hasGitBundle === true && writebackSourceCommit) {
    sanitizedPayload.sourceCommit = writebackSourceCommit;
  }
  if (noProgressTimeoutMs > 0) {
    sanitizedPayload.noProgressTimeoutMs = noProgressTimeoutMs;
  }

  // Strict dual-source driver consistency check (top-level driver vs payload.driver! Closes A-MF-32!)
  const payloadDriverRaw =
    typeof sanitizedPayload.driver === 'string' && sanitizedPayload.driver.trim()
      ? sanitizedPayload.driver.trim()
      : null;
  const topDriverRaw =
    typeof input.driver === 'string' && input.driver.trim() ? input.driver.trim() : null;
  if (topDriverRaw && payloadDriverRaw && topDriverRaw !== payloadDriverRaw) {
    throw new TekonDomainError(
      'BUDGET_IDENTITY_CONFLICT',
      `BUDGET_IDENTITY_CONFLICT: 引擎任务顶层 driver ('${topDriverRaw}') 与 payload.driver ('${payloadDriverRaw}') 冲突。`,
      400,
    );
  }
  const enqueueIdentity = resolveEffectivePricingIdentity({
    jobDriver: topDriverRaw ?? payloadDriverRaw ?? undefined,
    jobPayloadModel: sanitizedPayload.model,
  });
  if (enqueueIdentity.invalid) {
    throw new TekonDomainError(
      'BUDGET_INVALID_IDENTITY',
      'BUDGET_INVALID_IDENTITY: 任务载荷中的 driver/model 格式非法。',
      400,
    );
  }
  const driver = enqueueIdentity.driver;
  if (driver) {
    sanitizedPayload.driver = driver;
  }
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const queueDeadlineAt = new Date(nowMs + queueTtlMs).toISOString();
  const id = `wjob_${randomUUID().slice(0, 12)}`;
  const payloadJson = JSON.stringify(sanitizedPayload);
  const reqCaps = [...new Set(input.requiresCapabilities ?? [])];
  const approved = input.crossBoundaryApproved === true;
  const approvedWorkerId = approved ? (input.approvedWorkerId ?? canonicalTargetWorkerId ?? null) : null;

  const tx = db.transaction(() => {
    const dup = db
      .prepare('select * from hub_worker_jobs where dispatch_key = ?')
      .get(dispatchKey) as Record<string, unknown> | undefined;
    if (dup) {
      return { job: mapJobRow(dup), created: false };
    }

    db.prepare(
      `insert into hub_worker_jobs
        (id, project_id, run_id, node_id, request_id, job_kind, driver, target_worker_id,
         requires_capabilities_json, requires_write, target_os,
         cross_boundary_approved, approved_worker_id, approved_trust_zone, approved_attempt,
         status, payload_json, internal_handoff_token, attempt,
         queue_ttl_ms, queue_deadline_at, no_progress_timeout_ms,
         writeback_required, writeback_source_commit, writeback_write_scope_json, writeback_attempt_generation,
         managed_by, legacy_migrated, workspace_db_id, owner_workspace_db_id,
         anchor_committed, dispatch_key, placement_json, required_labels_json,
         expected_run_execution_epoch, verified_write_scope_sha256,
         created_by_principal_id, created_at, updated_at)
       values (?, ?, ?, ?, null, 'node_exec', ?, ?, ?, ?, ?, ?, ?, null, ?, 'queued', ?, null, 1, ?, ?, ?, ?, ?, ?, ?, 'engine', 0, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.projectId,
      input.runId,
      input.nodeId,
      driver,
      canonicalTargetWorkerId,
      JSON.stringify(reqCaps),
      input.requiresWrite ? 1 : 0,
      canonicalTargetOs,
      approved ? 1 : 0,
      approvedWorkerId,
      approved ? 1 : null,
      payloadJson,
      queueTtlMs,
      queueDeadlineAt,
      noProgressTimeoutMs,
      writebackRequired ? 1 : 0,
      writebackSourceCommit,
      normalizedWriteScope.length > 0 ? JSON.stringify(normalizedWriteScope) : null,
      input.attemptGeneration,
      input.workspaceDbId,
      input.workspaceDbId,
      dispatchKey,
      JSON.stringify(canonicalPlacement),
      requiredLabels.length > 0 ? JSON.stringify(requiredLabels) : null,
      input.expectedRunExecutionEpoch,
      input.verifiedWriteScopeSha256 ?? null,
      input.actor.id,
      nowIso,
      nowIso,
    );

    const reqApproval =
      !approved &&
      computeWorkerAttemptApprovalRequired(
        db,
        {
          targetWorkerId: canonicalTargetWorkerId,
          requiresWrite: Boolean(input.requiresWrite),
        },
        input.hubTrustZone,
      );
    upsertWorkerJobAttemptOnEnqueueInTx(db, {
      jobId: id,
      attempt: 1,
      requiresApproval: reqApproval,
      queueTtlMs,
      nowIso,
    });

    appendHubAuditEvent(db, {
      type: 'hub.worker.engine_job_enqueued',
      principalId: input.actor.id,
      principalKind: input.actor.kind,
      projectId: input.projectId,
      payload: {
        jobId: id,
        runId: input.runId,
        nodeId: input.nodeId,
        dispatchKey,
        attemptGeneration: input.attemptGeneration,
        placementMode: input.placement.mode,
        targetWorkerId: input.targetWorkerId ?? null,
        requiredLabels,
        requiresWrite: Boolean(input.requiresWrite),
        requiresApproval: reqApproval,
      },
    });
    return { job: getWorkerJob(db, id)!, created: true };
  });
  return tx.immediate();
}

export function findEngineWorkerJobByDispatchKey(
  db: TekonDatabase,
  dispatchKey: string,
): WorkerJobRecord | null {
  const row = db
    .prepare('select * from hub_worker_jobs where dispatch_key = ?')
    .get(dispatchKey) as Record<string, unknown> | undefined;
  return row ? mapJobRow(row) : null;
}

export function commitEngineWorkerJobAnchor(
  db: TekonDatabase,
  input: { jobId: string; attempt: number; nowIso?: string },
): boolean {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const tx = db.transaction(() => {
    const upd = db
      .prepare(
        `update hub_worker_jobs
         set anchor_committed = 1, updated_at = ?
         where id = ? and attempt = ? and managed_by = 'engine' and anchor_committed = 0 and status = 'queued'`,
      )
      .run(nowIso, input.jobId, input.attempt);
    return upd.changes === 1;
  });
  return tx.immediate();
}

/**
 * R17-08: Strictly cancels ONLY an unstarted, unanchored (`anchor_committed = 0, status = 'queued'`)
 * engine job and releases its `dispatch_key`, guaranteeing it can NEVER cancel a job that startup
 * recovery or another flow already anchored/claimed/started, AND never poisons same-generation resume!
 */
export function cancelUnanchoredEngineWorkerJob(
  db: TekonDatabase,
  input: { jobId: string; attempt: number; reason?: string; nowIso?: string },
): boolean {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const tx = db.transaction(() => {
    const upd = db
      .prepare(
        `update hub_worker_jobs
         set status = 'cancelled',
             dispatch_key = null,
             error_message = coalesce(error_message, ?),
             updated_at = ?
         where id = ? and attempt = ? and managed_by = 'engine' and anchor_committed = 0 and status = 'queued'`,
      )
      .run(
        input.reason ?? 'UNANCHORED_ENGINE_JOB_ABORTED: 节点未能完成项目锚定，已回收未锚定远端任务。',
        nowIso,
        input.jobId,
        input.attempt,
      );
    return upd.changes === 1;
  });
  return tx.immediate();
}

export const FROZEN_NO_DEADLINE_SENTINEL = -1;

// R14-S1: Strict valid JSON-object filter matching `sweepExpiredWorkerLeases` — corrupt or non-object
// persisted payloads NEVER throw `malformed JSON` AND NEVER get resurrected into claimable `queued` state!
const SQL_RUN_FREEZE_ELIGIBLE_PAYLOAD =
  "json_valid(j.payload_json) = 1 and json_type(j.payload_json) = 'object' and coalesce(json_extract(j.payload_json, '$.standaloneManual'), 0) != 1";

/**
 * Unified remaining-TTL calculation when freezing a queued or unstarted-leased job (R12-S2 / R13-05 / R13-S2):
 * - No-deadline jobs (`queueDeadlineAt === null`) receive `FROZEN_NO_DEADLINE_SENTINEL` (-1) so Hub claim
 *   CAS & SQLite triggers block claiming while frozen, and unfreeze preserves `queue_deadline_at = NULL`.
 * - Deadline jobs measure remaining TTL from `max(freezeRefMs, attemptCreatedMs)` and bound above by `queueTtlMs`.
 */
function computeFrozenRemainingTtlMs(input: {
  queueDeadlineAt: string | null;
  queueTtlMs: number | null;
  freezeRefMs: number;
  attemptCreatedAt?: string | null;
  jobCreatedAt?: string | null;
}): number {
  if (!input.queueDeadlineAt) {
    return FROZEN_NO_DEADLINE_SENTINEL;
  }
  const deadlineMs = Date.parse(input.queueDeadlineAt);
  if (!Number.isFinite(deadlineMs)) {
    return FROZEN_NO_DEADLINE_SENTINEL;
  }
  const parsedAttCreatedMs =
    input.attemptCreatedAt && Number.isFinite(Date.parse(input.attemptCreatedAt))
      ? Date.parse(input.attemptCreatedAt)
      : input.jobCreatedAt && Number.isFinite(Date.parse(input.jobCreatedAt))
        ? Date.parse(input.jobCreatedAt)
        : null;
  const validAttCreatedMs =
    parsedAttCreatedMs !== null && parsedAttCreatedMs <= deadlineMs ? parsedAttCreatedMs : null;
  const effectiveRefMs =
    validAttCreatedMs !== null ? Math.max(input.freezeRefMs, validAttCreatedMs) : input.freezeRefMs;
  const rawRemaining = Math.max(0, deadlineMs - effectiveRefMs);
  return typeof input.queueTtlMs === 'number' &&
    Number.isFinite(input.queueTtlMs) &&
    input.queueTtlMs > 0
    ? Math.min(rawRemaining, input.queueTtlMs)
    : rawRemaining;
}

/**
 * R20-07: Resolve the effective freeze reference timestamp for a job that may have undergone
 * partial unfreeze (`partial_unfreeze_at > freezeRefMs`) within the same continuous freeze epoch.
 * Always picks the EARLIEST reblock timestamp `>= partial_unfreeze_at` across all freeze outbox rows
 * in the epoch so repeated pauses without an intervening unfreeze NEVER advance the clock or drain TTL!
 */
function resolveEffectiveFreezeRefMs(input: {
  freezeRefMs: number;
  partialUnfreezeAt: string | null | undefined;
  reblockAtIso?: string | null;
  reblockCandidatesIso?: readonly string[] | null;
  nowMs: number;
}): number {
  const parsedPartialMs =
    input.partialUnfreezeAt && Number.isFinite(Date.parse(input.partialUnfreezeAt))
      ? Date.parse(input.partialUnfreezeAt)
      : null;
  if (parsedPartialMs === null || parsedPartialMs <= input.freezeRefMs) {
    return input.freezeRefMs;
  }
  let earliestAfterPartial = Infinity;
  if (input.reblockCandidatesIso && input.reblockCandidatesIso.length > 0) {
    for (const iso of input.reblockCandidatesIso) {
      const ms = Date.parse(iso);
      if (Number.isFinite(ms) && ms >= parsedPartialMs && ms < earliestAfterPartial) {
        earliestAfterPartial = ms;
      }
    }
  }
  if (input.reblockAtIso) {
    const ms = Date.parse(input.reblockAtIso);
    if (Number.isFinite(ms) && ms >= parsedPartialMs && ms < earliestAfterPartial) {
      earliestAfterPartial = ms;
    }
  }
  if (Number.isFinite(earliestAfterPartial)) {
    return Math.min(earliestAfterPartial, input.nowMs);
  }
  return input.nowMs;
}

export function freezeQueuedWorkerJobsForRun(
  db: TekonDatabase,
  input: {
    projectId: string;
    runId: string;
    freezeEpoch: number;
    workspaceDbId?: string;
    frozenAtIso?: string | null;
    /** R18-S1: Exact timestamp when a continuous freeze cycle re-blocked after a partial unfreeze. */
    reblockAtIso?: string | null;
    /** R20-07: All reblock timestamps observed for `(runId, freezeEpoch)`; earliest `>= partial_unfreeze_at` wins. */
    reblockCandidatesIso?: readonly string[] | null;
    /** R14-03: When true (Run paused solely on `awaiting_external`), freeze `node_exec` jobs while keeping `handoff_claim` jobs claimable! */
    excludeHandoffClaims?: boolean;
    nowMs?: number;
  },
): string[] {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const parsedFrozenMs =
    input.frozenAtIso && Number.isFinite(Date.parse(input.frozenAtIso))
      ? Date.parse(input.frozenAtIso)
      : null;
  const freezeRefMs = parsedFrozenMs !== null ? Math.min(parsedFrozenMs, nowMs) : nowMs;
  const kindFilterSql = input.excludeHandoffClaims ? "and j.job_kind != 'handoff_claim'" : '';
  const tx = db.transaction(() => {
    const wsFilterSql = input.workspaceDbId ? 'and owner_workspace_db_id = ?' : '';
    const wsParams = input.workspaceDbId ? [input.workspaceDbId] : [];
    const rows = db
      .prepare(
        `select j.id, j.attempt, j.queue_deadline_at, j.queue_ttl_ms,
                j.created_at as job_created_at, a.created_at as attempt_created_at,
                a.partial_unfreeze_at as partial_unfreeze_at
         from hub_worker_jobs j
         left join hub_worker_job_attempts a on a.job_id = j.id and a.attempt = j.attempt
         where j.project_id = ? and j.run_id = ?
           and ${SQL_RUN_FREEZE_ELIGIBLE_PAYLOAD}
           ${kindFilterSql}
           ${wsFilterSql}
           and j.status = 'queued'
           and j.queue_ttl_remaining_ms is null
           and (a.unfrozen_after_epoch is null or a.unfrozen_after_epoch < ?)`,
      )
      .all(input.projectId, input.runId, ...wsParams, input.freezeEpoch) as Array<{
      id: string;
      attempt: number;
      queue_deadline_at: string | null;
      queue_ttl_ms: number | null;
      job_created_at: string | null;
      attempt_created_at: string | null;
      partial_unfreeze_at: string | null;
    }>;
    const frozenIds: string[] = [];
    for (const r of rows) {
      // R12-S2 / R13-05 / R16-S2 / R20-07: Unified remaining TTL computation using the earliest
      // reblock timestamp >= `partial_unfreeze_at` so repeated pauses in the same continuous freeze
      // cycle NEVER advance the clock or drain finite TTL!
      const effectiveFreezeRefMs = resolveEffectiveFreezeRefMs({
        freezeRefMs,
        partialUnfreezeAt: r.partial_unfreeze_at,
        reblockAtIso: input.reblockAtIso,
        reblockCandidatesIso: input.reblockCandidatesIso,
        nowMs,
      });
      const remaining = computeFrozenRemainingTtlMs({
        queueDeadlineAt: r.queue_deadline_at,
        queueTtlMs: r.queue_ttl_ms,
        freezeRefMs: effectiveFreezeRefMs,
        attemptCreatedAt: r.attempt_created_at,
        jobCreatedAt: r.job_created_at,
      });
      const upd = db
        .prepare(
          `update hub_worker_jobs
           set queue_ttl_remaining_ms = ?, updated_at = ?
           where id = ? and attempt = ? and status = 'queued' and queue_ttl_remaining_ms is null`,
        )
        .run(remaining, nowIso, r.id, r.attempt);
      if (upd.changes === 1) {
        db.prepare(
          `update hub_worker_job_attempts
           set frozen_in_epoch = ?, updated_at = ?
           where job_id = ? and attempt = ?`,
        ).run(input.freezeEpoch, nowIso, r.id, r.attempt);
        frozenIds.push(r.id);
      }
    }

    // Cross-epoch convergence (R3-01): safely adopt ANY already-frozen queued jobs from an earlier
    // epoch (e.g., previous unfreeze outbox was delayed before a new freeze epoch started),
    // preserving their exact `queue_ttl_remaining_ms` while advancing `frozen_in_epoch`!
    const alreadyFrozenRows = db
      .prepare(
        `select j.id, j.attempt
         from hub_worker_jobs j
         left join hub_worker_job_attempts a on a.job_id = j.id and a.attempt = j.attempt
         where j.project_id = ? and j.run_id = ?
           and ${SQL_RUN_FREEZE_ELIGIBLE_PAYLOAD}
           ${kindFilterSql}
           ${wsFilterSql}
           and j.status = 'queued' and j.queue_ttl_remaining_ms is not null
           and (a.frozen_in_epoch is null or a.frozen_in_epoch < ?)
           and (a.unfrozen_after_epoch is null or a.unfrozen_after_epoch < ?)`,
      )
      .all(input.projectId, input.runId, ...wsParams, input.freezeEpoch, input.freezeEpoch) as Array<{
      id: string;
      attempt: number;
    }>;
    for (const af of alreadyFrozenRows) {
      db.prepare(
        `update hub_worker_job_attempts
         set frozen_in_epoch = ?, updated_at = ?
         where job_id = ? and attempt = ?`,
      ).run(input.freezeEpoch, nowIso, af.id, af.attempt);
      frozenIds.push(af.id);
    }

    // R4-01 / R13-S1 / R13-S2: If Hub's periodic queue-TTL sweeper prematurely expired a queued job AFTER Project had
    // already persisted `queue_freeze_since_at` (before the delayed freeze outbox arrived),
    // restore it to `queued` with guarded JSON parsing and unified bounded remaining TTL!
    const prematurelyExpiredRows = db
      .prepare(
        `select j.id, j.attempt, j.queue_deadline_at, j.queue_ttl_ms,
                j.created_at as job_created_at, a.created_at as attempt_created_at,
                a.partial_unfreeze_at as partial_unfreeze_at
         from hub_worker_jobs j
         left join hub_worker_job_attempts a on a.job_id = j.id and a.attempt = j.attempt
         where j.project_id = ? and j.run_id = ?
           and ${SQL_RUN_FREEZE_ELIGIBLE_PAYLOAD}
           ${kindFilterSql}
           ${wsFilterSql}
           and j.status = 'needs_worker_attention'
           and j.attention_reason = 'queue_ttl_expired'
           and j.queue_ttl_remaining_ms is null
           and j.queue_deadline_at is not null
           and (a.frozen_in_epoch is null or a.frozen_in_epoch < ?)
           and (a.unfrozen_after_epoch is null or a.unfrozen_after_epoch < ?)`,
      )
      .all(input.projectId, input.runId, ...wsParams, input.freezeEpoch, input.freezeEpoch) as Array<{
      id: string;
      attempt: number;
      queue_deadline_at: string;
      queue_ttl_ms: number | null;
      job_created_at: string | null;
      attempt_created_at: string | null;
      partial_unfreeze_at: string | null;
    }>;
    for (const pe of prematurelyExpiredRows) {
      const deadlineMs = Date.parse(pe.queue_deadline_at);
      // R17-S1 / R20-07: If the job was already partially unfrozen AFTER `freezeRefMs`, use the
      // earliest reblock timestamp >= `partial_unfreeze_at` (never resurrecting expired live windows
      // and never letting redundant later pauses drain remaining TTL!).
      const peFreezeRefMs = resolveEffectiveFreezeRefMs({
        freezeRefMs,
        partialUnfreezeAt: pe.partial_unfreeze_at,
        reblockAtIso: input.reblockAtIso,
        reblockCandidatesIso: input.reblockCandidatesIso,
        nowMs,
      });
      if (!Number.isFinite(deadlineMs) || deadlineMs <= peFreezeRefMs) continue;
      const remaining = computeFrozenRemainingTtlMs({
        queueDeadlineAt: pe.queue_deadline_at,
        queueTtlMs: pe.queue_ttl_ms,
        freezeRefMs: peFreezeRefMs,
        attemptCreatedAt: pe.attempt_created_at,
        jobCreatedAt: pe.job_created_at,
      });
      if (remaining <= 0) continue;
      const restore = db
        .prepare(
          `update hub_worker_jobs
           set status = 'queued',
               attention_reason = null,
               error_message = null,
               queue_ttl_remaining_ms = ?,
               updated_at = ?
           where id = ? and attempt = ? and status = 'needs_worker_attention' and attention_reason = 'queue_ttl_expired'`,
        )
        .run(remaining, nowIso, pe.id, pe.attempt);
      if (restore.changes === 1) {
        db.prepare(
          `update hub_worker_job_attempts
           set diagnostic_code = null, frozen_in_epoch = ?, updated_at = ?
           where job_id = ? and attempt = ?`,
        ).run(input.freezeEpoch, nowIso, pe.id, pe.attempt);
        frozenIds.push(pe.id);
      }
    }

    return frozenIds;
  });
  return tx.immediate();
}

export function unfreezeQueuedWorkerJobsForRun(
  db: TekonDatabase,
  input: {
    projectId: string;
    runId: string;
    freezeEpoch: number;
    workspaceDbId?: string;
    frozenAtIso?: string | null;
    /** R21-08: All `reblockAtIso` candidates in `(runId, freezeEpoch)` for missed-freeze compensation after partial unfreeze! */
    reblockCandidatesIso?: readonly string[] | null;
    /** R14-02: When true (Run returned to `awaiting_external`), unfreeze ONLY `handoff_claim` jobs while keeping `node_exec` siblings frozen! */
    onlyHandoffClaims?: boolean;
    nowMs?: number;
  },
): string[] {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const parsedFrozenMs =
    input.frozenAtIso && Number.isFinite(Date.parse(input.frozenAtIso))
      ? Math.min(Date.parse(input.frozenAtIso), nowMs)
      : null;
  const kindFilterSql = input.onlyHandoffClaims ? "and j.job_kind = 'handoff_claim'" : '';
  const tx = db.transaction(() => {
    const wsFilterSql = input.workspaceDbId ? 'and j.owner_workspace_db_id = ?' : '';
    const wsParams = input.workspaceDbId ? [input.workspaceDbId] : [];
    const rows = db
      .prepare(
        `select j.id, j.attempt, j.queue_ttl_remaining_ms
         from hub_worker_jobs j
         left join hub_worker_job_attempts a on a.job_id = j.id and a.attempt = j.attempt
         where j.project_id = ? and j.run_id = ?
           and ${SQL_RUN_FREEZE_ELIGIBLE_PAYLOAD}
           ${kindFilterSql}
           ${wsFilterSql}
           and j.status = 'queued' and j.queue_ttl_remaining_ms is not null
           and (a.frozen_in_epoch is null or a.frozen_in_epoch <= ?)`,
      )
      .all(input.projectId, input.runId, ...wsParams, input.freezeEpoch) as Array<{
      id: string;
      attempt: number;
      queue_ttl_remaining_ms: number;
    }>;
    const unfrozenIds: string[] = [];
    const alreadyUnfrozenInPass = new Set<string>();
    for (const r of rows) {
      const rem = Number(r.queue_ttl_remaining_ms);
      if (rem === FROZEN_NO_DEADLINE_SENTINEL || rem < 0) {
        // R13-05 / R13-S2 / R14-02: Unfreeze a no-deadline job cleanly while preserving `queue_deadline_at = NULL`!
        // When `onlyHandoffClaims` is true (partial unfreeze on returning to `awaiting_external` within the same
        // freeze_epoch), clear `frozen_in_epoch` WITHOUT advancing `unfrozen_after_epoch` so a subsequent
        // blocking pause (`user_pause` / `askHuman`) in the same epoch can re-freeze it cleanly!
        const updNoDeadline = db
          .prepare(
            `update hub_worker_jobs
             set queue_ttl_remaining_ms = null, updated_at = ?
             where id = ? and attempt = ? and status = 'queued' and queue_ttl_remaining_ms is not null`,
          )
          .run(nowIso, r.id, r.attempt);
        if (updNoDeadline.changes === 1) {
          if (input.onlyHandoffClaims) {
            db.prepare(
              `update hub_worker_job_attempts
               set frozen_in_epoch = null, updated_at = ?
               where job_id = ? and attempt = ?`,
            ).run(nowIso, r.id, r.attempt);
          } else {
            db.prepare(
              `update hub_worker_job_attempts
               set unfrozen_after_epoch = ?, updated_at = ?
               where job_id = ? and attempt = ?`,
            ).run(input.freezeEpoch, nowIso, r.id, r.attempt);
          }
          unfrozenIds.push(r.id);
        }
        continue;
      }
      if (rem === 0) {
        // Already expired before freeze -> transition directly to needs_worker_attention instead of resurrecting!
        db.prepare(
          `update hub_worker_jobs
           set status = 'needs_worker_attention',
               attention_reason = 'queue_ttl_expired',
               queue_ttl_remaining_ms = null,
               error_message = 'WORKER_PIN_QUEUE_TIMEOUT: 排队时限在冻结前已耗尽，已转为待人工处理。',
               updated_at = ?
           where id = ? and attempt = ? and status = 'queued' and queue_ttl_remaining_ms is not null`,
        ).run(nowIso, r.id, r.attempt);
        db.prepare(
          `update hub_worker_job_attempts
           set diagnostic_code = 'queue_ttl_expired', updated_at = ?
           where job_id = ? and attempt = ?`,
        ).run(nowIso, r.id, r.attempt);
        continue;
      }
      const newDeadlineIso = new Date(nowMs + rem).toISOString();
      const upd = db
        .prepare(
          `update hub_worker_jobs
           set queue_ttl_remaining_ms = null, queue_deadline_at = ?, updated_at = ?
           where id = ? and attempt = ? and status = 'queued' and queue_ttl_remaining_ms is not null`,
        )
        .run(newDeadlineIso, nowIso, r.id, r.attempt);
      if (upd.changes === 1) {
        if (input.onlyHandoffClaims) {
          db.prepare(
            `update hub_worker_job_attempts
             set frozen_in_epoch = null,
                 partial_unfreeze_at = ?,
                 claimed_queue_remaining_ms = null,
                 updated_at = ?
             where job_id = ? and attempt = ?`,
          ).run(nowIso, nowIso, r.id, r.attempt);
        } else {
          db.prepare(
            `update hub_worker_job_attempts
             set unfrozen_after_epoch = ?,
                 partial_unfreeze_at = null,
                 claimed_queue_remaining_ms = null,
                 updated_at = ?
             where job_id = ? and attempt = ?`,
          ).run(input.freezeEpoch, nowIso, r.id, r.attempt);
        }
        alreadyUnfrozenInPass.add(r.id);
        unfrozenIds.push(r.id);
      }
    }

    // R5-01 / R6-01 / R16-S2 / R21-08: If the freeze outbox for this cycle (OR a post-partial-unfreeze
    // re-pause within this cycle!) was NEVER delivered before answer/resume/expiry/restart, directly compensate
    // TTL from the authoritative freeze reference (`frozenAtIso` on initial freeze, OR the earliest
    // `reblockCandidatesIso > partial_unfreeze_at` when already partially unfrozen!) ONLY for jobs & attempts
    // that existed at that freeze reference. Replay remains 100% idempotent because `partial_unfreeze_at`
    // advances to `nowIso` (making all earlier reblock candidates `<= partial_unfreeze_at`)!
    if (parsedFrozenMs !== null && input.frozenAtIso) {
      const missedFreezeRows = db
        .prepare(
          `select j.id, j.attempt, j.status, j.queue_deadline_at, j.queue_ttl_ms,
                  j.created_at as job_created_at, a.created_at as attempt_created_at,
                  a.partial_unfreeze_at as partial_unfreeze_at
           from hub_worker_jobs j
           left join hub_worker_job_attempts a on a.job_id = j.id and a.attempt = j.attempt
           where j.project_id = ? and j.run_id = ?
             and ${SQL_RUN_FREEZE_ELIGIBLE_PAYLOAD}
             ${kindFilterSql}
             ${wsFilterSql}
             and j.queue_ttl_remaining_ms is null
             and j.queue_deadline_at is not null
             and (
               j.status = 'queued'
               or (j.status = 'needs_worker_attention' and j.attention_reason = 'queue_ttl_expired')
             )
             and (a.unfrozen_after_epoch is null or a.unfrozen_after_epoch < ?)`,
        )
        .all(
          input.projectId,
          input.runId,
          ...wsParams,
          input.freezeEpoch,
        ) as Array<{
        id: string;
        attempt: number;
        status: string;
        queue_deadline_at: string;
        queue_ttl_ms: number | null;
        job_created_at: string | null;
        attempt_created_at: string | null;
        partial_unfreeze_at: string | null;
      }>;
      for (const mf of missedFreezeRows) {
        // R15-S2: Never double-compensate a finite-TTL job that Loop 1 already unfroze in this pass!
        if (alreadyUnfrozenInPass.has(mf.id)) continue;
        const parsedPartialMs =
          mf.partial_unfreeze_at && Number.isFinite(Date.parse(mf.partial_unfreeze_at))
            ? Date.parse(mf.partial_unfreeze_at)
            : null;
        let missedFreezeRefMs: number | null = null;
        if (parsedPartialMs !== null && parsedPartialMs >= parsedFrozenMs) {
          // R21-08: Already partially unfrozen at `parsedPartialMs` -> ONLY compensate if a subsequent
          // re-blocking pause occurred strictly AFTER `parsedPartialMs` (using the EARLIEST such candidate)!
          let earliestAfterPartial = Infinity;
          if (input.reblockCandidatesIso && input.reblockCandidatesIso.length > 0) {
            for (const iso of input.reblockCandidatesIso) {
              const ms = Date.parse(iso);
              if (Number.isFinite(ms) && ms > parsedPartialMs && ms <= nowMs && ms < earliestAfterPartial) {
                earliestAfterPartial = ms;
              }
            }
          }
          if (Number.isFinite(earliestAfterPartial)) {
            missedFreezeRefMs = earliestAfterPartial;
          }
        } else {
          missedFreezeRefMs = parsedFrozenMs;
        }
        if (missedFreezeRefMs === null) continue;
        // Verify job & attempt ALREADY existed at `missedFreezeRefMs` (never boost newly created post-freeze jobs!)
        const jobCreatedMs =
          mf.job_created_at && Number.isFinite(Date.parse(mf.job_created_at))
            ? Date.parse(mf.job_created_at)
            : null;
        const attCreatedMs =
          mf.attempt_created_at && Number.isFinite(Date.parse(mf.attempt_created_at))
            ? Date.parse(mf.attempt_created_at)
            : null;
        if (jobCreatedMs !== null && jobCreatedMs > missedFreezeRefMs) continue;
        if (attCreatedMs !== null && attCreatedMs > missedFreezeRefMs) continue;

        const origDeadlineMs = Date.parse(mf.queue_deadline_at);
        if (!Number.isFinite(origDeadlineMs) || origDeadlineMs <= missedFreezeRefMs) continue;
        const rawRem = origDeadlineMs - missedFreezeRefMs;
        const rem =
          typeof mf.queue_ttl_ms === 'number' && Number.isFinite(mf.queue_ttl_ms) && mf.queue_ttl_ms > 0
            ? Math.min(rawRem, mf.queue_ttl_ms)
            : rawRem;
        const newDeadlineIso = new Date(nowMs + rem).toISOString();
        const updMissed = db
          .prepare(
            `update hub_worker_jobs
             set status = 'queued',
                 attention_reason = null,
                 error_message = null,
                 queue_ttl_remaining_ms = null,
                 queue_deadline_at = ?,
                 updated_at = ?
             where id = ? and attempt = ?
               and queue_ttl_remaining_ms is null
               and (status = 'queued' or (status = 'needs_worker_attention' and attention_reason = 'queue_ttl_expired'))`,
          )
          .run(newDeadlineIso, nowIso, mf.id, mf.attempt);
        if (updMissed.changes === 1) {
          if (input.onlyHandoffClaims) {
            // R15-S2 / R16-S2: Partial unfreeze records `partial_unfreeze_at` for replay idempotency
            // WITHOUT stamping `unfrozen_after_epoch` so a later blocking pause in the same freeze_epoch can re-freeze!
            db.prepare(
              `update hub_worker_job_attempts
               set diagnostic_code = case when diagnostic_code = 'queue_ttl_expired' then null else diagnostic_code end,
                   frozen_in_epoch = null,
                   partial_unfreeze_at = ?,
                   claimed_queue_remaining_ms = null,
                   updated_at = ?
               where job_id = ? and attempt = ?`,
            ).run(nowIso, nowIso, mf.id, mf.attempt);
          } else {
            db.prepare(
              `update hub_worker_job_attempts
               set diagnostic_code = case when diagnostic_code = 'queue_ttl_expired' then null else diagnostic_code end,
                   frozen_in_epoch = coalesce(frozen_in_epoch, ?),
                   unfrozen_after_epoch = ?,
                   partial_unfreeze_at = null,
                   claimed_queue_remaining_ms = null,
                   updated_at = ?
               where job_id = ? and attempt = ?`,
            ).run(input.freezeEpoch, input.freezeEpoch, nowIso, mf.id, mf.attempt);
          }
          unfrozenIds.push(mf.id);
        }
      }
    }

    return unfrozenIds;
  });
  return tx.immediate();
}

export function getWorkerJob(db: TekonDatabase, jobId: string): WorkerJobRecord | null {
  const row = db
    .prepare('select * from hub_worker_jobs where id = ?')
    .get(jobId) as Record<string, unknown> | undefined;
  return row ? mapJobRow(row) : null;
}

export function listAllWorkerJobsForRun(
  db: TekonDatabase,
  projectId: string,
  runId: string,
  options?: { workspaceDbId?: string },
): WorkerJobRecord[] {
  const wsSql = options?.workspaceDbId
    ? 'and (owner_workspace_db_id is null or owner_workspace_db_id = ?)'
    : '';
  const wsParams = options?.workspaceDbId ? [options.workspaceDbId] : [];
  const rows = db
    .prepare(
      `select * from hub_worker_jobs
       where project_id = ? and run_id = ?
         ${wsSql}
       order by created_at asc, id asc`,
    )
    .all(projectId, runId, ...wsParams) as Array<Record<string, unknown>>;
  return rows.map(mapJobRow);
}

export function listUnreconciledEngineRunKeys(
  db: TekonDatabase,
  limit = 100,
): Array<{ projectId: string; runId: string }> {
  const rows = db
    .prepare(
      `select distinct project_id, run_id
       from hub_worker_jobs
       where managed_by = 'engine'
         and (
           (status = 'queued' and anchor_committed = 0)
           or status in ('completed', 'failed', 'interrupted', 'needs_worker_attention', 'cancelled')
         )
       order by updated_at desc
       limit ?`,
    )
    .all(Math.max(1, Math.min(500, limit))) as Array<{ project_id: string; run_id: string }>;
  return rows.map((r) => ({ projectId: r.project_id, runId: r.run_id }));
}

export function listWorkerJobs(
  db: TekonDatabase,
  options: {
    projectId?: string;
    runId?: string;
    status?: WorkerJobStatus;
    limit?: number;
    viewer?: HubPrincipal;
  } = {},
): WorkerJobRecord[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (options.projectId) {
    clauses.push('project_id = ?');
    params.push(options.projectId);
  }
  if (options.runId) {
    clauses.push('run_id = ?');
    params.push(options.runId);
  }
  if (options.status) {
    clauses.push('status = ?');
    params.push(options.status);
  }
  const where = clauses.length > 0 ? `where ${clauses.join(' and ')}` : '';
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const rows = db
    .prepare(`select * from hub_worker_jobs ${where} order by created_at desc limit ?`)
    .all(...params, limit) as Array<Record<string, unknown>>;
  const jobs = rows.map(mapJobRow);
  const viewer = options.viewer;
  // P0-03: Only TRUE Hub Global Admin skips project filtering (legacy single-repo sessions stay pinned!).
  if (!viewer || (isHubGlobalAdmin(viewer) && !viewer.id.startsWith('prn_legacy_'))) {
    return jobs;
  }
  return jobs.filter((j) => canAccessProject(viewer, j.projectId));
}

/**
 * P0-05: Binds cross-boundary approval explicitly to `(targetWorkerId | trustZone, attempt)`!
 */
export function approveCrossBoundaryWorkerJob(
  db: TekonDatabase,
  jobId: string,
  actor: HubPrincipal,
  options: {
    targetWorkerId?: string;
    trustZone?: string;
    expectedAttempt?: number;
    expectedNodeAttemptGeneration?: number;
  } = {},
): WorkerJobRecord {
  if (actor.kind === 'worker' || (!hasScope(actor, 'approve') && !hasScope(actor, 'admin'))) {
    throw new Error('FORBIDDEN: 需要 approve 或 admin 权限批准跨信任边界任务。');
  }
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    const job = getWorkerJob(db, jobId);
    if (!job) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (!canAccessProject(actor, job.projectId)) {
      throw new Error('FORBIDDEN: 无权操作该项目下的远端任务。');
    }
    if (job.status !== 'queued') {
      throw new Error(`WORKER_JOB_STATE_INVALID: 仅 queued 任务可批准跨边界执行（当前 ${job.status}）。`);
    }

    // M4-G4 Engine 3-element approval binding:
    // Engine jobs MUST explicitly bind (expectedAttempt, expectedNodeAttemptGeneration, explicit targetWorkerId | trustZone)!
    const optWorker = options.targetWorkerId?.trim() || null;
    const optZone = options.trustZone?.trim() || null;
    if (optWorker && optZone) {
      throw new Error(
        'INVALID_APPROVAL_SCOPE: 不能同时指定 targetWorkerId 与 trustZone，请选择 Worker 级或信任域级审批。',
      );
    }
    if (job.managedBy === 'engine') {
      if (options.expectedAttempt === undefined || options.expectedNodeAttemptGeneration === undefined) {
        throw new TekonDomainError(
          'ENGINE_APPROVAL_BINDING_REQUIRED',
          'ENGINE_APPROVAL_BINDING_REQUIRED: 引擎远端审批必须显式提供 expectedAttempt 与 expectedNodeAttemptGeneration。',
          400,
        );
      }
      if (!optWorker && !optZone) {
        throw new TekonDomainError(
          'ENGINE_APPROVAL_TARGET_REQUIRED',
          'ENGINE_APPROVAL_TARGET_REQUIRED: 引擎远端审批必须显式指定 targetWorkerId 或 trustZone。',
          400,
        );
      }
      if (options.expectedAttempt !== job.attempt) {
        throw new TekonDomainError(
          'APPROVAL_ATTEMPT_STALE',
          `APPROVAL_ATTEMPT_STALE: 审批尝试次已过期（期望 ${options.expectedAttempt}，当前 ${job.attempt}）。`,
          409,
        );
      }
      if (options.expectedNodeAttemptGeneration !== job.writebackAttemptGeneration) {
        throw new TekonDomainError(
          'APPROVAL_GENERATION_STALE',
          `APPROVAL_GENERATION_STALE: 审批节点代次已过期（期望 ${options.expectedNodeAttemptGeneration}，当前 ${job.writebackAttemptGeneration ?? 'null'}）。`,
          409,
        );
      }
      if (job.targetWorkerId && optWorker && optWorker !== job.targetWorkerId) {
        throw new TekonDomainError(
          'APPROVAL_TARGET_CONFLICT',
          `APPROVAL_TARGET_CONFLICT: 审批目标 Worker '${optWorker}' 与任务绑定目标 '${job.targetWorkerId}' 冲突。`,
          409,
        );
      }
      if (job.targetWorkerId && !optWorker && optZone) {
        const boundW = getHubWorker(db, job.targetWorkerId);
        if (!boundW || boundW.trustZone !== optZone) {
          throw new TekonDomainError(
            'APPROVAL_TARGET_CONFLICT',
            `APPROVAL_TARGET_CONFLICT: 审批信任域 '${optZone}' 与任务绑定 Worker '${job.targetWorkerId}' 所属信任域不一致。`,
            409,
          );
        }
      }
    } else {
      if (options.expectedAttempt !== undefined && options.expectedAttempt !== job.attempt) {
        throw new TekonDomainError(
          'APPROVAL_ATTEMPT_STALE',
          `APPROVAL_ATTEMPT_STALE: 审批尝试次已过期（期望 ${options.expectedAttempt}，当前 ${job.attempt}）。`,
          409,
        );
      }
    }

    let bindWorkerId: string | null = null;
    let bindTrustZone: string | null = null;
    if (optWorker || (!optZone && job.targetWorkerId)) {
      bindWorkerId = optWorker ?? job.targetWorkerId;
      const w = bindWorkerId ? getHubWorker(db, bindWorkerId) : null;
      if (!w || w.revokedAt) {
        throw new Error(`WORKER_NOT_FOUND: 审批目标 Worker '${bindWorkerId}' 不存在或已吊销。`);
      }
      if (!w.projectIds.includes('*') && !w.projectIds.includes(job.projectId)) {
        throw new Error(`FORBIDDEN: 目标 Worker '${bindWorkerId}' 未被授权访问项目 '${job.projectId}'。`);
      }
      // Enforce full protocol, OS, capability & label eligibility on approval (unified with poll/start! A4-MF-16)
      const protoCheck = workerSatisfiesRequest(
        db,
        w,
        {
          projectId: job.projectId,
          driver: job.driver ?? undefined,
          requiresCapabilities: job.requiresCapabilities,
          requiresWrite: job.requiresWrite,
          writebackRequired: job.writebackRequired,
          targetOs: job.targetOs ?? undefined,
          requiredLabels: job.requiredLabels,
          requireExecutionTokenV1: true,
        },
      );
      if (!protoCheck.ok) {
        throw new TekonDomainError(
          'APPROVAL_TARGET_INELIGIBLE',
          `APPROVAL_TARGET_INELIGIBLE: 目标 Worker '${w.name}' 不满足任务协议或能力要求 (${protoCheck.reason})。`,
          409,
        );
      }
      if (job.requiredLabels.length > 0) {
        const wLabels = new Set(normalizePlacementLabels(w.capabilities.labels ?? []));
        for (const reqLbl of job.requiredLabels) {
          if (!wLabels.has(reqLbl)) {
            throw new TekonDomainError(
              'APPROVAL_TARGET_LABEL_MISMATCH',
              `APPROVAL_TARGET_LABEL_MISMATCH: 目标 Worker '${w.name}' 缺少必需标签 '${reqLbl}'。`,
              409,
            );
          }
        }
      }
      bindTrustZone = null; // Strictly bound to this single Worker — NEVER widened to the whole trustZone!
    } else {
      bindTrustZone = optZone ?? 'remote-worker';
      if (!SAFE_TRUST_ZONE_RE.test(bindTrustZone)) {
        throw new Error(`INVALID_TRUST_ZONE: 非法信任域标识 '${bindTrustZone}'。`);
      }
      bindWorkerId = null;
    }

    db.prepare(
      `update hub_worker_jobs
       set cross_boundary_approved = 1,
           approved_worker_id = ?,
           approved_trust_zone = ?,
           approved_attempt = ?,
           updated_at = ?
       where id = ? and status = 'queued'`,
    ).run(bindWorkerId, bindTrustZone, job.attempt, nowIso, jobId);

    appendHubAuditEvent(db, {
      type: 'hub.worker.job_cross_boundary_approved',
      principalId: actor.id,
      principalKind: actor.kind,
      projectId: job.projectId,
      payload: {
        jobId,
        runId: job.runId,
        nodeId: job.nodeId,
        approvedWorkerId: bindWorkerId,
        approvedTrustZone: bindTrustZone,
        approvedAttempt: job.attempt,
      },
    });
    return getWorkerJob(db, jobId)!;
  });
  return tx.immediate();
}

/**
 * Atomic IMMEDIATE job claim by an outbound Worker:
 * - P0-01: Signs ALL security-relevant fields into `WorkerJobEnvelope`
 * - P0-05: Dynamically re-evaluates Hub-authoritative `worker.trustZone` inside the claim tx!
 * - P1-13: Filters by Worker's project scope and paginates past non-matching jobs (zero starvation!)
 */
export function claimNextWorkerJob(
  db: TekonDatabase,
  input: {
    workerId: string;
    principalId: string;
    leaseTtlMs?: number;
    userHome?: string;
    hubTrustZone?: string;
    nowMs?: number;
  },
): ClaimedWorkerJob | null {
  const signingKey = ensureHubWorkerSigningKeyPair({ userHome: input.userHome });
  const leaseTtlMs = Math.max(5_000, Math.min(300_000, input.leaseTtlMs ?? DEFAULT_WORKER_LEASE_TTL_MS));

  const tx = db.transaction(() => {
    const now = input.nowMs ?? Date.now();
    const nowIso = new Date(now).toISOString();
    const leaseExpiresAt = new Date(now + leaseTtlMs).toISOString();
    assertPrincipalActiveInDb(db, input.principalId, now);
    const worker = getHubWorker(db, input.workerId);
    if (!worker || worker.revokedAt) {
      throw new Error('WORKER_NOT_FOUND: Worker 不存在或已被吊销。');
    }
    if (worker.principalId !== input.principalId) {
      throw new Error('FORBIDDEN: 令牌身份与请求 Worker ID 不匹配。');
    }
    if (worker.status !== 'online' || Date.parse(worker.leaseExpiresAt) <= now) {
      return null;
    }
    if (worker.activeJobs >= worker.maxConcurrency) {
      return null;
    }

    // P1-13: Narrow SQL by worker's authorized projectIds + readOnly/OS pre-filters and use
    // starvation-free keyset pagination (NO 2,000-row cap!) so unmatchable jobs never starve later jobs!
    const hasWildcard = worker.projectIds.includes('*');
    if (!hasWildcard && worker.projectIds.length === 0) return null;

    const projectFilterSql = hasWildcard
      ? ''
      : `and project_id in (${worker.projectIds.map(() => '?').join(', ')})`;
    const readOnlyFilterSql = worker.policySummary.readOnly ? 'and requires_write = 0' : '';
    const baseParams: unknown[] = [
      worker.id,
      worker.os.toLowerCase(),
      ...(hasWildcard ? [] : worker.projectIds),
    ];

    const pageSize = 100;
    let cursorCreatedAt: string | null = null;
    let cursorId: string | null = null;
    for (;;) {
      const cursorSql =
        cursorCreatedAt !== null && cursorId !== null
          ? 'and (created_at > ? or (created_at = ? and id > ?))'
          : '';
      const cursorParams =
        cursorCreatedAt !== null && cursorId !== null
          ? [cursorCreatedAt, cursorCreatedAt, cursorId]
          : [];
      const candidates = db
        .prepare(
          `select * from hub_worker_jobs
           where status = 'queued'
             and anchor_committed = 1
             and queue_ttl_remaining_ms is null
             and (queue_deadline_at is null or queue_deadline_at > ?)
             and (target_worker_id is null or target_worker_id = ?)
             and (target_os is null or lower(target_os) = ?)
             ${readOnlyFilterSql}
             ${projectFilterSql}
             ${cursorSql}
           order by created_at asc, id asc
           limit ?`,
        )
        .all(nowIso, ...baseParams, ...cursorParams, pageSize) as Array<Record<string, unknown>>;

      if (candidates.length === 0) return null;

      for (const row of candidates) {
        const job = mapJobRow(row);
        if (job.writebackWriteScopeCorrupted || job.placementCorrupted || job.requiredLabelsCorrupted) {
          // Never allow a job with corrupted frozen writeScope/placement/requiredLabels to be claimed!
          continue;
        }
        const check = workerSatisfiesRequest(
          db,
          worker,
          {
            projectId: job.projectId,
            requiresCapabilities: job.requiresCapabilities,
            requiredLabels: job.requiredLabels,
            requireExecutionTokenV1: true,
            requiresWrite: job.requiresWrite,
            targetOs: job.targetOs ?? undefined,
            driver: job.driver ?? undefined,
            writebackRequired: job.writebackRequired,
            noProgressTimeoutMs: job.noProgressTimeoutMs,
            requiresProgress:
              job.payload.requiresProgress === true || job.noProgressTimeoutMs > 0,
          },
          now,
        );
        if (!check.ok) continue;

        // P0-05: Dynamically verify cross-trust-boundary approval inside the claim tx!
        // Worker-level approval (`approvedWorkerId !== null`) ONLY authorizes that exact Worker!
        const crossBoundary = isCrossTrustBoundaryWorker(worker, {
          requiresWrite: job.requiresWrite,
          hubTrustZone: input.hubTrustZone,
        });
        if (crossBoundary) {
          const attemptMatch = job.approvedAttempt === job.attempt;
          const scopeMatch =
            job.approvedWorkerId !== null
              ? job.approvedWorkerId === worker.id
              : job.approvedTrustZone !== null && job.approvedTrustZone === worker.trustZone;
          if (!job.crossBoundaryApproved || !attemptMatch || !scopeMatch) {
            continue;
          }
        }

        const leaseId = `lease_${randomBytes(12).toString('hex')}`;
        const envelope: WorkerJobEnvelope = {
          version: 1,
          jobId: job.id,
          workerId: worker.id,
          projectId: job.projectId,
          runId: job.runId,
          nodeId: job.nodeId,
          requestId: job.requestId,
          jobKind: job.jobKind,
          driver: job.driver,
          targetOs: job.targetOs,
          requiresCapabilities: [...job.requiresCapabilities],
          leaseId,
          attempt: job.attempt,
          requiresWrite: job.requiresWrite,
          issuedAt: nowIso,
          expiresAt: leaseExpiresAt,
          payloadSha256: computePayloadSha256(job.payloadJson),
        };
        const signatureBase64Url = signWorkerJobEnvelope(envelope, signingKey.privateKeyPem);

        const claimed = db
          .prepare(
            `update hub_worker_jobs
             set status = 'leased', assigned_worker_id = ?, lease_id = ?, lease_expires_at = ?,
                 envelope_signature = ?, updated_at = ?
             where id = ? and status = 'queued'
               and anchor_committed = 1
               and queue_ttl_remaining_ms is null
               and (queue_deadline_at is null or queue_deadline_at > ?)`,
          )
          .run(worker.id, leaseId, leaseExpiresAt, signatureBase64Url, nowIso, job.id, nowIso);
        if (claimed.changes !== 1) continue;

        // R15-04: Snapshot actual remaining queue TTL at claim time so a later question/pause requeue
        // never subtracts leased time from queue TTL (even if queue_deadline_at passes while leased!).
        let claimedQueueRemainingMs = FROZEN_NO_DEADLINE_SENTINEL;
        if (job.queueDeadlineAt) {
          const parsedClaimDl = Date.parse(job.queueDeadlineAt);
          if (Number.isFinite(parsedClaimDl)) {
            const rawClaimRem = Math.max(1, parsedClaimDl - now);
            claimedQueueRemainingMs =
              typeof job.queueTtlMs === 'number' && Number.isFinite(job.queueTtlMs) && job.queueTtlMs > 0
                ? Math.min(rawClaimRem, job.queueTtlMs)
                : rawClaimRem;
          }
        }
        syncWorkerJobAttemptOnClaimInTx(db, {
          jobId: job.id,
          attempt: job.attempt,
          workerId: worker.id,
          leaseId,
          claimedQueueRemainingMs,
          nowIso,
        });

        db.prepare(
          `update hub_workers
           set active_jobs = active_jobs + 1, last_heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
           where id = ?`,
        ).run(nowIso, leaseExpiresAt, nowIso, worker.id);

        appendHubAuditEvent(db, {
          type: 'hub.worker.job_leased',
          principalId: worker.principalId,
          principalKind: 'worker',
          projectId: job.projectId,
          payload: {
            jobId: job.id,
            workerId: worker.id,
            leaseId,
            runId: job.runId,
            nodeId: job.nodeId,
            attempt: job.attempt,
            trustZone: worker.trustZone,
          },
        });

        return {
          jobId: job.id,
          payloadJson: job.payloadJson,
          envelope,
          signatureBase64Url,
        };
      }

      if (candidates.length < pageSize) break;
      const lastRow = candidates[candidates.length - 1]!;
      cursorCreatedAt = String(lastRow.created_at);
      cursorId = String(lastRow.id);
    }

    return null;
  });

  return tx.immediate();
}

/**
 * Marks a leased job as dispatch-admitted after project eligibility & budget reservation succeed.
 * R4-14: Acquires IMMEDIATE write lock, reads nowIso inside tx, and enforces `status = 'leased' and lease_expires_at > now`!
 */
export function markWorkerJobDispatchAdmitted(
  db: TekonDatabase,
  input: { jobId: string; attempt: number; leaseId: string; workerId: string; nowMs?: number },
): boolean {
  const tx = db.transaction(() => {
    const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
    const res = db
      .prepare(
        `update hub_worker_jobs
         set dispatch_admitted = 1, updated_at = ?
         where id = ? and attempt = ? and lease_id = ? and assigned_worker_id = ?
           and status = 'leased'
           and lease_expires_at is not null and lease_expires_at > ?`,
      )
      .run(nowIso, input.jobId, input.attempt, input.leaseId, input.workerId, nowIso);
    if (res.changes === 1) {
      markWorkerJobAttemptAdmittedInTx(db, {
        jobId: input.jobId,
        attempt: input.attempt,
        nowIso,
      });
    }
    return res.changes === 1;
  });
  return tx.immediate();
}

function expireJobIfPastLease(
  db: TekonDatabase,
  jobId: string,
  workerId: string,
  nowIso: string,
  options: {
    /** R21-05: Always bind expiry CAS strictly to the caller's `leaseId` so stale old-lease requests can NEVER expire a newer lease! */
    expectedLeaseId: string;
    /** R21-05: When true (`/renew`, `/progress`, `/artifacts`, `/handoff`, `/writeback`, `/wip`), NEVER expire an unstarted `leased` job! */
    onlyIfRunning?: boolean;
    /** R21-05: Guard preventing expiry of an unstarted `leased` job when a durable requeue outbox is still pending. */
    shouldSkipUnstartedLeaseExpiry?: () => boolean;
  },
): boolean {
  const runBody = (): boolean => {
    const wipDeadlineIso = new Date(Date.parse(nowIso) + DEFAULT_WIP_UPLOAD_WINDOW_MS).toISOString();
    const existing = getWorkerJob(db, jobId);
    if (
      !existing ||
      existing.assignedWorkerId !== workerId ||
      existing.leaseId !== options.expectedLeaseId
    ) {
      return false;
    }
    if (options.onlyIfRunning && existing.status !== 'running') {
      return false;
    }
    if (existing.status === 'leased') {
      const preAtt = readWorkerJobAttempt(db, existing.id, existing.attempt);
      const isUnstartedLease = !preAtt || Number(preAtt.executed ?? 0) !== 1;
      if (isUnstartedLease && options.shouldSkipUnstartedLeaseExpiry?.()) {
        return false;
      }
    }
    const statusClause = options.onlyIfRunning
      ? "status = 'running'"
      : "status in ('leased', 'running')";
    const res = db
      .prepare(
        `update hub_worker_jobs
         set status = 'interrupted',
             attention_reason = 'lease_expired',
             error_message = ?,
             wip_upload_deadline_at = coalesce(wip_upload_deadline_at, ?),
             updated_at = ?
         where id = ? and assigned_worker_id = ? and lease_id = ? and ${statusClause}
           and lease_expires_at is not null and lease_expires_at <= ?
           and (handoff_commit_state is null or handoff_commit_state != 'pending')
           and (writeback_commit_state is null or writeback_commit_state not in ('pending', 'project_recorded'))`,
      )
      .run(
        '任务租约已过期，安全转入 interrupted。',
        wipDeadlineIso,
        nowIso,
        jobId,
        workerId,
        options.expectedLeaseId,
        nowIso,
      );
    if (res.changes === 1) {
      // R15-06: Persist authoritative `lease_expired` diagnostic atomically alongside `interrupted`
      // so renewal-first and sweeper-first lease expiry produce identical dual-DB diagnostics!
      if (existing) {
        db.prepare(
          `update hub_worker_job_attempts
           set diagnostic_code = 'lease_expired', updated_at = ?
           where job_id = ? and attempt = ?`,
        ).run(nowIso, existing.id, existing.attempt);
      }
      db.prepare(
        `update hub_workers set active_jobs = max(0, active_jobs - 1), updated_at = ? where id = ?`,
      ).run(nowIso, workerId);
      if (existing && existing.payload.standaloneManual !== true) {
        const attExpire = readWorkerJobAttempt(db, existing.id, existing.attempt);
        const wasExecuted =
          attExpire && attExpire.executed !== null
            ? attExpire.executed === 1
            : existing.status === 'running' && existing.dispatchAdmitted;
        if (wasExecuted) {
          enqueueWorkerBudgetSettlementInTx(db, {
            idempotencyKey: `worker_job:${existing.id}:${existing.attempt}:inv1`,
            projectId: existing.projectId,
            runId: existing.runId,
            jobId: existing.id,
            attempt: existing.attempt,
            invocationId: 'inv1',
            reservationId: `wres:${existing.id}:a${existing.attempt}:inv1`,
            source: 'worker_job',
            attemptUnits: 1,
            usage: null,
            unknownReason: '__INTERRUPT__',
            nowIso,
          });
        } else if (existing.budgetReservationAttempted) {
          enqueueWorkerBudgetSettlementInTx(db, {
            idempotencyKey: `worker_release:${existing.id}:${existing.attempt}:inv1`,
            projectId: existing.projectId,
            runId: existing.runId,
            jobId: existing.id,
            attempt: existing.attempt,
            invocationId: 'inv1',
            reservationId: `wres:${existing.id}:a${existing.attempt}:inv1`,
            source: 'release_reservation',
            attemptUnits: 0,
            usage: null,
            unknownReason: existing.budgetReservationState === 1 ? 'MAYBE_UNPERSISTED' : null,
            nowIso,
          });
        }
      }
      return true;
    }
    return false;
  };
  return db.inTransaction ? runBody() : db.transaction(runBody).immediate();
}

/**
 * Attempt- and optional lease/worker-bound atomic in-flight job transition.
 * Wrapped in an IMMEDIATE transaction (savepoint when nested) so job status CAS
 * and `hub_workers.active_jobs` decrement ALWAYS commit or roll back atomically!
 */
export function transitionInFlightJob(
  db: TekonDatabase,
  input: {
    jobId: string;
    expectedAttempt: number;
    expectedLeaseId?: string | null;
    expectedWorkerId?: string | null;
    to: 'cancelled' | 'interrupted' | 'needs_worker_attention' | 'failed';
    errorMessage?: string | null;
    attentionReason?: WorkerAttentionReason | null;
    wipDeadlineIso?: string | null;
    nowIso?: string;
  },
): { transitioned: boolean; workerId: string | null } {
  const runBody = (): { transitioned: boolean; workerId: string | null } => {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const wipDeadlineIso =
      input.wipDeadlineIso ??
      new Date(Date.parse(nowIso) + DEFAULT_WIP_UPLOAD_WINDOW_MS).toISOString();
    const existing = getWorkerJob(db, input.jobId);
    if (!existing) return { transitioned: false, workerId: null };

    const clauses = [
      'id = ?',
      'attempt = ?',
      "status in ('leased', 'running')",
      "(handoff_commit_state is null or handoff_commit_state != 'pending')",
      "(writeback_commit_state is null or writeback_commit_state not in ('pending', 'project_recorded'))",
    ];
    const params: unknown[] = [
      input.to,
      input.errorMessage ?? existing.errorMessage,
      input.attentionReason ?? null,
      wipDeadlineIso,
      input.to === 'cancelled' || input.to === 'failed' ? nowIso : existing.completedAt,
      nowIso,
      input.jobId,
      input.expectedAttempt,
    ];
    if (input.expectedLeaseId) {
      clauses.push('lease_id = ?');
      params.push(input.expectedLeaseId);
    }
    if (input.expectedWorkerId) {
      clauses.push('assigned_worker_id = ?');
      params.push(input.expectedWorkerId);
    }

    const res = db
      .prepare(
        `update hub_worker_jobs
         set status = ?,
             error_message = ?,
             attention_reason = ?,
             wip_upload_deadline_at = coalesce(wip_upload_deadline_at, ?),
             completed_at = ?,
             updated_at = ?
         where ${clauses.join(' and ')}`,
      )
      .run(...params);

    if (res.changes !== 1) {
      return { transitioned: false, workerId: null };
    }
    if (input.attentionReason) {
      db.prepare(
        `update hub_worker_job_attempts
         set diagnostic_code = ?, updated_at = ?
         where job_id = ? and attempt = ?`,
      ).run(input.attentionReason, nowIso, input.jobId, input.expectedAttempt);
    }
    if (existing.assignedWorkerId) {
      db.prepare(
        `update hub_workers set active_jobs = max(0, active_jobs - 1), updated_at = ? where id = ?`,
      ).run(nowIso, existing.assignedWorkerId);
    }
    if (existing.payload.standaloneManual !== true) {
      // Base execution accounting STRICTLY on frozen `att.executed === 1` (or `running`), NEVER `dispatchAdmitted`! (Closes A-MF-09 / C-MF-13!)
      const attForTrans = readWorkerJobAttempt(db, existing.id, existing.attempt);
      const wasActuallyExecuted =
        attForTrans ? attForTrans.executed === 1 : existing.status === 'running';
      if (wasActuallyExecuted) {
        enqueueWorkerBudgetSettlementInTx(db, {
          idempotencyKey: `worker_job:${existing.id}:${existing.attempt}:inv1`,
          projectId: existing.projectId,
          runId: existing.runId,
          jobId: existing.id,
          attempt: existing.attempt,
          invocationId: 'inv1',
          reservationId: `wres:${existing.id}:a${existing.attempt}:inv1`,
          source: 'worker_job',
          attemptUnits: 1,
          usage: null,
          unknownReason: '__INTERRUPT__',
          nowIso,
        });
      } else if (existing.budgetReservationAttempted || (attForTrans && Number(attForTrans.reservation_state ?? 0) >= 1)) {
        const resState = attForTrans ? Number(attForTrans.reservation_state ?? 0) : existing.budgetReservationState;
        enqueueWorkerBudgetSettlementInTx(db, {
          idempotencyKey: `worker_release:${existing.id}:${existing.attempt}:inv1`,
          projectId: existing.projectId,
          runId: existing.runId,
          jobId: existing.id,
          attempt: existing.attempt,
          invocationId: 'inv1',
          reservationId: `wres:${existing.id}:a${existing.attempt}:inv1`,
          source: 'release_reservation',
          attemptUnits: 0,
          usage: null,
          unknownReason: resState === 1 ? 'MAYBE_UNPERSISTED' : null,
          nowIso,
        });
      }
    }
    return { transitioned: true, workerId: existing.assignedWorkerId };
  };
  return db.inTransaction ? runBody() : db.transaction(runBody).immediate();
}

/**
 * P0-02 + P1-03: Exclusive first-start CAS (`leased -> running`), rejecting duplicates and expired leases!
 */
export function startWorkerJobLease(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    leaseTtlMs?: number;
    /** Set true by /start when Project Run has budget limits configured, rejecting zero-reservation jobs! */
    requireBudgetReservation?: boolean;
    /**
     * R20-03: Synchronous guard checked before calling `expireJobIfPastLease` when start CAS misses
     * on an unstarted `leased` job (`executed !== 1`). When returning true, preserve the unstarted lease
     * untouched (throwing 503 `REQUEUE_OUTBOX_PENDING`) so pending durable requeue outbox can recover it!
     */
    shouldSkipUnstartedLeaseExpiry?: () => boolean;
    nowMs?: number;
  },
): WorkerJobRecord {
  const leaseTtlMs = Math.max(5_000, Math.min(300_000, input.leaseTtlMs ?? DEFAULT_WORKER_LEASE_TTL_MS));

  let leaseExpired = false;
  const tx = db.transaction(() => {
    const now = input.nowMs ?? Date.now();
    const nowIso = new Date(now).toISOString();
    const nextExpiresAt = new Date(now + leaseTtlMs).toISOString();
    assertPrincipalActiveInDb(db, input.principalId, now);
    const worker = getHubWorker(db, input.workerId);
    if (!worker || worker.revokedAt || worker.principalId !== input.principalId) {
      throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
    }
    const existing = getWorkerJob(db, input.jobId);
    if (!existing) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (existing.placementCorrupted || existing.requiredLabelsCorrupted || existing.writebackWriteScopeCorrupted) {
      throw new TekonDomainError(
        'JOB_PLACEMENT_OR_SCOPE_CORRUPTED',
        'JOB_PLACEMENT_OR_SCOPE_CORRUPTED: 任务冻结 placement/标签/写域损坏，拒绝启动执行。',
        409,
      );
    }
    if (existing.status === 'cancelled') {
      throw new Error('WORKER_JOB_CANCELLED: 任务已被取消，拒绝启动执行。');
    }
    if (existing.status === 'running' && existing.leaseId === input.leaseId) {
      throw new Error('WORKER_LEASE_ALREADY_STARTED: 该租约已启动执行，拒绝重复启动。');
    }
    const preAtt = readWorkerJobAttempt(db, existing.id, existing.attempt);
    // Reject unconfirmed or missing budget reservation when Run has budget configured or reservation was attempted! (A5-MF-09)
    if (existing.payload.standaloneManual !== true) {
      const effectiveResState = preAtt ? Number(preAtt.reservation_state ?? 0) : existing.budgetReservationState;
      const mustHaveReservation =
        input.requireBudgetReservation === true ||
        existing.budgetReservationAttempted ||
        effectiveResState === 1;
      if (mustHaveReservation && effectiveResState < 2) {
        throw new TekonDomainError(
          'MISSING_BUDGET_RESERVATION',
          `MISSING_BUDGET_RESERVATION: 项目绑定任务 '${existing.id}' 尚未确认项目预算预占 (reservation_state=${effectiveResState})，禁止启动执行。`,
          409,
        );
      }
    }
    const isLegacyPreUpgradeDrain =
      preAtt !== null &&
      preAtt.legacy_pre_upgrade_lease_id !== null &&
      preAtt.legacy_pre_upgrade_lease_id === input.leaseId;
    const workerFeatures = worker.capabilities.protocolFeatures ?? [];
    if (!isLegacyPreUpgradeDrain && !workerFeatures.includes('execution_token_v1')) {
      throw new TekonDomainError(
        'WORKER_PROTOCOL_INCOMPATIBLE',
        `WORKER_PROTOCOL_INCOMPATIBLE: Worker '${worker.name}' 不支持 execution_token_v1，拒绝启动新租约。`,
        409,
      );
    }
    const executionToken = isLegacyPreUpgradeDrain
      ? null
      : `exectok_${randomBytes(24).toString('hex')}`;
    const executionTokenHash = executionToken
      ? createHash('sha256').update(executionToken, 'utf8').digest('hex')
      : null;
    const res = db
      .prepare(
        `update hub_worker_jobs
         set status = 'running', dispatch_admitted = 1, active_execution_token = ?,
             lease_expires_at = ?, last_progress_at = ?, updated_at = ?
         where id = ? and assigned_worker_id = ? and lease_id = ?
           and status = 'leased' and lease_expires_at > ?`,
      )
      .run(executionToken, nextExpiresAt, nowIso, nowIso, input.jobId, input.workerId, input.leaseId, nowIso);
    if (res.changes !== 1) {
      const isMatchingUnstartedLease =
        existing.status === 'leased' &&
        existing.assignedWorkerId === input.workerId &&
        existing.leaseId === input.leaseId &&
        (!preAtt || Number(preAtt.executed ?? 0) !== 1);
      if (isMatchingUnstartedLease && input.shouldSkipUnstartedLeaseExpiry?.()) {
        throw new TekonDomainError(
          'REQUEUE_OUTBOX_PENDING',
          `REQUEUE_OUTBOX_PENDING: 任务 '${existing.id}' 存在未完成的退租出箱，拒绝提前按租约过期中断，请稍后重试。`,
          503,
        );
      }
      leaseExpired = expireJobIfPastLease(db, input.jobId, input.workerId, nowIso, {
        expectedLeaseId: input.leaseId,
        shouldSkipUnstartedLeaseExpiry: input.shouldSkipUnstartedLeaseExpiry,
      });
      return null;
    }
    markWorkerJobAttemptExecutedInTx(db, {
      jobId: input.jobId,
      attempt: existing.attempt,
      executionTokenHash,
      nowIso,
    });
    db.prepare(
      `update hub_workers set last_heartbeat_at = ?, lease_expires_at = ?, updated_at = ? where id = ?`,
    ).run(nowIso, nextExpiresAt, nowIso, input.workerId);
    return getWorkerJob(db, input.jobId)!;
  });
  const started = tx.immediate();
  if (!started) {
    if (leaseExpired) settleInterruptedWorkerJobsBudget(db, [input.jobId]);
    throw new Error('WORKER_LEASE_LOST: 任务租约已过期或失效，拒绝启动执行。');
  }
  return started;
}

/**
 * P0-02 + P1-03 + P1-04: Periodic lease renewal for an already-`running` job (strictly checks `lease_expires_at > now`!).
 */
export function renewWorkerJobLease(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    leaseTtlMs?: number;
    nowMs?: number;
  },
): WorkerJobRecord {
  const leaseTtlMs = Math.max(5_000, Math.min(300_000, input.leaseTtlMs ?? DEFAULT_WORKER_LEASE_TTL_MS));

  let leaseExpired = false;
  const tx = db.transaction(() => {
    const now = input.nowMs ?? Date.now();
    const nowIso = new Date(now).toISOString();
    const leaseExpiresAt = new Date(now + leaseTtlMs).toISOString();
    assertPrincipalActiveInDb(db, input.principalId, now);
    const worker = getHubWorker(db, input.workerId);
    if (!worker || worker.revokedAt || worker.principalId !== input.principalId) {
      throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
    }
    const existing = getWorkerJob(db, input.jobId);
    if (!existing) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (existing.status === 'cancelled') {
      throw new Error('WORKER_JOB_CANCELLED: 任务已被取消，请立即停止执行。');
    }
    // Cap renewal deadline at writeback_deadline_at ONLY while actively in writeback pending phase! (A5-MF-13)
    const deadlineRow = db
      .prepare('select writeback_deadline_at, writeback_commit_state from hub_worker_jobs where id = ?')
      .get(input.jobId) as { writeback_deadline_at: string | null; writeback_commit_state: string | null } | undefined;
    let effectiveExpiresMs = now + leaseTtlMs;
    if (deadlineRow?.writeback_commit_state === 'pending' && deadlineRow.writeback_deadline_at) {
      const wbMs = Date.parse(deadlineRow.writeback_deadline_at);
      if (Number.isFinite(wbMs)) {
        effectiveExpiresMs = Math.min(effectiveExpiresMs, wbMs);
      }
    }
    const effectiveLeaseExpiresAt = new Date(effectiveExpiresMs).toISOString();
    const res = db
      .prepare(
        `update hub_worker_jobs
         set lease_expires_at = ?, updated_at = ?
         where id = ? and assigned_worker_id = ? and lease_id = ?
           and status = 'running' and lease_expires_at > ?`,
      )
      .run(effectiveLeaseExpiresAt, nowIso, input.jobId, input.workerId, input.leaseId, nowIso);
    if (res.changes !== 1) {
      leaseExpired = expireJobIfPastLease(db, input.jobId, input.workerId, nowIso, {
        expectedLeaseId: input.leaseId,
        onlyIfRunning: true,
      });
      return null;
    }
    db.prepare(
      `update hub_workers set last_heartbeat_at = ?, lease_expires_at = ?, updated_at = ? where id = ?`,
    ).run(nowIso, effectiveLeaseExpiresAt, nowIso, input.workerId);
    return getWorkerJob(db, input.jobId)!;
  });
  const renewed = tx.immediate();
  if (!renewed) {
    if (leaseExpired) settleInterruptedWorkerJobsBudget(db, [input.jobId]);
    throw new Error('WORKER_LEASE_LOST: 任务租约已过期或被中断，请立即停止执行。');
  }
  return renewed;
}

/**
 * Renews a running job lease AND returns any active budget stop generation requested for this attempt.
 */
export function renewWorkerJobLeaseWithStopCheck(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    leaseTtlMs?: number;
    nowMs?: number;
  },
): {
  job: WorkerJobRecord;
  stopRequested: boolean;
  stopGeneration: number | null;
} {
  // Check budget stop BEFORE renewWorkerJobLease throws generic WORKER_JOB_CANCELLED (closes A-MF-15 / C-MF-06!)
  const preJob = getWorkerJob(db, input.jobId);
  if (
    preJob &&
    preJob.assignedWorkerId === input.workerId &&
    preJob.leaseId === input.leaseId
  ) {
    const preAtt = readWorkerJobAttempt(db, preJob.id, preJob.attempt);
    if (
      preJob.status === 'cancelled' &&
      preAtt?.stop_requested_generation !== null &&
      preAtt?.stop_requested_generation !== undefined
    ) {
      return {
        job: preJob,
        stopRequested: true,
        stopGeneration: preAtt.stop_requested_generation,
      };
    }
  }
  const job = renewWorkerJobLease(db, input);
  const att = readWorkerJobAttempt(db, job.id, job.attempt);
  const stopGen = att?.stop_requested_generation ?? null;
  return {
    job,
    stopRequested: stopGen !== null,
    stopGeneration: stopGen,
  };
}

/**
 * P1-03 + P1-10 + P1-11: Validates an active non-expired `running` lease (without finalizing yet)
 * so Hub can submit & verify P1-A handoffs BEFORE marking the Worker Job `completed`.
 */
export function assertWorkerJobRunningLease(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    nowMs?: number;
  },
): WorkerJobRecord {
  const now = input.nowMs ?? Date.now();
  const nowIso = new Date(now).toISOString();
  assertPrincipalActiveInDb(db, input.principalId, now);
  const worker = getHubWorker(db, input.workerId);
  if (!worker || worker.revokedAt || worker.principalId !== input.principalId) {
    throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
  }
  const job = getWorkerJob(db, input.jobId);
  if (!job) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
  if (job.status === 'cancelled') {
    throw new Error('WORKER_JOB_CANCELLED: 任务已被取消，拒绝操作。');
  }
  if (
    job.assignedWorkerId !== input.workerId ||
    job.leaseId !== input.leaseId ||
    job.status !== 'running' ||
    !job.leaseExpiresAt ||
    job.leaseExpiresAt <= nowIso
  ) {
    const expired = expireJobIfPastLease(db, input.jobId, input.workerId, nowIso, {
      expectedLeaseId: input.leaseId,
      onlyIfRunning: true,
    });
    if (expired) settleInterruptedWorkerJobsBudget(db, [input.jobId]);
    throw new Error('WORKER_LEASE_LOST: 任务租约已过期、未启动或被中断，拒绝操作。');
  }
  return job;
}

export function verifyWorkerJobExecutionToken(
  db: TekonDatabase,
  input: {
    jobId: string;
    attempt: number;
    leaseId?: string | null;
    executionToken?: string | null;
    required?: boolean;
  },
): void {
  const att = readWorkerJobAttempt(db, input.jobId, input.attempt);
  if (!att?.execution_token_hash) {
    // Allow missing execution_token_hash ONLY for verified pre-upgrade drain leases (closes A-MF-12 / C-MF-02!)
    const isLegacyDrain =
      att !== null &&
      att.legacy_pre_upgrade_lease_id !== null &&
      input.leaseId !== undefined &&
      input.leaseId !== null &&
      att.legacy_pre_upgrade_lease_id === input.leaseId;
    if (isLegacyDrain || input.required === false) return;
    throw new TekonDomainError(
      'EXECUTION_TOKEN_REQUIRED_OR_MISMATCH',
      'EXECUTION_TOKEN_REQUIRED_OR_MISMATCH: 缺少有效执行令牌哈希且非合法升级前排空租约，拒绝写入。',
      403,
    );
  }
  if (input.executionToken === undefined && input.required === false) return;
  const rawTok = typeof input.executionToken === 'string' ? input.executionToken : '';
  const candHash = rawTok ? createHash('sha256').update(rawTok, 'utf8').digest('hex') : '';
  const expBuf = Buffer.from(att.execution_token_hash, 'utf8');
  const actBuf = Buffer.from(candHash, 'utf8');
  if (expBuf.length !== actBuf.length || !timingSafeEqual(expBuf, actBuf)) {
    throw new TekonDomainError(
      'EXECUTION_TOKEN_REQUIRED_OR_MISMATCH',
      'EXECUTION_TOKEN_REQUIRED_OR_MISMATCH: 完成提交的执行令牌缺失或不匹配，拒绝写入。',
      403,
    );
  }
}

export function completeWorkerJob(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    executionToken?: string | null;
    status: 'completed' | 'failed';
    result?: Record<string, unknown>;
    errorMessage?: string;
    /** Optional structured deterministic/manual-attention failure hint (strictly sanitized by Hub; transient codes ignored). */
    failureCode?: string | null;
    /** Set ONLY by Hub immediately after P1-A handoff.submit already committed, preventing split-brain. */
    allowHandoffCommitted?: boolean;
    /** Set ONLY by Hub immediately after verified Git writeback + project commit already landed. */
    allowWritebackCommitted?: boolean;
    /** Set ONLY when handoff submission failed and reconcile proved `not_committed`, clearing pending commit intent atomically. */
    rejectPendingHandoffCommitKey?: string;
    nowMs?: number;
  },
): WorkerJobRecord {
  if (input.status !== 'completed' && input.status !== 'failed') {
    throw new Error(`INVALID_JOB_STATUS: 非法的完成状态 '${String(input.status)}'。`);
  }
  const safeErr = input.errorMessage
    ? redactSecrets(input.errorMessage).content.slice(0, 2000)
    : null;
  // Strict whitelist + redaction + failure field restriction + post-redaction inlineDescriptor!
  const safeResult = sanitizeWorkerCompletionResult(input.result, {
    forFailure: input.status === 'failed',
  });

  let leaseExpired = false;
  const tx = db.transaction(() => {
    const now = input.nowMs ?? Date.now();
    const nowIso = new Date(now).toISOString();
    const wipDeadlineIso = new Date(now + DEFAULT_WIP_UPLOAD_WINDOW_MS).toISOString();
    const existing = getWorkerJob(db, input.jobId);
    if (!existing) {
      throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    }
    const validHandoffCommitted =
      input.allowHandoffCommitted === true &&
      input.status === 'completed' &&
      existing.jobKind === 'handoff_claim' &&
      Boolean(existing.handoffCommitKey) &&
      (existing.handoffCommitState === 'pending' || existing.handoffCommitState === 'submitted');
    if (input.allowHandoffCommitted === true && !validHandoffCommitted) {
      throw new Error(
        'INVALID_HANDOFF_COMMIT_STATE: 仅存在持久化交接提交依据的 handoff_claim 成功路径允许使用提交后收敛标志。',
      );
    }
    const isStandaloneJob = existing.payload.standaloneManual === true;
    const validWritebackCommitted =
      input.allowWritebackCommitted === true &&
      input.status === 'completed' &&
      (isStandaloneJob
        ? existing.writebackCommitState === 'pending' ||
          existing.writebackCommitState === 'project_recorded' ||
          existing.writebackCommitState === 'landed'
        : existing.writebackCommitState === 'project_recorded' ||
          existing.writebackCommitState === 'landed');
    if (input.allowWritebackCommitted === true && !validWritebackCommitted) {
      throw new Error(
        'INVALID_WRITEBACK_COMMIT_STATE: 仅存在持久化回写提交依据的成功路径允许使用回写后收敛标志。',
      );
    }
    const hasActiveWritebackState =
      existing.writebackCommitState === 'pending' ||
      existing.writebackCommitState === 'project_recorded';
    if (hasActiveWritebackState && input.allowHandoffCommitted === true && !validWritebackCommitted) {
      throw new Error(
        'INVALID_WRITEBACK_COMMIT_STATE: 写回型交接任务存在未收敛的回写状态，禁止仅凭普通交接完成标志绕过 Fact 3。',
      );
    }
    const allowPostCommitConvergence = hasActiveWritebackState
      ? validWritebackCommitted && (existing.jobKind !== 'handoff_claim' || validHandoffCommitted)
      : validHandoffCommitted || validWritebackCommitted;

    // Dedicated convergence guard when handoff submission was rejected and reconcile confirmed `not_committed` (C3-MF-25)
    const allowRejectedHandoffConvergence =
      input.status === 'failed' &&
      typeof input.rejectPendingHandoffCommitKey === 'string' &&
      input.rejectPendingHandoffCommitKey.length > 0 &&
      existing.handoffCommitState === 'pending' &&
      existing.handoffCommitKey === input.rejectPendingHandoffCommitKey &&
      !hasActiveWritebackState;

    if (!allowPostCommitConvergence && !allowRejectedHandoffConvergence && isWorkerJobCommitInProgress(existing)) {
      throw new Error(
        'WORKER_JOB_COMMIT_PENDING: 任务存在进行中的提交意图，禁止直接覆盖终态。',
      );
    }

    if (!allowPostCommitConvergence && existing.status === 'cancelled') {
      throw new Error('WORKER_JOB_CANCELLED: 任务已被取消，拒绝提交结果。');
    }
    if (!allowPostCommitConvergence) {
      assertPrincipalActiveInDb(db, input.principalId, now);
    }
    const rawUsageField =
      safeResult?.usage && typeof safeResult.usage === 'object' && !Array.isArray(safeResult.usage)
        ? (safeResult.usage as { driver?: unknown; model?: unknown })
        : undefined;
    const usageCheck = checkCompletionUsagePricingMismatch(
      existing,
      input.result?.usage !== undefined ? input.result.usage : rawUsageField,
    );
    if (input.status === 'completed' && !allowPostCommitConvergence && !usageCheck.ok) {
      throw new Error(usageCheck.message);
    }
    const worker = getHubWorker(db, input.workerId);
    if (
      !worker ||
      (!allowPostCommitConvergence && worker.revokedAt) ||
      worker.principalId !== input.principalId
    ) {
      throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
    }
    // Verify executionToken BEFORE artifact validation on ALL started attempts (uniformly across all 4 job kinds! Closes A-MF-12 / C-MF-02!)
    if (!allowPostCommitConvergence && existing.status === 'running') {
      verifyWorkerJobExecutionToken(db, {
        jobId: existing.id,
        attempt: existing.attempt,
        leaseId: input.leaseId,
        executionToken: input.executionToken,
        required: true,
      });
    }
    if (input.result?.artifactIds !== undefined) {
      verifyWorkerJobArtifactRefs(db, existing, input.result.artifactIds);
    }
    const allowedStatuses = allowPostCommitConvergence
      ? "('running', 'interrupted', 'failed', 'cancelled', 'needs_worker_attention')"
      : input.status === 'failed'
        ? "('leased', 'running')"
        : "('running')";
    const expiryGuardSql = allowPostCommitConvergence ? '' : 'and lease_expires_at > ?';
    const setClauses = [
      'status = ?',
      'result_json = ?',
      'error_message = ?',
      'completed_at = ?',
      'updated_at = ?',
    ];
    const queryParams: unknown[] = [
      input.status,
      safeResult ? JSON.stringify(safeResult) : null,
      safeErr,
      nowIso,
      nowIso,
    ];
    let authoritativeFailureDiag: string | null = null;
    if (input.status === 'failed') {
      const sanitizedCode = sanitizeRemoteWorkerFailureCode(input.failureCode);
      const workerExecUnauth =
        existing.driver != null &&
        worker.capabilities.executorAuth?.[existing.driver] === 'unauthenticated';
      if (sanitizedCode === 'policy_denied') {
        authoritativeFailureDiag = 'policy_denied';
      } else if (sanitizedCode === 'executor_unauthenticated' || workerExecUnauth) {
        authoritativeFailureDiag = 'executor_unauthenticated';
      } else if (existing.attentionReason) {
        authoritativeFailureDiag = existing.attentionReason;
      } else {
        authoritativeFailureDiag = 'worker_unclassified_failure';
      }
      setClauses.push('wip_upload_deadline_at = coalesce(wip_upload_deadline_at, ?)');
      queryParams.push(wipDeadlineIso);
      if (authoritativeFailureDiag && !existing.attentionReason) {
        setClauses.push('attention_reason = ?');
        queryParams.push(authoritativeFailureDiag);
      }
    }
    if (validHandoffCommitted) {
      setClauses.push("handoff_commit_state = 'submitted'");
    } else if (allowRejectedHandoffConvergence) {
      setClauses.push('handoff_commit_state = null');
      setClauses.push('handoff_commit_key = null');
      setClauses.push('handoff_commit_result_json = null');
    }
    if (validWritebackCommitted) {
      setClauses.push("writeback_commit_state = 'landed'");
    }
    queryParams.push(input.jobId, input.workerId, input.leaseId);
    if (expiryGuardSql) {
      queryParams.push(nowIso);
    }

    const res = db
      .prepare(
        `update hub_worker_jobs
         set ${setClauses.join(', ')}
         where id = ? and assigned_worker_id = ? and lease_id = ?
           and status in ${allowedStatuses} ${expiryGuardSql}`,
      )
      .run(...queryParams);
    if (res.changes !== 1) {
      leaseExpired = expireJobIfPastLease(db, input.jobId, input.workerId, nowIso, {
        expectedLeaseId: input.leaseId,
        onlyIfRunning: true,
      });
      return null;
    }
    if (existing.status === 'leased' || existing.status === 'running') {
      db.prepare(
        `update hub_workers set active_jobs = max(0, active_jobs - 1), updated_at = ? where id = ?`,
      ).run(nowIso, input.workerId);
    }
    // Persist verified physical exit on clean Worker completion/failure report (removes normal-terminal exemption! C5-MF-02)
    db.prepare(
      `update hub_worker_job_attempts
       set stop_exit_verified = 1,
           diagnostic_code = coalesce(?, diagnostic_code),
           updated_at = ?
       where job_id = ? and attempt = ?`,
    ).run(authoritativeFailureDiag, nowIso, existing.id, existing.attempt);

    // Durably persist budget settlement in the SAME Hub transaction, classifying strictly by frozen `att.executed`!
    // Unstarted `leased -> failed` MUST release reservation instead of billing an executed attempt!
    if (existing.payload.standaloneManual !== true) {
      const attForComplete = readWorkerJobAttempt(db, existing.id, existing.attempt);
      const wasActuallyExecuted = attForComplete
        ? attForComplete.executed === 1
        : existing.status === 'running';
      if (wasActuallyExecuted || allowPostCommitConvergence) {
        const resolvedOutbox = resolveTerminalWorkerJobOutboxUsage(existing, safeResult, {
          precheckFailed: !usageCheck.ok,
        });
        enqueueWorkerBudgetSettlementInTx(db, {
          idempotencyKey: `worker_job:${existing.id}:${existing.attempt}:inv1`,
          projectId: existing.projectId,
          runId: existing.runId,
          jobId: existing.id,
          attempt: existing.attempt,
          invocationId: 'inv1',
          reservationId: `wres:${existing.id}:a${existing.attempt}:inv1`,
          source: 'worker_job',
          attemptUnits: 1,
          usage: resolvedOutbox.usage,
          unknownReason: resolvedOutbox.unknownReason,
          nowIso,
        });
      } else if (
        existing.budgetReservationAttempted ||
        (attForComplete && Number(attForComplete.reservation_state ?? 0) >= 1)
      ) {
        const resState = attForComplete
          ? Number(attForComplete.reservation_state ?? 0)
          : existing.budgetReservationState;
        enqueueWorkerBudgetSettlementInTx(db, {
          idempotencyKey: `worker_release:${existing.id}:${existing.attempt}:inv1`,
          projectId: existing.projectId,
          runId: existing.runId,
          jobId: existing.id,
          attempt: existing.attempt,
          invocationId: 'inv1',
          reservationId: `wres:${existing.id}:a${existing.attempt}:inv1`,
          source: 'release_reservation',
          attemptUnits: 0,
          usage: null,
          unknownReason: resState === 1 ? 'MAYBE_UNPERSISTED' : null,
          nowIso,
        });
      }
    }

    appendHubAuditEvent(db, {
      type: input.status === 'completed' ? 'hub.worker.job_completed' : 'hub.worker.job_failed',
      principalId: worker.principalId,
      principalKind: 'worker',
      projectId: existing.projectId,
      payload: {
        jobId: existing.id,
        workerId: worker.id,
        leaseId: input.leaseId,
        runId: existing.runId,
        nodeId: existing.nodeId,
        attempt: existing.attempt,
        status: input.status,
      },
    });
    return getWorkerJob(db, input.jobId)!;
  });
  const done = tx.immediate();
  if (!done) {
    if (leaseExpired) settleInterruptedWorkerJobsBudget(db, [input.jobId]);
    throw new Error('WORKER_LEASE_LOST: 任务租约已过期、未启动或已被中断，结果被安全拒收。');
  }
  return done;
}

/**
 * Red Line #7 + P0-05 + P1-10: Explicit operator/user resume of an `interrupted` job.
 * - Resets cross-boundary approval bindings AND clears previous attempt's handoff commit metadata!
 * - For `handoff_claim` jobs, STRICTLY requires `handoffReconcileVerified === true` (via `resumeOrReconcileWorkerJob`)
 *   so neither CLI nor any Core caller can ever bypass cross-DB three-state reconciliation!
 */
function isProcessPidAlive(pid: number | null | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

/**
 * Acquires a crash-recoverable cross-process lease on `hub_worker_jobs.wip_pull_lock_id` while
 * WIP landing is executing, recording owner PID, expiry, and target ref/OIDs for crash reconciliation.
 */
export function acquireWorkerJobWipPullLock(
  db: TekonDatabase,
  input: {
    jobId: string;
    expectedAttempt: number;
    expectedWorkerId: string | null;
    lockId: string;
    ownerPid?: number;
    ttlMs?: number;
    targetRef?: string | null;
    oldOid?: string | null;
    newOid?: string | null;
    artifactId?: string | null;
  },
): void {
  const ownerPid = input.ownerPid ?? process.pid;
  const ttlMs = Math.max(10_000, Math.min(600_000, input.ttlMs ?? 120_000));
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ttlMs).toISOString();
  const tx = db.transaction(() => {
    const job = getWorkerJob(db, input.jobId);
    if (
      !job ||
      !job.requiresWrite ||
      job.writebackWriteScopeCorrupted ||
      job.attempt !== input.expectedAttempt ||
      job.assignedWorkerId !== input.expectedWorkerId
    ) {
      throw new Error(
        'WRITEBACK_STALE_GENERATION: Hub 任务身份、代次或写权限已变更，拒绝获取 WIP 拉回提交锁。',
      );
    }
    if (job.wipPullLockId) {
      throw new Error(
        `WORKER_JOB_WIP_PULL_IN_PROGRESS: 任务 '${input.jobId}' 已有进行中的 WIP 拉回操作 (${job.wipPullLockId})，请勿并发拉回。`,
      );
    }
    const upd = db
      .prepare(
        `update hub_worker_jobs
         set wip_pull_lock_id = ?,
             wip_pull_lock_expires_at = ?,
             wip_pull_owner_pid = ?,
             wip_pull_target_ref = ?,
             wip_pull_old_oid = ?,
             wip_pull_new_oid = ?,
             wip_pull_artifact_id = ?,
             updated_at = ?
         where id = ? and attempt = ? and wip_pull_lock_id is null`,
      )
      .run(
        input.lockId,
        expiresAt,
        ownerPid,
        input.targetRef ?? null,
        input.oldOid ?? null,
        input.newOid ?? null,
        input.artifactId ?? null,
        nowIso,
        input.jobId,
        input.expectedAttempt,
      );
    if (upd.changes !== 1) {
      throw new Error(
        'WORKER_JOB_WIP_PULL_IN_PROGRESS: 获取 WIP 拉回提交锁发生并发冲突，请重试。',
      );
    }
  });
  tx.immediate();
}

export function releaseWorkerJobWipPullLock(
  db: TekonDatabase,
  input: { jobId: string; lockId: string },
): void {
  const tx = db.transaction(() => {
    const upd = db
      .prepare(
        `update hub_worker_jobs
         set wip_pull_lock_id = null,
             wip_pull_lock_expires_at = null,
             wip_pull_owner_pid = null,
             wip_pull_target_ref = null,
             wip_pull_old_oid = null,
             wip_pull_new_oid = null,
             wip_pull_artifact_id = null,
             updated_at = ?
         where id = ? and wip_pull_lock_id = ?`,
      )
      .run(new Date().toISOString(), input.jobId, input.lockId);
    const stillHeld = db
      .prepare('select 1 from hub_worker_jobs where id = ? and wip_pull_lock_id = ? limit 1')
      .get(input.jobId, input.lockId);
    return upd.changes === 1 || !stillHeld;
  });
  // Clear in-process abandoned registration ONLY AFTER the DB transaction commits and proves lock cleared;
  // if DB unlock throws (e.g. SQLITE_BUSY / WRITE_FAILED), register this exited lockId as abandoned so
  // the live Hub process immediately allows sweeper reconciliation once DB recovers (R4-13)!
  try {
    const clearedInDb = tx.immediate();
    if (clearedInDb) {
      clearAbandonedLocalWipPullLock(input.lockId);
    } else {
      registerAbandonedLocalWipPullLock(input.lockId);
    }
  } catch (err) {
    registerAbandonedLocalWipPullLock(input.lockId);
    throw err;
  }
}

export function updateWorkerJobWipPullOids(
  db: TekonDatabase,
  input: {
    jobId: string;
    lockId: string;
    targetRef: string;
    oldOid: string;
    newOid: string;
  },
): boolean {
  const tx = db.transaction(() => {
    const upd = db
      .prepare(
        `update hub_worker_jobs
         set wip_pull_target_ref = ?,
             wip_pull_old_oid = ?,
             wip_pull_new_oid = ?,
             updated_at = ?
         where id = ? and wip_pull_lock_id = ?`,
      )
      .run(
        input.targetRef,
        input.oldOid,
        input.newOid,
        new Date().toISOString(),
        input.jobId,
        input.lockId,
      );
    return upd.changes === 1;
  });
  return tx.immediate();
}

/**
 * In-process registry of WIP pull `lockId`s belonging to the current process whose operation
 * ALREADY exited with `WRITEBACK_COMMIT_OUTCOME_UNKNOWN`. Even if `markWorkerJobWipPullPendingReconcile`
 * fails under transient DB errors (e.g. `SQLITE_BUSY`) leaving `wip_pull_owner_pid = process.pid`,
 * the live Hub process immediately distinguishes abandoned locks from genuinely active in-flight pulls!
 */
const abandonedLocalWipPullLockIds = new Set<string>();

export function registerAbandonedLocalWipPullLock(lockId: string): void {
  if (!lockId) return;
  // R4-13: NEVER unconditionally evict unconfirmed abandoned locks! Entries are removed ONLY
  // after SQLite commits either lock release (`releaseWorkerJobWipPullLock`) or persistent
  // `wip_pull_owner_pid = 0` (`markWorkerJobWipPullPendingReconcile`), preventing live-PID stalls.
  abandonedLocalWipPullLockIds.add(lockId);
}

export function clearAbandonedLocalWipPullLock(lockId: string): void {
  if (!lockId) return;
  abandonedLocalWipPullLockIds.delete(lockId);
}

/**
 * Marks a WIP pull lock as abandoned/pending-reconcile (e.g. after `WRITEBACK_COMMIT_OUTCOME_UNKNOWN`
 * when immediate repo verification failed) WITHOUT clearing `wip_pull_lock_id`, `targetRef`, `oldOid`,
 * `newOid`, or the project node lock, so the sweeper will safely reconcile once the repo recovers.
 */
export function markWorkerJobWipPullPendingReconcile(
  db: TekonDatabase,
  input: { jobId: string; lockId: string },
): void {
  // Register in-process BEFORE touching SQLite so even if the DB update throws (e.g. SQLITE_BUSY),
  // this live process will NEVER mistake the exited pull for an active holder!
  registerAbandonedLocalWipPullLock(input.lockId);
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    const upd = db
      .prepare(
        `update hub_worker_jobs
         set wip_pull_owner_pid = 0,
             wip_pull_lock_expires_at = ?,
             updated_at = ?
         where id = ? and wip_pull_lock_id = ?`,
      )
      .run(nowIso, nowIso, input.jobId, input.lockId);
    const stillOwnedBySelf = db
      .prepare(
        `select 1 from hub_worker_jobs
         where id = ? and wip_pull_lock_id = ? and wip_pull_owner_pid = ? limit 1`,
      )
      .get(input.jobId, input.lockId, process.pid);
    return upd.changes === 1 || !stillOwnedBySelf;
  });
  // Only remove from in-process set AFTER SQLite durably persisted `wip_pull_owner_pid = 0` (or cleared)!
  const persistedPending = tx.immediate();
  if (persistedPending) {
    clearAbandonedLocalWipPullLock(input.lockId);
  }
}

export function isWorkerJobWipPullLockAlive(job: WorkerJobRecord, nowMs = Date.now()): boolean {
  if (!job.wipPullLockId) return false;
  if (
    job.wipPullOwnerPid === process.pid &&
    abandonedLocalWipPullLockIds.has(job.wipPullLockId)
  ) {
    return false;
  }
  // When an owner PID is recorded on the same Hub host, a provably alive holder process MUST NOT
  // have its active WIP lock stolen solely due to TTL expiry; conversely, a dead PID (or `0` from
  // `markWorkerJobWipPullPendingReconcile`) is immediately eligible for crash reconciliation!
  if (job.wipPullOwnerPid !== null) {
    return isProcessPidAlive(job.wipPullOwnerPid);
  }
  if (job.wipPullLockExpiresAt && Date.parse(job.wipPullLockExpiresAt) <= nowMs) {
    return false;
  }
  return true;
}

/**
 * Reconciles a crashed/expired WIP pull lock (when holder PID is provably dead OR lock TTL expired):
 * acquires the Git OS lock, verifies actual ref OID against recorded `(oldOid, newOid)`, emits exact
 * terminal audit (`wip_pulled` / `writeback_rolled_back` / `writeback_post_commit_conflict`),
 * clears the project node's `wip_pull:<jobId>:<lockId>` lock, and releases the Hub WIP pull lock!
 *
 * FAIL-CLOSED: if `wipPullTargetRef` was recorded and the repository is unavailable, returns
 * `{ reconciled: false }` and preserves BOTH the Hub WIP lock (with OIDs) AND the project node lock!
 */
/**
 * Releases a project node WIP lock and PROVES it is no longer held by this exact WIP lock tag (NEW-02).
 * If `UPDATE` matches 0 rows, re-reads `nodes.pending_writeback_job_id`: if our lock tag is STILL present
 * (e.g. `BEFORE UPDATE ... RAISE(IGNORE)`), throws `WRITEBACK_LOCK_RELEASE_FAILED` instead of silently succeeding!
 */
export function releaseProjectNodeWipPullLockVerified(
  projDb: TekonDatabase,
  input: {
    runId: string;
    nodeId: string;
    jobId: string;
    lockId: string;
  },
): void {
  const exactLockTag = `wip_pull:${input.jobId}:${input.lockId}`;
  const legacyLockTag = `wip_pull:${input.jobId}`;
  const upd = projDb
    .prepare(
      `update nodes set pending_writeback_job_id = null, updated_at = ?
       where id = ? and run_id = ? and pending_writeback_job_id in (?, ?)`,
    )
    .run(new Date().toISOString(), input.nodeId, input.runId, exactLockTag, legacyLockTag);
  if (upd.changes === 0) {
    const cur = projDb
      .prepare('select pending_writeback_job_id from nodes where id = ? and run_id = ?')
      .get(input.nodeId, input.runId) as { pending_writeback_job_id: string | null } | undefined;
    if (
      cur &&
      (cur.pending_writeback_job_id === exactLockTag ||
        cur.pending_writeback_job_id === legacyLockTag)
    ) {
      throw new Error(
        `WRITEBACK_LOCK_RELEASE_FAILED: 项目节点 '${input.nodeId}' 的 WIP 锁 '${cur.pending_writeback_job_id}' 未能释放 (changes=0)。`,
      );
    }
  }
}

/**
 * Single canonical atomic WIP lock consumption + terminal audit commit used across Core, Web, and CLI (NEW-02 / R4-13).
 *
 * Guarantees:
 * 1. Precondition: MUST be called outside any outer transaction (`!hubDb.inTransaction`) so `tx.immediate()`
 *    commits directly to SQLite (never a SAVEPOINT that an outer rollback could undo after clearing in-memory state!).
 * 2. If `UPDATE` hits 0 rows, re-reads `hub_worker_jobs`: if our exact `lockId + expectedAttempt` is STILL held
 *    (e.g. zero-row write failure / `RAISE(IGNORE)`), registers `abandonedLocalWipPullLockIds` and THROWS
 *    `WIP_LOCK_RELEASE_FAILED`! Returns `false` ONLY when the lock is genuinely gone or replaced by a peer!
 * 3. `appendHubAuditEvent` verifies `changes === 1`; any failure rolls back the unlock AND preserves
 *    `abandonedLocalWipPullLockIds` (strictly cleared ONLY AFTER `tx.immediate()` commits!).
 */
export function consumeWorkerJobWipPullLockWithAudit(
  hubDb: TekonDatabase,
  input: {
    jobId: string;
    lockId: string;
    expectedAttempt: number;
    auditEvent?: {
      type: string;
      principalId: string | null;
      principalKind: HubPrincipal['kind'] | null;
      projectId: string;
      payload: Record<string, unknown>;
    };
  },
): boolean {
  if (hubDb.inTransaction) {
    throw new Error(
      'WIP_LOCK_CONSUME_NESTED_TX: 必须在顶层事务调用 WIP 锁消费，防止外层回滚丢失异常锁登记。',
    );
  }
  const tx = hubDb.transaction(() => {
    const upd = hubDb
      .prepare(
        `update hub_worker_jobs
         set wip_pull_lock_id = null,
             wip_pull_lock_expires_at = null,
             wip_pull_owner_pid = null,
             wip_pull_target_ref = null,
             wip_pull_old_oid = null,
             wip_pull_new_oid = null,
             wip_pull_artifact_id = null,
             updated_at = ?
         where id = ? and wip_pull_lock_id = ? and attempt = ?`,
      )
      .run(new Date().toISOString(), input.jobId, input.lockId, input.expectedAttempt);
    if (upd.changes !== 1) {
      const stillRow = hubDb
        .prepare('select wip_pull_lock_id, attempt from hub_worker_jobs where id = ?')
        .get(input.jobId) as { wip_pull_lock_id: string | null; attempt: number } | undefined;
      if (
        stillRow &&
        stillRow.wip_pull_lock_id === input.lockId &&
        Number(stillRow.attempt) === input.expectedAttempt
      ) {
        registerAbandonedLocalWipPullLock(input.lockId);
        throw new Error(
          `WIP_LOCK_RELEASE_FAILED: Hub WIP 锁 '${input.lockId}' 解锁零行命中且原锁仍在持有，已登记异常锁待恢复。`,
        );
      }
      return false;
    }
    if (input.auditEvent) {
      appendHubAuditEvent(hubDb, input.auditEvent);
    }
    return true;
  });
  let consumed = false;
  try {
    consumed = tx.immediate();
  } catch (err) {
    // R4-13: Register abandoned lock on ANY transaction failure (unlock zero-row, audit failure,
    // or SQLite COMMIT failure) so the same live process can ALWAYS auto-retry once DB recovers!
    registerAbandonedLocalWipPullLock(input.lockId);
    throw err;
  }
  // R4-13: Strictly clear in-process abandoned lock registration ONLY AFTER top-level SQLite tx commits!
  if (consumed) {
    clearAbandonedLocalWipPullLock(input.lockId);
  }
  return consumed;
}

/**
 * Shared immediate reconciliation handler for Web & CLI after `WRITEBACK_COMMIT_OUTCOME_UNKNOWN` (NEW-02).
 *
 * Acquires `withRepoWritebackLock`, re-reads the Hub WIP lock & persisted facts inside the lock, rejects
 * mismatched caller-supplied ref/OID facts against persisted facts, checks whether a peer already consumed
 * the lock, verifies Git ref + pack integrity, cleans the project node lock (verified!), and consumes the
 * Hub lock + writes the terminal audit atomically via `consumeWorkerJobWipPullLockWithAudit`.
 */
export async function reconcileImmediateWipPullOutcome(
  hubDb: TekonDatabase,
  input: {
    jobId: string;
    lockId: string;
    expectedAttempt: number;
    repoPath: string;
    projDb?: TekonDatabase;
    principalId: string | null;
    principalKind: HubPrincipal['kind'] | null;
    artifactId: string;
    branch: string;
    ref: string;
    expectedOldOid: string | null;
    expectedNewOid: string | null;
  },
): Promise<{
  reconciled: boolean;
  alreadyConsumed: boolean;
  outcome?: 'landed' | 'rolled_back' | 'conflict';
}> {
  let result: {
    reconciled: boolean;
    alreadyConsumed: boolean;
    outcome?: 'landed' | 'rolled_back' | 'conflict';
  } = { reconciled: false, alreadyConsumed: false };
  await withRepoWritebackLock(input.repoPath, async () => {
    const freshJob = getWorkerJob(hubDb, input.jobId);
    if (
      !freshJob ||
      freshJob.wipPullLockId !== input.lockId ||
      freshJob.attempt !== input.expectedAttempt
    ) {
      // A peer (e.g. background sweeper) ALREADY consumed this exact WIP lock and emitted the single terminal audit!
      result = { reconciled: false, alreadyConsumed: true };
      return;
    }
    // Authoritative persisted facts win; reject if caller passed conflicting ref or OIDs!
    if (
      (freshJob.wipPullTargetRef && input.ref !== freshJob.wipPullTargetRef) ||
      (freshJob.wipPullOldOid && input.expectedOldOid && input.expectedOldOid !== freshJob.wipPullOldOid) ||
      (freshJob.wipPullNewOid && input.expectedNewOid && input.expectedNewOid !== freshJob.wipPullNewOid)
    ) {
      throw new Error(
        `WIP_RECONCILE_FACT_MISMATCH: 即时对账参数与 Hub 持久化 WIP 事实不一致，拒绝消费锁 '${input.lockId}'。`,
      );
    }
    const authRef = freshJob.wipPullTargetRef ?? input.ref;
    const expectedOld = freshJob.wipPullOldOid ?? input.expectedOldOid;
    const expectedNew = freshJob.wipPullNewOid ?? input.expectedNewOid;
    const actualOid =
      (await readGitRefOid(input.repoPath, authRef)) ??
      '0000000000000000000000000000000000000000';
    let outcome: 'landed' | 'rolled_back' | 'conflict';
    let evType: string;
    if (expectedNew && actualOid === expectedNew) {
      await verifyLandedCommitPackIntegrity(input.repoPath, expectedNew, {
        baseOid: expectedOld,
      });
      outcome = 'landed';
      evType = 'hub.worker.wip_pulled';
    } else if (expectedOld && actualOid === expectedOld) {
      outcome = 'rolled_back';
      evType = 'hub.worker.writeback_rolled_back';
    } else {
      outcome = 'conflict';
      evType = 'hub.worker.writeback_post_commit_conflict';
    }
    const isStandaloneImmediate = freshJob.payload.standaloneManual === true;
    if (!isStandaloneImmediate && !input.projDb) {
      throw new Error(
        `WIP_PROJECT_DB_REQUIRED: 项目绑定任务 '${freshJob.id}' 的即时 WIP 对账必须连接项目库以确认释放节点锁。`,
      );
    }
    if (input.projDb) {
      releaseProjectNodeWipPullLockVerified(input.projDb, {
        runId: freshJob.runId,
        nodeId: freshJob.nodeId,
        jobId: freshJob.id,
        lockId: input.lockId,
      });
    }
    const consumed = consumeWorkerJobWipPullLockWithAudit(hubDb, {
      jobId: freshJob.id,
      lockId: input.lockId,
      expectedAttempt: freshJob.attempt,
      auditEvent: {
        type: evType,
        principalId: input.principalId,
        principalKind: input.principalKind,
        projectId: freshJob.projectId,
        payload: {
          jobId: freshJob.id,
          artifactId: input.artifactId,
          branch: input.branch,
          ref: authRef,
          actualOid,
          expectedOldOid: expectedOld,
          expectedNewOid: expectedNew,
          reconciledAfterUnknown: true,
        },
      },
    });
    if (consumed) {
      result = { reconciled: true, alreadyConsumed: false, outcome };
    } else {
      result = { reconciled: false, alreadyConsumed: true };
    }
  });
  return result;
}

export async function reconcileStaleWipPullLock(
  hubDb: TekonDatabase,
  input: {
    jobId: string;
    repoPath?: string;
    projDb?: TekonDatabase;
    nowMs?: number;
  },
): Promise<{
  reconciled: boolean;
  outcome?: 'landed' | 'rolled_back' | 'conflict' | 'cleared';
}> {
  const initialJob = getWorkerJob(hubDb, input.jobId);
  if (!initialJob || !initialJob.wipPullLockId) return { reconciled: false };
  const nowMs = input.nowMs ?? Date.now();
  if (isWorkerJobWipPullLockAlive(initialJob, nowMs)) {
    return { reconciled: false };
  }
  const lockId = initialJob.wipPullLockId;
  const isStandalone = initialJob.payload.standaloneManual === true;
  // NEW-02: Project-bound jobs MUST have a verified live project DB to prove project node lock
  // release BEFORE consuming the Hub lock or emitting terminal audit! Fail-closed if unavailable.
  if (!isStandalone && !input.projDb) {
    return { reconciled: false };
  }

  if (initialJob.wipPullTargetRef) {
    if (!input.repoPath || !existsSync(input.repoPath)) {
      // Fail-closed: NEVER clear pending WIP reconciliation facts when Git repo cannot be verified!
      return { reconciled: false };
    }
    try {
      let wonOutcome: 'landed' | 'rolled_back' | 'conflict' | null = null;
      await withRepoWritebackLock(input.repoPath, async () => {
        // NEW-02: Re-read Hub lock & attempt INSIDE the repo lock so concurrent reconcilers NEVER
        // re-verify or emit duplicate terminal audits for an already-consumed WIP lock!
        const freshJob = getWorkerJob(hubDb, input.jobId);
        if (
          !freshJob ||
          freshJob.wipPullLockId !== lockId ||
          freshJob.attempt !== initialJob.attempt ||
          !freshJob.wipPullTargetRef ||
          isWorkerJobWipPullLockAlive(freshJob, nowMs)
        ) {
          return;
        }
        const actualOid =
          (await readGitRefOid(input.repoPath!, freshJob.wipPullTargetRef)) ??
          '0000000000000000000000000000000000000000';
        let outcome: 'landed' | 'rolled_back' | 'conflict';
        let auditEvent: {
          type: string;
          principalId: string | null;
          principalKind: HubPrincipal['kind'] | null;
          projectId: string;
          payload: Record<string, unknown>;
        };
        if (freshJob.wipPullNewOid && actualOid === freshJob.wipPullNewOid) {
          // R4-08: NEVER confirm WIP landed solely on ref OID equality — prove commit & pack integrity first!
          await verifyLandedCommitPackIntegrity(input.repoPath!, freshJob.wipPullNewOid, {
            baseOid: freshJob.wipPullOldOid,
          });
          outcome = 'landed';
          auditEvent = {
            type: 'hub.worker.wip_pulled',
            principalId: null,
            principalKind: null,
            projectId: freshJob.projectId,
            payload: {
              jobId: freshJob.id,
              artifactId: freshJob.wipPullArtifactId,
              ref: freshJob.wipPullTargetRef,
              headCommit: actualOid,
              reconciledAfterCrash: true,
            },
          };
        } else if (freshJob.wipPullOldOid && actualOid === freshJob.wipPullOldOid) {
          outcome = 'rolled_back';
          auditEvent = {
            type: 'hub.worker.writeback_rolled_back',
            principalId: null,
            principalKind: null,
            projectId: freshJob.projectId,
            payload: {
              jobId: freshJob.id,
              artifactId: freshJob.wipPullArtifactId,
              targetRef: freshJob.wipPullTargetRef,
              stage: 'pull_wip_reconcile',
            },
          };
        } else {
          outcome = 'conflict';
          auditEvent = {
            type: 'hub.worker.writeback_post_commit_conflict',
            principalId: null,
            principalKind: null,
            projectId: freshJob.projectId,
            payload: {
              jobId: freshJob.id,
              artifactId: freshJob.wipPullArtifactId,
              targetRef: freshJob.wipPullTargetRef,
              actualOid,
              expectedOldOid: freshJob.wipPullOldOid,
              expectedNewOid: freshJob.wipPullNewOid,
              stage: 'pull_wip_reconcile',
            },
          };
        }
        // Clean project node lock FIRST (verified!) BEFORE consuming Hub lock + writing terminal audit!
        if (input.projDb) {
          releaseProjectNodeWipPullLockVerified(input.projDb, {
            runId: freshJob.runId,
            nodeId: freshJob.nodeId,
            jobId: freshJob.id,
            lockId,
          });
        }
        if (
          consumeWorkerJobWipPullLockWithAudit(hubDb, {
            jobId: freshJob.id,
            lockId,
            expectedAttempt: freshJob.attempt,
            auditEvent,
          })
        ) {
          wonOutcome = outcome;
        }
      });
      if (!wonOutcome) {
        return { reconciled: false };
      }
      return { reconciled: true, outcome: wonOutcome };
    } catch {
      // Fail-closed: pack integrity verification, repo lock, project lock release, or audit/unlock failed!
      return { reconciled: false };
    }
  }
  try {
    if (input.projDb) {
      releaseProjectNodeWipPullLockVerified(input.projDb, {
        runId: initialJob.runId,
        nodeId: initialJob.nodeId,
        jobId: initialJob.id,
        lockId,
      });
    }
    const cleared = consumeWorkerJobWipPullLockWithAudit(hubDb, {
      jobId: initialJob.id,
      lockId,
      expectedAttempt: initialJob.attempt,
    });
    return cleared ? { reconciled: true, outcome: 'cleared' } : { reconciled: false };
  } catch {
    return { reconciled: false };
  }
}

export function createWorkerReassignIntent(
  hubDb: TekonDatabase,
  input: {
    reservationId: string;
    projectId: string;
    runId: string;
    jobId: string;
    expectedAttempt: number;
    nextAttempt: number;
    ownerPid?: number;
    ttlMs?: number;
  },
): void {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + Math.max(10_000, input.ttlMs ?? 60_000)).toISOString();
  const tx = hubDb.transaction(() => {
    hubDb
      .prepare(
        `insert into hub_worker_reassign_intents (
           reservation_id, project_id, run_id, job_id, expected_attempt, next_attempt,
           owner_pid, status, expires_at, created_at, updated_at
         ) values (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        input.reservationId,
        input.projectId,
        input.runId,
        input.jobId,
        input.expectedAttempt,
        input.nextAttempt,
        input.ownerPid ?? process.pid,
        expiresAt,
        nowIso,
        nowIso,
      );
  });
  tx.immediate();
}

export function getWorkerReassignIntentStatus(
  hubDb: TekonDatabase,
  reservationId: string,
): 'pending' | 'committed' | 'aborted' | null {
  const row = hubDb
    .prepare('select status from hub_worker_reassign_intents where reservation_id = ?')
    .get(reservationId) as { status: string } | undefined;
  if (!row) return null;
  if (row.status === 'pending' || row.status === 'committed' || row.status === 'aborted') {
    return row.status;
  }
  return null;
}

export function abortWorkerReassignIntent(
  hubDb: TekonDatabase,
  reservationId: string,
  options?: { onlyIfDeadOrExpired?: boolean; nowMs?: number; enqueueReleaseOutbox?: boolean },
): boolean {
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const tx = hubDb.transaction(() => {
    const row = hubDb
      .prepare(
        `select reservation_id, project_id, run_id, job_id, next_attempt, owner_pid, status, expires_at, reservation_state
         from hub_worker_reassign_intents where reservation_id = ?`,
      )
      .get(reservationId) as
      | {
          reservation_id: string;
          project_id: string;
          run_id: string;
          job_id: string;
          next_attempt: number;
          owner_pid: number;
          status: string;
          expires_at: string;
          reservation_state: number;
        }
      | undefined;
    if (!row || row.status !== 'pending') return false;
    if (options?.onlyIfDeadOrExpired) {
      const expired = Date.parse(row.expires_at) <= nowMs;
      const alive = isProcessPidAlive(row.owner_pid);
      if (!expired && alive) return false;
    }
    const upd = hubDb
      .prepare(
        `update hub_worker_reassign_intents
         set status = 'aborted', updated_at = ?
         where reservation_id = ? and status = 'pending'`,
      )
      .run(nowIso, reservationId);
    if (upd.changes !== 1) return false;
    const origResState = Number(row.reservation_state ?? 0);
    // Stage 0 -> no Project reservation created; Stage 1 -> MAYBE_UNPERSISTED; Stage 2 -> requires real release! (A4-MF-12)
    if (options?.enqueueReleaseOutbox && origResState >= 1) {
      enqueueWorkerBudgetSettlementInTx(hubDb, {
        idempotencyKey: `orphan_release:${row.reservation_id}`,
        projectId: row.project_id,
        runId: row.run_id,
        jobId: row.job_id,
        attempt: Number(row.next_attempt),
        invocationId: 'reassign',
        reservationId: row.reservation_id,
        source: 'release_reservation',
        attemptUnits: 0,
        usage: null,
        unknownReason: origResState === 1 ? 'MAYBE_UNPERSISTED' : null,
        nowIso,
      });
    }
    return true;
  });
  return tx.immediate();
}

export function markWorkerReassignIntentReservationState(
  hubDb: TekonDatabase,
  reservationId: string,
  state: 1 | 2,
): boolean {
  const nowIso = new Date().toISOString();
  // Enforce strict monotonic step CAS 0 -> 1 -> 2 (forbid skipping 0 -> 2!)
  const expectedPrev = state - 1;
  const upd = hubDb
    .prepare(
      `update hub_worker_reassign_intents
       set reservation_state = ?, updated_at = ?
       where reservation_id = ? and status = 'pending' and reservation_state = ?`,
    )
    .run(state, nowIso, reservationId, expectedPrev);
  return upd.changes === 1;
}

export function resumeInterruptedWorkerJob(
  db: TekonDatabase,
  input: {
    jobId: string;
    actor: HubPrincipal;
    targetWorkerId?: string | null;
    /** Optional expected attempt for atomic CAS against concurrent reassignments. */
    expectedAttempt?: number;
    /** Optional unique reservation ID bound to this exact reassignment request. */
    reservationId?: string | null;
    /** Internal guard set ONLY after cross-DB three-state reconciliation confirmed `not_committed`. */
    handoffReconcileVerified?: boolean;
    /** Optional active Run freeze epoch when resuming/reassigning a project-bound job during an active Run freeze (R12-03). */
    initialFreeze?: { freezeEpoch: number } | null;
  },
): WorkerJobRecord {
  if (input.actor.kind === 'worker' || !hasScope(input.actor, 'operate')) {
    throw new Error('FORBIDDEN: 需要 operate 或更高权限才可显式恢复中断任务。');
  }
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    const job = getWorkerJob(db, input.jobId);
    if (!job) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (!canAccessProject(input.actor, job.projectId)) {
      throw new Error('FORBIDDEN: 无权访问该项目下的远端任务。');
    }
    if (input.expectedAttempt !== undefined && job.attempt !== input.expectedAttempt) {
      throw new Error(
        `WORKER_JOB_ATTEMPT_CONFLICT: 任务代次已变更为 ${job.attempt}（期望 ${input.expectedAttempt}），拒绝并发改派。`,
      );
    }
    if (job.wipPullLockId) {
      throw new Error(
        `WORKER_JOB_WIP_PULL_IN_PROGRESS: 任务正处于 WIP 拉回提交保护中 (${job.wipPullLockId})，暂不可恢复或改派。`,
      );
    }
    if (job.status !== 'interrupted' && job.status !== 'needs_worker_attention') {
      throw new Error(
        `WORKER_JOB_NOT_INTERRUPTED: 仅 interrupted 或 needs_worker_attention 状态的任务允许显式恢复（当前状态：${job.status}）。`,
      );
    }
    if (
      job.writebackCommitState === 'conflict' ||
      job.writebackCommitState === 'post_commit_conflict'
    ) {
      throw new Error(
        `WRITEBACK_CONFLICT_REQUIRES_MANUAL_RESOLUTION: 任务处于回写冲突状态 (${job.writebackCommitState})，禁止普通恢复覆盖冲突事实，请人工核查 Git 与项目状态后处理。`,
      );
    }
    if (
      job.writebackCommitState === 'pending' ||
      job.writebackCommitState === 'project_recorded' ||
      (job.handoffCommitState === 'pending' && input.handoffReconcileVerified !== true)
    ) {
      throw new Error(
        'WORKER_JOB_COMMIT_PENDING: 任务存在未收敛的提交意图，请先执行对账恢复，禁止直接重跑。',
      );
    }
    if (job.jobKind === 'handoff_claim' && input.handoffReconcileVerified !== true) {
      throw new Error(
        'HANDOFF_RECONCILE_REQUIRED: handoff_claim 任务恢复前必须先经项目库三态核验（请使用 resumeOrReconcileWorkerJob）。',
      );
    }
    if (job.placementCorrupted || job.requiredLabelsCorrupted || job.writebackWriteScopeCorrupted) {
      throw new TekonDomainError(
        'JOB_PLACEMENT_OR_SCOPE_CORRUPTED',
        'JOB_PLACEMENT_OR_SCOPE_CORRUPTED: 任务冻结 placement/标签/写域损坏，拒绝改派。',
        409,
      );
    }
    // Enforce prior-attempt physical/operator exit proof on ALL jobs (standalone manual, CLI, and Web)! (MF-03)
    const priorAttempts = db
      .prepare(
        `select attempt, executed, stop_exit_verified, operator_exit_acked_at,
                stop_requested_generation, stop_acked_generation
         from hub_worker_job_attempts
         where job_id = ? and attempt <= ?
         order by attempt asc`,
      )
      .all(job.id, job.attempt) as Array<{
      attempt: number;
      executed: number | null;
      stop_exit_verified: number | null;
      operator_exit_acked_at: string | null;
      stop_requested_generation: number | null;
      stop_acked_generation: number | null;
    }>;
    for (const pa of priorAttempts) {
      if (pa.executed !== 0 && pa.stop_exit_verified !== 1 && !pa.operator_exit_acked_at) {
        const isOnlineStop =
          pa.attempt === job.attempt &&
          pa.stop_requested_generation !== null &&
          pa.stop_acked_generation !== pa.stop_requested_generation &&
          job.leaseExpiresAt !== null &&
          Date.parse(job.leaseExpiresAt) > Date.now();
        throw new TekonDomainError(
          isOnlineStop ? 'REMOTE_STOP_IN_FLIGHT' : 'WORKER_PROCESS_EXIT_UNVERIFIED',
          isOnlineStop
            ? `REMOTE_STOP_IN_FLIGHT: 任务 '${job.id}' 第 ${pa.attempt} 次尝试正在等待远端停止回执，禁止改派。`
            : `WORKER_PROCESS_EXIT_UNVERIFIED: 任务 '${job.id}' 第 ${pa.attempt} 次已执行尝试缺少物理退出证明或人工退出确认，禁止改派。`,
          409,
        );
      }
    }
    if (job.payload.standaloneManual !== true) {
      if (!input.reservationId) {
        throw new Error(
          'WORKER_REASSIGN_INTENT_MISSING: 项目绑定任务改派必须提供预留 ID 并绑定有效的 pending 改派意图。',
        );
      }
      const intentRow = db
        .prepare(
          `select status, project_id, run_id, job_id, expected_attempt, next_attempt, reservation_state
           from hub_worker_reassign_intents
           where reservation_id = ?`,
        )
        .get(input.reservationId) as
        | {
            status: string;
            project_id: string;
            run_id: string;
            job_id: string;
            expected_attempt: number;
            next_attempt: number;
            reservation_state: number;
          }
        | undefined;
      if (!intentRow) {
        throw new Error(
          `WORKER_REASSIGN_INTENT_MISSING: 找不到改派意图 '${input.reservationId}'，拒绝在无意图互斥保护下提交项目绑定改派。`,
        );
      }
      if (
        intentRow.status !== 'pending' ||
        intentRow.project_id !== job.projectId ||
        intentRow.run_id !== job.runId ||
        intentRow.job_id !== job.id ||
        Number(intentRow.expected_attempt) !== job.attempt ||
        Number(intentRow.next_attempt) !== job.attempt + 1
      ) {
        throw new Error(
          `WORKER_REASSIGN_INTENT_ABORTED: 改派意图 '${input.reservationId}' 已失效、身份不匹配或已被回收 (status=${intentRow.status})，拒绝提交改派。`,
        );
      }
      if (Number(intentRow.reservation_state ?? 0) !== 2) {
        throw new TekonDomainError(
          'WORKER_REASSIGN_RESERVATION_UNCONFIRMED',
          `WORKER_REASSIGN_RESERVATION_UNCONFIRMED: 改派意图 '${input.reservationId}' 的项目预算预占尚未确认 (reservation_state=${intentRow.reservation_state})，拒绝提交改派。`,
          409,
        );
      }
      const intentUpd = db
        .prepare(
          `update hub_worker_reassign_intents
           set status = 'committed', updated_at = ?
           where reservation_id = ? and status = 'pending' and reservation_state = 2`,
        )
        .run(nowIso, input.reservationId);
      if (intentUpd.changes !== 1) {
        throw new Error(
          `WORKER_REASSIGN_INTENT_ABORTED: 改派意图 '${input.reservationId}' 提交发生并发冲突，请重试。`,
        );
      }
    }
    if (
      job.managedBy === 'engine' &&
      job.placement?.mode === 'pin' &&
      job.placement.workerId &&
      input.targetWorkerId !== undefined &&
      input.targetWorkerId !== job.placement.workerId
    ) {
      throw new TekonDomainError(
        'PIN_WORKER_IMMUTABLE',
        `PIN_WORKER_IMMUTABLE: pin 绑定任务固定指向 Worker '${job.placement.workerId}'，改派禁止替换目标 Worker。`,
        409,
      );
    }
    const nextTarget =
      input.targetWorkerId !== undefined ? input.targetWorkerId : job.targetWorkerId;
    if (nextTarget) {
      const targetWorkerRec = getHubWorker(db, nextTarget);
      if (!targetWorkerRec || targetWorkerRec.revokedAt) {
        throw new TekonDomainError(
          'WORKER_NOT_FOUND',
          `WORKER_NOT_FOUND: 改派目标 Worker '${nextTarget}' 不存在或已吊销。`,
          404,
        );
      }
      const targetCheck = workerSatisfiesRequest(db, targetWorkerRec, {
        projectId: job.projectId,
        driver: job.driver ?? undefined,
        requiresCapabilities: job.requiresCapabilities,
        requiresWrite: job.requiresWrite,
        writebackRequired: job.writebackRequired,
        targetOs: job.targetOs ?? undefined,
        requiredLabels: job.requiredLabels,
        requireExecutionTokenV1: true,
      });
      if (!targetCheck.ok) {
        throw new TekonDomainError(
          'REASSIGN_TARGET_INELIGIBLE',
          `REASSIGN_TARGET_INELIGIBLE: 改派目标 Worker '${targetWorkerRec.name}' 不满足任务协议或能力要求 (${targetCheck.reason})。`,
          409,
        );
      }
    }
    const nextQueueDeadline = job.queueTtlMs
      ? new Date(Date.parse(nowIso) + job.queueTtlMs).toISOString()
      : null;
    const nextAnchorCommitted = job.managedBy === 'engine' ? 0 : 1;
    const applyResumeFreeze =
      Boolean(input.initialFreeze && Number(input.initialFreeze.freezeEpoch) > 0) &&
      job.payload.standaloneManual !== true;
    const nextQueueTtlRemainingMs = applyResumeFreeze
      ? nextQueueDeadline !== null && typeof job.queueTtlMs === 'number' && job.queueTtlMs > 0
        ? job.queueTtlMs
        : FROZEN_NO_DEADLINE_SENTINEL
      : null;
    const nextFrozenInEpoch = applyResumeFreeze
      ? Number(input.initialFreeze!.freezeEpoch)
      : null;
    // Invalidate prior cross-boundary approval, reset ALL writeback/handoff commit state, progress/attention/WIP deadline, dispatch_admitted, recompute queue TTL!
    const upd = db
      .prepare(
        `update hub_worker_jobs
         set status = 'queued', assigned_worker_id = null, lease_id = null, lease_expires_at = null,
             dispatch_admitted = 0, budget_reservation_attempted = 0,
             anchor_committed = ?,
             queue_ttl_remaining_ms = ?,
             active_execution_token = null,
             envelope_signature = null, target_worker_id = ?, attempt = attempt + 1,
             cross_boundary_approved = 0, approved_worker_id = null, approved_trust_zone = null, approved_attempt = null,
             handoff_commit_key = null, handoff_commit_state = null, handoff_commit_result_json = null,
             writeback_commit_state = null, writeback_deadline_at = null, writeback_target_ref = null,
             writeback_old_oid = null, writeback_new_oid = null,
             writeback_artifact_sha256 = null, writeback_handoff_payload_json = null,
             last_progress_at = null, attention_reason = null, wip_upload_deadline_at = null,
             queue_deadline_at = ?,
             error_message = null, updated_at = ?
         where id = ? and attempt = ? and wip_pull_lock_id is null
           and status in ('interrupted', 'needs_worker_attention')`,
      )
      .run(
        nextAnchorCommitted,
        nextQueueTtlRemainingMs,
        nextTarget,
        nextQueueDeadline,
        nowIso,
        job.id,
        job.attempt,
      );
    if (upd.changes !== 1) {
      throw new Error(
        'WORKER_JOB_ATTEMPT_CONFLICT: 并发恢复或 WIP 锁定导致任务状态已变化，请刷新后重试。',
      );
    }

    upsertWorkerJobAttemptOnEnqueueInTx(db, {
      jobId: job.id,
      attempt: job.attempt + 1,
      requiresApproval: computeWorkerAttemptApprovalRequired(db, {
        targetWorkerId: nextTarget,
        requiresWrite: job.requiresWrite,
      }),
      queueTtlMs: job.queueTtlMs ?? 0,
      nowIso,
      frozenInEpoch: nextFrozenInEpoch,
    });

    if (job.payload.standaloneManual !== true) {
      enqueueWorkerBudgetSettlementInTx(db, {
        idempotencyKey: `worker_reassign:${job.id}:${job.attempt + 1}`,
        projectId: job.projectId,
        runId: job.runId,
        jobId: job.id,
        attempt: job.attempt + 1,
        invocationId: 'reassign',
        reservationId: input.reservationId ?? `wreassign:${job.id}:a${job.attempt + 1}`,
        source: 'worker_reassign',
        attemptUnits: 0,
        reassignmentUnits: 1,
        nowIso,
      });
    }

    appendHubAuditEvent(db, {
      type: 'hub.worker.job_resumed',
      principalId: input.actor.id,
      principalKind: input.actor.kind,
      projectId: job.projectId,
      payload: {
        jobId: job.id,
        runId: job.runId,
        nodeId: job.nodeId,
        nextAttempt: job.attempt + 1,
        targetWorkerId: nextTarget,
      },
    });

    return getWorkerJob(db, job.id)!;
  });
  return tx.immediate();
}

export type ReconcileHandoffOutcome =
  | { outcome: 'committed'; job: WorkerJobRecord }
  | { outcome: 'not_committed' }
  | { outcome: 'unknown'; reason: string };

/**
 * P1-10: Shared three-state cross-DB reconciliation helper used by BOTH CLI and Hub Web server!
 * Directly inspects the authoritative project SQLite `external_tasks` table (or an injected reader):
 * - `committed`: ONLY when `status === 'completed'` AND `idempotency_key === job.handoffCommitKey`
 * - `unknown`: project DB unreachable/missing, `status === 'submitted'` (in-flight/rollbackable),
 *   or `status === 'completed'` with mismatched `idempotency_key` -> BLOCKS re-execution!
 * - `not_committed`: `status` is explicitly `offered` / `rejected` / `expired` -> safe to resume!
 */
export function reconcileWorkerJobHandoffFromProjectDb(
  hubDb: TekonDatabase,
  job: WorkerJobRecord,
  options: {
    actor?: HubPrincipal;
    /** Optional custom reader (used by Hub when Project API is already mounted). */
    readExternalTask?: () => {
      status?: string;
      idempotencyKey?: string | null;
      summary?: string | null;
      workbenchStillAwaitingExternal?: boolean;
    } | null;
  } = {},
): ReconcileHandoffOutcome {
  if (job.jobKind !== 'handoff_claim' || !job.requestId) {
    return { outcome: 'not_committed' };
  }
  // R4-06: NEVER allow plain handoff reconciliation to short-circuit a writeback job with active
  // pending/project_recorded OR conflict/post_commit_conflict state!
  if (
    job.writebackCommitState === 'pending' ||
    job.writebackCommitState === 'project_recorded' ||
    job.writebackCommitState === 'conflict' ||
    job.writebackCommitState === 'post_commit_conflict'
  ) {
    return {
      outcome: 'unknown',
      reason: `任务 ${job.id} 处于写回提交/冲突态 (${job.writebackCommitState})，禁止普通交接恢复绕过写回恢复器`,
    };
  }
  let extTask: {
    status?: string;
    idempotencyKey?: string | null;
    summary?: string | null;
    workbenchStillAwaitingExternal?: boolean;
  } | null = null;

  try {
    if (options.readExternalTask) {
      extTask = options.readExternalTask();
    } else {
      const verifiedProj = assertRegisteredProjectRepoIdentity(hubDb, job.projectId, {
        requireInitializedDb: true,
      });
      const projDb = openTekonDatabase({ filename: verifiedProj.dbPath });
      try {
        const row = projDb
          .prepare(
            `select status, idempotency_key, summary
             from external_tasks
             where run_id = ? and request_id = ?`,
          )
          .get(job.runId, job.requestId) as
          | { status: string; idempotency_key: string | null; summary: string | null }
          | undefined;
        const wfRow = projDb
          .prepare(
            `select status, pause_reason, current_node_id
             from workflow_instances
             where id = ?`,
          )
          .get(job.runId) as
          | { status: string; pause_reason: string | null; current_node_id: string | null }
          | undefined;
        const workbenchStillAwaitingExternal =
          wfRow?.status === 'paused' &&
          wfRow.pause_reason === 'awaiting_external' &&
          wfRow.current_node_id === job.nodeId;
        extTask = row
          ? {
              status: row.status,
              idempotencyKey: row.idempotency_key,
              summary: row.summary,
              workbenchStillAwaitingExternal,
            }
          : null;
      } finally {
        projDb.close();
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      outcome: 'unknown',
      reason: `无法连接项目库校验交接状态 (${msg})`,
    };
  }

  if (!extTask) {
    return {
      outcome: 'unknown',
      reason: `项目库中未找到交接请求 '${job.requestId}'，无法确认提交状态`,
    };
  }
  if (extTask.status === 'submitted') {
    return {
      outcome: 'unknown',
      reason: `交接请求 '${job.requestId}' 正处于 submitted 中间态（可能回滚），暂不允许恢复重跑`,
    };
  }
  if (extTask.status === 'completed') {
    if (!job.handoffCommitKey || extTask.idempotencyKey !== job.handoffCommitKey) {
      return {
        outcome: 'unknown',
        reason: `交接请求 '${job.requestId}' 已完成但幂等键不匹配（项目库='${extTask.idempotencyKey ?? 'none'}'，任务='${job.handoffCommitKey ?? 'none'}'），禁止重复执行或误标完成`,
      };
    }
    if (extTask.workbenchStillAwaitingExternal === true) {
      return {
        outcome: 'unknown',
        reason: `HANDOFF_WORKBENCH_PROGRESSION_PENDING: 交接请求 '${job.requestId}' 已在项目库标记 completed，但工作台仍停留在 awaiting_external，需先补齐工作台推进后才可确认 Hub 完成`,
      };
    }
    const reconciled = reconcileWorkerJobHandoffCompleted(hubDb, {
      jobId: job.id,
      expectedAttempt: job.attempt,
      expectedCommitKey: job.handoffCommitKey,
      summary: extTask.summary ?? null,
      actor: options.actor,
    });
    if (!reconciled) {
      return {
        outcome: 'unknown',
        reason: `任务 ${job.id} 在恢复写回期间已并发变化`,
      };
    }
    return { outcome: 'committed', job: reconciled };
  }
  // P1-10: Strict fail-closed allowlist for `not_committed`!
  // Only `offered` / `rejected` / `expired` are definitively safe to resume;
  // `verified`, `cancelled`, missing, or unknown states MUST return `unknown` so they can NEVER re-run!
  if (
    extTask.status === 'offered' ||
    extTask.status === 'rejected' ||
    extTask.status === 'expired'
  ) {
    return { outcome: 'not_committed' };
  }
  return {
    outcome: 'unknown',
    reason: `交接请求 '${job.requestId}' 当前状态为 '${extTask.status ?? 'missing'}'，无法确认未提交，禁止恢复重跑`,
  };
}

/**
 * P1-10: Unified safe resume entry point shared by CLI (`tekon worker resume-job`) and Web (`worker.resumeJob`).
 * Always performs three-state cross-DB verification for `handoff_claim` jobs BEFORE re-queueing!
 */
export function resumeOrReconcileWorkerJob(
  hubDb: TekonDatabase,
  input: {
    jobId: string;
    actor: HubPrincipal;
    targetWorkerId?: string | null;
    expectedAttempt?: number;
    reservationId?: string | null;
    readExternalTask?: () => {
      status?: string;
      idempotencyKey?: string | null;
      summary?: string | null;
      workbenchStillAwaitingExternal?: boolean;
    } | null;
    /** Optional active Run freeze epoch when resuming/reassigning a project-bound job during an active Run freeze (R12-03). */
    initialFreeze?: { freezeEpoch: number } | null;
  },
): { job: WorkerJobRecord; reconciled: boolean } {
  if (input.actor.kind === 'worker' || !hasScope(input.actor, 'operate')) {
    throw new Error('FORBIDDEN: 需要 operate 或更高权限才可显式恢复中断任务。');
  }
  const existing = getWorkerJob(hubDb, input.jobId);
  if (!existing) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
  if (!canAccessProject(input.actor, existing.projectId)) {
    throw new Error('FORBIDDEN: 无权访问该项目下的远端任务。');
  }
  if (existing.jobKind === 'handoff_claim') {
    const rec = reconcileWorkerJobHandoffFromProjectDb(hubDb, existing, {
      actor: input.actor,
      readExternalTask: input.readExternalTask,
    });
    if (rec.outcome === 'committed') {
      return { job: rec.job, reconciled: true };
    }
    if (rec.outcome === 'unknown') {
      throw new Error(`HANDOFF_RECONCILE_UNKNOWN: ${rec.reason}`);
    }
    const resumed = resumeInterruptedWorkerJob(hubDb, {
      jobId: input.jobId,
      actor: input.actor,
      targetWorkerId: input.targetWorkerId,
      expectedAttempt: input.expectedAttempt,
      reservationId: input.reservationId,
      handoffReconcileVerified: true,
      initialFreeze: input.initialFreeze,
    });
    return { job: resumed, reconciled: false };
  }
  const resumed = resumeInterruptedWorkerJob(hubDb, {
    jobId: input.jobId,
    actor: input.actor,
    targetWorkerId: input.targetWorkerId,
    expectedAttempt: input.expectedAttempt,
    reservationId: input.reservationId,
    initialFreeze: input.initialFreeze,
  });
  return { job: resumed, reconciled: false };
}

/**
 * P1-10: Persists cross-DB P1-A handoff commit intent (`handoff_commit_key`, `handoff_commit_state = 'pending'`,
 * redacted result snapshot) AND atomically extends the lease inside ONE IMMEDIATE transaction BEFORE
 * invoking `api.handoff.submit`, guaranteeing deterministic crash recovery!
 */
export function markWorkerJobHandoffCommitPending(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    result: Record<string, unknown>;
    leaseTtlMs?: number;
    nowMs?: number;
  },
): { job: WorkerJobRecord; commitKey: string } {
  // Persist ONLY whitelisted, redacted canonical result with inlineDescriptor!
  const sanitizedRes = sanitizeWorkerCompletionResult(input.result) ?? {};
  const handoffUsage =
    sanitizedRes.usage && typeof sanitizedRes.usage === 'object' && !Array.isArray(sanitizedRes.usage)
      ? (sanitizedRes.usage as { driver?: unknown; model?: unknown })
      : null;
  if (hasInvalidPricingIdentity(handoffUsage)) {
    throw new Error(
      'BUDGET_INVALID_IDENTITY: 交接完成载荷的 usage.driver/model 非法，拒绝持久化交接提交意图。',
    );
  }
  const exactResultStr = JSON.stringify(sanitizedRes);
  const leaseTtlMs = Math.max(10_000, Math.min(300_000, input.leaseTtlMs ?? 30_000));

  let leaseExpired = false;
  const tx = db.transaction((): { job: WorkerJobRecord; commitKey: string } | null => {
    const now = input.nowMs ?? Date.now();
    const nowIso = new Date(now).toISOString();
    const nextExpiresAt = new Date(now + leaseTtlMs).toISOString();

    assertPrincipalActiveInDb(db, input.principalId, now);
    const worker = getHubWorker(db, input.workerId);
    if (!worker || worker.revokedAt || worker.principalId !== input.principalId) {
      throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
    }
    const existing = getWorkerJob(db, input.jobId);
    if (!existing) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    const handoffUsageCheck = checkCompletionUsagePricingMismatch(existing, input.result?.usage);
    if (!handoffUsageCheck.ok) {
      throw new Error(handoffUsageCheck.message);
    }
    if (existing.jobKind !== 'handoff_claim' || !existing.requestId) {
      throw new Error('HANDOFF_JOB_INVALID: 仅绑定 requestId 的 handoff_claim 任务支持交接提交意图持久化。');
    }
    if (
      existing.writebackCommitState === 'pending' ||
      existing.writebackCommitState === 'project_recorded'
    ) {
      throw new Error('WORKER_JOB_COMMIT_PENDING: 任务已进入回写提交态，禁止覆盖交接提交意图。');
    }
    const commitKey = existing.handoffCommitKey || `wjob:${existing.id}:attempt:${existing.attempt}`;
    if (
      existing.handoffCommitState === 'pending' &&
      existing.handoffCommitResultJson &&
      existing.handoffCommitResultJson !== exactResultStr
    ) {
      throw new Error('WORKER_JOB_COMMIT_PENDING: 交接提交意图已锁定，禁止使用不同载荷覆盖。');
    }
    const res = db
      .prepare(
        `update hub_worker_jobs
         set lease_expires_at = ?,
             handoff_commit_key = ?,
             handoff_commit_state = 'pending',
             handoff_commit_result_json = ?,
             updated_at = ?
         where id = ? and assigned_worker_id = ? and lease_id = ?
           and status = 'running' and lease_expires_at > ?
           and (handoff_commit_state is null or handoff_commit_state = 'pending')`,
      )
      .run(
        nextExpiresAt,
        commitKey,
        exactResultStr,
        nowIso,
        input.jobId,
        input.workerId,
        input.leaseId,
        nowIso,
      );
    if (res.changes !== 1) {
      leaseExpired = expireJobIfPastLease(db, input.jobId, input.workerId, nowIso, {
        expectedLeaseId: input.leaseId,
        onlyIfRunning: true,
      });
      return null;
    }
    return { job: getWorkerJob(db, input.jobId)!, commitKey };
  });

  const out = tx.immediate();
  if (!out) {
    if (leaseExpired) settleInterruptedWorkerJobsBudget(db, [input.jobId]);
    throw new Error('WORKER_LEASE_LOST: 任务租约已过期或失效，拒绝持久化交接提交意图。');
  }
  return out;
}

/**
 * P1-10: Reconciles a Hub `handoff_claim` job directly to `completed` with strict CAS preconditions
 * `(id, attempt, handoff_commit_key, status)` ONLY after project DB confirms `external_tasks.status === 'completed'`
 * with matching `idempotencyKey === expectedCommitKey`! Returns `null` if job concurrently changed!
 */
export function reconcileWorkerJobHandoffCompleted(
  db: TekonDatabase,
  input: {
    jobId: string;
    expectedAttempt: number;
    expectedCommitKey: string;
    summary?: string | null;
    actor?: HubPrincipal;
  },
): WorkerJobRecord | null {
  if (!input.expectedCommitKey?.trim()) {
    throw new Error('HANDOFF_RECONCILE_KEY_REQUIRED: 跨库恢复必须提供匹配的 handoffCommitKey。');
  }
  const tx = db.transaction((): WorkerJobRecord | null => {
    const nowIso = new Date().toISOString();
    const existing = getWorkerJob(db, input.jobId);
    if (!existing) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (existing.status === 'completed' && existing.handoffCommitKey === input.expectedCommitKey) {
      return existing;
    }

    const preservedResult =
      existing.handoffCommitResultJson ??
      (input.summary ? JSON.stringify({ summary: redactSecrets(input.summary).content.slice(0, 500) }) : null);

    // Strict CAS precondition on (id, attempt, handoff_commit_key, status) AND never overwrite writeback conflict states!
    const res = db
      .prepare(
        `update hub_worker_jobs
         set status = 'completed',
             handoff_commit_state = 'submitted',
             result_json = coalesce(result_json, ?),
             error_message = null,
             completed_at = coalesce(completed_at, ?),
             updated_at = ?
         where id = ? and attempt = ? and handoff_commit_key = ?
           and status in ('running', 'interrupted', 'failed', 'cancelled', 'needs_worker_attention')
           and (writeback_commit_state is null or writeback_commit_state not in ('pending', 'project_recorded', 'conflict', 'post_commit_conflict'))`,
      )
      .run(
        preservedResult,
        nowIso,
        nowIso,
        existing.id,
        input.expectedAttempt,
        input.expectedCommitKey,
      );
    if (res.changes !== 1) {
      return null;
    }

    if (
      existing.assignedWorkerId &&
      (existing.status === 'leased' || existing.status === 'running')
    ) {
      db.prepare(
        `update hub_workers set active_jobs = max(0, active_jobs - 1), updated_at = ? where id = ?`,
      ).run(nowIso, existing.assignedWorkerId);
    }

    // Durably enqueue budget settlement inside the exact same Hub reconcile tx via unified terminal usage resolver!
    if (existing.payload.standaloneManual !== true) {
      let parsedResObj: Record<string, unknown> | null = null;
      if (preservedResult) {
        try {
          const parsed = JSON.parse(preservedResult);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedResObj = parsed as Record<string, unknown>;
          }
        } catch {
          parsedResObj = null;
        }
      }
      const resolvedOutbox = resolveTerminalWorkerJobOutboxUsage(existing, parsedResObj);
      enqueueWorkerBudgetSettlementInTx(db, {
        idempotencyKey: `worker_job:${existing.id}:${existing.attempt}:inv1`,
        projectId: existing.projectId,
        runId: existing.runId,
        jobId: existing.id,
        attempt: existing.attempt,
        invocationId: 'inv1',
        reservationId: `wres:${existing.id}:a${existing.attempt}:inv1`,
        source: 'worker_job',
        attemptUnits: 1,
        usage: resolvedOutbox.usage,
        unknownReason: resolvedOutbox.unknownReason,
        nowIso,
      });
    }

    appendHubAuditEvent(db, {
      type: 'hub.worker.job_reconciled_completed',
      principalId: input.actor?.id ?? null,
      principalKind: input.actor?.kind ?? null,
      projectId: existing.projectId,
      payload: {
        jobId: existing.id,
        runId: existing.runId,
        nodeId: existing.nodeId,
        requestId: existing.requestId,
        attempt: input.expectedAttempt,
        handoffCommitKey: input.expectedCommitKey,
        previousStatus: existing.status,
      },
    });
    return getWorkerJob(db, existing.id)!;
  });
  return tx.immediate();
}

/**
 * Red Line #7 + P1-03 + P1-11: Atomically verifies active running lease (with post-lock timestamp!)
 * + per-job resource budgets, inserts artifact metadata, AND writes the attributable
 * `hub.worker.artifact_uploaded` hash-chain audit event inside ONE SQLite IMMEDIATE transaction!
 * `principalId` and `leaseId` are STRICTLY REQUIRED (zero unauthenticated/lease-less bypass!).
 */
export function recordWorkerArtifact(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    projectId?: string;
    attempt?: number;
    kind: 'git_bundle' | 'evidence' | 'output_doc';
    filename: string;
    mimeType: string;
    sha256: string;
    sizeBytes: number;
    storagePath: string;
    baseCommit?: string | null;
    headCommit?: string | null;
    nowMs?: number;
  },
): WorkerArtifactRecord {
  if (!input.principalId?.trim()) {
    throw new Error('FORBIDDEN: 产物登记必须提供有效的 Worker Principal 身份。');
  }
  if (!input.leaseId?.trim()) {
    throw new Error('WORKER_LEASE_REQUIRED: 产物登记必须绑定有效的运行中租约 leaseId。');
  }
  const id = `wart_${randomUUID().slice(0, 12)}`;

  let leaseExpired = false;
  const tx = db.transaction((): WorkerArtifactRecord | null => {
    // P1-03: Read authoritative check timestamp AFTER acquiring the SQLite IMMEDIATE write lock!
    const now = input.nowMs ?? Date.now();
    const nowIso = new Date(now).toISOString();

    assertPrincipalActiveInDb(db, input.principalId, now);
    const worker = getHubWorker(db, input.workerId);
    if (!worker || worker.revokedAt || worker.principalId !== input.principalId) {
      throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
    }
    const job = getWorkerJob(db, input.jobId);
    if (!job) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (
      job.assignedWorkerId !== input.workerId ||
      job.leaseId !== input.leaseId ||
      job.status !== 'running' ||
      !job.leaseExpiresAt ||
      job.leaseExpiresAt <= nowIso
    ) {
      leaseExpired = expireJobIfPastLease(db, input.jobId, input.workerId, nowIso, {
        expectedLeaseId: input.leaseId,
        onlyIfRunning: true,
      });
      return null;
    }
    const attempt = job.attempt;
    const projectId = job.projectId;

    // P1-11: Enforce per-job artifact count & cumulative byte budgets atomically inside tx!
    const stats = db
      .prepare(
        `select count(*) as cnt, coalesce(sum(size_bytes), 0) as total_bytes
         from hub_worker_artifacts
         where job_id = ? and attempt = ?`,
      )
      .get(input.jobId, attempt) as { cnt: number; total_bytes: number };
    if (stats.cnt >= MAX_WORKER_JOB_ARTIFACTS) {
      throw new Error(
        `WORKER_ARTIFACT_LIMIT_EXCEEDED: 单次任务产物数量已达上限 (${MAX_WORKER_JOB_ARTIFACTS})。`,
      );
    }
    if (stats.total_bytes + input.sizeBytes > MAX_TOTAL_WORKER_ARTIFACT_BYTES) {
      throw new Error(
        `WORKER_ARTIFACT_TOTAL_EXCEEDED: 单次任务产物总大小超过 ${MAX_TOTAL_WORKER_ARTIFACT_BYTES} 字节上限。`,
      );
    }

    db.prepare(
      `insert into hub_worker_artifacts
        (id, job_id, worker_id, attempt, kind, filename, mime_type, sha256, size_bytes, storage_path, wip, base_commit, head_commit, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      id,
      input.jobId,
      input.workerId,
      attempt,
      input.kind,
      input.filename,
      input.mimeType,
      input.sha256,
      input.sizeBytes,
      input.storagePath,
      input.baseCommit ?? null,
      input.headCommit ?? null,
      nowIso,
    );
    appendHubAuditEvent(db, {
      type: 'hub.worker.artifact_uploaded',
      principalId: input.principalId,
      principalKind: 'worker',
      projectId,
      surface: 'worker',
      payload: {
        artifactId: id,
        jobId: input.jobId,
        workerId: input.workerId,
        attempt,
        kind: input.kind,
        filename: input.filename,
        sha256: input.sha256,
        sizeBytes: input.sizeBytes,
      },
    });
    return {
      id,
      jobId: input.jobId,
      workerId: input.workerId,
      attempt,
      kind: input.kind,
      filename: input.filename,
      mimeType: input.mimeType,
      sha256: input.sha256,
      sizeBytes: input.sizeBytes,
      storagePath: input.storagePath,
      wip: false,
      baseCommit: input.baseCommit ?? null,
      headCommit: input.headCommit ?? null,
      descriptor: toWorkerArtifactDescriptor({
        id,
        kind: input.kind,
        sha256: input.sha256,
        sizeBytes: input.sizeBytes,
      }),
      createdAt: nowIso,
    };
  });

  const recorded = tx.immediate();
  if (!recorded) {
    if (leaseExpired) settleInterruptedWorkerJobsBudget(db, [input.jobId]);
    throw new Error('WORKER_LEASE_LOST: 任务租约已过期或失效，产物登记被拒。');
  }
  return recorded;
}

/**
 * P1-11: Strict validation & integrity verification of `result.artifactIds` for BOTH `node_exec`
 * and `handoff_claim` jobs:
 * - Rejects non-array, non-string elements, duplicates, and >20 refs (never silently filters!)
 * - Verifies ownership `(jobId, assignedWorkerId, attempt)`
 * - Verifies disk file is regular non-symlink, size matches `sizeBytes`, total <= 50 MiB,
 *   and re-computed SHA-256 matches `sha256`!
 */
export function verifyWorkerJobArtifactRefs(
  db: TekonDatabase,
  job: WorkerJobRecord,
  rawArtifactIds: unknown,
): Array<{ record: WorkerArtifactRecord; bytes: Buffer }> {
  if (rawArtifactIds === undefined) return [];
  if (!Array.isArray(rawArtifactIds)) {
    throw new Error('WORKER_ARTIFACT_INVALID: artifactIds 必须为字符串数组。');
  }
  if (rawArtifactIds.length > MAX_WORKER_JOB_ARTIFACTS) {
    throw new Error(
      `WORKER_ARTIFACT_LIMIT_EXCEEDED: 单次提交引用的产物数超过上限 (${MAX_WORKER_JOB_ARTIFACTS})。`,
    );
  }
  const seen = new Set<string>();
  const normalizedIds: string[] = [];
  for (const item of rawArtifactIds) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error('WORKER_ARTIFACT_INVALID: artifactIds 包含非法或非字符串元素。');
    }
    const id = item.trim();
    if (seen.has(id)) {
      throw new Error(`WORKER_ARTIFACT_DUPLICATE: artifactIds 包含重复引用 '${id}'。`);
    }
    seen.add(id);
    normalizedIds.push(id);
  }
  if (normalizedIds.length === 0) return [];

  const jobArtifacts = listWorkerArtifacts(db, job.id);
  let totalBytes = 0;
  const verified: Array<{ record: WorkerArtifactRecord; bytes: Buffer }> = [];

  for (const artId of normalizedIds) {
    const rec = jobArtifacts.find(
      (a) =>
        a.id === artId &&
        a.workerId === job.assignedWorkerId &&
        a.attempt === job.attempt,
    );
    if (!rec) {
      throw new Error(
        `WORKER_ARTIFACT_INVALID: 产物引用 '${artId}' 不属于当前任务/Worker/尝试代次。`,
      );
    }
    if (rec.sizeBytes <= 0 || rec.sizeBytes > MAX_WORKER_ARTIFACT_BYTES) {
      throw new Error(`WORKER_ARTIFACT_INVALID: 产物 '${artId}' 大小超出允许范围。`);
    }
    totalBytes += rec.sizeBytes;
    if (totalBytes > MAX_TOTAL_WORKER_ARTIFACT_BYTES) {
      throw new Error(
        `WORKER_ARTIFACT_TOTAL_EXCEEDED: 引用产物总大小超过 ${MAX_TOTAL_WORKER_ARTIFACT_BYTES} 字节上限。`,
      );
    }
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(rec.storagePath);
    } catch {
      throw new Error(`WORKER_ARTIFACT_MISSING: 产物 '${artId}' 磁盘文件缺失。`);
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`WORKER_ARTIFACT_INVALID: 产物 '${artId}' 非普通文件或为符号链接。`);
    }
    if (st.size !== rec.sizeBytes) {
      throw new Error(
        `WORKER_ARTIFACT_CORRUPTED: 产物 '${artId}' 磁盘大小 (${st.size}) 与登记值 (${rec.sizeBytes}) 不一致。`,
      );
    }
    const bytes = readFileSync(rec.storagePath);
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (actualSha !== rec.sha256) {
      throw new Error(`WORKER_ARTIFACT_CORRUPTED: 产物 '${artId}' SHA-256 校验不匹配。`);
    }
    verified.push({ record: rec, bytes });
  }

  return verified;
}

export function listWorkerArtifacts(db: TekonDatabase, jobId: string): WorkerArtifactRecord[] {
  const rows = db
    .prepare('select * from hub_worker_artifacts where job_id = ? order by created_at asc')
    .all(jobId) as Array<Record<string, unknown>>;
  return rows.map((r) => {
    const id = String(r.id);
    const kind = String(r.kind) as WorkerArtifactRecord['kind'];
    const sha256 = String(r.sha256);
    const sizeBytes = Number(r.size_bytes);
    return {
      id,
      jobId: String(r.job_id),
      workerId: String(r.worker_id),
      attempt: Number(r.attempt ?? 1),
      kind,
      filename: String(r.filename),
      mimeType: String(r.mime_type),
      sha256,
      sizeBytes,
      storagePath: String(r.storage_path),
      wip: Number(r.wip ?? 0) === 1,
      baseCommit: r.base_commit ? String(r.base_commit) : null,
      headCommit: r.head_commit ? String(r.head_commit) : null,
      descriptor: toWorkerArtifactDescriptor({ id, kind, sha256, sizeBytes }),
      createdAt: String(r.created_at),
    };
  });
}

/**
 * Dedicated verification of a formal writeback git_bundle artifact reference.
 * Strictly requires ownership `(jobId, assignedWorkerId, attempt)`, `kind === 'git_bundle'`,
 * `wip === false`, regular non-symlink file, matching sizeBytes & SHA-256!
 */
export function verifyWritebackBundleArtifact(
  db: TekonDatabase,
  job: WorkerJobRecord,
  artifactId: string,
  claimedDescriptor?: Partial<ArtifactDescriptor> | null,
): { record: WorkerArtifactRecord; bytes: Buffer } {
  if (!artifactId?.trim()) {
    throw new Error('WRITEBACK_BUNDLE_INVALID: 缺少回写产物 artifactId。');
  }
  const rec = listWorkerArtifacts(db, job.id).find(
    (a) =>
      a.id === artifactId.trim() &&
      a.workerId === job.assignedWorkerId &&
      a.attempt === job.attempt &&
      a.kind === 'git_bundle' &&
      !a.wip,
  );
  if (!rec) {
    throw new Error(
      `WRITEBACK_BUNDLE_INVALID: 回写产物 '${artifactId}' 不存在、不属于当前任务/代次，或非正式 git_bundle。`,
    );
  }
  const verified = verifyWorkerJobArtifactRefs(db, job, [rec.id])[0]!;
  // R4-07: Explicitly distinguish omitted (`undefined`) vs malformed `null`!
  if (claimedDescriptor !== undefined) {
    if (claimedDescriptor === null || typeof claimedDescriptor !== 'object') {
      throw new Error('ARTIFACT_DESCRIPTOR_MISMATCH: 回写描述符不能为 null，必须为合法对象。');
    }
    assertArtifactDescriptorMatches(claimedDescriptor, rec.descriptor);
  }
  return verified;
}

/**
 * Reads and verifies an inline `documentContent` artifact from a Worker job result.
 * - If `result.inlineDescriptor` exists, recomputes SHA-256 & byte size on the stored UTF-8 bytes
 *   and throws `ARTIFACT_INTEGRITY_FAILED` on any mismatch!
 * - If legacy record lacks `inlineDescriptor`, synthesizes it from stored bytes.
 */
export function readVerifiedInlineDocument(
  job: Pick<WorkerJobRecord, 'id' | 'result'>,
): { content: string; descriptor: ArtifactDescriptor } | null {
  if (!job.result || typeof job.result.documentContent !== 'string') {
    return null;
  }
  const content = job.result.documentContent;
  const actual = describeArtifactBytes('inline', Buffer.from(content, 'utf8'), {
    type: 'inline',
  });
  const stored = job.result.inlineDescriptor as Partial<ArtifactDescriptor> | undefined;
  if (stored !== undefined) {
    try {
      assertArtifactDescriptorMatches(stored, actual);
    } catch {
      throw new Error(
        `ARTIFACT_INTEGRITY_FAILED: 任务 '${job.id}' 的内联文档内容与持久化描述符校验不匹配。`,
      );
    }
  }
  return { content, descriptor: actual };
}

/**
 * Cancels a single Worker job with commit-in-progress protection.
 * Idempotent on terminal states. Sets immutable `wip_upload_deadline_at` for in-flight jobs.
 */
export function cancelWorkerJob(
  db: TekonDatabase,
  input: {
    jobId: string;
    actor: HubPrincipal;
    reason?: string;
    cancelSource?: 'operator' | 'budget';
    stopGeneration?: number | null;
    nowMs?: number;
  },
): WorkerJobRecord {
  if (input.actor.kind === 'worker' || !hasScope(input.actor, 'operate')) {
    throw new Error('FORBIDDEN: 需要 operate 或更高权限才可取消远端任务。');
  }
  const now = input.nowMs ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const wipDeadlineIso = new Date(now + DEFAULT_WIP_UPLOAD_WINDOW_MS).toISOString();
  const cancelSource = input.cancelSource ?? 'operator';
  if (
    cancelSource === 'budget' &&
    (input.stopGeneration == null || !Number.isInteger(input.stopGeneration) || input.stopGeneration < 1)
  ) {
    throw new TekonDomainError(
      'STOP_GENERATION_REQUIRED',
      'STOP_GENERATION_REQUIRED: 预算熔断级联取消必须提供有效的正整数 stopGeneration。',
      400,
    );
  }
  const safeReason = input.reason?.trim()
    ? redactSecrets(input.reason.trim()).content.slice(0, 500)
    : '已由操作者取消远端任务。';

  const tx = db.transaction(() => {
    const job = getWorkerJob(db, input.jobId);
    if (!job) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (!canAccessProject(input.actor, job.projectId)) {
      throw new Error('FORBIDDEN: 无权操作该项目下的远端任务。');
    }
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      return job;
    }
    if (isWorkerJobCommitInProgress(job)) {
      throw new Error(
        'WORKER_JOB_COMMIT_PENDING: 任务正在执行回写或交接提交，请等待提交收敛或对账完成后再操作。',
      );
    }

    if (job.status === 'leased' || job.status === 'running') {
      const moved = transitionInFlightJob(db, {
        jobId: job.id,
        expectedAttempt: job.attempt,
        to: 'cancelled',
        errorMessage: safeReason,
        wipDeadlineIso,
        nowIso,
      });
      if (!moved.transitioned) {
        const refreshed = getWorkerJob(db, job.id)!;
        if (isWorkerJobCommitInProgress(refreshed)) {
          throw new Error(
            'WORKER_JOB_COMMIT_PENDING: 任务已进入提交阶段，拒绝并发取消。',
          );
        }
        return refreshed;
      }
      db.prepare('update hub_worker_jobs set cancel_source = ? where id = ?').run(
        cancelSource,
        job.id,
      );
      if (cancelSource === 'budget' && input.stopGeneration != null) {
        requestWorkerJobAttemptStopInTx(db, {
          jobId: job.id,
          attempt: job.attempt,
          stopGeneration: input.stopGeneration,
          nowIso,
        });
      }
      // Note: transitionInFlightJob already classified and enqueued either worker_job (if executed=1)
      // or release_reservation (if executed=0 & reserved) inside the same transaction!
    } else {
      db.prepare(
        `update hub_worker_jobs
         set status = 'cancelled',
             cancel_source = ?,
             error_message = ?,
             completed_at = ?,
             updated_at = ?
         where id = ? and attempt = ? and status in ('queued', 'interrupted', 'needs_worker_attention')`,
      ).run(cancelSource, safeReason, nowIso, nowIso, job.id, job.attempt);
      if (cancelSource === 'budget' && input.stopGeneration != null) {
        requestWorkerJobAttemptStopInTx(db, {
          jobId: job.id,
          attempt: job.attempt,
          stopGeneration: input.stopGeneration,
          nowIso,
        });
      }
    }

    appendHubAuditEvent(db, {
      type: 'hub.worker.job_cancelled',
      principalId: input.actor.id,
      principalKind: input.actor.kind,
      projectId: job.projectId,
      payload: {
        jobId: job.id,
        runId: job.runId,
        nodeId: job.nodeId,
        attempt: job.attempt,
        previousStatus: job.status,
        reason: safeReason,
      },
    });
    return getWorkerJob(db, job.id)!;
  });
  return tx.immediate();
}

/**
 * Cascades Run cancellation to all non-terminal Worker jobs for `(projectId, runId)`.
 * Skips jobs with active commit intents (`pending`/`project_recorded`) so reconciler converges them cleanly.
 */
export function cancelWorkerJobsForRun(
  db: TekonDatabase,
  input: {
    projectId: string;
    runId: string;
    actor: HubPrincipal;
    /** Optional originating principal (e.g. orchestrator) when cascaded by Hub outbox or sweeper. */
    initiatedBy?: { principalId: string; principalKind: string };
    workspaceDbId?: string;
    jobIds?: string[];
    reason?: string;
    cancelSource?: 'operator' | 'budget';
    stopGeneration?: number | null;
    nowMs?: number;
  },
): { cancelledJobIds: string[]; skippedPendingJobIds: string[] } {
  if (input.actor.kind === 'worker' || !hasScope(input.actor, 'operate')) {
    throw new Error('FORBIDDEN: 需要 operate 或更高权限才可下传 Run 取消。');
  }
  if (!canAccessProject(input.actor, input.projectId)) {
    throw new Error(`FORBIDDEN: 无权访问项目 '${input.projectId}'。`);
  }
  const now = input.nowMs ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const wipDeadlineIso = new Date(now + DEFAULT_WIP_UPLOAD_WINDOW_MS).toISOString();
  const cancelSource = input.cancelSource ?? 'operator';
  if (
    cancelSource === 'budget' &&
    (input.stopGeneration == null || !Number.isInteger(input.stopGeneration) || input.stopGeneration < 1)
  ) {
    throw new TekonDomainError(
      'STOP_GENERATION_REQUIRED',
      'STOP_GENERATION_REQUIRED: 预算熔断级联取消必须提供有效的正整数 stopGeneration。',
      400,
    );
  }
  const safeReason = input.reason?.trim()
    ? redactSecrets(input.reason.trim()).content.slice(0, 500)
    : '所属 Run 已取消，级联中止远端任务。';

  const tx = db.transaction(() => {
    if (!input.workspaceDbId && !(input.jobIds && input.jobIds.length > 0)) {
      throw new TekonDomainError(
        'WORKSPACE_DB_ID_REQUIRED',
        'WORKSPACE_DB_ID_REQUIRED: 项目级取消远端任务必须绑定已证明的 workspaceDbId 或精确 jobIds，禁止跨工作区误杀。',
        400,
      );
    }
    const rows = db
      .prepare(
        `select * from hub_worker_jobs
         where project_id = ? and run_id = ?
           and status in ('queued', 'leased', 'running', 'interrupted', 'needs_worker_attention')`,
      )
      .all(input.projectId, input.runId) as Array<Record<string, unknown>>;

    const explicitJobIdSet = input.jobIds ? new Set(input.jobIds) : null;
    const cancelledJobIds: string[] = [];
    const skippedPendingJobIds: string[] = [];
    for (const row of rows) {
      const job = mapJobRow(row);
      if (explicitJobIdSet && !explicitJobIdSet.has(job.id)) {
        continue;
      }
      if (input.workspaceDbId && !isJobBoundToWorkspace(job, input.workspaceDbId)) {
        continue;
      }
      // Exclude standalone manual jobs from project/budget Run cascade cancellation (closes C-MF-21!)
      if (job.payload.standaloneManual === true) {
        continue;
      }
      if (isWorkerJobCommitInProgress(job)) {
        skippedPendingJobIds.push(job.id);
        continue;
      }
      if (job.status === 'leased' || job.status === 'running') {
        const moved = transitionInFlightJob(db, {
          jobId: job.id,
          expectedAttempt: job.attempt,
          to: 'cancelled',
          errorMessage: safeReason,
          wipDeadlineIso,
          nowIso,
        });
        if (!moved.transitioned) continue;
        db.prepare('update hub_worker_jobs set cancel_source = ? where id = ?').run(
          cancelSource,
          job.id,
        );
        if (cancelSource === 'budget' && input.stopGeneration != null) {
          requestWorkerJobAttemptStopInTx(db, {
            jobId: job.id,
            attempt: job.attempt,
            stopGeneration: input.stopGeneration,
            nowIso,
          });
        } else if (cancelSource === 'operator') {
          const curAtt = readWorkerJobAttempt(db, job.id, job.attempt);
          const nextStopGen = Math.max(1, Number(curAtt?.stop_requested_generation ?? 0) + 1);
          requestWorkerJobAttemptStopInTx(db, {
            jobId: job.id,
            attempt: job.attempt,
            stopGeneration: nextStopGen,
            nowIso,
          });
        }
      } else {
        const upd = db
          .prepare(
            `update hub_worker_jobs
             set status = 'cancelled', cancel_source = ?, error_message = ?, completed_at = ?, updated_at = ?
             where id = ? and attempt = ? and status in ('queued', 'interrupted', 'needs_worker_attention')`,
          )
          .run(cancelSource, safeReason, nowIso, nowIso, job.id, job.attempt);
        if (upd.changes !== 1) continue;
        if (cancelSource === 'budget' && input.stopGeneration != null) {
          requestWorkerJobAttemptStopInTx(db, {
            jobId: job.id,
            attempt: job.attempt,
            stopGeneration: input.stopGeneration,
            nowIso,
          });
        }
      }
      cancelledJobIds.push(job.id);
      const auditPrincipalId = input.initiatedBy?.principalId ?? input.actor.id;
      const auditPrincipalKind = input.initiatedBy?.principalKind ?? input.actor.kind;
      appendHubAuditEvent(db, {
        type: 'hub.worker.job_cancelled',
        principalId: auditPrincipalId,
        principalKind: auditPrincipalKind,
        projectId: job.projectId,
        payload: {
          jobId: job.id,
          runId: job.runId,
          nodeId: job.nodeId,
          attempt: job.attempt,
          previousStatus: job.status,
          cascadedFromRun: true,
          reason: safeReason,
          ...(input.initiatedBy
            ? {
                initiatedByPrincipalId: input.initiatedBy.principalId,
                initiatedByPrincipalKind: input.initiatedBy.principalKind,
                executedByPrincipalId: input.actor.id,
                executedByPrincipalKind: input.actor.kind,
              }
            : {}),
        },
      });
    }
    return { cancelledJobIds, skippedPendingJobIds };
  });
  return tx.immediate();
}

/**
 * Atomically reverts an unstarted `leased` Worker job back to `queued` frozen in `freezeEpoch`
 * when the owning Run enters `awaiting_human_answer`:
 * - Restores Worker concurrency slot (`active_jobs = max(0, active_jobs - 1)`);
 * - Keeps `reservation_state = 2` if a Project budget reservation already exists, otherwise resets `1 -> 0`;
 * - Sets `queue_ttl_remaining_ms` + `hub_worker_job_attempts.frozen_in_epoch = freezeEpoch` so the job
 *   remains cleanly parked until `task.answerQuestion` or `sweepExpiredRunQuestions` unfreezes the epoch.
 */
export function requeueUnstartedLeasedJobForQuestionInTx(
  db: TekonDatabase,
  input: {
    jobId: string;
    attempt: number;
    leaseId: string;
    workerId: string;
    freezeEpoch: number;
    hasActiveProjectReservation: boolean;
    frozenAtIso?: string | null;
    /** R18-S1: Exact timestamp when a continuous freeze cycle re-blocked after a partial unfreeze. */
    reblockAtIso?: string | null;
    /** R20-07: All reblock timestamps observed for `(runId, freezeEpoch)`; earliest `>= partial_unfreeze_at` wins. */
    reblockCandidatesIso?: readonly string[] | null;
    nowMs?: number;
  },
): { requeued: boolean } {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const parsedFrozenMs =
    input.frozenAtIso && Number.isFinite(Date.parse(input.frozenAtIso))
      ? Date.parse(input.frozenAtIso)
      : null;
  const freezeRefMs = parsedFrozenMs !== null ? Math.min(parsedFrozenMs, nowMs) : nowMs;

  const tx = db.transaction(() => {
    const row = db
      .prepare(
        `select id, attempt, status, lease_id, assigned_worker_id, queue_deadline_at, queue_ttl_ms, created_at
         from hub_worker_jobs
         where id = ? and attempt = ? and lease_id = ? and assigned_worker_id = ? and status = 'leased'`,
      )
      .get(input.jobId, input.attempt, input.leaseId, input.workerId) as
      | {
          id: string;
          attempt: number;
          status: string;
          lease_id: string | null;
          assigned_worker_id: string | null;
          queue_deadline_at: string | null;
          queue_ttl_ms: number | null;
          created_at: string | null;
        }
      | undefined;
    if (!row) {
      return { requeued: false };
    }
    const att = readWorkerJobAttempt(db, input.jobId, input.attempt);
    if (att && Number(att.executed ?? 0) === 1) {
      return { requeued: false };
    }
    // R13-S2 / R13-05 / R15-04 / R17-S1 / R20-07: Preserve claim-time remaining queue TTL so leased time NEVER drains
    // queue TTL when a leased job is requeued for a question or recoverable pause, and pick the earliest reblock
    // timestamp >= `partial_unfreeze_at` across the freeze epoch!
    const effectiveReqFreezeRefMs = resolveEffectiveFreezeRefMs({
      freezeRefMs,
      partialUnfreezeAt: att?.partial_unfreeze_at,
      reblockAtIso: input.reblockAtIso,
      reblockCandidatesIso: input.reblockCandidatesIso,
      nowMs,
    });
    const computedRem = computeFrozenRemainingTtlMs({
      queueDeadlineAt: row.queue_deadline_at,
      queueTtlMs: row.queue_ttl_ms,
      freezeRefMs: effectiveReqFreezeRefMs,
      attemptCreatedAt: typeof att?.created_at === 'string' ? att.created_at : null,
      jobCreatedAt: row.created_at,
    });
    const rawClaimedRem =
      att && typeof att.claimed_queue_remaining_ms === 'number' && Number.isFinite(att.claimed_queue_remaining_ms)
        ? att.claimed_queue_remaining_ms
        : null;
    let remainingMs = computedRem;
    if (rawClaimedRem !== null) {
      if (rawClaimedRem < 0 || computedRem < 0) {
        remainingMs = FROZEN_NO_DEADLINE_SENTINEL;
      } else {
        const bestRem = Math.max(1, rawClaimedRem, computedRem);
        remainingMs =
          typeof row.queue_ttl_ms === 'number' && Number.isFinite(row.queue_ttl_ms) && row.queue_ttl_ms > 0
            ? Math.min(bestRem, row.queue_ttl_ms)
            : bestRem;
      }
    }
    const nextResState = input.hasActiveProjectReservation ? 2 : 0;

    const upd = db
      .prepare(
        `update hub_worker_jobs
         set status = 'queued',
             assigned_worker_id = null,
             lease_id = null,
             lease_expires_at = null,
             envelope_signature = null,
             dispatch_admitted = 0,
             budget_reservation_attempted = ?,
             queue_ttl_remaining_ms = ?,
             updated_at = ?
         where id = ? and attempt = ? and lease_id = ? and assigned_worker_id = ? and status = 'leased'`,
      )
      .run(
        nextResState,
        remainingMs,
        nowIso,
        input.jobId,
        input.attempt,
        input.leaseId,
        input.workerId,
      );
    if (upd.changes !== 1) {
      return { requeued: false };
    }
    db.prepare(
      `update hub_workers
       set active_jobs = max(0, active_jobs - 1), updated_at = ?
       where id = ?`,
    ).run(nowIso, input.workerId);
    db.prepare(
      `update hub_worker_job_attempts
       set worker_id = null,
           lease_id = null,
           executed = 0,
           dispatch_admitted = 0,
           frozen_in_epoch = ?,
           claimed_queue_remaining_ms = null,
           reservation_state = ?,
           updated_at = ?
       where job_id = ? and attempt = ?`,
    ).run(input.freezeEpoch, nextResState, nowIso, input.jobId, input.attempt);
    return { requeued: true };
  });
  return tx.immediate();
}

function truncateUtf8Safe(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  // Walk back UTF-8 continuation bytes (10xxxxxx) to avoid splitting multi-byte chars
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Records bounded, Hub-redacted progress events for a running Worker job,
 * evicting oldest entries beyond `MAX_WORKER_JOB_EVENTS` (200) and refreshing `last_progress_at`.
 */
export function recordWorkerJobProgress(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    events: Array<{
      type: string;
      ts?: string;
      payload?: Record<string, unknown>;
    }>;
    nowMs?: number;
  },
): { accepted: number; lastProgressAt: string; leaseExpiresAt: string | null } {
  if (!Array.isArray(input.events) || input.events.length === 0) {
    throw new Error('WORKER_PROGRESS_EMPTY: 进度事件数组不能为空。');
  }
  if (input.events.length > MAX_PROGRESS_BATCH_EVENTS) {
    throw new Error(
      `WORKER_PROGRESS_BATCH_TOO_LARGE: 单次进度上报最多包含 ${MAX_PROGRESS_BATCH_EVENTS} 条事件。`,
    );
  }
  const sanitizedBatch: Array<{
    eventType: string;
    redactedObj: Record<string, unknown>;
    createdAt: string;
  }> = [];
  for (const ev of input.events) {
    if (!ev || typeof ev.type !== 'string' || !ALLOWED_PROGRESS_EVENT_TYPES.has(ev.type)) {
      throw new Error(`WORKER_PROGRESS_INVALID_TYPE: 非法的进度事件类型 '${String(ev?.type)}'。`);
    }
    const rawPayload =
      ev.payload && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
        ? ev.payload
        : {};
    // R4-12: Recursively redact structured JSON values (safe for numeric/array sensitive keys like { token: 1234 }!)
    const redactedObj = redactJsonValueDeep(rawPayload) as Record<string, unknown>;
    // Strictly normalize client timestamp to canonical ISO-8601 first!
    const parsedTs =
      typeof ev.ts === 'string' && ev.ts.length <= 64 ? Date.parse(ev.ts) : Number.NaN;
    const normalizedTs = Number.isFinite(parsedTs)
      ? new Date(parsedTs).toISOString()
      : new Date(input.nowMs ?? Date.now()).toISOString();
    sanitizedBatch.push({
      eventType: ev.type,
      redactedObj,
      createdAt: normalizedTs,
    });
  }

  let leaseExpired = false;
  const tx = db.transaction(() => {
    const now = input.nowMs ?? Date.now();
    const nowIso = new Date(now).toISOString();
    assertPrincipalActiveInDb(db, input.principalId, now);
    const worker = getHubWorker(db, input.workerId);
    if (!worker || worker.revokedAt || worker.principalId !== input.principalId) {
      throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
    }
    const job = getWorkerJob(db, input.jobId);
    if (!job) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (job.status === 'cancelled') {
      throw new Error('WORKER_JOB_CANCELLED: 任务已被取消，请立即停止执行。');
    }
    if (
      job.assignedWorkerId !== input.workerId ||
      job.leaseId !== input.leaseId ||
      job.status !== 'running' ||
      !job.leaseExpiresAt ||
      job.leaseExpiresAt <= nowIso
    ) {
      leaseExpired = expireJobIfPastLease(db, input.jobId, input.workerId, nowIso, {
        expectedLeaseId: input.leaseId,
        onlyIfRunning: true,
      });
      return null;
    }

    const maxRow = db
      .prepare('select coalesce(max(seq), 0) as max_seq from hub_worker_job_events where job_id = ?')
      .get(job.id) as { max_seq: number };
    let nextSeq = Number(maxRow?.max_seq ?? 0);
    const insertStmt = db.prepare(
      `insert into hub_worker_job_events (job_id, seq, attempt, event_type, payload_json, created_at)
       values (?, ?, ?, ?, ?, ?)`,
    );
    for (const item of sanitizedBatch) {
      nextSeq += 1;
      // SF-R4-03: Measure FINAL full WorkerJobEventRecord using the REAL `nextSeq` and `job.attempt` inside tx!
      const measureActualBytes = (payloadObj: Record<string, unknown>) =>
        Buffer.byteLength(
          JSON.stringify({
            jobId: job.id,
            seq: nextSeq,
            attempt: job.attempt,
            eventType: item.eventType,
            payload: payloadObj,
            createdAt: item.createdAt,
          }),
          'utf8',
        );
      let finalPayloadObj = item.redactedObj;
      if (measureActualBytes(finalPayloadObj) > MAX_PROGRESS_EVENT_BYTES) {
        const serialized = JSON.stringify(finalPayloadObj);
        let budget = Math.max(0, MAX_PROGRESS_EVENT_BYTES - 128);
        let fitted: Record<string, unknown> = { truncated: true, preview: '' };
        while (budget > 0) {
          const preview = truncateUtf8Safe(serialized, budget);
          const candidate = { truncated: true, preview };
          if (measureActualBytes(candidate) <= MAX_PROGRESS_EVENT_BYTES) {
            fitted = candidate;
            break;
          }
          budget = Math.floor(budget * 0.75);
        }
        finalPayloadObj = fitted;
      }
      insertStmt.run(
        job.id,
        nextSeq,
        job.attempt,
        item.eventType,
        JSON.stringify(finalPayloadObj),
        item.createdAt,
      );
    }
    if (nextSeq > MAX_WORKER_JOB_EVENTS) {
      db.prepare('delete from hub_worker_job_events where job_id = ? and seq <= ?').run(
        job.id,
        nextSeq - MAX_WORKER_JOB_EVENTS,
      );
    }

    const upd = db
      .prepare(
        `update hub_worker_jobs
         set last_progress_at = ?, updated_at = ?
         where id = ? and attempt = ? and lease_id = ? and status = 'running' and lease_expires_at > ?`,
      )
      .run(nowIso, nowIso, job.id, job.attempt, input.leaseId, nowIso);
    if (upd.changes !== 1) {
      throw new Error('WORKER_LEASE_LOST: 任务状态已变化，拒绝进度上报。');
    }

    return {
      accepted: sanitizedBatch.length,
      lastProgressAt: nowIso,
      leaseExpiresAt: job.leaseExpiresAt,
    };
  });
  const res = tx.immediate();
  if (!res) {
    if (leaseExpired) settleInterruptedWorkerJobsBudget(db, [input.jobId]);
    throw new Error('WORKER_LEASE_LOST: 任务租约已过期、未启动或被中断，拒绝进度上报。');
  }
  return res;
}

export function listWorkerJobProgress(
  db: TekonDatabase,
  input: { jobId: string; viewer?: HubPrincipal; limit?: number },
): WorkerJobEventRecord[] {
  const job = getWorkerJob(db, input.jobId);
  if (!job) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
  if (input.viewer && !canAccessProject(input.viewer, job.projectId)) {
    throw new Error('FORBIDDEN: 无权查看该项目下的远端任务进度。');
  }
  const limit = Math.max(1, Math.min(MAX_WORKER_JOB_EVENTS, input.limit ?? 100));
  const rows = db
    .prepare(
      `select * from (
         select * from hub_worker_job_events where job_id = ? order by seq desc limit ?
       ) order by seq asc`,
    )
    .all(job.id, limit) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    jobId: String(r.job_id),
    seq: Number(r.seq),
    attempt: Number(r.attempt ?? 1),
    eventType: String(r.event_type),
    payload: (() => {
      try {
        return JSON.parse(String(r.payload_json ?? '{}')) as Record<string, unknown>;
      } catch {
        return {};
      }
    })(),
    createdAt: String(r.created_at),
  }));
}

/**
 * Dual-branch WIP bundle registration:
 * - Branch A (`status === 'running'`): authorized by active unexpired lease `(workerId, leaseId, attempt)`.
 * - Branch B (`status in ('failed', 'cancelled', 'needs_worker_attention')`): authorized by
 *   `(workerId, leaseId, attempt)` AND immutable `wip_upload_deadline_at >= now`.
 * Enforces unique WIP per `(job_id, attempt)` via SQLite partial unique index & counts against job budgets.
 */
/**
 * Pre-disk authorization gate for WIP upload: validates principal, worker, lease, write permission,
 * non-corrupted writeScope, authoritative frozen `writebackSourceCommit`, and state window BEFORE writing any bytes to disk!
 */
export function assertWorkerWipUploadAuthorized(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    baseCommit: string;
    headCommit: string;
    nowMs?: number;
  },
): WorkerJobRecord {
  if (!input.principalId?.trim() || !input.leaseId?.trim()) {
    throw new Error('FORBIDDEN: WIP 产物上传必须提供有效身份与租约 leaseId。');
  }
  if (!SAFE_COMMIT_OID_RE.test(input.baseCommit) || !SAFE_COMMIT_OID_RE.test(input.headCommit)) {
    throw new Error('WORKER_WIP_INVALID: WIP bundle 必须携带合法的 40 位 baseCommit 与 headCommit。');
  }
  const now = input.nowMs ?? Date.now();
  const nowIso = new Date(now).toISOString();
  assertPrincipalActiveInDb(db, input.principalId, now);
  const worker = getHubWorker(db, input.workerId);
  if (!worker || worker.revokedAt || worker.principalId !== input.principalId) {
    throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
  }
  const job = getWorkerJob(db, input.jobId);
  if (!job) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
  if (job.assignedWorkerId !== input.workerId || job.leaseId !== input.leaseId) {
    throw new Error('FORBIDDEN: WIP 上传租约或 Worker 身份与当前代次不匹配。');
  }
  if (!job.requiresWrite) {
    throw new Error('WRITEBACK_READONLY_FORBIDDEN: 只读任务禁止上传 WIP 代码快照。');
  }
  if (job.writebackWriteScopeCorrupted) {
    throw new Error('WRITEBACK_SCOPE_CORRUPTED: 任务冻结写域损坏，拒绝 WIP 上传。');
  }
  if (!job.writebackSourceCommit || !SAFE_COMMIT_OID_RE.test(job.writebackSourceCommit)) {
    throw new Error('WRITEBACK_BASE_MISSING: 任务缺少 Hub 权威冻结基线 sourceCommit，拒绝接受自报 WIP 基线。');
  }
  if (job.writebackSourceCommit.toLowerCase() !== input.baseCommit.toLowerCase()) {
    throw new Error(
      `WRITEBACK_BASE_MISMATCH: WIP 基线 (${input.baseCommit}) 与任务冻结基线 (${job.writebackSourceCommit}) 不一致。`,
    );
  }
  if (job.status === 'running') {
    if (!job.leaseExpiresAt || job.leaseExpiresAt <= nowIso) {
      throw new Error('WORKER_LEASE_LOST: 运行中租约已过期，拒绝 WIP 上传。');
    }
  } else if (
    job.status === 'failed' ||
    job.status === 'cancelled' ||
    job.status === 'needs_worker_attention'
  ) {
    if (!job.wipUploadDeadlineAt || nowIso > job.wipUploadDeadlineAt) {
      throw new Error('WORKER_WIP_WINDOW_EXPIRED: WIP 终态上传窗口已过期，拒绝上传。');
    }
  } else {
    throw new Error(
      `WORKER_WIP_STATE_INVALID: 当前任务状态 (${job.status}) 不允许上传 WIP 半成品。`,
    );
  }
  return job;
}

export function recordWorkerWipArtifact(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    filename: string;
    sha256: string;
    sizeBytes: number;
    storagePath: string;
    baseCommit: string;
    headCommit: string;
    nowMs?: number;
  },
): WorkerArtifactRecord {
  if (!input.principalId?.trim() || !input.leaseId?.trim()) {
    throw new Error('FORBIDDEN: WIP 产物上传必须提供有效身份与租约 leaseId。');
  }
  if (!SAFE_COMMIT_OID_RE.test(input.baseCommit) || !SAFE_COMMIT_OID_RE.test(input.headCommit)) {
    throw new Error('WORKER_WIP_INVALID: WIP bundle 必须携带合法的 40 位 baseCommit 与 headCommit。');
  }
  const id = `wart_${randomUUID().slice(0, 12)}`;

  let leaseExpired = false;
  const tx = db.transaction((): WorkerArtifactRecord | null => {
    const now = input.nowMs ?? Date.now();
    const nowIso = new Date(now).toISOString();
    assertPrincipalActiveInDb(db, input.principalId, now);
    const worker = getHubWorker(db, input.workerId);
    if (!worker || worker.revokedAt || worker.principalId !== input.principalId) {
      throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
    }
    const job = getWorkerJob(db, input.jobId);
    if (!job) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    if (job.assignedWorkerId !== input.workerId || job.leaseId !== input.leaseId) {
      throw new Error('FORBIDDEN: WIP 上传租约或 Worker 身份与当前代次不匹配。');
    }
    if (!job.requiresWrite) {
      throw new Error('WRITEBACK_READONLY_FORBIDDEN: 只读任务禁止上传 WIP 代码快照。');
    }
    if (job.writebackWriteScopeCorrupted) {
      throw new Error('WRITEBACK_SCOPE_CORRUPTED: 任务冻结写域损坏，拒绝 WIP 上传。');
    }
    if (!job.writebackSourceCommit || !SAFE_COMMIT_OID_RE.test(job.writebackSourceCommit)) {
      throw new Error(
        'WRITEBACK_BASE_MISSING: 任务缺少 Hub 权威冻结基线 sourceCommit，拒绝接受自报 WIP 基线。',
      );
    }
    if (job.writebackSourceCommit.toLowerCase() !== input.baseCommit.toLowerCase()) {
      throw new Error(
        `WRITEBACK_BASE_MISMATCH: WIP 基线 (${input.baseCommit}) 与任务冻结基线 (${job.writebackSourceCommit}) 不一致。`,
      );
    }

    if (job.status === 'running') {
      if (!job.leaseExpiresAt || job.leaseExpiresAt <= nowIso) {
        leaseExpired = expireJobIfPastLease(db, job.id, input.workerId, nowIso, {
          expectedLeaseId: input.leaseId ?? job.leaseId ?? '',
          onlyIfRunning: true,
        });
        return null;
      }
    } else if (
      job.status === 'failed' ||
      job.status === 'cancelled' ||
      job.status === 'needs_worker_attention'
    ) {
      if (!job.wipUploadDeadlineAt || nowIso > job.wipUploadDeadlineAt) {
        throw new Error('WORKER_WIP_WINDOW_EXPIRED: WIP 终态上传窗口已过期，拒绝上传。');
      }
    } else {
      throw new Error(
        `WORKER_WIP_STATE_INVALID: 当前任务状态 (${job.status}) 不允许上传 WIP 半成品。`,
      );
    }

    const stats = db
      .prepare(
        `select count(*) as cnt, coalesce(sum(size_bytes), 0) as total_bytes
         from hub_worker_artifacts
         where job_id = ? and attempt = ?`,
      )
      .get(job.id, job.attempt) as { cnt: number; total_bytes: number };
    if (stats.cnt >= MAX_WORKER_JOB_ARTIFACTS) {
      throw new Error(
        `WORKER_ARTIFACT_LIMIT_EXCEEDED: 单次任务产物数量已达上限 (${MAX_WORKER_JOB_ARTIFACTS})。`,
      );
    }
    if (stats.total_bytes + input.sizeBytes > MAX_TOTAL_WORKER_ARTIFACT_BYTES) {
      throw new Error(
        `WORKER_ARTIFACT_TOTAL_EXCEEDED: 单次任务产物总大小超过 ${MAX_TOTAL_WORKER_ARTIFACT_BYTES} 字节上限。`,
      );
    }

    try {
      db.prepare(
        `insert into hub_worker_artifacts
          (id, job_id, worker_id, attempt, kind, filename, mime_type, sha256, size_bytes, storage_path, wip, base_commit, head_commit, created_at)
         values (?, ?, ?, ?, 'git_bundle', ?, 'application/x-git-bundle', ?, ?, ?, 1, ?, ?, ?)`,
      ).run(
        id,
        job.id,
        input.workerId,
        job.attempt,
        input.filename,
        input.sha256,
        input.sizeBytes,
        input.storagePath,
        input.baseCommit,
        input.headCommit,
        nowIso,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed/iu.test(msg)) {
        throw new Error('WORKER_WIP_DUPLICATE: 当前任务代次已上传过 WIP 半成品，拒绝重复上传。');
      }
      throw err;
    }

    appendHubAuditEvent(db, {
      type: 'hub.worker.wip_uploaded',
      principalId: input.principalId,
      principalKind: 'worker',
      projectId: job.projectId,
      surface: 'worker',
      payload: {
        artifactId: id,
        jobId: job.id,
        workerId: input.workerId,
        attempt: job.attempt,
        sha256: input.sha256,
        sizeBytes: input.sizeBytes,
        baseCommit: input.baseCommit,
        headCommit: input.headCommit,
      },
    });

    return {
      id,
      jobId: job.id,
      workerId: input.workerId,
      attempt: job.attempt,
      kind: 'git_bundle',
      filename: input.filename,
      mimeType: 'application/x-git-bundle',
      sha256: input.sha256,
      sizeBytes: input.sizeBytes,
      storagePath: input.storagePath,
      wip: true,
      baseCommit: input.baseCommit,
      headCommit: input.headCommit,
      descriptor: toWorkerArtifactDescriptor({
        id,
        kind: 'git_bundle',
        sha256: input.sha256,
        sizeBytes: input.sizeBytes,
      }),
      createdAt: nowIso,
    };
  });
  const wipArt = tx.immediate();
  if (!wipArt) {
    if (leaseExpired) settleInterruptedWorkerJobsBudget(db, [input.jobId]);
    throw new Error('WORKER_LEASE_LOST: 运行中租约已过期，拒绝 WIP 上传。');
  }
  return wipArt;
}

export function getLatestWorkerWipArtifact(
  db: TekonDatabase,
  jobId: string,
  expectedAttempt?: number,
  expectedWorkerId?: string | null,
): WorkerArtifactRecord | null {
  const job = getWorkerJob(db, jobId);
  const targetAttempt = expectedAttempt ?? job?.attempt;
  const targetWorkerId =
    expectedWorkerId !== undefined ? expectedWorkerId : (job?.assignedWorkerId ?? null);
  // R4-01: NEVER widen WIP lookup across workers when worker identity is missing!
  if (!targetWorkerId || !targetWorkerId.trim()) {
    return null;
  }
  const artifacts = listWorkerArtifacts(db, jobId).filter(
    (a) =>
      a.wip &&
      a.kind === 'git_bundle' &&
      (targetAttempt === undefined || a.attempt === targetAttempt) &&
      a.workerId === targetWorkerId,
  );
  return artifacts.length > 0 ? artifacts[artifacts.length - 1]! : null;
}

/**
 * Atomically persists writeback commit intent & recovery payload
 * BEFORE acquiring project lock or updating Git refs, extending lease to 120s.
 * Strictly binds execution identity `(workerId, leaseId, attempt)`, rejects `oldOid === newOid`,
 * rejects jobs already in separate `handoff_commit_state = 'pending'`, and persists the exact
 * prevalidated handoff payload (never silently redacting to bypass secret rejection!).
 */
export function markWorkerJobWritebackPending(
  db: TekonDatabase,
  input: {
    jobId: string;
    workerId: string;
    principalId: string;
    leaseId: string;
    targetRef: string;
    oldOid: string;
    newOid: string;
    artifactSha256: string;
    handoffPayload?: Record<string, unknown> | null;
    leaseTtlMs?: number;
    nowMs?: number;
  },
): WorkerJobRecord {
  if (
    !SAFE_COMMIT_OID_RE.test(input.newOid) ||
    input.newOid === '0000000000000000000000000000000000000000'
  ) {
    throw new Error('WRITEBACK_BUNDLE_INVALID: 持久化回写意图必须提供服务端核验后的非零目标 OID。');
  }
  if (input.oldOid === input.newOid) {
    throw new Error(
      'WRITEBACK_NOOP_NOT_PENDING: 目标引用已处于预期 OID（oldOid === newOid），禁止写入歧义 pending 意图。',
    );
  }
  const leaseTtlMs = Math.max(15_000, Math.min(300_000, input.leaseTtlMs ?? 120_000));
  // Strictly sanitize & whitelist Fact 1 recovery payload BEFORE persistence so free-text fields
  // (summary, documentContent, changedPaths, extra keys) can NEVER persist raw secrets!
  const sanitizeFact1Payload = (
    raw: Record<string, unknown> | null | undefined,
  ): Record<string, unknown> | null => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out: Record<string, unknown> = {};
    if (typeof raw.summary === 'string') {
      out.summary = redactSecrets(raw.summary).content;
    }
    if (typeof raw.documentContent === 'string') {
      out.documentContent = redactSecrets(raw.documentContent).content;
    }
    if (typeof raw.executorIdentity === 'string') {
      const trimmedExec = raw.executorIdentity.trim().slice(0, 128);
      if (trimmedExec && isSecretFreeExact(trimmedExec)) {
        out.executorIdentity = trimmedExec;
      }
    }
    if (raw.canonicalResult && typeof raw.canonicalResult === 'object' && !Array.isArray(raw.canonicalResult)) {
      const cleanCanon = sanitizeWorkerCompletionResult(
        raw.canonicalResult as Record<string, unknown>,
      );
      if (cleanCanon) out.canonicalResult = cleanCanon;
    }
    if (raw.usage && typeof raw.usage === 'object' && !Array.isArray(raw.usage)) {
      const cleanWrap = sanitizeWorkerCompletionResult({ usage: raw.usage });
      if (cleanWrap?.usage) out.usage = cleanWrap.usage;
    }
    if (
      typeof raw.artifactId === 'string' &&
      SAFE_DRIVER_ID_RE.test(raw.artifactId) &&
      isSecretFreeExact(raw.artifactId)
    ) {
      out.artifactId = raw.artifactId;
    }
    if (typeof raw.artifactSizeBytes === 'number' && Number.isInteger(raw.artifactSizeBytes) && raw.artifactSizeBytes >= 0) {
      out.artifactSizeBytes = raw.artifactSizeBytes;
    }
    if (typeof raw.commitCount === 'number' && Number.isInteger(raw.commitCount) && raw.commitCount >= 0) {
      out.commitCount = raw.commitCount;
    }
    if (Array.isArray(raw.changedPaths)) {
      out.changedPaths = raw.changedPaths
        .filter((p): p is string => typeof p === 'string' && p.length <= 300)
        .map((p) => redactSecrets(p).content);
    }
    if (Array.isArray(raw.evidenceArtifactIds)) {
      out.evidenceArtifactIds = raw.evidenceArtifactIds.filter(
        (x): x is string =>
          typeof x === 'string' &&
          SAFE_DRIVER_ID_RE.test(x) &&
          isSecretFreeExact(x),
      );
    }
    if (
      typeof raw.handoffCommitKey === 'string' &&
      raw.handoffCommitKey.trim().length > 0 &&
      raw.handoffCommitKey.length <= 200 &&
      isSecretFreeExact(raw.handoffCommitKey)
    ) {
      out.handoffCommitKey = raw.handoffCommitKey.trim();
    }
    return out;
  };
  // R4-18: Validate RAW `input.handoffPayload` via `extractAuthoritativeFact1UsageSource` BEFORE
  // `sanitizeFact1Payload` drops non-numeric/empty fields or merges slots! This guarantees 100%
  // identical dual-slot conflict & identity semantics between Fact 1 creation and recovery paths!
  const rawFact1Check = extractAuthoritativeFact1UsageSource(
    input.handoffPayload as Record<string, unknown> | undefined,
  );
  if (rawFact1Check.conflict) {
    throw new Error(
      'BUDGET_RESERVATION_MISMATCH: Fact 1 顶层 usage 与 canonicalResult.usage 存在冲突或非法计价字段，拒绝持久化冲突用量。',
    );
  }
  const rawTopUsage = input.handoffPayload?.usage;
  const rawCanonUsage =
    input.handoffPayload?.canonicalResult &&
    typeof input.handoffPayload.canonicalResult === 'object' &&
    !Array.isArray(input.handoffPayload.canonicalResult)
      ? (input.handoffPayload.canonicalResult as Record<string, unknown>).usage
      : undefined;
  const sanitizedFact1Payload = sanitizeFact1Payload(input.handoffPayload);
  const fact1Usage =
    sanitizedFact1Payload?.usage &&
    typeof sanitizedFact1Payload.usage === 'object' &&
    !Array.isArray(sanitizedFact1Payload.usage)
      ? (sanitizedFact1Payload.usage as Record<string, unknown>)
      : null;
  const fact1CanonUsage =
    sanitizedFact1Payload?.canonicalResult &&
    typeof sanitizedFact1Payload.canonicalResult === 'object' &&
    !Array.isArray(sanitizedFact1Payload.canonicalResult)
      ? ((sanitizedFact1Payload.canonicalResult as Record<string, unknown>).usage as
          | Record<string, unknown>
          | undefined) ?? null
      : null;
  if (hasInvalidPricingIdentity(fact1Usage) || hasInvalidPricingIdentity(fact1CanonUsage)) {
    throw new Error(
      'BUDGET_INVALID_IDENTITY: 回写完成载荷的 usage.driver/model 非法，拒绝持久化 Fact 1 提交意图。',
    );
  }
  if (fact1Usage && fact1CanonUsage) {
    const sameField = (k: string) => fact1Usage[k] === fact1CanonUsage[k];
    const matches =
      sameField('driver') &&
      sameField('model') &&
      sameField('inputTokens') &&
      sameField('outputTokens') &&
      sameField('cachedTokens') &&
      sameField('cacheWriteTokens') &&
      sameField('costUsd');
    if (!matches) {
      throw new Error(
        'BUDGET_RESERVATION_MISMATCH: Fact 1 顶层 usage 与 canonicalResult.usage 不一致，拒绝持久化冲突用量。',
      );
    }
  }
  if (sanitizedFact1Payload) {
    const canonicalUsage = fact1Usage ?? fact1CanonUsage;
    if (canonicalUsage) {
      sanitizedFact1Payload.usage = canonicalUsage;
      if (
        sanitizedFact1Payload.canonicalResult &&
        typeof sanitizedFact1Payload.canonicalResult === 'object' &&
        !Array.isArray(sanitizedFact1Payload.canonicalResult)
      ) {
        (sanitizedFact1Payload.canonicalResult as Record<string, unknown>).usage = canonicalUsage;
      }
    }
  }
  const exactHandoffJson = sanitizedFact1Payload
    ? JSON.stringify(sanitizedFact1Payload)
    : null;
  let leaseExpired = false;
  const tx = db.transaction(() => {
    const now = input.nowMs ?? Date.now();
    const nowIso = new Date(now).toISOString();
    const nextExpiresAt = new Date(now + leaseTtlMs).toISOString();
    assertPrincipalActiveInDb(db, input.principalId, now);
    const worker = getHubWorker(db, input.workerId);
    if (!worker || worker.revokedAt || worker.principalId !== input.principalId) {
      throw new Error('FORBIDDEN: Worker 身份无效或已吊销。');
    }
    const existing = getWorkerJob(db, input.jobId);
    if (!existing) throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
    // Independently validate BOTH top-level usage AND canonicalResult.usage against reserved job identity!
    const topUsageCheck = checkCompletionUsagePricingMismatch(existing, rawTopUsage);
    if (!topUsageCheck.ok) {
      throw new Error(topUsageCheck.message);
    }
    const canonUsageCheck = checkCompletionUsagePricingMismatch(existing, rawCanonUsage);
    if (!canonUsageCheck.ok) {
      throw new Error(canonUsageCheck.message);
    }
    if (existing.status === 'cancelled') {
      throw new Error('WORKER_JOB_CANCELLED: 任务已被取消，拒绝回写落地。');
    }
    if (existing.writebackWriteScopeCorrupted) {
      throw new Error('WRITEBACK_SCOPE_CORRUPTED: 任务冻结写域损坏，拒绝回写落地。');
    }
    if (
      existing.assignedWorkerId !== input.workerId ||
      existing.leaseId !== input.leaseId ||
      existing.status !== 'running' ||
      !existing.leaseExpiresAt ||
      existing.leaseExpiresAt <= nowIso
    ) {
      leaseExpired = expireJobIfPastLease(db, input.jobId, input.workerId, nowIso, {
        expectedLeaseId: input.leaseId,
        onlyIfRunning: true,
      });
      return null;
    }
    // Exclusive commit ownership CAS: ONLY initial transition (`writebackCommitState === null`) acquires execution ownership!
    // Concurrent duplicate requests while already `pending`/`project_recorded` MUST fail with `WORKER_JOB_COMMIT_PENDING`
    // so a second concurrent request can NEVER acquire duplicate ownership or roll back an in-flight commit!
    if (existing.writebackCommitState !== null) {
      throw new Error(
        'WORKER_JOB_COMMIT_PENDING: 该任务已锁定回写提交意图，禁止并发重复提交或覆盖目标引用。',
      );
    }
    if (existing.handoffCommitState === 'pending') {
      throw new Error(
        'WORKER_JOB_COMMIT_PENDING: 任务已进入独立交接提交态，禁止并发启动回写意图。',
      );
    }
    const sanitizedCommitKey =
      typeof sanitizedFact1Payload?.handoffCommitKey === 'string' &&
      sanitizedFact1Payload.handoffCommitKey.trim().length > 0
        ? sanitizedFact1Payload.handoffCommitKey.trim()
        : null;
    const handoffCommitKey =
      existing.jobKind === 'handoff_claim'
        ? sanitizedCommitKey ?? `wjob:${existing.id}:attempt:${existing.attempt}`
        : null;
    const res = db
      .prepare(
        `update hub_worker_jobs
         set lease_expires_at = ?,
             writeback_deadline_at = coalesce(writeback_deadline_at, ?),
             writeback_commit_state = 'pending',
             writeback_target_ref = ?,
             writeback_old_oid = ?,
             writeback_new_oid = ?,
             writeback_artifact_sha256 = ?,
             writeback_handoff_payload_json = coalesce(?, writeback_handoff_payload_json),
             handoff_commit_key = case when job_kind = 'handoff_claim' then coalesce(handoff_commit_key, ?) else handoff_commit_key end,
             handoff_commit_state = case when job_kind = 'handoff_claim' then 'pending' else handoff_commit_state end,
             updated_at = ?
         where id = ? and assigned_worker_id = ? and lease_id = ?
           and status = 'running' and lease_expires_at > ?
           and writeback_commit_state is null
           and (handoff_commit_state is null or handoff_commit_state != 'pending')`,
      )
      .run(
        nextExpiresAt,
        nextExpiresAt,
        input.targetRef,
        input.oldOid,
        input.newOid,
        input.artifactSha256,
        exactHandoffJson,
        handoffCommitKey,
        nowIso,
        input.jobId,
        input.workerId,
        input.leaseId,
        nowIso,
      );
    if (res.changes !== 1) {
      leaseExpired = expireJobIfPastLease(db, input.jobId, input.workerId, nowIso, {
        expectedLeaseId: input.leaseId,
        onlyIfRunning: true,
      });
      return null;
    }
    appendHubAuditEvent(db, {
      type: 'hub.worker.writeback_landing_intent',
      principalId: input.principalId,
      principalKind: 'worker',
      projectId: existing.projectId,
      payload: {
        jobId: existing.id,
        runId: existing.runId,
        nodeId: existing.nodeId,
        attempt: existing.attempt,
        targetRef: input.targetRef,
        oldOid: input.oldOid,
        newOid: input.newOid,
        artifactSha256: input.artifactSha256,
      },
    });
    return getWorkerJob(db, input.jobId)!;
  });
  const updated = tx.immediate();
  if (!updated) {
    if (leaseExpired) settleInterruptedWorkerJobsBudget(db, [input.jobId]);
    throw new Error('WORKER_LEASE_LOST: 任务租约已过期或失效，拒绝持久化回写意图。');
  }
  return updated;
}

export function markWorkerJobWritebackProjectRecorded(
  db: TekonDatabase,
  jobId: string,
  expectedAttempt: number,
): WorkerJobRecord | null {
  const nowIso = new Date().toISOString();
  const res = db
    .prepare(
      `update hub_worker_jobs
       set writeback_commit_state = 'project_recorded', updated_at = ?
       where id = ? and attempt = ? and writeback_commit_state = 'pending'`,
    )
    .run(nowIso, jobId, expectedAttempt);
  return res.changes === 1 ? getWorkerJob(db, jobId) : null;
}

export function markWorkerJobWritebackRolledBack(
  db: TekonDatabase,
  input: {
    jobId: string;
    expectedAttempt: number;
    targetStatus?: 'failed' | 'interrupted';
    errorMessage: string;
    nowMs?: number;
  },
): WorkerJobRecord | null {
  const now = input.nowMs ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const wipDeadlineIso = new Date(now + DEFAULT_WIP_UPLOAD_WINDOW_MS).toISOString();
  const toStatus = input.targetStatus ?? 'interrupted';
  const tx = db.transaction(() => {
    const existing = getWorkerJob(db, input.jobId);
    if (!existing || existing.attempt !== input.expectedAttempt) return null;
    const rollbackDiag =
      /conflict|diverg|write_scope|write-scope/iu.test(input.errorMessage)
        ? 'writeback_conflict'
        : 'writeback_failed';
    const res = db
      .prepare(
        `update hub_worker_jobs
         set writeback_commit_state = 'rolled_back',
             handoff_commit_state = case when handoff_commit_state = 'pending' then null else handoff_commit_state end,
             status = ?,
             attention_reason = coalesce(attention_reason, ?),
             error_message = ?,
             wip_upload_deadline_at = coalesce(wip_upload_deadline_at, ?),
             completed_at = case when ? = 'failed' then ? else completed_at end,
             updated_at = ?
         where id = ? and attempt = ? and writeback_commit_state = 'pending'`,
      )
      .run(
        toStatus,
        rollbackDiag,
        redactSecrets(input.errorMessage).content.slice(0, 1500),
        wipDeadlineIso,
        toStatus,
        nowIso,
        nowIso,
        input.jobId,
        input.expectedAttempt,
      );
    if (res.changes !== 1) return null;
    db.prepare(
      `update hub_worker_job_attempts
       set diagnostic_code = coalesce(diagnostic_code, ?), updated_at = ?
       where job_id = ? and attempt = ?`,
    ).run(rollbackDiag, nowIso, input.jobId, input.expectedAttempt);
    if (
      existing.assignedWorkerId &&
      (existing.status === 'leased' || existing.status === 'running')
    ) {
      db.prepare(
        `update hub_workers set active_jobs = max(0, active_jobs - 1), updated_at = ? where id = ?`,
      ).run(nowIso, existing.assignedWorkerId);
    }
    if (existing.dispatchAdmitted && existing.payload.standaloneManual !== true) {
      // Preserve frozen real usage via unified Fact 1 dual-usage conflict check + terminal resolver!
      let parsedFb: Record<string, unknown> | null = null;
      if (existing.writebackHandoffPayloadJson) {
        try {
          const parsed = JSON.parse(existing.writebackHandoffPayloadJson);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedFb = parsed as Record<string, unknown>;
          }
        } catch {
          parsedFb = null;
        }
      }
      const authFact1 = extractAuthoritativeFact1UsageSource(parsedFb, existing);
      const resolvedOutbox = resolveTerminalWorkerJobOutboxUsage(existing, authFact1.usageSource, {
        defaultInterruptUnknown: true,
        precheckFailed: authFact1.conflict,
      });
      enqueueWorkerBudgetSettlementInTx(db, {
        idempotencyKey: `worker_job:${existing.id}:${existing.attempt}:inv1`,
        projectId: existing.projectId,
        runId: existing.runId,
        jobId: existing.id,
        attempt: existing.attempt,
        invocationId: 'inv1',
        reservationId: `wres:${existing.id}:a${existing.attempt}:inv1`,
        source: 'worker_job',
        attemptUnits: 1,
        usage: resolvedOutbox.usage,
        unknownReason: resolvedOutbox.unknownReason,
        nowIso,
      });
    }
    appendHubAuditEvent(db, {
      type: 'hub.worker.writeback_rolled_back',
      principalId: null,
      principalKind: null,
      projectId: existing.projectId,
      payload: {
        jobId: existing.id,
        runId: existing.runId,
        nodeId: existing.nodeId,
        attempt: input.expectedAttempt,
        targetRef: existing.writebackTargetRef,
        toStatus,
      },
    });
    return getWorkerJob(db, input.jobId)!;
  });
  return tx.immediate();
}

export function markWorkerJobWritebackConflict(
  db: TekonDatabase,
  input: { jobId: string; expectedAttempt: number; errorMessage: string; nowMs?: number },
): WorkerJobRecord | null {
  const now = input.nowMs ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const tx = db.transaction(() => {
    const existing = getWorkerJob(db, input.jobId);
    if (!existing || existing.attempt !== input.expectedAttempt) return null;
    const res = db
      .prepare(
        `update hub_worker_jobs
         set writeback_commit_state = 'conflict',
             handoff_commit_state = case when handoff_commit_state = 'pending' then null else handoff_commit_state end,
             status = 'needs_worker_attention',
             attention_reason = 'writeback_conflict',
             error_message = ?,
             updated_at = ?
         where id = ? and attempt = ? and writeback_commit_state = 'pending'`,
      )
      .run(
        redactSecrets(input.errorMessage).content.slice(0, 1500),
        nowIso,
        input.jobId,
        input.expectedAttempt,
      );
    if (res.changes !== 1) return null;
    db.prepare(
      `update hub_worker_job_attempts
       set diagnostic_code = 'writeback_conflict', updated_at = ?
       where job_id = ? and attempt = ?`,
    ).run(nowIso, input.jobId, input.expectedAttempt);
    if (
      existing.assignedWorkerId &&
      (existing.status === 'leased' || existing.status === 'running')
    ) {
      db.prepare(
        `update hub_workers set active_jobs = max(0, active_jobs - 1), updated_at = ? where id = ?`,
      ).run(nowIso, existing.assignedWorkerId);
    }
    if (existing.dispatchAdmitted && existing.payload.standaloneManual !== true) {
      let parsedFb: Record<string, unknown> | null = null;
      if (existing.writebackHandoffPayloadJson) {
        try {
          const parsed = JSON.parse(existing.writebackHandoffPayloadJson);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedFb = parsed as Record<string, unknown>;
          }
        } catch {
          parsedFb = null;
        }
      }
      const authFact1 = extractAuthoritativeFact1UsageSource(parsedFb, existing);
      const resolvedOutbox = resolveTerminalWorkerJobOutboxUsage(existing, authFact1.usageSource, {
        defaultInterruptUnknown: true,
        precheckFailed: authFact1.conflict,
      });
      enqueueWorkerBudgetSettlementInTx(db, {
        idempotencyKey: `worker_job:${existing.id}:${existing.attempt}:inv1`,
        projectId: existing.projectId,
        runId: existing.runId,
        jobId: existing.id,
        attempt: existing.attempt,
        invocationId: 'inv1',
        reservationId: `wres:${existing.id}:a${existing.attempt}:inv1`,
        source: 'worker_job',
        attemptUnits: 1,
        usage: resolvedOutbox.usage,
        unknownReason: resolvedOutbox.unknownReason,
        nowIso,
      });
    }
    return getWorkerJob(db, input.jobId)!;
  });
  return tx.immediate();
}

/**
 * Dedicated post-commit conflict transition when Fact 3 (`project_recorded`, or verified project DB commit
 * after a crash while Hub was still `pending`) already committed in project DB, yet the Git ref diverged.
 * Preserves the committed project fact and moves the job out of the active recovery scan queue.
 */
export function markWorkerJobWritebackPostCommitConflict(
  db: TekonDatabase,
  input: {
    jobId: string;
    expectedAttempt: number;
    errorMessage: string;
    /** Set true ONLY when caller proved Fact 3 already committed in project DB before Hub marked `project_recorded`. */
    allowFromPendingAfterProjectCommit?: boolean;
    nowMs?: number;
  },
): WorkerJobRecord | null {
  const now = input.nowMs ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const tx = db.transaction(() => {
    const existing = getWorkerJob(db, input.jobId);
    if (!existing || existing.attempt !== input.expectedAttempt) return null;
    const stateFilter = input.allowFromPendingAfterProjectCommit
      ? `writeback_commit_state in ('project_recorded', 'pending')`
      : `writeback_commit_state = 'project_recorded'`;
    const res = db
      .prepare(
        `update hub_worker_jobs
         set writeback_commit_state = 'post_commit_conflict',
             handoff_commit_state = null,
             status = 'needs_worker_attention',
             attention_reason = 'writeback_conflict',
             error_message = ?,
             updated_at = ?
         where id = ? and attempt = ? and ${stateFilter}`,
      )
      .run(
        redactSecrets(input.errorMessage).content.slice(0, 1500),
        nowIso,
        input.jobId,
        input.expectedAttempt,
      );
    if (res.changes !== 1) return null;
    db.prepare(
      `update hub_worker_job_attempts
       set diagnostic_code = 'writeback_conflict', updated_at = ?
       where job_id = ? and attempt = ?`,
    ).run(nowIso, input.jobId, input.expectedAttempt);
    if (
      existing.assignedWorkerId &&
      (existing.status === 'leased' || existing.status === 'running')
    ) {
      db.prepare(
        `update hub_workers set active_jobs = max(0, active_jobs - 1), updated_at = ? where id = ?`,
      ).run(nowIso, existing.assignedWorkerId);
    }
    // Durably settle budget on post_commit_conflict preserving frozen Fact 1 usage via unified resolver!
    if (existing.payload.standaloneManual !== true) {
      let parsedFb: Record<string, unknown> | null = null;
      if (existing.writebackHandoffPayloadJson) {
        try {
          const parsed = JSON.parse(existing.writebackHandoffPayloadJson);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedFb = parsed as Record<string, unknown>;
          }
        } catch {
          parsedFb = null;
        }
      }
      const authFact1 = extractAuthoritativeFact1UsageSource(parsedFb, existing);
      const resolvedOutbox = resolveTerminalWorkerJobOutboxUsage(existing, authFact1.usageSource, {
        defaultInterruptUnknown: true,
        precheckFailed: authFact1.conflict,
      });
      enqueueWorkerBudgetSettlementInTx(db, {
        idempotencyKey: `worker_job:${existing.id}:${existing.attempt}:inv1`,
        projectId: existing.projectId,
        runId: existing.runId,
        jobId: existing.id,
        attempt: existing.attempt,
        invocationId: 'inv1',
        reservationId: `wres:${existing.id}:a${existing.attempt}:inv1`,
        source: 'worker_job',
        attemptUnits: 1,
        usage: resolvedOutbox.usage,
        unknownReason: resolvedOutbox.unknownReason,
        nowIso,
      });
    }
    appendHubAuditEvent(db, {
      type: 'hub.worker.writeback_post_commit_conflict',
      principalId: null,
      principalKind: null,
      projectId: existing.projectId,
      payload: {
        jobId: existing.id,
        runId: existing.runId,
        nodeId: existing.nodeId,
        attempt: input.expectedAttempt,
        targetRef: existing.writebackTargetRef,
      },
    });
    return getWorkerJob(db, input.jobId)!;
  });
  return tx.immediate();
}
