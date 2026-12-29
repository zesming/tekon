import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createArtifactStore,
  openTekonDatabase,
  migrateDatabase,
  createRepositories,
  buildCodexCommand,
  defaultProviderConfig,
  resolveSafeTekonPath,
} from '../../src/index.js';
import {
  ingestGeneralNodeOutput,
  parseProviderStdout,
  truncateHandoffBrief,
} from '../../src/runtime/general-output.js';

const tempDirs: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'tekon-gen-out-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('general-output security & Codex path contract', () => {
  it('rejects symlinks in outputDir for both handoff.json and markdown artifacts', async () => {
    const repo = makeTmp();
    const secretFile = join(repo, 'outside.txt');
    writeFileSync(secretFile, 'host file content should never be read', 'utf8');

    const db = openTekonDatabase(join(repo, '.tekon', 'tekon.db'));
    migrateDatabase(db);
    const repositories = createRepositories(db);
    const store = createArtifactStore({
      repoPath: repo,
      repositories,
    });

    const outDir = join(repo, '.tekon', 'runs', 'run_1', 'node_1');
    mkdirSync(outDir, { recursive: true });
    symlinkSync(secretFile, join(outDir, 'research.md'));

    await expect(
      ingestGeneralNodeOutput({
        runInput: {
          roleConfig: { role: 'explorer' },
          prompt: 'test',
          worktreeLease: {
            id: 'l1',
            runId: 'run_1',
            nodeId: 'node_1',
            role: 'explorer',
            repoPath: repo,
            worktreePath: repo,
            branchName: 'in-place',
            createdAt: new Date().toISOString(),
          },
          outputDir: outDir,
          commandPolicy: {
            allow: [],
            deny: [],
            requiresHumanApproval: [],
            cwdScope: [repo],
            network: 'disabled',
          },
          runContext: {
            runId: 'run_1',
            nodeId: 'node_1',
            projectId: 'p1',
            repoPath: repo,
            dataDir: join(repo, '.tekon'),
          },
          artifactStore: store,
          requiredArtifactTypes: ['research'],
        },
      }),
    ).rejects.toThrow(/UNSAFE_AGENT_OUTPUT_FILE/u);

    db.close();
  });

  it('redacts secrets in handoff.json summary before returning handoffBrief', async () => {
    const repo = makeTmp();
    const outDir = join(repo, '.tekon', 'runs', 'run_2', 'node_2');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      join(outDir, 'handoff.json'),
      JSON.stringify({
        summary: 'Found token ghp_1234567890abcdefghijklmnopqrstuvwxyz1234 in sample',
      }),
      'utf8',
    );

    const res = await ingestGeneralNodeOutput({
      runInput: {
        roleConfig: { role: 'explorer' },
        prompt: 'test',
        worktreeLease: {
          id: 'l2',
          runId: 'run_2',
          nodeId: 'node_2',
          role: 'explorer',
          repoPath: repo,
          worktreePath: repo,
          branchName: 'in-place',
          createdAt: new Date().toISOString(),
        },
        outputDir: outDir,
        commandPolicy: {
          allow: [],
          deny: [],
          requiresHumanApproval: [],
          cwdScope: [repo],
          network: 'disabled',
        },
        runContext: {
          runId: 'run_2',
          nodeId: 'node_2',
          projectId: 'p1',
          repoPath: repo,
          dataDir: join(repo, '.tekon'),
        },
      },
    });

    expect(res.handoffBrief).not.toContain('ghp_1234567890');
    expect(res.handoffBrief).toContain('REDACTED');
  });

  it('satisfies Codex adapter 4-segment outputDir contract for nodes, planning, and follow-up', () => {
    const repo = realpathSync(makeTmp());
    const codexCfg = defaultProviderConfig('codex', repo);
    for (const nodeId of ['run_abc_explore', 'plan-attempt-1', 'followup-12345']) {
      const outputDir = resolveSafeTekonPath(repo, `.tekon/runs/run_abc/${nodeId}`);
      mkdirSync(outputDir, { recursive: true });
      const cmd = buildCodexCommand(codexCfg, {
        prompt: 'hello',
        artifactOutputDir: outputDir,
        runContext: { runId: 'run_abc', nodeId },
      });
      expect(cmd.tool).toBe('codex');
      expect(cmd.args).toContain('--add-dir');
    }
  });

  it('T5: preserves single-line non-protocol JSON stdout (e.g. dynamic blueprint) instead of returning empty assistantText', () => {
    const dir = makeTmp();
    const stdoutPath = join(dir, 'stdout.log');
    const blueprintJson = JSON.stringify({
      summary: '两步调研方案',
      nodes: [{ name: '调研', roleId: 'explorer', docKey: 'research' }],
    });
    writeFileSync(stdoutPath, `${blueprintJson}\n`, 'utf8');

    const parsed = parseProviderStdout(stdoutPath);
    expect(parsed.assistantText).toBe(blueprintJson);
  });

  it('T8: normalizes Claude vs Codex cache reuse percentage (<= 100%) and preserves cacheWriteTokens & costUsd', () => {
    const dir = makeTmp();

    // Claude format: input_tokens (200) excludes cache_read (800) and cache_creation (1000) -> totalInput=2000, cacheReuse=40%
    const claudeOut = join(dir, 'claude.log');
    writeFileSync(
      claudeOut,
      JSON.stringify({
        type: 'result',
        session_id: 'claude_sess_1',
        result: 'done',
        total_cost_usd: 0.042,
        usage: {
          input_tokens: 200,
          cache_read_input_tokens: 800,
          cache_creation_input_tokens: 1000,
          output_tokens: 300,
        },
      }),
      'utf8',
    );
    const claudeParsed = parseProviderStdout(claudeOut);
    expect(claudeParsed.providerThreadId).toBe('claude_sess_1');
    expect(claudeParsed.tokenUsage).toEqual({
      inputTokens: 200,
      cachedInputTokens: 800,
      cacheWriteTokens: 1000,
      outputTokens: 300,
      totalInputTokens: 2000,
      cacheReusePercent: 40,
      costUsd: 0.042,
    });

    // Codex format: input_tokens (2000) ALREADY includes cached_input_tokens (1500) -> totalInput=2000, cacheReuse=75%
    const codexOut = join(dir, 'codex.log');
    writeFileSync(
      codexOut,
      [
        JSON.stringify({ type: 'thread.started', thread_id: 'codex_thr_1' }),
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'agent_message', text: 'codex reply' },
        }),
        JSON.stringify({
          type: 'turn.completed',
          usage: {
            input_tokens: 2000,
            cached_input_tokens: 1500,
            output_tokens: 400,
          },
        }),
      ].join('\n'),
      'utf8',
    );
    const codexParsed = parseProviderStdout(codexOut);
    expect(codexParsed.providerThreadId).toBe('codex_thr_1');
    expect(codexParsed.assistantText).toBe('codex reply');
    expect(codexParsed.tokenUsage).toEqual({
      inputTokens: 2000,
      cachedInputTokens: 1500,
      outputTokens: 400,
      totalInputTokens: 2000,
      cacheReusePercent: 75,
    });
  });

  it('T14: marks handoff truncation explicitly instead of silently slicing at 1500 chars', () => {
    const longText = 'A'.repeat(1800);
    const truncated = truncateHandoffBrief(longText, 1500);
    expect(truncated.truncated).toBe(true);
    expect(truncated.text).toContain('[已截断');
    expect(truncated.text).toContain('1800');

    const shortText = '简短交接摘要';
    const untouched = truncateHandoffBrief(shortText, 1500);
    expect(untouched.truncated).toBe(false);
    expect(untouched.text).toBe(shortText);
  });
});
