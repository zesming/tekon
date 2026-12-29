import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  ProviderPreflightError,
  claudeAuthKind,
  createProviderPreflight,
  parseAgyModelsOutput,
  probeProvider,
} from '../../src/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function binDir(...commands: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'tekon-probe-bin-'));
  dirs.push(dir);
  for (const command of commands) {
    const path = join(dir, command);
    writeFileSync(path, '#!/bin/sh\nexit 0\n');
    chmodSync(path, 0o755);
  }
  return dir;
}

describe('claudeAuthKind', () => {
  it.each([
    [{ loggedIn: true, authMethod: 'claude.ai' }, {}, 'subscription'],
    [{ loggedIn: false, authMethod: 'none' }, {}, 'none'],
    [{ loggedIn: true, authMethod: 'api_key' }, {}, 'api-key'],
    [{ loggedIn: true, authMethod: 'oauth_token' }, { CLAUDE_CODE_OAUTH_TOKEN: 'x' }, 'oauth-token'],
    [{ loggedIn: true, authMethod: 'oauth_token' }, { ANTHROPIC_AUTH_TOKEN: 'x' }, 'auth-token'],
  ])('maps %j', (status, env, expected) => {
    expect(claudeAuthKind(JSON.stringify(status), env)).toBe(expected);
  });

  it('reports unknown for missing or unreadable output', () => {
    expect(claudeAuthKind(undefined, {})).toBe('unknown');
    expect(claudeAuthKind('not json', {})).toBe('unknown');
  });
});

describe('probeProvider', () => {
  it('reports a command missing from PATH without running anything', async () => {
    let ran = false;
    const probe = await probeProvider('claude-code', {
      env: { PATH: binDir() },
      runCommand: async () => {
        ran = true;
        return undefined;
      },
    });
    expect(probe).toMatchObject({ installed: false, command: 'claude' });
    expect(ran).toBe(false);
  });

  it('asks Claude for its auth status with an isolated provider environment (MF-01)', async () => {
    const env = {
      PATH: binDir('claude'),
      ANTHROPIC_API_KEY: 'ant-key',
      OPENAI_API_KEY: 'openai-leak',
      GEMINI_API_KEY: 'gemini-leak',
      NODE_OPTIONS: '--require evil.js',
    };
    const calls: string[][] = [];
    const probe = await probeProvider('claude-code', {
      env,
      includeVersion: true,
      runCommand: async (_command, args, received) => {
        calls.push(args);
        expect(received.PATH).toBe(env.PATH);
        expect(received.ANTHROPIC_API_KEY).toBe('ant-key');
        expect(received.OPENAI_API_KEY).toBeUndefined();
        expect(received.GEMINI_API_KEY).toBeUndefined();
        expect(received.NODE_OPTIONS).toBeUndefined();
        return args[0] === '--version'
          ? '2.1.0 (Claude Code)\n'
          : JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'hidden' });
      },
    });
    expect(probe).toEqual({
      provider: 'claude-code',
      command: 'claude',
      installed: true,
      auth: 'subscription',
      version: '2.1.0 (Claude Code)',
    });
    expect(calls).toEqual([['--version'], ['auth', 'status', '--json']]);
  });

  it('isolates agy probe environment and caps parsed model IDs at 64 chars (MF-01)', async () => {
    const dir = binDir('agy');
    const seenEnvs: NodeJS.ProcessEnv[] = [];
    const longId = `gemini-${'a'.repeat(60)}`; // 67 chars > 64
    const probe = await probeProvider('agy', {
      env: {
        PATH: dir,
        HOME: '/Users/dev',
        GEMINI_API_KEY: 'gem-ok',
        GOOGLE_API_KEY: 'g-ok',
        GOOGLE_CLIENT_SECRET: 'g-secret-drop',
        OPENAI_API_KEY: 'openai-drop',
        ANTHROPIC_API_KEY: 'ant-drop',
        NODE_OPTIONS: '--require evil.js',
      },
      includeVersion: true,
      includeModels: true,
      runCommand: async (_cmd, args, received) => {
        seenEnvs.push(received);
        if (args.includes('--version')) return '1.6.0';
        return `${longId}\tToo Long\ngemini-4-neon-high\tGemini Neon\n`;
      },
    });
    expect(probe.models).toEqual(['gemini-4-neon-high']);
    expect(seenEnvs.length).toBe(2);
    for (const received of seenEnvs) {
      expect(received.GEMINI_API_KEY).toBe('gem-ok');
      expect(received.GOOGLE_API_KEY).toBe('g-ok');
      expect(received.GOOGLE_CLIENT_SECRET).toBeUndefined();
      expect(received.OPENAI_API_KEY).toBeUndefined();
      expect(received.ANTHROPIC_API_KEY).toBeUndefined();
      expect(received.NODE_OPTIONS).toBeUndefined();
    }
    expect(parseAgyModelsOutput(`${longId}\tToo Long\n`)).toEqual([]);
  });

  it('validates passthroughEnv via passthroughEnvSchema in both probeProvider and createProviderPreflight (MF-01)', async () => {
    const dir = binDir('claude');
    let receivedEnv: NodeJS.ProcessEnv | undefined;

    // Legitimate passthroughEnv is preserved
    await probeProvider('claude-code', {
      env: { PATH: dir, AWS_PROFILE: 'bedrock-dev', NODE_OPTIONS: '--require evil.js' },
      passthroughEnv: ['AWS_PROFILE'],
      runCommand: async (_cmd, _args, env) => {
        receivedEnv = env;
        return JSON.stringify({ loggedIn: true, authMethod: 'subscription' });
      },
    });
    expect(receivedEnv?.AWS_PROFILE).toBe('bedrock-dev');
    expect(receivedEnv?.NODE_OPTIONS).toBeUndefined();

    // Reserved variables like NODE_OPTIONS are rejected before spawning
    await expect(
      probeProvider('claude-code', {
        env: { PATH: dir, NODE_OPTIONS: '--require evil.js' },
        passthroughEnv: ['NODE_OPTIONS'],
        runCommand: async () => undefined,
      }),
    ).rejects.toThrow(/INVALID_PASSTHROUGH_ENV/);

    const preflight = createProviderPreflight({
      env: { PATH: dir, NODE_OPTIONS: '--require evil.js' },
      runCommand: async () => undefined,
    });
    await expect(
      preflight({
        provider: 'claude-code',
        phase: 'resume',
        configSummary: { passthroughEnv: ['NODE_OPTIONS'] },
      }),
    ).rejects.toThrow(/INVALID_PASSTHROUGH_ENV/);
  });

  it('times out a hanging auth status as unknown', async () => {
    const dir = binDir();
    const claude = join(dir, 'claude');
    writeFileSync(claude, '#!/bin/sh\nsleep 5\n');
    chmodSync(claude, 0o755);
    const probe = await probeProvider('claude-code', {
      env: { PATH: dir },
      timeoutMs: 100,
    });
    expect(probe.auth).toBe('unknown');
  });

  it('detects Codex credentials by presence only', async () => {
    const path = binDir('codex');
    const codexHome = mkdtempSync(join(tmpdir(), 'tekon-codex-home-'));
    dirs.push(codexHome);
    expect(
      (await probeProvider('codex', { env: { PATH: path, CODEX_HOME: codexHome } })).auth,
    ).toBe('none');
    expect(
      (await probeProvider('codex', { env: { PATH: path, OPENAI_API_KEY: 'k' } })).auth,
    ).toBe('api-key');
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, 'auth.json'), '{}');
    expect(
      (await probeProvider('codex', { env: { PATH: path, CODEX_HOME: codexHome } })).auth,
    ).toBe('stored-login');
  });
});

