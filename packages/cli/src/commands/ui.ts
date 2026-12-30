import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { assertSafeLarkProfile, resolveLarkProfile } from '@tekon/core';

import type { CliIO } from '../lib/context.js';
import { ensureInitialized } from '../lib/context.js';
import { resolveProjectRepoPath } from '../lib/path-utils.js';
import { resolveTekonRoot, resolveTekonUiRoot, silentExec } from '../lib/utils.js';

export interface NormalizedUiLarkArgs {
  restArgv: string[];
  larkEnabled: boolean;
  larkDisabled: boolean;
  larkInlineProfile?: string;
}

const UI_STRING_OPTIONS = new Set([
  '--repo',
  '--port',
  '--host',
  '--tls-cert',
  '--tls-key',
  '--public-url',
  '--allowed-hosts',
  '--im-lark-profile',
]);

/**
 * Supports compact `--lark`, `--lark <profile>`, `--lark=<profile>`, and `--no-lark`
 * alongside legacy `--im-lark` / `--im-lark-profile` without breaking Node `parseArgs`.
 */
export function normalizeUiLarkArgs(argv: string[]): NormalizedUiLarkArgs {
  const restArgv: string[] = [];
  let larkEnabled = false;
  let larkDisabled = false;
  let larkInlineProfile: string | undefined;

  const setInlineProfile = (val: string) => {
    // SF-01: Reject conflicting duplicate `--lark a --lark=b` values!
    if (larkInlineProfile !== undefined && larkInlineProfile !== val) {
      throw new Error('LARK_FLAG_CONFLICT: 重复指定的 --lark profile 参数冲突。');
    }
    larkInlineProfile = val;
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') {
      restArgv.push(...argv.slice(i));
      break;
    }
    // SF-02: Preserve the argument slot immediately following a known string option (e.g. `--host --no-lark`)
    // so preprocessing NEVER strips a misplaced flag and masks a missing option value!
    if (UI_STRING_OPTIONS.has(token)) {
      restArgv.push(token);
      if (i + 1 < argv.length) {
        restArgv.push(argv[i + 1]!);
        i += 1;
      }
      continue;
    }
    if (token === '--no-lark') {
      larkDisabled = true;
      continue;
    }
    if (token === '--lark') {
      larkEnabled = true;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        setInlineProfile(next);
        i += 1;
      }
      continue;
    }
    if (token.startsWith('--lark=')) {
      larkEnabled = true;
      setInlineProfile(token.slice('--lark='.length));
      continue;
    }
    restArgv.push(token);
  }

  return { restArgv, larkEnabled, larkDisabled, larkInlineProfile };
}

