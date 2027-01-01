import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createOwnerLocalPrincipal,
  createOwnerSessionPrincipal,
  enqueueWorkerJob,
  getWorkerJob,
  issueScopedToken,
} from '@tekon/core';
import { afterEach, describe, expect, it } from 'vitest';

import {
  authorizePrincipalForProcedure,
  resolveProcedurePolicy,
} from '../../src/server/hub-auth.js';
import {
  createWebServer,
  type RunningWebServer,
} from '../../src/server/http.js';
import { procedureSpecs } from '../../src/shared/rpc-contract.js';

function initGitRepo(repoPath: string): void {
  mkdirSync(repoPath, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], {
    cwd: repoPath,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Tekon Test'], {
    cwd: repoPath,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.email', 'test@tekon.local'], {
    cwd: repoPath,
    stdio: 'ignore',
  });
  writeFileSync(join(repoPath, 'README.md'), '# Auth boundary test\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoPath, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], {
    cwd: repoPath,
    stdio: 'ignore',
  });
}

async function callRpc(
  baseUrl: string,
  token: string,
  path: string,
  input: unknown,
  options: {
    projectId?: string;
    stepUp?: string;
    headerProjectId?: string;
  } = {},
) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  };
  if (options.headerProjectId)
    headers['x-project-id'] = options.headerProjectId;
  if (options.stepUp) headers['x-tekon-stepup-token'] = options.stepUp;
  const response = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      path,
      input,
      ...(options.projectId ? { projectId: options.projectId } : {}),
    }),
  });
  const body = (await response.json()) as {
    error?: { code: string; message: string };
  };
  return { status: response.status, error: body.error };
}

function seedVerifiedStepUpGrant(
  server: RunningWebServer,
  input: {
    principalId: string;
    projectId: string;
    action: string;
    resourceId: string;
  },
): string {
  const token = `su_${randomBytes(24).toString('hex')}`;
  const now = new Date().toISOString();
  server.hub.hubDb
    .prepare(
      `insert into hub_stepup_grants
       (id, token_sha256, principal_id, device_id, project_id, action, resource_id, expires_at, consumed_at, created_at)
       values (?, ?, ?, null, ?, ?, ?, ?, null, ?)`,
    )
    .run(
      `sug_${randomBytes(6).toString('hex')}`,
      createHash('sha256').update(token, 'utf8').digest('hex'),
      input.principalId,
      input.projectId,
      input.action,
      input.resourceId,
      new Date(Date.now() + 120_000).toISOString(),
      now,
    );
  return token;
}

