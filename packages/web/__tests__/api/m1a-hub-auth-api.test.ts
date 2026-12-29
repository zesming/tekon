import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import {
  createOwnerSessionPrincipal,
  migrateDatabase,
  openTekonDatabase,
} from '@tekon/core';

import { createWebServer, type RunningWebServer } from '../../src/server/http.js';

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
  writeFileSync(
    join(dir, '.tekon', 'web-session.json'),
    JSON.stringify({ token: 'legacy-token-repo-a-1234567890' }),
    'utf8',
  );
}

describe('M1a Web Hub Auth & Multi-Project Isolation (C-01)', () => {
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

  it('rejects query-string tokens (400), enforces scope/project isolation, blocks escape.open for issued tokens, and supports multi-repo switching & hub ping', async () => {
    const fakeHome = makeTmp('tekon-web-home-');
    const repoA = makeTmp('tekon-web-repo-a-');
    const repoB = makeTmp('tekon-web-repo-b-');
    initGitRepo(repoA);
    initGitRepo(repoB);

    const server = await createWebServer({
      projectRoot: repoA,
      port: 0,
      userHome: fakeHome,
    });
    servers.push(server);
    await server.listen();

    // 1) GET /api/hub/ping works without auth
    const pingRes = await fetch(`${server.url}/api/hub/ping`);
    expect(pingRes.status).toBe(200);
    const pingBody = (await pingRes.json()) as { ok: boolean };
    expect(pingBody.ok).toBe(true);

    // 2) C-01: Query-string token MUST be rejected with 400 on RPC & SSE!
    const qsRpc = await fetch(`${server.url}/api/rpc?token=legacy-token-repo-a-1234567890`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'hub.listProjects' }),
    });
    expect(qsRpc.status).toBe(400);

    const qsSse = await fetch(`${server.url}/api/sessions/s1/events?token=abc`);
    expect(qsSse.status).toBe(400);

    // Create a Hub Owner Session token (can access all repos '*')
    const ownerSession = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'Owner UI',
      projectIds: ['*'],
    });

    const rpc = async (
      path: string,
      input: unknown,
      token: string,
      projectId?: string,
    ) => {
      const res = await fetch(`${server.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          ...(projectId ? { 'x-project-id': projectId } : {}),
        },
        body: JSON.stringify({ path, input }),
      });
      return { status: res.status, body: (await res.json()) as any };
    };

    // 3) Owner registers repoB via hub.addProject
    const addRes = await rpc(
      'hub.addProject',
      { repoPath: repoB, name: 'Repo B' },
      ownerSession.plaintextToken,
    );
    expect(addRes.status).toBe(200);
    const projectBId = addRes.body.result.project.id as string;

    // 4) Legacy repoA session token is strictly pinned to repoA -> CANNOT access repoB,
    // CANNOT add Hub projects (MF-01), and CANNOT save global roles (MF-02)!
    const crossRepoLegacy = await rpc(
      'task.list',
      {},
      'legacy-token-repo-a-1234567890',
      projectBId,
    );
    expect(crossRepoLegacy.status).toBe(403);

    const legacyAddProj = await rpc(
      'hub.addProject',
      { repoPath: repoB, name: 'Unauthorized' },
      'legacy-token-repo-a-1234567890',
    );
    expect(legacyAddProj.status).toBe(403);

    const legacyGlobalRole = await rpc(
      'role.save',
      {
        id: 'evil-global',
        scope: 'global',
        systemPrompt: 'should be blocked',
      },
      'legacy-token-repo-a-1234567890',
    );
    expect(legacyGlobalRole.status).toBe(403);

    // MF-04: Anonymous read-only RPC cannot target another Hub project!
    const anonCrossProj = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-project-id': projectBId,
      },
      body: JSON.stringify({ path: 'project.overview' }),
    });
    expect(anonCrossProj.status).toBe(401);

    // Owner CAN access repoB tasks & workspace info
    const ownerRepoB = await rpc(
      'task.list',
      {},
      ownerSession.plaintextToken,
      projectBId,
    );
    expect(ownerRepoB.status).toBe(200);
    expect(ownerRepoB.body.result.workspace.path).toContain(repoB.slice(-12));

    // 5) Issue a read+operate scoped token limited to repoA -> blocked on escape.open (ownerSessionOnly) and repoB!
    const issued = await rpc(
      'token.create',
      {
        label: 'Limited Token',
        scopes: ['read', 'operate'],
        projectIds: [server.hub.defaultProjectId],
        ttlDays: 7,
      },
      ownerSession.plaintextToken,
    );
    expect(issued.status).toBe(200);
    const scopedToken = issued.body.result.plaintextToken as string;
    const scopedPrincipalId = issued.body.result.principal.id as string;

    // Scoped token can read repoA
    const readA = await rpc('task.list', {}, scopedToken, server.hub.defaultProjectId);
    expect(readA.status).toBe(200);

    // Scoped token CANNOT call escape.open (ownerSessionOnly)
    const escRes = await rpc(
      'escape.open',
      { runId: 'run_any', target: 'ide' },
      scopedToken,
      server.hub.defaultProjectId,
    );
    expect(escRes.status).toBe(403);

    // Scoped token CANNOT approve checkpoint (missing 'approve' scope)
    const appRes = await rpc(
      'task.approveCheckpoint',
      { runId: 'run_any' },
      scopedToken,
      server.hub.defaultProjectId,
    );
    expect(appRes.status).toBe(403);

    // Scoped token CANNOT read repoB
    const readB = await rpc('task.list', {}, scopedToken, projectBId);
    expect(readB.status).toBe(403);

    // 6) Revoking token immediately returns 401
    const revRes = await rpc(
      'token.revoke',
      { principalId: scopedPrincipalId },
      ownerSession.plaintextToken,
    );
    expect(revRes.status).toBe(200);
    const afterRevoke = await rpc('task.list', {}, scopedToken, server.hub.defaultProjectId);
    expect(afterRevoke.status).toBe(401);

    // 7) Failover circuit breaker & L1 Tool RPCs work cleanly
    server.hub.circuitBreaker.trip({
      driver: 'agy',
      model: 'gemini-4-neon-high',
      reason: 'rate-limited',
    });
    const cbList = await rpc('failover.listCircuitBreakers', undefined, ownerSession.plaintextToken);
    expect(cbList.status).toBe(200);
    expect(cbList.body.result.entries).toHaveLength(1);

    const cbReset = await rpc(
      'failover.resetCircuitBreaker',
      { driver: 'agy', model: 'gemini-4-neon-high' },
      ownerSession.plaintextToken,
    );
    expect(cbReset.status).toBe(200);
    expect(cbReset.body.result.resetCount).toBe(1);

    // 8) MF-04: ALL project/role data RPCs MUST reject anonymous requests even on default project!
    for (const [procPath, procInput] of [
      ['role.get', { id: 'coder' }],
      ['role.list', undefined],
      ['project.list', undefined],
      ['project.overview', undefined],
      ['project.detail', { projectId: server.hub.defaultProjectId }],
    ] as const) {
      const anonRes = await fetch(`${server.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          procInput === undefined ? { path: procPath } : { path: procPath, input: procInput },
        ),
      });
      expect(anonRes.status, `anonymous ${procPath} must be 401`).toBe(401);
    }
    const anonHealth = await fetch(`${server.url}/api/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'project.health', input: {} }),
    });
    expect(anonHealth.status).toBe(200);
    const authedRoleGet = await rpc('role.get', { id: 'coder' }, ownerSession.plaintextToken);
    expect(authedRoleGet.status).toBe(200);
  });
});
