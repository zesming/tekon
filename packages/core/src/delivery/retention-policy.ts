import { randomBytes } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { withProjectLifecycleLock, type TekonDatabase } from '../db/connection.js';
import { appendAuditEventTxn } from '../audit/logger.js';

export interface RetentionPolicyConfig {
  /** Minimum age in days before a terminal run's artifact directory becomes eligible for purge (hard min: 1). */
  maxAgeDays: number;
  /** Minimum number of most recent terminal runs to ALWAYS retain (hard min: 1). */
  keepMinRuns: number;
}

export interface RetentionCandidate {
  runId: string;
  status: string;
  updatedAt: string;
  ageDays: number;
  runDirPath: string;
  estimatedBytes: number;
}

export interface RetentionProtectedRun {
  runId: string;
  status: string;
  reason:
    | 'non_terminal'
    | 'within_keep_min_runs'
    | 'within_max_age_days'
    | 'active_worktree_lease'
    | 'human_touched_worktree'
    | 'pending_external_handoff'
    | 'already_purged'
    | 'artifacts_missing'
    | 'quarantined_forensic_hold';
}

export interface RetentionPlan {
  evaluatedAt: string;
  policy: RetentionPolicyConfig;
  eligibleRuns: RetentionCandidate[];
  protectedRuns: RetentionProtectedRun[];
  estimatedReclaimBytes: number;
}

export interface RetentionApplyResult {
  dryRun: boolean;
  plan: RetentionPlan;
  purgedRunIds: string[];
  recoveredRunIds: string[];
  reclaimedBytes: number;
  auditEventsPreserved: true;
}

const TERMINAL_STATUSES = new Set(['passed', 'failed', 'cancelled']);

function normalizePolicy(policy: Partial<RetentionPolicyConfig> = {}): RetentionPolicyConfig {
  const maxAgeDays = Math.floor(Number(policy.maxAgeDays ?? 30));
  const keepMinRuns = Math.floor(Number(policy.keepMinRuns ?? 10));
  if (!Number.isFinite(maxAgeDays) || maxAgeDays < 1 || maxAgeDays > 3650) {
    throw new Error('RETENTION_INVALID_MAX_AGE: maxAgeDays 必须在 1–3650 天之间。');
  }
  if (!Number.isFinite(keepMinRuns) || keepMinRuns < 1 || keepMinRuns > 1000) {
    throw new Error('RETENTION_INVALID_KEEP_MIN: keepMinRuns 必须在 1–1000 之间。');
  }
  return { maxAgeDays, keepMinRuns };
}

type PathProbe =
  | { kind: 'enoent' }
  | { kind: 'stat'; stat: Stats }
  | { kind: 'error'; code: string; message: string };

/**
 * R4-2: Uses `lstatSync` exclusively so dangling symlinks and permission errors are NEVER
 * misclassified as missing (`ENOENT`)!
 */
