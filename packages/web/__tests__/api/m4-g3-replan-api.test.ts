import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOwnerLocalPrincipal,
  createMockAgentAdapter,
  verifyRunAuditChainSync,
  reserveRunBudgetSlot,
  createOwnerSessionPrincipal,
  commitEngineWorkerJobAnchor,
  createWorkerEnrollment,
  enqueueEngineWorkerJob,
  getProjectWorkspaceDbId,
  listRunQuestionsSync,
  migrateDatabase,
  openTekonDatabase,
  redeemWorkerEnrollment,
  revokeHubPrincipal,
  saveLinearWorkflow,
} from '@tekon/core';

import { createWebServer, type RunningWebServer } from '../../src/server/http.js';

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tekon Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# Repo\n', 'utf8');
  mkdirSync(join(dir, 'packages', 'core', 'src'), { recursive: true });
  writeFileSync(join(dir, 'packages', 'core', 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  mkdirSync(join(dir, '.tekon'), { recursive: true });
  const db = openTekonDatabase({ filename: join(dir, '.tekon', 'tekon.sqlite') });
  migrateDatabase(db);
  db.close();
}

async function rpcCall(
  baseUrl: string,
  path: string,
  input: unknown,
  opts: { token?: string; projectId?: string } = {},
) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.projectId) headers['x-project-id'] = opts.projectId;
  const res = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ path, input }),
  });
  const body = (await res.json()) as {
    result?: Record<string, unknown>;
    error?: { code: string; message: string };
  };
  return { status: res.status, body: { ok: res.ok, result: body.result, error: body.error } };
}

