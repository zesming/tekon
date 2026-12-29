import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import {
  addSkillFromDir,
  listGlobalSkills,
  removeGlobalSkill,
} from '@tekon/core';

import type { CliIO } from '../lib/context.js';

export async function commandSkill(argv: string[], io: CliIO): Promise<number> {
  const [subcommand, ...rest] = argv;
  const userHome = process.env.TEKON_HOME_OVERRIDE;

  if (!subcommand || subcommand === 'list') {
    const args = parseArgs({
      args: subcommand === 'list' ? rest : argv,
      options: { json: { type: 'boolean', default: false } },
      allowPositionals: true,
    });
    const skills = listGlobalSkills(userHome);
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify({ skills }, null, 2)}\n`);
      return 0;
    }
    if (skills.length === 0) {
      io.stdout.write('暂无全局 Skill。使用 `tekon skill add <目录>` 安装。\n');
      return 0;
    }
    for (const s of skills) {
      io.stdout.write(
        `${s.id}\t${s.drift ? 'drift' : 'locked'}\t${s.charCount} chars\t${s.name}\n`,
      );
    }
    return 0;
  }

  if (subcommand === 'add') {
    const args = parseArgs({
      args: rest,
      options: {
        id: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const sourceDir = args.positionals[0];
    if (!sourceDir) {
      throw new Error('用法: tekon skill add <Skill目录> [--id <kebab-case-id>]');
    }
    const added = addSkillFromDir(resolve(sourceDir), {
      id: args.values.id,
      userHome,
    });
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify({ skill: added }, null, 2)}\n`);
    } else {
      io.stdout.write(`已安装全局 Skill '${added.id}' (${added.name}, ${added.charCount} chars)\n`);
    }
    return 0;
  }

  if (subcommand === 'remove') {
    const args = parseArgs({
      args: rest,
      options: { json: { type: 'boolean', default: false } },
      allowPositionals: true,
    });
    const id = args.positionals[0];
    if (!id) {
      throw new Error('用法: tekon skill remove <skillId>');
    }
    const removed = removeGlobalSkill(id, userHome);
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify({ removed }, null, 2)}\n`);
    } else {
      io.stdout.write(removed ? `已卸载全局 Skill '${id}'\n` : `未找到 Skill '${id}'\n`);
    }
    return 0;
  }

  throw new Error(
    `未知的 skill 子命令: ${subcommand}。可用子命令: add, list, remove`,
  );
}
