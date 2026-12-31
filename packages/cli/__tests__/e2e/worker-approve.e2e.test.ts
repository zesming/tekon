import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  addHubProject,
  createOwnerLocalPrincipal,
  createWorkerEnrollment,
  defaultWorkerLocalPolicy,
  enqueueEngineWorkerJob,
  getProjectWorkspaceDbId,
  getWorkerJob,
  migrateDatabase,
  openHubDatabase,
  openTekonDatabase,
  readWorkerJobAttempt,
  redeemWorkerEnrollment,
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

describe('M4-G4 CLI real-process E2E: worker approve / ack / project relocate-lock', () => {
  it('approves an engine-managed remote job with 3-element binding and enforces generation mismatch rejection', () => {
    const fakeHome = makeTmp('tekon-m4-g4-cli-home-');
    const repoDir = makeTmp('tekon-m4-g4-cli-repo-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    mkdirSync(join(repoDir, '.tekon'), { recursive: true });
    const projDb = openTekonDatabase({ filename: join(repoDir, '.tekon', 'tekon.sqlite') });
    migrateDatabase(projDb);
    const wsDbId = getProjectWorkspaceDbId(projDb);

    const env = { TEKON_HOME_OVERRIDE: fakeHome };
    const hubDb = openHubDatabase({ userHome: fakeHome });
    const owner = createOwnerLocalPrincipal();
    let jobId = '';
    let workerId = '';
    try {
      const regProj = addHubProject(hubDb, { repoPath: repoDir, name: 'CLI Approve Proj' });
      const enr = createWorkerEnrollment(hubDb, {
        label: 'Linux Builder',
        projectIds: [regProj.id],
        trustZone: 'remote-worker',
        issuer: owner,
      });
      const redeemed = redeemWorkerEnrollment(hubDb, {
        code: enr.enrollmentCode,
        name: 'linux-builder',
        os: 'linux',
        arch: 'x64',
        hostname: 'linux-builder.local',
        capabilities: {
          protocolVersion: 1,
          os: 'linux',
          arch: 'x64',
          hostname: 'linux-builder.local',
          executors: ['mock'],
          models: { mock: ['mock-default'] },
          tools: [],
          capabilities: ['linux'],
          hasGui: false,
          computerUse: false,
          labels: ['linux-builder'],
          protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
        },
        policySummary: summarizeWorkerPolicy({
          ...defaultWorkerLocalPolicy(),
          allowedExecutors: ['mock', ...defaultWorkerLocalPolicy().allowedExecutors],
        }),
      });
      workerId = redeemed.worker.id;

      const enqueued = enqueueEngineWorkerJob(hubDb, {
        projectId: regProj.id,
        workspaceDbId: wsDbId,
        runId: 'run_cli_approve_1',
        nodeId: 'build',
        attemptGeneration: 2,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        targetWorkerId: workerId,
        placement: { mode: 'pin', workerId, preferredLabels: ['linux-builder'] },
        crossBoundaryApproved: false,
        payload: { driver: 'mock', prompt: 'run build' },
        actor: owner,
      });
      jobId = enqueued.job.id;

      // Seed real anchored Project DB run & node so CLI project-aware approval verifies live anchor!
      const now = new Date().toISOString();
      projDb
        .prepare(`insert into projects (id, name, repo_path, created_at) values (?, 'CLI Approve Proj', ?, ?)`)
        .run(regProj.id, repoDir, now);
      projDb
        .prepare(`insert into demands (id, title, body, created_at) values ('dem_cli_1', 'd', 'd', ?)`)
        .run(now);
      projDb
        .prepare(
          `insert into workflow_instances (id, project_id, demand_id, status, pause_reason, created_at, updated_at)
           values ('run_cli_approve_1', ?, 'dem_cli_1', 'paused', 'awaiting_worker_approval', ?, ?)`,
        )
        .run(regProj.id, now, now);
      projDb
        .prepare(
          `insert into phases (id, run_id, name, phase_order, status, created_at, updated_at)
           values ('ph_cli_1', 'run_cli_approve_1', 'impl', 0, 'running', ?, ?)`,
        )
        .run(now, now);
      projDb
        .prepare(
          `insert into nodes (
             id, run_id, phase_id, role, status, workspace, attempt_generation,
             active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt,
             node_order, gates, inputs, outputs, dependencies, created_at, updated_at
           ) values ('build', 'run_cli_approve_1', 'ph_cli_1', 'coder', 'paused', 'worktree', 2, 'remote_engine', ?, ?, 1, 0, '[]', '[]', '[]', '[]', ?, ?)`,
        )
        .run(jobId, jobId, now, now);
    } finally {
      hubDb.close();
      projDb.close();
    }

    // Mismatched generation must fail cleanly (3-element engine binding)
    const badRes = runCliProc(
      [
        'worker',
        'approve',
        jobId,
        '--worker',
        workerId,
        '--attempt',
        '1',
        '--generation',
        '1',
        '--json',
      ],
      env,
    );
    expect(badRes.status).not.toBe(0);
    expect(badRes.stderr).toMatch(/GENERATION|MISMATCH|CONFLICT/iu);

    // Exact 3-element match approves the job
    const okRes = runCliProc(
      [
        'worker',
        'approve',
        jobId,
        '--worker',
        workerId,
        '--attempt',
        '1',
        '--generation',
        '2',
        '--json',
      ],
      env,
    );
    expect(okRes.status).toBe(0);
    const parsed = JSON.parse(okRes.stdout) as { job: { id: string; crossBoundaryApproved: boolean } };
    expect(parsed.job.id).toBe(jobId);
    expect(parsed.job.crossBoundaryApproved).toBe(true);

    // Verify persisted in Hub DB
    const verifyDb = openHubDatabase({ userHome: fakeHome });
    try {
      const updated = getWorkerJob(verifyDb, jobId);
      expect(updated?.crossBoundaryApproved).toBe(true);
      expect(updated?.approvedWorkerId).toBe(workerId);
    } finally {
      verifyDb.close();
    }
  });

  it('enforces real workspace relocation for project relocate-lock and validates terminal ack-exit / ack-legacy / ack-exception via CLI', () => {
    const fakeHome = makeTmp('tekon-m4-g4-cli-ack-');
    const parentDir = makeTmp('tekon-m4-g4-reloc-parent-');
    const repoOld = join(parentDir, 'workspace-old');
    const repoNew = join(parentDir, 'workspace-new');
    const env = { TEKON_HOME_OVERRIDE: fakeHome };

    // Initialize workspace DB at old path, then physically relocate directory to repoNew
    const oldDbPath = join(repoOld, '.tekon', 'tekon.sqlite');
    const newDbPath = join(repoNew, '.tekon', 'tekon.sqlite');
    mkdirSync(join(repoOld, '.tekon'), { recursive: true });
    const d1 = openTekonDatabase({ filename: oldDbPath });
    migrateDatabase(d1);
    d1.close();

    // Must reject while old DB still exists at old path!
    const premRes = runCliProc(['project', 'relocate-lock', oldDbPath, newDbPath, '--json'], env);
    expect(premRes.status).not.toBe(0);
    expect(premRes.stderr).toMatch(/LOCK_DOMAIN_OLD_DB_STILL_EXISTS/u);

    // Physically move workspace directory -> now relocate-lock succeeds & is idempotent!
    renameSync(repoOld, repoNew);
    const relocRes = runCliProc(['project', 'relocate-lock', oldDbPath, newDbPath, '--json'], env);
    expect(relocRes.status).toBe(0);
    const relocJson = JSON.parse(relocRes.stdout) as {
      oldDomainId: string;
      newDomainId: string;
      newCanonicalDbPath: string;
    };
    expect(relocJson.oldDomainId).toBeTruthy();
    expect(relocJson.newDomainId).toBeTruthy();
    // Immutable workspace lock domain identity MUST be preserved across physical relocation!
    expect(relocJson.newDomainId).toBe(relocJson.oldDomainId);

    // Same relocation replayed is idempotent
    const relocReplay = runCliProc(['project', 'relocate-lock', oldDbPath, newDbPath, '--json'], env);
    expect(relocReplay.status).toBe(0);

    // Seed an active queued job (must reject ack-exit!) and a terminal cancelled job (must accept ack-exit/ack-legacy/ack-exception!)
    const hubDb = openHubDatabase({ userHome: fakeHome });
    const owner = createOwnerLocalPrincipal();
    let queuedJobId = '';
    let terminalJobId = '';
    let exKey = '';
    try {
      const q = enqueueEngineWorkerJob(hubDb, {
        projectId: 'proj_ack',
        workspaceDbId: 'ws_cli_ack_1',
        runId: 'run_cli_ack_q',
        nodeId: 'step_q',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        placement: { mode: 'prefer' },
        crossBoundaryApproved: true,
        payload: { driver: 'mock', prompt: 'queued' },
        actor: owner,
      });
      queuedJobId = q.job.id;

      const t = enqueueEngineWorkerJob(hubDb, {
        projectId: 'proj_ack',
        workspaceDbId: 'ws_cli_ack_1',
        runId: 'run_cli_ack_t',
        nodeId: 'step_t',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        placement: { mode: 'prefer' },
        crossBoundaryApproved: true,
        payload: { driver: 'mock', prompt: 'terminal' },
        actor: owner,
      });
      terminalJobId = t.job.id;
      const now = new Date().toISOString();
      hubDb
        .prepare(`update hub_worker_jobs set status = 'cancelled', updated_at = ? where id = ?`)
        .run(now, terminalJobId);
      hubDb
        .prepare(
          `update hub_worker_job_attempts
           set worker_id = 'wkr_test',
               lease_id = 'lease_1',
               executed = 1,
               legacy_migrated = 1,
               stop_exit_verified = 0,
               updated_at = ?
           where job_id = ? and attempt = 1`,
        )
        .run(now, terminalJobId);
      exKey = `worker_job:${terminalJobId}:1:inv1`;
      hubDb
        .prepare(
          `insert into hub_worker_budget_outbox (
             idempotency_key, project_id, run_id, job_id, attempt, invocation_id,
             reservation_id, source, attempt_units, reassignment_units,
             accounting_exception_reason, created_at, updated_at
           ) values (?, 'proj_ack', 'run_cli_ack_t', ?, 1, 'inv1', null, 'worker_job', 1, 0, 'INVALID_OUTBOX_SCHEMA', ?, ?)`,
        )
        .run(exKey, terminalJobId, now, now);
    } finally {
      hubDb.close();
    }

    // Must REJECT ack-exit on still-queued job!
    const badAck = runCliProc(
      [
        'worker',
        'ack-exit',
        queuedJobId,
        '--attempt',
        '1',
        '--reason',
        'should fail',
        '--expected-status',
        'queued',
        '--expected-lease-id',
        'none',
        '--expected-stop-generation',
        'none',
        '--json',
      ],
      env,
    );
    expect(badAck.status).not.toBe(0);
    expect(badAck.stderr).toMatch(/CANNOT_ACK_ACTIVE_ATTEMPT/u);

    // Must ACCEPT ack-exit on terminal cancelled job with full observation snapshot!
    const ackRes = runCliProc(
      [
        'worker',
        'ack-exit',
        terminalJobId,
        '--attempt',
        '1',
        '--reason',
        'operator verified host process exited',
        '--expected-status',
        'cancelled',
        '--expected-lease-id',
        'lease_1',
        '--expected-stop-generation',
        'none',
        '--json',
      ],
      env,
    );
    expect(ackRes.status).toBe(0);
    expect(JSON.parse(ackRes.stdout)).toEqual({
      acknowledged: true,
      kind: 'ack-exit',
      jobId: terminalJobId,
      attempt: 1,
    });

    // Verify ack-exit recorded operator_exit_acked_at WITHOUT forging machine stop_exit_verified = 1!
    const verifyAckDb = openHubDatabase({ userHome: fakeHome });
    try {
      const attAfter = readWorkerJobAttempt(verifyAckDb, terminalJobId, 1);
      expect(attAfter?.operator_exit_acked_at).toBeTruthy();
      expect(attAfter?.stop_exit_verified).toBe(0);
    } finally {
      verifyAckDb.close();
    }

    // Must ACCEPT ack-legacy on terminal legacy-migrated attempt (without forging stop_exit_verified)
    const legacyRes = runCliProc(
      ['worker', 'ack-legacy', terminalJobId, '--attempt', '1', '--reason', 'verified legacy v5 billing', '--json'],
      env,
    );
    expect(legacyRes.status).toBe(0);

    // Must REJECT ack-exception without --expected-reason or with mismatched --expected-reason!
    const badExRes = runCliProc(
      ['worker', 'ack-exception', exKey, '--expected-reason', 'WRONG_REASON', '--reason', 'audited', '--json'],
      env,
    );
    expect(badExRes.status).not.toBe(0);
    expect(badExRes.stderr).toMatch(/ACCOUNTING_EXCEPTION_REASON_MISMATCH/u);

    // Must ACCEPT ack-exception with exact --expected-reason snapshot!
    const exRes = runCliProc(
      [
        'worker',
        'ack-exception',
        exKey,
        '--expected-reason',
        'INVALID_OUTBOX_SCHEMA',
        '--reason',
        'audited and reconciled manually',
        '--json',
      ],
      env,
    );
    expect(exRes.status).toBe(0);
  });
});
