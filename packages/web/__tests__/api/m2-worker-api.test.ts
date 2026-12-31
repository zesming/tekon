import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import {
  claimNextWorkerJob,
  createOwnerSessionPrincipal,
  defaultWorkerLocalPolicy,
  enrollWorkerWithHub,
  listWorkerArtifacts,
  markWorkerJobHandoffCommitPending,
  startWorkerJobLease,
  sweepExpiredWorkerLeases,
  TekonWorkerDaemon,
  verifyHubAuditChain,
} from '@tekon/core';

import { createWebServer, type RunningWebServer } from '../../src/server/http.js';

const tmpDirs: string[] = [];
const runningServers: RunningWebServer[] = [];

function makeRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tekon Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# m2 test\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

afterEach(async () => {
  for (const s of runningServers.splice(0)) {
    await s.close().catch(() => undefined);
  }
  for (const d of tmpDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

async function rpcCall<T = Record<string, unknown>>(
  baseUrl: string,
  token: string,
  path: string,
  input?: unknown,
): Promise<{ status: number; body: { result?: T; error?: { code: string; message: string } } }> {
  const resp = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-session-token': token,
    },
    body: JSON.stringify({ path, input }),
  });
  return {
    status: resp.status,
    body: (await resp.json()) as { result?: T; error?: { code: string; message: string } },
  };
}

