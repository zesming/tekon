import { parseArgs } from 'node:util';

import {
  addTrustedMcpServer,
  doctorMcpServers,
  listTrustedMcpServers,
  removeTrustedMcpServer,
} from '@tekon/core';

import type { CliIO } from '../lib/context.js';

export async function commandMcp(argv: string[], io: CliIO): Promise<number> {
  const [subcommand, ...rest] = argv;
  const userHome = process.env.TEKON_HOME_OVERRIDE;

  if (!subcommand || subcommand === 'list') {
    const args = parseArgs({
      args: subcommand === 'list' ? rest : argv,
      options: { json: { type: 'boolean', default: false } },
      allowPositionals: true,
    });
    const servers = listTrustedMcpServers(userHome);
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify({ servers }, null, 2)}\n`);
      return 0;
    }
    if (servers.length === 0) {
      io.stdout.write('暂无受信任 MCP Server。使用 `tekon mcp add <id> --command <cmd>` 注册。\n');
      return 0;
    }
    for (const s of servers) {
      io.stdout.write(
        `${s.id}\t${s.readOnlySafe ? 'read-only-safe' : 'writable'}\t${s.command} ${s.args.join(' ')}\n`,
      );
    }
    return 0;
  }

  if (subcommand === 'add') {
    const args = parseArgs({
      args: rest,
      options: {
        name: { type: 'string' },
        command: { type: 'string' },
        arg: { type: 'string', multiple: true },
        env: { type: 'string', multiple: true },
        'read-only-safe': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const id = args.positionals[0];
    const command = args.values.command;
    if (!id || !command) {
      throw new Error(
        '用法: tekon mcp add <id> --command <可执行命令> [--arg <参数>]... [--env <环境变量名>]... [--read-only-safe]',
      );
    }
    const server = addTrustedMcpServer(
      {
        id,
        name: args.values.name,
        command,
        args: args.values.arg ?? [],
        envNames: args.values.env ?? [],
        readOnlySafe: args.values['read-only-safe'],
      },
      userHome,
    );
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify({ server }, null, 2)}\n`);
    } else {
      io.stdout.write(
        `已注册受信任 MCP '${server.id}' (${server.command}, sha256=${server.configSha256.slice(0, 12)})\n`,
      );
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
      throw new Error('用法: tekon mcp remove <mcpId>');
    }
    const removed = removeTrustedMcpServer(id, userHome);
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify({ removed }, null, 2)}\n`);
    } else {
      io.stdout.write(removed ? `已移除 MCP '${id}'\n` : `未找到 MCP '${id}'\n`);
    }
    return 0;
  }

  if (subcommand === 'doctor') {
    const args = parseArgs({
      args: rest,
      options: { json: { type: 'boolean', default: false } },
      allowPositionals: true,
    });
    const checks = doctorMcpServers(userHome);
    const hasIssue = checks.some(
      (c) => !c.lockMatches || c.missingEnvNames.length > 0,
    );
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify({ checks, ok: !hasIssue }, null, 2)}\n`);
      return hasIssue ? 1 : 0;
    }
    if (checks.length === 0) {
      io.stdout.write('暂无受信任 MCP Server 可体检。\n');
      return 0;
    }
    for (const c of checks) {
      const ok = c.lockMatches && c.missingEnvNames.length === 0;
      io.stdout.write(
        `${ok ? 'OK' : 'WARN'}\t${c.id}\tlock=${c.lockMatches ? 'ok' : 'drift'}\tmissingEnv=${c.missingEnvNames.join(',') || 'none'}\n`,
      );
    }
    return hasIssue ? 1 : 0;
  }

  throw new Error(
    `未知的 mcp 子命令: ${subcommand}。可用子命令: add, list, remove, doctor`,
  );
}
