import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { appendAuditEventTxn } from '../audit/logger.js';
import type { TekonDatabase } from '../db/connection.js';
import { lookupModelPrice } from '../runtime/model-pricing.js';
import {
  SESSION_EVENT_SCHEMA_VERSION,
  sessionEventSchema,
  type SessionEvent,
} from '../types/session-contract.js';

function estimateCostUsdFromPricing(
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
}

export type RunBudgetEventSource =
  | 'local_invocation'
  | 'failover'
  | 'planning'
  | 'followup'
  | 'worker_job'
  | 'worker_reassign';

export type RunBudgetReservationKind =
  | 'local_invocation'
  | 'failover'
  | 'planning'
  | 'followup'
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
         coalesce(sum(reassignment_units), 0) as reassignments,
         coalesce(sum(case when tokens_known = 0 then 1 else 0 end), 0) as unknown_tokens_count,
         coalesce(sum(case when cost_known = 0 then 1 else 0 end), 0) as unknown_cost_count
       from run_budget_events
       where run_id = ?`,
    )
    .get(runId) as {
    tokens: number;
    cost_usd: number;
    attempts: number;
    reassignments: number;
    unknown_tokens_count: number;
    unknown_cost_count: number;
  };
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
    unknownTokensCount: Number(ev?.unknown_tokens_count ?? 0),
    unknownCostCount: Number(ev?.unknown_cost_count ?? 0),
  };
}

export function getRunBudgetSnapshot(
  db: TekonDatabase,
  runId: string,
): RunBudgetSnapshot | null {
  const row = db
    .prepare(
      'select budget_json, budget_trip_json from workflow_instances where id = ?',
    )
    .get(runId) as
    | { budget_json: string | null; budget_trip_json: string | null }
    | undefined;
  if (!row) return null;
  return {
    limits: parseRunBudgetLimits(row.budget_json),
    usage: readRunBudgetUsage(db, runId),
    trip: parseRunBudgetTrip(row.budget_trip_json),
  };
}

function isTrustedZeroCostMock(
  driver: string | null | undefined,
  model: string | null | undefined,
): boolean {
  return driver === 'mock' && model === 'mock-default';
}

export function setRunBudgetLimits(
  db: TekonDatabase,
  runId: string,
  limits: RunBudgetLimits | null,
  options?: {
    expectedDecisionVersion?: number;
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
        'select id, status, pause_reason, budget_json, budget_trip_json, decision_version from workflow_instances where id = ?',
      )
      .get(runId) as
      | {
          id: string;
          status: string;
          pause_reason: string | null;
          budget_json: string | null;
          budget_trip_json: string | null;
          decision_version: number;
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
    if (options?.bumpDecisionVersion) {
      const upd = db
        .prepare(
          `update workflow_instances
           set budget_json = ?, decision_version = decision_version + 1, updated_at = ?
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
         set budget_json = ?, updated_at = ?
         where id = ?`,
      ).run(normalized ? JSON.stringify(normalized) : null, nowIso, runId);
    }

    // If an approver explicitly updates/adjusts budget after an unknown-consumption trip,
    // record operator acknowledgment in budget_trip_json (unless new limits are immediately violated).
    if (normalized) {
      const usage = readRunBudgetUsage(db, runId);
      const effAttempts = usage.attempts + usage.reservedAttempts;
      const effReassign = usage.reassignments + usage.reservedReassignments;
      const effTokens = usage.tokens + usage.reservedTokens;
      const effCost = usage.costUsd + usage.reservedCostUsd;
      // Check for active unbounded in-flight calls (started before metered budget existed) or unacknowledged unknown history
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
      // Cross-dimension isolation:
      // - An unknown trip acknowledges `unknownTokensCount` ONLY if `maxTokens` was ALREADY active before this update!
      // - An unknown trip acknowledges `unknownCostCount` ONLY if `maxCostUsd` was ALREADY configured before this update!
      // Enabling EITHER dimension for the first time after a trip on the OTHER dimension NEVER masks unknown history!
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
      const hasUnackedUnknownTokens = usage.unknownTokensCount > prevAckTokens && !wasUnknownTokensTrip;
      const hasUnackedUnknownCost = usage.unknownCostCount > prevAckCost && !wasUnknownCostTrip;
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
        // Preserve already-acknowledged counters across new trips so prior explicit acknowledgments are not lost,
        // while NEVER prematurely acknowledging the newly violated dimension!
        const tripToSave: Record<string, unknown> = {
          ...violatedTrip,
          ...(prevAckTokens > 0 ? { acknowledgedUnknownTokensCount: prevAckTokens } : {}),
          ...(prevAckCost > 0 ? { acknowledgedUnknownCostCount: prevAckCost } : {}),
        };
        const transitioned = persistBudgetTripInTx(
          db,
          runId,
          tripToSave as unknown as RunBudgetTripRecord,
          nowIso,
          {
            skipVersionBump: Boolean(options?.bumpDecisionVersion),
          },
        );
        if (!transitioned) {
          // Run was already paused for `budget_exceeded`: keep latest violated trip metadata
          // without bumping decision_version or emitting a duplicate budget_trip notification!
          db.prepare('update workflow_instances set budget_trip_json = ?, updated_at = ? where id = ?').run(
            JSON.stringify(tripToSave),
            nowIso,
            runId,
          );
        }
      } else if (prevTrip) {
        const nextAckTokens = wasUnknownTokensTrip ? usage.unknownTokensCount : prevAckTokens;
        const nextAckCost = wasUnknownCostTrip ? usage.unknownCostCount : prevAckCost;
        db.prepare('update workflow_instances set budget_trip_json = ? where id = ?').run(
          JSON.stringify({
            ...prevTrip,
            operatorAcknowledgedAt: nowIso,
            ...(nextAckTokens > 0 ? { acknowledgedUnknownTokensCount: nextAckTokens } : {}),
            ...(nextAckCost > 0 ? { acknowledgedUnknownCostCount: nextAckCost } : {}),
          }),
          runId,
        );
      }
    } else {
      // Budget explicitly cleared to null: clear stale trip metadata if paused for budget
      db.prepare('update workflow_instances set budget_trip_json = null where id = ?').run(runId);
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
}

export type ReserveRunBudgetResult =
  | { allowed: true; reservationId: string | null; usage: RunBudgetUsage }
  | { allowed: false; trip: RunBudgetTripRecord; usage: RunBudgetUsage; newlyTripped: boolean };

export function persistBudgetTripInTx(
  db: TekonDatabase,
  runId: string,
  trip: RunBudgetTripRecord,
  nowIso: string,
  options?: { skipVersionBump?: boolean },
): boolean {
  const upd = db
    .prepare(
      `update workflow_instances
       set status = 'paused',
           pause_reason = 'budget_exceeded',
           budget_trip_json = ?,
           ${options?.skipVersionBump ? '' : 'decision_version = decision_version + 1,'}
           paused_at = coalesce(paused_at, ?),
           updated_at = ?
       where id = ?
         and status not in ('passed', 'failed', 'cancelled')
         and not (status = 'paused' and coalesce(pause_reason, '') = 'budget_exceeded')`,
    )
    .run(JSON.stringify(trip), nowIso, nowIso, runId);

  if (upd.changes !== 1) {
    return false;
  }

  // Persist a durable project-DB notification fact inside the SAME IMMEDIATE transaction as the
  // budget trip (keyed by runId + decision_version) so crashes before Hub confirms NEVER lose notifications!
  const hasNotifTable = db
    .prepare("select 1 from sqlite_master where type = 'table' and name = 'run_budget_notifications'")
    .get();
  if (hasNotifTable) {
    const verRow = db
      .prepare('select decision_version from workflow_instances where id = ?')
      .get(runId) as { decision_version: number } | undefined;
    const decVer = Number(verRow?.decision_version ?? 0);
    const notifId = `budget_trip:${runId}:v${decVer}`;
    db.prepare(
      `insert or ignore into run_budget_notifications (
         id, run_id, decision_version, trip_json, created_at, updated_at
       ) values (?, ?, ?, ?, ?, ?)`,
    ).run(notifId, runId, decVer, JSON.stringify(trip), nowIso, nowIso);
  }

  // Record standard hash-chained audit_events row via appendAuditEventTxn ONLY when state actually transitioned!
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
  return true;
}

export interface PendingBudgetNotificationRecord {
  id: string;
  runId: string;
  decisionVersion: number;
  trip: RunBudgetTripRecord;
  sessionEventSeq: number | null;
}

/**
 * Atomically claims and delivers pending project-DB budget trip notifications with
 * single-owner CAS (`claimed_by` / `claimed_until`), preventing concurrent duplicate deliveries
 * AND surviving crashes between project DB commit and Hub outbox acknowledgement!
 */
export async function deliverPendingBudgetNotifications(
  db: TekonDatabase,
  options: {
    runId?: string;
    claimOwner?: string;
    leaseMs?: number;
    limit?: number;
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

  // Claim ONE notification at a time so a slow delivery of item A can NEVER let item B's
  // pre-claimed lease silently expire while waiting in a local batch array (R4-21)!
  const attemptedIds = new Set<string>();
  let claimed = 0;
  let delivered = 0;
  let failed = 0;

  const claimOneTx = db.transaction((): PendingBudgetNotificationRecord | null => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const claimedUntil = new Date(nowMs + leaseMs).toISOString();
    const whereRun = options.runId ? 'and run_id = ?' : '';
    const params = options.runId ? [nowIso, options.runId, limit + attemptedIds.size] : [nowIso, limit + attemptedIds.size];
    const rows = db
      .prepare(
        `select id, run_id, decision_version, trip_json, session_event_seq
         from run_budget_notifications
         where delivered_at is null
           and (claimed_until is null or claimed_until <= ?)
           ${whereRun}
         order by created_at asc
         limit ?`,
      )
      .all(...params) as Array<{
      id: string;
      run_id: string;
      decision_version: number;
      trip_json: string;
      session_event_seq: number | null;
    }>;
    for (const r of rows) {
      if (attemptedIds.has(r.id)) continue;
      const upd = db
        .prepare(
          `update run_budget_notifications
           set claimed_by = ?, claimed_until = ?, updated_at = ?
           where id = ? and delivered_at is null
             and (claimed_until is null or claimed_until <= ?)`,
        )
        .run(claimOwner, claimedUntil, nowIso, r.id, nowIso);
      if (upd.changes !== 1) continue;
      let parsedTrip: RunBudgetTripRecord;
      try {
        parsedTrip = JSON.parse(r.trip_json) as RunBudgetTripRecord;
      } catch {
        parsedTrip = {
          dimension: 'maxAttempts',
          reason: 'RUN_BUDGET_TRIPPED',
          limit: 0,
          current: 0,
          projected: 0,
          trippedAt: nowIso,
        };
      }
      return {
        id: r.id,
        runId: r.run_id,
        decisionVersion: Number(r.decision_version),
        trip: parsedTrip,
        sessionEventSeq: r.session_event_seq !== null ? Number(r.session_event_seq) : null,
      };
    }
    return null;
  });

  for (let i = 0; i < limit; i += 1) {
    const item = claimOneTx.immediate();
    if (!item) break;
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
      // Re-verify active ownership immediately before invoking external delivery side-effects!
      const ownerRow = db
        .prepare(
          `select claimed_by, delivered_at from run_budget_notifications where id = ?`,
        )
        .get(item.id) as { claimed_by: string | null; delivered_at: string | null } | undefined;
      if (!ownerRow || ownerRow.claimed_by !== claimOwner || ownerRow.delivered_at !== null) {
        leaseLost = true;
        failed += 1;
        continue;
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
        // Lease expired and another worker took over (or already delivered) -> NEVER falsely report delivered!
        failed += 1;
      }
    } catch {
      failed += 1;
      // Release claim immediately so next retry pass can re-claim and deliver cleanly!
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
  }

  const tx = db.transaction((): ReserveRunBudgetResult => {
    const row = db
      .prepare(
        'select status, pause_reason, budget_json, budget_trip_json from workflow_instances where id = ?',
      )
      .get(input.runId) as
      | {
          status: string;
          pause_reason: string | null;
          budget_json: string | null;
          budget_trip_json: string | null;
        }
      | undefined;
    if (!row) {
      throw new Error(`RUN_NOT_FOUND: 找不到运行 '${input.runId}'，拒绝预算准入。`);
    }
    const limits = parseRunBudgetLimitsStrict(row.budget_json);
    const usage = readRunBudgetUsage(db, input.runId);
    // Reject immediately if Run is ALREADY tripped/paused for budget_exceeded (never allow unresumed re-admission!)
    if (row.pause_reason === 'budget_exceeded' || row.budget_trip_json) {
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

    // Atomically forbid reusing ANY reservationId that is already active, durably settled, or durably released,
    // AND forbid re-admitting an already-active or already-settled `worker_job` invocation triplet under a new reservationId!
    const assertReservationIdFreshInTx = (resId: string): void => {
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
           where json_extract(identity_json, '$.reservationId') = ? limit 1`,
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

    if (!limits) {
      // ALWAYS record active in-flight reservation even when limits === null so dynamically
      // adding limits mid-run sees ALL active in-flight invocations & their pricing identity!
      if (attemptUnits > 0 || reassignmentUnits > 0 || fanoutSlots > 0) {
        const reservationId = input.reservationId?.trim() || `bres_${randomUUID().slice(0, 12)}`;
        assertReservationIdFreshInTx(reservationId);
        db.prepare(
          `insert into run_budget_reservations (
             id, run_id, kind, worker_job_id, worker_attempt, invocation_id,
             attempt_units, reassignment_units, fanout_slots,
             reserved_tokens, reserved_cost_usd, driver, model, created_at
           ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
        ).run(
          reservationId,
          input.runId,
          input.kind,
          input.workerJobId ?? null,
          input.workerAttempt ?? null,
          input.invocationId ?? null,
          attemptUnits,
          reassignmentUnits,
          fanoutSlots,
          input.driver?.trim() || null,
          input.model?.trim() || null,
          nowIso,
        );
        return { allowed: true, reservationId, usage: readRunBudgetUsage(db, input.runId) };
      }
      return { allowed: true, reservationId: null, usage };
    }

    const candidateReservationId = input.reservationId?.trim() || `bres_${randomUUID().slice(0, 12)}`;
    assertReservationIdFreshInTx(candidateReservationId);

    const isPureReassignment =
      input.kind === 'worker_reassign' ||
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
      const newlyTripped = persistBudgetTripInTx(db, input.runId, trip, nowIso);
      return { allowed: false, trip, usage, newlyTripped };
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
         attempt_units, reassignment_units, fanout_slots,
         reserved_tokens, reserved_cost_usd, driver, model, created_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      reservationId,
      input.runId,
      input.kind,
      input.workerJobId ?? null,
      input.workerAttempt ?? null,
      input.invocationId ?? null,
      attemptUnits,
      reassignmentUnits,
      fanoutSlots,
      reservedTokens,
      reservedCostUsd,
      input.driver?.trim() || null,
      input.model?.trim() || null,
      nowIso,
    );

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
      .prepare('select kind from run_budget_reservations where id = ?')
      .get(reservationId) as { kind: string } | undefined;
    if (row && (row.kind === 'worker_job' || row.kind === 'worker_reassign')) {
      throw new Error(
        `BUDGET_RESERVATION_MISMATCH: Worker 预留 '${reservationId}' (${row.kind}) 必须通过带身份证明的 releaseWorkerBudgetReservationChecked 释放，禁止无证明直接删除。`,
      );
    }
    const res = db
      .prepare('delete from run_budget_reservations where id = ?')
      .run(reservationId);
    return res.changes > 0;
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
        // Match BOTH the exact settlement key for THIS reservation kind / invocationId
        // AND any settled event referencing THIS exact `reservationId` GLOBALLY across the entire project DB
        // (matching `reservationId`'s global uniqueness scope so cross-run contradictory release proofs are forbidden!),
        // while keeping distinct `reservationId`s (e.g. `wres:j:a2:reassign` vs `wres:j:a2:inv1`) independent!
        const exactSettleKey =
          invocationId === 'reassign'
            ? `worker_reassign:${workerJobId}:${workerAttempt}`
            : `worker_job:${workerJobId}:${workerAttempt}:${invocationId}`;
        const conflictEv = db
          .prepare(
            `select 1 from run_budget_events
             where idempotency_key = ? or json_extract(identity_json, '$.reservationId') = ?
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
             idempotency_key, run_id, reservation_id, worker_job_id, worker_attempt, invocation_id, released_at
           ) values (?, ?, ?, ?, ?, ?, ?)`,
        ).run(idempotencyKey, runId, reservationId, workerJobId, workerAttempt, invocationId, nowIso);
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
         idempotency_key, run_id, reservation_id, worker_job_id, worker_attempt, invocation_id, released_at
       ) values (?, ?, ?, ?, ?, ?, ?)`,
    ).run(idempotencyKey, runId, reservationId, workerJobId, workerAttempt, invocationId, nowIso);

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
        `select run_id, source, attempt_units, reassignment_units, tokens, cost_usd, cost_known, tokens_known, identity_json
         from run_budget_events where idempotency_key = ?`,
      )
      .get(input.idempotencyKey) as
      | {
          run_id: string;
          source: string;
          attempt_units: number;
          reassignment_units: number;
          tokens: number;
          cost_usd: number;
          cost_known: number;
          tokens_known: number;
          identity_json: string | null;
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

    // Strictly require non-negative finite integers for token usage (never clamp negative or floor floats!)
    const cachedOk =
      input.usage?.cachedTokens == null ||
      (typeof input.usage.cachedTokens === 'number' &&
        Number.isInteger(input.usage.cachedTokens) &&
        input.usage.cachedTokens >= 0);
    const cacheWriteOk =
      input.usage?.cacheWriteTokens == null ||
      (typeof input.usage.cacheWriteTokens === 'number' &&
        Number.isInteger(input.usage.cacheWriteTokens) &&
        input.usage.cacheWriteTokens >= 0);
    const hasTokenNumbers =
      input.usage != null &&
      typeof input.usage.inputTokens === 'number' &&
      Number.isInteger(input.usage.inputTokens) &&
      input.usage.inputTokens >= 0 &&
      typeof input.usage.outputTokens === 'number' &&
      Number.isInteger(input.usage.outputTokens) &&
      input.usage.outputTokens >= 0 &&
      cachedOk &&
      cacheWriteOk;

    // Match general-output.ts totalInputTokens semantics (R4-18):
    // Claude reports base input + cached read + cache write separately; other providers include cached in inputTokens!
    const totalInputTokens = hasTokenNumbers
      ? effectiveDriver === 'claude-code'
        ? input.usage!.inputTokens! +
          (input.usage!.cachedTokens ?? 0) +
          (input.usage!.cacheWriteTokens ?? 0)
        : input.usage!.inputTokens!
      : 0;
    const tokens = hasTokenNumbers ? totalInputTokens + input.usage!.outputTokens! : 0;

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
           tokens, cost_usd, cost_known, tokens_known, identity_json, created_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        nowIso,
      );

    // Duplicate idempotencyKey: return IMMEDIATELY with ZERO side effects (never false-trip budget on replay!)
    if (inserted.changes === 0) {
      return {
        recorded: false,
        tripped: false,
        trip: null,
        usage: readRunBudgetUsage(db, input.runId),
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

    const usage = readRunBudgetUsage(db, input.runId);
    if (!limits) {
      return { recorded: inserted.changes > 0, tripped: false, trip: null, usage };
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
    if (trip) {
      actuallyTripped = persistBudgetTripInTx(db, input.runId, trip, nowIso);
    }

    return {
      recorded: inserted.changes > 0,
      tripped: actuallyTripped,
      trip: actuallyTripped ? trip : null,
      usage,
      runFound: true,
    };
  });

  return tx.immediate();
}