export async function commandUi(
  argv: string[],
  io: CliIO,
) {
  const normalizedLark = normalizeUiLarkArgs(argv);
  const args = parseArgs({
    args: normalizedLark.restArgv,
    options: {
      repo: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      'tls-cert': { type: 'string' },
      'tls-key': { type: 'string' },
      'trust-proxy': { type: 'boolean', default: false },
      'public-url': { type: 'string' },
      'allowed-hosts': { type: 'string' },
      'im-lark': { type: 'boolean', default: false },
      'im-lark-profile': { type: 'string' },
    },
    allowPositionals: true,
  });
  const port = args.values.port ?? '3000';
  if (!/^\d+$/u.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error(
      `无效的端口号: ${port}。必须是 1 到 65535 之间的数字。`,
    );
  }
  const larkEnabled = normalizedLark.larkEnabled || Boolean(args.values['im-lark']);
  if (normalizedLark.larkDisabled && larkEnabled) {
    throw new Error('LARK_FLAG_CONFLICT: 不能同时指定 --no-lark 与 --lark / --im-lark。');
  }
  if (
    normalizedLark.larkDisabled &&
    (normalizedLark.larkInlineProfile !== undefined || args.values['im-lark-profile'] !== undefined)
  ) {
    throw new Error('LARK_FLAG_CONFLICT: 不能同时指定 --no-lark 与飞书 profile 参数。');
  }
  if (
    normalizedLark.larkInlineProfile !== undefined &&
    args.values['im-lark-profile'] !== undefined &&
    normalizedLark.larkInlineProfile !== args.values['im-lark-profile']
  ) {
    throw new Error('LARK_FLAG_CONFLICT: --lark 与 --im-lark-profile 指定的 profile 冲突。');
  }
  const explicitLarkProfile =
    normalizedLark.larkInlineProfile !== undefined
      ? normalizedLark.larkInlineProfile
      : args.values['im-lark-profile'];
  const imLarkProfile =
    explicitLarkProfile !== undefined
      ? assertSafeLarkProfile(explicitLarkProfile)
      : larkEnabled
        ? resolveLarkProfile(undefined)
        : undefined;
  const tlsCert = args.values['tls-cert']?.trim();
  const tlsKey = args.values['tls-key']?.trim();
  if ((tlsCert && !tlsKey) || (!tlsCert && tlsKey)) {
    throw new Error('--tls-cert 和 --tls-key 必须同时提供。');
  }
  const listenHost = args.values.host?.trim() || '127.0.0.1';
  const isLoopback = listenHost === '127.0.0.1' || listenHost === 'localhost' || listenHost === '::1';
  // MF-B2 & R3-09 & R4-06: Non-loopback ALWAYS requires direct TLS; --trust-proxy is ALWAYS loopback-only + valid https publicUrl!
  if (!isLoopback && (!tlsCert || !tlsKey)) {
    throw new Error(
      `REMOTE_TLS_REQUIRED: 非回环地址 (${listenHost}) 必须配置 --tls-cert 与 --tls-key；使用本机反向代理请绑定 127.0.0.1 并传入 --trust-proxy 与 https:// --public-url。`,
    );
  }
  if (args.values['trust-proxy']) {
    if (!isLoopback) {
      throw new Error(
        `TRUST_PROXY_LOOPBACK_ONLY: --trust-proxy 仅允许绑定回环地址 (127.0.0.1/localhost/::1)，当前地址 (${listenHost}) 无效。`,
      );
    }
    let parsedPub: URL | null = null;
    try {
      const rawPub = args.values['public-url']?.trim() ?? '';
      parsedPub = rawPub ? new URL(rawPub) : null;
    } catch {
      parsedPub = null;
    }
    if (!parsedPub || parsedPub.protocol !== 'https:' || !parsedPub.hostname) {
      throw new Error('TRUST_PROXY_HTTPS_REQUIRED: 启用 --trust-proxy 时必须提供合法的 https:// --public-url。');
    }
  }

  const repoPath = resolveProjectRepoPath(args.values.repo);
  await ensureInitialized(repoPath, io);

  const tokenPath = join(repoPath, '.tekon', 'web-session.json');
  if (!existsSync(tokenPath)) {
    throw new Error(
      '未找到 web-session.json 文件，请先运行 "tekon init" 初始化项目',
    );
  }
  const webSession = JSON.parse(readFileSync(tokenPath, 'utf8')) as {
    token?: unknown;
  };
  if (typeof webSession.token !== 'string' || !webSession.token) {
    throw new Error(
      `${tokenPath} 中的 web-session.json 格式无效，请重新运行 "tekon init"`,
    );
  }

  const tekonRoot = resolveTekonUiRoot();
  const webDir = join(tekonRoot, 'packages', 'web');
  if (!existsSync(webDir)) {
    throw new Error(
      `未找到 web 包目录: ${webDir}。请确认 Tekon 安装是否完整。`,
    );
  }

  const tsxBin = join(webDir, 'node_modules', '.bin', 'tsx');
  if (!existsSync(tsxBin)) {
    io.stdout.write('Installing dependencies...\n');
    execFileSync(
      'npm',
      ['exec', '--yes', '--', 'pnpm@10.12.1', 'install', '--frozen-lockfile'],
      { cwd: tekonRoot, stdio: 'inherit' },
    );
    if (!existsSync(tsxBin)) {
      throw new Error(
        `安装后仍未找到 tsx: ${tsxBin}。请检查上方 pnpm install 的输出信息。`,
      );
    }
  }

  io.stdout.write(`repo=${repoPath}\n`);
  // The child prints the authenticated launch URL only after its socket has
  // successfully bound. Printing the long-lived token before listen() would
  // expose it to an unrelated local service if the requested port is occupied.
  io.stdout.write(
    'Starting Tekon Web... The authenticated URL will appear after the server is listening. Press Ctrl+C to stop\n',
  );

  const child = spawn(tsxBin, ['src/server/index.ts'], {
    cwd: webDir,
    env: {
      ...process.env,
      TEKON_PROJECT_ROOT: repoPath,
      PORT: port,
      ...(args.values.host ? { HOST: args.values.host.trim() } : {}),
      ...(tlsCert ? { TEKON_TLS_CERT: tlsCert } : {}),
      ...(tlsKey ? { TEKON_TLS_KEY: tlsKey } : {}),
      ...(args.values['trust-proxy'] ? { TEKON_TRUST_PROXY: '1' } : {}),
      ...(args.values['public-url'] ? { TEKON_PUBLIC_URL: args.values['public-url'].trim() } : {}),
      ...(args.values['allowed-hosts'] ? { TEKON_ALLOWED_HOSTS: args.values['allowed-hosts'].trim() } : {}),
      ...(normalizedLark.larkDisabled
        ? { TEKON_IM_LARK: '0' }
        : larkEnabled
          ? { TEKON_IM_LARK: '1' }
          : {}),
      ...(explicitLarkProfile !== undefined
        ? { TEKON_LARK_PROFILE: imLarkProfile ?? '' }
        : imLarkProfile
          ? { TEKON_LARK_PROFILE: imLarkProfile }
          : {}),
    },
    stdio: 'inherit',
    shell: false,
  });

  await new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0 || code === null) {
        resolve();
      } else {
        reject(
          new Error(`Web 服务器异常退出，退出码: ${code}`),
        );
      }
    });
  });
}