describe('M2 Hardened Worker Mesh HTTP Transport, Outbound Daemon & L2 Tool Sync API', () => {
  it('verifies Worker RPC isolation (P0-04), exclusive start, 450KiB artifact-by-reference completion (P1-11), concurrency ceiling (P1-06), startup rollback (P1-05) & sanitized tools-lock (P1-20)', async () => {
    const repo = makeRepo('tekon-m2-api-repo-');
    const hubHome = mkdtempSync(join(tmpdir(), 'tekon-m2-hub-home-'));
    const workerHome = mkdtempSync(join(tmpdir(), 'tekon-m2-worker-home-'));
    tmpDirs.push(hubHome, workerHome);

    const server = await createWebServer({
      projectRoot: repo,
      port: 0,
      userHome: hubHome,
    });
    runningServers.push(server);
    await server.listen();

    const ownerIssued = createOwnerSessionPrincipal(server.hub.hubDb, { label: 'M2 Owner' });
    const ownerToken = ownerIssued.plaintextToken;

    // 1. Add L2 CLI tool on Hub so Worker fetches sanitized tools.lock.json
    const addToolRes = await rpcCall(server.url, ownerToken, 'tool.addCli', {
      id: 'ripgrep',
      binary: 'rg',
      packageManager: 'brew',
      packageName: 'ripgrep',
    });
    expect(addToolRes.status).toBe(200);

    // 2. Owner generates single-use Worker enrollment code (`local-trusted` trustZone)
    const enrRes = await rpcCall<{
      enrollmentCode: string;
      enrollCommand: string;
    }>(server.url, ownerToken, 'worker.createEnrollment', {
      label: 'Mac mini Test Worker',
      projectIds: ['*'],
      trustZone: 'local-trusted',
      ttlMinutes: 10,
    });
    expect(enrRes.status).toBe(200);
    const enrollCode = enrRes.body.result!.enrollmentCode;

    // 3. Outbound Worker enrolls against Hub
    const workerPolicy = defaultWorkerLocalPolicy({
      allowedExecutors: ['codex', 'mock'],
      maxConcurrency: 1,
      labels: ['ios-sim'],
    });
    const workerCaps = {
      executors: ['codex', 'mock'],
      models: {},
      tools: ['git', 'xcrun'],
      capabilities: ['git', 'xcrun', 'gui'],
      hasGui: true,
      computerUse: true,
      labels: ['ios-sim'],
      protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
    };
    const creds = await enrollWorkerWithHub({
      hubUrl: server.url,
      code: enrollCode,
      name: 'Mac mini Test Worker',
      userHome: workerHome,
      policy: workerPolicy,
      capabilities: workerCaps,
    });
    expect(creds.workerId.startsWith('wkr_')).toBe(true);

    // P0-04: Worker token MUST be HARD REJECTED (403) on ALL Hub control-plane RPCs AND SSE endpoints!
    const workerRpcAttempt = await rpcCall(server.url, creds.token, 'worker.list', {});
    expect(workerRpcAttempt.status).toBe(403);
    expect(workerRpcAttempt.body.error?.message).toMatch(/WORKER_PRINCIPAL_RPC_FORBIDDEN/u);
    const workerTaskRpc = await rpcCall(server.url, creds.token, 'task.list', {});
    expect(workerTaskRpc.status).toBe(403);
    const workerSseWorkspace = await fetch(`${server.url}/api/workspaces/default/summary/events`, {
      headers: { 'x-session-token': creds.token },
    });
    expect(workerSseWorkspace.status).toBe(403);
    const workerSseSession = await fetch(`${server.url}/api/sessions/sess_any/events`, {
      headers: { 'x-session-token': creds.token },
    });
    expect(workerSseSession.status).toBe(403);

    // P1-10: Manual `worker.enqueueJob` MUST reject crafting `handoff_claim` jobs!
    const manualHandoffEnq = await rpcCall(server.url, ownerToken, 'worker.enqueueJob', {
      runId: 'run_bad',
      nodeId: 'n1',
      jobKind: 'handoff_claim',
      payload: {},
    });
    expect(manualHandoffEnq.status).toBe(400);
    expect(manualHandoffEnq.body.error?.message).toMatch(/HANDOFF_JOB_INVALID/u);

    // Reusing the same enrollment code MUST fail with 409!
    const dupResp = await fetch(`${server.url}/api/worker/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: enrollCode, os: 'linux', arch: 'x64', hostname: 'evil' }),
    });
    expect(dupResp.status).toBe(409);

    // P1-20: Worker fetches sanitized tools.lock.json cleanly
    const lockResp = await fetch(`${server.url}/api/worker/tools-lock`, {
      headers: { 'x-session-token': creds.token },
    });
    expect(lockResp.status).toBe(200);
    const lockBody = (await lockResp.json()) as { lock: { cliTools: Record<string, unknown> } };
    expect(lockBody.lock.cliTools.ripgrep).toBeDefined();

    // Cross-worker spoofing MUST return 403!
    const spoofResp = await fetch(`${server.url}/api/worker/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-session-token': creds.token,
      },
      body: JSON.stringify({ workerId: 'wkr_someone_else' }),
    });
    expect(spoofResp.status).toBe(403);

    // P1-05: Startup heartbeat failure rolls back `isRunning()` to false
    const failingDaemon = new TekonWorkerDaemon({
      credentials: { ...creds, token: 'tkw_invalid_token_123456' },
      policy: workerPolicy,
    });
    await expect(failingDaemon.start()).rejects.toThrow();
    expect(failingDaemon.isRunning()).toBe(false);

    // P1-11 + P1-06: Enqueue 2 jobs; verify 450 KiB binary evidence completes via artifactIds reference
    // (previously exceeded 512 KiB complete payload!) AND maxConcurrency: 1 keeps peak concurrent execution == 1!
    const enq1 = await rpcCall<{ job: { id: string } }>(
      server.url,
      ownerToken,
      'worker.enqueueJob',
      {
        runId: 'run_live_m2',
        nodeId: 'ios_regression_1',
        jobKind: 'node_exec',
        requiresCapabilities: ['xcrun'],
        requiresWrite: false,
        payload: { driver: 'mock', prompt: 'Capture large 450KiB iOS screenshot' },
      },
    );
    const enq2 = await rpcCall<{ job: { id: string } }>(
      server.url,
      ownerToken,
      'worker.enqueueJob',
      {
        runId: 'run_live_m2',
        nodeId: 'ios_regression_2',
        jobKind: 'node_exec',
        requiresCapabilities: ['xcrun'],
        requiresWrite: false,
        payload: { driver: 'mock', prompt: 'Second job testing concurrency=1' },
      },
    );
    expect(enq1.status).toBe(200);
    expect(enq2.status).toBe(200);
    const job1Id = enq1.body.result!.job.id;

    let activeExec = 0;
    let peakExec = 0;
    const bigPng = Buffer.alloc(450 * 1024, 0xab); // 450 KiB -> ~614 KiB base64 (>512 KiB complete cap!)
    const daemon = new TekonWorkerDaemon({
      credentials: creds,
      policy: workerPolicy,
      capabilities: workerCaps,
      executeJob: async () => {
        activeExec += 1;
        peakExec = Math.max(peakExec, activeExec);
        await new Promise((r) => setTimeout(r, 40));
        activeExec -= 1;
        return {
          summary: 'iOS 模拟器回归全部通过（450KiB 证据已归档）',
          documentContent: '# iOS Regression Report\n\nAll green.',
          evidenceFiles: [
            {
              title: 'ios-450k.png',
              filename: 'ios-450k.png',
              mimeType: 'image/png',
              base64: bigPng.toString('base64'),
            },
          ],
        };
      },
    });

    await daemon.sendHeartbeat();
    // Fire two concurrent pollOnce calls — with maxConcurrency: 1, only 1 executes at a time!
    const [r1, r2] = await Promise.all([daemon.pollOnce(), daemon.pollOnce()]);
    expect(r1 || r2).toBe(true);
    expect(r1 && r2).toBe(false);
    expect(peakExec).toBe(1);
    // Poll second job cleanly
    expect(await daemon.pollOnce()).toBe(true);

    // P1-09: worker.listJobs returns sanitized public DTO (no raw payload / leaseId!)
    const jobsRes = await rpcCall<{
      jobs: Array<{ id: string; status: string; resultSummary?: string; payload?: unknown; leaseId?: unknown }>;
    }>(server.url, ownerToken, 'worker.listJobs', { runId: 'run_live_m2' });
    expect(jobsRes.status).toBe(200);
    const finished = jobsRes.body.result!.jobs.find((j) => j.id === job1Id);
    expect(finished?.status).toBe('completed');
    expect(finished?.resultSummary).toContain('450KiB');
    expect(finished?.payload).toBeUndefined();
    expect(finished?.leaseId).toBeUndefined();
    expect(listWorkerArtifacts(server.hub.hubDb, job1Id)).toHaveLength(1);

    // Drain -> Resume -> Revoke lifecycle + audit chain intact!
    const drainRes = await rpcCall<{ worker: { status: string } }>(
      server.url,
      ownerToken,
      'worker.drain',
      { workerId: creds.workerId },
    );
    expect(drainRes.body.result!.worker.status).toBe('draining');
    const resumeRes = await rpcCall<{ worker: { status: string } }>(
      server.url,
      ownerToken,
      'worker.resume',
      { workerId: creds.workerId },
    );
    expect(resumeRes.body.result!.worker.status).toBe('online');
    const revokeRes = await rpcCall<{ workerId: string }>(
      server.url,
      ownerToken,
      'worker.revoke',
      { workerId: creds.workerId },
    );
    expect(revokeRes.status).toBe(200);

    const revokedHb = await fetch(`${server.url}/api/worker/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-session-token': creds.token,
      },
      body: JSON.stringify({ workerId: creds.workerId }),
    });
    expect(revokedHb.status).toBe(401);
    expect(verifyHubAuditChain(server.hub.hubDb).valid).toBe(true);
  });

  it(
    'P0-06 / P0-07 / P1-04 / P1-06 / P1-10 / P1-11: end-to-end auto-handoff with production executor & Git bundle transfer, human exclusion, true 2-concurrency, stop-poll race & local lease deadline abort',
    async () => {
    const repo = makeRepo('tekon-m2-e2e-handoff-');
    const hubHome = mkdtempSync(join(tmpdir(), 'tekon-m2-e2e-hub-'));
    const workerHome = mkdtempSync(join(tmpdir(), 'tekon-m2-e2e-worker-'));
    tmpDirs.push(hubHome, workerHome);

    const server = await createWebServer({
      projectRoot: repo,
      port: 0,
      userHome: hubHome,
    });
    runningServers.push(server);
    await server.listen();

    const ownerToken = createOwnerSessionPrincipal(server.hub.hubDb, { label: 'M2 E2E Owner' }).plaintextToken;

    // 1. Enroll a local-trusted Worker with `maxConcurrency: 2` & `driver: 'mock'` + `xcrun`
    const enrRes = await rpcCall<{ enrollmentCode: string }>(
      server.url,
      ownerToken,
      'worker.createEnrollment',
      { label: 'Prod Bundle Worker', projectIds: ['*'], trustZone: 'local-trusted' },
    );
    const workerPolicy = defaultWorkerLocalPolicy({
      allowedExecutors: ['mock'],
      maxConcurrency: 2,
    });
    const workerCaps2 = {
      executors: ['mock'],
      models: {},
      tools: ['git', 'xcrun'],
      capabilities: ['git', 'xcrun', 'gui'],
      hasGui: true,
      computerUse: true,
      labels: ['ios'],
      protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
    };
    const creds = await enrollWorkerWithHub({
      hubUrl: server.url,
      code: enrRes.body.result!.enrollmentCode,
      name: 'Prod Bundle Worker',
      userHome: workerHome,
      policy: workerPolicy,
      capabilities: workerCaps2,
    });

    // Ensure a mock-driver role exists for deterministic end-to-end production Worker execution
    const roleSaveRes = await rpcCall(server.url, ownerToken, 'role.save', {
      id: 'm2-mock-coder',
      name: 'M2 Mock Coder',
      driver: 'mock',
      model: 'mock-default',
      effort: 'medium',
      systemPrompt: 'Execute remote build task cleanly.',
    });
    expect(roleSaveRes.status, JSON.stringify(roleSaveRes.body)).toBe(200);

    // 2. P0-07: Create a real workflow task with:
    //    (a) a `human` node -> MUST NOT be auto-enqueued to Worker!
    //    (b) an `external` node with `workspace: 'worktree'` & EMPTY `writeScope` -> MUST auto-enqueue with `requiresWrite: true`, sanitized token-free `prompt`, AND `hasGitBundle: true`!
    const humanTemplateRes = await rpcCall<{ workflow: { id: string } }>(
      server.url,
      ownerToken,
      'workflow.save',
      {
        id: 'tpl-m2-human-only',
        name: 'M2 Human Gate Test',
        nodes: [
          {
            id: 'human_step',
            name: '人工审批确认',
            role: 'm2-mock-coder',
            executionTarget: 'human',
            workspace: 'none',
          },
        ],
      },
    );
    expect(humanTemplateRes.status).toBe(200);
    const humanTaskRes = await rpcCall<{ task: { runId: string } }>(
      server.url,
      ownerToken,
      'task.create',
      {
        prompt: '等待人工处理',
        mode: 'static',
        templateId: 'tpl-m2-human-only',
      },
    );
    expect(humanTaskRes.status).toBe(200);
    const humanRunId = humanTaskRes.body.result!.task.runId;
    await new Promise((r) => setTimeout(r, 400));
    const humanJobsRes = await rpcCall<{ jobs: Array<{ id: string }> }>(
      server.url,
      ownerToken,
      'worker.listJobs',
      { runId: humanRunId },
    );
    expect(humanJobsRes.body.result!.jobs).toHaveLength(0);

    // Now create an `external` worktree node (no writeScope declared!) -> auto-enqueued with requiresWrite === true!
    const extTplRes = await rpcCall<{ workflow: { id: string } }>(
      server.url,
      ownerToken,
      'workflow.save',
      {
        id: 'tpl-m2-ext-write',
        name: 'M2 External Worktree Test',
        nodes: [
          {
            id: 'ext_build',
            name: '远端模拟器构建',
            role: 'm2-mock-coder',
            executionTarget: 'external',
            requiresCapabilities: ['xcrun'],
            workspace: 'worktree',
          },
        ],
      },
    );
    expect(extTplRes.status).toBe(200);
    const extTaskRes = await rpcCall<{ task: { runId: string } }>(
      server.url,
      ownerToken,
      'task.create',
      {
        prompt: '在远端 Worker 拉取 Git Bundle 并执行真实构建',
        mode: 'static',
        templateId: 'tpl-m2-ext-write',
      },
    );
    expect(extTaskRes.status).toBe(200);
    const extRunId = extTaskRes.body.result!.task.runId;

    // Wait for Hub auto-claim bridge to enqueue `handoff_claim` job
    let autoJob: Record<string, unknown> | undefined;
    for (let i = 0; i < 30; i += 1) {
      const row = server.hub.hubDb
        .prepare('select * from hub_worker_jobs where run_id = ?')
        .get(extRunId) as Record<string, unknown> | undefined;
      if (row) {
        autoJob = row;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(autoJob).toBeDefined();
    expect(autoJob?.job_kind).toBe('handoff_claim');
    expect(Number(autoJob?.requires_write)).toBe(1); // P0-07: worktree with empty writeScope => requiresWrite=true!
    const parsedPayload = JSON.parse(String(autoJob?.payload_json ?? '{}')) as Record<string, unknown>;
    expect(typeof parsedPayload.prompt).toBe('string');
    expect(String(parsedPayload.prompt).length).toBeGreaterThan(10);
    expect(String(parsedPayload.prompt)).not.toContain('tkn_ho_'); // P0-06: NO handoffToken leaked in prompt!
    expect(parsedPayload.hasGitBundle).toBe(true);

    // Run REAL `TekonWorkerDaemon` with its DEFAULT `createProductionWorkerExecutor` (NO custom executeJob stub!)
    // It fetches the real Git Bundle over `/api/worker/job/bundle`, extracts & verifies SHA-256 + HEAD,
    // invokes real `mock` provider adapter, and submits back through P1-A `handoff.submit`!
    const prodDaemon = new TekonWorkerDaemon({
      credentials: creds,
      policy: workerPolicy,
      capabilities: workerCaps2,
    });
    expect(await prodDaemon.pollOnce()).toBe(true);

    // Verify BOTH Worker job completed AND real Tekon workflow run progressed to `passed`!
    const completedAutoJob = server.hub.hubDb
      .prepare('select status, error_message from hub_worker_jobs where id = ?')
      .get(String(autoJob!.id)) as { status: string; error_message: string | null };
    expect(completedAutoJob.status, completedAutoJob.error_message ?? '').toBe('completed');

    let extTaskStatus = '';
    for (let i = 0; i < 30; i += 1) {
      const t = await rpcCall<{ task: { status: string } }>(server.url, ownerToken, 'task.get', {
        runId: extRunId,
      });
      extTaskStatus = t.body.result?.task.status ?? '';
      if (extTaskStatus === 'passed') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(extTaskStatus).toBe('passed');

    // 3. P1-06: True 2-concurrency verification via background `start()` scheduler!
    const c1 = await rpcCall(server.url, ownerToken, 'worker.enqueueJob', {
      runId: 'run_conc2',
      nodeId: 'n1',
      jobKind: 'node_exec',
      requiresCapabilities: ['xcrun'],
      payload: { driver: 'mock', prompt: 'parallel 1' },
    });
    const c2 = await rpcCall(server.url, ownerToken, 'worker.enqueueJob', {
      runId: 'run_conc2',
      nodeId: 'n2',
      jobKind: 'node_exec',
      requiresCapabilities: ['xcrun'],
      payload: { driver: 'mock', prompt: 'parallel 2' },
    });
    expect(c1.status).toBe(200);
    expect(c2.status).toBe(200);

    let activeCount = 0;
    let peakCount = 0;
    let bothRunningResolve!: () => void;
    const bothRunning = new Promise<void>((r) => {
      bothRunningResolve = r;
    });
    const concDaemon = new TekonWorkerDaemon({
      credentials: creds,
      policy: workerPolicy, // maxConcurrency: 2
      capabilities: workerCaps2,
      pollIntervalMs: 100,
      executeJob: async () => {
        activeCount += 1;
        peakCount = Math.max(peakCount, activeCount);
        if (activeCount >= 2) bothRunningResolve();
        await Promise.race([bothRunning, new Promise((r) => setTimeout(r, 1500))]);
        activeCount -= 1;
        return { summary: 'parallel ok' };
      },
    });
    await concDaemon.start();
    await Promise.race([bothRunning, new Promise((r) => setTimeout(r, 2000))]);
    await concDaemon.stop();
    expect(peakCount).toBe(2);

    // 4. P1-04: Delayed poll response carrying a REAL Hub-signed valid ClaimedWorkerJob after `stop()` MUST NOT invoke executeJob!
    await rpcCall(server.url, ownerToken, 'worker.enqueueJob', {
      runId: 'run_stop_race_valid',
      nodeId: 'n_race',
      jobKind: 'node_exec',
      requiresCapabilities: ['xcrun'],
      payload: { driver: 'mock', prompt: 'valid signed job delayed past stop' },
    });
    let releaseDelayedPoll!: () => void;
    const delayedPollStarted = new Promise<void>((r) => {
      releaseDelayedPoll = r;
    });
    let lateExecCalls = 0;
    const stopRaceDaemon = new TekonWorkerDaemon({
      credentials: creds,
      policy: workerPolicy,
      capabilities: workerCaps2,
      fetchFn: async (input, init) => {
        if (String(input).endsWith('/api/worker/poll')) {
          // Fetch a REAL signed job from Hub, hold it until `stop()` fires, then deliver the valid response!
          const realResp = await fetch(input, { ...init, signal: undefined });
          const realJson = await realResp.text();
          releaseDelayedPoll();
          await new Promise<void>((resolveWait) => {
            if (init?.signal?.aborted) return resolveWait();
            init?.signal?.addEventListener('abort', () => resolveWait(), { once: true });
            setTimeout(resolveWait, 200);
          });
          return new Response(realJson, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return fetch(input, init);
      },
      executeJob: async () => {
        lateExecCalls += 1;
        return { summary: 'should never run' };
      },
    });
    const pendingPoll = stopRaceDaemon.pollOnce();
    await delayedPollStarted;
    await stopRaceDaemon.stop();
    await pendingPoll;
    expect(lateExecCalls).toBe(0);

    // 4b. P1-04: Already-expired `/api/worker/job/start` response MUST synchronously reject with 0 executor calls!
    await rpcCall(server.url, ownerToken, 'worker.enqueueJob', {
      runId: 'run_expired_start',
      nodeId: 'n_exp',
      jobKind: 'node_exec',
      requiresCapabilities: ['xcrun'],
      payload: { driver: 'mock', prompt: 'expired start response' },
    });
    let expiredStartExecCalls = 0;
    const expiredStartDaemon = new TekonWorkerDaemon({
      credentials: creds,
      policy: workerPolicy,
      capabilities: workerCaps2,
      fetchFn: async (input, init) => {
        const realResp = await fetch(input, init);
        if (String(input).endsWith('/api/worker/job/start') && realResp.ok) {
          const orig = (await realResp.json()) as Record<string, unknown>;
          return new Response(
            JSON.stringify({ ...orig, leaseExpiresAt: new Date(Date.now() - 5_000).toISOString() }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return realResp;
      },
      executeJob: async () => {
        expiredStartExecCalls += 1;
        return { summary: 'should never run on expired lease' };
      },
    });
    await expiredStartDaemon.pollOnce();
    expect(expiredStartExecCalls).toBe(0);

    // Clear the two aborted/unstarted leases from steps 4 & 4b via sweeper + fresh heartbeat so worker slots are free!
    sweepExpiredWorkerLeases(server.hub.hubDb, Date.now() + 120_000);
    await prodDaemon.sendHeartbeat();

    // 4c. P0-06 + P1-11: Unauthorized `/api/worker/job/bundle` on job without `hasGitBundle: true` returns 403,
    //     AND `status: 'failed'` with forged `artifactIds` returns 400!
    const noBundleEnq = await rpcCall<{ job: { id: string } }>(server.url, ownerToken, 'worker.enqueueJob', {
      runId: 'run_no_bundle_check',
      nodeId: 'n_nb',
      jobKind: 'node_exec',
      requiresCapabilities: ['xcrun'],
      payload: { driver: 'mock', prompt: 'no bundle authorized' },
    });
    const workerRow = server.hub.hubDb
      .prepare('select principal_id from hub_workers where id = ?')
      .get(creds.workerId) as { principal_id: string };
    const nbClaim = claimNextWorkerJob(server.hub.hubDb, {
      workerId: creds.workerId,
      principalId: workerRow.principal_id,
      userHome: hubHome,
    })!;
    expect(nbClaim.jobId).toBe(noBundleEnq.body.result!.job.id);
    const startedNb = startWorkerJobLease(server.hub.hubDb, {
      jobId: nbClaim.jobId,
      workerId: creds.workerId,
      principalId: workerRow.principal_id,
      leaseId: nbClaim.envelope.leaseId,
    });
    const unauthBundleResp = await fetch(`${server.url}/api/worker/job/bundle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-session-token': creds.token },
      body: JSON.stringify({ jobId: nbClaim.jobId, workerId: creds.workerId, leaseId: nbClaim.envelope.leaseId }),
    });
    expect(unauthBundleResp.status).toBe(403);
    const badFailArtResp = await fetch(`${server.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-session-token': creds.token },
      body: JSON.stringify({
        jobId: nbClaim.jobId,
        workerId: creds.workerId,
        leaseId: nbClaim.envelope.leaseId,
        executionToken: startedNb.activeExecutionToken,
        status: 'failed',
        errorMessage: 'failed with forged artifact ref',
        result: { artifactIds: ['wart_forged_cross_job'] },
      }),
    });
    expect(badFailArtResp.status).toBe(400);
    // Cleanly close that running job so slot frees up
    await fetch(`${server.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-session-token': creds.token },
      body: JSON.stringify({
        jobId: nbClaim.jobId,
        workerId: creds.workerId,
        leaseId: nbClaim.envelope.leaseId,
        executionToken: startedNb.activeExecutionToken,
        status: 'failed',
        errorMessage: 'cleanup',
      }),
    });

    // 5. P1-04: Network errors on `/api/worker/job/renew` MUST actually occur (`renewAttempts >= 1`)
    //    AND trigger `signal.aborted === true` deterministically when local lease deadline elapses!
    await rpcCall(server.url, ownerToken, 'worker.enqueueJob', {
      runId: 'run_offline_abort',
      nodeId: 'n_abort',
      jobKind: 'node_exec',
      requiresCapabilities: ['xcrun'],
      payload: { driver: 'mock', prompt: 'long job during network outage' },
    });
    let sawAbort = false;
    let renewAttempts = 0;
    const shortDeadlineIso = new Date(Date.now() + 450).toISOString();
    const offlineDaemon = new TekonWorkerDaemon({
      credentials: creds,
      policy: workerPolicy,
      capabilities: workerCaps2,
      leaseRenewIntervalMs: 200,
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/api/worker/job/renew')) {
          renewAttempts += 1;
          throw new Error('ECONNRESET simulated network outage');
        }
        const realResp = await fetch(input, init);
        if (url.endsWith('/api/worker/job/start') && realResp.ok) {
          const orig = (await realResp.json()) as Record<string, unknown>;
          return new Response(
            JSON.stringify({ ...orig, leaseExpiresAt: shortDeadlineIso }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return realResp;
      },
      executeJob: async (job) => {
        await new Promise<void>((r) => {
          if (job.signal.aborted) {
            sawAbort = true;
            return r();
          }
          job.signal.addEventListener('abort', () => {
            sawAbort = true;
            r();
          }, { once: true });
          setTimeout(r, 1500);
        });
        return { summary: 'done' };
      },
    });
    await offlineDaemon.pollOnce();
    expect(renewAttempts).toBeGreaterThanOrEqual(1);
    expect(sawAbort).toBe(true);

    // 6. P1-10: Cross-DB crash-window fault injection!
    //    Project DB commits P1-A handoff, Hub crashes BEFORE Hub marks Worker job completed -> lease expires
    //    -> `worker.resumeJob` reconciles directly to `completed` (attempt stays 1, zero duplicate execution)!
    const crashTaskRes = await rpcCall<{ task: { runId: string } }>(
      server.url,
      ownerToken,
      'task.create',
      {
        prompt: '测试跨库崩溃窗口恢复',
        mode: 'static',
        templateId: 'tpl-m2-ext-write',
      },
    );
    expect(crashTaskRes.status).toBe(200);
    const crashRunId = crashTaskRes.body.result!.task.runId;
    let crashJobId = '';
    for (let i = 0; i < 30; i += 1) {
      const r = server.hub.hubDb
        .prepare('select id from hub_worker_jobs where run_id = ?')
        .get(crashRunId) as { id: string } | undefined;
      if (r) {
        crashJobId = r.id;
        break;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    expect(crashJobId).not.toBe('');
    // Claim + start + persist pending commit intent + commit P1-A in project DB, then SIMULATE HUB CRASH!
    const crashClaim = claimNextWorkerJob(server.hub.hubDb, {
      workerId: creds.workerId,
      principalId: workerRow.principal_id,
      userHome: hubHome,
    })!;
    startWorkerJobLease(server.hub.hubDb, {
      jobId: crashClaim.jobId,
      workerId: creds.workerId,
      principalId: workerRow.principal_id,
      leaseId: crashClaim.envelope.leaseId,
    });
    const pendingCommit = markWorkerJobHandoffCommitPending(server.hub.hubDb, {
      jobId: crashClaim.jobId,
      workerId: creds.workerId,
      principalId: workerRow.principal_id,
      leaseId: crashClaim.envelope.leaseId,
      result: { summary: 'Committed to P1-A right before Hub crash' },
    });
    await server.hub.submitWorkerHandoffBeforeComplete(
      pendingCommit.job,
      { summary: 'Committed to P1-A right before Hub crash' },
      pendingCommit.commitKey,
    );
    // Simulate Hub crash + lease expiry -> Hub DB still thinks job is `interrupted`!
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set status = 'interrupted' where id = ?`)
      .run(crashClaim.jobId);

    // 6a. P1-10: Mismatched `handoff_commit_key` MUST return 409 HANDOFF_RECONCILE_UNKNOWN (neither reconcile nor re-queue!)
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set handoff_commit_key = 'wjob:other:attempt:99' where id = ?`)
      .run(crashClaim.jobId);
    const mismatchRes = await rpcCall(server.url, ownerToken, 'worker.resumeJob', {
      jobId: crashClaim.jobId,
    });
    expect(mismatchRes.status).toBe(409);
    expect(mismatchRes.body.error?.message).toMatch(/HANDOFF_RECONCILE_UNKNOWN/u);

    // 6b. P1-10: Project DB unavailable (unknown projectId) MUST return 409 HANDOFF_RECONCILE_UNKNOWN (never re-queue!)
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_jobs
          (id, project_id, run_id, node_id, request_id, job_kind, status, payload_json,
           internal_handoff_token, handoff_commit_key, handoff_commit_state, attempt, created_at, updated_at)
         values ('wjob_aaa_unavail', 'proj_nonexistent_offline', 'run_x', 'n1', 'req_x', 'handoff_claim',
                 'interrupted', '{}', 'tkn_ho_x', 'wjob:aaa:attempt:1', 'pending', 1, datetime('now'), datetime('now'))`,
      )
      .run();
    const unavailRes = await rpcCall(server.url, ownerToken, 'worker.resumeJob', {
      jobId: 'wjob_aaa_unavail',
    });
    expect(unavailRes.status).toBe(409);
    expect(unavailRes.body.error?.message).toMatch(/HANDOFF_RECONCILE_UNKNOWN/u);

    // 6c. P1-10: `submitted` intermediate state (rollbackable!) MUST NOT be treated as committed!
    const projDbPath = join(repo, '.tekon', 'tekon.sqlite');
    const { openTekonDatabase } = await import('@tekon/core');
    const projDb = openTekonDatabase({ filename: projDbPath });
    try {
      projDb
        .prepare(`update external_tasks set status = 'submitted' where run_id = ?`)
        .run(crashRunId);
    } finally {
      projDb.close();
    }
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set handoff_commit_key = ? where id = ?`)
      .run(pendingCommit.commitKey, crashClaim.jobId);
    const submittedInFlightRes = await rpcCall(server.url, ownerToken, 'worker.resumeJob', {
      jobId: crashClaim.jobId,
    });
    expect(submittedInFlightRes.status).toBe(409);
    expect(submittedInFlightRes.body.error?.message).toMatch(/submitted/u);

    // Restore `completed` terminal state in project DB & verify rotating cursor past >10 stuck records!
    const projDb2 = openTekonDatabase({ filename: projDbPath });
    try {
      projDb2
        .prepare(`update external_tasks set status = 'completed' where run_id = ?`)
        .run(crashRunId);
    } finally {
      projDb2.close();
    }
    // Insert 12 stuck pending records sorted lexicographically BEFORE `crashClaim.jobId` (`wjob_000_*` < `wjob_*`)
    for (let i = 0; i < 12; i += 1) {
      const stuckId = `wjob_000_stuck_${String(i).padStart(2, '0')}`;
      server.hub.hubDb
        .prepare(
          `insert into hub_worker_jobs
            (id, project_id, run_id, node_id, request_id, job_kind, status, payload_json,
             internal_handoff_token, handoff_commit_key, handoff_commit_state, attempt, created_at, updated_at)
           values (?, 'proj_nonexistent_offline', ?, 'n1', ?, 'handoff_claim',
                   'interrupted', '{}', 'tkn_ho_s', ?, 'pending', 1, datetime('now'), datetime('now'))`,
        )
        .run(stuckId, `run_stuck_${i}`, `req_stuck_${i}`, `wjob:${stuckId}:attempt:1`);
    }
    // First batch of 10 hits stuck records; second batch rotates cursor and reconciles `crashClaim.jobId`!
    const step1 = await server.hub.reconcilePendingHandoffsStep(10);
    expect(step1.scanned).toBe(10);
    const step2 = await server.hub.reconcilePendingHandoffsStep(10);
    expect(step2.reconciled).toBe(1);
    const afterRotate = server.hub.hubDb
      .prepare('select status, attempt from hub_worker_jobs where id = ?')
      .get(crashClaim.jobId) as { status: string; attempt: number };
    expect(afterRotate.status).toBe('completed');
    expect(afterRotate.attempt).toBe(1);

    // Operator calling `worker.resumeJob` on an already-reconciled job returns reconciled `completed` cleanly!
    const reconciledRes = await rpcCall<{ job: { status: string; attempt: number }; reconciled?: boolean }>(
      server.url,
      ownerToken,
      'worker.resumeJob',
      { jobId: crashClaim.jobId },
    );
    expect(reconciledRes.status).toBe(200);
    expect(reconciledRes.body.result?.reconciled).toBe(true);
    expect(reconciledRes.body.result?.job.status).toBe('completed');
    expect(reconciledRes.body.result?.job.attempt).toBe(1);

    expect(verifyHubAuditChain(server.hub.hubDb).valid).toBe(true);
  },
  25_000,
  );
});
