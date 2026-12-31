import type { TekonDatabase } from '../db/connection.js';

export interface CanonicalKeyTarget {
  jobId: string;
  attempt: number;
  kind:
    | 'worker_job'
    | 'worker_release'
    | 'orphan_release_exec'
    | 'orphan_release_reassign'
    | 'worker_usage_adjustment'
    | 'worker_reassign';
  reservationId?: string;
}

export interface CanonicalReservationTarget {
  jobId: string;
  attempt: number;
  kind: 'worker_job' | 'worker_reassign';
}

export interface RawOutboxRowForCollision {
  rowid?: number;
  idempotency_key: string | null;
  project_id: string;
  run_id: string;
  job_id: string;
  attempt: number;
  invocation_id?: string | null;
  reservation_id: string | null;
  source?: string;
  attempt_units?: number;
  reassignment_units?: number;
  unknown_reason?: string | null;
  settled_at?: string | null;
  accounting_exception_reason?: string | null;
}

function parsePositiveSafeInt(raw: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

export function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export function isCanonicalReassignReservationId(
  reservationId: string | null | undefined,
  jobId: string,
  attempt: number,
): boolean {
  if (typeof reservationId !== 'string' || !Number.isSafeInteger(attempt) || attempt < 2) {
    return false;
  }
  const pattern = new RegExp(
    `^wreassign:${escapeRegexLiteral(jobId)}:a${attempt}(?::[A-Za-z0-9_-]+)?$`,
    'u',
  );
  return pattern.test(reservationId);
}

export function buildCanonicalExecAttemptKeys(jobId: string, attempt: number): {
  execKey: string;
  execResId: string;
  releaseKey: string;
  orphanReleaseKey: string;
  tokensAdjKey: string;
  costAdjKey: string;
  allCanonicalKeys: [string, string, string, string, string];
} {
  const aStr = String(attempt);
  const execKey = `worker_job:${jobId}:${aStr}:inv1`;
  const execResId = `wres:${jobId}:a${aStr}:inv1`;
  const releaseKey = `worker_release:${jobId}:${aStr}:inv1`;
  const orphanReleaseKey = `orphan_release:${execResId}`;
  const tokensAdjKey = `worker_usage_adj:${jobId}:${aStr}:inv1:tokens`;
  const costAdjKey = `worker_usage_adj:${jobId}:${aStr}:inv1:cost`;
  return {
    execKey,
    execResId,
    releaseKey,
    orphanReleaseKey,
    tokensAdjKey,
    costAdjKey,
    allCanonicalKeys: [
      execKey,
      releaseKey,
      orphanReleaseKey,
      tokensAdjKey,
      costAdjKey,
    ],
  };
}

/**
 * Parses ALL canonical Hub Outbox `idempotency_key` patterns, returning
 * `(jobId, attempt)` plus the full encoded `reservationId` when applicable.
 */
export function parseCanonicalKeyTarget(
  idempotencyKey: string | null | undefined,
): CanonicalKeyTarget | null {
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
    return null;
  }

  let m = idempotencyKey.match(/^worker_job:([^:]+):([1-9][0-9]*):inv1$/u);
  if (m) {
    const attempt = parsePositiveSafeInt(m[2]!);
    if (attempt !== null) {
      return {
        jobId: m[1]!,
        attempt,
        kind: 'worker_job',
        reservationId: `wres:${m[1]!}:a${attempt}:inv1`,
      };
    }
  }

  m = idempotencyKey.match(/^worker_release:([^:]+):([1-9][0-9]*):inv1$/u);
  if (m) {
    const attempt = parsePositiveSafeInt(m[2]!);
    if (attempt !== null) {
      return {
        jobId: m[1]!,
        attempt,
        kind: 'worker_release',
        reservationId: `wres:${m[1]!}:a${attempt}:inv1`,
      };
    }
  }

  m = idempotencyKey.match(/^orphan_release:(wres:([^:]+):a([1-9][0-9]*):inv1)$/u);
  if (m) {
    const attempt = parsePositiveSafeInt(m[3]!);
    if (attempt !== null) {
      return {
        jobId: m[2]!,
        attempt,
        kind: 'orphan_release_exec',
        reservationId: m[1]!,
      };
    }
  }

  m = idempotencyKey.match(
    /^orphan_release:(wreassign:([^:]+):a([1-9][0-9]*)(?::[A-Za-z0-9_-]+)?)$/u,
  );
  if (m) {
    const attempt = parsePositiveSafeInt(m[3]!);
    if (attempt !== null) {
      return {
        jobId: m[2]!,
        attempt,
        kind: 'orphan_release_reassign',
        reservationId: m[1]!,
      };
    }
  }

  m = idempotencyKey.match(
    /^worker_usage_adj:([^:]+):([1-9][0-9]*):inv1:(tokens|cost)$/u,
  );
  if (m) {
    const attempt = parsePositiveSafeInt(m[2]!);
    if (attempt !== null) {
      return {
        jobId: m[1]!,
        attempt,
        kind: 'worker_usage_adjustment',
      };
    }
  }

  m = idempotencyKey.match(/^worker_reassign:([^:]+):([1-9][0-9]*)$/u);
  if (m) {
    const attempt = parsePositiveSafeInt(m[2]!);
    if (attempt !== null) {
      return {
        jobId: m[1]!,
        attempt,
        kind: 'worker_reassign',
      };
    }
  }

  return null;
}

