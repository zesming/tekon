import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

import {
  abortWorkerReassignIntent,
  acquireWorkerJobWipPullLock,
  appendHubAuditEvent,
  assertRegisteredProjectRepoIdentity,
  assertTrustedHubUrl,
  cancelWorkerJob,
  createOwnerLocalPrincipal,
  createWorkerEnrollment,
  createWorkerReassignIntent,
  drainHubWorker,
  enrollWorkerWithHub,
  getLatestWorkerWipArtifact,
  getWorkerJob,
  isWorkerJobWipPullLockAlive,
  listHubWorkers,
  listWorkerJobProgress,
  listWorkerJobs,
  loadWorkerCredentials,
  loadWorkerLocalPolicy,
  markWorkerJobWipPullPendingReconcile,
  openHubDatabase,
  openTekonDatabase,
  probeLocalWorkerCapabilitiesAsync,
  readGitRefOid,
  consumeWorkerJobWipPullLockWithAudit,
  reconcileImmediateWipPullOutcome,
  reconcileStaleWipPullLock,
  releaseProjectNodeWipPullLockVerified,
  reconcileWorkerJobHandoffFromProjectDb,
  redactSecrets,
  registerAbandonedLocalWipPullLock,
  releaseRunBudgetReservation,
  releaseWorkerBudgetReservationChecked,
  releaseWorkerJobWipPullLock,
  reserveRunBudgetSlot,
  resumeHubWorker,
  resumeInterruptedWorkerJob,
  resumeOrReconcileWorkerJob,
  revokeHubWorker,
  settleInterruptedWorkerJobsBudget,
  settleRunBudgetEvent,
  sweepExpiredWorkerLeases,
  TekonWorkerDaemon,
  toPublicWorkerJobView,
  updateWorkerJobWipPullOids,
  verifyAndLandIncrementalBundle,
  verifyLandedCommitPackIntegrity,
  withRepoWritebackLock,
  type WorkerJobStatus,
} from '@tekon/core';

import type { CliIO } from '../lib/context.js';

