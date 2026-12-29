import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  createProviderAdapterResolver,
  createWorkbenchRuntime,
  createWriteQueue,
  migrateDatabase,
  openTekonDatabase,
  saveLinearWorkflow,
  saveRoleConfig,
  type AgentDiscoveryRegistry,
} from '@tekon/core';

const cliPath = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
const repoRoot = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' });
}

function fixtureRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'tekon-handoff-cli-e2e-'));
  roots.push(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@tekon.local');
  git(repo, 'config', 'user.name', 'Tekon Test');
  writeFileSync(join(repo, 'README.md'), '# fixture\n', 'utf8');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  return repo;
}

function cli(repo: string, args: string[]) {
  const result = spawnSync(process.execPath, [cliPath, ...args, '--repo', repo], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(result.error).toBeUndefined();
  return result;
}

function makeDiscovery(): AgentDiscoveryRegistry {
  const snap = {
    probedAt: new Date().toISOString(),
    agents: [
      {
        id: 'mock',
        name: 'Mock',
        iconKey: 'generic',
        status: 'ready' as const,
        models: ['mock-default'],
        efforts: ['default'],
        capabilities: ['code_edit', 'shell'],
        source: 'built-in' as const,
      },
    ],
  };
  return {
    async getSnapshot() { return snap; },
    async refresh() { return snap; },
  };
}

describe('tekon handoff real CLI process E2E', () => {
  it('supports handoff show, export, submit (with binary evidence & invalid token rejection), and completes workflow', async () => {
    const repo = fixtureRepo();
    expect(cli(repo, ['init']).status).toBe(0);

    // Seed a workbench task paused at awaiting_external in .tekon/tekon.sqlite
    const db = openTekonDatabase({ filename: join(repo, '.tekon', 'tekon.sqlite') });
    migrateDatabase(db);
    const writeQueue = createWriteQueue();
    const builtInRolesDir = join(repoRoot, 'roles');
    const builtInWorkflowsDir = join(repoRoot, 'workflows');

    saveRoleConfig(
      { repoPath: repo, builtInRolesDir, builtInWorkflowsDir },
      { id: 'designer', driver: 'mock', model: 'mock-default', effort: 'default', systemPrompt: 'DESIGN' },
    );
    saveLinearWorkflow(
      { repoPath: repo, builtInWorkflowsDir },
      {
        id: 'cli-handoff-wf',
        name: 'CLI 交接测试流',
        nodes: [
          {
            id: 'n1',
            name: '外部模拟器实测',
            role: 'designer',
            workspace: 'none',
            requires: ['computer_use'],
            docKey: 'sim-report',
            expectedDoc: '实测报告',
          },
        ],
      },
    );

    const runtime = createWorkbenchRuntime({
      db,
      writeQueue,
      repoPath: repo,
      builtInRolesDir,
      builtInWorkflowsDir,
      discovery: makeDiscovery(),
      resolver: createProviderAdapterResolver({
        repoPath: repo,
        defaultDriver: 'mock',
        adapters: {
          mock: {
            async runAgent() {
              return { provider: 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'ok' };
            },
          },
        },
      }),
    });

    const created = await runtime.createTask({
      mode: 'static',
      templateId: 'cli-handoff-wf',
      prompt: '在模拟器验证登录按钮',
    });
    await runtime.waitForIdle(created.runId);
    await runtime.shutdown();
    db.close();

    // 1. tekon handoff show <runId> --json
    const showRes = cli(repo, ['handoff', 'show', created.runId, '--json']);
    expect(showRes.status, showRes.stderr).toBe(0);
    const shown = JSON.parse(showRes.stdout) as {
      active: { requestId: string; handoffToken: string; status: string };
    };
    expect(shown.active.status).toBe('offered');
    expect(shown.active.handoffToken).toMatch(/^tkn_ho_/u);

    // 2. tekon handoff export <runId> --out <dir>
    const outDir = mkdtempSync(join(tmpdir(), 'tekon-handoff-export-'));
    roots.push(outDir);
    const exportRes = cli(repo, ['handoff', 'export', created.runId, '--out', outDir]);
    expect(exportRes.status, exportRes.stderr).toBe(0);
    expect(existsSync(join(outDir, 'task.md'))).toBe(true);
    expect(existsSync(join(outDir, 'handoff-request.json'))).toBe(true);
    expect(existsSync(join(outDir, 'context-manifest.json'))).toBe(true);

    // 3. Invalid token must fail non-zero
    const badSubmit = cli(repo, [
      'handoff',
      'submit',
      created.runId,
      '--request',
      shown.active.requestId,
      '--token',
      'tkn_ho_bad',
      '--summary',
      'invalid',
    ]);
    expect(badSubmit.status).toBe(1);
    expect(badSubmit.stderr).toContain('HANDOFF_TOKEN_INVALID');

    // 4. Valid submit with binary PNG evidence + markdown doc file -> completes workflow!
    const pngFile = join(outDir, 'shot.png');
    writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const docFile = join(outDir, 'report.md');
    writeFileSync(docFile, '# 实测报告\n\n通过！\n', 'utf8');

    const submitRes = cli(repo, [
      'handoff',
      'submit',
      created.runId,
      '--request',
      shown.active.requestId,
      '--token',
      shown.active.handoffToken,
      '--executor',
      'chatgpt-desktop',
      '--summary',
      '模拟器实测全部通过',
      '--doc',
      docFile,
      '--evidence',
      pngFile,
      '--agent',
      'mock',
      '--json',
    ]);
    expect(submitRes.status, submitRes.stderr).toBe(0);
    const submitted = JSON.parse(submitRes.stdout) as {
      status: string;
      evidenceCount: number;
    };
    expect(submitted.status).toBe('passed');
    expect(submitted.evidenceCount).toBe(1);
  });
});