export function parseCanonicalReservationTarget(
  reservationId: string | null | undefined,
): CanonicalReservationTarget | null {
  if (typeof reservationId !== 'string' || reservationId.length === 0) {
    return null;
  }

  let m = reservationId.match(/^wres:([^:]+):a([1-9][0-9]*):inv1$/u);
  if (m) {
    const attempt = parsePositiveSafeInt(m[2]!);
    if (attempt !== null) {
      return { jobId: m[1]!, attempt, kind: 'worker_job' };
    }
  }

  m = reservationId.match(/^wreassign:([^:]+):a([1-9][0-9]*)(?::[A-Za-z0-9_-]+)?$/u);
  if (m) {
    const attempt = parsePositiveSafeInt(m[2]!);
    if (attempt !== null) {
      return { jobId: m[1]!, attempt, kind: 'worker_reassign' };
    }
  }

  return null;
}

/**
 * Hub-only, scan-order-independent universal cross-target read-only guard.
 * Evaluates all 7 independent target invariants:
 * (0) Legacy NULL `idempotency_key`
 * (1) Already sealed in `hub_worker_outbox_quarantined_keys`
 * (2) Canonical `idempotency_key` target vs row `(job_id, attempt)`
 * (3) Canonical `reservation_id` target vs row `(job_id, attempt)`
 * (4) `keyTarget` vs `resTarget` and full encoded `reservationId` match
 * (5) Authoritative `hub_worker_reassign_intents(reservation_id)` target match
 * (6) Authoritative `hub_worker_jobs(job_id)` `(project_id, run_id)` match
 */
export function isCrossTargetCollisionRow(
  hubDb: TekonDatabase,
  row: RawOutboxRowForCollision,
): boolean {
  // (0) Legacy NULL primary key
  if (row.idempotency_key === null || row.idempotency_key === undefined) {
    return true;
  }

  // (1) Irreversible quarantine seal
  const alreadyQuarantined = hubDb
    .prepare(
      'select 1 from hub_worker_outbox_quarantined_keys where idempotency_key = ?',
    )
    .get(row.idempotency_key);
  if (alreadyQuarantined) {
    return true;
  }

  const keyTarget = parseCanonicalKeyTarget(row.idempotency_key);
  const resTarget = parseCanonicalReservationTarget(row.reservation_id);

  // (2) Canonical idempotency_key target vs row (job_id, attempt)
  if (keyTarget !== null) {
    if (row.job_id !== keyTarget.jobId || row.attempt !== keyTarget.attempt) {
      return true;
    }
  }

  // (3) Canonical reservation_id target vs row (job_id, attempt)
  if (resTarget !== null) {
    if (row.job_id !== resTarget.jobId || row.attempt !== resTarget.attempt) {
      return true;
    }
  }

  // (4) Key target vs reservation target + full encoded reservationId check (catches same-attempt A/B swap)
  if (
    keyTarget !== null &&
    resTarget !== null &&
    (keyTarget.jobId !== resTarget.jobId || keyTarget.attempt !== resTarget.attempt)
  ) {
    return true;
  }
  if (
    keyTarget?.reservationId !== undefined &&
    row.reservation_id !== null &&
    keyTarget.reservationId !== row.reservation_id
  ) {
    return true;
  }

  // (5) Authoritative reassign intent target
  if (row.reservation_id !== null) {
    const intent = hubDb
      .prepare(
        `select project_id, run_id, job_id, next_attempt
         from hub_worker_reassign_intents
         where reservation_id = ?`,
      )
      .get(row.reservation_id) as
      | { project_id: string; run_id: string; job_id: string; next_attempt: number }
      | undefined;
    if (intent) {
      if (
        row.project_id !== intent.project_id ||
        row.run_id !== intent.run_id ||
        row.job_id !== intent.job_id ||
        row.attempt !== intent.next_attempt
      ) {
        return true;
      }
      if (
        keyTarget !== null &&
        (keyTarget.jobId !== intent.job_id || keyTarget.attempt !== intent.next_attempt)
      ) {
        return true;
      }
      if (
        resTarget !== null &&
        (resTarget.jobId !== intent.job_id || resTarget.attempt !== intent.next_attempt)
      ) {
        return true;
      }
    }
  }

  // (6) Authoritative Job (project_id, run_id)
  const rawJob = hubDb
    .prepare('select project_id, run_id from hub_worker_jobs where id = ?')
    .get(row.job_id) as { project_id: string; run_id: string } | undefined;
  if (rawJob) {
    if (row.project_id !== rawJob.project_id || row.run_id !== rawJob.run_id) {
      return true;
    }
  }

  return false;
}

