import { execFileSync, spawn } from 'node:child_process';
import { createECDH, createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  acquireWorkerJobWipPullLock,
  createExternalHandoffManager,
  createIncrementalGitBundle,
  createOwnerSessionPrincipal,
  createWriteQueue,
  defaultWorkerLocalPolicy,
  enrollWorkerWithHub,
  ensureBudgetTripSessionEvent,
  getWorkerJob,
  isWorkerJobWipPullLockAlive,
  issueScopedToken,
  landVerifiedIncrementalBundle,
  openTekonDatabase,
  readGitRefOid,
  reconcileStaleWipPullLock,
  registerAbandonedLocalWipPullLock,
  registerPushSubscription,
  reserveRunBudgetSlot,
  TekonWorkerDaemon,
  updateWorkerJobWipPullOids,
  verifyIncrementalBundleInIsolation,
  WORKER_PROTOCOL_FEATURES,
} from '@tekon/core';

import { createHubManager } from '../../src/server/hub-manager.js';
import { createWebServer, type RunningWebServer } from '../../src/server/http.js';

const tmpDirs: string[] = [];
const runningServers: RunningWebServer[] = [];

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Tekon Test',
      GIT_AUTHOR_EMAIL: 'test@tekon.local',
      GIT_COMMITTER_NAME: 'Tekon Test',
      GIT_COMMITTER_EMAIL: 'test@tekon.local',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitProject(): { repo: string; headSha: string } {
  const repo = makeTmpDir('tekon-web-wb-');
  git(repo, ['init', '-q', '-b', 'main']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'index.ts'), 'export const value = 1;\n', 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const headSha = git(repo, ['rev-parse', 'HEAD']);
  return { repo, headSha };
}

async function rpcCall<T = unknown>(
  baseUrl: string,
  token: string,
  path: string,
  input?: unknown,
  projectId?: string,
): Promise<{ status: number; body: { result?: T; error?: { code: string; message: string } } }> {
  const res = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      origin: baseUrl,
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify({ path, input, ...(projectId ? { projectId } : {}) }),
  });
  const body = (await res.json()) as { result?: T; error?: { code: string; message: string } };
  return { status: res.status, body };
}

