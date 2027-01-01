import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createOwnerLocalPrincipal,
  createOwnerSessionPrincipal,
  createWorkerEnrollment,
  listRunQuestionsSync,
  migrateDatabase,
  openTekonDatabase,
  redeemWorkerEnrollment,
  revokeHubPrincipal,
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
  if (opts.projectId) headers['x-tekon-project'] = opts.projectId;
  const res = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ path, input }),
  });
  const body = (await res.json()) as { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } };
  return { status: res.status, body };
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

  it('enforces Owner explicit principal binding, auto-reassigns transient remote failure to healthy alternate worker, escalates deterministic failure to askHuman, and stops immediately upon principal revocation', async () => {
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
    const orchPrincipalId = (issued.body.data!.principal as { id: string }).id;

    const okSettings = await rpcCall(
      server.url,
      'hub.updateSettings',
      { autoOrchestratorEnabled: true, autoOrchestratorPrincipalId: orchPrincipalId },
      ownerAuth,
    );
    expect(okSettings.body.ok).toBe(true);

    // 3. Register two online workers (wrk_a and wrk_b) in Hub DB
    const ownerLocal = createOwnerLocalPrincipal();
    const makeWorkerCaps = () => ({
      capabilities: {
        executors: ['codex'],
        models: {},
        tools: ['git'],
        capabilities: [],
        hasGui: false,
        computerUse: false,
        labels: ['fast'],
        executorAuth: { codex: 'authenticated' as const },
        protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
      },
      policySummary: {
        readOnly: false,
        maxConcurrency: 2,
        allowedExecutors: ['codex'],
        sandboxMode: 'host-process' as const,
        allowedProjectCount: 1,
        allowsAllProjects: true,
      },
    });
    const enrA = createWorkerEnrollment(server.hub.hubDb, {
      label: 'worker-a',
      trustZone: 'lan',
      issuer: ownerLocal,
    });
    const wrkA = redeemWorkerEnrollment(server.hub.hubDb, {
      code: enrA.enrollmentCode,
      name: 'worker-a',
      os: 'linux',
      arch: 'x64',
      hostname: 'host-a',
      userHome,
      ...makeWorkerCaps(),
    });
    const enrB = createWorkerEnrollment(server.hub.hubDb, {
      label: 'worker-b',
      trustZone: 'lan',
      issuer: ownerLocal,
    });
    const wrkB = redeemWorkerEnrollment(server.hub.hubDb, {
      code: enrB.enrollmentCode,
      name: 'worker-b',
      os: 'linux',
      arch: 'x64',
      hostname: 'host-b',
      userHome,
      ...makeWorkerCaps(),
    });

    const api = await server.hub.getProjectApi(projectId);
    const now = new Date().toISOString();

    // 4. Inject a transient failure (rate-limited) on wrk_a -> wakeup MUST auto-reassign to wrk_b!
    const runTransient = 'run_g3_transient';
    api.db
      .prepare('insert or ignore into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)')
      .run(projectId, 'Repo', repoPath, now);
    api.db
      .prepare(`insert into demands (id, title, body, source, created_at) values (?, 'Transient', 'Body', 'workbench', ?)`)
      .run(`dem_${runTransient}`, now);
    api.db
      .prepare(
        `insert into workflow_instances (
           id, project_id, demand_id, status, kind, mode,
           blueprint_status, decision_version, planning_generation, created_at, updated_at
         ) values (?, ?, ?, 'failed', 'workflow', 'dynamic', 'locked', 2, 1, ?, ?)`,
      )
      .run(runTransient, projectId, `dem_${runTransient}`, now, now);
    api.db
      .prepare(`insert into phases (id, run_id, name, status, phase_order, created_at, updated_at) values (?, ?, 'main', 'failed', 0, ?, ?)`)
      .run(`phase_${runTransient}_main`, runTransient, now, now);
    api.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, role, status, workspace, inputs, outputs, gates, dependencies,
           node_order, name, resolved_driver, resolved_model, resolved_effort,
           placement_json, attempt_generation, last_diagnostic_code, created_at, updated_at
         ) values (?, ?, ?, 'coder', 'failed', 'worktree', '[]', '[]', '[]', '[]',
           0, 'Build', 'codex', 'gpt-5', 'medium',
           ?, 1, 'rate-limited', ?, ?)`,
      )
      .run(
        `${runTransient}_n1`,
        runTransient,
        `phase_${runTransient}_main`,
        JSON.stringify({ mode: 'prefer' }),
        now,
        now,
      );
    api.db
      .prepare(
        `insert into execution_attempts (
           id, run_id, node_id, kind, role_id, attempt_generation, status,
           driver, placement_kind, worker_id, diagnostic_code, started_at, completed_at
         ) values (?, ?, ?, 'node', 'coder', 1, 'failed', 'codex', 'worker', ?, 'rate-limited', ?, ?)`,
      )
      .run(`att_${runTransient}_1`, runTransient, `${runTransient}_n1`, wrkA.worker.id, now, now);

    const wakeTransient = await server.hub.triggerOrchestratorWakeup(
      projectId,
      runTransient,
      'test_transient_failure',
    );
    expect(wakeTransient.action).toBe('auto_reassigned');
    expect(wakeTransient.targetWorkerId).toBe(wrkB.worker.id);

    const nodeAfterReassign = api.db
      .prepare('select attempt_generation, ephemeral_placement_override_json from nodes where id = ?')
      .get(`${runTransient}_n1`) as {
      attempt_generation: number;
      ephemeral_placement_override_json: string | null;
    };
    expect(nodeAfterReassign.attempt_generation).toBe(2);
    expect(JSON.parse(nodeAfterReassign.ephemeral_placement_override_json ?? '{}')).toMatchObject({
      mode: 'prefer',
      workerId: wrkB.worker.id,
    });

    // 5. Inject a deterministic failure (not-authenticated) -> wakeup MUST NOT reassign/retry, MUST askHuman!
    const runDet = 'run_g3_deterministic';
    api.db
      .prepare(`insert into demands (id, title, body, source, created_at) values (?, 'Deterministic', 'Body', 'workbench', ?)`)
      .run(`dem_${runDet}`, now);
    api.db
      .prepare(
        `insert into workflow_instances (
           id, project_id, demand_id, status, kind, mode,
           blueprint_status, decision_version, planning_generation, created_at, updated_at
         ) values (?, ?, ?, 'failed', 'workflow', 'dynamic', 'locked', 2, 1, ?, ?)`,
      )
      .run(runDet, projectId, `dem_${runDet}`, now, now);
    api.db
      .prepare(`insert into phases (id, run_id, name, status, phase_order, created_at, updated_at) values (?, ?, 'main', 'failed', 0, ?, ?)`)
      .run(`phase_${runDet}_main`, runDet, now, now);
    api.db
      .prepare(
        `insert into nodes (
           id, run_id, phase_id, role, status, workspace, inputs, outputs, gates, dependencies,
           node_order, name, resolved_driver, resolved_model, resolved_effort,
           placement_json, attempt_generation, last_diagnostic_code, created_at, updated_at
         ) values (?, ?, ?, 'coder', 'failed', 'worktree', '[]', '[]', '[]', '[]',
           0, 'AuthTask', 'codex', 'gpt-5', 'medium',
           ?, 1, 'not-authenticated', ?, ?)`,
      )
      .run(
        `${runDet}_n1`,
        runDet,
        `phase_${runDet}_main`,
        JSON.stringify({ mode: 'prefer' }),
        now,
        now,
      );
    api.db
      .prepare(
        `insert into execution_attempts (
           id, run_id, node_id, kind, role_id, attempt_generation, status,
           driver, placement_kind, worker_id, diagnostic_code, started_at, completed_at
         ) values (?, ?, ?, 'node', 'coder', 1, 'failed', 'codex', 'worker', ?, 'not-authenticated', ?, ?)`,
      )
      .run(`att_${runDet}_1`, runDet, `${runDet}_n1`, wrkA.worker.id, now, now);

    const wakeDet = await server.hub.triggerOrchestratorWakeup(
      projectId,
      runDet,
      'test_deterministic_failure',
    );
    expect(wakeDet.action).toBe('escalated_to_human');
    expect(wakeDet.questionId).toBeTruthy();

    const detNodeRow = api.db
      .prepare('select attempt_generation from nodes where id = ?')
      .get(`${runDet}_n1`) as { attempt_generation: number };
    expect(detNodeRow.attempt_generation).toBe(1); // NEVER retried or reassigned!

    const detWf = api.db
      .prepare('select status, pause_reason from workflow_instances where id = ?')
      .get(runDet) as { status: string; pause_reason: string | null };
    expect(detWf.status).toBe('paused');
    expect(detWf.pause_reason).toBe('awaiting_human_answer');
    expect(listRunQuestionsSync(api.db, runDet).items.filter((q) => q.status === 'open')).toHaveLength(1);

    // 6. Revoking the bound orchestrator principal IMMEDIATELY disables auto-orchestration!
    revokeHubPrincipal(server.hub.hubDb, orchPrincipalId, ownerLocal);
    const wakeAfterRevoke = await server.hub.triggerOrchestratorWakeup(
      projectId,
      runDet,
      'after_revoke',
    );
    expect(wakeAfterRevoke.action).toBe('skipped_unauthorized');
  });
});
