import { parseArgs } from 'node:util';

import {
  createOwnerLocalPrincipal,
  createPairingSession,
  listHubDevices,
  openHubDatabase,
  revokeHubDevice,
  type PrincipalScope,
} from '@tekon/core';

import type { CliIO } from '../lib/context.js';

export async function commandPair(argv: string[], io: CliIO): Promise<number> {
  const [subcommand, ...rest] = argv;
  const userHome = process.env.TEKON_HOME_OVERRIDE;
  const owner = createOwnerLocalPrincipal();

  if (subcommand && subcommand !== 'create') {
    throw new Error(`未知的 pair 子命令: ${subcommand}。可用子命令: create`);
  }

  const args = parseArgs({
    args: subcommand === 'create' ? rest : argv,
    options: {
      label: { type: 'string', default: 'Mobile PWA' },
      scopes: { type: 'string', default: 'read,operate,approve' },
      projects: { type: 'string', default: '*' },
      ttl: { type: 'string', default: '30' },
      'code-ttl': { type: 'string', default: '300' },
      url: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });

  const label = args.values.label.trim() || args.positionals[0]?.trim() || 'Mobile PWA';
  // MF-B3: Reject explicit empty --scopes or --projects (NEVER silently widen to defaults!)
  const scopes = args.values.scopes
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as PrincipalScope[];
  if (scopes.length === 0) {
    throw new Error('TOKEN_SCOPE_EMPTY: --scopes 不能为空，请至少指定一个权限（如 read,operate,approve）。');
  }
  const projectIds = args.values.projects
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (projectIds.length === 0) {
    throw new Error('TOKEN_PROJECT_EMPTY: --projects 不能为空，请指定项目 ID 或 "*"。');
  }
  const tokenTtlDays = Number(args.values.ttl);
  const codeTtlSeconds = Number(args.values['code-ttl']);

  const db = openHubDatabase({ userHome });
  try {
    const created = createPairingSession(db, {
      label,
      scopes,
      projectIds,
      tokenTtlDays,
      codeTtlSeconds,
      baseUrl: args.values.url?.trim() || process.env.TEKON_PUBLIC_URL || 'http://127.0.0.1:3000',
      issuer: owner,
    });
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify(created, null, 2)}\n`);
    } else {
      io.stdout.write(
        [
          `pairingSessionId=${created.session.id}`,
          `label=${created.session.label}`,
          `scopes=${created.session.scopes.join(',')}`,
          `projects=${created.session.projectIds.join(',')}`,
          `expiresAt=${created.session.expiresAt}`,
          `pairingCode=${created.pairingCode}`,
          ...(created.pairingUrl ? [`pairingUrl=${created.pairingUrl}`] : []),
          '提示: 该配对码为单次有效（过期或兑换后立即作废），请通过安全通道传输到目标设备。',
          '',
        ].join('\n'),
      );
    }
    return 0;
  } finally {
    db.close();
  }
}

export async function commandDevice(argv: string[], io: CliIO): Promise<number> {
  const [subcommand, ...rest] = argv;
  const userHome = process.env.TEKON_HOME_OVERRIDE;
  const owner = createOwnerLocalPrincipal();

  const db = openHubDatabase({ userHome });
  try {
    if (!subcommand || subcommand === 'list') {
      const args = parseArgs({
        args: subcommand === 'list' ? rest : argv,
        options: {
          all: { type: 'boolean', default: false },
          json: { type: 'boolean', default: false },
        },
        allowPositionals: true,
      });
      const devices = listHubDevices(db, { includeRevoked: args.values.all });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ devices }, null, 2)}\n`);
        return 0;
      }
      if (devices.length === 0) {
        io.stdout.write('暂无已配对设备。使用 `tekon pair create` 生成一次性配对链接。\n');
        return 0;
      }
      for (const d of devices) {
        const status = d.revokedAt ? 'revoked' : 'active';
        io.stdout.write(
          `${d.id}\t${status}\t${d.surface}\t${d.platform}\t${d.scopes.join(',')}\t${d.name}\n`,
        );
      }
      return 0;
    }

    if (subcommand === 'revoke') {
      const args = parseArgs({
        args: rest,
        options: { json: { type: 'boolean', default: false } },
        allowPositionals: true,
      });
      const deviceId = args.positionals[0]?.trim();
      if (!deviceId) {
        throw new Error('用法: tekon device revoke <deviceId>');
      }
      const revoked = revokeHubDevice(db, deviceId, owner);
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ device: revoked }, null, 2)}\n`);
      } else {
        io.stdout.write(`已吊销设备 ${revoked.id} (${revoked.name}) 及关联令牌 ${revoked.principalId}\n`);
      }
      return 0;
    }

    throw new Error(`未知的 device 子命令: ${subcommand}。可用子命令: list, revoke`);
  } finally {
    db.close();
  }
}
