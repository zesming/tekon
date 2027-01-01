import { createHash, timingSafeEqual } from 'node:crypto';

import type { TekonDatabase } from '../db/connection.js';
import { parseJsonObjectStrict } from '../db/json-strict.js';
import { appendHubAuditEvent } from '../hub/hub-db.js';
import {
  buildCanonicalExecAttemptKeys,
  isCanonicalReassignReservationId,
  isCrossTargetCollisionRow,
  quarantineForeignOrCrossTargetRowsInTx,
  type RawOutboxRowForCollision,
} from '../hub/outbox-collision.js';
import { canAccessProject, hasScope, type HubPrincipal } from '../hub/principal-store.js';
import { TekonDomainError } from '../workflow/errors.js';
import {
  computeCanonicalUsageTokens,
  estimateCostUsdFromPricing,
  isLocalBudgetEventSource,
  isValidAdjustmentDimension,
  isWorkerBudgetEventSource,
  readAttemptAdjustmentEvents,
  resolveEventTripNotificationResultInTx,
  settleRunBudgetEvent,
  validateProjectBudgetNotificationRow,
  type RawProjectBudgetNotificationRow,
  type RunBudgetEventRowLite,
  type TripNotificationResult,
} from '../workflow/run-budget.js';
import { getHubWorker } from './worker-registry.js';
import { isCrossTrustBoundaryWorker } from './worker-router.js';

export interface BudgetJobIdentity {
  id: string;
  projectId: string;
  runId: string;
  nodeId: string;
  jobKind: 'node_exec' | 'handoff_claim';
  managedBy: 'manual' | 'engine';
  attempt: number;
  driver: string | null;
  model: string | null;
  workspaceDbId: string | null;
  ownerWorkspaceDbId: string | null;
  legacyMigrated: boolean;
  payloadCorrupt: boolean;
  standaloneManualFlag: boolean;
  status: string;
  targetWorkerId: string | null;
  requiresWrite: boolean;
  crossBoundaryApproved: boolean;
  approvedWorkerId: string | null;
  approvedTrustZone: string | null;
  approvedAttempt: number | null;
  cancelSource: string | null;
  writebackCommitState: string | null;
  writebackAttemptGeneration: number | null;
  anchorCommitted: boolean;
  queueTtlRemainingMs: number | null;
}