export async function commandWorker(argv: string[], io: CliIO): Promise<number> {
  const [subcommand, ...rest] = argv;
  const userHome = process.env.TEKON_HOME_OVERRIDE;
  const owner = createOwnerLocalPrincipal();

  if (!subcommand || subcommand === 'list' || subcommand === 'status') {
    const args = parseArgs({
      args: subcommand ? rest : argv,
      options: {
        all: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const db = openHubDatabase({ userHome });
    try {
      const swept = sweepExpiredWorkerLeases(db);
      if (swept.interruptedJobIds.length > 0 || swept.noProgressJobIds.length > 0) {
        settleInterruptedWorkerJobsBudget(db, [
          ...swept.interruptedJobIds,
          ...swept.noProgressJobIds,
        ]);
      }
      const workers = listHubWorkers(db, { includeRevoked: args.values.all });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ workers }, null, 2)}\n`);
        return 0;
      }
      if (workers.length === 0) {
        io.stdout.write('暂无已注册的远端执行节点（Worker）。可使用 `tekon worker token-create` 生成一次性接入码。\n');
        return 0;
      }
      for (const w of workers) {
        const caps = [...w.capabilities.tools, ...w.capabilities.labels].slice(0, 8).join(',');
        const authPairs = Object.entries(w.capabilities.executorAuth ?? {})
          .map(([k, v]) => `${k}:${v}`)
          .join(',');
        const protoCount = (w.capabilities.protocolFeatures ?? []).length;
        io.stdout.write(
          `${w.id}  ${w.name}  [${w.status}]  ${w.os}/${w.arch}  load=${w.activeJobs}/${w.maxConcurrency}  ro=${w.policySummary.readOnly}  auth=${authPairs || '-'}  proto=${protoCount}  caps=${caps || '-'}\n`,
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === 'token-create') {
    const args = parseArgs({
      args: rest,
      options: {
        label: { type: 'string', default: 'Remote Worker' },
        projects: { type: 'string', default: '*' },
        'trust-zone': { type: 'string', default: 'remote-worker' },
        ttl: { type: 'string', default: '10' },
        hub: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const projectIds = args.values.projects
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (projectIds.length === 0) {
      throw new Error('INVALID_WORKER_PROJECTS: --projects 不能为空，请指定项目 ID 或 "*"。');
    }
    const db = openHubDatabase({ userHome });
    try {
      const created = createWorkerEnrollment(db, {
        label: args.values.label.trim() || args.positionals[0]?.trim() || 'Remote Worker',
        projectIds,
        trustZone: args.values['trust-zone'].trim() || 'remote-worker',
        ttlMinutes: Number(args.values.ttl) || 10,
        issuer: owner,
      });
      const hubUrl = args.values.hub?.trim() || process.env.TEKON_PUBLIC_URL || 'http://127.0.0.1:3000';
      const enrollCommand = `tekon worker enroll --hub ${hubUrl} --code ${created.enrollmentCode}`;
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ ...created, enrollCommand }, null, 2)}\n`);
      } else {
        io.stdout.write(
          [
            `enrollmentId=${created.enrollment.id}`,
            `label=${created.enrollment.label}`,
            `projects=${created.enrollment.projectIds.join(',')}`,
            `expiresAt=${created.enrollment.expiresAt}`,
            `enrollmentCode=${created.enrollmentCode}`,
            `enrollCommand=${enrollCommand}`,
            '',
          ].join('\n'),
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === 'enroll') {
    const args = parseArgs({
      args: rest,
      options: {
        hub: { type: 'string' },
        code: { type: 'string' },
        name: { type: 'string' },
        labels: { type: 'string' },
        'read-only': { type: 'boolean', default: false },
        'max-concurrency': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const hubUrl = args.values.hub?.trim();
    const code = args.values.code?.trim();
    if (!hubUrl || !code) {
      throw new Error('用法: tekon worker enroll --hub <hubUrl> --code <wrk_code> [--name <name>] [--labels <a,b>] [--read-only]');
    }
    const basePolicy = loadWorkerLocalPolicy({ userHome });
    const policy = {
      ...basePolicy,
      readOnly: basePolicy.readOnly || Boolean(args.values['read-only']),
      maxConcurrency: args.values['max-concurrency']
        ? Math.max(1, Math.min(16, Number(args.values['max-concurrency'])))
        : basePolicy.maxConcurrency,
    };
    const extraLabels = args.values.labels
      ? args.values.labels.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const capabilities = await probeLocalWorkerCapabilitiesAsync(policy, { extraLabels, userHome });
    const creds = await enrollWorkerWithHub({
      hubUrl,
      code,
      name: args.values.name,
      userHome,
      policy,
      capabilities,
    });
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify({ workerId: creds.workerId, name: creds.name, hubUrl: creds.hubUrl, keyFingerprint: creds.hubSigningKeyFingerprint }, null, 2)}\n`);
    } else {
      io.stdout.write(
        [
          `enrolled=true`,
          `workerId=${creds.workerId}`,
          `name=${creds.name}`,
          `hubUrl=${creds.hubUrl}`,
          `hubSigningKeyFingerprint=${creds.hubSigningKeyFingerprint}`,
          '提示: 运行 `tekon worker start` 启动纯出站执行守护进程（零入站端口）。',
          '',
        ].join('\n'),
      );
    }
    return 0;
  }

  if (subcommand === 'start') {
    const args = parseArgs({
      args: rest,
      options: {
        hub: { type: 'string' },
        labels: { type: 'string' },
        'read-only': { type: 'boolean', default: false },
        'poll-ms': { type: 'string', default: '1500' },
        'heartbeat-ms': { type: 'string', default: '10000' },
        once: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const creds = loadWorkerCredentials(userHome);
    if (!creds) {
      throw new Error('未找到本地 Worker 凭据，请先执行 `tekon worker enroll --hub <url> --code <wrk_...>`。');
    }
    // P1-14: Credentials are strictly pinned to enrolled Hub origin! Reject cross-origin `--hub` override!
    const enrolledOrigin = assertTrustedHubUrl(creds.hubUrl).origin;
    if (args.values.hub?.trim()) {
      const requestedOrigin = assertTrustedHubUrl(args.values.hub.trim()).origin;
      if (requestedOrigin !== enrolledOrigin) {
        throw new Error(
          `WORKER_HUB_ORIGIN_MISMATCH: 本地凭据绑定至 ${enrolledOrigin}，禁止重定向到 ${requestedOrigin}；如需更换 Hub 请重新执行 tekon worker enroll。`,
        );
      }
    }
    // P1-07: Enforce enrollment-time persisted constraints (`--read-only`, `--max-concurrency`)!
    const basePolicy = loadWorkerLocalPolicy({
      userHome,
      enforcedConstraints: creds.enforcedConstraints,
    });
    const policy = {
      ...basePolicy,
      readOnly: basePolicy.readOnly || Boolean(args.values['read-only']),
    };
    const extraLabels = args.values.labels
      ? args.values.labels.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const capabilities = await probeLocalWorkerCapabilitiesAsync(policy, { extraLabels, userHome });
    const daemon = new TekonWorkerDaemon({
      credentials: creds,
      policy,
      capabilities,
      enablePeriodicCapabilityRefresh: true,
      extraLabels,
      userHome,
      pollIntervalMs: Number(args.values['poll-ms']) || 1500,
      heartbeatIntervalMs: Number(args.values['heartbeat-ms']) || 10000,
      keepAlive: !args.values.once,
      onLog: (line) => io.stdout.write(`${line}\n`),
    });
    if (args.values.once) {
      await daemon.sendHeartbeat();
      const ran = await daemon.pollOnce();
      io.stdout.write(`workerId=${creds.workerId} polled=true executedJob=${ran}\n`);
      return 0;
    }
    await daemon.start();
    io.stdout.write(`Tekon Worker running (${creds.workerId} -> ${creds.hubUrl}). Press Ctrl+C to stop.\n`);
    await new Promise<void>((resolveStop) => {
      const stop = () => {
        void daemon.stop().finally(() => resolveStop());
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    return 0;
  }

  if (subcommand === 'drain' || subcommand === 'resume' || subcommand === 'revoke') {
    const args = parseArgs({
      args: rest,
      options: { json: { type: 'boolean', default: false } },
      allowPositionals: true,
    });
    const workerId = args.positionals[0]?.trim();
    if (!workerId) {
      throw new Error(`用法: tekon worker ${subcommand} <workerId>`);
    }
    const db = openHubDatabase({ userHome });
    try {
      if (subcommand === 'drain') {
        const w = drainHubWorker(db, workerId, owner);
        io.stdout.write(args.values.json ? `${JSON.stringify({ worker: w }, null, 2)}\n` : `drained=${w.id} status=${w.status}\n`);
      } else if (subcommand === 'resume') {
        const w = resumeHubWorker(db, workerId, owner);
        io.stdout.write(args.values.json ? `${JSON.stringify({ worker: w }, null, 2)}\n` : `resumed=${w.id} status=${w.status}\n`);
      } else {
        const activeIds = (
          db
            .prepare(
              `select id from hub_worker_jobs
               where assigned_worker_id = ? and status in ('leased', 'running')`,
            )
            .all(workerId) as Array<{ id: string }>
        ).map((r) => r.id);
        const res = revokeHubWorker(db, workerId, owner);
        if (activeIds.length > 0) {
          const newlyInterrupted = activeIds.filter((jid) => getWorkerJob(db, jid)?.status === 'interrupted');
          settleInterruptedWorkerJobsBudget(db, newlyInterrupted);
        }
        io.stdout.write(
          args.values.json
            ? `${JSON.stringify(res, null, 2)}\n`
            : `revoked=${res.workerId} interruptedJobs=${res.interruptedJobs}\n`,
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === 'jobs') {
    const args = parseArgs({
      args: rest,
      options: {
        status: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const db = openHubDatabase({ userHome });
    try {
      const jobs = listWorkerJobs(db, {
        status: args.values.status as WorkerJobStatus | undefined,
      });
      if (args.values.json) {
        // P1-09: Always sanitize job records in CLI JSON output (never leak internalHandoffToken/payload/leaseId!)
        io.stdout.write(`${JSON.stringify({ jobs: jobs.map(toPublicWorkerJobView) }, null, 2)}\n`);
        return 0;
      }
      if (jobs.length === 0) {
        io.stdout.write('暂无远端 Worker 任务记录。\n');
        return 0;
      }
      for (const j of jobs) {
        io.stdout.write(
          `${j.id}  [${j.status}]  kind=${j.jobKind}  run=${j.runId}  node=${j.nodeId}  worker=${j.assignedWorkerId ?? j.targetWorkerId ?? 'any'}  attempt=${j.attempt}\n`,
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === 'resume-job') {
    const args = parseArgs({
      args: rest,
      options: {
        worker: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const jobId = args.positionals[0]?.trim();
    if (!jobId) {
      throw new Error('用法: tekon worker resume-job <jobId> [--worker <workerId>]');
    }
    const db = openHubDatabase({ userHome });
    try {
      const existingBefore = getWorkerJob(db, jobId);
      if (!existingBefore) {
        throw new Error(`WORKER_JOB_NOT_FOUND: 找不到对应的远端任务 '${jobId}'。`);
      }
      if (existingBefore.payload.standaloneManual === true) {
        const { job, reconciled } = resumeOrReconcileWorkerJob(db, {
          jobId,
          actor: owner,
          targetWorkerId: args.values.worker?.trim() || undefined,
        });
        io.stdout.write(
          args.values.json
            ? `${JSON.stringify({ job: toPublicWorkerJobView(job), ...(reconciled ? { reconciled: true } : {}) }, null, 2)}\n`
            : `resumedJob=${job.id} status=${job.status} attempt=${job.attempt}${reconciled ? ' reconciled=true' : ''}\n`,
        );
        return 0;
      }
      // For handoff_claim jobs, perform cross-DB reconciliation FIRST (so unreachable/missing projects
      // return HANDOFF_RECONCILE_UNKNOWN and committed jobs reconcile without burning reassign budget!)
      if (existingBefore.jobKind === 'handoff_claim') {
        const rec = reconcileWorkerJobHandoffFromProjectDb(db, existingBefore, { actor: owner });
        if (rec.outcome === 'committed') {
          io.stdout.write(
            args.values.json
              ? `${JSON.stringify({ job: toPublicWorkerJobView(rec.job), reconciled: true }, null, 2)}\n`
              : `resumedJob=${rec.job.id} status=${rec.job.status} attempt=${rec.job.attempt} reconciled=true\n`,
          );
          return 0;
        }
        if (rec.outcome === 'unknown') {
          throw new Error(`HANDOFF_RECONCILE_UNKNOWN: ${rec.reason}`);
        }
      }
      const nextAttempt = existingBefore.attempt + 1;
      // Unique per-request reservationId + durable Hub reassign intent so Hub startup/periodic sweepers
      // NEVER delete an active CLI reassignment's reservation!
      const reassignResId = `wreassign:${existingBefore.id}:a${nextAttempt}:${randomUUID().slice(0, 8)}`;
      const verifiedProj = assertRegisteredProjectRepoIdentity(db, existingBefore.projectId, {
        requireInitializedDb: true,
      });
      createWorkerReassignIntent(db, {
        reservationId: reassignResId,
        projectId: existingBefore.projectId,
        runId: existingBefore.runId,
        jobId: existingBefore.id,
        expectedAttempt: existingBefore.attempt,
        nextAttempt,
      });
      const projDb = openTekonDatabase({ filename: verifiedProj.dbPath });
      let reservedReassign = false;
      try {
        const res = reserveRunBudgetSlot(projDb, {
          runId: existingBefore.runId,
          reservationId: reassignResId,
          kind: 'worker_reassign',
          workerJobId: existingBefore.id,
          workerAttempt: nextAttempt,
          invocationId: 'reassign',
          attemptUnits: 0,
          reassignmentUnits: 1,
          fanoutSlots: 0,
        });
        if (!res.allowed) {
          abortWorkerReassignIntent(db, reassignResId);
          throw new Error(
            `RUN_BUDGET_EXCEEDED: 改派/恢复任务触发 Run 级改派次数硬熔断 (${res.trip?.reason ?? 'RUN_BUDGET_REASSIGNMENTS_EXCEEDED'})。`,
          );
        }
        reservedReassign = true;
        const job = resumeInterruptedWorkerJob(db, {
          jobId,
          actor: owner,
          expectedAttempt: existingBefore.attempt,
          reservationId: reassignResId,
          targetWorkerId: args.values.worker?.trim() || undefined,
          handoffReconcileVerified: existingBefore.jobKind === 'handoff_claim' ? true : undefined,
        });
        // Once resumeInterruptedWorkerJob has durably committed in Hub DB, NEVER release the reservation on settle failure!
        reservedReassign = false;
        settleRunBudgetEvent(projDb, {
          runId: job.runId,
          idempotencyKey: `worker_reassign:${job.id}:${job.attempt}`,
          source: 'worker_reassign',
          reservationId: reassignResId,
          workerJobId: job.id,
          workerAttempt: job.attempt,
          invocationId: 'reassign',
          attemptUnits: 0,
          reassignmentUnits: 1,
        });
        io.stdout.write(
          args.values.json
            ? `${JSON.stringify({ job: toPublicWorkerJobView(job) }, null, 2)}\n`
            : `resumedJob=${job.id} status=${job.status} attempt=${job.attempt}\n`,
        );
        return 0;
      } catch (err) {
        if (reservedReassign) {
          try {
            abortWorkerReassignIntent(db, reassignResId, { enqueueReleaseOutbox: true });
            releaseWorkerBudgetReservationChecked(projDb, {
              idempotencyKey: `orphan_release:${reassignResId}`,
              runId: existingBefore.runId,
              reservationId: reassignResId,
              workerJobId: existingBefore.id,
              workerAttempt: nextAttempt,
              invocationId: 'reassign',
            });
          } catch {
            // Durable release outbox enqueued above will retry idempotently
          }
        } else {
          try {
            abortWorkerReassignIntent(db, reassignResId);
          } catch {
            // ignore
          }
        }
        throw err;
      } finally {
        projDb.close();
      }
    } finally {
      db.close();
    }
  }

  if (subcommand === 'cancel-job') {
    const args = parseArgs({
      args: rest,
      options: {
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const jobId = args.positionals[0]?.trim();
    if (!jobId) {
      throw new Error('用法: tekon worker cancel-job <jobId> [--json]');
    }
    const db = openHubDatabase({ userHome });
    try {
      const before = getWorkerJob(db, jobId);
      const job = cancelWorkerJob(db, { jobId, actor: owner });
      if (
        before &&
        (before.status === 'leased' || before.status === 'running') &&
        job.status === 'cancelled'
      ) {
        settleInterruptedWorkerJobsBudget(db, [job.id]);
      }
      io.stdout.write(
        args.values.json
          ? `${JSON.stringify({ job: toPublicWorkerJobView(job) }, null, 2)}\n`
          : `cancelledJob=${job.id} status=${job.status}\n`,
      );
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === 'progress') {
    const args = parseArgs({
      args: rest,
      options: {
        limit: { type: 'string' },
        'since-seq': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const jobId = args.positionals[0]?.trim();
    if (!jobId) {
      throw new Error('用法: tekon worker progress <jobId> [--limit <n>] [--since-seq <n>] [--json]');
    }
    const db = openHubDatabase({ userHome });
    try {
      const job = getWorkerJob(db, jobId);
      if (!job) {
        throw new Error(`WORKER_JOB_NOT_FOUND: 找不到对应的远端任务 '${jobId}'。`);
      }
      const allEvents = listWorkerJobProgress(db, {
        jobId,
        limit: args.values.limit ? Number(args.values.limit) : 200,
      });
      const sinceSeq = args.values['since-seq'] ? Number(args.values['since-seq']) : undefined;
      const events =
        sinceSeq !== undefined ? allEvents.filter((e) => e.seq > sinceSeq) : allEvents;
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ jobId, events }, null, 2)}\n`);
        return 0;
      }
      if (events.length === 0) {
        io.stdout.write('暂无远端任务进度事件。\n');
        return 0;
      }
      for (const ev of events) {
        io.stdout.write(
          `#${ev.seq} [${ev.createdAt}] a${ev.attempt} ${ev.eventType} ${JSON.stringify(ev.payload)}\n`,
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === 'pull-wip') {
    const args = parseArgs({
      args: rest,
      options: {
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const jobId = args.positionals[0]?.trim();
    if (!jobId) {
      throw new Error('用法: tekon worker pull-wip <jobId> [--json]');
    }
    const db = openHubDatabase({ userHome });
    try {
      const job = getWorkerJob(db, jobId);
      if (!job) {
        throw new Error(`WORKER_JOB_NOT_FOUND: 找不到对应的远端任务 '${jobId}'。`);
      }
      if (!job.requiresWrite) {
        throw new Error('WRITEBACK_READONLY_FORBIDDEN: 只读任务不允许拉回 WIP 代码分支。');
      }
      if (job.writebackWriteScopeCorrupted) {
        throw new Error('WRITEBACK_SCOPE_CORRUPTED: 任务冻结写域损坏，拒绝拉回 WIP 代码分支。');
      }
      const wip = getLatestWorkerWipArtifact(db, jobId, job.attempt, job.assignedWorkerId);
      if (!wip) {
        throw new Error('WORKER_WIP_NOT_FOUND: 该任务当前代次暂无可拉回的 WIP 代码快照。');
      }
      const verifiedProj = assertRegisteredProjectRepoIdentity(db, job.projectId, {
        requireInitializedDb: job.payload.standaloneManual !== true,
      });
      const wipBranch = `tekon/wip/${job.runId}/${job.nodeId}`;
      const wipRef = `refs/heads/${wipBranch}`;
      const wipLockId = `wip_${randomUUID().slice(0, 12)}`;
      const projWipLockTag = `wip_pull:${job.id}:${wipLockId}`;
      const verifyPullWipAuthorized = () => {
        const freshJob = getWorkerJob(db, jobId);
        if (
          !freshJob ||
          !freshJob.requiresWrite ||
          freshJob.writebackWriteScopeCorrupted ||
          freshJob.attempt !== job.attempt ||
          freshJob.assignedWorkerId !== job.assignedWorkerId
        ) {
          throw new Error(
            'WRITEBACK_STALE_GENERATION: Hub 任务身份、代次或写权限在拉回期间发生变化，拒绝落地 WIP 快照。',
          );
        }
        if (freshJob.wipPullLockId !== wipLockId) {
          throw new Error(
            `WRITEBACK_LOCK_CONFLICT: Hub WIP 拉回锁归属已变化 (expected=${wipLockId}, actual=${freshJob.wipPullLockId ?? 'none'})，拒绝提交。`,
          );
        }
        const latestWip = getLatestWorkerWipArtifact(
          db,
          freshJob.id,
          freshJob.attempt,
          freshJob.assignedWorkerId,
        );
        if (!latestWip || latestWip.id !== wip.id) {
          throw new Error(
            'WRITEBACK_STALE_GENERATION: 当前 WIP 快照已被取代或失效，拒绝落地旧 WIP。',
          );
        }
        const reVerified = assertRegisteredProjectRepoIdentity(db, freshJob.projectId, {
          requireInitializedDb: freshJob.payload.standaloneManual !== true,
        });
        if (
          reVerified.repoPath !== verifiedProj.repoPath ||
          reVerified.fingerprint !== verifiedProj.fingerprint
        ) {
          throw new Error(
            'PROJECT_REPO_IDENTITY_MISMATCH: 项目登记仓库路径或指纹在拉回期间发生变化，拒绝落地 WIP 快照。',
          );
        }
        if (freshJob.payload.standaloneManual === true) return;
        if (freshJob.writebackAttemptGeneration == null) {
          throw new Error(
            'WRITEBACK_STALE_GENERATION: 项目绑定任务缺少冻结节点代次，拒绝拉回 WIP 代码分支。',
          );
        }
        const projDb = openTekonDatabase({ filename: reVerified.dbPath });
        try {
          const nodeRow = projDb
            .prepare('select attempt_generation, pending_writeback_job_id from nodes where run_id = ? and id = ?')
            .get(freshJob.runId, freshJob.nodeId) as
            | { attempt_generation: number; pending_writeback_job_id: string | null }
            | undefined;
          if (!nodeRow || Number(nodeRow.attempt_generation) !== freshJob.writebackAttemptGeneration) {
            throw new Error(
              'WRITEBACK_STALE_GENERATION: 节点执行代次已推进或失效，拒绝拉回旧代次 WIP 代码分支。',
            );
          }
          if (nodeRow.pending_writeback_job_id !== projWipLockTag) {
            throw new Error(
              `WRITEBACK_LOCK_CONFLICT: 项目节点 WIP 锁归属已变化 (expected=${projWipLockTag}, actual=${nodeRow.pending_writeback_job_id ?? 'none'})，拒绝提交。`,
            );
          }
        } finally {
          projDb.close();
        }
      };
      let hubWipLocked = false;
      let projNodeWipLocked = false;
      let keepWipLockForReconcile = false;
      let gitLanded = false;
      let authoritativeOldOid: string | null = null;
      let authoritativeNewOid: string | null = wip.headCommit ?? null;
      let landed: Awaited<ReturnType<typeof verifyAndLandIncrementalBundle>>;
      try {
        if (job.wipPullLockId && !isWorkerJobWipPullLockAlive(job)) {
          const pDbRec =
            job.payload.standaloneManual !== true
              ? openTekonDatabase({ filename: verifiedProj.dbPath })
              : undefined;
          try {
            await reconcileStaleWipPullLock(db, {
              jobId: job.id,
              repoPath: verifiedProj.repoPath,
              projDb: pDbRec,
            });
          } finally {
            pDbRec?.close();
          }
        }
        const preOldOid =
          (await readGitRefOid(verifiedProj.repoPath, wipRef)) ??
          '0000000000000000000000000000000000000000';
        authoritativeOldOid = preOldOid;
        acquireWorkerJobWipPullLock(db, {
          jobId: job.id,
          expectedAttempt: job.attempt,
          expectedWorkerId: job.assignedWorkerId,
          lockId: wipLockId,
          targetRef: wipRef,
          oldOid: preOldOid,
          newOid: wip.headCommit ?? null,
          artifactId: wip.id,
        });
        hubWipLocked = true;
        if (job.payload.standaloneManual !== true) {
          if (job.writebackAttemptGeneration == null) {
            throw new Error(
              'WRITEBACK_STALE_GENERATION: 项目绑定任务缺少冻结节点代次，拒绝拉回 WIP 代码分支。',
            );
          }
          const projDbLock = openTekonDatabase({ filename: verifiedProj.dbPath });
          try {
            const tx = projDbLock.transaction(() => {
              const nRow = projDbLock
                .prepare(
                  'select attempt_generation, pending_writeback_job_id from nodes where run_id = ? and id = ?',
                )
                .get(job.runId, job.nodeId) as
                | { attempt_generation: number; pending_writeback_job_id: string | null }
                | undefined;
              if (!nRow || Number(nRow.attempt_generation) !== job.writebackAttemptGeneration) {
                throw new Error(
                  'WRITEBACK_STALE_GENERATION: 节点执行代次已推进或失效，拒绝拉回旧代次 WIP 代码分支。',
                );
              }
              if (nRow.pending_writeback_job_id) {
                throw new Error(
                  `WRITEBACK_LOCK_CONFLICT: 节点 '${job.nodeId}' 正由 '${nRow.pending_writeback_job_id}' 锁定，拒绝并发拉回 WIP。`,
                );
              }
              const activeHandoff = projDbLock
                .prepare(
                  `select id from external_tasks
                   where run_id = ? and node_id = ? and status in ('submitted', 'verified')
                   limit 1`,
                )
                .get(job.runId, job.nodeId);
              if (activeHandoff) {
                throw new Error(
                  `WRITEBACK_LOCK_CONFLICT: 节点 '${job.nodeId}' 存在正在提交的外部交接，拒绝并发拉回 WIP。`,
                );
              }
              const upd = projDbLock
                .prepare(
                  `update nodes set pending_writeback_job_id = ?, updated_at = ?
                   where id = ? and run_id = ? and attempt_generation = ? and pending_writeback_job_id is null`,
                )
                .run(
                  projWipLockTag,
                  new Date().toISOString(),
                  job.nodeId,
                  job.runId,
                  job.writebackAttemptGeneration,
                );
              if (upd.changes !== 1) {
                throw new Error('WRITEBACK_LOCK_CONFLICT: 获取项目节点 WIP 拉回锁冲突。');
              }
            });
            tx.immediate();
            projNodeWipLocked = true;
          } finally {
            projDbLock.close();
          }
        }
        verifyPullWipAuthorized();
        const authoritativeBase = job.writebackSourceCommit ?? '';
        if (!/^[0-9a-f]{40}$/iu.test(authoritativeBase)) {
          throw new Error('WRITEBACK_BASE_MISSING: 任务缺少 Hub 权威冻结基线 sourceCommit，拒绝拉回 WIP。');
        }
        if (
          wip.baseCommit &&
          authoritativeBase.toLowerCase() !== wip.baseCommit.toLowerCase()
        ) {
          throw new Error('WRITEBACK_BASE_MISMATCH: WIP 产物基线与任务冻结基线不一致。');
        }
        const baseCommit = authoritativeBase;
        landed = await verifyAndLandIncrementalBundle({
          repoPath: verifiedProj.repoPath,
          bundlePath: wip.storagePath,
          expectedSha256: wip.sha256,
          expectedBaseCommit: baseCommit,
          targetBranch: wipBranch,
          allowedWriteScopes: job.writebackWriteScope ?? undefined,
          assertStillAuthorized: (info) => {
            verifyPullWipAuthorized();
            authoritativeOldOid = info.oldOid;
            authoritativeNewOid = info.newOid;
            const updated = updateWorkerJobWipPullOids(db, {
              jobId: job.id,
              lockId: wipLockId,
              targetRef: info.targetRef,
              oldOid: info.oldOid,
              newOid: info.newOid,
            });
            if (!updated) {
              throw new Error('WRITEBACK_LOCK_CONFLICT: 冻结 WIP 权威 OID 时锁已失效。');
            }
          },
          onPrepared: () => {
            verifyPullWipAuthorized();
          },
          onPacksInstalled: () => {
            verifyPullWipAuthorized();
          },
        });
        gitLanded = true;
        // NEW-02 / R4-13: Clean project node WIP lock FIRST (verified!), then atomically consume Hub lock +
        // write terminal audit! On ANY unlock or audit failure, preserve lock as abandoned and THROW!
        if (projNodeWipLocked) {
          try {
            const projDbUnlock = openTekonDatabase({ filename: verifiedProj.dbPath });
            try {
              releaseProjectNodeWipPullLockVerified(projDbUnlock, {
                runId: job.runId,
                nodeId: job.nodeId,
                jobId: job.id,
                lockId: wipLockId,
              });
              projNodeWipLocked = false;
            } finally {
              projDbUnlock.close();
            }
          } catch (unlockProjErr) {
            keepWipLockForReconcile = true;
            registerAbandonedLocalWipPullLock(wipLockId);
            try {
              markWorkerJobWipPullPendingReconcile(db, { jobId: job.id, lockId: wipLockId });
            } catch {
              // ignore
            }
            throw unlockProjErr;
          }
        }
        if (hubWipLocked) {
          try {
            const consumed = consumeWorkerJobWipPullLockWithAudit(db, {
              jobId: job.id,
              lockId: wipLockId,
              expectedAttempt: job.attempt,
              auditEvent: {
                type: 'hub.worker.wip_pulled',
                principalId: owner.id,
                principalKind: owner.kind,
                projectId: job.projectId,
                payload: {
                  jobId: job.id,
                  artifactId: wip.id,
                  branch: wipBranch,
                  headCommit: landed.newOid,
                },
              },
            });
            if (consumed || !getWorkerJob(db, job.id)?.wipPullLockId) {
              hubWipLocked = false;
            }
          } catch (consumeErr) {
            keepWipLockForReconcile = true;
            registerAbandonedLocalWipPullLock(wipLockId);
            try {
              markWorkerJobWipPullPendingReconcile(db, { jobId: job.id, lockId: wipLockId });
            } catch {
              // ignore
            }
            throw consumeErr;
          }
        }
      } catch (pullErr) {
        const rawMsg = pullErr instanceof Error ? pullErr.message : String(pullErr);
        const isUnknown = rawMsg.startsWith('WRITEBACK_COMMIT_OUTCOME_UNKNOWN');
        // R4-13: Enter lock-preserving state BEFORE any potentially failing audit write,
        // and NEVER emit a contradictory `writeback_rejected` audit after Git ALREADY landed!
        if (isUnknown || gitLanded) {
          keepWipLockForReconcile = true;
          registerAbandonedLocalWipPullLock(wipLockId);
          try {
            markWorkerJobWipPullPendingReconcile(db, { jobId: job.id, lockId: wipLockId });
          } catch {
            // lock stays preserved in Hub & project DB
          }
        }
        try {
          appendHubAuditEvent(db, {
            type:
              isUnknown || gitLanded
                ? 'hub.worker.writeback_outcome_unknown'
                : 'hub.worker.writeback_rejected',
            principalId: owner.id,
            principalKind: owner.kind,
            projectId: job.projectId,
            payload: {
              jobId: job.id,
              artifactId: wip.id,
              stage: gitLanded ? 'pull_wip_post_land_confirm_cli' : 'pull_wip_cli',
              reason: redactSecrets(rawMsg).content.slice(0, 300),
            },
          });
        } catch {
          // NEVER drop lock-preserving state if initial audit throws!
        }
        if (isUnknown && !gitLanded) {
          try {
            const pDbImm =
              job.payload.standaloneManual !== true
                ? openTekonDatabase({ filename: verifiedProj.dbPath })
                : undefined;
            try {
              const immRec = await reconcileImmediateWipPullOutcome(db, {
                jobId: job.id,
                lockId: wipLockId,
                expectedAttempt: job.attempt,
                repoPath: verifiedProj.repoPath,
                projDb: pDbImm,
                principalId: owner.id,
                principalKind: owner.kind,
                artifactId: wip.id,
                branch: wipBranch,
                ref: wipRef,
                expectedOldOid: authoritativeOldOid,
                expectedNewOid: authoritativeNewOid,
              });
              if (immRec.reconciled || immRec.alreadyConsumed) {
                keepWipLockForReconcile = false;
                hubWipLocked = false;
                projNodeWipLocked = false;
              }
            } finally {
              pDbImm?.close();
            }
          } catch {
            keepWipLockForReconcile = true;
          }
        }
        throw pullErr;
      } finally {
        if (!keepWipLockForReconcile && projNodeWipLocked) {
          try {
            const projDbUnlock = openTekonDatabase({ filename: verifiedProj.dbPath });
            try {
              projDbUnlock
                .prepare(
                  `update nodes set pending_writeback_job_id = null, updated_at = ?
                   where id = ? and run_id = ? and pending_writeback_job_id = ?`,
                )
                .run(new Date().toISOString(), job.nodeId, job.runId, projWipLockTag);
            } finally {
              projDbUnlock.close();
            }
          } catch {
            // ignore
          }
        }
        if (!keepWipLockForReconcile && hubWipLocked) {
          try {
            releaseWorkerJobWipPullLock(db, { jobId: job.id, lockId: wipLockId });
          } catch {
            // ignore
          }
        }
      }
      const baseCommit = job.writebackSourceCommit!;
      const out = {
        jobId: job.id,
        branch: wipBranch,
        ref: landed.landedRef,
        headCommit: landed.newOid,
        baseCommit,
        artifactId: wip.id,
      };
      io.stdout.write(
        args.values.json
          ? `${JSON.stringify(out, null, 2)}\n`
          : `pulledWip=${job.id} branch=${wipBranch} head=${landed.newOid}\n`,
      );
      return 0;
    } finally {
      db.close();
    }
  }

  throw new Error(
    `未知的 worker 子命令: ${subcommand}。可用子命令: list, status, token-create, enroll, start, drain, resume, revoke, jobs, resume-job, cancel-job, progress, pull-wip`,
  );
}
