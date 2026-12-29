import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const cliPath = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tekon Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# Sample\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function runCli(args: string[], opts: { cwd: string; userHome: string }) {
  const res = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: opts.cwd,
    env: {
      ...process.env,
      TEKON_HOME_OVERRIDE: opts.userHome,
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(res.error).toBeUndefined();
  return res;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { force: true, recursive: true });
  }
});

describe('M1a CLI real-process E2E: project, token, skill, mcp, role --global', () => {
  it('manages Hub projects, revocable scoped tokens, L1 skills, trusted MCPs, and global roles end-to-end', () => {
    const userHome = makeTemp('tekon-cli-home-');
    const repo = makeTemp('tekon-cli-repo-');
    initGitRepo(repo);

    // 1) project add / list / rename / rebind / remove
    const addProj = runCli(['project', 'add', repo, '--name', 'MyApp', '--json'], { cwd: repo, userHome });
    expect(addProj.status).toBe(0);
    const projectId = (JSON.parse(addProj.stdout) as { project: { id: string } }).project.id;

    const listProj = runCli(['project', 'list', '--json'], { cwd: repo, userHome });
    expect(listProj.status).toBe(0);
    expect((JSON.parse(listProj.stdout) as { projects: Array<{ id: string }> }).projects.some((p) => p.id === projectId)).toBe(true);

    const renameProj = runCli(['project', 'rename', projectId, '--name', 'MyAppV2', '--json'], { cwd: repo, userHome });
    expect(renameProj.status).toBe(0);
    expect((JSON.parse(renameProj.stdout) as { project: { name: string } }).project.name).toBe('MyAppV2');

    // 2) token create / list / revoke
    const createTok = runCli(
      ['token', 'create', '--label', 'Mobile', '--scopes', 'read,operate', '--projects', projectId, '--ttl', '7', '--json'],
      { cwd: repo, userHome },
    );
    expect(createTok.status).toBe(0);
    const issued = JSON.parse(createTok.stdout) as { principal: { id: string }; plaintextToken: string };
    expect(issued.plaintextToken.length).toBeGreaterThan(20);

    const listTok = runCli(['token', 'list', '--json'], { cwd: repo, userHome });
    expect(listTok.status).toBe(0);
    expect((JSON.parse(listTok.stdout) as { principals: Array<{ id: string }> }).principals.some((p) => p.id === issued.principal.id)).toBe(true);

    const revokeTok = runCli(['token', 'revoke', issued.principal.id, '--json'], { cwd: repo, userHome });
    expect(revokeTok.status).toBe(0);

    // 3) skill add / list / remove
    const skillDir = makeTemp('tekon-cli-skill-');
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: Coding Rules\ndescription: Rules\n---\nAlways test.\n', 'utf8');
    const addSkill = runCli(['skill', 'add', skillDir, '--id', 'coding-rules', '--json'], { cwd: repo, userHome });
    expect(addSkill.status).toBe(0);
    const listSkill = runCli(['skill', 'list', '--json'], { cwd: repo, userHome });
    expect(listSkill.status).toBe(0);
    expect((JSON.parse(listSkill.stdout) as { skills: Array<{ id: string }> }).skills.map((s) => s.id)).toContain('coding-rules');
    const rmSkill = runCli(['skill', 'remove', 'coding-rules', '--json'], { cwd: repo, userHome });
    expect(rmSkill.status).toBe(0);

    // 4) mcp add / list / doctor / remove
    const addMcp = runCli(
      ['mcp', 'add', 'node-echo', '--command', 'node', '--arg=--version', '--read-only-safe', '--json'],
      { cwd: repo, userHome },
    );
    expect(addMcp.status).toBe(0);
    const docMcp = runCli(['mcp', 'doctor', '--json'], { cwd: repo, userHome });
    expect(docMcp.status).toBe(0);
    const checks = (JSON.parse(docMcp.stdout) as { checks: Array<{ id: string; lockMatches: boolean }> }).checks;
    expect(checks.find((c) => c.id === 'node-echo')?.lockMatches).toBe(true);
    const rmMcp = runCli(['mcp', 'remove', 'node-echo', '--json'], { cwd: repo, userHome });
    expect(rmMcp.status).toBe(0);

    // 5) role create --global + list
    const createGlobalRole = runCli(['role', 'create', 'global-tester', '--global'], { cwd: repo, userHome });
    expect(createGlobalRole.status).toBe(0);
    const listRoles = runCli(['role', 'list'], { cwd: repo, userHome });
    expect(listRoles.status).toBe(0);
    expect(listRoles.stdout).toContain('global-tester');

    // Clean up registered project
    const rmProj = runCli(['project', 'remove', projectId, '--json'], { cwd: repo, userHome });
    expect(rmProj.status).toBe(0);
  }, 30_000);
});
