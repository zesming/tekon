import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  MAX_AGY_ARGV_PROMPT_BYTES,
  buildAgyCommand,
  buildAgyProviderEnv,
  createAgyAdapter,
} from '../../src/runtime/agy-adapter.js';
import { defaultProviderConfig } from '../../src/runtime/agent-runtime.js';
import type { CommandGateway, CommandGatewayResult } from '../../src/runtime/command-gateway.js';
import { createArtifactStore } from '../../src/artifact/store.js';
import { openTekonDatabase } from '../../src/db/connection.js';
import { migrateDatabase } from '../../src/db/migrations.js';
import { createRepositories } from '../../src/db/repositories.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('agy-adapter', () => {
  it('defaults to stream-json stdin (preventing E2BIG) and respects read-only vs approval modes', () => {
    const cfg = defaultProviderConfig('agy', '/repo');
    expect(cfg.promptMode).toBe('stdin');
    expect(cfg.outputFormat).toBe('stream-json');

    const roCmd = buildAgyCommand(
      cfg,
      {
        prompt: '--leading-dash-prompt',
        addDir: '/repo/.tekon/runs/r1/n1',
        readOnlyWorkspace: true,
      },
      { model: 'gemini-4-carbon-low', effort: 'low' },
    );
    expect(roCmd.tool).toBe('agy');
    expect(roCmd.args).toContain('--input-format');
    expect(roCmd.args).toContain('--output-format');
    expect(roCmd.args).toContain('stream-json');
    expect(roCmd.args).toContain('--model');
    expect(roCmd.args).toContain('gemini-4-carbon-low');
    expect(roCmd.args).toContain('--effort');
    expect(roCmd.args).toContain('low');
    expect(roCmd.args).toContain('--sandbox');
    expect(roCmd.args).toContain('--settings');
    expect(roCmd.args).not.toContain('--mode');
    const readOnly = JSON.parse(roCmd.args[roCmd.args.indexOf('--settings') + 1]!);
    expect(readOnly.agentMode).toBe('');
    expect(readOnly.permissions.deny).toContain('write_file(*)');
    expect(readOnly.permissions.allow).toContain('command(git status)');
    expect(readOnly.permissions.allow).not.toContain('command(node *)');
    expect(roCmd.args).not.toContain('--add-dir');
    expect(roCmd.args.some((a) => a.startsWith('-p='))).toBe(false);
    expect(JSON.parse(roCmd.stdin!)).toEqual({
      event: 'user',
      message: { content: '--leading-dash-prompt' },
    });

    const rwCmd = buildAgyCommand(
      cfg,
      {
        prompt: 'implement feature',
        addDir: '/repo/.tekon/runs/r1/n2',
        resumeThreadId: 'conv-123',
        readOnlyWorkspace: false,
      },
      { model: 'gemini-4-neon-high', effort: 'high' },
    );
    expect(rwCmd.args).toContain('--resume');
    expect(rwCmd.args).toContain('conv-123');
    expect(rwCmd.args[rwCmd.args.indexOf('--mode') + 1]).toBe('auto');
    expect(rwCmd.args).toContain('--sandbox');
    expect(rwCmd.args).not.toContain('--dangerously-skip-permissions');
    expect(rwCmd.args).toContain('--add-dir');
    expect(rwCmd.args).toContain('/repo/.tekon/runs/r1/n2');

    // MF-02: on-request writable node fails closed (AGY_APPROVAL_UNSUPPORTED)
    // because agy CLI has no flag guaranteeing per-edit approval over external settings
    const onRequestCfg = defaultProviderConfig('agy', '/repo', {
      approvalDefault: 'on-request',
    });
    expect(() =>
      buildAgyCommand(onRequestCfg, {
        prompt: 'careful edit',
        addDir: '/repo/.tekon/runs/r1/n3',
        readOnlyWorkspace: false,
      }),
    ).toThrow(/AGY_APPROVAL_UNSUPPORTED/);

    // A read-only snapshot takes precedence over a writable request.
    const roSnapshotCfg = {
      ...onRequestCfg,
      permissionProfile: {
        ...onRequestCfg.permissionProfile,
        sandbox: 'read-only' as const,
      },
    };
    const roSnapshotCmd = buildAgyCommand(roSnapshotCfg, {
      prompt: 'inspect',
      addDir: '/repo/.tekon/runs/r1/n4',
      readOnlyWorkspace: false,
    });
    expect(roSnapshotCmd.args).toContain('--sandbox');
    expect(roSnapshotCmd.args).toContain('--settings');
    expect(roSnapshotCmd.args).not.toContain('--mode');
    expect(roSnapshotCmd.args[roSnapshotCmd.args.indexOf('--settings') + 1]).toBe(JSON.stringify(readOnly));
    expect(roSnapshotCmd.args).not.toContain('--add-dir');
  });

  it('supports legacy arg-append json snapshots with -p=<prompt> and rejects prompts exceeding byte budget (MF-03)', () => {
    const legacyCfg = {
      ...defaultProviderConfig('agy', '/repo'),
      promptMode: 'arg-append' as const,
      outputFormat: 'json' as const,
    };
    const cmd = buildAgyCommand(legacyCfg, {
      prompt: '--leading-dash',
      readOnlyWorkspace: true,
    });
    expect(cmd.stdin).toBeUndefined();
    expect(cmd.args).toContain('--output-format');
    expect(cmd.args).toContain('json');
    expect(cmd.args.at(-1)).toBe('-p=--leading-dash');

    const hugePrompt = '中'.repeat(Math.ceil(MAX_AGY_ARGV_PROMPT_BYTES / 3) + 10);
    expect(() =>
      buildAgyCommand(legacyCfg, { prompt: hugePrompt, readOnlyWorkspace: true }),
    ).toThrow(/AGY_PROMPT_TOO_LARGE/);

    // Same huge prompt succeeds over default stream-json stdin without truncation!
    const stdinCmd = buildAgyCommand(defaultProviderConfig('agy', '/repo'), {
      prompt: hugePrompt,
      readOnlyWorkspace: true,
    });
    expect(JSON.parse(stdinCmd.stdin!).message.content).toBe(hugePrompt);
  });

  it('rejects any uncontrolled custom args for built-in agy and validates writable addDir (MF-02)', () => {
    const cfg = defaultProviderConfig('agy', '/repo');
    for (const badArg of [
      '--dangerously-skip-permissions',
      '-dangerously-skip-permissions',
      '--log-file=/tmp/out.log',
      '--project=other',
      '--new-project',
      '--agent=other',
      '--no-server',
      '--server',
      'positional-arg',
      '-mode=auto',
      '--mode=auto',
      '-sandbox=false',
      '-settings=/tmp/evil.json',
      '-add-dir=/',
      '-hub',
      '-model=foo',
      '-effort=max',
      '-pfoo',
      '-rconv1',
      '-ifoo',
    ]) {
      expect(() =>
        buildAgyCommand({ ...cfg, args: [badArg] }, { prompt: 'hi' }),
      ).toThrow(/bypass permissions|controlled by Tekon/i);
    }

    // Custom command basename (e.g. agy-alt) MUST NOT bypass strict arg policy
    expect(() =>
      buildAgyCommand(
        { ...cfg, command: '/usr/local/bin/agy-alt', args: ['--project=other'] },
        { prompt: 'hi' },
      ),
    ).toThrow(/controlled by Tekon/i);

    expect(() =>
      buildAgyCommand(cfg, { prompt: 'hi' }, { effort: 'turbo' }),
    ).toThrow(/ROLE_OVERRIDE_UNSUPPORTED/);

    expect(() =>
      buildAgyCommand(
        { ...cfg, promptMode: 'stdin', outputFormat: 'json' },
        { prompt: 'hi' },
      ),
    ).toThrow(/AGY_UNSUPPORTED_FORMAT/);

    // addDir path traversal / outside repo / symlink checks
    expect(() =>
      buildAgyCommand(cfg, {
        prompt: 'edit',
        addDir: '/repo/.tekon/runs/r1/../../../etc',
        readOnlyWorkspace: false,
      }),
    ).toThrow(/\.\./);

    expect(() =>
      buildAgyCommand(cfg, {
        prompt: 'edit',
        addDir: '/etc/passwd',
        readOnlyWorkspace: false,
      }),
    ).toThrow(/filesystemScope/);

    expect(() =>
      buildAgyCommand(cfg, {
        prompt: 'edit',
        addDir: 'relative/out',
        readOnlyWorkspace: false,
      }),
    ).toThrow(/absolute/);

    const repoDir = makeTempDir('tekon-agy-symlink-repo-');
    const outsideDir = makeTempDir('tekon-agy-symlink-outside-');
    const linkDir = join(repoDir, 'escape-out');
    symlinkSync(outsideDir, linkDir);
    expect(() =>
      buildAgyCommand(defaultProviderConfig('agy', repoDir), {
        prompt: 'edit',
        addDir: linkDir,
        readOnlyWorkspace: false,
      }),
    ).toThrow(/symlink|filesystemScope/);

    // Self-referential symlink pointing back to scope root (`/scope/link -> /scope`) MUST still be rejected!
    const selfLink = join(repoDir, 'self-link');
    symlinkSync(repoDir, selfLink);
    expect(() =>
      buildAgyCommand(defaultProviderConfig('agy', repoDir), {
        prompt: 'edit',
        addDir: join(selfLink, 'out'),
        readOnlyWorkspace: false,
      }),
    ).toThrow(/symlink/);

    // POSIX filename containing literal backslash symlink MUST NOT be split and bypassed (MF-02)
    if (process.platform !== 'win32') {
      const backslashLink = join(repoDir, 'a\\b');
      symlinkSync(outsideDir, backslashLink);
      expect(() =>
        buildAgyCommand(defaultProviderConfig('agy', repoDir), {
          prompt: 'edit',
          addDir: backslashLink,
          readOnlyWorkspace: false,
        }),
      ).toThrow(/symlink|filesystemScope/);
    }

    // macOS /tmp <-> /private/tmp alias MUST be accepted cleanly in BOTH directions (MF-02)
    if (process.platform === 'darwin') {
      const tmpCfg = defaultProviderConfig('agy', '/tmp');
      expect(() =>
        buildAgyCommand(tmpCfg, {
          prompt: 'edit',
          addDir: '/private/tmp/tekon-agy-alias-test/out',
          readOnlyWorkspace: false,
        }),
      ).not.toThrow();

      const privateTmpCfg = defaultProviderConfig('agy', '/private/tmp');
      expect(() =>
        buildAgyCommand(privateTmpCfg, {
          prompt: 'edit',
          addDir: '/tmp/tekon-agy-alias-test/out',
          readOnlyWorkspace: false,
        }),
      ).not.toThrow();
    }
  });

  it('whitelists only safe system + AGY/Gemini/GOOGLE_API_KEY env vars and drops GOOGLE_CLIENT_SECRET & other providers (MF-01)', () => {
    const env = buildAgyProviderEnv(
      {
        PATH: '/usr/bin',
        HOME: '/Users/dev',
        GEMINI_API_KEY: 'gem-key',
        GOOGLE_API_KEY: 'g-api-key',
        GOOGLE_CLIENT_SECRET: 'g-secret-leak',
        GOOGLE_APPLICATION_CREDENTIALS: '/tmp/sa.json',
        AGY_PROFILE: 'default',
        ANTIGRAVITY_ENV: 'prod',
        ANTHROPIC_API_KEY: 'sk-ant-leak',
        OPENAI_API_KEY: 'sk-openai-leak',
        AWS_SECRET_ACCESS_KEY: 'aws-leak',
        NODE_OPTIONS: '--require evil.js',
        CUSTOM_FLAG: 'yes',
      },
      ['CUSTOM_FLAG'],
    );
    expect(env.PATH).toBe('/usr/bin');
    expect(env.GEMINI_API_KEY).toBe('gem-key');
    expect(env.GOOGLE_API_KEY).toBe('g-api-key');
    expect(env.AGY_PROFILE).toBe('default');
    expect(env.ANTIGRAVITY_ENV).toBe('prod');
    expect(env.CUSTOM_FLAG).toBe('yes');
    expect(env.GOOGLE_CLIENT_SECRET).toBeUndefined();
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
  });

  it('parses stream-json NDJSON output, sends prompt via stdin, and replays fallbackPrompt on exit-0 session_not_found protocol error (MF-03/04/05)', async () => {
    const dir = makeTempDir('tekon-agy-run-');
    const outDir = join(dir, 'out');
    mkdirSync(outDir, { recursive: true });
    const seenArgs: string[][] = [];
    const seenStdins: Array<string | undefined> = [];
    let call = 0;

    const gateway: CommandGateway = {
      async run(req) {
        call += 1;
        seenArgs.push([...req.command.args]);
        seenStdins.push(req.stdin);
        const stdoutPath = join(dir, `stdout-${call}.log`);
        const stderrPath = join(dir, `stderr-${call}.log`);
        if (call === 1) {
          // Exit 0 with structured stream-json conversation not found error!
          writeFileSync(
            stdoutPath,
            JSON.stringify({
              event: 'result',
              result: {
                conversation_id: 'old-conv',
                status: 'ERROR',
                response: '',
                error: 'conversation "old-conv" not found',
                finished_reason: 'error',
              },
            }),
            'utf8',
          );
          writeFileSync(stderrPath, '', 'utf8');
          return {
            status: 'executed',
            exitCode: 0,
            signal: null,
            stdoutPath,
            stderrPath,
            durationMs: 25,
            timedOut: false,
          } satisfies CommandGatewayResult;
        }
        writeFileSync(
          stdoutPath,
          [
            JSON.stringify({ event: 'init', conversation_id: 'conv-new-99', init: { cwd: dir } }),
            JSON.stringify({
              event: 'result',
              result: {
                conversation_id: 'conv-new-99',
                status: 'SUCCESS',
                response:
                  '# Analysis\n\nAll good.\n\n```tekon-handoff\n{"summary":"AGY verified","docTitle":"AGY Report"}\n```',
                duration_seconds: 2.1,
                num_turns: 1,
                usage: {
                  input_tokens: 1000,
                  cache_read_tokens: 600,
                  output_tokens: 120,
                  total_tokens: 1120,
                },
              },
            }),
          ].join('\n'),
          'utf8',
        );
        writeFileSync(stderrPath, '', 'utf8');
        return {
          status: 'executed',
          exitCode: 0,
          signal: null,
          stdoutPath,
          stderrPath,
          durationMs: 2100,
          timedOut: false,
        } satisfies CommandGatewayResult;
      },
    };

    const adapter = createAgyAdapter(defaultProviderConfig('agy', dir), gateway);
    const res = await adapter.runAgent({
      roleConfig: { role: 'explorer', name: 'Explorer' },
      prompt: 'DELTA_ONLY_PROMPT',
      fallbackPrompt: 'FULL_STATELESS_PREFIX_PROMPT',
      resumeThreadId: 'old-conv',
      readOnlyWorkspace: true,
      allowGeneralFallback: true,
      worktreeLease: {
        id: 'lease_1',
        runId: 'run_1',
        nodeId: 'n1',
        role: 'explorer',
        repoPath: dir,
        worktreePath: dir,
        branchName: 'tekon/run_1/n1',
        createdAt: new Date().toISOString(),
      },
      outputDir: outDir,
      commandPolicy: {
        allow: [{ tool: 'agy', args: [] }],
        deny: [],
        requiresHumanApproval: [],
        cwdScope: [dir],
        network: 'disabled',
      },
      runContext: {
        runId: 'run_1',
        nodeId: 'n1',
        projectId: 'p1',
        repoPath: dir,
        dataDir: join(dir, '.tekon'),
      },
      requiredArtifactTypes: [],
    });

    expect(call).toBe(2);
    expect(seenArgs[0]).toContain('--resume');
    expect(JSON.parse(seenStdins[0]!).message.content).toBe('DELTA_ONLY_PROMPT');
    expect(seenArgs[1]).not.toContain('--resume');
    expect(JSON.parse(seenStdins[1]!).message.content).toBe('FULL_STATELESS_PREFIX_PROMPT');
    expect(res.exitCode).toBe(0);
    expect(res.sessionResumeFallback).toBe(true);
    expect(res.providerThreadId).toBe('conv-new-99');
    expect(res.handoffBrief).toBe('AGY verified');
    expect(res.tokenUsage).toMatchObject({
      inputTokens: 1000,
      cachedInputTokens: 600,
      outputTokens: 120,
      totalInputTokens: 1000,
      cacheReusePercent: 60,
    });
  });

  it('does NOT retry on permission denied / non-session errors, detects large/nested exit-0 errors, and fails pure handoff-only required doc (MF-04/05/09)', async () => {
    const dir = makeTempDir('tekon-agy-noretry-');
    const outDir = join(dir, 'out');
    mkdirSync(outDir, { recursive: true });
    let calls = 0;

    const failGateway: CommandGateway = {
      async run() {
        calls += 1;
        const stdoutPath = join(dir, `out-${calls}.log`);
        const stderrPath = join(dir, `err-${calls}.log`);
        writeFileSync(stdoutPath, '', 'utf8');
        writeFileSync(stderrPath, 'Error: cannot resume: permission denied\n', 'utf8');
        return {
          status: 'executed',
          exitCode: 1,
          signal: null,
          stdoutPath,
          stderrPath,
          durationMs: 10,
          timedOut: false,
        };
      },
    };

    const adapter = createAgyAdapter(defaultProviderConfig('agy', dir), failGateway);
    const res = await adapter.runAgent({
      roleConfig: { role: 'explorer', name: 'Explorer' },
      prompt: 'DELTA',
      fallbackPrompt: 'FULL',
      resumeThreadId: 'conv-1',
      allowGeneralFallback: true,
      worktreeLease: {
        id: 'lease_2',
        runId: 'run_2',
        nodeId: 'n1',
        role: 'explorer',
        repoPath: dir,
        worktreePath: dir,
        branchName: 'tekon/run_2/n1',
        createdAt: new Date().toISOString(),
      },
      outputDir: outDir,
      commandPolicy: {
        allow: [{ tool: 'agy', args: [] }],
        deny: [],
        requiresHumanApproval: [],
        cwdScope: [dir],
        network: 'disabled',
      },
      runContext: {
        runId: 'run_2',
        nodeId: 'n1',
        projectId: 'p1',
        repoPath: dir,
        dataDir: join(dir, '.tekon'),
      },
      requiredArtifactTypes: [],
    });
    expect(calls).toBe(1);
    expect(res.exitCode).toBe(1);

    // Exit-0 stream-json error with >16 KiB payload followed by a trailing non-protocol JSON line
    const err0Gateway: CommandGateway = {
      async run() {
        const stdoutPath = join(dir, 'err0-out.log');
        const stderrPath = join(dir, 'err0-err.log');
        const largeErr = `model unavailable: ${'x'.repeat(20_000)}`;
        writeFileSync(
          stdoutPath,
          [
            JSON.stringify({
              event: 'result',
              result: {
                conversation_id: '',
                status: 'ERROR',
                response: '',
                error: largeErr,
                finished_reason: 'error',
              },
            }),
            JSON.stringify({ trailing: 'non-protocol' }),
          ].join('\n'),
          'utf8',
        );
        writeFileSync(stderrPath, '', 'utf8');
        return {
          status: 'executed',
          exitCode: 0,
          signal: null,
          stdoutPath,
          stderrPath,
          durationMs: 10,
          timedOut: false,
        };
      },
    };
    const errAdapter = createAgyAdapter(defaultProviderConfig('agy', dir), err0Gateway);
    const errRes = await errAdapter.runAgent({
      roleConfig: { role: 'explorer', name: 'Explorer' },
      prompt: 'hi',
      allowGeneralFallback: true,
      worktreeLease: {
        id: 'lease_3',
        runId: 'run_3',
        nodeId: 'n1',
        role: 'explorer',
        repoPath: dir,
        worktreePath: dir,
        branchName: 'tekon/run_3/n1',
        createdAt: new Date().toISOString(),
      },
      outputDir: outDir,
      commandPolicy: {
        allow: [{ tool: 'agy', args: [] }],
        deny: [],
        requiresHumanApproval: [],
        cwdScope: [dir],
        network: 'disabled',
      },
      runContext: {
        runId: 'run_3',
        nodeId: 'n1',
        projectId: 'p1',
        repoPath: dir,
        dataDir: join(dir, '.tekon'),
      },
      requiredArtifactTypes: [],
    });
    expect(errRes.exitCode).toBe(1);
    expect(errRes.diagnostic?.message).toContain('报告错误');
    expect(errRes.diagnostic?.message).toContain('model unavailable');

    // Pure tekon-handoff block with required artifact fails cleanly instead of solidifying metadata JSON
    const db = openTekonDatabase(join(dir, '.tekon', 'tekon.db'));
    migrateDatabase(db);
    const repositories = createRepositories(db);
    const artifactStore = createArtifactStore({ repoPath: dir, repositories });
    const handoffOnlyGateway: CommandGateway = {
      async run() {
        const stdoutPath = join(dir, 'handoff-only.log');
        const stderrPath = join(dir, 'handoff-only.err');
        writeFileSync(
          stdoutPath,
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'c-ho',
              status: 'SUCCESS',
              response: '```tekon-handoff\n{"summary":"only meta"}\n```',
            },
          }),
          'utf8',
        );
        writeFileSync(stderrPath, '', 'utf8');
        return {
          status: 'executed',
          exitCode: 0,
          signal: null,
          stdoutPath,
          stderrPath,
          durationMs: 10,
          timedOut: false,
        };
      },
    };
    const hoRes = await createAgyAdapter(
      defaultProviderConfig('agy', dir),
      handoffOnlyGateway,
    ).runAgent({
      roleConfig: { role: 'explorer', name: 'Explorer' },
      prompt: 'hi',
      readOnlyWorkspace: true,
      allowGeneralFallback: true,
      artifactStore,
      requiredArtifactTypes: ['analysis'],
      worktreeLease: {
        id: 'lease_4',
        runId: 'run_4',
        nodeId: 'n1',
        role: 'explorer',
        repoPath: dir,
        worktreePath: dir,
        branchName: 'tekon/run_4/n1',
        createdAt: new Date().toISOString(),
      },
      outputDir: outDir,
      commandPolicy: {
        allow: [{ tool: 'agy', args: [] }],
        deny: [],
        requiresHumanApproval: [],
        cwdScope: [dir],
        network: 'disabled',
      },
      runContext: {
        runId: 'run_4',
        nodeId: 'n1',
        projectId: 'p1',
        repoPath: dir,
        dataDir: join(dir, '.tekon'),
      },
    });
    db.close();
    expect(hoRes.exitCode).toBe(1);
    expect(hoRes.artifacts).toEqual([]);
    expect(hoRes.diagnostic?.code).toBe('required-artifacts-missing');
  });
});
