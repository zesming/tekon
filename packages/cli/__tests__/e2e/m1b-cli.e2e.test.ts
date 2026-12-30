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

function runCli(args: string[], opts: { cwd: string; userHome: string; extraEnv?: Record<string, string> }) {
  const res = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: opts.cwd,
    env: {
      ...process.env,
      TEKON_HOME_OVERRIDE: opts.userHome,
      ...opts.extraEnv,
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

describe('M1b CLI real-process E2E: pair, device, im, remote TLS guard', () => {
  it('enforces MF-B3 empty scope/project rejection, MF-B2 remote TLS requirement, and manages pairing & IM bindings end-to-end', () => {
    const userHome = makeTemp('tekon-m1b-cli-home-');
    const repo = makeTemp('tekon-m1b-cli-repo-');
    initGitRepo(repo);

    // MF-B3: Explicit empty --scopes or --projects MUST exit non-zero!
    const badScopes = runCli(['pair', 'create', '--scopes', ''], { cwd: repo, userHome });
    expect(badScopes.status).not.toBe(0);
    expect(badScopes.stderr).toContain('TOKEN_SCOPE_EMPTY');

    const badProjects = runCli(['pair', 'create', '--projects', ''], { cwd: repo, userHome });
    expect(badProjects.status).not.toBe(0);
    expect(badProjects.stderr).toContain('TOKEN_PROJECT_EMPTY');

    // MF-B2: Non-loopback `tekon ui --host 0.0.0.0` without TLS MUST fail closed!
    const badUi = runCli(['ui', '--repo', repo, '--host', '0.0.0.0'], { cwd: repo, userHome });
    expect(badUi.status).not.toBe(0);
    expect(badUi.stderr).toContain('REMOTE_TLS_REQUIRED');

    // Invalid --im-lark-profile MUST fail closed immediately in `tekon ui`!
    const badUiProfile = runCli(['ui', '--repo', repo, '--im-lark-profile=--evil'], {
      cwd: repo,
      userHome,
    });
    expect(badUiProfile.status).not.toBe(0);
    expect(badUiProfile.stderr).toContain('LARK_INVALID_PROFILE');

    // Invalid TEKON_LARK_PROFILE with --im-lark MUST also fail closed in `tekon ui`!
    const badUiEnvProfile = runCli(['ui', '--repo', repo, '--im-lark'], {
      cwd: repo,
      userHome,
      extraEnv: { TEKON_LARK_PROFILE: '--evil' },
    });
    expect(badUiEnvProfile.status).not.toBe(0);
    expect(badUiEnvProfile.stderr).toContain('LARK_INVALID_PROFILE');

    // Invalid --profile in `tekon im status` MUST report LARK_INVALID_PROFILE (both JSON and text!)
    const badImProfile = runCli(['im', 'status', '--profile=--evil', '--json'], {
      cwd: repo,
      userHome,
    });
    expect(badImProfile.status).toBe(0);
    const badImParsed = JSON.parse(badImProfile.stdout) as {
      larkCli: { installed: boolean; botReady: boolean; error?: string };
    };
    expect(badImParsed.larkCli.installed).toBe(false);
    expect(badImParsed.larkCli.botReady).toBe(false);
    expect(badImParsed.larkCli.error).toContain('LARK_INVALID_PROFILE');

    const badImText = runCli(['im', 'status'], {
      cwd: repo,
      userHome,
      extraEnv: { TEKON_LARK_PROFILE: '--evil' },
    });
    expect(badImText.status).toBe(0);
    expect(badImText.stdout).toContain('larkCli.error=LARK_INVALID_PROFILE');

    // Explicit --profile overrides invalid TEKON_LARK_PROFILE!
    const overrideImProfile = runCli(['im', 'status', '--profile', 'good_override', '--json'], {
      cwd: repo,
      userHome,
      extraEnv: { TEKON_LARK_PROFILE: '--evil' },
    });
    expect(overrideImProfile.status).toBe(0);
    const overrideParsed = JSON.parse(overrideImProfile.stdout) as {
      larkCli: { profile?: string; error?: string };
    };
    expect(overrideParsed.larkCli.error ?? '').not.toContain('LARK_INVALID_PROFILE');

    // SF-01-R3: Control chars in `tekon im send-test --chat` MUST NOT be silently trimmed away!
    const badChatTarget = runCli(['im', 'send-test', '--chat', '\toc_123'], {
      cwd: repo,
      userHome,
    });
    expect(badChatTarget.status).not.toBe(0);
    expect(badChatTarget.stderr).toContain('LARK_INVALID_TARGET');

    // 1) tekon pair create --json
    const pairRes = runCli(
      [
        'pair',
        'create',
        '--label',
        'My iPhone',
        '--scopes',
        'read,operate,approve',
        '--url',
        'https://tekon.tailnet.ts.net',
        '--json',
      ],
      { cwd: repo, userHome },
    );
    expect(pairRes.status).toBe(0);
    const pairParsed = JSON.parse(pairRes.stdout) as {
      pairingCode: string;
      pairingUrl: string;
      session: { id: string; scopes: string[] };
    };
    expect(pairParsed.pairingCode.startsWith('pair_')).toBe(true);
    expect(pairParsed.pairingUrl).toContain('https://tekon.tailnet.ts.net/#pair=');
    expect(pairParsed.session.scopes).toEqual(['read', 'operate', 'approve']);

    // 2) tekon device list --json
    const devList = runCli(['device', 'list', '--json'], { cwd: repo, userHome });
    expect(devList.status).toBe(0);
    expect((JSON.parse(devList.stdout) as { devices: unknown[] }).devices).toEqual([]);

    // 3) tekon token create -> tekon im bind -> tekon im status -> tekon im unbind
    const tokRes = runCli(
      ['token', 'create', '--label', 'Lark Bot Scope', '--scopes', 'read,operate,approve', '--json'],
      { cwd: repo, userHome },
    );
    expect(tokRes.status).toBe(0);
    const principalId = (JSON.parse(tokRes.stdout) as { principal: { id: string } }).principal.id;

    const bindRes = runCli(
      [
        'im',
        'bind',
        '--user',
        'ou_e2e_test_user',
        '--principal',
        principalId,
        '--name',
        'E2E User',
        '--json',
      ],
      { cwd: repo, userHome },
    );
    expect(bindRes.status).toBe(0);
    const bindingId = (JSON.parse(bindRes.stdout) as { binding: { id: string } }).binding.id;

    const statusRes = runCli(['im', 'status', '--json'], { cwd: repo, userHome });
    expect(statusRes.status).toBe(0);
    const statusParsed = JSON.parse(statusRes.stdout) as {
      larkCli: { installed: boolean };
      bindings: Array<{ id: string }>;
    };
    expect(typeof statusParsed.larkCli.installed).toBe('boolean');
    expect(statusParsed.bindings.some((b) => b.id === bindingId)).toBe(true);

    const unbindRes = runCli(['im', 'unbind', bindingId, '--json'], { cwd: repo, userHome });
    expect(unbindRes.status).toBe(0);
  }, 30_000);
});
