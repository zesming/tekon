import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  addHubProject,
  createOwnerLocalPrincipal,
  enqueueWorkerJob,
  migrateDatabase,
  openHubDatabase,
  openTekonDatabase,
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
  it('manages worker enrollment tokens, rejects empty --projects, and manages L2 tools.lock.json end-to-end', () => {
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
    projDb.exec('pragma foreign_keys = off');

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
  }, 30_000);
});
