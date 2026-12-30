import { parseArgs } from 'node:util';

import {
  assertTrustedHubUrl,
  createOwnerLocalPrincipal,
  createWorkerEnrollment,
  drainHubWorker,
  enrollWorkerWithHub,
  listHubWorkers,
  listWorkerJobs,
  loadWorkerCredentials,
  loadWorkerLocalPolicy,
  openHubDatabase,
  probeLocalWorkerCapabilities,
  resumeHubWorker,
  resumeOrReconcileWorkerJob,
  revokeHubWorker,
  sweepExpiredWorkerLeases,
  TekonWorkerDaemon,
  toPublicWorkerJobView,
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
      sweepExpiredWorkerLeases(db);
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
        io.stdout.write(
          `${w.id}  ${w.name}  [${w.status}]  ${w.os}/${w.arch}  load=${w.activeJobs}/${w.maxConcurrency}  ro=${w.policySummary.readOnly}  caps=${caps || '-'}\n`,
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
    const capabilities = probeLocalWorkerCapabilities(policy, { extraLabels, userHome });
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
    const capabilities = probeLocalWorkerCapabilities(policy, { extraLabels, userHome });
    const daemon = new TekonWorkerDaemon({
      credentials: creds,
      policy,
      capabilities,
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
        const res = revokeHubWorker(db, workerId, owner);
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
      // P1-10: Share the exact same three-state cross-DB reconciliation logic as Hub Web RPC!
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
    } finally {
      db.close();
    }
  }

  throw new Error(
    `未知的 worker 子命令: ${subcommand}。可用子命令: list, status, token-create, enroll, start, drain, resume, revoke, jobs, resume-job`,
  );
}
