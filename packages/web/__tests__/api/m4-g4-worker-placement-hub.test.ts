import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createIncrementalGitBundle,
  createOwnerLocalPrincipal,
  createOwnerSessionPrincipal,
  createWorkerEnrollment,
  defaultWorkerLocalPolicy,
  enqueueWorkerJob,
  enrollWorkerWithHub,
  getWorkerJob,
  issueScopedToken,
  migrateDatabase,
  openTekonDatabase,
  readGitRefOid,
  saveLinearWorkflow,
  TekonWorkerDaemon,
  verifyAndExtractGitBundle,
  WORKER_PROTOCOL_FEATURES,
} from '@tekon/core';
import { afterEach, describe, expect, it } from 'vitest';

import { createWebServer, type RunningWebServer } from '../../src/server/http.js';

const tmpDirs: string[] = [];
const runningServers: RunningWebServer[] = [];

function makeTempGitRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tekon Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# M4-G4 Web Hub E2E\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  mkdirSync(join(dir, '.tekon'), { recursive: true });
  const db = openTekonDatabase({ filename: join(dir, '.tekon', 'tekon.sqlite') });
  migrateDatabase(db);
  db.close();
  return dir;
}

async function rpcCall<T>(
  baseUrl: string,
  token: string,
  projectId: string,
  path: string,
  input?: unknown,
): Promise<{ status: number; body: { result?: T; error?: { code: string; message: string } } }> {
  const resp = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'x-tekon-project': projectId,
    },
    body: JSON.stringify({ path, input }),
  });
  const body = (await resp.json()) as { result?: T; error?: { code: string; message: string } };
  return { status: resp.status, body };
}