/**
 * Verifies whether a budget-paused run can resume under its current limits.
 * Returns `{ ok: true }` only when all configured limits are strictly above current usage
 * AND any unknown-consumption trip/history has been explicitly acknowledged via operator budget update.
 */
export function canResumeBudgetPausedRun(
  db: TekonDatabase,
  runId: string,
):
  | { ok: true }
  | { ok: false; dimension: RunBudgetDimension; limit: number; current: number; reason?: string } {
  const snap = getRunBudgetSnapshot(db, runId);
  if (!snap || !snap.limits) return { ok: true };
  const { limits, usage, trip } = snap;
  // Unknown-usage / unknown-pricing / interrupted remote trips AND unacknowledged historical unknown cost
  // MUST NOT resume without explicit operator budget adjustment!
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
    (tripMeta.reason === 'USAGE_UNKNOWN' ||
      tripMeta.reason === 'PRICING_OR_USAGE_UNKNOWN' ||
      tripMeta.reason === 'REMOTE_USAGE_UNKNOWN_AFTER_INTERRUPT' ||
      tripMeta.reason === 'UNBOUNDED_CALL_FOR_HARD_BUDGET')
  ) {
    return {
      ok: false,
      dimension: tripMeta.dimension,
      limit: tripMeta.limit,
      current: tripMeta.current,
      reason: 'UNKNOWN_CONSUMPTION_REQUIRES_BUDGET_ACK',
    };
  }
  const ackedUnknownTokens = tripMeta?.acknowledgedUnknownTokensCount ?? 0;
  const ackedUnknownCost = tripMeta?.acknowledgedUnknownCostCount ?? 0;
  if (limits.maxTokens !== undefined && usage.unknownTokensCount > ackedUnknownTokens) {
    return {
      ok: false,
      dimension: 'maxTokens',
      limit: limits.maxTokens,
      current: usage.tokens,
      reason: 'UNKNOWN_CONSUMPTION_REQUIRES_BUDGET_ACK',
    };
  }
  if (limits.maxCostUsd !== undefined && usage.unknownCostCount > ackedUnknownCost) {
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
    nowIso?: string;
  },
): EnsureBudgetTripSessionEventResult {
  if (!input.sessionId) {
    return {
      inserted: false,
      seq: null,
      budgetNotificationId: input.budgetNotificationId ?? null,
      event: null,
    };
  }
  const nowIso = input.nowIso ?? new Date().toISOString();
  const tx = db.transaction((): EnsureBudgetTripSessionEventResult => {
    const hasNotifTable = Boolean(
      db
        .prepare("select 1 from sqlite_master where type = 'table' and name = 'run_budget_notifications'")
        .get(),
    );
    let notifRow: { id: string; session_event_seq: number | null } | undefined;
    if (hasNotifTable) {
      if (input.budgetNotificationId) {
        notifRow = db
          .prepare('select id, session_event_seq from run_budget_notifications where id = ?')
          .get(input.budgetNotificationId) as
          | { id: string; session_event_seq: number | null }
          | undefined;
      } else {
        // Match the latest notification for this run REGARDLESS of `delivered_at` so a post-delivery
        // Workbench callback recognizes the already-persisted event and NEVER emits a duplicate!
        notifRow = db
          .prepare(
            `select id, session_event_seq from run_budget_notifications
             where run_id = ?
             order by decision_version desc, created_at desc limit 1`,
          )
          .get(input.runId) as { id: string; session_event_seq: number | null } | undefined;
      }
    }

    const resolvedNotifId = notifRow?.id ?? input.budgetNotificationId ?? null;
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
