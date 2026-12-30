import { parseArgs } from 'node:util';

import {
  addProjectMemory,
  listProjectMemories,
  migrateDatabase,
  removeProjectMemory,
  togglePinProjectMemory,
  type ProjectMemoryCategory,
} from '@tekon/core';

import type { CliIO } from '../lib/context.js';
import { ensureInitialized, openProjectDb } from '../lib/context.js';
import { resolveProjectRepoPath } from '../lib/path-utils.js';

export async function commandMemory(argv: string[], io: CliIO): Promise<number> {
  const [subcommand, ...rest] = argv;

  if (!subcommand || subcommand === 'list') {
    const args = parseArgs({
      args: subcommand ? rest : argv,
      options: {
        repo: { type: 'string' },
        category: { type: 'string' },
        pinned: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const repoPath = resolveProjectRepoPath(args.values.repo);
    await ensureInitialized(repoPath, io);
    const db = openProjectDb(repoPath);
    migrateDatabase(db);
    try {
      const entries = listProjectMemories(db, {
        category: args.values.category as ProjectMemoryCategory | undefined,
        pinnedOnly: args.values.pinned,
      });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ entries }, null, 2)}\n`);
        return 0;
      }
      if (entries.length === 0) {
        io.stdout.write('暂无跨任务项目记忆。可使用 `tekon memory add --category architecture --title "..." --content "..."` 添加。\n');
        return 0;
      }
      for (const e of entries) {
        io.stdout.write(
          `${e.id}  [${e.category}${e.pinned ? '/pinned' : ''}]  ${e.title}  —  ${e.content.slice(0, 80)}\n`,
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === 'add') {
    const args = parseArgs({
      args: rest,
      options: {
        repo: { type: 'string' },
        category: { type: 'string', default: 'convention' },
        title: { type: 'string' },
        content: { type: 'string' },
        tags: { type: 'string' },
        pin: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const repoPath = resolveProjectRepoPath(args.values.repo);
    await ensureInitialized(repoPath, io);
    const db = openProjectDb(repoPath);
    migrateDatabase(db);
    try {
      const entry = addProjectMemory(db, {
        category: args.values.category as ProjectMemoryCategory,
        title: args.values.title ?? '',
        content: args.values.content ?? args.positionals.join(' '),
        tags: args.values.tags
          ? args.values.tags.split(',').map((t) => t.trim()).filter(Boolean)
          : undefined,
        pinned: args.values.pin,
      });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ entry }, null, 2)}\n`);
      } else {
        io.stdout.write(`memoryId=${entry.id} category=${entry.category} pinned=${entry.pinned}\n`);
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === 'pin') {
    const args = parseArgs({
      args: rest,
      options: {
        repo: { type: 'string' },
        unpin: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const id = args.positionals[0]?.trim() ?? '';
    if (!id) throw new Error('用法：`tekon memory pin <memoryId> [--unpin]`');
    const repoPath = resolveProjectRepoPath(args.values.repo);
    await ensureInitialized(repoPath, io);
    const db = openProjectDb(repoPath);
    migrateDatabase(db);
    try {
      const entry = togglePinProjectMemory(db, id, !args.values.unpin);
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ entry }, null, 2)}\n`);
      } else {
        io.stdout.write(`memoryId=${entry.id} pinned=${entry.pinned}\n`);
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === 'remove') {
    const args = parseArgs({
      args: rest,
      options: {
        repo: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const id = args.positionals[0]?.trim() ?? '';
    if (!id) throw new Error('用法：`tekon memory remove <memoryId>`');
    const repoPath = resolveProjectRepoPath(args.values.repo);
    await ensureInitialized(repoPath, io);
    const db = openProjectDb(repoPath);
    migrateDatabase(db);
    try {
      const removed = removeProjectMemory(db, id);
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ removed, id }, null, 2)}\n`);
      } else {
        io.stdout.write(`removed=${removed} memoryId=${id}\n`);
      }
      return removed ? 0 : 1;
    } finally {
      db.close();
    }
  }

  throw new Error(`未知 memory 子命令: ${subcommand}。支持: list, add, pin, remove`);
}
