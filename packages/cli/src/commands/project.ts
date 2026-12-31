import { parseArgs } from 'node:util';

import {
  addHubProject,
  createOwnerLocalPrincipal,
  listHubProjects,
  openHubDatabase,
  rebindHubProjectPath,
  relocateDbSnapshotLockDomain,
  removeHubProject,
  renameHubProject,
} from '@tekon/core';

import type { CliIO } from '../lib/context.js';
import { resolveProjectRepoPath } from '../lib/path-utils.js';

export async function commandProject(argv: string[], io: CliIO): Promise<number> {
  const [subcommand, ...rest] = argv;
  const userHome = process.env.TEKON_HOME_OVERRIDE;
  const owner = createOwnerLocalPrincipal();
  const actor = { principalId: owner.id, principalKind: owner.kind };

  const db = openHubDatabase({ userHome });
  try {
    if (!subcommand || subcommand === 'list') {
      const args = parseArgs({
        args: subcommand === 'list' ? rest : argv,
        options: {
          json: { type: 'boolean', default: false },
          refresh: { type: 'boolean', default: true },
        },
        allowPositionals: true,
      });
      const projects = listHubProjects(db, { refresh: args.values.refresh });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ projects }, null, 2)}\n`);
        return 0;
      }
      if (projects.length === 0) {
        io.stdout.write('暂无已注册项目。使用 `tekon project add [path]` 添加项目。\n');
        return 0;
      }
      for (const p of projects) {
        io.stdout.write(`${p.id}\t${p.status}\t${p.name}\t${p.repoPath}\n`);
      }
      return 0;
    }

    if (subcommand === 'add') {
      const args = parseArgs({
        args: rest,
        options: {
          name: { type: 'string' },
          json: { type: 'boolean', default: false },
        },
        allowPositionals: true,
      });
      const repoPath = resolveProjectRepoPath(args.positionals[0]);
      const added = addHubProject(db, { repoPath, name: args.values.name }, actor);
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ project: added }, null, 2)}\n`);
      } else {
        io.stdout.write(`已注册项目 ${added.id} (${added.name}) -> ${added.repoPath} [${added.status}]\n`);
      }
      return 0;
    }

    if (subcommand === 'rename') {
      const args = parseArgs({
        args: rest,
        options: {
          name: { type: 'string' },
          json: { type: 'boolean', default: false },
        },
        allowPositionals: true,
      });
      const projectId = args.positionals[0];
      const newName = args.values.name ?? args.positionals[1];
      if (!projectId || !newName) {
        throw new Error('用法: tekon project rename <projectId> --name <新名称>');
      }
      const updated = renameHubProject(db, projectId, newName, actor);
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ project: updated }, null, 2)}\n`);
      } else {
        io.stdout.write(`已重命名项目 ${updated.id} -> ${updated.name}\n`);
      }
      return 0;
    }

    if (subcommand === 'rebind') {
      const args = parseArgs({
        args: rest,
        options: { json: { type: 'boolean', default: false } },
        allowPositionals: true,
      });
      const projectId = args.positionals[0];
      const repoPath = resolveProjectRepoPath(args.positionals[1]);
      if (!projectId) {
        throw new Error('用法: tekon project rebind <projectId> [repoPath]');
      }
      const updated = rebindHubProjectPath(db, projectId, repoPath, actor);
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ project: updated }, null, 2)}\n`);
      } else {
        io.stdout.write(`已重新绑定项目 ${updated.id} -> ${updated.repoPath} [${updated.status}]\n`);
      }
      return 0;
    }

    if (subcommand === 'remove') {
      const args = parseArgs({
        args: rest,
        options: { json: { type: 'boolean', default: false } },
        allowPositionals: true,
      });
      const projectId = args.positionals[0];
      if (!projectId) {
        throw new Error('用法: tekon project remove <projectId>');
      }
      removeHubProject(db, projectId, { actor });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ removed: true }, null, 2)}\n`);
      } else {
        io.stdout.write(`已移除项目 ${projectId}\n`);
      }
      return 0;
    }

    if (subcommand === 'relocate-lock') {
      const args = parseArgs({
        args: rest,
        options: { json: { type: 'boolean', default: false } },
        allowPositionals: true,
      });
      const oldDbPath = args.positionals[0]?.trim();
      const newDbPath = args.positionals[1]?.trim();
      if (!oldDbPath || !newDbPath) {
        throw new Error('用法: tekon project relocate-lock <oldDbPath> <newDbPath> [--json]');
      }
      const res = relocateDbSnapshotLockDomain(oldDbPath, newDbPath);
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        io.stdout.write(
          `relocatedLock oldDomain=${res.oldDomainId} newDomain=${res.newDomainId} newPath=${res.newCanonicalDbPath}\n`,
        );
      }
      return 0;
    }

    throw new Error(
      `未知的 project 子命令: ${subcommand}。可用子命令: add, list, rename, rebind, remove, relocate-lock`,
    );
  } finally {
    db.close();
  }
}
