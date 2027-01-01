import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import {
  createOwnerLocalPrincipal,
  issueOrchestratorPrincipal,
  listHubAuditEvents,
  listHubPrincipals,
  openHubDatabase,
  revokeHubPrincipal,
  verifyHubAuditChain,
} from '@tekon/core';

import type { CliIO } from '../lib/context.js';

function resolveHubUrl(explicit?: string): string {
  const raw = (explicit || process.env.TEKON_HUB_URL || 'http://127.0.0.1:4173').trim();
  return raw.replace(/\/+$/u, '');
}

class OrchestratorCliError extends Error {
  readonly code: string;
  readonly httpStatus?: number;
  constructor(code: string, message: string, httpStatus?: number) {
    super(message);
    this.name = 'OrchestratorCliError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

async function callHubRpcHttp(input: {
  hubUrl: string;
  token: string;
  path: string;
  projectId?: string;
  payload: unknown;
}): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${input.hubUrl}/api/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.token}`,
        'x-tekon-surface': 'cli',
        ...(input.projectId ? { 'x-project-id': input.projectId } : {}),
      },
      body: JSON.stringify({
        path: input.path,
        input: input.payload,
        ...(input.projectId ? { projectId: input.projectId } : {}),
      }),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new OrchestratorCliError('NETWORK_ERROR', `NETWORK_ERROR: 无法连接 Hub (${input.hubUrl}): ${msg}`);
  }
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    const errObj = parsed.error as { code?: string; message?: string } | undefined;
    const msg = errObj?.message || `HTTP ${res.status}: ${text}`;
    const msgPrefix = msg.match(/^([A-Z][A-Z0-9_]{2,64}):/u)?.[1];
    const code =
      (typeof errObj?.code === 'string' && errObj.code.trim()) ||
      msgPrefix ||
      `HTTP_${res.status}`;
    throw new OrchestratorCliError(code, msg, res.status);
  }
  return parsed.result;
}

function invalidArg(message: string): never {
  throw new OrchestratorCliError('INVALID_ARGUMENT', message);
}

function defaultIdempotencyKey(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/gu, '').slice(0, 16)}`;
}

export async function commandOrchestrator(argv: string[], io: CliIO): Promise<number> {
  const wantsJson = argv.includes('--json');
  try {
    return await runCommandOrchestrator(argv, io);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const codeMatch = message.match(/^([A-Z][A-Z0-9_]{2,64}):/u);
    const errCodeField =
      err instanceof OrchestratorCliError
        ? err.code
        : err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? String((err as { code: string }).code)
          : null;
    const code =
      err instanceof OrchestratorCliError
        ? err.code
        : errCodeField === 'ENOENT' || errCodeField === 'EACCES' || errCodeField === 'EISDIR'
          ? 'FILE_READ_ERROR'
          : errCodeField === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ||
              errCodeField === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE'
            ? 'INVALID_ARGUMENT'
            : codeMatch
              ? codeMatch[1]!
              : 'INTERNAL_ERROR';
    if (wantsJson) {
      io.stdout.write(
        `${JSON.stringify(
          {
            ok: false,
            error: {
              code,
              message,
              ...(err instanceof OrchestratorCliError && err.httpStatus !== undefined
                ? { httpStatus: err.httpStatus }
                : {}),
            },
          },
          null,
          2,
        )}\n`,
      );
      return 1;
    }
    throw err;
  }
}

