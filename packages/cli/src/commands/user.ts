import { parseArgs } from 'node:util';

import {
  createHubUser,
  createOwnerLocalPrincipal,
  disableHubUser,
  getHubUser,
  getHubUserByUsername,
  grantProjectRole,
  issueUserPrincipalToken,
  listHubUsers,
  openHubDatabase,
  revokeProjectRole,
  type HubRbacRole,
  type TekonDatabase,
} from '@tekon/core';

import type { CliIO } from '../lib/context.js';

function resolveUserId(db: TekonDatabase, ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed) throw new Error('USER_REF_REQUIRED: 必须指定用户 ID 或用户名。');
  const byId = getHubUser(db, trimmed);
  if (byId) return byId.id;
  const byName = getHubUserByUsername(db, trimmed);
  if (byName) return byName.id;
  throw new Error(`USER_NOT_FOUND: 未找到用户 '${trimmed}'。`);
}

export async function commandUser(argv: string[], io: CliIO): Promise<number> {
  const [subcommand, ...rest] = argv;
  const userHome = process.env.TEKON_HOME_OVERRIDE;
  const owner = createOwnerLocalPrincipal();

  if (!subcommand || subcommand === 'list') {
    const args = parseArgs({
      args: subcommand ? rest : argv,
      options: {
        all: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const db = openHubDatabase({ userHome });
    try {
      const users = listHubUsers(db, { includeDisabled: args.values.all });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ users }, null, 2)}\n`);
        return 0;
      }
      if (users.length === 0) {
        io.stdout.write('暂无团队成员。可使用 `tekon user create <username> --name "<姓名>" --role operator` 创建。\n');
        return 0;
      }
      for (const u of users) {
        const mems = u.memberships.map((m) => `${m.projectId}:${m.role}`).join(',');
        io.stdout.write(
          `${u.id}  @${u.username}  ${u.displayName}  role=${u.globalRole}  status=${u.status}  projects=${mems || '-'}\n`,
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === 'create') {
    const args = parseArgs({
      args: rest,
      options: {
        name: { type: 'string' },
        role: { type: 'string', default: 'operator' },
        email: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const username = args.positionals[0]?.trim() ?? '';
    if (!username) {
      throw new Error('INVALID_USERNAME: 用法 `tekon user create <username> --name "<显示名称>" [--role operator]`');
    }
    const db = openHubDatabase({ userHome });
    try {
      const user = createHubUser(db, {
        username,
        displayName: args.values.name?.trim() || username,
        email: args.values.email?.trim() || undefined,
        globalRole: args.values.role as HubRbacRole,
        actor: owner,
      });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ user }, null, 2)}\n`);
      } else {
        io.stdout.write(`userId=${user.id} username=${user.username} role=${user.globalRole}\n`);
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === 'grant') {
    const args = parseArgs({
      args: rest,
      options: {
        project: { type: 'string' },
        role: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const ref = args.positionals[0] ?? '';
    if (!args.values.project || !args.values.role) {
      throw new Error('用法：`tekon user grant <userId|username> --project <projectId> --role <role>`');
    }
    const db = openHubDatabase({ userHome });
    try {
      const userId = resolveUserId(db, ref);
      const user = grantProjectRole(db, {
        userId,
        projectId: args.values.project,
        role: args.values.role as HubRbacRole,
        actor: owner,
      });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ user }, null, 2)}\n`);
      } else {
        io.stdout.write(`granted=true userId=${user.id} project=${args.values.project} role=${args.values.role}\n`);
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === 'revoke') {
    const args = parseArgs({
      args: rest,
      options: {
        project: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const ref = args.positionals[0] ?? '';
    if (!args.values.project) {
      throw new Error('用法：`tekon user revoke <userId|username> --project <projectId>`');
    }
    const db = openHubDatabase({ userHome });
    try {
      const userId = resolveUserId(db, ref);
      const user = revokeProjectRole(db, {
        userId,
        projectId: args.values.project,
        actor: owner,
      });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ user }, null, 2)}\n`);
      } else {
        io.stdout.write(`revoked=true userId=${user.id} project=${args.values.project}\n`);
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === 'disable') {
    const args = parseArgs({
      args: rest,
      options: { json: { type: 'boolean', default: false } },
      allowPositionals: true,
    });
    const ref = args.positionals[0] ?? '';
    const db = openHubDatabase({ userHome });
    try {
      const userId = resolveUserId(db, ref);
      const result = disableHubUser(db, userId, owner);
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        io.stdout.write(
          `disabled=true userId=${result.user.id} revokedPrincipals=${result.revokedPrincipals}\n`,
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  if (subcommand === 'token-create') {
    const args = parseArgs({
      args: rest,
      options: {
        projects: { type: 'string', default: '*' },
        label: { type: 'string' },
        ttl: { type: 'string', default: '30' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const ref = args.positionals[0] ?? '';
    const projectIds = args.values.projects
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const db = openHubDatabase({ userHome });
    try {
      const userId = resolveUserId(db, ref);
      const issued = issueUserPrincipalToken(db, {
        userId,
        projectIds,
        label: args.values.label?.trim() || undefined,
        ttlDays: Number(args.values.ttl) || 30,
        issuer: owner,
      });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify(issued, null, 2)}\n`);
      } else {
        io.stdout.write(
          `principalId=${issued.principal.id} effectiveRole=${issued.effectiveRole} token=${issued.plaintextToken}\n`,
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  throw new Error(`未知 user 子命令: ${subcommand}。支持: list, create, grant, revoke, disable, token-create`);
}