export async function commandUpdate(
  _argv: string[],
  io: CliIO,
) {
  const tekonRoot = resolveTekonRoot();
  if (!existsSync(tekonRoot)) {
    throw new Error(
      'Tekon 未安装。请先运行安装脚本: curl -fsSL https://raw.githubusercontent.com/zesming/tekon/main/scripts/install.sh | bash',
    );
  }

  const currentPkg = JSON.parse(
    readFileSync(join(tekonRoot, 'package.json'), 'utf8'),
  ) as { version: string };
  const oldVersion = currentPkg.version;

  execFileSync('git', ['fetch', 'origin', 'main'], {
    cwd: tekonRoot,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const remotePkgJson = execFileSync(
    'git',
    ['show', 'FETCH_HEAD:package.json'],
    { cwd: tekonRoot, encoding: 'utf8' },
  );
  const targetVersion = (
    JSON.parse(remotePkgJson) as { version: string }
  ).version;

  if (oldVersion === targetVersion) {
    io.stdout.write(`已是最新版本 (v${oldVersion})\n`);
    return;
  }

  io.stdout.write(
    `正在更新 v${oldVersion} → v${targetVersion}...\n`,
  );

  silentExec('git', ['checkout', 'main'], { cwd: tekonRoot });
  silentExec('git', ['pull', 'origin', 'main'], {
    cwd: tekonRoot,
  });
  silentExec(
    'npm',
    [
      'exec',
      '--yes',
      '--',
      'pnpm@10.12.1',
      'install',
      '--frozen-lockfile',
    ],
    { cwd: tekonRoot },
  );
  silentExec(
    'npm',
    ['exec', '--yes', '--', 'pnpm@10.12.1', 'build'],
    { cwd: tekonRoot },
  );

  const cliPath = join(
    tekonRoot,
    'packages',
    'cli',
    'dist',
    'index.js',
  );
  if (!existsSync(cliPath)) {
    throw new Error(
      `构建失败: 未找到 ${cliPath}。请检查构建输出。`,
    );
  }

  io.stdout.write(`已更新到 v${targetVersion}\n`);
}
