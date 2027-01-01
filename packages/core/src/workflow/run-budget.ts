import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';

import { appendAuditEventTxn } from '../audit/logger.js';
import type { TekonDatabase } from '../db/connection.js';
import { parseJsonObjectStrict } from '../db/json-strict.js';
import { buildCanonicalExecAttemptKeys } from '../hub/outbox-collision.js';
import { lookupModelPrice } from '../runtime/model-pricing.js';
import {
  SESSION_EVENT_SCHEMA_VERSION,
  sessionEventSchema,
  type SessionEvent,
} from '../types/session-contract.js';
import { TekonDomainError } from './errors.js';

export function estimateCostUsdFromPricing(
  driver: string,
  model: string,
  inputTokens: number,
  outputTokens: number,
): number | null {
  const rate = lookupModelPrice(driver, model);
  if (!rate) return null;
  return (
    (inputTokens * rate.inputPerMillionUsd + outputTokens * rate.outputPerMillionUsd) /
    1_000_000
  );
}

export const runBudgetLimitsSchema = z
  .object({
    maxTokens: z.number().int().positive().max(1_000_000_000).optional(),
    maxCostUsd: z.number().finite().positive().max(1_000_000).optional(),
    maxAttempts: z.number().int().positive().max(10_000).optional(),
    maxReassignments: z.number().int().positive().max(10_000).optional(),
    maxParallelFanout: z.number().int().positive().max(128).optional(),
  })
  .strict();

export type RunBudgetLimits = z.infer<typeof runBudgetLimitsSchema>;

export type RunBudgetDimension =
  | 'maxTokens'
  | 'maxCostUsd'
  | 'maxAttempts'
  | 'maxReassignments'
  | 'maxParallelFanout';

export interface RunBudgetUsage {
  tokens: number;
  costUsd: number;
  attempts: number;
  reassignments: number;
  activeFanout: number;
  reservedTokens: number;
  reservedCostUsd: number;
  reservedAttempts: number;
  reservedReassignments: number;
  unknownTokensCount: number;
  unknownCostCount: number;
}

export interface RunBudgetTripRecord {
  dimension: RunBudgetDimension;
  reason: string;
  limit: number;
  current: number;
  projected: number;
  trippedAt: string;
}

/**
 * Typed error raised strictly when budget admission/settlement rejects execution.
 * Callers MUST distinguish this from arbitrary post-exec errors whose message happens to
 * begin with `RUN_BUDGET_EXCEEDED` so post-exec settlement is never skipped!
 */
export class RunBudgetExceededError extends Error {
  readonly trip?: RunBudgetTripRecord;

  constructor(message: string, trip?: RunBudgetTripRecord) {
    super(message);
    this.name = 'RunBudgetExceededError';
    this.trip = trip;
  }
}

function parseStrictNonNegativeInt(
  value: unknown,
  fieldName: string,
  defaultValue = 0,
): number {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(
      `BUDGET_INVALID_UNITS: ${fieldName} 必须为非负整数，实际收到 ${String(value)}。`,
    );
  }
  return value;
}

export interface RunBudgetSnapshot {
  limits: RunBudgetLimits | null;
  usage: RunBudgetUsage;
  trip: RunBudgetTripRecord | null;
  budgetFactVersion?: number;
  budgetStopGeneration?: number;
  budgetStopActive?: boolean;
  acknowledgedUnknownTokensMaxRowid?: number;
  acknowledgedUnknownCostMaxRowid?: number;
}

export const LOCAL_BUDGET_EVENT_SOURCES = [
  'local_invocation',
  'failover',
  'planning',
  'followup',
  'orchestrator_reassign',
] as const;

export const WORKER_BUDGET_EVENT_SOURCES = [
  'worker_job',
  'worker_reassign',
  'worker_usage_adjustment',
] as const;

export type LocalBudgetEventSource = (typeof LOCAL_BUDGET_EVENT_SOURCES)[number];
export type WorkerBudgetEventSource = (typeof WORKER_BUDGET_EVENT_SOURCES)[number];

export type RunBudgetEventSource = LocalBudgetEventSource | WorkerBudgetEventSource;

export function isLocalBudgetEventSource(source: string): source is LocalBudgetEventSource {
  return (LOCAL_BUDGET_EVENT_SOURCES as readonly string[]).includes(source);
}

export function isWorkerBudgetEventSource(source: string): source is WorkerBudgetEventSource {
  return (WORKER_BUDGET_EVENT_SOURCES as readonly string[]).includes(source);
}

export type BudgetNotificationSourceKind =
  | 'reserve_reject'
  | 'settlement_event'
  | 'limit_update'
  | 'deferred_trip'
  | 'legacy_v12';

export interface FrozenTripNotification {
  id: string;
  runId: string;
  decisionVersion: number;
  trip: RunBudgetTripRecord;
  sourceKind: BudgetNotificationSourceKind;
  sourceId: string | null;
  factDigestSha256: string | null;
}

export type TripNotificationResult =
  | { kind: 'none' }
  | { kind: 'present'; notification: FrozenTripNotification; deliveredAt: string | null }
  | {
      kind: 'unavailable';
      notificationId: string | null;
      reason:
        | 'PROJECT_NOTIFICATION_ROW_MISSING'
        | 'PROJECT_NOTIFICATION_CORRUPT'
        | 'NOTIFICATION_LINK_MISMATCH';
      candidateNotificationIds?: string[];
      conflictDetail?: {
        targetRunId: string;
        targetSourceKind: string;
        targetSourceId: string | null;
      };
    };

function canonicalJsonValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalJsonValue);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(v as Record<string, unknown>).sort()) {
      const val = (v as Record<string, unknown>)[key];
      if (val !== undefined) out[key] = canonicalJsonValue(val);
    }
    return out;
  }
  return v;
}

export function computeBudgetNotificationDigest(input: {
  notificationId: string;
  runId: string;
  decisionVersion: number;
  trip: RunBudgetTripRecord;
  sourceKind: BudgetNotificationSourceKind;
  sourceId: string | null;
}): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalJsonValue(input)))
    .digest('hex');
}

const VALID_BUDGET_DIMENSIONS: ReadonlySet<string> = new Set([
  'maxTokens',
  'maxCostUsd',
  'maxAttempts',
  'maxReassignments',
  'maxParallelFanout',
]);

export function parseValidRunBudgetTripRecord(raw: unknown): RunBudgetTripRecord | null {
  if (typeof raw !== 'string') return null;
  const parsed = parseJsonObjectStrict(raw);
  if (!parsed.ok) return null;
  const obj = parsed.value;
  if (
    typeof obj.dimension !== 'string' ||
    !VALID_BUDGET_DIMENSIONS.has(obj.dimension) ||
    typeof obj.reason !== 'string' ||
    !obj.reason.trim() ||
    typeof obj.limit !== 'number' ||
    !Number.isFinite(obj.limit) ||
    typeof obj.current !== 'number' ||
    !Number.isFinite(obj.current) ||
    typeof obj.projected !== 'number' ||
    !Number.isFinite(obj.projected) ||
    typeof obj.trippedAt !== 'string' ||
    !obj.trippedAt.trim()
  ) {
    return null;
  }
  return obj as unknown as RunBudgetTripRecord;
}

export interface RunBudgetEventRowLite {
  rowid: number;
  idempotency_key: string;
  run_id: string;
  source: string;
  attempt_units: number;
  reassignment_units: number;
  tokens: number;
  cost_usd: number;
  cost_known: number;
  tokens_known: number;
  identity_json: string | null;
  reservation_id: string | null;
  reservation_origin_version: number;
  corrupt_identity_reason: string | null;
  resolved_unknown_tokens: number;
  resolved_unknown_cost: number;
  reserved_driver: string | null;
  reserved_model: string | null;
  trip_notification_id: string | null;
  created_at: string;
}

export function isValidAdjustmentDimension(
  ev: Pick<
    RunBudgetEventRowLite,
    'idempotency_key' | 'resolved_unknown_tokens' | 'resolved_unknown_cost'
  >,
  tokensAdjKey: string,
  costAdjKey: string,
): boolean {
  const rt = Number(ev.resolved_unknown_tokens);
  const rc = Number(ev.resolved_unknown_cost);
  return (
    (ev.idempotency_key === tokensAdjKey && rt === 1 && rc === 0) ||
    (ev.idempotency_key === costAdjKey && rt === 0 && rc === 1)
  );
}

/**
 * Shared attempt-scoped adjustment event reader.
 * Constructs canonical string keys in TypeScript and binds them via `?` parameters
 * (NEVER using SQL `||` numeric concatenation which turns JS numbers into `2.0`).
 */
export function readAttemptAdjustmentEvents(
  db: TekonDatabase,
  jobId: string,
  attempt: number,
): RunBudgetEventRowLite[] {
  const keys = buildCanonicalExecAttemptKeys(jobId, attempt);
  return db
    .prepare(
      `select rowid, idempotency_key, run_id, source, attempt_units, reassignment_units,
              tokens, cost_usd, cost_known, tokens_known, identity_json,
              reservation_id, reservation_origin_version, corrupt_identity_reason,
              resolved_unknown_tokens, resolved_unknown_cost,
              reserved_driver, reserved_model, trip_notification_id, created_at
       from run_budget_events
       where idempotency_key in (?, ?)`,
    )
    .all(keys.tokensAdjKey, keys.costAdjKey) as RunBudgetEventRowLite[];
}

export function queryUnresolvedUnknownEvents(
  db: TekonDatabase,
  runId: string,
): {
  unresolvedUnknownTokens: Array<{ rowid: number; idempotencyKey: string }>;
  unresolvedUnknownCost: Array<{ rowid: number; idempotencyKey: string }>;
  maxUnknownTokensRowid: number;
  maxUnknownCostRowid: number;
} {
  const rows = db
    .prepare(
      `select rowid, idempotency_key, source, tokens_known, cost_known,
              identity_json, resolved_unknown_tokens, resolved_unknown_cost
       from run_budget_events
       where run_id = ?
       order by rowid asc`,
    )
    .all(runId) as Array<{
    rowid: number;
    idempotency_key: string;
    source: string;
    tokens_known: number;
    cost_known: number;
    identity_json: string | null;
    resolved_unknown_tokens: number;
    resolved_unknown_cost: number;
  }>;

  const resolvedTokensBases = new Set<string>();
  const resolvedCostBases = new Set<string>();
  for (const r of rows) {
    if (r.source !== 'worker_usage_adjustment') continue;
    const parsed = parseJsonObjectStrict(r.identity_json);
    if (!parsed.ok) continue;
    const jobId = parsed.value.workerJobId;
    const attempt = parsed.value.workerAttempt;
    const baseKey = parsed.value.baseIdempotencyKey;
    if (
      typeof jobId !== 'string' ||
      !jobId ||
      typeof attempt !== 'number' ||
      !Number.isSafeInteger(attempt) ||
      attempt < 1 ||
      typeof baseKey !== 'string'
    ) {
      continue;
    }
    const keys = buildCanonicalExecAttemptKeys(jobId, attempt);
    if (baseKey !== keys.execKey) continue;
    if (!isValidAdjustmentDimension(r, keys.tokensAdjKey, keys.costAdjKey)) continue;
    if (Number(r.resolved_unknown_tokens) === 1 && Number(r.resolved_unknown_cost) === 0) {
      resolvedTokensBases.add(baseKey);
    } else if (Number(r.resolved_unknown_tokens) === 0 && Number(r.resolved_unknown_cost) === 1) {
      resolvedCostBases.add(baseKey);
    }
  }

  const unresolvedUnknownTokens: Array<{ rowid: number; idempotencyKey: string }> = [];
  const unresolvedUnknownCost: Array<{ rowid: number; idempotencyKey: string }> = [];
  let maxUnknownTokensRowid = 0;
  let maxUnknownCostRowid = 0;

  for (const r of rows) {
    if (r.source === 'worker_usage_adjustment') continue;
    const rid = Number(r.rowid);
    if (Number(r.tokens_known) === 0 && !resolvedTokensBases.has(r.idempotency_key)) {
      unresolvedUnknownTokens.push({ rowid: rid, idempotencyKey: r.idempotency_key });
      if (rid > maxUnknownTokensRowid) maxUnknownTokensRowid = rid;
    }
    if (Number(r.cost_known) === 0 && !resolvedCostBases.has(r.idempotency_key)) {
      unresolvedUnknownCost.push({ rowid: rid, idempotencyKey: r.idempotency_key });
      if (rid > maxUnknownCostRowid) maxUnknownCostRowid = rid;
    }
  }

  return {
    unresolvedUnknownTokens,
    unresolvedUnknownCost,
    maxUnknownTokensRowid,
    maxUnknownCostRowid,
  };
}

export type RunBudgetReservationKind =
  | 'local_invocation'
  | 'failover'
  | 'planning'
  | 'followup'
  | 'orchestrator_reassign'
  | 'worker_job'
  | 'worker_reassign';

export function hasAnyBudgetLimit(limits: RunBudgetLimits | null | undefined): boolean {
  if (!limits) return false;
  return (
    limits.maxTokens !== undefined ||
    limits.maxCostUsd !== undefined ||
    limits.maxAttempts !== undefined ||
    limits.maxReassignments !== undefined ||
    limits.maxParallelFanout !== undefined
  );
}

export function parseRunBudgetLimitsStrict(raw: string | null | undefined): RunBudgetLimits | null {
  if (raw === null || raw === undefined) return null;
  if (!raw.trim()) {
    throw new Error('RUN_BUDGET_CORRUPTED: workflow_instances.budget_json 为空白字符串，拒绝降级为无预算限制。');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('RUN_BUDGET_CORRUPTED: workflow_instances.budget_json 已损坏，拒绝降级为无预算限制。');
  }
  const res = runBudgetLimitsSchema.safeParse(parsed);
  if (!res.success || !hasAnyBudgetLimit(res.data)) {
    throw new Error('RUN_BUDGET_CORRUPTED: workflow_instances.budget_json 格式非法或为空对象，拒绝降级为无预算限制。');
  }
  return res.data;
}

export function parseRunBudgetLimits(raw: string | null | undefined): RunBudgetLimits | null {
  return parseRunBudgetLimitsStrict(raw);
}

export function parseRunBudgetTrip(raw: string | null | undefined): RunBudgetTripRecord | null {
  if (!raw || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as RunBudgetTripRecord;
  } catch {
    return null;
  }
}

export function readRunBudgetUsage(db: TekonDatabase, runId: string): RunBudgetUsage {
  const ev = db
    .prepare(
      `select
         coalesce(sum(tokens), 0) as tokens,
         coalesce(sum(cost_usd), 0) as cost_usd,
         coalesce(sum(attempt_units), 0) as attempts,
         coalesce(sum(reassignment_units), 0) as reassignments
       from run_budget_events
       where run_id = ?`,
    )
    .get(runId) as {
    tokens: number;
    cost_usd: number;
    attempts: number;
    reassignments: number;
  };
  const unresolved = queryUnresolvedUnknownEvents(db, runId);
  const res = db
    .prepare(
      `select
         coalesce(sum(fanout_slots), 0) as active_fanout,
         coalesce(sum(reserved_tokens), 0) as reserved_tokens,
         coalesce(sum(reserved_cost_usd), 0) as reserved_cost_usd,
         coalesce(sum(attempt_units), 0) as reserved_attempts,
         coalesce(sum(reassignment_units), 0) as reserved_reassignments
       from run_budget_reservations
       where run_id = ?`,
    )
    .get(runId) as {
    active_fanout: number;
    reserved_tokens: number;
    reserved_cost_usd: number;
    reserved_attempts: number;
    reserved_reassignments: number;
  };

  return {
    tokens: Number(ev?.tokens ?? 0),
    costUsd: Number(ev?.cost_usd ?? 0),
    attempts: Number(ev?.attempts ?? 0),
    reassignments: Number(ev?.reassignments ?? 0),
    activeFanout: Number(res?.active_fanout ?? 0),
    reservedTokens: Number(res?.reserved_tokens ?? 0),
    reservedCostUsd: Number(res?.reserved_cost_usd ?? 0),
    reservedAttempts: Number(res?.reserved_attempts ?? 0),
    reservedReassignments: Number(res?.reserved_reassignments ?? 0),
    unknownTokensCount: unresolved.unresolvedUnknownTokens.length,
    unknownCostCount: unresolved.unresolvedUnknownCost.length,
  };
}

export function getRunBudgetSnapshot(
  db: TekonDatabase,
  runId: string,
): RunBudgetSnapshot | null {
  const readSnap = (): RunBudgetSnapshot | null => {
    const row = db
      .prepare(
        `select budget_json, budget_trip_json,
                budget_fact_version, budget_stop_generation, budget_stop_active,
                acknowledged_unknown_tokens_max_rowid, acknowledged_unknown_cost_max_rowid
         from workflow_instances where id = ?`,
      )
      .get(runId) as
      | {
          budget_json: string | null;
          budget_trip_json: string | null;
          budget_fact_version: number | null;
          budget_stop_generation: number | null;
          budget_stop_active: number | null;
          acknowledged_unknown_tokens_max_rowid: number | null;
          acknowledged_unknown_cost_max_rowid: number | null;
        }
      | undefined;
    if (!row) return null;
    return {
      limits: parseRunBudgetLimits(row.budget_json),
      usage: readRunBudgetUsage(db, runId),
      trip: parseRunBudgetTrip(row.budget_trip_json),
      budgetFactVersion: Number(row.budget_fact_version ?? 0),
      budgetStopGeneration: Number(row.budget_stop_generation ?? 0),
      budgetStopActive: Number(row.budget_stop_active ?? 0) === 1,
      acknowledgedUnknownTokensMaxRowid: Number(row.acknowledged_unknown_tokens_max_rowid ?? 0),
      acknowledgedUnknownCostMaxRowid: Number(row.acknowledged_unknown_cost_max_rowid ?? 0),
    };
  };
  return db.inTransaction ? readSnap() : db.transaction(readSnap).deferred();
}