async function runCommandOrchestrator(argv: string[], io: CliIO): Promise<number> {
  const [group, ...rest] = argv;
  const userHome = process.env.TEKON_HOME_OVERRIDE;

  if (!group || group === '--help' || group === '-h' || group === 'help') {
    io.stdout.write(
      [
        '用法: tekon orchestrator <子命令>',
        '',
        'Hub Owner 管理子命令:',
        '  token create --label <名称> --projects <id1,id2> [--ttl 7] [--json]',
        '  token list [--all] [--json]',
        '  token revoke <principalId> [--json]',
        '  audit list [--project <id>] [--principal <id>] [--kind <kind>] [--type <type>] [--path <path>] [--limit 50] [--json]',
        '  audit verify [--json]',
        '  answer <runId> <questionId> --answer <答复> [--option <选项>] [--expected-version <n>] [--hub-url <url>] --token <ownerToken> [--project <id>] [--json]',
        '',
        '主控主体受限命令（严格使用 Bearer orchestrator 令牌，不回退本机 Owner）:',
        '  cmd status <runId> [--expected-version <n|null>] [--key <idempKey>] [--hub-url <url>] [--project <id>] [--token <tko_...>] [--json]',
        '  cmd propose-blueprint <runId> --expected-version <n> --file <blueprint.json> [--note <备注>] [--key <idempKey>] ...',
        '  cmd revise-blueprint <runId> --expected-version <n> --file <blueprint.json> [--note <备注>] [--key <idempKey>] ...',
        '  cmd retry-node <runId> --node <nodeId> --expected-version <n> --expected-generation <g> [--prefer-placement <json>] [--reason <原因>] ...',
        '  cmd reassign-node <runId> --node <nodeId> --expected-version <n> --expected-generation <g> --placement <json> [--reason <原因>] ...',
        '  cmd pause <runId> --expected-version <n> [--reason <原因>] ...',
        '  cmd cancel <runId> --expected-version <n> [--reason <原因>] ...',
        '  cmd ask <runId> --expected-version <n> --text <问题> [--options <a,b>] [--node <nodeId>] [--expires-ms <ms>] ...',
        '',
      ].join('\n'),
    );
    return 0;
  }

  // 1) Hub Owner Token Management (`orchestrator token create|list|revoke`)
  if (group === 'token') {
    const [action, ...subRest] = rest;
    const owner = createOwnerLocalPrincipal();
    const db = openHubDatabase({ userHome });
    try {
      if (!action || action === 'list') {
        const args = parseArgs({
          args: action === 'list' ? subRest : rest,
          options: {
            all: { type: 'boolean', default: false },
            json: { type: 'boolean', default: false },
          },
          allowPositionals: true,
        });
        const principals = listHubPrincipals(db, {
          kind: 'orchestrator',
          includeRevoked: args.values.all,
          viewer: owner,
        });
        if (args.values.json) {
          io.stdout.write(`${JSON.stringify({ principals }, null, 2)}\n`);
          return 0;
        }
        if (principals.length === 0) {
          io.stdout.write(
            '暂无主控主体令牌。使用 `tekon orchestrator token create --label <名称> --projects <projectId>` 签发。\n',
          );
          return 0;
        }
        for (const p of principals) {
          const status = p.revokedAt ? 'revoked' : 'active';
          io.stdout.write(
            `${p.id}\t${p.kind}\t${status}\t${p.projectIds.join(',')}\t${p.expiresAt}\t${p.label}\n`,
          );
        }
        return 0;
      }

      if (action === 'create') {
        const args = parseArgs({
          args: subRest,
          options: {
            label: { type: 'string' },
            projects: { type: 'string' },
            ttl: { type: 'string', default: '7' },
            json: { type: 'boolean', default: false },
          },
          allowPositionals: true,
        });
        const label = args.values.label?.trim() || args.positionals[0]?.trim();
        const projectsRaw = args.values.projects?.trim();
        if (!label || !projectsRaw) {
          invalidArg(
            '用法: tekon orchestrator token create --label <名称> --projects <projectId1,projectId2> [--ttl 7]',
          );
        }
        const projectIds = projectsRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const ttlDays = Number(args.values.ttl);
        if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > 90) {
          invalidArg('--ttl 必须是 1 到 90 之间的整数天数。');
        }
        const issued = issueOrchestratorPrincipal(db, {
          label,
          projectIds,
          ttlDays,
          issuer: owner,
        });
        if (args.values.json) {
          io.stdout.write(
            `${JSON.stringify({ principal: issued.principal, token: issued.plaintextToken }, null, 2)}\n`,
          );
        } else {
          io.stdout.write(
            [
              `principalId=${issued.principal.id}`,
              `kind=${issued.principal.kind}`,
              `label=${issued.principal.label}`,
              `projects=${issued.principal.projectIds.join(',')}`,
              `expiresAt=${issued.principal.expiresAt}`,
              `token=${issued.plaintextToken}`,
              '提示: 主控令牌明文仅显示这一次，且仅允许调用 8 条受限 orchestrator.* 命令。',
              '',
            ].join('\n'),
          );
        }
        return 0;
      }

      if (action === 'revoke') {
        const args = parseArgs({
          args: subRest,
          options: { json: { type: 'boolean', default: false } },
          allowPositionals: true,
        });
        const principalId = args.positionals[0]?.trim();
        if (!principalId) {
          invalidArg('用法: tekon orchestrator token revoke <principalId>');
        }
        const target = db
          .prepare('select kind from hub_principals where id = ?')
          .get(principalId) as { kind: string } | undefined;
        if (!target) {
          throw new Error(`PRINCIPAL_NOT_FOUND: 找不到主体 '${principalId}'。`);
        }
        if (target.kind !== 'orchestrator') {
          throw new Error(
            `INVALID_PRINCIPAL_KIND: 目标主体类型为 '${target.kind}'，请使用 tekon token revoke 吊销非主控主体。`,
          );
        }
        const revoked = revokeHubPrincipal(db, principalId, owner, { userHome });
        if (args.values.json) {
          io.stdout.write(`${JSON.stringify({ revoked: Boolean(revoked.revokedAt), principal: revoked }, null, 2)}\n`);
        } else {
          io.stdout.write(`已吊销主控令牌 ${revoked.id} (${revoked.label})\n`);
        }
        return 0;
      }

      invalidArg(`未知子命令: tekon orchestrator token ${action}`);
    } finally {
      db.close();
    }
  }

  // 2) Hub Owner Audit Inspection (`orchestrator audit list|verify`)
  if (group === 'audit') {
    const [action, ...subRest] = rest;
    const db = openHubDatabase({ userHome });
    try {
      if (!action || action === 'list') {
        const args = parseArgs({
          args: action === 'list' ? subRest : rest,
          options: {
            project: { type: 'string' },
            principal: { type: 'string' },
            kind: { type: 'string' },
            type: { type: 'string' },
            path: { type: 'string' },
            limit: { type: 'string', default: '50' },
            json: { type: 'boolean', default: false },
          },
          allowPositionals: true,
        });
        const limit = Math.max(1, Math.min(200, Number(args.values.limit) || 50));
        const events = listHubAuditEvents(db, {
          projectId: args.values.project?.trim() || undefined,
          principalId: args.values.principal?.trim() || undefined,
          principalKind: args.values.kind?.trim() || undefined,
          type: args.values.type?.trim() || undefined,
          targetPath: args.values.path?.trim() || undefined,
          limit,
        });
        if (args.values.json) {
          io.stdout.write(`${JSON.stringify({ events }, null, 2)}\n`);
          return 0;
        }
        if (events.length === 0) {
          io.stdout.write('暂无匹配的 Hub 审计事件。\n');
          return 0;
        }
        for (const ev of events) {
          io.stdout.write(
            `${ev.createdAt}\t${ev.type}\t${ev.principalKind ?? '-'}:${ev.principalId ?? '-'}\t${ev.projectId ?? '-'}\t${JSON.stringify(ev.payload)}\n`,
          );
        }
        return 0;
      }

      if (action === 'verify') {
        const args = parseArgs({
          args: subRest,
          options: { json: { type: 'boolean', default: false } },
          allowPositionals: true,
        });
        const verification = verifyHubAuditChain(db);
        if (args.values.json) {
          io.stdout.write(`${JSON.stringify(verification, null, 2)}\n`);
        } else if (verification.valid) {
          io.stdout.write(`Hub 审计链核验通过 (${verification.eventCount} 条事件)\n`);
        } else {
          io.stderr.write(
            `Hub 审计链核验失败: brokenEventId=${verification.brokenEventId ?? 'unknown'}\n`,
          );
        }
        return verification.valid ? 0 : 1;
      }

      invalidArg(`未知子命令: tekon orchestrator audit ${action}`);
    } finally {
      db.close();
    }
  }

  // 3) Human Answer via HTTP RPC (`orchestrator answer <runId> <questionId> --answer <text>`)
  //    Also accepts legacy alias flags `--question <qId>` and `--text <text>`.
  if (group === 'answer') {
    const args = parseArgs({
      args: rest,
      options: {
        question: { type: 'string' },
        answer: { type: 'string' },
        text: { type: 'string' },
        option: { type: 'string' },
        'expected-version': { type: 'string' },
        'hub-url': { type: 'string' },
        token: { type: 'string' },
        project: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const runId = args.positionals[0]?.trim();
    const questionId = (args.positionals[1] || args.values.question || '').trim();
    const answerText = (args.values.answer || args.values.text || '').trim();
    const token = (args.values.token || process.env.TEKON_TOKEN || '').trim();
    if (!runId || !questionId || !answerText || !token) {
      invalidArg(
        '用法: tekon orchestrator answer <runId> <questionId> --answer <答复> --token <humanToken> [--option <选项>] [--expected-version <n>] [--hub-url <url>] [--project <id>]',
      );
    }
    let expectedDecisionVersion: number | undefined;
    if (args.values['expected-version'] !== undefined) {
      const rawVer = args.values['expected-version'].trim();
      if (!/^\d+$/u.test(rawVer)) {
        invalidArg(`无效的 --expected-version: ${rawVer}（必须为非负整数）`);
      }
      const parsed = Number(rawVer);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        invalidArg(`无效的 --expected-version: ${rawVer}（必须为非负安全整数）`);
      }
      expectedDecisionVersion = parsed;
    }
    const payload: Record<string, unknown> = {
      runId,
      questionId,
      answerText,
      ...(args.values.option?.trim() ? { selectedOption: args.values.option.trim() } : {}),
      ...(expectedDecisionVersion !== undefined ? { expectedDecisionVersion } : {}),
    };
    const result = await callHubRpcHttp({
      hubUrl: resolveHubUrl(args.values['hub-url']),
      token,
      path: 'task.answerQuestion',
      projectId: args.values.project?.trim() || process.env.TEKON_PROJECT_ID?.trim() || undefined,
      payload,
    });
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const r = result as { decisionVersion?: number; status?: string; resumed?: boolean };
      io.stdout.write(
        `已提交答复: status=${r.status ?? '-'} decisionVersion=${r.decisionVersion ?? '-'} resumed=${String(r.resumed ?? false)}\n`,
      );
    }
    return 0;
  }

  // 4) Restricted Orchestrator Commands (`orchestrator cmd <action> ...`)
  // STRICT: Uses HTTP Bearer token ONLY (`--token` or `TEKON_ORCHESTRATOR_TOKEN`), NEVER falls back to local Hub Owner!
  if (group === 'cmd') {
    const [action, ...subRest] = rest;
    if (!action) {
      invalidArg(
        '用法: tekon orchestrator cmd <status|propose-blueprint|revise-blueprint|retry-node|reassign-node|pause|cancel|ask> <runId> ...',
      );
    }
    const args = parseArgs({
      args: subRest,
      options: {
        'hub-url': { type: 'string' },
        token: { type: 'string' },
        project: { type: 'string' },
        key: { type: 'string' },
        'expected-version': { type: 'string' },
        'expected-generation': { type: 'string' },
        node: { type: 'string' },
        file: { type: 'string' },
        note: { type: 'string' },
        reason: { type: 'string' },
        placement: { type: 'string' },
        'prefer-placement': { type: 'string' },
        text: { type: 'string' },
        options: { type: 'string' },
        'expires-ms': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });

    const token = (args.values.token || process.env.TEKON_ORCHESTRATOR_TOKEN || '').trim();
    if (!token) {
      throw new Error(
        'ORCHESTRATOR_TOKEN_REQUIRED: 请通过 --token 或环境变量 TEKON_ORCHESTRATOR_TOKEN 提供主控令牌（不回退本机 Owner 凭据）。',
      );
    }
    const hubUrl = resolveHubUrl(args.values['hub-url']);
    const projectId = args.values.project?.trim() || process.env.TEKON_PROJECT_ID?.trim() || undefined;
    const runId = args.positionals[0]?.trim();
    if (!runId) {
      invalidArg(`用法: tekon orchestrator cmd ${action} <runId> ...`);
    }

    const parseRequiredVersion = (): number => {
      const raw = args.values['expected-version']?.trim();
      if (raw === undefined || raw === '' || raw === 'null') {
        invalidArg('--expected-version 为必填非负整数。');
      }
      if (!/^\d+$/u.test(raw)) {
        invalidArg(`无效的 --expected-version: ${raw}（必须为非负整数）`);
      }
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n < 0) {
        invalidArg(`无效的 --expected-version: ${raw}（必须为非负安全整数）`);
      }
      return n;
    };

    const parseStatusDiscoveryVersion = (): number | null => {
      const raw = args.values['expected-version'];
      if (raw === undefined) {
        return null;
      }
      const trimmed = raw.trim();
      if (trimmed === '') {
        invalidArg('无效的 --expected-version: 不能为空白字符串（请省略参数或传入显式 null 或非负整数）');
      }
      if (trimmed === 'null') {
        return null;
      }
      if (!/^\d+$/u.test(trimmed)) {
        invalidArg(`无效的 --expected-version: ${raw}（仅允许非负整数或显式 null）`);
      }
      const n = Number(trimmed);
      if (!Number.isSafeInteger(n) || n < 0) {
        invalidArg(`无效的 --expected-version: ${raw}（仅允许非负安全整数或显式 null）`);
      }
      return n;
    };

    let rpcPath: string;
    let payload: Record<string, unknown>;

    if (action === 'status') {
      rpcPath = 'orchestrator.queryStatus';
      const expectedDecisionVersion = parseStatusDiscoveryVersion();
      payload = {
        runId,
        idempotencyKey: args.values.key?.trim() || defaultIdempotencyKey('qstat'),
        expectedDecisionVersion,
      };
    } else if (action === 'propose-blueprint' || action === 'revise-blueprint') {
      rpcPath =
        action === 'propose-blueprint'
          ? 'orchestrator.proposeBlueprint'
          : 'orchestrator.reviseBlueprint';
      const filePath = args.values.file?.trim();
      if (!filePath) {
        invalidArg(`--file <blueprint.json> 为必填参数。`);
      }
      const blueprint = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
      payload = {
        runId,
        idempotencyKey: args.values.key?.trim() || defaultIdempotencyKey('bp'),
        expectedDecisionVersion: parseRequiredVersion(),
        blueprint,
        ...(args.values.note?.trim() ? { note: args.values.note.trim() } : {}),
      };
    } else if (action === 'retry-node') {
      rpcPath = 'orchestrator.retryNode';
      const nodeId = args.values.node?.trim();
      const genRaw = args.values['expected-generation'];
      if (!nodeId || !genRaw) {
        invalidArg('--node <nodeId> 与 --expected-generation <g> 为必填参数。');
      }
      payload = {
        runId,
        nodeId,
        idempotencyKey: args.values.key?.trim() || defaultIdempotencyKey('retry'),
        expectedDecisionVersion: parseRequiredVersion(),
        expectedAttemptGeneration: Number(genRaw),
        ...(args.values['prefer-placement']
          ? { preferPlacement: JSON.parse(args.values['prefer-placement']) }
          : {}),
        ...(args.values.reason?.trim() ? { reason: args.values.reason.trim() } : {}),
      };
    } else if (action === 'reassign-node') {
      rpcPath = 'orchestrator.reassignNode';
      const nodeId = args.values.node?.trim();
      const genRaw = args.values['expected-generation'];
      const placementRaw = args.values.placement;
      if (!nodeId || !genRaw || !placementRaw) {
        invalidArg('--node <nodeId>、--expected-generation <g> 与 --placement <json> 为必填参数。');
      }
      payload = {
        runId,
        nodeId,
        idempotencyKey: args.values.key?.trim() || defaultIdempotencyKey('reass'),
        expectedDecisionVersion: parseRequiredVersion(),
        expectedAttemptGeneration: Number(genRaw),
        placement: JSON.parse(placementRaw),
        ...(args.values.reason?.trim() ? { reason: args.values.reason.trim() } : {}),
      };
    } else if (action === 'pause') {
      rpcPath = 'orchestrator.pauseRun';
      payload = {
        runId,
        idempotencyKey: args.values.key?.trim() || defaultIdempotencyKey('pause'),
        expectedDecisionVersion: parseRequiredVersion(),
        ...(args.values.reason?.trim() ? { reason: args.values.reason.trim() } : {}),
      };
    } else if (action === 'cancel') {
      rpcPath = 'orchestrator.cancelRun';
      payload = {
        runId,
        idempotencyKey: args.values.key?.trim() || defaultIdempotencyKey('cancel'),
        expectedDecisionVersion: parseRequiredVersion(),
        ...(args.values.reason?.trim() ? { reason: args.values.reason.trim() } : {}),
      };
    } else if (action === 'ask') {
      rpcPath = 'orchestrator.askHuman';
      const questionText = args.values.text?.trim();
      if (!questionText) {
        invalidArg('--text <问题正文> 为必填参数。');
      }
      const optsList = args.values.options
        ? args.values.options
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      payload = {
        runId,
        idempotencyKey: args.values.key?.trim() || defaultIdempotencyKey('ask'),
        expectedDecisionVersion: parseRequiredVersion(),
        questionText,
        ...(optsList && optsList.length > 0 ? { options: optsList } : {}),
        ...(args.values.node?.trim() ? { nodeId: args.values.node.trim() } : {}),
        ...(args.values['expires-ms'] ? { expiresInMs: Number(args.values['expires-ms']) } : {}),
      };
    } else {
      invalidArg(`未知主控命令: ${action}`);
    }

    const result = await callHubRpcHttp({
      hubUrl,
      token,
      path: rpcPath,
      projectId,
      payload,
    });
    if (args.values.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    return 0;
  }

  invalidArg(`未知子命令: tekon orchestrator ${group}`);
}
