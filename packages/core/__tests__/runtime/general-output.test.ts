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
  extractInlineHandoffBlock,
  ingestGeneralNodeOutput,
  isSessionNotFoundFailure,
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

  it('extracts ONLY trailing dedicated ```tekon-handoff fence and never touches business ```json, prose handoff.json, or --- (MF-08)', () => {
    const raw = [
      '# 分析报告',
      '',
      '示例接口响应：',
      '```json',
      '{"id":"inc-1","status":"open","summary":"DB pool full"}',
      '```',
      '',
      '请参考 handoff.json 规范说明。',
      '',
      '---',
      '',
      '```tekon-handoff',
      '{"summary":"确认除零与空数组问题","docTitle":"代码分析报告","docSummary":"边界分析完成"}',
      '```',
    ].join('\n');
    const extracted = extractInlineHandoffBlock(raw);
    expect(extracted.summary).toBe('确认除零与空数组问题');
    expect(extracted.docTitle).toBe('代码分析报告');
    expect(extracted.docSummary).toBe('边界分析完成');
    expect(extracted.cleanedBody).toContain('{"id":"inc-1","status":"open","summary":"DB pool full"}');
    expect(extracted.cleanedBody).toContain('请参考 handoff.json 规范说明。');
    expect(extracted.cleanedBody).toContain('---');
    expect(extracted.cleanedBody).not.toContain('确认除零与空数组问题');

    // Ordinary trailing ```json with ONLY {summary} MUST NOT be stripped!
    const businessTrailing = [
      '# 接口说明',
      '```json',
      '{"summary":"DB pool full"}',
      '```',
    ].join('\n');
    const untouched = extractInlineHandoffBlock(businessTrailing);
    expect(untouched.summary).toBeUndefined();
    expect(untouched.cleanedBody).toBe(businessTrailing);

    // Pure tekon-handoff block with no body returns empty cleanedBody (MF-09)
    const pureMeta = '```tekon-handoff\n{"summary":"only meta"}\n```';
    const pureExtracted = extractInlineHandoffBlock(pureMeta);
    expect(pureExtracted.summary).toBe('only meta');
    expect(pureExtracted.cleanedBody).toBe('');
  });

  it('triggers inline tekon-handoff extraction ONLY on readOnlyWorkspace nodes, redacts secrets, solidifies short bodies (<20 chars), and never solidifies pure metadata (MF-08/09)', async () => {
    const dir = makeTmp();
    const outDir = join(dir, 'out');
    mkdirSync(outDir, { recursive: true });
    const db = openTekonDatabase(join(dir, '.tekon', 'tekon.db'));
    migrateDatabase(db);
    const now = new Date().toISOString();
    db.prepare(`insert into demands (id, title, body, created_at) values ('d1', 'T', 'B', ?)`).run(now);
    db.prepare(`insert into projects (id, name, repo_path, created_at) values ('p1', 'repo', ?, ?)`).run(dir, now);
    db.prepare(`insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at) values ('r1', 'p1', 'd1', 'running', ?, ?)`).run(now, now);
    db.prepare(
      `insert into nodes (id, run_id, role, status, inputs, outputs, gates, dependencies, created_at, updated_at) values ('n1', 'r1', 'explorer', 'running', '[]', '[]', '[]', '[]', ?, ?)`,
    ).run(now, now);
    const repositories = createRepositories(db);
    const store = createArtifactStore({ repoPath: dir, repositories });

    const baseInput = {
      roleConfig: { role: 'explorer', name: 'Explorer' },
      prompt: 'p',
      worktreeLease: {
        id: 'l1',
        runId: 'r1',
        nodeId: 'n1',
        role: 'explorer',
        repoPath: dir,
        worktreePath: dir,
        branchName: 'b1',
        createdAt: new Date().toISOString(),
      },
      outputDir: outDir,
      commandPolicy: {
        allow: [],
        deny: [],
        requiresHumanApproval: [],
        cwdScope: [dir],
        network: 'disabled' as const,
      },
      runContext: {
        runId: 'r1',
        nodeId: 'n1',
        projectId: 'p1',
        repoPath: dir,
        dataDir: join(dir, '.tekon'),
      },
      artifactStore: store,
      requiredArtifactTypes: ['analysis'],
    };

    // 1. Read-only node with short valid body (<20 chars) + secret-bearing tekon-handoff block
    const roShort = await ingestGeneralNodeOutput({
      runInput: { ...baseInput, readOnlyWorkspace: true },
      assistantText:
        '结论：通过\n\n```tekon-handoff\n{"summary":"token is ghp_1234567890abcdefghijklmnopqrstuvwxyz"}\n```',
    });
    expect(roShort.handoffBrief).toContain('[REDACTED_GITHUB_TOKEN]');
    expect(roShort.handoffBrief).not.toContain('ghp_1234567890');
    expect(roShort.artifacts).toHaveLength(1);
    expect(roShort.missingDocumentBody).toBeUndefined();

    // 2. Writable node (readOnlyWorkspace=false) MUST NOT strip tekon-handoff block
    const rwUntouched = await ingestGeneralNodeOutput({
      runInput: { ...baseInput, readOnlyWorkspace: false, requiredArtifactTypes: [] },
      assistantText: '# Body\n\n```tekon-handoff\n{"summary":"should not extract"}\n```',
    });
    expect(rwUntouched.handoffBrief).toContain('# Body');

    // 3. Read-only node with ONLY tekon-handoff block (no body) MUST NOT solidify metadata as artifact,
    // EVEN IF stale/empty handoff.json or <docKey>.md exists in outputDir (MF-09)!
    writeFileSync(join(outDir, 'handoff.json'), '{}', 'utf8');
    writeFileSync(join(outDir, 'analysis.md'), 'STALE_OLD_CONTENT', 'utf8');
    const roPure = await ingestGeneralNodeOutput({
      runInput: { ...baseInput, readOnlyWorkspace: true },
      assistantText: '```tekon-handoff\n{"summary":"meta only"}\n```',
    });
    expect(roPure.artifacts).toHaveLength(0);
    expect(roPure.missingDocumentBody).toBe(true);
    expect(roPure.handoffBrief).toBe('meta only');

    db.close();
  });

  it('parses agy CLI JSON & stream-json outputs accurately, distinguishing protocol errors from ordinary business JSON (MF-04/05)', () => {
    const dir = makeTmp();
    const agyOut = join(dir, 'agy.log');
    writeFileSync(
      agyOut,
      [
        'warning: some non-fatal notice',
        JSON.stringify({
          conversation_id: 'agy_conv_42',
          status: 'SUCCESS',
          response: '## AGY Conclusion\nAll checks passed.',
          usage: {
            input_tokens: 4000,
            cache_read_tokens: 1000,
            output_tokens: 250,
          },
        }),
      ].join('\n'),
      'utf8',
    );
    const parsed = parseProviderStdout('agy', agyOut);
    expect(parsed.providerThreadId).toBe('agy_conv_42');
    expect(parsed.assistantText).toBe('## AGY Conclusion\nAll checks passed.');
    expect(parsed.protocolError).toBeUndefined();
    expect(parsed.tokenUsage).toEqual({
      inputTokens: 4000,
      cachedInputTokens: 1000,
      outputTokens: 250,
      totalInputTokens: 4000,
      cacheReusePercent: 25,
    });

    // Ordinary Markdown containing a ```json {"status":"ERROR","error":"bad"}``` code fence MUST NOT be treated as an AGY protocol error
    const mdFenceOut = join(dir, 'md-fence.log');
    const mdContent = [
      '# 错误响应示例',
      '',
      '```json',
      '{"status":"ERROR","error":"bad"}',
      '```',
      '',
      '以上为接口文档示例。',
    ].join('\n');
    writeFileSync(mdFenceOut, mdContent, 'utf8');
    const mdParsed = parseProviderStdout('agy', mdFenceOut);
    expect(mdParsed.protocolError).toBeUndefined();
    expect(mdParsed.assistantText).toBe(mdContent);

    // Ordinary business JSON {"status":"pending"} MUST NOT be treated as an AGY protocol error
    const bizOut = join(dir, 'biz.log');
    writeFileSync(bizOut, '{"status":"pending"}\n', 'utf8');
    const bizParsed = parseProviderStdout('agy', bizOut);
    expect(bizParsed.protocolError).toBeUndefined();
    expect(bizParsed.assistantText).toBe('{"status":"pending"}');

    // Pretty-printed multi-line AGY ERROR JSON (>16 KiB) IS detected as protocolError
    const prettyErrOut = join(dir, 'pretty-err.log');
    writeFileSync(
      prettyErrOut,
      JSON.stringify(
        {
          conversation_id: '',
          status: 'ERROR',
          response: '',
          error: `quota exhausted: ${'z'.repeat(20_000)}`,
          finished_reason: 'error',
        },
        null,
        2,
      ),
      'utf8',
    );
    const prettyParsed = parseProviderStdout('agy', prettyErrOut);
    expect(prettyParsed.protocolError).toContain('quota exhausted');
    expect(prettyParsed.assistantText).toBeUndefined();

    // CRLF warning + multi-line AGY ERROR without conversation_id (MF-04)
    const crlfErrOut = join(dir, 'crlf-err.log');
    writeFileSync(
      crlfErrOut,
      'warning: deprecation notice\r\n{\r\n  "status": "ERROR",\r\n  "error": "missing conv id boom"\r\n}\r\n',
      'utf8',
    );
    const crlfParsed = parseProviderStdout('agy', crlfErrOut);
    expect(crlfParsed.protocolError).toBe('missing conv id boom');

    // AGY init + multi-line nested result ERROR without conversation_id (MF-04)
    const nestedErrOut = join(dir, 'nested-err.log');
    writeFileSync(
      nestedErrOut,
      [
        JSON.stringify({ event: 'init', conversation_id: 'c-init', init: {} }),
        '{\n  "event": "result",\n  "result": {\n    "status": "ERROR",\n    "error": "nested boom"\n  }\n}',
      ].join('\r\n'),
      'utf8',
    );
    const nestedParsed = parseProviderStdout('agy', nestedErrOut);
    expect(nestedParsed.providerThreadId).toBe('c-init');
    expect(nestedParsed.protocolError).toBe('nested boom');

    // AGY stream-json init without final result event reports protocolError (MF-04)
    const truncatedStreamOut = join(dir, 'trunc-stream.log');
    writeFileSync(
      truncatedStreamOut,
      `${JSON.stringify({ event: 'init', conversation_id: 'c-trunc', init: {} })}\n`,
      'utf8',
    );
    const truncParsed = parseProviderStdout('agy', truncatedStreamOut);
    expect(truncParsed.protocolError).toContain('without a final result');

    // Claude warning + CRLF multi-line is_error: true JSON (MF-04)
    const claudeWarnErrOut = join(dir, 'claude-warn-err.log');
    writeFileSync(
      claudeWarnErrOut,
      'warning: node deprecation\r\n{\r\n  "type": "result",\r\n  "is_error": true,\r\n  "result": "Not logged in"\r\n}\r\n',
      'utf8',
    );
    const claudeWarnParsed = parseProviderStdout('claude-code', claudeWarnErrOut);
    expect(claudeWarnParsed.protocolError).toBe('Not logged in');

    // Codex bare {"type":"error","message":"..."} and codeless/messageless {"type":"error","error":{"code":429}} are BOTH recognized as protocolError (MF-04)
    const codexBareErrOut = join(dir, 'codex-bare-err.log');
    writeFileSync(
      codexBareErrOut,
      `${JSON.stringify({ type: 'error', message: 'bare codex error' })}\n`,
      'utf8',
    );
    const codexBareParsed = parseProviderStdout('codex', codexBareErrOut);
    expect(codexBareParsed.protocolError).toBe('bare codex error');

    const codexCodeErrOut = join(dir, 'codex-code-err.log');
    writeFileSync(
      codexCodeErrOut,
      `${JSON.stringify({ type: 'error', error: { code: 429 } })}\n`,
      'utf8',
    );
    const codexCodeParsed = parseProviderStdout('codex', codexCodeErrOut);
    expect(codexCodeParsed.protocolError).toContain('429');
    expect(codexCodeParsed.assistantText).toBeUndefined();

    // Bare {"type":"error"} without message/error/code still sets protocolError and never falls back to assistantText
    const codexMinErrOut = join(dir, 'codex-min-err.log');
    writeFileSync(codexMinErrOut, '{"type":"error"}\n', 'utf8');
    const codexMinParsed = parseProviderStdout('codex', codexMinErrOut);
    expect(codexMinParsed.protocolError).toBe('Codex reported an error');
    expect(codexMinParsed.assistantText).toBeUndefined();

    // Codex protocol item with empty text MUST keep assistantText undefined (never raw JSON fallback)
    const codexEmptyMsgOut = join(dir, 'codex-empty-msg.log');
    writeFileSync(
      codexEmptyMsgOut,
      `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '' } })}\n`,
      'utf8',
    );
    const codexEmptyParsed = parseProviderStdout('codex', codexEmptyMsgOut);
    expect(codexEmptyParsed.assistantText).toBeUndefined();

    // Linear-time O(N) guard against adversarial unbalanced JSON and repeated 'resume ' (MF-04/MF-05)
    const advJsonOut = join(dir, 'adv-json.log');
    writeFileSync(advJsonOut, `${'{"a":\n'.repeat(4000)}}`, 'utf8');
    const t0 = performance.now();
    parseProviderStdout('agy', advJsonOut);
    expect(isSessionNotFoundFailure('resume '.repeat(8000))).toBe(false);
    expect(performance.now() - t0).toBeLessThan(100);

    // Tightened isSessionNotFoundFailure (MF-05)
    expect(isSessionNotFoundFailure('error: conversation "abc-1" not found')).toBe(true);
    expect(isSessionNotFoundFailure('', 'session_not_found')).toBe(true);
    expect(isSessionNotFoundFailure('cannot resume: permission denied')).toBe(false);
    expect(isSessionNotFoundFailure('cannot resume: 401 unauthorized')).toBe(false);
    expect(isSessionNotFoundFailure('cannot resume right now')).toBe(false);
    expect(isSessionNotFoundFailure('cannot resume: API key expired')).toBe(false);
    expect(isSessionNotFoundFailure('cannot resume: config file not found')).toBe(false);
    expect(isSessionNotFoundFailure('resume: model not found')).toBe(false);
    expect(isSessionNotFoundFailure('invalid session token')).toBe(false);
    expect(isSessionNotFoundFailure('invalid session: token expired')).toBe(false);
    expect(isSessionNotFoundFailure('session permission not found')).toBe(false);
    expect(isSessionNotFoundFailure('session file not found')).toBe(false);
    expect(isSessionNotFoundFailure('session_not_found: invalid bearer token')).toBe(false);
    expect(isSessionNotFoundFailure('429 rate_limit_exceeded session_not_found')).toBe(false);

    // AGY headless denied_actions with empty or 1-sentence aborted opener must fail closed (never fake success)
    const agyDeniedEmpty = join(dir, 'agy-denied-empty.log');
    writeFileSync(
      agyDeniedEmpty,
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'c-denied-1',
          status: 'SUCCESS',
          response: '',
          num_turns: 1,
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
        },
      }),
      'utf8',
    );
    expect(parseProviderStdout('agy', agyDeniedEmpty).protocolError).toMatch(/AGY_ACTION_DENIED.*Bash/u);

    const agyDeniedAborted = join(dir, 'agy-denied-aborted.log');
    writeFileSync(
      agyDeniedAborted,
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'c-denied-2',
          status: 'SUCCESS',
          response: "I'll start by reading the blueprint.",
          num_turns: 1,
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
        },
      }),
      'utf8',
    );
    const parsedAborted = parseProviderStdout('agy', agyDeniedAborted);
    expect(parsedAborted.protocolError).toMatch(/AGY_ACTION_DENIED/u);
    expect(parsedAborted.assistantText).toBeUndefined();
  });
});
