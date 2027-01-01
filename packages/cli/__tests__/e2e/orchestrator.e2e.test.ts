import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  createOwnerSessionPrincipal,
  migrateDatabase,
  openTekonDatabase,
} from '@tekon/core';
import { createWebServer, type RunningWebServer } from '../../../web/src/server/http.js';
import { afterEach, describe, expect, it } from 'vitest';

const CLI_BIN = resolve(import.meta.dirname, '../../dist/index.js');
const tmpDirs: string[] = [];
const servers: RunningWebServer[] = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tekon Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# CLI E2E\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  mkdirSync(join(dir, '.tekon'), { recursive: true });
  const db = openTekonDatabase({ filename: join(dir, '.tekon', 'tekon.sqlite') });
  migrateDatabase(db);
  db.close();
}

const execFileAsync = promisify(execFile);

async function runCliProc(
  args: string[],
  envExtra: Record<string, string>,
): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...envExtra },
      timeout: 15_000,
    });
    return { status: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      status: typeof e.code === 'number' ? e.code : 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
    };
  }
}

afterEach(async () => {
  for (const srv of servers.splice(0)) {
    await srv.close();
  }
  for (const d of tmpDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('M4-G2 Wave 5: Real-Process CLI E2E (`tekon orchestrator ...`)', () => {
  it('manages orchestrator tokens, enforces strict Bearer auth (no Owner fallback), executes lifecycle commands, human answer, revocation & audit verification', async () => {
    const fakeHome = makeTmp('tekon-cli-orch-home-');
    const repoPath = makeTmp('tekon-cli-orch-repo-');
    initGitRepo(repoPath);

    const server = await createWebServer({
      projectRoot: repoPath,
      port: 0,
      userHome: fakeHome,
    });
    servers.push(server);
    await server.listen();

    const projectId = server.hub.defaultProjectId;
    const ownerSession = createOwnerSessionPrincipal(server.hub.hubDb, {
      label: 'Human Owner',
      projectIds: ['*'],
    });
    const envBase = { TEKON_HOME_OVERRIDE: fakeHome };

    // Seed a dynamic Run in project DB
    const runId = 'run_cli_orch_1';
    const pApi = await server.hub.getProjectApi(projectId);
    const now = new Date().toISOString();
    pApi.db
      .prepare('insert or ignore into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)')
      .run(projectId, 'Repo', repoPath, now);
    pApi.db
      .prepare(`insert into demands (id, title, body, source, created_at) values ('dem_cli_1', 'CLI E2E', 'Build Y', 'workbench', ?)`)
      .run(now);
    pApi.db
      .prepare(
        `insert into workflow_instances (
           id, project_id, demand_id, status, kind, mode, blueprint_status,
           decision_version, planning_generation, created_at, updated_at
         ) values (?, ?, 'dem_cli_1', 'running', 'workflow', 'dynamic', 'planning', 1, 1, ?, ?)`,
      )
      .run(runId, projectId, now, now);
    pApi.db
      .prepare(`insert or ignore into phases (id, run_id, name, status, phase_order, created_at, updated_at) values ('phase_run_cli_orch_1_main', ?, 'main', 'pending', 1, ?, ?)`)
      .run(runId, now, now);

    // 1. Wildcard project '*' MUST be rejected
    const badWild = await runCliProc(
      ['orchestrator', 'token', 'create', '--label', 'bad', '--projects', '*', '--json'],
      envBase,
    );
    expect(badWild.status).not.toBe(0);

    // 2. Issue valid project-bound orchestrator token via real CLI process
    const created = await runCliProc(
      ['orchestrator', 'token', 'create', '--label', 'cli-orch', '--projects', projectId, '--ttl', '7', '--json'],
      envBase,
    );
    expect(created.status).toBe(0);
    const createdJson = JSON.parse(created.stdout) as {
      principal: { id: string; kind: string };
      token: string;
    };
    expect(createdJson.token.startsWith('tko_')).toBe(true);
    expect(createdJson.principal.kind).toBe('orchestrator');

    // 3. `orchestrator cmd status` WITHOUT token MUST fail (NEVER fall back to local Owner!)
    const noToken = await runCliProc(
      ['orchestrator', 'cmd', 'status', runId, '--hub-url', server.url, '--project', projectId],
      { ...envBase, TEKON_ORCHESTRATOR_TOKEN: '' },
    );
    expect(noToken.status).not.toBe(0);
    expect(noToken.stderr + noToken.stdout).toContain('ORCHESTRATOR_TOKEN_REQUIRED');

    // 4. `orchestrator cmd status` with Bearer token succeeds
    const st = await runCliProc(
      [
        'orchestrator',
        'cmd',
        'status',
        runId,
        '--hub-url',
        server.url,
        '--project',
        projectId,
        '--token',
        createdJson.token,
        '--key',
        'cli_stat_0001',
        '--json',
      ],
      envBase,
    );
    expect(st.status).toBe(0);
    const stJson = JSON.parse(st.stdout) as {
      replayed: boolean;
      projection: { run: { runId: string; decisionVersion: number } };
    };
    expect(stJson.replayed).toBe(false);
    expect(stJson.projection.run.runId).toBe(runId);

    // 5. `orchestrator cmd propose-blueprint` via JSON file
    const bpFile = join(fakeHome, 'bp.json');
    writeFileSync(
      bpFile,
      JSON.stringify({
        summary: 'CLI proposed plan',
        nodes: [{ id: 'n1', name: 'Arch', roleId: 'architect', docKey: 'arch', expectedDoc: 'Arch Doc' }],
      }),
      'utf8',
    );
    const prop = await runCliProc(
      [
        'orchestrator',
        'cmd',
        'propose-blueprint',
        runId,
        '--expected-version',
        '1',
        '--file',
        bpFile,
        '--hub-url',
        server.url,
        '--project',
        projectId,
        '--token',
        createdJson.token,
        '--key',
        'cli_prop_0001',
        '--json',
      ],
      envBase,
    );
    expect(prop.status).toBe(0);
    const propJson = JSON.parse(prop.stdout) as { decisionVersion: number; pauseReason: string };
    expect(propJson.decisionVersion).toBe(2);
    expect(propJson.pauseReason).toBe('blueprint_review');

    // 6. `orchestrator cmd ask` + human `orchestrator answer`
    const ask = await runCliProc(
      [
        'orchestrator',
        'cmd',
        'ask',
        runId,
        '--expected-version',
        '2',
        '--text',
        'Proceed with monolith?',
        '--options',
        'Yes,No',
        '--hub-url',
        server.url,
        '--project',
        projectId,
        '--token',
        createdJson.token,
        '--key',
        'cli_ask_0001',
        '--json',
      ],
      envBase,
    );
    expect(ask.status).toBe(0);
    const askJson = JSON.parse(ask.stdout) as { question: { id: string }; decisionVersion: number };
    expect(askJson.decisionVersion).toBe(3);

    // Verify R2-S2: help text displays approved `answer <runId> <questionId> --answer <答复>` syntax
    const helpRes = await runCliProc(['orchestrator', '--help'], envBase);
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain('answer <runId> <questionId> --answer');

    // Verify R2-S2: invalid, empty, AND whitespace --expected-version on `cmd status` fail with non-zero exit (NEVER silently become null!)
    for (const invalidVer of ['not-a-number', '', '   ']) {
      const badVer = await runCliProc(
        [
          'orchestrator',
          'cmd',
          'status',
          runId,
          '--expected-version',
          invalidVer,
          '--hub-url',
          server.url,
          '--project',
          projectId,
          '--token',
          createdJson.token,
          '--key',
          'cli_bad_ver_0001',
          '--json',
        ],
        envBase,
      );
      expect(badVer.status).not.toBe(0);
      const errJson = JSON.parse(badVer.stdout) as { ok: boolean; error: { code: string; message: string } };
      expect(errJson.ok).toBe(false);
      expect(errJson.error.code).toBe('INVALID_ARGUMENT');
      expect(errJson.error.message).toContain('expected-version');
    }

    // Verify R4-S2: network failure -> NETWORK_ERROR, missing file -> FILE_READ_ERROR (NEVER misclassified as INVALID_ARGUMENT!)
    const netFail = await runCliProc(
      [
        'orchestrator',
        'cmd',
        'status',
        runId,
        '--hub-url',
        'http://127.0.0.1:1',
        '--project',
        projectId,
        '--token',
        createdJson.token,
        '--key',
        'cli_net_err_0001',
        '--json',
      ],
      envBase,
    );
    expect(netFail.status).not.toBe(0);
    const netErrJson = JSON.parse(netFail.stdout) as { ok: boolean; error: { code: string; message: string } };
    expect(netErrJson.ok).toBe(false);
    expect(netErrJson.error.code).toBe('NETWORK_ERROR');

    const fileFail = await runCliProc(
      [
        'orchestrator',
        'cmd',
        'propose-blueprint',
        runId,
        '--file',
        join(tmpdir(), 'tekon-does-not-exist-blueprint.json'),
        '--expected-version',
        '1',
        '--hub-url',
        server.url,
        '--project',
        projectId,
        '--token',
        createdJson.token,
        '--key',
        'cli_file_err_001',
        '--json',
      ],
      envBase,
    );
    expect(fileFail.status).not.toBe(0);
    const fileErrJson = JSON.parse(fileFail.stdout) as { ok: boolean; error: { code: string; message: string } };
    expect(fileErrJson.ok).toBe(false);
    expect(fileErrJson.error.code).toBe('FILE_READ_ERROR');

    // Verify R4-S2: structured HTTP server error code preserved (401 on invalid token -> UNAUTHORIZED / HTTP_401, not INVALID_ARGUMENT)
    const authFail = await runCliProc(
      [
        'orchestrator',
        'cmd',
        'status',
        runId,
        '--hub-url',
        server.url,
        '--project',
        projectId,
        '--token',
        'tk_invalid_token_xyz',
        '--key',
        'cli_auth_err_001',
        '--json',
      ],
      envBase,
    );
    expect(authFail.status).not.toBe(0);
    const authErrJson = JSON.parse(authFail.stdout) as { ok: boolean; error: { code: string; httpStatus?: number } };
    expect(authErrJson.ok).toBe(false);
    expect(authErrJson.error.code).not.toBe('INVALID_ARGUMENT');
    expect(authErrJson.error.httpStatus).toBe(401);

    // Approved positional CLI syntax: `tekon orchestrator answer <runId> <questionId> --answer <text>`
    const ans = await runCliProc(
      [
        'orchestrator',
        'answer',
        runId,
        askJson.question.id,
        '--answer',
        'Yes, keep it simple',
        '--option',
        'Yes',
        '--expected-version',
        '3',
        '--hub-url',
        server.url,
        '--project',
        projectId,
        '--token',
        ownerSession.plaintextToken,
        '--json',
      ],
      envBase,
    );
    expect(ans.status).toBe(0);
    const ansJson = JSON.parse(ans.stdout) as { decisionVersion: number; pauseReason: string };
    expect(ansJson.decisionVersion).toBe(4);
    expect(ansJson.pauseReason).toBe('blueprint_review');

    // 7. `orchestrator cmd cancel`
    const cancel = await runCliProc(
      [
        'orchestrator',
        'cmd',
        'cancel',
        runId,
        '--expected-version',
        '4',
        '--reason',
        'Done testing',
        '--hub-url',
        server.url,
        '--project',
        projectId,
        '--token',
        createdJson.token,
        '--key',
        'cli_cancel_0001',
        '--json',
      ],
      envBase,
    );
    expect(cancel.status).toBe(0);
    const cancelJson = JSON.parse(cancel.stdout) as { status: string };
    expect(cancelJson.status).toBe('cancelled');

    // 8. Revoke token -> subsequent `cmd status` fails immediately!
    const rev = await runCliProc(
      ['orchestrator', 'token', 'revoke', createdJson.principal.id, '--json'],
      envBase,
    );
    expect(rev.status).toBe(0);
    const afterRev = await runCliProc(
      [
        'orchestrator',
        'cmd',
        'status',
        runId,
        '--hub-url',
        server.url,
        '--project',
        projectId,
        '--token',
        createdJson.token,
        '--key',
        'cli_after_rev_01',
      ],
      envBase,
    );
    expect(afterRev.status).not.toBe(0);
    expect(afterRev.stderr + afterRev.stdout).toContain('TOKEN_REVOKED');

    // 9. Verify Hub audit list & chain via CLI
    const auditVerify = await runCliProc(['orchestrator', 'audit', 'verify', '--json'], envBase);
    expect(auditVerify.status).toBe(0);
    expect((JSON.parse(auditVerify.stdout) as { valid: boolean }).valid).toBe(true);
  }, 30_000);
});