describe('M4-G3 Web Hub API: event-driven wakeup (transient reassign vs deterministic escalate) & risk-envelope HTTP', () => {
  const servers: RunningWebServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('requires explicit authorization, respects project scope and stops on revocation', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tekon-m4g3-web-'));
    tempDirs.push(tmp);
    const userHome = join(tmp, 'home');
    const repoPath = join(tmp, 'repo');
    mkdirSync(userHome, { recursive: true });
    initGitRepo(repoPath);

    const server = await createWebServer({
      projectRoot: repoPath,
      userHome,
      host: '127.0.0.1',
      port: 0,
    });
    servers.push(server);
    await server.listen();
    const projectId = server.hub.defaultProjectId;
    const ownerSession = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'Owner UI',
      projectIds: ['*'],
    });
    const ownerAuth = { token: ownerSession.plaintextToken, projectId };

    // 1. Enabling autoOrchestratorEnabled without binding an active orchestrator principal MUST fail
    const badSettings = await rpcCall(
      server.url,
      'hub.updateSettings',
      { autoOrchestratorEnabled: true },
      ownerAuth,
    );
    expect(badSettings.body.ok).toBe(false);
    expect(badSettings.body.error?.message).toContain('AUTO_ORCHESTRATOR_PRINCIPAL_REQUIRED');

    // 2. Owner issues a real orchestrator principal & binds it in hub.updateSettings
    const issued = await rpcCall(
      server.url,
      'orchestratorAdmin.issueToken',
      { label: 'm4g3-auto', projectIds: [projectId], ttlDays: 7 },
      ownerAuth,
    );
    expect(issued.body.ok).toBe(true);
    const orchPrincipalId = (issued.body.result!.principal as { id: string }).id;

    const okSettings = await rpcCall(
      server.url,
      'hub.updateSettings',
      { autoOrchestratorEnabled: true, autoOrchestratorPrincipalId: orchPrincipalId },
      ownerAuth,
    );
    expect(okSettings.body.ok).toBe(true);

    const ownerLocal = createOwnerLocalPrincipal();
    expect(
      (await server.hub.triggerOrchestratorWakeup('other_project', 'run_other', 'test_scope')).action,
    ).toBe('skipped_unauthorized');
    revokeHubPrincipal(server.hub.hubDb, orchPrincipalId, ownerLocal);
    const wakeAfterRevoke = await server.hub.triggerOrchestratorWakeup(
      projectId,
      'run_test',
      'after_revoke',
    );
    expect(wakeAfterRevoke.action).toBe('skipped_unauthorized');

    // Revocation stops automation without locking unrelated Owner settings.
    const unrelatedSettings = await rpcCall(
      server.url,
      'hub.updateSettings',
      { idePreset: 'cursor' },
      ownerAuth,
    );
    expect(unrelatedSettings.body.ok).toBe(true);
    expect((unrelatedSettings.body.result!.settings as { idePreset: string }).idePreset).toBe('cursor');
    const reenableRevoked = await rpcCall(
      server.url,
      'hub.updateSettings',
      { autoOrchestratorEnabled: true },
      ownerAuth,
    );
    expect(reenableRevoked.body.ok).toBe(false);
  });

  it.each(['unstarted', 'unverified', 'budget', 'fuse'])(
    'reacts to the real lease sweep event (%s)',
    async (scenario) => {
      const tmp = mkdtempSync(join(tmpdir(), 'tekon-m4g3-lease-'));
      tempDirs.push(tmp);
      const userHome = join(tmp, 'home');
      const repoPath = join(tmp, 'repo');
      mkdirSync(userHome, { recursive: true });
      initGitRepo(repoPath);

      const server = await createWebServer({ projectRoot: repoPath, userHome, host: '127.0.0.1', port: 0 });
      servers.push(server);
      await server.listen();
      const projectId = server.hub.defaultProjectId;
      const ownerAuth = {
        token: createOwnerSessionPrincipal(server.hub.hubDb, { label: 'Lease Owner', projectIds: ['*'] })
          .plaintextToken,
        projectId,
      };
      const issued = await rpcCall(
        server.url,
        'orchestratorAdmin.issueToken',
        {
          label: 'lease-auto',
          projectIds: [projectId],
          ttlDays: 7,
        },
        ownerAuth,
      );
      const principalId = (issued.body.result!.principal as { id: string }).id;
      const enabled = await rpcCall(
        server.url,
        'hub.updateSettings',
        {
          autoOrchestratorEnabled: true,
          autoOrchestratorPrincipalId: principalId,
        },
        ownerAuth,
      );
      expect(enabled.body.ok).toBe(true);

      const owner = createOwnerLocalPrincipal();
      const registerWorker = (name: string, authenticated = true) => {
        const enrollment = createWorkerEnrollment(server.hub.hubDb, {
          label: name,
          trustZone: 'lan',
          projectIds: [projectId],
          issuer: owner,
        });
        return redeemWorkerEnrollment(server.hub.hubDb, {
          code: enrollment.enrollmentCode,
          name,
          os: 'linux',
          arch: 'x64',
          hostname: name,
          userHome,
          capabilities: {
            executors: ['codex'],
            models: {},
            tools: ['git'],
            capabilities: [],
            hasGui: false,
            computerUse: false,
            labels: [],
            executorAuth: { codex: authenticated ? 'authenticated' : 'unauthenticated' },
            protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
          },
          policySummary: {
            readOnly: false,
            maxConcurrency: 2,
            allowedExecutors: ['codex'],
            sandboxMode: 'host-process',
            allowedProjectCount: 1,
            allowsAllProjects: true,
          },
        });
      };
      const workerA = registerWorker('lease-worker-a');
      registerWorker('lease-worker-b', false);
      const workerC = registerWorker('lease-worker-c');
      const api = await server.hub.getProjectApi(projectId);
      const workspaceDbId = getProjectWorkspaceDbId(api.db);
      const runId = 'run_g3_lease_' + scenario;
      const nodeId = `${runId}_n1`;
      const now = new Date().toISOString();
      api.db
        .prepare('insert or ignore into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)')
        .run(projectId, 'Repo', repoPath, now);
      api.db
        .prepare('insert into demands (id, title, body, source, created_at) values (?, ?, ?, ?, ?)')
        .run(`dem_${runId}`, 'Lease retry', 'Body', 'workbench', now);
      api.db
        .prepare(
          `insert into workflow_instances (
      id, project_id, demand_id, status, kind, mode, blueprint_status, decision_version,
      planning_generation, run_execution_epoch, created_at, updated_at
    ) values (?, ?, ?, 'running', 'workflow', 'dynamic', 'locked', 1, 1, 1, ?, ?)`,
        )
        .run(runId, projectId, `dem_${runId}`, now, now);
      api.db
        .prepare(
          `insert into phases (id, run_id, name, status, phase_order, created_at, updated_at)
      values (?, ?, 'main', 'running', 0, ?, ?)`,
        )
        .run(`phase_${runId}_main`, runId, now, now);
      api.db
        .prepare(
          `insert into nodes (
      id, run_id, phase_id, role, status, workspace, inputs, outputs, gates, dependencies,
      node_order, name, resolved_driver, resolved_model, resolved_effort, placement_json,
      attempt_generation, active_owner_kind, active_owner_id, active_worker_job_id,
      active_worker_attempt, created_at, updated_at
    ) values (?, ?, ?, 'coder', 'running', 'none', '[]', '[]', '[]', '[]', 0,
      'Lease retry', 'codex', 'gpt-5', 'medium', ?, 1, 'remote_engine', ?, ?, 1, ?, ?)`,
        )
        .run(
          nodeId,
          runId,
          `phase_${runId}_main`,
          JSON.stringify({ mode: 'prefer' }),
          'pending-job',
          'pending-job',
          now,
          now,
        );
      const pendingJob = enqueueEngineWorkerJob(server.hub.hubDb, {
        projectId,
        workspaceDbId,
        runId,
        nodeId,
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'codex',
        placement: { mode: 'prefer' },
        requiresWrite: false,
        writebackRequired: false,
        payload: { runId, nodeId, driver: 'codex', model: 'gpt-5' },
        actor: owner,
      }).job;
      expect(commitEngineWorkerJobAnchor(server.hub.hubDb, { jobId: pendingJob.id, attempt: 1 })).toBe(
        true,
      );
      api.db
        .prepare(`update nodes set active_owner_id = ?, active_worker_job_id = ? where id = ?`)
        .run(pendingJob.id, pendingJob.id, nodeId);

      const expiredAt = new Date(Date.now() - 10_000).toISOString();
      server.hub.hubDb
        .prepare(
          `update hub_worker_jobs
      set status = 'leased', assigned_worker_id = ?, lease_id = 'lease_g3_unstarted', lease_expires_at = ?
      where id = ?`,
        )
        .run(workerA.worker.id, expiredAt, pendingJob.id);
      server.hub.hubDb
        .prepare('update hub_workers set active_jobs = 1 where id = ?')
        .run(workerA.worker.id);

      const hubDb = server.hub.hubDb;
      if (scenario === 'unverified') {
        hubDb.prepare("update hub_worker_jobs set status = 'running' where id = ?").run(pendingJob.id);
        hubDb
          .prepare(
            'update hub_worker_job_attempts set executed = 1, reservation_state = 2 where job_id = ?',
          )
          .run(pendingJob.id);
      } else if (scenario === 'budget') {
        expect(
          reserveRunBudgetSlot(api.db, { runId, kind: 'local_invocation', attemptUnits: 1, driver: 'mock' })
            .allowed,
        ).toBe(true);
        api.db
          .prepare('update workflow_instances set budget_json = ? where id = ?')
          .run('{"maxAttempts":1}', runId);
      } else if (scenario === 'fuse') {
        expect(
          reserveRunBudgetSlot(api.db, { runId, kind: 'orchestrator_reassign', reassignmentUnits: 1 })
            .allowed,
        ).toBe(true);
        api.db
          .prepare('update workflow_instances set budget_json = ? where id = ?')
          .run('{"maxReassignments":1}', runId);
      }
      const swept = await rpcCall(server.url, 'worker.sweepLeases', undefined, ownerAuth);
      expect(swept.body.result?.interruptedJobIds).toContain(pendingJob.id);
      const detail = () => api.workbenchRuntime.getTaskDetail(runId);
      if (scenario === 'unstarted') {
        await vi.waitFor(() => expect(detail().nodes[0]?.attemptGeneration).toBe(2));
        await api.workbenchRuntime.waitForIdle(runId);
        const row = api.db
          .prepare('select ephemeral_placement_override_json from nodes where id = ?')
          .get(nodeId) as { ephemeral_placement_override_json: string };
        expect(JSON.parse(row.ephemeral_placement_override_json)).toMatchObject({
          attemptGeneration: 2,
          placement: { mode: 'prefer', workerId: workerC.worker.id },
        });
        const jobs = hubDb
          .prepare(
            'select target_worker_id, anchor_committed from hub_worker_jobs where run_id = ? and id != ?',
          )
          .all(runId, pendingJob.id);
        expect(jobs).toEqual([{ target_worker_id: workerC.worker.id, anchor_committed: 1 }]);
        expect(detail().budget?.usage.reassignments).toBe(1);
        return;
      }
      if (scenario === 'unverified') {
        // Delay the project reservation until the initial settlement attempt has been rejected.
        await vi.waitFor(() =>
          expect(
            api.db
              .prepare(
                `select 1 from audit_events where run_id = ?
        and type = 'orchestrator.command.rejected' and json_extract(payload, '$.reasonCode') = 'WORKER_BUDGET_SETTLEMENT_PENDING'`,
              )
              .get(runId),
          ).toBeTruthy(),
        );
        expect(listRunQuestionsSync(api.db, runId).items).toHaveLength(0);
        expect(
          reserveRunBudgetSlot(api.db, {
            runId,
            kind: 'worker_job',
            workerJobId: pendingJob.id,
            workerAttempt: 1,
            invocationId: 'inv1',
            reservationId: `wres:${pendingJob.id}:a1:inv1`,
            attemptUnits: 1,
            fanoutSlots: 1,
            driver: 'codex',
            model: 'gpt-5',
          }).allowed,
        ).toBe(true);
        const result = await server.hub.flushPendingBudgetOutboxStep();
        expect(
          result.settled,
          JSON.stringify(hubDb.prepare('select last_error from hub_worker_budget_outbox').all()),
        ).toBe(1);
      }
      if (scenario === 'fuse') {
        await vi.waitFor(() => expect(detail().pauseReason).toBe('budget_exceeded'));
        await servers.pop()!.close();
        const reopened = openTekonDatabase({ filename: join(repoPath, '.tekon', 'tekon.sqlite') });
        try {
          expect(listRunQuestionsSync(reopened, runId).items).toHaveLength(0);
        } finally {
          reopened.close();
        }
        return;
      }
      await vi.waitFor(() => expect(listRunQuestionsSync(api.db, runId).items).toHaveLength(1));
      // A retained remote anchor remains the primary blocker until a human verifies exit.
      expect(detail().pauseReason).toBe('worker_attention');
      const expectedCode = scenario === 'budget' ? 'RUN_BUDGET_EXCEEDED' : 'WORKER_PROCESS_EXIT_UNVERIFIED';
      expect(listRunQuestionsSync(api.db, runId).items).toMatchObject([
        { status: 'open', questionText: expect.stringContaining(expectedCode) },
      ]);
      expect(
        api.db
          .prepare('select active_worker_job_id, attempt_generation from nodes where id = ?')
          .get(nodeId),
      ).toMatchObject({ active_worker_job_id: pendingJob.id, attempt_generation: 1 });
      expect(detail().budget?.usage.reassignments).toBe(0);
    },
  );

  it.each([1, 2])('asks once per failed node across answers and remount (%i nodes)', async (count) => {
    const tmp = mkdtempSync(join(tmpdir(), 'tekon-m4g3-auth-'));
    tempDirs.push(tmp);
    const repoPath = join(tmp, 'repo');
    initGitRepo(repoPath);
    if (count === 2) {
      saveLinearWorkflow(
        { repoPath, builtInWorkflowsDir: join(repoPath, '.tekon', 'empty-wf') },
        {
          id: 'parallel-auth',
          name: 'Parallel authentication failures',
          nodes: [
            { id: 'a', name: 'A', role: 'explorer', workspace: 'none', dependsOn: [] },
            { id: 'b', name: 'B', role: 'explorer', workspace: 'none', dependsOn: [] },
            { id: 'join', name: 'Review', role: 'reviewer', workspace: 'none', dependsOn: ['a', 'b'] },
          ],
        },
      );
    }
    let starts = 0;
    let release!: () => void;
    const allStarted = new Promise<void>((resolve) => {
      release = resolve;
    });
    const snapshot = { probedAt: new Date().toISOString(), agents: [] };
    const openServer = async () => {
      const server = await createWebServer({
        projectRoot: repoPath,
        userHome: join(tmp, 'home'),
        host: '127.0.0.1',
        port: 0,
        workbenchDiscovery: {
          getSnapshot: async () => snapshot,
          refresh: async () => snapshot,
          getAgent: async () => undefined,
        },
        workbenchResolver: {
          defaultDriver: 'mock',
          has: (d) => d === 'mock',
          resolve: (driver) => ({
            driver,
            adapter: {
              async runAgent() {
                if (++starts === count) release();
                await allStarted;
                return {
                  provider: 'mock',
                  exitCode: 1,
                  durationMs: 1,
                  outputFiles: [],
                  diagnostic: { code: 'not-authenticated', message: 'HTTP 401 unauthorized' },
                };
              },
            },
          }),
        },
      });
      servers.push(server);
      await server.listen();
      return server;
    };
    const server = await openServer();
    const projectId = server.hub.defaultProjectId;
    const owner = createOwnerSessionPrincipal(server.hub.hubDb, { label: 'Owner', projectIds: ['*'] });
    const auth = { token: owner.plaintextToken, projectId };
    const issued = await rpcCall(
      server.url,
      'orchestratorAdmin.issueToken',
      { label: 'auto', projectIds: [projectId], ttlDays: 1 },
      auth,
    );
    const pid = (issued.body.result!.principal as { id: string }).id;
    const settings = await rpcCall(
      server.url,
      'hub.updateSettings',
      { autoOrchestratorEnabled: true, autoOrchestratorPrincipalId: pid },
      auth,
    );
    expect(settings.status).toBe(200);
    const { db, workbenchRuntime } = await server.hub.getProjectApi(projectId);
    const created = await rpcCall(
      server.url,
      'task.create',
      {
        mode: 'static',
        templateId: count === 2 ? 'parallel-auth' : 'deep-research',
        prompt: 'Check authentication',
      },
      auth,
    );
    expect(created.status, JSON.stringify(created.body.error)).toBe(200);
    const runId = created.body.result!.runId as string;
    await workbenchRuntime.waitForIdle(runId);
    await vi.waitFor(() =>
      expect(workbenchRuntime.getTaskDetail(runId).pauseReason).toBe('awaiting_human_answer'),
    );
    const questions = listRunQuestionsSync(db, runId).items;
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({
      status: 'open',
      askedByPrincipalId: pid,
      questionText: expect.stringContaining('not-authenticated'),
    });
    expect(workbenchRuntime.getTaskDetail(runId).nodes[0]).toMatchObject({
      status: 'failed',
      attemptGeneration: 1,
    });
    const answer = await rpcCall(
      server.url,
      'task.answerQuestion',
      {
        runId,
        questionId: questions[0]!.id,
        answerText: '等待人工登录',
        expectedDecisionVersion: workbenchRuntime.getTaskDetail(runId).decisionVersion,
      },
      auth,
    );
    expect(answer.status, JSON.stringify(answer.body.error)).toBe(200);
    if (count === 2) {
      await vi.waitFor(() => expect(listRunQuestionsSync(db, runId).items).toHaveLength(2));
      const second = listRunQuestionsSync(db, runId).items.find((q) => q.status === 'open')!;
      expect(second.questionText).toContain('not-authenticated');
      expect(new Set([questions[0]!.nodeId, second.nodeId])).toEqual(
        new Set([runId + '_a', runId + '_b']),
      );
      expect(workbenchRuntime.getTaskDetail(runId).nodes).toMatchObject([
        { status: 'failed', attemptGeneration: 1 },
        { status: 'failed', attemptGeneration: 1 },
        { status: 'pending', attemptGeneration: 1 },
      ]);
    }
    await servers.pop()!.close();
    const reopened = await openServer();
    await reopened.hub.getProjectApi(projectId);
    await servers.pop()!.close();
    const finalDb = openTekonDatabase({ filename: join(repoPath, '.tekon', 'tekon.sqlite') });
    try {
      expect(listRunQuestionsSync(finalDb, runId).items.map((q) => q.status).sort()).toEqual(
        count === 2 ? ['answered', 'open'] : ['answered'],
      );
      expect(
        finalDb
          .prepare(
            "select type from audit_events where run_id = ? and type = 'orchestrator.command.rejected'",
          )
          .all(runId),
      ).toEqual([]);
      expect(starts).toBe(count);
    } finally {
      finalDb.close();
    }
  });

  it('keeps the checkpoint and passed nodes across automatic and human-approved HTTP revisions', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tekon-m4g3-http-'));
    tempDirs.push(tmp);
    const repoPath = join(tmp, 'repo');
    initGitRepo(repoPath);
    const calls: string[] = [];
    const mock = createMockAgentAdapter();
    const snapshot = { probedAt: new Date().toISOString(), agents: [] };
    const server = await createWebServer({
      projectRoot: repoPath,
      userHome: join(tmp, 'home'),
      host: '127.0.0.1',
      port: 0,
      workbenchDiscovery: {
        getSnapshot: async () => snapshot,
        refresh: async () => snapshot,
        getAgent: async () => undefined,
      },
      workbenchResolver: {
        defaultDriver: 'mock',
        has: (d) => d === 'mock',
        resolve: (driver) => ({
          driver,
          adapter: {
            async runAgent(input) {
              calls.push(input.runContext.nodeId);
              return mock.runAgent(input);
            },
          },
        }),
      },
    });
    servers.push(server);
    await server.listen();
    const projectId = server.hub.defaultProjectId;
    const owner = createOwnerSessionPrincipal(server.hub.hubDb, { label: 'Owner', projectIds: ['*'] });
    const ownerAuth = { token: owner.plaintextToken, projectId };
    const issued = await rpcCall(
      server.url,
      'orchestratorAdmin.issueToken',
      { label: 'replan', projectIds: [projectId], ttlDays: 1 },
      ownerAuth,
    );
    expect(issued.status).toBe(200);
    const orch = { token: issued.body.result!.token as string, projectId };
    const runId = 'run_g3_http';
    const { db, workbenchRuntime } = await server.hub.getProjectApi(projectId);
    const now = new Date().toISOString();
    db.prepare('insert or ignore into projects (id,name,repo_path,created_at) values (?, ?, ?, ?)').run(
      projectId,
      'Repo',
      repoPath,
      now,
    );
    db.prepare(
      "insert into demands (id,title,body,source,created_at) values (?, 'Test', 'HTTP replan','workbench',?)",
    ).run('d_http', now);
    db.prepare(
      `insert into workflow_instances (id, project_id, demand_id, status, kind, mode,
      blueprint_status, decision_version, planning_generation, created_at, updated_at)
      values (?, ?, 'd_http', 'running', 'workflow','dynamic','planning',1,1,?,?)`,
    ).run(runId, projectId, now, now);
    db.prepare(
      `insert into phases (id,run_id,name,status,phase_order,created_at,updated_at)
      values ('ph_http',?,'main','pending',0,?,?)`,
    ).run(runId, now, now);

    const rpc = async (path: string, input: unknown, auth = ownerAuth) => {
      const response = await rpcCall(server.url, path, input, auth);
      expect(response.status, JSON.stringify(response.body.error)).toBe(200);
      return response.body.result!;
    };
    const plan = (scope: string) => ({
      nodes: [
        { id: 'start', name: '设计', roleId: 'architect', overrideDriver: 'mock' },
        { id: 'check', name: '确认', roleId: 'reviewer', overrideDriver: 'mock', confirmAfter: true },
        { id: 'build', name: '实现', roleId: 'coder', overrideDriver: 'mock', writeScope: [scope] },
      ],
    });
    const proposal = await rpc(
      'orchestrator.proposeBlueprint',
      {
        runId,
        idempotencyKey: 'http_propose_01',
        expectedDecisionVersion: 1,
        blueprint: plan('packages/core/**'),
      },
      orch,
    );
    await rpc('task.confirmBlueprint', { runId, expectedDecisionVersion: proposal.decisionVersion });
    await workbenchRuntime.waitForIdle(runId);
    const check = workbenchRuntime.getTaskDetail(runId);
    expect(check.pauseReason).toBe('confirm_checkpoint');
    const auto = await rpc(
      'orchestrator.reviseBlueprint',
      {
        runId,
        idempotencyKey: 'http_narrow_02',
        expectedDecisionVersion: check.decisionVersion,
        blueprint: plan('packages/core/src/**'),
      },
      orch,
    );
    expect(auto).toMatchObject({
      monotonic: true,
      appliedMode: 'auto_applied',
      blueprintStatus: 'locked',
      pauseReason: 'confirm_checkpoint',
    });
    const review = await rpc(
      'orchestrator.reviseBlueprint',
      {
        runId,
        idempotencyKey: 'http_widen_03',
        expectedDecisionVersion: auto.decisionVersion,
        blueprint: plan('packages/web/**'),
      },
      orch,
    );
    expect(review).toMatchObject({
      monotonic: false,
      appliedMode: 'review_required',
      pauseReason: 'blueprint_review',
    });
    const detail = await rpc('task.get', { runId });
    expect(detail.task).toMatchObject({
      blueprintEnvelopeViolations: [expect.objectContaining({ code: 'WRITE_SCOPE_EXPANDED' })],
    });
    const confirm = { runId, expectedDecisionVersion: review.decisionVersion };
    expect((await rpcCall(server.url, 'task.confirmBlueprint', confirm, orch)).status).toBe(403);
    expect(
      (await rpcCall(server.url, 'hub.updateSettings', { autoOrchestratorEnabled: true }, orch)).status,
    ).toBe(403);
    await rpc('task.confirmBlueprint', confirm);
    const after = workbenchRuntime.getTaskDetail(runId);
    expect(after.pauseReason).toBe('confirm_checkpoint');
    const next = await rpc(
      'orchestrator.reviseBlueprint',
      {
        runId,
        idempotencyKey: 'http_new_base_04',
        expectedDecisionVersion: after.decisionVersion,
        blueprint: plan('packages/web/src/**'),
      },
      orch,
    );
    expect(next.appliedMode).toBe('auto_applied');
    await rpc('task.approveCheckpoint', {
      runId,
      expectedNodeId: runId + '_check',
      expectedAttemptGeneration: 1,
      expectedDecisionVersion: next.decisionVersion,
    });
    await workbenchRuntime.waitForIdle(runId);
    expect(workbenchRuntime.getTaskDetail(runId).status).toBe('passed');
    expect(calls).toEqual([runId + '_start', runId + '_check', runId + '_build']);
    expect(verifyRunAuditChainSync(db, runId).valid).toBe(true);
  });
});
