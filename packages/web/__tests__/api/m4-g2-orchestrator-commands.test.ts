import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';
import {
  addHubProject,
  cancelWorkerJob,
  commitEngineWorkerJobAnchor,
  createExternalHandoffManager,
  createOwnerLocalPrincipal,
  createOwnerSessionPrincipal,
  createProviderAdapterResolver,
  createWorkbenchRuntime,
  createWorkerEnrollment,
  createWriteQueue,
  enqueueEngineWorkerJob,
  enqueueOrchestratorOutboxInTx,
  enqueueWorkerJob,
  flushOrchestratorPostCommitOutbox,
  freezeQueuedWorkerJobsForRun,
  FROZEN_NO_DEADLINE_SENTINEL,
  getProjectWorkspaceDbId,
  issueScopedToken,
  listHubAuditEvents,
  markWorkerJobWritebackRolledBack,
  migrateDatabase,
  openTekonDatabase,
  rebindHubProjectPath,
  redeemWorkerEnrollment,
  removeHubProject,
  requeueUnstartedLeasedJobForQuestionInTx,
  sweepExpiredWorkerLeases,
  unfreezeQueuedWorkerJobsForRun,
  verifyHubAuditChain,
  verifyRunAuditChainSync,
  withProjectLifecycleLock,
} from '@tekon/core';

import { createWebServer, type RunningWebServer } from '../../src/server/http.js';
import { ORCHESTRATOR_RPC_WHITELIST } from '../../src/server/hub-auth.js';
import { procedureSpecs } from '../../src/shared/rpc-contract.js';

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tekon Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  mkdirSync(join(dir, '.tekon'), { recursive: true });
  const db = openTekonDatabase({ filename: join(dir, '.tekon', 'tekon.sqlite') });
  migrateDatabase(db);
  db.close();
}

function seedDynamicRunInDb(
  repoPath: string,
  projectId: string,
  opts: {
    runId?: string;
    status?: string;
    blueprintStatus?: string | null;
    budget?: Record<string, unknown> | null;
  } = {},
): string {
  const db = openTekonDatabase({ filename: join(repoPath, '.tekon', 'tekon.sqlite') });
  try {
    const now = new Date().toISOString();
    const runId = opts.runId ?? 'run_http_1';
    db.prepare(
      'insert or ignore into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)',
    ).run(projectId, 'Repo', repoPath, now);
    db.prepare(
      `insert into demands (id, title, body, source, created_at)
       values (?, 'Demo Demand', 'Implement feature', 'workbench', ?)`,
    ).run(`dem_${runId}`, now);
    db.prepare(
      `insert into workflow_instances (
         id, project_id, demand_id, status, kind, mode,
         blueprint_status, decision_version, planning_generation,
         budget_json, created_at, updated_at
       ) values (?, ?, ?, ?, 'workflow', 'dynamic', ?, 1, 1, ?, ?, ?)`,
    ).run(
      runId,
      projectId,
      `dem_${runId}`,
      opts.status ?? 'running',
      opts.blueprintStatus ?? 'planning',
      opts.budget ? JSON.stringify(opts.budget) : null,
      now,
      now,
    );
    db.prepare(
      `insert or ignore into phases (id, run_id, name, status, phase_order, created_at, updated_at)
       values (?, ?, 'main', 'pending', 1, ?, ?)`,
    ).run(`phase_${runId}_main`, runId, now, now);
    return runId;
  } finally {
    db.close();
  }
}