function isTrustedZeroCostMock(
  driver: string | null | undefined,
  model: string | null | undefined,
): boolean {
  return driver === 'mock' && model === 'mock-default';
}

export interface CanonicalUsageTokensInput {
  inputTokens?: unknown;
  outputTokens?: unknown;
  cachedTokens?: unknown;
  cacheWriteTokens?: unknown;
}

/**
 * Single authoritative token total calculator shared across base settlement,
 * stop-ack validation, `pending_base` consumption, adjustment settlement, and
 * full-history verification. Enforces non-negative safe integers on every field
 * AND on the cumulative total (preventing IEEE-754 integer overflow!).
 */
export function computeCanonicalUsageTokens(
  driver: string | null | undefined,
  usage: CanonicalUsageTokensInput | null | undefined,
): { ok: true; totalInputTokens: number; tokens: number } | { ok: false; reason: string } {
  if (!usage || typeof usage !== 'object') {
    return { ok: false, reason: 'USAGE_MISSING' };
  }
  const inp = usage.inputTokens;
  const out = usage.outputTokens;
  if (
    typeof inp !== 'number' ||
    !Number.isSafeInteger(inp) ||
    inp < 0 ||
    typeof out !== 'number' ||
    !Number.isSafeInteger(out) ||
    out < 0
  ) {
    return { ok: false, reason: 'INVALID_INPUT_OR_OUTPUT_TOKENS' };
  }
  const cached = usage.cachedTokens;
  if (
    cached !== undefined &&
    cached !== null &&
    (typeof cached !== 'number' || !Number.isSafeInteger(cached) || cached < 0)
  ) {
    return { ok: false, reason: 'INVALID_CACHED_TOKENS' };
  }
  const cacheWrite = usage.cacheWriteTokens;
  if (
    cacheWrite !== undefined &&
    cacheWrite !== null &&
    (typeof cacheWrite !== 'number' || !Number.isSafeInteger(cacheWrite) || cacheWrite < 0)
  ) {
    return { ok: false, reason: 'INVALID_CACHE_WRITE_TOKENS' };
  }
  let totalInput = inp;
  if (driver === 'claude-code') {
    const c1 = typeof cached === 'number' ? cached : 0;
    const c2 = typeof cacheWrite === 'number' ? cacheWrite : 0;
    const sum1 = totalInput + c1;
    if (!Number.isSafeInteger(sum1)) {
      return { ok: false, reason: 'TOKEN_SUM_OVERFLOW' };
    }
    const sum2 = sum1 + c2;
    if (!Number.isSafeInteger(sum2)) {
      return { ok: false, reason: 'TOKEN_SUM_OVERFLOW' };
    }
    totalInput = sum2;
  }
  const total = totalInput + out;
  if (!Number.isSafeInteger(total)) {
    return { ok: false, reason: 'TOKEN_SUM_OVERFLOW' };
  }
  return { ok: true, totalInputTokens: totalInput, tokens: total };
}

export function setRunBudgetLimits(
  db: TekonDatabase,
  runId: string,
  limits: RunBudgetLimits | null,
  options?: {
    expectedDecisionVersion?: number;
    expectedBudgetFactVersion?: number;
    acknowledgeUnknownTokens?: boolean;
    acknowledgeUnknownCost?: boolean;
    bumpDecisionVersion?: boolean;
    auditEventType?: string;
  },
): RunBudgetSnapshot {
  if (limits !== null) {
    const parsed = runBudgetLimitsSchema.parse(limits);
    if (!hasAnyBudgetLimit(parsed)) {
      throw new Error(
        'INVALID_BUDGET_LIMITS: 预算对象至少需配置一项上限；若需清空预算请显式传入 null。',
      );
    }
  }
  const normalized = limits !== null ? runBudgetLimitsSchema.parse(limits) : null;
  const tx = db.transaction(() => {
    const nowIso = new Date().toISOString();
    const existing = db
      .prepare(
        `select id, status, pause_reason, budget_json, budget_trip_json, decision_version,
                budget_fact_version, budget_stop_active,
                acknowledged_unknown_tokens_max_rowid, acknowledged_unknown_cost_max_rowid
         from workflow_instances where id = ?`,
      )
      .get(runId) as
      | {
          id: string;
          status: string;
          pause_reason: string | null;
          budget_json: string | null;
          budget_trip_json: string | null;
          decision_version: number;
          budget_fact_version: number;
          budget_stop_active: number;
          acknowledged_unknown_tokens_max_rowid: number;
          acknowledged_unknown_cost_max_rowid: number;
        }
      | undefined;
    if (!existing) {
      throw new Error(`TASK_NOT_FOUND: 找不到运行 ${runId}。`);
    }
    if (
      options?.expectedDecisionVersion !== undefined &&
      options.expectedDecisionVersion !== existing.decision_version
    ) {
      throw new Error(
        `CHECKPOINT_STALE: 决策版本已变更（期望 ${options.expectedDecisionVersion}，当前 ${existing.decision_version}）。`,
      );
    }
    if (
      (options?.acknowledgeUnknownTokens === true || options?.acknowledgeUnknownCost === true) &&
      options?.expectedBudgetFactVersion === undefined
    ) {
      throw new TekonDomainError(
        'BUDGET_FACT_VERSION_REQUIRED',
        'BUDGET_FACT_VERSION_REQUIRED: 确认未知消费必须携带页面展示时的 expectedBudgetFactVersion。',
        409,
      );
    }
    if (
      options?.expectedBudgetFactVersion !== undefined &&
      options.expectedBudgetFactVersion !== Number(existing.budget_fact_version ?? 0)
    ) {
      throw new TekonDomainError(
        'BUDGET_FACT_VERSION_STALE',
        `BUDGET_FACT_VERSION_STALE: 预算事实版本已变更（期望 ${options.expectedBudgetFactVersion}，当前 ${existing.budget_fact_version}）。`,
        409,
      );
    }
    if (options?.bumpDecisionVersion) {
      const upd = db
        .prepare(
          `update workflow_instances
           set budget_json = ?,
               decision_version = decision_version + 1,
               budget_fact_version = budget_fact_version + 1,
               updated_at = ?
           where id = ? and decision_version = ?`,
        )
        .run(
          normalized ? JSON.stringify(normalized) : null,
          nowIso,
          runId,
          existing.decision_version,
        );
      if (upd.changes !== 1) {
        throw new Error('CHECKPOINT_STALE: 预算更新发生并发冲突，请刷新后重试。');
      }
    } else {
      db.prepare(
        `update workflow_instances
         set budget_json = ?,
             budget_fact_version = budget_fact_version + 1,
             updated_at = ?
         where id = ?`,
      ).run(normalized ? JSON.stringify(normalized) : null, nowIso, runId);
    }

    const unresolved = queryUnresolvedUnknownEvents(db, runId);
    const prevAckTokensRowid = Number(existing.acknowledged_unknown_tokens_max_rowid ?? 0);
    const prevAckCostRowid = Number(existing.acknowledged_unknown_cost_max_rowid ?? 0);

    // If an approver explicitly updates/adjusts budget after an unknown-consumption trip,
    // record operator acknowledgment in budget_trip_json + persistent rowid watermarks
    // (unless new limits are immediately violated).
    if (normalized) {
      const usage = readRunBudgetUsage(db, runId);
      const effAttempts = usage.attempts + usage.reservedAttempts;
      const effReassign = usage.reassignments + usage.reservedReassignments;
      const effTokens = usage.tokens + usage.reservedTokens;
      const effCost = usage.costUsd + usage.reservedCostUsd;
      const unboundedInFlight = (
        db
          .prepare(
            `select count(*) as cnt from run_budget_reservations
             where run_id = ? and (attempt_units > 0 or fanout_slots > 0) and reserved_tokens = 0`,
          )
          .get(runId) as { cnt: number }
      ).cnt;
      const unboundedCostInFlight = (
        db
          .prepare(
            `select count(*) as cnt from run_budget_reservations
             where run_id = ? and (attempt_units > 0 or fanout_slots > 0) and reserved_cost_usd = 0`,
          )
          .get(runId) as { cnt: number }
      ).cnt;
      const prevLimits = parseRunBudgetLimitsStrict(existing.budget_json);
      const prevTrip = parseRunBudgetTrip(existing.budget_trip_json) as
        | (RunBudgetTripRecord & {
            operatorAcknowledgedAt?: string;
            acknowledgedUnknownTokensCount?: number;
            acknowledgedUnknownCostCount?: number;
          })
        | null;
      const prevAckTokens = prevTrip?.acknowledgedUnknownTokensCount ?? 0;
      const prevAckCost = prevTrip?.acknowledgedUnknownCostCount ?? 0;
      const isUnknownReason = (r?: string) =>
        r === 'USAGE_UNKNOWN' ||
        r === 'PRICING_OR_USAGE_UNKNOWN' ||
        r === 'REMOTE_USAGE_UNKNOWN_AFTER_INTERRUPT' ||
        r === 'UNBOUNDED_CALL_FOR_HARD_BUDGET';
      const wasUnknownTokensTrip = Boolean(
        prevTrip &&
          isUnknownReason(prevTrip.reason) &&
          (prevTrip.dimension === 'maxTokens' ||
            (prevTrip.dimension === 'maxCostUsd' && prevLimits?.maxTokens !== undefined)),
      );
      const wasUnknownCostTrip = Boolean(
        prevTrip &&
          isUnknownReason(prevTrip.reason) &&
          (prevTrip.dimension === 'maxCostUsd' ||
            (prevTrip.dimension === 'maxTokens' && prevLimits?.maxCostUsd !== undefined)),
      );
      const unackedUnknownTokens = unresolved.unresolvedUnknownTokens.filter(
        (u) => u.rowid > prevAckTokensRowid,
      );
      const unackedUnknownCost = unresolved.unresolvedUnknownCost.filter(
        (u) => u.rowid > prevAckCostRowid,
      );
      const hasUnackedUnknownTokens =
        unackedUnknownTokens.length > 0 && !wasUnknownTokensTrip;
      const hasUnackedUnknownCost =
        unackedUnknownCost.length > 0 && !wasUnknownCostTrip;
      let violatedTrip: RunBudgetTripRecord | null = null;
      if (normalized.maxAttempts !== undefined && effAttempts > normalized.maxAttempts) {
        violatedTrip = {
          dimension: 'maxAttempts',
          reason: 'RUN_BUDGET_ATTEMPTS_EXCEEDED',
          limit: normalized.maxAttempts,
          current: effAttempts,
          projected: effAttempts,
          trippedAt: nowIso,
        };
      } else if (
        normalized.maxReassignments !== undefined &&
        effReassign > normalized.maxReassignments
      ) {
        violatedTrip = {
          dimension: 'maxReassignments',
          reason: 'RUN_BUDGET_REASSIGNMENTS_EXCEEDED',
          limit: normalized.maxReassignments,
          current: effReassign,
          projected: effReassign,
          trippedAt: nowIso,
        };
      } else if (
        normalized.maxParallelFanout !== undefined &&
        usage.activeFanout > normalized.maxParallelFanout
      ) {
        violatedTrip = {
          dimension: 'maxParallelFanout',
          reason: 'RUN_BUDGET_FANOUT_EXCEEDED',
          limit: normalized.maxParallelFanout,
          current: usage.activeFanout,
          projected: usage.activeFanout,
          trippedAt: nowIso,
        };
      } else if (
        normalized.maxTokens !== undefined &&
        (effTokens >= normalized.maxTokens || unboundedInFlight > 0 || hasUnackedUnknownTokens)
      ) {
        violatedTrip = {
          dimension: 'maxTokens',
          reason:
            unboundedInFlight > 0
              ? 'UNBOUNDED_CALL_FOR_HARD_BUDGET'
              : hasUnackedUnknownTokens
                ? 'USAGE_UNKNOWN'
                : 'RUN_BUDGET_TOKENS_EXCEEDED',
          limit: normalized.maxTokens,
          current: effTokens,
          projected: effTokens,
          trippedAt: nowIso,
        };
      } else if (
        normalized.maxCostUsd !== undefined &&
        (effCost >= normalized.maxCostUsd || unboundedCostInFlight > 0 || hasUnackedUnknownCost)
      ) {
        violatedTrip = {
          dimension: 'maxCostUsd',
          reason:
            unboundedCostInFlight > 0
              ? 'UNBOUNDED_CALL_FOR_HARD_BUDGET'
              : hasUnackedUnknownCost
                ? 'PRICING_OR_USAGE_UNKNOWN'
                : 'RUN_BUDGET_COST_EXCEEDED',
          limit: normalized.maxCostUsd,
          current: effCost,
          projected: effCost,
          trippedAt: nowIso,
        };
      }
      if (violatedTrip) {
        const tripToSave: Record<string, unknown> = {
          ...violatedTrip,
          ...(prevAckTokens > 0 ? { acknowledgedUnknownTokensCount: prevAckTokens } : {}),
          ...(prevAckCost > 0 ? { acknowledgedUnknownCostCount: prevAckCost } : {}),
        };
        const res = persistBudgetTripWithNotificationInTx(
          db,
          runId,
          tripToSave as unknown as RunBudgetTripRecord,
          nowIso,
          {
            skipVersionBump: Boolean(options?.bumpDecisionVersion),
            sourceKind: 'limit_update',
          },
        );
        if (!res.transitioned) {
          db.prepare(
            'update workflow_instances set budget_trip_json = ?, updated_at = ? where id = ?',
          ).run(JSON.stringify(tripToSave), nowIso, runId);
        }
      } else if (prevTrip) {
        // Explicit per-dimension acknowledgment ONLY — never implicitly acknowledge unknown consumption (closes A-MF-20 / C-MF-16!)
        const shouldAckTokens = options?.acknowledgeUnknownTokens === true;
        const shouldAckCost = options?.acknowledgeUnknownCost === true;
        const nextAckTokens = shouldAckTokens ? usage.unknownTokensCount : prevAckTokens;
        const nextAckCost = shouldAckCost ? usage.unknownCostCount : prevAckCost;
        const nextAckTokensRowid = shouldAckTokens
          ? Math.max(prevAckTokensRowid, unresolved.maxUnknownTokensRowid)
          : prevAckTokensRowid;
        const nextAckCostRowid = shouldAckCost
          ? Math.max(prevAckCostRowid, unresolved.maxUnknownCostRowid)
          : prevAckCostRowid;
        const ackedAny =
          shouldAckTokens || shouldAckCost || (!wasUnknownTokensTrip && !wasUnknownCostTrip);
        db.prepare(
          `update workflow_instances
           set budget_trip_json = ?,
               acknowledged_unknown_tokens_max_rowid = ?,
               acknowledged_unknown_cost_max_rowid = ?
           where id = ?`,
        ).run(
          JSON.stringify({
            ...prevTrip,
            ...(ackedAny ? { operatorAcknowledgedAt: nowIso } : {}),
            ...(nextAckTokens > 0 ? { acknowledgedUnknownTokensCount: nextAckTokens } : {}),
            ...(nextAckCost > 0 ? { acknowledgedUnknownCostCount: nextAckCost } : {}),
          }),
          nextAckTokensRowid,
          nextAckCostRowid,
          runId,
        );
      }
    } else {
      // Budget explicitly cleared to null:
      // Clear stale trip metadata while PRESERVING existing unknown rowid watermarks
      // (clearing limits NEVER silently acknowledges unknown consumption for future limits!)
      // and PRESERVING `budget_stop_active` until explicit resume!
      db.prepare(
        `update workflow_instances
         set budget_trip_json = null
         where id = ?`,
      ).run(runId);
    }
    const finalSnap = getRunBudgetSnapshot(db, runId)!;
    if (options?.auditEventType) {
      const hasAudit = db
        .prepare("select 1 from sqlite_master where type = 'table' and name = 'audit_events'")
        .get();
      if (hasAudit) {
        appendAuditEventTxn(db, {
          runId,
          type: options.auditEventType,
          payload: { limits: finalSnap.limits, usage: finalSnap.usage },
          createdAt: nowIso,
        });
      }
    }
    return finalSnap;
  });
  return tx.immediate();
}

export interface ReserveRunBudgetInput {
  runId: string;
  reservationId?: string;
  kind: RunBudgetReservationKind;
  workerJobId?: string | null;
  workerAttempt?: number | null;
  invocationId?: string | null;
  localExecLeaseId?: string | null;
  /** Server-controlled origin marker required when passing explicit `reservationId` if DB has corrupt legacy budget rows. */
  serverControlledReservationOrigin?: 'local_uuid' | 'hub_v6_attempt' | 'hub_v6_reassign';
  attemptUnits?: number;
  reassignmentUnits?: number;
  fanoutSlots?: number;
  /** Provable upper bound on total tokens (input + output) for this invocation; required when `maxTokens` is set. */
  maxCallTokens?: number | null;
  /** Provable upper bound on USD cost for this invocation; required when `maxCostUsd` is set (or derived from `maxCallTokens` + known pricing). */
  maxCallCostUsd?: number | null;
  driver?: string | null;
  model?: string | null;
  nowIso?: string;
  /**
   * Optional synchronous gate executed INSIDE the same SQLite IMMEDIATE write transaction
   * BEFORE admitting or persisting any budget reservation (eliminates TOCTOU against cross-process cancel/pause/ownership loss).
   * Throwing inside `preAdmitCheck` rolls back the transaction cleanly with zero side effects.
   */
  preAdmitCheck?: () => void;
}