function probePathLstat(targetPath: string): PathProbe {
  try {
    return { kind: 'stat', stat: lstatSync(targetPath) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? 'UNKNOWN';
    if (code === 'ENOENT') return { kind: 'enoent' };
    return {
      kind: 'error',
      code,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function measureDirBytes(dirPath: string): number {
  if (probePathLstat(dirPath).kind !== 'stat') return 0;
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const p = probePathLstat(cur);
    if (p.kind !== 'stat') continue;
    if (p.stat.isSymbolicLink()) continue;
    if (p.stat.isFile()) {
      total += p.stat.size;
    } else if (p.stat.isDirectory()) {
      try {
        for (const name of readdirSync(cur)) {
          stack.push(join(cur, name));
        }
      } catch {
        // ignore transient or unreadable entries
      }
    }
  }
  return total;
}

function hasTable(db: TekonDatabase, tableName: string): boolean {
  return Boolean(
    db
      .prepare("select name from sqlite_master where type = 'table' and name = ?")
      .get(tableName),
  );
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * R4-1: Zero-race cross-process mutual exclusion backed by SQLite `IMMEDIATE` transaction
 * on `retention_locks (id = 1)`.
 * - No filesystem race window, no empty-file window, no rename-swap preemption window!
 * - NEVER preempts a live holder PID regardless of lock age.
 * - Atomically reclaims a stale lock ONLY when `!isProcessAlive(row.pid)` inside the same IMMEDIATE tx.
 */
function acquireRetentionLock(db: TekonDatabase): () => void {
  if (!hasTable(db, 'retention_locks')) {
    db.exec(`
      create table if not exists retention_locks (
        id integer primary key check (id = 1),
        pid integer not null,
        token text not null,
        acquired_at text not null
      );
    `);
  }
  const token = randomBytes(12).toString('hex');
  const nowIso = new Date().toISOString();

  db.transaction(() => {
    const existing = db
      .prepare('select pid, token from retention_locks where id = 1')
      .get() as { pid: number; token: string } | undefined;
    if (!existing) {
      db.prepare(
        'insert into retention_locks (id, pid, token, acquired_at) values (1, ?, ?, ?)',
      ).run(process.pid, token, nowIso);
      return;
    }
    if (isProcessAlive(existing.pid)) {
      throw new Error('RETENTION_LOCKED: 另一个留存清理或恢复操作正在进行中，请稍后重试。');
    }
    const upd = db
      .prepare(
        'update retention_locks set pid = ?, token = ?, acquired_at = ? where id = 1 and token = ?',
      )
      .run(process.pid, token, nowIso, existing.token);
    if (upd.changes !== 1) {
      throw new Error('RETENTION_LOCKED: 留存清理锁已被其他进程接管，请稍后重试。');
    }
  }).immediate();

  return () => {
    try {
      db.prepare('delete from retention_locks where id = 1 and token = ?').run(token);
    } catch {
      // best effort release
    }
  };
}

type SafeDirCheck =
  | { state: 'present'; realPath: string }
  | { state: 'missing' }
  | { state: 'unsafe'; reason: string };

/**
 * R3-2 + R4-2: Strictly uses `lstatSync` (NEVER `existsSync`) to classify paths as:
 * - `present`: real non-symlink directory strictly inside `rootPath`
 * - `missing`: confirmed `ENOENT` on disk
 * - `unsafe`: symlink (including dangling symlink!), non-directory, traversal, or permission error
 */
function inspectDirInsideRoot(rootPath: string, candidatePath: string | null): SafeDirCheck {
  if (!candidatePath || !candidatePath.trim()) {
    return { state: 'unsafe', reason: '隔离目录路径为空' };
  }
  const resolvedCand = resolve(candidatePath);
  const resolvedRoot = resolve(rootPath);
  const preRel = relative(resolvedRoot, resolvedCand);
  if (preRel.startsWith('..') || preRel.startsWith('/') || preRel === '') {
    return { state: 'unsafe', reason: `隔离路径越界: '${candidatePath}'` };
  }

  // R5-1: Inspect root FIRST via lstatSync so a dangling symlink at `rootPath` is NEVER misclassified as `missing`!
  const rootProbe = probePathLstat(resolvedRoot);
  if (rootProbe.kind === 'error') {
    return { state: 'unsafe', reason: `无法安全检查隔离根目录 (${rootProbe.code}): ${rootProbe.message}` };
  }
  if (rootProbe.kind === 'stat') {
    if (rootProbe.stat.isSymbolicLink() || !rootProbe.stat.isDirectory()) {
      return { state: 'unsafe', reason: `隔离根目录无效或为符号链接: '${rootPath}'` };
    }
  } else if (rootProbe.kind === 'enoent') {
    // Root itself is confirmed ENOENT -> child cannot exist
    return { state: 'missing' };
  }

  const probe = probePathLstat(resolvedCand);
  if (probe.kind === 'enoent') {
    return { state: 'missing' };
  }
  if (probe.kind === 'error') {
    return { state: 'unsafe', reason: `无法安全检查隔离路径 (${probe.code}): ${probe.message}` };
  }
  if (probe.stat.isSymbolicLink()) {
    return { state: 'unsafe', reason: `拒绝处理符号链接隔离路径: '${candidatePath}'` };
  }
  if (!probe.stat.isDirectory()) {
    return { state: 'unsafe', reason: `隔离路径不是目录: '${candidatePath}'` };
  }

  const realRoot = realpathSync(resolvedRoot);
  const realTarget = realpathSync(resolvedCand);
  const rel = relative(realRoot, realTarget);
  if (rel.startsWith('..') || rel.startsWith('/') || rel === '') {
    return { state: 'unsafe', reason: `真实路径逃逸隔离根目录: '${realTarget}'` };
  }
  return { state: 'present', realPath: realTarget };
}

/**
 * Evaluates a read-only lifecycle retention plan for a Tekon project inside a single DB snapshot.
 */
export function evaluateRetentionPlan(
  db: TekonDatabase,
  repoPath: string,
  policyInput: Partial<RetentionPolicyConfig> = {},
  nowMs = Date.now(),
): RetentionPlan {
  const policy = normalizePolicy(policyInput);
  const runsRoot = resolve(repoPath, '.tekon', 'runs');

  const snapshot = db.transaction(() => {
    const rows = db
      .prepare(
        `select id, status, updated_at, quarantine_reason from workflow_instances order by updated_at desc, id desc`,
      )
      .all() as Array<{ id: string; status: string; updated_at: string; quarantine_reason: string | null }>;

    const activeLeaseRuns = new Set(
      (
        db
          .prepare('select distinct run_id from worktree_leases where released_at is null')
          .all() as Array<{ run_id: string }>
      ).map((r) => r.run_id),
    );
    const humanTouchedRuns = new Set(
      (
        db
          .prepare('select distinct run_id from worktree_leases where human_touched = 1')
          .all() as Array<{ run_id: string }>
      ).map((r) => r.run_id),
    );
    const pendingHandoffRuns = new Set(
      (
        db
          .prepare(
            "select distinct run_id from external_tasks where status in ('offered', 'claimed', 'submitted')",
          )
          .all() as Array<{ run_id: string }>
      ).map((r) => r.run_id),
    );
    const purgedRuns = new Set(
      hasTable(db, 'retention_purges')
        ? (
            db
              .prepare("select run_id from retention_purges where status in ('purged', 'purged_pending_rm')")
              .all() as Array<{ run_id: string }>
          ).map((r) => r.run_id)
        : [],
    );

    return { rows, activeLeaseRuns, humanTouchedRuns, pendingHandoffRuns, purgedRuns };
  })();

  const eligibleRuns: RetentionCandidate[] = [];
  const protectedRuns: RetentionProtectedRun[] = [];
  let terminalRank = 0;

  for (const row of snapshot.rows) {
    if (row.quarantine_reason) {
      protectedRuns.push({ runId: row.id, status: row.status, reason: 'quarantined_forensic_hold' });
      continue;
    }
    if (!TERMINAL_STATUSES.has(row.status)) {
      protectedRuns.push({ runId: row.id, status: row.status, reason: 'non_terminal' });
      continue;
    }
    if (snapshot.purgedRuns.has(row.id)) {
      protectedRuns.push({ runId: row.id, status: row.status, reason: 'already_purged' });
      continue;
    }
    terminalRank += 1;
    if (snapshot.activeLeaseRuns.has(row.id)) {
      protectedRuns.push({ runId: row.id, status: row.status, reason: 'active_worktree_lease' });
      continue;
    }
    if (snapshot.humanTouchedRuns.has(row.id)) {
      protectedRuns.push({ runId: row.id, status: row.status, reason: 'human_touched_worktree' });
      continue;
    }
    if (snapshot.pendingHandoffRuns.has(row.id)) {
      protectedRuns.push({ runId: row.id, status: row.status, reason: 'pending_external_handoff' });
      continue;
    }
    if (terminalRank <= policy.keepMinRuns) {
      protectedRuns.push({ runId: row.id, status: row.status, reason: 'within_keep_min_runs' });
      continue;
    }
    const updatedMs = Date.parse(row.updated_at);
    const ageDays = Number.isFinite(updatedMs)
      ? Math.max(0, (nowMs - updatedMs) / 86_400_000)
      : 0;
    if (ageDays < policy.maxAgeDays) {
      protectedRuns.push({ runId: row.id, status: row.status, reason: 'within_max_age_days' });
      continue;
    }

    const runDirPath = join(runsRoot, row.id);
    const dirProbe = probePathLstat(runDirPath);
    if (dirProbe.kind !== 'stat' || dirProbe.stat.isSymbolicLink() || !dirProbe.stat.isDirectory()) {
      protectedRuns.push({ runId: row.id, status: row.status, reason: 'artifacts_missing' });
      continue;
    }
    const estimatedBytes = measureDirBytes(runDirPath);
    eligibleRuns.push({
      runId: row.id,
      status: row.status,
      updatedAt: row.updated_at,
      ageDays: Math.floor(ageDays * 10) / 10,
      runDirPath,
      estimatedBytes,
    });
  }

  return {
    evaluatedAt: new Date(nowMs).toISOString(),
    policy,
    eligibleRuns,
    protectedRuns,
    estimatedReclaimBytes: eligibleRuns.reduce((acc, r) => acc + r.estimatedBytes, 0),
  };
}

function isRunEligibleUnderPolicy(
  db: TekonDatabase,
  runId: string,
  policy: RetentionPolicyConfig,
  nowMs: number,
): boolean {
  // Never purge or finish purging a forensically quarantined run (closes B-MF-25!)
  try {
    const qRow = db
      .prepare('select quarantine_reason from workflow_instances where id = ?')
      .get(runId) as { quarantine_reason: string | null } | undefined;
    if (qRow?.quarantine_reason) {
      return false;
    }
  } catch {
    // older schema without quarantine_reason column
  }
  const rows = db
    .prepare(
      `select id, status, updated_at from workflow_instances order by updated_at desc, id desc`,
    )
    .all() as Array<{ id: string; status: string; updated_at: string }>;
  const purged = new Set(
    hasTable(db, 'retention_purges')
      ? (
          db
            .prepare("select run_id from retention_purges where status in ('purged', 'purged_pending_rm')")
            .all() as Array<{ run_id: string }>
        ).map((r) => r.run_id)
      : [],
  );

  let terminalRank = 0;
  let targetRow: { id: string; status: string; updated_at: string } | null = null;
  for (const r of rows) {
    if (!TERMINAL_STATUSES.has(r.status) || purged.has(r.id)) continue;
    terminalRank += 1;
    if (r.id === runId) {
      targetRow = r;
      break;
    }
  }
  if (!targetRow) return false;
  if (terminalRank <= policy.keepMinRuns) return false;
  const updatedMs = Date.parse(targetRow.updated_at);
  const ageDays = Number.isFinite(updatedMs) ? Math.max(0, (nowMs - updatedMs) / 86_400_000) : 0;
  if (ageDays < policy.maxAgeDays) return false;

  const activeLease = db
    .prepare(
      'select 1 from worktree_leases where run_id = ? and (released_at is null or human_touched = 1) limit 1',
    )
    .get(runId);
  if (activeLease) return false;

  const pendingHandoff = db
    .prepare(
      "select 1 from external_tasks where run_id = ? and status in ('offered', 'claimed', 'submitted') limit 1",
    )
    .get(runId);
  if (pendingHandoff) return false;

  return true;
}

/**
 * R2-1/2 + R3-2 + R4-2: Recovers BOTH `purged_pending_rm` and `quarantined` records under
 * the SQLite retention lock, using strict `lstatSync` (`ENOENT` only) for absence confirmation!
 */
function recoverInterruptedPurgesLocked(
  db: TekonDatabase,
  repoPath: string,
  quarantineRoot: string,
  nowMs: number,
): { recoveredRunIds: string[]; reclaimedBytes: number } {
  if (!hasTable(db, 'retention_purges')) return { recoveredRunIds: [], reclaimedBytes: 0 };
  const nowIso = new Date(nowMs).toISOString();
  const runsRoot = resolve(repoPath, '.tekon', 'runs');
  const recoveredRunIds: string[] = [];
  let reclaimedBytes = 0;

  // Phase A: Finish physical deletion for already-committed `purged_pending_rm` rows (ZERO duplicate audit!)
  const pendingRmRows = db
    .prepare(
      `select run_id, quarantine_path, reclaimed_bytes
       from retention_purges where status = 'purged_pending_rm'`,
    )
    .all() as Array<{ run_id: string; quarantine_path: string | null; reclaimed_bytes: number }>;

  for (const r of pendingRmRows) {
    // Re-check forensic quarantine BEFORE physical rmSync so a run quarantined mid-purge is NEVER destroyed! (Closes B-MF-25!)
    const wfQuar = db
      .prepare('select quarantine_reason from workflow_instances where id = ?')
      .get(r.run_id) as { quarantine_reason: string | null } | undefined;
    if (wfQuar?.quarantine_reason) {
      continue;
    }
    const check = inspectDirInsideRoot(quarantineRoot, r.quarantine_path);
    if (check.state === 'unsafe') {
      throw new Error(
        `RETENTION_RECOVERY_UNSAFE: 待清理记录 ${r.run_id} 隔离路径校验失败（${check.reason}），已保留记录等待人工核查。`,
      );
    }
    if (check.state === 'present') {
      rmSync(check.realPath, { recursive: true, force: true });
      const afterProbe = probePathLstat(check.realPath);
      if (afterProbe.kind !== 'enoent') {
        throw new Error(
          `RETENTION_RECOVERY_DELETE_FAILED: 无法确认隔离目录 '${check.realPath}' 已删除 (${afterProbe.kind})。`,
        );
      }
      reclaimedBytes += Number(r.reclaimed_bytes ?? 0);
    }
    // Confirmed ENOENT (either freshly deleted or already missing): finalize `purged`
    db.prepare(
      `update retention_purges set status = 'purged', completed_at = coalesce(completed_at, ?)
       where run_id = ? and status = 'purged_pending_rm'`,
    ).run(nowIso, r.run_id);
    recoveredRunIds.push(r.run_id);
  }

  // Phase B: Recover interrupted `quarantined` rows with full protection revalidation
  const quarantinedRows = db
    .prepare(
      `select run_id, quarantine_path, reclaimed_bytes, policy_json
       from retention_purges where status = 'quarantined'`,
    )
    .all() as Array<{
    run_id: string;
    quarantine_path: string | null;
    reclaimed_bytes: number;
    policy_json: string;
  }>;

  for (const r of quarantinedRows) {
    const check = inspectDirInsideRoot(quarantineRoot, r.quarantine_path);
    if (check.state === 'unsafe') {
      throw new Error(
        `RETENTION_RECOVERY_UNSAFE: 中断意图 ${r.run_id} 隔离路径校验失败（${check.reason}），已保留恢复记录。`,
      );
    }
    if (check.state === 'missing') {
      const origCheck = inspectDirInsideRoot(runsRoot, join(runsRoot, r.run_id));
      if (origCheck.state === 'present') {
        // Confirmed interrupted BEFORE rename: original directory is intact & verified
        db.prepare("delete from retention_purges where run_id = ? and status = 'quarantined'").run(r.run_id);
        continue;
      }
      throw new Error(
        `RETENTION_RECOVERY_MISSING_BOTH: 中断意图 ${r.run_id} 的隔离目录已缺失且原目录状态为 '${origCheck.state}'，已保留记录等待核查。`,
      );
    }

    const qPath = check.realPath;
    let parsedPolicy: RetentionPolicyConfig = { maxAgeDays: 30, keepMinRuns: 10 };
    try {
      parsedPolicy = normalizePolicy(JSON.parse(r.policy_json) as Partial<RetentionPolicyConfig>);
    } catch {
      // keep safe defaults
    }

    const stillEligible = db
      .transaction(() => isRunEligibleUnderPolicy(db, r.run_id, parsedPolicy, nowMs))
      .immediate();

    if (!stillEligible) {
      const originalPath = join(runsRoot, r.run_id);
      const origBefore = probePathLstat(originalPath);
      if (origBefore.kind === 'enoent') {
        mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
        renameSync(qPath, originalPath);
      }
      const origAfter = inspectDirInsideRoot(runsRoot, originalPath);
      const qAfter = probePathLstat(qPath);
      if (origAfter.state === 'present' && qAfter.kind === 'enoent') {
        db.prepare("delete from retention_purges where run_id = ? and status = 'quarantined'").run(r.run_id);
        continue;
      }
      throw new Error(
        `RETENTION_RECOVERY_RESTORE_FAILED: 任务 ${r.run_id} 恢复原目录失败，已保留隔离意图等待人工处理。`,
      );
    }

    const committed = db
      .transaction(() => {
        if (!isRunEligibleUnderPolicy(db, r.run_id, parsedPolicy, nowMs)) return false;
        const upd = db
          .prepare(
            `update retention_purges set status = 'purged_pending_rm', completed_at = ?
             where run_id = ? and status = 'quarantined' and quarantine_path = ?`,
          )
          .run(nowIso, r.run_id, r.quarantine_path);
        if (upd.changes !== 1) return false;
        db.prepare('update artifacts set archived = 1 where run_id = ?').run(r.run_id);
        appendAuditEventTxn(db, {
          runId: r.run_id,
          type: 'retention.purged',
          payload: {
            reclaimedBytes: r.reclaimed_bytes,
            policy: parsedPolicy,
            recoveredFromQuarantine: true,
            auditEventsPreserved: true,
          },
        });
        return true;
      })
      .immediate();

    if (committed) {
      rmSync(qPath, { recursive: true, force: true });
      const afterProbe = probePathLstat(qPath);
      if (afterProbe.kind === 'enoent') {
        db.prepare(
          `update retention_purges set status = 'purged' where run_id = ? and status = 'purged_pending_rm'`,
        ).run(r.run_id);
        recoveredRunIds.push(r.run_id);
        reclaimedBytes += Number(r.reclaimed_bytes ?? 0);
      }
    }
  }
  return { recoveredRunIds, reclaimedBytes };
}

/**
 * Applies a lifecycle retention policy under a zero-race SQLite `retention_locks` mutex
 * using a 3-state recoverable protocol (`quarantined -> purged_pending_rm -> purged`).
 */
export function applyRetentionPolicy(
  db: TekonDatabase,
  repoPath: string,
  options: {
    policy?: Partial<RetentionPolicyConfig>;
    apply?: boolean;
    nowMs?: number;
  } = {},
): RetentionApplyResult {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const normalizedPolicy = normalizePolicy(options.policy);

  if (options.apply !== true) {
    const plan = evaluateRetentionPlan(db, repoPath, normalizedPolicy, nowMs);
    return {
      dryRun: true,
      plan,
      purgedRunIds: [],
      recoveredRunIds: [],
      reclaimedBytes: 0,
      auditEventsPreserved: true,
    };
  }

  const releaseLock = acquireRetentionLock(db);
  try {
    const runsRoot = resolve(repoPath, '.tekon', 'runs');
    const quarantineRoot = resolve(repoPath, '.tekon', '.retention-quarantine');
    const recovered = recoverInterruptedPurgesLocked(db, repoPath, quarantineRoot, nowMs);

    const plan = evaluateRetentionPlan(db, repoPath, normalizedPolicy, nowMs);
    const purgedRunIds: string[] = [];
    let reclaimedBytes = recovered.reclaimedBytes;

    for (const cand of plan.eligibleRuns) {
      const targetCheck = inspectDirInsideRoot(runsRoot, cand.runDirPath);
      if (targetCheck.state !== 'present') continue;
      const realTarget = targetCheck.realPath;

      mkdirSync(quarantineRoot, { recursive: true, mode: 0o700 });
      const quarantinePath = join(
        quarantineRoot,
        `${cand.runId}-${randomBytes(4).toString('hex')}`,
      );

      const claimed = db
        .transaction(() => {
          if (!isRunEligibleUnderPolicy(db, cand.runId, normalizedPolicy, nowMs)) return false;
          if (hasTable(db, 'retention_purges')) {
            const existing = db
              .prepare('select status from retention_purges where run_id = ?')
              .get(cand.runId) as { status?: string } | undefined;
            if (existing) return false;
            db.prepare(
              `insert into retention_purges
                 (run_id, status, quarantine_path, reclaimed_bytes, policy_json, created_at)
               values (?, 'quarantined', ?, ?, ?, ?)`,
            ).run(
              cand.runId,
              quarantinePath,
              cand.estimatedBytes,
              JSON.stringify(normalizedPolicy),
              nowIso,
            );
          }
          return true;
        })
        .immediate();

      if (!claimed) continue;

      let movedToQuarantine = false;
      try {
        renameSync(realTarget, quarantinePath);
        movedToQuarantine = true;

        db.transaction(() => {
          if (!isRunEligibleUnderPolicy(db, cand.runId, normalizedPolicy, nowMs)) {
            throw new Error('RETENTION_ELIGIBILITY_CHANGED: 任务保护条件已变化，已中止清理并回滚。');
          }
          if (hasTable(db, 'retention_purges')) {
            const upd = db
              .prepare(
                `update retention_purges set status = 'purged_pending_rm', completed_at = ?
                 where run_id = ? and status = 'quarantined' and quarantine_path = ?`,
              )
              .run(nowIso, cand.runId, quarantinePath);
            if (upd.changes !== 1) {
              throw new Error('RETENTION_INTENT_CONFLICT: 留存意图状态不匹配，拒绝提交清理。');
            }
          }
          db.prepare('update artifacts set archived = 1 where run_id = ?').run(cand.runId);
          appendAuditEventTxn(db, {
            runId: cand.runId,
            type: 'retention.purged',
            payload: {
              reclaimedBytes: cand.estimatedBytes,
              policy: normalizedPolicy,
              auditEventsPreserved: true,
            },
          });
        }).immediate();
      } catch (err) {
        // Only delete intent row if original directory is verified restored via lstatSync AND quarantine is ENOENT!
        let restoredCleanly = !movedToQuarantine;
        if (movedToQuarantine && probePathLstat(quarantinePath).kind === 'stat' && probePathLstat(realTarget).kind === 'enoent') {
          try {
            renameSync(quarantinePath, realTarget);
            restoredCleanly =
              inspectDirInsideRoot(runsRoot, realTarget).state === 'present' &&
              probePathLstat(quarantinePath).kind === 'enoent';
          } catch {
            restoredCleanly = false;
          }
        }
        if (restoredCleanly && hasTable(db, 'retention_purges')) {
          try {
            db.prepare(
              "delete from retention_purges where run_id = ? and status = 'quarantined' and quarantine_path = ?",
            ).run(cand.runId, quarantinePath);
          } catch {
            // ignore
          }
        }
        throw err;
      }

      rmSync(quarantinePath, { recursive: true, force: true });
      if (probePathLstat(quarantinePath).kind === 'enoent') {
        if (hasTable(db, 'retention_purges')) {
          db.prepare(
            `update retention_purges set status = 'purged'
             where run_id = ? and status = 'purged_pending_rm'`,
          ).run(cand.runId);
        }
        reclaimedBytes += cand.estimatedBytes;
        purgedRunIds.push(cand.runId);
      }
    }

    return {
      dryRun: false,
      plan,
      purgedRunIds,
      recoveredRunIds: recovered.recoveredRunIds,
      reclaimedBytes,
      auditEventsPreserved: true,
    };
  } finally {
    releaseLock();
  }
}

export async function evaluateRetentionPlanWithLock(
  db: TekonDatabase,
  repoPath: string,
  policyInput: Partial<RetentionPolicyConfig> = {},
  nowMs = Date.now(),
): Promise<RetentionPlan> {
  return withProjectLifecycleLock(repoPath, async () =>
    evaluateRetentionPlan(db, repoPath, policyInput, nowMs),
  );
}

export async function applyRetentionPolicyWithLock(
  db: TekonDatabase,
  repoPath: string,
  options: {
    policy?: Partial<RetentionPolicyConfig>;
    apply?: boolean;
    nowMs?: number;
  } = {},
): Promise<RetentionApplyResult> {
  return withProjectLifecycleLock(repoPath, async () =>
    applyRetentionPolicy(db, repoPath, options),
  );
}
