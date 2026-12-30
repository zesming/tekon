import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  appendAuditEventTxn,
  migrateDatabase,
  openTekonDatabase,
  verifyRunAuditChainSync,
} from '@tekon/core';
import { afterEach, describe, expect, it } from 'vitest';

const CLI_BIN = resolve(import.meta.dirname, '../../dist/index.js');
const tmpDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function runCliProc(
  args: string[],
  envExtra: Record<string, string>,
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...envExtra },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
    };
  }
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('M3 CLI E2E: user, memory, eval recommend, export, retention', () => {
  it('runs real-process user RBAC commands end-to-end', () => {
    const fakeHome = makeTmp('tekon-m3-cli-home-');
    const env = { TEKON_HOME_OVERRIDE: fakeHome };

    const create = runCliProc(['user', 'create', 'alice', '--name', 'Alice', '--role', 'viewer', '--json'], env);
    expect(create.status).toBe(0);
    const created = JSON.parse(create.stdout) as { user: { id: string; username: string } };
    expect(created.user.username).toBe('alice');

    const grant = runCliProc(['user', 'grant', 'alice', '--project', 'proj_demo', '--role', 'maintainer', '--json'], env);
    expect(grant.status).toBe(0);

    const tok = runCliProc(['user', 'token-create', 'alice', '--projects', 'proj_demo', '--json'], env);
    expect(tok.status).toBe(0);
    const tokJson = JSON.parse(tok.stdout) as { effectiveRole: string; plaintextToken: string };
    expect(tokJson.effectiveRole).toBe('maintainer');
    expect(tokJson.plaintextToken.startsWith('tkn_hub_')).toBe(true);

    const list = runCliProc(['user', 'list', '--json'], env);
    expect(list.status).toBe(0);
    expect(JSON.parse(list.stdout).users).toHaveLength(1);

    const disable = runCliProc(['user', 'disable', 'alice', '--json'], env);
    expect(disable.status).toBe(0);
    expect(JSON.parse(disable.stdout).revokedPrincipals).toBe(1);
  }, 30_000);

  it('runs real-process memory, eval recommend, export + verify, and retention commands end-to-end', () => {
    const repo = makeTmp('tekon-m3-cli-repo-');
    const fakeHome = makeTmp('tekon-m3-cli-home2-');
    const env = { TEKON_HOME_OVERRIDE: fakeHome };

    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    const initRes = runCliProc(['init', '--repo', repo], env);
    expect(initRes.status).toBe(0);

    // 1. Project Memory CLI
    const memAdd = runCliProc(
      ['memory', 'add', '--repo', repo, '--category', 'architecture', '--title', 'IPC Boundary', '--content', 'Use JSON-RPC 2.0 NDJSON over stdio.', '--pin', '--json'],
      env,
    );
    expect(memAdd.status).toBe(0);
    const memId = (JSON.parse(memAdd.stdout) as { entry: { id: string } }).entry.id;

    // Secret rejected cleanly
    const memBad = runCliProc(
      ['memory', 'add', '--repo', repo, '--category', 'pitfall', '--title', 'Bad', '--content', 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234'],
      env,
    );
    expect(memBad.status).toBe(1);
    expect(memBad.stderr).toContain('MEMORY_SECRET_DETECTED');

    const memList = runCliProc(['memory', 'list', '--repo', repo, '--json'], env);
    expect(memList.status).toBe(0);
    expect(JSON.parse(memList.stdout).entries).toHaveLength(1);

    const memUnpin = runCliProc(['memory', 'pin', memId, '--unpin', '--repo', repo, '--json'], env);
    expect(memUnpin.status).toBe(0);
    expect(JSON.parse(memUnpin.stdout).entry.pinned).toBe(false);

    const memRemove = runCliProc(['memory', 'remove', memId, '--repo', repo, '--json'], env);
    expect(memRemove.status).toBe(0);

    // 2. Seed two runs + execution_attempts for eval recommend, export, and retention
    mkdirSync(join(repo, '.tekon', 'runs', 'run_cli_old'), { recursive: true });
    mkdirSync(join(repo, '.tekon', 'runs', 'run_cli_new'), { recursive: true });
    writeFileSync(join(repo, '.tekon', 'runs', 'run_cli_old', 'notes.md'), 'Old run artifact\n');
    writeFileSync(join(repo, '.tekon', 'runs', 'run_cli_new', 'notes.md'), 'New run artifact\n');

    const db = openTekonDatabase({ filename: join(repo, '.tekon', 'tekon.sqlite') });
    migrateDatabase(db);
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 40 * 86_400_000).toISOString();
    db.prepare('insert into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)').run('p_cli', 'cli', repo, oldIso);
    db.prepare('insert into demands (id, title, body, created_at) values (?, ?, ?, ?)').run('d_cli', 'CLI Demand', 'Body', oldIso);
    db.prepare('insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at) values (?, ?, ?, ?, ?, ?)').run(
      'run_cli_old', 'p_cli', 'd_cli', 'passed', oldIso, oldIso,
    );
    db.prepare('insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at) values (?, ?, ?, ?, ?, ?)').run(
      'run_cli_new', 'p_cli', 'd_cli', 'passed', nowIso, nowIso,
    );
    db.prepare(
      `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, model, duration_ms, started_at)
       values ('att_cli_1', 'run_cli_new', 'n1', 'node', 'developer', 1, 'passed', 'agy', 'gemini-4-neon', 900, ?)`,
    ).run(nowIso);
    db.transaction(() => {
      appendAuditEventTxn(db, { runId: 'run_cli_old', type: 'run.passed', payload: { ok: true } });
    }).immediate();
    db.close();

    // Eval recommend
    const evalRec = runCliProc(['eval', 'recommend', '--repo', repo, '--role', 'developer', '--json'], env);
    expect(evalRec.status).toBe(0);
    const recJson = JSON.parse(evalRec.stdout) as { recommendations: Array<{ driver: string; model: string }> };
    expect(recJson.recommendations[0]?.model).toBe('gemini-4-neon');

    // Export + Verify
    const exportDir = join(makeTmp('tekon-m3-cli-exp-'), 'run-bundle');
    const expRes = runCliProc(['export', 'run_cli_old', '--out', exportDir, '--repo', repo, '--json'], env);
    expect(expRes.status).toBe(0);
    const verRes = runCliProc(['export', 'verify', exportDir, '--json'], env);
    expect(verRes.status).toBe(0);
    expect(JSON.parse(verRes.stdout).valid).toBe(true);

    // Tamper fails verify with exit code 1
    writeFileSync(join(exportDir, 'README.md'), 'tampered');
    const verTamper = runCliProc(['export', 'verify', exportDir, '--json'], env);
    expect(verTamper.status).toBe(1);

    // Retention status & apply
    const retStatus = runCliProc(['retention', 'status', '--repo', repo, '--days', '30', '--keep', '1', '--json'], env);
    expect(retStatus.status).toBe(0);
    expect(JSON.parse(retStatus.stdout).plan.eligibleRuns.map((r: { runId: string }) => r.runId)).toEqual(['run_cli_old']);

    const retApply = runCliProc(['retention', 'apply', '--repo', repo, '--days', '30', '--keep', '1', '--apply', '--json'], env);
    expect(retApply.status).toBe(0);
    expect(JSON.parse(retApply.stdout).purgedRunIds).toEqual(['run_cli_old']);
    expect(existsSync(join(repo, '.tekon', 'runs', 'run_cli_old'))).toBe(false);
    expect(existsSync(join(repo, '.tekon', 'runs', 'run_cli_new'))).toBe(true);

    // Audit chain still valid after purge!
    const dbCheck = openTekonDatabase({ filename: join(repo, '.tekon', 'tekon.sqlite') });
    try {
      expect(verifyRunAuditChainSync(dbCheck, 'run_cli_old').valid).toBe(true);
    } finally {
      dbCheck.close();
    }
  }, 30_000);

  it('executes CLI cleanly when invoked through a symlinked entrypoint path (e.g. Linux symlinked /home or global bin)', () => {
    const linkDir = makeTmp('tekon-cli-symlink-');
    const linkPath = join(linkDir, 'tekon-link.js');
    symlinkSync(CLI_BIN, linkPath);
    const res = spawnSync(process.execPath, [linkPath, '--version'], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toMatch(/^v\d+\.\d+\.\d+/u);
  });
});
