import { parseArgs } from 'node:util';

import {
  addLockedCliTool,
  assertTrustedHubUrl,
  computeToolsSyncPlan,
  executeDelegatedCliToolInstall,
  listLockedCliTools,
  loadWorkerCredentials,
  loadWorkerLocalPolicy,
  probeCliTool,
  readToolsLock,
  removeLockedCliTool,
  sanitizeToolsLockForTransport,
  type CliToolPackageManager,
  type ToolsLockFile,
  type TransportToolsLockFile,
} from '@tekon/core';

import type { CliIO } from '../lib/context.js';

export async function commandTool(argv: string[], io: CliIO): Promise<number> {
  const [subcommand, ...rest] = argv;
  const userHome = process.env.TEKON_HOME_OVERRIDE;

  if (!subcommand || subcommand === 'list') {
    const args = parseArgs({
      args: subcommand ? rest : argv,
      options: { json: { type: 'boolean', default: false } },
      allowPositionals: true,
    });
    const tools = listLockedCliTools(userHome).map((t) => ({
      ...t,
      probe: probeCliTool(t),
    }));
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify({ tools }, null, 2)}\n`);
      return 0;
    }
    if (tools.length === 0) {
      io.stdout.write('tools.lock.json 尚未声明 L2 CLI 工具。可使用 `tekon tool add <id> --bin <bin> --pm brew --pkg <pkg>` 添加。\n');
      return 0;
    }
    for (const t of tools) {
      io.stdout.write(
        `${t.id}  bin=${t.binary}  pm=${t.packageManager}:${t.packageName}  installed=${t.probe.installed}  version=${t.probe.version ?? '-'}\n`,
      );
    }
    return 0;
  }

  if (subcommand === 'add') {
    const args = parseArgs({
      args: rest,
      options: {
        bin: { type: 'string' },
        pm: { type: 'string', default: 'brew' },
        pkg: { type: 'string' },
        desc: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const id = args.positionals[0]?.trim();
    if (!id) {
      throw new Error('用法: tekon tool add <id> [--bin <binary>] [--pm brew|apt|winget|npm|cargo|manual] [--pkg <packageName>]');
    }
    const binary = args.values.bin?.trim() || id;
    const packageName = args.values.pkg?.trim() || id;
    const pm = args.values.pm.trim() as CliToolPackageManager;
    const allowedPms: CliToolPackageManager[] = ['brew', 'apt', 'winget', 'npm', 'cargo', 'manual'];
    if (!allowedPms.includes(pm)) {
      throw new Error(`无效的包管理器 '${pm}'，支持：${allowedPms.join(', ')}`);
    }
    const entry = addLockedCliTool(
      {
        id,
        binary,
        packageManager: pm,
        packageName,
        description: args.values.desc,
      },
      userHome,
    );
    io.stdout.write(
      args.values.json
        ? `${JSON.stringify({ tool: entry }, null, 2)}\n`
        : `addedTool=${entry.id} bin=${entry.binary} pm=${entry.packageManager}:${entry.packageName}\n`,
    );
    return 0;
  }

  if (subcommand === 'remove') {
    const args = parseArgs({
      args: rest,
      options: { json: { type: 'boolean', default: false } },
      allowPositionals: true,
    });
    const id = args.positionals[0]?.trim();
    if (!id) {
      throw new Error('用法: tekon tool remove <id>');
    }
    const removed = removeLockedCliTool(id, userHome);
    io.stdout.write(
      args.values.json
        ? `${JSON.stringify({ id, removed }, null, 2)}\n`
        : `removed=${removed} id=${id}\n`,
    );
    return 0;
  }

  if (subcommand === 'sync') {
    const args = parseArgs({
      args: rest,
      options: {
        hub: { type: 'string' },
        token: { type: 'string' },
        apply: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const localLock = readToolsLock(userHome);
    const localPolicy = loadWorkerLocalPolicy({ userHome });
    let desiredLock: ToolsLockFile | TransportToolsLockFile = localLock;
    let scope: 'cross-device' | 'local-host' = 'local-host';
    const creds = loadWorkerCredentials(userHome);
    const requestedHub = args.values.hub?.trim();
    const hubUrl = requestedHub || creds?.hubUrl;
    const token = args.values.token?.trim() || creds?.token;

    if (hubUrl && token) {
      // P1-14: Enforce HTTPS on non-loopback Hub & prevent sending saved Worker token to another Hub origin!
      const trustedOrigin = assertTrustedHubUrl(hubUrl).origin;
      if (creds && !args.values.token?.trim()) {
        const enrolledOrigin = assertTrustedHubUrl(creds.hubUrl).origin;
        if (trustedOrigin !== enrolledOrigin) {
          throw new Error(
            `WORKER_HUB_ORIGIN_MISMATCH: 已保存的 Worker 凭据仅绑定 ${enrolledOrigin}，禁止向 ${trustedOrigin} 发起同步请求。`,
          );
        }
      }
      const resp = await fetch(`${trustedOrigin}/api/worker/tools-lock`, {
        redirect: 'error',
        headers: { 'x-session-token': token },
      });
      if (!resp.ok) {
        throw new Error(`从 Hub 拉取 tools.lock.json 失败 (HTTP ${resp.status})`);
      }
      const body = (await resp.json()) as { lock?: unknown };
      if (!body.lock) {
        throw new Error('Hub 未返回有效的 tools.lock.json 清单。');
      }
      desiredLock = sanitizeToolsLockForTransport(body.lock);
      scope = 'cross-device';
    }

    const plan = computeToolsSyncPlan(desiredLock, localLock, {
      scope,
      allowedTools: localPolicy.allowedTools,
      allowedInstallSpecs: localPolicy.allowedInstallSpecs,
    });
    // P1-18: Pass verified plan item directly (item carries `installAuthorized`; fail-closed by default!)
    const actions = [...plan.missingCliTools, ...plan.upgradeRequiredCliTools].map((item) =>
      executeDelegatedCliToolInstall(item, { apply: args.values.apply }),
    );

    if (args.values.json) {
      io.stdout.write(`${JSON.stringify({ plan, actions }, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`scope=${plan.scope} inSync=${plan.inSync}\n`);
    io.stdout.write(
      `missingSkills=${plan.missingSkills.length} outdatedSkills=${plan.outdatedSkills.length} missingMcps=${plan.missingMcps.length} missingCliTools=${plan.missingCliTools.length} upgradeRequired=${plan.upgradeRequiredCliTools.length} unauthorized=${plan.unauthorizedCliTools.length}\n`,
    );
    for (const a of actions) {
      io.stdout.write(`  - ${a.message}\n`);
    }
    return 0;
  }

  throw new Error(`未知的 tool 子命令: ${subcommand}。可用子命令: list, add, remove, sync`);
}
