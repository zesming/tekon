import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';
import { openHubDatabase } from '@tekon/core';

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

    // v0.48.0: Compact `--lark [profile]` / `--no-lark` flag parsing & conflict checks
    const conflictNoLark = runCli(['ui', '--repo', repo, '--lark', '--no-lark'], {
      cwd: repo,
      userHome,
    });
    expect(conflictNoLark.status).not.toBe(0);
    expect(conflictNoLark.stderr).toContain('LARK_FLAG_CONFLICT');

    const conflictProfiles = runCli(
      ['ui', '--repo', repo, '--lark', 'prof_a', '--im-lark-profile', 'prof_b'],
      { cwd: repo, userHome },
    );
    expect(conflictProfiles.status).not.toBe(0);
    expect(conflictProfiles.stderr).toContain('LARK_FLAG_CONFLICT');

    // SF-01: Duplicate conflicting `--lark` profiles rejected
    const dupConflict = runCli(['ui', '--repo', repo, '--lark', 'prof_a', '--lark=prof_b'], {
      cwd: repo,
      userHome,
    });
    expect(dupConflict.status).not.toBe(0);
    expect(dupConflict.stderr).toContain('LARK_FLAG_CONFLICT');

    // SF-02: Missing `--host` value before `--no-lark` is NOT silently masked by preprocessing
    const missingHostVal = runCli(['ui', '--repo', repo, '--host', '--no-lark', '0.0.0.0'], {
      cwd: repo,
      userHome,
    });
    expect(missingHostVal.status).not.toBe(0);
    expect(missingHostVal.stderr).not.toContain('LARK_FLAG_CONFLICT');

    // `--` separator stops Lark flag extraction cleanly
    const sepTest = runCli(['ui', '--repo', repo, '--lark', '--host', '0.0.0.0', '--', '--no-lark'], {
      cwd: repo,
      userHome,
    });
    expect(sepTest.status).not.toBe(0);
    expect(sepTest.stderr).toContain('REMOTE_TLS_REQUIRED');

    // SF-03: `tekon im config` rejects unexpected positional arguments
    const badPosConfig = runCli(['im', 'config', 'bot_a', '--auto-start'], {
      cwd: repo,
      userHome,
    });
    expect(badPosConfig.status).not.toBe(0);

    const badCompactLark = runCli(['ui', '--repo', repo, '--lark=--evil'], {
      cwd: repo,
      userHome,
    });
    expect(badCompactLark.status).not.toBe(0);
    expect(badCompactLark.stderr).toContain('LARK_INVALID_PROFILE');

    // `--lark` before another `--flag` must NOT eat `--host` as profile name
    const bareLarkBeforeFlag = runCli(['ui', '--repo', repo, '--lark', '--host', '0.0.0.0'], {
      cwd: repo,
      userHome,
    });
    expect(bareLarkBeforeFlag.status).not.toBe(0);
    expect(bareLarkBeforeFlag.stderr).toContain('REMOTE_TLS_REQUIRED');

    const compactLarkWithProfile = runCli(
      ['ui', '--repo', repo, '--lark', 'tekon', '--host', '0.0.0.0'],
      { cwd: repo, userHome },
    );
    expect(compactLarkWithProfile.status).not.toBe(0);
    expect(compactLarkWithProfile.stderr).toContain('REMOTE_TLS_REQUIRED');

    // v0.48.0: `tekon im config` persists profile & autoStart and `im status` inherits it automatically!
    const cfgSet = runCli(['im', 'config', '--profile', 'tekon', '--auto-start', '--json'], {
      cwd: repo,
      userHome,
    });
    expect(cfgSet.status).toBe(0);
    const cfgSetParsed = JSON.parse(cfgSet.stdout) as {
      config: { profile: string | null; autoStart: boolean };
    };
    expect(cfgSetParsed.config).toEqual({ profile: 'tekon', autoStart: true });

    const inheritedStatus = runCli(['im', 'status', '--json'], { cwd: repo, userHome });
    expect(inheritedStatus.status).toBe(0);
    const inheritedParsed = JSON.parse(inheritedStatus.stdout) as {
      config: { profile: string | null; autoStart: boolean };
    };
    expect(inheritedParsed.config).toEqual({ profile: 'tekon', autoStart: true });

    const cfgConflict = runCli(['im', 'config', '--auto-start', '--no-auto-start'], {
      cwd: repo,
      userHome,
    });
    expect(cfgConflict.status).not.toBe(0);
    expect(cfgConflict.stderr).toContain('LARK_FLAG_CONFLICT');

    const cfgClear = runCli(['im', 'config', '--profile=', '--no-auto-start', '--json'], {
      cwd: repo,
      userHome,
    });
    expect(cfgClear.status).toBe(0);
    expect(
      (JSON.parse(cfgClear.stdout) as { config: { profile: string | null; autoStart: boolean } }).config,
    ).toEqual({ profile: null, autoStart: false });

    // MF-R2-01 + SF-R2-03: Corrupted hub.preferences row surfaces profileError in `im config` and blocks `im send-test`!
    const hubDb = openHubDatabase({ userHome });
    try {
      hubDb
        .prepare(
          `insert into hub_settings (key, value_json, updated_at) values ('hub.preferences', '{', ?)
           on conflict(key) do update set value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .run(new Date().toISOString());
    } finally {
      hubDb.close();
    }
    const corruptCfg = runCli(['im', 'config', '--json'], { cwd: repo, userHome });
    expect(corruptCfg.status).toBe(0);
    expect(
      (JSON.parse(corruptCfg.stdout) as { config: { profileError?: string } }).config.profileError,
    ).toContain('LARK_INVALID_PROFILE');

    const corruptSend = runCli(['im', 'send-test', '--chat', 'oc_123'], { cwd: repo, userHome });
    expect(corruptSend.status).not.toBe(0);
    expect(corruptSend.stderr).toContain('LARK_INVALID_PROFILE');

    // Recover via explicit `im config --profile=`
    const recoverCfg = runCli(['im', 'config', '--profile=', '--json'], { cwd: repo, userHome });
    expect(recoverCfg.status).toBe(0);
    expect(
      (JSON.parse(recoverCfg.stdout) as { config: { profileError?: string } }).config.profileError,
    ).toBeUndefined();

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