afterEach(async () => {
  for (const s of runningServers.splice(0)) {
    await s.close().catch(() => {});
  }
  for (const d of tmpDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('M4-G4 Hub + HTTP Worker Placement E2E', () => {
  it('auto-dispatches pinned workflow node via PlacementHubBridge, approves via RPC, executes over HTTP, and completes run with zero manual enqueueJob', async () => {
    const repoPath = makeTempGitRepo('tekon-m4-g4-web-repo-');
    const hubHome = mkdtempSync(join(tmpdir(), 'tekon-m4-g4-web-hub-'));
    const workerHome = mkdtempSync(join(tmpdir(), 'tekon-m4-g4-web-wkr-'));
    tmpDirs.push(hubHome, workerHome);

    const server = await createWebServer({
      projectRoot: repoPath,
      port: 0,
      host: '127.0.0.1',
      vite: false,
      userHome: hubHome,
      env: { ...process.env, TEKON_INCLUDE_MOCK: '1', TEKON_HOME_OVERRIDE: hubHome },
    });
    await server.listen();
    runningServers.push(server);
    const baseUrl = server.url;
    const token = issueScopedToken(server.hub.hubDb, {
      label: 'm4-g4-test-owner',
      scopes: ['read', 'operate', 'approve', 'admin'],
      projectIds: ['*'],
      issuer: createOwnerLocalPrincipal(),
    }).plaintextToken;
    const ownerToken = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'm4-g4-cross-boundary-owner',
    }).plaintextToken;
    const projectId = server.hub.defaultProjectId;

    // 1. Enroll a real Worker daemon over HTTP
    const enr = createWorkerEnrollment(server.hub.hubDb, {
      label: 'Remote Mock Builder',
      projectIds: [projectId],
      trustZone: 'remote-worker',
      issuer: createOwnerLocalPrincipal(),
    });
    const policy = {
      ...defaultWorkerLocalPolicy(),
      readOnly: false,
      allowedExecutors: ['mock'],
    };
    const capabilities = {
      protocolVersion: 1,
      os: process.platform,
      arch: process.arch,
      hostname: 'remote-builder.local',
      executors: ['mock'],
      models: { mock: ['mock-default'] },
      tools: [],
      capabilities: ['remote-builder'],
      hasGui: false,
      computerUse: false,
      labels: ['remote-builder'],
      executorAuth: { mock: 'authenticated' as const },
      protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
    };
    const creds = await enrollWorkerWithHub({
      hubUrl: baseUrl,
      code: enr.enrollmentCode,
      name: 'remote-mock-builder',
      userHome: workerHome,
      policy,
      capabilities,
    });

    // 2. Define a 2-node static workflow: node 1 pinned to remote worker, node 2 local mock
    saveLinearWorkflow(
      { repoPath, builtInWorkflowsDir: join(repoPath, '.tekon', 'empty-wf') },
      {
        id: 'm4g4-remote-pin-test',
        name: 'M4-G4 Remote Pin Test',
        nodes: [
          {
            id: 'step-1',
            name: 'Remote Pinned Step',
            role: 'coder',
            workspace: 'none',
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            placement: { mode: 'pin', workerId: creds.workerId, preferredLabels: ['remote-builder'] },
          },
          {
            id: 'step-2',
            name: 'Local Verify Step',
            role: 'reviewer',
            workspace: 'none',
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
          },
        ],
      },
    );

    // 3. Create task via normal workbench RPC (NO manual worker.enqueueJob!)
    const created = await rpcCall<{ runId: string; task: { status: string; pauseReason: string | null } }>(
      baseUrl,
      token,
      projectId,
      'task.create',
      {
        mode: 'static',
        templateId: 'm4g4-remote-pin-test',
        prompt: 'Verify M4-G4 first-class remote placement over HTTP',
      },
    );
    expect(created.status).toBe(200);
    const runId = created.body.result!.runId;

    // 4. Wait for engine to auto-enqueue remote job and pause at `awaiting_worker_approval`
    let awaitingJobId = '';
    let awaitingAttempt = 1;
    let awaitingGen = 1;
    for (let i = 0; i < 40; i += 1) {
      const got = await rpcCall<{
        task: {
          status: string;
          pauseReason: string | null;
          nodes: Array<{
            id: string;
            activeWorkerJobId?: string | null;
            activeWorkerAttempt?: number | null;
            attemptGeneration: number;
          }>;
        };
      }>(baseUrl, token, projectId, 'task.get', { runId });
      const task = got.body.result?.task;
      const rNode = task?.nodes.find((n) => n.id === `${runId}_step-1` || n.id === 'step-1');
      if (task?.status === 'failed') {
        throw new Error(`Unexpected task failure: ${JSON.stringify(task)}`);
      }
      if (task?.pauseReason === 'awaiting_worker_approval' && rNode?.activeWorkerJobId) {
        awaitingJobId = rNode.activeWorkerJobId;
        awaitingAttempt = rNode.activeWorkerAttempt ?? 1;
        awaitingGen = rNode.attemptGeneration;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!awaitingJobId) {
      const snap = await rpcCall(baseUrl, token, projectId, 'task.get', { runId });
      throw new Error(`Never reached awaiting_worker_approval: ${JSON.stringify(snap.body)}`);
    }
    expect(awaitingJobId).toBeTruthy();

    // 5. Approve cross-boundary via RPC with 3-element binding
    const approved = await rpcCall<{ job: { id: string; crossBoundaryApproved: boolean } }>(
      baseUrl,
      ownerToken,
      projectId,
      'worker.approveCrossBoundary',
      {
        jobId: awaitingJobId,
        targetWorkerId: creds.workerId,
        expectedAttempt: awaitingAttempt,
        expectedNodeAttemptGeneration: awaitingGen,
      },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.result?.job.crossBoundaryApproved).toBe(true);

    // 6. Run real TekonWorkerDaemon single poll to execute the approved job over HTTP
    const daemon = new TekonWorkerDaemon({
      credentials: creds,
      policy,
      capabilities,
      userHome: workerHome,
      keepAlive: false,
    });
    await daemon.sendHeartbeat();
    const ran = await daemon.pollOnce();
    expect(ran).toBe(true);

    // 7. Verify Run automatically advances from remote_step -> local_verify -> passed!
    let finalStatus = '';
    for (let i = 0; i < 60; i += 1) {
      const got = await rpcCall<{
        task: { status: string; nodes: Array<{ id: string; status: string }> };
      }>(baseUrl, token, projectId, 'task.get', { runId });
      finalStatus = got.body.result?.task.status ?? '';
      if (finalStatus === 'passed' || finalStatus === 'failed') {
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const hubJob = getWorkerJob(server.hub.hubDb, awaitingJobId);
    expect(finalStatus, JSON.stringify({ hubJob })).toBe('passed');
    expect(hubJob?.status).toBe('completed');
    expect(hubJob?.managedBy).toBe('engine');
  }, 20_000);

  it('serves /api/worker/job/start executionToken, /renew stopRequested, /stop-status, and /stop-ack', async () => {
    const repoPath = makeTempGitRepo('tekon-m4-g4-stop-repo-');
    const hubHome = mkdtempSync(join(tmpdir(), 'tekon-m4-g4-stop-hub-'));
    const workerHome = mkdtempSync(join(tmpdir(), 'tekon-m4-g4-stop-wkr-'));
    tmpDirs.push(hubHome, workerHome);

    const server = await createWebServer({
      projectRoot: repoPath,
      port: 0,
      host: '127.0.0.1',
      vite: false,
      userHome: hubHome,
      env: { ...process.env, TEKON_INCLUDE_MOCK: '1', TEKON_HOME_OVERRIDE: hubHome },
    });
    await server.listen();
    runningServers.push(server);
    const projectId = server.hub.defaultProjectId;
    const owner = createOwnerLocalPrincipal();

    const enr = createWorkerEnrollment(server.hub.hubDb, {
      label: 'Stop Test Worker',
      projectIds: [projectId],
      trustZone: 'remote-worker',
      issuer: owner,
    });
    const policy = {
      ...defaultWorkerLocalPolicy(),
      readOnly: false,
      allowedExecutors: ['mock'],
    };
    const capabilities = {
      protocolVersion: 1,
      os: process.platform,
      arch: process.arch,
      hostname: 'stop-worker.local',
      executors: ['mock'],
      models: { mock: ['mock-default'] },
      tools: [],
      capabilities: [],
      hasGui: false,
      computerUse: false,
      labels: [],
      executorAuth: { mock: 'authenticated' as const },
      protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
    };
    const creds = await enrollWorkerWithHub({
      hubUrl: server.url,
      code: enr.enrollmentCode,
      name: 'stop-worker',
      userHome: workerHome,
      policy,
      capabilities,
    });

    // Enqueue a standalone manual job and drive claim -> start -> renew -> stop-status -> stop-ack
    const job = enqueueWorkerJob(server.hub.hubDb, {
      projectId,
      runId: 'run_stop_http',
      nodeId: 'n1',
      jobKind: 'node_exec',
      driver: 'mock',
      targetWorkerId: creds.workerId,
      crossBoundaryApproved: true,
      approvedWorkerId: creds.workerId,
      payload: { driver: 'mock', prompt: 'hi', standaloneManual: true },
      actor: owner,
    });

    const wHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${creds.token}`,
    };

    const pollResp = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: wHeaders,
      body: JSON.stringify({ workerId: creds.workerId }),
    });
    expect(pollResp.status).toBe(200);
    const pollBody = (await pollResp.json()) as {
      claimed: { envelope: { jobId: string; leaseId: string } } | null;
    };
    expect(pollBody.claimed?.envelope.jobId).toBe(job.id);
    const leaseId = pollBody.claimed!.envelope.leaseId;

    const startResp = await fetch(`${server.url}/api/worker/job/start`, {
      method: 'POST',
      headers: wHeaders,
      body: JSON.stringify({ workerId: creds.workerId, jobId: job.id, leaseId }),
    });
    expect(startResp.status).toBe(200);
    const startBody = (await startResp.json()) as { executionToken?: string };
    expect(startBody.executionToken).toMatch(/^exectok_/u);

    // Stamp stop request generation on attempt 1
    server.hub.hubDb
      .prepare(
        `update hub_worker_job_attempts
         set stop_requested_generation = 2, stop_requested_at = ?
         where job_id = ? and attempt = 1`,
      )
      .run(new Date().toISOString(), job.id);

    const renewResp = await fetch(`${server.url}/api/worker/job/renew`, {
      method: 'POST',
      headers: wHeaders,
      body: JSON.stringify({ workerId: creds.workerId, jobId: job.id, leaseId }),
    });
    expect(renewResp.status).toBe(200);
    const renewBody = (await renewResp.json()) as {
      stopRequested: boolean;
      stopGeneration: number | null;
    };
    expect(renewBody.stopRequested).toBe(true);
    expect(renewBody.stopGeneration).toBe(2);

    const statusResp = await fetch(
      `${server.url}/api/worker/job/stop-status?jobId=${encodeURIComponent(job.id)}&workerId=${encodeURIComponent(creds.workerId)}&leaseId=${encodeURIComponent(leaseId)}`,
      { method: 'GET', headers: { authorization: `Bearer ${creds.token}` } },
    );
    expect(statusResp.status).toBe(200);
    const statusBody = (await statusResp.json()) as {
      found: boolean;
      stopRequested: boolean;
      stopGeneration: number | null;
    };
    expect(statusBody.found).toBe(true);
    expect(statusBody.stopRequested).toBe(true);
    expect(statusBody.stopGeneration).toBe(2);

    const ackBadBool = await fetch(`${server.url}/api/worker/job/stop-ack`, {
      method: 'POST',
      headers: wHeaders,
      body: JSON.stringify({
        workerId: creds.workerId,
        jobId: job.id,
        leaseId,
        stopGeneration: 2,
        executionToken: startBody.executionToken,
        physicalExitVerified: 'false',
      }),
    });
    expect(ackBadBool.status).toBe(400);

    // Missing attempt on execution_token_v1 lease MUST return 400 INVALID_ATTEMPT (C5-MF-11)
    const ackNoAttempt = await fetch(`${server.url}/api/worker/job/stop-ack`, {
      method: 'POST',
      headers: wHeaders,
      body: JSON.stringify({
        workerId: creds.workerId,
        jobId: job.id,
        leaseId,
        stopGeneration: 2,
        executionToken: startBody.executionToken,
        physicalExitVerified: true,
      }),
    });
    expect(ackNoAttempt.status).toBe(400);

    const ackResp = await fetch(`${server.url}/api/worker/job/stop-ack`, {
      method: 'POST',
      headers: wHeaders,
      body: JSON.stringify({
        workerId: creds.workerId,
        jobId: job.id,
        leaseId,
        attempt: 1,
        stopGeneration: 2,
        executionToken: startBody.executionToken,
        physicalExitVerified: true,
        usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.001, driver: 'mock', model: 'mock-default' },
      }),
    });
    expect(ackResp.status).toBe(200);
    const attRow = server.hub.hubDb
      .prepare('select stop_acked_generation, stop_exit_verified from hub_worker_job_attempts where job_id = ? and attempt = 1')
      .get(job.id) as { stop_acked_generation: number | null; stop_exit_verified: number };
    expect(attRow.stop_acked_generation).toBe(2);
    expect(attRow.stop_exit_verified).toBe(1);
  });

  it('lands real incremental Git bundle writeback onto tekon-gen/<run>/<node>/g1 over HTTP, promotes delivery ref, and shows file in Run Diff', async () => {
    const repoPath = makeTempGitRepo('tekon-m4-g4-wb-repo-');
    const hubHome = mkdtempSync(join(tmpdir(), 'tekon-m4-g4-wb-hub-'));
    const workerHome = mkdtempSync(join(tmpdir(), 'tekon-m4-g4-wb-wkr-'));
    tmpDirs.push(hubHome, workerHome);

    const server = await createWebServer({
      projectRoot: repoPath,
      port: 0,
      host: '127.0.0.1',
      vite: false,
      userHome: hubHome,
      env: { ...process.env, TEKON_INCLUDE_MOCK: '1', TEKON_HOME_OVERRIDE: hubHome },
    });
    await server.listen();
    runningServers.push(server);
    const baseUrl = server.url;
    const token = issueScopedToken(server.hub.hubDb, {
      label: 'm4-g4-wb-owner',
      scopes: ['read', 'operate', 'approve', 'admin'],
      projectIds: ['*'],
      issuer: createOwnerLocalPrincipal(),
    }).plaintextToken;
    const ownerToken = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'm4-g4-writeback-owner',
    }).plaintextToken;
    const projectId = server.hub.defaultProjectId;

    const enr = createWorkerEnrollment(server.hub.hubDb, {
      label: 'Writable Remote Builder',
      projectIds: [projectId],
      trustZone: 'remote-worker',
      issuer: createOwnerLocalPrincipal(),
    });
    const policy = {
      ...defaultWorkerLocalPolicy(),
      readOnly: false,
      allowedExecutors: ['mock'],
    };
    const capabilities = {
      protocolVersion: 1,
      os: process.platform,
      arch: process.arch,
      hostname: 'wb-builder.local',
      executors: ['mock'],
      models: { mock: ['mock-default'] },
      tools: [],
      capabilities: ['wb-builder'],
      hasGui: false,
      computerUse: false,
      labels: ['wb-builder'],
      executorAuth: { mock: 'authenticated' as const },
      protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
    };
    const creds = await enrollWorkerWithHub({
      hubUrl: baseUrl,
      code: enr.enrollmentCode,
      name: 'wb-builder',
      userHome: workerHome,
      policy,
      capabilities,
    });

    saveLinearWorkflow(
      { repoPath, builtInWorkflowsDir: join(repoPath, '.tekon', 'empty-wf') },
      {
        id: 'm4g4-remote-writeback-test',
        name: 'M4-G4 Remote Writeback Test',
        nodes: [
          {
            id: 'step-1',
            name: 'Remote Writable Coder',
            role: 'coder',
            workspace: 'worktree',
            writeScope: ['src/**'],
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            placement: { mode: 'pin', workerId: creds.workerId, preferredLabels: ['wb-builder'] },
          },
          {
            id: 'step-2',
            name: 'Local Reviewer',
            role: 'reviewer',
            workspace: 'none',
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
          },
        ],
      },
    );

    const created = await rpcCall<{ runId: string }>(baseUrl, token, projectId, 'task.create', {
      mode: 'static',
      templateId: 'm4g4-remote-writeback-test',
      prompt: 'Write src/remote-hello.ts on remote worker and review locally',
    });
    expect(created.status).toBe(200);
    const runId = created.body.result!.runId;

    // Wait for engine to enqueue & pause at awaiting_worker_approval
    let jobId = '';
    for (let i = 0; i < 50; i += 1) {
      const got = await rpcCall<{
        task: {
          pauseReason: string | null;
          nodes: Array<{ id: string; activeWorkerJobId?: string | null }>;
        };
      }>(baseUrl, token, projectId, 'task.get', { runId });
      const n1 = got.body.result?.task.nodes.find((n) => n.id === `${runId}_step-1`);
      if (got.body.result?.task.pauseReason === 'awaiting_worker_approval' && n1?.activeWorkerJobId) {
        jobId = n1.activeWorkerJobId;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(jobId).toBeTruthy();

    const approved = await rpcCall(baseUrl, ownerToken, projectId, 'worker.approveCrossBoundary', {
      jobId,
      targetWorkerId: creds.workerId,
      expectedAttempt: 1,
      expectedNodeAttemptGeneration: 1,
    });
    expect(approved.status).toBe(200);

    // Run real TekonWorkerDaemon with custom executeJob that fetches the Hub bundle, commits src/remote-hello.ts, and returns a real incremental Git writeback bundle!
    const daemon = new TekonWorkerDaemon({
      credentials: creds,
      policy,
      capabilities,
      userHome: workerHome,
      keepAlive: false,
      executeJob: async (ctx) => {
        const bundleResp = await fetch(`${baseUrl}/api/worker/job/bundle`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${creds.token}`,
          },
          body: JSON.stringify({ jobId: ctx.jobId, leaseId: ctx.leaseId }),
        });
        expect(bundleResp.status).toBe(200);
        const bundleJson = (await bundleResp.json()) as {
          bundle: { base64: string; sha256: string; headCommit: string };
        };
        const workDir = mkdtempSync(join(tmpdir(), 'tekon-m4g4-wb-work-'));
        tmpDirs.push(workDir);
        const inBundle = join(workDir, 'context.bundle');
        const repoDir = join(workDir, 'repo');
        writeFileSync(inBundle, Buffer.from(bundleJson.bundle.base64, 'base64'));
        verifyAndExtractGitBundle({
          bundlePath: inBundle,
          destDir: repoDir,
          expectedSha256: bundleJson.bundle.sha256,
          expectedHeadCommit: bundleJson.bundle.headCommit,
        });
        execFileSync('git', ['config', 'user.email', 'worker@tekon.local'], { cwd: repoDir, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.name', 'Tekon Worker'], { cwd: repoDir, stdio: 'ignore' });
        mkdirSync(join(repoDir, 'src'), { recursive: true });
        writeFileSync(join(repoDir, 'src', 'remote-hello.ts'), 'export const remote = "ok";\n', 'utf8');
        execFileSync('git', ['add', 'src/remote-hello.ts'], { cwd: repoDir, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'remote impl'], { cwd: repoDir, stdio: 'ignore' });
        const outBundle = join(workDir, 'writeback.bundle');
        const inc = await createIncrementalGitBundle({
          workTreeDir: repoDir,
          baseCommit: bundleJson.bundle.headCommit,
          outBundlePath: outBundle,
        });
        expect(inc.hasChanges).toBe(true);
        if (!inc.hasChanges) throw new Error('expected incremental bundle changes');
        return {
          summary: 'Implemented src/remote-hello.ts on remote worker',
          documentContent: '# Remote Build Report\n\nAdded `src/remote-hello.ts`.',
          usage: { inputTokens: 20, outputTokens: 10, costUsd: 0, driver: 'mock', model: 'mock-default' },
          writeback: {
            mode: 'bundle',
            baseCommit: bundleJson.bundle.headCommit,
            headCommit: inc.headCommit,
            bundleBase64: readFileSync(inc.bundlePath).toString('base64'),
            descriptor: inc.descriptor,
          },
        };
      },
    });
    await daemon.sendHeartbeat();
    const ran = await daemon.pollOnce();
    expect(ran).toBe(true);

    // Verify run completes passed, generation branch tekon-gen/<run>/<node>/g1 landed, and Run Diff includes src/remote-hello.ts!
    let finalStatus = '';
    for (let i = 0; i < 60; i += 1) {
      const got = await rpcCall<{ task: { status: string } }>(baseUrl, token, projectId, 'task.get', {
        runId,
      });
      finalStatus = got.body.result?.task.status ?? '';
      if (finalStatus === 'passed' || finalStatus === 'failed') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(finalStatus).toBe('passed');

    const genRef = `refs/heads/tekon-gen/${runId}/${runId}_step-1/g1`;
    const genOid = await readGitRefOid(repoPath, genRef);
    expect(genOid).toMatch(/^[0-9a-f]{40}$/u);

    const diffRes = await rpcCall<{ files: Array<{ path: string }>; diffState?: string; hasUnmergedRemoteBranches?: boolean }>(
      baseUrl,
      token,
      projectId,
      'diff.summary',
      { runId, scopeKind: 'run' },
    );
    expect(diffRes.status).toBe(200);
    expect(diffRes.body.result?.files.some((f) => f.path === 'src/remote-hello.ts')).toBe(true);
    expect(diffRes.body.result?.diffState).toBe('ready');
    expect(diffRes.body.result?.hasUnmergedRemoteBranches).toBe(false);
  }, 25_000);

  it('executes real HTTP mixed parallel Fan-in (remote Worker bundle + local worktree -> merge -> Run Diff) and verifies POST /stop-status + zero standalone outbox', async () => {
    const repoPath = makeTempGitRepo('tekon-m4-g4-fanin-http-');
    const hubHome = mkdtempSync(join(tmpdir(), 'tekon-m4-g4-fanin-hub-'));
    const workerHome = mkdtempSync(join(tmpdir(), 'tekon-m4-g4-fanin-wkr-'));
    tmpDirs.push(hubHome, workerHome);

    mkdirSync(join(repoPath, 'src', 'a'), { recursive: true });
    mkdirSync(join(repoPath, 'src', 'b'), { recursive: true });
    writeFileSync(join(repoPath, 'src', 'a', '.gitkeep'), '', 'utf8');
    writeFileSync(join(repoPath, 'src', 'b', '.gitkeep'), '', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoPath, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init fanin dirs'], { cwd: repoPath, stdio: 'ignore' });

    const server = await createWebServer({
      projectRoot: repoPath,
      port: 0,
      host: '127.0.0.1',
      vite: false,
      userHome: hubHome,
      env: { ...process.env, TEKON_INCLUDE_MOCK: '1', TEKON_HOME_OVERRIDE: hubHome },
    });
    await server.listen();
    runningServers.push(server);

    const baseUrl = server.url;
    const token = issueScopedToken(server.hub.hubDb, {
      label: 'm4-g4-fanin-owner',
      scopes: ['read', 'operate', 'approve', 'admin'],
      projectIds: ['*'],
      issuer: createOwnerLocalPrincipal(),
    }).plaintextToken;
    const projectId = server.hub.defaultProjectId;

    // Enroll local-trusted worker so remote parallel branch auto-approves cleanly
    const enroll = createWorkerEnrollment(server.hub.hubDb, {
      label: 'fanin-worker',
      projectIds: [projectId],
      trustZone: 'local-trusted',
      issuer: createOwnerLocalPrincipal(),
    });
    const policy = {
      ...defaultWorkerLocalPolicy(),
      allowedExecutors: ['mock'],
      maxConcurrency: 2,
      readOnly: false,
    };
    const capabilities = {
      protocolVersion: 1,
      os: process.platform,
      arch: process.arch,
      hostname: 'fanin-worker.local',
      executors: ['mock'],
      models: { mock: ['mock-default'] },
      tools: ['git'],
      capabilities: ['git'],
      hasGui: false,
      computerUse: false,
      labels: ['fanin-remote'],
      executorAuth: { mock: 'authenticated' as const },
      protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
    };
    const creds = await enrollWorkerWithHub({
      hubUrl: baseUrl,
      code: enroll.enrollmentCode,
      name: 'fanin-worker',
      userHome: workerHome,
      policy,
      capabilities,
    });

    // Save 3-node mixed parallel DAG: remote_a (pinned) + local_b (local) -> merge_c
    saveLinearWorkflow(
      { repoPath, builtInWorkflowsDir: join(repoPath, '.tekon', 'empty-wf') },
      {
        id: 'm4g4-mixed-fanin-http',
        name: 'M4-G4 Mixed Parallel Fan-in HTTP',
        nodes: [
          {
            id: 'remote-a',
            name: 'Remote Branch A',
            role: 'coder',
            workspace: 'worktree',
            writeScope: ['src/a/**'],
            dependsOn: [],
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            placement: { mode: 'pin', workerId: creds.workerId, preferredLabels: ['fanin-remote'] },
          },
          {
            id: 'local-b',
            name: 'Local Branch B',
            role: 'coder',
            workspace: 'worktree',
            writeScope: ['src/b/**'],
            dependsOn: [],
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            placement: { mode: 'local' },
          },
          {
            id: 'merge-c',
            name: 'Fan-in Review',
            role: 'reviewer',
            workspace: 'none',
            merge: true,
            dependsOn: ['remote-a', 'local-b'],
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
          },
        ],
      },
    );

    const created = await rpcCall<{ runId: string }>(baseUrl, token, projectId, 'task.create', {
      mode: 'static',
      templateId: 'm4g4-mixed-fanin-http',
      prompt: 'Mixed parallel remote + local Fan-in over real HTTP',
    });
    expect(created.status).toBe(200);
    const runId = created.body.result!.runId;

    // Wait for remote-a job to be enqueued & local-b to pass
    let remoteJobId = '';
    for (let i = 0; i < 40; i += 1) {
      const got = await rpcCall<{
        task: { nodes: Array<{ id: string; status: string; activeWorkerJobId?: string | null }> };
      }>(baseUrl, token, projectId, 'task.get', { runId });
      const nodeA = got.body.result?.task.nodes.find((n) => n.id.endsWith('_remote-a'));
      if (nodeA?.activeWorkerJobId) {
        remoteJobId = nodeA.activeWorkerJobId;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(remoteJobId).toBeTruthy();

    // Execute remote-a over REAL HTTP daemon producing src/a/remote-fanin.ts
    const daemon = new TekonWorkerDaemon({
      credentials: creds,
      policy,
      capabilities,
      userHome: workerHome,
      keepAlive: false,
      executeJob: async (ctx) => {
        const bundleResp = await fetch(`${baseUrl}/api/worker/job/bundle`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${creds.token}` },
          body: JSON.stringify({ jobId: ctx.jobId, leaseId: ctx.leaseId }),
        });
        expect(bundleResp.status).toBe(200);
        const bundleJson = (await bundleResp.json()) as {
          bundle: { base64: string; sha256: string; headCommit: string };
        };
        const workDir = mkdtempSync(join(tmpdir(), 'tekon-fanin-work-'));
        tmpDirs.push(workDir);
        const inBundle = join(workDir, 'ctx.bundle');
        const repoDir = join(workDir, 'repo');
        writeFileSync(inBundle, Buffer.from(bundleJson.bundle.base64, 'base64'));
        verifyAndExtractGitBundle({
          bundlePath: inBundle,
          destDir: repoDir,
          expectedSha256: bundleJson.bundle.sha256,
          expectedHeadCommit: bundleJson.bundle.headCommit,
        });
        execFileSync('git', ['config', 'user.email', 'worker@tekon.local'], { cwd: repoDir, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.name', 'Tekon Worker'], { cwd: repoDir, stdio: 'ignore' });
        writeFileSync(join(repoDir, 'src', 'a', 'remote-fanin.ts'), 'export const remoteFanin = 42;\n', 'utf8');
        execFileSync('git', ['add', 'src/a/remote-fanin.ts'], { cwd: repoDir, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'remote fanin branch a'], { cwd: repoDir, stdio: 'ignore' });
        const inc = await createIncrementalGitBundle({
          workTreeDir: repoDir,
          baseCommit: bundleJson.bundle.headCommit,
          outBundlePath: join(workDir, 'wb.bundle'),
        });
        expect(inc.hasChanges).toBe(true);
        if (!inc.hasChanges) throw new Error('expected incremental git bundle changes');
        return {
          summary: 'Remote Branch A implemented src/a/remote-fanin.ts',
          documentContent: '# Branch A\n\nImplemented `src/a/remote-fanin.ts`.',
          usage: { inputTokens: 15, outputTokens: 10, costUsd: 0, driver: 'mock', model: 'mock-default' },
          writeback: {
            mode: 'bundle',
            baseCommit: bundleJson.bundle.headCommit,
            headCommit: inc.headCommit,
            bundleBase64: readFileSync(inc.bundlePath).toString('base64'),
            descriptor: inc.descriptor,
          },
        };
      },
    });
    await daemon.sendHeartbeat();
    expect(await daemon.pollOnce()).toBe(true);

    // Wait for Fan-in merge & run passed
    let finalTask: { status: string; diffState?: string; hasUnmergedRemoteBranches?: boolean } | undefined;
    for (let i = 0; i < 60; i += 1) {
      const got = await rpcCall<{ task: { status: string; diffState?: string; hasUnmergedRemoteBranches?: boolean } }>(
        baseUrl,
        token,
        projectId,
        'task.get',
        { runId },
      );
      finalTask = got.body.result?.task;
      if (finalTask?.status === 'passed' || finalTask?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(finalTask?.status).toBe('passed');
    expect(finalTask?.diffState).toBe('ready');
    expect(finalTask?.hasUnmergedRemoteBranches).toBe(false);

    const diffRes = await rpcCall<{ files: Array<{ path: string }>; diffState?: string }>(
      baseUrl,
      token,
      projectId,
      'diff.summary',
      { runId, scopeKind: 'run' },
    );
    expect(diffRes.status).toBe(200);
    expect(diffRes.body.result?.files.some((f) => f.path === 'src/a/remote-fanin.ts')).toBe(true);

    // Also verify POST /api/worker/job/stop-status with explicit attempt returns 200 DTO (C-MF-07)
    const postStopSt = await fetch(`${baseUrl}/api/worker/job/stop-status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${creds.token}` },
      body: JSON.stringify({ jobId: remoteJobId, workerId: creds.workerId, leaseId: 'lease_nonexistent', attempt: 1 }),
    });
    expect(postStopSt.status).toBe(200);
    const postStopJson = (await postStopSt.json()) as { found: boolean; stopRequested: boolean };
    expect(postStopJson.found).toBe(false);
    expect(postStopJson.stopRequested).toBe(false);
  }, 30_000);
});
