import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  addHubProject,
  claimNextWorkerJob,
  createOwnerLocalPrincipal,
  createWorkerEnrollment,
  defaultWorkerLocalPolicy,
  enqueueWorkerJob,
  getHubProjectByPath,
  migrateDatabase,
  openHubDatabase,
  openTekonDatabase,
  readGitRefOid,
  reconcileStaleWipPullLock,
  recordWorkerWipArtifact,
  redeemWorkerEnrollment,
  startWorkerJobLease,
  storeWorkerArtifactBytes,
  summarizeWorkerPolicy,
  WORKER_PROTOCOL_FEATURES,
} from '@tekon/core';
import { afterEach, describe, expect, it } from 'vitest';

const CLI_BIN = resolve(import.meta.dirname, '../../dist/index.js');
const tmpDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function runCliProc(
  args: string[],
  envExtra: Record<string, string>,
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...envExtra },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
    };
  }
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('M2 CLI real-process E2E: worker & tool commands', () => {
  it('manages worker enrollment tokens, rejects empty --projects, and manages L2 tools.lock.json end-to-end', async () => {
    const fakeHome = makeTmp('tekon-m2-cli-e2e-');
    const env = { TEKON_HOME_OVERRIDE: fakeHome };

    // 1. Empty --projects rejected cleanly
    const badEnr = runCliProc(['worker', 'token-create', '--label', 'Bad', '--projects', ''], env);
    expect(badEnr.status).not.toBe(0);
    expect(badEnr.stderr).toMatch(/INVALID_WORKER_PROJECTS/u);

    // 2. Valid enrollment code creation
    const okEnr = runCliProc(
      ['worker', 'token-create', '--label', 'Linux CI Worker', '--projects', '*', '--json'],
      env,
    );
    expect(okEnr.status).toBe(0);
    const enrJson = JSON.parse(okEnr.stdout) as { enrollmentCode: string; enrollCommand: string };
    expect(enrJson.enrollmentCode.startsWith('wrk_')).toBe(true);
    expect(enrJson.enrollCommand).toContain('tekon worker enroll');

    // 3. List workers & jobs cleanly on empty Hub
    const listW = runCliProc(['worker', 'list', '--json'], env);
    expect(listW.status).toBe(0);
    expect((JSON.parse(listW.stdout) as { workers: unknown[] }).workers).toEqual([]);

    const listJ = runCliProc(['worker', 'jobs', '--json'], env);
    expect(listJ.status).toBe(0);
    expect((JSON.parse(listJ.stdout) as { jobs: unknown[] }).jobs).toEqual([]);

    // 4. L2 CLI tool add -> list -> sync (preview) -> remove
    const addT = runCliProc(
      ['tool', 'add', 'node-runtime', '--bin', 'node', '--pm', 'brew', '--pkg', 'node', '--json'],
      env,
    );
    expect(addT.status).toBe(0);
    const listT = runCliProc(['tool', 'list', '--json'], env);
    expect(listT.status).toBe(0);
    const parsedList = JSON.parse(listT.stdout) as { tools: Array<{ id: string; probe: { installed: boolean } }> };
    expect(parsedList.tools).toHaveLength(1);
    expect(parsedList.tools[0]?.id).toBe('node-runtime');
    expect(parsedList.tools[0]?.probe.installed).toBe(true);

    const syncT = runCliProc(['tool', 'sync', '--json'], env);
    expect(syncT.status).toBe(0);
    expect((JSON.parse(syncT.stdout) as { plan: { inSync: boolean } }).plan.inSync).toBe(true);

    const rmT = runCliProc(['tool', 'remove', 'node-runtime', '--json'], env);
    expect(rmT.status).toBe(0);
    expect((JSON.parse(rmT.stdout) as { removed: boolean }).removed).toBe(true);

    // 5. P1-09 + P1-10: Real-process CLI `worker jobs --json` & `worker resume-job --json`:
    //    - Strips `internalHandoffToken`, `payload`, `payloadJson`, `leaseId`
    //    - Shares cross-DB three-state verification: blocks unreachable DB & `submitted` state,
    //      reconciles `completed` (matching key) without re-queue, and resumes `offered` cleanly!
    const cliRepo = makeTmp('tekon-m2-cli-repo-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: cliRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: cliRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tekon'], { cwd: cliRepo, stdio: 'ignore' });
    writeFileSync(join(cliRepo, 'README.md'), '# cli e2e\n');
    execFileSync('git', ['add', '.'], { cwd: cliRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: cliRepo, stdio: 'ignore' });
    mkdirSync(join(cliRepo, '.tekon'), { recursive: true });
    const projDb = openTekonDatabase({ filename: join(cliRepo, '.tekon', 'tekon.sqlite') });
    migrateDatabase(projDb);

    const db = openHubDatabase({ userHome: fakeHome });
    let unavailJobId = '';
    let submittedJobId = '';
    let committedJobId = '';
    let offeredJobId = '';
    try {
      const owner = createOwnerLocalPrincipal();
      const proj = addHubProject(db, { repoPath: cliRepo, name: 'CLI E2E Proj' });

      // (a) Unreachable project DB job
      const jUnavail = enqueueWorkerJob(db, {
        projectId: 'proj_cli_missing',
        runId: 'run_cli_unavail',
        nodeId: 'n1',
        requestId: 'req_cli_unavail',
        jobKind: 'handoff_claim',
        driver: 'codex',
        internalHandoffToken: 'tkn_ho_cli_super_secret_999',
        payload: { prompt: 'secret-prompt-body-999' },
        actor: owner,
      });
      unavailJobId = jUnavail.id;
      db.prepare(`update hub_worker_jobs set status = 'interrupted', lease_id = 'lease_secret_999' where id = ?`).run(jUnavail.id);

      const seedExtTask = (runId: string, reqId: string, status: string, idempKey: string | null) => {
        const now = new Date().toISOString();
        projDb
          .prepare(
            `insert or ignore into projects (id, name, repo_path, created_at)
             values ('prj_cli', 'CLI E2E Proj', ?, ?)`,
          )
          .run(cliRepo, now);
        projDb
          .prepare(
            `insert or ignore into demands (id, title, body, created_at)
             values (?, 'cli demand', 'cli demand', ?)`,
          )
          .run(`dem_${runId}`, now);
        projDb
          .prepare(
            `insert or ignore into workflow_instances
              (id, project_id, demand_id, status, created_at, updated_at)
             values (?, 'prj_cli', ?, 'running', ?, ?)`,
          )
          .run(runId, `dem_${runId}`, now, now);
        projDb
          .prepare(
            `insert or ignore into phases (id, run_id, name, phase_order, status, created_at, updated_at)
             values (?, ?, 'impl', 0, 'running', ?, ?)`,
          )
          .run(`ph_${runId}`, runId, now, now);
        projDb
          .prepare(
            `insert or ignore into nodes
              (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
             values ('n1', ?, ?, 'coder', 'running', 'worktree', 1, 0, '[]', '[]', '[]', '[]', ?, ?)`,
          )
          .run(runId, `ph_${runId}`, now, now);
        projDb
          .prepare(
            `insert into external_tasks
              (id, run_id, node_id, attempt_id, request_id, status, required_capabilities, bundle_dir,
               input_digest, handoff_token_sha256, idempotency_key, summary, expires_at, created_at, updated_at)
             values (?, ?, 'n1', 'att_1', ?, ?, '[]', '.tekon/b', 'dig', 'sha', ?, 'cli summary', ?, ?, ?)`,
          )
          .run(`ext_${reqId}`, runId, reqId, status, idempKey, now, now, now);
      };

      // (b) `submitted` in-flight job
      const jSub = enqueueWorkerJob(db, {
        projectId: proj.id,
        runId: 'run_cli_sub',
        nodeId: 'n1',
        requestId: 'req_cli_sub',
        jobKind: 'handoff_claim',
        driver: 'codex',
        internalHandoffToken: 'tkn_ho_sub_999',
        payload: { prompt: 'sub-secret' },
        actor: owner,
      });
      submittedJobId = jSub.id;
      db.prepare(
        `update hub_worker_jobs set status = 'interrupted', handoff_commit_key = ?, handoff_commit_state = 'pending' where id = ?`,
      ).run(`wjob:${jSub.id}:attempt:1`, jSub.id);
      seedExtTask('run_cli_sub', 'req_cli_sub', 'submitted', `wjob:${jSub.id}:attempt:1`);

      // (c) `completed` with matching key -> CLI reconciles directly to `completed`!
      const jComp = enqueueWorkerJob(db, {
        projectId: proj.id,
        runId: 'run_cli_comp',
        nodeId: 'n1',
        requestId: 'req_cli_comp',
        jobKind: 'handoff_claim',
        driver: 'codex',
        internalHandoffToken: 'tkn_ho_comp_999',
        payload: { prompt: 'comp-secret' },
        actor: owner,
      });
      committedJobId = jComp.id;
      db.prepare(
        `update hub_worker_jobs set status = 'interrupted', handoff_commit_key = ?, handoff_commit_state = 'pending' where id = ?`,
      ).run(`wjob:${jComp.id}:attempt:1`, jComp.id);
      seedExtTask('run_cli_comp', 'req_cli_comp', 'completed', `wjob:${jComp.id}:attempt:1`);

      // (d) `offered` (not_committed) -> CLI safely resumes to `queued` (attempt 2) and clears old commit metadata!
      const jOff = enqueueWorkerJob(db, {
        projectId: proj.id,
        runId: 'run_cli_off',
        nodeId: 'n1',
        requestId: 'req_cli_off',
        jobKind: 'handoff_claim',
        driver: 'codex',
        internalHandoffToken: 'tkn_ho_off_secret_999',
        payload: { prompt: 'off-secret-body-999' },
        actor: owner,
      });
      offeredJobId = jOff.id;
      db.prepare(
        `update hub_worker_jobs set status = 'interrupted', handoff_commit_key = 'stale_key', handoff_commit_state = 'pending' where id = ?`,
      ).run(jOff.id);
      seedExtTask('run_cli_off', 'req_cli_off', 'offered', null);
    } finally {
      projDb.close();
      db.close();
    }

    const jobsJsonProc = runCliProc(['worker', 'jobs', '--json'], env);
    expect(jobsJsonProc.status).toBe(0);
    expect(jobsJsonProc.stdout).not.toContain('tkn_ho_cli_super_secret_999');
    expect(jobsJsonProc.stdout).not.toContain('secret-prompt-body-999');
    expect(jobsJsonProc.stdout).not.toContain('lease_secret_999');
    expect(jobsJsonProc.stdout).not.toContain('internalHandoffToken');

    // (a) Unreachable DB blocked!
    const unavailProc = runCliProc(['worker', 'resume-job', unavailJobId, '--json'], env);
    expect(unavailProc.status).not.toBe(0);
    expect(unavailProc.stderr).toMatch(/HANDOFF_RECONCILE_UNKNOWN/u);

    // (b) `submitted` in-flight blocked!
    const subProc = runCliProc(['worker', 'resume-job', submittedJobId, '--json'], env);
    expect(subProc.status).not.toBe(0);
    expect(subProc.stderr).toMatch(/HANDOFF_RECONCILE_UNKNOWN/u);

    // (c) `completed` reconciled directly (no duplicate execution)!
    const compProc = runCliProc(['worker', 'resume-job', committedJobId, '--json'], env);
    expect(compProc.status).toBe(0);
    expect(compProc.stdout).not.toContain('tkn_ho_comp_999');
    const compParsed = JSON.parse(compProc.stdout) as {
      job: { status: string; attempt: number };
      reconciled?: boolean;
    };
    expect(compParsed.reconciled).toBe(true);
    expect(compParsed.job.status).toBe('completed');
    expect(compParsed.job.attempt).toBe(1);

    // (d) `offered` safely resumed to `queued` (attempt 2) with sanitized JSON!
    const offProc = runCliProc(['worker', 'resume-job', offeredJobId, '--json'], env);
    expect(offProc.status).toBe(0);
    expect(offProc.stdout).not.toContain('tkn_ho_off_secret_999');
    expect(offProc.stdout).not.toContain('off-secret-body-999');
    expect(offProc.stdout).not.toContain('internalHandoffToken');
    const offParsed = JSON.parse(offProc.stdout) as { job: { status: string; attempt: number } };
    expect(offParsed.job.status).toBe('queued');
    expect(offParsed.job.attempt).toBe(2);

    // Real-process CLI tests for `worker cancel-job` & `worker progress`
    const cancelProc = runCliProc(['worker', 'cancel-job', offeredJobId, '--json'], env);
    expect(cancelProc.status).toBe(0);
    const cancelParsed = JSON.parse(cancelProc.stdout) as { job: { status: string } };
    expect(cancelParsed.job.status).toBe('cancelled');

    const progProc = runCliProc(['worker', 'progress', offeredJobId, '--json'], env);
    expect(progProc.status).toBe(0);
    const progParsed = JSON.parse(progProc.stdout) as { jobId: string; events: unknown[] };
    expect(progParsed.jobId).toBe(offeredJobId);
    expect(Array.isArray(progParsed.events)).toBe(true);

    // 6. Real-process CLI `worker pull-wip` into isolated `refs/heads/tekon/wip/...` branch!
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: cliRepo, encoding: 'utf8' }).trim();
    const cloneWork = makeTmp('tekon-m2-cli-wip-');
    const cloneDir = join(cloneWork, 'clone');
    execFileSync('git', ['clone', '-q', cliRepo, cloneDir], { stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: cloneDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tekon'], { cwd: cloneDir, stdio: 'ignore' });
    writeFileSync(join(cloneDir, 'wip.txt'), 'wip work from remote\n', 'utf8');
    execFileSync('git', ['add', 'wip.txt'], { cwd: cloneDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'wip commit'], { cwd: cloneDir, stdio: 'ignore' });
    const wipHeadSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: cloneDir, encoding: 'utf8' }).trim();
    const wipBundlePath = join(cloneWork, 'wip.bundle');
    execFileSync('git', ['bundle', 'create', wipBundlePath, `${baseSha}..HEAD`], { cwd: cloneDir, stdio: 'ignore' });
    const wipBytes = execFileSync('cat', [wipBundlePath]);

    let wipJobId = '';
    const db2 = openHubDatabase({ userHome: fakeHome });
    try {
      const owner = createOwnerLocalPrincipal();
      const proj = addHubProject(db2, { repoPath: cliRepo, name: 'CLI E2E Proj' });
      const enr = createWorkerEnrollment(db2, {
        label: 'CLI WIP Worker',
        projectIds: ['*'],
        trustZone: 'local-trusted',
        issuer: owner,
      });
      const redeemed = redeemWorkerEnrollment(db2, {
        code: enr.enrollmentCode,
        os: 'linux',
        arch: 'x64',
        hostname: 'cli-wip-host',
        capabilities: {
          executors: ['mock'],
          models: {},
          tools: ['git'],
          capabilities: ['git'],
          hasGui: false,
          computerUse: false,
          labels: ['linux'],
          executorAuth: { mock: 'authenticated' },
          protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
        },
        policySummary: summarizeWorkerPolicy(defaultWorkerLocalPolicy()),
        maxConcurrency: 2,
        userHome: fakeHome,
      });
      // Seed matching project node with attempt_generation = 1 for real project-bound WIP pull verification!
      const wipProjDb = openTekonDatabase({ filename: join(cliRepo, '.tekon', 'tekon.sqlite') });
      try {
        const now = new Date().toISOString();
        wipProjDb
          .prepare(`insert or ignore into projects (id, name, repo_path, created_at) values ('prj_cli', 'CLI E2E Proj', ?, ?)`)
          .run(cliRepo, now);
        wipProjDb
          .prepare(`insert or ignore into demands (id, title, body, created_at) values ('dem_cli_wip', 'wip', 'wip', ?)`)
          .run(now);
        wipProjDb
          .prepare(
            `insert or ignore into workflow_instances (id, project_id, demand_id, status, created_at, updated_at)
             values ('run_cli_wip', 'prj_cli', 'dem_cli_wip', 'running', ?, ?)`,
          )
          .run(now, now);
        wipProjDb
          .prepare(
            `insert or ignore into phases (id, run_id, name, phase_order, status, created_at, updated_at)
             values ('ph_wip', 'run_cli_wip', 'impl', 0, 'running', ?, ?)`,
          )
          .run(now, now);
        wipProjDb
          .prepare(
            `insert or ignore into nodes (id, run_id, phase_id, role, status, workspace, attempt_generation, node_order, gates, inputs, outputs, dependencies, created_at, updated_at)
             values ('n_wip', 'run_cli_wip', 'ph_wip', 'coder', 'running', 'worktree', 1, 0, '[]', '[]', '[]', '[]', ?, ?)`,
          )
          .run(now, now);
      } finally {
        wipProjDb.close();
      }
      const wipJob = enqueueWorkerJob(db2, {
        projectId: proj.id,
        runId: 'run_cli_wip',
        nodeId: 'n_wip',
        jobKind: 'node_exec',
        requiresWrite: true,
        writebackSourceCommit: baseSha,
        writebackAttemptGeneration: 1,
        targetWorkerId: redeemed.worker.id,
        crossBoundaryApproved: true,
        approvedWorkerId: redeemed.worker.id,
        payload: { prompt: 'wip job' },
        actor: owner,
      });
      wipJobId = wipJob.id;
      const claimed = claimNextWorkerJob(db2, {
        workerId: redeemed.worker.id,
        principalId: redeemed.worker.principalId,
        userHome: fakeHome,
      })!;
      startWorkerJobLease(db2, {
        jobId: wipJobId,
        workerId: redeemed.worker.id,
        principalId: redeemed.worker.principalId,
        leaseId: claimed.envelope.leaseId,
      });
      const stored = storeWorkerArtifactBytes({
        userHome: fakeHome,
        jobId: wipJobId,
        filename: 'wip.bundle',
        content: wipBytes,
      });
      recordWorkerWipArtifact(db2, {
        jobId: wipJobId,
        workerId: redeemed.worker.id,
        principalId: redeemed.worker.principalId,
        leaseId: claimed.envelope.leaseId,
        filename: stored.filename,
        sha256: stored.sha256,
        sizeBytes: stored.sizeBytes,
        storagePath: stored.storagePath,
        baseCommit: baseSha,
        headCommit: wipHeadSha,
      });
    } finally {
      db2.close();
    }

    const pullWipProc = runCliProc(['worker', 'pull-wip', wipJobId, '--json'], env);
    expect(pullWipProc.status, pullWipProc.stderr).toBe(0);
    const pullWipJson = JSON.parse(pullWipProc.stdout) as { branch: string; headCommit: string };
    expect(pullWipJson.branch).toBe('tekon/wip/run_cli_wip/n_wip');
    expect(pullWipJson.headCommit).toBe(wipHeadSha);
    expect(await readGitRefOid(cliRepo, 'refs/heads/tekon/wip/run_cli_wip/n_wip')).toBe(wipHeadSha);

    // 6a2. R4-13: Real-process CLI `worker pull-wip` post-land audit INSERT zero-row failure MUST:
    //      (1) land Git ref while exiting non-zero, (2) preserve Hub WIP lock as recoverable,
    //      (3) record ZERO contradictory `hub.worker.writeback_rejected` audits before & after recovery,
    //      and (4) recover cleanly to EXACTLY ONE `hub.worker.wip_pulled` audit!
    const dbCliPl = openHubDatabase({ userHome: fakeHome });
    let plCliJobId = '';
    try {
      const ownerPl = createOwnerLocalPrincipal();
      const projPl = getHubProjectByPath(dbCliPl, cliRepo)!;
      const workerPl = dbCliPl
        .prepare('select id, principal_id from hub_workers where revoked_at is null limit 1')
        .get() as { id: string; principal_id: string };
      dbCliPl.prepare(`update hub_workers set active_jobs = 0 where id = ?`).run(workerPl.id);
      const enqPl = enqueueWorkerJob(dbCliPl, {
        projectId: projPl.id,
        runId: 'run_cli_wip_postland',
        nodeId: 'n_wip_pl',
        jobKind: 'node_exec',
        requiresWrite: true,
        writebackRequired: true,
        writebackSourceCommit: baseSha,
        targetWorkerId: workerPl.id,
        crossBoundaryApproved: true,
        approvedWorkerId: workerPl.id,
        payload: { prompt: 'cli postland audit ignore', standaloneManual: true },
        actor: ownerPl,
      });
      plCliJobId = enqPl.id;
      const clPl = claimNextWorkerJob(dbCliPl, {
        workerId: workerPl.id,
        principalId: workerPl.principal_id,
        userHome: fakeHome,
      })!;
      startWorkerJobLease(dbCliPl, {
        jobId: plCliJobId,
        workerId: workerPl.id,
        principalId: workerPl.principal_id,
        leaseId: clPl.envelope.leaseId,
      });
      const storedPl = storeWorkerArtifactBytes({
        userHome: fakeHome,
        jobId: plCliJobId,
        filename: 'wip-pl.bundle',
        content: wipBytes,
      });
      recordWorkerWipArtifact(dbCliPl, {
        jobId: plCliJobId,
        workerId: workerPl.id,
        principalId: workerPl.principal_id,
        leaseId: clPl.envelope.leaseId,
        filename: storedPl.filename,
        sha256: storedPl.sha256,
        sizeBytes: storedPl.sizeBytes,
        storagePath: storedPl.storagePath,
        baseCommit: baseSha,
        headCommit: wipHeadSha,
      });
      dbCliPl.exec(`
        create trigger trg_cli_r20_postland_aud_ignore
        before insert on hub_audit_events
        when new.type = 'hub.worker.wip_pulled' and new.payload like '%${plCliJobId}%'
        begin
          select raise(ignore);
        end;
      `);
    } finally {
      dbCliPl.close();
    }
    try {
      const failPullCli = runCliProc(['worker', 'pull-wip', plCliJobId, '--json'], env);
      expect(failPullCli.status).not.toBe(0);
      expect(
        await readGitRefOid(cliRepo, 'refs/heads/tekon/wip/run_cli_wip_postland/n_wip_pl'),
      ).toBe(wipHeadSha);
      const dbChk1 = openHubDatabase({ userHome: fakeHome });
      try {
        const jRow = dbChk1
          .prepare('select wip_pull_lock_id from hub_worker_jobs where id = ?')
          .get(plCliJobId) as { wip_pull_lock_id: string | null };
        expect(jRow.wip_pull_lock_id).toBeTruthy();
        expect(
          (
            dbChk1
              .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
              .get(`%${plCliJobId}%`) as { cnt: number }
          ).cnt,
        ).toBe(0);
        expect(
          (
            dbChk1
              .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.writeback_rejected' and payload like ?`)
              .get(`%${plCliJobId}%`) as { cnt: number }
          ).cnt,
        ).toBe(0);
      } finally {
        dbChk1.close();
      }
    } finally {
      const dbDrop = openHubDatabase({ userHome: fakeHome });
      try {
        dbDrop.exec(`drop trigger if exists trg_cli_r20_postland_aud_ignore`);
      } finally {
        dbDrop.close();
      }
    }
    // Reconcile after DB recovers (previous CLI process exited -> lock is immediately recoverable!)
    const dbRecCli = openHubDatabase({ userHome: fakeHome });
    try {
      const recCliRes = await reconcileStaleWipPullLock(dbRecCli, {
        jobId: plCliJobId,
        repoPath: cliRepo,
      });
      expect(recCliRes).toEqual({ reconciled: true, outcome: 'landed' });
      const jRow2 = dbRecCli
        .prepare('select wip_pull_lock_id from hub_worker_jobs where id = ?')
        .get(plCliJobId) as { wip_pull_lock_id: string | null };
      expect(jRow2.wip_pull_lock_id).toBeNull();
      expect(
        (
          dbRecCli
            .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
            .get(`%${plCliJobId}%`) as { cnt: number }
        ).cnt,
      ).toBe(1);
      expect(
        (
          dbRecCli
            .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.writeback_rejected' and payload like ?`)
            .get(`%${plCliJobId}%`) as { cnt: number }
        ).cnt,
      ).toBe(0);
    } finally {
      dbRecCli.close();
    }

    // 6b. Real-process CLI `worker resume-job` enforces maxReassignments (NOT maxAttempts, R4-16)!
    const reassProjDb = openTekonDatabase({ filename: join(cliRepo, '.tekon', 'tekon.sqlite') });
    const dbReass = openHubDatabase({ userHome: fakeHome });
    let reassJobId = '';
    try {
      const now = new Date().toISOString();
      reassProjDb
        .prepare(`insert or ignore into projects (id, name, repo_path, created_at) values ('prj_cli', 'CLI E2E Proj', ?, ?)`)
        .run(cliRepo, now);
      reassProjDb
        .prepare(`insert or ignore into demands (id, title, body, created_at) values ('dem_cli_reass', 'reass', 'reass', ?)`)
        .run(now);
      reassProjDb
        .prepare(
          `insert or ignore into workflow_instances
            (id, project_id, demand_id, status, budget_json, created_at, updated_at)
           values ('run_cli_reass', 'prj_cli', 'dem_cli_reass', 'running', '{"maxReassignments":1}', ?, ?)`,
        )
        .run(now, now);
      const ownerReass = createOwnerLocalPrincipal();
      const projReass = getHubProjectByPath(dbReass, cliRepo)!;
      const rj = enqueueWorkerJob(dbReass, {
        projectId: projReass.id,
        runId: 'run_cli_reass',
        nodeId: 'n_r',
        jobKind: 'node_exec',
        driver: 'mock',
        payload: { prompt: 'reassignment cap test' },
        actor: ownerReass,
      });
      reassJobId = rj.id;
      dbReass.prepare(`update hub_worker_jobs set status = 'interrupted' where id = ?`).run(reassJobId);
    } finally {
      reassProjDb.close();
      dbReass.close();
    }
    const r1Proc = runCliProc(['worker', 'resume-job', reassJobId, '--json'], env);
    expect(r1Proc.status, r1Proc.stderr).toBe(0);
    // Interrupt again -> 2nd reassignment MUST be blocked by maxReassignments=1!
    const dbReass2 = openHubDatabase({ userHome: fakeHome });
    try {
      dbReass2.prepare(`update hub_worker_jobs set status = 'interrupted' where id = ?`).run(reassJobId);
    } finally {
      dbReass2.close();
    }
    const r2Proc = runCliProc(['worker', 'resume-job', reassJobId, '--json'], env);
    expect(r2Proc.status).not.toBe(0);
    expect(r2Proc.stderr).toMatch(/RUN_BUDGET_EXCEEDED/u);
    const reassCheckDb = openTekonDatabase({ filename: join(cliRepo, '.tekon', 'tekon.sqlite') });
    try {
      const sums = reassCheckDb
        .prepare(
          `select coalesce(sum(attempt_units), 0) as attempts, coalesce(sum(reassignment_units), 0) as reassignments
           from run_budget_events where run_id = 'run_cli_reass'`,
        )
        .get() as { attempts: number; reassignments: number };
      expect(sums.attempts).toBe(0);
      expect(sums.reassignments).toBe(1);
    } finally {
      reassCheckDb.close();
    }

    // 7. Real-process CLI `cancel` cascades cancellation to Hub Worker jobs via resolveTekonHome!
    const runToCancelId = 'run_cli_cancel_cascade';
    const projDbCancel = openTekonDatabase({ filename: join(cliRepo, '.tekon', 'tekon.sqlite') });
    let cliCancelJobId = '';
    const db3 = openHubDatabase({ userHome: fakeHome });
    try {
      const now = new Date().toISOString();
      projDbCancel
        .prepare(`insert into demands (id, title, body, created_at) values ('dem_cc', 'cc', 'cc', ?)`)
        .run(now);
      projDbCancel
        .prepare(`insert into projects (id, name, repo_path, created_at) values ('prj_cc', 'cc', ?, ?)`)
        .run(cliRepo, now);
      projDbCancel
        .prepare(
          `insert into workflow_instances (id, project_id, demand_id, status, kind, created_at, updated_at)
           values (?, 'prj_cc', 'dem_cc', 'paused', 'workflow', ?, ?)`,
        )
        .run(runToCancelId, now, now);
      const owner = createOwnerLocalPrincipal();
      const proj = addHubProject(db3, { repoPath: cliRepo, name: 'CLI E2E Proj' });
      const cj = enqueueWorkerJob(db3, {
        projectId: proj.id,
        runId: runToCancelId,
        nodeId: 'n1',
        jobKind: 'node_exec',
        payload: { prompt: 'cancel me from cli' },
        actor: owner,
      });
      cliCancelJobId = cj.id;
    } finally {
      projDbCancel.close();
      db3.close();
    }

    const cliCancelProc = runCliProc(['cancel', runToCancelId, '--repo', cliRepo], env);
    expect(cliCancelProc.status, cliCancelProc.stderr).toBe(0);
    const db4 = openHubDatabase({ userHome: fakeHome });
    try {
      const row = db4
        .prepare('select status from hub_worker_jobs where id = ?')
        .get(cliCancelJobId) as { status: string };
      expect(row.status).toBe('cancelled');
    } finally {
      db4.close();
    }

    // 8. Real-process CLI `tekon run --agent mock --max-attempts 1` enforces Run-level hard budget fuse!
    const budgetRepo = makeTmp('tekon-cli-budget-e2e-');
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: budgetRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: budgetRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tekon'], { cwd: budgetRepo, stdio: 'ignore' });
    writeFileSync(join(budgetRepo, 'README.md'), '# budget cli test\n');
    execFileSync('git', ['add', '.'], { cwd: budgetRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: budgetRepo, stdio: 'ignore' });
    const budgetRun = runCliProc(
      ['run', 'Test CLI budget fuse', '--repo', budgetRepo, '--agent', 'mock', '--max-attempts', '1'],
      env,
    );
    expect(budgetRun.status).not.toBe(0);
    // Verify REAL persisted project DB state: Run paused with pause_reason='budget_exceeded' (NEVER overwritten to interrupted)
    // and strictly 1 attempt executed in run_budget_events!
    const budgetProjDb = openTekonDatabase({ filename: join(budgetRepo, '.tekon', 'tekon.sqlite') });
    try {
      const wfRow = budgetProjDb
        .prepare('select id, status, pause_reason, budget_json, plan_snapshot from workflow_instances limit 1')
        .get() as {
          id: string;
          status: string;
          pause_reason: string | null;
          budget_json: string | null;
          plan_snapshot: string | null;
        } | undefined;
      expect(wfRow).toBeDefined();
      expect(wfRow!.status).toBe('paused');
      expect(wfRow!.pause_reason).toBe('budget_exceeded');
      expect(JSON.parse(wfRow!.budget_json!)).toEqual({ maxAttempts: 1 });
      expect(JSON.parse(wfRow!.plan_snapshot!).budget).toEqual({ maxAttempts: 1 });
      const evRow = budgetProjDb
        .prepare('select coalesce(sum(attempt_units), 0) as attempts from run_budget_events where run_id = ?')
        .get(wfRow!.id) as { attempts: number };
      expect(evRow.attempts).toBe(1);
    } finally {
      budgetProjDb.close();
    }
  }, 45_000);
});