describe('M4-G2 Wave 4: HTTP API Principal Isolation, Audit Matrix, Zero-Mount Query & Remote Question Hold', () => {
  const dirs: string[] = [];
  const servers: RunningWebServer[] = [];

  const makeTmp = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await srv.close();
    }
    for (const d of dirs.splice(0)) {
      rmSync(d, { force: true, recursive: true });
    }
  });

  it('enforces default-deny across all HTTP entrypoints, 3-slot conflicts, zero-mount queryStatus, and complete Hub audit trail', async () => {
    const fakeHome = makeTmp('tekon-g2-home-');
    const repoA = makeTmp('tekon-g2-repo-a-');
    const repoB = makeTmp('tekon-g2-repo-b-');
    initGitRepo(repoA);
    initGitRepo(repoB);

    const server = await createWebServer({
      projectRoot: repoA,
      port: 0,
      userHome: fakeHome,
    });
    servers.push(server);
    await server.listen();

    const projAId = server.hub.defaultProjectId;
    // Wait past the 100ms Hub startup background sweep so projB is registered unmounted cleanly
    await new Promise((r) => setTimeout(r, 150));
    const projB = addHubProject(server.hub.hubDb, { repoPath: repoB, name: 'Repo B' });
    const runBId = seedDynamicRunInDb(repoB, projB.id, { runId: 'run_unmounted_b' });

    const ownerSession = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'Owner UI',
      projectIds: ['*'],
    });
    const readOnlyToken = issueScopedToken(server.hub.hubDb, {
      label: 'ReadOnly User',
      scopes: ['read'],
      projectIds: [projAId],
      issuer: ownerSession.principal,
    });
    const projAdminToken = issueScopedToken(server.hub.hubDb, {
      label: 'Project Admin',
      scopes: ['read', 'operate', 'approve', 'admin'],
      projectIds: [projAId],
      issuer: ownerSession.principal,
    });

    const rpc = async (
      path: string,
      input: unknown,
      token?: string,
      extraHeaders?: Record<string, string>,
      projectId?: string,
    ) => {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(extraHeaders ?? {}),
      };
      return fetch(`${server.url}/api/rpc`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ path, input, ...(projectId ? { projectId } : {}) }),
      });
    };

    // 1. Issue orchestrator token for projA & projB (Hub Owner only!)
    const badWildcard = await rpc(
      'orchestratorAdmin.issueToken',
      { label: 'bad', projectIds: ['*'] },
      ownerSession.plaintextToken,
    );
    expect(badWildcard.status).toBe(400);

    const nonOwnerIssue = await rpc(
      'orchestratorAdmin.issueToken',
      { label: 'forbidden', projectIds: [projAId] },
      projAdminToken.plaintextToken,
    );
    expect(nonOwnerIssue.status).toBe(403);

    const issuedRes = await rpc(
      'orchestratorAdmin.issueToken',
      { label: 'Neon Orch', projectIds: [projB.id], ttlDays: 7 },
      ownerSession.plaintextToken,
    );
    expect(issuedRes.status).toBe(200);
    const issuedBody = (await issuedRes.json()) as {
      result: { principal: { id: string; kind: string }; token: string };
    };
    const orchToken = issuedBody.result.token;
    const orchPrincipalId = issuedBody.result.principal.id;
    expect(orchToken.startsWith('tko_')).toBe(true);
    expect(issuedBody.result.principal.kind).toBe('orchestrator');

    // Project admin listing generic tokens MUST NOT see orchestrator principals
    const genericListRes = await rpc('token.list', {}, projAdminToken.plaintextToken);
    expect(genericListRes.status).toBe(200);
    const genericListBody = (await genericListRes.json()) as {
      result: { principals: Array<{ id: string; kind: string }> };
    };
    expect(genericListBody.result.principals.some((p) => p.kind === 'orchestrator')).toBe(false);

    // 2. Non-orchestrator calling orchestrator.* MUST fail 403 ORCHESTRATOR_PRINCIPAL_REQUIRED
    const ownerCallingOrch = await rpc(
      'orchestrator.queryStatus',
      { runId: runBId, idempotencyKey: 'owner_try_0001', expectedDecisionVersion: null },
      ownerSession.plaintextToken,
      undefined,
      projB.id,
    );
    expect(ownerCallingOrch.status).toBe(403);

    // 3. ZERO-MOUNT orchestrator.queryStatus on unmounted projB MUST NOT mount projB!
    expect(server.hub.getMountedProjectApi(projB.id)).toBeNull();
    const qRes = await rpc(
      'orchestrator.queryStatus',
      { runId: runBId, idempotencyKey: 'zero_mount_q01', expectedDecisionVersion: null },
      orchToken,
      undefined,
      projB.id,
    );
    expect(qRes.status).toBe(200);
    expect(server.hub.getMountedProjectApi(projB.id)).toBeNull();
    const qBody = (await qRes.json()) as {
      result: { commandId: string; replayed: boolean; projection: { run: { runId: string } } };
    };
    expect(qBody.result.replayed).toBe(false);
    expect(qBody.result.projection.run.runId).toBe(runBId);

    // 4. Orchestrator default-deny across ALL non-whitelisted RPCs & non-RPC HTTP endpoints!
    for (const forbiddenRpc of [
      'task.create',
      'task.confirmBlueprint',
      'task.approveCheckpoint',
      'task.answerQuestion',
      'delivery.createPr',
      'orchestratorAdmin.listTokens',
      'project.health',
      'nonexistent.rpc',
    ]) {
      const r = await rpc(forbiddenRpc, {}, orchToken, undefined, projB.id);
      expect(r.status).toBe(403);
    }

    // Cross-project denial (orchToken is only bound to projB, NOT projA!)
    const crossProj = await rpc(
      'orchestrator.queryStatus',
      { runId: 'run_any', idempotencyKey: 'cross_proj_0001', expectedDecisionVersion: null },
      orchToken,
      undefined,
      projAId,
    );
    expect(crossProj.status).toBe(403);

    // Query-string token denial (400) + audit
    const qsRes = await fetch(`${server.url}/api/rpc?token=${encodeURIComponent(orchToken)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'orchestrator.queryStatus' }),
    });
    expect(qsRes.status).toBe(400);

    // /api/hub/ping with orchestrator header -> 403 (while anonymous stays 200)
    expect((await fetch(`${server.url}/api/hub/ping`)).status).toBe(200);
    expect(
      (
        await fetch(`${server.url}/api/hub/ping`, {
          headers: { authorization: `Bearer ${orchToken}` },
        })
      ).status,
    ).toBe(403);

    // /api/pair/redeem & /api/worker/enroll & /api/worker/poll with orchestrator header -> 403
    expect(
      (
        await fetch(`${server.url}/api/pair/redeem`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${orchToken}` },
          body: JSON.stringify({ code: 'abc' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${server.url}/api/worker/enroll`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${orchToken}` },
          body: JSON.stringify({ code: 'wrk_test' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${server.url}/api/worker/poll`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${orchToken}` },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);

    // Session SSE & Workspace SSE with orchestrator header -> 403
    expect(
      (
        await fetch(`${server.url}/api/sessions/s1/events`, {
          headers: { authorization: `Bearer ${orchToken}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${server.url}/api/workspaces/w1/summary/events`, {
          headers: { authorization: `Bearer ${orchToken}` },
        })
      ).status,
    ).toBe(403);

    // 3-slot conflict (Authorization vs X-Session-Token) -> 401 CONFLICTING_AUTH_TOKENS
    const conflictRes = await rpc(
      'orchestrator.queryStatus',
      { runId: runBId, idempotencyKey: 'conflict_hdr_01', expectedDecisionVersion: null },
      orchToken,
      { 'x-session-token': ownerSession.plaintextToken },
      projB.id,
    );
    expect(conflictRes.status).toBe(401);

    // Cross-origin with body.input.token = orchToken -> rejected (400/403) + ORIGIN_REJECTED audited!
    const originRes = await rpc(
      'project.health',
      { token: orchToken },
      undefined,
      { origin: 'https://evil.example' },
      projB.id,
    );
    expect([400, 403]).toContain(originRes.status);

    // Read-only human cannot answer questions (403)
    const roAnswer = await rpc(
      'task.answerQuestion',
      { runId: 'r1', questionId: 'q1', answerText: 'hi' },
      readOnlyToken.plaintextToken,
      undefined,
      projAId,
    );
    expect(roAnswer.status).toBe(403);

    // 5. Revoke orchestrator token -> immediate 401 TOKEN_REVOKED + audited!
    const revRes = await rpc(
      'orchestratorAdmin.revokeToken',
      { principalId: orchPrincipalId },
      ownerSession.plaintextToken,
    );
    expect(revRes.status).toBe(200);
    const afterRevRes = await rpc(
      'orchestrator.queryStatus',
      { runId: runBId, idempotencyKey: 'after_rev_0001', expectedDecisionVersion: null },
      orchToken,
      undefined,
      projB.id,
    );
    expect(afterRevRes.status).toBe(401);

    // 6. Verify paginated Hub audit log & cryptographic chain integrity
    const auditPageRes = await rpc(
      'orchestratorAdmin.listAudit',
      { principalId: orchPrincipalId, limit: 10 },
      ownerSession.plaintextToken,
    );
    expect(auditPageRes.status).toBe(200);
    const auditPage = (await auditPageRes.json()) as {
      result: { events: Array<{ type: string; payload: { reasonCode?: string } }>; nextCursor: unknown };
    };
    expect(auditPage.result.events.length).toBe(10);
    expect(auditPage.result.nextCursor).not.toBeNull();
    // Ensure ALL denied events recorded without leaking plaintext token
    const allAuditRes = await rpc(
      'orchestratorAdmin.listAudit',
      { principalId: orchPrincipalId, limit: 100 },
      ownerSession.plaintextToken,
    );
    const allAudit = (await allAuditRes.json()) as {
      result: { events: Array<{ type: string; payload: Record<string, unknown> }> };
    };
    const deniedEvents = allAudit.result.events.filter((e) => e.type === 'hub.orchestrator.denied');
    // AC-02: Verify per-endpoint denied audit records with exact reasonCode + targetPath (not a loose set!)
    expect(
      deniedEvents.some(
        (e) =>
          e.payload.reasonCode === 'QUERY_TOKEN_FORBIDDEN' &&
          String(e.payload.targetPath ?? '').includes('/api/rpc'),
      ),
    ).toBe(true);
    expect(
      deniedEvents.some(
        (e) =>
          e.payload.reasonCode === 'ORCHESTRATOR_RPC_FORBIDDEN' &&
          String(e.payload.targetPath ?? '').includes('task.create'),
      ),
    ).toBe(true);
    expect(
      deniedEvents.some(
        (e) =>
          e.payload.reasonCode === 'ORCHESTRATOR_ENDPOINT_FORBIDDEN' &&
          String(e.payload.targetPath ?? '').includes('/api/hub/ping'),
      ),
    ).toBe(true);
    expect(
      deniedEvents.some(
        (e) =>
          e.payload.reasonCode === 'ORCHESTRATOR_WORKER_ENDPOINT_FORBIDDEN' &&
          String(e.payload.targetPath ?? '').includes('/api/worker/poll'),
      ),
    ).toBe(true);
    expect(
      deniedEvents.some(
        (e) =>
          e.payload.reasonCode === 'ORCHESTRATOR_SSE_FORBIDDEN' &&
          String(e.payload.targetPath ?? '').includes('/events'),
      ),
    ).toBe(true);
    expect(
      deniedEvents.some(
        (e) =>
          e.payload.reasonCode === 'CONFLICTING_AUTH_TOKENS' &&
          String(e.payload.targetPath ?? '') === 'orchestrator.queryStatus',
      ),
    ).toBe(true);
    expect(
      deniedEvents.some(
        (e) =>
          e.payload.reasonCode === 'ORIGIN_REJECTED' &&
          String(e.payload.targetPath ?? '') === 'project.health',
      ),
    ).toBe(true);
    expect(
      deniedEvents.some(
        (e) =>
          e.payload.reasonCode === 'TOKEN_REVOKED' &&
          String(e.payload.targetPath ?? '').includes('orchestrator.queryStatus'),
      ),
    ).toBe(true);
    expect(JSON.stringify(allAudit.result.events)).not.toContain(orchToken);

    const verifyRes = await rpc('orchestratorAdmin.verifyAudit', {}, ownerSession.plaintextToken);
    expect(verifyRes.status).toBe(200);
    const verifyBody = (await verifyRes.json()) as { result: { valid: boolean } };
    expect(verifyBody.result.valid).toBe(true);
    expect(verifyHubAuditChain(server.hub.hubDb).valid).toBe(true);
  });

  it('holds & requeues remote worker jobs on askHuman at /poll and /start, preserving reservation_state=2 on re-claim after answerQuestion', async () => {
    const fakeHome = makeTmp('tekon-g2-w-home-');
    const repoA = makeTmp('tekon-g2-w-repo-');
    initGitRepo(repoA);

    const server = await createWebServer({
      projectRoot: repoA,
      port: 0,
      userHome: fakeHome,
    });
    servers.push(server);
    await server.listen();

    const projAId = server.hub.defaultProjectId;
    const ownerSession = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'Owner UI',
      projectIds: ['*'],
    });
    const orchIssuedRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ownerSession.plaintextToken}`,
      },
      body: JSON.stringify({
        path: 'orchestratorAdmin.issueToken',
        input: { label: 'Orch', projectIds: [projAId], ttlDays: 7 },
      }),
    });
    const orchToken = (
      (await orchIssuedRes.json()) as { result: { token: string } }
    ).result.token;

    // Seed a locked running Run + pending remote-owned node
    const pApi = await server.hub.getProjectApi(projAId);
    const wsId = getProjectWorkspaceDbId(pApi.db);
    const runId = 'run_worker_q_1';
    const now = new Date().toISOString();
    pApi.db
      .prepare('insert or ignore into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)')
      .run(projAId, 'Repo A', repoA, now);
    pApi.db
      .prepare(`insert into demands (id, title, body, source, created_at) values ('dem_wq', 'WQ', 'Prompt', 'workbench', ?)`)
      .run(now);
    pApi.db
      .prepare(
        `insert into workflow_instances (
           id, project_id, demand_id, status, kind, mode, blueprint_status,
           decision_version, planning_generation, budget_json, created_at, updated_at
         ) values (?, ?, 'dem_wq', 'running', 'workflow', 'static', 'locked', 1, 1, ?, ?, ?)`,
      )
      .run(runId, projAId, JSON.stringify({ maxAttempts: 3 }), now, now);
    pApi.db
      .prepare(`insert into phases (id, run_id, name, status, phase_order, created_at, updated_at) values ('ph_wq', ?, 'main', 'running', 1, ?, ?)`)
      .run(runId, now, now);

    // Enroll a real Worker
    const enroll = createWorkerEnrollment(server.hub.hubDb, {
      label: 'worker-q',
      projectIds: [projAId],
      trustZone: 'local-trusted',
      issuer: createOwnerLocalPrincipal(),
    });
    const worker = redeemWorkerEnrollment(server.hub.hubDb, {
      code: enroll.enrollmentCode,
      name: 'worker-q',
      os: 'linux',
      arch: 'x64',
      hostname: 'w-host',
      userHome: fakeHome,
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: [],
        capabilities: [],
        hasGui: false,
        computerUse: false,
        labels: [],
        executorAuth: { mock: 'authenticated' },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: {
        readOnly: false,
        maxConcurrency: 1,
        allowedExecutors: ['mock'],
        sandboxMode: 'host-process',
        allowedProjectCount: 1,
        allowsAllProjects: false,
      },
    });

    const { job } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsId,
      runId,
      nodeId: 'n_remote_1',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer' },
      requiresWrite: false,
      payload: { prompt: 'do work', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job.id, attempt: 1 });
    pApi.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, name, role, status, workspace, gates, dependencies,
           node_order, attempt_generation, active_owner_kind, active_owner_id,
           active_worker_job_id, active_worker_attempt, created_at, updated_at
         ) values ('n_remote_1', ?, 'ph_wq', 'Remote Step', 'coder', 'pending', 'none', '[]', '[]',
                   1, 1, 'remote_engine', ?, ?, 1, ?, ?)`,
      )
      .run(runId, job.id, job.id, now, now);

    // 1. Worker polls -> claims job & establishes project reservation wres:...:inv1 (reservation_state = 2)
    const poll1 = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${worker.token}` },
      body: JSON.stringify({}),
    });
    expect(poll1.status).toBe(200);
    const poll1Body = (await poll1.json()) as {
      claimed: { jobId: string; envelope: { leaseId: string } } | null;
    };
    expect(poll1Body.claimed?.jobId).toBe(job.id);
    const leaseId1 = poll1Body.claimed!.envelope.leaseId;

    // 2. BEFORE Worker calls /start, orchestrator opens an orthogonal human question!
    const askRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${orchToken}` },
      body: JSON.stringify({
        path: 'orchestrator.askHuman',
        projectId: projAId,
        input: {
          runId,
          idempotencyKey: 'ask_before_start_01',
          expectedDecisionVersion: 1,
          questionText: 'Confirm target environment?',
          options: ['staging', 'prod'],
        },
      }),
    });
    expect(askRes.status).toBe(200);
    const askBody = (await askRes.json()) as {
      result: { question: { id: string }; decisionVersion: number; pauseReason: string };
    };
    expect(askBody.result.pauseReason).toBe('awaiting_human_answer');

    // 3. Worker calls /api/worker/job/start -> 409 RUN_AWAITING_HUMAN_ANSWER!
    //    Job MUST be cleanly requeued & frozen preserving reservation_state = 2 and active_jobs = 0 (NOT needs_worker_attention!)
    const startBlocked = await fetch(`${server.url}/api/worker/job/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${worker.token}` },
      body: JSON.stringify({ jobId: job.id, leaseId: leaseId1 }),
    });
    expect(startBlocked.status).toBe(409);
    const startBlockedBody = (await startBlocked.json()) as { error: { code: string } };
    expect(startBlockedBody.error.code).toBe('RUN_AWAITING_HUMAN_ANSWER');

    const jobRowAfterHold = server.hub.hubDb
      .prepare('select status, lease_id, queue_ttl_remaining_ms, budget_reservation_attempted from hub_worker_jobs where id = ?')
      .get(job.id) as {
      status: string;
      lease_id: string | null;
      queue_ttl_remaining_ms: number | null;
      budget_reservation_attempted: number;
    };
    expect(jobRowAfterHold.status).toBe('queued');
    expect(jobRowAfterHold.lease_id).toBeNull();
    expect(jobRowAfterHold.queue_ttl_remaining_ms).not.toBeNull();
    expect(jobRowAfterHold.budget_reservation_attempted).toBe(2);

    const workerSlots = server.hub.hubDb
      .prepare('select active_jobs from hub_workers where id = ?')
      .get(worker.worker.id) as { active_jobs: number };
    expect(workerSlots.active_jobs).toBe(0);

    // Worker polling while question is still open gets claimed: null
    const pollWhileFrozen = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${worker.token}` },
      body: JSON.stringify({}),
    });
    expect(pollWhileFrozen.status).toBe(200);
    expect(((await pollWhileFrozen.json()) as { claimed: unknown }).claimed).toBeNull();

    // R2-01 / AC-07: Age BOTH `run_budget_reservations.created_at` (the authoritative sweeper age clock!)
    // AND `hub_worker_jobs.updated_at` past the 5s threshold, then run `reconcileOrphanBudgetReservationsStep(5_000)` ->
    // frozen `queued + executed=0 + reservation_state=2` reservation MUST be PRESERVED (NOT released)!
    const twentySecAgo = new Date(Date.now() - 20_000).toISOString();
    pApi.db
      .prepare('update run_budget_reservations set created_at = ? where run_id = ?')
      .run(twentySecAgo, runId);
    server.hub.hubDb
      .prepare('update hub_worker_jobs set updated_at = ? where id = ?')
      .run(twentySecAgo, job.id);
    const sweptWhileFrozen = await server.hub.reconcileOrphanBudgetReservationsStep(5_000);
    expect(sweptWhileFrozen.released).toBe(0);
    const resStillAlive = pApi.db
      .prepare('select count(*) as c from run_budget_reservations where run_id = ?')
      .get(runId) as { c: number };
    expect(resStillAlive.c).toBe(1);

    // 4. Concurrent double-answer (AC-07) -> strictly 1 succeeds (200) and 1 fails (409), unfreezing job cleanly!
    const [ansRes1, ansRes2] = await Promise.all([
      fetch(`${server.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${ownerSession.plaintextToken}`,
        },
        body: JSON.stringify({
          path: 'task.answerQuestion',
          projectId: projAId,
          input: {
            runId,
            questionId: askBody.result.question.id,
            answerText: 'Use staging',
            selectedOption: 'staging',
            expectedDecisionVersion: askBody.result.decisionVersion,
          },
        }),
      }),
      fetch(`${server.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${ownerSession.plaintextToken}`,
        },
        body: JSON.stringify({
          path: 'task.answerQuestion',
          projectId: projAId,
          input: {
            runId,
            questionId: askBody.result.question.id,
            answerText: 'Use prod',
            selectedOption: 'prod',
            expectedDecisionVersion: askBody.result.decisionVersion,
          },
        }),
      }),
    ]);
    expect([ansRes1.status, ansRes2.status].sort()).toEqual([200, 409]);
    const ansWinner = ansRes1.status === 200 ? ansRes1 : ansRes2;
    const ansBody = (await ansWinner.json()) as { result: { resumed: boolean; status: string } };
    expect(ansBody.result.resumed).toBe(true);
    expect(ansBody.result.status).toBe('running');

    // 5. Worker re-polls -> claims job cleanly, REUSING existing wres:...:inv1 reservation (no double-reserve!),
    //    and /api/worker/job/start succeeds!
    const poll2 = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${worker.token}` },
      body: JSON.stringify({}),
    });
    expect(poll2.status).toBe(200);
    const poll2Body = (await poll2.json()) as {
      claimed: { jobId: string; envelope: { leaseId: string } } | null;
    };
    expect(poll2Body.claimed?.jobId).toBe(job.id);

    const startOk = await fetch(`${server.url}/api/worker/job/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${worker.token}` },
      body: JSON.stringify({ jobId: job.id, leaseId: poll2Body.claimed!.envelope.leaseId }),
    });
    expect(startOk.status).toBe(200);
    const startOkBody = (await startOk.json()) as { executionToken?: string };
    expect(typeof startOkBody.executionToken).toBe('string');

    // Exactly 1 active budget reservation row exists for wres:job:a1:inv1
    const resCount = pApi.db
      .prepare('select count(*) as c from run_budget_reservations where run_id = ?')
      .get(runId) as { c: number };
    expect(resCount.c).toBe(1);

    // 6. Worker posts /complete -> single budget settlement (exactly 1 budget event for job) AND
    //    real remote failure propagation into Hub attempt + Project attempt + Node (AC-05 / T-03)!
    const compOk = await fetch(`${server.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${worker.token}` },
      body: JSON.stringify({
        jobId: job.id,
        leaseId: poll2Body.claimed!.envelope.leaseId,
        executionToken: startOkBody.executionToken,
        status: 'completed',
        result: {
          summary: 'Remote work done',
          usage: { inputTokens: 100, outputTokens: 40, driver: 'mock', model: 'mock-default' },
        },
      }),
    });
    expect(compOk.status).toBe(200);
    await server.hub.flushPendingBudgetOutboxStep(10);
    const settledEvents = pApi.db
      .prepare(`select count(*) as c from run_budget_events where run_id = ? and source = 'worker_job'`)
      .get(runId) as { c: number };
    expect(settledEvents.c).toBe(1);

    // 7. R2-01 & AC-07: Natural question expiry path + orphan sweeper across >5s window ->
    //    re-claim reuses reservation_state=2 cleanly and settles budget EXACTLY once!
    const runExp = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_q_natural_expiry',
      status: 'running',
      blueprintStatus: 'locked',
      budget: { maxAttempts: 5 },
    });
    const { job: expJob } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsId,
      runId: runExp,
      nodeId: 'n_exp_1',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer' },
      requiresWrite: false,
      payload: { prompt: 'expiry hold test', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: expJob.id, attempt: 1 });
    const nowExp = new Date().toISOString();
    pApi.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, name, role, status, workspace, gates, dependencies,
           node_order, attempt_generation, active_owner_kind, active_owner_id,
           active_worker_job_id, active_worker_attempt, created_at, updated_at
         ) values ('n_exp_1', ?, ?, 'Exp Step', 'coder', 'pending', 'none', '[]', '[]',
                   1, 1, 'remote_engine', ?, ?, 1, ?, ?)`,
      )
      .run(runExp, `phase_${runExp}_main`, expJob.id, expJob.id, nowExp, nowExp);

    const pollExp1 = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${worker.token}` },
      body: JSON.stringify({}),
    });
    const pollExp1Body = (await pollExp1.json()) as { claimed: { jobId: string; envelope: { leaseId: string } } };
    expect(pollExp1Body.claimed.jobId).toBe(expJob.id);

    const askExpRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${orchToken}` },
      body: JSON.stringify({
        path: 'orchestrator.askHuman',
        projectId: projAId,
        input: {
          runId: runExp,
          idempotencyKey: 'ask_natural_exp_01',
          expectedDecisionVersion: 1,
          questionText: 'Auto expire me',
          expiresInMs: 60_000,
        },
      }),
    });
    expect(askExpRes.status).toBe(200);
    const askExpBody = (await askExpRes.json()) as { result: { question: { id: string } } };

    const startExpBlocked = await fetch(`${server.url}/api/worker/job/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${worker.token}` },
      body: JSON.stringify({ jobId: expJob.id, leaseId: pollExp1Body.claimed.envelope.leaseId }),
    });
    expect(startExpBlocked.status).toBe(409);

    // Age BOTH `run_budget_reservations.created_at` AND `hub_worker_jobs.updated_at` past 5s ->
    // orphan sweeper MUST preserve frozen reservation!
    const expAged = new Date(Date.now() - 20_000).toISOString();
    pApi.db
      .prepare('update run_budget_reservations set created_at = ? where run_id = ?')
      .run(expAged, runExp);
    server.hub.hubDb
      .prepare('update hub_worker_jobs set updated_at = ? where id = ?')
      .run(expAged, expJob.id);
    expect((await server.hub.reconcileOrphanBudgetReservationsStep(5_000)).released).toBe(0);

    // Expire question naturally via sweepExpiredRunQuestions + flushOrchestratorOutbox!
    pApi.db
      .prepare('update run_questions set expires_at = ? where id = ?')
      .run(new Date(Date.now() - 1_000).toISOString(), askExpBody.result.question.id);
    const resumedRunIds = await pApi.sweepExpiredRunQuestions?.(runExp);
    expect(resumedRunIds).toContain(runExp);
    await pApi.flushOrchestratorOutbox?.({
      hubDb: server.hub.hubDb,
      projectId: projAId,
      systemActor: createOwnerLocalPrincipal(),
    });

    // AC-07: True Hub+Project restart before worker re-claims -> re-claim still reuses reservation_state=2 cleanly
    // and settles budget EXACTLY once!
    await server.close();
    const restartedServer = await createWebServer({
      projectRoot: repoA,
      port: 0,
      userHome: fakeHome,
    });
    servers.push(restartedServer);
    await restartedServer.listen();
    const pApiRestarted = await restartedServer.hub.getProjectApi(projAId);

    const pollExp2 = await fetch(`${restartedServer.url}/api/worker/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${worker.token}` },
      body: JSON.stringify({}),
    });
    const pollExp2Body = (await pollExp2.json()) as { claimed: { jobId: string; envelope: { leaseId: string } } };
    expect(pollExp2Body.claimed.jobId).toBe(expJob.id);
    const startExpOk = await fetch(`${restartedServer.url}/api/worker/job/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${worker.token}` },
      body: JSON.stringify({ jobId: expJob.id, leaseId: pollExp2Body.claimed.envelope.leaseId }),
    });
    expect(startExpOk.status).toBe(200);
    const startExpOkBody = (await startExpOk.json()) as { executionToken: string };
    const compExpOk = await fetch(`${restartedServer.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${worker.token}` },
      body: JSON.stringify({
        jobId: expJob.id,
        leaseId: pollExp2Body.claimed.envelope.leaseId,
        executionToken: startExpOkBody.executionToken,
        status: 'completed',
        result: { summary: 'Done after natural expiry + restart', usage: { inputTokens: 80, outputTokens: 20, driver: 'mock', model: 'mock-default' } },
      }),
    });
    expect(compExpOk.status).toBe(200);
    await restartedServer.hub.flushPendingBudgetOutboxStep(10);
    const expSettled = pApiRestarted.db
      .prepare(`select count(*) as c from run_budget_events where run_id = ? and source = 'worker_job'`)
      .get(runExp) as { c: number };
    expect(expSettled.c).toBe(1);
  });

  it('enforces dynamic procedureSpecs denial audit (AC-02/T-04), zero-mount queryStatus HTTP error codes (MF-7), dual-layer denial audit (MF-9), concurrent same-version race + double replay (AC-08), same-key replay after revocation (AC-01), and remote failure 3-way consistency (AC-05/T-03)', async () => {
    const fakeHome = makeTmp('tekon-m4g2-matrix-home-');
    const repoA = makeTmp('tekon-m4g2-matrix-a-');
    const repoB = makeTmp('tekon-m4g2-matrix-b-');
    initGitRepo(repoA);
    initGitRepo(repoB);

    const server = await createWebServer({
      projectRoot: repoA,
      port: 0,
      userHome: fakeHome,
    });
    servers.push(server);
    await server.listen();

    const rpcPost = async (
      url: string,
      token: string,
      path: string,
      input: unknown,
      projectId?: string,
    ) =>
      fetch(`${url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ path, input, ...(projectId ? { projectId } : {}) }),
      });

    const projAId = server.hub.defaultProjectId;
    // Wait past startup sweep so projB stays cleanly unmounted
    await new Promise((r) => setTimeout(r, 150));
    const projB = addHubProject(server.hub.hubDb, { repoPath: repoB, name: 'Unmounted B' });
    const runB = seedDynamicRunInDb(repoB, projB.id, {
      runId: 'run_unmounted_err_b',
      status: 'running',
      blueprintStatus: 'planning',
    });
    const runA = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_mounted_race_a',
      status: 'running',
      blueprintStatus: 'planning',
    });
    const pApiA = await server.hub.getProjectApi(projAId);

    const ownerSession = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'Human Owner',
      projectIds: ['*'],
    });
    const issueRes = await rpcPost(server.url, ownerSession.plaintextToken, 'orchestratorAdmin.issueToken', {
      label: 'Matrix Orch',
      projectIds: [projAId, projB.id],
      ttlDays: 7,
    });
    expect(issueRes.status).toBe(200);
    const { token: orchToken, principal: orchPrincipal } = (
      (await issueRes.json()) as { result: { token: string; principal: { id: string } } }
    ).result;

    // 1. MF-7: Zero-mount `orchestrator.queryStatus` preserves exact HTTP domain status codes (404 / 409, NEVER 400!)
    const q404 = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.queryStatus',
      { runId: 'run_does_not_exist', idempotencyKey: 'q_err_404_0001', expectedDecisionVersion: null },
      projB.id,
    );
    expect(q404.status).toBe(404);

    const qStale = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.queryStatus',
      { runId: runB, idempotencyKey: 'q_err_stale_01', expectedDecisionVersion: 99 },
      projB.id,
    );
    expect(qStale.status).toBe(409);

    const qOk = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.queryStatus',
      { runId: runB, idempotencyKey: 'q_idemp_conf_01', expectedDecisionVersion: null },
      projB.id,
    );
    expect(qOk.status).toBe(200);

    const qConflict = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.queryStatus',
      { runId: runB, idempotencyKey: 'q_idemp_conf_01', expectedDecisionVersion: 1 },
      projB.id,
    );
    expect(qConflict.status).toBe(409);
    expect(server.hub.getMountedProjectApi(projB.id)).toBeNull();

    // R2-06: Denial against accessible UNMOUNTED project B with existing runB MUST ALSO persist Project denial audit
    // WITHOUT mounting projB!
    const unmountedDeny = await rpcPost(server.url, orchToken, 'task.approveCheckpoint', { runId: runB }, projB.id);
    expect(unmountedDeny.status).toBe(403);
    expect(server.hub.getMountedProjectApi(projB.id)).toBeNull();
    const verifyProjBDb = openTekonDatabase({ filename: join(repoB, '.tekon', 'tekon.sqlite'), fileMustExist: true });
    try {
      const unmountedProjRej = verifyProjBDb
        .prepare(
          `select count(*) as c from audit_events
           where run_id = ? and type = 'orchestrator.command.rejected' and principal_id = ? and json_extract(payload, '$.targetPath') = 'task.approveCheckpoint'`,
        )
        .get(runB, orchPrincipal.id) as { c: number };
      expect(unmountedProjRej.c).toBe(1);
    } finally {
      verifyProjBDb.close();
    }

    // 2. AC-02 / T-04 + MF-9: Dynamically enumerate EVERY non-whitelisted RPC in `procedureSpecs` ->
    //    every single one MUST return 403 and emit `hub.orchestrator.denied` with exact `targetPath`,
    //    AND when targeting mounted accessible projA + existing runA, MUST also mirror Project `orchestrator.command.rejected`!
    const nonWhitelisted = Object.keys(procedureSpecs).filter(
      (p) => !ORCHESTRATOR_RPC_WHITELIST.has(p),
    );
    expect(nonWhitelisted.length).toBeGreaterThan(20);
    for (const procPath of nonWhitelisted) {
      const denyRes = await rpcPost(server.url, orchToken, procPath, { runId: runA }, projAId);
      expect(denyRes.status).toBe(403);
    }
    const deniedHubTargets = new Set(
      (
        server.hub.hubDb
          .prepare(
            `select json_extract(payload, '$.targetPath') as tp
             from hub_audit_events
             where type = 'hub.orchestrator.denied' and principal_id = ?`,
          )
          .all(orchPrincipal.id) as Array<{ tp: string | null }>
      )
        .map((r) => r.tp)
        .filter((x): x is string => Boolean(x)),
    );
    for (const procPath of nonWhitelisted) {
      expect(deniedHubTargets.has(procPath)).toBe(true);
    }
    // Dual-layer audit check (R2-06): Project `audit_events` for runA recorded rejections synchronously BEFORE HTTP returned!
    const projDenyCount = pApiA.db
      .prepare(
        `select count(*) as c from audit_events
         where run_id = ? and type = 'orchestrator.command.rejected' and principal_id = ? and principal_kind = 'orchestrator'`,
      )
      .get(runA, orchPrincipal.id) as { c: number };
    expect(projDenyCount.c).toBe(nonWhitelisted.length);

    // R2-06: 400 INVALID_ROLE rejected inside runAdjudicatedOrchestratorCommand MUST record EXACTLY 1 Hub rejection
    // and 1 Project rejection (ZERO duplicate INVALID_INPUT denial audit from HTTP layer!)
    const hubRejBeforeBadRole = server.hub.hubDb
      .prepare(
        `select count(*) as c from hub_audit_events
         where principal_id = ? and type in ('hub.orchestrator.denied', 'hub.orchestrator.command_rejected')`,
      )
      .get(orchPrincipal.id) as { c: number };
    const badRoleRes = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.proposeBlueprint',
      {
        runId: runA,
        idempotencyKey: 'bad_role_no_dup_01',
        expectedDecisionVersion: 1,
        blueprint: { summary: 'Bad role', nodes: [{ id: 'n_bad', name: 'Bad', roleId: 'nonexistent-role-xyz' }] },
      },
      projAId,
    );
    expect(badRoleRes.status).toBe(400);
    const hubRejAfterBadRole = server.hub.hubDb
      .prepare(
        `select count(*) as c from hub_audit_events
         where principal_id = ? and type in ('hub.orchestrator.denied', 'hub.orchestrator.command_rejected')`,
      )
      .get(orchPrincipal.id) as { c: number };
    expect(hubRejAfterBadRole.c - hubRejBeforeBadRole.c).toBe(1);

    // AC-02 / T-04: Cross-page cursor pagination via Owner HTTP RPC `orchestratorAdmin.listAudit` yields exact non-overlapping totals!
    const allDeniedViaRpc: Array<{ id: string; targetPath: string | null }> = [];
    let rpcCur: { createdAt: string; id: string } | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const pageRes = await rpcPost(
        server.url,
        ownerSession.plaintextToken,
        'orchestratorAdmin.listAudit',
        {
          principalId: orchPrincipal.id,
          type: 'hub.orchestrator.denied',
          limit: 10,
          ...(rpcCur ? { cursor: rpcCur } : {}),
        },
      );
      expect(pageRes.status).toBe(200);
      const pageData = (
        (await pageRes.json()) as {
          result: {
            events: Array<{ id: string; createdAt: string; payload: { targetPath?: string } }>;
            nextCursor?: { createdAt: string; id: string } | null;
          };
        }
      ).result;
      if (pageData.events.length === 0) break;
      for (const ev of pageData.events) {
        allDeniedViaRpc.push({ id: ev.id, targetPath: ev.payload?.targetPath ?? null });
      }
      if (!pageData.nextCursor) break;
      rpcCur = pageData.nextCursor;
    }
    expect(new Set(allDeniedViaRpc.map((x) => x.id)).size).toBe(allDeniedViaRpc.length);
    for (const procPath of nonWhitelisted) {
      const expectedHits = procPath === 'task.approveCheckpoint' ? 2 : 1;
      expect(allDeniedViaRpc.filter((e) => e.targetPath === procPath).length).toBe(expectedHits);
    }

    // R3-07: Valid JSON literal `null` body is rejected (400) & audited (`INVALID_JSON`),
    // and unavailable/missing project fails cleanly with Hub denial audit!
    const nullBodyRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${orchToken}` },
      body: 'null',
    });
    expect(nullBodyRes.status).toBe(400);
    const nullAud = server.hub.hubDb
      .prepare(
        `select count(*) as c from hub_audit_events
         where principal_id = ? and type = 'hub.orchestrator.denied' and json_extract(payload, '$.reasonCode') = 'INVALID_JSON'`,
      )
      .get(orchPrincipal.id) as { c: number };
    expect(nullAud.c).toBeGreaterThanOrEqual(1);

    // 3. AC-08: Concurrent same-version `proposeBlueprint` race -> strictly 1 succeeds (200) and 1 fails (409),
    //    followed by 2 consecutive same-key replays returning identical `commandId` & `replayed: true`!
    const bpPayload = {
      summary: 'Concurrent race plan',
      nodes: [{ id: 'n-race', name: 'Step', roleId: 'coder' }],
    };
    const [race1, race2] = await Promise.all([
      rpcPost(
        server.url,
        orchToken,
        'orchestrator.proposeBlueprint',
        { runId: runA, idempotencyKey: 'race_bp_key_01', expectedDecisionVersion: 1, blueprint: bpPayload },
        projAId,
      ),
      rpcPost(
        server.url,
        orchToken,
        'orchestrator.proposeBlueprint',
        { runId: runA, idempotencyKey: 'race_bp_key_02', expectedDecisionVersion: 1, blueprint: bpPayload },
        projAId,
      ),
    ]);
    const statuses = [race1.status, race2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const winnerRes = race1.status === 200 ? race1 : race2;
    const winnerKey = race1.status === 200 ? 'race_bp_key_01' : 'race_bp_key_02';
    const winnerBody = (await winnerRes.json()) as { result: { commandId: string; replayed: boolean } };
    expect(winnerBody.result.replayed).toBe(false);

    // Two consecutive replays with winner's key
    for (let i = 0; i < 2; i++) {
      const rep = await rpcPost(
        server.url,
        orchToken,
        'orchestrator.proposeBlueprint',
        { runId: runA, idempotencyKey: winnerKey, expectedDecisionVersion: 1, blueprint: bpPayload },
        projAId,
      );
      expect(rep.status).toBe(200);
      const repBody = (await rep.json()) as { result: { commandId: string; replayed: boolean } };
      expect(repBody.result.replayed).toBe(true);
      expect(repBody.result.commandId).toBe(winnerBody.result.commandId);
    }

    // 4. AC-05 / T-03: Remote worker `/complete` failure (`policy_denied`) propagates identically across
    //    Hub `hub_worker_job_attempts.diagnostic_code`, Project `execution_attempts.diagnostic_code`, and `nodes.last_diagnostic_code`!
    const runFailRem = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_rem_diag_3way',
      status: 'running',
      blueprintStatus: 'locked',
    });
    const wsIdA = getProjectWorkspaceDbId(pApiA.db);
    const enroll2 = createWorkerEnrollment(server.hub.hubDb, {
      label: 'Diag Worker',
      projectIds: [projAId],
      trustZone: 'local-trusted',
      issuer: createOwnerLocalPrincipal(),
    });
    const wrk2 = redeemWorkerEnrollment(server.hub.hubDb, {
      code: enroll2.enrollmentCode,
      name: 'Diag Worker',
      hostname: 'diag-host',
      os: 'linux',
      arch: 'x64',
      userHome: fakeHome,
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: [],
        capabilities: [],
        hasGui: false,
        computerUse: false,
        labels: [],
        executorAuth: { mock: 'authenticated' },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: {
        readOnly: false,
        maxConcurrency: 1,
        allowedExecutors: ['mock'],
        sandboxMode: 'host-process',
        allowedProjectCount: 1,
        allowsAllProjects: false,
      },
    });
    const { job: failJob } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: runFailRem,
      nodeId: 'n_diag_rem',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer' },
      requiresWrite: false,
      payload: { prompt: 'fail policy', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: failJob.id, attempt: 1 });
    const now = new Date().toISOString();
    pApiA.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, name, role, status, workspace, gates, dependencies,
           node_order, attempt_generation, active_owner_kind, active_owner_id,
           active_worker_job_id, active_worker_attempt, created_at, updated_at
         ) values ('n_diag_rem', ?, ?, 'Diag Step', 'coder', 'running', 'none', '[]', '[]',
                   1, 1, 'remote_engine', ?, ?, 1, ?, ?)`,
      )
      .run(runFailRem, `phase_${runFailRem}_main`, failJob.id, failJob.id, now, now);
    const pFail = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk2.token}` },
      body: JSON.stringify({}),
    });
    const pFailBody = (await pFail.json()) as { claimed: { jobId: string; envelope: { leaseId: string } } };
    const sFail = await fetch(`${server.url}/api/worker/job/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk2.token}` },
      body: JSON.stringify({ jobId: failJob.id, leaseId: pFailBody.claimed.envelope.leaseId }),
    });
    const sFailBody = (await sFail.json()) as { executionToken: string };
    const cFail = await fetch(`${server.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk2.token}` },
      body: JSON.stringify({
        jobId: failJob.id,
        leaseId: pFailBody.claimed.envelope.leaseId,
        executionToken: sFailBody.executionToken,
        status: 'failed',
        errorMessage: 'HTTP 429 rate-limited (spoofed text)',
        failureCode: 'policy_denied',
      }),
    });
    expect(cFail.status).toBe(200);
    await pApiA.reconcileRemoteWorkerJobs?.(runFailRem);

    const hubJobAttn = server.hub.hubDb
      .prepare('select attention_reason from hub_worker_jobs where id = ?')
      .get(failJob.id) as { attention_reason: string | null };
    const hubAttDiag = server.hub.hubDb
      .prepare('select diagnostic_code from hub_worker_job_attempts where job_id = ? and attempt = 1')
      .get(failJob.id) as { diagnostic_code: string | null };
    const projAttDiag = pApiA.db
      .prepare('select diagnostic_code from execution_attempts where run_id = ? and node_id = ?')
      .get(runFailRem, 'n_diag_rem') as { diagnostic_code: string | null };
    const projNodeDiag = pApiA.db
      .prepare('select last_diagnostic_code from nodes where id = ?')
      .get('n_diag_rem') as { last_diagnostic_code: string | null };
    expect(hubJobAttn.attention_reason).toBe('policy_denied');
    expect(hubAttDiag.diagnostic_code).toBe('policy_denied');
    expect(projAttDiag.diagnostic_code).toBe('policy_denied');
    expect(projNodeDiag.last_diagnostic_code).toBe('policy_denied');

    // R2-12 & AC-05 / T-03: Additional remote failure kinds (executor_unauthenticated, worker_unclassified_failure,
    // writeback_conflict, writeback_failed, AND legacy v6 NULL attempt diagnostic stays NULL in Project!)
    const extraFailureCases: Array<{
      runId: string;
      nodeId: string;
      failureCode?: string;
      expectedDiag: string;
    }> = [
      { runId: 'run_diag_unauth', nodeId: 'n_diag_unauth', failureCode: 'executor_unauthenticated', expectedDiag: 'executor_unauthenticated' },
      { runId: 'run_diag_unclass', nodeId: 'n_diag_unclass', expectedDiag: 'worker_unclassified_failure' },
    ];
    for (const fc of extraFailureCases) {
      seedDynamicRunInDb(repoA, projAId, { runId: fc.runId, status: 'running', blueprintStatus: 'locked' });
      const { job: fj } = enqueueEngineWorkerJob(server.hub.hubDb, {
        projectId: projAId,
        workspaceDbId: wsIdA,
        runId: fc.runId,
        nodeId: fc.nodeId,
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        placement: { mode: 'prefer' },
        requiresWrite: false,
        payload: { prompt: 'fail', driver: 'mock', model: 'mock-default' },
        actor: createOwnerLocalPrincipal(),
      });
      commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: fj.id, attempt: 1 });
      pApiA.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt, created_at, updated_at)
           values (?, ?, ?, 'Diag', 'coder', 'running', 'none', '[]', '[]', 1, 1, 'remote_engine', ?, ?, 1, ?, ?)`,
        )
        .run(fc.nodeId, fc.runId, `phase_${fc.runId}_main`, fj.id, fj.id, now, now);
      const pf = (await (
        await fetch(`${server.url}/api/worker/poll`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk2.token}` },
          body: JSON.stringify({}),
        })
      ).json()) as { claimed: { jobId: string; envelope: { leaseId: string } } };
      const sf = (await (
        await fetch(`${server.url}/api/worker/job/start`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk2.token}` },
          body: JSON.stringify({ jobId: fj.id, leaseId: pf.claimed.envelope.leaseId }),
        })
      ).json()) as { executionToken: string };
      await fetch(`${server.url}/api/worker/job/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk2.token}` },
        body: JSON.stringify({
          jobId: fj.id,
          leaseId: pf.claimed.envelope.leaseId,
          executionToken: sf.executionToken,
          status: 'failed',
          errorMessage: 'failure text',
          ...(fc.failureCode ? { failureCode: fc.failureCode } : {}),
        }),
      });
      await pApiA.reconcileRemoteWorkerJobs?.(fc.runId);
      expect(
        (server.hub.hubDb.prepare('select attention_reason from hub_worker_jobs where id = ?').get(fj.id) as { attention_reason: string | null }).attention_reason,
      ).toBe(fc.expectedDiag);
      expect(
        (server.hub.hubDb.prepare('select diagnostic_code from hub_worker_job_attempts where job_id = ? and attempt = 1').get(fj.id) as { diagnostic_code: string | null }).diagnostic_code,
      ).toBe(fc.expectedDiag);
      expect(
        (pApiA.db.prepare('select diagnostic_code from execution_attempts where run_id = ? and node_id = ?').get(fc.runId, fc.nodeId) as { diagnostic_code: string | null }).diagnostic_code,
      ).toBe(fc.expectedDiag);
      expect(
        (pApiA.db.prepare('select last_diagnostic_code from nodes where id = ?').get(fc.nodeId) as { last_diagnostic_code: string | null }).last_diagnostic_code,
      ).toBe(fc.expectedDiag);
    }

    // AC-05 / T-03: Real lease expiry via sweepExpiredWorkerLeases -> reconcileRemoteWorkerJobs -> Hub & Project 3-way `lease_expired`!
    seedDynamicRunInDb(repoA, projAId, { runId: 'run_lease_exp_diag', status: 'running', blueprintStatus: 'locked' });
    const { job: leaseJob } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: 'run_lease_exp_diag',
      nodeId: 'n_lease_exp',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer' },
      requiresWrite: false,
      payload: { prompt: 'lease exp', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: leaseJob.id, attempt: 1 });
    pApiA.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt, created_at, updated_at)
         values ('n_lease_exp', 'run_lease_exp_diag', 'phase_run_lease_exp_diag_main', 'LeaseExp', 'coder', 'running', 'none', '[]', '[]', 1, 1, 'remote_engine', ?, ?, 1, ?, ?)`,
      )
      .run(leaseJob.id, leaseJob.id, now, now);
    const pLease = (await (
      await fetch(`${server.url}/api/worker/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk2.token}` },
        body: JSON.stringify({}),
      })
    ).json()) as { claimed: { jobId: string; envelope: { leaseId: string } } };
    expect(pLease.claimed?.jobId).toBe(leaseJob.id);
    await fetch(`${server.url}/api/worker/job/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk2.token}` },
      body: JSON.stringify({ jobId: leaseJob.id, leaseId: pLease.claimed.envelope.leaseId }),
    });
    // Backdate lease_expires_at into the past and run real sweepExpiredWorkerLeases -> reconcileRemoteWorkerJobs!
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set lease_expires_at = ? where id = ?`)
      .run(new Date(Date.now() - 10_000).toISOString(), leaseJob.id);
    const swept = sweepExpiredWorkerLeases(server.hub.hubDb);
    expect(swept.interruptedJobIds).toContain(leaseJob.id);
    await pApiA.reconcileRemoteWorkerJobs?.('run_lease_exp_diag');
    expect(
      (server.hub.hubDb.prepare('select attention_reason from hub_worker_jobs where id = ?').get(leaseJob.id) as { attention_reason: string | null }).attention_reason,
    ).toBe('lease_expired');
    expect(
      (server.hub.hubDb.prepare('select diagnostic_code from hub_worker_job_attempts where job_id = ? and attempt = 1').get(leaseJob.id) as { diagnostic_code: string | null }).diagnostic_code,
    ).toBe('lease_expired');
    expect(
      (pApiA.db.prepare('select diagnostic_code from execution_attempts where run_id = ? and node_id = ?').get('run_lease_exp_diag', 'n_lease_exp') as { diagnostic_code: string | null }).diagnostic_code,
    ).toBe('lease_expired');
    expect(
      (pApiA.db.prepare('select last_diagnostic_code from nodes where id = ?').get('n_lease_exp') as { last_diagnostic_code: string | null }).last_diagnostic_code,
    ).toBe('lease_expired');
    const qLeaseRes = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.queryStatus',
      { runId: 'run_lease_exp_diag', idempotencyKey: 'q_lease_exp_0001', expectedDecisionVersion: null },
      projAId,
    );
    expect(qLeaseRes.status).toBe(200);
    const qLeaseBody = (await qLeaseRes.json()) as {
      result: { projection: { nodes: Array<{ nodeId: string; diagnosticCode: string | null }> } };
    };
    expect(qLeaseBody.result.projection.nodes.find((n) => n.nodeId === 'n_lease_exp')?.diagnosticCode).toBe('lease_expired');

    // Writeback rollback distinguishes writeback_conflict vs writeback_failed in SAME Hub TX,
    // AC-05 / T-03: Real `/api/worker/job/artifact` + `/api/worker/job/complete` writeback failure rollback
    // AND real Git third-OID `reconcileWritebackCrashStep()` conflict -> 3-way Hub/attempt/Project parity!
    const headBaseOid = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoA, encoding: 'utf8' }).trim();
    const wbCloneDir = makeTmp('tekon-wb-clone-');
    execFileSync('git', ['clone', repoA, wbCloneDir], { stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Worker'], { cwd: wbCloneDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'worker@tekon.local'], { cwd: wbCloneDir, stdio: 'ignore' });
    writeFileSync(join(wbCloneDir, 'wb-change.txt'), 'remote bundle edit\n', 'utf8');
    execFileSync('git', ['add', 'wb-change.txt'], { cwd: wbCloneDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'remote wb commit'], { cwd: wbCloneDir, stdio: 'ignore' });
    const wbTipOid = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wbCloneDir, encoding: 'utf8' }).trim();
    const wbBundlePath = join(wbCloneDir, 'inc.bundle');
    execFileSync('git', ['bundle', 'create', wbBundlePath, `${headBaseOid}..HEAD`], { cwd: wbCloneDir, stdio: 'ignore' });
    const wbBundleB64 = readFileSync(wbBundlePath).toString('base64');

    // (a) Real `writeback_failed` through `/api/worker/job/artifact` + `/api/worker/job/complete` (lock failure triggers hub-manager rollback!)
    const runWbFail = 'run_wb_fail';
    seedDynamicRunInDb(repoA, projAId, { runId: runWbFail, status: 'running', blueprintStatus: 'locked' });
    const { job: wbFailJob } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: runWbFail,
      nodeId: 'n_wb_fail',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      targetWorkerId: wrk2.worker.id,
      crossBoundaryApproved: true,
      placement: { mode: 'prefer' },
      requiresWrite: true,
      writebackRequired: true,
      writebackSourceCommit: headBaseOid,
      payload: { prompt: 'wb fail', driver: 'mock', model: 'mock-default', requiresWrite: true },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: wbFailJob.id, attempt: 1 });
    pApiA.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt, created_at, updated_at)
         values ('n_wb_fail', ?, ?, 'WBFail', 'coder', 'running', 'worktree', '[]', '[]', 1, 1, 'remote_engine', ?, ?, 1, ?, ?)`,
      )
      .run(runWbFail, `phase_${runWbFail}_main`, wbFailJob.id, wbFailJob.id, now, now);
    const pollWbF = (await (
      await fetch(`${server.url}/api/worker/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk2.token}` },
        body: JSON.stringify({}),
      })
    ).json()) as { claimed: { jobId: string; envelope: { leaseId: string } } | null };
    expect(pollWbF.claimed?.jobId).toBe(wbFailJob.id);
    const startWbF = (await (
      await fetch(`${server.url}/api/worker/job/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk2.token}` },
        body: JSON.stringify({ jobId: wbFailJob.id, leaseId: pollWbF.claimed!.envelope.leaseId }),
      })
    ).json()) as { executionToken: string };
    const artWbF = (await (
      await fetch(`${server.url}/api/worker/job/artifact`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk2.token}` },
        body: JSON.stringify({
          jobId: wbFailJob.id,
          leaseId: pollWbF.claimed!.envelope.leaseId,
          kind: 'git_bundle',
          filename: 'inc.bundle',
          base64: wbBundleB64,
        }),
      })
    ).json()) as { artifact: { id: string } };
    expect(artWbF.artifact?.id).toBeTruthy();
    // Mark run user_pause_active=1 so `acquireRemoteWritebackLock` inside `/complete` rejects with WRITEBACK_RUN_PAUSED and rolls back Hub as `writeback_failed`!
    pApiA.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(runWbFail);
    const compWbF = await fetch(`${server.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk2.token}` },
      body: JSON.stringify({
        jobId: wbFailJob.id,
        leaseId: pollWbF.claimed!.envelope.leaseId,
        executionToken: startWbF.executionToken,
        status: 'completed',
        result: {
          summary: 'wb fail summary',
          writeback: { mode: 'bundle', artifactId: artWbF.artifact.id, baseCommit: headBaseOid, headCommit: wbTipOid },
        },
      }),
    });
    expect(compWbF.status).toBeGreaterThanOrEqual(400);
    // Clear user_pause_active so reconcileRemoteWorkerJobs propagates the rolled-back `writeback_failed` diagnostic!
    pApiA.db.prepare(`update workflow_instances set user_pause_active = 0 where id = ?`).run(runWbFail);
    expect(
      (server.hub.hubDb.prepare('select attention_reason from hub_worker_jobs where id = ?').get(wbFailJob.id) as { attention_reason: string | null }).attention_reason,
    ).toBe('writeback_failed');
    expect(
      (server.hub.hubDb.prepare('select diagnostic_code from hub_worker_job_attempts where job_id = ? and attempt = 1').get(wbFailJob.id) as { diagnostic_code: string | null }).diagnostic_code,
    ).toBe('writeback_failed');
    await pApiA.reconcileRemoteWorkerJobs?.(runWbFail);
    expect(
      (pApiA.db.prepare('select diagnostic_code from execution_attempts where run_id = ? and node_id = ?').get(runWbFail, 'n_wb_fail') as { diagnostic_code: string | null }).diagnostic_code,
    ).toBe('writeback_failed');
    expect(
      (pApiA.db.prepare('select last_diagnostic_code from nodes where id = ?').get('n_wb_fail') as { last_diagnostic_code: string | null }).last_diagnostic_code,
    ).toBe('writeback_failed');

    // (b) Real Git third-OID `writeback_conflict` via `server.hub.reconcileWritebackCrashStep()`!
    const runWbConf = 'run_wb_conf';
    seedDynamicRunInDb(repoA, projAId, { runId: runWbConf, status: 'running', blueprintStatus: 'locked' });
    const { job: wbConfJob } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: runWbConf,
      nodeId: 'n_wb_conf',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      targetWorkerId: wrk2.worker.id,
      crossBoundaryApproved: true,
      placement: { mode: 'prefer' },
      requiresWrite: true,
      writebackRequired: true,
      writebackSourceCommit: headBaseOid,
      payload: { prompt: 'wb conf', driver: 'mock', model: 'mock-default', requiresWrite: true },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: wbConfJob.id, attempt: 1 });
    // Create a real third-OID Git branch on repoA at `refs/heads/tekon-wb-conf-real` while Hub pending writeback expected oldOid=000..000 -> newOid=wbTipOid!
    const conflictRef = 'refs/heads/tekon-wb-conf-real';
    execFileSync('git', ['update-ref', conflictRef, headBaseOid], { cwd: repoA, stdio: 'ignore' });
    server.hub.hubDb
      .prepare(
        `update hub_worker_jobs
         set status = 'running',
             writeback_commit_state = 'pending',
             writeback_target_ref = ?,
             writeback_old_oid = '0000000000000000000000000000000000000000',
             writeback_new_oid = ?,
             lease_expires_at = ?
         where id = ?`,
      )
      .run(conflictRef, wbTipOid, new Date(Date.now() - 10_000).toISOString(), wbConfJob.id);
    pApiA.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt, pending_writeback_job_id, created_at, updated_at)
         values ('n_wb_conf', ?, ?, 'WBConf', 'coder', 'running', 'worktree', '[]', '[]', 1, 1, 'remote_engine', ?, ?, 1, ?, ?, ?)`,
      )
      .run(runWbConf, `phase_${runWbConf}_main`, wbConfJob.id, wbConfJob.id, wbConfJob.id, now, now);
    await server.hub.reconcileWritebackCrashStep(10);
    expect(
      (server.hub.hubDb.prepare('select attention_reason, writeback_commit_state from hub_worker_jobs where id = ?').get(wbConfJob.id) as { attention_reason: string | null; writeback_commit_state: string | null }),
    ).toEqual({ attention_reason: 'writeback_conflict', writeback_commit_state: 'conflict' });
    expect(
      (server.hub.hubDb.prepare('select diagnostic_code from hub_worker_job_attempts where job_id = ? and attempt = 1').get(wbConfJob.id) as { diagnostic_code: string | null }).diagnostic_code,
    ).toBe('writeback_conflict');
    await pApiA.reconcileRemoteWorkerJobs?.(runWbConf);
    expect(
      (pApiA.db.prepare('select diagnostic_code from execution_attempts where run_id = ? and node_id = ?').get(runWbConf, 'n_wb_conf') as { diagnostic_code: string | null }).diagnostic_code,
    ).toBe('writeback_conflict');
    expect(
      (pApiA.db.prepare('select last_diagnostic_code from nodes where id = ?').get('n_wb_conf') as { last_diagnostic_code: string | null }).last_diagnostic_code,
    ).toBe('writeback_conflict');

    // Legacy v6 attempt row with diagnostic_code = NULL + writeback_commit_state = 'conflict' MUST stay NULL in BOTH Project execution_attempts AND nodes!
    seedDynamicRunInDb(repoA, projAId, { runId: 'run_legacy_null_diag', status: 'running', blueprintStatus: 'locked' });
    const { job: legJob } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: 'run_legacy_null_diag',
      nodeId: 'n_leg_null',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer' },
      requiresWrite: false,
      payload: { prompt: 'leg', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: legJob.id, attempt: 1 });
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set status = 'needs_worker_attention', writeback_commit_state = 'conflict' where id = ?`)
      .run(legJob.id);
    server.hub.hubDb
      .prepare(`update hub_worker_job_attempts set diagnostic_code = null where job_id = ? and attempt = 1`)
      .run(legJob.id);
    pApiA.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt, created_at, updated_at)
         values ('n_leg_null', 'run_legacy_null_diag', 'phase_run_legacy_null_diag_main', 'Leg', 'coder', 'running', 'none', '[]', '[]', 1, 1, 'remote_engine', ?, ?, 1, ?, ?)`,
      )
      .run(legJob.id, legJob.id, now, now);
    await pApiA.reconcileRemoteWorkerJobs?.('run_legacy_null_diag');
    expect(
      (pApiA.db.prepare('select last_diagnostic_code from nodes where id = ?').get('n_leg_null') as { last_diagnostic_code: string | null }).last_diagnostic_code,
    ).toBeNull();
    expect(
      (pApiA.db.prepare('select diagnostic_code from execution_attempts where run_id = ? and node_id = ?').get('run_legacy_null_diag', 'n_leg_null') as { diagnostic_code: string | null }).diagnostic_code,
    ).toBeNull();

    // R3-07: Concurrent rebind of mounted project prevents denial audit from writing into stale old workspace DB!
    const repoC = makeTmp('tekon-m4g2-rebind-c-');
    initGitRepo(repoC);
    const projDenyBeforeRebind = (
      pApiA.db
        .prepare(`select count(*) as c from audit_events where run_id = ? and type = 'orchestrator.command.rejected'`)
        .get(runA) as { c: number }
    ).c;
    rebindHubProjectPath(server.hub.hubDb, projAId, repoC);
    const denyAfterRebind = await rpcPost(server.url, orchToken, 'task.approveCheckpoint', { runId: runA }, projAId);
    expect(denyAfterRebind.status).toBe(403);
    // Hub cache eviction may close the old mounted handle after rebind; verify directly against repoA SQLite on disk!
    const repoAReadDb = openTekonDatabase({ filename: join(repoA, '.tekon', 'tekon.sqlite'), readonly: true });
    const projDenyAfterRebind = (
      repoAReadDb
        .prepare(`select count(*) as c from audit_events where run_id = ? and type = 'orchestrator.command.rejected'`)
        .get(runA) as { c: number }
    ).c;
    repoAReadDb.close();
    expect(projDenyAfterRebind).toBe(projDenyBeforeRebind);
    // Rebind back to repoA so subsequent revocation replay check hits repoA cleanly
    rebindHubProjectPath(server.hub.hubDb, projAId, repoA);

    // 5. AC-01: Revoking orchestrator token blocks even EXACT SAME-KEY SAME-PAYLOAD REPLAY with 401 TOKEN_REVOKED!
    const revRes = await rpcPost(server.url, ownerSession.plaintextToken, 'orchestratorAdmin.revokeToken', {
      principalId: orchPrincipal.id,
    });
    expect(revRes.status).toBe(200);
    const replayAfterRev = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.proposeBlueprint',
      { runId: runA, idempotencyKey: winnerKey, expectedDecisionVersion: 1, blueprint: bpPayload },
      projAId,
    );
    expect(replayAfterRev.status).toBe(401);
    const replayRevBody = (await replayAfterRev.json()) as { error: { message: string } };
    expect(replayRevBody.error.message).toContain('TOKEN_REVOKED');

    expect(verifyHubAuditChain(server.hub.hubDb).valid).toBe(true);
  }, 30_000);

  it('closes R4-01, R4-06, AC-02/07/08/09 HTTP evidence: delayed freeze across TTL + live /poll-/start-/complete, lock-order safe mounted denial audit, exact per-request audit deltas, post-restart question expiry, live running gen-2 double replay + real mirror recovery, and cross-project worker/job isolation', async () => {
    const rpcPost = (
      url: string,
      token: string,
      path: string,
      input: unknown,
      projectId?: string,
    ) =>
      fetch(`${url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          ...(projectId ? { 'x-project-id': projectId } : {}),
        },
        body: JSON.stringify({ path, input, ...(projectId ? { projectId } : {}) }),
      });
    const fakeHome = makeTmp('tekon-r4-web-home-');
    const repoA = makeTmp('tekon-r4-web-repo-a-');
    const repoB = makeTmp('tekon-r4-web-repo-b-');
    const repoDead = makeTmp('tekon-r4-web-repo-dead-');
    initGitRepo(repoA);
    initGitRepo(repoB);
    initGitRepo(repoDead);

    const server = await createWebServer({
      projectRoot: repoA,
      port: 0,
      userHome: fakeHome,
    });
    servers.push(server);
    await server.listen();

    const projAId = server.hub.defaultProjectId;
    const projB = addHubProject(server.hub.hubDb, { repoPath: repoB, name: 'ProjB-Iso' });
    const projDead = addHubProject(server.hub.hubDb, { repoPath: repoDead, name: 'ProjDead' });
    const ownerSession = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'Owner R4',
      projectIds: ['*'],
    });
    const issuedOrch = await rpcPost(server.url, ownerSession.plaintextToken, 'orchestratorAdmin.issueToken', {
      label: 'orch-r4-web',
      projectIds: [projAId, projDead.id],
      ttlDays: 7,
    });
    expect(issuedOrch.status).toBe(200);
    const { token: orchToken, principal: orchPrincipal } = ((await issuedOrch.json()) as {
      result: { token: string; principal: { id: string } };
    }).result;

    const pApiA = await server.hub.getProjectApi(projAId);
    const wsIdA = getProjectWorkspaceDbId(pApiA.db);
    const now = new Date().toISOString();

    const enrollA = createWorkerEnrollment(server.hub.hubDb, {
      label: 'worker-r4-a',
      projectIds: [projAId],
      trustZone: 'local-trusted',
      issuer: createOwnerLocalPrincipal(),
    });
    const wrkA = redeemWorkerEnrollment(server.hub.hubDb, {
      code: enrollA.enrollmentCode,
      name: 'worker-r4-a',
      os: 'linux',
      arch: 'x64',
      hostname: 'w-a',
      userHome: fakeHome,
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: [],
        capabilities: [],
        hasGui: false,
        computerUse: false,
        labels: ['proj-a-only'],
        executorAuth: { mock: 'authenticated' },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: {
        readOnly: false,
        maxConcurrency: 2,
        allowedExecutors: ['mock'],
        sandboxMode: 'host-process',
        allowedProjectCount: 1,
        allowsAllProjects: false,
      },
    });
    const enrollB = createWorkerEnrollment(server.hub.hubDb, {
      label: 'worker-r4-b',
      projectIds: [projB.id],
      trustZone: 'local-trusted',
      issuer: createOwnerLocalPrincipal(),
    });
    redeemWorkerEnrollment(server.hub.hubDb, {
      code: enrollB.enrollmentCode,
      name: 'worker-r4-b',
      os: 'linux',
      arch: 'x64',
      hostname: 'w-b',
      userHome: fakeHome,
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: [],
        capabilities: [],
        hasGui: false,
        computerUse: false,
        labels: ['proj-b-secret'],
        executorAuth: { mock: 'authenticated' },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: {
        readOnly: false,
        maxConcurrency: 1,
        allowedExecutors: ['mock'],
        sandboxMode: 'host-process',
        allowedProjectCount: 1,
        allowsAllProjects: false,
      },
    });

    const listAllOrchAudits = async (principalId: string) => {
      const items: Array<{ id: string; type: string; payload: Record<string, unknown> }> = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const res = await rpcPost(server.url, ownerSession.plaintextToken, 'orchestratorAdmin.listAudit', {
          principalId,
          limit: 50,
          ...(cursor ? { cursor } : {}),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          result: { events: Array<{ id: string; type: string; payload: Record<string, unknown> }>; nextCursor?: string | null };
        };
        items.push(...body.result.events);
        if (!body.result.nextCursor) break;
        cursor = body.result.nextCursor;
      }
      return items;
    };

    // 1. R4-06: Controlled writeQueue blocker + concurrent normal orchestrator.queryStatus + mounted Project denial audit!
    //    MUST NOT deadlock on Layer 2 <-> Layer 3 lock ordering, finishes quickly & writes Project denial audit!
    const runLock = seedDynamicRunInDb(repoA, projAId, { runId: 'run_r406_lock_order', status: 'paused', blueprintStatus: 'locked' });
    let releaseQueueHold!: () => void;
    const queueHoldP = new Promise<void>((r) => {
      releaseQueueHold = r;
    });
    let queueEntered!: () => void;
    const queueEnteredP = new Promise<void>((r) => {
      queueEntered = r;
    });
    const holderP = pApiA.writeQueue!.enqueue(async () => {
      queueEntered();
      await queueHoldP;
    });
    await queueEnteredP;
    const tLock0 = Date.now();
    const denyDuringHoldP = rpcPost(server.url, orchToken, 'task.approveCheckpoint', { runId: runLock }, projAId);
    const okDuringHoldP = rpcPost(
      server.url,
      orchToken,
      'orchestrator.queryStatus',
      { runId: runLock, idempotencyKey: 'r406_conc_ok_0001', expectedDecisionVersion: null },
      projAId,
    );
    await new Promise((r) => setTimeout(r, 80));
    releaseQueueHold();
    const [denyRes406, okRes406] = await Promise.all([denyDuringHoldP, okDuringHoldP, holderP]);
    expect(Date.now() - tLock0).toBeLessThan(5_000);
    expect(denyRes406.status).toBe(403);
    expect(okRes406.status).toBe(200);
    const projDeny406 = (
      pApiA.db
        .prepare(`select count(*) as c from audit_events where run_id = ? and type = 'orchestrator.command.rejected'`)
        .get(runLock) as { c: number }
    ).c;
    expect(projDeny406).toBe(1);

    // 2. AC-02 / T-04: Exact +1 per-request Owner RPC audit deltas for (a) JSON `null` body, (b) unavailable/deleted DB, (c) removed project!
    const countDeniedFor = async (reason?: string) => {
      const all = await listAllOrchAudits(orchPrincipal.id);
      return all.filter(
        (e) =>
          e.type === 'hub.orchestrator.denied' &&
          (!reason || String(e.payload.reasonCode ?? '') === reason),
      ).length;
    };
    const beforeNull = await countDeniedFor('INVALID_JSON');
    const nullBodyRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${orchToken}`, 'x-project-id': projAId },
      body: 'null',
    });
    expect(nullBodyRes.status).toBe(400);
    expect(await countDeniedFor('INVALID_JSON')).toBe(beforeNull + 1);

    // Unavailable project (remove its directory so getProjectApi fails!) -> exact +1 denial audit with exact reasonCode, runId, idempotencyKey, targetPath & projectId!
    rmSync(repoDead, { recursive: true, force: true });
    const beforeUnavail = await countDeniedFor();
    const unavailRes = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.proposeBlueprint',
      { runId: 'run_dead_1', idempotencyKey: 'dead_proj_key_001', expectedDecisionVersion: 1, blueprint: { summary: 'x', nodes: [{ id: 'n1', name: 'N1', roleId: 'coder' }] } },
      projDead.id,
    );
    expect(unavailRes.status).toBe(409);
    expect(await countDeniedFor()).toBe(beforeUnavail + 1);
    const unavailAudits = (await listAllOrchAudits(orchPrincipal.id)).filter(
      (e) =>
        e.type === 'hub.orchestrator.denied' &&
        String(e.payload.reasonCode ?? '') === 'PROJECT_UNAVAILABLE' &&
        String(e.payload.targetPath ?? '') === 'orchestrator.proposeBlueprint' &&
        String(e.payload.projectId ?? '') === projDead.id &&
        String(e.payload.runId ?? '') === 'run_dead_1' &&
        String(e.payload.idempotencyKey ?? '') === 'dead_proj_key_001',
    );
    expect(unavailAudits.length).toBe(1);

    // Removed project -> exact +1 denial audit with exact PROJECT_NOT_FOUND, runId, idempotencyKey, targetPath & projectId!
    removeHubProject(server.hub.hubDb, projDead.id);
    const beforeRemoved = await countDeniedFor();
    const removedRes = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.proposeBlueprint',
      { runId: 'run_dead_2', idempotencyKey: 'rem_proj_key_0001', expectedDecisionVersion: 1, blueprint: { summary: 'x', nodes: [{ id: 'n1', name: 'N1', roleId: 'coder' }] } },
      projDead.id,
    );
    expect(removedRes.status).toBe(404);
    expect(await countDeniedFor()).toBe(beforeRemoved + 1);
    const remAudits = (await listAllOrchAudits(orchPrincipal.id)).filter(
      (e) =>
        e.type === 'hub.orchestrator.denied' &&
        String(e.payload.reasonCode ?? '') === 'PROJECT_NOT_FOUND' &&
        String(e.payload.targetPath ?? '') === 'orchestrator.proposeBlueprint' &&
        String(e.payload.projectId ?? '') === projDead.id &&
        String(e.payload.runId ?? '') === 'run_dead_2' &&
        String(e.payload.idempotencyKey ?? '') === 'rem_proj_key_0001',
    );
    expect(remAudits.length).toBe(1);

    // 3. AC-08: Real HTTP `orchestrator.retryNode` -> real worker `/poll` + `/start` (gen-2 genuinely RUNNING on Hub!)
    //    -> 2 consecutive HTTP replays with same key -> identical response, single gen-2 job,
    //    AND real command's `hub_audit_mirror` outbox crash recovery verified on BOTH audit chains!
    const runAc08 = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r4_ac08_live_replay',
      status: 'paused',
      blueprintStatus: 'locked',
    });
    pApiA.db
      .prepare(`update workflow_instances set pause_reason = 'worker_attention' where id = ?`)
      .run(runAc08);
    pApiA.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, pause_reason, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, last_diagnostic_code, placement_json, created_at, updated_at)
         values ('n_ac08_live', ?, ?, 'LiveReplay', 'coder', 'failed', 'worker_attention', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', 'provider-unavailable', ?, ?, ?)`,
      )
      .run(runAc08, `phase_${runAc08}_main`, JSON.stringify({ mode: 'prefer', preferredLabels: ['proj-a-only'] }), now, now);
    pApiA.db
      .prepare(
        `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, diagnostic_code, started_at, completed_at)
         values ('att_ac08_live_1', ?, 'n_ac08_live', 'node', 'coder', 1, 'failed', 'mock', 'provider-unavailable', ?, ?)`,
      )
      .run(runAc08, now, now);
    const retryPayload = {
      runId: runAc08,
      nodeId: 'n_ac08_live',
      idempotencyKey: 'ac08_http_live_retry_01',
      expectedDecisionVersion: 1,
      expectedAttemptGeneration: 1,
      reason: 'Retry on remote worker',
    };
    const r08First = await rpcPost(server.url, orchToken, 'orchestrator.retryNode', retryPayload, projAId);
    expect(r08First.status).toBe(200);
    const r08FirstBody = (await r08First.json()) as { result: { commandId: string; attemptGeneration: number; replayed: boolean } };
    expect(r08FirstBody.result.attemptGeneration).toBe(2);
    expect(r08FirstBody.result.replayed).toBe(false);
    // Wait briefly for gen-2 job to be enqueued on Hub, then claim & START it via real worker HTTP protocol!
    let gen2JobId: string | null = null;
    for (let i = 0; i < 40; i++) {
      const row = server.hub.hubDb
        .prepare(`select id from hub_worker_jobs where project_id = ? and run_id = ? and node_id = 'n_ac08_live' order by created_at desc limit 1`)
        .get(projAId, runAc08) as { id: string } | undefined;
      if (row) {
        gen2JobId = row.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(gen2JobId).toBeTruthy();
    const poll08 = (await (
      await fetch(`${server.url}/api/worker/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrkA.token}` },
        body: JSON.stringify({}),
      })
    ).json()) as { claimed: { jobId: string; envelope: { leaseId: string } } | null };
    expect(poll08.claimed?.jobId).toBe(gen2JobId);
    const start08 = await fetch(`${server.url}/api/worker/job/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wrkA.token}` },
      body: JSON.stringify({ jobId: gen2JobId, leaseId: poll08.claimed!.envelope.leaseId }),
    });
    expect(start08.status).toBe(200);
    const start08Json = (await start08.json()) as { executionToken: string };
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(gen2JobId) as { status: string }).status,
    ).toBe('running');
    // 2 consecutive replays while gen-2 is LIVE RUNNING on Hub -> identical response, zero extra jobs!
    const rep08A = await rpcPost(server.url, orchToken, 'orchestrator.retryNode', retryPayload, projAId);
    const rep08B = await rpcPost(server.url, orchToken, 'orchestrator.retryNode', retryPayload, projAId);
    expect(rep08A.status).toBe(200);
    expect(rep08B.status).toBe(200);
    expect(((await rep08A.json()) as { result: { commandId: string; replayed: boolean } }).result).toMatchObject({
      commandId: r08FirstBody.result.commandId,
      replayed: true,
    });
    expect(((await rep08B.json()) as { result: { commandId: string; replayed: boolean } }).result).toMatchObject({
      commandId: r08FirstBody.result.commandId,
      replayed: true,
    });
    expect(
      (server.hub.hubDb.prepare('select count(*) as c from hub_worker_jobs where run_id = ?').get(runAc08) as { c: number }).c,
    ).toBe(1);
    // AC-08: Verify BOTH consecutive replays recorded distinct entries in Project audit AND Hub audit!
    const projReplayAudits08 = pApiA.db
      .prepare(`select count(*) as c from audit_events where run_id = ? and type = 'orchestrator.command.replayed'`)
      .get(runAc08) as { c: number };
    expect(projReplayAudits08.c).toBe(2);
    const hubReplayAudits08 = listHubAuditEvents(server.hub.hubDb, { projectId: projAId, limit: 200 }).filter(
      (e) => e.type === 'hub.orchestrator.command_replayed' && e.payload.runId === runAc08,
    );
    expect(hubReplayAudits08.length).toBe(2);
    // AC-08: Simulate genuine first-delivery crash (an unmirrored command outbox row whose mirror event
    // has NEVER been written to Hub DB before shutdown; server2 restart sweep auto-delivers it!)
    const unmirroredCmdId = 'cmd_ac08_unmirrored_first_crash';
    enqueueOrchestratorOutboxInTx(pApiA.db, {
      dedupKey: `mirror:${unmirroredCmdId}`,
      commandId: unmirroredCmdId,
      runId: runAc08,
      actionKind: 'hub_audit_mirror',
      payload: {
        type: 'hub.orchestrator.command_executed',
        principalId: orchPrincipal.id,
        principalKind: 'orchestrator',
        surface: 'http',
        auditPayload: { commandId: unmirroredCmdId, runId: runAc08, commandType: 'retry_node', outcome: 'applied' },
      },
      nowIso: now,
    });
    expect(
      listHubAuditEvents(server.hub.hubDb, { projectId: projAId, limit: 200 }).filter(
        (e) => e.payload.commandId === unmirroredCmdId,
      ).length,
    ).toBe(0);
    expect(verifyRunAuditChainSync(pApiA.db, runAc08).valid).toBe(true);
    expect(verifyHubAuditChain(server.hub.hubDb).valid).toBe(true);

    // Complete gen-2 with real result_json summary & documentContent for AC-09 remote output + cross-project isolation check!
    const comp08 = await fetch(`${server.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wrkA.token}` },
      body: JSON.stringify({
        jobId: gen2JobId,
        leaseId: poll08.claimed!.envelope.leaseId,
        executionToken: start08Json.executionToken,
        status: 'completed',
        result: {
          summary: 'AC09_REMOTE_SUMMARY_TEXT',
          documentContent: '# AC09 Remote Doc Content',
        },
      }),
    });
    expect(comp08.status).toBe(200);
    // Also enqueue & populate a Project B worker job WITH recognizable remote output to verify Project A's queryStatus
    // filters out BOTH Project B's workers AND Project B's job/remote outputs!
    const { job: jobB } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projB.id,
      workspaceDbId: 'ws_proj_b_iso',
      runId: runAc08, // same runId string on different project!
      nodeId: 'n_b_secret',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer' },
      requiresWrite: false,
      payload: { prompt: 'secret b', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set status = 'completed', result_json = ?, error_message = 'PROJ_B_SECRET_ERR' where id = ?`)
      .run(JSON.stringify({ summary: 'PROJ_B_SECRET_SUMMARY_999', documentContent: '# PROJ_B_SECRET_DOC' }), jobB.id);
    const qIso = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.queryStatus',
      { runId: runAc08, idempotencyKey: 'ac09_iso_query_0001', expectedDecisionVersion: null },
      projAId,
    );
    expect(qIso.status).toBe(200);
    const qIsoBody = (await qIso.json()) as {
      result: {
        projection: {
          onlineWorkers: Array<{ workerId: string; name: string; labels: string[] }>;
          untrustedRemoteOutputs: { items: Array<{ fieldKind: string; content: string; sourceRef: Record<string, unknown> }> };
        };
      };
    };
    // Project A query sees worker-r4-a, NEVER worker-r4-b (Project B only)!
    expect(qIsoBody.result.projection.onlineWorkers.some((w) => w.name === 'worker-r4-a')).toBe(true);
    expect(qIsoBody.result.projection.onlineWorkers.some((w) => w.name === 'worker-r4-b')).toBe(false);
    // Project A query NEVER leaks Project B's job or remote output!
    expect(
      qIsoBody.result.projection.untrustedRemoteOutputs.items.some(
        (i) => i.sourceRef.jobId === jobB.id || i.content.includes('PROJ_B_SECRET'),
      ),
    ).toBe(false);
    // Real Hub remote result summary & documentContent both appear as untrusted envelopes!
    expect(
      qIsoBody.result.projection.untrustedRemoteOutputs.items.some(
        (i) => i.fieldKind === 'worker_result_summary' && i.content.includes('AC09_REMOTE_SUMMARY_TEXT'),
      ),
    ).toBe(true);
    expect(
      qIsoBody.result.projection.untrustedRemoteOutputs.items.some(
        (i) => i.fieldKind === 'worker_result_document' && i.content.includes('AC09 Remote Doc Content'),
      ),
    ).toBe(true);

    // 4. R4-01 & AC-07: Restart server WHILE open question is STILL OPEN & expires AFTER restart,
    //    AND delayed freeze outbox recovers job across TTL deadline -> real worker /poll + /start + /complete!
    const runExpRestart = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r4_ac07_exp_restart',
      status: 'running',
      blueprintStatus: 'locked',
    });
    const freezeAtMs = Date.now() - 6_000;
    const freezeAtIso = new Date(freezeAtMs).toISOString();
    const { job: expJob } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: runExpRestart,
      nodeId: 'n_exp_r4',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer', preferredLabels: ['proj-a-only'] },
      requiresWrite: false,
      queueTtlMs: 3_000,
      payload: { prompt: 'survive freeze + restart expiry', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: expJob.id, attempt: 1 });
    pApiA.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt, created_at, updated_at)
         values ('n_exp_r4', ?, ?, 'ExpR4', 'coder', 'running', 'none', '[]', '[]', 1, 1, 'remote_engine', ?, ?, 1, ?, ?)`,
      )
      .run(runExpRestart, `phase_${runExpRestart}_main`, expJob.id, expJob.id, freezeAtIso, freezeAtIso);
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id = ?')
      .run(new Date(freezeAtMs + 3_000).toISOString(), expJob.id);
    // Simulate premature sweeper before delayed freeze outbox arrived!
    sweepExpiredWorkerLeases(server.hub.hubDb);
    pApiA.db
      .prepare(`update workflow_instances set status = 'paused', pause_reason = 'awaiting_human_answer', freeze_epoch = 1, queue_freeze_since_at = ? where id = ?`)
      .run(freezeAtIso, runExpRestart);
    pApiA.db
      .prepare(
        `insert into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, expires_at, created_at, updated_at)
         values ('q_exp_after_restart', ?, ?, 'orchestrator', 'Expires after restart', '[]', 'open', ?, ?, ?)`,
      )
      .run(runExpRestart, orchPrincipal.id, new Date(Date.now() + 250).toISOString(), freezeAtIso, freezeAtIso);
    enqueueOrchestratorOutboxInTx(pApiA.db, {
      dedupKey: `r4_exp_freeze_ep1`,
      commandId: 'cmd_r4_exp_ask',
      runId: runExpRestart,
      actionKind: 'freeze_queued_jobs',
      payload: { freezeEpoch: 1, frozenAtIso: freezeAtIso },
      nowIso: freezeAtIso,
    });
    // R5-01: DO NOT pre-flush `freeze_queued_jobs` before shutdown! Leave freeze outbox UNDELIVERED
    // AND leave question expires_at in the PAST so server2 restarts across BOTH expired job deadline AND expired question!
    pApiA.db
      .prepare(`update run_questions set expires_at = ? where id = 'q_exp_after_restart'`)
      .run(new Date(Date.now() - 100).toISOString());
    expect(
      (server.hub.hubDb.prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(expJob.id) as { status: string; queue_ttl_remaining_ms: number | null }),
    ).toEqual({ status: 'needs_worker_attention', queue_ttl_remaining_ms: null });

    // Close & RESTART WebServer with UNDELIVERED freeze outbox + expired question + expired job!
    await server.close();
    servers.pop();
    const server2 = await createWebServer({ projectRoot: repoA, port: 0, userHome: fakeHome });
    servers.push(server2);
    await server2.listen();
    // Startup automatic sweep (sweepOrchestratorQuestionsAndOutboxStep) delivers freeze/expiry/unfreeze with frozenAtIso TTL compensation
    // AND automatically delivers the AC-08 unmirrored first-delivery hub_audit_mirror outbox row!
    const pApiA2 = await server2.hub.getProjectApi(projAId);
    await server2.hub.sweepOrchestratorQuestionsAndOutboxStep();
    expect(
      listHubAuditEvents(server2.hub.hubDb, { projectId: projAId, limit: 200 }).filter(
        (e) => e.payload.commandId === unmirroredCmdId,
      ).length,
    ).toBe(1);
    expect(
      (pApiA2.db.prepare(`select completed_at from orchestrator_post_commit_outbox where command_id = ?`).get(unmirroredCmdId) as { completed_at: string | null }).completed_at,
    ).not.toBeNull();
    // Job is now recovered to queued, unfrozen with fresh deadline, and claimable via real HTTP /poll -> /start -> /complete!
    const pollExp = (await (
      await fetch(`${server2.url}/api/worker/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrkA.token}` },
        body: JSON.stringify({}),
      })
    ).json()) as { claimed: { jobId: string; envelope: { leaseId: string } } | null };
    expect(pollExp.claimed?.jobId).toBe(expJob.id);
    const startExp = (await (
      await fetch(`${server2.url}/api/worker/job/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrkA.token}` },
        body: JSON.stringify({ jobId: expJob.id, leaseId: pollExp.claimed!.envelope.leaseId }),
      })
    ).json()) as { executionToken: string };
    const compExp = await fetch(`${server2.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wrkA.token}` },
      body: JSON.stringify({
        jobId: expJob.id,
        leaseId: pollExp.claimed!.envelope.leaseId,
        executionToken: startExp.executionToken,
        status: 'completed',
        result: { summary: 'completed after restart expiry' },
      }),
    });
    expect(compExp.status).toBe(200);
    expect(verifyHubAuditChain(server2.hub.hubDb).valid).toBe(true);
  }, 30_000);

  it('closes R6-02 & R6-08 #6/#7: premature queue_ttl_expired consumed by Project before delayed freeze/unfreeze recovers 3-way cleanly to Worker completion, AND same real commandId first-delivery Hub mirror crash auto-recovers on restart & replays idempotently', async () => {
    const rpcPost = (
      url: string,
      token: string,
      path: string,
      input: unknown,
      projectId?: string,
    ) =>
      fetch(`${url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          ...(projectId ? { 'x-project-id': projectId } : {}),
        },
        body: JSON.stringify({ path, input, ...(projectId ? { projectId } : {}) }),
      });
    const fakeHome = makeTmp('tekon-r6-home-');
    const repoA = makeTmp('tekon-r6-repo-');
    initGitRepo(repoA);

    const server = await createWebServer({ projectRoot: repoA, port: 0, userHome: fakeHome });
    servers.push(server);
    await server.listen();

    const projAId = server.hub.defaultProjectId;
    const pApiA = await server.hub.getProjectApi(projAId);
    const wsIdA = getProjectWorkspaceDbId(pApiA.db);
    const ownerSession = createOwnerSessionPrincipal(server.hub.hubDb);
    const issueRes = await rpcPost(
      server.url,
      ownerSession.plaintextToken,
      'orchestratorAdmin.issueToken',
      { label: 'r6-orch', projectIds: [projAId], ttlDays: 7 },
      projAId,
    );
    expect(issueRes.status).toBe(200);
    const { token: orchToken, principal: orchPrincipal } = (
      (await issueRes.json()) as { result: { token: string; principal: { id: string } } }
    ).result;

    const enroll = createWorkerEnrollment(server.hub.hubDb, {
      label: 'worker-r6',
      projectIds: [projAId],
      trustZone: 'local-trusted',
      issuer: createOwnerLocalPrincipal(),
    });
    const wrk = redeemWorkerEnrollment(server.hub.hubDb, {
      code: enroll.enrollmentCode,
      name: 'worker-r6',
      hostname: 'host-r6',
      os: 'linux',
      arch: 'x64',
      userHome: fakeHome,
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: [],
        capabilities: [],
        hasGui: false,
        computerUse: false,
        labels: [],
        executorAuth: { mock: 'authenticated' },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: {
        readOnly: false,
        maxConcurrency: 2,
        allowedExecutors: ['mock'],
        sandboxMode: 'host-process',
        allowedProjectCount: 1,
        allowsAllProjects: false,
      },
    });

    // -------------------------------------------------------------------------
    // Part A (R6-02 + R6-08 #6): Hub sweeper prematurely marks `queue_ttl_expired`,
    // REAL `pApiA.reconcileRemoteWorkerJobs` consumes it into Project (`paused / worker_attention`),
    // then delayed freeze/expiry/unfreeze on restart restores Hub job AND Project node -> real Worker completes!
    // -------------------------------------------------------------------------
    const run602 = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r602_consumed_ttl',
      status: 'running',
      blueprintStatus: 'locked',
    });
    const freezeAtMs = Date.now() - 8_000;
    const freezeAtIso = new Date(freezeAtMs).toISOString();
    const { job: job602 } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: run602,
      nodeId: 'n_r602',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer' },
      requiresWrite: false,
      payload: { prompt: 'r602 task', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job602.id, attempt: 1 });
    // Ensure job & attempt created_at <= freezeAtIso and original deadline > freezeAtIso (but already in the past now)
    server.hub.hubDb
      .prepare('update hub_worker_jobs set created_at = ?, queue_deadline_at = ? where id = ?')
      .run(new Date(freezeAtMs - 1_000).toISOString(), new Date(freezeAtMs + 3_000).toISOString(), job602.id);
    server.hub.hubDb
      .prepare('update hub_worker_job_attempts set created_at = ? where job_id = ?')
      .run(new Date(freezeAtMs - 1_000).toISOString(), job602.id);
    pApiA.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt, created_at, updated_at)
         values ('n_r602', ?, ?, 'R602Node', 'coder', 'pending', 'none', '[]', '[]', 1, 1, 'remote_engine', ?, ?, 1, ?, ?)`,
      )
      .run(run602, `phase_${run602}_main`, job602.id, job602.id, freezeAtIso, freezeAtIso);

    // 1. Premature Hub sweep expires job BEFORE freeze arrives, AND Project genuinely consumes `queue_ttl_expired`!
    sweepExpiredWorkerLeases(server.hub.hubDb);
    await pApiA.reconcileRemoteWorkerJobs?.(run602);
    expect(
      pApiA.db
        .prepare('select status, pause_reason, last_diagnostic_code from nodes where id = ?')
        .get('n_r602'),
    ).toEqual({ status: 'paused', pause_reason: 'worker_attention', last_diagnostic_code: 'queue_ttl_expired' });
    expect(
      pApiA.db
        .prepare(`select status, diagnostic_code from execution_attempts where id = ?`)
        .get(`att_wjob_${job602.id}_a1`),
    ).toEqual({ status: 'interrupted', diagnostic_code: 'queue_ttl_expired' });

    // 2. Now authoritative freeze + expired question + undelivered freeze outbox exist before crash/restart!
    pApiA.db
      .prepare(`update workflow_instances set status = 'paused', pause_reason = 'worker_attention', freeze_epoch = 1, queue_freeze_since_at = ? where id = ?`)
      .run(freezeAtIso, run602);
    pApiA.db
      .prepare(
        `insert into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, expires_at, created_at, updated_at)
         values ('q_r602_exp', ?, ?, 'orchestrator', 'R602 expire', '[]', 'open', ?, ?, ?)`,
      )
      .run(run602, orchPrincipal.id, new Date(Date.now() - 200).toISOString(), freezeAtIso, freezeAtIso);
    enqueueOrchestratorOutboxInTx(pApiA.db, {
      dedupKey: 'r602_freeze_ep1',
      commandId: 'cmd_r602_ask',
      runId: run602,
      actionKind: 'freeze_queued_jobs',
      payload: { freezeEpoch: 1, frozenAtIso: freezeAtIso },
      nowIso: freezeAtIso,
    });

    // -------------------------------------------------------------------------
    // Part B (R6-08 #7): Real `orchestrator.pauseRun` commits ledger + Project audit + outbox,
    // simulate crash BEFORE first Hub mirror delivery (using a real pause command via runtime with zero Hub mirror rows),
    // then restart `server2` -> auto-delivers Hub mirror -> HTTP replay with SAME key returns SAME commandId!
    // -------------------------------------------------------------------------
    const run608Mir = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r608_real_mirror_crash',
      status: 'running',
      blueprintStatus: 'locked',
    });
    // Temporarily open a throwaway separate hubDb in memory/tmp? No — run real HTTP pauseRun, OR call runtime.orchestratorPauseRun
    // with a stubbed hubDb? Even cleaner: call real `pApiA.workbench.orchestratorPauseRun` where `ctx.hubDb` is passed a read-only
    // handle? Wait: `orchestratorPauseRun` writes Project FIRST, then flushes outbox to `ctx.hubDb` best-effort (ignoring mirror errors)!
    // So passing a closed/read-only hubDb for ONLY the mirror step causes Project to commit REAL ledger + REAL Project audit + REAL pending outbox,
    // while Hub mirror genuinely fails first delivery with ZERO rows written to server.hub.hubDb!
    const realPauseKey = 'r608_real_pause_mirror_001';
    const readonlyHub = openTekonDatabase({ filename: join(fakeHome, '.tekon', 'hub', 'hub.sqlite'), readonly: true });
    const rtMir = createWorkbenchRuntime({
      db: pApiA.db,
      writeQueue: pApiA.writeQueue ?? createWriteQueue(),
      repoPath: repoA,
      userHome: fakeHome,
      builtInRolesDir: join(process.cwd(), 'roles'),
      builtInWorkflowsDir: join(process.cwd(), 'workflows'),
      discovery: {
        async getSnapshot() {
          return { probedAt: freezeAtIso, agents: [] };
        },
        async refresh() {
          return { probedAt: freezeAtIso, agents: [] };
        },
        async getAgent() {
          return undefined;
        },
      },
      resolver: createProviderAdapterResolver({ repoPath: repoA, defaultDriver: 'mock' }),
    });
    const realPauseRes = await rtMir.orchestratorPauseRun(
      {
        principal: {
          id: orchPrincipal.id,
          kind: 'orchestrator',
          label: 'r6-orch',
          scopes: ['read', 'operate'],
          projectIds: [projAId],
          userId: null,
          createdByPrincipalId: 'prn_owner_local',
          createdAt: freezeAtIso,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          revokedAt: null,
          lastUsedAt: null,
        },
        projectId: projAId,
        surface: 'http',
        hubDb: readonlyHub,
        userHome: fakeHome,
        systemActor: createOwnerLocalPrincipal(),
      },
      {
        runId: run608Mir,
        idempotencyKey: realPauseKey,
        expectedDecisionVersion: 1,
        reason: 'Pause before mirror crash',
      },
    );
    await rtMir.shutdown();
    readonlyHub.close();
    const realCmdId = realPauseRes.commandId;
    expect(realPauseRes.replayed).toBe(false);
    // BEFORE restart: Project ledger + Project audit exist, outbox is STILL pending, and Hub DB has ZERO mirror events for realCmdId!
    expect(
      pApiA.db.prepare('select command_id from orchestrator_command_ledger where command_id = ?').get(realCmdId),
    ).toBeDefined();
    expect(
      (pApiA.db.prepare(`select count(*) as c from audit_events where run_id = ? and type = 'orchestrator.command.accepted'`).get(run608Mir) as { c: number }).c,
    ).toBe(1);
    expect(
      (pApiA.db.prepare(`select completed_at from orchestrator_post_commit_outbox where command_id = ? and action_kind = 'hub_audit_mirror'`).get(realCmdId) as { completed_at: string | null }).completed_at,
    ).toBeNull();
    expect(
      listHubAuditEvents(server.hub.hubDb, { projectId: projAId, limit: 200 }).filter(
        (e) => e.payload.commandId === realCmdId,
      ).length,
    ).toBe(0);

    // Restart WebServer (`server2`)!
    await server.close();
    servers.pop();
    const server2 = await createWebServer({ projectRoot: repoA, port: 0, userHome: fakeHome });
    servers.push(server2);
    await server2.listen();

    const pApiA2 = await server2.hub.getProjectApi(projAId);
    // 1. Startup sweep automatically delivers: (a) R6-02 freeze/expiry/unfreeze, AND (b) R6-08 #7 pending Hub mirror for `realCmdId`!
    await server2.hub.sweepOrchestratorQuestionsAndOutboxStep();
    await pApiA2.reconcileRemoteWorkerJobs?.(run602);

    // Verify R6-02 Project node & Run recovered from premature `worker_attention` and premature `interrupted` attempt cleared!
    expect(
      pApiA2.db.prepare('select status, pause_reason, last_diagnostic_code from nodes where id = ?').get('n_r602'),
    ).toEqual({ status: 'pending', pause_reason: null, last_diagnostic_code: null });
    expect(
      pApiA2.db.prepare(`select id from execution_attempts where id = ?`).get(`att_wjob_${job602.id}_a1`),
    ).toBeUndefined();
    expect(
      pApiA2.db.prepare('select status, pause_reason from workflow_instances where id = ?').get(run602),
    ).toEqual({ status: 'running', pause_reason: null });

    // Real Worker completes recovered Job 602 via HTTP /poll -> /start -> /complete -> reconcile!
    const poll602 = (await (
      await fetch(`${server2.url}/api/worker/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk.token}` },
        body: JSON.stringify({}),
      })
    ).json()) as { claimed: { jobId: string; envelope: { leaseId: string } } | null };
    expect(poll602.claimed?.jobId).toBe(job602.id);
    const start602 = (await (
      await fetch(`${server2.url}/api/worker/job/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk.token}` },
        body: JSON.stringify({ jobId: job602.id, leaseId: poll602.claimed!.envelope.leaseId }),
      })
    ).json()) as { executionToken: string };
    const comp602 = await fetch(`${server2.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk.token}` },
      body: JSON.stringify({
        jobId: job602.id,
        leaseId: poll602.claimed!.envelope.leaseId,
        executionToken: start602.executionToken,
        status: 'completed',
        result: { summary: 'R602 completed cleanly' },
      }),
    });
    expect(comp602.status).toBe(200);
    await pApiA2.reconcileRemoteWorkerJobs?.(run602);
    expect(
      pApiA2.db.prepare('select status, last_diagnostic_code from nodes where id = ?').get('n_r602'),
    ).toEqual({ status: 'passed', last_diagnostic_code: null });
    expect(
      pApiA2.db.prepare(`select status from execution_attempts where id = ?`).get(`att_wjob_${job602.id}_a1`),
    ).toEqual({ status: 'passed' });
    // R7-07: Also verify Hub attempt diagnostic was cleared to NULL!
    expect(
      (server2.hub.hubDb.prepare('select diagnostic_code from hub_worker_job_attempts where job_id = ? and attempt = 1').get(job602.id) as { diagnostic_code: string | null }).diagnostic_code,
    ).toBeNull();

    // Part C (R7-01 + R7-07 AC-07): Cross-epoch freeze convergence + late stale-epoch freeze immunity + rework post-commit crash recovery -> real HTTP /poll + /start + /complete!
    const run707Ce = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r707_ce_rework',
      status: 'running',
      blueprintStatus: 'locked',
    });
    const ceNow = new Date().toISOString();
    const { job: ceJob } = enqueueEngineWorkerJob(server2.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: run707Ce,
      nodeId: 'n_ce_sib',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer', queueTtlMs: 60_000 },
      requiresWrite: false,
      payload: { prompt: 'cross-epoch + late freeze', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server2.hub.hubDb, { jobId: ceJob.id, attempt: 1 });
    pApiA2.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt, created_at, updated_at)
         values ('n_ce_sib', ?, ?, 'CeSibNode', 'coder', 'pending', 'none', '[]', '[]', 1, 1, 'remote_engine', ?, ?, 1, ?, ?)`,
      )
      .run(run707Ce, `phase_${run707Ce}_main`, ceJob.id, ceJob.id, ceNow, ceNow);
    // Cross-epoch freeze: epoch 1 -> epoch 2 (preserving remaining TTL) -> epoch 2 unfreeze -> late epoch 1 freeze ignored!
    freezeQueuedWorkerJobsForRun(server2.hub.hubDb, { projectId: projAId, workspaceDbId: wsIdA, runId: run707Ce, freezeEpoch: 1, frozenAtIso: ceNow });
    freezeQueuedWorkerJobsForRun(server2.hub.hubDb, { projectId: projAId, workspaceDbId: wsIdA, runId: run707Ce, freezeEpoch: 2, frozenAtIso: ceNow });
    unfreezeQueuedWorkerJobsForRun(server2.hub.hubDb, { projectId: projAId, workspaceDbId: wsIdA, runId: run707Ce, freezeEpoch: 2, frozenAtIso: ceNow });
    expect(
      freezeQueuedWorkerJobsForRun(server2.hub.hubDb, { projectId: projAId, workspaceDbId: wsIdA, runId: run707Ce, freezeEpoch: 1, frozenAtIso: ceNow }),
    ).toEqual([]);
    // Real HTTP Worker claims, starts & completes ceJob after cross-epoch unfreeze & late stale freeze!
    const pollCe = (await (
      await fetch(`${server2.url}/api/worker/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk.token}` },
        body: JSON.stringify({}),
      })
    ).json()) as { claimed: { jobId: string; envelope: { leaseId: string } } | null };
    expect(pollCe.claimed?.jobId).toBe(ceJob.id);
    const startCe = (await (
      await fetch(`${server2.url}/api/worker/job/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk.token}` },
        body: JSON.stringify({ jobId: ceJob.id, leaseId: pollCe.claimed!.envelope.leaseId }),
      })
    ).json()) as { executionToken: string };
    const compCe = await fetch(`${server2.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk.token}` },
      body: JSON.stringify({
        jobId: ceJob.id,
        leaseId: pollCe.claimed!.envelope.leaseId,
        executionToken: startCe.executionToken,
        status: 'completed',
        result: {
          summary: 'cross-epoch completed',
          usage: { inputTokens: 60, outputTokens: 20, driver: 'mock', model: 'mock-default' },
        },
      }),
    });
    expect(compCe.status).toBe(200);
    await server2.hub.flushPendingBudgetOutboxStep(10);
    // R9-04 #1: Strictly EXACT 1 settlement for ceJob + 0 active reservations!
    expect(
      (pApiA2.db.prepare('select count(*) as c from run_budget_events where idempotency_key = ?').get(`worker_job:${ceJob.id}:1:inv1`) as { c: number }).c,
    ).toBe(1);
    expect(
      (pApiA2.db.prepare('select count(*) as c from run_budget_reservations where run_id = ?').get(run707Ce) as { c: number }).c,
    ).toBe(0);

    // REAL reworkFromNode transaction clearing last blocker -> simulated crash BEFORE Hub unfreeze delivered ->
    // server3 restart auto-unfreezes via REAL rework outbox row -> real HTTP /poll + /start + /complete + unique budget settlement!
    const run707Rw = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r707_rework_crash',
      status: 'paused',
      blueprintStatus: 'locked',
    });
    const rwFreezeIso = new Date(Date.now() - 2_000).toISOString();
    pApiA2.db
      .prepare(`update workflow_instances set pause_reason = 'confirm_checkpoint', freeze_epoch = 1, queue_freeze_since_at = ?, current_node_id = 'n_rw_a' where id = ?`)
      .run(rwFreezeIso, run707Rw);
    const { job: rwJob } = enqueueEngineWorkerJob(server2.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: run707Rw,
      nodeId: 'n_rw_sib',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer', queueTtlMs: 60_000 },
      requiresWrite: false,
      payload: { prompt: 'rework sibling unfreeze', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server2.hub.hubDb, { jobId: rwJob.id, attempt: 1 });
    pApiA2.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, pause_reason, confirm_after, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt, created_at, updated_at)
         values ('n_rw_root', ?, ?, 'ReworkRoot', 'coder', 'passed', null, 0, 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', null, null, null, null, ?, ?),
                ('n_rw_a', ?, ?, 'ReworkTargetA', 'coder', 'paused', 'confirm_checkpoint', 0, 'none', '[]', '["n_rw_root"]', 2, 1, 'mock', 'mock-default', null, null, null, null, ?, ?),
                ('n_rw_sib', ?, ?, 'RwSibNode', 'coder', 'pending', null, 0, 'none', '[]', '["n_rw_root"]', 3, 1, 'mock', 'mock-default', 'remote_engine', ?, ?, 1, ?, ?)`,
      )
      .run(
        run707Rw,
        `phase_${run707Rw}_main`,
        rwFreezeIso,
        rwFreezeIso,
        run707Rw,
        `phase_${run707Rw}_main`,
        rwFreezeIso,
        rwFreezeIso,
        run707Rw,
        `phase_${run707Rw}_main`,
        rwJob.id,
        rwJob.id,
        rwFreezeIso,
        rwFreezeIso,
      );
    freezeQueuedWorkerJobsForRun(server2.hub.hubDb, { projectId: projAId, workspaceDbId: wsIdA, runId: run707Rw, freezeEpoch: 1, frozenAtIso: rwFreezeIso });
    // Execute the REAL `reworkFromNode` transaction with a Hub bridge that crashes BEFORE Hub unfreeze delivery!
    const rtRwCrash = createWorkbenchRuntime({
      db: pApiA2.db,
      writeQueue: pApiA2.writeQueue ?? createWriteQueue(),
      repoPath: repoA,
      userHome: fakeHome,
      builtInRolesDir: join(process.cwd(), 'roles'),
      builtInWorkflowsDir: join(process.cwd(), 'workflows'),
      discovery: {
        async getSnapshot() {
          return { probedAt: ceNow, agents: [] };
        },
        async refresh() {
          return { probedAt: ceNow, agents: [] };
        },
        async getAgent() {
          return undefined;
        },
      },
      resolver: createProviderAdapterResolver({ repoPath: repoA, defaultDriver: 'mock' }),
      placementHubBridge: {
        projectId: projAId,
        workspaceDbId: wsIdA,
        routeWorker: async () => {
          throw new Error('not used');
        },
        enqueueEngineJob: async () => {
          throw new Error('not used');
        },
        findEngineJobByDispatchKey: async () => null,
        commitEngineJobAnchor: async () => true,
        listWorkerJobsForRun: async () => [],
        getWorkerJob: async () => null,
        cancelJobsForRun: async () => ({ cancelledJobIds: [], skippedPendingJobIds: [] }),
        freezeQueuedJobsForRun: async () => [],
        unfreezeQueuedJobsForRun: async () => {
          throw new Error('SIMULATED_CRASH_BEFORE_HUB_UNFREEZE');
        },
      },
    });
    await expect(rtRwCrash.reworkFromNode(run707Rw, 'n_rw_a', 'Real rework clearing confirm_checkpoint')).rejects.toThrow(
      /SIMULATED_CRASH_BEFORE_HUB_UNFREEZE/u,
    );
    await rtRwCrash.shutdown();
    // Verify REAL reworkFromNode cleared queue_freeze_since_at & wrote REAL pending `unfreeze_queued_jobs` outbox row, while Hub job is STILL frozen!
    expect(
      (pApiA2.db.prepare('select queue_freeze_since_at from workflow_instances where id = ?').get(run707Rw) as { queue_freeze_since_at: string | null }).queue_freeze_since_at,
    ).toBeNull();
    expect(
      (pApiA2.db.prepare(`select count(*) as c from orchestrator_post_commit_outbox where run_id = ? and action_kind = 'unfreeze_queued_jobs' and completed_at is null`).get(run707Rw) as { c: number }).c,
    ).toBe(1);
    expect(
      (server2.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(rwJob.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms,
    ).not.toBeNull();
    await server2.close();
    servers.pop();
    const server3 = await createWebServer({ projectRoot: repoA, port: 0, userHome: fakeHome });
    servers.push(server3);
    await server3.listen();
    const pApiA3Pre = await server3.hub.getProjectApi(projAId);
    await server3.hub.sweepOrchestratorQuestionsAndOutboxStep();
    expect(
      server3.hub.hubDb
        .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(rwJob.id),
    ).toEqual({ status: 'queued', queue_ttl_remaining_ms: null });
    expect(
      pApiA3Pre.db.prepare('select status, pause_reason from workflow_instances where id = ?').get(run707Rw),
    ).toEqual({ status: 'running', pause_reason: null });
    const pollRw = (await (
      await fetch(`${server3.url}/api/worker/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk.token}` },
        body: JSON.stringify({}),
      })
    ).json()) as { claimed: { jobId: string; envelope: { leaseId: string } } | null };
    expect(pollRw.claimed?.jobId).toBe(rwJob.id);
    const startRw = (await (
      await fetch(`${server3.url}/api/worker/job/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk.token}` },
        body: JSON.stringify({ jobId: rwJob.id, leaseId: pollRw.claimed!.envelope.leaseId }),
      })
    ).json()) as { executionToken: string };
    const compRw = await fetch(`${server3.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk.token}` },
      body: JSON.stringify({
        jobId: rwJob.id,
        leaseId: pollRw.claimed!.envelope.leaseId,
        executionToken: startRw.executionToken,
        status: 'completed',
        result: {
          summary: 'rework sibling completed after crash restart',
          usage: { inputTokens: 70, outputTokens: 30, driver: 'mock', model: 'mock-default' },
        },
      }),
    });
    expect(compRw.status).toBe(200);
    await server3.hub.flushPendingBudgetOutboxStep(10);
    // Point subsequent R6-08 #7 replay assertions at live `server3` (persisted Hub & Project DBs)
    const pApiA3 = await server3.hub.getProjectApi(projAId);
    await pApiA3.reconcileRemoteWorkerJobs?.(run707Rw);
    await pApiA3.workbenchRuntime.waitForIdle(run707Rw);
    // R9-04 #1: Strictly EXACT 1 settlement for rwJob (`worker_job:${rwJob.id}:1:inv1`) + 0 active reservations!
    expect(
      (pApiA3.db.prepare('select count(*) as c from run_budget_events where idempotency_key = ?').get(`worker_job:${rwJob.id}:1:inv1`) as { c: number }).c,
    ).toBe(1);
    expect(
      (pApiA3.db.prepare('select count(*) as c from run_budget_reservations where run_id = ?').get(run707Rw) as { c: number }).c,
    ).toBe(0);
    expect(
      (pApiA3.db.prepare('select status from nodes where id = ?').get('n_rw_sib') as { status: string }).status,
    ).toBe('passed');
    expect(
      listHubAuditEvents(server3.hub.hubDb, { projectId: projAId, limit: 200 }).filter(
        (e) => e.type === 'hub.orchestrator.command_accepted' && e.payload.commandId === realCmdId,
      ).length,
    ).toBe(1);
    const replay608 = await rpcPost(
      server3.url,
      orchToken,
      'orchestrator.pauseRun',
      {
        runId: run608Mir,
        idempotencyKey: realPauseKey,
        expectedDecisionVersion: 1,
        reason: 'Pause before mirror crash',
      },
      projAId,
    );
    expect(replay608.status).toBe(200);
    const replay608Body = (await replay608.json()) as { result: { commandId: string; replayed: boolean; decisionVersion: number } };
    expect(replay608Body.result.replayed).toBe(true);
    expect(replay608Body.result.commandId).toBe(realCmdId);
    expect(replay608Body.result.decisionVersion).toBe(realPauseRes.decisionVersion);
    expect(
      (pApiA3.db.prepare(`select count(*) as c from audit_events where run_id = ? and type = 'orchestrator.command.accepted' and json_extract(payload, '$.commandId') = ?`).get(run608Mir, realCmdId) as { c: number }).c,
    ).toBe(1);
    expect(
      (pApiA3.db.prepare(`select count(*) as c from audit_events where run_id = ? and type = 'orchestrator.command.replayed' and json_extract(payload, '$.commandId') = ?`).get(run608Mir, realCmdId) as { c: number }).c,
    ).toBe(1);
    expect(
      listHubAuditEvents(server3.hub.hubDb, { projectId: projAId, limit: 200 }).filter(
        (e) => e.type === 'hub.orchestrator.command_replayed' && e.payload.commandId === realCmdId,
      ).length,
    ).toBe(1);
    expect(verifyRunAuditChainSync(pApiA3.db, run608Mir).valid).toBe(true);
    expect(verifyHubAuditChain(server3.hub.hubDb).valid).toBe(true);
  }, 30_000);

  it('closes R8-01, R8-02 & R8-06: >50 freeze outbox backlog drains strictly under lock without freezing post-recovery new job, manual worker.sweepLeases awaits freeze pre-flush, and Web RPC exposes failed+budgetStopActive recovery flow', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'tekon-m4g2-r8-home-'));
    const repoA = mkdtempSync(join(tmpdir(), 'tekon-m4g2-r8-repoA-'));
    initGitRepo(repoA);
    dirs.push(fakeHome, repoA);

    const server = await createWebServer({ projectRoot: repoA, port: 0, userHome: fakeHome });
    servers.push(server);
    await server.listen();
    const rpcPost = (
      url: string,
      token: string,
      path: string,
      input: unknown,
      projectId?: string,
    ) =>
      fetch(`${url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ path, input, ...(projectId ? { projectId } : {}) }),
      });
    const ownerToken = createOwnerSessionPrincipal(server.hub.hubDb).plaintextToken;
    const projAId = server.hub.defaultProjectId;
    const pApiA = await server.hub.getProjectApi(projAId);
    const wsIdA = getProjectWorkspaceDbId(pApiA.db);

    const enrollR8 = createWorkerEnrollment(server.hub.hubDb, {
      label: 'worker-r8',
      projectIds: [projAId],
      trustZone: 'local-trusted',
      issuer: createOwnerLocalPrincipal(),
    });
    const wrk = redeemWorkerEnrollment(server.hub.hubDb, {
      code: enrollR8.enrollmentCode,
      name: 'worker-r8',
      hostname: 'host-r8',
      os: 'linux',
      arch: 'x64',
      userHome: fakeHome,
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: [],
        capabilities: [],
        hasGui: false,
        computerUse: false,
        labels: [],
        executorAuth: { mock: 'authenticated' },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: {
        readOnly: false,
        maxConcurrency: 2,
        allowedExecutors: ['mock'],
        sandboxMode: 'host-process',
        allowedProjectCount: 1,
        allowsAllProjects: false,
      },
    });
    const nowIso = new Date().toISOString();

    // -------------------------------------------------------------------------
    // 1. R8-01 / R9-04 #3: 520 pending freeze_queued_jobs outbox rows (>500 single-batch cap) with strictly
    //    ascending timestamps PLUS a pending unfreeze_queued_jobs row -> excludeActionKinds skips BOTH kinds ->
    //    sweepOrchestratorQuestionsAndOutboxStep drains ALL 520+ rows across multiple batches inside project lock ->
    //    brand-new post-recovery job (`unfrozen_after_epoch === 0`) remains unfrozen & completes via real HTTP!
    // -------------------------------------------------------------------------
    const run801 = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r801_backlog_newjob',
      status: 'running',
      blueprintStatus: 'locked',
    });
    pApiA.db
      .prepare(`update workflow_instances set freeze_epoch = 1, queue_freeze_since_at = null where id = ?`)
      .run(run801);
    const baseMs801 = Date.now() - 600_000;
    for (let i = 1; i <= 520; i += 1) {
      enqueueOrchestratorOutboxInTx(pApiA.db, {
        dedupKey: `r801_backlog_freeze_${String(i).padStart(4, '0')}`,
        commandId: `cmd_r801_${i}`,
        runId: i === 520 ? run801 : `run_r801_dummy_${i}`,
        actionKind: 'freeze_queued_jobs',
        payload: { freezeEpoch: 1, frozenAtIso: nowIso },
        nowIso: new Date(baseMs801 + i).toISOString(),
      });
    }
    enqueueOrchestratorOutboxInTx(pApiA.db, {
      dedupKey: 'r801_pending_unfreeze_extra',
      commandId: 'cmd_r801_unf',
      runId: run801,
      actionKind: 'unfreeze_queued_jobs',
      payload: { expectedFreezeEpoch: 1, frozenAtIso: nowIso },
      nowIso: new Date(baseMs801 + 521).toISOString(),
    });
    // Verify unlocked flush with excludeActionKinds skips BOTH all 520 freeze rows AND the unfreeze row!
    const skippedRes = await pApiA.flushOrchestratorOutbox?.(
      { hubDb: server.hub.hubDb, projectId: projAId, systemActor: createOwnerLocalPrincipal() },
      { excludeActionKinds: ['freeze_queued_jobs', 'unfreeze_queued_jobs'] },
    );
    expect(skippedRes?.processed ?? 0).toBe(0);
    // Enqueue a brand-new job AFTER recovery and explicitly verify `unfrozen_after_epoch === 0`!
    const { job: newJob801 } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: run801,
      nodeId: 'n_r801_new',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer', queueTtlMs: 60_000 },
      requiresWrite: false,
      payload: { prompt: 'new job after recovery', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: newJob801.id, attempt: 1 });
    expect(
      (server.hub.hubDb.prepare('select coalesce(unfrozen_after_epoch, 0) as uae from hub_worker_job_attempts where job_id = ? and attempt = 1').get(newJob801.id) as { uae: number }).uae,
    ).toBe(0);
    pApiA.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt, created_at, updated_at)
         values ('n_r801_new', ?, ?, 'NewPostRec', 'coder', 'pending', 'none', '[]', '[]', 1, 1, 'remote_engine', ?, ?, 1, ?, ?)`,
      )
      .run(run801, `phase_${run801}_main`, newJob801.id, newJob801.id, nowIso, nowIso);

    await server.hub.sweepOrchestratorQuestionsAndOutboxStep();
    // All 520 freeze rows + 1 unfreeze row drained across multiple batches inside project lock!
    expect(
      (pApiA.db.prepare(`select count(*) as c from orchestrator_post_commit_outbox where action_kind in ('freeze_queued_jobs', 'unfreeze_queued_jobs') and completed_at is null`).get() as { c: number }).c,
    ).toBe(0);
    // Post-recovery new job MUST remain unfrozen (`queue_ttl_remaining_ms === null`) and claimable via real HTTP!
    expect(
      (server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(newJob801.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms,
    ).toBeNull();
    const poll801 = (await (
      await fetch(`${server.url}/api/worker/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk.token}` },
        body: JSON.stringify({}),
      })
    ).json()) as { claimed: { jobId: string; envelope: { leaseId: string } } | null };
    expect(poll801.claimed?.jobId).toBe(newJob801.id);
    const start801 = (await (
      await fetch(`${server.url}/api/worker/job/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk.token}` },
        body: JSON.stringify({ jobId: newJob801.id, leaseId: poll801.claimed!.envelope.leaseId }),
      })
    ).json()) as { executionToken: string };
    const comp801 = await fetch(`${server.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wrk.token}` },
      body: JSON.stringify({
        jobId: newJob801.id,
        leaseId: poll801.claimed!.envelope.leaseId,
        executionToken: start801.executionToken,
        status: 'completed',
        result: { summary: 'R801 completed' },
      }),
    });
    expect(comp801.status).toBe(200);

    // -------------------------------------------------------------------------
    // 2. R8-02: Manual `worker.sweepLeases` RPC awaits locked freeze pre-flush BEFORE sweeping expired leases!
    // -------------------------------------------------------------------------
    const run802 = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r802_manual_sweep',
      status: 'paused',
      blueprintStatus: 'locked',
    });
    const freeze802Ms = Date.now() - 5_000;
    const freeze802Iso = new Date(freeze802Ms).toISOString();
    pApiA.db
      .prepare(`update workflow_instances set pause_reason = 'user_pause', user_pause_active = 1, freeze_epoch = 1, queue_freeze_since_at = ? where id = ?`)
      .run(freeze802Iso, run802);
    const { job: job802 } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: run802,
      nodeId: 'n_r802',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer' },
      requiresWrite: false,
      payload: { prompt: 'manual sweep pre-flush', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job802.id, attempt: 1 });
    // Original deadline was 3s after freeze (so 2s in the past now!), while freeze happened 5s ago -> remaining TTL = 3000ms!
    server.hub.hubDb
      .prepare('update hub_worker_jobs set created_at = ?, queue_deadline_at = ? where id = ?')
      .run(new Date(freeze802Ms - 1_000).toISOString(), new Date(freeze802Ms + 3_000).toISOString(), job802.id);
    server.hub.hubDb
      .prepare('update hub_worker_job_attempts set created_at = ? where job_id = ?')
      .run(new Date(freeze802Ms - 1_000).toISOString(), job802.id);
    enqueueOrchestratorOutboxInTx(pApiA.db, {
      dedupKey: `r802_freeze_${job802.id}`,
      commandId: 'cmd_r802_freeze',
      runId: run802,
      actionKind: 'freeze_queued_jobs',
      payload: { freezeEpoch: 1, frozenAtIso: freeze802Iso },
      nowIso: freeze802Iso,
    });
    const sweepRpcRes = await rpcPost(server.url, ownerToken, 'worker.sweepLeases', undefined);
    expect(sweepRpcRes.status).toBe(200);
    const sweepRpcBody = (await sweepRpcRes.json()) as {
      result: { interruptedJobIds: string[]; expiredQueuedJobIds?: string[] };
    };
    // MUST await freeze pre-flush first -> job802 is frozen with remaining TTL, NOT expired, and ZERO false attention audits!
    expect(sweepRpcBody.result.interruptedJobIds).not.toContain(job802.id);
    expect(sweepRpcBody.result.expiredQueuedJobIds ?? []).not.toContain(job802.id);
    const job802After = server.hub.hubDb
      .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
      .get(job802.id) as { status: string; queue_ttl_remaining_ms: number | null };
    expect(job802After.status).toBe('queued');
    expect(Number(job802After.queue_ttl_remaining_ms)).toBeGreaterThan(0);
    expect(
      listHubAuditEvents(server.hub.hubDb, { projectId: projAId, limit: 200 }).filter(
        (e) => e.type === 'hub.worker.job_attention' && e.payload.jobId === job802.id,
      ).length,
    ).toBe(0);

    // 2b. R9-02 Problem B: Freeze never reached Hub, original queue deadline elapsed during freeze,
    //     Run ALREADY resumed (`queue_freeze_since_at = null`) with pending `unfreeze_queued_jobs` compensation outbox!
    //     Manual `worker.sweepLeases` drains `unfreeze_queued_jobs` compensation FIRST -> job stays `queued` & 0 attention audits!
    const run902Unf = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r902_unfreeze_comp_sweep',
      status: 'running',
      blueprintStatus: 'locked',
    });
    const freeze902Ms = Date.now() - 6_000;
    const freeze902Iso = new Date(freeze902Ms).toISOString();
    pApiA.db
      .prepare(`update workflow_instances set freeze_epoch = 1, queue_freeze_since_at = null where id = ?`)
      .run(run902Unf);
    const { job: job902 } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: run902Unf,
      nodeId: 'n_r902',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer' },
      requiresWrite: false,
      payload: { prompt: 'unfreeze compensation before sweep', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job902.id, attempt: 1 });
    // Original deadline was 4s after freeze (so 2s in the past now!), freeze never reached Hub (`queue_ttl_remaining_ms IS NULL`)!
    server.hub.hubDb
      .prepare('update hub_worker_jobs set created_at = ?, queue_deadline_at = ? where id = ?')
      .run(new Date(freeze902Ms - 1_000).toISOString(), new Date(freeze902Ms + 4_000).toISOString(), job902.id);
    server.hub.hubDb
      .prepare('update hub_worker_job_attempts set created_at = ? where job_id = ?')
      .run(new Date(freeze902Ms - 1_000).toISOString(), job902.id);
    enqueueOrchestratorOutboxInTx(pApiA.db, {
      dedupKey: `r902_unfreeze_${job902.id}`,
      commandId: 'cmd_r902_unfreeze',
      runId: run902Unf,
      actionKind: 'unfreeze_queued_jobs',
      payload: { expectedFreezeEpoch: 1, frozenAtIso: freeze902Iso },
      nowIso: nowIso,
    });
    const sweep902Res = await rpcPost(server.url, ownerToken, 'worker.sweepLeases', undefined);
    expect(sweep902Res.status).toBe(200);
    const job902After = server.hub.hubDb
      .prepare('select status, queue_ttl_remaining_ms, queue_deadline_at from hub_worker_jobs where id = ?')
      .get(job902.id) as { status: string; queue_ttl_remaining_ms: number | null; queue_deadline_at: string | null };
    expect(job902After.status).toBe('queued');
    expect(job902After.queue_ttl_remaining_ms).toBeNull();
    expect(Date.parse(job902After.queue_deadline_at!)).toBeGreaterThan(Date.now());
    expect(
      listHubAuditEvents(server.hub.hubDb, { projectId: projAId, limit: 200 }).filter(
        (e) => e.type === 'hub.worker.job_attention' && e.payload.jobId === job902.id,
      ).length,
    ).toBe(0);

    // 2c. R9-02 Problem A: When pre-flush marks a project incomplete (`skipQueuedExpiryProjectIds`),
    //     `sweepExpiredWorkerLeases` MUST skip queued-TTL expiry for that project (0 false expirations / 0 attention audits)!
    const { job: job902Skip } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: run902Unf,
      nodeId: 'n_r902_skip',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer' },
      requiresWrite: false,
      payload: { prompt: 'incomplete preflush guard', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job902Skip.id, attempt: 1 });
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id = ?')
      .run(new Date(Date.now() - 5_000).toISOString(), job902Skip.id);
    const skippedSweep = sweepExpiredWorkerLeases(server.hub.hubDb, Date.now(), {
      skipQueuedExpiryProjectIds: new Set([projAId]),
    });
    expect(skippedSweep.expiredQueuedJobIds).not.toContain(job902Skip.id);
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(job902Skip.id) as { status: string }).status,
    ).toBe('queued');

    // -------------------------------------------------------------------------
    // 3. R8-06: Web RPC `task.detail` exposes `budget.budgetStopActive: true` on `failed` Run
    //    -> `task.retryNode` rejected -> `task.updateBudget` -> `task.resume({ resumeMode: 'budget' })`
    //    keeps `status: 'failed'` and clears `budgetStopActive: false`!
    // -------------------------------------------------------------------------
    const run806 = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r806_failed_bud_rpc',
      status: 'failed',
      blueprintStatus: 'locked',
    });
    pApiA.db
      .prepare(
        `update workflow_instances
         set budget_json = ?, budget_stop_active = 1, budget_trip_json = ?, budget_fact_version = 2
         where id = ?`,
      )
      .run(
        JSON.stringify({ maxTokens: 50 }),
        JSON.stringify({
          dimension: 'maxTokens',
          reason: 'RUN_BUDGET_TOKENS_EXCEEDED',
          limit: 50,
          current: 150,
          projected: 150,
          trippedAt: nowIso,
        }),
        run806,
      );
    pApiA.db
      .prepare(
        `insert into run_budget_events (run_id, idempotency_key, source, attempt_units, reassignment_units, tokens, cost_usd, created_at)
         values (?, 'r806_ev_1', 'local_invocation', 1, 0, 150, 0.01, ?)`,
      )
      .run(run806, nowIso);
    pApiA.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, pause_reason, workspace, gates, dependencies, node_order, created_at, updated_at)
         values ('n_806_a', ?, ?, 'FailA', 'coder', 'failed', null, 'none', '[]', '[]', 1, ?, ?),
                ('n_806_b', ?, ?, 'BudSibB', 'coder', 'paused', 'budget_exceeded', 'none', '[]', '[]', 2, ?, ?)`,
      )
      .run(run806, `phase_${run806}_main`, nowIso, nowIso, run806, `phase_${run806}_main`, nowIso, nowIso);

    const det806 = (await (await rpcPost(server.url, ownerToken, 'task.get', { runId: run806 }, projAId)).json()) as {
      result: { task: { status: string; decisionVersion: number; budget?: { budgetStopActive?: boolean; budgetFactVersion?: number } } };
    };
    expect(det806.result.task.status).toBe('failed');
    expect(det806.result.task.budget?.budgetStopActive).toBe(true);

    // Retry BEFORE budget recovery MUST be rejected!
    const retryBefore806 = await rpcPost(server.url, ownerToken, 'task.retryNode', { runId: run806, nodeId: 'n_806_a' }, projAId);
    expect(retryBefore806.status).not.toBe(200);

    // Raise budget via Web RPC, then resume(budget) via Web RPC!
    const upd806 = (await (
      await rpcPost(
        server.url,
        ownerToken,
        'task.updateBudget',
        {
          runId: run806,
          budget: { maxTokens: 10_000 },
          expectedDecisionVersion: det806.result.task.decisionVersion,
          expectedBudgetFactVersion: det806.result.task.budget?.budgetFactVersion ?? 0,
        },
        projAId,
      )
    ).json()) as { result: { task: { decisionVersion: number; status: string } } };
    const res806 = (await (
      await rpcPost(
        server.url,
        ownerToken,
        'task.resume',
        {
          runId: run806,
          expectedDecisionVersion: upd806.result.task.decisionVersion,
          resumeMode: 'budget',
        },
        projAId,
      )
    ).json()) as { result: { task: { status: string; budget?: { budgetStopActive?: boolean } } } };
    expect(res806.result.task.status).toBe('failed');
    expect(res806.result.task.budget?.budgetStopActive).toBe(false);
    expect((pApiA.db.prepare('select status, pause_reason from nodes where id = ?').get('n_806_b') as { status: string; pause_reason: string | null })).toEqual({
      status: 'pending',
      pause_reason: null,
    });
  }, 30_000);

  it('closes R10-01..R10-03 & R11-01..R11-03: approval/non-approval crash anchor recovery freeze, plain pauseTask freeze outbox, CLI/unmounted manual+engine sweep allowlist, and multi-project lock-barrier cutoff', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'tekon-m4g2-r10-home-'));
    const repoA = mkdtempSync(join(tmpdir(), 'tekon-m4g2-r10-repoA-'));
    const repoB = mkdtempSync(join(tmpdir(), 'tekon-m4g2-r10-repoB-'));
    initGitRepo(repoA);
    initGitRepo(repoB);
    dirs.push(fakeHome, repoA, repoB);

    const server = await createWebServer({ projectRoot: repoA, port: 0, userHome: fakeHome });
    servers.push(server);
    await server.listen();
    const rpcPost = (
      url: string,
      token: string,
      path: string,
      input: unknown,
      projectId?: string,
    ) =>
      fetch(`${url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ path, input, ...(projectId ? { projectId } : {}) }),
      });
    const ownerToken = createOwnerSessionPrincipal(server.hub.hubDb).plaintextToken;
    const projAId = server.hub.defaultProjectId;
    const pApiA = await server.hub.getProjectApi(projAId);
    const wsIdA = getProjectWorkspaceDbId(pApiA.db);

    const enrollR10 = createWorkerEnrollment(server.hub.hubDb, {
      label: 'worker-r10',
      projectIds: [projAId],
      trustZone: 'untrusted-external',
      issuer: createOwnerLocalPrincipal(),
    });
    const wrkExt = redeemWorkerEnrollment(server.hub.hubDb, {
      code: enrollR10.enrollmentCode,
      name: 'worker-r10',
      hostname: 'host-r10',
      os: 'linux',
      arch: 'x64',
      userHome: fakeHome,
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: [],
        capabilities: [],
        hasGui: false,
        computerUse: false,
        labels: [],
        executorAuth: { mock: 'authenticated' },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: {
        readOnly: false,
        maxConcurrency: 2,
        allowedExecutors: ['mock'],
        sandboxMode: 'host-process',
        allowedProjectCount: 1,
        allowsAllProjects: false,
      },
    });
    const nowIso = new Date().toISOString();

    // -------------------------------------------------------------------------
    // 1. R10-01: First cross-boundary approval dispatch crashes AFTER Hub enqueue (anchor_committed=0)
    //    and BEFORE Project anchor commit -> reconcileRemoteWorkerJobs recovers anchor & increments
    //    freeze_epoch 0 -> 1 -> freezes Hub job -> original deadline passes -> approve -> reconcile unfreezes ->
    //    real HTTP Worker /poll + /start + /complete succeeds!
    // -------------------------------------------------------------------------
    const run1001 = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r1001_approval_crash',
      status: 'running',
      blueprintStatus: 'locked',
    });
    // Fresh Run has freeze_epoch = 0, queue_freeze_since_at = null!
    pApiA.db
      .prepare(`update workflow_instances set freeze_epoch = 0, queue_freeze_since_at = null where id = ?`)
      .run(run1001);
    pApiA.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, created_at, updated_at)
         values ('n_r1001', ?, ?, 'ApprovalCrash', 'coder', 'pending', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1001, `phase_${run1001}_main`, nowIso, nowIso);
    const { job: job1001 } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: run1001,
      nodeId: 'n_r1001',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      targetWorkerId: wrkExt.worker.id,
      placement: { mode: 'pin', workerId: wrkExt.worker.id, queueTtlMs: 3_000 },
      requiresWrite: false,
      crossBoundaryApproved: false,
      payload: { prompt: 'r1001 approval crash', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    // Mark requires_approval = 1 and keep anchor_committed = 0 (simulating crash before Project anchor commit!)
    server.hub.hubDb
      .prepare('update hub_worker_job_attempts set requires_approval = 1 where job_id = ? and attempt = 1')
      .run(job1001.id);
    // Reconcile recovers anchor, increments freeze_epoch 0 -> 1, and freezes Hub job!
    await pApiA.reconcileRemoteWorkerJobs?.(run1001);
    const wf1001AfterRec = pApiA.db
      .prepare('select status, pause_reason, freeze_epoch, queue_freeze_since_at from workflow_instances where id = ?')
      .get(run1001) as { status: string; pause_reason: string | null; freeze_epoch: number; queue_freeze_since_at: string | null };
    expect(wf1001AfterRec.status).toBe('paused');
    expect(wf1001AfterRec.pause_reason).toBe('awaiting_worker_approval');
    expect(wf1001AfterRec.freeze_epoch).toBe(1);
    expect(wf1001AfterRec.queue_freeze_since_at).not.toBeNull();
    const job1001Frozen = server.hub.hubDb
      .prepare('select status, anchor_committed, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
      .get(job1001.id) as { status: string; anchor_committed: number; queue_ttl_remaining_ms: number | null };
    expect(job1001Frozen.anchor_committed).toBe(1);
    expect(job1001Frozen.status).toBe('queued');
    expect(Number(job1001Frozen.queue_ttl_remaining_ms)).toBeGreaterThan(0);
    // Wait past original deadline (backdate queue_deadline_at to past while frozen), then approve via real RPC!
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id = ?')
      .run(new Date(Date.now() - 5_000).toISOString(), job1001.id);
    const appr1001 = await rpcPost(
      server.url,
      ownerToken,
      'worker.approveCrossBoundary',
      {
        jobId: job1001.id,
        targetWorkerId: wrkExt.worker.id,
        expectedAttempt: 1,
        expectedNodeAttemptGeneration: 1,
      },
      projAId,
    );
    expect(appr1001.status).toBe(200);
    await pApiA.reconcileRemoteWorkerJobs?.(run1001);
    const job1001Unfrozen = server.hub.hubDb
      .prepare('select status, queue_ttl_remaining_ms, queue_deadline_at from hub_worker_jobs where id = ?')
      .get(job1001.id) as { status: string; queue_ttl_remaining_ms: number | null; queue_deadline_at: string | null };
    expect(job1001Unfrozen.status).toBe('queued');
    expect(job1001Unfrozen.queue_ttl_remaining_ms).toBeNull();
    expect(Date.parse(job1001Unfrozen.queue_deadline_at!)).toBeGreaterThan(Date.now());
    // Real HTTP Worker claims, starts & completes job1001!
    const poll1001 = (await (
      await fetch(`${server.url}/api/worker/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrkExt.token}` },
        body: JSON.stringify({}),
      })
    ).json()) as { claimed: { jobId: string; envelope: { leaseId: string } } | null };
    expect(poll1001.claimed?.jobId).toBe(job1001.id);
    const start1001 = (await (
      await fetch(`${server.url}/api/worker/job/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrkExt.token}` },
        body: JSON.stringify({ jobId: job1001.id, leaseId: poll1001.claimed!.envelope.leaseId }),
      })
    ).json()) as { executionToken: string };
    const comp1001 = await fetch(`${server.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wrkExt.token}` },
      body: JSON.stringify({
        jobId: job1001.id,
        leaseId: poll1001.claimed!.envelope.leaseId,
        executionToken: start1001.executionToken,
        status: 'completed',
        result: { summary: 'r1001 approved & completed' },
      }),
    });
    expect(comp1001.status).toBe(200);

    // -------------------------------------------------------------------------
    // 2. R10-02: Plain `pauseTask` persists `freeze_queued_jobs` outbox in the SAME TX as `queue_freeze_since_at`
    //    -> while local Adapter delays exit behind a barrier, real `worker.sweepLeases` RPC pre-flushes the freeze
    //    FIRST -> remote queued sibling is frozen with remaining TTL, NOT expired, and ZERO false attention audits!
    // -------------------------------------------------------------------------
    const run1002 = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r1002_pause_slow_exit',
      status: 'paused',
      blueprintStatus: 'locked',
    });
    pApiA.db
      .prepare(`update workflow_instances set pause_reason = 'user_pause', user_pause_active = 1, freeze_epoch = 0, queue_freeze_since_at = null where id = ?`)
      .run(run1002);
    const { job: job1002 } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: run1002,
      nodeId: 'n_1002_rem',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer', queueTtlMs: 3_000 },
      requiresWrite: false,
      payload: { prompt: 'r1002 remote sibling', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job1002.id, attempt: 1 });
    pApiA.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt, created_at, updated_at)
         values ('n_1002_loc', ?, ?, 'SlowLocal', 'coder', 'pending', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', null, null, null, null, ?, ?),
                ('n_1002_rem', ?, ?, 'RemSib', 'coder', 'pending', 'none', '[]', '[]', 2, 1, 'mock', 'mock-default', 'remote_engine', ?, ?, 1, ?, ?)`,
      )
      .run(
        run1002,
        `phase_${run1002}_main`,
        nowIso,
        nowIso,
        run1002,
        `phase_${run1002}_main`,
        job1002.id,
        job1002.id,
        nowIso,
        nowIso,
      );
    let loc1002Entered!: () => void;
    const loc1002EnteredP = new Promise<void>((r) => {
      loc1002Entered = r;
    });
    let loc1002Rel!: () => void;
    const loc1002Gate = new Promise<void>((r) => {
      loc1002Rel = r;
    });
    const rt1002 = createWorkbenchRuntime({
      db: pApiA.db,
      writeQueue: pApiA.writeQueue ?? createWriteQueue(),
      repoPath: repoA,
      userHome: fakeHome,
      builtInRolesDir: join(process.cwd(), 'roles'),
      builtInWorkflowsDir: join(process.cwd(), 'workflows'),
      discovery: {
        async getSnapshot() {
          return {
            probedAt: nowIso,
            agents: [
              {
                id: 'mock',
                name: 'Mock',
                iconKey: 'mock',
                status: 'ready' as const,
                models: ['mock-default'],
                efforts: ['default'],
                capabilities: ['code_edit', 'shell'],
                source: 'built-in' as const,
              },
            ],
          };
        },
        async refresh() {
          return { probedAt: nowIso, agents: [] };
        },
        async getAgent() {
          return undefined;
        },
      },
      resolver: {
        defaultDriver: 'mock',
        has: () => true,
        resolve(d) {
          return {
            driver: d,
            adapter: {
              providerName: 'custom',
              async runAgent() {
                loc1002Entered();
                // Ignore abort signal and wait on controlled barrier to simulate slow Adapter exit (>1s)!
                await loc1002Gate;
                return { provider: 'custom', exitCode: 1, durationMs: 5, outputFiles: [], cancelled: true };
              },
            },
          };
        },
      },
    });
    try {
      await rt1002.resumeTask(run1002, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
      await loc1002EnteredP;
      // Start plain `pauseTask` — it persists `queue_freeze_since_at` + `freeze_queued_jobs` outbox and blocks on `loc1002Gate`!
      const pause1002P = rt1002.pauseTask(run1002);
      // Wait until `freeze_queued_jobs` outbox row is durably persisted while Adapter is STILL blocked!
      const waitDeadline = Date.now() + 3_000;
      while (Date.now() < waitDeadline) {
        const c = (
          pApiA.db
            .prepare(`select count(*) as c from orchestrator_post_commit_outbox where run_id = ? and action_kind = 'freeze_queued_jobs' and completed_at is null`)
            .get(run1002) as { c: number }
        ).c;
        if (c >= 1) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      // Simulate >1s passing while Adapter is still exiting: backdate freeze & job deadline so deadline < now < freeze + 2.5s!
      const f1002Ms = Date.now() - 3_000;
      const f1002Iso = new Date(f1002Ms).toISOString();
      pApiA.db.prepare('update workflow_instances set queue_freeze_since_at = ? where id = ?').run(f1002Iso, run1002);
      server.hub.hubDb
        .prepare('update hub_worker_jobs set created_at = ?, queue_deadline_at = ? where id = ?')
        .run(new Date(f1002Ms - 1_000).toISOString(), new Date(f1002Ms + 2_500).toISOString(), job1002.id);
      server.hub.hubDb
        .prepare('update hub_worker_job_attempts set created_at = ? where job_id = ?')
        .run(new Date(f1002Ms - 1_000).toISOString(), job1002.id);
      // Run real `worker.sweepLeases` RPC BEFORE releasing Adapter exit barrier!
      const sweep1002 = await rpcPost(server.url, ownerToken, 'worker.sweepLeases', undefined);
      expect(sweep1002.status).toBe(200);
      const job1002AfterSweep = server.hub.hubDb
        .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(job1002.id) as { status: string; queue_ttl_remaining_ms: number | null };
      expect(job1002AfterSweep.status).toBe('queued');
      expect(Number(job1002AfterSweep.queue_ttl_remaining_ms)).toBeGreaterThan(0);
      expect(
        listHubAuditEvents(server.hub.hubDb, { projectId: projAId, limit: 200 }).filter(
          (e) => e.type === 'hub.worker.job_attention' && e.payload.jobId === job1002.id,
        ).length,
      ).toBe(0);
      // Now release Adapter barrier and verify `pauseTask` finishes cleanly!
      loc1002Rel();
      await pause1002P;
    } finally {
      await rt1002.shutdown();
    }

    // -------------------------------------------------------------------------
    // 3. R10-03 Path A (CLI `tekon worker list --json`) & Path B (Unmounted Project B on Hub):
    //    Neither CLI status/list nor Hub sweep over an unmounted project may expire engine-managed queued jobs!
    // -------------------------------------------------------------------------
    // Path A: Real CLI process `node packages/cli/dist/index.js worker list --json`
    const run1003Cli = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r1003_cli_no_expire',
      status: 'running',
      blueprintStatus: 'locked',
    });
    const { job: job1003Cli } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: run1003Cli,
      nodeId: 'n_1003_cli',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer' },
      requiresWrite: false,
      payload: { prompt: 'cli no expire', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job1003Cli.id, attempt: 1 });
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id = ?')
      .run(new Date(Date.now() - 5_000).toISOString(), job1003Cli.id);
    const cliDist = resolve(dirname(fileURLToPath(import.meta.url)), '../../../cli/dist/index.js');
    const cliOut = execFileSync(process.execPath, [cliDist, 'worker', 'list', '--json'], {
      env: { ...process.env, TEKON_HOME_OVERRIDE: fakeHome },
      encoding: 'utf8',
    });
    expect(JSON.parse(cliOut)).toHaveProperty('workers');
    // CLI sweep MUST NOT expire engine-managed queued job!
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(job1003Cli.id) as { status: string }).status,
    ).toBe('queued');
    expect(
      listHubAuditEvents(server.hub.hubDb, { projectId: projAId, limit: 200 }).filter(
        (e) => e.type === 'hub.worker.job_attention' && e.payload.jobId === job1003Cli.id,
      ).length,
    ).toBe(0);

    // Path B: Unmounted Project B registered in Hub DB (NOT mounted in server.hub!) -> `worker.sweepLeases` skips it!
    const projB = addHubProject(server.hub.hubDb, {
      name: 'UnmountedProjB',
      repoPath: repoB,
    });
    const run1003Unm = seedDynamicRunInDb(repoB, projB.id, {
      runId: 'run_r1003_unmounted_b',
      status: 'running',
      blueprintStatus: 'locked',
    });
    const dbB = openTekonDatabase({ filename: join(repoB, '.tekon', 'tekon.sqlite') });
    const wsIdB = getProjectWorkspaceDbId(dbB);
    dbB.close();
    const { job: job1003Unm } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projB.id,
      workspaceDbId: wsIdB,
      runId: run1003Unm,
      nodeId: 'n_1003_unm',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      placement: { mode: 'prefer' },
      requiresWrite: false,
      payload: { prompt: 'unmounted b no expire', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job1003Unm.id, attempt: 1 });
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id = ?')
      .run(new Date(Date.now() - 5_000).toISOString(), job1003Unm.id);
    const sweepUnmRes = await rpcPost(server.url, ownerToken, 'worker.sweepLeases', undefined);
    expect(sweepUnmRes.status).toBe(200);
    // Unmounted Project B's queued job MUST stay `queued` with ZERO false attention audits!
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(job1003Unm.id) as { status: string }).status,
    ).toBe('queued');
    expect(
      listHubAuditEvents(server.hub.hubDb, { projectId: projB.id, limit: 200 }).filter(
        (e) => e.type === 'hub.worker.job_attention' && e.payload.jobId === job1003Unm.id,
      ).length,
    ).toBe(0);

    // -------------------------------------------------------------------------
    // 4. R11-01: Non-approval crash anchor recovery (`needsApproval = false`) when another sibling already
    //    paused the Run (`worker_attention`, `freeze_epoch = 0`) MUST increment `freeze_epoch` 0 -> 1,
    //    persist `freeze_queued_jobs` outbox, AND freeze Hub job immediately!
    // -------------------------------------------------------------------------
    const run1101 = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r1101_non_approval_anchor',
      status: 'running',
      blueprintStatus: 'locked',
    });
    pApiA.db
      .prepare(`update workflow_instances set freeze_epoch = 0, queue_freeze_since_at = null where id = ?`)
      .run(run1101);
    pApiA.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, pause_reason, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, created_at, updated_at)
         values ('n_1101_a', ?, ?, 'PausedSibA', 'coder', 'paused', 'worker_attention', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?),
                ('n_1101_b', ?, ?, 'NonApprSibB', 'coder', 'pending', null, 'none', '[]', '[]', 2, 1, 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1101, `phase_${run1101}_main`, nowIso, nowIso, run1101, `phase_${run1101}_main`, nowIso, nowIso);
    const { job: job1101B } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: run1101,
      nodeId: 'n_1101_b',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      queueTtlMs: 30_000,
      placement: { mode: 'prefer', queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      payload: { prompt: 'r1101 non-approval sibling', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    // Simulate crash before anchor commit (`anchor_committed = 0`, `requires_approval = 0`)!
    await pApiA.reconcileRemoteWorkerJobs?.(run1101);
    const wf1101 = pApiA.db
      .prepare('select status, pause_reason, freeze_epoch, queue_freeze_since_at from workflow_instances where id = ?')
      .get(run1101) as { status: string; pause_reason: string | null; freeze_epoch: number; queue_freeze_since_at: string | null };
    expect(wf1101.status).toBe('paused');
    expect(wf1101.pause_reason).toBe('worker_attention');
    expect(wf1101.freeze_epoch).toBe(1);
    expect(wf1101.queue_freeze_since_at).not.toBeNull();
    // R12-S3: Direct outbox persistence/completion & zero attention audit assertions
    const outbox1101 = pApiA.db
      .prepare(
        `select action_kind, completed_at from orchestrator_post_commit_outbox
         where run_id = ? and action_kind = 'freeze_queued_jobs'`,
      )
      .all(run1101) as Array<{ action_kind: string; completed_at: string | null }>;
    expect(outbox1101.length).toBeGreaterThanOrEqual(1);
    expect(outbox1101.every((r) => r.completed_at !== null)).toBe(true);
    const job1101After = server.hub.hubDb
      .prepare('select status, anchor_committed, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
      .get(job1101B.id) as { status: string; anchor_committed: number; queue_ttl_remaining_ms: number | null };
    expect(job1101After.anchor_committed).toBe(1);
    expect(job1101After.status).toBe('queued');
    expect(Number(job1101After.queue_ttl_remaining_ms)).toBeGreaterThan(0);
    expect(
      listHubAuditEvents(server.hub.hubDb, { projectId: projAId, limit: 200 }).filter(
        (e) => e.type === 'hub.worker.job_attention' && e.payload.jobId === job1101B.id,
      ).length,
    ).toBe(0);

    // -------------------------------------------------------------------------
    // 5. R11-03: Project-bound manual job (`managed_by='manual'`, no `standaloneManual`) is protected by
    //    allowlist on BOTH CLI (`tekon worker list --json`) AND unmounted Project sweep,
    //    while `standaloneManual: true` control job STILL expires normally!
    // -------------------------------------------------------------------------
    const manualBoundCli = enqueueWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: run1003Cli,
      nodeId: 'n_1103_man_cli',
      jobKind: 'node_exec',
      driver: 'mock',
      queueTtlMs: 30_000,
      payload: { prompt: 'project bound manual job', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    const manualBoundUnm = enqueueWorkerJob(server.hub.hubDb, {
      projectId: projB.id,
      workspaceDbId: wsIdB,
      runId: run1003Unm,
      nodeId: 'n_1103_man_unm',
      jobKind: 'node_exec',
      driver: 'mock',
      queueTtlMs: 30_000,
      payload: { prompt: 'unmounted bound manual job', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    const standaloneCtrl = enqueueWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: 'standalone_manual_ctrl',
      nodeId: 'n_1103_standalone',
      jobKind: 'node_exec',
      driver: 'mock',
      queueTtlMs: 30_000,
      payload: { standaloneManual: true, prompt: 'standalone control', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    const pastIso1103 = new Date(Date.now() - 5_000).toISOString();
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id in (?, ?, ?)')
      .run(pastIso1103, manualBoundCli.id, manualBoundUnm.id, standaloneCtrl.id);
    // Run real compiled CLI `tekon worker list --json`:
    execFileSync(process.execPath, [cliDist, 'worker', 'list', '--json'], {
      env: { ...process.env, TEKON_HOME_OVERRIDE: fakeHome },
      encoding: 'utf8',
    });
    // Project-bound manual job stays `queued` (0 attention audits); standaloneManual control DOES expire!
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(manualBoundCli.id) as { status: string }).status,
    ).toBe('queued');
    expect(
      listHubAuditEvents(server.hub.hubDb, { projectId: projAId, limit: 200 }).filter(
        (e) => e.type === 'hub.worker.job_attention' && e.payload.jobId === manualBoundCli.id,
      ).length,
    ).toBe(0);
    expect(
      (server.hub.hubDb.prepare('select status, attention_reason from hub_worker_jobs where id = ?').get(standaloneCtrl.id) as { status: string; attention_reason: string | null }),
    ).toEqual({ status: 'needs_worker_attention', attention_reason: 'queue_ttl_expired' });
    // Unmounted Project B manual-bound job stays `queued` after real `worker.sweepLeases` RPC!
    const sweep1103Unm = await rpcPost(server.url, ownerToken, 'worker.sweepLeases', undefined);
    expect(sweep1103Unm.status).toBe(200);
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(manualBoundUnm.id) as { status: string }).status,
    ).toBe('queued');
    expect(
      listHubAuditEvents(server.hub.hubDb, { projectId: projB.id, limit: 200 }).filter(
        (e) => e.type === 'hub.worker.job_attention' && e.payload.jobId === manualBoundUnm.id,
      ).length,
    ).toBe(0);

    // -------------------------------------------------------------------------
    // 6. R11-02 / R12-S3: Two mounted projects (A & B) with OBSERVABLE pre-flush completion barrier:
    //    Mount Project B + seed eligible expired control job on B -> seed sentinel outbox row on A ->
    //    hold `withProjectLifecycleLock(repoB)` -> start `worker.sweepLeases` -> wait until sentinel row
    //    on A is observably completed (proving A's pre-flush finished & captured cutoffA while sweep is
    //    STILL blocked on B's lock!) -> commit fresh pause on A BEFORE `job1102A`'s deadline -> wait past
    //    deadline -> release B's lock -> assert `expiredQueuedJobIds` contains ONLY B's eligible control
    //    job and NOT `job1102A`, with 0 attention audits on `job1102A`!
    // -------------------------------------------------------------------------
    const pApiB = await server.hub.getProjectApi(projB.id);
    const run1102A = seedDynamicRunInDb(repoA, projAId, {
      runId: 'run_r1102_multi_proj_cutoff',
      status: 'running',
      blueprintStatus: 'locked',
    });
    const run1102B = seedDynamicRunInDb(repoB, projB.id, {
      runId: 'run_r1102_projB_eligible_ctrl',
      status: 'running',
      blueprintStatus: 'locked',
    });
    const { job: job1102A } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projAId,
      workspaceDbId: wsIdA,
      runId: run1102A,
      nodeId: 'n_1102_a',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      queueTtlMs: 30_000,
      placement: { mode: 'prefer', queueTtlMs: 30_000 },
      requiresWrite: false,
      payload: { prompt: 'r1102 cutoff race', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job1102A.id, attempt: 1 });
    // Positive control on Project B: already past deadline (eligible when B completes pre-flush!)
    const { job: job1102BCtrl } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projB.id,
      workspaceDbId: wsIdB,
      runId: run1102B,
      nodeId: 'n_1102_b_ctrl',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      queueTtlMs: 30_000,
      placement: { mode: 'prefer', queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      payload: { prompt: 'r1102 eligible B control', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job1102BCtrl.id, attempt: 1 });
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id = ?')
      .run(new Date(Date.now() - 5_000).toISOString(), job1102BCtrl.id);

    // Seed observable sentinel outbox row on Project A (run1102A is currently running, so draining it
    // simply marks completed_at non-null cleanly without mutating job1102A!)
    const sentinelKey1102 = `r1102_preflush_sentinel_${Date.now()}`;
    enqueueOrchestratorOutboxInTx(pApiA.db, {
      dedupKey: sentinelKey1102,
      commandId: 'cmd_r1102_sentinel',
      runId: run1102A,
      actionKind: 'freeze_queued_jobs',
      payload: { freezeEpoch: 0, frozenAtIso: new Date().toISOString() },
      nowIso: new Date().toISOString(),
    });
    // Set job1102A deadline 250ms in the future (AFTER A's pre-flush cutoff t1, BEFORE B's lock release t2!)
    const deadline1102Ms = Date.now() + 250;
    const deadline1102Iso = new Date(deadline1102Ms).toISOString();
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id = ?')
      .run(deadline1102Iso, job1102A.id);

    let releaseLockB!: () => void;
    const lockBHoldP = new Promise<void>((r) => {
      releaseLockB = r;
    });
    let lockBAcquired!: () => void;
    const lockBAcquiredP = new Promise<void>((r) => {
      lockBAcquired = r;
    });
    const holdBPromise = withProjectLifecycleLock(repoB, async () => {
      lockBAcquired();
      await lockBHoldP;
    });
    await lockBAcquiredP;
    // Start real `worker.sweepLeases` RPC: drains A (completing sentinel & capturing cutoffA < deadline1102Iso),
    // then blocks waiting for B's lifecycle lock!
    const sweep1102P = rpcPost(server.url, ownerToken, 'worker.sweepLeases', undefined);
    // Observable barrier: wait until Project A's sentinel outbox row is actually completed (never a blind sleep!)
    const waitStartMs = Date.now();
    let sentinelCompletedAt: string | null = null;
    while (Date.now() - waitStartMs < 3_000) {
      const row = pApiA.db
        .prepare('select completed_at from orchestrator_post_commit_outbox where dedup_key = ?')
        .get(sentinelKey1102) as { completed_at: string | null } | undefined;
      if (row?.completed_at) {
        sentinelCompletedAt = row.completed_at;
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(sentinelCompletedAt).not.toBeNull();
    // Commit a fresh pause + freeze outbox on A AFTER A's pre-flush completed and BEFORE deadline passes:
    const latePauseDedupKey = `r1102_late_pause_${job1102A.id}`;
    const pause1102Iso = new Date().toISOString();
    pApiA.db
      .prepare(`update workflow_instances set status = 'paused', user_pause_active = 1, freeze_epoch = 1, queue_freeze_since_at = ? where id = ?`)
      .run(pause1102Iso, run1102A);
    enqueueOrchestratorOutboxInTx(pApiA.db, {
      dedupKey: latePauseDedupKey,
      commandId: 'cmd_r1102_pause',
      runId: run1102A,
      actionKind: 'freeze_queued_jobs',
      payload: { freezeEpoch: 1, frozenAtIso: pause1102Iso },
      nowIso: pause1102Iso,
    });
    // Wait until AFTER job1102A's deadline has elapsed while sweep is STILL waiting on B's lock!
    const remainUntilPastDeadline = Math.max(20, deadline1102Ms - Date.now() + 50);
    await new Promise((r) => setTimeout(r, remainUntilPastDeadline));
    expect(Date.now()).toBeGreaterThan(deadline1102Ms);
    // Verify latePauseDedupKey was NOT drained by A's already-finished pre-flush (proving the exact race was exercised!)
    const lateOutboxBeforeRelease = pApiA.db
      .prepare('select completed_at from orchestrator_post_commit_outbox where dedup_key = ?')
      .get(latePauseDedupKey) as { completed_at: string | null } | undefined;
    expect(lateOutboxBeforeRelease?.completed_at).toBeNull();
    // Now release B's lock so Project B pre-flushes & sweepExpiredWorkerLeases runs!
    releaseLockB();
    await holdBPromise;
    const sweep1102Res = await sweep1102P;
    expect(sweep1102Res.status).toBe(200);
    const swept1102Json = (await sweep1102Res.json()) as { result?: { expiredQueuedJobIds?: string[] } };
    const swept1102 = swept1102Json.result ?? {};
    // Positive & negative expiry assertions: B's eligible control job DOES expire; A's job1102A MUST NOT expire!
    expect(swept1102.expiredQueuedJobIds ?? []).toContain(job1102BCtrl.id);
    expect(swept1102.expiredQueuedJobIds ?? []).not.toContain(job1102A.id);
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(job1102A.id) as { status: string }).status,
    ).toBe('queued');
    expect(
      (server.hub.hubDb.prepare('select status, attention_reason from hub_worker_jobs where id = ?').get(job1102BCtrl.id) as { status: string; attention_reason: string | null }),
    ).toEqual({ status: 'needs_worker_attention', attention_reason: 'queue_ttl_expired' });
    expect(
      listHubAuditEvents(server.hub.hubDb, { projectId: projAId, limit: 200 }).filter(
        (e) => e.type === 'hub.worker.job_attention' && e.payload.jobId === job1102A.id,
      ).length,
    ).toBe(0);
    void pApiB;
  }, 40_000);

  it('closes R12-01..R12-03 & R12-S1..R12-S2: order-independent reconcile freeze, durable dispatch freeze outbox, frozen manual enqueue/reassign, malformed JSON sweep isolation, and exact freeze TTL arithmetic', async () => {
    const repoDir = makeTmp('tekon-r12-repo-');
    const repoOther = makeTmp('tekon-r12-other-');
    const fakeHome = makeTmp('tekon-r12-home-');
    initGitRepo(repoDir);
    initGitRepo(repoOther);

    const server = await createWebServer({
      projectRoot: repoDir,
      port: 0,
      host: '127.0.0.1',
      userHome: fakeHome,
    });
    servers.push(server);
    await server.listen();

    const rpcPost = async (
      url: string,
      token: string,
      path: string,
      input: unknown,
      projectId?: string,
    ) => {
      const resp = await fetch(`${url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ path, input, ...(projectId ? { projectId } : {}) }),
      });
      const body = (await resp.json()) as { result?: unknown; error?: { code?: string; message?: string } };
      return { status: resp.status, body };
    };

    const ownerToken = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'R12 Owner',
    }).plaintextToken;
    const projId = server.hub.defaultProjectId;
    const pApi = await server.hub.getProjectApi(projId);
    const wsId = getProjectWorkspaceDbId(pApi.db);
    const otherProj = addHubProject(server.hub.hubDb, { name: 'R12 Other', repoPath: repoOther });
    const nowIso = new Date().toISOString();

    const workerPolicySummary = {
      readOnly: false,
      maxConcurrency: 2,
      allowedExecutors: ['mock'],
      sandboxMode: 'host-process' as const,
      allowedProjectCount: 1,
      allowsAllProjects: false,
    };
    // Enroll a local-trusted worker & an untrusted/cross-boundary worker
    const enrLocal = createWorkerEnrollment(server.hub.hubDb, {
      label: 'r12-local',
      trustZone: 'local-trusted',
      projectIds: [projId],
      issuer: createOwnerLocalPrincipal(),
    });
    const wLocal = redeemWorkerEnrollment(server.hub.hubDb, {
      code: enrLocal.enrollmentCode,
      name: 'r12-local',
      os: 'linux',
      arch: 'x64',
      hostname: 'r12-local',
      userHome: fakeHome,
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: ['git'],
        capabilities: ['git'],
        hasGui: false,
        computerUse: false,
        labels: [],
        executorAuth: { mock: 'authenticated' },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: workerPolicySummary,
    });
    const enrRemote = createWorkerEnrollment(server.hub.hubDb, {
      label: 'r12-remote',
      trustZone: 'remote-untrusted',
      projectIds: [projId],
      issuer: createOwnerLocalPrincipal(),
    });
    const wRemote = redeemWorkerEnrollment(server.hub.hubDb, {
      code: enrRemote.enrollmentCode,
      name: 'r12-remote',
      os: 'linux',
      arch: 'x64',
      hostname: 'r12-remote',
      userHome: fakeHome,
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: ['git'],
        capabilities: ['git'],
        hasGui: false,
        computerUse: false,
        labels: [],
        executorAuth: { mock: 'authenticated' },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: workerPolicySummary,
    });

    // -------------------------------------------------------------------------
    // 1. R12-01 Case A (unanchored created FIRST -> interrupted created SECOND)
    //    AND Case B (both already anchored, one interrupted):
    //    BOTH MUST establish freeze_epoch = 1, persist durable freeze_queued_jobs outbox,
    //    freeze queued sibling, and prevent false queue_ttl_expired on sweep!
    // -------------------------------------------------------------------------
    const run1201A = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r1201_unanchored_first',
      status: 'running',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare('update workflow_instances set freeze_epoch = 0, queue_freeze_since_at = null where id = ?')
      .run(run1201A);
    pApi.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, created_at, updated_at)
         values ('n_1201_unanch', ?, ?, 'UnanchFirst', 'coder', 'pending', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?),
                ('n_1201_intr', ?, ?, 'IntrSecond', 'coder', 'running', 'none', '[]', '[]', 2, 1, 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1201A, `phase_${run1201A}_main`, nowIso, nowIso, run1201A, `phase_${run1201A}_main`, nowIso, nowIso);
    // Create unanchored job FIRST (earlier created_at!)
    const tFirst = new Date(Date.now() - 2_000).toISOString();
    const { job: job1201Unanch } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1201A,
      nodeId: 'n_1201_unanch',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      queueTtlMs: 30_000,
      placement: { mode: 'prefer', queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      payload: { prompt: 'r1201 unanchored first', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    server.hub.hubDb.prepare('update hub_worker_jobs set created_at = ? where id = ?').run(tFirst, job1201Unanch.id);
    // Create interrupted sibling SECOND (later created_at!)
    const { job: job1201Intr } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1201A,
      nodeId: 'n_1201_intr',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      queueTtlMs: 30_000,
      placement: { mode: 'prefer', queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      payload: { prompt: 'r1201 interrupted second', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job1201Intr.id, attempt: 1 });
    pApi.db
      .prepare(
        `update nodes set active_owner_kind = 'remote_engine', active_owner_id = ?,
                          active_worker_job_id = ?, active_worker_attempt = 1 where id = 'n_1201_intr' and run_id = ?`,
      )
      .run(job1201Intr.id, job1201Intr.id, run1201A);
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set status = 'interrupted', error_message = 'worker disconnected' where id = ?`)
      .run(job1201Intr.id);

    await pApi.reconcileRemoteWorkerJobs?.(run1201A);
    const wf1201A = pApi.db
      .prepare('select status, pause_reason, freeze_epoch, queue_freeze_since_at from workflow_instances where id = ?')
      .get(run1201A) as { status: string; pause_reason: string | null; freeze_epoch: number; queue_freeze_since_at: string | null };
    expect(wf1201A.status).toBe('paused');
    expect(wf1201A.pause_reason).toBe('worker_attention');
    expect(wf1201A.freeze_epoch).toBe(1);
    expect(wf1201A.queue_freeze_since_at).not.toBeNull();
    const outbox1201A = pApi.db
      .prepare(`select completed_at from orchestrator_post_commit_outbox where run_id = ? and action_kind = 'freeze_queued_jobs'`)
      .all(run1201A) as Array<{ completed_at: string | null }>;
    expect(outbox1201A.length).toBeGreaterThanOrEqual(1);
    expect(outbox1201A.every((r) => r.completed_at !== null)).toBe(true);
    const unanchAfter = server.hub.hubDb
      .prepare('select status, anchor_committed, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
      .get(job1201Unanch.id) as { status: string; anchor_committed: number; queue_ttl_remaining_ms: number | null };
    expect(unanchAfter.anchor_committed).toBe(1);
    expect(unanchAfter.status).toBe('queued');
    expect(Number(unanchAfter.queue_ttl_remaining_ms)).toBeGreaterThan(0);
    // Advance deadline into the past and run real sweep -> MUST stay queued with 0 attention audits!
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id = ?')
      .run(new Date(Date.now() - 5_000).toISOString(), job1201Unanch.id);
    const sw1201A = await rpcPost(server.url, ownerToken, 'worker.sweepLeases', undefined);
    expect(sw1201A.status).toBe(200);
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(job1201Unanch.id) as { status: string }).status,
    ).toBe('queued');

    // Case B: BOTH already anchored, one interrupted -> queued sibling MUST freeze immediately!
    const run1201B = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r1201_both_anchored',
      status: 'running',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare('update workflow_instances set freeze_epoch = 0, queue_freeze_since_at = null where id = ?')
      .run(run1201B);
    pApi.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, created_at, updated_at)
         values ('n_1201b_q', ?, ?, 'AnchoredQ', 'coder', 'pending', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?),
                ('n_1201b_i', ?, ?, 'AnchoredI', 'coder', 'running', 'none', '[]', '[]', 2, 1, 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1201B, `phase_${run1201B}_main`, nowIso, nowIso, run1201B, `phase_${run1201B}_main`, nowIso, nowIso);
    const { job: job1201BQ } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1201B,
      nodeId: 'n_1201b_q',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      queueTtlMs: 30_000,
      placement: { mode: 'prefer', queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      payload: { prompt: 'r1201b queued', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    const { job: job1201BI } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1201B,
      nodeId: 'n_1201b_i',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      queueTtlMs: 30_000,
      placement: { mode: 'prefer', queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      payload: { prompt: 'r1201b interrupted', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job1201BQ.id, attempt: 1 });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job1201BI.id, attempt: 1 });
    pApi.db
      .prepare(`update nodes set active_owner_kind = 'remote_engine', active_owner_id = ?, active_worker_job_id = ?, active_worker_attempt = 1 where id = 'n_1201b_q' and run_id = ?`)
      .run(job1201BQ.id, job1201BQ.id, run1201B);
    pApi.db
      .prepare(`update nodes set active_owner_kind = 'remote_engine', active_owner_id = ?, active_worker_job_id = ?, active_worker_attempt = 1 where id = 'n_1201b_i' and run_id = ?`)
      .run(job1201BI.id, job1201BI.id, run1201B);
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set status = 'interrupted', error_message = 'worker dropped' where id = ?`)
      .run(job1201BI.id);

    await pApi.reconcileRemoteWorkerJobs?.(run1201B);
    expect(
      (pApi.db.prepare('select freeze_epoch from workflow_instances where id = ?').get(run1201B) as { freeze_epoch: number }).freeze_epoch,
    ).toBe(1);
    expect(
      Number((server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(job1201BQ.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms),
    ).toBeGreaterThan(0);

    // -------------------------------------------------------------------------
    // 2. R12-02: Normal dispatch crash after Project TX + Hub anchor commit BEFORE immediate freeze
    //    delivery -> durable `freeze_queued_jobs` outbox row persisted in dispatch TX protects
    //    existing queued sibling when pre-sweep drain runs!
    // -------------------------------------------------------------------------
    // Create a real role & workflow with a cross-boundary pin node and a local-trusted sibling
    await rpcPost(server.url, ownerToken, 'role.save', {
      id: 'r12-remote-role',
      name: 'R12 Remote Role',
      driver: 'mock',
      model: 'mock-default',
      effort: 'medium',
      systemPrompt: 'Execute remotely.',
    });
    const run1202 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r1202_dispatch_freeze_outbox',
      status: 'paused',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare(
        `update workflow_instances
         set status = 'paused', pause_reason = 'user_pause', user_pause_active = 1,
             freeze_epoch = 0, queue_freeze_since_at = null
         where id = ?`,
      )
      .run(run1202);
    // Node A already anchored & queued on local-trusted worker; Node B pinned to remote-untrusted worker (needsApproval!)
    pApi.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, placement_json, created_at, updated_at)
         values ('n_1202_sib', ?, ?, 'ExistingSib', 'r12-remote-role', 'pending', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?, ?),
                ('n_1202_appr', ?, ?, 'NeedsAppr', 'r12-remote-role', 'pending', 'none', '[]', '[]', 2, 1, 'mock', 'mock-default', ?, ?, ?)`,
      )
      .run(
        run1202,
        `phase_${run1202}_main`,
        JSON.stringify({ mode: 'pin', workerId: wLocal.worker.id, queueTtlMs: 30_000 }),
        nowIso,
        nowIso,
        run1202,
        `phase_${run1202}_main`,
        JSON.stringify({ mode: 'pin', workerId: wRemote.worker.id, queueTtlMs: 30_000 }),
        nowIso,
        nowIso,
      );
    const { job: job1202Sib } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1202,
      nodeId: 'n_1202_sib',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      queueTtlMs: 30_000,
      placement: { mode: 'pin', workerId: wLocal.worker.id, queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      approvedWorkerId: wLocal.worker.id,
      payload: { prompt: 'r1202 existing sibling', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job1202Sib.id, attempt: 1 });
    pApi.db
      .prepare(`update nodes set active_owner_kind = 'remote_engine', active_owner_id = ?, active_worker_job_id = ?, active_worker_attempt = 1 where id = 'n_1202_sib' and run_id = ?`)
      .run(job1202Sib.id, job1202Sib.id, run1202);
    // Run normal dispatch on `run1202` -> dispatches `n_1202_appr` (needsApproval) & persists durable `freeze_queued_jobs` outbox!
    const resume1202 = await rpcPost(server.url, ownerToken, 'task.resume', { runId: run1202 });
    expect(resume1202.status).toBe(200);
    // Poll briefly for async scheduler tick to commit `n_1202_appr` dispatch & outbox
    const wait1202Start = Date.now();
    let outbox1202Row: { dedup_key: string; completed_at: string | null } | undefined;
    while (Date.now() - wait1202Start < 4_000) {
      outbox1202Row = pApi.db
        .prepare(
          `select dedup_key, completed_at from orchestrator_post_commit_outbox
           where run_id = ? and action_kind = 'freeze_queued_jobs' and dedup_key like 'freeze:%:dispatch_%'
           limit 1`,
        )
        .get(run1202) as { dedup_key: string; completed_at: string | null } | undefined;
      if (outbox1202Row) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(outbox1202Row).toBeDefined();
    // R13-S3: Simulate process crash right AFTER Project TX + Hub anchor commit and BEFORE immediate freeze delivery
    // with strict chronological order: attemptCreated (-30s) < freezeStart (-20s) < originalDeadline (-5s) < sweepTime (now)!
    const tAttempt1202 = new Date(Date.now() - 30_000).toISOString();
    const tFreeze1202 = new Date(Date.now() - 20_000).toISOString();
    const tDeadline1202 = new Date(Date.now() - 5_000).toISOString();
    pApi.db
      .prepare('update workflow_instances set queue_freeze_since_at = ? where id = ?')
      .run(tFreeze1202, run1202);
    pApi.db
      .prepare(
        `update orchestrator_post_commit_outbox
         set completed_at = null,
             payload_json = ?
         where dedup_key = ?`,
      )
      .run(JSON.stringify({ freezeEpoch: 1, frozenAtIso: tFreeze1202 }), outbox1202Row!.dedup_key);
    server.hub.hubDb
      .prepare(
        'update hub_worker_jobs set queue_ttl_remaining_ms = null, created_at = ?, queue_deadline_at = ? where id = ?',
      )
      .run(tAttempt1202, tDeadline1202, job1202Sib.id);
    server.hub.hubDb
      .prepare('update hub_worker_job_attempts set frozen_in_epoch = null, created_at = ? where job_id = ?')
      .run(tAttempt1202, job1202Sib.id);
    // Real `worker.sweepLeases` drains the durable dispatch freeze outbox BEFORE sweeping -> `job1202Sib` stays frozen with remaining > 0!
    const sw1202 = await rpcPost(server.url, ownerToken, 'worker.sweepLeases', undefined);
    expect(sw1202.status).toBe(200);
    const outbox1202Done = pApi.db
      .prepare('select completed_at from orchestrator_post_commit_outbox where dedup_key = ?')
      .get(outbox1202Row!.dedup_key) as { completed_at: string | null } | undefined;
    expect(outbox1202Done).toBeDefined();
    expect(outbox1202Done!.completed_at).not.toBeNull();
    const sib1202After = server.hub.hubDb
      .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
      .get(job1202Sib.id) as { status: string; queue_ttl_remaining_ms: number | null };
    expect(sib1202After.status).toBe('queued');
    expect(Number(sib1202After.queue_ttl_remaining_ms)).toBeGreaterThan(10_000);
    expect(
      listHubAuditEvents(server.hub.hubDb, { projectId: projId, limit: 200 }).filter(
        (e) => e.type === 'hub.worker.job_attention' && e.payload.jobId === job1202Sib.id,
      ).length,
    ).toBe(0);
    // Unfreeze restores a future deadline so `job1202Sib` remains cleanly claimable (never expires to 0)!
    unfreezeQueuedWorkerJobsForRun(server.hub.hubDb, {
      projectId: projId,
      runId: run1202,
      freezeEpoch: 1,
      workspaceDbId: wsId,
      frozenAtIso: tFreeze1202,
    });
    const sib1202Unfrozen = server.hub.hubDb
      .prepare('select status, queue_ttl_remaining_ms, queue_deadline_at from hub_worker_jobs where id = ?')
      .get(job1202Sib.id) as { status: string; queue_ttl_remaining_ms: number | null; queue_deadline_at: string | null };
    expect(sib1202Unfrozen.status).toBe('queued');
    expect(sib1202Unfrozen.queue_ttl_remaining_ms).toBeNull();
    expect(Date.parse(sib1202Unfrozen.queue_deadline_at!)).toBeGreaterThan(Date.now() + 5_000);

    // -------------------------------------------------------------------------
    // 3. R12-03: Project-bound manual enqueue (`worker.enqueueJob`) AND manual reassign (`worker.resumeJob`)
    //    during an active Run freeze (after prior freeze outbox already completed!) start frozen with
    //    full remaining TTL, survive mounted sweep past deadline, and unfreeze cleanly!
    // -------------------------------------------------------------------------
    const run1203 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r1203_manual_during_freeze',
      status: 'paused',
      blueprintStatus: 'locked',
    });
    const freeze1203Iso = new Date(Date.now() - 10_000).toISOString();
    pApi.db
      .prepare(
        `update workflow_instances
         set status = 'paused', pause_reason = 'user_pause', user_pause_active = 1,
             freeze_epoch = 1, queue_freeze_since_at = ?
         where id = ?`,
      )
      .run(freeze1203Iso, run1203);
    pApi.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, created_at, updated_at)
         values ('n_1203_enq', ?, ?, 'ManualEnq', 'coder', 'pending', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?),
                ('n_1203_reas', ?, ?, 'ManualReas', 'coder', 'pending', 'none', '[]', '[]', 2, 1, 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1203, `phase_${run1203}_main`, nowIso, nowIso, run1203, `phase_${run1203}_main`, nowIso, nowIso);
    // 3a. Project-bound manual enqueue during active freeze via real RPC `worker.enqueueJob`:
    const enq1203Res = await rpcPost(server.url, ownerToken, 'worker.enqueueJob', {
      projectId: projId,
      runId: run1203,
      nodeId: 'n_1203_enq',
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      requiresWrite: false,
      queueTtlMs: 30_000,
      payload: { prompt: 'manual during freeze', driver: 'mock', model: 'mock-default' },
    });
    expect(enq1203Res.status, JSON.stringify(enq1203Res.body)).toBe(200);
    const manJobId1203 = (enq1203Res.body.result as { job: { id: string } }).job.id;
    const manJobRow = server.hub.hubDb
      .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
      .get(manJobId1203) as { status: string; queue_ttl_remaining_ms: number | null };
    const manAttRow = server.hub.hubDb
      .prepare('select frozen_in_epoch from hub_worker_job_attempts where job_id = ? and attempt = 1')
      .get(manJobId1203) as { frozen_in_epoch: number | null };
    expect(manJobRow).toEqual({ status: 'queued', queue_ttl_remaining_ms: 30_000 });
    expect(manAttRow.frozen_in_epoch).toBe(1);
    // Push deadline into the past -> mounted sweep MUST NOT expire it!
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id = ?')
      .run(new Date(Date.now() - 5_000).toISOString(), manJobId1203);
    const sw1203A = await rpcPost(server.url, ownerToken, 'worker.sweepLeases', undefined);
    expect(sw1203A.status).toBe(200);
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(manJobId1203) as { status: string }).status,
    ).toBe('queued');
    // 3b. Project-bound manual reassign (`worker.resumeJob`) during active freeze:
    const enq1203Reas = await rpcPost(server.url, ownerToken, 'worker.enqueueJob', {
      projectId: projId,
      runId: run1203,
      nodeId: 'n_1203_reas',
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      requiresWrite: false,
      queueTtlMs: 30_000,
      payload: { prompt: 'manual reassign during freeze', driver: 'mock', model: 'mock-default' },
    });
    expect(enq1203Reas.status).toBe(200);
    const reasJobId = (enq1203Reas.body.result as { job: { id: string } }).job.id;
    // Mark attempt 1 interrupted + physically exited/settled so `worker.resumeJob` legally reassigns to attempt 2!
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set status = 'interrupted', queue_ttl_remaining_ms = null where id = ?`)
      .run(reasJobId);
    server.hub.hubDb
      .prepare(`update hub_worker_job_attempts set executed = 0, reservation_state = 0 where job_id = ? and attempt = 1`)
      .run(reasJobId);
    const reasRes = await rpcPost(server.url, ownerToken, 'worker.resumeJob', {
      jobId: reasJobId,
      targetWorkerId: wLocal.worker.id,
    });
    expect(reasRes.status, JSON.stringify(reasRes.body)).toBe(200);
    const reasAfter = server.hub.hubDb
      .prepare('select status, attempt, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
      .get(reasJobId) as { status: string; attempt: number; queue_ttl_remaining_ms: number | null };
    const reasAtt2 = server.hub.hubDb
      .prepare('select frozen_in_epoch from hub_worker_job_attempts where job_id = ? and attempt = 2')
      .get(reasJobId) as { frozen_in_epoch: number | null };
    expect(reasAfter).toEqual({ status: 'queued', attempt: 2, queue_ttl_remaining_ms: 30_000 });
    expect(reasAtt2.frozen_in_epoch).toBe(1);
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id = ?')
      .run(new Date(Date.now() - 5_000).toISOString(), reasJobId);
    const sw1203B = await rpcPost(server.url, ownerToken, 'worker.sweepLeases', undefined);
    expect(sw1203B.status).toBe(200);
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(reasJobId) as { status: string }).status,
    ).toBe('queued');
    // Unfreeze epoch 1 -> BOTH manual jobs cleanly restore fresh future deadlines!
    const unfrozen1203 = unfreezeQueuedWorkerJobsForRun(server.hub.hubDb, {
      projectId: projId,
      runId: run1203,
      freezeEpoch: 1,
      workspaceDbId: wsId,
      frozenAtIso: freeze1203Iso,
    });
    expect(unfrozen1203).toContain(manJobId1203);
    expect(unfrozen1203).toContain(reasJobId);
    for (const jid of [manJobId1203, reasJobId]) {
      const r = server.hub.hubDb
        .prepare('select status, queue_ttl_remaining_ms, queue_deadline_at from hub_worker_jobs where id = ?')
        .get(jid) as { status: string; queue_ttl_remaining_ms: number | null; queue_deadline_at: string | null };
      expect(r.status).toBe('queued');
      expect(r.queue_ttl_remaining_ms).toBeNull();
      expect(Date.parse(r.queue_deadline_at!)).toBeGreaterThan(Date.now() + 10_000);
    }

    // -------------------------------------------------------------------------
    // 4. R12-S1: Malformed `payload_json` in excluded project NEVER rolls back
    //    unrelated project's expired lease sweep!
    // -------------------------------------------------------------------------
    const corruptJob = enqueueWorkerJob(server.hub.hubDb, {
      projectId: otherProj.id,
      runId: 'run_corrupt_json',
      nodeId: 'n_corrupt',
      jobKind: 'node_exec',
      driver: 'mock',
      queueTtlMs: 30_000,
      payload: { standaloneManual: true, prompt: 'will corrupt', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set payload_json = '{malformed-json', queue_deadline_at = ? where id = ?`)
      .run(new Date(Date.now() - 5_000).toISOString(), corruptJob.id);
    const leasedJob = enqueueWorkerJob(server.hub.hubDb, {
      projectId: projId,
      runId: 'run_lease_survives',
      nodeId: 'n_lease_ok',
      jobKind: 'node_exec',
      driver: 'mock',
      payload: { standaloneManual: true, prompt: 'expired lease', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    server.hub.hubDb
      .prepare(
        `update hub_worker_jobs
         set status = 'leased', assigned_worker_id = ?, lease_id = 'lease_s1',
             lease_expires_at = ?
         where id = ?`,
      )
      .run(wLocal.worker.id, new Date(Date.now() - 5_000).toISOString(), leasedJob.id);
    const swS1 = sweepExpiredWorkerLeases(server.hub.hubDb, Date.now(), {
      skipQueuedExpiryProjectIds: new Set([otherProj.id]),
      eligibleQueuedExpiryCutoffsByProjectId: new Map([[projId, new Date().toISOString()]]),
    });
    expect(swS1.interruptedJobIds).toContain(leasedJob.id);
    expect(swS1.expiredQueuedJobIds).not.toContain(corruptJob.id);
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(leasedJob.id) as { status: string }).status,
    ).toBe('interrupted');
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(corruptJob.id) as { status: string }).status,
    ).toBe('queued');

    // -------------------------------------------------------------------------
    // 5. R12-S2: Freeze arithmetic bounds remaining TTL to `queueTtlMs` against `max(freezeStart, attemptCreated)`
    //    AND preserves no-deadline (`queue_deadline_at = null`) manual jobs across freeze+unfreeze!
    // -------------------------------------------------------------------------
    const runS2 = 'run_r12s2_ttl_bounds';
    const t0Ms = Date.now() - 60_000;
    const t0Iso = new Date(t0Ms).toISOString();
    const lateCreatedMs = t0Ms + 60_000; // 60s AFTER freeze started!
    const lateCreatedIso = new Date(lateCreatedMs).toISOString();
    const lateTtlJob = enqueueWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: runS2,
      nodeId: 'n_s2_late_ttl',
      jobKind: 'node_exec',
      driver: 'mock',
      queueTtlMs: 3_000,
      nowMs: lateCreatedMs,
      payload: { prompt: 'late attempt 3s ttl', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    // Note MIN_QUEUE_TTL_MS may clamp queueTtlMs; set exact 3_000ms deadline to test arithmetic directly!
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_ttl_ms = 3000, queue_deadline_at = ?, created_at = ? where id = ?')
      .run(new Date(lateCreatedMs + 3_000).toISOString(), lateCreatedIso, lateTtlJob.id);
    server.hub.hubDb
      .prepare('update hub_worker_job_attempts set created_at = ? where job_id = ? and attempt = 1')
      .run(lateCreatedIso, lateTtlJob.id);

    const noDeadlineJob = enqueueWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: runS2,
      nodeId: 'n_s2_no_deadline',
      jobKind: 'node_exec',
      driver: 'mock',
      queueTtlMs: null,
      payload: { prompt: 'no deadline manual', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    expect(noDeadlineJob.queueDeadlineAt).toBeNull();

    freezeQueuedWorkerJobsForRun(server.hub.hubDb, {
      projectId: projId,
      runId: runS2,
      freezeEpoch: 1,
      workspaceDbId: wsId,
      frozenAtIso: t0Iso,
      nowMs: lateCreatedMs + 500,
    });
    const lateAfterFreeze = server.hub.hubDb
      .prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
      .get(lateTtlJob.id) as { queue_ttl_remaining_ms: number | null };
    // MUST be bounded by 3_000ms (NEVER 63_000ms!)
    expect(lateAfterFreeze.queue_ttl_remaining_ms).toBe(3_000);

    const noDeadlineAfterFreeze = server.hub.hubDb
      .prepare('select queue_deadline_at, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
      .get(noDeadlineJob.id) as { queue_deadline_at: string | null; queue_ttl_remaining_ms: number | null };
    // R13-05: Frozen no-deadline job carries FROZEN_NO_DEADLINE_SENTINEL (-1) to block claiming while keeping NULL deadline!
    expect(noDeadlineAfterFreeze).toEqual({
      queue_deadline_at: null,
      queue_ttl_remaining_ms: FROZEN_NO_DEADLINE_SENTINEL,
    });

    unfreezeQueuedWorkerJobsForRun(server.hub.hubDb, {
      projectId: projId,
      runId: runS2,
      freezeEpoch: 1,
      workspaceDbId: wsId,
      frozenAtIso: t0Iso,
      nowMs: lateCreatedMs + 1_000,
    });
    const noDeadlineAfterUnfreeze = server.hub.hubDb
      .prepare('select queue_deadline_at, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
      .get(noDeadlineJob.id) as { queue_deadline_at: string | null; queue_ttl_remaining_ms: number | null };
    // MUST preserve no-deadline semantics (NEVER invent a 10-minute deadline!)
    expect(noDeadlineAfterUnfreeze).toEqual({ queue_deadline_at: null, queue_ttl_remaining_ms: null });
  }, 40_000);

  it('closes R13-01..R13-05 & R13-S1..R13-S2: plain cancel freeze, remote admission failure freeze, parallel confirm_checkpoint freeze, pauseTask convergence window manual enqueue/reassign, unclaimable no-deadline frozen jobs, and unified recovery TTL/JSON guards', async () => {
    const repoDir = makeTmp('tekon-r13-repo-');
    const fakeHome = makeTmp('tekon-r13-home-');
    initGitRepo(repoDir);

    const server = await createWebServer({
      projectRoot: repoDir,
      port: 0,
      host: '127.0.0.1',
      userHome: fakeHome,
    });
    servers.push(server);
    await server.listen();

    const rpcPost = async (
      url: string,
      token: string,
      path: string,
      input: unknown,
      projectId?: string,
    ) => {
      const resp = await fetch(`${url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ path, input, ...(projectId ? { projectId } : {}) }),
      });
      const body = (await resp.json()) as { result?: unknown; error?: { code?: string; message?: string } };
      return { status: resp.status, body };
    };

    const ownerToken = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'R13 Owner',
    }).plaintextToken;
    const projId = server.hub.defaultProjectId;
    const pApi = await server.hub.getProjectApi(projId);
    const wsId = getProjectWorkspaceDbId(pApi.db);
    const nowIso = new Date().toISOString();

    const enrW = createWorkerEnrollment(server.hub.hubDb, {
      label: 'r13-local',
      trustZone: 'local-trusted',
      projectIds: [projId],
      issuer: createOwnerLocalPrincipal(),
    });
    const wLocal = redeemWorkerEnrollment(server.hub.hubDb, {
      code: enrW.enrollmentCode,
      name: 'r13-local',
      os: 'linux',
      arch: 'x64',
      hostname: 'r13-local',
      userHome: fakeHome,
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: ['git'],
        capabilities: ['git'],
        hasGui: false,
        computerUse: false,
        labels: [],
        executorAuth: { mock: 'authenticated' },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: {
        readOnly: false,
        maxConcurrency: 2,
        allowedExecutors: ['mock'],
        sandboxMode: 'host-process',
        allowedProjectCount: 1,
        allowsAllProjects: false,
      },
    });

    // -------------------------------------------------------------------------
    // 1. R13-01: Plain non-budget `cancelWorkerJob` -> reconcile freezes queued sibling!
    // -------------------------------------------------------------------------
    const run1301 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r1301_plain_cancel',
      status: 'running',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare('update workflow_instances set freeze_epoch = 0, queue_freeze_since_at = null where id = ?')
      .run(run1301);
    pApi.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, created_at, updated_at)
         values ('n_1301_c', ?, ?, 'CancelTarget', 'coder', 'pending', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?),
                ('n_1301_s', ?, ?, 'QueuedSib', 'coder', 'pending', 'none', '[]', '[]', 2, 1, 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1301, `phase_${run1301}_main`, nowIso, nowIso, run1301, `phase_${run1301}_main`, nowIso, nowIso);
    const { job: job1301C } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1301,
      nodeId: 'n_1301_c',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      queueTtlMs: 30_000,
      placement: { mode: 'prefer', queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      payload: { prompt: 'cancel me', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    const { job: job1301S } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1301,
      nodeId: 'n_1301_s',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      queueTtlMs: 30_000,
      placement: { mode: 'prefer', queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      payload: { prompt: 'sibling survive cancel', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job1301C.id, attempt: 1 });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job1301S.id, attempt: 1 });
    pApi.db
      .prepare(`update nodes set active_owner_kind = 'remote_engine', active_owner_id = ?, active_worker_job_id = ?, active_worker_attempt = 1 where id = 'n_1301_c' and run_id = ?`)
      .run(job1301C.id, job1301C.id, run1301);
    pApi.db
      .prepare(`update nodes set active_owner_kind = 'remote_engine', active_owner_id = ?, active_worker_job_id = ?, active_worker_attempt = 1 where id = 'n_1301_s' and run_id = ?`)
      .run(job1301S.id, job1301S.id, run1301);
    cancelWorkerJob(server.hub.hubDb, { jobId: job1301C.id, actor: createOwnerLocalPrincipal() });
    await pApi.reconcileRemoteWorkerJobs?.(run1301);
    const wf1301 = pApi.db
      .prepare('select status, pause_reason, freeze_epoch, queue_freeze_since_at from workflow_instances where id = ?')
      .get(run1301) as { status: string; pause_reason: string | null; freeze_epoch: number; queue_freeze_since_at: string | null };
    expect(wf1301.status).toBe('paused');
    expect(wf1301.pause_reason).toBe('worker_attention');
    expect(wf1301.freeze_epoch).toBe(1);
    expect(wf1301.queue_freeze_since_at).not.toBeNull();
    const sib1301 = server.hub.hubDb
      .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
      .get(job1301S.id) as { status: string; queue_ttl_remaining_ms: number | null };
    expect(sib1301.status).toBe('queued');
    expect(Number(sib1301.queue_ttl_remaining_ms)).toBeGreaterThan(0);
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id = ?')
      .run(new Date(Date.now() - 5_000).toISOString(), job1301S.id);
    expect((await rpcPost(server.url, ownerToken, 'worker.sweepLeases', undefined)).status).toBe(200);
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(job1301S.id) as { status: string }).status,
    ).toBe('queued');

    // -------------------------------------------------------------------------
    // 2. R13-02: Real `persistRemoteAdmissionFailure` (corrupt `write_scope_json` on remote node!)
    //    freezes already-anchored queued sibling with durable outbox!
    // -------------------------------------------------------------------------
    const saveAdmRole = await rpcPost(server.url, ownerToken, 'role.save', {
      id: 'r13-adm-role',
      name: 'R13 Adm Role',
      driver: 'mock',
      model: 'mock-default',
      effort: 'medium',
      systemPrompt: 'Remote admission check.',
    });
    expect(saveAdmRole.status, JSON.stringify(saveAdmRole.body)).toBe(200);
    const run1302 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r1302_admission_fail',
      status: 'paused',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare(
        `update workflow_instances set status = 'paused', pause_reason = 'user_pause', user_pause_active = 1,
                freeze_epoch = 0, queue_freeze_since_at = null where id = ?`,
      )
      .run(run1302);
    pApi.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, write_scope_json, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, placement_json, created_at, updated_at)
         values ('n_1302_sib', ?, ?, 'AdmSib', 'r13-adm-role', 'pending', 'none', '[]', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?, ?),
                ('n_1302_adm', ?, ?, 'AdmFailNode', 'r13-adm-role', 'pending', 'none', '{corrupt-write-scope', '[]', '[]', 2, 1, 'mock', 'mock-default', ?, ?, ?)`,
      )
      .run(
        run1302,
        `phase_${run1302}_main`,
        JSON.stringify({ mode: 'pin', workerId: wLocal.worker.id, queueTtlMs: 30_000 }),
        nowIso,
        nowIso,
        run1302,
        `phase_${run1302}_main`,
        JSON.stringify({ mode: 'pin', workerId: wLocal.worker.id, queueTtlMs: 30_000 }),
        nowIso,
        nowIso,
      );
    const { job: job1302Sib } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1302,
      nodeId: 'n_1302_sib',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      queueTtlMs: 30_000,
      placement: { mode: 'pin', workerId: wLocal.worker.id, queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      approvedWorkerId: wLocal.worker.id,
      payload: { prompt: 'admission sibling', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job1302Sib.id, attempt: 1 });
    pApi.db
      .prepare(`update nodes set active_owner_kind = 'remote_engine', active_owner_id = ?, active_worker_job_id = ?, active_worker_attempt = 1 where id = 'n_1302_sib' and run_id = ?`)
      .run(job1302Sib.id, job1302Sib.id, run1302);
    expect((await rpcPost(server.url, ownerToken, 'task.resume', { runId: run1302 })).status).toBe(200);
    const wait1302 = Date.now();
    let wf1302: { status: string; pause_reason: string | null; freeze_epoch: number } | undefined;
    while (Date.now() - wait1302 < 4_000) {
      wf1302 = pApi.db
        .prepare('select status, pause_reason, freeze_epoch from workflow_instances where id = ?')
        .get(run1302) as { status: string; pause_reason: string | null; freeze_epoch: number } | undefined;
      if (wf1302?.status === 'paused' && wf1302.pause_reason === 'worker_attention') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(wf1302).toEqual({ status: 'paused', pause_reason: 'worker_attention', freeze_epoch: 1 });
    const outbox1302 = pApi.db
      .prepare(`select completed_at from orchestrator_post_commit_outbox where run_id = ? and action_kind = 'freeze_queued_jobs'`)
      .all(run1302) as Array<{ completed_at: string | null }>;
    expect(outbox1302.length).toBeGreaterThanOrEqual(1);
    expect(outbox1302.every((r) => r.completed_at !== null)).toBe(true);
    expect(
      Number((server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(job1302Sib.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms),
    ).toBeGreaterThan(0);

    // -------------------------------------------------------------------------
    // 3. R13-03: Parallel wave with local `confirm_after = 1` node + remote pinned node:
    //    Remote dispatches first (queued), local finishes -> wave pauses on `confirm_checkpoint` ->
    //    freezes remote queued sibling with durable outbox & survives sweep past deadline!
    // -------------------------------------------------------------------------
    await rpcPost(server.url, ownerToken, 'role.save', {
      id: 'r13-plain-role',
      name: 'R13 Plain Role',
      driver: 'mock',
      model: 'mock-default',
      effort: 'medium',
      systemPrompt: 'Finish fast.',
    });
    const run1303 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r1303_wave_confirm',
      status: 'paused',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare(
        `update workflow_instances set status = 'paused', pause_reason = 'user_pause', user_pause_active = 1,
                freeze_epoch = 0, queue_freeze_since_at = null where id = ?`,
      )
      .run(run1303);
    pApi.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, confirm_after, resolved_driver, resolved_model, placement_json, created_at, updated_at)
         values ('n_1303_rem', ?, ?, 'WaveRem', 'r13-plain-role', 'pending', 'none', '[]', '[]', 1, 1, 0, 'mock', 'mock-default', ?, ?, ?),
                ('n_1303_loc', ?, ?, 'WaveLocConfirm', 'r13-plain-role', 'pending', 'none', '[]', '[]', 2, 1, 1, 'mock', 'mock-default', null, ?, ?)`,
      )
      .run(
        run1303,
        `phase_${run1303}_main`,
        JSON.stringify({ mode: 'pin', workerId: wLocal.worker.id, queueTtlMs: 30_000 }),
        nowIso,
        nowIso,
        run1303,
        `phase_${run1303}_main`,
        nowIso,
        nowIso,
      );
    expect((await rpcPost(server.url, ownerToken, 'task.resume', { runId: run1303 })).status).toBe(200);
    const wait1303 = Date.now();
    let wf1303: { status: string; pause_reason: string | null; freeze_epoch: number } | undefined;
    while (Date.now() - wait1303 < 5_000) {
      wf1303 = pApi.db
        .prepare('select status, pause_reason, freeze_epoch from workflow_instances where id = ?')
        .get(run1303) as { status: string; pause_reason: string | null; freeze_epoch: number } | undefined;
      if (wf1303?.status === 'paused' && wf1303.pause_reason === 'confirm_checkpoint') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(wf1303).toEqual({ status: 'paused', pause_reason: 'confirm_checkpoint', freeze_epoch: 1 });
    const job1303Rem = server.hub.hubDb
      .prepare('select id, status, queue_ttl_remaining_ms from hub_worker_jobs where run_id = ? and node_id = ?')
      .get(run1303, 'n_1303_rem') as { id: string; status: string; queue_ttl_remaining_ms: number | null } | undefined;
    expect(job1303Rem).toBeDefined();
    expect(job1303Rem!.status).toBe('queued');
    expect(Number(job1303Rem!.queue_ttl_remaining_ms)).toBeGreaterThan(0);
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id = ?')
      .run(new Date(Date.now() - 5_000).toISOString(), job1303Rem!.id);
    expect((await rpcPost(server.url, ownerToken, 'worker.sweepLeases', undefined)).status).toBe(200);
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(job1303Rem!.id) as { status: string }).status,
    ).toBe('queued');

    // -------------------------------------------------------------------------
    // 4. R13-04: `pauseTask` first-TX convergence window (`status = 'running'`, `user_pause_active = 1`,
    //    `freeze_epoch = 1`, `queue_freeze_since_at` set, prior outbox already drained!) ->
    //    BOTH `worker.enqueueJob` AND `worker.resumeJob` inherit freeze immediately & survive sweep!
    // -------------------------------------------------------------------------
    const run1304 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r1304_pause_window',
      status: 'running',
      blueprintStatus: 'locked',
    });
    const freeze1304Iso = new Date(Date.now() - 5_000).toISOString();
    pApi.db
      .prepare(
        `update workflow_instances
         set status = 'running', user_pause_active = 1, freeze_epoch = 1, queue_freeze_since_at = ?
         where id = ?`,
      )
      .run(freeze1304Iso, run1304);
    pApi.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, created_at, updated_at)
         values ('n_1304_enq', ?, ?, 'WinEnq', 'coder', 'pending', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?),
                ('n_1304_reas', ?, ?, 'WinReas', 'coder', 'pending', 'none', '[]', '[]', 2, 1, 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1304, `phase_${run1304}_main`, nowIso, nowIso, run1304, `phase_${run1304}_main`, nowIso, nowIso);
    const enq1304 = await rpcPost(server.url, ownerToken, 'worker.enqueueJob', {
      projectId: projId,
      runId: run1304,
      nodeId: 'n_1304_enq',
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      requiresWrite: false,
      queueTtlMs: 30_000,
      payload: { prompt: 'enqueue in pause window', driver: 'mock', model: 'mock-default' },
    });
    expect(enq1304.status).toBe(200);
    const job1304EnqId = (enq1304.body.result as { job: { id: string } }).job.id;
    expect(
      server.hub.hubDb
        .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(job1304EnqId),
    ).toEqual({ status: 'queued', queue_ttl_remaining_ms: 30_000 });

    const enq1304R = await rpcPost(server.url, ownerToken, 'worker.enqueueJob', {
      projectId: projId,
      runId: run1304,
      nodeId: 'n_1304_reas',
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      requiresWrite: false,
      queueTtlMs: 30_000,
      payload: { prompt: 'reassign in pause window', driver: 'mock', model: 'mock-default' },
    });
    expect(enq1304R.status).toBe(200);
    const job1304ReasId = (enq1304R.body.result as { job: { id: string } }).job.id;
    server.hub.hubDb
      .prepare(`update hub_worker_jobs set status = 'interrupted', queue_ttl_remaining_ms = null where id = ?`)
      .run(job1304ReasId);
    server.hub.hubDb
      .prepare(`update hub_worker_job_attempts set executed = 0, reservation_state = 0 where job_id = ? and attempt = 1`)
      .run(job1304ReasId);
    const reas1304 = await rpcPost(server.url, ownerToken, 'worker.resumeJob', {
      jobId: job1304ReasId,
      targetWorkerId: wLocal.worker.id,
    });
    expect(reas1304.status, JSON.stringify(reas1304.body)).toBe(200);
    expect(
      server.hub.hubDb
        .prepare('select status, attempt, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(job1304ReasId),
    ).toEqual({ status: 'queued', attempt: 2, queue_ttl_remaining_ms: 30_000 });
    // Advance deadlines into past -> sweep MUST NOT expire either job!
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id in (?, ?)')
      .run(new Date(Date.now() - 5_000).toISOString(), job1304EnqId, job1304ReasId);
    expect((await rpcPost(server.url, ownerToken, 'worker.sweepLeases', undefined)).status).toBe(200);
    for (const jid of [job1304EnqId, job1304ReasId]) {
      expect(
        (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(jid) as { status: string }).status,
      ).toBe('queued');
    }

    // -------------------------------------------------------------------------
    // 5. R13-05: No-deadline project-bound manual job is UNCLAIMABLE during pause
    //    (NEVER converts to `needs_worker_attention / policy_denied`), and after unfreeze
    //    preserves `queue_deadline_at = null` and CAN be claimed via real `/api/worker/poll`!
    // -------------------------------------------------------------------------
    const run1305 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r1305_no_deadline_claim',
      status: 'running',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, created_at, updated_at)
         values ('n_1305_nd', ?, ?, 'NoDeadlineMan', 'coder', 'pending', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1305, `phase_${run1305}_main`, nowIso, nowIso);
    const enq1305 = await rpcPost(server.url, ownerToken, 'worker.enqueueJob', {
      projectId: projId,
      runId: run1305,
      nodeId: 'n_1305_nd',
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      requiresWrite: false,
      payload: { prompt: 'no deadline manual job', driver: 'mock', model: 'mock-default' },
    });
    expect(enq1305.status).toBe(200);
    const job1305Id = (enq1305.body.result as { job: { id: string } }).job.id;
    // Pause Run & freeze queue -> job1305 gets FROZEN_NO_DEADLINE_SENTINEL (-1) while keeping deadline NULL!
    const pause1305Iso = new Date().toISOString();
    pApi.db
      .prepare(
        `update workflow_instances set status = 'paused', pause_reason = 'user_pause', user_pause_active = 1,
                freeze_epoch = 1, queue_freeze_since_at = ? where id = ?`,
      )
      .run(pause1305Iso, run1305);
    freezeQueuedWorkerJobsForRun(server.hub.hubDb, {
      projectId: projId,
      runId: run1305,
      freezeEpoch: 1,
      workspaceDbId: wsId,
      frozenAtIso: pause1305Iso,
    });
    expect(
      server.hub.hubDb
        .prepare('select status, queue_deadline_at, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(job1305Id),
    ).toEqual({ status: 'queued', queue_deadline_at: null, queue_ttl_remaining_ms: FROZEN_NO_DEADLINE_SENTINEL });
    // Real `/api/worker/poll` during pause MUST NOT claim `job1305Id` (and MUST NOT turn it into policy_denied!)
    const pollPaused1305 = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: { authorization: `Bearer ${wLocal.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(pollPaused1305.status).toBe(200);
    const pollPausedJson = (await pollPaused1305.json()) as { claimed?: { jobId: string } | null };
    expect(pollPausedJson.claimed?.jobId).not.toBe(job1305Id);
    expect(
      server.hub.hubDb
        .prepare('select status, attention_reason from hub_worker_jobs where id = ?')
        .get(job1305Id),
    ).toEqual({ status: 'queued', attention_reason: null });
    // Unfreeze & resume -> deadline stays NULL, AND real `/api/worker/poll` claims `job1305Id` cleanly!
    pApi.db
      .prepare(
        `update workflow_instances set status = 'running', pause_reason = null, user_pause_active = 0,
                queue_freeze_since_at = null where id = ?`,
      )
      .run(run1305);
    unfreezeQueuedWorkerJobsForRun(server.hub.hubDb, {
      projectId: projId,
      runId: run1305,
      freezeEpoch: 1,
      workspaceDbId: wsId,
      frozenAtIso: pause1305Iso,
    });
    expect(
      server.hub.hubDb
        .prepare('select status, queue_deadline_at, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(job1305Id),
    ).toEqual({ status: 'queued', queue_deadline_at: null, queue_ttl_remaining_ms: null });
    const pollResumed1305 = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: { authorization: `Bearer ${wLocal.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(pollResumed1305.status).toBe(200);
    const pollResumedJson = (await pollResumed1305.json()) as { claimed?: { jobId: string } | null };
    expect(pollResumedJson.claimed?.jobId).toBe(job1305Id);

    // -------------------------------------------------------------------------
    // 6. R13-S1 & R13-S2:
    //    a) Corrupt `payload_json` on a `needs_worker_attention / queue_ttl_expired` job does NOT
    //       crash `freezeQueuedWorkerJobsForRun` or roll back valid sibling freeze!
    //    b) Prematurely expired recovery bounds late attempt (created 60s after freeze with 3s TTL) to 3000ms!
    //    c) `requeueUnstartedLeasedJobForQuestionInTx` on a no-deadline manual job freezes with -1
    //       and unfreezes with `queue_deadline_at = null` (NEVER invents 600,000ms)!
    // -------------------------------------------------------------------------
    const runS12 = 'run_r13_s1_s2';
    const freezeS12Ms = Date.now() - 60_000;
    const freezeS12Iso = new Date(freezeS12Ms).toISOString();
    const lateS12Ms = freezeS12Ms + 60_000;
    const lateS12Iso = new Date(lateS12Ms).toISOString();
    const validSibS1 = enqueueWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: runS12,
      nodeId: 'n_s1_valid',
      jobKind: 'node_exec',
      driver: 'mock',
      queueTtlMs: 30_000,
      payload: { prompt: 'valid sibling', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    const corruptExpiredS1 = enqueueWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: runS12,
      nodeId: 'n_s1_corrupt',
      jobKind: 'node_exec',
      driver: 'mock',
      queueTtlMs: 30_000,
      payload: { prompt: 'will corrupt', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    server.hub.hubDb
      .prepare(
        `update hub_worker_jobs
         set status = 'needs_worker_attention', attention_reason = 'queue_ttl_expired',
             payload_json = '{bad-json', queue_deadline_at = ?
         where id = ?`,
      )
      .run(new Date(Date.now() + 10_000).toISOString(), corruptExpiredS1.id);
    const latePrematureS2 = enqueueWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: runS12,
      nodeId: 'n_s2_premature_late',
      jobKind: 'node_exec',
      driver: 'mock',
      queueTtlMs: 3_000,
      nowMs: lateS12Ms,
      payload: { prompt: 'premature late 3s', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    server.hub.hubDb
      .prepare(
        `update hub_worker_jobs
         set status = 'needs_worker_attention', attention_reason = 'queue_ttl_expired',
             queue_ttl_ms = 3000, created_at = ?, queue_deadline_at = ?
         where id = ?`,
      )
      .run(lateS12Iso, new Date(lateS12Ms + 3_000).toISOString(), latePrematureS2.id);
    server.hub.hubDb
      .prepare('update hub_worker_job_attempts set created_at = ? where job_id = ? and attempt = 1')
      .run(lateS12Iso, latePrematureS2.id);

    // Must NOT throw on `{bad-json`! Valid sibling freezes AND latePrematureS2 restores to exact 3000ms (NEVER 63000ms!)
    freezeQueuedWorkerJobsForRun(server.hub.hubDb, {
      projectId: projId,
      runId: runS12,
      freezeEpoch: 1,
      workspaceDbId: wsId,
      frozenAtIso: freezeS12Iso,
      nowMs: lateS12Ms + 500,
    });
    expect(
      Number((server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(validSibS1.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms),
    ).toBeGreaterThan(0);
    expect(
      server.hub.hubDb
        .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(latePrematureS2.id),
    ).toEqual({ status: 'queued', queue_ttl_remaining_ms: 3_000 });
    // R14-S1: Corrupt `{bad-json` row MUST NEVER be resurrected back into claimable `queued` state!
    expect(
      server.hub.hubDb
        .prepare('select status, attention_reason, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(corruptExpiredS1.id),
    ).toEqual({
      status: 'needs_worker_attention',
      attention_reason: 'queue_ttl_expired',
      queue_ttl_remaining_ms: null,
    });

    // 6c: `requeueUnstartedLeasedJobForQuestionInTx` on no-deadline job + unfreeze preserves NULL deadline!
    const ndLeasedQ = enqueueWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: runS12,
      nodeId: 'n_s2_q_requeue_nd',
      jobKind: 'node_exec',
      driver: 'mock',
      queueTtlMs: null,
      payload: { prompt: 'no deadline question requeue', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    server.hub.hubDb
      .prepare(
        `update hub_worker_jobs
         set status = 'leased', assigned_worker_id = ?, lease_id = 'lease_q_nd',
             lease_expires_at = ?
         where id = ?`,
      )
      .run(wLocal.worker.id, new Date(Date.now() + 60_000).toISOString(), ndLeasedQ.id);
    const reqRes = requeueUnstartedLeasedJobForQuestionInTx(server.hub.hubDb, {
      jobId: ndLeasedQ.id,
      attempt: 1,
      leaseId: 'lease_q_nd',
      workerId: wLocal.worker.id,
      freezeEpoch: 2,
      hasActiveProjectReservation: false,
      frozenAtIso: new Date().toISOString(),
    });
    expect(reqRes.requeued).toBe(true);
    expect(
      server.hub.hubDb
        .prepare('select status, queue_deadline_at, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(ndLeasedQ.id),
    ).toEqual({ status: 'queued', queue_deadline_at: null, queue_ttl_remaining_ms: FROZEN_NO_DEADLINE_SENTINEL });
    unfreezeQueuedWorkerJobsForRun(server.hub.hubDb, {
      projectId: projId,
      runId: runS12,
      freezeEpoch: 2,
      workspaceDbId: wsId,
      frozenAtIso: new Date().toISOString(),
    });
    expect(
      server.hub.hubDb
        .prepare('select status, queue_deadline_at, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(ndLeasedQ.id),
    ).toEqual({ status: 'queued', queue_deadline_at: null, queue_ttl_remaining_ms: null });
  }, 45_000);

  it('closes R14-01..R14-04 & R14-S1..S2: pre-freeze-delivery /poll requeue, handoff_claim unfreeze across clear_user_pause/answerQuestion/expiry, awaiting_external coexistence, and handoff.submit confirm_checkpoint freeze->sweep->approve->poll', async () => {
    const repoDir = makeTmp('tekon-r14-repo-');
    const fakeHome = makeTmp('tekon-r14-home-');
    initGitRepo(repoDir);

    const server = await createWebServer({
      projectRoot: repoDir,
      port: 0,
      host: '127.0.0.1',
      userHome: fakeHome,
    });
    servers.push(server);
    await server.listen();

    const rpcPost = async (
      url: string,
      token: string,
      path: string,
      input: unknown,
      projectId?: string,
    ) => {
      const resp = await fetch(`${url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ path, input, ...(projectId ? { projectId } : {}) }),
      });
      const body = (await resp.json()) as { result?: unknown; error?: { code?: string; message?: string } };
      return { status: resp.status, body };
    };

    const ownerSession = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'R14 Owner',
    });
    const ownerToken = ownerSession.plaintextToken;
    const projId = server.hub.defaultProjectId;
    const pApi = await server.hub.getProjectApi(projId);
    const wsId = getProjectWorkspaceDbId(pApi.db);
    const orchIssueRes = await rpcPost(server.url, ownerToken, 'orchestratorAdmin.issueToken', {
      label: 'R14 Orch',
      projectIds: [projId],
      ttlDays: 7,
    });
    expect(orchIssueRes.status, JSON.stringify(orchIssueRes.body)).toBe(200);
    const orchToken = (orchIssueRes.body.result as { token?: string; plaintextToken?: string }).token ??
      (orchIssueRes.body.result as { plaintextToken: string }).plaintextToken;
    const nowIso = new Date().toISOString();

    const enrW = createWorkerEnrollment(server.hub.hubDb, {
      label: 'r14-local',
      trustZone: 'local-trusted',
      projectIds: [projId],
      issuer: createOwnerLocalPrincipal(),
    });
    const wLocal = redeemWorkerEnrollment(server.hub.hubDb, {
      code: enrW.enrollmentCode,
      name: 'r14-local',
      os: 'linux',
      arch: 'x64',
      hostname: 'r14-local',
      userHome: fakeHome,
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: ['git'],
        capabilities: ['git'],
        hasGui: false,
        computerUse: false,
        labels: [],
        executorAuth: { mock: 'authenticated' },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: {
        readOnly: false,
        maxConcurrency: 4,
        allowedExecutors: ['mock'],
        sandboxMode: 'host-process',
        allowedProjectCount: 1,
        allowsAllProjects: false,
      },
    });
    const pollWorker = async () => {
      const resp = await fetch(`${server.url}/api/worker/poll`, {
        method: 'POST',
        headers: { authorization: `Bearer ${wLocal.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const json = (await resp.json()) as {
        claimed?: { jobId: string; envelope: { leaseId: string } } | null;
        error?: { code?: string; message?: string };
      };
      expect(resp.status, JSON.stringify(json)).toBe(200);
      return json;
    };

    // -------------------------------------------------------------------------
    // 1. R14-01: Pre-freeze-delivery `/api/worker/poll` during `pauseTask` first-TX window
    //    atomically requeues & freezes unstarted leased no-deadline manual job (preserving attempt=1
    //    and `manual_worker` ownership, ZERO `policy_denied`), then `clear_user_pause` unfreezes and
    //    real `/poll` claims it cleanly!
    // -------------------------------------------------------------------------
    const run1401 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r1401_poll_before_freeze',
      status: 'running',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, created_at, updated_at)
         values ('n_1401', ?, ?, 'PreFreezePoll', 'coder', 'pending', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1401, `phase_${run1401}_main`, nowIso, nowIso);
    const enq1401 = await rpcPost(server.url, ownerToken, 'worker.enqueueJob', {
      projectId: projId,
      runId: run1401,
      nodeId: 'n_1401',
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      requiresWrite: false,
      payload: { prompt: 'r1401 no-deadline manual', driver: 'mock', model: 'mock-default' },
    });
    expect(enq1401.status).toBe(200);
    const job1401Id = (enq1401.body.result as { job: { id: string } }).job.id;
    // Simulate `pauseTask` first TX committed (`status='running', user_pause_active=1, freeze_epoch=1`)
    // BEFORE Hub freeze outbox delivery (`queue_ttl_remaining_ms` is STILL null!)
    const pause1401Iso = new Date().toISOString();
    pApi.db
      .prepare(
        `update workflow_instances
         set status = 'running', user_pause_active = 1, freeze_epoch = 1, queue_freeze_since_at = ?
         where id = ?`,
      )
      .run(pause1401Iso, run1401);
    expect(
      (server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(job1401Id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms,
    ).toBeNull();
    // Real `/api/worker/poll` hits BEFORE freeze delivery -> MUST return claimed=null AND atomically requeue+freeze!
    const poll1401Paused = await pollWorker();
    expect(poll1401Paused.claimed).toBeNull();
    expect(
      server.hub.hubDb
        .prepare('select status, attempt, attention_reason, queue_deadline_at, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(job1401Id),
    ).toEqual({
      status: 'queued',
      attempt: 1,
      attention_reason: null,
      queue_deadline_at: null,
      queue_ttl_remaining_ms: FROZEN_NO_DEADLINE_SENTINEL,
    });
    expect(
      pApi.db
        .prepare('select active_owner_kind, active_owner_id from nodes where id = ? and run_id = ?')
        .get('n_1401', run1401),
    ).toEqual({ active_owner_kind: 'manual_worker', active_owner_id: job1401Id });
    // Now real `task.resume` (`clear_user_pause`) unfreezes cleanly and `/poll` claims attempt 1!
    const res1401 = await rpcPost(server.url, ownerToken, 'task.resume', {
      runId: run1401,
      resumeMode: 'clear_user_pause',
    });
    expect(res1401.status, JSON.stringify(res1401.body)).toBe(200);
    expect(
      server.hub.hubDb
        .prepare('select status, queue_deadline_at, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(job1401Id),
    ).toEqual({ status: 'queued', queue_deadline_at: null, queue_ttl_remaining_ms: null });
    const poll1401Ok = await pollWorker();
    expect(poll1401Ok.claimed?.jobId).toBe(job1401Id);
    // Cancel job1401 so it doesn't interfere with subsequent polls in this test
    cancelWorkerJob(server.hub.hubDb, { jobId: job1401Id, actor: createOwnerLocalPrincipal() });

    // -------------------------------------------------------------------------
    // 2. R14-02 & R14-03: Coexistence of `handoff_claim` + normal approved engine `node_exec` sibling
    //    under `awaiting_external`:
    //    - Path A: `task.pause` -> `task.resume(clear_user_pause)` returns to `awaiting_external` ->
    //      unfreezes ONLY `handoff_claim` while keeping `node_exec` sibling frozen!
    //    - Path B: `orchestrator.askHuman` -> `task.answerQuestion` returns to `awaiting_external` ->
    //      unfreezes ONLY `handoff_claim` while keeping `node_exec` sibling frozen!
    //    - Path C: `orchestrator.askHuman` -> `sweepOrchestratorQuestionsAndOutboxStep` expiry ->
    //      unfreezes ONLY `handoff_claim` while keeping `node_exec` sibling frozen!
    //    - Pre-freeze-delivery `/poll` on engine sibling during `awaiting_external` requeues+freezes
    //      instead of `policy_denied`, while `handoff_claim` IS claimable via real `/poll`!
    // -------------------------------------------------------------------------
    const run1402 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r1402_handoff_coexist',
      status: 'running',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, pause_reason, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, created_at, updated_at)
         values ('n_1402_ext', ?, ?, 'ExtNode', 'coder', 'paused', 'awaiting_external', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?),
                ('n_1402_eng', ?, ?, 'EngSib', 'coder', 'pending', null, 'none', '[]', '[]', 2, 1, 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1402, `phase_${run1402}_main`, nowIso, nowIso, run1402, `phase_${run1402}_main`, nowIso, nowIso);
    const hoMgr = createExternalHandoffManager({
      db: pApi.db,
      writeQueue: pApi.writeQueue ?? createWriteQueue(),
      repoPath: repoDir,
    });
    const hoOffer = await hoMgr.createOffer({
      runId: run1402,
      nodeId: 'n_1402_ext',
      nodeName: 'ExtNode',
      attemptId: 'att_1402_ext',
      targetAgent: 'external-agent',
      requiredCapabilities: [],
      prompt: 'Complete external handoff',
      contextManifest: { version: 'v1', runId: run1402, nodeId: 'n_1402_ext', entries: [] },
      commitInTx: ({ requestId, nowIso: offeredAt }) => {
        pApi.db
          .prepare(
            `update nodes set active_owner_kind = 'external_handoff', active_owner_id = ?, updated_at = ?
             where id = 'n_1402_ext' and run_id = ?`,
          )
          .run(requestId, offeredAt, run1402);
        pApi.db
          .prepare(
            `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, started_at)
             values ('att_1402_ext', ?, 'n_1402_ext', 'external', 'coder', 1, 'awaiting_external', 'external-agent', ?)`,
          )
          .run(run1402, offeredAt);
        pApi.db
          .prepare(
            `update workflow_instances
             set status = 'paused', pause_reason = 'awaiting_external', current_node_id = 'n_1402_ext',
                 freeze_epoch = 1, queue_freeze_since_at = ?, updated_at = ?
             where id = ?`,
          )
          .run(offeredAt, offeredAt, run1402);
        return true;
      },
    });
    const hoJob1402 = enqueueWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1402,
      nodeId: 'n_1402_ext',
      requestId: hoOffer.task.requestId,
      internalHandoffToken: hoOffer.handoffToken,
      jobKind: 'handoff_claim',
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      requiresWrite: false,
      writebackAttemptGeneration: 1,
      crossBoundaryApproved: true,
      approvedWorkerId: wLocal.worker.id,
      payload: { prompt: 'handoff claim job', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    const { job: engSib1402 } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1402,
      nodeId: 'n_1402_eng',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      queueTtlMs: 30_000,
      placement: { mode: 'pin', workerId: wLocal.worker.id, queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      approvedWorkerId: wLocal.worker.id,
      payload: { prompt: 'engine sibling during awaiting_external', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: engSib1402.id, attempt: 1 });
    pApi.db
      .prepare(
        `update nodes set active_owner_kind = 'remote_engine', active_owner_id = ?,
                          active_worker_job_id = ?, active_worker_attempt = 1
         where id = 'n_1402_eng' and run_id = ?`,
      )
      .run(engSib1402.id, engSib1402.id, run1402);

    // R14-03 check 1: Even BEFORE Hub freeze delivery on `engSib1402`, make `engSib1402` earlier in FIFO
    // and call `/poll` -> `engSib1402` MUST NOT become `policy_denied`; it requeues+freezes!
    server.hub.hubDb
      .prepare('update hub_worker_jobs set created_at = ? where id = ?')
      .run(new Date(Date.now() - 10_000).toISOString(), engSib1402.id);
    const poll1403First = await pollWorker();
    expect(poll1403First.claimed).toBeNull();
    expect(
      server.hub.hubDb
        .prepare('select status, attention_reason, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(engSib1402.id),
    ).toMatchObject({ status: 'queued', attention_reason: null });
    expect(
      Number((server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(engSib1402.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms),
    ).toBeGreaterThan(0);

    // R14-02 Path A: `task.pause` freezes `handoff_claim` too -> `clear_user_pause` returns to `awaiting_external`
    // and unfreezes ONLY `handoff_claim` while keeping `engSib1402` frozen!
    expect((await rpcPost(server.url, ownerToken, 'task.pause', { runId: run1402 })).status).toBe(200);
    expect(
      (server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(hoJob1402.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms,
    ).toBe(FROZEN_NO_DEADLINE_SENTINEL);
    const clear1402 = await rpcPost(server.url, ownerToken, 'task.resume', {
      runId: run1402,
      resumeMode: 'clear_user_pause',
    });
    expect(clear1402.status, JSON.stringify(clear1402.body)).toBe(200);
    expect(
      pApi.db.prepare('select status, pause_reason from workflow_instances where id = ?').get(run1402),
    ).toEqual({ status: 'paused', pause_reason: 'awaiting_external' });
    // `handoff_claim` unfrozen (NULL), `engSib1402` STILL frozen (> 0)!
    expect(
      (server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(hoJob1402.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms,
    ).toBeNull();
    expect(
      Number((server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(engSib1402.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms),
    ).toBeGreaterThan(0);

    // R14-02 Path B: `orchestrator.askHuman` freezes `handoff_claim` -> `task.answerQuestion` returns to
    // `awaiting_external` and unfreezes ONLY `handoff_claim` while keeping `engSib1402` frozen!
    const wfVForQ1 = (
      pApi.db.prepare('select decision_version from workflow_instances where id = ?').get(run1402) as { decision_version: number }
    ).decision_version;
    const ask1402B = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.askHuman',
      {
        runId: run1402,
        questionText: 'Confirm external handoff?',
        idempotencyKey: 'cmd_r1402_ask_b',
        expectedDecisionVersion: wfVForQ1,
      },
      projId,
    );
    expect(ask1402B.status, JSON.stringify(ask1402B.body)).toBe(200);
    const ask1402BRes = ask1402B.body.result as { question?: { id: string }; questionId?: string };
    const q1402BId = ask1402BRes.questionId ?? ask1402BRes.question!.id;
    expect(
      (server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(hoJob1402.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms,
    ).toBe(FROZEN_NO_DEADLINE_SENTINEL);
    const ans1402B = await rpcPost(server.url, ownerToken, 'task.answerQuestion', {
      runId: run1402,
      questionId: q1402BId,
      answerText: 'Yes, proceed',
    });
    expect(ans1402B.status, JSON.stringify(ans1402B.body)).toBe(200);
    expect(
      (server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(hoJob1402.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms,
    ).toBeNull();
    expect(
      Number((server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(engSib1402.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms),
    ).toBeGreaterThan(0);

    // R14-02 Path C: `orchestrator.askHuman` -> natural expiration via `sweepOrchestratorQuestionsAndOutboxStep`
    // returns to `awaiting_external` and unfreezes ONLY `handoff_claim` while keeping `engSib1402` frozen!
    const wfVForQ2 = (
      pApi.db.prepare('select decision_version from workflow_instances where id = ?').get(run1402) as { decision_version: number }
    ).decision_version;
    const ask1402C = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.askHuman',
      {
        runId: run1402,
        questionText: 'Expiring question?',
        idempotencyKey: 'cmd_r1402_ask_c',
        expectedDecisionVersion: wfVForQ2,
      },
      projId,
    );
    expect(ask1402C.status, JSON.stringify(ask1402C.body)).toBe(200);
    const ask1402CRes = ask1402C.body.result as { question?: { id: string }; questionId?: string };
    const q1402CId = ask1402CRes.questionId ?? ask1402CRes.question!.id;
    expect(
      (server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(hoJob1402.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms,
    ).toBe(FROZEN_NO_DEADLINE_SENTINEL);
    pApi.db
      .prepare('update run_questions set expires_at = ? where id = ?')
      .run(new Date(Date.now() - 100).toISOString(), q1402CId);
    await server.hub.sweepOrchestratorQuestionsAndOutboxStep();
    expect(
      (server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(hoJob1402.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms,
    ).toBeNull();
    expect(
      Number((server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(engSib1402.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms),
    ).toBeGreaterThan(0);

    // Real `/poll` now claims `hoJob1402` cleanly while `engSib1402` stays frozen & protected!
    const poll1402Ho = await pollWorker();
    expect(poll1402Ho.claimed?.jobId).toBe(hoJob1402.id);
    // Cancel run1402 jobs so Section 4 starts clean on `/poll`
    cancelWorkerJob(server.hub.hubDb, { jobId: hoJob1402.id, actor: createOwnerLocalPrincipal() });
    cancelWorkerJob(server.hub.hubDb, { jobId: engSib1402.id, actor: createOwnerLocalPrincipal() });

    // -------------------------------------------------------------------------
    // 3. R14-04: Real `handoff.submit -> confirm_checkpoint -> sweep -> approveCheckpoint -> poll`:
    //    External handoff completes on a `confirm_after = 1` node with `freeze_epoch = 0` ->
    //    establishes freeze_epoch = 1 + durable outbox + freezes queued engine sibling ->
    //    sweep past deadline keeps sibling queued -> `task.approveCheckpoint` unfreezes &
    //    real `/poll` claims sibling cleanly!
    // -------------------------------------------------------------------------
    const run1404 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r1404_handoff_confirm',
      status: 'running',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, pause_reason, confirm_after, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, created_at, updated_at)
         values ('n_1404_ext', ?, ?, 'ConfirmExt', 'coder', 'paused', 'awaiting_external', 1, 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?),
                ('n_1404_sib', ?, ?, 'ConfirmSib', 'coder', 'pending', null, 0, 'none', '[]', '[]', 2, 1, 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1404, `phase_${run1404}_main`, nowIso, nowIso, run1404, `phase_${run1404}_main`, nowIso, nowIso);
    const hoOffer1404 = await hoMgr.createOffer({
      runId: run1404,
      nodeId: 'n_1404_ext',
      nodeName: 'ConfirmExt',
      attemptId: 'att_1404_ext',
      targetAgent: 'external-agent',
      requiredCapabilities: [],
      prompt: 'External handoff with confirm_after',
      contextManifest: { version: 'v1', runId: run1404, nodeId: 'n_1404_ext', entries: [] },
      commitInTx: ({ requestId, nowIso: offeredAt }) => {
        pApi.db
          .prepare(
            `update nodes set active_owner_kind = 'external_handoff', active_owner_id = ?, updated_at = ?
             where id = 'n_1404_ext' and run_id = ?`,
          )
          .run(requestId, offeredAt, run1404);
        pApi.db
          .prepare(
            `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, started_at)
             values ('att_1404_ext', ?, 'n_1404_ext', 'external', 'coder', 1, 'awaiting_external', 'external-agent', ?)`,
          )
          .run(run1404, offeredAt);
        // Explicitly start with freeze_epoch = 0, queue_freeze_since_at = NULL (the exact R14-04 scenario!)
        pApi.db
          .prepare(
            `update workflow_instances
             set status = 'paused', pause_reason = 'awaiting_external', current_node_id = 'n_1404_ext',
                 freeze_epoch = 0, queue_freeze_since_at = null, updated_at = ?
             where id = ?`,
          )
          .run(offeredAt, run1404);
        return true;
      },
    });
    const { job: sib1404 } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1404,
      nodeId: 'n_1404_sib',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      queueTtlMs: 30_000,
      placement: { mode: 'pin', workerId: wLocal.worker.id, queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      approvedWorkerId: wLocal.worker.id,
      payload: { prompt: 'r1404 sibling survive confirm_checkpoint', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: sib1404.id, attempt: 1 });
    pApi.db
      .prepare(
        `update nodes set active_owner_kind = 'remote_engine', active_owner_id = ?,
                          active_worker_job_id = ?, active_worker_attempt = 1
         where id = 'n_1404_sib' and run_id = ?`,
      )
      .run(sib1404.id, sib1404.id, run1404);

    // Real `handoff.submit` RPC -> enters `confirm_checkpoint` -> freezes `sib1404` with durable outbox!
    const sub1404 = await rpcPost(server.url, ownerToken, 'handoff.submit', {
      runId: run1404,
      requestId: hoOffer1404.task.requestId,
      handoffToken: hoOffer1404.handoffToken,
      summary: 'External work done, ready for checkpoint review',
      executorIdentity: 'external-agent',
    });
    expect(sub1404.status, JSON.stringify(sub1404.body)).toBe(200);
    const wf1404 = pApi.db
      .prepare('select status, pause_reason, freeze_epoch, queue_freeze_since_at, decision_version from workflow_instances where id = ?')
      .get(run1404) as {
      status: string;
      pause_reason: string | null;
      freeze_epoch: number;
      queue_freeze_since_at: string | null;
      decision_version: number;
    };
    expect(wf1404.status).toBe('paused');
    expect(wf1404.pause_reason).toBe('confirm_checkpoint');
    expect(wf1404.freeze_epoch).toBe(1);
    expect(wf1404.queue_freeze_since_at).not.toBeNull();
    const outbox1404 = pApi.db
      .prepare(`select completed_at from orchestrator_post_commit_outbox where run_id = ? and action_kind = 'freeze_queued_jobs'`)
      .all(run1404) as Array<{ completed_at: string | null }>;
    expect(outbox1404.length).toBeGreaterThanOrEqual(1);
    expect(outbox1404.every((r) => r.completed_at !== null)).toBe(true);
    expect(
      Number((server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(sib1404.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms),
    ).toBeGreaterThan(0);

    // Push `sib1404` deadline into the past & run real `worker.sweepLeases` -> MUST stay queued with 0 attention audits!
    server.hub.hubDb
      .prepare('update hub_worker_jobs set queue_deadline_at = ? where id = ?')
      .run(new Date(Date.now() - 5_000).toISOString(), sib1404.id);
    expect((await rpcPost(server.url, ownerToken, 'worker.sweepLeases', undefined)).status).toBe(200);
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(sib1404.id) as { status: string }).status,
    ).toBe('queued');
    expect(
      listHubAuditEvents(server.hub.hubDb, { projectId: projId, limit: 200 }).filter(
        (e) => e.type === 'hub.worker.job_attention' && e.payload.jobId === sib1404.id,
      ).length,
    ).toBe(0);

    // Real `task.approveCheckpoint` -> transitions Run to `running`, unfreezes `sib1404` -> real `/poll` claims it!
    const appr1404 = await rpcPost(server.url, ownerToken, 'task.approveCheckpoint', {
      runId: run1404,
      expectedDecisionVersion: wf1404.decision_version,
    });
    expect(appr1404.status, JSON.stringify(appr1404.body)).toBe(200);
    expect(
      server.hub.hubDb
        .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(sib1404.id),
    ).toEqual({ status: 'queued', queue_ttl_remaining_ms: null });
    const poll1404Ok = await pollWorker();
    expect(poll1404Ok.claimed?.jobId).toBe(sib1404.id);
  }, 45_000);

  it('closes R15-01..R15-10: unanchored /poll freeze alignment, attention reprobe partial unfreeze, /poll->sibling awaiting_external->/start requeue, user_pause+confirm_checkpoint focusNodeId, Run-level attention reassign guard, and paused replanBlueprint block', async () => {
    const repoDir = makeTmp('tekon-r15-repo-');
    const fakeHome = makeTmp('tekon-r15-home-');
    initGitRepo(repoDir);

    const server = await createWebServer({
      projectRoot: repoDir,
      port: 0,
      host: '127.0.0.1',
      userHome: fakeHome,
    });
    servers.push(server);
    await server.listen();

    const rpcPost = async (
      url: string,
      token: string,
      path: string,
      input: unknown,
      projectId?: string,
    ) => {
      const resp = await fetch(`${url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ path, input, ...(projectId ? { projectId } : {}) }),
      });
      const body = (await resp.json()) as { result?: unknown; error?: { code?: string; message?: string } };
      return { status: resp.status, body };
    };

    const ownerToken = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'R15 Owner',
    }).plaintextToken;
    const projId = server.hub.defaultProjectId;
    const pApi = await server.hub.getProjectApi(projId);
    const wsId = getProjectWorkspaceDbId(pApi.db);
    const orchIssueRes = await rpcPost(server.url, ownerToken, 'orchestratorAdmin.issueToken', {
      label: 'R15 Orch',
      projectIds: [projId],
      ttlDays: 7,
    });
    expect(orchIssueRes.status, JSON.stringify(orchIssueRes.body)).toBe(200);
    const orchToken =
      (orchIssueRes.body.result as { token?: string; plaintextToken?: string }).token ??
      (orchIssueRes.body.result as { plaintextToken: string }).plaintextToken;

    const enrW = createWorkerEnrollment(server.hub.hubDb, {
      label: 'r15-wkr',
      trustZone: 'local-trusted',
      projectIds: [projId],
      issuer: createOwnerLocalPrincipal(),
    });
    const wLocal = redeemWorkerEnrollment(server.hub.hubDb, {
      code: enrW.enrollmentCode,
      name: 'r15-wkr',
      os: 'linux',
      arch: 'x64',
      hostname: 'r15-wkr',
      userHome: fakeHome,
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: ['git'],
        capabilities: ['git'],
        hasGui: false,
        computerUse: false,
        labels: [],
        executorAuth: { mock: 'authenticated' },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: {
        readOnly: false,
        maxConcurrency: 4,
        allowedExecutors: ['mock'],
        sandboxMode: 'host-process',
        allowedProjectCount: 1,
        allowsAllProjects: false,
      },
    });
    const pollWorker = async () => {
      const r = await fetch(`${server.url}/api/worker/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wLocal.token}` },
        body: JSON.stringify({}),
      });
      return {
        status: r.status,
        body: (await r.json()) as { claimed: { jobId: string; envelope: { leaseId: string } } | null },
      };
    };
    const startWorker = async (jobId: string, leaseId: string) => {
      const r = await fetch(`${server.url}/api/worker/job/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wLocal.token}` },
        body: JSON.stringify({ jobId, workerId: wLocal.worker.id, leaseId }),
      });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    const hoMgr = createExternalHandoffManager({
      db: pApi.db,
      writeQueue: pApi.writeQueue ?? createWriteQueue(),
      repoPath: repoDir,
    });
    const nowTs = new Date().toISOString();

    // =========================================================================
    // 1. R15-01: Run paused (`worker_attention`) with `freeze_epoch = 0, queue_freeze_since_at = NULL`
    //    -> `/poll` MUST establish authoritative Project `freeze_epoch = 1` matching Hub `frozen_in_epoch = 1`,
    //    so `task.resume (attention)` cleanly unfreezes and `/poll` claims it!
    // =========================================================================
    const run1501 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r15_01_unanchored',
      status: 'paused',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare(
        `update workflow_instances
         set pause_reason = 'worker_attention',
             run_attention_message = 'GIT_PROBE_FAILED: simulated',
             freeze_epoch = 0, queue_freeze_since_at = null, decision_version = 1
         where id = ?`,
      )
      .run(run1501);
    const { job: job1501 } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1501,
      nodeId: 'n_1501',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      queueTtlMs: 30_000,
      placement: { mode: 'pin', workerId: wLocal.worker.id, queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      approvedWorkerId: wLocal.worker.id,
      payload: { prompt: 'r15-01 engine job', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job1501.id, attempt: 1 });
    pApi.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, name, role, status, workspace, attempt_generation,
           active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt,
           node_order, gates, dependencies, resolved_driver, resolved_model, created_at, updated_at
         ) values ('n_1501', ?, ?, 'N1501', 'coder', 'running', 'none', 1,
                   'remote_engine', ?, ?, 1,
                   1, '[]', '[]', 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1501, `phase_${run1501}_main`, job1501.id, job1501.id, nowTs, nowTs);

    const poll1501Paused = await pollWorker();
    expect(poll1501Paused.status).toBe(200);
    expect(poll1501Paused.body.claimed).toBeNull();
    // Project `freeze_epoch` MUST be anchored to 1 matching Hub `frozen_in_epoch = 1`, AND durable freeze outbox MUST be committed!
    const wf1501AfterPoll = pApi.db
      .prepare('select freeze_epoch, queue_freeze_since_at, decision_version from workflow_instances where id = ?')
      .get(run1501) as { freeze_epoch: number; queue_freeze_since_at: string | null; decision_version: number };
    expect(wf1501AfterPoll.freeze_epoch).toBe(1);
    expect(wf1501AfterPoll.queue_freeze_since_at).not.toBeNull();
    const outbox1501 = pApi.db
      .prepare(
        `select dedup_key, payload_json, completed_at from orchestrator_post_commit_outbox
         where run_id = ? and action_kind = 'freeze_queued_jobs'`,
      )
      .get(run1501) as { dedup_key: string; payload_json: string; completed_at: string | null } | undefined;
    expect(outbox1501).toBeDefined();
    expect(outbox1501!.dedup_key).toContain(`freeze:${run1501}:poll_requeue:${job1501.id}:a1:`);
    expect(outbox1501!.completed_at).not.toBeNull();
    expect(JSON.parse(outbox1501!.payload_json)).toMatchObject({
      freezeEpoch: 1,
      requeueTarget: { jobId: job1501.id, attempt: 1, workerId: wLocal.worker.id },
    });
    // R17-01 crash-gap recovery proof: simulate process crash AFTER Project committed `outbox1501`
    // and BEFORE Hub requeue ran (reset job back to `leased` with matching leaseId & mark outbox pending),
    // then run real `sweepOrchestratorQuestionsAndOutboxStep()` -> MUST recover job into frozen `queued`!
    const crashLeaseId = (JSON.parse(outbox1501!.payload_json) as { requeueTarget: { leaseId: string } }).requeueTarget.leaseId;
    server.hub.hubDb
      .prepare(
        `update hub_worker_jobs
         set status = 'leased', assigned_worker_id = ?, lease_id = ?,
             lease_expires_at = ?, queue_ttl_remaining_ms = null
         where id = ?`,
      )
      .run(wLocal.worker.id, crashLeaseId, new Date(Date.now() + 60_000).toISOString(), job1501.id);
    server.hub.hubDb
      .prepare('update hub_workers set active_jobs = 1 where id = ?')
      .run(wLocal.worker.id);
    pApi.db
      .prepare('update orchestrator_post_commit_outbox set completed_at = null where dedup_key = ?')
      .run(outbox1501!.dedup_key);
    await server.hub.sweepOrchestratorQuestionsAndOutboxStep();
    expect(
      server.hub.hubDb
        .prepare('select status, lease_id from hub_worker_jobs where id = ?')
        .get(job1501.id),
    ).toEqual({ status: 'queued', lease_id: null });
    expect(
      Number(
        (server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(job1501.id) as { queue_ttl_remaining_ms: number }).queue_ttl_remaining_ms,
      ),
    ).toBeGreaterThan(0);
    expect(
      server.hub.hubDb.prepare('select active_jobs from hub_workers where id = ?').get(wLocal.worker.id),
    ).toEqual({ active_jobs: 0 });
    expect(
      server.hub.hubDb
        .prepare('select frozen_in_epoch from hub_worker_job_attempts where job_id = ? and attempt = 1')
        .get(job1501.id),
    ).toEqual({ frozen_in_epoch: 1 });

    // Real `task.resume (attention)` clears run_attention_message & unfreezes epoch 1 -> real `/poll` claims `job1501`!
    const res1501 = await rpcPost(server.url, ownerToken, 'task.resume', {
      runId: run1501,
      resumeMode: 'attention',
      expectedDecisionVersion: wf1501AfterPoll.decision_version,
    });
    expect(res1501.status, JSON.stringify(res1501.body)).toBe(200);
    expect(
      server.hub.hubDb
        .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(job1501.id),
    ).toEqual({ status: 'queued', queue_ttl_remaining_ms: null });
    const poll1501Ok = await pollWorker();
    expect(poll1501Ok.body.claimed?.jobId).toBe(job1501.id);
    cancelWorkerJob(server.hub.hubDb, { jobId: job1501.id, actor: createOwnerLocalPrincipal() });
    server.hub.hubDb.prepare(`update hub_workers set active_jobs = 0 where id = ?`).run(wLocal.worker.id);

    // =========================================================================
    // 2. R15-02: `attention` reprobe recovery when Run transitions from `worker_attention` to
    //    `paused / awaiting_external` MUST partially unfreeze `handoff_claim` while keeping `node_exec` frozen!
    // =========================================================================
    const run1502 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r15_02_reprobe_partial',
      status: 'paused',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare(
        `update workflow_instances
         set pause_reason = 'worker_attention',
             run_attention_message = 'GIT_PROBE_FAILED: transient',
             freeze_epoch = 1, queue_freeze_since_at = ?, decision_version = 1
         where id = ?`,
      )
      .run(nowTs, run1502);
    pApi.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, name, role, status, pause_reason, workspace, attempt_generation,
           node_order, gates, dependencies, resolved_driver, resolved_model, created_at, updated_at
         ) values ('n_ext_1502', ?, ?, 'Ext1502', 'coder', 'paused', 'awaiting_external', 'none', 1,
                   1, '[]', '[]', 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1502, `phase_${run1502}_main`, nowTs, nowTs);
    const hoOffer1502 = await hoMgr.createOffer({
      runId: run1502,
      nodeId: 'n_ext_1502',
      nodeName: 'Ext1502',
      attemptId: 'att_ext_1502',
      targetAgent: 'external-agent',
      requiredCapabilities: [],
      prompt: 'do ext 1502',
      contextManifest: { runId: run1502, nodeId: 'n_ext_1502' },
    });
    pApi.db
      .prepare(
        `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, started_at)
         values ('att_ext_1502', ?, 'n_ext_1502', 'external', 'coder', 1, 'awaiting_external', 'external-agent', ?)`,
      )
      .run(run1502, nowTs);
    pApi.db
      .prepare(
        `update nodes set active_owner_kind = 'external_handoff', active_owner_id = ?
         where id = 'n_ext_1502' and run_id = ?`,
      )
      .run(hoOffer1502.task.requestId, run1502);
    const hoJob1502 = enqueueWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1502,
      nodeId: 'n_ext_1502',
      requestId: hoOffer1502.task.requestId,
      internalHandoffToken: hoOffer1502.handoffToken,
      jobKind: 'handoff_claim',
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      requiresWrite: false,
      writebackAttemptGeneration: 1,
      crossBoundaryApproved: true,
      approvedWorkerId: wLocal.worker.id,
      initialFreeze: { freezeEpoch: 1 },
      payload: { prompt: 'handoff 1502', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    const { job: sib1502 } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1502,
      nodeId: 'n_sib_1502',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      queueTtlMs: 30_000,
      placement: { mode: 'pin', workerId: wLocal.worker.id, queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      approvedWorkerId: wLocal.worker.id,
      payload: { prompt: 'sib 1502', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: sib1502.id, attempt: 1 });
    freezeQueuedWorkerJobsForRun(server.hub.hubDb, {
      projectId: projId,
      runId: run1502,
      freezeEpoch: 1,
      workspaceDbId: wsId,
      frozenAtIso: nowTs,
    });

    const reprobe1502 = await rpcPost(server.url, ownerToken, 'task.resume', {
      runId: run1502,
      resumeMode: 'attention',
      expectedDecisionVersion: 1,
    });
    expect(reprobe1502.status, JSON.stringify(reprobe1502.body)).toBe(200);
    // Run stays `paused / awaiting_external`, `hoJob1502` is unfrozen & claimable, `sib1502` stays frozen!
    expect(
      pApi.db.prepare('select status, pause_reason from workflow_instances where id = ?').get(run1502),
    ).toEqual({ status: 'paused', pause_reason: 'awaiting_external' });
    expect(
      server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(hoJob1502.id),
    ).toEqual({ queue_ttl_remaining_ms: null });
    expect(
      Number(
        (server.hub.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(sib1502.id) as { queue_ttl_remaining_ms: number }).queue_ttl_remaining_ms,
      ),
    ).toBeGreaterThan(0);
    const poll1502 = await pollWorker();
    expect(poll1502.body.claimed?.jobId).toBe(hoJob1502.id);
    cancelWorkerJob(server.hub.hubDb, { jobId: hoJob1502.id, actor: createOwnerLocalPrincipal() });
    cancelWorkerJob(server.hub.hubDb, { jobId: sib1502.id, actor: createOwnerLocalPrincipal() });
    server.hub.hubDb.prepare(`update hub_workers set active_jobs = 0 where id = ?`).run(wLocal.worker.id);

    // =========================================================================
    // 3. R15-03: Real `/poll` (leased) -> sibling enters `awaiting_external` -> real `/start`
    //    MUST return 409 `RUN_PAUSED_REQUEUED` & requeue+freeze (NEVER `needs_worker_attention / user_paused_before_start`!),
    //    then after real `handoff.submit` completes -> real `/poll` + `/start` succeeds!
    // =========================================================================
    const run1503 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r15_03_poll_start_ext',
      status: 'running',
      blueprintStatus: 'locked',
    });
    const { job: eng1503 } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run1503,
      nodeId: 'n_eng_1503',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      queueTtlMs: 30_000,
      placement: { mode: 'pin', workerId: wLocal.worker.id, queueTtlMs: 30_000 },
      requiresWrite: false,
      crossBoundaryApproved: true,
      approvedWorkerId: wLocal.worker.id,
      payload: { prompt: 'eng 1503', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: eng1503.id, attempt: 1 });
    pApi.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, name, role, status, workspace, attempt_generation,
           active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt,
           node_order, gates, dependencies, resolved_driver, resolved_model, created_at, updated_at
         ) values ('n_eng_1503', ?, ?, 'Eng1503', 'coder', 'running', 'none', 1,
                   'remote_engine', ?, ?, 1,
                   1, '[]', '[]', 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1503, `phase_${run1503}_main`, eng1503.id, eng1503.id, nowTs, nowTs);

    // Step A: `/poll` succeeds while Run is `running`!
    const poll1503 = await pollWorker();
    expect(poll1503.status).toBe(200);
    expect(poll1503.body.claimed?.jobId).toBe(eng1503.id);
    const lease1503 = poll1503.body.claimed!.envelope.leaseId;

    // Step B: Sibling enters `awaiting_external` BEFORE `/start` arrives!
    pApi.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, name, role, status, pause_reason, workspace, attempt_generation,
           node_order, gates, dependencies, resolved_driver, resolved_model, created_at, updated_at
         ) values ('n_ext_1503', ?, ?, 'Ext1503', 'coder', 'paused', 'awaiting_external', 'none', 1,
                   2, '[]', '[]', 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1503, `phase_${run1503}_main`, nowTs, nowTs);
    const hoOffer1503 = await hoMgr.createOffer({
      runId: run1503,
      nodeId: 'n_ext_1503',
      nodeName: 'Ext1503',
      attemptId: 'att_ext_1503',
      targetAgent: 'external-agent',
      requiredCapabilities: [],
      prompt: 'do ext 1503',
      contextManifest: { runId: run1503, nodeId: 'n_ext_1503' },
    });
    pApi.db
      .prepare(
        `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, started_at)
         values ('att_ext_1503', ?, 'n_ext_1503', 'external', 'coder', 1, 'awaiting_external', 'external-agent', ?)`,
      )
      .run(run1503, nowTs);
    pApi.db
      .prepare(
        `update nodes set active_owner_kind = 'external_handoff', active_owner_id = ?
         where id = 'n_ext_1503' and run_id = ?`,
      )
      .run(hoOffer1503.task.requestId, run1503);
    pApi.db
      .prepare(
        `update workflow_instances
         set status = 'paused', pause_reason = 'awaiting_external',
             freeze_epoch = 1, queue_freeze_since_at = ?, decision_version = decision_version + 1, updated_at = ?
         where id = ?`,
      )
      .run(nowTs, nowTs, run1503);

    // Step C: Worker calls real `/api/worker/job/start` -> MUST return 409 RUN_PAUSED_REQUEUED & requeue+freeze cleanly!
    const start1503Denied = await startWorker(eng1503.id, lease1503);
    expect(start1503Denied.status).toBe(409);
    expect((start1503Denied.body.error as { code?: string })?.code).toBe('RUN_PAUSED_REQUEUED');
    const eng1503Requeued = server.hub.hubDb
      .prepare('select status, attempt, attention_reason, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
      .get(eng1503.id) as { status: string; attempt: number; attention_reason: string | null; queue_ttl_remaining_ms: number | null };
    expect(eng1503Requeued.status).toBe('queued');
    expect(eng1503Requeued.attempt).toBe(1);
    expect(eng1503Requeued.attention_reason).toBeNull();
    expect(Number(eng1503Requeued.queue_ttl_remaining_ms)).toBeGreaterThan(0);
    expect(
      server.hub.hubDb.prepare('select active_jobs from hub_workers where id = ?').get(wLocal.worker.id),
    ).toEqual({ active_jobs: 0 });
    expect(
      server.hub.hubDb
        .prepare('select reservation_state, executed, frozen_in_epoch from hub_worker_job_attempts where job_id = ? and attempt = 1')
        .get(eng1503.id),
    ).toEqual({ reservation_state: 2, executed: 0, frozen_in_epoch: 1 });

    // Step D: Real `handoff.submit` completes sibling -> Run resumes `running`, `eng1503` unfreezes -> `/poll` + `/start` succeeds!
    const sub1503 = await rpcPost(server.url, ownerToken, 'handoff.submit', {
      runId: run1503,
      requestId: hoOffer1503.task.requestId,
      handoffToken: hoOffer1503.handoffToken,
      summary: 'ext 1503 done',
      executorIdentity: 'external-agent',
    });
    expect(sub1503.status, JSON.stringify(sub1503.body)).toBe(200);
    const poll1503Ok = await pollWorker();
    expect(poll1503Ok.body.claimed?.jobId).toBe(eng1503.id);
    const start1503Ok = await startWorker(eng1503.id, poll1503Ok.body.claimed!.envelope.leaseId);
    expect(start1503Ok.status, JSON.stringify(start1503Ok.body)).toBe(200);
    cancelWorkerJob(server.hub.hubDb, { jobId: eng1503.id, actor: createOwnerLocalPrincipal() });
    server.hub.hubDb.prepare(`update hub_workers set active_jobs = 0 where id = ?`).run(wLocal.worker.id);

    // =========================================================================
    // 4. R15-05: `user_pause` + non-current node B completes handoff into `confirm_checkpoint` ->
    //    `task.resume (clear_user_pause)` MUST update `current_node_id = B` so `task.approveCheckpoint` succeeds!
    // =========================================================================
    const run1505 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r15_05_focus_node',
      status: 'paused',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare(
        `update workflow_instances
         set pause_reason = 'awaiting_external',
             current_node_id = 'n_1505_A', freeze_epoch = 1, queue_freeze_since_at = ?, decision_version = 1
         where id = ?`,
      )
      .run(nowTs, run1505);
    pApi.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, name, role, status, pause_reason, workspace, confirm_after, attempt_generation,
           node_order, gates, dependencies, resolved_driver, resolved_model, created_at, updated_at
         ) values
           ('n_1505_A', ?, ?, 'NodeA', 'coder', 'paused', 'awaiting_external', 'none', 0, 1, 1, '[]', '[]', 'mock', 'mock-default', ?, ?),
           ('n_1505_B', ?, ?, 'NodeB', 'coder', 'paused', 'awaiting_external', 'none', 1, 1, 2, '[]', '[]', 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1505, `phase_${run1505}_main`, nowTs, nowTs, run1505, `phase_${run1505}_main`, nowTs, nowTs);
    const ho1505A = await hoMgr.createOffer({
      runId: run1505,
      nodeId: 'n_1505_A',
      nodeName: 'NodeA',
      attemptId: 'att_1505_A',
      targetAgent: 'external-agent',
      requiredCapabilities: [],
      prompt: 'A',
      contextManifest: { runId: run1505, nodeId: 'n_1505_A' },
    });
    const ho1505B = await hoMgr.createOffer({
      runId: run1505,
      nodeId: 'n_1505_B',
      nodeName: 'NodeB',
      attemptId: 'att_1505_B',
      targetAgent: 'external-agent',
      requiredCapabilities: [],
      prompt: 'B',
      contextManifest: { runId: run1505, nodeId: 'n_1505_B' },
    });
    pApi.db
      .prepare(
        `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, started_at)
         values ('att_1505_A', ?, 'n_1505_A', 'external', 'coder', 1, 'awaiting_external', 'external-agent', ?),
                ('att_1505_B', ?, 'n_1505_B', 'external', 'coder', 1, 'awaiting_external', 'external-agent', ?)`,
      )
      .run(run1505, nowTs, run1505, nowTs);
    pApi.db
      .prepare(`update nodes set active_owner_kind = 'external_handoff', active_owner_id = ? where id = 'n_1505_A' and run_id = ?`)
      .run(ho1505A.task.requestId, run1505);
    pApi.db
      .prepare(`update nodes set active_owner_kind = 'external_handoff', active_owner_id = ? where id = 'n_1505_B' and run_id = ?`)
      .run(ho1505B.task.requestId, run1505);

    // Orchestrator pauses Run (`user_pause_active = 1`)
    const pause1505 = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.pauseRun',
      {
        runId: run1505,
        expectedDecisionVersion: 1,
        idempotencyKey: `idem_r1505_pause_${Date.now()}`,
        reason: 'pause during parallel handoff',
      },
      projId,
    );
    expect(pause1505.status, JSON.stringify(pause1505.body)).toBe(200);
    // While paused, non-current node B completes handoff (`confirm_after = 1`) -> node B enters `confirm_checkpoint`
    const sub1505B = await rpcPost(server.url, ownerToken, 'handoff.submit', {
      runId: run1505,
      requestId: ho1505B.task.requestId,
      handoffToken: ho1505B.handoffToken,
      summary: 'B completed while paused',
      executorIdentity: 'external-agent',
    });
    expect(sub1505B.status, JSON.stringify(sub1505B.body)).toBe(200);
    const wf1505Mid = pApi.db
      .prepare('select pause_reason, current_node_id, decision_version from workflow_instances where id = ?')
      .get(run1505) as { pause_reason: string | null; current_node_id: string | null; decision_version: number };
    expect(wf1505Mid.pause_reason).toBe('user_pause');
    expect(wf1505Mid.current_node_id).toBe('n_1505_A');

    // Clear `user_pause` -> Run MUST surface `confirm_checkpoint` AND sync `current_node_id = 'n_1505_B'`!
    const clear1505 = await rpcPost(server.url, ownerToken, 'task.resume', {
      runId: run1505,
      resumeMode: 'clear_user_pause',
      expectedDecisionVersion: wf1505Mid.decision_version,
    });
    expect(clear1505.status, JSON.stringify(clear1505.body)).toBe(200);
    const wf1505Cleared = pApi.db
      .prepare('select status, pause_reason, current_node_id, decision_version from workflow_instances where id = ?')
      .get(run1505) as { status: string; pause_reason: string | null; current_node_id: string | null; decision_version: number };
    expect(wf1505Cleared.status).toBe('paused');
    expect(wf1505Cleared.pause_reason).toBe('confirm_checkpoint');
    expect(wf1505Cleared.current_node_id).toBe('n_1505_B');

    // Approving checkpoint with the latest decisionVersion MUST SUCCEED (NOT `CHECKPOINT_STALE`!)
    const appr1505 = await rpcPost(server.url, ownerToken, 'task.approveCheckpoint', {
      runId: run1505,
      expectedDecisionVersion: wf1505Cleared.decision_version,
    });
    expect(appr1505.status, JSON.stringify(appr1505.body)).toBe(200);
    expect(
      pApi.db.prepare('select status from nodes where id = ? and run_id = ?').get('n_1505_B', run1505),
    ).toEqual({ status: 'passed' });

    // =========================================================================
    // 5. R15-08: Run in `failed` carrying Run-level `run_attention_message` ->
    //    `orchestrator.reassignNode` MUST reject with `RUN_BLOCKED_BY_HUMAN_GATE` BEFORE billing or bumping generation!
    // =========================================================================
    const run1508 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r15_08_run_attn',
      status: 'failed',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare(
        `update workflow_instances
         set run_attention_message = 'GIT_PROBE_FAILED: sibling git probe failed',
             budget_json = '{"maxReassignments":3}', decision_version = 2
         where id = ?`,
      )
      .run(run1508);
    pApi.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, name, role, status, workspace, attempt_generation,
           last_diagnostic_code, last_diagnostic_source,
           node_order, gates, dependencies, resolved_driver, resolved_model, created_at, updated_at
         ) values ('n_1508', ?, ?, 'N1508', 'coder', 'failed', 'none', 1,
                   'rate-limited', 'local_provider',
                   1, '[]', '[]', 'mock', 'mock-default', ?, ?)`,
      )
      .run(run1508, `phase_${run1508}_main`, nowTs, nowTs);
    pApi.db
      .prepare(
        `insert into execution_attempts (
           id, run_id, node_id, kind, role_id, attempt_generation, status,
           driver, diagnostic_code, started_at, completed_at
         ) values ('att_1508_1', ?, 'n_1508', 'node', 'coder', 1, 'failed',
                   'mock', 'rate-limited', ?, ?)`,
      )
      .run(run1508, nowTs, nowTs);
    const reas1508 = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.reassignNode',
      {
        runId: run1508,
        nodeId: 'n_1508',
        expectedDecisionVersion: 2,
        expectedAttemptGeneration: 1,
        idempotencyKey: `idem_r1508_${Date.now()}`,
        placement: { mode: 'prefer', workerId: wLocal.worker.id },
        reason: 'try reassign while run_attention_message active',
      },
      projId,
    );
    expect(reas1508.status).toBe(409);
    expect(JSON.stringify(reas1508.body)).toContain('RUN_BLOCKED_BY_HUMAN_GATE');
    expect(
      pApi.db.prepare('select attempt_generation, status from nodes where id = ? and run_id = ?').get('n_1508', run1508),
    ).toEqual({ attempt_generation: 1, status: 'failed' });
    expect(
      pApi.db.prepare(`select count(*) as cnt from run_budget_events where run_id = ? and source = 'orchestrator_reassign'`).get(run1508),
    ).toEqual({ cnt: 0 });

    // =========================================================================
    // 6. R15-10: Dynamic Run paused via `orchestrator.pauseRun` (`user_pause_active = 1`) ->
    //    `task.replanBlueprint` MUST be rejected with `RUN_PAUSED` without reopening `running / planning` or billing!
    // =========================================================================
    const run1510 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r15_10_paused_replan',
      status: 'paused',
      blueprintStatus: 'review',
    });
    pApi.db
      .prepare(`update workflow_instances set pause_reason = 'blueprint_review', decision_version = 1 where id = ?`)
      .run(run1510);
    const pause1510 = await rpcPost(
      server.url,
      orchToken,
      'orchestrator.pauseRun',
      {
        runId: run1510,
        expectedDecisionVersion: 1,
        idempotencyKey: `idem_r1510_pause_${Date.now()}`,
        reason: 'pause before replan',
      },
      projId,
    );
    expect(pause1510.status, JSON.stringify(pause1510.body)).toBe(200);
    const replan1510 = await rpcPost(server.url, ownerToken, 'task.replanBlueprint', {
      runId: run1510,
      instruction: 'should be blocked while paused',
    });
    expect(replan1510.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(replan1510.body)).toContain('RUN_PAUSED');
    expect(
      pApi.db
        .prepare('select status, pause_reason, blueprint_status, user_pause_active from workflow_instances where id = ?')
        .get(run1510),
    ).toEqual({
      status: 'paused',
      pause_reason: 'user_pause',
      blueprint_status: 'review',
      user_pause_active: 1,
    });
    expect(
      pApi.db.prepare(`select count(*) as cnt from run_budget_events where run_id = ? and source = 'planning'`).get(run1510),
    ).toEqual({ cnt: 0 });

    // =========================================================================
    // 7. R18-03: Remote sibling `/start` MUST be blocked with recoverable `RUN_PAUSED_REQUEUED`
    //    when a local sibling has already persisted `paused / confirm_checkpoint` (even while Run is still `running`)!
    // =========================================================================
    const run1803 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r18_03_start_cp',
      status: 'running',
      blueprintStatus: 'locked',
    });
    const ts1803 = new Date().toISOString();
    const wsId1803 = getProjectWorkspaceDbId(pApi.db);
    pApi.db
      .prepare(
        `insert into nodes (id, run_id, phase_id, name, role, status, pause_reason, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
         values
           ('n_1803_local_cp', ?, ?, 'LocalCp', 'coder', 'running', null, 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', 'local', '[]', ?, ?),
           ('n_1803_remote', ?, ?, 'RemoteSib', 'coder', 'pending', null, 'none', '[]', '[]', 2, 1, 'mock', 'mock-default', 'remote', '[]', ?, ?)`,
      )
      .run(run1803, `phase_${run1803}_main`, ts1803, ts1803, run1803, `phase_${run1803}_main`, ts1803, ts1803);
    const { job: job1803 } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId1803,
      runId: run1803,
      nodeId: 'n_1803_remote',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      targetWorkerId: wLocal.worker.id,
      placement: { mode: 'pin', workerId: wLocal.worker.id },
      requiresWrite: false,
      crossBoundaryApproved: true,
      approvedWorkerId: wLocal.worker.id,
      payload: { prompt: 'r18-03 remote sibling', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job1803.id, attempt: 1 });
    pApi.db
      .prepare(
        `update nodes
         set active_owner_kind = 'remote_engine', active_owner_id = ?,
             active_worker_job_id = ?, active_worker_attempt = 1, updated_at = ?
         where id = 'n_1803_remote' and run_id = ?`,
      )
      .run(job1803.id, job1803.id, ts1803, run1803);
    // Worker polls & claims BEFORE local sibling writes `paused / confirm_checkpoint`!
    const poll1803 = await pollWorker();
    expect(poll1803.status).toBe(200);
    expect(poll1803.body.claimed?.jobId).toBe(job1803.id);
    const lease1803 = poll1803.body.claimed!.envelope.leaseId;
    // Now local sibling finishes & persists node-level `paused / confirm_checkpoint` while Run is still `running`!
    pApi.db
      .prepare(
        `update nodes set status = 'paused', pause_reason = 'confirm_checkpoint', updated_at = ?
         where id = 'n_1803_local_cp' and run_id = ?`,
      )
      .run(new Date().toISOString(), run1803);
    // Remote sibling attempts `/start` -> MUST be blocked with recoverable 409 `RUN_PAUSED_REQUEUED`!
    const start1803Res = await startWorker(job1803.id, lease1803);
    expect(start1803Res.status).toBe(409);
    expect(JSON.stringify(start1803Res.body)).toContain('RUN_PAUSED_REQUEUED');
    const job1803After = server.hub.hubDb
      .prepare('select status, lease_id, budget_reservation_attempted, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
      .get(job1803.id) as { status: string; lease_id: string | null; budget_reservation_attempted: number; queue_ttl_remaining_ms: number | null };
    expect(job1803After.status).toBe('queued');
    expect(job1803After.lease_id).toBeNull();
    expect(job1803After.budget_reservation_attempted).toBe(2);
    expect(job1803After.queue_ttl_remaining_ms).toBeGreaterThan(0);
    expect(
      (pApi.db.prepare('select status from nodes where id = ? and run_id = ?').get('n_1803_remote', run1803) as { status: string }).status,
    ).toBe('pending');
  }, 45_000);

  it('closes R20-03 HTTP path: repeated /api/worker/job/start after answerQuestion before delayed requeueTarget outbox flushes recovers job cleanly to queued with reservation_state=2 reused and single budget settlement', async () => {
    const repoDir = makeTmp('tekon-r20-03-repo-');
    const fakeHome = makeTmp('tekon-r20-03-home-');
    initGitRepo(repoDir);

    const server = await createWebServer({
      projectRoot: repoDir,
      port: 0,
      host: '127.0.0.1',
      userHome: fakeHome,
    });
    servers.push(server);
    await server.listen();

    const projId = server.hub.defaultProjectId;
    const pApi = await server.hub.getProjectApi(projId);
    const wsId = getProjectWorkspaceDbId(pApi.db);
    const now = new Date().toISOString();

    const enr = createWorkerEnrollment(server.hub.hubDb, {
      label: 'r20-03-worker',
      projectIds: [projId],
      trustZone: 'local-trusted',
      issuer: createOwnerLocalPrincipal(),
    });
    const red = redeemWorkerEnrollment(server.hub.hubDb, {
      code: enr.enrollmentCode,
      name: 'r20-03-worker',
      os: 'linux',
      arch: 'x64',
      hostname: 'r20-03-host',
      userHome: fakeHome,
      capabilities: {
        executors: ['mock'],
        models: {},
        tools: ['git'],
        capabilities: ['git'],
        hasGui: false,
        computerUse: false,
        labels: [],
        executorAuth: { mock: 'authenticated' },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: {
        allowedExecutors: ['mock'],
        maxConcurrency: 2,
        readOnly: false,
        sandboxMode: 'host-process',
        allowedProjectCount: 1,
        allowsAllProjects: false,
      },
    });
    server.hub.hubDb
      .prepare('update hub_workers set lease_expires_at = ? where id = ?')
      .run(new Date(Date.now() + 300_000).toISOString(), red.worker.id);

    const runId = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r20_03_http',
      status: 'running',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare(
        `update workflow_instances
         set budget_json = ?, decision_version = 1, freeze_epoch = 1, queue_freeze_since_at = null
         where id = ?`,
      )
      .run(JSON.stringify({ maxAttempts: 5 }), runId);

    const { job } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId,
      nodeId: 'n_r20_03',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      targetWorkerId: red.worker.id,
      placement: { mode: 'pin', workerId: red.worker.id },
      requiresWrite: false,
      crossBoundaryApproved: true,
      approvedWorkerId: red.worker.id,
      payload: { prompt: 'do work', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: job.id, attempt: 1 });
    pApi.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order,
           resolved_driver, resolved_model, execution_target, attempt_generation,
           active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt,
           created_at, updated_at
         ) values (
           'n_r20_03', ?, ?, 'RemoteNode', 'coder', 'pending', 'none', '[]', '[]', 1,
           'mock', 'mock-default', 'remote', 1,
           'remote_engine', ?, ?, 1, ?, ?
         )`,
      )
      .run(runId, `phase_${runId}_main`, job.id, job.id, now, now);

    // Worker polls and receives unstarted lease with confirmed Project budget reservation (`reservation_state = 2`)
    const poll1 = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${red.token}`,
      },
      body: JSON.stringify({}),
    });
    expect(poll1.status).toBe(200);
    const poll1Body = (await poll1.json()) as {
      claimed: { jobId: string; envelope: { leaseId: string } } | null;
    };
    expect(poll1Body.claimed?.jobId).toBe(job.id);
    const lease1 = poll1Body.claimed!.envelope.leaseId;
    const resBefore = pApi.db
      .prepare('select id from run_budget_reservations where run_id = ?')
      .all(runId) as Array<{ id: string }>;
    expect(resBefore.length).toBe(1);

    // Simulate t=29s: open question caused Project to commit durable `requeueTarget` outbox,
    // Hub write temporarily failed (job stays `leased`), then lease expires at t=30s,
    // then human answers question at t=31s (Run returns to `running`, `queue_freeze_since_at = null`),
    // BEFORE the pending `requeueTarget` outbox has been flushed!
    enqueueOrchestratorOutboxInTx(pApi.db, {
      dedupKey: `r20_03_requeue:${job.id}:a1:l${lease1}`,
      commandId: 'cmd_r20_03_requeue',
      runId,
      actionKind: 'freeze_queued_jobs',
      payload: {
        freezeEpoch: 1,
        frozenAtIso: new Date(Date.now() - 15_000).toISOString(),
        reblockAtIso: new Date(Date.now() - 15_000).toISOString(),
        requeueTarget: {
          jobId: job.id,
          attempt: 1,
          leaseId: lease1,
          workerId: red.worker.id,
          hasActiveProjectReservation: true,
        },
      },
      nowIso: new Date(Date.now() - 15_000).toISOString(),
    });
    server.hub.hubDb
      .prepare('update hub_worker_jobs set lease_expires_at = ? where id = ?')
      .run(new Date(Date.now() - 5_000).toISOString(), job.id);

    // t=33s: Worker submits repeated `/api/worker/job/start` with the expired unstarted lease!
    // MUST pre-flush pending `requeueTarget` outbox inside Layer 1 lock, returning 409 RUN_PAUSED_REQUEUED
    // and recovering the job cleanly to claimable `queued` (ZERO `interrupted / lease_expired`, ZERO `release_reservation`!)
    const startRetry = await fetch(`${server.url}/api/worker/job/start`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${red.token}`,
      },
      body: JSON.stringify({
        workerId: red.worker.id,
        jobId: job.id,
        leaseId: lease1,
      }),
    });
    expect(startRetry.status).toBe(409);
    const startRetryBody = (await startRetry.json()) as { error?: { code?: string } };
    expect(startRetryBody.error?.code).toBe('RUN_PAUSED_REQUEUED');

    const afterStartRetryJob = server.hub.hubDb
      .prepare('select status, attention_reason, queue_ttl_remaining_ms, budget_reservation_attempted from hub_worker_jobs where id = ?')
      .get(job.id) as {
        status: string;
        attention_reason: string | null;
        queue_ttl_remaining_ms: number | null;
        budget_reservation_attempted: number;
      };
    expect(afterStartRetryJob).toEqual({
      status: 'queued',
      attention_reason: null,
      queue_ttl_remaining_ms: null,
      budget_reservation_attempted: 2,
    });
    expect(
      (
        server.hub.hubDb
          .prepare(
            `select count(*) as c from hub_worker_budget_outbox
             where job_id = ? and source = 'release_reservation'`,
          )
          .get(job.id) as { c: number }
      ).c,
    ).toBe(0);

    // Worker re-polls -> reuses original reservation (`reservation_state = 2`), starts, completes -> settled ONCE!
    const poll2 = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${red.token}`,
      },
      body: JSON.stringify({}),
    });
    expect(poll2.status).toBe(200);
    const poll2Body = (await poll2.json()) as {
      claimed: { jobId: string; envelope: { leaseId: string } } | null;
    };
    expect(poll2Body.claimed?.jobId).toBe(job.id);
    const lease2 = poll2Body.claimed!.envelope.leaseId;
    expect(lease2).not.toBe(lease1);
    expect(
      (pApi.db.prepare('select count(*) as c from run_budget_reservations where run_id = ?').get(runId) as { c: number }).c,
    ).toBe(1);

    const start2 = await fetch(`${server.url}/api/worker/job/start`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${red.token}`,
      },
      body: JSON.stringify({
        workerId: red.worker.id,
        jobId: job.id,
        leaseId: lease2,
      }),
    });
    expect(start2.status).toBe(200);
    const start2Body = (await start2.json()) as { job: { status: string; activeExecutionToken?: string }; executionToken?: string };
    expect(start2Body.job.status).toBe('running');
    const execTok = start2Body.executionToken ?? start2Body.job.activeExecutionToken;
    expect(execTok).toBeTruthy();

    const comp2 = await fetch(`${server.url}/api/worker/job/complete`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${red.token}`,
      },
      body: JSON.stringify({
        jobId: job.id,
        leaseId: lease2,
        executionToken: execTok,
        status: 'completed',
        result: {
          summary: 'Completed cleanly after outbox recovery',
          usage: { inputTokens: 100, outputTokens: 40, driver: 'mock', model: 'mock-default' },
        },
      }),
    });
    expect(comp2.status).toBe(200);
    await server.hub.flushPendingBudgetOutboxStep(10);
    const budgetEvents = pApi.db
      .prepare('select attempt_units from run_budget_events where run_id = ?')
      .all(runId) as Array<{ attempt_units: number }>;
    expect(budgetEvents.length).toBe(1);
    expect(budgetEvents[0]!.attempt_units).toBe(1);
    expect(
      (pApi.db.prepare('select count(*) as c from run_budget_reservations where run_id = ?').get(runId) as { c: number }).c,
    ).toBe(0);

    // R21-05 & R21-06 HTTP verification: stale old-lease `/start`, unstarted `/renew`, AND manual `worker.sweepLeases`
    // MUST ALL protect an expired unstarted `leased` job with pending `requeueTarget` outbox!
    const run2105 = seedDynamicRunInDb(repoDir, projId, {
      runId: 'run_r21_05_http',
      status: 'running',
      blueprintStatus: 'locked',
    });
    pApi.db
      .prepare('update workflow_instances set budget_json = ?, decision_version = 1, freeze_epoch = 1 where id = ?')
      .run(JSON.stringify({ maxAttempts: 5 }), run2105);
    const { job: j2105 } = enqueueEngineWorkerJob(server.hub.hubDb, {
      projectId: projId,
      workspaceDbId: wsId,
      runId: run2105,
      nodeId: 'n_r21_05',
      attemptGeneration: 1,
      expectedRunExecutionEpoch: 1,
      driver: 'mock',
      targetWorkerId: red.worker.id,
      placement: { mode: 'pin', workerId: red.worker.id },
      requiresWrite: false,
      crossBoundaryApproved: true,
      approvedWorkerId: red.worker.id,
      payload: { prompt: 'r21-05 http', driver: 'mock', model: 'mock-default' },
      actor: createOwnerLocalPrincipal(),
    });
    commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: j2105.id, attempt: 1 });
    pApi.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order,
           resolved_driver, resolved_model, execution_target, attempt_generation,
           active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt,
           created_at, updated_at
         ) values (
           'n_r21_05', ?, ?, 'Remote2105', 'coder', 'pending', 'none', '[]', '[]', 1,
           'mock', 'mock-default', 'remote', 1,
           'remote_engine', ?, ?, 1, ?, ?
         )`,
      )
      .run(run2105, `phase_${run2105}_main`, j2105.id, j2105.id, now, now);
    const poll2105 = await fetch(`${server.url}/api/worker/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${red.token}` },
      body: JSON.stringify({}),
    });
    expect(poll2105.status).toBe(200);
    const lease2105 = ((await poll2105.json()) as { claimed: { envelope: { leaseId: string } } }).claimed.envelope.leaseId;
    enqueueOrchestratorOutboxInTx(pApi.db, {
      dedupKey: `r21_05_requeue:${j2105.id}:a1:l${lease2105}`,
      commandId: 'cmd_r21_05_requeue',
      runId: run2105,
      actionKind: 'freeze_queued_jobs',
      payload: {
        freezeEpoch: 1,
        frozenAtIso: new Date(Date.now() - 10_000).toISOString(),
        reblockAtIso: new Date(Date.now() - 10_000).toISOString(),
        requeueTarget: {
          jobId: j2105.id,
          attempt: 1,
          leaseId: lease2105,
          workerId: red.worker.id,
          hasActiveProjectReservation: true,
        },
      },
      nowIso: new Date(Date.now() - 10_000).toISOString(),
    });
    server.hub.hubDb
      .prepare('update hub_worker_jobs set lease_expires_at = ? where id = ?')
      .run(new Date(Date.now() - 5_000).toISOString(), j2105.id);

    // Stale old leaseId `/start` MUST NOT expire current lease!
    const staleStart = await fetch(`${server.url}/api/worker/job/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${red.token}` },
      body: JSON.stringify({ workerId: red.worker.id, jobId: j2105.id, leaseId: 'stale_lease_r2105' }),
    });
    expect(staleStart.status).toBeGreaterThanOrEqual(400);
    // Unstarted `/renew` MUST NOT expire current lease!
    const unstartedRenew = await fetch(`${server.url}/api/worker/job/renew`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${red.token}` },
      body: JSON.stringify({ workerId: red.worker.id, jobId: j2105.id, leaseId: lease2105 }),
    });
    expect(unstartedRenew.status).toBeGreaterThanOrEqual(400);
    expect(
      (server.hub.hubDb.prepare('select status from hub_worker_jobs where id = ?').get(j2105.id) as { status: string }).status,
    ).toBe('leased');
    expect(
      (
        server.hub.hubDb
          .prepare(`select count(*) as c from hub_worker_budget_outbox where job_id = ? and source = 'release_reservation'`)
          .get(j2105.id) as { c: number }
      ).c,
    ).toBe(0);

    // Manual `worker.sweepLeases` drains pending requeue outbox under unified `runLockedWorkerLeaseSweep`
    // and recovers `j2105` cleanly to `queued` (ZERO `interrupted / lease_expired`, ZERO `release_reservation`!)
    const ownerTok2106 = createOwnerSessionPrincipal(server.hub.hubDb, { label: 'R2106 Owner' }).plaintextToken;
    const manualSweepRes = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerTok2106}` },
      body: JSON.stringify({ path: 'worker.sweepLeases' }),
    });
    expect(manualSweepRes.status).toBe(200);
    expect(
      server.hub.hubDb
        .prepare('select status, attention_reason, budget_reservation_attempted from hub_worker_jobs where id = ?')
        .get(j2105.id),
    ).toEqual({ status: 'queued', attention_reason: null, budget_reservation_attempted: 2 });
    expect(
      (
        server.hub.hubDb
          .prepare(`select count(*) as c from hub_worker_budget_outbox where job_id = ? and source = 'release_reservation'`)
          .get(j2105.id) as { c: number }
      ).c,
    ).toBe(0);
  }, 45_000);
});