export type ReserveRunBudgetResult =
  | { allowed: true; reservationId: string | null; usage: RunBudgetUsage }
  | {
      allowed: false;
      trip: RunBudgetTripRecord;
      usage: RunBudgetUsage;
      newlyTripped: boolean;
      tripNotification?: FrozenTripNotification | null;
    };

export function persistBudgetTripWithNotificationInTx(
  db: TekonDatabase,
  runId: string,
  trip: RunBudgetTripRecord,
  nowIso: string,
  options?: {
    skipVersionBump?: boolean;
    sourceKind?: BudgetNotificationSourceKind;
    sourceId?: string | null;
    allowDeferredOnFailed?: boolean;
  },
): { transitioned: boolean; notification: FrozenTripNotification | null } {
  const sourceKind: BudgetNotificationSourceKind = options?.sourceKind ?? 'reserve_reject';
  const sourceId = options?.sourceId ?? null;

  const wf = db
    .prepare(
      `select status, pause_reason, decision_version, budget_stop_active
       from workflow_instances where id = ?`,
    )
    .get(runId) as
    | {
        status: string;
        pause_reason: string | null;
        decision_version: number;
        budget_stop_active: number;
      }
    | undefined;
  if (!wf) {
    return { transitioned: false, notification: null };
  }

  // Handle `failed` Run persistence without overwriting terminal `failed` status (T12)
  if (wf.status === 'failed' && options?.allowDeferredOnFailed !== false) {
    const alreadyStopped = Number(wf.budget_stop_active ?? 0) === 1;
    if (alreadyStopped) {
      return { transitioned: false, notification: null };
    }
    db.prepare(
      `update workflow_instances
       set budget_trip_json = ?,
           budget_stop_generation = budget_stop_generation + 1,
           budget_stop_active = 1,
           budget_stop_requested_at = coalesce(budget_stop_requested_at, ?),
           freeze_epoch = case when queue_freeze_since_at is null then freeze_epoch + 1 else freeze_epoch end,
           queue_freeze_since_at = coalesce(queue_freeze_since_at, ?),
           budget_fact_version = budget_fact_version + 1,
           ${options?.skipVersionBump ? '' : 'decision_version = decision_version + 1,'}
           updated_at = ?
       where id = ? and status = 'failed' and budget_stop_active = 0`,
    ).run(JSON.stringify(trip), nowIso, nowIso, nowIso, runId);
    const verRow = db
      .prepare('select decision_version from workflow_instances where id = ?')
      .get(runId) as { decision_version: number } | undefined;
    const decVer = Number(verRow?.decision_version ?? 0);
    const notif = insertFrozenBudgetNotificationInTx(db, {
      runId,
      decisionVersion: decVer,
      trip,
      sourceKind: sourceKind === 'reserve_reject' ? 'deferred_trip' : sourceKind,
      sourceId,
      nowIso,
    });
    appendTripAuditInTx(db, runId, trip, nowIso);
    return { transitioned: true, notification: notif };
  }

  const upd = db
    .prepare(
      `update workflow_instances
       set status = 'paused',
           pause_reason = 'budget_exceeded',
           budget_trip_json = ?,
           budget_stop_generation = case when budget_stop_active = 0 then budget_stop_generation + 1 else budget_stop_generation end,
           budget_stop_active = 1,
           budget_stop_requested_at = coalesce(budget_stop_requested_at, ?),
           freeze_epoch = case when queue_freeze_since_at is null then freeze_epoch + 1 else freeze_epoch end,
           queue_freeze_since_at = coalesce(queue_freeze_since_at, ?),
           budget_fact_version = budget_fact_version + 1,
           ${options?.skipVersionBump ? '' : 'decision_version = decision_version + 1,'}
           paused_at = coalesce(paused_at, ?),
           updated_at = ?
       where id = ?
         and status not in ('passed', 'failed', 'cancelled')
         and not (status = 'paused' and coalesce(pause_reason, '') = 'budget_exceeded')`,
    )
    .run(JSON.stringify(trip), nowIso, nowIso, nowIso, nowIso, runId);

  if (upd.changes !== 1) {
    return { transitioned: false, notification: null };
  }

  const verRow = db
    .prepare('select decision_version from workflow_instances where id = ?')
    .get(runId) as { decision_version: number } | undefined;
  const decVer = Number(verRow?.decision_version ?? 0);
  const notif = insertFrozenBudgetNotificationInTx(db, {
    runId,
    decisionVersion: decVer,
    trip,
    sourceKind,
    sourceId,
    nowIso,
  });
  appendTripAuditInTx(db, runId, trip, nowIso);
  return { transitioned: true, notification: notif };
}

/**
 * Deferred budget trip persistence: preserves a higher-priority status/pause_reason (e.g.
 * active Git intent / `failed` / `confirm_checkpoint`) while durably recording `budget_trip_json`,
 * incrementing `budget_stop_generation`, setting `budget_stop_active = 1`, and emitting a
 * non-reusable `run_budget_notifications` row.
 */
export function persistDeferredBudgetTripInTx(
  db: TekonDatabase,
  runId: string,
  trip: RunBudgetTripRecord,
  nowIso: string,
  options?: { sourceKind?: BudgetNotificationSourceKind; sourceId?: string | null },
): { transitioned: boolean; notification: FrozenTripNotification | null } {
  const wf = db
    .prepare(
      `select status, budget_stop_active, decision_version
       from workflow_instances where id = ?`,
    )
    .get(runId) as
    | { status: string; budget_stop_active: number; decision_version: number }
    | undefined;
  if (!wf || wf.status === 'cancelled' || wf.status === 'passed') {
    return { transitioned: false, notification: null };
  }
  const alreadyStopped = Number(wf.budget_stop_active ?? 0) === 1;
  if (alreadyStopped) {
    db.prepare(
      `update workflow_instances
       set budget_trip_json = ?,
           freeze_epoch = case when queue_freeze_since_at is null then freeze_epoch + 1 else freeze_epoch end,
           queue_freeze_since_at = coalesce(queue_freeze_since_at, ?),
           budget_fact_version = budget_fact_version + 1,
           updated_at = ?
       where id = ?`,
    ).run(JSON.stringify(trip), nowIso, nowIso, runId);
    return { transitioned: false, notification: null };
  }
  db.prepare(
    `update workflow_instances
     set budget_trip_json = ?,
         budget_stop_generation = budget_stop_generation + 1,
         budget_stop_active = 1,
         budget_stop_requested_at = coalesce(budget_stop_requested_at, ?),
         freeze_epoch = case when queue_freeze_since_at is null then freeze_epoch + 1 else freeze_epoch end,
         queue_freeze_since_at = coalesce(queue_freeze_since_at, ?),
         budget_fact_version = budget_fact_version + 1,
         decision_version = decision_version + 1,
         updated_at = ?
     where id = ? and budget_stop_active = 0`,
  ).run(JSON.stringify(trip), nowIso, nowIso, nowIso, runId);
  const verRow = db
    .prepare('select decision_version from workflow_instances where id = ?')
    .get(runId) as { decision_version: number } | undefined;
  const decVer = Number(verRow?.decision_version ?? 0);
  const notif = insertFrozenBudgetNotificationInTx(db, {
    runId,
    decisionVersion: decVer,
    trip,
    sourceKind: options?.sourceKind ?? 'deferred_trip',
    sourceId: options?.sourceId ?? null,
    nowIso,
  });
  appendTripAuditInTx(db, runId, trip, nowIso);
  return { transitioned: true, notification: notif };
}