describe('createProviderPreflight', () => {
  it('refuses a provider whose command is not installed', async () => {
    const preflight = createProviderPreflight({ env: { PATH: binDir() } });
    await expect(
      preflight({ provider: 'claude-code', phase: 'start' }),
    ).rejects.toBeInstanceOf(ProviderPreflightError);
  });

  it('warns without blocking when no login is found, and lists passthrough names', async () => {
    const preflight = createProviderPreflight({
      env: { PATH: binDir('codex'), CODEX_HOME: join(tmpdir(), 'tekon-no-codex-home') },
    });
    const result = await preflight({
      provider: 'codex',
      phase: 'resume',
      configSummary: { passthroughEnv: ['AZURE_OPENAI_API_KEY'] },
    });
    expect(result).toMatchObject({
      provider: 'codex',
      auth: 'none',
      passthroughEnv: ['AZURE_OPENAI_API_KEY'],
    });
    expect(result?.warnings[0]).toContain('codex login');
  });

  it('uses the configured command from the frozen snapshot', async () => {
    const dir = binDir('my-claude');
    const preflight = createProviderPreflight({
      env: { PATH: '/nonexistent' },
      probe: async (provider, options) => ({
        provider,
        command: options?.command ?? '',
        installed: options?.command === join(dir, 'my-claude'),
        auth: 'subscription',
      }),
    });
    await expect(
      preflight({
        provider: 'claude-code',
        phase: 'start',
        configSummary: { command: join(dir, 'my-claude') },
      }),
    ).resolves.toMatchObject({ auth: 'subscription', warnings: [] });
  });

  it('skips providers it cannot probe', async () => {
    const preflight = createProviderPreflight({ env: { PATH: '' } });
    await expect(preflight({ provider: 'mock', phase: 'start' })).resolves.toBeUndefined();
  });
});