afterEach(async () => {
  while (runningServers.length > 0) {
    await runningServers.pop()!.close().catch(() => {});
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Worker writeback, progress, cancel, WIP pull, crash recovery & Run budget HTTP API', () => {
  it('completes end-to-end multi-commit writeback into diff.summary/diff.file, enforces pin/422/cancel/WIP pull, and enforces task.updateBudget RBAC', async () => {
    const { repo, headSha } = initGitProject();
    const hubHome = makeTmpDir('tekon-api-hub-');
    const workerHome = makeTmpDir('tekon-api-wkr-');

    const server = await createWebServer({
      projectRoot: repo,
      port: 0,
      userHome: hubHome,
    });
    runningServers.push(server);
    await server.listen();

    const ownerToken = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'Test Owner',
    }).plaintextToken;
    const projectId = server.hub.defaultProjectId;

    // 1. Enroll a modern Worker
    const enr = await rpcCall<{ enrollmentCode: string }>(
      server.url,
      ownerToken,
      'worker.createEnrollment',
      { label: 'Writeback Rig', projectIds: ['*'], trustZone: 'local-trusted' },
    );
    expect(enr.status).toBe(200);

    const policy = defaultWorkerLocalPolicy({ allowedExecutors: ['mock'], maxConcurrency: 2 });
    const caps = {
      executors: ['mock'],
      models: {},
      tools: ['git', 'node'],
      capabilities: ['git', 'node'],
      hasGui: false,
      computerUse: false,
      labels: ['linux'],
      executorAuth: { mock: 'authenticated' as const },
      protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
    };
    const creds = await enrollWorkerWithHub({
      hubUrl: server.url,
      code: enr.body.result!.enrollmentCode,
      name: 'Writeback Rig',
      userHome: workerHome,
      policy,
      capabilities: caps,
    });

    // 2. Pin-blocked enqueue without queueTtlMs returns HTTP 409; with queueTtlMs succeeds!
    const pinFail = await rpcCall(server.url, ownerToken, 'worker.enqueueJob', {
      projectId,
      runId: 'run_pin_test',
      nodeId: 'n1',
      targetWorkerId: 'wkr_nonexistent_pin',
      payload: { prompt: 'pin test' },
    });
    expect(pinFail.status).toBe(409);
    expect(pinFail.body.error?.message).toMatch(/WORKER_PIN_BLOCKED/u);

    const pinWithTtl = await rpcCall<{ job: { id: string; status: string } }>(
      server.url,
      ownerToken,
      'worker.enqueueJob',
      {
        projectId,
        runId: 'run_pin_test',
        nodeId: 'n1',
        targetWorkerId: 'wkr_nonexistent_pin',
        queueTtlMs: 5_000,
        payload: { prompt: 'pin ttl test' },
      },
    );
    expect(pinWithTtl.status).toBe(200);
    expect(pinWithTtl.body.result!.job.status).toBe('queued');

    // Cancel that queued job via RPC
    const cancelPin = await rpcCall<{ job: { status: string } }>(
      server.url,
      ownerToken,
      'worker.cancelJob',
      { jobId: pinWithTtl.body.result!.job.id },
    );
    expect(cancelPin.status).toBe(200);
    expect(cancelPin.body.result!.job.status).toBe('cancelled');

    // 3. Create a real workflow task with an external writable node + confirmAfter so we can inspect multi-commit diff.summary/diff.file!
    await rpcCall(server.url, ownerToken, 'role.save', {
      id: 'remote-coder',
      name: 'Remote Coder',
      driver: 'mock',
      model: 'mock-default',
      effort: 'medium',
      systemPrompt: 'Implement changes cleanly.',
    });
    await rpcCall(server.url, ownerToken, 'workflow.save', {
      id: 'tpl-remote-wb',
      name: 'Remote Writeback Flow',
      nodes: [
        {
          id: 'impl',
          name: 'Remote Implement',
          role: 'remote-coder',
          executionTarget: 'external',
          workspace: 'worktree',
          writeScope: ['src/**'],
          confirmAfter: true,
        },
      ],
    });
    const createdTask = await rpcCall<{ runId: string }>(server.url, ownerToken, 'task.create', {
      mode: 'static',
      templateId: 'tpl-remote-wb',
      prompt: 'Add two commits to src/',
    });
    expect(createdTask.status).toBe(200);
    const runId = createdTask.body.result!.runId;

    // Wait for Hub auto-claim bridge to enqueue handoff_claim with writebackRequired === 1
    let wbJobId = '';
    let wbNodeId = '';
    for (let i = 0; i < 30; i += 1) {
      const row = server.hub.hubDb
        .prepare('select id, node_id, writeback_required from hub_worker_jobs where run_id = ?')
        .get(runId) as { id: string; node_id: string; writeback_required: number } | undefined;
      if (row) {
        wbJobId = row.id;
        wbNodeId = row.node_id;
        expect(row.writeback_required).toBe(1);
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(wbJobId).not.toBe('');

    // Build a real 2-commit incremental bundle from baseCommit
    const workTmp = makeTmpDir('tekon-remote-edit-');
    const cloneDir = join(workTmp, 'clone');
    git(workTmp, ['clone', '-q', repo, cloneDir]);
    writeFileSync(join(cloneDir, 'src', 'index.ts'), 'export const value = 2;\n', 'utf8');
    git(cloneDir, ['add', 'src/index.ts']);
    git(cloneDir, ['commit', '-q', '-m', 'commit 1: bump value']);
    writeFileSync(join(cloneDir, 'src', 'feature.ts'), 'export const feature = "remote";\n', 'utf8');
    git(cloneDir, ['add', 'src/feature.ts']);
    git(cloneDir, ['commit', '-q', '-m', 'commit 2: add feature']);
    const tipSha = git(cloneDir, ['rev-parse', 'HEAD']);
    const bundlePath = join(workTmp, 'multi.bundle');
    git(cloneDir, ['bundle', 'create', bundlePath, `${headSha}..HEAD`]);
    const bundleB64 = readFileSync(bundlePath).toString('base64');

    // Run TekonWorkerDaemon returning our real 2-commit bundle + progress output!
    const daemon = new TekonWorkerDaemon({
      credentials: creds,
      policy,
      capabilities: caps,
      executeJob: async (job) => {
        job.onProgressLine?.('stdout', 'compiling remote changes...');
        return {
          summary: 'Implemented 2 commits remotely',
          documentContent: '# Summary\nTwo commits landed.',
          writeback: {
            mode: 'bundle',
            baseCommit: headSha,
            headCommit: tipSha,
            bundleBase64: bundleB64,
          },
        };
      },
    });
    expect(await daemon.pollOnce()).toBe(true);

    const jobAfterWb = server.hub.hubDb
      .prepare('select status, error_message, writeback_commit_state from hub_worker_jobs where id = ?')
      .get(wbJobId) as { status: string; error_message: string | null; writeback_commit_state: string | null };
    expect(jobAfterWb.status, jobAfterWb.error_message ?? '').toBe('completed');

    // Verify Git ref landed in Hub repo!
    const landedOid = await readGitRefOid(repo, `refs/heads/tekon/${runId}/${wbNodeId}`);
    expect(landedOid).toBe(tipSha);

    // Verify Fact 3 went through full submitHandoff + workflow advancement (external_tasks completed AND run at confirm_checkpoint)!
    const verifyProjDb = openTekonDatabase({ filename: join(repo, '.tekon', 'tekon.sqlite') });
    try {
      const extRow = verifyProjDb
        .prepare('select status, pending_writeback_job_id from external_tasks where run_id = ? and node_id = ?')
        .get(runId, wbNodeId) as { status: string; pending_writeback_job_id: string | null } | undefined;
      expect(extRow?.status).toBe('completed');
      expect(extRow?.pending_writeback_job_id).toBeNull();
      const wfAfterWb = verifyProjDb
        .prepare('select status, pause_reason from workflow_instances where id = ?')
        .get(runId) as { status: string; pause_reason: string | null } | undefined;
      expect(wfAfterWb?.status).toBe('paused');
      expect(wfAfterWb?.pause_reason).toBe('confirm_checkpoint');
    } finally {
      verifyProjDb.close();
    }

    // Verify progress events were recorded and readable via `worker.jobProgress` RPC!
    const progRpc = await rpcCall<{ events: Array<{ eventType: string }> }>(
      server.url,
      ownerToken,
      'worker.jobProgress',
      { jobId: wbJobId },
    );
    expect(progRpc.status).toBe(200);
    expect(progRpc.body.result!.events.length).toBeGreaterThanOrEqual(1);

    // Verify real `diff.summary` and `diff.file` APIs show the multi-commit changes cleanly!
    const diffSummary = await rpcCall<{ files: Array<{ path: string }> }>(
      server.url,
      ownerToken,
      'diff.summary',
      { runId, scopeKind: 'node', nodeId: wbNodeId },
    );
    expect(diffSummary.status, JSON.stringify(diffSummary.body)).toBe(200);
    const paths = diffSummary.body.result!.files.map((f) => f.path).sort();
    expect(paths).toEqual(['src/feature.ts', 'src/index.ts']);

    const diffFile = await rpcCall<{ content?: string; hunks?: unknown[] }>(
      server.url,
      ownerToken,
      'diff.file',
      { runId, scopeKind: 'node', nodeId: wbNodeId, filePath: 'src/feature.ts' },
    );
    expect(diffFile.status).toBe(200);

    // 4. Read-only standalone job attempting writeback -> HTTP 422 + redacted rejection audit!
    const roEnq = await rpcCall<{ job: { id: string } }>(
      server.url,
      ownerToken,
      'worker.enqueueJob',
      {
        projectId,
        runId: 'run_ro_wb',
        nodeId: 'n_ro',
        requiresWrite: false,
        targetWorkerId: creds.workerId,
        payload: { prompt: 'read only', driver: 'mock' },
      },
    );
    expect(roEnq.status).toBe(200);
    const roJobId = roEnq.body.result!.job.id;
    const pollRes = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${creds.token}`,
        origin: server.url,
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ workerId: creds.workerId }),
    });
    const pollJson = (await pollRes.json()) as {
      claimed: { jobId: string; envelope: { leaseId: string } };
    };
    expect(pollJson.claimed.jobId).toBe(roJobId);
    const roLeaseId = pollJson.claimed.envelope.leaseId;
    const roStartRes = await fetch(`${server.url}/api/worker/job/start`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${creds.token}`,
        origin: server.url,
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ jobId: roJobId, workerId: creds.workerId, leaseId: roLeaseId }),
    });
    const roStartJson = (await roStartRes.json()) as { executionToken?: string };
    const roCompRes = await fetch(`${server.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${creds.token}`,
        origin: server.url,
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({
        jobId: roJobId,
        workerId: creds.workerId,
        leaseId: roLeaseId,
        executionToken: roStartJson.executionToken,
        status: 'completed',
        result: {
          summary: 'try writeback on ro',
          writeback: { mode: 'no_changes', baseCommit: headSha },
        },
      }),
    });
    expect(roCompRes.status).toBe(422);
    // Verify pre-Fact-1 writeback rejection emitted a redacted Hub audit event!
    const rejAudit = server.hub.hubDb
      .prepare(
        `select type, payload from hub_audit_events where type = 'hub.worker.writeback_rejected' order by rowid desc limit 1`,
      )
      .get() as { type: string; payload: string } | undefined;
    expect(rejAudit?.type).toBe('hub.worker.writeback_rejected');
    expect(rejAudit?.payload).toContain(roJobId);

    // 5a. Read-only job attempting WIP upload MUST be rejected with HTTP 422!
    const roWipRes = await fetch(`${server.url}/api/worker/job/wip`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${creds.token}`,
        origin: server.url,
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({
        jobId: roJobId,
        workerId: creds.workerId,
        leaseId: roLeaseId,
        filename: 'wip.bundle',
        base64: bundleB64,
        baseCommit: headSha,
        headCommit: tipSha,
      }),
    });
    expect(roWipRes.status).toBe(422);

    // Cancel running read-only job -> renew returns 409 with cancelRequested: true!
    await rpcCall(server.url, ownerToken, 'worker.cancelJob', { jobId: roJobId });
    const renewAfterCancel = await fetch(`${server.url}/api/worker/job/renew`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${creds.token}`,
        origin: server.url,
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ jobId: roJobId, workerId: creds.workerId, leaseId: roLeaseId }),
    });
    expect(renewAfterCancel.status).toBe(409);
    const renewJson = (await renewAfterCancel.json()) as { cancelRequested?: boolean };
    expect(renewJson.cancelRequested).toBe(true);

    // 5b. Writable standalone job uploads WIP bundle while running -> `worker.pullWip` lands to isolated `refs/heads/tekon/wip/...`!
    const wEnq = await rpcCall<{ job: { id: string } }>(
      server.url,
      ownerToken,
      'worker.enqueueJob',
      {
        projectId,
        runId: 'run_wip_ok',
        nodeId: 'n_wip',
        requiresWrite: true,
        writebackRequired: false,
        writebackSourceCommit: headSha,
        targetWorkerId: creds.workerId,
        payload: { prompt: 'writable wip job', driver: 'mock' },
      },
    );
    expect(wEnq.status, JSON.stringify(wEnq.body)).toBe(200);
    const wJobId = wEnq.body.result!.job.id;
    const wPollRes = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${creds.token}`,
        origin: server.url,
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ workerId: creds.workerId }),
    });
    const wPollJson = (await wPollRes.json()) as {
      claimed: { jobId: string; envelope: { leaseId: string } };
    };
    expect(wPollJson.claimed.jobId).toBe(wJobId);
    const wLeaseId = wPollJson.claimed.envelope.leaseId;
    await fetch(`${server.url}/api/worker/job/start`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${creds.token}`,
        origin: server.url,
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ jobId: wJobId, workerId: creds.workerId, leaseId: wLeaseId }),
    });
    const wipUpRes = await fetch(`${server.url}/api/worker/job/wip`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${creds.token}`,
        origin: server.url,
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({
        jobId: wJobId,
        workerId: creds.workerId,
        leaseId: wLeaseId,
        filename: 'wip.bundle',
        base64: bundleB64,
        baseCommit: headSha,
        headCommit: tipSha,
      }),
    });
    expect(wipUpRes.status).toBe(200);

    const pullWipRes = await rpcCall<{ branch: string; headCommit: string }>(
      server.url,
      ownerToken,
      'worker.pullWip',
      { jobId: wJobId },
    );
    expect(pullWipRes.status, JSON.stringify(pullWipRes.body)).toBe(200);
    expect(pullWipRes.body.result!.branch).toBe('tekon/wip/run_wip_ok/n_wip');
    expect(await readGitRefOid(repo, 'refs/heads/tekon/wip/run_wip_ok/n_wip')).toBe(tipSha);
    await rpcCall(server.url, ownerToken, 'worker.cancelJob', { jobId: wJobId });

    // Empty budget object rejected with 400!
    const emptyBudget = await rpcCall(server.url, ownerToken, 'task.updateBudget', {
      runId,
      budget: {},
    });
    expect(emptyBudget.status).toBe(400);

    // 6. RBAC on `task.updateBudget`: operate-only token gets 403; approve token gets 200!
    const operateOnly = issueScopedToken(server.hub.hubDb, {
      label: 'Operator Only',
      scopes: ['read', 'operate'],
      projectIds: [projectId],
      issuer: createOwnerSessionPrincipal(server.hub.hubDb, { label: 'Issuer' }).principal,
    });
    const approveTok = issueScopedToken(server.hub.hubDb, {
      label: 'Approver',
      scopes: ['read', 'operate', 'approve'],
      projectIds: [projectId],
      issuer: createOwnerSessionPrincipal(server.hub.hubDb, { label: 'Issuer 2' }).principal,
    });

    const deniedBudget = await rpcCall(server.url, operateOnly.plaintextToken, 'task.updateBudget', {
      runId,
      budget: { maxAttempts: 5 },
      expectedDecisionVersion: 0,
    });
    expect(deniedBudget.status).toBe(403);

    // Omitting expectedDecisionVersion MUST be rejected (400 validation error)!
    const missingVerBudget = await rpcCall(server.url, approveTok.plaintextToken, 'task.updateBudget', {
      runId,
      budget: { maxAttempts: 5 },
    });
    expect(missingVerBudget.status).toBe(400);

    // Fetch current decisionVersion + budgetFactVersion, test stale version (409), then valid explicit versions (200)!
    const curTask = await rpcCall<{ task?: { decisionVersion?: number; budget?: { budgetFactVersion?: number } } }>(
      server.url,
      approveTok.plaintextToken,
      'task.get',
      { runId },
    );
    const curDecVer = curTask.body.result?.task?.decisionVersion ?? 0;
    const curBudgetFactVer = curTask.body.result?.task?.budget?.budgetFactVersion ?? 0;
    const staleBudget = await rpcCall(server.url, approveTok.plaintextToken, 'task.updateBudget', {
      runId,
      budget: { maxAttempts: 5 },
      expectedDecisionVersion: curDecVer + 99,
      expectedBudgetFactVersion: curBudgetFactVer,
    });
    expect(staleBudget.status).toBe(409);

    const allowedBudget = await rpcCall<{ task: { budget?: { limits?: { maxAttempts?: number } } } }>(
      server.url,
      approveTok.plaintextToken,
      'task.updateBudget',
      {
        runId,
        budget: { maxAttempts: 5 },
        expectedDecisionVersion: curDecVer,
        expectedBudgetFactVersion: curBudgetFactVer,
      },
    );
    expect(allowedBudget.status, JSON.stringify(allowedBudget.body)).toBe(200);
    expect(allowedBudget.body.result!.task.budget?.limits?.maxAttempts).toBe(5);
  }, 30_000);

  it('recovers Fact 1 and Fact 2 writeback crashes cleanly and cascades task.cancel to remote Worker jobs', async () => {
    const { repo, headSha } = initGitProject();
    const hubHome = makeTmpDir('tekon-crash-hub-');
    const workerHome = makeTmpDir('tekon-crash-wkr-');

    const server = await createWebServer({
      projectRoot: repo,
      port: 0,
      userHome: hubHome,
    });
    runningServers.push(server);
    await server.listen();

    const ownerToken = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'Crash Owner',
    }).plaintextToken;
    const projectId = server.hub.defaultProjectId;

    // 1. Simulate Fact 2 crash: Git ref ALREADY moved to newOid, Hub stuck at writeback_commit_state='pending' with expired lease!
    const workTmp = makeTmpDir('tekon-crash-edit-');
    const cloneDir = join(workTmp, 'clone');
    git(workTmp, ['clone', '-q', repo, cloneDir]);
    writeFileSync(join(cloneDir, 'src', 'index.ts'), 'export const value = 42;\n', 'utf8');
    git(cloneDir, ['add', 'src/index.ts']);
    git(cloneDir, ['commit', '-q', '-m', 'crash recovery commit']);
    const newOid = git(cloneDir, ['rev-parse', 'HEAD']);
    const bundlePath = join(workTmp, 'crash.bundle');
    git(cloneDir, ['bundle', 'create', bundlePath, `${headSha}..HEAD`]);
    git(repo, ['bundle', 'unbundle', bundlePath]);
    git(repo, ['update-ref', 'refs/heads/tekon/manual/run_crash/n1', newOid]);

    const expiredIso = new Date(Date.now() - 60_000).toISOString();
    const nowIso = new Date().toISOString();
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_jobs (
           id, project_id, run_id, node_id, job_kind, status, payload_json, attempt,
           lease_expires_at, writeback_required, writeback_source_commit,
           writeback_commit_state, writeback_target_ref, writeback_old_oid, writeback_new_oid,
           writeback_artifact_sha256, writeback_handoff_payload_json,
           created_at, updated_at
         ) values (
           'wjob_crash_landed', ?, 'run_crash', 'n1', 'node_exec', 'running', '{"standaloneManual":true}', 1,
           ?, 1, ?, 'pending', 'refs/heads/tekon/manual/run_crash/n1', ?, ?, ?, ?, ?, ?
         )`,
      )
      .run(
        projectId,
        expiredIso,
        headSha,
        '0000000000000000000000000000000000000000',
        newOid,
        'c'.repeat(64),
        JSON.stringify({
          summary: 'Standalone crash recovery landed',
          artifactSizeBytes: 256,
          commitCount: 1,
          changedPaths: ['src/index.ts'],
        }),
        nowIso,
        nowIso,
      );

    // Also simulate Fact 1 crash: Git ref did NOT move -> should roll back to interrupted!
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_jobs (
           id, project_id, run_id, node_id, job_kind, status, payload_json, attempt,
           lease_expires_at, writeback_required, writeback_source_commit,
           writeback_commit_state, writeback_target_ref, writeback_old_oid, writeback_new_oid,
           created_at, updated_at
         ) values (
           'wjob_crash_rollback', ?, 'run_crash', 'n2', 'node_exec', 'running', '{"standaloneManual":true}', 1,
           ?, 1, ?, 'pending', 'refs/heads/tekon/manual/run_crash/n2', ?, ?, ?, ?
         )`,
      )
      .run(
        projectId,
        expiredIso,
        headSha,
        '0000000000000000000000000000000000000000',
        newOid,
        nowIso,
        nowIso,
      );

    const rec = await server.hub.reconcileWritebackCrashStep(10);
    expect(rec.reconciled).toBe(2);

    const jLanded = server.hub.hubDb
      .prepare('select status, writeback_commit_state from hub_worker_jobs where id = ?')
      .get('wjob_crash_landed') as { status: string; writeback_commit_state: string };
    expect(jLanded.status).toBe('completed');
    expect(jLanded.writeback_commit_state).toBe('landed');

    const jRolled = server.hub.hubDb
      .prepare('select status, writeback_commit_state from hub_worker_jobs where id = ?')
      .get('wjob_crash_rollback') as { status: string; writeback_commit_state: string };
    expect(jRolled.status).toBe('interrupted');
    expect(jRolled.writeback_commit_state).toBe('rolled_back');

    // 2. Verify `task.cancel` cascades cancellation to queued Worker jobs for that Run!
    await rpcCall(server.url, ownerToken, 'role.save', {
      id: 'cancel-coder',
      name: 'Cancel Coder',
      driver: 'mock',
      model: 'mock-default',
      effort: 'medium',
      systemPrompt: 'Wait for external human step.',
    });
    await rpcCall(server.url, ownerToken, 'workflow.save', {
      id: 'tpl-cancel-cascade',
      name: 'Cancel Cascade Flow',
      nodes: [
        {
          id: 'wait_human',
          name: 'Human Wait',
          role: 'cancel-coder',
          executionTarget: 'human',
          workspace: 'none',
        },
      ],
    });
    const createdTask = await rpcCall<{ runId: string }>(server.url, ownerToken, 'task.create', {
      mode: 'static',
      templateId: 'tpl-cancel-cascade',
      prompt: 'Cancel cascade check',
    });
    expect(createdTask.status, JSON.stringify(createdTask.body)).toBe(200);
    const runToCancel = createdTask.body.result!.runId;

    // Enqueue a Worker job tied to that Run's real node
    const cancelCheckDb = openTekonDatabase({ filename: join(repo, '.tekon', 'tekon.sqlite') });
    let realCancelNodeId = '';
    try {
      const nodeRow = cancelCheckDb
        .prepare('select id from nodes where run_id = ? limit 1')
        .get(runToCancel) as { id: string } | undefined;
      realCancelNodeId = nodeRow?.id ?? '';
    } finally {
      cancelCheckDb.close();
    }
    expect(realCancelNodeId).not.toBe('');
    const enq = await rpcCall<{ job: { id: string } }>(server.url, ownerToken, 'worker.enqueueJob', {
      projectId,
      runId: runToCancel,
      nodeId: realCancelNodeId,
      payload: { prompt: 'to be cancelled with run' },
    });
    expect(enq.status, JSON.stringify(enq.body)).toBe(200);
    const cascadeJobId = enq.body.result!.job.id;

    // Cancel the Run -> Worker job transitions to cancelled!
    await rpcCall(server.url, ownerToken, 'task.cancel', { runId: runToCancel });
    const cancelledJob = server.hub.hubDb
      .prepare('select status from hub_worker_jobs where id = ?')
      .get(cascadeJobId) as { status: string };
    expect(cancelledJob.status).toBe('cancelled');

    // 3. Real `handoff_claim` Fact 3 crash recovery: Git ref already moved to newOid, Hub stuck at pending ->
    //    reconcileWritebackCrashStep runs full handoff.submit, completes external_tasks, advances workflow to confirm_checkpoint!
    const enrHo = await rpcCall<{ enrollmentCode: string }>(
      server.url,
      ownerToken,
      'worker.createEnrollment',
      { label: 'Crash Recovery Rig', projectIds: ['*'], trustZone: 'local-trusted' },
    );
    expect(enrHo.status).toBe(200);
    await enrollWorkerWithHub({
      hubUrl: server.url,
      code: enrHo.body.result!.enrollmentCode,
      name: 'Crash Recovery Rig',
      userHome: workerHome,
      policy: defaultWorkerLocalPolicy({ allowedExecutors: ['mock'], maxConcurrency: 2 }),
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: ['git', 'node'],
        capabilities: ['git', 'node'],
        hasGui: false,
        computerUse: false,
        labels: ['linux'],
        executorAuth: { mock: 'authenticated' as const },
        protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
      },
    });
    await rpcCall(server.url, ownerToken, 'role.save', {
      id: 'crash-ho-coder',
      name: 'Crash HO Coder',
      driver: 'mock',
      model: 'mock-default',
      effort: 'medium',
      systemPrompt: 'Crash handoff recovery test.',
    });
    await rpcCall(server.url, ownerToken, 'workflow.save', {
      id: 'tpl-crash-ho',
      name: 'Crash Handoff Flow',
      nodes: [
        {
          id: 'impl_ho',
          name: 'Remote Crash HO',
          role: 'crash-ho-coder',
          executionTarget: 'external',
          workspace: 'worktree',
          writeScope: ['src/**'],
          confirmAfter: true,
        },
      ],
    });
    const hoTask = await rpcCall<{ runId: string }>(server.url, ownerToken, 'task.create', {
      mode: 'static',
      templateId: 'tpl-crash-ho',
      prompt: 'Crash Fact 3 recovery',
    });
    expect(hoTask.status).toBe(200);
    const hoRunId = hoTask.body.result!.runId;
    let hoJobId = '';
    let hoNodeId = '';
    for (let i = 0; i < 30; i += 1) {
      const r = server.hub.hubDb
        .prepare('select id, node_id from hub_worker_jobs where run_id = ?')
        .get(hoRunId) as { id: string; node_id: string } | undefined;
      if (r) {
        hoJobId = r.id;
        hoNodeId = r.node_id;
        break;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    expect(hoJobId).not.toBe('');

    const targetRef = `refs/heads/tekon/${hoRunId}/${hoNodeId}`;
    git(repo, ['update-ref', targetRef, newOid]);
    const hoProjDb = openTekonDatabase({ filename: join(repo, '.tekon', 'tekon.sqlite') });
    try {
      hoProjDb
        .prepare('update nodes set pending_writeback_job_id = ? where run_id = ? and id = ?')
        .run(hoJobId, hoRunId, hoNodeId);
      hoProjDb
        .prepare('update external_tasks set pending_writeback_job_id = ? where run_id = ? and node_id = ?')
        .run(hoJobId, hoRunId, hoNodeId);
    } finally {
      hoProjDb.close();
    }
    server.hub.hubDb
      .prepare(
        `update hub_worker_jobs
         set status = 'running',
             lease_expires_at = ?,
             writeback_commit_state = 'pending',
             writeback_target_ref = ?,
             writeback_old_oid = ?,
             writeback_new_oid = ?,
             writeback_artifact_sha256 = ?,
             writeback_handoff_payload_json = ?,
             handoff_commit_key = ?,
             handoff_commit_state = 'pending'
         where id = ?`,
      )
      .run(
        expiredIso,
        targetRef,
        '0000000000000000000000000000000000000000',
        newOid,
        'e'.repeat(64),
        JSON.stringify({
          summary: 'Recovered remote writeback summary',
          documentContent: '# Recovered\nCrash recovery succeeded.',
          handoffCommitKey: `wjob:${hoJobId}:attempt:1`,
          artifactSizeBytes: 512,
          commitCount: 1,
          changedPaths: ['src/index.ts'],
          evidenceArtifactIds: [],
        }),
        `wjob:${hoJobId}:attempt:1`,
        hoJobId,
      );

    // Either the explicit call OR the background reconciler timer may have won the lock under load;
    // the authoritative invariant is that Fact 3 + Fact 4 converged cleanly with canonical result fields!
    await server.hub.reconcileWritebackCrashStep(10);
    const hoJobAfter = server.hub.hubDb
      .prepare('select status, writeback_commit_state, result_json from hub_worker_jobs where id = ?')
      .get(hoJobId) as { status: string; writeback_commit_state: string; result_json: string | null };
    expect(hoJobAfter.status).toBe('completed');
    expect(hoJobAfter.writeback_commit_state).toBe('landed');
    const parsedRecRes = JSON.parse(hoJobAfter.result_json ?? '{}') as {
      writeback?: { changedPaths?: string[]; descriptor?: { sizeBytes?: number } };
    };
    expect(parsedRecRes.writeback?.changedPaths).toEqual(['src/index.ts']);
    expect(parsedRecRes.writeback?.descriptor?.sizeBytes).toBe(512);
    const hoVerifyDb = openTekonDatabase({ filename: join(repo, '.tekon', 'tekon.sqlite') });
    try {
      const hoExtAfter = hoVerifyDb
        .prepare('select status, pending_writeback_job_id from external_tasks where run_id = ? and node_id = ?')
        .get(hoRunId, hoNodeId) as { status: string; pending_writeback_job_id: string | null };
      expect(hoExtAfter.status).toBe('completed');
      expect(hoExtAfter.pending_writeback_job_id).toBeNull();
      const hoWfAfter = hoVerifyDb
        .prepare('select status, pause_reason from workflow_instances where id = ?')
        .get(hoRunId) as { status: string; pause_reason: string | null };
      expect(hoWfAfter.status).toBe('paused');
      expect(hoWfAfter.pause_reason).toBe('confirm_checkpoint');
    } finally {
      hoVerifyDb.close();
    }
  }, 30_000);

  it('persists remote budget_exceeded notifications with monotonic seq > 0 for SSE delivery and replay', async () => {
    const { repo } = initGitProject();
    const hubHome = makeTmpDir('tekon-sse-budget-hub-');
    const server = await createWebServer({
      projectRoot: repo,
      port: 0,
      userHome: hubHome,
    });
    runningServers.push(server);
    await server.listen();

    const ownerToken = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'SSE Budget Owner',
    }).plaintextToken;
    const projectId = server.hub.defaultProjectId;

    // Create a static template & real task so a session & run exist with budget maxAttempts=1
    await rpcCall(server.url, ownerToken, 'role.save', {
      id: 'sse-coder',
      name: 'SSE Coder',
      driver: 'mock',
      model: 'mock-default',
      effort: 'medium',
      systemPrompt: 'Wait for external human step.',
    });
    await rpcCall(server.url, ownerToken, 'workflow.save', {
      id: 'tpl-sse-budget',
      name: 'SSE Budget Flow',
      nodes: [
        {
          id: 'wait_sse',
          name: 'Human Wait',
          role: 'sse-coder',
          executionTarget: 'human',
          workspace: 'none',
        },
      ],
    });
    const created = await rpcCall<{ runId: string; sessionId?: string }>(
      server.url,
      ownerToken,
      'task.create',
      {
        mode: 'static',
        templateId: 'tpl-sse-budget',
        prompt: 'SSE remote budget trip test',
        budget: { maxAttempts: 1 },
      },
    );
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const runId = created.body.result!.runId;

    // Ensure session exists and inspect latest seq before remote budget trip
    const projApi = await server.hub.getProjectApi(projectId);
    const sessRow = projApi.db
      .prepare('select id from sessions where run_id = ? order by created_at desc limit 1')
      .get(runId) as { id: string } | undefined;
    expect(sessRow).toBeDefined();

    // Enroll a worker & force poll admission budget trip on a 2nd attempt
    const workerHome = makeTmpDir('tekon-sse-wkr-');
    const enroll = await rpcCall<{ enrollmentCode: string }>(
      server.url,
      ownerToken,
      'worker.createEnrollment',
      { label: 'sse-wkr', projectIds: [projectId], trustZone: 'local-trusted' },
    );
    expect(enroll.status, JSON.stringify(enroll.body)).toBe(200);
    const creds = await enrollWorkerWithHub({
      hubUrl: server.url,
      code: enroll.body.result!.enrollmentCode,
      name: 'sse-wkr',
      userHome: workerHome,
      policy: defaultWorkerLocalPolicy({ allowedExecutors: ['codex'], maxConcurrency: 2 }),
      capabilities: {
        executors: ['codex'],
        models: {},
        tools: ['git', 'node'],
        capabilities: ['git', 'node'],
        hasGui: false,
        computerUse: false,
        labels: ['linux'],
        executorAuth: { codex: 'authenticated' as const },
        protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
      },
    });
    // Wait for background `wait_sse` human-handoff step to settle into `paused / awaiting_external`
    // before resetting the run to `running` for the remote budget-trip test (avoids racing createOffer).
    const settleDeadline = Date.now() + 10_000;
    let settledExternal = false;
    while (Date.now() < settleDeadline) {
      const wfSettle = projApi.db
        .prepare('select status, pause_reason from workflow_instances where id = ?')
        .get(runId) as { status: string; pause_reason: string | null } | undefined;
      if (wfSettle?.status === 'paused' && wfSettle.pause_reason === 'awaiting_external') {
        settledExternal = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(settledExternal, 'wait_sse human-handoff step did not settle into paused/awaiting_external within 10s').toBe(true);
    // Reset run to running & seed a running node with budget already at 1/1 attempts
    projApi.db
      .prepare(
        `update workflow_instances
         set status = 'running', pause_reason = null, budget_stop_active = 0, queue_freeze_since_at = null
         where id = ?`,
      )
      .run(runId);
    const phRow = projApi.db
      .prepare('select id from phases where run_id = ? limit 1')
      .get(runId) as { id: string };
    projApi.db
      .prepare(
        `insert or replace into nodes (
           id, run_id, phase_id, role, status, workspace, attempt_generation,
           node_order, gates, inputs, outputs, dependencies, created_at, updated_at
         ) values ('n_sse', ?, ?, 'coder', 'running', 'worktree', 1, 1, '[]', '[]', '[]', '[]', ?, ?)`,
      )
      .run(runId, phRow.id, new Date().toISOString(), new Date().toISOString());
    projApi.db
      .prepare(`update workflow_instances set budget_json = '{"maxAttempts":1}' where id = ?`)
      .run(runId);
    // Exhaust the 1 attempt via a reserved slot
    const r0 = reserveRunBudgetSlot(projApi.db, {
      runId,
      kind: 'worker_job',
      workerJobId: 'wjob_seed_sse',
      workerAttempt: 1,
      invocationId: 'inv1',
      attemptUnits: 1,
      fanoutSlots: 1,
      driver: 'codex',
      model: 'gpt-5',
    });
    expect(r0.allowed).toBe(true);
    // Enqueue a remote job & poll -> hits maxAttempts=1 -> MUST persist session_events row with seq > 0!
    const enq = await rpcCall<{ job: { id: string } }>(server.url, ownerToken, 'worker.enqueueJob', {
      projectId,
      runId,
      nodeId: 'n_sse',
      jobKind: 'node_exec',
      driver: 'codex',
      targetWorkerId: creds.workerId,
      crossBoundaryApproved: true,
      payload: { prompt: 'trip budget over SSE' },
    });
    expect(enq.status, JSON.stringify(enq.body)).toBe(200);

    // Subscribe to live SSE BEFORE triggering the remote budget trip to prove real-time delivery!
    const liveAbort = new AbortController();
    const liveResp = await fetch(`${server.url}/api/sessions/${sessRow!.id}/events`, {
      headers: { authorization: `Bearer ${ownerToken}` },
      signal: liveAbort.signal,
    });
    expect(liveResp.status).toBe(200);
    const liveReader = liveResp.body!.getReader();
    const liveDecoder = new TextDecoder();
    let liveText = '';
    const livePump = (async () => {
      const dl = Date.now() + 3_000;
      while (Date.now() < dl && !liveText.includes('budget_exceeded')) {
        const chunk = await Promise.race([
          liveReader.read(),
          new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), 500)),
        ]);
        if (chunk.value) liveText += liveDecoder.decode(chunk.value, { stream: true });
        if (chunk.done) break;
      }
    })();

    const pollResp = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${creds.token}`,
      },
      body: JSON.stringify({}),
    });
    expect(pollResp.status).toBe(409);
    await livePump;
    liveAbort.abort();
    expect(liveText).toContain('budget_exceeded');

    // Verify persistent session_events row was written with seq > 0 and pauseReason: 'budget_exceeded'!
    const evsRes = await projApi.session.events({ sessionId: sessRow!.id, sinceSeq: 0, limit: 200 });
    const budgetEv = evsRes.events.find(
      (e) =>
        e.type === 'workflow/status' &&
        (e.payload as Record<string, unknown>)?.pauseReason === 'budget_exceeded',
    );
    expect(budgetEv).toBeDefined();
    expect(budgetEv!.seq).toBeGreaterThan(0);

    // Verify REAL live HTTP SSE reconnect replay (`GET /api/sessions/:id/events` with Last-Event-ID: 0)
    // streams the `budget_exceeded` event with `id: <seq>` and does NOT drop it!
    const sseAbort = new AbortController();
    const sseResp = await fetch(`${server.url}/api/sessions/${sessRow!.id}/events`, {
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'last-event-id': '0',
      },
      signal: sseAbort.signal,
    });
    expect(sseResp.status).toBe(200);
    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = '';
    const sseDeadline = Date.now() + 3_000;
    while (Date.now() < sseDeadline && !sseText.includes('budget_exceeded')) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), 500)),
      ]);
      if (chunk.value) sseText += decoder.decode(chunk.value, { stream: true });
      if (chunk.done) break;
    }
    sseAbort.abort();
    expect(sseText).toContain(`id: ${budgetEv!.seq}`);
    expect(sseText).toContain('budget_exceeded');

    // Verify rejecting a REAL offered external handoff while paused on `budget_exceeded` is BLOCKED
    // atomically (Run stays paused on `budget_exceeded` AND external_tasks stays `offered`!)
    const nowIso = new Date().toISOString();
    projApi.db
      .prepare(
        `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, started_at)
         values ('att_sse_ho', ?, 'n_sse', 'node_execution', 'dev', 1, 'running', ?)`,
      )
      .run(runId, nowIso);
    const safeHandoffDir = '.tekon/handoff-sse';
    mkdirSync(join(projApi.projectRoot, safeHandoffDir), { recursive: true });
    projApi.db
      .prepare(
        `insert into external_tasks (
           id, run_id, node_id, attempt_id, request_id, status, bundle_dir, input_digest,
           handoff_token_sha256, expires_at, created_at, updated_at
         ) values ('ext_sse_ho', ?, 'n_sse', 'att_sse_ho', 'req_sse_ho', 'offered', ?, 'digest', 'hash', ?, ?, ?)`,
      )
      .run(runId, safeHandoffDir, new Date(Date.now() + 3600_000).toISOString(), nowIso, nowIso);
    const rejRes = await rpcCall(server.url, ownerToken, 'handoff.reject', {
      runId,
      reason: 'should not overwrite budget pause',
    });
    expect(rejRes.status).toBeGreaterThanOrEqual(400);
    const wfAfterRej = projApi.db
      .prepare('select status, pause_reason from workflow_instances where id = ?')
      .get(runId) as { status: string; pause_reason: string | null };
    expect(wfAfterRej.status).toBe('paused');
    expect(wfAfterRej.pause_reason).toBe('budget_exceeded');
    const extAfterRej = projApi.db
      .prepare('select status from external_tasks where id = ?')
      .get('ext_sse_ho') as { status: string };
    expect(extAfterRej.status).toBe('offered');

    // Verify reconnect with non-zero cursor (`Last-Event-ID: budgetEv.seq`) does NOT duplicate the event!
    const sseAbort2 = new AbortController();
    const sseResp2 = await fetch(`${server.url}/api/sessions/${sessRow!.id}/events`, {
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'last-event-id': String(budgetEv!.seq),
      },
      signal: sseAbort2.signal,
    });
    expect(sseResp2.status).toBe(200);
    const reader2 = sseResp2.body!.getReader();
    let sseText2 = '';
    const d2 = Date.now() + 350;
    while (Date.now() < d2) {
      const chunk = await Promise.race([
        reader2.read(),
        new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), 120)),
      ]);
      if (chunk.value) sseText2 += decoder.decode(chunk.value, { stream: true });
      if (chunk.done) break;
    }
    sseAbort2.abort();
    expect(sseText2).not.toContain(`id: ${budgetEv!.seq}`);

    // Verify stale decisionVersion rejection on `task.updateBudget` AND `task.resume`!
    const staleUpd = await rpcCall(server.url, ownerToken, 'task.updateBudget', {
      runId,
      budget: { maxTokens: 500 },
      expectedDecisionVersion: 0,
    });
    expect(staleUpd.status).toBeGreaterThanOrEqual(400);
    const staleRes = await rpcCall(server.url, ownerToken, 'task.resume', {
      runId,
      expectedDecisionVersion: 0,
    });
    expect(staleRes.status).toBeGreaterThanOrEqual(400);

    // Clear budget with current decisionVersion + budgetFactVersion so subsequent jobs on this run are admitted cleanly!
    const curWf = projApi.db
      .prepare('select decision_version, coalesce(budget_fact_version, 0) as budget_fact_version from workflow_instances where id = ?')
      .get(runId) as { decision_version: number; budget_fact_version: number };
    const clearBud = await rpcCall(server.url, ownerToken, 'task.updateBudget', {
      runId,
      budget: null,
      expectedDecisionVersion: curWf.decision_version,
      expectedBudgetFactVersion: curWf.budget_fact_version,
    });
    expect(clearBud.status, JSON.stringify(clearBud.body)).toBe(200);
    projApi.db
      .prepare(
        `update workflow_instances
         set status = 'running', pause_reason = null, budget_stop_active = 0, queue_freeze_since_at = null
         where id = ?`,
      )
      .run(runId);

    // Verify explicit empty `documentContent: ''` inlineDescriptor matches HTTP & DB zero-byte hash!
    const emptyDocJobRes = await rpcCall(server.url, ownerToken, 'worker.enqueueJob', {
      projectId,
      runId,
      nodeId: 'n_sse',
      jobKind: 'node_exec',
      driver: 'codex',
      targetWorkerId: creds.workerId,
      crossBoundaryApproved: true,
      payload: { prompt: 'empty doc inlineDescriptor' },
    });
    expect(emptyDocJobRes.status).toBe(200);
    const pollEmpty = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${creds.token}` },
      body: JSON.stringify({}),
    });
    const claimedEmpty = (await pollEmpty.json()) as {
      claimed?: { envelope: { jobId: string; leaseId: string } };
    };
    expect(claimedEmpty.claimed).toBeTruthy();
    const startEmpty = await fetch(`${server.url}/api/worker/job/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${creds.token}` },
      body: JSON.stringify({
        jobId: claimedEmpty.claimed!.envelope.jobId,
        workerId: creds.workerId,
        leaseId: claimedEmpty.claimed!.envelope.leaseId,
      }),
    });
    expect(startEmpty.status).toBe(200);
    const startEmptyJson = (await startEmpty.json()) as { executionToken?: string };
    const emptySha = createHash('sha256').update(Buffer.from('', 'utf8')).digest('hex');
    const compEmpty = await fetch(`${server.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${creds.token}` },
      body: JSON.stringify({
        jobId: claimedEmpty.claimed!.envelope.jobId,
        workerId: creds.workerId,
        leaseId: claimedEmpty.claimed!.envelope.leaseId,
        executionToken: startEmptyJson.executionToken,
        status: 'completed',
        result: {
          summary: 'non-empty summary',
          documentContent: '',
          inlineDescriptor: {
            kind: 'inline',
            sha256: emptySha,
            sizeBytes: 0,
            location: { type: 'inline' },
          },
        },
      }),
    });
    expect(compEmpty.status).toBe(200);

    // Verify TekonWorkerDaemon emits real streaming progress on 60 newline-free `onOutputActivity()` chunks
    // AND preserves real observed `usage` when post-exec artifact upload fails!
    const streamJobRes = await rpcCall<{ job: { id: string } }>(server.url, ownerToken, 'worker.enqueueJob', {
      projectId,
      runId,
      nodeId: 'n_sse',
      jobKind: 'node_exec',
      driver: 'codex',
      targetWorkerId: creds.workerId,
      crossBoundaryApproved: true,
      noProgressTimeoutMs: 1_500,
      payload: { prompt: 'streaming activity + post-exec usage', driver: 'codex' },
    });
    expect(streamJobRes.status).toBe(200);
    const streamJobId = streamJobRes.body.result!.job.id;

    let observedPostExecUsage: Record<string, unknown> | undefined;
    const daemonLogs: string[] = [];
    const daemon = new TekonWorkerDaemon({
      credentials: creds,
      policy: defaultWorkerLocalPolicy({ allowedExecutors: ['codex'], maxConcurrency: 1 }),
      userHome: workerHome,
      heartbeatIntervalMs: 60_000,
      pollIntervalMs: 60_000,
      onLog: (line) => daemonLogs.push(line),
      fetchFn: async (url, init) => {
        const u = String(url);
        if (u.endsWith('/api/worker/job/artifact')) {
          // Simulate post-exec artifact upload failure after executor already returned real usage!
          return new Response(
            JSON.stringify({ error: { message: 'SIMULATED_UPLOAD_FAILURE' } }),
            { status: 500, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.endsWith('/api/worker/job/complete') && typeof init?.body === 'string') {
          const parsed = JSON.parse(init.body) as { status?: string; result?: { usage?: Record<string, unknown> } };
          if (parsed.status === 'failed') {
            observedPostExecUsage = parsed.result?.usage;
          }
        }
        return fetch(url, init);
      },
      executeJob: async (inp) => {
        for (let i = 0; i < 60; i += 1) {
          inp.onOutputActivity?.();
        }
        await new Promise((r) => setTimeout(r, 700));
        return {
          summary: 'done with usage',
          documentContent: 'body',
          usage: { inputTokens: 120, outputTokens: 45, driver: 'mock', model: 'mock-default' },
          evidenceFiles: [
            { title: 'ev.txt', filename: 'ev.txt', mimeType: 'text/plain', base64: Buffer.from('hi').toString('base64') },
          ],
        };
      },
    });
    const polled = await daemon.pollOnce({ awaitCompletion: true });
    expect(polled).toBe(true);
    // Verify streaming activity progress event was persisted on Hub BEFORE job completion!
    const progRes = await rpcCall<{ events?: Array<{ eventType: string; payload: Record<string, unknown> }> }>(
      server.url,
      ownerToken,
      'worker.jobProgress',
      { jobId: streamJobId },
    );
    expect(progRes.status).toBe(200);
    const progEvents = progRes.body.result?.events ?? [];
    expect(
      progEvents.some(
        (e) => e.eventType === 'output/progress' && Number(e.payload.activityChunks ?? 0) >= 60,
      ),
      `events=${JSON.stringify(progEvents)} logs=${JSON.stringify(daemonLogs)}`,
    ).toBe(true);
    // Verify post-exec upload failure preserved real `usage` in failure report!
    expect(observedPostExecUsage).toMatchObject({ inputTokens: 120, outputTokens: 45 });
  }, 30_000);

  it('delivers Hub budget outbox notifications exactly once (no double-claim), deduplicates concurrent retry failures, and converges deterministic Fact 3 generation conflicts on first recovery pass', async () => {
    const { repo: repoDir } = initGitProject();
    const userHome = makeTmpDir('tekon-r9-web-home-');

    let lifecycleCalls = 0;
    let failFirstLifecycle = false;
    const server = await createWebServer({
      projectRoot: repoDir,
      userHome,
      host: '127.0.0.1',
      port: 0,
      onBudgetNotificationDelivered: async () => {
        lifecycleCalls += 1;
        if (failFirstLifecycle) {
          failFirstLifecycle = false;
          throw new Error('INJECTED_NOTIFY_FAILURE');
        }
      },
    });
    runningServers.push(server);
    await server.listen();
    const ownerToken = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'R9 Outbox Owner',
    }).plaintextToken;
    const projectId = server.hub.defaultProjectId;
    const projApi = await server.hub.getProjectApi(projectId);

    await rpcCall(server.url, ownerToken, 'role.save', {
      id: 'r9-coder',
      name: 'R9 Coder',
      driver: 'mock',
      model: 'mock-default',
      effort: 'medium',
      systemPrompt: 'Wait for external human step.',
    });
    await rpcCall(server.url, ownerToken, 'workflow.save', {
      id: 'tpl-r9-outbox',
      name: 'R9 Outbox Flow',
      nodes: [
        {
          id: 'wait_r9',
          name: 'Human Wait',
          role: 'r9-coder',
          executionTarget: 'human',
          workspace: 'none',
        },
      ],
    });
    const createRes = await rpcCall<{ runId: string }>(server.url, ownerToken, 'task.create', {
      mode: 'static',
      templateId: 'tpl-r9-outbox',
      prompt: 'R9 Hub Outbox & Fact 3 Conflict Test',
      budget: { maxTokens: 50 },
    });
    expect(createRes.status, JSON.stringify(createRes.body)).toBe(200);
    const runId = createRes.body.result!.runId;
    const sessRow = projApi.db
      .prepare('select id from sessions where run_id = ? limit 1')
      .get(runId) as { id: string } | undefined;
    expect(sessRow).toBeDefined();

    // Wait for initial task creation notifications to settle
    await new Promise((r) => setTimeout(r, 150));
    lifecycleCalls = 0;

    // 1. R4-21 (21-A): Remote settlement triggering budget trip via real Hub outbox MUST deliver
    //    real notification ONCE (NOT 0 from double-claim!), populate session_event_seq, and clear notification_pending!
    projApi.db.prepare(`update workflow_instances set status = 'running', pause_reason = null where id = ?`).run(runId);
    const rTrip = reserveRunBudgetSlot(projApi.db, {
      runId,
      reservationId: 'wres:wjob_outbox_trip:a1:inv1',
      kind: 'worker_job',
      workerJobId: 'wjob_outbox_trip',
      workerAttempt: 1,
      invocationId: 'inv1',
      attemptUnits: 1,
      fanoutSlots: 1,
      maxCallTokens: 40,
      driver: 'mock',
      model: 'mock-default',
    });
    expect(rTrip.allowed).toBe(true);
    const nowIso = new Date().toISOString();
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_budget_outbox (
           idempotency_key, project_id, run_id, job_id, attempt, invocation_id, reservation_id,
           source, attempt_units, reassignment_units, usage_json, unknown_reason, created_at, updated_at
         ) values ('worker_job:wjob_outbox_trip:1:inv1', ?, ?, 'wjob_outbox_trip', 1, 'inv1', 'wres:wjob_outbox_trip:a1:inv1',
           'worker_job', 1, 0, ?, null, ?, ?)`,
      )
      .run(
        projectId,
        runId,
        JSON.stringify({ inputTokens: 40, outputTokens: 20, driver: 'mock', model: 'mock-default' }),
        nowIso,
        nowIso,
      );

    const fl1 = await server.hub.flushPendingBudgetOutboxStep(10);
    expect(fl1.settled).toBe(1);
    expect(fl1.failed).toBe(0);
    expect(lifecycleCalls).toBe(1);
    const notifRow = projApi.db
      .prepare('select delivered_at, session_event_seq from run_budget_notifications where run_id = ?')
      .get(runId) as { delivered_at: string | null; session_event_seq: number | null } | undefined;
    expect(notifRow?.delivered_at).toBeTruthy();
    expect(notifRow?.session_event_seq).toBeGreaterThan(0);
    const outboxAfter1 = server.hub.hubDb
      .prepare(`select notification_pending from hub_worker_budget_outbox where idempotency_key = 'worker_job:wjob_outbox_trip:1:inv1'`)
      .get() as { notification_pending: number };
    expect(outboxAfter1.notification_pending).toBe(0);

    // 2. R4-21 (21-B): First delivery failure followed by TWO concurrent flushes MUST deliver at most once on retry!
    const createRes2 = await rpcCall<{ runId: string }>(server.url, ownerToken, 'task.create', {
      mode: 'static',
      templateId: 'tpl-r9-outbox',
      prompt: 'R9 Concurrent Retry Test',
      budget: { maxTokens: 50 },
    });
    const runId2 = createRes2.body.result!.runId;
    await new Promise((r) => setTimeout(r, 150));
    lifecycleCalls = 0;
    failFirstLifecycle = true;
    projApi.db.prepare(`update workflow_instances set status = 'running', pause_reason = null where id = ?`).run(runId2);
    reserveRunBudgetSlot(projApi.db, {
      runId: runId2,
      reservationId: 'wres:wjob_outbox_retry:a1:inv1',
      kind: 'worker_job',
      workerJobId: 'wjob_outbox_retry',
      workerAttempt: 1,
      invocationId: 'inv1',
      attemptUnits: 1,
      fanoutSlots: 1,
      maxCallTokens: 40,
      driver: 'mock',
      model: 'mock-default',
    });
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_budget_outbox (
           idempotency_key, project_id, run_id, job_id, attempt, invocation_id, reservation_id,
           source, attempt_units, reassignment_units, usage_json, unknown_reason, created_at, updated_at
         ) values ('worker_job:wjob_outbox_retry:1:inv1', ?, ?, 'wjob_outbox_retry', 1, 'inv1', 'wres:wjob_outbox_retry:a1:inv1',
           'worker_job', 1, 0, ?, null, ?, ?)`,
      )
      .run(
        projectId,
        runId2,
        JSON.stringify({ inputTokens: 40, outputTokens: 20, driver: 'mock', model: 'mock-default' }),
        nowIso,
        nowIso,
      );
    const flFail = await server.hub.flushPendingBudgetOutboxStep(10);
    expect(flFail.failed).toBe(1);
    expect(lifecycleCalls).toBe(1);
    const [flConcA, flConcB] = await Promise.all([
      server.hub.flushPendingBudgetOutboxStep(10),
      server.hub.flushPendingBudgetOutboxStep(10),
    ]);
    expect(flConcA.failed + flConcB.failed).toBe(0);
    // Total calls = 1 failed + 1 succeeded = 2 (NEVER 3!)
    expect(lifecycleCalls).toBe(2);

    // 3. R4-06: Deterministic Fact 3 generation conflict converges on FIRST reconcile pass!
    const baseSha = git(repoDir, ['rev-parse', 'HEAD']);
    const phRow = projApi.db.prepare('select id from phases where run_id = ? limit 1').get(runId) as { id: string };
    projApi.db
      .prepare(
        `insert or replace into nodes (
           id, run_id, phase_id, role, status, workspace, attempt_generation,
           node_order, gates, inputs, outputs, dependencies, pending_writeback_job_id, created_at, updated_at
         ) values ('n_gen_conflict', ?, ?, 'coder', 'running', 'worktree', 2, 1, '[]', '[]', '[]', '[]', 'wjob_gen_stale', ?, ?)`,
      )
      .run(runId, phRow.id, nowIso, nowIso);
    const targetRef = `refs/heads/tekon/${runId}/n_gen_conflict`;
    git(repoDir, ['update-ref', targetRef, baseSha]);
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_jobs (
           id, project_id, run_id, node_id, job_kind, status, driver, requires_write,
           writeback_required, writeback_source_commit, writeback_attempt_generation,
           writeback_commit_state, writeback_target_ref, writeback_old_oid, writeback_new_oid,
           attempt, lease_expires_at, payload_json, created_at, updated_at
         ) values (
           'wjob_gen_stale', ?, ?, 'n_gen_conflict', 'node_exec', 'running', 'mock', 1,
           1, ?, 1, 'pending', ?, ?, ?, 1, ?, '{}', ?, ?
         )`,
      )
      .run(
        projectId,
        runId,
        baseSha,
        targetRef,
        '0'.repeat(40),
        baseSha,
        new Date(Date.now() - 60_000).toISOString(),
        nowIso,
        nowIso,
      );
    await server.hub.reconcileWritebackCrashStep(10);
    // Subsequent pass MUST reconcile 0 (proving deterministic convergence on first pass even if 5s sweeper raced!)
    expect((await server.hub.reconcileWritebackCrashStep(10)).reconciled).toBe(0);
    const staleJobAfter = server.hub.hubDb
      .prepare(`select status, attention_reason, writeback_commit_state from hub_worker_jobs where id = 'wjob_gen_stale'`)
      .get() as { status: string; attention_reason: string | null; writeback_commit_state: string | null };
    expect(staleJobAfter).toEqual({
      status: 'needs_worker_attention',
      attention_reason: 'writeback_conflict',
      writeback_commit_state: 'post_commit_conflict',
    });
    const nodeLockAfter = projApi.db
      .prepare(`select attempt_generation, pending_writeback_job_id from nodes where id = 'n_gen_conflict' and run_id = ?`)
      .get(runId) as { attempt_generation: number; pending_writeback_job_id: string | null };
    expect(nodeLockAfter).toEqual({ attempt_generation: 2, pending_writeback_job_id: null });

    // 4. R4-06: (a) REAL `job_kind='handoff_claim'` with real `external_tasks` row (node lock held by job,
    //    handoff lock missing!) AND (b) `remote_base_sha` mismatch both converge on FIRST pass, clear
    //    `handoff_commit_state`, release this job's node lock, preserve frozen 70 tokens, and skip 2nd pass!
    projApi.db
      .prepare(
        `insert or replace into nodes (
           id, run_id, phase_id, role, status, workspace, attempt_generation,
           node_order, gates, inputs, outputs, dependencies, pending_writeback_job_id, created_at, updated_at
         ) values ('n_ho_conflict', ?, ?, 'coder', 'running', 'worktree', 1, 2, '[]', '[]', '[]', '[]', 'wjob_ho_lock_miss', ?, ?)`,
      )
      .run(runId, phRow.id, nowIso, nowIso);
    const realHoMgr = createExternalHandoffManager({
      db: projApi.db,
      writeQueue: createWriteQueue(),
      repoPath: repoDir,
    });
    const realHoOffer = await realHoMgr.createOffer({
      runId,
      nodeId: 'n_ho_conflict',
      nodeName: 'real handoff missing lock conflict',
      attemptId: 'att_ho_lock_miss',
      requiredCapabilities: [],
      prompt: 'test missing external_tasks lock',
      contextManifest: {},
    });
    // Node holds lock for `wjob_ho_lock_miss`, while `external_tasks.pending_writeback_job_id` is NULL!
    const hoRef = `refs/heads/tekon/${runId}/n_ho_conflict`;
    git(repoDir, ['update-ref', hoRef, baseSha]);
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_jobs (
           id, project_id, run_id, node_id, request_id, job_kind, status, driver, requires_write,
           writeback_required, writeback_source_commit, writeback_attempt_generation,
           writeback_commit_state, handoff_commit_state, writeback_target_ref, writeback_old_oid, writeback_new_oid,
           internal_handoff_token, writeback_handoff_payload_json, attempt, lease_expires_at, payload_json, created_at, updated_at
         ) values (
           'wjob_ho_lock_miss', ?, ?, 'n_ho_conflict', ?, 'handoff_claim', 'running', 'mock', 1,
           1, ?, 1, 'pending', 'pending', ?, ?, ?, ?, ?, 1, ?, '{}', ?, ?
         )`,
      )
      .run(
        projectId,
        runId,
        realHoOffer.task.requestId,
        baseSha,
        hoRef,
        '0'.repeat(40),
        baseSha,
        realHoOffer.handoffToken,
        JSON.stringify({
          summary: 'ok',
          usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'mock-default' },
        }),
        new Date(Date.now() - 60_000).toISOString(),
        nowIso,
        nowIso,
      );
    // Also insert Case 06-A: Git landed, node branch & commit_sha match, ONLY remote_base_sha is NULL!
    projApi.db
      .prepare(
        `insert or replace into nodes (
           id, run_id, phase_id, role, status, workspace, attempt_generation,
           branch_name, commit_sha, remote_base_sha,
           node_order, gates, inputs, outputs, dependencies, pending_writeback_job_id, created_at, updated_at
         ) values ('n_base_mismatch', ?, ?, 'coder', 'running', 'worktree', 1, ?, ?, null, 3, '[]', '[]', '[]', '[]', null, ?, ?)`,
      )
      .run(runId, phRow.id, `tekon/${runId}/n_base_mismatch`, baseSha, nowIso, nowIso);
    const bmRef = `refs/heads/tekon/${runId}/n_base_mismatch`;
    git(repoDir, ['update-ref', bmRef, baseSha]);
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_jobs (
           id, project_id, run_id, node_id, job_kind, status, driver, requires_write,
           writeback_required, writeback_source_commit, writeback_attempt_generation,
           writeback_commit_state, writeback_target_ref, writeback_old_oid, writeback_new_oid,
           writeback_handoff_payload_json, attempt, lease_expires_at, payload_json, created_at, updated_at
         ) values (
           'wjob_base_mismatch', ?, ?, 'n_base_mismatch', 'node_exec', 'running', 'mock', 1,
           1, ?, 1, 'pending', ?, ?, ?, ?, 1, ?, '{}', ?, ?
         )`,
      )
      .run(
        projectId,
        runId,
        baseSha,
        bmRef,
        '0'.repeat(40),
        baseSha,
        JSON.stringify({
          summary: 'base mismatch',
          usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'mock-default' },
        }),
        new Date(Date.now() - 60_000).toISOString(),
        nowIso,
        nowIso,
      );
    // Also insert Case 06-C: REAL `handoff_claim` where `external_tasks` row is COMPLETELY MISSING (`HANDOFF_NOT_FOUND`)
    // while node lock is held by this job -> MUST converge on FIRST pass to `post_commit_conflict` & release node lock!
    projApi.db
      .prepare(
        `insert or replace into nodes (
           id, run_id, phase_id, role, status, workspace, attempt_generation,
           node_order, gates, inputs, outputs, dependencies, pending_writeback_job_id, created_at, updated_at
         ) values ('n_ho_missing_row', ?, ?, 'coder', 'running', 'worktree', 1, 4, '[]', '[]', '[]', '[]', 'wjob_ho_row_miss', ?, ?)`,
      )
      .run(runId, phRow.id, nowIso, nowIso);
    const hoMissRowRef = `refs/heads/tekon/${runId}/n_ho_missing_row`;
    git(repoDir, ['update-ref', hoMissRowRef, baseSha]);
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_jobs (
           id, project_id, run_id, node_id, request_id, job_kind, status, driver, requires_write,
           writeback_required, writeback_source_commit, writeback_attempt_generation,
           writeback_commit_state, handoff_commit_state, writeback_target_ref, writeback_old_oid, writeback_new_oid,
           internal_handoff_token, writeback_handoff_payload_json, attempt, lease_expires_at, payload_json, created_at, updated_at
         ) values (
           'wjob_ho_row_miss', ?, ?, 'n_ho_missing_row', 'req_missing_external_row', 'handoff_claim', 'running', 'mock', 1,
           1, ?, 1, 'pending', 'pending', ?, ?, ?, 'tok_missing_row', ?, 1, ?, '{}', ?, ?
         )`,
      )
      .run(
        projectId,
        runId,
        baseSha,
        hoMissRowRef,
        '0'.repeat(40),
        baseSha,
        JSON.stringify({
          summary: 'missing row',
          usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'mock-default' },
        }),
        new Date(Date.now() - 60_000).toISOString(),
        nowIso,
        nowIso,
      );
    await server.hub.reconcileWritebackCrashStep(10);
    const recMissLock2 = await server.hub.reconcileWritebackCrashStep(10);
    expect(recMissLock2.reconciled).toBe(0);
    const missRowAfter = server.hub.hubDb
      .prepare(`select status, writeback_commit_state, handoff_commit_state from hub_worker_jobs where id = 'wjob_ho_row_miss'`)
      .get() as { status: string; writeback_commit_state: string | null; handoff_commit_state: string | null };
    expect(missRowAfter).toEqual({
      status: 'needs_worker_attention',
      writeback_commit_state: 'post_commit_conflict',
      handoff_commit_state: null,
    });
    const missRowNodeLock = projApi.db
      .prepare(`select pending_writeback_job_id from nodes where id = 'n_ho_missing_row' and run_id = ?`)
      .get(runId) as { pending_writeback_job_id: string | null };
    expect(missRowNodeLock.pending_writeback_job_id).toBeNull();
    const missRowOutbox = server.hub.hubDb
      .prepare(`select usage_json, unknown_reason from hub_worker_budget_outbox where job_id = 'wjob_ho_row_miss'`)
      .get() as { usage_json: string | null; unknown_reason: string | null };
    expect(missRowOutbox.unknown_reason).toBeNull();
    expect(JSON.parse(missRowOutbox.usage_json!)).toMatchObject({ inputTokens: 50, outputTokens: 20 });
    const missAfter = server.hub.hubDb
      .prepare(`select status, writeback_commit_state, handoff_commit_state from hub_worker_jobs where id = 'wjob_ho_lock_miss'`)
      .get() as { status: string; writeback_commit_state: string | null; handoff_commit_state: string | null };
    expect(missAfter).toEqual({
      status: 'needs_worker_attention',
      writeback_commit_state: 'post_commit_conflict',
      handoff_commit_state: null,
    });
    const hoNodeLockCleared = projApi.db
      .prepare(`select pending_writeback_job_id from nodes where id = 'n_ho_conflict' and run_id = ?`)
      .get(runId) as { pending_writeback_job_id: string | null };
    expect(hoNodeLockCleared.pending_writeback_job_id).toBeNull();
    const bmAfter = server.hub.hubDb
      .prepare(`select status, writeback_commit_state from hub_worker_jobs where id = 'wjob_base_mismatch'`)
      .get() as { status: string; writeback_commit_state: string | null };
    expect(bmAfter).toEqual({
      status: 'needs_worker_attention',
      writeback_commit_state: 'post_commit_conflict',
    });
    const missOutbox = server.hub.hubDb
      .prepare(`select usage_json, unknown_reason from hub_worker_budget_outbox where job_id = 'wjob_ho_lock_miss'`)
      .get() as { usage_json: string | null; unknown_reason: string | null };
    expect(missOutbox.unknown_reason).toBeNull();
    expect(JSON.parse(missOutbox.usage_json!)).toMatchObject({ inputTokens: 50, outputTokens: 20 });

    // 5. R4-21 (21-A unlimited >20 events): Backfill failure + 25 intervening status events MUST NOT create duplicate session_events!
    const sessId1 = sessRow!.id;
    const notif1 = projApi.db
      .prepare('select id, session_event_seq from run_budget_notifications where run_id = ? limit 1')
      .get(runId) as { id: string; session_event_seq: number };
    // Simulate crash right after session_events row was written, BEFORE session_event_seq & delivered_at were recorded
    projApi.db
      .prepare('update run_budget_notifications set delivered_at = null, session_event_seq = null where id = ?')
      .run(notif1.id);
    // Insert 25 intervening workflow/status events so the original event is BEYOND limit 20!
    for (let i = 0; i < 25; i += 1) {
      await projApi.sessions.appendEvent({
        sessionId: sessId1,
        type: 'workflow/status',
        payload: { runId, status: 'running', filler: i },
        visibility: 'ui-only',
      });
    }
    const beforeCount = (
      projApi.db
        .prepare(
          `select count(*) as cnt from session_events
           where session_id = ? and json_extract(payload, '$.budgetNotificationId') = ?`,
        )
        .get(sessId1, notif1.id) as { cnt: number }
    ).cnt;
    expect(beforeCount).toBe(1);
    server.hub.hubDb
      .prepare(`update hub_worker_budget_outbox set notification_pending = 1 where idempotency_key = 'worker_job:wjob_outbox_trip:1:inv1'`)
      .run();
    await server.hub.flushPendingBudgetOutboxStep(10);
    const afterCount = (
      projApi.db
        .prepare(
          `select count(*) as cnt from session_events
           where session_id = ? and json_extract(payload, '$.budgetNotificationId') = ?`,
        )
        .get(sessId1, notif1.id) as { cnt: number }
    ).cnt;
    expect(afterCount).toBe(1);
    const recoveredNotif = projApi.db
      .prepare('select session_event_seq, delivered_at from run_budget_notifications where id = ?')
      .get(notif1.id) as { session_event_seq: number | null; delivered_at: string | null };
    expect(recoveredNotif.session_event_seq).toBe(notif1.session_event_seq);
    expect(recoveredNotif.delivered_at).toBeTruthy();

    // 6. R4-13: Even when `markWorkerJobWipPullPendingReconcile` fails under DB error leaving
    //    `wip_pull_owner_pid = process.pid`, the SAME live Hub process can immediately reconcile
    //    once DB & repo recover (while a genuinely active WIP pull lock in the same PID stays alive)!
    const liveWipJobId = 'wjob_r13_live';
    const liveActiveLock = 'wip_r13_active_lock';
    const liveAbandLock = 'wip_r13_abandoned_lock';
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_jobs (
           id, project_id, run_id, node_id, job_kind, status, driver, requires_write,
           writeback_required, writeback_source_commit, attempt, payload_json, created_at, updated_at
         ) values (?, ?, ?, 'n_base_mismatch', 'node_exec', 'failed', 'mock', 1, 1, ?, 1, '{}', ?, ?)`,
      )
      .run(liveWipJobId, projectId, runId, baseSha, nowIso, nowIso);
    acquireWorkerJobWipPullLock(server.hub.hubDb, {
      jobId: liveWipJobId,
      expectedAttempt: 1,
      expectedWorkerId: null,
      lockId: liveActiveLock,
      artifactId: 'wart_1',
      ownerPid: process.pid,
      ttlMs: 1_000,
    });
    expect(isWorkerJobWipPullLockAlive(getWorkerJob(server.hub.hubDb, liveWipJobId)!, Date.now() + 3_600_000)).toBe(true);
    // Now simulate an exited pull whose DB pending-reconcile write failed (owner_pid stays process.pid!)
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set wip_pull_lock_id = ? where id = ?`)
      .run(liveAbandLock, liveWipJobId);
    updateWorkerJobWipPullOids(server.hub.hubDb, {
      jobId: liveWipJobId,
      lockId: liveAbandLock,
      targetRef: bmRef,
      oldOid: '0'.repeat(40),
      newOid: baseSha,
    });
    registerAbandonedLocalWipPullLock(liveAbandLock);
    expect(isWorkerJobWipPullLockAlive(getWorkerJob(server.hub.hubDb, liveWipJobId)!)).toBe(false);
    const r13Rec = await reconcileStaleWipPullLock(server.hub.hubDb, {
      jobId: liveWipJobId,
      repoPath: repoDir,
      projDb: projApi.db,
    });
    if (r13Rec.reconciled) {
      expect(r13Rec).toEqual({ reconciled: true, outcome: 'landed' });
    }
    expect(getWorkerJob(server.hub.hubDb, liveWipJobId)!.wipPullLockId).toBeNull();
    const r13AuditCount = (
      server.hub.hubDb
        .prepare(
          `select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`,
        )
        .get(`%${liveWipJobId}%`) as { cnt: number }
    ).cnt;
    expect(r13AuditCount).toBe(1);
  }, 30_000);

  it('delivers Hub budget Push notifications exactly once (no EventBus double-send), never poisons retry on Push failure, exercises full Worker HTTP complete->Ledger->SSE->Push, and recovers all 5 writeback crash points field-for-field', async () => {
    const repoDir = makeTmpDir('tekon-r11-push-repo-');
    const userHome = makeTmpDir('tekon-r11-push-home-');
    git(repoDir, ['init', '-b', 'main']);
    writeFileSync(join(repoDir, 'app.ts'), 'export const x = 1;\n', 'utf8');
    git(repoDir, ['add', 'app.ts']);
    git(repoDir, ['commit', '-m', 'init']);
    const baseHeadSha = git(repoDir, ['rev-parse', 'HEAD']);

    let pushCalls = 0;
    let pushShouldFail = true;
    const server = await createWebServer({
      projectRoot: repoDir,
      userHome,
      port: 0,
      host: '127.0.0.1',
      pushFetchFn: async () => {
        pushCalls += 1;
        return new Response(pushShouldFail ? 'fail' : 'ok', {
          status: pushShouldFail ? 500 : 201,
        });
      },
    });
    runningServers.push(server);
    await server.listen();

    const ownerSession = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'R11 Push Owner',
    });
    const ownerToken = ownerSession.plaintextToken;
    const projectId = server.hub.defaultProjectId;
    const projApi = await server.hub.getProjectApi(projectId);

    // Register a real Web Push subscription with a valid NIST P-256 public key so `dispatchWebPushNotifications` invokes `pushFetchFn`!
    const pushKey = createECDH('prime256v1');
    pushKey.generateKeys();
    registerPushSubscription(server.hub.hubDb, {
      principalId: ownerSession.principal.id,
      endpoint: 'https://push.example.test/sub-r11',
      p256dh: pushKey.getPublicKey().toString('base64url'),
      auth: Buffer.alloc(16, 2).toString('base64url'),
    });

    await rpcCall(server.url, ownerToken, 'role.save', {
      id: 'r11-coder',
      name: 'R11 Coder',
      driver: 'mock',
      model: 'mock-default',
      effort: 'medium',
      systemPrompt: 'Wait for external human step.',
    });
    await rpcCall(server.url, ownerToken, 'workflow.save', {
      id: 'tpl-r11-push',
      name: 'R11 Push',
      nodes: [
        { id: 'wait_r11', name: 'Wait', role: 'r11-coder', executionTarget: 'human', workspace: 'none' },
      ],
    });

    // Enroll a real Worker for true HTTP `/api/worker/job/complete` -> Outbox -> Ledger -> SSE -> Push!
    const enrollCreate = await rpcCall<{ enrollmentCode: string }>(
      server.url,
      ownerToken,
      'worker.createEnrollment',
      {
        label: 'r11-worker',
        trustZone: 'local-trusted',
        projectIds: [projectId],
      },
    );
    expect(enrollCreate.status).toBe(200);
    const r11WorkerHome = makeTmpDir('tekon-r11-wkr-home-');
    const enrolled = await enrollWorkerWithHub({
      hubUrl: server.url,
      code: enrollCreate.body.result!.enrollmentCode,
      name: 'r11-worker',
      userHome: r11WorkerHome,
      policy: defaultWorkerLocalPolicy({ allowedExecutors: ['mock'], maxConcurrency: 2 }),
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: ['git', 'node'],
        capabilities: ['git', 'node'],
        hasGui: false,
        computerUse: false,
        labels: ['linux'],
        executorAuth: { mock: 'authenticated' as const },
        protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
      },
    });
    const workerToken = enrolled.token;

    // Part A: REAL Worker HTTP enqueue -> claim -> start -> `/api/worker/job/complete` -> Outbox -> Ledger -> SSE -> Push!
    //         1st pass: Push returns 500 -> Push called ONCE (zero EventBus double-send!), delivered_at stays NULL;
    //         2nd pass: Push returns 201 -> Push called AGAIN (total 2), delivered_at stamped, session_events = 1!
    const createA = await rpcCall<{ runId: string }>(server.url, ownerToken, 'task.create', {
      mode: 'static',
      templateId: 'tpl-r11-push',
      prompt: 'R11 Push A',
      budget: { maxTokens: 120 },
    });
    expect(createA.status).toBe(200);
    const runA = createA.body.result!.runId;
    await new Promise((r) => setTimeout(r, 150));
    pushCalls = 0;

    projApi.db.prepare(`update workflow_instances set status = 'running', pause_reason = null where id = ?`).run(runA);
    projApi.db.prepare(`update nodes set active_owner_kind = null, active_owner_id = null where run_id = ?`).run(runA);
    const nodeRowA = projApi.db
      .prepare('select id from nodes where run_id = ? limit 1')
      .get(runA) as { id: string };
    const enqA = await rpcCall<{ job: { id: string } }>(server.url, ownerToken, 'worker.enqueueJob', {
      projectId,
      runId: runA,
      nodeId: nodeRowA.id,
      requiresWrite: false,
      targetWorkerId: enrolled.workerId,
      payload: { prompt: 'real worker complete budget trip', driver: 'mock', model: 'mock-default' },
    });
    expect(enqA.status, JSON.stringify(enqA.body)).toBe(200);
    // Reject invalid usage.model=null right at HTTP `/api/worker/job/complete` with 422 BEFORE committing!
    const claimA = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${workerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(claimA.status).toBe(200);
    const claimedA = (await claimA.json()) as {
      claimed: { jobId: string; envelope: { leaseId: string } } | null;
    };
    expect(claimedA.claimed?.jobId).toBe(enqA.body.result!.job.id);
    const leaseIdA = claimedA.claimed!.envelope.leaseId;
    const jobIdA = claimedA.claimed!.jobId;
    const startA = await fetch(`${server.url}/api/worker/job/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${workerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: jobIdA, leaseId: leaseIdA }),
    });
    expect(startA.status).toBe(200);
    const startAJson = (await startA.json()) as { executionToken?: string };

    const badComplete = await fetch(`${server.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${workerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId: jobIdA,
        leaseId: leaseIdA,
        executionToken: startAJson.executionToken,
        status: 'completed',
        result: { summary: 'bad model', usage: { inputTokens: 80, outputTokens: 50, model: null } },
      }),
    });
    expect(badComplete.status).toBe(422);
    // Valid-format mismatched model (`other-model` vs reserved `mock-default`) MUST ALSO return 422 BEFORE committing!
    const mismatchComplete = await fetch(`${server.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${workerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId: jobIdA,
        leaseId: leaseIdA,
        executionToken: startAJson.executionToken,
        status: 'completed',
        result: { summary: 'mismatch model', usage: { inputTokens: 80, outputTokens: 50, driver: 'mock', model: 'other-model' } },
      }),
    });
    expect(mismatchComplete.status).toBe(422);

    // Open a REAL live SSE stream on runA BEFORE posting `/api/worker/job/complete` so we prove
    // Worker HTTP complete -> Outbox -> Permanent Ledger -> SessionEventStore -> REAL SSE -> Push!
    const sessA = projApi.db.prepare('select id from sessions where run_id = ? limit 1').get(runA) as { id: string };
    const sseAbort = new AbortController();
    const sseResp = await fetch(`${server.url}/api/sessions/${sessA.id}/events`, {
      headers: { Authorization: `Bearer ${ownerToken}`, Accept: 'text/event-stream' },
      signal: sseAbort.signal,
    });
    expect(sseResp.status).toBe(200);
    const sseReader = sseResp.body!.getReader();
    const sseDecoder = new TextDecoder();
    let sseReceivedBuf = '';
    const sseReadLoop = (async () => {
      try {
        while (true) {
          const { done, value } = await sseReader.read();
          if (done) break;
          sseReceivedBuf += sseDecoder.decode(value, { stream: true });
          if (sseReceivedBuf.includes('"pauseReason":"budget_exceeded"')) {
            break;
          }
        }
      } catch {
        // aborted cleanly after frame received
      }
    })();

    // Valid complete with 80+50=130 tokens (> maxTokens 120) triggers real outbox -> ledger -> LIVE SSE -> Push (failing 500)!
    const okComplete = await fetch(`${server.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${workerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId: jobIdA,
        leaseId: leaseIdA,
        executionToken: startAJson.executionToken,
        status: 'completed',
        result: { summary: 'done 130 tokens', usage: { inputTokens: 80, outputTokens: 50, driver: 'mock', model: 'mock-default' } },
      }),
    });
    expect(okComplete.status).toBe(200);
    await Promise.race([sseReadLoop, new Promise((r) => setTimeout(r, 2_000))]);
    sseAbort.abort();
    await Promise.allSettled([sseReadLoop]);
    expect(sseReceivedBuf).toContain('"type":"workflow/status"');
    expect(sseReceivedBuf).toContain('"pauseReason":"budget_exceeded"');
    expect(sseReceivedBuf).toMatch(/"budgetNotificationId":"budget_trip[_:]/u);
    await new Promise((r) => setTimeout(r, 150));
    expect(pushCalls).toBe(1);
    const notifFail = projApi.db
      .prepare('select id, delivered_at, session_event_seq from run_budget_notifications where run_id = ?')
      .get(runA) as { id: string; delivered_at: string | null; session_event_seq: number | null };
    expect(notifFail.delivered_at).toBeNull();
    expect(notifFail.session_event_seq).toBeGreaterThan(0);
    expect(sseReceivedBuf).toContain(notifFail.id);

    // 2nd pass: Push recovers to 201 -> MUST invoke pushFetchFn again (dedup was NOT poisoned!) & stamp delivered_at!
    pushShouldFail = false;
    await server.hub.flushPendingBudgetOutboxStep(10);
    await new Promise((r) => setTimeout(r, 100));
    expect(pushCalls).toBe(2);
    const notifOk = projApi.db
      .prepare('select delivered_at, session_event_seq from run_budget_notifications where run_id = ?')
      .get(runA) as { delivered_at: string | null; session_event_seq: number | null };
    expect(notifOk.delivered_at).toBeTruthy();
    const evCountA = (
      projApi.db
        .prepare(`select count(*) as cnt from session_events where session_id = ? and type = 'workflow/status' and json_extract(payload, '$.pauseReason') = 'budget_exceeded'`)
        .get(sessA.id) as { cnt: number }
    ).cnt;
    expect(evCountA).toBe(1);

    // Part A2 (R4-21 21-A): Normal Workbench node budget trip (2-node mock workflow with maxAttempts: 1)
    //          emits BOTH `node/status` (`budget_exceeded`) AND `workflow/status` (`budget_exceeded` + `budgetNotificationId`) ->
    //          MUST invoke Push EXACTLY ONCE (NOT 2!) and persist EXACTLY 1 `workflow/status` event!
    await rpcCall(server.url, ownerToken, 'workflow.save', {
      id: 'tpl-r12-node-trip',
      name: 'R12 Node Trip',
      nodes: [
        { id: 'n_one', name: 'Node 1', role: 'r11-coder', workspace: 'none' },
        { id: 'n_two', name: 'Node 2', role: 'r11-coder', workspace: 'none' },
      ],
    });
    pushShouldFail = false;
    pushCalls = 0;
    const createNodeTrip = await rpcCall<{ runId: string }>(server.url, ownerToken, 'task.create', {
      mode: 'static',
      templateId: 'tpl-r12-node-trip',
      prompt: 'R12 normal node budget trip',
      budget: { maxAttempts: 1 },
    });
    expect(createNodeTrip.status).toBe(200);
    const runNodeTrip = createNodeTrip.body.result!.runId;
    const waitStart = Date.now();
    while (Date.now() - waitStart < 5_000) {
      const st = projApi.db
        .prepare('select status, pause_reason from workflow_instances where id = ?')
        .get(runNodeTrip) as { status: string; pause_reason: string | null } | undefined;
      if (st?.status === 'paused' && st.pause_reason === 'budget_exceeded') break;
      await new Promise((r) => setTimeout(r, 30));
    }
    await new Promise((r) => setTimeout(r, 200));
    expect(pushCalls).toBe(1);
    const sessNodeTrip = projApi.db
      .prepare('select id from sessions where run_id = ? limit 1')
      .get(runNodeTrip) as { id: string };
    const wfBudgetEvents = projApi.db
      .prepare(
        `select seq, payload from session_events
         where session_id = ? and type = 'workflow/status'
           and json_extract(payload, '$.pauseReason') = 'budget_exceeded'`,
      )
      .all(sessNodeTrip.id) as Array<{ seq: number; payload: string }>;
    expect(wfBudgetEvents.length).toBe(1);
    expect(JSON.parse(wfBudgetEvents[0]!.payload)).toMatchObject({
      pauseReason: 'budget_exceeded',
      budgetNotificationId: expect.stringMatching(/^budget_trip[_:]/u),
    });

    // Part B: Workbench dynamic `task.updateBudget` trip while Push is failing -> MUST NOT prematurely stamp `delivered_at`!
    const createB = await rpcCall<{ runId: string }>(server.url, ownerToken, 'task.create', {
      mode: 'static',
      templateId: 'tpl-r11-push',
      prompt: 'R11 Push B',
    });
    expect(createB.status).toBe(200);
    const runB = createB.body.result!.runId;
    await new Promise((r) => setTimeout(r, 150));
    projApi.db.prepare(`update workflow_instances set status = 'running', pause_reason = null where id = ?`).run(runB);
    reserveRunBudgetSlot(projApi.db, {
      runId: runB,
      kind: 'local_invocation',
      attemptUnits: 2,
      fanoutSlots: 0,
    });
    const wfB = projApi.db
      .prepare('select decision_version, coalesce(budget_fact_version, 0) as budget_fact_version from workflow_instances where id = ?')
      .get(runB) as { decision_version: number; budget_fact_version: number };
    pushShouldFail = true;
    pushCalls = 0;
    const updB = await rpcCall(server.url, ownerToken, 'task.updateBudget', {
      runId: runB,
      expectedDecisionVersion: wfB.decision_version,
      expectedBudgetFactVersion: wfB.budget_fact_version,
      budget: { maxAttempts: 1 },
    });
    expect(updB.status, JSON.stringify(updB.body)).toBe(200);
    await new Promise((r) => setTimeout(r, 150));
    // Push failed (500): at least 1 attempt happened (5s background sweeper may also retry if aligned)
    // and delivered_at MUST remain NULL!
    expect(pushCalls).toBeGreaterThanOrEqual(1);
    const callsBeforeRecoverB = pushCalls;
    const notifBFail = projApi.db
      .prepare('select delivered_at, session_event_seq from run_budget_notifications where run_id = ?')
      .get(runB) as { delivered_at: string | null; session_event_seq: number | null };
    expect(notifBFail.delivered_at).toBeNull();
    expect(notifBFail.session_event_seq).toBeGreaterThan(0);

    // Recover Push and run Hub notification sweep -> delivers cleanly ONCE and stamps delivered_at!
    pushShouldFail = false;
    await server.hub.flushPendingBudgetNotificationsStep();
    await new Promise((r) => setTimeout(r, 100));
    expect(pushCalls).toBe(callsBeforeRecoverB + 1);
    // Second sweep after delivered_at is stamped MUST be a strict no-op (0 extra Push calls)!
    await server.hub.flushPendingBudgetNotificationsStep();
    expect(pushCalls).toBe(callsBeforeRecoverB + 1);
    const notifBOk = projApi.db
      .prepare('select delivered_at from run_budget_notifications where run_id = ?')
      .get(runB) as { delivered_at: string | null };
    expect(notifBOk.delivered_at).toBeTruthy();

    // Part C (R4-22 22-C): REAL child-process `SIGKILL` crashes at ALL 5 writeback persistence boundaries!
    // Each boundary runs actual production Core writeback functions in a separate OS child process that
    // sends `process.kill(process.pid, 'SIGKILL')` (zero JS finally/catch cleanup!) right at the boundary:
    // (1) SIGKILL immediately after Fact 1 (`markWorkerJobWritebackPending`) commits
    // (2) SIGKILL inside `onPacksInstalled` right after packs + `tekon-wb-staging.json` are installed on disk
    // (3) SIGKILL immediately after Fact 2 (`landVerifiedIncrementalBundle`) commits Git ref
    // (4) SIGKILL immediately after Fact 3 (`commitRemoteNodeWritebackAndHandoff`) commits project DB (Hub still `pending`)
    // (5) SIGKILL immediately after `markWorkerJobWritebackProjectRecorded` (before Fact 4 Hub `completed`)
    const wbWork = makeTmpDir('tekon-r11-5pt-work-');
    git(wbWork, ['clone', repoDir, '.']);
    writeFileSync(join(wbWork, 'app.ts'), 'export const x = 42;\n', 'utf8');
    git(wbWork, ['add', 'app.ts']);
    git(wbWork, ['commit', '-m', 'worker change 42']);
    const head42 = git(wbWork, ['rev-parse', 'HEAD']);
    const incBundlePath = join(makeTmpDir('tekon-r11-5pt-b-'), 'inc.bundle');
    const created42 = await createIncrementalGitBundle({
      workTreeDir: wbWork,
      baseCommit: baseHeadSha,
      outBundlePath: incBundlePath,
    });
    expect(created42.hasChanges).toBe(true);
    const sha42 = created42.hasChanges ? created42.sha256 : '';
    const phB = projApi.db.prepare('select id from phases where run_id = ? limit 1').get(runB) as { id: string };
    const nowC = new Date().toISOString();
    const futureLeaseIso = new Date(Date.now() + 60_000).toISOString();
    const expiredIso = new Date(Date.now() - 60_000).toISOString();
    const coreDistPath = fileURLToPath(new URL('../../../core/dist/index.js', import.meta.url));
    const hubDbPath = join(userHome, '.tekon', 'hub', 'hub.sqlite');
    const projDbPath = join(repoDir, '.tekon', 'tekon.sqlite');
    const workerRow = server.hub.hubDb
      .prepare('select id, principal_id from hub_workers where id = ?')
      .get(enrolled.workerId) as { id: string; principal_id: string };

    // Unpause runB so reservations succeed
    projApi.db.prepare(`update workflow_instances set status = 'running', pause_reason = null, budget_trip_json = null, budget_stop_active = 0, budget_json = null where id = ?`).run(runB);

    const runSigkillBoundary = async (
      idx: number,
      killStage: 'after_fact1' | 'after_pack_install' | 'after_fact2' | 'after_fact3_proj' | 'after_project_recorded',
    ) => {
      const nId = `n_5pt_${idx}`;
      const jId = `wjob_5pt_${idx}`;
      const leaseId = `lease_5pt_${idx}`;
      const branch = `tekon/${runB}/${nId}`;
      const ref = `refs/heads/${branch}`;
      projApi.db
        .prepare(
          `insert into nodes (
             id, run_id, phase_id, role, status, workspace, attempt_generation,
             node_order, gates, inputs, outputs, dependencies, pending_writeback_job_id, created_at, updated_at
           ) values (?, ?, ?, 'r11-coder', 'running', 'worktree', 1, ?, '[]', '[]', '[]', '[]', null, ?, ?)`,
        )
        .run(nId, runB, phB.id, 10 + idx, nowC, nowC);
      reserveRunBudgetSlot(projApi.db, {
        runId: runB,
        reservationId: `wres:${jId}:a1:inv1`,
        kind: 'worker_job',
        workerJobId: jId,
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
        driver: 'mock',
        model: 'mock-default',
      });
      const wsMetaRow = projApi.db
        .prepare('select workspace_db_id from project_instance_meta where id = 1')
        .get() as { workspace_db_id: string };
      server.hub.hubDb
        .prepare(
          `insert into hub_worker_jobs (
             id, project_id, workspace_db_id, owner_workspace_db_id, run_id, node_id, job_kind, status, driver, requires_write,
             writeback_required, writeback_source_commit, writeback_attempt_generation,
             assigned_worker_id, lease_id, dispatch_admitted, attempt,
             lease_expires_at, payload_json, created_at, updated_at
           ) values (?, ?, ?, ?, ?, ?, 'node_exec', 'running', 'mock', 1, 1, ?, 1, ?, ?, 1, 1, ?, '{}', ?, ?)`,
        )
        .run(jId, projectId, wsMetaRow.workspace_db_id, wsMetaRow.workspace_db_id, runB, nId, baseHeadSha, workerRow.id, leaseId, futureLeaseIso, nowC, nowC);

      const childCode = `
        import {
          acquireRemoteWritebackLock,
          commitRemoteNodeWritebackAndHandoff,
          landVerifiedIncrementalBundle,
          markWorkerJobWritebackPending,
          markWorkerJobWritebackProjectRecorded,
          openHubDatabase,
          openTekonDatabase,
          verifyIncrementalBundleInIsolation,
        } from ${JSON.stringify(coreDistPath)};
        const hubDb = openHubDatabase({ dbPath: ${JSON.stringify(hubDbPath)} });
        const projDb = openTekonDatabase({ filename: ${JSON.stringify(projDbPath)} });
        const verified = await verifyIncrementalBundleInIsolation({
          repoPath: ${JSON.stringify(repoDir)},
          bundlePath: ${JSON.stringify(incBundlePath)},
          expectedSha256: ${JSON.stringify(sha42)},
          expectedBaseCommit: ${JSON.stringify(baseHeadSha)},
        });
        markWorkerJobWritebackPending(hubDb, {
          jobId: ${JSON.stringify(jId)},
          workerId: ${JSON.stringify(workerRow.id)},
          principalId: ${JSON.stringify(workerRow.principal_id)},
          leaseId: ${JSON.stringify(leaseId)},
          targetRef: ${JSON.stringify(ref)},
          oldOid: ${JSON.stringify('0'.repeat(40))},
          newOid: ${JSON.stringify(head42)},
          artifactSha256: ${JSON.stringify(sha42)},
          handoffPayload: {
            summary: '5pt sigkill ok',
            artifactSizeBytes: verified.bundleSizeBytes,
            commitCount: verified.commitCount,
            changedPaths: verified.changedPaths,
            usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'mock-default' },
          },
          leaseTtlMs: 60_000,
        });
        // Match exact production order (hub-manager.ts:4830-4846): Fact 1 -> Project Lock -> Fact 2!
        if (${JSON.stringify(killStage)} === 'after_fact1') process.kill(process.pid, 'SIGKILL');
        acquireRemoteWritebackLock(projDb, {
          runId: ${JSON.stringify(runB)},
          nodeId: ${JSON.stringify(nId)},
          jobId: ${JSON.stringify(jId)},
          attemptGeneration: 1,
        });
        await landVerifiedIncrementalBundle(verified, {
          repoPath: ${JSON.stringify(repoDir)},
          targetBranch: ${JSON.stringify(branch)},
          onPacksInstalled: () => {
            if (${JSON.stringify(killStage)} === 'after_pack_install') process.kill(process.pid, 'SIGKILL');
          },
        });
        if (${JSON.stringify(killStage)} === 'after_fact2') process.kill(process.pid, 'SIGKILL');
        commitRemoteNodeWritebackAndHandoff(projDb, {
          runId: ${JSON.stringify(runB)},
          nodeId: ${JSON.stringify(nId)},
          branchName: ${JSON.stringify(branch)},
          baseCommitSha: ${JSON.stringify(baseHeadSha)},
          headCommitSha: ${JSON.stringify(head42)},
          attemptGeneration: 1,
          jobId: ${JSON.stringify(jId)},
          handoff: null,
        });
        if (${JSON.stringify(killStage)} === 'after_fact3_proj') process.kill(process.pid, 'SIGKILL');
        markWorkerJobWritebackProjectRecorded(hubDb, ${JSON.stringify(jId)}, 1);
        if (${JSON.stringify(killStage)} === 'after_project_recorded') process.kill(process.pid, 'SIGKILL');
      `;
      const exitSig = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((resolveExit) => {
        const p = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        p.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
        p.on('close', (code, signal) => resolveExit({ code, signal, stderr }));
      });
      expect(exitSig.signal, `${killStage} stderr=${exitSig.stderr}`).toBe('SIGKILL');
      return { nId, jId, branch, ref };
    };

    // Strictly isolate Point 1 recovery BEFORE launching Point 2, and Point 2 recovery ALONE BEFORE Point 3!
    const pt1 = await runSigkillBoundary(1, 'after_fact1');
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set lease_expires_at = ? where id = ?`)
      .run(expiredIso, pt1.jId);
    expect((await server.hub.reconcileWritebackCrashStep(20)).reconciled).toBe(1);
    expect((await server.hub.reconcileWritebackCrashStep(20)).reconciled).toBe(0);

    const pt2 = await runSigkillBoundary(2, 'after_pack_install');
    // Confirm SIGKILL in `onPacksInstalled` genuinely left `tekon-wb-staging.json` AND its `.pack`/`.idx` on disk!
    const stagingMarkerOnDisk = join(repoDir, '.git', 'tekon-wb-staging.json');
    expect(existsSync(stagingMarkerOnDisk)).toBe(true);
    const pt2ConfirmedPacks = (
      JSON.parse(readFileSync(stagingMarkerOnDisk, 'utf8')) as { confirmedPacks: string[] }
    ).confirmedPacks;
    expect(pt2ConfirmedPacks.length).toBeGreaterThanOrEqual(2);
    for (const pFile of pt2ConfirmedPacks) {
      expect(existsSync(join(repoDir, '.git', 'objects', 'pack', pFile))).toBe(true);
    }
    expect(await readGitRefOid(repoDir, pt2.ref)).toBeNull();

    // Recover pt2 COMPLETELY ALONE (`reconciled === 1`) BEFORE launching pt3 so ONLY pt2's own recovery
    // cleans pt2's staging marker AND removes pt2's orphaned pack objects (zero object pollution)!
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set lease_expires_at = ? where id = ?`)
      .run(expiredIso, pt2.jId);
    expect((await server.hub.reconcileWritebackCrashStep(20)).reconciled).toBe(1);
    expect((await server.hub.reconcileWritebackCrashStep(20)).reconciled).toBe(0);
    await server.hub.flushPendingBudgetOutboxStep(20);
    // Point 2's OWN isolated recovery MUST have removed marker AND cleaned its orphaned packs so `head42` is NOT in repo!
    expect(existsSync(stagingMarkerOnDisk)).toBe(false);
    for (const pFile of pt2ConfirmedPacks) {
      expect(existsSync(join(repoDir, '.git', 'objects', 'pack', pFile))).toBe(false);
    }
    expect(() => git(repoDir, ['cat-file', '-e', `${head42}^{commit}`])).toThrow();

    // Now launch Points 3, 4 & 5 (post-Fact-2 SIGKILLs) cleanly on the clean repo!
    const pt3 = await runSigkillBoundary(3, 'after_fact2');
    const pt4 = await runSigkillBoundary(4, 'after_fact3_proj');
    const pt5 = await runSigkillBoundary(5, 'after_project_recorded');

    // Expire Points 3-5 leases and recover them!
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set lease_expires_at = ? where id in (?, ?, ?)`)
      .run(expiredIso, pt3.jId, pt4.jId, pt5.jId);
    const rec345 = await server.hub.reconcileWritebackCrashStep(20);
    expect(rec345.reconciled).toBe(3);
    expect((await server.hub.reconcileWritebackCrashStep(20)).reconciled).toBe(0);
    await server.hub.flushPendingBudgetOutboxStep(20);

    // Points 1 & 2 (pre-Fact-2 SIGKILL) MUST roll back cleanly, unlock nodes, AND record 70 tokens in permanent ledger!
    for (const pt of [pt1, pt2]) {
      const j = getWorkerJob(server.hub.hubDb, pt.jId)!;
      expect(j.writebackCommitState).toBe('rolled_back');
      expect(await readGitRefOid(repoDir, pt.ref)).toBeNull();
      const nRow = projApi.db
        .prepare(`select pending_writeback_job_id, commit_sha from nodes where id = ? and run_id = ?`)
        .get(pt.nId, runB) as { pending_writeback_job_id: string | null; commit_sha: string | null };
      expect(nRow).toEqual({ pending_writeback_job_id: null, commit_sha: null });
      const evRow = projApi.db
        .prepare(`select tokens, tokens_known from run_budget_events where idempotency_key = ?`)
        .get(`worker_job:${pt.jId}:1:inv1`) as { tokens: number; tokens_known: number } | undefined;
      expect(evRow, `${pt.jId} ledger`).toEqual({ tokens: 70, tokens_known: 1 });
    }
    // Points 3, 4 & 5 (post-Fact-2 SIGKILL) MUST converge identically field-by-field + 70 tokens in permanent ledger!
    for (const pt of [pt3, pt4, pt5]) {
      const j = getWorkerJob(server.hub.hubDb, pt.jId)!;
      expect(j.status).toBe('completed');
      expect(j.writebackCommitState).toBe('landed');
      expect(await readGitRefOid(repoDir, pt.ref)).toBe(head42);
      const nRow = projApi.db
        .prepare(`select branch_name, commit_sha, remote_base_sha, pending_writeback_job_id from nodes where id = ? and run_id = ?`)
        .get(pt.nId, runB) as {
        branch_name: string | null;
        commit_sha: string | null;
        remote_base_sha: string | null;
        pending_writeback_job_id: string | null;
      };
      expect(nRow).toEqual({
        branch_name: pt.branch,
        commit_sha: head42,
        remote_base_sha: baseHeadSha,
        pending_writeback_job_id: null,
      });
      const evRow = projApi.db
        .prepare(`select tokens, tokens_known from run_budget_events where idempotency_key = ?`)
        .get(`worker_job:${pt.jId}:1:inv1`) as { tokens: number; tokens_known: number } | undefined;
      expect(evRow).toEqual({ tokens: 70, tokens_known: 1 });
    }

    // Part C2 (R4-22): FULL 5-point `handoff_claim` child-process SIGKILL crash recovery (with real `external_tasks`!)
    // Uses its own fresh bundle commit (`headHo`) so Point 2 (`after_pack_install`) genuinely installs fresh packs
    // and recovers ALONE with zero residual objects! Covers ALL 5 points:
    //   1) after_fact1, 2) after_pack_install, 3) after_fact2, 4) after_fact3_proj, 5) after_project_recorded
    const hoWorkDir = makeTmpDir('tekon-ho5-work-');
    git(hoWorkDir, ['clone', repoDir, '.']);
    git(hoWorkDir, ['checkout', baseHeadSha]);
    writeFileSync(join(hoWorkDir, 'ho-5pt.txt'), 'handoff 5-point sigkill payload\n', 'utf8');
    git(hoWorkDir, ['add', 'ho-5pt.txt']);
    git(hoWorkDir, ['commit', '-m', 'ho 5pt commit']);
    const headHo = git(hoWorkDir, ['rev-parse', 'HEAD']);
    const incHoBundlePath = join(makeTmpDir('tekon-ho5-bundle-'), 'ho5.bundle');
    const incHoCreated = await createIncrementalGitBundle({
      workTreeDir: hoWorkDir,
      baseCommit: baseHeadSha,
      outBundlePath: incHoBundlePath,
    });
    expect(incHoCreated.hasChanges).toBe(true);
    const shaHo = incHoCreated.hasChanges ? incHoCreated.sha256 : '';

    const hoMgr5 = createExternalHandoffManager({
      db: projApi.db,
      writeQueue: createWriteQueue(),
      repoPath: repoDir,
    });
    const runHandoffSigkill = async (
      idx: number,
      killStage: 'after_fact1' | 'after_pack_install' | 'after_fact2' | 'after_fact3_proj' | 'after_project_recorded',
    ) => {
      const nId = `n_ho5_${idx}`;
      const jId = `wjob_ho5_${idx}`;
      const leaseId = `lease_ho5_${idx}`;
      const branch = `tekon/${runB}/${nId}`;
      const ref = `refs/heads/${branch}`;
      projApi.db
        .prepare(
          `insert into nodes (
             id, run_id, phase_id, role, status, workspace, attempt_generation,
             node_order, gates, inputs, outputs, dependencies, pending_writeback_job_id, created_at, updated_at
           ) values (?, ?, ?, 'r11-coder', 'running', 'worktree', 1, ?, '[]', '[]', '[]', '[]', null, ?, ?)`,
        )
        .run(nId, runB, phB.id, 30 + idx, nowC, nowC);
      projApi.db
        .prepare(
          `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, started_at)
           values (?, ?, ?, 'external', 'r11-coder', 1, 'awaiting_external', 'external', ?)`,
        )
        .run(`att_ho5_${idx}`, runB, nId, nowC);
      const offer = await hoMgr5.createOffer({
        runId: runB,
        nodeId: nId,
        nodeName: `handoff sigkill ${idx}`,
        attemptId: `att_ho5_${idx}`,
        requiredCapabilities: [],
        prompt: `handoff sigkill prompt ${idx}`,
        contextManifest: {},
      });
      reserveRunBudgetSlot(projApi.db, {
        runId: runB,
        reservationId: `wres:${jId}:a1:inv1`,
        kind: 'worker_job',
        workerJobId: jId,
        workerAttempt: 1,
        invocationId: 'inv1',
        attemptUnits: 1,
        fanoutSlots: 1,
        driver: 'mock',
        model: 'mock-default',
      });
      const wsMetaRowHo = projApi.db
        .prepare('select workspace_db_id from project_instance_meta where id = 1')
        .get() as { workspace_db_id: string };
      server.hub.hubDb
        .prepare(
          `insert into hub_worker_jobs (
             id, project_id, workspace_db_id, owner_workspace_db_id, run_id, node_id, request_id, internal_handoff_token, job_kind, status, driver,
             requires_write, writeback_required, writeback_source_commit, writeback_attempt_generation,
             assigned_worker_id, lease_id, dispatch_admitted, attempt,
             lease_expires_at, payload_json, created_at, updated_at
           ) values (?, ?, ?, ?, ?, ?, ?, ?, 'handoff_claim', 'running', 'mock', 1, 1, ?, 1, ?, ?, 1, 1, ?, '{}', ?, ?)`,
        )
        .run(
          jId,
          projectId,
          wsMetaRowHo.workspace_db_id,
          wsMetaRowHo.workspace_db_id,
          runB,
          nId,
          offer.task.requestId,
          offer.handoffToken,
          baseHeadSha,
          workerRow.id,
          leaseId,
          futureLeaseIso,
          nowC,
          nowC,
        );
      const hoChildCode = `
        import {
          acquireRemoteWritebackLock,
          createExternalHandoffManager,
          createWriteQueue,
          landVerifiedIncrementalBundle,
          markWorkerJobWritebackPending,
          markWorkerJobWritebackProjectRecorded,
          openHubDatabase,
          openTekonDatabase,
          verifyIncrementalBundleInIsolation,
        } from ${JSON.stringify(coreDistPath)};
        const hubDb = openHubDatabase({ dbPath: ${JSON.stringify(hubDbPath)} });
        const projDb = openTekonDatabase({ filename: ${JSON.stringify(projDbPath)} });
        const verified = await verifyIncrementalBundleInIsolation({
          repoPath: ${JSON.stringify(repoDir)},
          bundlePath: ${JSON.stringify(incHoBundlePath)},
          expectedSha256: ${JSON.stringify(shaHo)},
          expectedBaseCommit: ${JSON.stringify(baseHeadSha)},
        });
        markWorkerJobWritebackPending(hubDb, {
          jobId: ${JSON.stringify(jId)},
          workerId: ${JSON.stringify(workerRow.id)},
          principalId: ${JSON.stringify(workerRow.principal_id)},
          leaseId: ${JSON.stringify(leaseId)},
          targetRef: ${JSON.stringify(ref)},
          oldOid: ${JSON.stringify('0'.repeat(40))},
          newOid: ${JSON.stringify(headHo)},
          artifactSha256: ${JSON.stringify(shaHo)},
          handoffPayload: {
            summary: 'ho 5pt sigkill ok',
            artifactSizeBytes: verified.bundleSizeBytes,
            commitCount: verified.commitCount,
            changedPaths: verified.changedPaths,
            usage: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'mock-default' },
          },
          leaseTtlMs: 60_000,
        });
        // Match exact production order (hub-manager.ts:4830-4846): Fact 1 -> Project Lock -> Fact 2!
        if (${JSON.stringify(killStage)} === 'after_fact1') process.kill(process.pid, 'SIGKILL');
        acquireRemoteWritebackLock(projDb, {
          runId: ${JSON.stringify(runB)},
          nodeId: ${JSON.stringify(nId)},
          jobId: ${JSON.stringify(jId)},
          attemptGeneration: 1,
          handoffRequestId: ${JSON.stringify(offer.task.requestId)},
          handoffToken: ${JSON.stringify(offer.handoffToken)},
        });
        await landVerifiedIncrementalBundle(verified, {
          repoPath: ${JSON.stringify(repoDir)},
          targetBranch: ${JSON.stringify(branch)},
          onPacksInstalled: () => {
            if (${JSON.stringify(killStage)} === 'after_pack_install') process.kill(process.pid, 'SIGKILL');
          },
        });
        if (${JSON.stringify(killStage)} === 'after_fact2') process.kill(process.pid, 'SIGKILL');
        const mgr = createExternalHandoffManager({
          db: projDb,
          writeQueue: createWriteQueue(),
          repoPath: ${JSON.stringify(repoDir)},
        });
        await mgr.submitHandoff(${JSON.stringify(runB)}, {
          requestId: ${JSON.stringify(offer.task.requestId)},
          handoffToken: ${JSON.stringify(offer.handoffToken)},
          idempotencyKey: ${JSON.stringify(`wjob:${jId}:attempt:1`)},
          summary: 'ho 5pt sigkill ok',
          writebackCommit: {
            jobId: ${JSON.stringify(jId)},
            attemptGeneration: 1,
            branchName: ${JSON.stringify(branch)},
            baseCommitSha: ${JSON.stringify(baseHeadSha)},
            headCommitSha: ${JSON.stringify(headHo)},
          },
        });
        if (${JSON.stringify(killStage)} === 'after_fact3_proj') process.kill(process.pid, 'SIGKILL');
        markWorkerJobWritebackProjectRecorded(hubDb, ${JSON.stringify(jId)}, 1);
        if (${JSON.stringify(killStage)} === 'after_project_recorded') process.kill(process.pid, 'SIGKILL');
      `;
      const exitHo = await new Promise<{ signal: NodeJS.Signals | null; stderr: string }>((resEx) => {
        const p = spawn(process.execPath, ['--input-type=module', '-e', hoChildCode], {
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        p.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
        p.on('close', (_code, signal) => resEx({ signal, stderr }));
      });
      expect(exitHo.signal, `handoff ${killStage} stderr=${exitHo.stderr}`).toBe('SIGKILL');
      return { nId, jId, branch, ref, requestId: offer.task.requestId };
    };
    // Isolate Point 1, then Point 2 ALONE (proving Point 2's own recovery cleans its marker & packs!), then Points 3-5!
    const hoPt1 = await runHandoffSigkill(1, 'after_fact1');
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set lease_expires_at = ? where id = ?`)
      .run(expiredIso, hoPt1.jId);
    expect((await server.hub.reconcileWritebackCrashStep(20)).reconciled).toBe(1);

    const hoPt2 = await runHandoffSigkill(2, 'after_pack_install');
    expect(existsSync(stagingMarkerOnDisk)).toBe(true);
    const hoPt2Packs = (
      JSON.parse(readFileSync(stagingMarkerOnDisk, 'utf8')) as { confirmedPacks: string[] }
    ).confirmedPacks;
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set lease_expires_at = ? where id = ?`)
      .run(expiredIso, hoPt2.jId);
    expect((await server.hub.reconcileWritebackCrashStep(20)).reconciled).toBe(1);
    expect(existsSync(stagingMarkerOnDisk)).toBe(false);
    for (const pFile of hoPt2Packs) {
      expect(existsSync(join(repoDir, '.git', 'objects', 'pack', pFile))).toBe(false);
    }
    expect(() => git(repoDir, ['cat-file', '-e', `${headHo}^{commit}`])).toThrow();

    const hoPt3 = await runHandoffSigkill(3, 'after_fact2');
    const hoPt4 = await runHandoffSigkill(4, 'after_fact3_proj');
    const hoPt5 = await runHandoffSigkill(5, 'after_project_recorded');
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set lease_expires_at = ? where id in (?, ?, ?)`)
      .run(expiredIso, hoPt3.jId, hoPt4.jId, hoPt5.jId);
    expect((await server.hub.reconcileWritebackCrashStep(20)).reconciled).toBe(3);
    await server.hub.flushPendingBudgetOutboxStep(20);

    // Points 1 & 2 (pre-Fact-2) roll back AND unlock `external_tasks` -> `offered`, `nodes`, nil Git ref, + 70 tokens!
    for (const hpt of [hoPt1, hoPt2]) {
      expect(getWorkerJob(server.hub.hubDb, hpt.jId)!.writebackCommitState).toBe('rolled_back');
      expect(await readGitRefOid(repoDir, hpt.ref)).toBeNull();
      const hoRow = projApi.db
        .prepare('select status, pending_writeback_job_id from external_tasks where request_id = ?')
        .get(hpt.requestId) as { status: string; pending_writeback_job_id: string | null };
      expect(hoRow).toEqual({ status: 'offered', pending_writeback_job_id: null });
      const nRow = projApi.db
        .prepare('select pending_writeback_job_id, commit_sha from nodes where id = ? and run_id = ?')
        .get(hpt.nId, runB) as { pending_writeback_job_id: string | null; commit_sha: string | null };
      expect(nRow).toEqual({ pending_writeback_job_id: null, commit_sha: null });
      expect(
        projApi.db
          .prepare('select tokens, tokens_known from run_budget_events where idempotency_key = ?')
          .get(`worker_job:${hpt.jId}:1:inv1`),
      ).toEqual({ tokens: 70, tokens_known: 1 });
    }
    // Points 3, 4 & 5 (post-Fact-2) converge `external_tasks` -> `completed`, `nodes`, exact Git ref, AND 70 tokens!
    for (const hpt of [hoPt3, hoPt4, hoPt5]) {
      expect(getWorkerJob(server.hub.hubDb, hpt.jId)!.status).toBe('completed');
      expect(getWorkerJob(server.hub.hubDb, hpt.jId)!.writebackCommitState).toBe('landed');
      expect(await readGitRefOid(repoDir, hpt.ref)).toBe(headHo);
      const hoRow = projApi.db
        .prepare('select status, pending_writeback_job_id from external_tasks where request_id = ?')
        .get(hpt.requestId) as { status: string; pending_writeback_job_id: string | null };
      expect(hoRow).toEqual({ status: 'completed', pending_writeback_job_id: null });
      const nRow = projApi.db
        .prepare('select branch_name, commit_sha, remote_base_sha, pending_writeback_job_id from nodes where id = ? and run_id = ?')
        .get(hpt.nId, runB) as {
        branch_name: string | null;
        commit_sha: string | null;
        remote_base_sha: string | null;
        pending_writeback_job_id: string | null;
      };
      expect(nRow).toEqual({
        branch_name: hpt.branch,
        commit_sha: headHo,
        remote_base_sha: baseHeadSha,
        pending_writeback_job_id: null,
      });
      expect(
        projApi.db
          .prepare('select tokens, tokens_known from run_budget_events where idempotency_key = ?')
          .get(`worker_job:${hpt.jId}:1:inv1`),
      ).toEqual({ tokens: 70, tokens_known: 1 });
    }

    // Part C2b (R4-08): Hub `reconcileWritebackCrashStep` MUST REFUSE to mark `completed/landed`
    // when a pack on disk is corrupted EVEN IF the Git ref OID already equals `expectedNew`!
    const packDirForR8 = join(repoDir, '.git', 'objects', 'pack');
    const packNameForR8 = git(repoDir, ['rev-parse', '--git-dir'])
      ? (await import('node:fs')).readdirSync(packDirForR8).find((f) => f.endsWith('.pack'))!
      : '';
    expect(packNameForR8).toMatch(/\.pack$/u);
    const packPathForR8 = join(packDirForR8, packNameForR8);
    const origPackBytes = Buffer.from(readFileSync(packPathForR8));
    const corruptJobId = 'wjob_r8_corrupt_reconcile';
    const corruptBranch = `tekon/${runB}/n_r8_corrupt`;
    const corruptRef = `refs/heads/${corruptBranch}`;
    git(repoDir, ['update-ref', corruptRef, headHo]);
    projApi.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, role, status, workspace, attempt_generation,
           node_order, gates, inputs, outputs, dependencies, pending_writeback_job_id, created_at, updated_at
         ) values ('n_r8_corrupt', ?, ?, 'r11-coder', 'running', 'worktree', 1, 95, '[]', '[]', '[]', '[]', ?, ?, ?)`,
      )
      .run(runB, phB.id, corruptJobId, nowC, nowC);
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_jobs (
           id, project_id, run_id, node_id, job_kind, status, driver, requires_write,
           writeback_required, writeback_source_commit, writeback_attempt_generation,
           writeback_commit_state, writeback_target_ref, writeback_old_oid, writeback_new_oid,
           writeback_artifact_sha256, assigned_worker_id, lease_id, dispatch_admitted, attempt,
           lease_expires_at, payload_json, created_at, updated_at
         ) values (?, ?, ?, 'n_r8_corrupt', 'node_exec', 'running', 'mock', 1, 1, ?, 1, 'pending', ?, ?, ?, ?, ?, 'lease_r8_cor', 1, 1, ?, '{}', ?, ?)`,
      )
      .run(
        corruptJobId,
        projectId,
        runB,
        baseHeadSha,
        corruptRef,
        '0'.repeat(40),
        headHo,
        shaHo,
        workerRow.id,
        expiredIso,
        nowC,
        nowC,
      );
    try {
      const corruptedBytes = Buffer.from(origPackBytes);
      corruptedBytes[Math.min(20, corruptedBytes.length - 1)] ^= 0xff;
      rmSync(packPathForR8, { force: true });
      writeFileSync(packPathForR8, corruptedBytes);
      await server.hub.reconcileWritebackCrashStep(20);
      // MUST NOT have converged to completed/landed while pack is corrupted!
      const stillPending = getWorkerJob(server.hub.hubDb, corruptJobId)!;
      expect(stillPending.status).toBe('running');
      expect(stillPending.writebackCommitState).toBe('pending');
    } finally {
      // Restore pack bytes cleanly & remove synthetic corrupt job so subsequent test parts run cleanly
      rmSync(packPathForR8, { force: true });
      writeFileSync(packPathForR8, origPackBytes);
      server.hub.hubDb.prepare('delete from hub_worker_jobs where id = ?').run(corruptJobId);
    }

    // Part C2c (R4-22A): Production `worker.job.resume` RPC compensation path under transient project-DB release failure!
    // Make `resumeInterruptedWorkerJob` fail CAS via a Hub trigger while a project-DB trigger fails the sync
    // `releaseWorkerBudgetReservationChecked` -> production catch block MUST enqueue durable `orphan_release:*` outbox,
    // and flushing after DB recovers MUST release the orphan reservation cleanly!
    const compJobId = 'wjob_r22_prod_comp';
    const wsMetaRowC2 = projApi.db
      .prepare('select workspace_db_id from project_instance_meta where id = 1')
      .get() as { workspace_db_id: string };
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_jobs (
           id, project_id, workspace_db_id, owner_workspace_db_id, run_id, node_id, job_kind, status, driver, requires_write,
           writeback_required, attempt, payload_json, created_at, updated_at
         ) values (?, ?, ?, ?, ?, 'n_5pt_1', 'node_exec', 'interrupted', 'mock', 0, 0, 1, '{}', ?, ?)`,
      )
      .run(compJobId, projectId, wsMetaRowC2.workspace_db_id, wsMetaRowC2.workspace_db_id, runB, nowC, nowC);
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_job_attempts (
           job_id, attempt, reservation_id, executed, reservation_state, queued_at, initial_queue_ttl_ms, created_at, updated_at
         ) values (?, 1, ?, 0, 0, ?, 60000, ?, ?)`,
      )
      .run(compJobId, `wres:${compJobId}:a1:inv1`, nowC, nowC, nowC);
    server.hub.hubDb.exec(`
      create trigger trg_r22_fail_resume_cas
      before update of status on hub_worker_jobs
      when old.id = '${compJobId}' and new.status = 'queued'
      begin
        select raise(abort, 'WORKER_JOB_ATTEMPT_CONFLICT: simulated concurrent reassign');
      end;
    `);
    projApi.db.exec(`
      create trigger trg_r22_fail_comp_rel
      before delete on run_budget_reservations
      when old.worker_job_id = '${compJobId}'
      begin
        select raise(abort, 'TEMP_PROJ_DB_RELEASE_FAIL');
      end;
    `);
    try {
      const compRes = await rpcCall(server.url, ownerToken, 'worker.resumeJob', {
        jobId: compJobId,
      });
      expect(compRes.status).toBeGreaterThanOrEqual(400);
      expect(compRes.body.error?.message ?? '').toMatch(/WORKER_JOB_ATTEMPT_CONFLICT/u);
      // Production catch block enqueued durable orphan_release outbox AND reservation survived the transient failure!
      const orphanRes = projApi.db
        .prepare(`select id from run_budget_reservations where worker_job_id = ?`)
        .get(compJobId) as { id: string } | undefined;
      expect(orphanRes).toBeDefined();
      const orphanOutbox = server.hub.hubDb
        .prepare(`select idempotency_key, settled_at from hub_worker_budget_outbox where job_id = ? and source = 'release_reservation'`)
        .get(compJobId) as { idempotency_key: string; settled_at: string | null } | undefined;
      expect(orphanOutbox?.idempotency_key).toBe(`orphan_release:${orphanRes!.id}`);
      expect(orphanOutbox?.settled_at).toBeNull();
    } finally {
      server.hub.hubDb.exec(`drop trigger if exists trg_r22_fail_resume_cas`);
      projApi.db.exec(`drop trigger if exists trg_r22_fail_comp_rel`);
    }
    // Recover DB and flush outbox -> orphan reassignment reservation is durably released AND outbox settled!
    await server.hub.flushPendingBudgetOutboxStep(20);
    expect(
      projApi.db.prepare(`select id from run_budget_reservations where worker_job_id = ?`).get(compJobId),
    ).toBeUndefined();
    const settledOrphanOb = server.hub.hubDb
      .prepare(`select settled_at from hub_worker_budget_outbox where job_id = ? and source = 'release_reservation'`)
      .get(compJobId) as { settled_at: string | null } | undefined;
    expect(settledOrphanOb?.settled_at).toBeTruthy();
    server.hub.hubDb.prepare('delete from hub_worker_jobs where id = ?').run(compJobId);

    // Part C2d (R4-18): Legacy anomalous dual-slot Fact 1 recovery through PRODUCTION Fact 4 (`reconcileWritebackCrashStep`)
    // -> outbox -> permanent `run_budget_events` MUST settle as conservative unknown (`tokens_known=0, cost_known=0`)!
    const fact4DualCases: Array<{
      tag: string;
      topU: Record<string, unknown>;
      canonU: Record<string, unknown>;
    }> = [
      {
        tag: 'omit_vs_null',
        topU: { inputTokens: 50, outputTokens: 20, driver: 'mock' },
        canonU: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: null },
      },
      {
        tag: 'null_vs_omit',
        topU: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: null },
        canonU: { inputTokens: 50, outputTokens: 20, driver: 'mock' },
      },
      {
        tag: 'omit_vs_other',
        topU: { inputTokens: 50, outputTokens: 20, driver: 'mock' },
        canonU: { inputTokens: 50, outputTokens: 20, driver: 'mock', model: 'other-model' },
      },
    ];
    for (let dIdx = 0; dIdx < fact4DualCases.length; dIdx += 1) {
      const dc = fact4DualCases[dIdx]!;
      const dJobId = `wjob_f4_dual_${dc.tag}`;
      const dNodeId = `n_f4_dual_${dc.tag}`;
      const dRef = `refs/heads/tekon/${runB}/${dNodeId}`;
      git(repoDir, ['update-ref', dRef, head42]);
      projApi.db
        .prepare(
          `insert into nodes (
             id, run_id, phase_id, role, status, workspace, attempt_generation,
             node_order, gates, inputs, outputs, dependencies,
             branch_name, commit_sha, remote_base_sha, pending_writeback_job_id, created_at, updated_at
           ) values (?, ?, ?, 'r11-coder', 'running', 'worktree', 1, ?, '[]', '[]', '[]', '[]', ?, ?, ?, null, ?, ?)`,
        )
        .run(dNodeId, runB, phB.id, 60 + dIdx, `tekon/${runB}/${dNodeId}`, head42, baseHeadSha, nowC, nowC);
      expect(
        reserveRunBudgetSlot(projApi.db, {
          runId: runB,
          reservationId: `wres:${dJobId}:a1:inv1`,
          kind: 'worker_job',
          workerJobId: dJobId,
          workerAttempt: 1,
          invocationId: 'inv1',
          attemptUnits: 1,
          fanoutSlots: 1,
          driver: 'mock',
          model: 'mock-default',
        }).allowed,
      ).toBe(true);
      server.hub.hubDb
        .prepare(
          `insert into hub_worker_jobs (
             id, project_id, workspace_db_id, owner_workspace_db_id, run_id, node_id, job_kind, status, driver, requires_write,
             writeback_required, writeback_source_commit, writeback_attempt_generation,
             writeback_commit_state, writeback_target_ref, writeback_old_oid, writeback_new_oid,
             writeback_artifact_sha256, writeback_handoff_payload_json,
             assigned_worker_id, lease_id, dispatch_admitted,
             attempt, lease_expires_at, payload_json, created_at, updated_at
           ) values (?, ?, ?, ?, ?, ?, 'node_exec', 'running', 'mock', 1, 1, ?, 1, 'project_recorded', ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, '{}', ?, ?)`,
        )
        .run(
          dJobId,
          projectId,
          wsMetaRowC2.workspace_db_id,
          wsMetaRowC2.workspace_db_id,
          runB,
          dNodeId,
          baseHeadSha,
          dRef,
          '0'.repeat(40),
          head42,
          sha42,
          JSON.stringify({
            summary: `f4 dual ${dc.tag}`,
            artifactSizeBytes: 128,
            usage: dc.topU,
            canonicalResult: { summary: `f4 dual ${dc.tag}`, usage: dc.canonU },
          }),
          workerRow.id,
          `lease_f4_dual_${dc.tag}`,
          expiredIso,
          nowC,
          nowC,
        );
      const recDualF4 = await server.hub.reconcileWritebackCrashStep(20);
      expect(recDualF4.reconciled, `Fact 4 dual ${dc.tag}`).toBeGreaterThanOrEqual(1);
      await server.hub.flushPendingBudgetOutboxStep(20);
      const f4Ob = server.hub.hubDb
        .prepare(`select unknown_reason, settled_at from hub_worker_budget_outbox where idempotency_key = ?`)
        .get(`worker_job:${dJobId}:1:inv1`) as { unknown_reason: string | null; settled_at: string | null } | undefined;
      expect(f4Ob?.unknown_reason, `Fact 4 outbox ${dc.tag}`).toBe('INVALID_REPORTED_PRICING_IDENTITY');
      expect(f4Ob?.settled_at, `Fact 4 outbox settled ${dc.tag}`).toBeTruthy();
      const f4Ev = projApi.db
        .prepare(`select tokens, tokens_known, cost_known from run_budget_events where idempotency_key = ?`)
        .get(`worker_job:${dJobId}:1:inv1`) as
        | { tokens: number; tokens_known: number; cost_known: number }
        | undefined;
      expect(f4Ev, `Fact 4 ledger ${dc.tag}`).toEqual({
        tokens: 0,
        tokens_known: 0,
        cost_known: 0,
      });
    }

    // Part C3 (R4-21A): Atomic Hub-before-Workbench (already delivered!) AND concurrent Hub+Workbench dedup!
    const sessB = projApi.db
      .prepare('select id from sessions where run_id = ? limit 1')
      .get(runB) as { id: string };
    // Case 1: Hub ALREADY delivered notification (`delivered_at` stamped + `session_event_seq` set) ->
    // subsequent Workbench call MUST NOT insert a second event!
    const deliveredNotifId = `budget_trip:${runB}:v901`;
    projApi.db
      .prepare(
        `insert into run_budget_notifications (id, run_id, decision_version, trip_json, created_at, updated_at)
         values (?, ?, 901, '{}', ?, ?)`,
      )
      .run(deliveredNotifId, runB, nowC, nowC);
    const hubFirst = ensureBudgetTripSessionEvent(projApi.db, {
      runId: runB,
      sessionId: sessB.id,
      budgetNotificationId: deliveredNotifId,
    });
    expect(hubFirst.inserted).toBe(true);
    projApi.db
      .prepare('update run_budget_notifications set delivered_at = ? where id = ?')
      .run(nowC, deliveredNotifId);
    const wbAfterDelivered = ensureBudgetTripSessionEvent(projApi.db, {
      runId: runB,
      sessionId: sessB.id,
    });
    expect(wbAfterDelivered.inserted).toBe(false);
    expect(wbAfterDelivered.seq).toBe(hubFirst.seq);
    expect(
      (
        projApi.db
          .prepare(
            `select count(*) as cnt from session_events
             where session_id = ? and type = 'workflow/status'
               and json_extract(payload, '$.budgetNotificationId') = ?`,
          )
          .get(sessB.id, deliveredNotifId) as { cnt: number }
      ).cnt,
    ).toBe(1);

    // Case 2: Concurrent Hub + Workbench race on fresh notification -> EXACTLY 1 event inserted!
    const raceNotifId = `budget_trip:${runB}:v902`;
    projApi.db
      .prepare(
        `insert into run_budget_notifications (id, run_id, decision_version, trip_json, created_at, updated_at)
         values (?, ?, 902, '{}', ?, ?)`,
      )
      .run(raceNotifId, runB, nowC, nowC);
    const [rHub, rWb] = await Promise.all([
      Promise.resolve().then(() =>
        ensureBudgetTripSessionEvent(projApi.db, {
          runId: runB,
          sessionId: sessB.id,
          budgetNotificationId: raceNotifId,
        }),
      ),
      Promise.resolve().then(() =>
        ensureBudgetTripSessionEvent(projApi.db, {
          runId: runB,
          sessionId: sessB.id,
        }),
      ),
    ]);
    expect([rHub.inserted, rWb.inserted].filter(Boolean).length).toBe(1);
    expect(rHub.seq).toBe(rWb.seq);
    expect(
      (
        projApi.db
          .prepare(
            `select count(*) as cnt from session_events
             where session_id = ? and type = 'workflow/status'
               and json_extract(payload, '$.budgetNotificationId') = ?`,
          )
          .get(sessB.id, raceNotifId) as { cnt: number }
      ).cnt,
    ).toBe(1);

    // Part D (R4-22 22-D): Real cross-process active WIP pull lock vs sweeper race!
    // Spawn a real live child OS process holding a WIP lock past TTL -> sweeper MUST NOT steal it while alive ->
    // SIGKILL the child -> sweeper MUST immediately reconcile & release the lock!
    const wipJobId = 'wjob_xproc_wip';
    const wipBranchRef = `refs/heads/tekon/wip/${runB}/n_xproc_wip`;
    git(repoDir, ['update-ref', wipBranchRef, head42]);
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_jobs (
           id, project_id, run_id, node_id, job_kind, status, driver, requires_write,
           writeback_required, writeback_source_commit, attempt, payload_json, created_at, updated_at
         ) values (?, ?, ?, 'n_5pt_1', 'node_exec', 'failed', 'mock', 1, 1, ?, 1, '{}', ?, ?)`,
      )
      .run(wipJobId, projectId, runB, baseHeadSha, nowC, nowC);
    const wipReadyFile = join(makeTmpDir('tekon-xproc-wip-'), 'held');
    const holderChild = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import { writeFileSync } from 'node:fs';
        import { acquireWorkerJobWipPullLock, openHubDatabase } from ${JSON.stringify(coreDistPath)};
        const db = openHubDatabase({ dbPath: ${JSON.stringify(hubDbPath)} });
        acquireWorkerJobWipPullLock(db, {
          jobId: ${JSON.stringify(wipJobId)},
          expectedAttempt: 1,
          expectedWorkerId: null,
          lockId: 'wip_xproc_lock_1',
          ownerPid: process.pid,
          ttlMs: 400,
          targetRef: ${JSON.stringify(wipBranchRef)},
          oldOid: ${JSON.stringify('0'.repeat(40))},
          newOid: ${JSON.stringify(head42)},
          artifactId: 'wart_xproc',
        });
        db.close();
        writeFileSync(${JSON.stringify(wipReadyFile)}, String(process.pid));
        setInterval(() => {}, 1000);
        `,
      ],
      { stdio: 'ignore' },
    );
    try {
      const wDeadline = Date.now() + 5_000;
      while (!existsSync(wipReadyFile) && Date.now() < wDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(existsSync(wipReadyFile)).toBe(true);
      // Force lock TTL into the past while holder child process is STILL ALIVE -> sweeper MUST NOT steal it!
      server.hub.hubDb
        .prepare(`update hub_worker_jobs set wip_pull_lock_expires_at = ? where id = ?`)
        .run(new Date(Date.now() - 5_000).toISOString(), wipJobId);
      const whileAlive = await reconcileStaleWipPullLock(server.hub.hubDb, {
        jobId: wipJobId,
        repoPath: repoDir,
        projDb: projApi.db,
      });
      expect(whileAlive).toEqual({ reconciled: false });
      expect(getWorkerJob(server.hub.hubDb, wipJobId)!.wipPullLockId).toBe('wip_xproc_lock_1');
      // Now SIGKILL the holder child process and wait for OS exit -> sweeper MUST reconcile immediately!
      const childExited = new Promise<void>((res) => holderChild.once('exit', () => res()));
      holderChild.kill('SIGKILL');
      await childExited;
      const afterKill = await reconcileStaleWipPullLock(server.hub.hubDb, {
        jobId: wipJobId,
        repoPath: repoDir,
        projDb: projApi.db,
      });
      expect(afterKill).toEqual({ reconciled: true, outcome: 'landed' });
      expect(getWorkerJob(server.hub.hubDb, wipJobId)!.wipPullLockId).toBeNull();
    } finally {
      try {
        holderChild.kill('SIGKILL');
      } catch {
        // ignore
      }
    }

    // Part C4 (R4-13 + NEW-02):
    // (a) Production Web `worker.pullWip` post-land audit failure MUST NOT write contradictory `writeback_rejected`!
    //     Preserves lock as `alive === false` -> recovers cleanly to 1 `wip_pulled` and 0 `writeback_rejected`!
    // (b) Production Web sweeper (`sweepOrphanedWritebackLocksStep`) MUST fail-closed when project fingerprint/API fails
    //     even while repo dir is still accessible -> preserves Hub WIP lock & project node lock -> recovers when fixed!
    const postLandJobId = 'wjob_r19_postland';
    const postLandNodeId = 'n_r19_postland';
    projApi.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, role, status, workspace, attempt_generation,
           node_order, gates, inputs, outputs, dependencies, pending_writeback_job_id, created_at, updated_at
         ) values (?, ?, ?, 'r11-coder', 'running', 'worktree', 1, 77, '[]', '[]', '[]', '[]', null, ?, ?)`,
      )
      .run(postLandNodeId, runB, phB.id, nowC, nowC);
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_jobs (
           id, project_id, run_id, node_id, job_kind, status, driver, requires_write,
           writeback_required, writeback_source_commit, writeback_attempt_generation,
           assigned_worker_id, attempt, payload_json, created_at, updated_at
         ) values (?, ?, ?, ?, 'node_exec', 'failed', 'mock', 1, 1, ?, 1, ?, 1, '{}', ?, ?)`,
      )
      .run(postLandJobId, projectId, runB, postLandNodeId, baseHeadSha, workerRow.id, nowC, nowC);
    const plArtId = 'wart_r19_postland';
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_artifacts (
           id, job_id, worker_id, attempt, kind, filename, mime_type, sha256, size_bytes,
           storage_path, wip, base_commit, head_commit, created_at
         ) values (?, ?, ?, 1, 'git_bundle', 'wip.bundle', 'application/x-git-bundle', ?, ?, ?, 1, ?, ?, ?)`,
      )
      .run(
        plArtId,
        postLandJobId,
        workerRow.id,
        sha42,
        readFileSync(incBundlePath).byteLength,
        incBundlePath,
        baseHeadSha,
        head42,
        nowC,
      );
    server.hub.hubDb.exec(`
      create trigger trg_r19_web_postland_aud_ignore
      before insert on hub_audit_events
      when new.type = 'hub.worker.wip_pulled' and new.payload like '%${postLandJobId}%'
      begin
        select raise(ignore);
      end;
    `);
    try {
      const plRes = await rpcCall(server.url, ownerToken, 'worker.pullWip', {
        jobId: postLandJobId,
      });
      expect(plRes.status).toBeGreaterThanOrEqual(400);
      const plJobAfterFail = getWorkerJob(server.hub.hubDb, postLandJobId)!;
      expect(plJobAfterFail.wipPullLockId).toBeTruthy();
      expect(
        (
          server.hub.hubDb
            .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
            .get(`%${postLandJobId}%`) as { cnt: number }
        ).cnt,
      ).toBe(0);
      // MUST NOT emit contradictory `writeback_rejected` after Git already landed!
      expect(
        (
          server.hub.hubDb
            .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.writeback_rejected' and payload like ?`)
            .get(`%${postLandJobId}%`) as { cnt: number }
        ).cnt,
      ).toBe(0);
    } finally {
      server.hub.hubDb.exec(`drop trigger if exists trg_r19_web_postland_aud_ignore`);
    }
    // Same live Hub sweeper recovers cleanly -> lock cleared, 1 `wip_pulled`, 0 `writeback_rejected`!
    await server.hub.sweepOrphanedWritebackLocksStep();
    expect(getWorkerJob(server.hub.hubDb, postLandJobId)!.wipPullLockId).toBeNull();
    expect(
      (
        server.hub.hubDb
          .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
          .get(`%${postLandJobId}%`) as { cnt: number }
      ).cnt,
    ).toBe(1);
    expect(
      (
        server.hub.hubDb
          .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.writeback_rejected' and payload like ?`)
          .get(`%${postLandJobId}%`) as { cnt: number }
      ).cnt,
    ).toBe(0);

    // (b) Production Web sweeper when project API/identity fails (while repo dir stays accessible!) MUST NOT consume Hub WIP lock!
    const sweepFailJobId = 'wjob_r19_sweep_proj_fail';
    const sweepFailLock = 'wip_r19_sweep_proj_fail';
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_jobs (
           id, project_id, run_id, node_id, job_kind, status, driver, requires_write,
           writeback_required, writeback_source_commit, attempt,
           wip_pull_lock_id, wip_pull_lock_expires_at, wip_pull_owner_pid,
           wip_pull_target_ref, wip_pull_old_oid, wip_pull_new_oid, wip_pull_artifact_id,
           payload_json, created_at, updated_at
         ) values (?, ?, ?, ?, 'node_exec', 'failed', 'mock', 1, 1, ?, 1, ?, ?, 0, ?, ?, ?, ?, '{}', ?, ?)`,
      )
      .run(
        sweepFailJobId,
        projectId,
        runB,
        postLandNodeId,
        baseHeadSha,
        sweepFailLock,
        expiredIso,
        wipBranchRef,
        '0'.repeat(40),
        head42,
        plArtId,
        nowC,
        nowC,
      );
    projApi.db
      .prepare(`update nodes set pending_writeback_job_id = ? where id = ? and run_id = ?`)
      .run(`wip_pull:${sweepFailJobId}:${sweepFailLock}`, postLandNodeId, runB);
    const origFpRow = server.hub.hubDb
      .prepare('select git_fingerprint from hub_projects where id = ?')
      .get(projectId) as { git_fingerprint: string | null };
    // Break project identity so `resolveProjectApi` throws while repoDir on disk is still readable!
    server.hub.hubDb
      .prepare(`update hub_projects set git_fingerprint = '0000000000000000000000000000000000000000' where id = ?`)
      .run(projectId);
    const readPostLandNodeLock = () => {
      const checkDb = openTekonDatabase({ filename: projDbPath });
      try {
        return (
          checkDb
            .prepare(`select pending_writeback_job_id from nodes where id = ? and run_id = ?`)
            .get(postLandNodeId, runB) as { pending_writeback_job_id: string | null }
        ).pending_writeback_job_id;
      } finally {
        checkDb.close();
      }
    };
    try {
      // Explicitly evict cached project API via `getProjectApi` under fingerprint mismatch AND verify old DB closed!
      await expect(server.hub.getProjectApi(projectId)).rejects.toThrow(/REPO_MISMATCH/u);
      expect(projApi.db.open).toBe(false);
      await server.hub.sweepOrphanedWritebackLocksStep();
      // MUST fail-closed: Hub lock preserved, project node lock preserved, 0 `wip_pulled` audits!
      expect(getWorkerJob(server.hub.hubDb, sweepFailJobId)!.wipPullLockId).toBe(sweepFailLock);
      expect(readPostLandNodeLock()).toBe(`wip_pull:${sweepFailJobId}:${sweepFailLock}`);
      expect(
        (
          server.hub.hubDb
            .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
            .get(`%${sweepFailJobId}%`) as { cnt: number }
        ).cnt,
      ).toBe(0);
    } finally {
      server.hub.hubDb
        .prepare('update hub_projects set git_fingerprint = ? where id = ?')
        .run(origFpRow.git_fingerprint, projectId);
    }
    // Now the project is VERIFIED UNCACHED (`projApi.db.open === false`!).
    // Add a `queued` job on the same project so `sweepCancelledRunWorkerJobsStep` genuinely scans it,
    // move `.tekon/tekon.sqlite` aside, and run MULTIPLE production sweepers back-to-back:
    //   1) `sweepOrphanedWritebackLocksStep()`
    //   2) `sweepCancelledRunWorkerJobsStep()` (would auto-create empty DB if reverted to unguarded resolveProjectApi!)
    //   3) `sweepOrphanedWritebackLocksStep()` (would consume Hub lock against empty DB if #2 created one!)
    // Also prove OS-kernel `openTekonDatabase({ filename, fileMustExist: true })` NEVER creates a missing DB file!
    const queuedCompanionJobId = 'wjob_r20_queued_companion';
    server.hub.hubDb
      .prepare(
        `insert into hub_worker_jobs (
           id, project_id, run_id, node_id, job_kind, status, driver, requires_write,
           writeback_required, attempt, payload_json, created_at, updated_at
         ) values (?, ?, ?, ?, 'node_exec', 'queued', 'mock', 0, 0, 1, '{}', ?, ?)`,
      )
      .run(queuedCompanionJobId, projectId, runB, postLandNodeId, nowC, nowC);
    const projDbBakPath = `${projDbPath}.r20bak`;
    renameSync(projDbPath, projDbBakPath);
    try {
      expect(() =>
        openTekonDatabase({ filename: projDbPath, fileMustExist: true }),
      ).toThrow();
      expect(existsSync(projDbPath)).toBe(false);
      await server.hub.sweepOrphanedWritebackLocksStep();
      await server.hub.sweepCancelledRunWorkerJobsStep();
      await server.hub.sweepOrphanedWritebackLocksStep();
      expect(existsSync(projDbPath)).toBe(false);
      expect(getWorkerJob(server.hub.hubDb, sweepFailJobId)!.wipPullLockId).toBe(sweepFailLock);
      expect(
        (
          server.hub.hubDb
            .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
            .get(`%${sweepFailJobId}%`) as { cnt: number }
        ).cnt,
      ).toBe(0);
    } finally {
      if (existsSync(projDbBakPath)) {
        if (existsSync(projDbPath)) rmSync(projDbPath, { force: true });
        renameSync(projDbBakPath, projDbPath);
      }
      server.hub.hubDb.prepare('delete from hub_worker_jobs where id = ?').run(queuedCompanionJobId);
    }
    // Restore DB -> sweeper clears BOTH project node lock & Hub lock and writes EXACTLY 1 audit!
    await server.hub.sweepOrphanedWritebackLocksStep();
    expect(getWorkerJob(server.hub.hubDb, sweepFailJobId)!.wipPullLockId).toBeNull();
    expect(readPostLandNodeLock()).toBeNull();
    expect(
      (
        server.hub.hubDb
          .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
          .get(`%${sweepFailJobId}%`) as { cnt: number }
      ).cnt,
    ).toBe(1);

    // Part C4(c) (NEW-02 deterministic TOCTOU regression):
    // Move `.tekon/tekon.sqlite` aside AFTER `assertRegisteredProjectRepoIdentity`, `refreshHubProjectStatus`,
    // `mountProject` `existsSync`, AND `assertProjectDatabaseExists` ALL succeed — 0 nanoseconds before
    // `openTekonDatabase` inside `createApiCaller`! Proves `root.ts` forwards `fileMustExist: true` end-to-end
    // (removing `fileMustExist` in `root.ts` IMMEDIATELY causes this test to fail!).
    const toctouBaseDir = makeTmpDir('tekon-r22-toctou-base-');
    const toctouHome = makeTmpDir('tekon-r22-toctou-home-');
    const toctouRepoInit = initGitProject();
    const toctouRepo = toctouRepoInit.repo;
    const toctouHeadSha = toctouRepoInit.headSha;
    const toctouWipRef = 'refs/heads/tekon/wip/run_toctou/n_toctou';
    git(toctouRepo, ['update-ref', toctouWipRef, toctouHeadSha]);
    // Bootstrap `.tekon/tekon.sqlite` on `toctouRepo` cleanly and plant a real project node WIP lock
    const toctouSeedHub = await createHubManager({
      defaultProjectRoot: toctouRepo,
      userHome: toctouHome,
    });
    const toctouProjId = toctouSeedHub.defaultProjectId;
    const toctouJobId = 'wjob_r22_toctou';
    const toctouLockId = 'wip_r22_toctou';
    const toctouProjDbPath = join(realpathSync(toctouRepo), '.tekon', 'tekon.sqlite');
    try {
      const tApi = await toctouSeedHub.getProjectApi(toctouProjId);
      tApi.db
        .prepare(
          `insert or ignore into projects (id, name, repo_path, created_at)
           values (?, 'toctou', ?, ?)`,
        )
        .run(toctouProjId, realpathSync(toctouRepo), nowC);
      tApi.db
        .prepare(
          `insert or ignore into demands (id, title, body, created_at)
           values ('dem_toctou', 'toctou', 'toctou', ?)`,
        )
        .run(nowC);
      tApi.db
        .prepare(
          `insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at)
           values ('run_toctou', ?, 'dem_toctou', 'running', ?, ?)`,
        )
        .run(toctouProjId, nowC, nowC);
      tApi.db
        .prepare(
          `insert into phases (id, run_id, name, phase_order, status, created_at, updated_at)
           values ('ph_toctou', 'run_toctou', 'impl', 0, 'running', ?, ?)`,
        )
        .run(nowC, nowC);
      tApi.db
        .prepare(
          `insert into nodes (
             id, run_id, phase_id, role, status, workspace, attempt_generation,
             node_order, gates, inputs, outputs, dependencies, pending_writeback_job_id, created_at, updated_at
           ) values ('n_toctou', 'run_toctou', 'ph_toctou', 'coder', 'running', 'worktree', 1, 0, '[]', '[]', '[]', '[]', ?, ?, ?)`,
        )
        .run(`wip_pull:${toctouJobId}:${toctouLockId}`, nowC, nowC);
      toctouSeedHub.hubDb
        .prepare(
          `insert into hub_worker_jobs (
             id, project_id, run_id, node_id, job_kind, status, driver, requires_write,
             writeback_required, writeback_source_commit, attempt,
             wip_pull_lock_id, wip_pull_lock_expires_at, wip_pull_owner_pid,
             wip_pull_target_ref, wip_pull_old_oid, wip_pull_new_oid, wip_pull_artifact_id,
             payload_json, created_at, updated_at
           ) values (?, ?, 'run_toctou', 'n_toctou', 'node_exec', 'failed', 'mock', 1, 1, ?, 1, ?, ?, 0, ?, ?, ?, 'wart_toctou', '{}', ?, ?)`,
        )
        .run(
          toctouJobId,
          toctouProjId,
          toctouHeadSha,
          toctouLockId,
          expiredIso,
          toctouWipRef,
          '0'.repeat(40),
          toctouHeadSha,
          nowC,
          nowC,
        );
    } finally {
      await toctouSeedHub.close();
    }
    // Now start a fresh Hub mounted on `toctouBaseDir` (so `toctouProjId` is NEVER cached!) with `onBeforeOpenProjectDb`
    // that moves `toctouProjDbPath` aside at the EXACT instant right before `openTekonDatabase`!
    const toctouBakPath = `${toctouProjDbPath}.toctou_bak`;
    let toctouFired = false;
    const toctouHub = await createHubManager({
      defaultProjectRoot: toctouBaseDir,
      userHome: toctouHome,
      onBeforeOpenProjectDb: (dbPath) => {
        if (!toctouFired && dbPath === toctouProjDbPath && existsSync(toctouProjDbPath)) {
          toctouFired = true;
          renameSync(toctouProjDbPath, toctouBakPath);
        }
      },
    });
    try {
      await toctouHub.sweepOrphanedWritebackLocksStep();
      expect(toctouFired).toBe(true);
      // MUST NOT create an empty `tekon.sqlite`, MUST preserve Hub WIP lock & 0 `wip_pulled` audits!
      expect(existsSync(toctouProjDbPath)).toBe(false);
      expect(getWorkerJob(toctouHub.hubDb, toctouJobId)!.wipPullLockId).toBe(toctouLockId);
      expect(
        (
          toctouHub.hubDb
            .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
            .get(`%${toctouJobId}%`) as { cnt: number }
        ).cnt,
      ).toBe(0);
      // Restore original DB -> next sweeper clears BOTH Hub WIP lock and original project node lock & writes 1 audit!
      renameSync(toctouBakPath, toctouProjDbPath);
      await toctouHub.sweepOrphanedWritebackLocksStep();
      expect(getWorkerJob(toctouHub.hubDb, toctouJobId)!.wipPullLockId).toBeNull();
      const tChkDb = openTekonDatabase({ filename: toctouProjDbPath });
      try {
        const nRow = tChkDb
          .prepare(`select pending_writeback_job_id from nodes where id = 'n_toctou' and run_id = 'run_toctou'`)
          .get() as { pending_writeback_job_id: string | null };
        expect(nRow.pending_writeback_job_id).toBeNull();
      } finally {
        tChkDb.close();
      }
      expect(
        (
          toctouHub.hubDb
            .prepare(`select count(*) as cnt from hub_audit_events where type = 'hub.worker.wip_pulled' and payload like ?`)
            .get(`%${toctouJobId}%`) as { cnt: number }
        ).cnt,
      ).toBe(1);

      // Part C4(d) (Non-Git default project `proj_default` survival across ALL background sweepers!):
      // `toctouBaseDir` has NO `.git`, so it mounted as unregistered `proj_default`.
      // Wait past startup sweeper delay (350ms) + explicitly run all background sweepers ->
      // foreground `getProjectApi()` MUST remain open & healthy (never evicted with PROJECT_NOT_FOUND)!
      await new Promise((r) => setTimeout(r, 350));
      await toctouHub.flushPendingBudgetNotificationsStep();
      await toctouHub.sweepOrphanedWritebackLocksStep();
      await toctouHub.sweepCancelledRunWorkerJobsStep();
      const nonGitApi = await toctouHub.getProjectApi();
      expect(nonGitApi.db.open).toBe(true);
    } finally {
      if (existsSync(toctouBakPath)) {
        if (existsSync(toctouProjDbPath)) rmSync(toctouProjDbPath, { force: true });
        renameSync(toctouBakPath, toctouProjDbPath);
      }
      await toctouHub.close();
    }
  }, 60_000);
});
