import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import {
  addHubProject,
  createOwnerLocalPrincipal,
  createOwnerSessionPrincipal,
  issueScopedToken,
  migrateDatabase,
  openTekonDatabase,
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
  writeFileSync(join(dir, 'README.md'), '# m3 api test\n');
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
  projectId?: string,
): Promise<{ status: number; body: { result?: T; error?: { code: string; message: string } } }> {
  const resp = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-session-token': token,
      ...(projectId ? { 'x-project-id': projectId } : {}),
    },
    body: JSON.stringify({ path, input }),
  });
  return {
    status: resp.status,
    body: (await resp.json()) as { result?: T; error?: { code: string; message: string } },
  };
}

describe('M3 Web API: ACP, Container Sandbox, Multi-User RBAC, Memory, Eval, Export & Retention', () => {
  it('enforces RBAC scopes, ownerSessionOnly boundaries, cross-project isolation, and full M3 CRUD', async () => {
    const repoA = makeRepo('tekon-m3-api-a-');
    const repoB = makeRepo('tekon-m3-api-b-');
    const fakeHome = mkdtempSync(join(tmpdir(), 'tekon-m3-home-'));
    tmpDirs.push(fakeHome);

    // Seed project A DB with a completed run for export + retention tests
    mkdirSync(join(repoA, '.tekon', 'runs', 'run_m3_exp'), { recursive: true });
    writeFileSync(join(repoA, '.tekon', 'runs', 'run_m3_exp', 'spec.md'), '# Spec\nNo leaks.\n');
    const dbA = openTekonDatabase({ filename: join(repoA, '.tekon', 'tekon.sqlite') });
    migrateDatabase(dbA);
    const oldIso = new Date(Date.now() - 45 * 86_400_000).toISOString();
    dbA.prepare('insert into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)').run('pa', 'Repo A', repoA, oldIso);
    dbA.prepare('insert into demands (id, title, body, created_at) values (?, ?, ?, ?)').run('da', 'M3 Demand', 'Body', oldIso);
    dbA.prepare('insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at) values (?, ?, ?, ?, ?, ?)').run(
      'run_m3_exp',
      'pa',
      'da',
      'passed',
      oldIso,
      oldIso,
    );
    dbA.close();

    const server = await createWebServer({
      projectRoot: repoA,
      port: 0,
      userHome: fakeHome,
      env: { ...process.env, TEKON_INCLUDE_MOCK: '1' },
    });
    runningServers.push(server);
    await server.listen();

    const ownerToken = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'Owner M3 Test',
    }).plaintextToken;
    const ownerLocal = createOwnerLocalPrincipal();
    const projB = addHubProject(
      server.hub.hubDb,
      { repoPath: repoB, name: 'Repo B' },
      { principalId: ownerLocal.id, principalKind: ownerLocal.kind },
    );
    const projAId = server.hub.defaultProjectId;

    // 1. ACP list & Sandbox preflight
    const acpList = await rpcCall<{ specs: Array<{ id: string }> }>(server.url, ownerToken, 'acp.list');
    expect(acpList.status).toBe(200);
    expect(acpList.body.result?.specs.some((s) => s.id === 'agy-acp')).toBe(true);

    const sandboxPre = await rpcCall<{ preflight: { runtimes: unknown[] } }>(
      server.url,
      ownerToken,
      'sandbox.preflight',
    );
    expect(sandboxPre.status).toBe(200);
    expect(sandboxPre.body.result?.preflight.runtimes).toHaveLength(3);

    // 2. Multi-user RBAC lifecycle via HTTP RPC
    const createdUser = await rpcCall<{ user: { id: string; username: string; globalRole: string } }>(
      server.url,
      ownerToken,
      'user.create',
      { username: 'bob', displayName: 'Bob Lin', globalRole: 'viewer' },
    );
    expect(createdUser.status).toBe(200);
    const bobId = createdUser.body.result!.user.id;

    // Issue viewer token for Bob on Project A
    const bobViewerTok = await rpcCall<{ plaintextToken: string; effectiveRole: string }>(
      server.url,
      ownerToken,
      'user.issueToken',
      { userId: bobId, projectIds: [projAId] },
    );
    expect(bobViewerTok.status).toBe(200);
    expect(bobViewerTok.body.result?.effectiveRole).toBe('viewer');
    const viewerJwt = bobViewerTok.body.result!.plaintextToken;

    // Viewer can read memory.list on Project A, CANNOT write memory.add, CANNOT access Project B!
    const viewerRead = await rpcCall(server.url, viewerJwt, 'memory.list', { projectId: projAId }, projAId);
    expect(viewerRead.status).toBe(200);
    const viewerWrite = await rpcCall(
      server.url,
      viewerJwt,
      'memory.add',
      { projectId: projAId, category: 'convention', title: 'X', content: 'Y' },
      projAId,
    );
    expect(viewerWrite.status).toBe(403);
    const viewerCrossProj = await rpcCall(
      server.url,
      viewerJwt,
      'memory.list',
      { projectId: projB.id },
      projAId,
    );
    expect(viewerCrossProj.status).toBe(403);

    // Non-owner scoped admin token MUST be rejected on ownerSessionOnly M3 actions!
    const scopedAdminTok = issueScopedToken(server.hub.hubDb, {
      label: 'Scoped Admin',
      scopes: ['read', 'operate', 'approve', 'admin'],
      projectIds: [projAId],
      issuer: ownerLocal,
    }).plaintextToken;
    for (const [proc, payload] of [
      ['acp.probe', { specId: 'agy-acp' }],
      ['user.create', { username: 'eve', displayName: 'Eve', globalRole: 'viewer' }],
      ['user.disable', { userId: bobId }],
      ['export.runBundle', { projectId: projAId, runId: 'run_m3_exp', outDir: join(fakeHome, 'x') }],
      ['retention.apply', { projectId: projAId, maxAgeDays: 1, keepMinRuns: 1, apply: true }],
    ] as const) {
      const denied = await rpcCall(server.url, scopedAdminTok, proc, payload, projAId);
      expect(denied.status).toBe(403);
    }

    // Grant Bob operator on Project A -> new token CAN add memory!
    const granted = await rpcCall(server.url, ownerToken, 'user.grantProjectRole', {
      userId: bobId,
      projectId: projAId,
      role: 'operator',
    });
    expect(granted.status).toBe(200);
    const bobOpTok = await rpcCall<{ plaintextToken: string; effectiveRole: string }>(
      server.url,
      ownerToken,
      'user.issueToken',
      { userId: bobId, projectIds: [projAId] },
    );
    expect(bobOpTok.body.result?.effectiveRole).toBe('operator');
    const opToken = bobOpTok.body.result!.plaintextToken;

    const memAdded = await rpcCall<{ entry: { id: string; pinned: boolean } }>(
      server.url,
      opToken,
      'memory.add',
      {
        projectId: projAId,
        category: 'architecture',
        title: 'Hub Auth Boundary',
        content: 'All Hub mutations must check ownerSessionOnly when touching host FS.',
        pinned: true,
      },
      projAId,
    );
    expect(memAdded.status).toBe(200);
    const memId = memAdded.body.result!.entry.id;

    // Secret rejection in memory.add
    const memSecret = await rpcCall(
      server.url,
      opToken,
      'memory.add',
      {
        projectId: projAId,
        category: 'pitfall',
        title: 'Leak',
        content: 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234',
      },
      projAId,
    );
    expect(memSecret.status).toBe(400);

    // Toggle pin & remove
    const memPin = await rpcCall<{ entry: { pinned: boolean } }>(
      server.url,
      opToken,
      'memory.togglePin',
      { projectId: projAId, id: memId },
      projAId,
    );
    expect(memPin.status).toBe(200);
    expect(memPin.body.result?.entry.pinned).toBe(false);

    // Disable Bob -> his operator token IMMEDIATELY fails with 401!
    const disabled = await rpcCall<{ revokedPrincipals: number }>(
      server.url,
      ownerToken,
      'user.disable',
      { userId: bobId },
    );
    expect(disabled.status).toBe(200);
    expect(disabled.body.result?.revokedPrincipals).toBeGreaterThanOrEqual(2);
    const afterDisable = await rpcCall(server.url, opToken, 'memory.list', { projectId: projAId }, projAId);
    expect(afterDisable.status).toBe(401);

    // 3. Eval recommender, Export & Verify, Retention Plan
    const evalRec = await rpcCall<{ report: { totalAttemptsAnalyzed: number } }>(
      server.url,
      ownerToken,
      'eval.recommendModels',
      { projectId: projAId },
      projAId,
    );
    expect(evalRec.status).toBe(200);
    expect(evalRec.body.result?.report.totalAttemptsAnalyzed).toBe(0);

    const exportDir = join(mkdtempSync(join(tmpdir(), 'tekon-m3-exp-')), 'bundle');
    tmpDirs.push(join(exportDir, '..'));
    const expRes = await rpcCall<{ result: { outDir: string } }>(
      server.url,
      ownerToken,
      'export.runBundle',
      { projectId: projAId, runId: 'run_m3_exp', outDir: exportDir },
      projAId,
    );
    expect(expRes.status).toBe(200);

    const verifyRes = await rpcCall<{ verification: { valid: boolean; runId: string } }>(
      server.url,
      ownerToken,
      'export.verifyBundle',
      { bundleDir: exportDir },
    );
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.result?.verification.valid).toBe(true);
    expect(verifyRes.body.result?.verification.runId).toBe('run_m3_exp');

    const retPlan = await rpcCall<{ plan: { protectedRuns: unknown[] } }>(
      server.url,
      ownerToken,
      'retention.plan',
      { projectId: projAId, maxAgeDays: 30, keepMinRuns: 1 },
      projAId,
    );
    expect(retPlan.status).toBe(200);
    expect(retPlan.body.result?.plan.protectedRuns.length).toBeGreaterThanOrEqual(1);

    // SF-5: Verify non-default project (Project B) routing via `x-project-id` keeps memories isolated from Project A!
    const memB = await rpcCall<{ entry: { id: string } }>(
      server.url,
      ownerToken,
      'memory.add',
      {
        category: 'decision',
        title: 'Repo B Only Decision',
        content: 'Isolated in Project B database.',
        pinned: true,
      },
      projB.id,
    );
    expect(memB.status).toBe(200);
    const listB = await rpcCall<{ entries: Array<{ title: string }> }>(
      server.url,
      ownerToken,
      'memory.list',
      {},
      projB.id,
    );
    expect(listB.status).toBe(200);
    expect(listB.body.result?.entries.some((e) => e.title === 'Repo B Only Decision')).toBe(true);
    const listA = await rpcCall<{ entries: Array<{ title: string }> }>(
      server.url,
      ownerToken,
      'memory.list',
      {},
      projAId,
    );
    expect(listA.status).toBe(200);
    expect(listA.body.result?.entries.some((e) => e.title === 'Repo B Only Decision')).toBe(false);

    // R2-6: Verify `task.steer` rejects ambiguous parallel running nodes when `nodeId` is omitted and succeeds when `nodeId` is passed!
    const parDb = openTekonDatabase({ filename: join(repoA, '.tekon', 'tekon.sqlite') });
    migrateDatabase(parDb);
    const parNow = new Date().toISOString();
    parDb.prepare("insert into demands (id, title, body, source, created_at) values ('d_par', 'Parallel', 'Body', 'workbench', ?)").run(parNow);
    parDb.prepare("insert into workspaces (id, root, created_at) values ('ws_par', ?, ?)").run(repoA, parNow);
    parDb.prepare(
      "insert into workflow_instances (id, project_id, demand_id, status, kind, mode, created_at, updated_at) values ('run_par_steer', 'pa', 'd_par', 'running', 'workbench', 'static', ?, ?)",
    ).run(parNow, parNow);
    parDb.prepare(
      "insert into sessions (id, workspace_id, profile, status, run_id, created_at, updated_at) values ('sess_par', 'ws_par', 'workbench', 'running', 'run_par_steer', ?, ?)",
    ).run(parNow, parNow);
    parDb.prepare(
      "insert into nodes (id, run_id, role, name, status, gates, dependencies, node_order, created_at, updated_at) values ('n_par_1', 'run_par_steer', 'developer', 'Dev 1', 'running', '[]', '[]', 0, ?, ?)",
    ).run(parNow, parNow);
    parDb.prepare(
      "insert into nodes (id, run_id, role, name, status, gates, dependencies, node_order, created_at, updated_at) values ('n_par_2', 'run_par_steer', 'reviewer', 'Rev 2', 'running', '[]', '[]', 1, ?, ?)",
    ).run(parNow, parNow);
    parDb.prepare(
      "insert into nodes (id, run_id, role, name, status, gates, dependencies, node_order, created_at, updated_at) values ('n_par_3', 'run_par_steer', 'designer', 'Summary', 'pending', '[]', '[]', 2, ?, ?)",
    ).run(parNow, parNow);
    parDb.close();

    const ambigSteer = await rpcCall(
      server.url,
      ownerToken,
      'task.steer',
      { runId: 'run_par_steer', note: 'focus on security' },
      projAId,
    );
    expect(ambigSteer.status).toBe(400);
    expect(ambigSteer.body.error?.message).toContain('STEER_NODE_REQUIRED');

    // R3-3: Explicit nodeId targeting a pending (non-running) node MUST be rejected!
    const nonRunningSteer = await rpcCall(
      server.url,
      ownerToken,
      'task.steer',
      { runId: 'run_par_steer', note: 'focus on security', nodeId: 'n_par_3' },
      projAId,
    );
    expect(nonRunningSteer.status).toBe(400);
    expect(nonRunningSteer.body.error?.message).toContain('STEER_NODE_NOT_RUNNING');

    // R3-3: Explicit nodeId targeting a running node without an active live-steer handler MUST fail
    // with STEER_LIVE_UNSUPPORTED instead of silently widening to a global run-wide queue!
    const targetedNoLive = await rpcCall(
      server.url,
      ownerToken,
      'task.steer',
      { runId: 'run_par_steer', note: 'focus on security', nodeId: 'n_par_1' },
      projAId,
    );
    expect(targetedNoLive.status).toBe(400);
    expect(targetedNoLive.body.error?.message).toContain('STEER_LIVE_UNSUPPORTED');

    // R4-3: Whitespace-only nodeId MUST be rejected cleanly!
    const blankNodeSteer = await rpcCall(
      server.url,
      ownerToken,
      'task.steer',
      { runId: 'run_par_steer', note: 'focus on security', nodeId: '   ' },
      projAId,
    );
    expect(blankNodeSteer.status).toBe(400);
    expect(blankNodeSteer.body.error?.message).toContain('STEER_NODE_INVALID');

    // Verify ZERO constraints leaked into task_context_entries!
    const verifyDb = openTekonDatabase({ filename: join(repoA, '.tekon', 'tekon.sqlite') });
    const leaked = verifyDb
      .prepare("select count(*) as cnt from task_context_entries where run_id = 'run_par_steer'")
      .get() as { cnt: number };
    verifyDb.close();
    expect(leaked.cnt).toBe(0);
  });
});
