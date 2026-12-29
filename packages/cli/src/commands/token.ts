import { parseArgs } from 'node:util';

import {
  createOwnerLocalPrincipal,
  issueScopedToken,
  listHubPrincipals,
  openHubDatabase,
  revokeHubPrincipal,
  type PrincipalScope,
} from '@tekon/core';

import type { CliIO } from '../lib/context.js';

export async function commandToken(argv: string[], io: CliIO): Promise<number> {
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
      const principals = listHubPrincipals(db, {
        includeRevoked: args.values.all,
      });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ principals }, null, 2)}\n`);
        return 0;
      }
      if (principals.length === 0) {
        io.stdout.write('暂无令牌。使用 `tekon token create --label <名称> --scopes read,operate` 签发。\n');
        return 0;
      }
      for (const p of principals) {
        const status = p.revokedAt ? 'revoked' : 'active';
        io.stdout.write(
          `${p.id}\t${p.kind}\t${status}\t${p.scopes.join(',')}\t${p.projectIds.join(',')}\t${p.label}\n`,
        );
      }
      return 0;
    }

    if (subcommand === 'create') {
      const args = parseArgs({
        args: rest,
        options: {
          label: { type: 'string' },
          scopes: { type: 'string', default: 'read' },
          projects: { type: 'string', default: '*' },
          ttl: { type: 'string', default: '30' },
          json: { type: 'boolean', default: false },
        },
        allowPositionals: true,
      });
      const label = args.values.label?.trim() || args.positionals[0]?.trim();
      if (!label) {
        throw new Error('用法: tekon token create --label <名称> [--scopes read,operate] [--projects *|p1,p2] [--ttl 30]');
      }
      const scopes = args.values.scopes
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean) as PrincipalScope[];
      const projectIds = args.values.projects
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      const ttlDays = Number(args.values.ttl);
      if (!Number.isFinite(ttlDays) || ttlDays < 1 || ttlDays > 90) {
        throw new Error('--ttl 必须是 1 到 90 之间的天数。');
      }
      const issued = issueScopedToken(db, {
        label,
        scopes,
        projectIds,
        ttlDays,
        issuer: owner,
      });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify(issued, null, 2)}\n`);
      } else {
        io.stdout.write(
          [
            `principalId=${issued.principal.id}`,
            `label=${issued.principal.label}`,
            `scopes=${issued.principal.scopes.join(',')}`,
            `projects=${issued.principal.projectIds.join(',')}`,
            `expiresAt=${issued.principal.expiresAt}`,
            `token=${issued.plaintextToken}`,
            '提示: 令牌明文仅显示这一次，请妥善保存。',
            '',
          ].join('\n'),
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
      const principalId = args.positionals[0];
      if (!principalId) {
        throw new Error('用法: tekon token revoke <principalId>');
      }
      const revoked = revokeHubPrincipal(db, principalId, owner);
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ principal: revoked }, null, 2)}\n`);
      } else {
        io.stdout.write(`已吊销令牌 ${revoked.id} (${revoked.label})\n`);
      }
      return 0;
    }

    throw new Error(
      `未知的 token 子命令: ${subcommand}。可用子命令: create, list, revoke`,
    );
  } finally {
    db.close();
  }
}
