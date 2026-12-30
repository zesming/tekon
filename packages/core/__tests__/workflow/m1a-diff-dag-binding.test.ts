import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRemoteEscapeLinks,
  buildSanitizedProbeCatalog,
  checkWriteScopeCompliance,
  commitDiffReviewBatch,
  computeGitDiffFileDetail,
  computeGitDiffSummary,
  computeWorktreeContentDigest,
  createAgentDiscoveryRegistry,
  createDiffCommentDraft,
  createProviderAdapterResolver,
  createWorkbenchRuntime,
  createWriteQueue,
  DEFAULT_HUB_SETTINGS,
  migrateDatabase,
  migrateDiffCommentsAfterRework,
  openTekonDatabase,
  resolveNodeAgentBinding,
  resumeFanInMergeAfterResolution,
  rollbackDiffReviewBatch,
  startFanInMerge,
  takeoverBranchHasUniqueCommits,
  validateWorkflowDag,
  type AgentAdapter,
  type AgentDiscoveryRegistry,
  type AgentRunInput,
  type AgentRunResult,
} from '../../src/index.js';

const BUILTIN_ROLES_DIR = resolve(import.meta.dirname, '../../../../roles');
const BUILTIN_WORKFLOWS_DIR = resolve(import.meta.dirname, '../../../../workflows');

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tekon Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'index.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