export interface WorkerJobAttemptRow {
  job_id: string;
  attempt: number;
  worker_id: string | null;
  lease_id: string | null;
  reservation_id: string;
  requires_approval: number;
  execution_token_hash: string | null;
  legacy_pre_upgrade_lease_id: string | null;
  started_proof_at: string | null;
  queued_at: string;
  initial_queue_ttl_ms: number;
  frozen_in_epoch: number | null;
  unfrozen_after_epoch: number;
  reservation_state: number | null;
  dispatch_admitted: number | null;
  ever_dispatch_admitted: number | null;
  executed: number | null;
  legacy_migrated: number;
  legacy_ack_at: string | null;
  stop_requested_generation: number | null;
  stop_requested_at: string | null;
  stop_acked_generation: number | null;
  stop_acked_at: string | null;
  stop_exit_verified: number;
  operator_exit_acked_at: string | null;
  stop_acked_tokens_json: string | null;
  stop_acked_cost_json: string | null;
  stop_acked_tokens_state: string | null;
  stop_acked_cost_state: string | null;
  stop_acked_pricing_json: string | null;
  diagnostic_code?: string | null;
  claimed_queue_remaining_ms?: number | null;
  partial_unfreeze_at?: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Safe relation-column projection of a `hub_worker_jobs` row that NEVER crashes on corrupt `payload_json`.
 */
export function toBudgetJobIdentity(rawRow: Record<string, unknown>): BudgetJobIdentity {
  const parsed = parseJsonObjectStrict(rawRow.payload_json);
  const payloadObj = parsed.ok ? parsed.value : null;
  const payloadDriver =
    payloadObj && typeof payloadObj.driver === 'string' && payloadObj.driver.trim()
      ? payloadObj.driver.trim()
      : null;
  const colDriver =
    typeof rawRow.driver === 'string' && rawRow.driver.trim() ? rawRow.driver.trim() : null;
  const payloadModel =
    payloadObj && typeof payloadObj.model === 'string' && payloadObj.model.trim()
      ? payloadObj.model.trim()
      : null;

  return {
    id: String(rawRow.id),
    projectId: String(rawRow.project_id),
    runId: String(rawRow.run_id),
    nodeId: String(rawRow.node_id),
    jobKind: String(rawRow.job_kind) === 'handoff_claim' ? 'handoff_claim' : 'node_exec',
    managedBy: String(rawRow.managed_by ?? 'manual') === 'engine' ? 'engine' : 'manual',
    attempt: Number(rawRow.attempt ?? 1),
    driver: colDriver ?? payloadDriver,
    model: payloadModel,
    workspaceDbId:
      typeof rawRow.workspace_db_id === 'string' && rawRow.workspace_db_id.trim()
        ? rawRow.workspace_db_id.trim()
        : null,
    ownerWorkspaceDbId:
      typeof rawRow.owner_workspace_db_id === 'string' && rawRow.owner_workspace_db_id.trim()
        ? rawRow.owner_workspace_db_id.trim()
        : null,
    legacyMigrated: Number(rawRow.legacy_migrated ?? 0) === 1,
    payloadCorrupt: !parsed.ok,
    standaloneManualFlag: Boolean(payloadObj && payloadObj.standaloneManual === true),
    status: String(rawRow.status ?? 'queued'),
    targetWorkerId:
      typeof rawRow.target_worker_id === 'string' && rawRow.target_worker_id.trim()
        ? rawRow.target_worker_id.trim()
        : null,
    requiresWrite: Number(rawRow.requires_write ?? 0) === 1,
    crossBoundaryApproved: Number(rawRow.cross_boundary_approved ?? 0) === 1,
    approvedWorkerId:
      typeof rawRow.approved_worker_id === 'string' && rawRow.approved_worker_id.trim()
        ? rawRow.approved_worker_id.trim()
        : null,
    approvedTrustZone:
      typeof rawRow.approved_trust_zone === 'string' && rawRow.approved_trust_zone.trim()
        ? rawRow.approved_trust_zone.trim()
        : null,
    approvedAttempt:
      rawRow.approved_attempt !== null && rawRow.approved_attempt !== undefined
        ? Number(rawRow.approved_attempt)
        : null,
    cancelSource:
      typeof rawRow.cancel_source === 'string' && rawRow.cancel_source.trim()
        ? rawRow.cancel_source.trim()
        : null,
    writebackCommitState:
      typeof rawRow.writeback_commit_state === 'string' && rawRow.writeback_commit_state.trim()
        ? rawRow.writeback_commit_state.trim()
        : null,
    writebackAttemptGeneration:
      rawRow.writeback_attempt_generation !== null &&
      rawRow.writeback_attempt_generation !== undefined
        ? Number(rawRow.writeback_attempt_generation)
        : null,
    anchorCommitted: Number(rawRow.anchor_committed ?? 1) === 1,
    queueTtlRemainingMs:
      rawRow.queue_ttl_remaining_ms !== null &&
      rawRow.queue_ttl_remaining_ms !== undefined &&
      Number(rawRow.queue_ttl_remaining_ms) >= 0
        ? Number(rawRow.queue_ttl_remaining_ms)
        : null,
  };
}

export function readWorkerJobLifecycleProjection(
  hubDb: TekonDatabase,
  jobId: string,
): BudgetJobIdentity | null {
  const row = hubDb
    .prepare('select * from hub_worker_jobs where id = ?')
    .get(jobId) as Record<string, unknown> | undefined;
  return row ? toBudgetJobIdentity(row) : null;
}

/**
 * Dual-workspace ownership check:
 * - For v6 jobs (`legacyMigrated === false`), BOTH `ownerWorkspaceDbId` and `workspaceDbId` MUST equal `selfWsId`.
 * - For v5 migrated jobs (`legacyMigrated === true`), `ownerWorkspaceDbId === selfWsId` suffices.
 */
export function isJobBoundToWorkspace(
  job: Pick<BudgetJobIdentity, 'ownerWorkspaceDbId' | 'workspaceDbId' | 'legacyMigrated'>,
  selfWsId: string,
): boolean {
  if (!selfWsId) return false;
  if (job.ownerWorkspaceDbId !== selfWsId) return false;
  if (!job.legacyMigrated && job.workspaceDbId !== selfWsId) return false;
  return true;
}

/**
 * Single authoritative predicate for standalone manual jobs across ALL Hub & Project entrypoints.
 * Relational ownership evidence & corrupt payload ALWAYS override payload flags.
 */
export function isEffectiveStandaloneManualJob(
  rawRow: Record<string, unknown>,
  hasLocalEvidenceInProject: boolean,
): boolean {
  const job = toBudgetJobIdentity(rawRow);
  return (
    job.managedBy === 'manual' &&
    job.jobKind === 'node_exec' &&
    job.ownerWorkspaceDbId === null &&
    job.workspaceDbId === null &&
    !hasLocalEvidenceInProject &&
    !job.payloadCorrupt &&
    job.standaloneManualFlag === true
  );
}

export function isBudgetStopCancellation(
  job: Pick<BudgetJobIdentity, 'status' | 'cancelSource'>,
  att: Pick<WorkerJobAttemptRow, 'stop_requested_generation'> | null | undefined,
): boolean {
  return (
    job.status === 'cancelled' &&
    job.cancelSource === 'budget' &&
    att != null &&
    att.stop_requested_generation !== null
  );
}

export function isOperatorCancellation(
  job: Pick<BudgetJobIdentity, 'status' | 'cancelSource'>,
): boolean {
  return job.status === 'cancelled' && job.cancelSource === 'operator';
}

export function computeWorkerAttemptApprovalRequired(
  hubDb: TekonDatabase,
  job: Pick<BudgetJobIdentity, 'targetWorkerId' | 'requiresWrite'>,
  hubTrustZone = 'local-trusted',
): boolean {
  if (!job.targetWorkerId) return false;
  const worker = getHubWorker(hubDb, job.targetWorkerId);
  if (!worker) return true;
  return isCrossTrustBoundaryWorker(worker, {
    requiresWrite: job.requiresWrite,
    hubTrustZone,
  });
}

export function readWorkerJobAttempt(
  hubDb: TekonDatabase,
  jobId: string,
  attempt: number,
): WorkerJobAttemptRow | null {
  const row = hubDb
    .prepare('select * from hub_worker_job_attempts where job_id = ? and attempt = ?')
    .get(jobId, attempt) as WorkerJobAttemptRow | undefined;
  return row ?? null;
}

export function upsertWorkerJobAttemptOnEnqueueInTx(
  hubDb: TekonDatabase,
  input: {
    jobId: string;
    attempt: number;
    requiresApproval: boolean;
    queueTtlMs: number;
    nowIso: string;
    frozenInEpoch?: number | null;
  },
): void {
  const keys = buildCanonicalExecAttemptKeys(input.jobId, input.attempt);
  hubDb
    .prepare(
      `insert or ignore into hub_worker_job_attempts (
         job_id, attempt, worker_id, lease_id, reservation_id,
         requires_approval, queued_at, initial_queue_ttl_ms,
         frozen_in_epoch,
         reservation_state, dispatch_admitted, ever_dispatch_admitted, executed,
         legacy_migrated, created_at, updated_at
       ) values (?, ?, null, null, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?)`,
    )
    .run(
      input.jobId,
      input.attempt,
      keys.execResId,
      input.requiresApproval ? 1 : 0,
      input.nowIso,
      Math.max(0, input.queueTtlMs),
      input.frozenInEpoch ?? null,
      input.nowIso,
      input.nowIso,
    );
}

export function syncWorkerJobAttemptOnClaimInTx(
  hubDb: TekonDatabase,
  input: {
    jobId: string;
    attempt: number;
    workerId: string;
    leaseId: string;
    claimedQueueRemainingMs?: number | null;
    nowIso: string;
  },
): void {
  const keys = buildCanonicalExecAttemptKeys(input.jobId, input.attempt);
  const claimedRem =
    input.claimedQueueRemainingMs !== undefined ? input.claimedQueueRemainingMs : null;
  const upd = hubDb
    .prepare(
      `update hub_worker_job_attempts
       set worker_id = ?, lease_id = ?, claimed_queue_remaining_ms = ?, updated_at = ?
       where job_id = ? and attempt = ?`,
    )
    .run(input.workerId, input.leaseId, claimedRem, input.nowIso, input.jobId, input.attempt);
  if (upd.changes === 0) {
    hubDb
      .prepare(
        `insert or ignore into hub_worker_job_attempts (
           job_id, attempt, worker_id, lease_id, reservation_id,
           requires_approval, queued_at, initial_queue_ttl_ms,
           claimed_queue_remaining_ms,
           reservation_state, dispatch_admitted, ever_dispatch_admitted, executed,
           legacy_migrated, created_at, updated_at
         ) values (?, ?, ?, ?, ?, 0, ?, 0, ?, 0, 0, 0, 0, 0, ?, ?)`,
      )
      .run(
        input.jobId,
        input.attempt,
        input.workerId,
        input.leaseId,
        keys.execResId,
        input.nowIso,
        claimedRem,
        input.nowIso,
        input.nowIso,
      );
  }
}

export function syncWorkerJobAttemptReservationStateInTx(
  hubDb: TekonDatabase,
  input: { jobId: string; attempt: number; reservationState: 0 | 1 | 2; nowIso: string },
): void {
  hubDb
    .prepare(
      `update hub_worker_job_attempts
       set reservation_state = ?, updated_at = ?
       where job_id = ? and attempt = ?`,
    )
    .run(input.reservationState, input.nowIso, input.jobId, input.attempt);
}

export function markWorkerJobAttemptAdmittedInTx(
  hubDb: TekonDatabase,
  input: { jobId: string; attempt: number; nowIso: string },
): void {
  hubDb
    .prepare(
      `update hub_worker_job_attempts
       set dispatch_admitted = 1, ever_dispatch_admitted = 1, updated_at = ?
       where job_id = ? and attempt = ?`,
    )
    .run(input.nowIso, input.jobId, input.attempt);
}

export function markWorkerJobAttemptExecutedInTx(
  hubDb: TekonDatabase,
  input: {
    jobId: string;
    attempt: number;
    executionTokenHash: string | null;
    nowIso: string;
  },
): void {
  hubDb
    .prepare(
      `update hub_worker_job_attempts
       set dispatch_admitted = 1,
           ever_dispatch_admitted = 1,
           executed = 1,
           execution_token_hash = coalesce(execution_token_hash, ?),
           started_proof_at = coalesce(started_proof_at, ?),
           updated_at = ?
       where job_id = ? and attempt = ?`,
    )
    .run(input.executionTokenHash, input.nowIso, input.nowIso, input.jobId, input.attempt);
}

export function requestWorkerJobAttemptStopInTx(
  hubDb: TekonDatabase,
  input: { jobId: string; attempt: number; stopGeneration: number; nowIso: string },
): void {
  hubDb
    .prepare(
      `update hub_worker_job_attempts
       set stop_requested_generation = case
             when stop_requested_generation is null or stop_requested_generation < ? then ?
             else stop_requested_generation
           end,
           stop_requested_at = coalesce(stop_requested_at, ?),
           updated_at = ?
       where job_id = ? and attempt = ?`,
    )
    .run(
      input.stopGeneration,
      input.stopGeneration,
      input.nowIso,
      input.nowIso,
      input.jobId,
      input.attempt,
    );
}

/**
 * Pure-Hub 3-way terminal/interrupt accounting classifier called inside Hub state transition txs.
 * NEVER reads Project DB inside the Hub transaction; freezes unclassified v5 manual jobs into
 * `hub_worker_pending_classification_accounting` so offline projects never block transitions.
 */
export function recordTerminalOrInterruptAccountingInTx(
  hubDb: TekonDatabase,
  rawRow: Record<string, unknown>,
  att: WorkerJobAttemptRow | null,
  eventSpec: {
    sourceEvent: string;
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
    nowIso: string;
  },
): { action: 'none' | 'outbox_enqueued' | 'pending_classification'; idempotencyKey: string | null } {
  const job = toBudgetJobIdentity(rawRow);
  const attempt = att?.attempt ?? job.attempt;
  const keys = buildCanonicalExecAttemptKeys(job.id, attempt);
  const executed = att?.executed ?? (Number(rawRow.dispatch_admitted ?? 0) === 1 ? 1 : 0);
  const resState = att?.reservation_state ?? Number(rawRow.budget_reservation_attempted ?? 0);
  const admitted = att?.dispatch_admitted ?? Number(rawRow.dispatch_admitted ?? 0);

  const isHubSelfConsistentStandalone =
    !job.legacyMigrated &&
    job.managedBy === 'manual' &&
    job.jobKind === 'node_exec' &&
    job.ownerWorkspaceDbId === null &&
    job.workspaceDbId === null &&
    !job.payloadCorrupt &&
    job.standaloneManualFlag;

  const isUnclassifiedV5Manual =
    job.legacyMigrated &&
    job.managedBy === 'manual' &&
    job.jobKind === 'node_exec' &&
    job.ownerWorkspaceDbId === null;

  if (isHubSelfConsistentStandalone) {
    return { action: 'none', idempotencyKey: null };
  }

  // Zero-reservation branches: 0/0/0, 0/0/1, 1/0/*
  if (resState === 0) {
    if (executed === 0 && admitted === 0) {
      if (isUnclassifiedV5Manual) {
        insertPendingClassificationInTx(hubDb, {
          job,
          attempt,
          leaseId: att?.lease_id ?? null,
          accountingAction: 'no_accounting_required',
          idempotencyKey: null,
          invocationId: null,
          reservationId: null,
          source: null,
          attemptUnits: 0,
          reassignmentUnits: 0,
          usageJson: null,
          unknownReason: null,
          executed: 0,
          reservationState: 0,
          dispatchAdmitted: 0,
          sourceEvent: eventSpec.sourceEvent,
          nowIso: eventSpec.nowIso,
        });
        return { action: 'pending_classification', idempotencyKey: null };
      }
      return { action: 'none', idempotencyKey: null };
    }
    if (executed === 0 && admitted === 1) {
      if (isUnclassifiedV5Manual) {
        insertPendingClassificationInTx(hubDb, {
          job,
          attempt,
          leaseId: att?.lease_id ?? null,
          accountingAction: 'verify_zero_reservation_admitted',
          idempotencyKey: keys.releaseKey,
          invocationId: 'inv1',
          reservationId: keys.execResId,
          source: 'release_reservation',
          attemptUnits: 0,
          reassignmentUnits: 0,
          usageJson: null,
          unknownReason: 'MAYBE_UNPERSISTED',
          executed: 0,
          reservationState: 0,
          dispatchAdmitted: 1,
          sourceEvent: eventSpec.sourceEvent,
          nowIso: eventSpec.nowIso,
        });
        return { action: 'pending_classification', idempotencyKey: keys.releaseKey };
      }
      return { action: 'none', idempotencyKey: null };
    }
    // executed === 1 && resState === 0 (zero-reservation executed!)
    insertPendingClassificationInTx(hubDb, {
      job,
      attempt,
      leaseId: att?.lease_id ?? null,
      accountingAction: 'verify_zero_reservation_executed',
      idempotencyKey: keys.execKey,
      invocationId: 'inv1',
      reservationId: keys.execResId,
      source: 'worker_job',
      attemptUnits: 1,
      reassignmentUnits: 0,
      usageJson: eventSpec.usage ? JSON.stringify(eventSpec.usage) : null,
      unknownReason: eventSpec.unknownReason ?? null,
      executed: 1,
      reservationState: 0,
      dispatchAdmitted: admitted,
      sourceEvent: eventSpec.sourceEvent,
      nowIso: eventSpec.nowIso,
    });
    return { action: 'pending_classification', idempotencyKey: keys.execKey };
  }

  // Positive reservation (`resState > 0`)
  const isUnstartedRelease = executed === 0;
  const outboxKey = isUnstartedRelease ? keys.releaseKey : keys.execKey;
  const outboxSource = isUnstartedRelease ? 'release_reservation' : 'worker_job';
  const attemptUnits = isUnstartedRelease ? 0 : 1;
  const effectiveUsage = isUnstartedRelease ? null : (eventSpec.usage ?? null);
  const effectiveUnknownReason = isUnstartedRelease
    ? resState === 1
      ? 'MAYBE_UNPERSISTED'
      : null
    : (eventSpec.unknownReason ?? null);

  if (isUnclassifiedV5Manual) {
    insertPendingClassificationInTx(hubDb, {
      job,
      attempt,
      leaseId: att?.lease_id ?? null,
      accountingAction: 'enqueue_outbox',
      idempotencyKey: outboxKey,
      invocationId: 'inv1',
      reservationId: keys.execResId,
      source: outboxSource,
      attemptUnits,
      reassignmentUnits: 0,
      usageJson: effectiveUsage ? JSON.stringify(effectiveUsage) : null,
      unknownReason: effectiveUnknownReason,
      executed,
      reservationState: resState,
      dispatchAdmitted: admitted,
      sourceEvent: eventSpec.sourceEvent,
      nowIso: eventSpec.nowIso,
    });
    return { action: 'pending_classification', idempotencyKey: outboxKey };
  }

  // Hub self-consistent project-bound job -> enqueue directly into hub_worker_budget_outbox!
  const ins = hubDb
    .prepare(
      `insert or ignore into hub_worker_budget_outbox (
         idempotency_key, project_id, run_id, job_id, attempt, invocation_id,
         reservation_id, source, attempt_units, reassignment_units,
         usage_json, unknown_reason, created_at, updated_at
       ) values (?, ?, ?, ?, ?, 'inv1', ?, ?, ?, 0, ?, ?, ?, ?)`,
    )
    .run(
      outboxKey,
      job.projectId,
      job.runId,
      job.id,
      attempt,
      keys.execResId,
      outboxSource,
      attemptUnits,
      effectiveUsage ? JSON.stringify(effectiveUsage) : null,
      effectiveUnknownReason,
      eventSpec.nowIso,
      eventSpec.nowIso,
    );
  if (ins.changes === 0) {
    // Check collision without overwriting foreign/quarantined row!
    const existing = hubDb
      .prepare('select rowid, * from hub_worker_budget_outbox where idempotency_key = ?')
      .get(outboxKey) as RawOutboxRowForCollision | undefined;
    if (existing && isCrossTargetCollisionRow(hubDb, existing)) {
      quarantineForeignOrCrossTargetRowsInTx(
        hubDb,
        [existing],
        { projectId: job.projectId, runId: job.runId, jobId: job.id, attempt },
        eventSpec.nowIso,
      );
    }
  }
  return { action: 'outbox_enqueued', idempotencyKey: outboxKey };
}

function insertPendingClassificationInTx(
  hubDb: TekonDatabase,
  input: {
    job: BudgetJobIdentity;
    attempt: number;
    leaseId: string | null;
    accountingAction:
      | 'enqueue_outbox'
      | 'no_accounting_required'
      | 'verify_zero_reservation_admitted'
      | 'verify_zero_reservation_executed';
    idempotencyKey: string | null;
    invocationId: string | null;
    reservationId: string | null;
    source: string | null;
    attemptUnits: number;
    reassignmentUnits: number;
    usageJson: string | null;
    unknownReason: string | null;
    executed: number;
    reservationState: number;
    dispatchAdmitted: number;
    sourceEvent: string;
    nowIso: string;
  },
): void {
  const key =
    input.idempotencyKey ?? `pclass:${input.job.id}:a${input.attempt}:${input.accountingAction}`;
  hubDb
    .prepare(
      `insert or ignore into hub_worker_pending_classification_accounting (
         idempotency_key, project_id, run_id, job_id, attempt, lease_id,
         accounting_action, invocation_id, reservation_id, source,
         attempt_units, reassignment_units, usage_json, unknown_reason,
         executed, reservation_state, dispatch_admitted, source_event, created_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      key,
      input.job.projectId,
      input.job.runId,
      input.job.id,
      input.attempt,
      input.leaseId,
      input.accountingAction,
      input.invocationId,
      input.reservationId,
      input.source,
      input.attemptUnits,
      input.reassignmentUnits,
      input.usageJson,
      input.unknownReason,
      input.executed,
      input.reservationState,
      input.dispatchAdmitted,
      input.sourceEvent,
      input.nowIso,
    );
}

/**
 * Merges cross-dimension effective pricing across Job, Base proof, Hub frozen `stop_acked_pricing_json`,
 * existing Project adjustment events, and incoming usage.
 * Allows filling a previously missing field, NEVER allowing conflicting non-null driver/model values!
 */
export function resolveAttemptSharedEffectivePricing(input: {
  jobPricing?: { driver?: string | null; model?: string | null } | null;
  basePricing?: { driver?: string | null; model?: string | null } | null;
  hubFrozenPricingJson?: string | null;
  existingAdjEvs?: RunBudgetEventRowLite[];
  incomingPricing?: { driver?: string | null; model?: string | null } | null;
}):
  | { ok: true; driver: string | null; model: string | null }
  | { ok: false; code: 'STOP_ACK_USAGE_CONFLICT'; message: string } {
  const drivers = new Set<string>();
  const models = new Set<string>();
  const addPair = (d?: string | null, m?: string | null) => {
    const nd = typeof d === 'string' && d.trim() ? d.trim() : null;
    const nm = typeof m === 'string' && m.trim() ? m.trim() : null;
    if (nd) drivers.add(nd);
    if (nm) models.add(nm);
  };

  addPair(input.jobPricing?.driver, input.jobPricing?.model);
  addPair(input.basePricing?.driver, input.basePricing?.model);

  if (input.hubFrozenPricingJson) {
    const parsed = parseJsonObjectStrict(input.hubFrozenPricingJson);
    if (parsed.ok) {
      addPair(
        typeof parsed.value.driver === 'string' ? parsed.value.driver : null,
        typeof parsed.value.model === 'string' ? parsed.value.model : null,
      );
    }
  }
  for (const ev of input.existingAdjEvs ?? []) {
    addPair(ev.reserved_driver, ev.reserved_model);
    const idParsed = parseJsonObjectStrict(ev.identity_json);
    if (idParsed.ok) {
      addPair(
        typeof idParsed.value.driver === 'string' ? idParsed.value.driver : null,
        typeof idParsed.value.model === 'string' ? idParsed.value.model : null,
      );
    }
  }
  addPair(input.incomingPricing?.driver, input.incomingPricing?.model);

  if (drivers.size > 1) {
    return {
      ok: false,
      code: 'STOP_ACK_USAGE_CONFLICT',
      message: `STOP_ACK_USAGE_CONFLICT: 跨维度计价驱动冲突 (${[...drivers].join(' vs ')})。`,
    };
  }
  if (models.size > 1) {
    return {
      ok: false,
      code: 'STOP_ACK_USAGE_CONFLICT',
      message: `STOP_ACK_USAGE_CONFLICT: 跨维度计价模型冲突 (${[...models].join(' vs ')})。`,
    };
  }
  return {
    ok: true,
    driver: [...drivers][0] ?? null,
    model: [...models][0] ?? null,
  };
}

/**
 * Pure read-only release vs execution conflict inspector (ZERO DB write side-effects!).
 */
export function inspectExecutionReleaseFactsLocked(
  hubDb: TekonDatabase,
  projectDb: TekonDatabase,
  job: Pick<BudgetJobIdentity, 'id' | 'projectId' | 'runId'>,
  attempt: number,
): { action: 'no_release_conflict' | 'conflict_both_release_and_exec' | 'release_only'; detail?: string } {
  const keys = buildCanonicalExecAttemptKeys(job.id, attempt);
  const hasProjExec = Boolean(
    projectDb
      .prepare('select 1 from run_budget_events where idempotency_key = ? or reservation_id = ? limit 1')
      .get(keys.execKey, keys.execResId),
  );
  const hasProjRelease = Boolean(
    projectDb
      .prepare(
        'select 1 from run_budget_releases where reservation_id = ? or idempotency_key in (?, ?) limit 1',
      )
      .get(keys.execResId, keys.releaseKey, keys.orphanReleaseKey),
  );
  const hasHubRelease = Boolean(
    hubDb
      .prepare(
        `select 1 from hub_worker_budget_outbox
         where idempotency_key in (?, ?)
           and project_id = ? and run_id = ? and job_id = ? and attempt = ?
         limit 1`,
      )
      .get(keys.releaseKey, keys.orphanReleaseKey, job.projectId, job.runId, job.id, attempt),
  );
  const hasAnyRelease = hasProjRelease || hasHubRelease;
  if (hasAnyRelease && hasProjExec) {
    return {
      action: 'conflict_both_release_and_exec',
      detail: `Attempt ${attempt} of job ${job.id} has both release proof and execution settlement.`,
    };
  }
  if (hasAnyRelease) {
    return { action: 'release_only' };
  }
  return { action: 'no_release_conflict' };
}

export interface VerifiedWorkerExecutionIdentity {
  projectId: string;
  runId: string;
  jobId: string;
  attempt: number;
  source: 'worker_job' | 'worker_reassign' | 'worker_usage_adjustment';
  invocationId: 'inv1' | 'reassign';
  reservationId: string | null;
  job: BudgetJobIdentity;
}

export type WorkerEventAndOutboxVerificationResult =
  | { kind: 'verified'; identity: VerifiedWorkerExecutionIdentity; ev: RunBudgetEventRowLite }
  | {
      kind: 'foreign_workspace_owned';
      ownerWorkspaceDbId: string | null;
      reason: 'OWNED_BY_OTHER_WORKSPACE' | 'LEGACY_ATTRIBUTION_PENDING';
    }
  | { kind: 'foreign_or_collision'; reason: string }
  | {
      kind: 'source_evidence_missing_or_corrupt';
      reason: 'SOURCE_EVENT_MISSING' | 'SOURCE_EVENT_CORRUPT' | 'HUB_JOB_PAYLOAD_CORRUPT';
      detail: string;
    }
  | { kind: 'transient_unavailable'; reason: string };

function isValidLocalBudgetEventPositive(
  hubDb: TekonDatabase,
  ev: RunBudgetEventRowLite,
  requireNoHubOutboxRow: boolean,
): boolean {
  if (!isLocalBudgetEventSource(ev.source)) return false;
  if (ev.corrupt_identity_reason !== null) return false;
  const workerPrefixes = [
    'worker_job:',
    'worker_reassign:',
    'worker_usage_adj:',
    'worker_release:',
    'orphan_release:',
  ];
  if (workerPrefixes.some((p) => ev.idempotency_key.startsWith(p))) return false;
  if (ev.reservation_id && (ev.reservation_id.startsWith('wres:') || ev.reservation_id.startsWith('wreassign:'))) {
    return false;
  }
  if (ev.identity_json !== null) {
    const parsed = parseJsonObjectStrict(ev.identity_json);
    if (!parsed.ok) return false;
    const idObj = parsed.value;
    if (idObj.workerJobId != null || idObj.workerAttempt != null) return false;
    if (idObj.invocationId === 'inv1' || idObj.invocationId === 'reassign') return false;
    if (
      typeof idObj.reservationId === 'string' &&
      (idObj.reservationId.startsWith('wres:') || idObj.reservationId.startsWith('wreassign:'))
    ) {
      return false;
    }
  }
  if (requireNoHubOutboxRow) {
    const hubRow = hubDb
      .prepare('select 1 from hub_worker_budget_outbox where idempotency_key = ? limit 1')
      .get(ev.idempotency_key);
    if (hubRow) return false;
  }
  return true;
}

/**
 * Shared 5-kind read-only verifier for Worker budget events and Hub outbox rows.
 * Used identically by manual notification reconciliation, pre-send Project gate,
 * automatic notification retry, and accounting-exception notification delivery.
 */
export function verifyWorkerEventAndOutboxIdentityReadOnly(
  hubDb: TekonDatabase,
  projectDb: TekonDatabase,
  projectId: string,
  selfWsId: string,
  ev: RunBudgetEventRowLite | null,
  rawOutboxRow?: RawOutboxRowForCollision | null,
): WorkerEventAndOutboxVerificationResult {
  // Step 0(b): Hub-side self-consistency & dual-workspace attribution check when rawOutboxRow is provided
  let hubJob: BudgetJobIdentity | null = null;
  if (rawOutboxRow) {
    if (isCrossTargetCollisionRow(hubDb, rawOutboxRow)) {
      return { kind: 'foreign_or_collision', reason: 'HUB_OUTBOX_CROSS_TARGET_COLLISION' };
    }
    hubJob = readWorkerJobLifecycleProjection(hubDb, rawOutboxRow.job_id);
    if (!hubJob) {
      return { kind: 'foreign_or_collision', reason: 'HUB_JOB_NOT_FOUND' };
    }
    // v6 dual-workspace internal contradiction check
    if (!hubJob.legacyMigrated && hubJob.workspaceDbId !== hubJob.ownerWorkspaceDbId) {
      return { kind: 'foreign_or_collision', reason: 'HUB_JOB_DUAL_WORKSPACE_CONTRADICTION' };
    }
    if (rawOutboxRow.project_id !== hubJob.projectId || rawOutboxRow.run_id !== hubJob.runId) {
      return { kind: 'foreign_or_collision', reason: 'HUB_OUTBOX_JOB_SCOPE_MISMATCH' };
    }
    const outboxSrc = rawOutboxRow.source;
    if (outboxSrc === 'worker_job') {
      const keys = buildCanonicalExecAttemptKeys(hubJob.id, rawOutboxRow.attempt);
      const att = readWorkerJobAttempt(hubDb, hubJob.id, rawOutboxRow.attempt);
      if (
        rawOutboxRow.attempt > hubJob.attempt ||
        !att ||
        att.reservation_id !== keys.execResId ||
        rawOutboxRow.idempotency_key !== keys.execKey ||
        rawOutboxRow.invocation_id !== 'inv1' ||
        rawOutboxRow.reservation_id !== keys.execResId
      ) {
        return { kind: 'foreign_or_collision', reason: 'HUB_OUTBOX_EXEC_IDENTITY_INVALID' };
      }
    } else if (outboxSrc === 'worker_reassign') {
      const intent = rawOutboxRow.reservation_id
        ? (hubDb
            .prepare('select * from hub_worker_reassign_intents where reservation_id = ?')
            .get(rawOutboxRow.reservation_id) as
            | {
                reservation_id: string;
                project_id: string;
                run_id: string;
                job_id: string;
                expected_attempt: number;
                next_attempt: number;
                status: string;
              }
            | undefined)
        : undefined;
      if (
        !intent ||
        intent.status !== 'committed' ||
        intent.project_id !== hubJob.projectId ||
        intent.run_id !== hubJob.runId ||
        intent.job_id !== hubJob.id ||
        Number(intent.next_attempt) !== rawOutboxRow.attempt ||
        Number(intent.expected_attempt) !== rawOutboxRow.attempt - 1 ||
        rawOutboxRow.attempt < 2 ||
        rawOutboxRow.attempt > hubJob.attempt ||
        !isCanonicalReassignReservationId(intent.reservation_id, hubJob.id, rawOutboxRow.attempt) ||
        rawOutboxRow.idempotency_key !== `worker_reassign:${hubJob.id}:${rawOutboxRow.attempt}` ||
        rawOutboxRow.invocation_id !== 'reassign' ||
        rawOutboxRow.reservation_id !== intent.reservation_id
      ) {
        return { kind: 'foreign_or_collision', reason: 'HUB_OUTBOX_REASSIGN_IDENTITY_INVALID' };
      }
    } else if (outboxSrc === 'worker_usage_adjustment') {
      const keys = buildCanonicalExecAttemptKeys(hubJob.id, rawOutboxRow.attempt);
      const att = readWorkerJobAttempt(hubDb, hubJob.id, rawOutboxRow.attempt);
      if (
        rawOutboxRow.attempt > hubJob.attempt ||
        !att ||
        att.reservation_id !== keys.execResId ||
        (rawOutboxRow.idempotency_key !== keys.tokensAdjKey &&
          rawOutboxRow.idempotency_key !== keys.costAdjKey) ||
        rawOutboxRow.invocation_id !== 'inv1' ||
        rawOutboxRow.reservation_id !== null
      ) {
        return { kind: 'foreign_or_collision', reason: 'HUB_OUTBOX_ADJ_IDENTITY_INVALID' };
      }
    }

    // Step 0(b)(2): Foreign workspace legitimate ownership separation (NEVER quarantine globally!)
    if (hubJob.ownerWorkspaceDbId !== null && hubJob.ownerWorkspaceDbId !== selfWsId) {
      return {
        kind: 'foreign_workspace_owned',
        ownerWorkspaceDbId: hubJob.ownerWorkspaceDbId,
        reason: 'OWNED_BY_OTHER_WORKSPACE',
      };
    }
    if (hubJob.legacyMigrated && hubJob.ownerWorkspaceDbId === null) {
      return {
        kind: 'foreign_workspace_owned',
        ownerWorkspaceDbId: null,
        reason: 'LEGACY_ATTRIBUTION_PENDING',
      };
    }
    if (hubJob.projectId !== projectId) {
      return {
        kind: 'foreign_workspace_owned',
        ownerWorkspaceDbId: hubJob.ownerWorkspaceDbId,
        reason: 'OWNED_BY_OTHER_WORKSPACE',
      };
    }
    if (!isJobBoundToWorkspace(hubJob, selfWsId)) {
      return { kind: 'foreign_or_collision', reason: 'HUB_JOB_WORKSPACE_BINDING_INVALID' };
    }
    // Step 0(b)(3): Corrupt payload on a job legitimately bound to this workspace -> recoverable block!
    if (hubJob.payloadCorrupt) {
      return {
        kind: 'source_evidence_missing_or_corrupt',
        reason: 'HUB_JOB_PAYLOAD_CORRUPT',
        detail: `Hub job '${hubJob.id}' payload_json is corrupt.`,
      };
    }
  }

  // Step 0(c)-(e): Project source event checks
  if (!ev) {
    return {
      kind: 'source_evidence_missing_or_corrupt',
      reason: 'SOURCE_EVENT_MISSING',
      detail: 'Project run_budget_events row is missing.',
    };
  }
  if (rawOutboxRow && isValidLocalBudgetEventPositive(hubDb, ev, false)) {
    return { kind: 'foreign_or_collision', reason: 'LOCAL_EVENT_VS_HUB_OUTBOX_COLLISION' };
  }
  if (ev.corrupt_identity_reason !== null || !isWorkerBudgetEventSource(ev.source)) {
    return {
      kind: 'source_evidence_missing_or_corrupt',
      reason: 'SOURCE_EVENT_CORRUPT',
      detail: `Invalid or corrupt source event (${ev.source}).`,
    };
  }
  const idParsed = parseJsonObjectStrict(ev.identity_json);
  if (!idParsed.ok) {
    return {
      kind: 'source_evidence_missing_or_corrupt',
      reason: 'SOURCE_EVENT_CORRUPT',
      detail: 'Event identity_json failed strict JSON object validation.',
    };
  }
  const idObj = idParsed.value;
  const expectedJobId = idObj.workerJobId;
  const expectedAttempt = idObj.workerAttempt;
  if (
    typeof expectedJobId !== 'string' ||
    !expectedJobId.trim() ||
    typeof expectedAttempt !== 'number' ||
    !Number.isSafeInteger(expectedAttempt) ||
    expectedAttempt < 1
  ) {
    return {
      kind: 'source_evidence_missing_or_corrupt',
      reason: 'SOURCE_EVENT_CORRUPT',
      detail: 'Event identity_json missing valid (workerJobId, workerAttempt).',
    };
  }

  const job = readWorkerJobLifecycleProjection(hubDb, expectedJobId);
  if (!job) {
    return rawOutboxRow
      ? {
          kind: 'source_evidence_missing_or_corrupt',
          reason: 'SOURCE_EVENT_CORRUPT',
          detail: `Event references missing job '${expectedJobId}'.`,
        }
      : { kind: 'foreign_or_collision', reason: 'EVENT_TARGET_JOB_MISSING' };
  }
  if (job.payloadCorrupt) {
    return {
      kind: 'source_evidence_missing_or_corrupt',
      reason: 'HUB_JOB_PAYLOAD_CORRUPT',
      detail: `Job '${job.id}' payload_json is corrupt.`,
    };
  }
  if (!isJobBoundToWorkspace(job, selfWsId) || job.projectId !== projectId) {
    return {
      kind: 'foreign_workspace_owned',
      ownerWorkspaceDbId: job.ownerWorkspaceDbId,
      reason: job.ownerWorkspaceDbId ? 'OWNED_BY_OTHER_WORKSPACE' : 'LEGACY_ATTRIBUTION_PENDING',
    };
  }
  if (job.runId !== ev.run_id) {
    return rawOutboxRow && hubJob && hubJob.id === job.id
      ? {
          kind: 'source_evidence_missing_or_corrupt',
          reason: 'SOURCE_EVENT_CORRUPT',
          detail: `Event run_id '${ev.run_id}' does not match job run_id '${job.runId}'.`,
        }
      : { kind: 'foreign_or_collision', reason: 'EVENT_RUN_MISMATCH' };
  }

  let expectedInvocationId: 'inv1' | 'reassign';
  let expectedReservationId: string | null;

  if (ev.source === 'worker_job') {
    const keys = buildCanonicalExecAttemptKeys(job.id, expectedAttempt);
    const att = readWorkerJobAttempt(hubDb, job.id, expectedAttempt);
    if (
      expectedAttempt > job.attempt ||
      !att ||
      att.reservation_id !== keys.execResId ||
      ev.idempotency_key !== keys.execKey ||
      ev.reservation_id !== keys.execResId ||
      idObj.reservationId !== keys.execResId ||
      idObj.invocationId !== 'inv1'
    ) {
      return {
        kind: 'source_evidence_missing_or_corrupt',
        reason: 'SOURCE_EVENT_CORRUPT',
        detail: 'worker_job event failed canonical identity verification.',
      };
    }
    expectedInvocationId = 'inv1';
    expectedReservationId = keys.execResId;
  } else if (ev.source === 'worker_reassign') {
    const resId = typeof idObj.reservationId === 'string' ? idObj.reservationId : null;
    const intent = resId
      ? (hubDb
          .prepare('select * from hub_worker_reassign_intents where reservation_id = ?')
          .get(resId) as
          | {
              reservation_id: string;
              project_id: string;
              run_id: string;
              job_id: string;
              expected_attempt: number;
              next_attempt: number;
              status: string;
            }
          | undefined)
      : undefined;
    const expectedKey = `worker_reassign:${job.id}:${expectedAttempt}`;
    if (
      !intent ||
      intent.status !== 'committed' ||
      intent.project_id !== projectId ||
      intent.run_id !== ev.run_id ||
      intent.job_id !== job.id ||
      Number(intent.next_attempt) !== expectedAttempt ||
      Number(intent.expected_attempt) !== expectedAttempt - 1 ||
      expectedAttempt < 2 ||
      expectedAttempt > job.attempt ||
      ev.idempotency_key !== expectedKey ||
      ev.reservation_id !== intent.reservation_id ||
      idObj.invocationId !== 'reassign'
    ) {
      return {
        kind: 'source_evidence_missing_or_corrupt',
        reason: 'SOURCE_EVENT_CORRUPT',
        detail: 'worker_reassign event failed canonical identity verification.',
      };
    }
    expectedInvocationId = 'reassign';
    expectedReservationId = intent.reservation_id;
  } else {
    // worker_usage_adjustment
    const keys = buildCanonicalExecAttemptKeys(job.id, expectedAttempt);
    const att = readWorkerJobAttempt(hubDb, job.id, expectedAttempt);
    if (
      expectedAttempt > job.attempt ||
      !att ||
      att.reservation_id !== keys.execResId ||
      idObj.invocationId !== 'inv1' ||
      idObj.baseIdempotencyKey !== keys.execKey ||
      ev.reservation_id !== null ||
      (idObj.reservationId !== null && idObj.reservationId !== undefined) ||
      !isValidAdjustmentDimension(ev, keys.tokensAdjKey, keys.costAdjKey)
    ) {
      return {
        kind: 'source_evidence_missing_or_corrupt',
        reason: 'SOURCE_EVENT_CORRUPT',
        detail: 'worker_usage_adjustment event failed canonical identity/dimension verification.',
      };
    }
    expectedInvocationId = 'inv1';
    expectedReservationId = null;
  }

  // Final cross-check against rawOutboxRow if provided
  if (rawOutboxRow) {
    const outboxMatches =
      rawOutboxRow.project_id === projectId &&
      rawOutboxRow.run_id === ev.run_id &&
      rawOutboxRow.job_id === job.id &&
      rawOutboxRow.attempt === expectedAttempt &&
      rawOutboxRow.source === ev.source &&
      rawOutboxRow.invocation_id === expectedInvocationId &&
      rawOutboxRow.reservation_id === expectedReservationId;
    if (!outboxMatches) {
      return { kind: 'foreign_or_collision', reason: 'OUTBOX_VS_EVENT_IDENTITY_MISMATCH' };
    }
  }

  return {
    kind: 'verified',
    identity: {
      projectId,
      runId: ev.run_id,
      jobId: job.id,
      attempt: expectedAttempt,
      source: ev.source,
      invocationId: expectedInvocationId,
      reservationId: expectedReservationId,
      job,
    },
    ev,
  };
}

/**
 * Records deduplicated notification conflict evidence (including `candidateNotificationIds` and
 * `conflictDetail`) onto `hub_worker_budget_outbox` WITHOUT EVER overwriting an already-frozen `notification_id`!
 */
export function recordHubNotificationConflictLocked(
  hubDb: TekonDatabase,
  input: {
    idempotencyKey: string;
    reason:
      | 'PROJECT_NOTIFICATION_ROW_MISSING'
      | 'PROJECT_NOTIFICATION_CORRUPT'
      | 'NOTIFICATION_LINK_MISMATCH'
      | 'LEGACY_NOTIFICATION_ID_UNPROVABLE';
    observedNotificationId?: string | null;
    candidateNotificationIds?: string[];
    conflictDetail?: {
      targetRunId: string;
      targetSourceKind: string;
      targetSourceId: string | null;
    };
    nowIso?: string;
  },
): boolean {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const tx = hubDb.transaction(() => {
    const row = hubDb
      .prepare(
        `select idempotency_key, notification_id, notification_exception_reason,
                notification_conflict_evidence_json
         from hub_worker_budget_outbox
         where idempotency_key = ?`,
      )
      .get(input.idempotencyKey) as
      | {
          idempotency_key: string;
          notification_id: string | null;
          notification_exception_reason: string | null;
          notification_conflict_evidence_json: string | null;
        }
      | undefined;
    if (!row) return false;

    const existingList: Array<Record<string, unknown>> = [];
    if (row.notification_conflict_evidence_json) {
      try {
        const parsed = JSON.parse(row.notification_conflict_evidence_json);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item && typeof item === 'object') existingList.push(item as Record<string, unknown>);
          }
        }
      } catch {
        // ignore corrupted prior evidence
      }
    }
    const nextEntry: Record<string, unknown> = {
      reason: input.reason,
      observedNotificationId: input.observedNotificationId ?? null,
      ...(input.candidateNotificationIds && input.candidateNotificationIds.length > 0
        ? { candidateNotificationIds: [...new Set(input.candidateNotificationIds)] }
        : {}),
      ...(input.conflictDetail ? { conflictDetail: input.conflictDetail } : {}),
      recordedAt: nowIso,
    };
    const fingerprint = JSON.stringify({
      reason: nextEntry.reason,
      observedNotificationId: nextEntry.observedNotificationId,
      candidateNotificationIds: nextEntry.candidateNotificationIds ?? null,
      conflictDetail: nextEntry.conflictDetail ?? null,
    });
    const alreadyPresent = existingList.some(
      (e) =>
        JSON.stringify({
          reason: e.reason,
          observedNotificationId: e.observedNotificationId ?? null,
          candidateNotificationIds: e.candidateNotificationIds ?? null,
          conflictDetail: e.conflictDetail ?? null,
        }) === fingerprint,
    );
    if (!alreadyPresent) {
      existingList.push(nextEntry);
    }

    // NEVER overwrite an already-frozen `notification_id`!
    const nextNotifId = row.notification_id ?? input.observedNotificationId ?? null;
    const nextReason = row.notification_exception_reason ?? input.reason;

    const upd = hubDb
      .prepare(
        `update hub_worker_budget_outbox
         set notification_id = ?,
             notification_pending = 1,
             notification_exception_reason = ?,
             notification_conflict_evidence_json = ?,
             updated_at = ?
         where idempotency_key = ?
           and not exists (
             select 1 from hub_worker_outbox_quarantined_keys q
             where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
           )`,
      )
      .run(
        nextNotifId,
        nextReason,
        JSON.stringify(existingList),
        nowIso,
        input.idempotencyKey,
      );
    return upd.changes === 1;
  });
  return tx.immediate();
}

/**
 * Pure read-only `/api/worker/job/stop-status` handler.
 */
export function getWorkerJobStopStatus(
  hubDb: TekonDatabase,
  input: { jobId: string; workerId: string; leaseId: string; attempt?: number },
): {
  found: boolean;
  attempt: number | null;
  stopRequested: boolean;
  stopGeneration: number | null;
  stopAckedGeneration: number | null;
} {
  const row = (
    input.attempt !== undefined
      ? hubDb
          .prepare(
            `select attempt, stop_requested_generation, stop_acked_generation
             from hub_worker_job_attempts
             where job_id = ? and attempt = ? and worker_id = ? and lease_id = ?`,
          )
          .get(input.jobId, input.attempt, input.workerId, input.leaseId)
      : hubDb
          .prepare(
            `select attempt, stop_requested_generation, stop_acked_generation
             from hub_worker_job_attempts
             where job_id = ? and worker_id = ? and lease_id = ?
             order by attempt desc limit 1`,
          )
          .get(input.jobId, input.workerId, input.leaseId)
  ) as
    | {
        attempt: number;
        stop_requested_generation: number | null;
        stop_acked_generation: number | null;
      }
    | undefined;
  if (!row) {
    return {
      found: false,
      attempt: null,
      stopRequested: false,
      stopGeneration: null,
      stopAckedGeneration: null,
    };
  }
  return {
    found: true,
    attempt: row.attempt,
    stopRequested: row.stop_requested_generation !== null,
    stopGeneration: row.stop_requested_generation,
    stopAckedGeneration: row.stop_acked_generation,
  };
}

/**
 * Hardened `/api/worker/job/stop-ack` handler with:
 * - Strict `executionToken` `timingSafeEqual` verification (with `legacy_pre_upgrade_lease_id` drain)
 * - Unconditional `stop_acked_generation`/`stop_acked_at` & `physicalExitVerified` persistence
 * - Shared cross-dimension pricing check (`resolveAttemptSharedEffectivePricing`)
 * - Per-dimension monotonic adjustment outbox creation (`:tokens` and `:cost`)
 */
export function handleWorkerJobStopAckLocked(
  hubDb: TekonDatabase,
  projectDb: TekonDatabase | null,
  input: {
    jobId: string;
    attempt?: number;
    workerId: string;
    leaseId: string;
    stopGeneration: number;
    executionToken?: string | null;
    physicalExitVerified: boolean;
    usageUnverifiable?: boolean;
    usage?: {
      inputTokens?: number | null;
      outputTokens?: number | null;
      cachedTokens?: number | null;
      cacheWriteTokens?: number | null;
      costUsd?: number | null;
      driver?: string | null;
      model?: string | null;
    } | null;
    nowIso?: string;
  },
): {
  ok: true;
  alreadyUnstarted?: boolean;
  stopAckPersisted: boolean;
  physicalExitVerified: boolean;
  enqueuedAdjustmentKeys: string[];
  usageBlockedByBaseAccountingException?: boolean;
} {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const job = readWorkerJobLifecycleProjection(hubDb, input.jobId);
  if (!job) {
    throw new TekonDomainError('WORKER_JOB_NOT_FOUND', `找不到任务 '${input.jobId}'。`, 404);
  }
  const att = input.attempt !== undefined
    ? (hubDb
        .prepare(
          `select * from hub_worker_job_attempts
           where job_id = ? and attempt = ? and worker_id = ? and lease_id = ?`,
        )
        .get(input.jobId, input.attempt, input.workerId, input.leaseId) as WorkerJobAttemptRow | undefined)
    : (hubDb
        .prepare(
          `select * from hub_worker_job_attempts
           where job_id = ? and worker_id = ? and lease_id = ?
           order by attempt desc limit 1`,
        )
        .get(input.jobId, input.workerId, input.leaseId) as WorkerJobAttemptRow | undefined);
  if (!att) {
    throw new TekonDomainError(
      'WORKER_LEASE_MISMATCH',
      `找不到与 (jobId=${input.jobId}, workerId=${input.workerId}, leaseId=${input.leaseId}) 匹配的尝试记录。`,
      404,
    );
  }
  if (att.stop_requested_generation === null || att.stop_requested_generation !== input.stopGeneration) {
    throw new TekonDomainError(
      'STALE_STOP_GENERATION',
      `STALE_STOP_GENERATION: 停止代次不匹配（期望 ${att.stop_requested_generation ?? 'null'}，收到 ${input.stopGeneration}）。`,
      409,
    );
  }
  if (att.executed === 0) {
    // Unstarted attempt performs NO persistence and makes NO physical exit claim (closes C-MF-07!)
    return {
      ok: true,
      alreadyUnstarted: true,
      stopAckPersisted: false,
      physicalExitVerified: false,
      enqueuedAdjustmentKeys: [],
    };
  }

  // Execution token verification for v6 started attempts (allow legacy drain ONLY via legacy_pre_upgrade_lease_id)
  if (att.execution_token_hash !== null) {
    const rawToken = typeof input.executionToken === 'string' ? input.executionToken : '';
    const candidateHash = rawToken
      ? createHash('sha256').update(rawToken, 'utf8').digest('hex')
      : '';
    const expectedBuf = Buffer.from(att.execution_token_hash, 'utf8');
    const actualBuf = Buffer.from(candidateHash, 'utf8');
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      throw new TekonDomainError(
        'EXECUTION_TOKEN_REQUIRED_OR_MISMATCH',
        'EXECUTION_TOKEN_REQUIRED_OR_MISMATCH: 缺少或提供了不匹配的执行令牌，拒绝伪造退出确认。',
        403,
      );
    }
  } else {
    const isLegacyDrain =
      att.legacy_pre_upgrade_lease_id !== null && att.legacy_pre_upgrade_lease_id === input.leaseId;
    if (!isLegacyDrain) {
      throw new TekonDomainError(
        'EXECUTION_TOKEN_REQUIRED_OR_MISMATCH',
        'EXECUTION_TOKEN_REQUIRED_OR_MISMATCH: 缺少执行令牌哈希且非合法升级前排空租约。',
        403,
      );
    }
  }

  // Authoritative standalone manual classification: pure Hub stop-ack with ZERO Project DB writes and ZERO budget outbox rows (closes C-MF-21!)
  const rawJobForClass = hubDb
    .prepare('select * from hub_worker_jobs where id = ?')
    .get(job.id) as Record<string, unknown> | undefined;
  const budgetJobIdentity = rawJobForClass ? toBudgetJobIdentity(rawJobForClass) : null;
  const isStandaloneManual = Boolean(
    budgetJobIdentity &&
      !budgetJobIdentity.legacyMigrated &&
      budgetJobIdentity.managedBy === 'manual' &&
      budgetJobIdentity.jobKind === 'node_exec' &&
      budgetJobIdentity.ownerWorkspaceDbId === null &&
      budgetJobIdentity.workspaceDbId === null &&
      !budgetJobIdentity.payloadCorrupt &&
      budgetJobIdentity.standaloneManualFlag,
  );
  if (isStandaloneManual) {
    hubDb
      .transaction(() => {
        const upd = hubDb
          .prepare(
            `update hub_worker_job_attempts
             set stop_acked_generation = ?,
                 stop_acked_at = coalesce(stop_acked_at, ?),
                 stop_exit_verified = case when ? = 1 then 1 else stop_exit_verified end,
                 updated_at = ?
             where job_id = ? and attempt = ? and lease_id = ? and stop_requested_generation = ?`,
          )
          .run(
            input.stopGeneration,
            nowIso,
            input.physicalExitVerified ? 1 : 0,
            nowIso,
            job.id,
            att.attempt,
            input.leaseId,
            input.stopGeneration,
          );
        if (upd.changes !== 1) {
          throw new TekonDomainError('STALE_STOP_GENERATION', '独立任务停止确认 CAS 冲突。', 409);
        }
        if (att.attempt === job.attempt) {
          hubDb
            .prepare(
              `update hub_worker_jobs
               set stop_acked_attempt = ?,
                   stop_acked_lease_id = ?,
                   stop_acked_stop_generation = ?,
                   stop_acked_at = coalesce(stop_acked_at, ?),
                   updated_at = ?
               where id = ?`,
            )
            .run(att.attempt, input.leaseId, input.stopGeneration, nowIso, nowIso, job.id);
        }
      })
      .immediate();
    return {
      ok: true,
      stopAckPersisted: true,
      physicalExitVerified: Boolean(input.physicalExitVerified),
      enqueuedAdjustmentKeys: [],
    };
  }

  // Validate usage format if provided (including cumulative safe-integer overflow! Closes A-MF-06!)
  const hasUsageObj = !input.usageUnverifiable && input.usage != null && typeof input.usage === 'object';
  let hasTokensDim = false;
  let hasCostDim = false;
  if (hasUsageObj) {
    const u = input.usage!;
    const checkOptSafeInt = (val: unknown, name: string): number | undefined => {
      if (val === undefined || val === null) return undefined;
      if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) {
        throw new TekonDomainError(
          'STOP_ACK_USAGE_INVALID',
          `STOP_ACK_USAGE_INVALID: ${name} 必须为非负安全整数。`,
          422,
        );
      }
      return val;
    };
    const inTok = checkOptSafeInt(u.inputTokens, 'inputTokens');
    const outTok = checkOptSafeInt(u.outputTokens, 'outputTokens');
    const cachedTok = checkOptSafeInt(u.cachedTokens, 'cachedTokens');
    const cacheWriteTok = checkOptSafeInt(u.cacheWriteTokens, 'cacheWriteTokens');
    if ((inTok !== undefined) !== (outTok !== undefined)) {
      throw new TekonDomainError(
        'STOP_ACK_USAGE_INVALID',
        'STOP_ACK_USAGE_INVALID: inputTokens 与 outputTokens 必须同时提供。',
        422,
      );
    }
    if (inTok !== undefined && outTok !== undefined) {
      const sumBig =
        BigInt(inTok) +
        BigInt(outTok) +
        BigInt(cachedTok ?? 0) +
        BigInt(cacheWriteTok ?? 0);
      if (sumBig > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new TekonDomainError(
          'STOP_ACK_USAGE_INVALID',
          'STOP_ACK_USAGE_INVALID: 累计 tokens 总和超出安全整数范围。',
          422,
        );
      }
      hasTokensDim = true;
    }
    if (u.costUsd !== undefined && u.costUsd !== null) {
      if (typeof u.costUsd !== 'number' || !Number.isFinite(u.costUsd) || u.costUsd < 0) {
        throw new TekonDomainError(
          'STOP_ACK_USAGE_INVALID',
          'STOP_ACK_USAGE_INVALID: costUsd 必须为非负有限数。',
          422,
        );
      }
      hasCostDim = true;
    }
  }

  const keys = buildCanonicalExecAttemptKeys(job.id, att.attempt);
  const existingAdjEvs = projectDb ? readAttemptAdjustmentEvents(projectDb, job.id, att.attempt) : [];
  const baseEv = projectDb
    ? (projectDb
        .prepare('select * from run_budget_events where idempotency_key = ?')
        .get(keys.execKey) as RunBudgetEventRowLite | undefined)
    : undefined;
  const baseRes = projectDb
    ? (projectDb
        .prepare('select id from run_budget_reservations where id = ?')
        .get(keys.execResId) as { id: string } | undefined)
    : undefined;
  const baseOutboxRow = hubDb
    .prepare(
      `select project_id, run_id, job_id, attempt, source, usage_json, unknown_reason, settled_at, accounting_exception_reason
       from hub_worker_budget_outbox where idempotency_key = ?`,
    )
    .get(keys.execKey) as
    | {
        project_id: string;
        run_id: string;
        job_id: string;
        attempt: number;
        source: string;
        usage_json: string | null;
        unknown_reason: string | null;
        settled_at: string | null;
        accounting_exception_reason: string | null;
      }
    | undefined;
  const baseOutboxForeign = Boolean(
    baseOutboxRow &&
      (baseOutboxRow.project_id !== job.projectId ||
        baseOutboxRow.run_id !== job.runId ||
        baseOutboxRow.job_id !== job.id ||
        baseOutboxRow.attempt !== att.attempt),
  );
  const baseQuarantined = Boolean(
    hubDb
      .prepare('select 1 from hub_worker_outbox_quarantined_keys where idempotency_key = ?')
      .get(keys.execKey),
  );
  const baseHasPermanentException = Boolean(
    baseQuarantined ||
      baseOutboxForeign ||
      baseOutboxRow?.accounting_exception_reason != null ||
      (projectDb && !baseEv && !baseRes && (!baseOutboxRow || baseOutboxRow.settled_at !== null)) ||
      (projectDb && baseEv && baseRes),
  );

  // Branch 3: Base accounting permanent exception — persist stop-ack, exit AND blocked usage facts durably,
  // NEVER enqueue an auto-settling adjustment outbox row! (Closes A4-MF-02!)
  if (baseHasPermanentException) {
    const blockedTokJson = hasTokensDim
      ? JSON.stringify({
          inputTokens: input.usage!.inputTokens,
          outputTokens: input.usage!.outputTokens,
          ...(input.usage!.cachedTokens != null ? { cachedTokens: input.usage!.cachedTokens } : {}),
          ...(input.usage!.cacheWriteTokens != null
            ? { cacheWriteTokens: input.usage!.cacheWriteTokens }
            : {}),
        })
      : null;
    const blockedCostJson = hasCostDim ? JSON.stringify({ costUsd: input.usage!.costUsd }) : null;
    hubDb
      .transaction(() => {
        const upd = hubDb
          .prepare(
            `update hub_worker_job_attempts
             set stop_acked_generation = ?,
                 stop_acked_at = coalesce(stop_acked_at, ?),
                 stop_exit_verified = case when ? = 1 then 1 else stop_exit_verified end,
                 stop_acked_tokens_json = coalesce(stop_acked_tokens_json, ?),
                 stop_acked_tokens_state = case when ? is not null then 'conflict' else stop_acked_tokens_state end,
                 stop_acked_cost_json = coalesce(stop_acked_cost_json, ?),
                 stop_acked_cost_state = case when ? is not null then 'conflict' else stop_acked_cost_state end,
                 updated_at = ?
             where job_id = ? and attempt = ? and lease_id = ? and stop_requested_generation = ?`,
          )
          .run(
            input.stopGeneration,
            nowIso,
            input.physicalExitVerified ? 1 : 0,
            blockedTokJson,
            blockedTokJson,
            blockedCostJson,
            blockedCostJson,
            nowIso,
            job.id,
            att.attempt,
            input.leaseId,
            input.stopGeneration,
          );
        if (upd.changes !== 1) {
          throw new TekonDomainError('STALE_STOP_GENERATION', '停止确认 CAS 冲突。', 409);
        }
        if (att.attempt === job.attempt) {
          hubDb
            .prepare(
              `update hub_worker_jobs
               set stop_acked_attempt = ?,
                   stop_acked_lease_id = ?,
                   stop_acked_stop_generation = ?,
                   stop_acked_at = coalesce(stop_acked_at, ?),
                   updated_at = ?
               where id = ?`,
            )
            .run(att.attempt, input.leaseId, input.stopGeneration, nowIso, nowIso, job.id);
        }
        // Guarantee a durable non-auto-settling permanent exception carrier on Hub outbox
        // NEVER update a quarantined row (would trigger HUB_OUTBOX_QUARANTINED_KEY_READONLY and roll back the ACK! A5-MF-02)
        if (!baseQuarantined) {
          if (!baseOutboxRow) {
            hubDb
              .prepare(
                `insert or ignore into hub_worker_budget_outbox (
                   idempotency_key, project_id, run_id, job_id, attempt, invocation_id,
                   reservation_id, source, attempt_units, reassignment_units,
                   usage_json, unknown_reason, settled_at,
                   accounting_exception_reason, accounting_exception_at, created_at, updated_at
                 ) values (?, ?, ?, ?, ?, 'inv1', ?, 'worker_job', 1, 0, null, null, null, 'SETTLEMENT_RESERVATION_MISSING', ?, ?, ?)`,
              )
              .run(
                keys.execKey,
                job.projectId,
                job.runId,
                job.id,
                att.attempt,
                keys.execResId,
                nowIso,
                nowIso,
                nowIso,
              );
          } else if (!baseOutboxForeign && baseOutboxRow.accounting_exception_reason === null) {
            hubDb
              .prepare(
                `update hub_worker_budget_outbox
                 set accounting_exception_reason = 'SETTLEMENT_FACT_CONFLICT',
                     accounting_exception_at = coalesce(accounting_exception_at, ?),
                     settled_at = null,
                     updated_at = ?
                 where idempotency_key = ? and accounting_exception_reason is null`,
              )
              .run(nowIso, nowIso, keys.execKey);
          }
        }
      })
      .immediate();
    return {
      ok: true,
      stopAckPersisted: true,
      physicalExitVerified: Boolean(input.physicalExitVerified),
      enqueuedAdjustmentKeys: [],
      usageBlockedByBaseAccountingException: true,
    };
  }

  // Inspect frozen pending baseOutboxRow usage bounds (and known vs unknown semantics!) BEFORE freezing anything
  let pendingBaseUsage: {
    tokens?: number;
    tokensKnown?: boolean;
    costUsd?: number;
    costKnown?: boolean;
    driver?: string | null;
  } | null = null;
  if (!baseEv && baseOutboxRow?.usage_json) {
    const parsedPending = parseJsonObjectStrict(baseOutboxRow.usage_json);
    if (parsedPending.ok) {
      const pu = parsedPending.value;
      const pDriver =
        typeof pu.driver === 'string' && pu.driver.trim()
          ? pu.driver.trim()
          : (job.driver ?? null);
      const pModel =
        typeof pu.model === 'string' && pu.model.trim()
          ? pu.model.trim()
          : (job.model ?? null);
      const pTokCalc = computeCanonicalUsageTokens(pDriver, pu);
      let pCost =
        typeof pu.costUsd === 'number' && Number.isFinite(pu.costUsd) && pu.costUsd >= 0
          ? pu.costUsd
          : undefined;
      if (pCost === undefined && pTokCalc.ok && pDriver && pModel) {
        const estCost = estimateCostUsdFromPricing(
          pDriver,
          pModel,
          pTokCalc.totalInputTokens,
          Math.max(0, pTokCalc.tokens - pTokCalc.totalInputTokens),
        );
        if (estCost !== null && Number.isFinite(estCost) && estCost >= 0) {
          pCost = estCost;
        }
      }
      const baseHasUnknownReason =
        baseOutboxRow.unknown_reason !== null &&
        baseOutboxRow.unknown_reason !== undefined &&
        String(baseOutboxRow.unknown_reason).trim() !== '';
      pendingBaseUsage = {
        driver: pDriver,
        ...(pTokCalc.ok ? { tokens: pTokCalc.tokens, tokensKnown: !baseHasUnknownReason } : {}),
        ...(pCost !== undefined ? { costUsd: pCost, costKnown: !baseHasUnknownReason } : {}),
      };
    }
  }

  // Pre-validate against baseEv OR pendingBaseUsage bounds & overflow BEFORE entering Hub tx!
  const effectiveLowerTokens = baseEv ? Number(baseEv.tokens ?? 0) : pendingBaseUsage?.tokens;
  const effectiveTokensKnown = baseEv
    ? Number(baseEv.tokens_known) === 1
    : Boolean(pendingBaseUsage?.tokensKnown);
  const effectiveLowerCost = baseEv ? Number(baseEv.cost_usd ?? 0) : pendingBaseUsage?.costUsd;
  const effectiveCostKnown = baseEv
    ? Number(baseEv.cost_known) === 1
    : Boolean(pendingBaseUsage?.costKnown);
  if (hasTokensDim) {
    const effDriver = input.usage?.driver ?? baseEv?.reserved_driver ?? pendingBaseUsage?.driver ?? job.driver ?? '';
    const repTokCalc = computeCanonicalUsageTokens(effDriver, input.usage);
    if (!repTokCalc.ok) {
      throw new TekonDomainError(
        'STOP_ACK_USAGE_INVALID',
        `STOP_ACK_USAGE_INVALID: 上报 tokens 非法或溢出 (${repTokCalc.reason})。`,
        400,
      );
    }
    const reportedTokens = repTokCalc.tokens;
    if (effectiveLowerTokens !== undefined) {
      if (reportedTokens < effectiveLowerTokens) {
        throw new TekonDomainError(
          'STOP_ACK_USAGE_CONFLICT',
          `STOP_ACK_USAGE_CONFLICT: 上报 tokens (${reportedTokens}) 小于基础事件下界 (${effectiveLowerTokens})。`,
          409,
        );
      }
      if (effectiveTokensKnown && reportedTokens !== effectiveLowerTokens) {
        throw new TekonDomainError(
          'STOP_ACK_USAGE_CONFLICT',
          `STOP_ACK_USAGE_CONFLICT: 基础事件 tokens 已确知 (${effectiveLowerTokens})，与补报值 (${reportedTokens}) 冲突。`,
          409,
        );
      }
    }
  }
  if (hasCostDim && effectiveLowerCost !== undefined) {
    const reportedCost = Number(input.usage!.costUsd ?? 0);
    if (reportedCost + 1e-9 < effectiveLowerCost) {
      throw new TekonDomainError(
        'STOP_ACK_USAGE_CONFLICT',
        `STOP_ACK_USAGE_CONFLICT: 上报费用 (${reportedCost}) 小于基础事件下界 (${effectiveLowerCost})。`,
        409,
      );
    }
    if (effectiveCostKnown && Math.abs(reportedCost - effectiveLowerCost) > 1e-9) {
      throw new TekonDomainError(
        'STOP_ACK_USAGE_CONFLICT',
        `STOP_ACK_USAGE_CONFLICT: 基础事件费用已确知 (${effectiveLowerCost})，与补报值 (${reportedCost}) 冲突。`,
        409,
      );
    }
  }

  // Persist stop-ack, physicalExitVerified, frozen dimensions & adjustment outbox rows atomically in Hub DB.
  // Quarantine collisions are captured and persisted in an independent committed tx so throwing NEVER rolls back the seal!
  const enqueuedAdjustmentKeys: string[] = [];
  let committedPricing: { driver: string | null; model: string | null } = { driver: null, model: null };
  let quarantineToCommit: { adjKey: string; conflictKey: string; message: string } | null = null;
  const hubTx = hubDb.transaction(() => {
    const freshAtt = hubDb
      .prepare(
        `select * from hub_worker_job_attempts
         where job_id = ? and attempt = ? and worker_id = ? and lease_id = ?`,
      )
      .get(job.id, att.attempt, input.workerId, input.leaseId) as WorkerJobAttemptRow | undefined;
    if (!freshAtt) {
      throw new TekonDomainError('WORKER_LEASE_MISMATCH', '事务内复核尝试租约不匹配。', 409);
    }
    if (freshAtt.stop_requested_generation !== input.stopGeneration) {
      throw new TekonDomainError(
        'STALE_STOP_GENERATION',
        `STALE_STOP_GENERATION: 事务内停止代次已变更（期望 ${freshAtt.stop_requested_generation ?? 'null'}，收到 ${input.stopGeneration}）。`,
        409,
      );
    }

    const freshPricingCheck = resolveAttemptSharedEffectivePricing({
      jobPricing: { driver: job.driver, model: job.model },
      basePricing: baseEv
        ? { driver: baseEv.reserved_driver, model: baseEv.reserved_model }
        : null,
      hubFrozenPricingJson: freshAtt.stop_acked_pricing_json,
      existingAdjEvs,
      incomingPricing: hasUsageObj
        ? { driver: input.usage?.driver ?? null, model: input.usage?.model ?? null }
        : null,
    });
    if (!freshPricingCheck.ok) {
      throw new TekonDomainError(freshPricingCheck.code, freshPricingCheck.message, 409);
    }
    committedPricing = { driver: freshPricingCheck.driver, model: freshPricingCheck.model };

    // Monotonic field-level merge for shared pricing metadata (so {driver:'codex',model:null} upgrades to {driver:'codex',model:'gpt-5'}!)
    let prevPricingDriver: string | null = null;
    let prevPricingModel: string | null = null;
    if (freshAtt.stop_acked_pricing_json) {
      const parsedPrev = parseJsonObjectStrict(freshAtt.stop_acked_pricing_json);
      if (parsedPrev.ok) {
        prevPricingDriver =
          typeof parsedPrev.value.driver === 'string' && parsedPrev.value.driver.trim()
            ? parsedPrev.value.driver.trim()
            : null;
        prevPricingModel =
          typeof parsedPrev.value.model === 'string' && parsedPrev.value.model.trim()
            ? parsedPrev.value.model.trim()
            : null;
      }
    }
    const mergedDriver = prevPricingDriver ?? freshPricingCheck.driver ?? null;
    const mergedModel = prevPricingModel ?? freshPricingCheck.model ?? null;
    const nextPricingJson =
      mergedDriver || mergedModel
        ? JSON.stringify({ driver: mergedDriver, model: mergedModel })
        : freshAtt.stop_acked_pricing_json;

    const nextTokensJson =
      hasTokensDim
        ? JSON.stringify({
            inputTokens: input.usage!.inputTokens,
            outputTokens: input.usage!.outputTokens,
            ...(input.usage!.cachedTokens != null ? { cachedTokens: input.usage!.cachedTokens } : {}),
            ...(input.usage!.cacheWriteTokens != null
              ? { cacheWriteTokens: input.usage!.cacheWriteTokens }
              : {}),
          })
        : null;
    const nextCostJson = hasCostDim ? JSON.stringify({ costUsd: input.usage!.costUsd }) : null;

    if (nextTokensJson && freshAtt.stop_acked_tokens_json && freshAtt.stop_acked_tokens_json !== nextTokensJson) {
      throw new TekonDomainError(
        'STOP_ACK_USAGE_CONFLICT',
        'STOP_ACK_USAGE_CONFLICT: tokens 维度已冻结，拒绝冲突覆盖。',
        409,
      );
    }
    if (nextCostJson && freshAtt.stop_acked_cost_json && freshAtt.stop_acked_cost_json !== nextCostJson) {
      throw new TekonDomainError(
        'STOP_ACK_USAGE_CONFLICT',
        'STOP_ACK_USAGE_CONFLICT: cost 维度已冻结，拒绝冲突覆盖。',
        409,
      );
    }

    const tokensState = nextTokensJson
      ? baseEv
        ? Number(baseEv.tokens_known) === 0
          ? 'adjustment_enqueued'
          : 'base_already_known'
        : 'pending_base'
      : freshAtt.stop_acked_tokens_state;
    const costState = nextCostJson
      ? baseEv
        ? Number(baseEv.cost_known) === 0
          ? 'adjustment_enqueued'
          : 'base_already_known'
        : 'pending_base'
      : freshAtt.stop_acked_cost_state;

    const attUpd = hubDb
      .prepare(
        `update hub_worker_job_attempts
         set stop_acked_generation = ?,
             stop_acked_at = coalesce(stop_acked_at, ?),
             stop_exit_verified = case when ? = 1 then 1 else stop_exit_verified end,
             stop_acked_tokens_json = coalesce(stop_acked_tokens_json, ?),
             stop_acked_cost_json = coalesce(stop_acked_cost_json, ?),
             stop_acked_tokens_state = coalesce(?, stop_acked_tokens_state),
             stop_acked_cost_state = coalesce(?, stop_acked_cost_state),
             stop_acked_pricing_json = ?,
             updated_at = ?
         where job_id = ? and attempt = ? and lease_id = ? and stop_requested_generation = ?`,
      )
      .run(
        input.stopGeneration,
        nowIso,
        input.physicalExitVerified ? 1 : 0,
        nextTokensJson,
        nextCostJson,
        tokensState,
        costState,
        nextPricingJson,
        nowIso,
        job.id,
        freshAtt.attempt,
        input.leaseId,
        input.stopGeneration,
      );
    if (attUpd.changes !== 1) {
      throw new TekonDomainError('STALE_STOP_GENERATION', '停止确认 CAS 冲突，请重试。', 409);
    }

    if (freshAtt.attempt === job.attempt) {
      hubDb
        .prepare(
          `update hub_worker_jobs
           set stop_acked_attempt = ?,
               stop_acked_lease_id = ?,
               stop_acked_stop_generation = ?,
               stop_acked_at = coalesce(stop_acked_at, ?),
               updated_at = ?
           where id = ?`,
        )
        .run(freshAtt.attempt, input.leaseId, input.stopGeneration, nowIso, nowIso, job.id);
    }

    const assertAndEnqueueAdjustmentInTx = (
      adjKey: string,
      adjUsageObj: Record<string, unknown>,
    ): void => {
      const isQuarantined = hubDb
        .prepare('select 1 from hub_worker_outbox_quarantined_keys where idempotency_key = ?')
        .get(adjKey);
      if (isQuarantined) {
        throw new TekonDomainError(
          'OUTBOX_COLLISION_QUARANTINED',
          `OUTBOX_COLLISION_QUARANTINED: 调整键 '${adjKey}' 已被永久碰撞隔离，禁止写入项目账本。`,
          409,
        );
      }
      const canonicalNewUsageJson = JSON.stringify(adjUsageObj);
      const existingOutbox = hubDb
        .prepare(
          `select idempotency_key, project_id, run_id, job_id, attempt, source,
                  attempt_units, reassignment_units, usage_json, accounting_exception_reason
           from hub_worker_budget_outbox where idempotency_key = ?`,
        )
        .get(adjKey) as
        | {
            idempotency_key: string;
            project_id: string;
            run_id: string;
            job_id: string;
            attempt: number;
            source: string;
            attempt_units: number;
            reassignment_units: number;
            usage_json: string | null;
            accounting_exception_reason: string | null;
          }
        | undefined;
      if (existingOutbox) {
        const sameOwnerAndUnits =
          existingOutbox.project_id === job.projectId &&
          existingOutbox.run_id === job.runId &&
          existingOutbox.job_id === job.id &&
          existingOutbox.attempt === freshAtt.attempt &&
          existingOutbox.source === 'worker_usage_adjustment' &&
          Number(existingOutbox.attempt_units ?? 0) === 0 &&
          Number(existingOutbox.reassignment_units ?? 0) === 0 &&
          existingOutbox.accounting_exception_reason === null;
        let samePayload = false;
        if (sameOwnerAndUnits && existingOutbox.usage_json) {
          const parsedEx = parseJsonObjectStrict(existingOutbox.usage_json);
          if (parsedEx.ok) {
            const ex = parsedEx.value;
            const driverCompat =
              (ex.driver ?? null) === (adjUsageObj.driver ?? null) ||
              ex.driver == null ||
              adjUsageObj.driver == null;
            const modelCompat =
              (ex.model ?? null) === (adjUsageObj.model ?? null) ||
              ex.model == null ||
              adjUsageObj.model == null;
            samePayload =
              ex.inputTokens === adjUsageObj.inputTokens &&
              ex.outputTokens === adjUsageObj.outputTokens &&
              ex.cachedTokens === adjUsageObj.cachedTokens &&
              ex.cacheWriteTokens === adjUsageObj.cacheWriteTokens &&
              ex.costUsd === adjUsageObj.costUsd &&
              driverCompat &&
              modelCompat;
          }
        }
        if (!sameOwnerAndUnits || !samePayload) {
          quarantineToCommit = {
            adjKey,
            conflictKey: `adj_conflict:${job.id}:${freshAtt.attempt}:${adjKey}`,
            message: `OUTBOX_COLLISION_QUARANTINED: 调整键 '${adjKey}' 已有冲突归属或冲突载荷，已永久隔离并禁止入账。`,
          };
          throw new TekonDomainError(
            'OUTBOX_COLLISION_QUARANTINED',
            quarantineToCommit.message,
            409,
          );
        }
        enqueuedAdjustmentKeys.push(adjKey);
        return;
      }
      const ins = hubDb
        .prepare(
          `insert or ignore into hub_worker_budget_outbox (
             idempotency_key, project_id, run_id, job_id, attempt, invocation_id,
             reservation_id, source, attempt_units, reassignment_units,
             usage_json, unknown_reason, created_at, updated_at
           ) values (?, ?, ?, ?, ?, 'inv1', null, 'worker_usage_adjustment', 0, 0, ?, null, ?, ?)`,
        )
        .run(
          adjKey,
          job.projectId,
          job.runId,
          job.id,
          freshAtt.attempt,
          canonicalNewUsageJson,
          nowIso,
          nowIso,
        );
      if (ins.changes !== 1) {
        throw new TekonDomainError(
          'OUTBOX_COLLISION_QUARANTINED',
          `OUTBOX_COLLISION_QUARANTINED: 调整键 '${adjKey}' 并发写入冲突。`,
          409,
        );
      }
      enqueuedAdjustmentKeys.push(adjKey);
    };

    // Branch 1 ONLY: enqueue per-dimension adjustment outbox ONLY when baseEv is already settled AND dimension is unknown!
    if (baseEv && nextTokensJson && Number(baseEv.tokens_known) === 0) {
      assertAndEnqueueAdjustmentInTx(keys.tokensAdjKey, {
        inputTokens: input.usage!.inputTokens,
        outputTokens: input.usage!.outputTokens,
        ...(input.usage!.cachedTokens != null ? { cachedTokens: input.usage!.cachedTokens } : {}),
        ...(input.usage!.cacheWriteTokens != null
          ? { cacheWriteTokens: input.usage!.cacheWriteTokens }
          : {}),
        ...(mergedDriver ? { driver: mergedDriver } : {}),
        ...(mergedModel ? { model: mergedModel } : {}),
      });
    }
    if (baseEv && nextCostJson && Number(baseEv.cost_known) === 0) {
      assertAndEnqueueAdjustmentInTx(keys.costAdjKey, {
        costUsd: input.usage!.costUsd,
        ...(mergedDriver ? { driver: mergedDriver } : {}),
        ...(mergedModel ? { model: mergedModel } : {}),
      });
    }
  });
  try {
    hubTx.immediate();
  } catch (err) {
    // Commit quarantine seal in its OWN independent transaction AFTER rollback so the seal is durable!
    if (quarantineToCommit !== null) {
      const q = quarantineToCommit as { adjKey: string; conflictKey: string; message: string };
      hubDb
        .transaction(() => {
          hubDb
            .prepare(
              `insert or ignore into hub_worker_outbox_quarantined_keys (
                 idempotency_key, conflict_key, detected_at
               ) values (?, ?, ?)`,
            )
            .run(q.adjKey, q.conflictKey, nowIso);
        })
        .immediate();
    }
    throw err;
  }

  // Immediately settle enqueued adjustment outbox rows into Project DB (Branch 1 only)
  if (projectDb && baseEv && enqueuedAdjustmentKeys.length > 0) {
    for (const adjKey of enqueuedAdjustmentKeys) {
      const dim: 'tokens' | 'cost' = adjKey === keys.tokensAdjKey ? 'tokens' : 'cost';
      const quarantinedNow = hubDb
        .prepare('select 1 from hub_worker_outbox_quarantined_keys where idempotency_key = ?')
        .get(adjKey);
      if (quarantinedNow) continue;
      const outboxRow = hubDb
        .prepare(
          `select project_id, run_id, job_id, attempt, source, usage_json, accounting_exception_reason
           from hub_worker_budget_outbox where idempotency_key = ?`,
        )
        .get(adjKey) as
        | {
            project_id: string;
            run_id: string;
            job_id: string;
            attempt: number;
            source: string;
            usage_json: string | null;
            accounting_exception_reason: string | null;
          }
        | undefined;
      if (
        !outboxRow?.usage_json ||
        outboxRow.accounting_exception_reason !== null ||
        outboxRow.project_id !== job.projectId ||
        outboxRow.run_id !== job.runId ||
        outboxRow.job_id !== job.id ||
        outboxRow.attempt !== att.attempt ||
        outboxRow.source !== 'worker_usage_adjustment'
      ) {
        continue;
      }
      const usageParsed = parseJsonObjectStrict(outboxRow.usage_json);
      if (!usageParsed.ok) continue;
      const res = settleRunBudgetEvent(projectDb, {
        runId: job.runId,
        idempotencyKey: adjKey,
        source: 'worker_usage_adjustment',
        workerJobId: job.id,
        workerAttempt: att.attempt,
        invocationId: 'inv1',
        baseIdempotencyKey: keys.execKey,
        resolvedDimension: dim,
        sharedEffectivePricing: { driver: committedPricing.driver, model: committedPricing.model },
        attemptUnits: 0,
        reassignmentUnits: 0,
        usage: usageParsed.value as {
          inputTokens?: number | null;
          outputTokens?: number | null;
          cachedTokens?: number | null;
          cacheWriteTokens?: number | null;
          costUsd?: number | null;
          driver?: string | null;
          model?: string | null;
        },
        nowIso,
      });
      if (res.runFound !== false) {
        const markUpd = hubDb
          .prepare(
            `update hub_worker_budget_outbox
             set settled_at = ?,
                 notification_id = coalesce(notification_id, ?),
                 notification_pending = case when ? = 1 then 1 else notification_pending end,
                 updated_at = ?
             where idempotency_key = ? and accounting_exception_reason is null
               and job_id = ? and attempt = ?
               and not exists (
                 select 1 from hub_worker_outbox_quarantined_keys q
                 where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
               )`,
          )
          .run(
            nowIso,
            res.tripNotification?.kind === 'present' ? res.tripNotification.notification.id : null,
            res.tripNotification?.kind === 'present' && res.tripNotification.deliveredAt === null
              ? 1
              : 0,
            nowIso,
            adjKey,
            job.id,
            att.attempt,
          );
        if (markUpd.changes !== 1) {
          throw new TekonDomainError(
            'OUTBOX_SETTLE_CAS_FAILED',
            `OUTBOX_SETTLE_CAS_FAILED: 无法标记调整出箱 '${adjKey}' 已结算。`,
            409,
          );
        }
      }
    }
  }

  return {
    ok: true,
    stopAckPersisted: true,
    physicalExitVerified: input.physicalExitVerified,
    enqueuedAdjustmentKeys,
  };
}

/**
 * Protected read-only observation snapshot of a single Worker job attempt for explicit
 * operator exit / legacy confirmation (`tekon worker show-attempt` & RPC `worker.getAttemptSnapshot`). (MF-05)
 */
export function getWorkerAttemptObservationSnapshot(
  hubDb: TekonDatabase,
  input: {
    jobId: string;
    attempt: number;
    actor: HubPrincipal;
  },
): {
  jobId: string;
  projectId: string;
  runId: string;
  nodeId: string;
  attempt: number;
  currentJobAttempt: number;
  attemptStatus: string;
  leaseId: string | null;
  workerId: string | null;
  executed: number | null;
  stopRequestedGeneration: number | null;
  stopAckedGeneration: number | null;
  stopExitVerified: boolean;
  operatorExitAckedAt: string | null;
  legacyMigrated: boolean;
} {
  if (input.actor.kind === 'worker' || !hasScope(input.actor, 'operate')) {
    throw new TekonDomainError('FORBIDDEN', '需要 operate 或更高权限读取尝试观察快照。', 403);
  }
  const job = readWorkerJobLifecycleProjection(hubDb, input.jobId);
  if (!job) {
    throw new TekonDomainError('WORKER_JOB_NOT_FOUND', `找不到任务 '${input.jobId}'。`, 404);
  }
  if (!canAccessProject(input.actor, job.projectId)) {
    throw new TekonDomainError('FORBIDDEN', '无权访问该项目下的远端任务快照。', 403);
  }
  const att = readWorkerJobAttempt(hubDb, input.jobId, input.attempt);
  if (!att) {
    throw new TekonDomainError(
      'WORKER_ATTEMPT_NOT_FOUND',
      `找不到任务 '${input.jobId}' 的第 ${input.attempt} 次尝试。`,
      404,
    );
  }
  return {
    jobId: job.id,
    projectId: job.projectId,
    runId: job.runId,
    nodeId: job.nodeId,
    attempt: att.attempt,
    currentJobAttempt: job.attempt,
    attemptStatus: att.attempt < job.attempt ? 'superseded' : job.status,
    leaseId: att.lease_id ?? null,
    workerId: att.worker_id ?? null,
    executed: att.executed ?? null,
    stopRequestedGeneration: att.stop_requested_generation ?? null,
    stopAckedGeneration: att.stop_acked_generation ?? null,
    stopExitVerified: att.stop_exit_verified === 1,
    operatorExitAckedAt: att.operator_exit_acked_at ?? null,
    legacyMigrated: att.legacy_migrated === 1,
  };
}

/**
 * Shared Project-side convergence helper clearing `manual_exit_isolation` and `manual_worker`
 * ownership strictly for the exact `(runId, nodeId, jobId)` after verified operator exit ack. (MF-05)
 */
export function convergeProjectManualExitIsolation(
  projectDb: TekonDatabase,
  input: {
    runId: string;
    nodeId: string;
    jobId: string;
    nowIso?: string;
  },
): { updated: boolean } {
  const ts = input.nowIso ?? new Date().toISOString();
  // Strictly require exact active manual_worker owner match so an older Job ack can NEVER clear a newer Job's isolation! (MF-05)
  const upd = projectDb
    .prepare(
      `update nodes
       set manual_exit_isolation = 0,
           active_owner_kind = null,
           active_owner_id = null,
           updated_at = ?
       where id = ? and run_id = ?
         and active_owner_kind = 'manual_worker' and active_owner_id = ?`,
    )
    .run(ts, input.nodeId, input.runId, input.jobId);
  return { updated: upd.changes > 0 };
}

/**
 * Operator acknowledgment of physical process exit on an unsandboxed host worker (`worker.acknowledgeAttemptExit`).
 */
export function acknowledgeWorkerAttemptExit(
  hubDb: TekonDatabase,
  input: {
    jobId: string;
    attempt: number;
    actor: HubPrincipal;
    reason: string;
    expectedLeaseId?: string | null;
    expectedStatus?: string;
    expectedStopGeneration?: number | null;
    nowIso?: string;
  },
): WorkerJobAttemptRow {
  if (input.actor.kind === 'worker' || !hasScope(input.actor, 'operate')) {
    throw new TekonDomainError('FORBIDDEN', '需要 operate 或更高权限确认进程退出。', 403);
  }
  const safeReason = input.reason?.trim() ?? '';
  if (!safeReason || safeReason.length > 500) {
    throw new TekonDomainError('INVALID_REASON', '必须提供 1..500 字符的书面确认理由。', 400);
  }
  const nowIso = input.nowIso ?? new Date().toISOString();
  const tx = hubDb.transaction(() => {
    const job = readWorkerJobLifecycleProjection(hubDb, input.jobId);
    if (!job) throw new TekonDomainError('WORKER_JOB_NOT_FOUND', `找不到任务 '${input.jobId}'。`, 404);
    if (!canAccessProject(input.actor, job.projectId)) {
      throw new TekonDomainError('FORBIDDEN', '无权操作该项目下的远端任务。', 403);
    }
    const att = readWorkerJobAttempt(hubDb, input.jobId, input.attempt);
    if (!att) {
      throw new TekonDomainError('WORKER_ATTEMPT_NOT_FOUND', `找不到任务 '${input.jobId}' 的第 ${input.attempt} 次尝试。`, 404);
    }
    if (
      att.attempt === job.attempt &&
      (job.status === 'queued' || job.status === 'leased' || job.status === 'running')
    ) {
      throw new TekonDomainError(
        'CANNOT_ACK_ACTIVE_ATTEMPT',
        'CANNOT_ACK_ACTIVE_ATTEMPT: 排队中或活跃执行中的尝试禁止提前人工确认退出。',
        409,
      );
    }
    if (
      input.expectedStatus === undefined ||
      input.expectedLeaseId === undefined ||
      input.expectedStopGeneration === undefined
    ) {
      throw new TekonDomainError(
        'ATTEMPT_SNAPSHOT_REQUIRED',
        'ATTEMPT_SNAPSHOT_REQUIRED: 人工确认进程退出必须提交完整观察快照 (expectedStatus, expectedLeaseId, expectedStopGeneration)。',
        400,
      );
    }
    const actualAttemptStatus = att.attempt < job.attempt ? 'superseded' : job.status;
    if (actualAttemptStatus !== input.expectedStatus) {
      throw new TekonDomainError(
        'ATTEMPT_SNAPSHOT_MISMATCH',
        `ATTEMPT_SNAPSHOT_MISMATCH: 尝试状态已变化（期望 '${input.expectedStatus}'，实际 '${actualAttemptStatus}'）。`,
        409,
      );
    }
    if ((att.lease_id ?? null) !== input.expectedLeaseId) {
      throw new TekonDomainError(
        'ATTEMPT_SNAPSHOT_MISMATCH',
        `ATTEMPT_SNAPSHOT_MISMATCH: 尝试租约已变化。`,
        409,
      );
    }
    if ((att.stop_requested_generation ?? null) !== input.expectedStopGeneration) {
      throw new TekonDomainError(
        'ATTEMPT_SNAPSHOT_MISMATCH',
        `ATTEMPT_SNAPSHOT_MISMATCH: 停止代次已变化（期望 ${input.expectedStopGeneration ?? 'null'}，实际 ${att.stop_requested_generation ?? 'null'}）。`,
        409,
      );
    }
    // Strictly keep operator confirmation in `operator_exit_acked_at` — NEVER forge machine `stop_exit_verified = 1`! (Closes C-MF-09!)
    hubDb
      .prepare(
        `update hub_worker_job_attempts
         set operator_exit_acked_at = coalesce(operator_exit_acked_at, ?),
             updated_at = ?
         where job_id = ? and attempt = ?`,
      )
      .run(nowIso, nowIso, input.jobId, input.attempt);

    appendHubAuditEvent(hubDb, {
      type: 'hub.worker.attempt_exit_acknowledged',
      principalId: input.actor.id,
      principalKind: input.actor.kind,
      projectId: job.projectId,
      payload: {
        jobId: input.jobId,
        runId: job.runId,
        attempt: input.attempt,
        reason: safeReason,
      },
    });
    return readWorkerJobAttempt(hubDb, input.jobId, input.attempt)!;
  });
  return tx.immediate();
}

/**
 * Operator acknowledgment of a legacy v5 migrated attempt whose pre-upgrade state could not be proven (`worker.acknowledgeLegacyAttempt`).
 */
export function acknowledgeLegacyWorkerAttempt(
  hubDb: TekonDatabase,
  input: {
    jobId: string;
    attempt: number;
    actor: HubPrincipal;
    reason: string;
    expectedLeaseId?: string | null;
    expectedStatus?: string;
    nowIso?: string;
  },
): WorkerJobAttemptRow {
  // Align scope with Web contract (`operate`! Closes C-MF-09!)
  if (input.actor.kind === 'worker' || !hasScope(input.actor, 'operate')) {
    throw new TekonDomainError('FORBIDDEN', '需要 operate 或更高权限确认历史迁移尝试。', 403);
  }
  const safeReason = input.reason?.trim() ?? '';
  if (!safeReason || safeReason.length > 500) {
    throw new TekonDomainError('INVALID_REASON', '必须提供 1..500 字符的书面确认理由。', 400);
  }
  const nowIso = input.nowIso ?? new Date().toISOString();
  const tx = hubDb.transaction(() => {
    const job = readWorkerJobLifecycleProjection(hubDb, input.jobId);
    if (!job) throw new TekonDomainError('WORKER_JOB_NOT_FOUND', `找不到任务 '${input.jobId}'。`, 404);
    if (!canAccessProject(input.actor, job.projectId)) {
      throw new TekonDomainError('FORBIDDEN', '无权操作该项目下的远端任务。', 403);
    }
    const att = readWorkerJobAttempt(hubDb, input.jobId, input.attempt);
    if (!att || att.legacy_migrated !== 1) {
      throw new TekonDomainError('NOT_LEGACY_ATTEMPT', '目标尝试不属于待确认的 v5 历史迁移记录。', 409);
    }
    if (
      att.attempt === job.attempt &&
      (job.status === 'queued' || job.status === 'leased' || job.status === 'running')
    ) {
      throw new TekonDomainError(
        'CANNOT_ACK_ACTIVE_ATTEMPT',
        'CANNOT_ACK_ACTIVE_ATTEMPT: 排队中或活跃执行中的历史尝试禁止确认。',
        409,
      );
    }
    if (input.expectedStatus !== undefined && job.status !== input.expectedStatus) {
      throw new TekonDomainError(
        'ATTEMPT_SNAPSHOT_MISMATCH',
        `ATTEMPT_SNAPSHOT_MISMATCH: 任务状态已变化（期望 '${input.expectedStatus}'，实际 '${job.status}'）。`,
        409,
      );
    }
    if (input.expectedLeaseId !== undefined && (att.lease_id ?? null) !== input.expectedLeaseId) {
      throw new TekonDomainError(
        'ATTEMPT_SNAPSHOT_MISMATCH',
        'ATTEMPT_SNAPSHOT_MISMATCH: 历史尝试租约已变化。',
        409,
      );
    }
    // Keep legacy accounting ack strictly separate from physical exit verification (closes A-MF-18 / C-MF-09!)
    hubDb
      .prepare(
        `update hub_worker_job_attempts
         set legacy_ack_at = coalesce(legacy_ack_at, ?),
             updated_at = ?
         where job_id = ? and attempt = ?`,
      )
      .run(nowIso, nowIso, input.jobId, input.attempt);

    appendHubAuditEvent(hubDb, {
      type: 'hub.worker.legacy_attempt_acknowledged',
      principalId: input.actor.id,
      principalKind: input.actor.kind,
      projectId: job.projectId,
      payload: {
        jobId: input.jobId,
        runId: job.runId,
        attempt: input.attempt,
        reason: safeReason,
      },
    });
    return readWorkerJobAttempt(hubDb, input.jobId, input.attempt)!;
  });
  return tx.immediate();
}

/**
 * Operator resolution of a permanent accounting exception on `hub_worker_budget_outbox` (`worker.acknowledgeAccountingException`).
 */
export function acknowledgeWorkerAccountingException(
  hubDb: TekonDatabase,
  input: {
    idempotencyKey: string;
    actor: HubPrincipal;
    reason: string;
    expectedExceptionReason: string;
    nowIso?: string;
  },
): { idempotencyKey: string; ackedAt: string } {
  if (input.actor.kind === 'worker' || !hasScope(input.actor, 'admin')) {
    throw new TekonDomainError('FORBIDDEN', '需要 admin 权限核销永久账务异常。', 403);
  }
  const safeReason = input.reason?.trim() ?? '';
  if (!safeReason || safeReason.length > 500) {
    throw new TekonDomainError('INVALID_REASON', '必须提供 1..500 字符的书面核销理由。', 400);
  }
  const expectedExReason = input.expectedExceptionReason?.trim() ?? '';
  if (!expectedExReason) {
    throw new TekonDomainError(
      'EXPECTED_EXCEPTION_REASON_REQUIRED',
      'EXPECTED_EXCEPTION_REASON_REQUIRED: 核销永久账务异常必须提供操作者观察到的 expectedExceptionReason 快照。',
      400,
    );
  }
  const nowIso = input.nowIso ?? new Date().toISOString();
  const tx = hubDb.transaction(() => {
    const row = hubDb
      .prepare(
        `select rowid, idempotency_key, project_id, run_id, job_id, attempt, invocation_id,
                reservation_id, source, accounting_exception_reason, accounting_exception_acked_at
         from hub_worker_budget_outbox
         where idempotency_key = ?`,
      )
      .get(input.idempotencyKey) as
      | {
          rowid: number;
          idempotency_key: string;
          project_id: string;
          run_id: string;
          job_id: string;
          attempt: number;
          invocation_id: string | null;
          reservation_id: string | null;
          source: string;
          accounting_exception_reason: string | null;
          accounting_exception_acked_at: string | null;
        }
      | undefined;
    if (!row) {
      throw new TekonDomainError('OUTBOX_NOT_FOUND', `找不到出箱记录 '${input.idempotencyKey}'。`, 404);
    }
    if (!canAccessProject(input.actor, row.project_id)) {
      throw new TekonDomainError('FORBIDDEN', '无权操作该项目下的账务异常记录。', 403);
    }
    // Check cross-target identity collision AND quarantine table FIRST — before idempotent replay! (Closes C4-MF-16!)
    if (isCrossTargetCollisionRow(hubDb, row)) {
      throw new TekonDomainError(
        'OUTBOX_QUARANTINED',
        `OUTBOX_QUARANTINED: 出箱记录 '${row.idempotency_key}' 存在跨目标身份冲突，禁止核销。`,
        409,
      );
    }
    const quarantined = hubDb
      .prepare('select 1 from hub_worker_outbox_quarantined_keys where idempotency_key = ?')
      .get(row.idempotency_key);
    if (quarantined) {
      throw new TekonDomainError(
        'OUTBOX_QUARANTINED',
        `OUTBOX_QUARANTINED: 出箱记录 '${row.idempotency_key}' 已被永久碰撞隔离，禁止核销。`,
        409,
      );
    }
    if (!row.accounting_exception_reason) {
      throw new TekonDomainError('NOT_ACCOUNTING_EXCEPTION', '该出箱记录未处于永久账务异常状态。', 409);
    }
    if (row.accounting_exception_reason !== expectedExReason) {
      throw new TekonDomainError(
        'ACCOUNTING_EXCEPTION_REASON_MISMATCH',
        `ACCOUNTING_EXCEPTION_REASON_MISMATCH: 期望异常原因 '${expectedExReason}'，实际为 '${row.accounting_exception_reason}'。`,
        409,
      );
    }
    // Preserve first operator audit record idempotently (ONLY after quarantine & exception check passed!)
    if (row.accounting_exception_acked_at) {
      return { idempotencyKey: row.idempotency_key, ackedAt: row.accounting_exception_acked_at };
    }
    const upd = hubDb
      .prepare(
        `update hub_worker_budget_outbox
         set accounting_exception_acked_at = ?,
             accounting_exception_acked_by = ?,
             accounting_exception_acked_by_kind = ?,
             accounting_exception_ack_reason = ?,
             updated_at = ?
         where idempotency_key = ?
           and accounting_exception_reason = ?
           and accounting_exception_acked_at is null
           and not exists (
             select 1 from hub_worker_outbox_quarantined_keys q
             where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
           )`,
      )
      .run(
        nowIso,
        input.actor.id,
        input.actor.kind,
        safeReason,
        nowIso,
        input.idempotencyKey,
        row.accounting_exception_reason,
      );
    if (upd.changes !== 1) {
      throw new TekonDomainError(
        'OUTBOX_QUARANTINED_OR_CONFLICT',
        '该出箱记录已被永久隔离或状态已变化，无法核销。',
        409,
      );
    }
    appendHubAuditEvent(hubDb, {
      type: 'hub.worker.accounting_exception_acknowledged',
      principalId: input.actor.id,
      principalKind: input.actor.kind,
      projectId: row.project_id,
      payload: {
        idempotencyKey: row.idempotency_key,
        runId: row.run_id,
        jobId: row.job_id,
        attempt: row.attempt,
        exceptionReason: row.accounting_exception_reason,
        reason: safeReason,
      },
    });
    return { idempotencyKey: row.idempotency_key, ackedAt: nowIso };
  });
  return tx.immediate();
}

/**
 * Verifies that ALL attempts (`1..job.attempt`) and reassign intents for a job have settled budget
 * and verified physical exits (read-only predicate for `passed` / `retryNode` / `reworkFromNode` / `task.resume`).
 */
export function verifyAllJobAttemptsBudgetSettledReadOnly(
  hubDb: TekonDatabase,
  projectDb: TekonDatabase,
  jobId: string,
  options?: {
    requirePhysicalExitVerified?: boolean;
    allowAccountingExceptionAck?: boolean;
  },
): { ok: true } | { ok: false; code: string; reason: string } {
  const rawRow = hubDb
    .prepare('select * from hub_worker_jobs where id = ?')
    .get(jobId) as Record<string, unknown> | undefined;
  if (!rawRow) {
    return {
      ok: false,
      code: 'WORKER_JOB_NOT_FOUND',
      reason: `找不到远端任务 '${jobId}'，无法证明账务结清。`,
    };
  }
  const job = toBudgetJobIdentity(rawRow);
  if (
    !job.legacyMigrated &&
    job.managedBy === 'manual' &&
    job.jobKind === 'node_exec' &&
    job.ownerWorkspaceDbId === null &&
    job.workspaceDbId === null &&
    !job.payloadCorrupt &&
    job.standaloneManualFlag
  ) {
    return { ok: true };
  }

  // Pending classification records block settlement proof
  const pendingClass = hubDb
    .prepare(
      'select idempotency_key from hub_worker_pending_classification_accounting where job_id = ? and resolved_at is null limit 1',
    )
    .get(jobId) as { idempotency_key: string } | undefined;
  if (pendingClass) {
    return {
      ok: false,
      code: 'WORKER_BUDGET_SETTLEMENT_PENDING',
      reason: `任务 '${jobId}' 存在未决的分类账务记录 (${pendingClass.idempotency_key})。`,
    };
  }

  // Unsettled or accounting-exception outbox rows block proof
  const outboxRows = hubDb
    .prepare(
      `select idempotency_key, settled_at, accounting_exception_reason, accounting_exception_acked_at
       from hub_worker_budget_outbox
       where job_id = ?`,
    )
    .all(jobId) as Array<{
    idempotency_key: string;
    settled_at: string | null;
    accounting_exception_reason: string | null;
    accounting_exception_acked_at: string | null;
  }>;
  for (const r of outboxRows) {
    if (r.accounting_exception_reason) {
      if (!options?.allowAccountingExceptionAck || !r.accounting_exception_acked_at) {
        return {
          ok: false,
          code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
          reason: `任务 '${jobId}' 存在永久账务异常 (${r.idempotency_key}: ${r.accounting_exception_reason})。`,
        };
      }
      continue;
    }
    if (!r.settled_at) {
      return {
        ok: false,
        code: 'WORKER_BUDGET_SETTLEMENT_PENDING',
        reason: `任务 '${jobId}' 存在未结算的预算出箱 (${r.idempotency_key})。`,
      };
    }
  }

  // Check active reservations in Project DB for this job
  const activeRes = projectDb
    .prepare('select id from run_budget_reservations where worker_job_id = ? limit 1')
    .get(jobId) as { id: string } | undefined;
  if (activeRes) {
    return {
      ok: false,
      code: 'WORKER_BUDGET_RESERVATION_ACTIVE',
      reason: `任务 '${jobId}' 仍有活跃预算预留 (${activeRes.id})。`,
    };
  }

  // Verify attempt continuity 1..job.attempt AND positive Project DB settlement/release proofs (closes A-MF-08!)
  const attempts = hubDb
    .prepare('select * from hub_worker_job_attempts where job_id = ? order by attempt asc')
    .all(jobId) as WorkerJobAttemptRow[];
  const attemptsByNum = new Map<number, WorkerJobAttemptRow>();
  for (const att of attempts) {
    attemptsByNum.set(att.attempt, att);
  }
  const jobMaxAttempt = Number(rawRow.attempt ?? 1);
  for (let a = 1; a <= jobMaxAttempt; a += 1) {
    const att = attemptsByNum.get(a);
    if (!att) {
      return {
        ok: false,
        code: 'WORKER_ATTEMPT_RECORD_MISSING',
        reason: `任务 '${jobId}' 缺失第 ${a} 次尝试审计记录。`,
      };
    }
    if (att.legacy_migrated === 1 && !att.legacy_ack_at && att.executed === null) {
      return {
        ok: false,
        code: 'LEGACY_ATTEMPT_ACK_REQUIRED',
        reason: `任务 '${jobId}' 第 ${att.attempt} 次历史尝试需管理员确认后才可继续。`,
      };
    }
    if (att.executed === null && att.legacy_migrated !== 1) {
      return {
        ok: false,
        code: 'WORKER_EXECUTION_FACT_UNKNOWN',
        reason: `任务 '${jobId}' 第 ${a} 次尝试执行状态未知 (executed=null)，需核查后继续。`,
      };
    }
    const keys = buildCanonicalExecAttemptKeys(jobId, a);
    if (att.executed === 1) {
      const baseEv = projectDb
        .prepare(
          `select source, tokens, cost_usd, tokens_known, cost_known, reserved_driver
           from run_budget_events where idempotency_key = ?`,
        )
        .get(keys.execKey) as
        | {
            source: string;
            tokens: number;
            cost_usd: number;
            tokens_known: number;
            cost_known: number;
            reserved_driver: string | null;
          }
        | undefined;
      if (!baseEv) {
        return {
          ok: false,
          code: 'WORKER_EXECUTION_EVENT_MISSING',
          reason: `任务 '${jobId}' 第 ${a} 次已执行尝试缺失项目库账务事件 (${keys.execKey})。`,
        };
      }
      // Strictly validate base event source (rejects foreign/planning events! A5-MF-07)
      if (!isWorkerBudgetEventSource(baseEv.source)) {
        return {
          ok: false,
          code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
          reason: `任务 '${jobId}' 第 ${a} 次尝试基础账务事件来源异常 (source=${baseEv.source})。`,
        };
      }
      // Execution and release proofs MUST be mutually exclusive!
      const conflictRel = projectDb
        .prepare('select 1 from run_budget_releases where reservation_id = ?')
        .get(keys.execResId);
      if (conflictRel) {
        return {
          ok: false,
          code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
          reason: `任务 '${jobId}' 第 ${a} 次尝试同时存在执行账务事件与释放证明 (${keys.execResId})。`,
        };
      }
      // Resolve effective driver for Claude cached-token semantics (consistent with settleRunBudgetEvent!)
      let effDriver: string | null = baseEv.reserved_driver ?? (typeof rawRow.driver === 'string' ? rawRow.driver : null);
      if (!effDriver && att.stop_acked_pricing_json) {
        const pp = parseJsonObjectStrict(att.stop_acked_pricing_json);
        if (pp.ok && typeof pp.value.driver === 'string') {
          effDriver = pp.value.driver;
        }
      }
      const adjTok = projectDb
        .prepare('select tokens, reserved_model from run_budget_events where idempotency_key = ?')
        .get(keys.tokensAdjKey) as { tokens: number; reserved_model: string | null } | undefined;
      let frozenModelForAtt: string | null = null;
      if (att.stop_acked_pricing_json) {
        const ppM = parseJsonObjectStrict(att.stop_acked_pricing_json);
        if (ppM.ok && typeof ppM.value.model === 'string' && ppM.value.model.trim()) {
          frozenModelForAtt = ppM.value.model.trim();
        }
      }
      if (adjTok && frozenModelForAtt && adjTok.reserved_model && adjTok.reserved_model !== frozenModelForAtt) {
        return {
          ok: false,
          code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
          reason: `任务 '${jobId}' 第 ${a} 次尝试 tokens 调整模型 (${adjTok.reserved_model}) 与冻结模型 (${frozenModelForAtt}) 冲突。`,
        };
      }
      if (!att.stop_acked_tokens_json && adjTok) {
        return {
          ok: false,
          code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
          reason: `任务 '${jobId}' 第 ${a} 次尝试存在无对应冻结补报的 tokens 调整事件 (${keys.tokensAdjKey})。`,
        };
      }
      if (att.stop_acked_tokens_json) {
        const parsedTok = parseJsonObjectStrict(att.stop_acked_tokens_json);
        const tokCalc = parsedTok.ok ? computeCanonicalUsageTokens(effDriver, parsedTok.value) : null;
        const expectedTok = tokCalc?.ok ? tokCalc.tokens : null;
        if (expectedTok === null) {
          return {
            ok: false,
            code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
            reason: `任务 '${jobId}' 第 ${a} 次尝试冻结 tokens 载荷损坏或溢出。`,
          };
        }
        if (Number(baseEv.tokens_known) === 1) {
          if (adjTok) {
            return {
              ok: false,
              code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
              reason: `任务 '${jobId}' 第 ${a} 次尝试基础 tokens 已确知但存在多余调整事件。`,
            };
          }
          if (Number(baseEv.tokens) !== expectedTok) {
            return {
              ok: false,
              code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
              reason: `任务 '${jobId}' 第 ${a} 次尝试冻结 tokens (${expectedTok}) 与基础事件 (${baseEv.tokens}) 冲突。`,
            };
          }
        } else {
          if (!adjTok) {
            return {
              ok: false,
              code: 'WORKER_ADJUSTMENT_SETTLEMENT_PENDING',
              reason: `任务 '${jobId}' 第 ${a} 次尝试的 tokens 补报调整尚未落入项目账本。`,
            };
          }
          if (Number(baseEv.tokens) + Number(adjTok.tokens) !== expectedTok) {
            return {
              ok: false,
              code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
              reason: `任务 '${jobId}' 第 ${a} 次尝试累计 tokens (${Number(baseEv.tokens) + Number(adjTok.tokens)}) 与冻结补报值 (${expectedTok}) 冲突。`,
            };
          }
        }
      }
      const adjCost = projectDb
        .prepare('select cost_usd, reserved_model from run_budget_events where idempotency_key = ?')
        .get(keys.costAdjKey) as { cost_usd: number; reserved_model: string | null } | undefined;
      if (adjCost && frozenModelForAtt && adjCost.reserved_model && adjCost.reserved_model !== frozenModelForAtt) {
        return {
          ok: false,
          code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
          reason: `任务 '${jobId}' 第 ${a} 次尝试费用调整模型 (${adjCost.reserved_model}) 与冻结模型 (${frozenModelForAtt}) 冲突。`,
        };
      }
      if (!att.stop_acked_cost_json && adjCost) {
        return {
          ok: false,
          code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
          reason: `任务 '${jobId}' 第 ${a} 次尝试存在无对应冻结补报的费用调整事件 (${keys.costAdjKey})。`,
        };
      }
      if (att.stop_acked_cost_json) {
        const parsedCost = parseJsonObjectStrict(att.stop_acked_cost_json);
        const expectedCost =
          parsedCost.ok && typeof parsedCost.value.costUsd === 'number' && Number.isFinite(parsedCost.value.costUsd)
            ? parsedCost.value.costUsd
            : null;
        if (expectedCost === null) {
          return {
            ok: false,
            code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
            reason: `任务 '${jobId}' 第 ${a} 次尝试冻结费用载荷损坏。`,
          };
        }
        if (Number(baseEv.cost_known) === 1) {
          if (adjCost) {
            return {
              ok: false,
              code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
              reason: `任务 '${jobId}' 第 ${a} 次尝试基础费用已确知但存在多余调整事件。`,
            };
          }
          if (Math.abs(Number(baseEv.cost_usd) - expectedCost) > 1e-6) {
            return {
              ok: false,
              code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
              reason: `任务 '${jobId}' 第 ${a} 次尝试冻结费用 (${expectedCost}) 与基础事件 (${baseEv.cost_usd}) 冲突。`,
            };
          }
        } else {
          if (!adjCost) {
            return {
              ok: false,
              code: 'WORKER_ADJUSTMENT_SETTLEMENT_PENDING',
              reason: `任务 '${jobId}' 第 ${a} 次尝试的 cost 补报调整尚未落入项目账本。`,
            };
          }
          if (Math.abs(Number(baseEv.cost_usd) + Number(adjCost.cost_usd) - expectedCost) > 1e-6) {
            return {
              ok: false,
              code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
              reason: `任务 '${jobId}' 第 ${a} 次尝试累计费用 (${Number(baseEv.cost_usd) + Number(adjCost.cost_usd)}) 与冻结费用 (${expectedCost}) 冲突。`,
            };
          }
        }
      }
    } else if (att.executed === 0 && (att.reservation_state ?? 0) >= 1) {
      // Strictly verify release proof belongs to THIS exact (jobId, attempt, invocation_id='inv1')! (A5-MF-07)
      const relEv = projectDb
        .prepare(
          `select worker_job_id, worker_attempt, invocation_id from run_budget_releases where reservation_id = ?`,
        )
        .get(keys.execResId) as
        | { worker_job_id: string | null; worker_attempt: number | null; invocation_id: string | null }
        | undefined;
      if (
        !relEv ||
        relEv.worker_job_id !== jobId ||
        Number(relEv.worker_attempt ?? -1) !== a ||
        relEv.invocation_id !== 'inv1'
      ) {
        return {
          ok: false,
          code: 'WORKER_RELEASE_PROOF_MISSING',
          reason: `任务 '${jobId}' 第 ${a} 次未启动尝试缺失项目库精确释放证明 (${keys.execResId})。`,
        };
      }
      const conflictExec = projectDb
        .prepare('select 1 from run_budget_events where idempotency_key = ?')
        .get(keys.execKey);
      if (conflictExec) {
        return {
          ok: false,
          code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
          reason: `任务 '${jobId}' 第 ${a} 次未启动尝试存在矛盾执行事件 (${keys.execKey})。`,
        };
      }
    } else if (att.executed === 0 && (att.reservation_state ?? 0) === 0) {
      // Reject dispatched unexecuted zero-res attempt (checking irreversible ever_dispatch_admitted!) unless a matching release proof exists! (A5-MF-07)
      const wasEverDispatched =
        Number(att.ever_dispatch_admitted ?? 0) === 1 ||
        Number(att.dispatch_admitted ?? 0) === 1 ||
        (a === jobMaxAttempt && Number(rawRow.dispatch_admitted ?? 0) === 1);
      if (wasEverDispatched && !att.operator_exit_acked_at) {
        const relCheck = projectDb
          .prepare(
            `select 1 from run_budget_releases
             where reservation_id = ? and worker_job_id = ? and worker_attempt = ? and invocation_id = 'inv1'`,
          )
          .get(keys.execResId, jobId, a);
        if (!relCheck) {
          return {
            ok: false,
            code: 'WORKER_RELEASE_PROOF_MISSING',
            reason: `任务 '${jobId}' 第 ${a} 次已派发零预留尝试缺少释放证明或人工确认。`,
          };
        }
      }
      const conflictExec = projectDb
        .prepare('select 1 from run_budget_events where idempotency_key = ?')
        .get(keys.execKey);
      if (conflictExec) {
        return {
          ok: false,
          code: 'WORKER_BUDGET_ACCOUNTING_EXCEPTION',
          reason: `任务 '${jobId}' 第 ${a} 次零预留未启动尝试存在矛盾执行事件 (${keys.execKey})。`,
        };
      }
    }
    if (a >= 2) {
      const reassignEv = projectDb
        .prepare('select 1 from run_budget_events where idempotency_key = ?')
        .get(`worker_reassign:${jobId}:${a}`);
      if (!reassignEv) {
        return {
          ok: false,
          code: 'WORKER_REASSIGN_EVENT_MISSING',
          reason: `任务 '${jobId}' 第 ${a} 次改派缺失项目库改派账务事件。`,
        };
      }
    }
    // Require verified physical/operator exit proof on ALL executed or execution-unknown attempts
    // (no blanket normal-terminal exemption; clean /complete persists stop_exit_verified=1! C5-MF-02)
    if (
      options?.requirePhysicalExitVerified &&
      att.executed !== 0 &&
      att.stop_exit_verified !== 1 &&
      !att.operator_exit_acked_at
    ) {
      const leaseExp = typeof rawRow.lease_expires_at === 'string' ? rawRow.lease_expires_at : null;
      const isOnlineStopInFlight =
        a === jobMaxAttempt &&
        att.stop_requested_generation !== null &&
        att.stop_acked_generation !== att.stop_requested_generation &&
        (rawRow.status === 'running' || rawRow.status === 'cancelled') &&
        leaseExp !== null &&
        Date.parse(leaseExp) > Date.now();
      return {
        ok: false,
        code: isOnlineStopInFlight ? 'REMOTE_STOP_IN_FLIGHT' : 'WORKER_PROCESS_EXIT_UNVERIFIED',
        reason: isOnlineStopInFlight
          ? `任务 '${jobId}' 第 ${att.attempt} 次尝试停止指令仍在途且租约有效，需等待 Worker 确认退出。`
          : `任务 '${jobId}' 第 ${att.attempt} 次已执行尝试缺少物理退出或人工确认证明。`,
      };
    }
  }

  // Verify no pending reassign intents AND all aborted stage-2 reassign intents have release proof! (A4-MF-06)
  const pendingReassign = hubDb
    .prepare(
      `select reservation_id from hub_worker_reassign_intents where job_id = ? and status = 'pending' limit 1`,
    )
    .get(jobId) as { reservation_id: string } | undefined;
  if (pendingReassign) {
    return {
      ok: false,
      code: 'WORKER_REASSIGN_INTENT_PENDING',
      reason: `任务 '${jobId}' 存在未决的改派意图 (${pendingReassign.reservation_id})。`,
    };
  }
  const abortedStage2Intents = hubDb
    .prepare(
      `select reservation_id, next_attempt from hub_worker_reassign_intents
       where job_id = ? and status = 'aborted' and reservation_state = 2`,
    )
    .all(jobId) as Array<{ reservation_id: string; next_attempt: number }>;
  for (const ab of abortedStage2Intents) {
    const abRel = projectDb
      .prepare(
        `select 1 from run_budget_releases
         where reservation_id = ? and worker_job_id = ? and worker_attempt = ?`,
      )
      .get(ab.reservation_id, jobId, Number(ab.next_attempt));
    if (!abRel) {
      return {
        ok: false,
        code: 'WORKER_REASSIGN_RELEASE_PROOF_MISSING',
        reason: `任务 '${jobId}' 已中止的阶段 2 改派意图 (${ab.reservation_id}) 缺失项目库释放证明。`,
      };
    }
  }

  return { ok: true };
}

/**
 * Authorized operator reconciliation of Project `link_mismatch_reason` & Hub notification links/blocks
 * (`reconcileNotificationLinkMismatch`, Stage 0–2 supporting both `restore_binding` and `confirm_no_notification`).
 */
export function reconcileNotificationLinkMismatch(
  hubDb: TekonDatabase,
  projectDb: TekonDatabase,
  input: {
    projectId: string;
    selfWsId: string;
    runId: string;
    idempotencyKey: string;
    resolutionMode: 'restore_binding' | 'confirm_no_notification';
    notificationId?: string | null;
    expectedNotificationId?: string | null;
    expectedExceptionReason?: string | null;
    expectedNotificationBlockReason?: string | null;
    acknowledgeReplacedNotificationId?: string | null;
    acknowledgeOriginalNotificationId?: string | null;
    confirmMissingHubOutbox?: boolean;
    actor: HubPrincipal;
    reason: string;
    nowIso?: string;
  },
): {
  reconciled: true;
  resolutionMode: 'restore_binding' | 'confirm_no_notification';
  clearedNotificationBlockReason: string | null;
} {
  if (input.actor.kind === 'worker' || !hasScope(input.actor, 'admin')) {
    throw new TekonDomainError('FORBIDDEN', '需要 admin 权限执行预算通知关联复核。', 403);
  }
  if (!canAccessProject(input.actor, input.projectId)) {
    throw new TekonDomainError('FORBIDDEN', '无权操作该项目的预算通知。', 403);
  }
  const safeReason = input.reason?.trim() ?? '';
  if (!safeReason || safeReason.length > 500) {
    throw new TekonDomainError('INVALID_REASON', '必须提供 1..500 字符的书面操作理由。', 400);
  }
  const nowIso = input.nowIso ?? new Date().toISOString();

  const ev = projectDb
    .prepare(
      `select rowid, idempotency_key, run_id, source, attempt_units, reassignment_units,
              tokens, cost_usd, cost_known, tokens_known, identity_json,
              reservation_id, reservation_origin_version, corrupt_identity_reason,
              resolved_unknown_tokens, resolved_unknown_cost,
              reserved_driver, reserved_model, trip_notification_id, created_at
       from run_budget_events where idempotency_key = ?`,
    )
    .get(input.idempotencyKey) as RunBudgetEventRowLite | undefined;
  if (!ev || ev.run_id !== input.runId) {
    throw new TekonDomainError('SOURCE_EVENT_NOT_FOUND', '找不到匹配的来源结算事件。', 409);
  }

  const rawAny = hubDb
    .prepare('select rowid, * from hub_worker_budget_outbox where idempotency_key = ?')
    .get(input.idempotencyKey) as
    | (RawOutboxRowForCollision & {
        notification_id: string | null;
        notification_exception_reason: string | null;
        notification_conflict_evidence_json: string | null;
      })
    | undefined;

  if (input.resolutionMode === 'restore_binding') {
    if (!input.notificationId) {
      throw new TekonDomainError('NOTIFICATION_ID_REQUIRED', 'restore_binding 必须提供 notificationId。', 400);
    }
    const projNotif = projectDb
      .prepare('select * from run_budget_notifications where id = ?')
      .get(input.notificationId) as RawProjectBudgetNotificationRow | undefined;
    if (
      !projNotif ||
      projNotif.corrupt_reason !== null ||
      projNotif.run_id !== ev.run_id ||
      projNotif.source_kind !== 'settlement_event' ||
      projNotif.source_id !== ev.idempotency_key ||
      ev.trip_notification_id !== projNotif.id
    ) {
      throw new TekonDomainError(
        'NOTIFICATION_BINDING_INVALID',
        'Project 通知与来源事件双向因果关联校验失败，拒绝清标。',
        409,
      );
    }

    // Positive source whitelist classification
    if (isLocalBudgetEventSource(ev.source)) {
      if (!isValidLocalBudgetEventPositive(hubDb, ev, true)) {
        throw new TekonDomainError(
          'LOCAL_EVENT_PROOF_FAILED',
          '本机来源事件未通过正向 4 项证明或存在冲突 Hub 出箱。',
          409,
        );
      }
      // Stage 1 only (Subcase 2a: pure local)
      projectDb
        .prepare(
          `update run_budget_notifications
           set link_mismatch_reason = null, updated_at = ?
           where id = ? and run_id = ? and source_kind = 'settlement_event' and source_id = ?`,
        )
        .run(nowIso, projNotif.id, ev.run_id, ev.idempotency_key);
      return { reconciled: true, resolutionMode: 'restore_binding', clearedNotificationBlockReason: null };
    }

    if (!isWorkerBudgetEventSource(ev.source)) {
      throw new TekonDomainError('UNKNOWN_EVENT_SOURCE', `未知事件来源 '${ev.source}'，拒绝恢复。`, 409);
    }

    const idRes = verifyWorkerEventAndOutboxIdentityReadOnly(
      hubDb,
      projectDb,
      input.projectId,
      input.selfWsId,
      ev,
      rawAny ?? null,
    );
    if (idRes.kind !== 'verified') {
      throw new TekonDomainError(
        'WORKER_IDENTITY_VERIFICATION_FAILED',
        `Worker 身份预检未通过 (${idRes.kind})，拒绝恢复。`,
        409,
      );
    }

    const blockRow = hubDb
      .prepare('select block_reason from hub_worker_outbox_notification_blocks where idempotency_key = ?')
      .get(input.idempotencyKey) as { block_reason: string } | undefined;

    if (!rawAny) {
      // Subcase 2b: Missing Hub Outbox (only allowed for worker_job with zero-side-effect proof!)
      if (ev.source !== 'worker_job' || input.confirmMissingHubOutbox !== true) {
        throw new TekonDomainError(
          'MISSING_OUTBOX_CONFIRMATION_REQUIRED',
          '缺失 Hub Outbox 仅允许 worker_job 且须显式确认 confirmMissingHubOutbox=true。',
          409,
        );
      }
      const quarantined = hubDb
        .prepare('select 1 from hub_worker_outbox_quarantined_keys where idempotency_key = ?')
        .get(input.idempotencyKey);
      if (quarantined) {
        throw new TekonDomainError(
          'QUARANTINED_FOREIGN_OUTBOX_READONLY',
          'QUARANTINED_FOREIGN_OUTBOX_READONLY: 该键已被永久隔离，禁止恢复。',
          409,
        );
      }
      if (blockRow && input.expectedNotificationBlockReason !== blockRow.block_reason) {
        throw new TekonDomainError(
          'BLOCK_REASON_MISMATCH',
          `可恢复阻塞原因不匹配（期望 ${blockRow.block_reason}）。`,
          409,
        );
      }
      const relCheck = inspectExecutionReleaseFactsLocked(
        hubDb,
        projectDb,
        idRes.identity.job,
        idRes.identity.attempt,
      );
      if (relCheck.action !== 'no_release_conflict') {
        throw new TekonDomainError(
          'EXECUTION_RELEASE_CONFLICT',
          relCheck.detail ?? '存在释放冲突，拒绝缺失 Outbox 恢复。',
          409,
        );
      }
      // Stage 1: Clear Project link_mismatch_reason
      projectDb
        .prepare(
          `update run_budget_notifications
           set link_mismatch_reason = null, updated_at = ?
           where id = ? and run_id = ? and source_kind = 'settlement_event' and source_id = ?`,
        )
        .run(nowIso, projNotif.id, ev.run_id, ev.idempotency_key);
      // Stage 2(b): Clear recoverable block in Hub tx
      let clearedBlock: string | null = null;
      hubDb.transaction(() => {
        if (blockRow) {
          hubDb
            .prepare(
              'delete from hub_worker_outbox_notification_blocks where idempotency_key = ? and block_reason = ?',
            )
            .run(input.idempotencyKey, blockRow.block_reason);
          clearedBlock = blockRow.block_reason;
        }
        appendHubAuditEvent(hubDb, {
          type: 'hub.worker.budget_notification_link_reconciled',
          principalId: input.actor.id,
          principalKind: input.actor.kind,
          projectId: input.projectId,
          payload: {
            resolutionMode: 'restore_binding',
            idempotencyKey: input.idempotencyKey,
            restoredNotificationId: projNotif.id,
            missingHubOutbox: true,
            clearedNotificationBlockReason: clearedBlock,
            reason: safeReason,
          },
        });
      }).immediate();
      return {
        reconciled: true,
        resolutionMode: 'restore_binding',
        clearedNotificationBlockReason: clearedBlock,
      };
    }

    // Subcase 2c: Hub Outbox exists -> strict null-aware expected checks + replacement ack guard
    const expectedNotifId = input.expectedNotificationId ?? null;
    const expectedExcReason = input.expectedExceptionReason ?? null;
    if (
      rawAny.notification_id !== expectedNotifId ||
      rawAny.notification_exception_reason !== expectedExcReason
    ) {
      throw new TekonDomainError(
        'HUB_OUTBOX_NOTIFICATION_STATE_STALE',
        'Hub Outbox 通知状态与预期不符，请刷新后重试。',
        409,
      );
    }
    if (
      rawAny.notification_id !== null &&
      rawAny.notification_id !== projNotif.id &&
      input.acknowledgeReplacedNotificationId !== rawAny.notification_id
    ) {
      throw new TekonDomainError(
        'NOTIFICATION_ID_REPLACEMENT_REQUIRES_ACK',
        `NOTIFICATION_ID_REPLACEMENT_REQUIRES_ACK: 替换已冻结通知 '${rawAny.notification_id}' 为 '${projNotif.id}' 必须显式确认 acknowledgeReplacedNotificationId。`,
        409,
      );
    }

    // Stage 1: Clear Project link_mismatch_reason
    projectDb
      .prepare(
        `update run_budget_notifications
         set link_mismatch_reason = null, updated_at = ?
         where id = ? and run_id = ? and source_kind = 'settlement_event' and source_id = ?`,
      )
      .run(nowIso, projNotif.id, ev.run_id, ev.idempotency_key);

    // Stage 2(c): Atomic Hub CAS + delete recoverable block
    let clearedBlock: string | null = null;
    hubDb.transaction(() => {
      const upd = hubDb
        .prepare(
          `update hub_worker_budget_outbox
           set notification_id = ?,
               notification_conflict_evidence_json = null,
               notification_exception_reason = null,
               notification_pending = ?,
               updated_at = ?
           where idempotency_key = ?
             and project_id = ?
             and run_id = ?
             and job_id = ?
             and attempt = ?
             and source = ?
             and invocation_id = ?
             and ((? is null and reservation_id is null) or reservation_id = ?)
             and ((? is null and notification_exception_reason is null) or notification_exception_reason = ?)
             and ((? is null and notification_id is null) or notification_id = ?)
             and not exists (
               select 1 from hub_worker_outbox_quarantined_keys q
               where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
             )
             and exists (
               select 1 from hub_worker_jobs j
               where j.id = hub_worker_budget_outbox.job_id
                 and j.owner_workspace_db_id = ?
                 and (j.legacy_migrated = 1 or (j.legacy_migrated = 0 and j.workspace_db_id = ?))
             )`,
        )
        .run(
          projNotif.id,
          projNotif.delivered_at !== null ? 0 : 1,
          nowIso,
          input.idempotencyKey,
          idRes.identity.projectId,
          idRes.identity.runId,
          idRes.identity.jobId,
          idRes.identity.attempt,
          idRes.identity.source,
          idRes.identity.invocationId,
          idRes.identity.reservationId,
          idRes.identity.reservationId,
          expectedExcReason,
          expectedExcReason,
          expectedNotifId,
          expectedNotifId,
          input.selfWsId,
          input.selfWsId,
        );
      if (upd.changes !== 1) {
        throw new TekonDomainError('HUB_OUTBOX_CAS_FAILED', 'Hub Outbox 通知恢复 CAS 失败。', 409);
      }
      if (blockRow) {
        hubDb
          .prepare('delete from hub_worker_outbox_notification_blocks where idempotency_key = ?')
          .run(input.idempotencyKey);
        clearedBlock = blockRow.block_reason;
      }
      appendHubAuditEvent(hubDb, {
        type: 'hub.worker.budget_notification_link_reconciled',
        principalId: input.actor.id,
        principalKind: input.actor.kind,
        projectId: input.projectId,
        payload: {
          resolutionMode: 'restore_binding',
          idempotencyKey: input.idempotencyKey,
          previousNotificationId: rawAny.notification_id,
          restoredNotificationId: projNotif.id,
          expectedExceptionReason: expectedExcReason,
          clearedNotificationBlockReason: clearedBlock,
          conflictEvidence: rawAny.notification_conflict_evidence_json,
          reason: safeReason,
        },
      });
    }).immediate();

    return {
      reconciled: true,
      resolutionMode: 'restore_binding',
      clearedNotificationBlockReason: clearedBlock,
    };
  }

  // resolutionMode === 'confirm_no_notification'
  if (!isWorkerBudgetEventSource(ev.source) || !rawAny) {
    throw new TekonDomainError(
      'CONFIRM_NO_NOTIFICATION_INVALID',
      'confirm_no_notification 仅适用于存在 Hub Outbox 的 Worker 来源事件。',
      409,
    );
  }
  const idRes = verifyWorkerEventAndOutboxIdentityReadOnly(
    hubDb,
    projectDb,
    input.projectId,
    input.selfWsId,
    ev,
    rawAny,
  );
  if (idRes.kind !== 'verified') {
    throw new TekonDomainError('WORKER_IDENTITY_VERIFICATION_FAILED', `身份核验失败 (${idRes.kind})。`, 409);
  }
  if (ev.trip_notification_id !== null) {
    throw new TekonDomainError('EVENT_HAS_NOTIFICATION', '来源事件存在非空 trip_notification_id，拒绝确认无通知。', 409);
  }
  const revCount = (
    projectDb
      .prepare(
        `select count(*) as cnt from run_budget_notifications
         where source_kind = 'settlement_event' and source_id = ?`,
      )
      .get(input.idempotencyKey) as { cnt: number }
  ).cnt;
  if (revCount > 0) {
    throw new TekonDomainError('REVERSE_NOTIFICATION_EXISTS', '存在以该事件为来源的 Project 通知，拒绝确认无通知。', 409);
  }
  const expectedNotifId = input.expectedNotificationId ?? null;
  const expectedExcReason = input.expectedExceptionReason ?? null;
  if (
    rawAny.notification_id !== expectedNotifId ||
    rawAny.notification_exception_reason !== expectedExcReason
  ) {
    throw new TekonDomainError('HUB_OUTBOX_NOTIFICATION_STATE_STALE', 'Hub Outbox 通知状态与预期不符。', 409);
  }
  if (
    expectedNotifId !== null &&
    input.acknowledgeOriginalNotificationId !== expectedNotifId
  ) {
    throw new TekonDomainError(
      'ORIGINAL_NOTIFICATION_ACK_REQUIRED',
      `ORIGINAL_NOTIFICATION_ACK_REQUIRED: 清除原有通知 '${expectedNotifId}' 责任须显式确认 acknowledgeOriginalNotificationId。`,
      409,
    );
  }

  const blockRow = hubDb
    .prepare('select block_reason from hub_worker_outbox_notification_blocks where idempotency_key = ?')
    .get(input.idempotencyKey) as { block_reason: string } | undefined;
  let clearedBlock: string | null = null;

  hubDb.transaction(() => {
    const upd = hubDb
      .prepare(
        `update hub_worker_budget_outbox
         set notification_id = null,
             notification_conflict_evidence_json = null,
             notification_exception_reason = null,
             notification_pending = 0,
             updated_at = ?
         where idempotency_key = ?
           and project_id = ?
           and run_id = ?
           and job_id = ?
           and attempt = ?
           and source = ?
           and invocation_id = ?
           and ((? is null and reservation_id is null) or reservation_id = ?)
           and ((? is null and notification_exception_reason is null) or notification_exception_reason = ?)
           and ((? is null and notification_id is null) or notification_id = ?)
           and not exists (
             select 1 from hub_worker_outbox_quarantined_keys q
             where q.idempotency_key = hub_worker_budget_outbox.idempotency_key
           )
           and exists (
             select 1 from hub_worker_jobs j
             where j.id = hub_worker_budget_outbox.job_id
               and j.owner_workspace_db_id = ?
               and (j.legacy_migrated = 1 or (j.legacy_migrated = 0 and j.workspace_db_id = ?))
           )`,
      )
      .run(
        nowIso,
        input.idempotencyKey,
        idRes.identity.projectId,
        idRes.identity.runId,
        idRes.identity.jobId,
        idRes.identity.attempt,
        idRes.identity.source,
        idRes.identity.invocationId,
        idRes.identity.reservationId,
        idRes.identity.reservationId,
        expectedExcReason,
        expectedExcReason,
        expectedNotifId,
        expectedNotifId,
        input.selfWsId,
        input.selfWsId,
      );
    if (upd.changes !== 1) {
      throw new TekonDomainError('HUB_OUTBOX_CAS_FAILED', 'Hub Outbox 确认无通知 CAS 失败。', 409);
    }
    if (blockRow) {
      hubDb
        .prepare('delete from hub_worker_outbox_notification_blocks where idempotency_key = ?')
        .run(input.idempotencyKey);
      clearedBlock = blockRow.block_reason;
    }
    appendHubAuditEvent(hubDb, {
      type: 'hub.worker.budget_notification_link_reconciled',
      principalId: input.actor.id,
      principalKind: input.actor.kind,
      projectId: input.projectId,
      payload: {
        resolutionMode: 'confirm_no_notification',
        idempotencyKey: input.idempotencyKey,
        previousNotificationId: rawAny.notification_id,
        expectedExceptionReason: expectedExcReason,
        clearedNotificationBlockReason: clearedBlock,
        conflictEvidence: rawAny.notification_conflict_evidence_json,
        reason: safeReason,
      },
    });
  }).immediate();

  return {
    reconciled: true,
    resolutionMode: 'confirm_no_notification',
    clearedNotificationBlockReason: clearedBlock,
  };
}