/**
 * Shared batch quarantine writer (must be invoked inside an active Hub IMMEDIATE tx).
 * - Never mutates any column of rows in `foreignOrCrossTargetRows`.
 * - Non-NULL keys -> inserts into `hub_worker_outbox_quarantined_keys` + local `audit_conflict:foreign_key_collision:...`.
 * - Legacy NULL keys -> NEVER inserts NULL into `hub_worker_outbox_quarantined_keys`; idempotently
 *   persists `audit_conflict:null_outbox_key:rowid:<rowid>`.
 */
export function quarantineForeignOrCrossTargetRowsInTx(
  hubDb: TekonDatabase,
  foreignRows: readonly RawOutboxRowForCollision[],
  localContext: { projectId: string; runId: string; jobId: string; attempt: number } | null,
  nowIso: string = new Date().toISOString(),
): void {
  for (const row of foreignRows) {
    if (row.idempotency_key === null || row.idempotency_key === undefined) {
      const rowidSuffix = row.rowid !== undefined ? String(row.rowid) : `anon_${row.job_id}_${row.attempt}`;
      const diagKey = `audit_conflict:null_outbox_key:rowid:${rowidSuffix}`;
      const targetProjectId = localContext?.projectId ?? row.project_id;
      const targetRunId = localContext?.runId ?? row.run_id;
      const targetJobId = localContext?.jobId ?? row.job_id;
      const targetAttempt = localContext?.attempt ?? row.attempt;
      hubDb
        .prepare(
          `insert or ignore into hub_worker_budget_outbox (
            idempotency_key, project_id, run_id, job_id, attempt,
            invocation_id, reservation_id, source, attempt_units, reassignment_units,
            usage_json, unknown_reason, settled_at, notification_pending,
            accounting_exception_reason, accounting_exception_at,
            created_at, updated_at
          ) values (?, ?, ?, ?, ?, null, null, 'worker_job', 0, 0, null, null, null, 0, 'SETTLEMENT_FACT_CONFLICT', ?, ?, ?)`,
        )
        .run(
          diagKey,
          targetProjectId,
          targetRunId,
          targetJobId,
          targetAttempt,
          nowIso,
          nowIso,
          nowIso,
        );
      continue;
    }

    const keyTarget = parseCanonicalKeyTarget(row.idempotency_key);
    const targetJ = localContext?.jobId ?? keyTarget?.jobId ?? row.job_id;
    const targetA = localContext?.attempt ?? keyTarget?.attempt ?? row.attempt;
    const conflictKey = `audit_conflict:foreign_key_collision:${targetJ}:${targetA}`;

    hubDb
      .prepare(
        `insert or ignore into hub_worker_outbox_quarantined_keys
         (idempotency_key, conflict_key, detected_at)
         values (?, ?, ?)`,
      )
      .run(row.idempotency_key, conflictKey, nowIso);

    if (localContext) {
      hubDb
        .prepare(
          `insert or ignore into hub_worker_budget_outbox (
            idempotency_key, project_id, run_id, job_id, attempt,
            invocation_id, reservation_id, source, attempt_units, reassignment_units,
            usage_json, unknown_reason, settled_at, notification_pending,
            accounting_exception_reason, accounting_exception_at,
            created_at, updated_at
          ) values (?, ?, ?, ?, ?, null, null, 'worker_job', 0, 0, null, null, null, 0, 'SETTLEMENT_FACT_CONFLICT', ?, ?, ?)`,
        )
        .run(
          conflictKey,
          localContext.projectId,
          localContext.runId,
          localContext.jobId,
          localContext.attempt,
          nowIso,
          nowIso,
          nowIso,
        );
    }
  }
}
