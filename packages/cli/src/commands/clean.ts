import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import {
  createAuditLogger,
  createCommandGateway,
  createRepositories,
  createRunCleanup,
  createWorktreeManager,
  createWriteQueue,
  migrateDatabase,
  RunCleanupAuditError,
  takeoverBranchHasUniqueCommits,
  type RunCleanupCandidate,
  type RunCleanupReport,
} from '@tekon/core';

import { openProjectDb, type CliIO } from '../lib/context.js';
import { resolveProjectRepoPath } from '../lib/path-utils.js';

const KEPT = '保留: tekon-delivery 交付分支、.tekon/runs 下的运行证据和审计记录';

/**
 * Removes worktrees and node branches left by finished runs. Without
 * --run-id it lists the runs first and acts only with --yes.
 */
export async function commandClean(argv: string[], io: CliIO): Promise<number> {
  const args = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string' },
      'run-id': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });
  const runId = args.values['run-id'];
  if (runId !== undefined && runId.trim() === '') {
    throw new Error('--run-id 不能为空。要清理所有已结束的运行，请去掉 --run-id。');
  }
  const repoPath = resolveProjectRepoPath(args.values.repo);
  if (!existsSync(join(repoPath, '.tekon', 'config.yaml'))) {
    throw new Error(`项目未初始化: ${repoPath}。请运行 "tekon init" 初始化项目。`);
  }
  const dryRun = args.values['dry-run'] ?? false;

  const db = openProjectDb(repoPath);
  try {
    migrateDatabase(db);
    const writeQueue = createWriteQueue({ isClosed: () => db.isClosed() });
    const repositories = createRepositories(db, writeQueue);
    const cleanup = createRunCleanup({
      db,
      repositories,
      audit: createAuditLogger({ repositories, db, writeQueue }),
      worktreeManager: createWorktreeManager({
        repositories,
        gateway: createCommandGateway({ repositories }),
      }),
      repoPath,
    });

    const planned = await cleanup.plan(runId);
    const work = planned.filter((item) => item.worktrees.length + item.branches.length > 0);
    if (work.length === 0) {
      io.stdout.write(
        runId
          ? `运行 ${runId} 没有需要清理的 worktree 或节点分支。\n`
          : '没有需要清理的运行。\n',
      );
      return 0;
    }
    if (dryRun || (!runId && !args.values.yes)) {
      io.stdout.write(
        [
          `将清理 ${work.length} 个已结束的运行:`,
          ...work.map(describeCandidate),
          KEPT,
          dryRun ? '预览，没有做任何改动。' : '确认后执行: tekon clean --yes',
          '',
        ].join('\n'),
      );
      return 0;
    }

    const forceClean = args.values.force ?? false;
    let failed = false;
    const lines: string[] = [];
    // One run failing does not stop the others; each gets its own line.
    for (const item of work) {
      if (!forceClean) {
        const leases = db
          .prepare(
            `select worktree_path, branch_name, base_head, opened_at, human_touched
             from worktree_leases where run_id = ?`,
          )
          .all(item.runId) as Array<{
          worktree_path: string;
          branch_name: string;
          base_head: string | null;
          opened_at: string | null;
          human_touched: number | null;
        }>;
        const protectedReason = leases
          .map((l) => {
            if (l.worktree_path && existsSync(l.worktree_path)) {
              try {
                const statusOut = execFileSync('git', ['status', '--porcelain'], {
                  cwd: l.worktree_path,
                  encoding: 'utf8',
                  stdio: ['ignore', 'pipe', 'ignore'],
                }).trim();
                if (statusOut) return `未提交修改 (${l.worktree_path})`;
              } catch {
                // ignore
              }
            }
            if (l.opened_at || l.human_touched) {
              if (l.base_head && takeoverBranchHasUniqueCommits(repoPath, l.branch_name, l.base_head)) {
                return `存在人工接管独有提交 (${l.branch_name})`;
              }
            }
            return null;
          })
          .find(Boolean);
        if (protectedReason) {
          lines.push(
            `已保护跳过 ${item.runId}：${protectedReason}（如需强制清理请加 --force）`,
          );
          continue;
        }
      }
      try {
        const report = await cleanup.clean(item.runId);
        if (report.failures.length > 0) failed = true;
        lines.push(describeReport(report));
      } catch (error) {
        failed = true;
        lines.push(
          error instanceof RunCleanupAuditError
            ? `已清理 ${item.runId}，但没能写入清理记录：${error.cause instanceof Error ? error.cause.message : String(error.cause)}`
            : `未能清理 ${item.runId}：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    lines.push(KEPT, '');
    io.stdout.write(lines.join('\n'));
    return failed ? 1 : 0;
  } finally {
    db.close();
  }
}

function describeCandidate(item: RunCleanupCandidate): string {
  return `  ${item.runId}（${item.status}）：worktree ${item.worktrees.length} 个，节点分支 ${item.branches.length} 个`;
}

function describeReport(report: RunCleanupReport): string {
  const missing = report.worktreesMissing + report.branchesMissing;
  return [
    `已清理 ${report.runId}：移除 worktree ${report.worktreesRemoved} 个，删除节点分支 ${report.branchesDeleted} 个`,
    missing > 0 ? `（${missing} 项已不存在）` : '',
    report.failures.length > 0
      ? `；${report.failures.length} 项未能清理，详情见 tekon log --run-id ${report.runId}`
      : '',
  ].join('');
}
