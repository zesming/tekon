import { createHash, randomUUID } from 'node:crypto';

import type { TekonDatabase } from '../db/connection.js';
import type { WriteQueue } from '../db/write-queue.js';
import type { AuditEvent } from '../types/domain.js';
import type { TekonRepositories } from '../db/repositories.js';

export type AuditVerifyDetailedResult =
  | {
      valid: true;
      eventCount: number;
      coverageStatus: 'empty' | 'present';
      headHash: string | null;
    }
  | {
      valid: false;
      brokenEventId: string;
      eventCount: number;
      coverageStatus: 'present';
    };

export interface AuditLogger {
  append(input: {
    runId: string;
    type: string;
    payload: Record<string, unknown>;
    principalId?: string | null;
    principalKind?: string | null;
    createdAt?: string;
  }): Promise<AuditEvent>;
  verify(
    runId: string,
  ): Promise<{ valid: true } | { valid: false; brokenEventId: string }>;
  verifyDetailed(runId: string): Promise<AuditVerifyDetailedResult>;
}

function validatePrincipalPairOrThrow(
  principalId: string | null | undefined,
  principalKind: string | null | undefined,
): { principalId: string | null; principalKind: string | null } {
  const pid = principalId ?? null;
  const pkind = principalKind ?? null;
  if ((pid === null) !== (pkind === null)) {
    throw new Error(
      'INVALID_PRINCIPAL_ATTRIBUTION: 审计事件主体字段 principalId 与 principalKind 必须成对提供或同时为空。',
    );
  }
  if (pid !== null && (!pid.trim() || !pkind!.trim())) {
    throw new Error(
      'INVALID_PRINCIPAL_ATTRIBUTION: 审计事件主体字段 principalId 与 principalKind 不可为空白字符串。',
    );
  }
  return { principalId: pid, principalKind: pkind };
}