function insertFrozenBudgetNotificationInTx(
  db: TekonDatabase,
  input: {
    runId: string;
    decisionVersion: number;
    trip: RunBudgetTripRecord;
    sourceKind: BudgetNotificationSourceKind;
    sourceId: string | null;
    nowIso: string;
  },
): FrozenTripNotification | null {
  const hasNotifTable = db
    .prepare("select 1 from sqlite_master where type = 'table' and name = 'run_budget_notifications'")
    .get();
  if (!hasNotifTable) return null;

  // Non-reusable random notification ID decoupled from `decision_version` (strict INSERT, no INSERT OR IGNORE!)
  const notifId = `budget_trip_${randomUUID()}`;
  const digest = computeBudgetNotificationDigest({
    notificationId: notifId,
    runId: input.runId,
    decisionVersion: input.decisionVersion,
    trip: input.trip,
    sourceKind: input.sourceKind,
    sourceId: input.sourceId,
  });
  db.prepare(
    `insert into run_budget_notifications (
       id, run_id, decision_version, trip_json,
       source_kind, source_id, fact_digest_sha256,
       created_at, updated_at
     ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    notifId,
    input.runId,
    input.decisionVersion,
    JSON.stringify(input.trip),
    input.sourceKind,
    input.sourceId,
    digest,
    input.nowIso,
    input.nowIso,
  );
  return {
    id: notifId,
    runId: input.runId,
    decisionVersion: input.decisionVersion,
    trip: input.trip,
    sourceKind: input.sourceKind,
    sourceId: input.sourceId,
    factDigestSha256: digest,
  };
}

function appendTripAuditInTx(
  db: TekonDatabase,
  runId: string,
  trip: RunBudgetTripRecord,
  nowIso: string,
): void {
  const hasAudit = db
    .prepare("select 1 from sqlite_master where type = 'table' and name = 'audit_events'")
    .get();
  if (hasAudit) {
    appendAuditEventTxn(db, {
      runId,
      type: 'budget.tripped',
      payload: { ...trip },
      createdAt: nowIso,
    });
  }
}

export function persistBudgetTripInTx(
  db: TekonDatabase,
  runId: string,
  trip: RunBudgetTripRecord,
  nowIso: string,
  options?: { skipVersionBump?: boolean },
): boolean {
  // Unify with persistDeferredBudgetTripInTx so failed Runs NEVER drop budget stop/freeze facts (closes A-MF-34!)
  return persistBudgetTripWithNotificationInTx(db, runId, trip, nowIso, {
    skipVersionBump: options?.skipVersionBump,
    allowDeferredOnFailed: true,
  }).transitioned;
}

export interface PendingBudgetNotificationRecord {
  id: string;
  runId: string;
  decisionVersion: number;
  trip: RunBudgetTripRecord;
  sessionEventSeq: number | null;
  sourceKind?: BudgetNotificationSourceKind;
  sourceId?: string | null;
  factDigestSha256?: string | null;
}

export interface RawProjectBudgetNotificationRow {
  id: string;
  run_id: string;
  decision_version: number;
  trip_json: string;
  session_event_seq: number | null;
  delivered_at: string | null;
  source_kind: string | null;
  source_id: string | null;
  fact_digest_sha256: string | null;
  corrupt_reason: string | null;
  link_mismatch_reason: string | null;
}

export type ProjectBudgetNotificationValidationResult =
  | {
      kind: 'valid';
      notification: FrozenTripNotification;
      strayReferrers: Array<{ idempotencyKey: string; runId: string }>;
    }
  | {
      kind: 'corrupt';
      reason: 'PROJECT_NOTIFICATION_CORRUPT';
      detail: string;
    }
  | {
      kind: 'link_mismatch';
      reason: 'NOTIFICATION_LINK_MISMATCH';
      detail: string;
      notification: FrozenTripNotification;
    };

/**
 * Shared self-integrity & settlement-link validator for `run_budget_notifications`.
 * Strictly separates irreversible row self-corruption (`corrupt_reason`) from recoverable
 * source-event link mismatch (`link_mismatch_reason`) so a healthy notification is NEVER
 * poisoned when another event mis-references it or when its source event is temporarily missing.
 */
export function validateProjectBudgetNotificationRow(
  db: TekonDatabase,
  row: RawProjectBudgetNotificationRow,
): ProjectBudgetNotificationValidationResult {
  if (row.corrupt_reason) {
    return {
      kind: 'corrupt',
      reason: 'PROJECT_NOTIFICATION_CORRUPT',
      detail: row.corrupt_reason,
    };
  }
  const parsedTrip = parseValidRunBudgetTripRecord(row.trip_json);
  if (!parsedTrip) {
    return {
      kind: 'corrupt',
      reason: 'PROJECT_NOTIFICATION_CORRUPT',
      detail: 'trip_json is not a valid RunBudgetTripRecord',
    };
  }
  const decVer = Number(row.decision_version);
  if (!Number.isInteger(decVer) || decVer < 0) {
    return {
      kind: 'corrupt',
      reason: 'PROJECT_NOTIFICATION_CORRUPT',
      detail: 'decision_version must be a non-negative integer',
    };
  }
  const sourceKind = (row.source_kind ?? 'legacy_v12') as BudgetNotificationSourceKind;
  const sourceId = row.source_id ?? null;

  if (sourceKind === 'legacy_v12') {
    const expectedLegacyId = `budget_trip:${row.run_id}:v${decVer}`;
    if (row.id !== expectedLegacyId) {
      return {
        kind: 'corrupt',
        reason: 'PROJECT_NOTIFICATION_CORRUPT',
        detail: `legacy_v12 notification id mismatch: ${row.id}`,
      };
    }
  } else {
    if (!row.fact_digest_sha256) {
      return {
        kind: 'corrupt',
        reason: 'PROJECT_NOTIFICATION_CORRUPT',
        detail: 'v13 notification missing fact_digest_sha256',
      };
    }
    if (sourceKind === 'settlement_event' && !sourceId) {
      return {
        kind: 'corrupt',
        reason: 'PROJECT_NOTIFICATION_CORRUPT',
        detail: 'settlement_event notification missing source_id',
      };
    }
    const expectedDigest = computeBudgetNotificationDigest({
      notificationId: row.id,
      runId: row.run_id,
      decisionVersion: decVer,
      trip: parsedTrip,
      sourceKind,
      sourceId,
    });
    if (row.fact_digest_sha256 !== expectedDigest) {
      return {
        kind: 'corrupt',
        reason: 'PROJECT_NOTIFICATION_CORRUPT',
        detail: 'fact_digest_sha256 mismatch',
      };
    }
  }

  const frozen: FrozenTripNotification = {
    id: row.id,
    runId: row.run_id,
    decisionVersion: decVer,
    trip: parsedTrip,
    sourceKind,
    sourceId,
    factDigestSha256: row.fact_digest_sha256 ?? null,
  };

  if (sourceKind === 'settlement_event' && sourceId) {
    const sourceEv = db
      .prepare(
        'select idempotency_key, run_id, trip_notification_id from run_budget_events where idempotency_key = ?',
      )
      .get(sourceId) as
      | { idempotency_key: string; run_id: string; trip_notification_id: string | null }
      | undefined;
    if (
      !sourceEv ||
      sourceEv.run_id !== row.run_id ||
      sourceEv.trip_notification_id !== row.id
    ) {
      return {
        kind: 'link_mismatch',
        reason: 'NOTIFICATION_LINK_MISMATCH',
        detail: !sourceEv
          ? `source event '${sourceId}' missing`
          : sourceEv.run_id !== row.run_id
            ? `source event run_id '${sourceEv.run_id}' != '${row.run_id}'`
            : `source event trip_notification_id '${sourceEv.trip_notification_id ?? 'null'}' != '${row.id}'`,
        notification: frozen,
      };
    }
    const strayRows = db
      .prepare(
        `select idempotency_key, run_id from run_budget_events
         where trip_notification_id = ? and idempotency_key != ?`,
      )
      .all(row.id, sourceId) as Array<{ idempotency_key: string; run_id: string }>;
    return {
      kind: 'valid',
      notification: frozen,
      strayReferrers: strayRows.map((s) => ({
        idempotencyKey: s.idempotency_key,
        runId: s.run_id,
      })),
    };
  }

  return { kind: 'valid', notification: frozen, strayReferrers: [] };
}

/**
 * Atomically claims and delivers pending project-DB budget trip notifications with
 * single-owner CAS (`claimed_by` / `claimed_until`), anti-starvation exclusion of corrupt/link-mismatched
 * rows, self-integrity validation, and optional `verifyBeforeSend` Hub gate.
 */
export async function deliverPendingBudgetNotifications(
  db: TekonDatabase,
  options: {
    runId?: string;
    notificationId?: string;
    claimOwner?: string;
    leaseMs?: number;
    limit?: number;
    verifyBeforeSend?: (
      notif: PendingBudgetNotificationRecord,
    ) => Promise<
      | { allow: true }
      | { allow: false; markLinkMismatch?: boolean; reason?: string }
    >;
    onDeliver: (
      notif: PendingBudgetNotificationRecord,
      helpers: { recordSessionEventSeq: (seq: number) => void },
    ) => Promise<void> | void;
  },
): Promise<{ claimed: number; delivered: number; failed: number }> {
  const hasNotifTable = db
    .prepare("select 1 from sqlite_master where type = 'table' and name = 'run_budget_notifications'")
    .get();
  if (!hasNotifTable) return { claimed: 0, delivered: 0, failed: 0 };

  const claimOwner = options.claimOwner ?? `deliver_${randomUUID().slice(0, 8)}`;
  const leaseMs = Math.max(5_000, Math.min(120_000, options.leaseMs ?? 30_000));
  const limit = Math.max(1, Math.min(50, options.limit ?? 20));
  const renewIntervalMs = Math.max(500, Math.floor(leaseMs / 3));

  const attemptedIds = new Set<string>();
  let claimed = 0;
  let delivered = 0;
  let failed = 0;

  const claimOneTx = db.transaction((): {
    item: PendingBudgetNotificationRecord | null;
    quarantinedOne: boolean;
  } => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const claimedUntil = new Date(nowMs + leaseMs).toISOString();

    const whereParts: string[] = [
      'delivered_at is null',
      'corrupt_reason is null',
      'link_mismatch_reason is null',
      '(claimed_until is null or claimed_until <= ?)',
    ];
    const params: unknown[] = [nowIso];
    if (options.runId) {
      whereParts.push('run_id = ?');
      params.push(options.runId);
    }
    if (options.notificationId) {
      whereParts.push('id = ?');
      params.push(options.notificationId);
    }
    params.push(limit + attemptedIds.size + 10);

    const rows = db
      .prepare(
        `select id, run_id, decision_version, trip_json, session_event_seq,
                delivered_at, source_kind, source_id, fact_digest_sha256,
                corrupt_reason, link_mismatch_reason
         from run_budget_notifications
         where ${whereParts.join(' and ')}
         order by created_at asc
         limit ?`,
      )
      .all(...params) as RawProjectBudgetNotificationRow[];

    for (const r of rows) {
      if (attemptedIds.has(r.id)) continue;
      // Validate row integrity BEFORE claiming & delivering; invalid rows are persisted & skipped
      // without consuming the delivery batch quota (anti-starvation!).
      const validation = validateProjectBudgetNotificationRow(db, r);
      if (validation.kind === 'corrupt') {
        db.prepare(
          `update run_budget_notifications
           set corrupt_reason = ?, claimed_by = null, claimed_until = null, updated_at = ?
           where id = ? and delivered_at is null`,
        ).run('PROJECT_NOTIFICATION_CORRUPT', nowIso, r.id);
        return { item: null, quarantinedOne: true };
      }
      if (validation.kind === 'link_mismatch') {
        db.prepare(
          `update run_budget_notifications
           set link_mismatch_reason = ?, claimed_by = null, claimed_until = null, updated_at = ?
           where id = ? and delivered_at is null`,
        ).run('NOTIFICATION_LINK_MISMATCH', nowIso, r.id);
        return { item: null, quarantinedOne: true };
      }

      const upd = db
        .prepare(
          `update run_budget_notifications
           set claimed_by = ?, claimed_until = ?, updated_at = ?
           where id = ? and delivered_at is null
             and corrupt_reason is null
             and link_mismatch_reason is null
             and (claimed_until is null or claimed_until <= ?)`,
        )
        .run(claimOwner, claimedUntil, nowIso, r.id, nowIso);
      if (upd.changes !== 1) continue;

      return {
        item: {
          id: validation.notification.id,
          runId: validation.notification.runId,
          decisionVersion: validation.notification.decisionVersion,
          trip: validation.notification.trip,
          sessionEventSeq: r.session_event_seq !== null ? Number(r.session_event_seq) : null,
          sourceKind: validation.notification.sourceKind,
          sourceId: validation.notification.sourceId,
          factDigestSha256: validation.notification.factDigestSha256,
        },
        quarantinedOne: false,
      };
    }
    return { item: null, quarantinedOne: false };
  });

  let validAttempts = 0;
  let guardLoops = 0;
  while (validAttempts < limit && guardLoops < limit * 10 + 100) {
    guardLoops += 1;
    const { item, quarantinedOne } = claimOneTx.immediate();
    if (!item) {
      if (quarantinedOne) continue;
      break;
    }
    validAttempts += 1;
    attemptedIds.add(item.id);
    claimed += 1;

    let leaseLost = false;
    const renewTimer = setInterval(() => {
      try {
        const nowRenew = Date.now();
        const upd = db
          .prepare(
            `update run_budget_notifications
             set claimed_until = ?, updated_at = ?
             where id = ? and claimed_by = ? and delivered_at is null`,
          )
          .run(
            new Date(nowRenew + leaseMs).toISOString(),
            new Date(nowRenew).toISOString(),
            item.id,
            claimOwner,
          );
        if (upd.changes !== 1) {
          leaseLost = true;
        }
      } catch {
        // ignore transient DB busy during renewal; final CAS still protects ownership
      }
    }, renewIntervalMs);
    if (typeof renewTimer.unref === 'function') {
      renewTimer.unref();
    }
    try {
      const ownerRow = db
        .prepare(
          `select claimed_by, delivered_at, corrupt_reason, link_mismatch_reason
           from run_budget_notifications where id = ?`,
        )
        .get(item.id) as
        | {
            claimed_by: string | null;
            delivered_at: string | null;
            corrupt_reason: string | null;
            link_mismatch_reason: string | null;
          }
        | undefined;
      if (
        !ownerRow ||
        ownerRow.claimed_by !== claimOwner ||
        ownerRow.delivered_at !== null ||
        ownerRow.corrupt_reason !== null ||
        ownerRow.link_mismatch_reason !== null
      ) {
        leaseLost = true;
        failed += 1;
        continue;
      }

      if (options.verifyBeforeSend) {
        const gate = await options.verifyBeforeSend(item);
        if (!gate.allow) {
          const gateIso = new Date().toISOString();
          if (gate.markLinkMismatch) {
            db.prepare(
              `update run_budget_notifications
               set link_mismatch_reason = coalesce(link_mismatch_reason, 'NOTIFICATION_LINK_MISMATCH'),
                   claimed_by = null, claimed_until = null, updated_at = ?
               where id = ? and claimed_by = ? and delivered_at is null`,
            ).run(gateIso, item.id, claimOwner);
          } else {
            db.prepare(
              `update run_budget_notifications
               set claimed_by = null, claimed_until = null, updated_at = ?
               where id = ? and claimed_by = ? and delivered_at is null`,
            ).run(gateIso, item.id, claimOwner);
          }
          failed += 1;
          continue;
        }
      }

      await options.onDeliver(item, {
        recordSessionEventSeq: (seq: number) => {
          const seqUpd = db
            .prepare(
              `update run_budget_notifications
               set session_event_seq = coalesce(session_event_seq, ?), updated_at = ?
               where id = ? and claimed_by = ? and delivered_at is null`,
            )
            .run(seq, new Date().toISOString(), item.id, claimOwner);
          if (seqUpd.changes !== 1) {
            leaseLost = true;
            throw new Error(
              `BUDGET_NOTIFICATION_LEASE_LOST: 预算通知 '${item.id}' 租约已失效，拒绝写入 session_event_seq。`,
            );
          }
          item.sessionEventSeq = item.sessionEventSeq ?? seq;
        },
      });
      if (leaseLost) {
        failed += 1;
        continue;
      }
      const doneIso = new Date().toISOString();
      const markDone = db
        .prepare(
          `update run_budget_notifications
           set delivered_at = ?, claimed_by = null, claimed_until = null, updated_at = ?
           where id = ? and claimed_by = ? and delivered_at is null`,
        )
        .run(doneIso, doneIso, item.id, claimOwner);
      if (markDone.changes === 1) {
        delivered += 1;
      } else {
        failed += 1;
      }
    } catch {
      failed += 1;
      db.prepare(
        `update run_budget_notifications
         set claimed_by = null, claimed_until = null, updated_at = ?
         where id = ? and claimed_by = ? and delivered_at is null`,
      ).run(new Date().toISOString(), item.id, claimOwner);
    } finally {
      clearInterval(renewTimer);
    }
  }
  return { claimed, delivered, failed };
}

/**
 * Atomic 5-dimension hard budget admission & reservation inside a SQLite IMMEDIATE transaction.
 * Strict enforcement: if `maxTokens` or `maxCostUsd` is configured and the caller cannot prove
 * an enforceable per-call upper bound within remaining budget, admission is rejected BEFORE execution.
 */
export function reserveRunBudgetSlot(
  db: TekonDatabase,
  input: ReserveRunBudgetInput,
): ReserveRunBudgetResult {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const attemptUnits = parseStrictNonNegativeInt(input.attemptUnits, 'attemptUnits', 0);
  const reassignmentUnits = parseStrictNonNegativeInt(
    input.reassignmentUnits,
    'reassignmentUnits',
    0,
  );
  const fanoutSlots = parseStrictNonNegativeInt(input.fanoutSlots, 'fanoutSlots', 0);

  if (input.kind === 'worker_job') {
    if (attemptUnits < 1 || reassignmentUnits !== 0 || fanoutSlots < 1) {
      throw new Error(
        `BUDGET_INVALID_UNITS: worker_job 预留必须满足 attemptUnits >= 1、fanoutSlots >= 1 且 reassignmentUnits === 0 (实际 attempts=${attemptUnits}, reassignments=${reassignmentUnits}, fanout=${fanoutSlots})。`,
      );
    }
    if (
      !input.workerJobId?.trim() ||
      input.workerAttempt == null ||
      !Number.isInteger(input.workerAttempt) ||
      input.workerAttempt < 1 ||
      !input.invocationId?.trim()
    ) {
      throw new Error(
        `BUDGET_RESERVATION_MISMATCH: worker_job 预留必须提供完整非空三元组 (workerJobId/workerAttempt/invocationId)，拒绝匿名预留。`,
      );
    }
  } else if (input.kind === 'worker_reassign') {
    if (reassignmentUnits < 1 || attemptUnits !== 0 || fanoutSlots !== 0) {
      throw new Error(
        `BUDGET_INVALID_UNITS: worker_reassign 预留必须满足 reassignmentUnits >= 1 且 attemptUnits === 0、fanoutSlots === 0 (实际 attempts=${attemptUnits}, reassignments=${reassignmentUnits}, fanout=${fanoutSlots})。`,
      );
    }
    if (
      !input.workerJobId?.trim() ||
      input.workerAttempt == null ||
      !Number.isInteger(input.workerAttempt) ||
      input.workerAttempt < 1 ||
      !input.invocationId?.trim()
    ) {
      throw new Error(
        `BUDGET_RESERVATION_MISMATCH: worker_reassign 预留必须提供完整非空三元组 (workerJobId/workerAttempt/invocationId)，拒绝匿名预留。`,
      );
    }
  } else if (input.kind === 'orchestrator_reassign') {
    if (reassignmentUnits < 1 || attemptUnits !== 0 || fanoutSlots !== 0) {
      throw new Error(
        `BUDGET_INVALID_UNITS: orchestrator_reassign 预留必须满足 reassignmentUnits >= 1 且 attemptUnits === 0、fanoutSlots === 0 (实际 attempts=${attemptUnits}, reassignments=${reassignmentUnits}, fanout=${fanoutSlots})。`,
      );
    }
  }

  const tx = db.transaction((): ReserveRunBudgetResult => {
    // R9-03: Run caller's atomic admission gate INSIDE the IMMEDIATE write lock BEFORE reading/reserving budget!
    if (input.preAdmitCheck) {
      input.preAdmitCheck();
    }
    const row = db
      .prepare(
        `select status, pause_reason, budget_json, budget_trip_json, budget_stop_active
         from workflow_instances where id = ?`,
      )
      .get(input.runId) as
      | {
          status: string;
          pause_reason: string | null;
          budget_json: string | null;
          budget_trip_json: string | null;
          budget_stop_active: number | null;
        }
      | undefined;
    if (!row) {
      throw new Error(`RUN_NOT_FOUND: 找不到运行 '${input.runId}'，拒绝预算准入。`);
    }
    const limits = parseRunBudgetLimitsStrict(row.budget_json);
    const usage = readRunBudgetUsage(db, input.runId);
    // Reject immediately if Run is ALREADY tripped/paused for budget_exceeded OR budget_stop_active=1
    if (
      row.pause_reason === 'budget_exceeded' ||
      row.budget_trip_json ||
      Number(row.budget_stop_active ?? 0) === 1
    ) {
      const existingTrip = parseRunBudgetTrip(row.budget_trip_json) ?? {
        dimension: 'maxAttempts' as const,
        reason: 'RUN_BUDGET_ALREADY_TRIPPED',
        limit: 0,
        current: usage.attempts,
        projected: usage.attempts,
        trippedAt: nowIso,
      };
      return { allowed: false, trip: existingTrip, usage, newlyTripped: false };
    }

    // Atomically forbid reusing ANY reservationId that is already active, durably settled (indexed relational column!),
    // or durably released, AND guard caller-supplied reservationIds when corrupt legacy identity rows exist.
    const assertReservationIdFreshInTx = (resId: string, callerProvided: boolean): void => {
      if (callerProvided && !input.serverControlledReservationOrigin) {
        const corruptLegacy = db
          .prepare(
            `select 1 from run_budget_events
             where corrupt_identity_reason is not null and reservation_id is null
             limit 1`,
          )
          .get();
        if (corruptLegacy) {
          throw new TekonDomainError(
            'LEGACY_BUDGET_IDENTITY_UNKNOWN',
            `LEGACY_BUDGET_IDENTITY_UNKNOWN: 存在历史损坏预算身份记录，禁止使用未经服务端认证的自定义预留标识 '${resId}'。`,
            409,
          );
        }
      }
      const activeDup = db
        .prepare('select 1 from run_budget_reservations where id = ? limit 1')
        .get(resId);
      if (activeDup) {
        throw new Error(
          `BUDGET_RESERVATION_MISMATCH: 预留标识 '${resId}' 已处于活跃预留状态，禁止重复预留。`,
        );
      }
      const settledDup = db
        .prepare(
          `select 1 from run_budget_events
           where reservation_id = ? limit 1`,
        )
        .get(resId);
      if (settledDup) {
        throw new Error(
          `BUDGET_RESERVATION_MISMATCH: 预留标识 '${resId}' 已存在永久结算记录，禁止重复预留。`,
        );
      }
      const releasedDup = db
        .prepare('select 1 from run_budget_releases where reservation_id = ? limit 1')
        .get(resId);
      if (releasedDup) {
        throw new Error(
          `BUDGET_RESERVATION_MISMATCH: 预留标识 '${resId}' 已存在历史释放证明，禁止重复预留。`,
        );
      }
      const localReleasedDup = db
        .prepare('select 1 from local_budget_releases where reservation_id = ? limit 1')
        .get(resId);
      if (localReleasedDup) {
        throw new Error(
          `BUDGET_RESERVATION_MISMATCH: 本机预留标识 '${resId}' 已存在永久释放证明，禁止重复预留。`,
        );
      }
      if (input.kind === 'worker_job' && input.workerJobId && input.workerAttempt != null && input.invocationId) {
        const canonicalKey = `worker_job:${input.workerJobId}:${input.workerAttempt}:${input.invocationId}`;
        const settledTriplet = db
          .prepare('select 1 from run_budget_events where idempotency_key = ? limit 1')
          .get(canonicalKey);
        if (settledTriplet) {
          throw new Error(
            `BUDGET_RESERVATION_MISMATCH: Worker 调用 (${input.workerJobId}/${input.workerAttempt}/${input.invocationId}) 已存在永久结算记录，禁止更换预留 ID 重复准入。`,
          );
        }
        const activeTriplet = db
          .prepare(
            `select 1 from run_budget_reservations
             where kind = 'worker_job' and worker_job_id = ? and worker_attempt = ? and invocation_id = ?
             limit 1`,
          )
          .get(input.workerJobId, input.workerAttempt, input.invocationId);
        if (activeTriplet) {
          throw new Error(
            `BUDGET_RESERVATION_MISMATCH: Worker 调用 (${input.workerJobId}/${input.workerAttempt}/${input.invocationId}) 已存在活跃预留，禁止更换预留 ID 重复准入。`,
          );
        }
      }
    };

    const callerProvidedResId = Boolean(input.reservationId?.trim());
    if (!limits) {
      // ALWAYS record active in-flight reservation even when limits === null so dynamically
      // adding limits mid-run sees ALL active in-flight invocations & their pricing identity!
      if (attemptUnits > 0 || reassignmentUnits > 0 || fanoutSlots > 0) {
        const reservationId = input.reservationId?.trim() || `bres_${randomUUID().slice(0, 12)}`;
        assertReservationIdFreshInTx(reservationId, callerProvidedResId);
        db.prepare(
          `insert into run_budget_reservations (
             id, run_id, kind, worker_job_id, worker_attempt, invocation_id,
             local_exec_lease_id, reservation_origin_version,
             attempt_units, reassignment_units, fanout_slots,
             reserved_tokens, reserved_cost_usd, driver, model, created_at
           ) values (?, ?, ?, ?, ?, ?, ?, 13, ?, ?, ?, 0, 0, ?, ?, ?)`,
        ).run(
          reservationId,
          input.runId,
          input.kind,
          input.workerJobId ?? null,
          input.workerAttempt ?? null,
          input.invocationId ?? null,
          input.localExecLeaseId ?? null,
          attemptUnits,
          reassignmentUnits,
          fanoutSlots,
          input.driver?.trim() || null,
          input.model?.trim() || null,
          nowIso,
        );
        db.prepare(
          'update workflow_instances set budget_fact_version = budget_fact_version + 1 where id = ?',
        ).run(input.runId);
        return { allowed: true, reservationId, usage: readRunBudgetUsage(db, input.runId) };
      }
      return { allowed: true, reservationId: null, usage };
    }

    const candidateReservationId = input.reservationId?.trim() || `bres_${randomUUID().slice(0, 12)}`;
    assertReservationIdFreshInTx(candidateReservationId, callerProvidedResId);

    const isPureReassignment =
      input.kind === 'worker_reassign' ||
      input.kind === 'orchestrator_reassign' ||
      (attemptUnits === 0 && fanoutSlots === 0 && reassignmentUnits > 0);

    const failTrip = (
      dimension: RunBudgetDimension,
      reason: string,
      limit: number,
      current: number,
      projected: number,
    ): ReserveRunBudgetResult => {
      const trip: RunBudgetTripRecord = {
        dimension,
        reason,
        limit,
        current,
        projected,
        trippedAt: nowIso,
      };
      const res = persistBudgetTripWithNotificationInTx(db, input.runId, trip, nowIso, {
        sourceKind: 'reserve_reject',
      });
      return {
        allowed: false,
        trip,
        usage,
        newlyTripped: res.transitioned,
        tripNotification: res.notification,
      };
    };

    if (limits.maxAttempts !== undefined && attemptUnits > 0) {
      const cur = usage.attempts + usage.reservedAttempts;
      const proj = cur + attemptUnits;
      if (proj > limits.maxAttempts) {
        return failTrip('maxAttempts', 'RUN_BUDGET_ATTEMPTS_EXCEEDED', limits.maxAttempts, cur, proj);
      }
    }

    if (limits.maxReassignments !== undefined && reassignmentUnits > 0) {
      const cur = usage.reassignments + usage.reservedReassignments;
      const proj = cur + reassignmentUnits;
      if (proj > limits.maxReassignments) {
        return failTrip(
          'maxReassignments',
          'RUN_BUDGET_REASSIGNMENTS_EXCEEDED',
          limits.maxReassignments,
          cur,
          proj,
        );
      }
    }

    if (limits.maxParallelFanout !== undefined && fanoutSlots > 0) {
      const cur = usage.activeFanout;
      const proj = cur + fanoutSlots;
      if (proj > limits.maxParallelFanout) {
        return failTrip(
          'maxParallelFanout',
          'RUN_BUDGET_FANOUT_EXCEEDED',
          limits.maxParallelFanout,
          cur,
          proj,
        );
      }
    }

    let reservedTokens = 0;
    if (limits.maxTokens !== undefined && !isPureReassignment) {
      const cur = usage.tokens + usage.reservedTokens;
      if (cur >= limits.maxTokens) {
        return failTrip('maxTokens', 'RUN_BUDGET_TOKENS_EXCEEDED', limits.maxTokens, cur, cur);
      }
      if (
        typeof input.maxCallTokens !== 'number' ||
        !Number.isFinite(input.maxCallTokens) ||
        input.maxCallTokens <= 0
      ) {
        return failTrip(
          'maxTokens',
          'UNBOUNDED_CALL_FOR_HARD_BUDGET',
          limits.maxTokens,
          cur,
          limits.maxTokens + 1,
        );
      }
      const bound = Math.ceil(input.maxCallTokens);
      const proj = cur + bound;
      if (proj > limits.maxTokens) {
        return failTrip('maxTokens', 'RUN_BUDGET_TOKENS_EXCEEDED', limits.maxTokens, cur, proj);
      }
      reservedTokens = bound;
    }

    let reservedCostUsd = 0;
    if (limits.maxCostUsd !== undefined && !isPureReassignment) {
      const cur = usage.costUsd + usage.reservedCostUsd;
      if (cur >= limits.maxCostUsd) {
        return failTrip('maxCostUsd', 'RUN_BUDGET_COST_EXCEEDED', limits.maxCostUsd, cur, cur);
      }
      // Require BOTH a non-empty model with trusted pricing (or strict trusted mock/mock-default) AND a provable cost bound!
      const normalizedDriver = input.driver?.trim() || null;
      const normalizedModel = input.model?.trim() || null;
      const isMockDefault = isTrustedZeroCostMock(normalizedDriver, normalizedModel);
      const hasNonEmptyModel = Boolean(normalizedModel);
      const hasKnownPricing =
        isMockDefault ||
        (hasNonEmptyModel &&
          lookupModelPrice(normalizedDriver ?? 'unknown', normalizedModel!) !== null);
      if (!hasKnownPricing) {
        return failTrip(
          'maxCostUsd',
          'PRICING_OR_USAGE_UNKNOWN',
          limits.maxCostUsd,
          cur,
          limits.maxCostUsd + 1,
        );
      }
      let boundCost: number | null =
        typeof input.maxCallCostUsd === 'number' &&
        Number.isFinite(input.maxCallCostUsd) &&
        input.maxCallCostUsd > 0
          ? input.maxCallCostUsd
          : null;
      if (
        boundCost === null &&
        typeof input.maxCallTokens === 'number' &&
        Number.isFinite(input.maxCallTokens) &&
        input.maxCallTokens > 0 &&
        hasNonEmptyModel
      ) {
        const est = estimateCostUsdFromPricing(
          input.driver ?? 'unknown',
          input.model!,
          0,
          Math.ceil(input.maxCallTokens),
        );
        if (est !== null && est > 0) {
          boundCost = est;
        }
      }
      if (boundCost === null) {
        return failTrip(
          'maxCostUsd',
          'UNBOUNDED_CALL_FOR_HARD_BUDGET',
          limits.maxCostUsd,
          cur,
          limits.maxCostUsd + 1,
        );
      }
      const proj = cur + boundCost;
      if (proj > limits.maxCostUsd + 1e-12) {
        return failTrip('maxCostUsd', 'RUN_BUDGET_COST_EXCEEDED', limits.maxCostUsd, cur, proj);
      }
      reservedCostUsd = boundCost;
    }

    const reservationId = candidateReservationId;
    db.prepare(
      `insert into run_budget_reservations (
         id, run_id, kind, worker_job_id, worker_attempt, invocation_id,
         local_exec_lease_id, reservation_origin_version,
         attempt_units, reassignment_units, fanout_slots,
         reserved_tokens, reserved_cost_usd, driver, model, created_at
       ) values (?, ?, ?, ?, ?, ?, ?, 13, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      reservationId,
      input.runId,
      input.kind,
      input.workerJobId ?? null,
      input.workerAttempt ?? null,
      input.invocationId ?? null,
      input.localExecLeaseId ?? null,
      attemptUnits,
      reassignmentUnits,
      fanoutSlots,
      reservedTokens,
      reservedCostUsd,
      input.driver?.trim() || null,
      input.model?.trim() || null,
      nowIso,
    );
    db.prepare(
      'update workflow_instances set budget_fact_version = budget_fact_version + 1 where id = ?',
    ).run(input.runId);

    return {
      allowed: true,
      reservationId,
      usage: readRunBudgetUsage(db, input.runId),
    };
  });

  return tx.immediate();
}