describe('M4-G1 Hub authorization boundaries', () => {
  const servers: RunningWebServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close();
    while (tempDirs.length > 0)
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('declares read-only delivery dry-run and operate-only preparation Hub policies', () => {
    expect(resolveProcedurePolicy('delivery.dryRun')).toMatchObject({
      requiredScope: 'read',
      requiresProject: true,
    });
    expect(resolveProcedurePolicy('delivery.prepare')).toMatchObject({
      requiredScope: 'operate',
      requiresProject: true,
    });

    expect(
      procedureSpecs['delivery.dryRun']!.input.safeParse({ runId: 'run_1' })
        .success,
    ).toBe(true);
    expect(
      procedureSpecs['delivery.prepare']!.input.safeParse({ runId: 'run_1' })
        .success,
    ).toBe(true);

    for (const path of [
      'orchestratorSession.list',
      'orchestratorSession.get',
    ]) {
      expect(resolveProcedurePolicy(path)).toMatchObject({
        requiredScope: 'read',
        requiresProject: true,
      });
    }
    for (const path of [
      'orchestratorSession.create',
      'orchestratorSession.attachRun',
      'orchestratorSession.sendMessage',
    ]) {
      expect(resolveProcedurePolicy(path)).toMatchObject({
        requiredScope: 'operate',
        requiresProject: true,
      });
    }
  });

  it('consumes step-up grants only for the exact project, action and target over HTTP', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tekon-m4-g1-stepup-http-'));
    tempDirs.push(tempDir);
    const repoPath = join(tempDir, 'repo');
    initGitRepo(repoPath);
    const server = await createWebServer({
      projectRoot: repoPath,
      userHome: join(tempDir, 'home'),
      host: '127.0.0.1',
      port: 0,
      vite: false,
    });
    servers.push(server);
    await server.listen();

    const projectId = server.hub.defaultProjectId;
    const owner = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'M4-G1 auth owner',
    });
    const approver = issueScopedToken(server.hub.hubDb, {
      label: 'M4-G1 paired approver',
      scopes: ['read', 'operate', 'approve'],
      projectIds: ['*'],
      issuer: createOwnerLocalPrincipal(),
    });
    const readOnly = issueScopedToken(server.hub.hubDb, {
      label: 'M4-G1 read-only',
      scopes: ['read'],
      projectIds: ['*'],
      issuer: createOwnerLocalPrincipal(),
    });

    const projectApi = await server.hub.getProjectApi(projectId);
    const db = projectApi.db;
    const boundRun = 'run_stepup_target';
    const now = new Date().toISOString();
    db.prepare(
      'insert or ignore into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)',
    ).run(projectId, 'Auth test project', projectApi.projectRoot, now);
    db.prepare(
      'insert into demands (id, title, body, source, created_at) values (?, ?, ?, ?, ?)',
    ).run(`demand_${boundRun}`, 'Step-up budget fixture', 'Budget update fixture', 'workbench', now);
    db.prepare(
      `insert into workflow_instances
       (id, project_id, demand_id, status, kind, mode, plan_snapshot, created_at, updated_at)
       values (?, ?, ?, 'paused', 'workflow', 'static', ?, ?, ?)`,
    ).run(
      boundRun,
      projectId,
      `demand_${boundRun}`,
      JSON.stringify({ version: 4, templateName: 'Auth boundary test' }),
      now,
      now,
    );
    db.prepare(
      `insert into nodes
       (id, run_id, role, status, workspace, inputs, outputs, gates, dependencies, created_at, updated_at)
       values (?, ?, 'developer', 'pending', 'none', '[]', '[]', '[]', '[]', ?, ?)`,
    ).run(`${boundRun}_step-1`, boundRun, now, now);

    const dryRun = await callRpc(
      server.url,
      readOnly.plaintextToken,
      'delivery.dryRun',
      { runId: 'run_missing', _hubAuthorized: true },
      { projectId },
    );
    expect(dryRun.status).toBe(404);
    expect(dryRun.error?.message).not.toContain('SESSION_TOKEN');
    const prepareReadOnly = await callRpc(
      server.url,
      readOnly.plaintextToken,
      'delivery.prepare',
      { runId: 'run_missing', _hubAuthorized: true },
      { projectId },
    );
    expect(prepareReadOnly.status).toBe(403);
    expect(prepareReadOnly.error?.message).toContain('SCOPE_DENIED');
    const prepareOperate = await callRpc(
      server.url,
      approver.plaintextToken,
      'delivery.prepare',
      { runId: 'run_missing', _hubAuthorized: true },
      { projectId },
    );
    expect(prepareOperate.status).toBe(404);
    expect(prepareOperate.error?.message).not.toContain('SESSION_TOKEN');

    const runGrant = seedVerifiedStepUpGrant(server, {
      principalId: approver.principal.id,
      projectId,
      action: 'task.updateBudget',
      resourceId: boundRun,
    });

    const wrongProject = await callRpc(
      server.url,
      approver.plaintextToken,
      'task.updateBudget',
      {
        runId: boundRun,
        budget: { maxAttempts: 4 },
        expectedDecisionVersion: 0,
      },
      { projectId: 'proj_other', stepUp: runGrant },
    );
    expect(wrongProject.status).toBe(403);
    expect(wrongProject.error?.message).toContain('STEP_UP_REQUIRED');

    const wrongRun = await callRpc(
      server.url,
      approver.plaintextToken,
      'task.updateBudget',
      {
        runId: 'run_other',
        budget: { maxAttempts: 4 },
        expectedDecisionVersion: 0,
      },
      { projectId, stepUp: runGrant },
    );
    expect(wrongRun.status).toBe(403);
    expect(wrongRun.error?.message).toContain('STEP_UP_REQUIRED');

    const exactRun = await callRpc(
      server.url,
      approver.plaintextToken,
      'task.updateBudget',
      {
        runId: boundRun,
        budget: { maxAttempts: 4 },
        expectedDecisionVersion: 0,
        expectedBudgetFactVersion: 0,
      },
      { projectId, stepUp: runGrant },
    );
    expect(exactRun.status).toBe(200);
    expect(exactRun.error).toBeUndefined();
    const updatedRun = db
      .prepare(
        'select budget_json, decision_version, budget_fact_version from workflow_instances where id = ?',
      )
      .get(boundRun) as
      | { budget_json: string | null; decision_version: number; budget_fact_version: number }
      | undefined;
    expect(updatedRun?.decision_version).toBe(1);
    expect(updatedRun?.budget_fact_version).toBe(1);
    expect(JSON.parse(updatedRun?.budget_json ?? '{}')).toMatchObject({ maxAttempts: 4 });

    const replay = await callRpc(
      server.url,
      approver.plaintextToken,
      'task.updateBudget',
      {
        runId: boundRun,
        budget: { maxAttempts: 4 },
        expectedDecisionVersion: 0,
        expectedBudgetFactVersion: 0,
      },
      { projectId, stepUp: runGrant },
    );
    expect(replay.status).toBe(403);
    expect(replay.error?.message).toContain('STEP_UP_REQUIRED');

    const job = enqueueWorkerJob(server.hub.hubDb, {
      projectId,
      runId: boundRun,
      nodeId: `${boundRun}_step-1`,
      jobKind: 'node_exec',
      requiresWrite: false,
      payload: { prompt: 'Auth boundary worker job fixture' },
      actor: approver.principal,
    });
    expect(job.status).toBe('queued');
    expect(job.crossBoundaryApproved).toBe(false);
    const jobGrant = seedVerifiedStepUpGrant(server, {
      principalId: approver.principal.id,
      projectId,
      action: 'worker.approveCrossBoundary',
      resourceId: job.id,
    });
    const wrongJob = await callRpc(
      server.url,
      approver.plaintextToken,
      'worker.approveCrossBoundary',
      { jobId: 'job_other', trustZone: 'remote-worker' },
      { projectId, stepUp: jobGrant },
    );
    expect(wrongJob.status).toBe(403);
    expect(wrongJob.error?.message).toContain('STEP_UP_REQUIRED');
    const exactJob = await callRpc(
      server.url,
      approver.plaintextToken,
      'worker.approveCrossBoundary',
      { jobId: job.id, trustZone: 'remote-worker' },
      { projectId, stepUp: jobGrant },
    );
    expect(exactJob.status).toBe(200);
    expect(exactJob.error).toBeUndefined();
    expect(getWorkerJob(server.hub.hubDb, job.id)).toMatchObject({
      status: 'queued',
      crossBoundaryApproved: true,
      approvedTrustZone: 'remote-worker',
    });
    const jobReplay = await callRpc(
      server.url,
      approver.plaintextToken,
      'worker.approveCrossBoundary',
      { jobId: job.id, trustZone: 'remote-worker' },
      { projectId, stepUp: jobGrant },
    );
    expect(jobReplay.status).toBe(403);
    expect(jobReplay.error?.message).toContain('STEP_UP_REQUIRED');

    const seedBlueprintReview = (
      runId: string,
      latestVersion: number,
      auditedVersion: number,
    ) => {
      const now = new Date().toISOString();
      db.prepare(
        'insert or ignore into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)',
      ).run('project_test', 'Auth test project', projectApi.projectRoot, now);
      db.prepare(
        'insert or ignore into demands (id, title, body, source, created_at) values (?, ?, ?, ?, ?)',
      ).run(
        `demand_${runId}`,
        'Risk blueprint',
        'Risk blueprint test',
        null,
        now,
      );
      db.prepare(
        `insert or ignore into workflow_instances
         (id, project_id, demand_id, status, kind, created_at, updated_at)
         values (?, ?, ?, 'paused', 'workflow', ?, ?)`,
      ).run(runId, 'project_test', `demand_${runId}`, now, now);
      db.prepare(
        'insert into blueprint_versions (id, run_id, version, source, blueprint_json, created_at) values (?, ?, ?, ?, ?, ?)',
      ).run(
        `bp_${runId}`,
        runId,
        latestVersion,
        'orchestrator_propose',
        '{}',
        now,
      );
      db.prepare(
        'insert into audit_events (id, run_id, type, payload, prev_hash, hash, created_at) values (?, ?, ?, ?, null, ?, ?)',
      ).run(
        `audit_${runId}`,
        runId,
        'orchestrator.blueprint.review_required',
        JSON.stringify({
          blueprintVersion: auditedVersion,
          violations: [{ code: 'risk_expanded' }],
        }),
        'test_hash',
        now,
      );
    };
    seedBlueprintReview('run_blueprint_risk', 2, 2);
    seedBlueprintReview('run_blueprint_stale', 2, 1);

    const riskBlueprint = await callRpc(
      server.url,
      approver.plaintextToken,
      'task.confirmBlueprint',
      { runId: 'run_blueprint_risk', expectedDecisionVersion: 0 },
      { projectId },
    );
    expect(riskBlueprint.status).toBe(403);
    expect(riskBlueprint.error?.message).toContain(
      'RISK_EXPANDED_BLUEPRINT_OWNER_REQUIRED',
    );
    const staleBlueprint = await callRpc(
      server.url,
      approver.plaintextToken,
      'task.confirmBlueprint',
      { runId: 'run_blueprint_stale', expectedDecisionVersion: 0 },
      { projectId },
    );
    expect(staleBlueprint.status).toBe(403);
    expect(staleBlueprint.error?.message).toContain(
      'RISK_EXPANDED_BLUEPRINT_OWNER_REQUIRED',
    );

    // Outer and nested project selectors cannot disagree for session procedures.
    const conflict = await callRpc(
      server.url,
      owner.plaintextToken,
      'orchestratorSession.list',
      { projectId: 'proj_other' },
      { projectId, headerProjectId: projectId },
    );
    expect(conflict.status).toBe(403);
    expect(conflict.error?.message).toContain('PROJECT_ACCESS_DENIED');
  });

  it('requires approve scope and target-bound step-up for budget and cross-boundary approvals', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'tekon-m4-g1-auth-'));
    tempDirs.push(tempDir);
    const repoPath = join(tempDir, 'repo');
    execFileSync('git', ['init', '-b', 'main', repoPath], { stdio: 'ignore' });
    const server = await createWebServer({
      projectRoot: repoPath,
      userHome: join(tempDir, 'home'),
      host: '127.0.0.1',
      port: 0,
      vite: false,
    });
    servers.push(server);
    const projectId = server.hub.defaultProjectId;
    const issuer = createOwnerLocalPrincipal();
    const operator = issueScopedToken(server.hub.hubDb, {
      label: 'Operator only',
      scopes: ['read', 'operate'],
      projectIds: [projectId],
      issuer,
    }).principal;
    const approver = issueScopedToken(server.hub.hubDb, {
      label: 'Approver',
      scopes: ['read', 'operate', 'approve'],
      projectIds: [projectId],
      issuer,
    }).principal;

    expect(() =>
      authorizePrincipalForProcedure({
        principal: operator,
        path: 'task.updateBudget',
        projectId,
        rawInput: { runId: 'run_target' },
        hasValidStepUp: true,
      }),
    ).toThrow(/SCOPE_DENIED/u);
    expect(() =>
      authorizePrincipalForProcedure({
        principal: approver,
        path: 'task.updateBudget',
        projectId,
        rawInput: { runId: 'run_target' },
      }),
    ).toThrow(/STEP_UP_REQUIRED/u);
    expect(() =>
      authorizePrincipalForProcedure({
        principal: approver,
        path: 'task.updateBudget',
        projectId,
        rawInput: { runId: 'run_target' },
        hasValidStepUp: true,
      }),
    ).not.toThrow();

    expect(() =>
      authorizePrincipalForProcedure({
        principal: approver,
        path: 'worker.approveCrossBoundary',
        projectId,
        rawInput: { jobId: 'job_target' },
      }),
    ).toThrow(/STEP_UP_REQUIRED/u);
    expect(() =>
      authorizePrincipalForProcedure({
        principal: approver,
        path: 'worker.approveCrossBoundary',
        projectId,
        rawInput: { jobId: 'job_target' },
        hasValidStepUp: true,
      }),
    ).not.toThrow();
    expect(() =>
      authorizePrincipalForProcedure({
        principal: approver,
        path: 'worker.approveCrossBoundary',
        projectId: 'another-project',
        rawInput: { jobId: 'job_target' },
        hasValidStepUp: true,
      }),
    ).toThrow(/PROJECT_ACCESS_DENIED/u);
  });
});