export function appendAuditEventTxn(
  db: TekonDatabase,
  input: {
    runId: string;
    type: string;
    payload: Record<string, unknown>;
    principalId?: string | null;
    principalKind?: string | null;
    createdAt?: string;
  },
): AuditEvent {
  if (!db.inTransaction) {
    throw new Error('AUDIT_TRANSACTION_REQUIRED');
  }
  const { principalId, principalKind } = validatePrincipalPairOrThrow(
    input.principalId,
    input.principalKind,
  );
  const lastRow = db
    .prepare(
      `select hash, created_at from audit_events
       where run_id = ?
       order by created_at desc, id desc
       limit 1`,
    )
    .get(input.runId) as
    | { hash: string; created_at: string }
    | undefined;
  const createdAt = nextMonotonicTimestamp(lastRow?.created_at, input.createdAt);
  const eventWithoutHash = {
    id: `event_${randomUUID()}`,
    runId: input.runId,
    type: input.type,
    // Hash the persisted JSON value so optional fields cannot break verification.
    payload: JSON.parse(JSON.stringify(input.payload)) as Record<string, unknown>,
    principalId,
    principalKind,
    prevHash: lastRow?.hash ?? null,
    createdAt,
  };
  const event: AuditEvent = {
    ...eventWithoutHash,
    hash: hashEvent(eventWithoutHash),
  };
  db.prepare(
    `insert into audit_events (id, run_id, type, payload, principal_id, principal_kind, prev_hash, hash, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.id,
    event.runId,
    event.type,
    JSON.stringify(event.payload),
    principalId,
    principalKind,
    event.prevHash,
    event.hash,
    event.createdAt,
  );
  return event;
}

export function verifyRunAuditChainSync(
  db: TekonDatabase,
  runId: string,
): AuditVerifyDetailedResult {
  const rows = db
    .prepare(
      `select id, run_id, type, payload, principal_id, principal_kind, prev_hash, hash, created_at
       from audit_events
       where run_id = ?
       order by created_at asc, id asc`,
    )
    .all(runId) as Array<{
    id: string;
    run_id: string;
    type: string;
    payload: string;
    principal_id: string | null;
    principal_kind: string | null;
    prev_hash: string | null;
    hash: string;
    created_at: string;
  }>;
  return verifyAuditEventsChain(
    rows.map((row) => ({
      id: row.id,
      runId: row.run_id,
      type: row.type,
      payload: JSON.parse(row.payload) as Record<string, unknown>,
      principalId: row.principal_id ?? null,
      principalKind: row.principal_kind ?? null,
      prevHash: row.prev_hash,
      hash: row.hash,
      createdAt: row.created_at,
    })),
  );
}

export function verifyAuditEventsChain(events: AuditEvent[]): AuditVerifyDetailedResult {
  let prevHash: string | null = null;
  for (const event of events) {
    if (event.prevHash !== prevHash) {
      return {
        valid: false,
        brokenEventId: event.id,
        eventCount: events.length,
        coverageStatus: 'present',
      };
    }
    const pid = event.principalId ?? null;
    const pkind = event.principalKind ?? null;
    if ((pid === null) !== (pkind === null)) {
      return {
        valid: false,
        brokenEventId: event.id,
        eventCount: events.length,
        coverageStatus: 'present',
      };
    }
    if (pid !== null && (!pid.trim() || !pkind!.trim())) {
      return {
        valid: false,
        brokenEventId: event.id,
        eventCount: events.length,
        coverageStatus: 'present',
      };
    }
    const expectedHash = hashEvent({
      id: event.id,
      runId: event.runId,
      type: event.type,
      payload: event.payload,
      principalId: pid,
      principalKind: pkind,
      prevHash: event.prevHash,
      createdAt: event.createdAt,
    });
    if (event.hash !== expectedHash) {
      return {
        valid: false,
        brokenEventId: event.id,
        eventCount: events.length,
        coverageStatus: 'present',
      };
    }
    prevHash = event.hash;
  }
  return {
    valid: true,
    eventCount: events.length,
    coverageStatus: events.length === 0 ? 'empty' : 'present',
    headHash: prevHash,
  };
}

export function createAuditLogger(options: {
  repositories: TekonRepositories;
  /**
   * Explicit handles must belong to the same database/queue as repositories.
   * The default construction uses the repositories' shared handles.
   */
  db?: TekonDatabase;
  writeQueue?: WriteQueue;
}): AuditLogger {
  const resolvedDb = options.db ?? options.repositories.getDatabase();
  const resolvedWriteQueue = options.writeQueue ?? options.repositories.getWriteQueue();

  return {
    async append(input) {
      return resolvedWriteQueue.enqueue(() => resolvedDb.transaction(
        () => appendAuditEventTxn(resolvedDb, input),
      ).immediate());
    },

    async verifyDetailed(runId) {
      if (resolvedDb) {
        return verifyRunAuditChainSync(resolvedDb, runId);
      }
      const events = await options.repositories.listAuditEvents(runId);
      return verifyAuditEventsChain(events);
    },

    async verify(runId) {
      const detailed = await this.verifyDetailed(runId);
      return detailed.valid
        ? { valid: true }
        : { valid: false, brokenEventId: detailed.brokenEventId };
    },
  };
}

function nextMonotonicTimestamp(previous?: string, requested?: string): string {
  const requestedMs = requested === undefined ? Date.now() : Date.parse(requested);
  const previousMs = previous === undefined ? -Infinity : Date.parse(previous);
  if (!Number.isFinite(requestedMs) || Number.isNaN(previousMs)) {
    throw new Error('INVALID_AUDIT_TIMESTAMP');
  }
  return new Date(Math.max(requestedMs, previousMs + 1)).toISOString();
}

export function buildAuditEventHashInput(
  event: Omit<AuditEvent, 'hash'>,
): Record<string, unknown> {
  const pid = event.principalId ?? null;
  const pkind = event.principalKind ?? null;
  if ((pid === null) !== (pkind === null)) {
    throw new Error(
      'INVALID_PRINCIPAL_ATTRIBUTION: 审计事件主体字段 principalId 与 principalKind 必须成对提供或同时为空。',
    );
  }
  const base: Record<string, unknown> = {
    id: event.id,
    runId: event.runId,
    type: event.type,
    payload: event.payload,
    prevHash: event.prevHash,
    createdAt: event.createdAt,
  };
  // Backward compatible: legacy rows have both null and hash identically to v13.
  if (pid !== null && pkind !== null) {
    base.principalId = pid;
    base.principalKind = pkind;
  }
  return base;
}

function hashEvent(event: Omit<AuditEvent, 'hash'>): string {
  return createHash('sha256')
    .update(stableStringify(buildAuditEventHashInput(event)))
    .digest('hex');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`;
}