export function releaseRunBudgetReservation(
  db: TekonDatabase,
  reservationId: string | null | undefined,
): boolean {
  if (!reservationId) return false;
  const tx = db.transaction(() => {
    const row = db
      .prepare('select id, run_id, kind, local_exec_lease_id from run_budget_reservations where id = ?')
      .get(reservationId) as
      | { id: string; run_id: string; kind: string; local_exec_lease_id: string | null }
      | undefined;
    if (!row) return false;
    if (row.kind === 'worker_job' || row.kind === 'worker_reassign') {
      throw new Error(
        `BUDGET_RESERVATION_MISMATCH: Worker 预留 '${reservationId}' (${row.kind}) 必须通过带身份证明的 releaseWorkerBudgetReservationChecked 释放，禁止无证明直接删除。`,
      );
    }
    const nowIso = new Date().toISOString();
    const releaseKey = `local_release:${row.id}`;
    // Persist immutable local release proof; if a row already exists for releaseKey, verify EXACT identity or fail closed!
    const ins = db
      .prepare(
        `insert or ignore into local_budget_releases (
           idempotency_key, run_id, reservation_id, kind, local_exec_lease_id, released_at
         ) values (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        releaseKey,
        row.run_id,
        row.id,
        row.kind,
        row.local_exec_lease_id ?? null,
        nowIso,
      );
    if (ins.changes === 0) {
      const existingProof = db
        .prepare(
          `select run_id, reservation_id, kind, local_exec_lease_id
           from local_budget_releases where idempotency_key = ?`,
        )
        .get(releaseKey) as
        | {
            run_id: string;
            reservation_id: string;
            kind: string;
            local_exec_lease_id: string | null;
          }
        | undefined;
      if (
        !existingProof ||
        existingProof.run_id !== row.run_id ||
        existingProof.reservation_id !== row.id ||
        existingProof.kind !== row.kind ||
        (existingProof.local_exec_lease_id ?? null) !== (row.local_exec_lease_id ?? null)
      ) {
        throw new TekonDomainError(
          'LOCAL_RELEASE_PROOF_CONFLICT',
          `LOCAL_RELEASE_PROOF_CONFLICT: 本机释放证明键 '${releaseKey}' 已存在冲突身份记录，拒绝删除预留 '${row.id}'。`,
          409,
        );
      }
    }
    const res = db
      .prepare('delete from run_budget_reservations where id = ?')
      .run(reservationId);
    if (res.changes > 0) {
      db.prepare(
        'update workflow_instances set budget_fact_version = budget_fact_version + 1 where id = ?',
      ).run(row.run_id);
      return true;
    }
    return false;
  });
  return tx.immediate();
}

export interface ReleaseWorkerBudgetReservationCheckedInput {
  idempotencyKey: string;
  runId: string;
  reservationId: string;
  workerJobId: string;
  workerAttempt: number;
  invocationId: string;
  /** Set true ONLY when Hub crashed between setting attempt=1 and confirming project DB reservation. */
  allowAbsentIfNeverConfirmed?: boolean;
  nowIso?: string;
}

/**
 * Atomic, identity-bound reservation release with durable proof in `run_budget_releases`.
 * - Forbids wildcard/omitted `reservationId`, `workerJobId`, `workerAttempt`, or `invocationId`.
 * - Proves target run exists (`RUN_NOT_FOUND` otherwise).
 * - Requires exact 5-tuple match (`id, run_id, worker_job_id, worker_attempt, invocation_id`) and `changes === 1`.
 * - Legitimate replays succeed ONLY when a matching durable release record already exists in `run_budget_releases`;
 *   missing reservations with no release proof throw `BUDGET_RESERVATION_NOT_FOUND`.
 */
export function releaseWorkerBudgetReservationChecked(
  db: TekonDatabase,
  input: ReleaseWorkerBudgetReservationCheckedInput,
): { released: boolean; idempotentReplay: boolean } {
  const idempotencyKey = input.idempotencyKey?.trim() || '';
  const runId = input.runId?.trim() || '';
  const reservationId = input.reservationId?.trim() || '';
  const workerJobId = input.workerJobId?.trim() || '';
  const invocationId = input.invocationId?.trim() || '';
  const workerAttempt = input.workerAttempt;
  if (
    !idempotencyKey ||
    !runId ||
    !reservationId ||
    !workerJobId ||
    !invocationId ||
    !Number.isInteger(workerAttempt) ||
    workerAttempt < 1
  ) {
    throw new Error(
      `BUDGET_RESERVATION_MISMATCH: 释放预算预留必须提供完整非空身份 (runId/reservationId/workerJobId/workerAttempt/invocationId)，拒绝通配释放。`,
    );
  }
  const nowIso = input.nowIso ?? new Date().toISOString();
  const tx = db.transaction((): { released: boolean; idempotentReplay: boolean } => {
    const wf = db
      .prepare('select id from workflow_instances where id = ?')
      .get(runId) as { id: string } | undefined;
    if (!wf) {
      throw new Error(`RUN_NOT_FOUND: 项目库中不存在运行 '${runId}'，拒绝标记释放出箱已结算。`);
    }
    const existingByKey = db
      .prepare(
        `select run_id, reservation_id, worker_job_id, worker_attempt, invocation_id
         from run_budget_releases where idempotency_key = ?`,
      )
      .get(idempotencyKey) as
      | {
          run_id: string;
          reservation_id: string;
          worker_job_id: string;
          worker_attempt: number;
          invocation_id: string;
        }
      | undefined;
    if (existingByKey) {
      const same =
        existingByKey.run_id === runId &&
        existingByKey.reservation_id === reservationId &&
        existingByKey.worker_job_id === workerJobId &&
        Number(existingByKey.worker_attempt) === workerAttempt &&
        existingByKey.invocation_id === invocationId;
      if (!same) {
        throw new Error(
          `BUDGET_RESERVATION_MISMATCH: 释放幂等键 '${idempotencyKey}' 已绑定不同预留身份，拒绝伪幂等确认。`,
        );
      }
      return { released: false, idempotentReplay: true };
    }

    const resRow = db
      .prepare(
        `select id, run_id, worker_job_id, worker_attempt, invocation_id
         from run_budget_reservations where id = ?`,
      )
      .get(reservationId) as
      | {
          id: string;
          run_id: string;
          worker_job_id: string | null;
          worker_attempt: number | null;
          invocation_id: string | null;
        }
      | undefined;

    if (!resRow) {
      const existingByRes = db
        .prepare(
          `select run_id, reservation_id, worker_job_id, worker_attempt, invocation_id
           from run_budget_releases where reservation_id = ? limit 1`,
        )
        .get(reservationId) as
        | {
            run_id: string;
            reservation_id: string;
            worker_job_id: string;
            worker_attempt: number;
            invocation_id: string;
          }
        | undefined;
      if (existingByRes) {
        const same =
          existingByRes.run_id === runId &&
          existingByRes.worker_job_id === workerJobId &&
          Number(existingByRes.worker_attempt) === workerAttempt &&
          existingByRes.invocation_id === invocationId;
        if (!same) {
          throw new Error(
            `BUDGET_RESERVATION_MISMATCH: 预留 '${reservationId}' 的历史释放证明与当前身份不匹配，拒绝确认。`,
          );
        }
        return { released: false, idempotentReplay: true };
      }
      if (input.allowAbsentIfNeverConfirmed) {
        // Use indexed relational `reservation_id` column!
        // For reassign empty-release (`invocationId === 'reassign'`), narrow the key conflict query
        // to `WHERE reservation_id = ? OR (idempotency_key = ? AND reservation_id IS NULL)` so a
        // different reassign intent's successful settlement under another reservationId does not
        // collide with releasing this aborted intent's reservation!
        const exactSettleKey =
          invocationId === 'reassign'
            ? `worker_reassign:${workerJobId}:${workerAttempt}`
            : `worker_job:${workerJobId}:${workerAttempt}:${invocationId}`;
        const conflictEv =
          invocationId === 'reassign'
            ? db
                .prepare(
                  `select 1 from run_budget_events
                   where reservation_id = ? or (idempotency_key = ? and reservation_id is null)
                   limit 1`,
                )
                .get(reservationId, exactSettleKey)
            : db
                .prepare(
                  `select 1 from run_budget_events
                   where idempotency_key = ? or reservation_id = ?
                   limit 1`,
                )
                .get(exactSettleKey, reservationId);
        if (conflictEv) {
          throw new Error(
            `BUDGET_RESERVATION_MISMATCH: 任务 (${workerJobId}/${workerAttempt}/${invocationId}) 或预留 '${reservationId}' 已存在永久预算结算记录，拒绝无预留释放确认。`,
          );
        }
        db.prepare(
          `insert into run_budget_releases (
             idempotency_key, run_id, reservation_id, worker_job_id, worker_attempt, invocation_id,
             reservation_origin_version, released_at
           ) values (?, ?, ?, ?, ?, ?, 13, ?)`,
        ).run(idempotencyKey, runId, reservationId, workerJobId, workerAttempt, invocationId, nowIso);
        db.prepare(
          'update workflow_instances set budget_fact_version = budget_fact_version + 1 where id = ?',
        ).run(runId);
        return { released: false, idempotentReplay: false };
      }
      throw new Error(
        `BUDGET_RESERVATION_NOT_FOUND: 找不到预留 '${reservationId}' 且无历史释放证明，拒绝标记释放出箱已结算。`,
      );
    }

    const exactMatch =
      resRow.run_id === runId &&
      resRow.worker_job_id === workerJobId &&
      Number(resRow.worker_attempt) === workerAttempt &&
      resRow.invocation_id === invocationId;
    if (!exactMatch) {
      throw new Error(
        `BUDGET_RESERVATION_MISMATCH: 释放出箱身份 (${runId}/${workerJobId}/${workerAttempt}/${invocationId}) 与预留 '${reservationId}' 不匹配，拒绝删除。`,
      );
    }

    const del = db
      .prepare(
        `delete from run_budget_reservations
         where id = ? and run_id = ? and worker_job_id = ? and worker_attempt = ? and invocation_id = ?`,
      )
      .run(reservationId, runId, workerJobId, workerAttempt, invocationId);
    if (del.changes !== 1) {
      throw new Error(
        `BUDGET_RESERVATION_MISMATCH: 预留 '${reservationId}' 删除影响行数异常 (${del.changes})。`,
      );
    }

    db.prepare(
      `insert into run_budget_releases (
         idempotency_key, run_id, reservation_id, worker_job_id, worker_attempt, invocation_id,
         reservation_origin_version, released_at
       ) values (?, ?, ?, ?, ?, ?, 13, ?)`,
    ).run(idempotencyKey, runId, reservationId, workerJobId, workerAttempt, invocationId, nowIso);
    db.prepare(
      'update workflow_instances set budget_fact_version = budget_fact_version + 1 where id = ?',
    ).run(runId);

    return { released: true, idempotentReplay: false };
  });
  return tx.immediate();
}

export interface SettleRunBudgetInput {
  runId: string;
  idempotencyKey: string;
  source: RunBudgetEventSource;
  reservationId?: string | null;
  workerJobId?: string | null;
  workerAttempt?: number | null;
  invocationId?: string | null;
  /** Required for `worker_usage_adjustment`: canonical base event key `worker_job:<jobId>:<attempt>:inv1`. */
  baseIdempotencyKey?: string | null;
  /** Required for `worker_usage_adjustment`: `'tokens' | 'cost'`. */
  resolvedDimension?: 'tokens' | 'cost';
  /** Optional cross-dimension effective pricing verified by caller for `worker_usage_adjustment`. */
  sharedEffectivePricing?: { driver: string | null; model: string | null } | null;
  attemptUnits?: number;
  reassignmentUnits?: number;
  /** Actual observed usage; `null`/`undefined` means missing usage (fail-closed if maxTokens/maxCostUsd active). */
  usage?: {
    inputTokens?: number | null;
    outputTokens?: number | null;
    cachedTokens?: number | null;
    cacheWriteTokens?: number | null;
    costUsd?: number | null;
    driver?: string | null;
    model?: string | null;
  } | null;
  /** Set true on remote lease loss/interrupt where consumption is unknown. */
  unknownConsumptionReason?: string | null;
  nowIso?: string;
}

export interface SettleRunBudgetResult {
  recorded: boolean;
  tripped: boolean;
  trip: RunBudgetTripRecord | null;
  usage: RunBudgetUsage;
  /** False when target runId was not found in workflow_instances (outbox MUST NOT mark settled!). */
  runFound?: boolean;
  /** Three-state causal trip notification result (never guesses latest notification!). */
  tripNotification?: TripNotificationResult;
}

export function resolveEventTripNotificationResultInTx(
  db: TekonDatabase,
  ev: {
    idempotency_key: string;
    run_id: string;
    trip_notification_id: string | null;
  },
): TripNotificationResult {
  const hasNotifTable = db
    .prepare("select 1 from sqlite_master where type = 'table' and name = 'run_budget_notifications'")
    .get();
  if (!hasNotifTable) return { kind: 'none' };

  if (ev.trip_notification_id === null) {
    // Reverse lookup: never blindly return `none` if partial restore cleared the forward pointer!
    const revNotifs = db
      .prepare(
        `select id from run_budget_notifications
         where source_kind = 'settlement_event' and source_id = ?
         order by created_at asc`,
      )
      .all(ev.idempotency_key) as Array<{ id: string }>;
    if (revNotifs.length === 0) {
      return { kind: 'none' };
    }
    return {
      kind: 'unavailable',
      notificationId: revNotifs.length === 1 ? revNotifs[0]!.id : null,
      reason: 'NOTIFICATION_LINK_MISMATCH',
      candidateNotificationIds: revNotifs.map((n) => n.id),
    };
  }

  // Global PK lookup without run_id or corrupt_reason filter so mis-referenced or corrupt rows stay visible!
  const projNotif = db
    .prepare(
      `select id, run_id, decision_version, trip_json, session_event_seq,
              delivered_at, source_kind, source_id, fact_digest_sha256,
              corrupt_reason, link_mismatch_reason
       from run_budget_notifications
       where id = ?`,
    )
    .get(ev.trip_notification_id) as RawProjectBudgetNotificationRow | undefined;

  if (!projNotif) {
    return {
      kind: 'unavailable',
      notificationId: ev.trip_notification_id,
      reason: 'PROJECT_NOTIFICATION_ROW_MISSING',
    };
  }

  // Context link check BEFORE poisoning target: if this event points to another run/source's healthy
  // notification, NEVER mark the target corrupt — return NOTIFICATION_LINK_MISMATCH with conflictDetail!
  const targetSourceKind = projNotif.source_kind ?? 'legacy_v12';
  const targetSourceId = projNotif.source_id ?? null;
  if (
    targetSourceKind !== 'settlement_event' ||
    targetSourceId !== ev.idempotency_key ||
    projNotif.run_id !== ev.run_id
  ) {
    return {
      kind: 'unavailable',
      notificationId: ev.trip_notification_id,
      reason: 'NOTIFICATION_LINK_MISMATCH',
      conflictDetail: {
        targetRunId: projNotif.run_id,
        targetSourceKind,
        targetSourceId,
      },
    };
  }

  const validation = validateProjectBudgetNotificationRow(db, projNotif);
  if (validation.kind === 'corrupt') {
    return {
      kind: 'unavailable',
      notificationId: ev.trip_notification_id,
      reason: 'PROJECT_NOTIFICATION_CORRUPT',
    };
  }
  if (validation.kind === 'link_mismatch') {
    return {
      kind: 'unavailable',
      notificationId: ev.trip_notification_id,
      reason: 'NOTIFICATION_LINK_MISMATCH',
    };
  }
  return {
    kind: 'present',
    notification: validation.notification,
    deliveredAt: projNotif.delivered_at ?? null,
  };
}

/**
 * Atomically settles a completed/failed/interrupted execution into `run_budget_events`
 * (idempotent by `idempotencyKey`) and releases its active reservation.
 * Enforces fail-closed tripping on missing usage or unknown pricing when `maxTokens`/`maxCostUsd` is set.
 */
export function settleRunBudgetEvent(
  db: TekonDatabase,
  input: SettleRunBudgetInput,
): SettleRunBudgetResult {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const attemptUnits = parseStrictNonNegativeInt(input.attemptUnits, 'attemptUnits', 0);
  const reassignmentUnits = parseStrictNonNegativeInt(
    input.reassignmentUnits,
    'reassignmentUnits',
    0,
  );
  if (input.source === 'worker_job' && (attemptUnits < 1 || reassignmentUnits !== 0)) {
    throw new Error(
      `BUDGET_INVALID_UNITS: worker_job 结算必须满足 attemptUnits >= 1 且 reassignmentUnits === 0 (实际 attempts=${attemptUnits}, reassignments=${reassignmentUnits})。`,
    );
  }
  if (input.source === 'worker_reassign' && (reassignmentUnits < 1 || attemptUnits !== 0)) {
    throw new Error(
      `BUDGET_INVALID_UNITS: worker_reassign 结算必须满足 reassignmentUnits >= 1 且 attemptUnits === 0 (实际 attempts=${attemptUnits}, reassignments=${reassignmentUnits})。`,
    );
  }
  if (input.source === 'orchestrator_reassign' && (reassignmentUnits < 1 || attemptUnits !== 0)) {
    throw new Error(
      `BUDGET_INVALID_UNITS: orchestrator_reassign 结算必须满足 reassignmentUnits >= 1 且 attemptUnits === 0 (实际 attempts=${attemptUnits}, reassignments=${reassignmentUnits})。`,
    );
  }
  if (input.source === 'worker_usage_adjustment') {
    if (attemptUnits !== 0 || reassignmentUnits !== 0 || input.reservationId != null) {
      throw new Error(
        `BUDGET_INVALID_UNITS: worker_usage_adjustment 必须满足 attemptUnits === 0、reassignmentUnits === 0 且 reservationId 为空。`,
      );
    }
    if (
      !input.workerJobId?.trim() ||
      input.workerAttempt == null ||
      !Number.isSafeInteger(input.workerAttempt) ||
      input.workerAttempt < 1
    ) {
      throw new Error(
        `BUDGET_RESERVATION_MISMATCH: worker_usage_adjustment 必须提供有效 (workerJobId, workerAttempt)。`,
      );
    }
  }

  const tx = db.transaction((): SettleRunBudgetResult => {
    const row = db
      .prepare('select budget_json from workflow_instances where id = ?')
      .get(input.runId) as { budget_json: string | null } | undefined;
    if (!row) {
      // Never delete ANY reservation belonging to another run when input.runId does not exist!
      return {
        recorded: false,
        tripped: false,
        trip: null,
        usage: readRunBudgetUsage(db, input.runId),
        runFound: false,
      };
    }
    const limits = parseRunBudgetLimitsStrict(row.budget_json);

    // 0. Dedicated path for `worker_usage_adjustment` (per-dimension monotonic adjustment, delta >= 0)
    if (input.source === 'worker_usage_adjustment') {
      const jobId = input.workerJobId!.trim();
      const attempt = input.workerAttempt!;
      const keys = buildCanonicalExecAttemptKeys(jobId, attempt);
      const dim: 'tokens' | 'cost' =
        input.resolvedDimension ??
        (input.idempotencyKey === keys.tokensAdjKey
          ? 'tokens'
          : input.idempotencyKey === keys.costAdjKey
            ? 'cost'
            : (() => {
                throw new Error(
                  `BUDGET_ADJUSTMENT_CONFLICT: 调整幂等键 '${input.idempotencyKey}' 不符合规范维度键。`,
                );
              })());
      const expectedAdjKey = dim === 'tokens' ? keys.tokensAdjKey : keys.costAdjKey;
      if (input.idempotencyKey !== expectedAdjKey) {
        throw new Error(
          `BUDGET_ADJUSTMENT_CONFLICT: 调整幂等键 '${input.idempotencyKey}' 与维度 '${dim}' 预期键 '${expectedAdjKey}' 不一致。`,
        );
      }
      const baseKey = input.baseIdempotencyKey?.trim() || keys.execKey;
      if (baseKey !== keys.execKey) {
        throw new Error(
          `BUDGET_ADJUSTMENT_CONFLICT: 基础事件键 '${baseKey}' 与标准键 '${keys.execKey}' 不一致。`,
        );
      }

      const adjReportedDriver = input.usage?.driver?.trim() || null;
      const adjReportedModel = input.usage?.model?.trim() || null;
      const adjIdentity = JSON.stringify({
        workerJobId: jobId,
        workerAttempt: attempt,
        invocationId: 'inv1',
        baseIdempotencyKey: baseKey,
        reservationId: null,
        resolvedDimension: dim,
        driver: adjReportedDriver,
        model: adjReportedModel,
        inputTokens: input.usage?.inputTokens ?? null,
        outputTokens: input.usage?.outputTokens ?? null,
        cachedTokens: input.usage?.cachedTokens ?? null,
        cacheWriteTokens: input.usage?.cacheWriteTokens ?? null,
        costUsd: input.usage?.costUsd ?? null,
      });

      const existingAdj = db
        .prepare(
          `select idempotency_key, run_id, source, attempt_units, reassignment_units,
                  tokens, cost_usd, identity_json, resolved_unknown_tokens, resolved_unknown_cost,
                  trip_notification_id
           from run_budget_events where idempotency_key = ?`,
        )
        .get(input.idempotencyKey) as
        | {
            idempotency_key: string;
            run_id: string;
            source: string;
            attempt_units: number;
            reassignment_units: number;
            tokens: number;
            cost_usd: number;
            identity_json: string | null;
            resolved_unknown_tokens: number;
            resolved_unknown_cost: number;
            trip_notification_id: string | null;
          }
        | undefined;

      if (existingAdj) {
        const same =
          existingAdj.run_id === input.runId &&
          existingAdj.source === 'worker_usage_adjustment' &&
          Number(existingAdj.attempt_units) === 0 &&
          Number(existingAdj.reassignment_units) === 0 &&
          existingAdj.identity_json === adjIdentity &&
          isValidAdjustmentDimension(existingAdj, keys.tokensAdjKey, keys.costAdjKey);
        if (!same) {
          throw new Error(
            `BUDGET_ADJUSTMENT_CONFLICT: 调整幂等键 '${input.idempotencyKey}' 已存在冲突事实，拒绝伪幂等重放。`,
          );
        }
        return {
          recorded: false,
          tripped: false,
          trip: null,
          usage: readRunBudgetUsage(db, input.runId),
          runFound: true,
          tripNotification: resolveEventTripNotificationResultInTx(db, existingAdj),
        };
      }

      const baseEv = db
        .prepare(
          `select idempotency_key, run_id, source, tokens, cost_usd, tokens_known, cost_known,
                  reserved_driver, reserved_model, identity_json
           from run_budget_events where idempotency_key = ?`,
        )
        .get(baseKey) as
        | {
            idempotency_key: string;
            run_id: string;
            source: string;
            tokens: number;
            cost_usd: number;
            tokens_known: number;
            cost_known: number;
            reserved_driver: string | null;
            reserved_model: string | null;
            identity_json: string | null;
          }
        | undefined;
      if (!baseEv || baseEv.source !== 'worker_job' || baseEv.run_id !== input.runId) {
        throw new Error(
          `BUDGET_ADJUSTMENT_BASE_MISSING: 找不到运行 '${input.runId}' 的基础事件 '${baseKey}'。`,
        );
      }

      const effDriver =
        input.sharedEffectivePricing?.driver ?? baseEv.reserved_driver ?? adjReportedDriver;
      const effModel =
        input.sharedEffectivePricing?.model ?? baseEv.reserved_model ?? adjReportedModel;
      if (effDriver && adjReportedDriver && effDriver !== adjReportedDriver) {
        throw new Error(
          `BUDGET_ADJUSTMENT_CONFLICT: 调整驱动 '${adjReportedDriver}' 与有效驱动 '${effDriver}' 冲突。`,
        );
      }
      if (effModel && adjReportedModel && effModel !== adjReportedModel) {
        throw new Error(
          `BUDGET_ADJUSTMENT_CONFLICT: 调整模型 '${adjReportedModel}' 与有效模型 '${effModel}' 冲突。`,
        );
      }

      let deltaTokens = 0;
      let deltaCostUsd = 0;
      if (dim === 'tokens') {
        const tokCalc = computeCanonicalUsageTokens(effDriver, input.usage);
        if (!tokCalc.ok) {
          throw new Error(
            `BUDGET_ADJUSTMENT_CONFLICT: tokens 维度调整非法 (${tokCalc.reason})。`,
          );
        }
        const reportedTotalTokens = tokCalc.tokens;
        const baseTokens = Number(baseEv.tokens ?? 0);
        if (reportedTotalTokens < baseTokens) {
          throw new Error(
            `BUDGET_ADJUSTMENT_CONFLICT: 上报 tokens (${reportedTotalTokens}) 小于基础事件基线 (${baseTokens})。`,
          );
        }
        if (Number(baseEv.tokens_known) === 1 && reportedTotalTokens !== baseTokens) {
          throw new Error(
            `BUDGET_ADJUSTMENT_CONFLICT: 基础事件 tokens 已确知 (${baseTokens})，与补报值 (${reportedTotalTokens}) 矛盾。`,
          );
        }
        deltaTokens = reportedTotalTokens - baseTokens;
      } else {
        let reportedCost: number | null =
          typeof input.usage?.costUsd === 'number' &&
          Number.isFinite(input.usage.costUsd) &&
          input.usage.costUsd >= 0
            ? input.usage.costUsd
            : null;
        if (
          reportedCost === null &&
          input.usage != null &&
          typeof input.usage.inputTokens === 'number' &&
          Number.isSafeInteger(input.usage.inputTokens) &&
          input.usage.inputTokens >= 0 &&
          typeof input.usage.outputTokens === 'number' &&
          Number.isSafeInteger(input.usage.outputTokens) &&
          input.usage.outputTokens >= 0 &&
          effModel
        ) {
          const totalIn =
            effDriver === 'claude-code'
              ? input.usage.inputTokens +
                (input.usage.cachedTokens ?? 0) +
                (input.usage.cacheWriteTokens ?? 0)
              : input.usage.inputTokens;
          reportedCost = estimateCostUsdFromPricing(
            effDriver ?? 'unknown',
            effModel,
            totalIn,
            input.usage.outputTokens,
          );
        }
        if (reportedCost === null && isTrustedZeroCostMock(effDriver, effModel)) {
          reportedCost = 0;
        }
        if (reportedCost === null) {
          throw new Error('BUDGET_ADJUSTMENT_CONFLICT: cost 维度调整无法确定有效非负费用。');
        }
        const baseCost = Number(baseEv.cost_usd ?? 0);
        if (reportedCost + 1e-9 < baseCost) {
          throw new Error(
            `BUDGET_ADJUSTMENT_CONFLICT: 上报费用 (${reportedCost}) 小于基础事件基线 (${baseCost})。`,
          );
        }
        if (Number(baseEv.cost_known) === 1 && Math.abs(reportedCost - baseCost) > 1e-9) {
          throw new Error(
            `BUDGET_ADJUSTMENT_CONFLICT: 基础事件费用已确知 (${baseCost})，与补报值 (${reportedCost}) 矛盾。`,
          );
        }
        deltaCostUsd = Math.max(0, reportedCost - baseCost);
      }

      db.prepare(
        `insert into run_budget_events (
           idempotency_key, run_id, source, attempt_units, reassignment_units,
           tokens, cost_usd, cost_known, tokens_known, identity_json,
           reservation_id, reservation_origin_version,
           resolved_unknown_tokens, resolved_unknown_cost,
           reserved_driver, reserved_model, created_at
         ) values (?, ?, 'worker_usage_adjustment', 0, 0, ?, ?, 1, 1, ?, null, 13, ?, ?, ?, ?, ?)`,
      ).run(
        input.idempotencyKey,
        input.runId,
        deltaTokens,
        deltaCostUsd,
        adjIdentity,
        dim === 'tokens' ? 1 : 0,
        dim === 'cost' ? 1 : 0,
        effDriver,
        effModel,
        nowIso,
      );
      db.prepare(
        'update workflow_instances set budget_fact_version = budget_fact_version + 1 where id = ?',
      ).run(input.runId);

      const adjUsage = readRunBudgetUsage(db, input.runId);
      let adjTrip: RunBudgetTripRecord | null = null;
      if (limits) {
        if (limits.maxTokens !== undefined && adjUsage.tokens >= limits.maxTokens) {
          adjTrip = {
            dimension: 'maxTokens',
            reason: 'RUN_BUDGET_TOKENS_EXCEEDED',
            limit: limits.maxTokens,
            current: adjUsage.tokens,
            projected: adjUsage.tokens,
            trippedAt: nowIso,
          };
        } else if (limits.maxCostUsd !== undefined && adjUsage.costUsd >= limits.maxCostUsd) {
          adjTrip = {
            dimension: 'maxCostUsd',
            reason: 'RUN_BUDGET_COST_EXCEEDED',
            limit: limits.maxCostUsd,
            current: adjUsage.costUsd,
            projected: adjUsage.costUsd,
            trippedAt: nowIso,
          };
        }
      }
      let actuallyTripped = false;
      let tripNotifResult: TripNotificationResult = { kind: 'none' };
      if (adjTrip) {
        const tripRes = persistBudgetTripWithNotificationInTx(db, input.runId, adjTrip, nowIso, {
          sourceKind: 'settlement_event',
          sourceId: input.idempotencyKey,
        });
        actuallyTripped = tripRes.transitioned;
        if (tripRes.notification) {
          db.prepare(
            'update run_budget_events set trip_notification_id = ? where idempotency_key = ?',
          ).run(tripRes.notification.id, input.idempotencyKey);
          tripNotifResult = {
            kind: 'present',
            notification: tripRes.notification,
            deliveredAt: null,
          };
        }
      }
      return {
        recorded: true,
        tripped: actuallyTripped,
        trip: actuallyTripped ? adjTrip : null,
        usage: adjUsage,
        runFound: true,
        tripNotification: tripNotifResult,
      };
    }

    // 1. Check idempotencyKey FIRST: legitimate replay MUST prove full settlement identity AND usage/pricing facts
    //    (runId, source, workerJobId, workerAttempt, invocationId, reservationId, units, driver, model, tokens, costUsd, unknownReason)!
    const inputReportedDriver = input.usage?.driver?.trim() || null;
    const inputReportedModel = input.usage?.model?.trim() || null;
    const canonicalIdentity = JSON.stringify({
      workerJobId: input.workerJobId ?? null,
      workerAttempt: input.workerAttempt ?? null,
      invocationId: input.invocationId ?? null,
      reservationId: input.reservationId ?? null,
      attemptUnits,
      reassignmentUnits,
      driver: inputReportedDriver,
      model: inputReportedModel,
      inputTokens: input.usage?.inputTokens ?? null,
      outputTokens: input.usage?.outputTokens ?? null,
      cachedTokens: input.usage?.cachedTokens ?? null,
      cacheWriteTokens: input.usage?.cacheWriteTokens ?? null,
      costUsd: input.usage?.costUsd ?? null,
      unknownConsumptionReason: input.unknownConsumptionReason ?? null,
    });
    const existingEvent = db
      .prepare(
        `select idempotency_key, run_id, source, attempt_units, reassignment_units,
                tokens, cost_usd, cost_known, tokens_known, identity_json, trip_notification_id
         from run_budget_events where idempotency_key = ?`,
      )
      .get(input.idempotencyKey) as
      | {
          idempotency_key: string;
          run_id: string;
          source: string;
          attempt_units: number;
          reassignment_units: number;
          tokens: number;
          cost_usd: number;
          cost_known: number;
          tokens_known: number;
          identity_json: string | null;
          trip_notification_id: string | null;
        }
      | undefined;
    if (existingEvent) {
      const baseMatch =
        existingEvent.run_id === input.runId &&
        existingEvent.source === input.source &&
        Number(existingEvent.attempt_units) === attemptUnits &&
        Number(existingEvent.reassignment_units) === reassignmentUnits;
      let factMatch = false;
      if (existingEvent.identity_json !== null) {
        factMatch = existingEvent.identity_json === canonicalIdentity;
      } else {
        // Legacy pre-identity_json rows: NEVER blind-match! Must prove exact equality on ALL
        // observed metrics (tokens, tokens_known, cost_usd, AND cost_known) and reject worker bindings!
        const hasWorkerBinding =
          input.workerJobId != null ||
          input.workerAttempt != null ||
          input.invocationId != null ||
          input.reservationId != null;
        const replayHasTokens =
          input.usage != null &&
          typeof input.usage.inputTokens === 'number' &&
          Number.isInteger(input.usage.inputTokens) &&
          input.usage.inputTokens >= 0 &&
          typeof input.usage.outputTokens === 'number' &&
          Number.isInteger(input.usage.outputTokens) &&
          input.usage.outputTokens >= 0;
        const replayTotalInput = replayHasTokens
          ? inputReportedDriver === 'claude-code'
            ? input.usage!.inputTokens! +
              (input.usage!.cachedTokens ?? 0) +
              (input.usage!.cacheWriteTokens ?? 0)
            : input.usage!.inputTokens!
          : 0;
        const replayTokens = replayHasTokens ? replayTotalInput + input.usage!.outputTokens! : 0;
        const isReassignOnlyLegacy = attemptUnits === 0 && reassignmentUnits > 0;
        const replayTokensKnown = isReassignOnlyLegacy || (replayHasTokens && !input.unknownConsumptionReason);
        const replayMockDefault = isTrustedZeroCostMock(inputReportedDriver, inputReportedModel);
        let replayCostUsd = 0;
        let replayCostKnown = true;
        if (input.unknownConsumptionReason) {
          replayCostKnown = false;
        } else if (!isReassignOnlyLegacy && !replayHasTokens) {
          if (
            input.usage != null &&
            typeof input.usage.costUsd === 'number' &&
            Number.isFinite(input.usage.costUsd) &&
            input.usage.costUsd >= 0
          ) {
            replayCostUsd = input.usage.costUsd;
          }
          if (attemptUnits > 0 || limits?.maxTokens !== undefined || limits?.maxCostUsd !== undefined) {
            replayCostKnown = false;
          }
        } else if (
          input.usage != null &&
          typeof input.usage.costUsd === 'number' &&
          Number.isFinite(input.usage.costUsd) &&
          input.usage.costUsd >= 0
        ) {
          replayCostUsd = input.usage.costUsd;
        } else if (!isReassignOnlyLegacy) {
          if (replayHasTokens && inputReportedModel) {
            const est = estimateCostUsdFromPricing(
              inputReportedDriver ?? 'unknown',
              inputReportedModel,
              replayTotalInput,
              input.usage!.outputTokens!,
            );
            if (est !== null) replayCostUsd = est;
            else if (!replayMockDefault) replayCostKnown = false;
          } else if (!replayMockDefault) {
            replayCostKnown = false;
          }
        }
        factMatch =
          !hasWorkerBinding &&
          Number(existingEvent.tokens) === replayTokens &&
          Number(existingEvent.tokens_known) === (replayTokensKnown ? 1 : 0) &&
          Number(existingEvent.cost_known) === (replayCostKnown ? 1 : 0) &&
          Math.abs(Number(existingEvent.cost_usd) - replayCostUsd) <= 1e-9;
      }
      if (!baseMatch || !factMatch) {
        throw new Error(
          `BUDGET_RESERVATION_MISMATCH: 幂等键 '${input.idempotencyKey}' 已归属不同任务/计量事实 (${existingEvent.run_id}/${existingEvent.source})，拒绝伪幂等确认。`,
        );
      }
      return {
        recorded: false,
        tripped: false,
        trip: null,
        usage: readRunBudgetUsage(db, input.runId),
        runFound: true,
        tripNotification: resolveEventTripNotificationResultInTx(db, existingEvent),
      };
    }

    // 2. For Worker events (`worker_job` / `worker_reassign`), UNCONDITIONALLY REQUIRE full worker triplet AND
    //    explicit `reservationId` (never allow anonymous or partial-identity worker accounting!).
    //    For any fresh event declaring reservationId, REQUIRE exact matching reservation in THIS run.
    let matchedReservationId: string | null = null;
    let reservedDriver: string | null = null;
    let reservedModel: string | null = null;
    if (
      (input.source === 'worker_job' || input.source === 'worker_reassign') &&
      (!input.reservationId ||
        !input.workerJobId ||
        input.workerAttempt == null ||
        !Number.isInteger(input.workerAttempt) ||
        input.workerAttempt < 1 ||
        !input.invocationId)
    ) {
      throw new Error(
        `BUDGET_RESERVATION_MISMATCH: Worker 结算 (${input.source}) 必须提供完整三元组与具体 reservationId，禁止匿名或宽泛删除预留。`,
      );
    }
    if (input.source === 'worker_job') {
      const expectedKey = `worker_job:${input.workerJobId}:${input.workerAttempt}:${input.invocationId}`;
      if (input.idempotencyKey !== expectedKey) {
        throw new Error(
          `BUDGET_RESERVATION_MISMATCH: worker_job 结算幂等键 '${input.idempotencyKey}' 与标准三元组键 '${expectedKey}' 不一致，拒绝记账。`,
        );
      }
    } else if (input.source === 'worker_reassign') {
      const expectedKey = `worker_reassign:${input.workerJobId}:${input.workerAttempt}`;
      if (input.idempotencyKey !== expectedKey) {
        throw new Error(
          `BUDGET_RESERVATION_MISMATCH: worker_reassign 结算幂等键 '${input.idempotencyKey}' 与标准键 '${expectedKey}' 不一致，拒绝记账。`,
        );
      }
    }
    if (input.reservationId) {
      const resRow = db
        .prepare(
          `select id, kind, attempt_units, reassignment_units, worker_job_id, worker_attempt, invocation_id, driver, model
           from run_budget_reservations where id = ? and run_id = ?`,
        )
        .get(input.reservationId, input.runId) as
        | {
            id: string;
            kind: string;
            attempt_units: number;
            reassignment_units: number;
            worker_job_id: string | null;
            worker_attempt: number | null;
            invocation_id: string | null;
            driver: string | null;
            model: string | null;
          }
        | undefined;
      if (!resRow) {
        throw new Error(
          `BUDGET_RESERVATION_MISMATCH: 运行 '${input.runId}' 中未找到声明的预算预留 '${input.reservationId}'，拒绝记账或消耗幂等键。`,
        );
      }
      if (resRow.kind !== input.source) {
        throw new Error(
          `BUDGET_RESERVATION_MISMATCH: 结算来源 '${input.source}' 与预留 '${input.reservationId}' 类型 '${resRow.kind}' 不匹配，拒绝记账。`,
        );
      }
      if (
        Number(resRow.attempt_units) !== attemptUnits ||
        Number(resRow.reassignment_units) !== reassignmentUnits
      ) {
        throw new Error(
          `BUDGET_RESERVATION_MISMATCH: 结算消费单位 (attempts=${attemptUnits}, reassignments=${reassignmentUnits}) 与预留 '${input.reservationId}' 单位 (attempts=${resRow.attempt_units}, reassignments=${resRow.reassignment_units}) 不一致，拒绝记账。`,
        );
      }
      const jobMatches =
        resRow.worker_job_id === null
          ? input.workerJobId == null
          : resRow.worker_job_id === input.workerJobId;
      const attemptMatches =
        resRow.worker_attempt === null
          ? input.workerAttempt == null
          : resRow.worker_attempt === input.workerAttempt;
      const invMatches =
        resRow.invocation_id === null
          ? input.invocationId == null
          : resRow.invocation_id === input.invocationId;
      if (!jobMatches || !attemptMatches || !invMatches) {
        throw new Error(
          `BUDGET_RESERVATION_MISMATCH: 结算身份与预留 '${input.reservationId}' 三元组不匹配，拒绝记账或释放预留。`,
        );
      }
      matchedReservationId = resRow.id;
      reservedDriver = resRow.driver?.trim() || null;
      reservedModel = resRow.model?.trim() || null;
    }

    // 3. Strictly bind settlement pricing identity to reservation in BOTH directions:
    //    forbid malformed identity sentinels, explicit null overriding a reserved identity,
    //    whitespace-only strings, and both paid->mock downgrade AND mock->paid mismatch!
    const rawReportedDriver = input.usage?.driver;
    const rawReportedModel = input.usage?.model;
    if (
      (typeof rawReportedDriver === 'string' && !rawReportedDriver.trim()) ||
      (typeof rawReportedModel === 'string' && !rawReportedModel.trim())
    ) {
      throw new Error(
        `BUDGET_INVALID_IDENTITY: 结算上报了空白计价身份（driver/model），禁止静默回退。`,
      );
    }
    const reportedDriver = typeof rawReportedDriver === 'string' ? rawReportedDriver.trim() : null;
    const reportedModel = typeof rawReportedModel === 'string' ? rawReportedModel.trim() : null;
    if (
      reportedDriver === '__INVALID_IDENTITY__' ||
      reportedModel === '__INVALID_IDENTITY__'
    ) {
      throw new Error(
        `BUDGET_RESERVATION_MISMATCH: 结算上报了非法格式的计价身份（driver/model），禁止回退至默认身份结算。`,
      );
    }
    if (reservedDriver !== null && input.usage != null && 'driver' in input.usage && rawReportedDriver === null) {
      throw new Error(
        `BUDGET_RESERVATION_MISMATCH: 预留驱动 '${reservedDriver}' 不允许在结算时显式置为 null。`,
      );
    }
    if (reservedModel !== null && input.usage != null && 'model' in input.usage && rawReportedModel === null) {
      throw new Error(
        `BUDGET_RESERVATION_MISMATCH: 预留模型 '${reservedModel}' 不允许在结算时显式置为 null。`,
      );
    }
    if (reservedDriver && reportedDriver && reservedDriver !== reportedDriver) {
      throw new Error(
        `BUDGET_RESERVATION_MISMATCH: 预留驱动 '${reservedDriver}' 与结算驱动 '${reportedDriver}' 不一致。`,
      );
    }
    if (reservedModel && reportedModel && reservedModel !== reportedModel) {
      throw new Error(
        `BUDGET_RESERVATION_MISMATCH: 预留模型 '${reservedModel}' 与结算模型 '${reportedModel}' 不一致。`,
      );
    }
    const effectiveDriver = reservedDriver ?? reportedDriver;
    const effectiveModel = reservedModel ?? reportedModel;

    const tokCalc = computeCanonicalUsageTokens(effectiveDriver, input.usage);
    if (!tokCalc.ok && (tokCalc.reason === 'TOKEN_SUM_OVERFLOW' || tokCalc.reason === 'TOKEN_OVERFLOW')) {
      throw new TekonDomainError(
        'BUDGET_USAGE_OVERFLOW',
        'BUDGET_USAGE_OVERFLOW: 上报累计 tokens 超出安全整数上限，拒绝按零值静默结算。',
        422,
      );
    }
    const hasTokenNumbers = tokCalc.ok;
    const totalInputTokens = tokCalc.ok ? tokCalc.totalInputTokens : 0;
    const tokens = tokCalc.ok ? tokCalc.tokens : 0;

    let costUsd = 0;
    let costKnown = true;
    const isReassignOnly = attemptUnits === 0 && reassignmentUnits > 0;
    const isMockDefault = isTrustedZeroCostMock(effectiveDriver, effectiveModel);
    if (input.unknownConsumptionReason) {
      costKnown = false;
    } else if (!isReassignOnly && !hasTokenNumbers) {
      if (
        input.usage != null &&
        typeof input.usage.costUsd === 'number' &&
        Number.isFinite(input.usage.costUsd) &&
        input.usage.costUsd >= 0
      ) {
        costUsd = input.usage.costUsd;
      }
      if (attemptUnits > 0 || limits?.maxTokens !== undefined || limits?.maxCostUsd !== undefined) {
        costKnown = false;
      }
    } else if (
      input.usage != null &&
      typeof input.usage.costUsd === 'number' &&
      Number.isFinite(input.usage.costUsd) &&
      input.usage.costUsd >= 0
    ) {
      costUsd = input.usage.costUsd;
    } else if (!isReassignOnly) {
      // ALWAYS compute costKnown accurately even when maxCostUsd is not yet set,
      // so dynamically enabling maxCostUsd mid-run sees historical unknownCostCount > 0!
      if (hasTokenNumbers && effectiveModel) {
        const est = estimateCostUsdFromPricing(
          effectiveDriver ?? 'unknown',
          effectiveModel,
          totalInputTokens,
          input.usage!.outputTokens!,
        );
        if (est !== null) {
          costUsd = est;
        } else if (!isMockDefault) {
          costKnown = false;
        }
      } else if (!isMockDefault) {
        costKnown = false;
      }
    }

    const tokensKnown = isReassignOnly || (hasTokenNumbers && !input.unknownConsumptionReason);

    const inserted = db
      .prepare(
        `insert or ignore into run_budget_events (
           idempotency_key, run_id, source, attempt_units, reassignment_units,
           tokens, cost_usd, cost_known, tokens_known, identity_json,
           reservation_id, reservation_origin_version,
           reserved_driver, reserved_model, created_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 13, ?, ?, ?)`,
      )
      .run(
        input.idempotencyKey,
        input.runId,
        input.source,
        attemptUnits,
        reassignmentUnits,
        tokens,
        costUsd,
        costKnown ? 1 : 0,
        tokensKnown ? 1 : 0,
        canonicalIdentity,
        input.reservationId ?? null,
        effectiveDriver,
        effectiveModel,
        nowIso,
      );

    // Duplicate idempotencyKey: return IMMEDIATELY with ZERO side effects (never false-trip budget on replay!)
    if (inserted.changes === 0) {
      const dupEv = db
        .prepare(
          'select idempotency_key, run_id, trip_notification_id from run_budget_events where idempotency_key = ?',
        )
        .get(input.idempotencyKey) as
        | { idempotency_key: string; run_id: string; trip_notification_id: string | null }
        | undefined;
      return {
        recorded: false,
        tripped: false,
        trip: null,
        usage: readRunBudgetUsage(db, input.runId),
        runFound: true,
        tripNotification: dupEv
          ? resolveEventTripNotificationResultInTx(db, dupEv)
          : { kind: 'none' },
      };
    }

    // Release verified reservation strictly bound to this exact reservationId (asserting changes === 1)!
    if (matchedReservationId) {
      const delRes = db
        .prepare('delete from run_budget_reservations where id = ? and run_id = ?')
        .run(matchedReservationId, input.runId);
      if (delRes.changes !== 1) {
        throw new Error(
          `BUDGET_RESERVATION_MISMATCH: 结算删除预留 '${matchedReservationId}' 影响行数异常 (${delRes.changes})。`,
        );
      }
    }

    db.prepare(
      'update workflow_instances set budget_fact_version = budget_fact_version + 1 where id = ?',
    ).run(input.runId);

    const usage = readRunBudgetUsage(db, input.runId);
    if (!limits) {
      return {
        recorded: inserted.changes > 0,
        tripped: false,
        trip: null,
        usage,
        runFound: true,
        tripNotification: { kind: 'none' },
      };
    }

    let trip: RunBudgetTripRecord | null = null;
    if (input.unknownConsumptionReason) {
      if (limits.maxTokens !== undefined) {
        trip = {
          dimension: 'maxTokens',
          reason: input.unknownConsumptionReason,
          limit: limits.maxTokens,
          current: usage.tokens,
          projected: usage.tokens,
          trippedAt: nowIso,
        };
      } else if (limits.maxCostUsd !== undefined) {
        trip = {
          dimension: 'maxCostUsd',
          reason: input.unknownConsumptionReason,
          limit: limits.maxCostUsd,
          current: usage.costUsd,
          projected: usage.costUsd,
          trippedAt: nowIso,
        };
      }
    } else if (limits.maxTokens !== undefined && !hasTokenNumbers && attemptUnits > 0) {
      trip = {
        dimension: 'maxTokens',
        reason: 'USAGE_UNKNOWN',
        limit: limits.maxTokens,
        current: usage.tokens,
        projected: usage.tokens,
        trippedAt: nowIso,
      };
    } else if (limits.maxCostUsd !== undefined && !costKnown) {
      trip = {
        dimension: 'maxCostUsd',
        reason: 'PRICING_OR_USAGE_UNKNOWN',
        limit: limits.maxCostUsd,
        current: usage.costUsd,
        projected: usage.costUsd,
        trippedAt: nowIso,
      };
    } else if (limits.maxTokens !== undefined && usage.tokens >= limits.maxTokens) {
      trip = {
        dimension: 'maxTokens',
        reason: 'RUN_BUDGET_TOKENS_EXCEEDED',
        limit: limits.maxTokens,
        current: usage.tokens,
        projected: usage.tokens,
        trippedAt: nowIso,
      };
    } else if (limits.maxCostUsd !== undefined && usage.costUsd >= limits.maxCostUsd) {
      trip = {
        dimension: 'maxCostUsd',
        reason: 'RUN_BUDGET_COST_EXCEEDED',
        limit: limits.maxCostUsd,
        current: usage.costUsd,
        projected: usage.costUsd,
        trippedAt: nowIso,
      };
    } else if (limits.maxAttempts !== undefined && usage.attempts > limits.maxAttempts) {
      trip = {
        dimension: 'maxAttempts',
        reason: 'RUN_BUDGET_ATTEMPTS_EXCEEDED',
        limit: limits.maxAttempts,
        current: usage.attempts,
        projected: usage.attempts,
        trippedAt: nowIso,
      };
    } else if (
      limits.maxReassignments !== undefined &&
      usage.reassignments > limits.maxReassignments
    ) {
      trip = {
        dimension: 'maxReassignments',
        reason: 'RUN_BUDGET_REASSIGNMENTS_EXCEEDED',
        limit: limits.maxReassignments,
        current: usage.reassignments,
        projected: usage.reassignments,
        trippedAt: nowIso,
      };
    }

    let actuallyTripped = false;
    let tripNotification: TripNotificationResult = { kind: 'none' };
    if (trip) {
      const tripRes = persistBudgetTripWithNotificationInTx(db, input.runId, trip, nowIso, {
        sourceKind: 'settlement_event',
        sourceId: input.idempotencyKey,
      });
      actuallyTripped = tripRes.transitioned;
      if (tripRes.notification) {
        db.prepare(
          'update run_budget_events set trip_notification_id = ? where idempotency_key = ?',
        ).run(tripRes.notification.id, input.idempotencyKey);
        tripNotification = {
          kind: 'present',
          notification: tripRes.notification,
          deliveredAt: null,
        };
      }
    }

    return {
      recorded: inserted.changes > 0,
      tripped: actuallyTripped,
      trip: actuallyTripped ? trip : null,
      usage,
      runFound: true,
      tripNotification,
    };
  });

  return tx.immediate();
}

/**
 * Verifies whether a budget-paused run can resume under its current limits.
 * Returns `{ ok: true }` only when all configured limits are strictly above current usage
 * AND any unknown-consumption trip/history has been explicitly acknowledged via operator budget update.
 */
export function recoverLegacyV12LocalReservations(
  db: TekonDatabase,
  runId: string,
): { recoveredCount: number } {
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    const legacyRows = db
      .prepare(
        `select id, kind, attempt_units, reassignment_units
         from run_budget_reservations
         where run_id = ? and local_exec_lease_id = 'legacy_v12_pre_migration'`,
      )
      .all(runId) as Array<{
      id: string;
      kind: string;
      attempt_units: number;
      reassignment_units: number;
    }>;
    if (legacyRows.length === 0) return { recoveredCount: 0 };
    for (const r of legacyRows) {
      const leaseId = `llease_legacy_${r.id}`;
      const attemptUnits = Number(r.attempt_units ?? 1);
      const reassignUnits = Number(r.reassignment_units ?? 0);
      db.prepare(
        `insert or ignore into local_invocation_leases (
           reservation_id, run_id, local_exec_lease_id, exit_status,
           kind, attempt_units, reassignment_units, provider_started, created_at, updated_at
         ) values (?, ?, ?, 'unverified_isolated', ?, ?, ?, 1, ?, ?)`,
      ).run(
        r.id,
        runId,
        leaseId,
        r.kind,
        attemptUnits,
        reassignUnits,
        now,
        now,
      );
      // Settle unknown-consumption ledger event & delete the legacy reservation so fanout slots are not permanently leaked! (MF-13)
      db.prepare(
        `insert or ignore into run_budget_events (
           idempotency_key, run_id, source, attempt_units, reassignment_units,
           tokens, cost_usd, cost_known, tokens_known,
           reservation_id, reservation_origin_version, created_at
         ) values (?, ?, 'local_node', ?, ?, 0, 0, 0, 0, ?, 12, ?)`,
      ).run(
        `legacy_v12_recover:${r.id}`,
        runId,
        attemptUnits,
        reassignUnits,
        r.id,
        now,
      );
      db.prepare(
        `delete from run_budget_reservations
         where id = ? and local_exec_lease_id = 'legacy_v12_pre_migration'`,
      ).run(r.id);
    }
    db.prepare(
      `update workflow_instances
       set status = 'paused',
           pause_reason = coalesce(pause_reason, 'worker_attention'),
           run_attention_message = coalesce(run_attention_message, 'LEGACY_V12_RESERVATION_UNRECOVERED: v12 迁移遗留本机预占已隔离并入账未知消耗，请人工核查后重试。'),
           budget_fact_version = coalesce(budget_fact_version, 0) + 1,
           updated_at = ?
       where id = ? and status not in ('cancelled', 'passed', 'failed')`,
    ).run(now, runId);
    return { recoveredCount: legacyRows.length };
  });
  return tx.immediate();
}

/**
 * Scans ALL Runs (regardless of status) in a Project DB for unconverted v12 legacy local
 * reservations (`legacy_v12_pre_migration`) and converts them into isolated v13 leases. (MF-13)
 */
export function recoverAllLegacyV12LocalReservations(
  db: TekonDatabase,
): { recoveredRuns: number; recoveredCount: number } {
  const runRows = db
    .prepare(
      `select distinct run_id from run_budget_reservations
       where local_exec_lease_id = 'legacy_v12_pre_migration'`,
    )
    .all() as Array<{ run_id: string }>;
  let recoveredRuns = 0;
  let recoveredCount = 0;
  for (const r of runRows) {
    const res = recoverLegacyV12LocalReservations(db, r.run_id);
    if (res.recoveredCount > 0) {
      recoveredRuns += 1;
      recoveredCount += res.recoveredCount;
    }
  }
  return { recoveredRuns, recoveredCount };
}

export function canResumeBudgetPausedRun(
  db: TekonDatabase,
  runId: string,
):
  | { ok: true }
  | { ok: false; dimension: RunBudgetDimension; limit: number; current: number; reason?: string } {
  // Block resume whenever pre-v13 legacy local reservations remain unconverted (even when budget limits are null! A4-MF-24)
  const legacyResRow = db
    .prepare(
      `select count(*) as cnt from run_budget_reservations
       where run_id = ? and local_exec_lease_id = 'legacy_v12_pre_migration'`,
    )
    .get(runId) as { cnt: number } | undefined;
  if (Number(legacyResRow?.cnt ?? 0) > 0) {
    return {
      ok: false,
      dimension: 'maxAttempts',
      limit: 0,
      current: Number(legacyResRow!.cnt),
      reason: 'LEGACY_V12_RESERVATION_UNRECOVERED',
    };
  }
  const snap = getRunBudgetSnapshot(db, runId);
  if (!snap || !snap.limits) return { ok: true };
  const { limits, usage, trip } = snap;
  // Unbounded call cap trip requires explicit ack; unknown-consumption recovery is governed strictly
  // by LIVE unresolved unknown events vs acknowledged rowid high-water marks (closes A4-MF-21!)
  const tripMeta = trip as
    | (RunBudgetTripRecord & {
        operatorAcknowledgedAt?: string;
        acknowledgedUnknownTokensCount?: number;
        acknowledgedUnknownCostCount?: number;
      })
    | null;
  if (
    tripMeta &&
    !tripMeta.operatorAcknowledgedAt &&
    tripMeta.reason === 'UNBOUNDED_CALL_FOR_HARD_BUDGET'
  ) {
    return {
      ok: false,
      dimension: tripMeta.dimension,
      limit: tripMeta.limit,
      current: tripMeta.current,
      reason: 'UNKNOWN_CONSUMPTION_REQUIRES_BUDGET_ACK',
    };
  }
  const unresolved = queryUnresolvedUnknownEvents(db, runId);
  const ackedUnknownTokensRowid = snap.acknowledgedUnknownTokensMaxRowid ?? 0;
  const ackedUnknownCostRowid = snap.acknowledgedUnknownCostMaxRowid ?? 0;
  const unackedTokensByRowid = unresolved.unresolvedUnknownTokens.some(
    (u) => u.rowid > ackedUnknownTokensRowid,
  );
  const unackedCostByRowid = unresolved.unresolvedUnknownCost.some(
    (u) => u.rowid > ackedUnknownCostRowid,
  );
  if (limits.maxTokens !== undefined && unackedTokensByRowid) {
    return {
      ok: false,
      dimension: 'maxTokens',
      limit: limits.maxTokens,
      current: usage.tokens,
      reason: 'UNKNOWN_CONSUMPTION_REQUIRES_BUDGET_ACK',
    };
  }
  if (limits.maxCostUsd !== undefined && unackedCostByRowid) {
    return {
      ok: false,
      dimension: 'maxCostUsd',
      limit: limits.maxCostUsd,
      current: usage.costUsd,
      reason: 'UNKNOWN_CONSUMPTION_REQUIRES_BUDGET_ACK',
    };
  }
  const effAttempts = usage.attempts + usage.reservedAttempts;
  const effReassign = usage.reassignments + usage.reservedReassignments;
  const effTokens = usage.tokens + usage.reservedTokens;
  const effCost = usage.costUsd + usage.reservedCostUsd;
  if (limits.maxAttempts !== undefined && effAttempts >= limits.maxAttempts) {
    return { ok: false, dimension: 'maxAttempts', limit: limits.maxAttempts, current: effAttempts };
  }
  if (limits.maxReassignments !== undefined && effReassign >= limits.maxReassignments) {
    return {
      ok: false,
      dimension: 'maxReassignments',
      limit: limits.maxReassignments,
      current: effReassign,
    };
  }
  if (limits.maxTokens !== undefined && effTokens >= limits.maxTokens) {
    return { ok: false, dimension: 'maxTokens', limit: limits.maxTokens, current: effTokens };
  }
  if (limits.maxCostUsd !== undefined && effCost >= limits.maxCostUsd) {
    return { ok: false, dimension: 'maxCostUsd', limit: limits.maxCostUsd, current: effCost };
  }
  if (limits.maxParallelFanout !== undefined && usage.activeFanout >= limits.maxParallelFanout) {
    return {
      ok: false,
      dimension: 'maxParallelFanout',
      limit: limits.maxParallelFanout,
      current: usage.activeFanout,
    };
  }
  return { ok: true };
}

export interface EnsureBudgetTripSessionEventResult {
  inserted: boolean;
  seq: number | null;
  budgetNotificationId: string | null;
  event: SessionEvent | null;
}

/**
 * Single atomic database-level entry point shared by BOTH Workbench (`emitWorkbenchBudgetTripStatus`)
 * and Hub (`deliverSingleBudgetNotification`) for persisting a `workflow/status` (`budget_exceeded`)
 * session event keyed by `run_budget_notifications.id` (R4-21):
 * - Runs inside a single SQLite `IMMEDIATE` transaction so concurrent Hub + Workbench calls serialize cleanly.
 * - Matches `run_budget_notifications` WITHOUT filtering `delivered_at is null`, so already-delivered
 *   notifications still match their persisted `session_event_seq` and NEVER append a duplicate event.
 * - Backfills `run_budget_notifications.session_event_seq` WITHOUT stamping `delivered_at`, keeping
 *   external Push/IM delivery strictly gated on confirmed delivery.
 */
export function ensureBudgetTripSessionEvent(
  db: TekonDatabase,
  input: {
    runId: string;
    sessionId: string | null;
    budgetNotificationId?: string | null;
    /** Explicit frozen trip notification (v13 callers pass this so we never guess latest notification!). */
    tripNotification?: FrozenTripNotification | null;
    nowIso?: string;
  },
): EnsureBudgetTripSessionEventResult {
  if (!input.sessionId) {
    return {
      inserted: false,
      seq: null,
      budgetNotificationId: input.tripNotification?.id ?? input.budgetNotificationId ?? null,
      event: null,
    };
  }
  const nowIso = input.nowIso ?? new Date().toISOString();
  const explicitNotifId = input.tripNotification?.id ?? input.budgetNotificationId ?? null;
  const tx = db.transaction((): EnsureBudgetTripSessionEventResult => {
    const hasNotifTable = Boolean(
      db
        .prepare("select 1 from sqlite_master where type = 'table' and name = 'run_budget_notifications'")
        .get(),
    );
    let notifRow: { id: string; session_event_seq: number | null } | undefined;
    if (hasNotifTable) {
      if (explicitNotifId) {
        notifRow = db
          .prepare('select id, session_event_seq from run_budget_notifications where id = ?')
          .get(explicitNotifId) as
          | { id: string; session_event_seq: number | null }
          | undefined;
      } else {
        // Legacy fallback only when caller didn't supply an explicit frozen notification ID
        notifRow = db
          .prepare(
            `select id, session_event_seq from run_budget_notifications
             where run_id = ?
             order by decision_version desc, created_at desc limit 1`,
          )
          .get(input.runId) as { id: string; session_event_seq: number | null } | undefined;
      }
    }

    const resolvedNotifId = notifRow?.id ?? explicitNotifId;
    if (notifRow && notifRow.session_event_seq !== null) {
      return {
        inserted: false,
        seq: Number(notifRow.session_event_seq),
        budgetNotificationId: resolvedNotifId,
        event: null,
      };
    }

    if (resolvedNotifId) {
      const existingEv = db
        .prepare(
          `select seq from session_events
           where session_id = ? and type = 'workflow/status'
             and json_extract(payload, '$.budgetNotificationId') = ?
           order by seq asc limit 1`,
        )
        .get(input.sessionId, resolvedNotifId) as { seq: number } | undefined;
      if (existingEv) {
        const matchedSeq = Number(existingEv.seq);
        if (notifRow) {
          db.prepare(
            `update run_budget_notifications
             set session_event_seq = coalesce(session_event_seq, ?), updated_at = ?
             where id = ?`,
          ).run(matchedSeq, nowIso, notifRow.id);
        }
        return {
          inserted: false,
          seq: matchedSeq,
          budgetNotificationId: resolvedNotifId,
          event: null,
        };
      }
    }

    const maxRow = db
      .prepare('select coalesce(max(seq), 0) as max_seq from session_events where session_id = ?')
      .get(input.sessionId) as { max_seq: number };
    const event = sessionEventSchema.parse({
      sessionId: input.sessionId,
      seq: maxRow.max_seq + 1,
      type: 'workflow/status',
      version: SESSION_EVENT_SCHEMA_VERSION,
      timestamp: nowIso,
      payload: {
        runId: input.runId,
        status: 'paused',
        pauseReason: 'budget_exceeded',
        ...(resolvedNotifId ? { budgetNotificationId: resolvedNotifId } : {}),
      },
      visibility: 'ui-only',
      modelVisible: false,
      sourceEventSeqs: [],
      correlationId: null,
    });
    db.prepare(
      `insert into session_events (
         session_id, seq, type, version, timestamp, payload,
         visibility, model_visible, source_event_seqs, correlation_id
       ) values (
         @sessionId, @seq, @type, @version, @timestamp, @payload,
         @visibility, @modelVisible, @sourceEventSeqs, @correlationId
       )`,
    ).run({
      sessionId: event.sessionId,
      seq: event.seq,
      type: event.type,
      version: event.version,
      timestamp: event.timestamp,
      payload: JSON.stringify(event.payload),
      visibility: event.visibility,
      modelVisible: event.modelVisible ? 1 : 0,
      sourceEventSeqs: JSON.stringify(event.sourceEventSeqs),
      correlationId: event.correlationId,
    });
    if (notifRow) {
      db.prepare(
        `update run_budget_notifications
         set session_event_seq = coalesce(session_event_seq, ?), updated_at = ?
         where id = ?`,
      ).run(event.seq, nowIso, notifRow.id);
    }
    return {
      inserted: true,
      seq: event.seq,
      budgetNotificationId: resolvedNotifId,
      event,
    };
  });
  return tx.immediate();
}