describe('M1a D4/D5/D6: Code Diff, Escape Hatch, DAG Parallel Fan-in & Dynamic Probe Binding', () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { force: true, recursive: true });
    }
  });

  it('D4: computes structured git diff, persists atomic line review batch with idempotency, migrates comments after rework, and builds escape hatch links & digests', () => {
    const repo = makeTmp('tekon-d4-repo-');
    const baseSha = initGitRepo(repo);

    writeFileSync(
      join(repo, 'index.ts'),
      'export const a = 1;\nexport const b = 42;\nexport const c = 3;\n',
      'utf8',
    );
    execFileSync('git', ['add', 'index.ts'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'update index'], { cwd: repo, stdio: 'ignore' });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

    const summary = computeGitDiffSummary({
      repoPath: repo,
      scopeKind: 'run',
      baseSha,
      headSha,
    });
    expect(summary.files).toHaveLength(1);
    expect(summary.files[0]!.path).toBe('index.ts');
    expect(summary.totalAdditions).toBe(2);
    expect(summary.totalDeletions).toBe(1);

    const detail = computeGitDiffFileDetail({
      repoPath: repo,
      scopeKind: 'run',
      baseSha,
      headSha,
      filePath: 'index.ts',
    });
    expect(detail.hunks.length).toBeGreaterThan(0);
    expect(detail.hunks[0]!.lines.some((l) => l.type === 'add' && l.text.includes('42'))).toBe(true);

    // Diff comment drafts -> atomic batch submit -> idempotent replay -> post-rework shift migration
    mkdirSync(join(repo, '.tekon'), { recursive: true });
    const db = openTekonDatabase({ filename: join(repo, '.tekon', 'tekon.sqlite') });
    migrateDatabase(db);
    try {
      const now = new Date().toISOString();
      db.exec(`
        insert into demands (id, title, body, created_at) values ('d1', 'T', 'B', '${now}');
        insert into projects (id, name, repo_path, created_at) values ('p1', 'P', '${repo}', '${now}');
        insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at)
          values ('run_d4', 'p1', 'd1', 'paused', '${now}', '${now}');
      `);

      const c1 = createDiffCommentDraft(db, {
        runId: 'run_d4',
        scopeKind: 'run',
        baseSha,
        headSha,
        filePath: 'index.ts',
        side: 'new',
        startLine: 2,
        endLine: 2,
        snippet: 'export const b = 42;',
        body: '请改为常量 NAMED_B',
      });
      // MF-20: Draft from a different scope ('node') MUST NOT be swept into a 'run' review batch!
      createDiffCommentDraft(db, {
        runId: 'run_d4',
        scopeKind: 'node',
        nodeId: 'other_node',
        baseSha,
        headSha,
        filePath: 'index.ts',
        side: 'new',
        startLine: 1,
        endLine: 1,
        snippet: 'export const a = 1;',
        body: '其他范围草稿',
      });

      const sub1 = commitDiffReviewBatch(db, {
        runId: 'run_d4',
        targetNodeId: 'run_d4_coder',
        scopeKind: 'run',
        baseSha,
        headSha,
        action: 'rework',
        summaryNote: '请修复魔数',
        idempotencyKey: 'idem-001',
      });
      expect(sub1.replayed).toBe(false);
      expect(sub1.comments).toHaveLength(1);
      expect(sub1.formattedFeedback).toContain('`index.ts` (new L2)');
      expect(sub1.formattedFeedback).toContain('请改为常量 NAMED_B');

      // Idempotent replay returns exact same batch
      const sub2 = commitDiffReviewBatch(db, {
        runId: 'run_d4',
        targetNodeId: 'run_d4_coder',
        scopeKind: 'run',
        baseSha,
        headSha,
        action: 'rework',
        summaryNote: '请修复魔数',
        idempotencyKey: 'idem-001',
      });
      expect(sub2.replayed).toBe(true);
      expect(sub2.batch.id).toBe(sub1.batch.id);

      // Post-rework line migration shifts snippet down by 2 lines
      const migrated = migrateDiffCommentsAfterRework(db, {
        runId: 'run_d4',
        targetNodeId: 'run_d4_coder',
        readNewFileContent: () =>
          '// comment 1\n// comment 2\nexport const a = 1;\nexport const b = 42;\n',
      });
      expect(migrated.migrated).toBe(1);
      expect(migrated.outdated).toBe(0);
      const updatedRow = db
        .prepare('select status, migrated_start_line from diff_review_comments where id = ?')
        .get(c1.id) as { status: string; migrated_start_line: number };
      expect(updatedRow.status).toBe('migrated');
      expect(updatedRow.migrated_start_line).toBe(4);
    } finally {
      db.close();
    }

    // Escape hatch full-content untracked file digest (C-03) & remote links
    writeFileSync(join(repo, 'new-notes.txt'), 'v1', 'utf8');
    const digest1 = computeWorktreeContentDigest(repo);
    writeFileSync(join(repo, 'new-notes.txt'), 'v2-changed-content', 'utf8');
    const digest2 = computeWorktreeContentDigest(repo);
    expect(digest1).not.toBe(digest2);

    const links = buildRemoteEscapeLinks(repo, {
      ...DEFAULT_HUB_SETTINGS,
      sshHostAlias: 'my-mac-studio',
    });
    expect(links.vscodeRemoteUri).toContain('vscode://vscode-remote/ssh-remote+my-mac-studio');
    expect(links.sshCommand).toContain("ssh -t 'my-mac-studio'");
    expect(takeoverBranchHasUniqueCommits(repo, 'HEAD', baseSha)).toBe(true);
  });

  it('D5: validates DAG rules, enforces writeScope compliance, handles 3-branch fan-in mid-conflict resume, and runs parallel coder waves in workbench-runtime', async () => {
    // 1) Static DAG validation
    expect(
      validateWorkflowDag([
        { id: 'a', workspace: 'worktree', dependencies: [], writeScope: ['src/a/'] },
        { id: 'b', workspace: 'worktree', dependencies: [], writeScope: ['src/a/sub/'] },
        { id: 'm', workspace: 'none', dependencies: ['a', 'b'], merge: true },
      ]).valid,
    ).toBe(false);

    expect(
      validateWorkflowDag([
        { id: 'a', workspace: 'worktree', dependencies: [], writeScope: ['src/a/'] },
        { id: 'b', workspace: 'worktree', dependencies: [], writeScope: ['src/b/'] },
        { id: 'm', workspace: 'none', dependencies: ['a', 'b'], merge: true },
      ]).valid,
    ).toBe(true);

    // 2) Post-execution writeScope compliance check (including MF-16 glob `src/**/*.ts` & backslash literal safety)
    expect(checkWriteScopeCompliance(['src/a/foo.ts'], ['src/a/']).ok).toBe(true);
    expect(checkWriteScopeCompliance(['src/main.ts', 'src/lib/deep/a.ts'], ['src/**/*.ts']).ok).toBe(true);
    expect(checkWriteScopeCompliance(['src\\a.ts'], ['src/**/*.ts']).ok).toBe(false);
    expect(checkWriteScopeCompliance(['src/a/foo.ts', 'src/b/bar.ts'], ['src/a/']).ok).toBe(false);

    // 3) 3-branch fan-in merge with mid-sequence conflict + remainingBranches preservation (C-05)
    const mRepo = makeTmp('tekon-d5-merge-');
    const baseSha = initGitRepo(mRepo);
    // MF-20: Live diff summary digest MUST match canonical computeWorktreeContentDigest identically!
    const liveSummary = computeGitDiffSummary({
      repoPath: mRepo,
      scopeKind: 'live',
      baseSha,
      headSha: baseSha,
      worktreePath: mRepo,
    });
    expect(liveSummary.liveDigest).toBe(computeWorktreeContentDigest(mRepo));
    execFileSync('git', ['branch', 'tekon-delivery/run_m', baseSha], { cwd: mRepo, stdio: 'ignore' });

    const makeBranch = (name: string, file: string, content: string): string => {
      execFileSync('git', ['checkout', '-b', name, baseSha], { cwd: mRepo, stdio: 'ignore' });
      writeFileSync(join(mRepo, file), content, 'utf8');
      execFileSync('git', ['add', file], { cwd: mRepo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', `commit ${name}`], { cwd: mRepo, stdio: 'ignore' });
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: mRepo, encoding: 'utf8' }).trim();
    };
    const sha1 = makeBranch('b1', 'shared.txt', 'branch 1 value\n');
    const sha2 = makeBranch('b2', 'shared.txt', 'branch 2 conflicting value\n');
    const sha3 = makeBranch('b3', 'extra.txt', 'branch 3 independent\n');
    execFileSync('git', ['checkout', 'main'], { cwd: mRepo, stdio: 'ignore' });

    const startRes = startFanInMerge({
      repoPath: mRepo,
      runId: 'run_m',
      mergeNodeId: 'merge1',
      deliveryRef: 'refs/heads/tekon-delivery/run_m',
      baseSha,
      decisionVersion: 1,
      branches: [
        { nodeId: 'n1', branchName: 'b1', commitSha: sha1 },
        { nodeId: 'n2', branchName: 'b2', commitSha: sha2 },
        { nodeId: 'n3', branchName: 'b3', commitSha: sha3 },
      ],
    });
    expect(startRes.status).toBe('conflict');
    if (startRes.status !== 'conflict') return;
    expect(startRes.state.conflictingBranch?.branchName).toBe('b2');
    expect(startRes.state.remainingBranches.map((b) => b.branchName)).toEqual(['b3']);
    expect(startRes.state.conflictFiles).toContain('shared.txt');

    // User resolves conflict in the dedicated merge worktree, but leaves an untracked note file ->
    // MF-17: MUST refuse (MERGE_WORKTREE_DIRTY) and preserve worktree so human edit is never lost!
    writeFileSync(join(startRes.state.worktreePath, 'shared.txt'), 'resolved 1+2\n', 'utf8');
    execFileSync('git', ['add', 'shared.txt'], { cwd: startRes.state.worktreePath, stdio: 'ignore' });
    writeFileSync(join(startRes.state.worktreePath, 'human-notes.txt'), 'do not wipe me\n', 'utf8');
    // MF-17: Re-invoking startFanInMerge while merge worktree exists MUST fail-closed without wiping it!
    expect(() =>
      startFanInMerge({
        repoPath: mRepo,
        runId: 'run_m',
        mergeNodeId: 'merge1',
        deliveryRef: 'refs/heads/tekon-delivery/run_m',
        baseSha,
        decisionVersion: 2,
        branches: [
          { nodeId: 'n1', branchName: 'b1', commitSha: sha1 },
          { nodeId: 'n2', branchName: 'b2', commitSha: sha2 },
        ],
      }),
    ).toThrow(/MERGE_WORKTREE_EXISTS/u);
    expect(existsSync(join(startRes.state.worktreePath, 'human-notes.txt'))).toBe(true);
    expect(() =>
      resumeFanInMergeAfterResolution({
        repoPath: mRepo,
        state: startRes.state,
      }),
    ).toThrow(/MERGE_WORKTREE_DIRTY/u);
    expect(existsSync(join(startRes.state.worktreePath, 'human-notes.txt'))).toBe(true);

    // After removing the untracked scratch file, resume completes cleanly!
    rmSync(join(startRes.state.worktreePath, 'human-notes.txt'), { force: true });
    const resumeRes = resumeFanInMergeAfterResolution({
      repoPath: mRepo,
      state: startRes.state,
    });
    expect(resumeRes.status).toBe('merged');
    if (resumeRes.status !== 'merged') return;
    expect(resumeRes.completedBranches.map((b) => b.branchName)).toEqual(['b1', 'b2', 'b3']);
    // MF-17: Idempotent crash-recovery replay after deliveryRef already advanced returns merged cleanly!
    const replayedMerge = resumeFanInMergeAfterResolution({
      repoPath: mRepo,
      state: startRes.state,
    });
    expect(replayedMerge.status).toBe('merged');
    if (replayedMerge.status === 'merged') {
      expect(replayedMerge.finalSha).toBe(resumeRes.finalSha);
    }
    // Both resolved shared.txt AND b3's extra.txt are on the delivery branch!
    const sharedFinal = execFileSync('git', ['show', 'refs/heads/tekon-delivery/run_m:shared.txt'], {
      cwd: mRepo,
      encoding: 'utf8',
    });
    const extraFinal = execFileSync('git', ['show', 'refs/heads/tekon-delivery/run_m:extra.txt'], {
      cwd: mRepo,
      encoding: 'utf8',
    });
    expect(sharedFinal).toBe('resolved 1+2\n');
    expect(extraFinal).toBe('branch 3 independent\n');

    // 4) Real workbench-runtime parallel DAG execution (2 concurrent coder branches -> fan-in merge -> reviewer)
    const dagRepo = makeTmp('tekon-d5-dag-');
    initGitRepo(dagRepo);
    mkdirSync(join(dagRepo, '.tekon', 'workflows'), { recursive: true });
    writeFileSync(
      join(dagRepo, '.tekon', 'workflows', 'parallel-dev.yaml'),
      `id: parallel-dev
name: Parallel Dev
description: Two parallel coders merged before review
nodes:
  - id: fe
    name: 前端实现
    role: coder
    workspace: worktree
    dependsOn: []
    writeScope:
      - frontend/
  - id: be
    name: 后端实现
    role: coder
    workspace: worktree
    dependsOn: []
    writeScope:
      - backend/
  - id: rev
    name: 汇总审查
    role: reviewer
    workspace: none
    dependsOn:
      - fe
      - be
    merge: true
`,
      'utf8',
    );

    const db = openTekonDatabase({ filename: join(dagRepo, '.tekon', 'tekon.sqlite') });
    migrateDatabase(db);
    const writeQueue = createWriteQueue();
    let maxConcurrent = 0;
    let currentConcurrent = 0;
    let reviewerSawBothFiles = false;

    const parallelAdapter: AgentAdapter = {
      async runAgent(input: AgentRunInput): Promise<AgentRunResult> {
        currentConcurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
        await new Promise((r) => setTimeout(r, 150));
        try {
          if (input.runContext.nodeId.endsWith('_fe')) {
            mkdirSync(join(input.worktreeLease.worktreePath, 'frontend'), { recursive: true });
            writeFileSync(
              join(input.worktreeLease.worktreePath, 'frontend', 'app.tsx'),
              'export const App = () => null;\n',
              'utf8',
            );
          } else if (input.runContext.nodeId.endsWith('_be')) {
            mkdirSync(join(input.worktreeLease.worktreePath, 'backend'), { recursive: true });
            writeFileSync(
              join(input.worktreeLease.worktreePath, 'backend', 'api.ts'),
              'export const api = () => "ok";\n',
              'utf8',
            );
          } else if (input.runContext.nodeId.endsWith('_rev')) {
            reviewerSawBothFiles =
              existsSync(join(input.worktreeLease.worktreePath, 'frontend', 'app.tsx')) &&
              existsSync(join(input.worktreeLease.worktreePath, 'backend', 'api.ts'));
          }
          return {
            provider: 'codex',
            exitCode: 0,
            durationMs: 40,
            outputFiles: [],
            assistantText: `Done ${input.runContext.nodeId}`,
          };
        } finally {
          currentConcurrent -= 1;
        }
      },
    };

    const discovery: AgentDiscoveryRegistry = {
      ...createAgentDiscoveryRegistry(),
      async getSnapshot() {
        return {
          scannedAt: new Date().toISOString(),
          agents: [
            {
              id: 'codex',
              name: 'Codex',
              status: 'ready',
              executable: true,
              models: ['gpt-6.3-astra'],
              efforts: ['high'],
              capabilities: [],
            },
            {
              id: 'claude-code',
              name: 'Claude Code',
              status: 'ready',
              executable: true,
              models: ['claude-sonnet-4-5'],
              efforts: ['high'],
              capabilities: [],
            },
          ],
        };
      },
      async refresh() {
        return this.getSnapshot();
      },
    };

    const runtime = createWorkbenchRuntime({
      db,
      writeQueue,
      repoPath: dagRepo,
      builtInRolesDir: BUILTIN_ROLES_DIR,
      builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
      discovery,
      resolver: createProviderAdapterResolver({
        defaultDriver: 'codex',
        adapters: { codex: parallelAdapter, 'claude-code': parallelAdapter },
      }),
    });

    try {
      const created = await runtime.createTask({
        mode: 'static',
        templateId: 'parallel-dev',
        prompt: 'Parallel frontend and backend implementation',
      });
      await runtime.waitForIdle(created.runId);
      const detail = runtime.getTaskDetail(created.runId);
      expect(detail.status).toBe('passed');
      expect(maxConcurrent).toBe(2);
      expect(reviewerSawBothFiles).toBe(true);
    } finally {
      await runtime.shutdown();
      db.close();
    }
  }, 30_000);

  it('D6: sanitizes probe catalog (excluding unready/dsh-headless/secrets) and enforces 5-level agent binding', () => {
    const snap = {
      scannedAt: '2026-12-29T10:00:00.000Z',
      agents: [
        {
          id: 'dsh-headless',
          name: 'DSH',
          status: 'ready' as const,
          executable: true,
          models: ['internal'],
          efforts: ['high'],
          capabilities: [],
        },
        {
          id: 'codex',
          name: 'Codex',
          status: 'ready' as const,
          executable: true,
          models: ['gpt-6.3-astra'],
          efforts: ['medium', 'high'],
          capabilities: ['code'],
        },
        {
          id: 'broken-cli',
          name: 'Broken',
          status: 'not_installed' as const,
          executable: false,
          models: ['foo'],
          efforts: ['default'],
          capabilities: [],
        },
      ],
    };
    const cat1 = buildSanitizedProbeCatalog(snap);
    const cat2 = buildSanitizedProbeCatalog({ ...snap, scannedAt: '2026-12-29T11:00:00.000Z' });
    expect(cat1.drivers.map((d) => d.driver)).toEqual(['codex']);
    // Semantic hash ignores probedAt timestamp
    expect(cat1.catalogSha256).toBe(cat2.catalogSha256);

    // 5-level binding: explicit > roleDefault > recommendation > systemDefault
    const bound = resolveNodeAgentBinding({
      nodeExplicit: { model: 'gpt-6.3-astra' },
      roleDefault: { driver: 'codex', model: 'default', effort: 'medium' },
      recommendation: { driver: 'codex', model: 'gpt-6.3-astra', effort: 'high', reason: 'best' },
      systemDefault: { driver: 'codex' },
      catalog: cat1,
      readOnlyWorkspace: true,
      requiresDynamicMcp: false,
    });
    expect(bound.driver).toBe('codex');
    expect(bound.model).toBe('gpt-6.3-astra');
    expect(bound.effort).toBe('medium');

    // When roleDefault has no effort, recommendation fills it in
    const boundFromRec = resolveNodeAgentBinding({
      nodeExplicit: {},
      roleDefault: { driver: 'codex' },
      recommendation: { driver: 'codex', model: 'gpt-6.3-astra', effort: 'high', reason: 'best' },
      systemDefault: { driver: 'codex' },
      catalog: cat1,
      readOnlyWorkspace: true,
      requiresDynamicMcp: false,
    });
    expect(boundFromRec.effort).toBe('high');
  });

  it('MF-16/MF-18/MF-20 regressions: tab filename diff, checkpoint retryNode bypass block, and idempotent rework recovery', async () => {
    // MF-16: Filenames containing literal tab characters are parsed intact
    const tabRepo = makeTmp('tekon-mf16-tab-');
    const baseSha = initGitRepo(tabRepo);
    writeFileSync(join(tabRepo, 'a\tb.ts'), 'export const t = 1;\n', 'utf8');
    execFileSync('git', ['add', 'a\tb.ts'], { cwd: tabRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add tab filename'], { cwd: tabRepo, stdio: 'ignore' });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tabRepo, encoding: 'utf8' }).trim();
    const tabSummary = computeGitDiffSummary({
      repoPath: tabRepo,
      scopeKind: 'run',
      baseSha,
      headSha,
    });
    expect(tabSummary.files.map((f) => f.path)).toContain('a\tb.ts');

    // MF-18: Pausing at confirm_checkpoint blocks retryNode & reworkFromNode on downstream node!
    const cpRepo = makeTmp('tekon-mf18-cp-');
    initGitRepo(cpRepo);
    mkdirSync(join(cpRepo, '.tekon', 'workflows'), { recursive: true });
    writeFileSync(
      join(cpRepo, '.tekon', 'workflows', 'cp-guard.yaml'),
      `id: cp-guard
name: Checkpoint Guard
description: Two-node serial workflow with confirmAfter on step 1
nodes:
  - id: step1
    name: 第一步
    role: designer
    workspace: none
    confirmAfter: true
  - id: step2
    name: 第二步
    role: reviewer
    workspace: none
`,
      'utf8',
    );
    const db = openTekonDatabase({ filename: ':memory:' });
    migrateDatabase(db);
    const writeQueue = createWriteQueue();
    const mockAdapter: AgentAdapter = {
      async runAgent(input: AgentRunInput): Promise<AgentRunResult> {
        return {
          provider: 'codex',
          exitCode: 0,
          assistantText: `ok ${input.runContext.nodeId}`,
          outputFiles: [],
          durationMs: 10,
        };
      },
    };
    const discovery: AgentDiscoveryRegistry = {
      async getSnapshot() {
        return {
          scannedAt: new Date().toISOString(),
          agents: [
            {
              id: 'codex',
              name: 'Codex',
              status: 'ready',
              executable: true,
              models: ['gpt-6.3-astra'],
              efforts: ['high'],
              capabilities: [],
            },
            {
              id: 'claude-code',
              name: 'Claude Code',
              status: 'ready',
              executable: true,
              models: ['claude-sonnet-4-5'],
              efforts: ['high'],
              capabilities: [],
            },
            {
              id: 'agy',
              name: 'Antigravity',
              status: 'ready',
              executable: true,
              models: ['gemini-4-neon-high'],
              efforts: ['high'],
              capabilities: [],
            },
          ],
        };
      },
      async refresh() {
        return this.getSnapshot();
      },
    };
    const runtime = createWorkbenchRuntime({
      db,
      writeQueue,
      repoPath: cpRepo,
      builtInRolesDir: BUILTIN_ROLES_DIR,
      builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
      discovery,
      resolver: createProviderAdapterResolver({
        defaultDriver: 'codex',
        adapters: { codex: mockAdapter, 'claude-code': mockAdapter, agy: mockAdapter },
      }),
    });
    try {
      const started = await runtime.createTask({
        prompt: 'Verify checkpoint guard',
        mode: 'static',
        templateId: 'cp-guard',
      });
      const runId = started.task.runId;
      const deadline = Date.now() + 10_000;
      let detail = runtime.getTaskDetail(runId);
      while (Date.now() < deadline && detail.status === 'running') {
        await new Promise((r) => setTimeout(r, 40));
        detail = runtime.getTaskDetail(runId);
      }
      expect(detail.nodes[0]).toMatchObject({ status: 'paused' });
      expect(detail.status).toBe('paused');
      expect(detail.pauseReason).toBe('confirm_checkpoint');
      const step1Id = detail.nodes[0]!.id;
      const step2Id = detail.nodes[1]!.id;
      // Step 1 MUST remain 'paused' until explicitly approved (not 'passed')!
      expect(detail.nodes[0]!.status).toBe('paused');

      // Attempting to bypass checkpoint via retryNode or reworkFromNode on step2 MUST fail!
      await expect(runtime.retryNode(runId, step2Id)).rejects.toThrow(
        /CHECKPOINT_APPROVAL_REQUIRED/u,
      );
      await expect(runtime.reworkFromNode(runId, step2Id, 'bypass attempt')).rejects.toThrow(
        /CHECKPOINT_APPROVAL_REQUIRED/u,
      );

      // Approving checkpoint transitions step1 -> passed and completes step2!
      await runtime.approveCheckpoint(runId, {
        expectedDecisionVersion: detail.decisionVersion,
        expectedNodeId: step1Id,
      });
      const doneDeadline = Date.now() + 10_000;
      let done = runtime.getTaskDetail(runId);
      while (Date.now() < doneDeadline && done.status === 'running') {
        await new Promise((r) => setTimeout(r, 40));
        done = runtime.getTaskDetail(runId);
      }
      expect(done.status).toBe('passed');
    } finally {
      db.close();
    }

    // MF-15: Real 3-layer Git DAG (A -> C -> Merge <- B) — C starts from A's commit, defers promotion without CAS error,
    // and Merge delivers A + C + B into delivery branch!
    const multiRepo = makeTmp('tekon-mf15-3layer-');
    initGitRepo(multiRepo);
    mkdirSync(join(multiRepo, '.tekon', 'workflows'), { recursive: true });
    writeFileSync(
      join(multiRepo, '.tekon', 'workflows', 'three-layer-dag.yaml'),
      `id: three-layer-dag
name: Three Layer DAG
description: A -> C -> Merge <- B
nodes:
  - id: a
    name: Node A
    role: coder
    workspace: worktree
    dependsOn: []
    writeScope:
      - pkg-a/
  - id: b
    name: Node B
    role: coder
    workspace: worktree
    dependsOn: []
    writeScope:
      - pkg-b/
  - id: c
    name: Node C
    role: coder
    workspace: worktree
    dependsOn:
      - a
    writeScope:
      - pkg-a/
  - id: merge
    name: Final Review
    role: reviewer
    workspace: none
    dependsOn:
      - c
      - b
    merge: true
`,
      'utf8',
    );
    const db3 = openTekonDatabase({ filename: join(multiRepo, '.tekon', 'tekon.sqlite') });
    migrateDatabase(db3);
    let nodeCSawFileA = false;
    let mergeSawAllThree = false;
    const multiAdapter: AgentAdapter = {
      async runAgent(input: AgentRunInput): Promise<AgentRunResult> {
        if (input.runContext.nodeId.endsWith('_a')) {
          mkdirSync(join(input.worktreeLease.worktreePath, 'pkg-a'), { recursive: true });
          writeFileSync(join(input.worktreeLease.worktreePath, 'pkg-a', 'a.ts'), 'export const A = 1;\n', 'utf8');
        } else if (input.runContext.nodeId.endsWith('_b')) {
          mkdirSync(join(input.worktreeLease.worktreePath, 'pkg-b'), { recursive: true });
          writeFileSync(join(input.worktreeLease.worktreePath, 'pkg-b', 'b.ts'), 'export const B = 2;\n', 'utf8');
        } else if (input.runContext.nodeId.endsWith('_c')) {
          nodeCSawFileA = existsSync(join(input.worktreeLease.worktreePath, 'pkg-a', 'a.ts'));
          writeFileSync(join(input.worktreeLease.worktreePath, 'pkg-a', 'c.ts'), 'export const C = 3;\n', 'utf8');
        } else if (input.runContext.nodeId.endsWith('_merge')) {
          mergeSawAllThree =
            existsSync(join(input.worktreeLease.worktreePath, 'pkg-a', 'a.ts')) &&
            existsSync(join(input.worktreeLease.worktreePath, 'pkg-a', 'c.ts')) &&
            existsSync(join(input.worktreeLease.worktreePath, 'pkg-b', 'b.ts'));
        }
        return {
          provider: 'codex',
          exitCode: 0,
          durationMs: 15,
          outputFiles: [],
          assistantText: `Done ${input.runContext.nodeId}`,
        };
      },
    };
    const rt3 = createWorkbenchRuntime({
      db: db3,
      writeQueue: createWriteQueue(),
      repoPath: multiRepo,
      builtInRolesDir: BUILTIN_ROLES_DIR,
      builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
      discovery,
      resolver: createProviderAdapterResolver({
        defaultDriver: 'codex',
        adapters: { codex: multiAdapter, 'claude-code': multiAdapter, agy: multiAdapter },
      }),
    });
    try {
      const created3 = await rt3.createTask({
        mode: 'static',
        templateId: 'three-layer-dag',
        prompt: 'Verify 3-layer DAG A->C->Merge<-B',
      });
      const runId3 = created3.task.runId;
      const dl3 = Date.now() + 15_000;
      let d3 = rt3.getTaskDetail(runId3);
      while (Date.now() < dl3 && d3.status === 'running') {
        await new Promise((r) => setTimeout(r, 50));
        d3 = rt3.getTaskDetail(runId3);
      }
      expect(d3.status).toBe('passed');
      expect(nodeCSawFileA).toBe(true);
      expect(mergeSawAllThree).toBe(true);

      // MF-20: Real dual-batch interleaved idempotent rework crash-recovery + semantic conflict check!
      const cNode = d3.nodes.find((n) => n.id.endsWith('_c'))!;
      // Simulate paused run where TWO diff_review_batches (A and B) were committed with triggered_attempt_generation = NULL
      db3.prepare(`update workflow_instances set status = 'paused', pause_reason = 'user_pause' where id = ?`).run(runId3);
      const draftA = createDiffCommentDraft(db3, {
        runId: runId3,
        scopeKind: 'run',
        baseSha,
        headSha,
        filePath: 'pkg-a/c.ts',
        side: 'new',
        startLine: 1,
        endLine: 1,
        snippet: 'export const C = 3;',
        body: 'Batch A: Change C to 4',
      });
      const preBatchA = commitDiffReviewBatch(db3, {
        runId: runId3,
        targetNodeId: cNode.id,
        scopeKind: 'run',
        baseSha,
        headSha,
        action: 'rework',
        idempotencyKey: 'crash-idem-key-A',
        commentIds: [draftA.id],
      });
      const draftB = createDiffCommentDraft(db3, {
        runId: runId3,
        scopeKind: 'run',
        baseSha,
        headSha,
        filePath: 'pkg-a/c.ts',
        side: 'new',
        startLine: 1,
        endLine: 1,
        snippet: 'export const C = 3;',
        body: 'Batch B: Also update comment',
      });
      const preBatchB = commitDiffReviewBatch(db3, {
        runId: runId3,
        targetNodeId: cNode.id,
        scopeKind: 'run',
        baseSha,
        headSha,
        action: 'rework',
        idempotencyKey: 'crash-idem-key-B',
        commentIds: [draftB.id],
      });
      expect(preBatchA.batch.triggeredAttemptGeneration).toBeNull();
      expect(preBatchB.batch.triggeredAttemptGeneration).toBeNull();
      const genBefore = rt3.getTaskDetail(runId3).nodes.find((n) => n.id === cNode.id)!.attemptGeneration;

      // Mismatched semantic replay with same idempotencyKey MUST throw IDEMPOTENCY_KEY_CONFLICT!
      await expect(
        rt3.submitDiffReview({
          runId: runId3,
          targetNodeId: cNode.id,
          scopeKind: 'run',
          baseSha,
          headSha,
          action: 'record',
          idempotencyKey: 'crash-idem-key-A',
        }),
      ).rejects.toThrow(/IDEMPOTENCY_KEY_CONFLICT/u);

      // MF-20: Fire TWO concurrent same-key submissions on the UNCLAIMED Batch A simultaneously!
      // Single-flight gate MUST ensure rework_feedback is appended ONCE, attemptGeneration increments ONCE,
      // ONLY Batch A is marked, and newer Batch B remains NULL!
      const fbBeforeCount = (
        db3
          .prepare(
            `select count(*) as cnt from task_context_entries where run_id = ? and kind = 'rework_feedback'`,
          )
          .get(runId3) as { cnt: number }
      ).cnt;
      const [resumed1, resumed2] = await Promise.all([
        rt3.submitDiffReview({
          runId: runId3,
          targetNodeId: cNode.id,
          scopeKind: 'run',
          baseSha,
          headSha,
          action: 'rework',
          idempotencyKey: 'crash-idem-key-A',
        }),
        rt3.submitDiffReview({
          runId: runId3,
          targetNodeId: cNode.id,
          scopeKind: 'run',
          baseSha,
          headSha,
          action: 'rework',
          idempotencyKey: 'crash-idem-key-A',
        }),
      ]);
      expect(resumed1.replayed).toBe(true);
      expect(resumed2.replayed).toBe(true);
      expect(resumed1.batch.id).toBe(preBatchA.batch.id);
      expect(resumed1.batch.triggeredAttemptGeneration).toBe(genBefore + 1);
      const fbAfterCount = (
        db3
          .prepare(
            `select count(*) as cnt from task_context_entries where run_id = ? and kind = 'rework_feedback'`,
          )
          .get(runId3) as { cnt: number }
      ).cnt;
      expect(fbAfterCount - fbBeforeCount).toBe(1);
      const batchBRowAfterA = db3
        .prepare('select triggered_attempt_generation from diff_review_batches where id = ?')
        .get(preBatchB.batch.id) as { triggered_attempt_generation: number | null };
      expect(batchBRowAfterA.triggered_attempt_generation).toBeNull();

      // Wait for background rework to finish
      const dl4 = Date.now() + 15_000;
      let d4 = rt3.getTaskDetail(runId3);
      while (Date.now() < dl4 && d4.status === 'running') {
        await new Promise((r) => setTimeout(r, 50));
        d4 = rt3.getTaskDetail(runId3);
      }
      // Second replay of Batch A MUST NOT double-rework (generation unchanged)!
      // Also test concurrent same-key replay & guard against rolling back an already-applied batch (MF-20)!
      const [conc1, conc2] = await Promise.all([
        rt3.submitDiffReview({
          runId: runId3,
          targetNodeId: cNode.id,
          scopeKind: 'run',
          baseSha,
          headSha,
          action: 'rework',
          idempotencyKey: 'crash-idem-key-A',
        }),
        rt3.submitDiffReview({
          runId: runId3,
          targetNodeId: cNode.id,
          scopeKind: 'run',
          baseSha,
          headSha,
          action: 'rework',
          idempotencyKey: 'crash-idem-key-A',
        }),
      ]);
      expect(conc1.replayed).toBe(true);
      expect(conc2.replayed).toBe(true);
      expect(rt3.getTaskDetail(runId3).nodes.find((n) => n.id === cNode.id)!.attemptGeneration).toBe(
        genBefore + 1,
      );
      // Attempting to roll back an already-applied batch MUST be a no-op (returns false, batch remains intact)!
      expect(rollbackDiffReviewBatch(db3, preBatchA.batch.id)).toBe(false);
      const stillApplied = db3
        .prepare('select triggered_attempt_generation from diff_review_batches where id = ?')
        .get(preBatchA.batch.id) as { triggered_attempt_generation: number | null } | undefined;
      expect(stillApplied?.triggered_attempt_generation).toBe(genBefore + 1);
    } finally {
      await rt3.shutdown();
      db3.close();
    }

    // MF-18: External handoff crash-before-checkpoint recovery — if external_tasks.status='completed'
    // was persisted right before crash while workflow_instances.pause_reason='awaiting_external',
    // replaying submitExternalHandoff with the same idempotencyKey completes the confirm_checkpoint transition!
    const extRepo = makeTmp('tekon-mf18-ext-');
    initGitRepo(extRepo);
    mkdirSync(join(extRepo, '.tekon', 'workflows'), { recursive: true });
    writeFileSync(
      join(extRepo, '.tekon', 'workflows', 'ext-cp.yaml'),
      `id: ext-cp
name: External Checkpoint
description: External handoff node with confirmAfter
nodes:
  - id: ext1
    name: 外部实机验证 A
    role: designer
    workspace: none
    docKey: ext-report
    expectedDoc: 外部验证报告
    executionTarget: external
    confirmAfter: true
  - id: ext2
    name: 外部实机验证 B
    role: reviewer
    workspace: none
    executionTarget: external
    confirmAfter: true
`,
      'utf8',
    );
    const dbExt = openTekonDatabase({ filename: join(extRepo, '.tekon', 'tekon.sqlite') });
    migrateDatabase(dbExt);
    const rtExt = createWorkbenchRuntime({
      db: dbExt,
      writeQueue: createWriteQueue(),
      repoPath: extRepo,
      builtInRolesDir: BUILTIN_ROLES_DIR,
      builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
      discovery,
      resolver: createProviderAdapterResolver({
        defaultDriver: 'codex',
        adapters: { codex: mockAdapter, 'claude-code': mockAdapter, agy: mockAdapter },
      }),
    });
    try {
      const extCreated = await rtExt.createTask({
        mode: 'static',
        templateId: 'ext-cp',
        prompt: 'Verify external handoff crash replay',
      });
      const extRunId = extCreated.task.runId;
      const dlExt = Date.now() + 10_000;
      let extDetail = rtExt.getTaskDetail(extRunId);
      while (Date.now() < dlExt && extDetail.status === 'running') {
        await new Promise((r) => setTimeout(r, 40));
        extDetail = rtExt.getTaskDetail(extRunId);
      }
      expect(extDetail.pauseReason).toBe('awaiting_external');
      const offer = rtExt.getActiveHandoff(extRunId)!;
      expect(offer).toBeTruthy();
      expect(offer.handoffToken).toBeTruthy();
      // First complete submission normally -> transitions to confirm_checkpoint
      const firstSub = await rtExt.submitExternalHandoff(extRunId, {
        requestId: offer.task.requestId,
        handoffToken: offer.handoffToken!,
        idempotencyKey: 'ext-crash-replay-1',
        executorIdentity: 'chatgpt-desktop',
        summary: 'External verification passed',
        documentContent: '# Verified External Report\nAll UI checks green.',
      });
      expect(firstSub.pauseReason).toBe('confirm_checkpoint');
      expect(firstSub.nodes[0]!.status).toBe('paused');

      // Now simulate crash BEFORE artifact & general context entries were written (external_tasks is already
      // 'completed', 0 artifacts, 0 handoff context entries, workflow still 'awaiting_external')!
      dbExt.prepare(`delete from artifacts where run_id = ?`).run(extRunId);
      dbExt
        .prepare(`delete from task_context_entries where run_id = ? and kind = 'handoff'`)
        .run(extRunId);
      dbExt
        .prepare(
          `update workflow_instances set pause_reason = 'awaiting_external' where id = ?`,
        )
        .run(extRunId);
      dbExt
        .prepare(`update nodes set pause_reason = null where run_id = ?`)
        .run(extRunId);

      // Tampered replay with different summary/body MUST be rejected with HANDOFF_IDEMPOTENCY_CONFLICT!
      await expect(
        rtExt.submitExternalHandoff(extRunId, {
          requestId: offer.task.requestId,
          handoffToken: offer.handoffToken!,
          idempotencyKey: 'ext-crash-replay-1',
          executorIdentity: 'chatgpt-desktop',
          summary: 'TAMPERED REPLAY SUMMARY',
          documentContent: 'TAMPERED REPLAY BODY',
        }),
      ).rejects.toThrow(/HANDOFF_IDEMPOTENCY_CONFLICT/u);

      // Replaying submitExternalHandoff with the matching frozen payload MUST backfill BOTH missing artifact
      // AND missing handoff entry, then complete confirm_checkpoint!
      const replayedExt = await rtExt.submitExternalHandoff(extRunId, {
        requestId: offer.task.requestId,
        handoffToken: offer.handoffToken!,
        idempotencyKey: 'ext-crash-replay-1',
        executorIdentity: 'chatgpt-desktop',
        summary: 'External verification passed',
        documentContent: '# Verified External Report\nAll UI checks green.',
      });
      expect(replayedExt.pauseReason).toBe('confirm_checkpoint');
      expect(replayedExt.nodes[0]!.status).toBe('paused');
      const backfilledEntries = dbExt
        .prepare(
          `select count(*) as cnt from task_context_entries where run_id = ? and kind = 'handoff'`,
        )
        .get(extRunId) as { cnt: number };
      expect(backfilledEntries.cnt).toBe(1);
      const backfilledArts = dbExt
        .prepare(`select id from artifacts where run_id = ? and doc_key = 'ext-report'`)
        .all(extRunId) as Array<{ id: string }>;
      expect(backfilledArts).toHaveLength(1);
      const docBackfilled = rtExt.contextManager.getDocumentContent(extRunId, backfilledArts[0]!.id);
      expect(docBackfilled.content).toContain('# Verified External Report');
      expect(docBackfilled.content).not.toContain('TAMPERED');

      // MF-18: Rework ext1 to attempt 2 while V1 artifact remains in DB -> V2 MUST write a new artifact
      // (NOT mistake V1 for V2!), strip caller-injected __verified* keys, and restore V2 on crash replay!
      await rtExt.reworkFromNode(extRunId, replayedExt.nodes[0]!.id, 'Produce V2 report');
      const dlExtV2 = Date.now() + 10_000;
      let atExtV2 = rtExt.getTaskDetail(extRunId);
      while (Date.now() < dlExtV2 && atExtV2.status === 'running') {
        await new Promise((r) => setTimeout(r, 40));
        atExtV2 = rtExt.getTaskDetail(extRunId);
      }
      expect(atExtV2.pauseReason).toBe('awaiting_external');
      const offerV2 = rtExt.getActiveHandoff(extRunId)!;
      expect(offerV2.task.requestId).not.toBe(offer.task.requestId);
      // Submit V2 with caller trying to inject reserved __verifiedDocumentContent via result -> stripped!
      const v2Sub = await rtExt.submitExternalHandoff(extRunId, {
        requestId: offerV2.task.requestId,
        handoffToken: offerV2.handoffToken!,
        idempotencyKey: 'ext-v2-key',
        executorIdentity: 'chatgpt-desktop',
        summary: 'V2 verified',
        documentContent: '# Verified V2 Report\nUpdated after rework.',
        result: { ok: true, __verifiedDocumentContent: 'SMUGGLED' },
      });
      expect(v2Sub.pauseReason).toBe('confirm_checkpoint');
      const allExtArts = dbExt
        .prepare(`select id, version from artifacts where run_id = ? and doc_key = 'ext-report' order by version asc`)
        .all(extRunId) as Array<{ id: string; version: number }>;
      expect(allExtArts).toHaveLength(2);
      const v2ArtId = allExtArts[1]!.id;
      expect(rtExt.contextManager.getDocumentContent(extRunId, v2ArtId).content).toContain(
        '# Verified V2 Report',
      );
      // Simulate V2 crash BEFORE V2 artifact was written (V1 STILL EXISTS in DB!) -> replay MUST backfill V2!
      dbExt.prepare(`delete from artifacts where id = ?`).run(v2ArtId);
      dbExt
        .prepare(`update workflow_instances set pause_reason = 'awaiting_external' where id = ?`)
        .run(extRunId);
      await expect(
        rtExt.submitExternalHandoff(extRunId, {
          requestId: offerV2.task.requestId,
          handoffToken: offerV2.handoffToken!,
          idempotencyKey: 'ext-v2-key',
          executorIdentity: 'chatgpt-desktop',
          summary: 'TAMPERED V2',
        }),
      ).rejects.toThrow(/HANDOFF_IDEMPOTENCY_CONFLICT/u);
      const v2Replay = await rtExt.submitExternalHandoff(extRunId, {
        requestId: offerV2.task.requestId,
        handoffToken: offerV2.handoffToken!,
        idempotencyKey: 'ext-v2-key',
        executorIdentity: 'chatgpt-desktop',
        summary: 'V2 verified',
        documentContent: '# Verified V2 Report\nUpdated after rework.',
      });
      expect(v2Replay.pauseReason).toBe('confirm_checkpoint');
      const afterV2ReplayArts = dbExt
        .prepare(`select id from artifacts where run_id = ? and doc_key = 'ext-report' order by version asc`)
        .all(extRunId) as Array<{ id: string }>;
      expect(afterV2ReplayArts).toHaveLength(2);
      expect(
        rtExt.contextManager.getDocumentContent(extRunId, afterV2ReplayArts[1]!.id).content,
      ).toContain('# Verified V2 Report');

      // MF-18: Verify deterministic pre-allocated artifact ID (`artifact_ext_<taskId>`) is immune to:
      // (a) system clock rollback (`artifacts.created_at < external_tasks.submitted_at`) -> still adopts V2 (no V3!)
      // (b) exact `__verifiedArtifactId` matches V2 artifact ID!
      const rawV2TaskRow = dbExt
        .prepare(`select id, result_json from external_tasks where request_id = ?`)
        .get(offerV2.task.requestId) as { id: string; result_json: string };
      const parsedV2Res = JSON.parse(rawV2TaskRow.result_json) as Record<string, unknown>;
      expect(parsedV2Res.__verifiedArtifactId).toBe(`artifact_ext_${rawV2TaskRow.id}`);
      expect(afterV2ReplayArts[1]!.id).toBe(`artifact_ext_${rawV2TaskRow.id}`);
      // Roll back V2 artifact timestamp to year 2020 (before submittedAt!) and replay -> MUST still adopt V2 without creating V3!
      dbExt
        .prepare(`update artifacts set created_at = '2020-01-01T00:00:00.000Z' where id = ?`)
        .run(afterV2ReplayArts[1]!.id);
      dbExt
        .prepare(`update workflow_instances set pause_reason = 'awaiting_external' where id = ?`)
        .run(extRunId);
      const adoptV2Replay = await rtExt.submitExternalHandoff(extRunId, {
        requestId: offerV2.task.requestId,
        handoffToken: offerV2.handoffToken!,
        idempotencyKey: 'ext-v2-key',
        executorIdentity: 'chatgpt-desktop',
        summary: 'V2 verified',
        documentContent: '# Verified V2 Report\nUpdated after rework.',
      });
      expect(adoptV2Replay.pauseReason).toBe('confirm_checkpoint');
      const artsAfterAdopt = dbExt
        .prepare(`select id from artifacts where run_id = ? and doc_key = 'ext-report'`)
        .all(extRunId) as Array<{ id: string }>;
      expect(artsAfterAdopt).toHaveLength(2); // Still 2 (V1 + V2), NEVER duplicate V3!

      // Simulate explicit-doc missing on crash replay (__verifiedHasDocumentContent=true, content missing) ->
      // MUST fail-closed with HANDOFF_RECOVERY_INCOMPLETE (never downgrade to summary)!
      const missingDocRes = { ...parsedV2Res, __verifiedHasDocumentContent: true };
      delete missingDocRes.__verifiedDocumentContent;
      dbExt
        .prepare(`delete from artifacts where id = ?`)
        .run(afterV2ReplayArts[1]!.id);
      dbExt
        .prepare(`update external_tasks set result_json = ? where request_id = ?`)
        .run(JSON.stringify(missingDocRes), offerV2.task.requestId);
      dbExt
        .prepare(`update workflow_instances set pause_reason = 'awaiting_external' where id = ?`)
        .run(extRunId);
      await expect(
        rtExt.submitExternalHandoff(extRunId, {
          requestId: offerV2.task.requestId,
          handoffToken: offerV2.handoffToken!,
          idempotencyKey: 'ext-v2-key',
          executorIdentity: 'chatgpt-desktop',
          summary: 'V2 verified',
        }),
      ).rejects.toThrow(/HANDOFF_RECOVERY_INCOMPLETE/u);
      // Restore valid checkpoint state before proceeding to ext2
      dbExt
        .prepare(`update workflow_instances set pause_reason = 'confirm_checkpoint' where id = ?`)
        .run(extRunId);

      // Approve ext1 (V2) -> workflow advances to ext2 and pauses at awaiting_external on ext2!
      await rtExt.approveCheckpoint(extRunId, {
        expectedDecisionVersion: adoptV2Replay.decisionVersion,
        expectedNodeId: adoptV2Replay.nodes[0]!.id,
      });
      const dlExt2 = Date.now() + 10_000;
      let atExt2 = rtExt.getTaskDetail(extRunId);
      while (Date.now() < dlExt2 && atExt2.status === 'running') {
        await new Promise((r) => setTimeout(r, 40));
        atExt2 = rtExt.getTaskDetail(extRunId);
      }
      expect(atExt2.pauseReason).toBe('awaiting_external');
      expect(atExt2.currentNodeId).toBe(atExt2.nodes[1]!.id);

      // MF-18: Replaying historical ext1 request while workflow is awaiting_external on ext2
      // MUST NOT overwrite currentNodeId or pauseReason!
      const staleReplay = await rtExt.submitExternalHandoff(extRunId, {
        requestId: offer.task.requestId,
        handoffToken: offer.handoffToken!,
        idempotencyKey: 'ext-crash-replay-1',
        executorIdentity: 'chatgpt-desktop',
        summary: 'External verification passed',
        documentContent: '# Verified External Report\nAll UI checks green.',
      });
      expect(staleReplay.pauseReason).toBe('awaiting_external');
      expect(staleReplay.currentNodeId).toBe(atExt2.nodes[1]!.id);
    } finally {
      await rtExt.shutdown();
      dbExt.close();
    }
  }, 30_000);
});
