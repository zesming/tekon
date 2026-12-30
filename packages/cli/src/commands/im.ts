import { parseArgs } from 'node:util';

import {
  bindImAccount,
  createOwnerLocalPrincipal,
  getHubSettings,
  LarkCliImAdapter,
  listImBindings,
  listLarkCliProfiles,
  openHubDatabase,
  probeLarkCliStatus,
  unbindImAccount,
  updateHubSettings,
  type ImChannelKind,
} from '@tekon/core';

import type { CliIO } from '../lib/context.js';

function resolveCliEffectiveProfile(
  explicitProfile: string | undefined,
  savedProfile: string | undefined,
): string | undefined {
  if (explicitProfile !== undefined) return explicitProfile;
  if (process.env.TEKON_LARK_PROFILE !== undefined) return process.env.TEKON_LARK_PROFILE;
  return savedProfile ?? '';
}

export async function commandIm(argv: string[], io: CliIO): Promise<number> {
  const [subcommand, ...rest] = argv;
  const userHome = process.env.TEKON_HOME_OVERRIDE;
  const owner = createOwnerLocalPrincipal();

  const db = openHubDatabase({ userHome });
  try {
    if (!subcommand || subcommand === 'status') {
      const args = parseArgs({
        args: subcommand === 'status' ? rest : argv,
        options: {
          json: { type: 'boolean', default: false },
          all: { type: 'boolean', default: false },
          profile: { type: 'string' },
        },
        allowPositionals: true,
      });
      const settings = getHubSettings(db);
      const effectiveProfile = resolveCliEffectiveProfile(args.values.profile, settings.larkProfile);
      const useCorruptSettingsErr =
        args.values.profile === undefined &&
        process.env.TEKON_LARK_PROFILE === undefined &&
        Boolean(settings.larkProfileError);
      const larkCli = useCorruptSettingsErr
        ? {
            installed: false,
            botReady: false,
            userReady: false,
            error: settings.larkProfileError,
          }
        : await probeLarkCliStatus({ profile: effectiveProfile });
      const bindings = listImBindings(db, { includeRevoked: args.values.all });
      if (args.values.json) {
        io.stdout.write(
          `${JSON.stringify({ larkCli, config: { profile: settings.larkProfile ?? null, autoStart: settings.larkAutoStart }, bindings }, null, 2)}\n`,
        );
        return 0;
      }
      const sanitizeLine = (v: string) =>
        v.replace(/[\r\n\x00-\x1f\x7f\u0085\u2028\u2029]+/gu, ' ').trim();
      io.stdout.write(
        [
          `larkCli.installed=${larkCli.installed}`,
          `larkCli.botReady=${larkCli.botReady}`,
          ...(larkCli.profile ? [`larkCli.profile=${sanitizeLine(larkCli.profile)}`] : []),
          ...(larkCli.appName ? [`larkCli.appName=${sanitizeLine(larkCli.appName)}`] : []),
          ...(larkCli.botOpenId ? [`larkCli.botOpenId=${sanitizeLine(larkCli.botOpenId)}`] : []),
          ...(larkCli.brand ? [`larkCli.brand=${sanitizeLine(larkCli.brand)}`] : []),
          ...(larkCli.error ? [`larkCli.error=${sanitizeLine(larkCli.error)}`] : []),
          `config.profile=${settings.larkProfile ?? (settings.larkProfileError ? '(invalid)' : '(default)')}`,
          `config.autoStart=${settings.larkAutoStart}`,
          `bindings=${bindings.length}`,
          ...bindings.map(
            (b) =>
              `  ${b.id}\t${b.channel}\t${b.revokedAt ? 'revoked' : 'active'}\t${b.externalUserId}\t->\t${b.principalId}\t(${b.displayName})`,
          ),
          '',
        ].join('\n'),
      );
      return 0;
    }

    if (subcommand === 'bind') {
      const args = parseArgs({
        args: rest,
        options: {
          channel: { type: 'string', default: 'lark' },
          user: { type: 'string' },
          chat: { type: 'string' },
          principal: { type: 'string' },
          name: { type: 'string' },
          json: { type: 'boolean', default: false },
        },
        allowPositionals: true,
      });
      const externalUserId = args.values.user?.trim() || args.positionals[0]?.trim();
      const principalId = args.values.principal?.trim() || args.positionals[1]?.trim();
      if (!externalUserId || !principalId) {
        throw new Error(
          '用法: tekon im bind --user <open_id> --principal <principalId> [--channel lark] [--chat <chat_id>] [--name <备注>]',
        );
      }
      const binding = bindImAccount(db, {
        channel: args.values.channel.trim() as ImChannelKind,
        externalUserId,
        externalChatId: args.values.chat?.trim() || null,
        principalId,
        displayName: args.values.name?.trim(),
        actor: owner,
      });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ binding }, null, 2)}\n`);
      } else {
        io.stdout.write(
          `已绑定 IM 白名单 ${binding.id}: ${binding.channel}/${binding.externalUserId} -> ${binding.principalId}\n`,
        );
      }
      return 0;
    }

    if (subcommand === 'unbind') {
      const args = parseArgs({
        args: rest,
        options: { json: { type: 'boolean', default: false } },
        allowPositionals: true,
      });
      const bindingId = args.positionals[0]?.trim();
      if (!bindingId) {
        throw new Error('用法: tekon im unbind <bindingId>');
      }
      const revoked = unbindImAccount(db, bindingId, owner);
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ binding: revoked }, null, 2)}\n`);
      } else {
        io.stdout.write(`已解绑 IM 白名单 ${revoked.id} (${revoked.externalUserId})\n`);
      }
      return 0;
    }

    if (subcommand === 'config') {
      const args = parseArgs({
        args: rest,
        options: {
          profile: { type: 'string' },
          'auto-start': { type: 'boolean', default: false },
          'no-auto-start': { type: 'boolean', default: false },
          json: { type: 'boolean', default: false },
        },
        allowPositionals: false,
      });
      if (args.values['auto-start'] && args.values['no-auto-start']) {
        throw new Error('LARK_FLAG_CONFLICT: 不能同时指定 --auto-start 与 --no-auto-start。');
      }
      const patch: { larkProfile?: string; larkAutoStart?: boolean } = {};
      let hasPatch = false;
      if (args.values.profile !== undefined) {
        patch.larkProfile = args.values.profile;
        hasPatch = true;
      }
      if (args.values['auto-start']) {
        patch.larkAutoStart = true;
        hasPatch = true;
      } else if (args.values['no-auto-start']) {
        patch.larkAutoStart = false;
        hasPatch = true;
      }
      const settings = hasPatch ? updateHubSettings(db, patch, owner) : getHubSettings(db);
      const availableProfiles = await listLarkCliProfiles();
      if (args.values.json) {
        io.stdout.write(
          `${JSON.stringify(
            {
              config: {
                profile: settings.larkProfile ?? null,
                autoStart: settings.larkAutoStart,
                ...(settings.larkProfileError ? { profileError: settings.larkProfileError } : {}),
              },
              availableProfiles,
            },
            null,
            2,
          )}\n`,
        );
        return 0;
      }
      io.stdout.write(
        [
          `larkProfile=${settings.larkProfile ?? (settings.larkProfileError ? '(invalid)' : '(default)')}`,
          `larkAutoStart=${settings.larkAutoStart}`,
          ...(settings.larkProfileError ? [`larkProfileError=${settings.larkProfileError}`] : []),
          ...(availableProfiles.length > 0
            ? [
                `availableProfiles=${availableProfiles.map((p) => `${p.name}${p.appId ? `(${p.appId})` : ''}`).join(', ')}`,
              ]
            : []),
          ...(hasPatch
            ? ['提示：若 Tekon Web 已在运行，可通过 Web「设置 → 设备与 IM」实时切换，或重启 tekon ui 生效。']
            : []),
          '',
        ].join('\n'),
      );
      return 0;
    }

    if (subcommand === 'send-test') {
      const args = parseArgs({
        args: rest,
        options: {
          chat: { type: 'string' },
          profile: { type: 'string' },
          message: { type: 'string', default: 'Tekon M1b 飞书出站连通性测试成功。' },
          json: { type: 'boolean', default: false },
        },
        allowPositionals: true,
      });
      const chatId = args.values.chat ?? args.positionals[0] ?? '';
      if (!chatId.trim()) {
        throw new Error('用法: tekon im send-test --chat <chat_id> [--profile <name>] [--message <内容>]');
      }
      const settings = getHubSettings(db);
      if (
        args.values.profile === undefined &&
        process.env.TEKON_LARK_PROFILE === undefined &&
        settings.larkProfileError
      ) {
        throw new Error(settings.larkProfileError);
      }
      const effectiveProfile = resolveCliEffectiveProfile(args.values.profile, settings.larkProfile);
      const adapter = new LarkCliImAdapter({ profile: effectiveProfile });
      const sent = await adapter.sendStatusCard(chatId, {
        projectId: 'proj_test',
        projectName: 'Tekon Hub',
        runId: 'test_ping',
        title: 'Tekon 飞书连通性测试',
        status: 'passed',
        summaryMarkdown: args.values.message,
        webDeepLink: process.env.TEKON_PUBLIC_URL || 'http://127.0.0.1:3000',
        requiresStrongWebAction: true,
      });
      if (args.values.json) {
        io.stdout.write(`${JSON.stringify({ sent: true, ...sent }, null, 2)}\n`);
      } else {
        io.stdout.write(`已发送测试卡片至 ${chatId} (messageId=${sent.messageId})\n`);
      }
      return 0;
    }

    throw new Error(`未知的 im 子命令: ${subcommand}。可用子命令: status, config, bind, unbind, send-test`);
  } finally {
    db.close();
  }
}
