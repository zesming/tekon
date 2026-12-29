import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import {
  createAgentDiscoveryRegistry,
  createAgentRuntime,
  createCommandGateway,
  createExternalHandoffManager,
  createProviderAdapterResolver,
  createWorkbenchRuntime,
  createWriteQueue,
  type AgentAdapter,
} from '@tekon/core';

import type { CliIO } from '../lib/context.js';
import { ensureInitialized, withProjectContext } from '../lib/context.js';
import { selectLatestRunId } from '../lib/db-helpers.js';
import { resolveProjectRepoPath } from '../lib/path-utils.js';
import { getBuiltInRolesDir, getRepoRoot } from '../lib/utils.js';

function printUsage(io: CliIO): void {
  io.stdout.write(
    [
      '用法: tekon handoff <subcommand> [runId] [options]',
      '',
      '子命令:',
      '  show [runId]       查看当前任务的外部交接包与令牌信息',
      '  export [runId]     导出外部交接包（task.md / handoff-request.json / context-manifest.json）',
      '  submit [runId]     校验并回传外部执行结果与二进制证据，自动续跑下游节点',
      '  reject [runId]     驳回外部交接任务并标记节点失败',
      '',
      '常用选项:',
      '  --repo <path>              指定项目仓库路径',
      '  --request <requestId>      指定交接请求 ID',
      '  --token <handoffToken>     交接令牌（submit 必填）',
      '  --summary <text>           外部执行结论摘要（submit 必填）',
      '  --doc <file>               可选的完整 Markdown 产出文档路径',
      '  --evidence <file>          可选的二进制证据文件（可重复传多次，如截图/录屏/日志）',
      '  --executor <identity>      执行端标识（如 chatgpt-desktop）',
      '  --idempotency-key <key>    幂等键，防止重复回传',
      '  --out <dir>                export 输出目录',
      '  --reason <text>            reject 驳回原因',
      '  --agent <driver>           续跑下游节点时使用的默认驱动（如 mock）',
      '  --json                     输出机器可读 JSON',
      '',
    ].join('\n'),
  );
}

export async function commandHandoff(
  argv: string[],
  io: CliIO,
): Promise<number> {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    printUsage(io);
    return 0;
  }

  const parsed = parseArgs({
    args: rest,
    options: {
      repo: { type: 'string' },
      'run-id': { type: 'string' },
      request: { type: 'string' },
      token: { type: 'string' },
      summary: { type: 'string' },
      doc: { type: 'string' },
      evidence: { type: 'string', multiple: true },
      executor: { type: 'string' },
      'idempotency-key': { type: 'string' },
      out: { type: 'string' },
      reason: { type: 'string' },
      agent: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });

  const repoPath = resolveProjectRepoPath(parsed.values.repo);
  await ensureInitialized(repoPath, io);
  const asJson = Boolean(parsed.values.json);

  return withProjectContext(repoPath, async ({ db, repos }) => {
    const runId =
      parsed.values['run-id'] ??
      parsed.positionals[0] ??
      selectLatestRunId(db);
    if (!runId) {
      throw new Error('无法推断运行 ID，请提供 runId 或 --run-id <runId>。');
    }

    const writeQueue = createWriteQueue();
    const handoffManager = createExternalHandoffManager({
      db,
      writeQueue,
      repoPath,
    });

    if (subcommand === 'show') {
      const active = handoffManager.getActiveOffer(runId);
      const tasks = handoffManager.listTasks(runId);
      if (asJson) {
        io.stdout.write(
          `${JSON.stringify(
            {
              runId,
              active: active
                ? {
                    ...active.task,
                    bundleDir: active.bundleDir,
                    handoffToken: active.handoffToken,
                    evidenceCount: active.evidenceItems.length,
                  }
                : null,
              tasks,
            },
            null,
            2,
          )}\n`,
        );
        return 0;
      }

      if (!active && tasks.length === 0) {
        io.stdout.write(`运行 ${runId} 当前没有外部交接任务。\n`);
        return 0;
      }

      const target = active?.task ?? tasks[0]!;
      io.stdout.write(
        [
          `Run ID: ${runId}`,
          `Request ID: ${target.requestId}`,
          `Node ID: ${target.nodeId}`,
          `Status: ${target.status}`,
          `Target Agent: ${target.targetAgent ?? 'external-agent'}`,
          `Required Capabilities: ${target.requiredCapabilities.join(', ') || 'none'}`,
          ...(target.sourceCommit ? [`Source Commit: ${target.sourceCommit}`] : []),
          `Input Digest: ${target.inputDigest}`,
          `Expires At: ${target.expiresAt}`,
          `Bundle Dir: ${target.bundleDir}`,
          ...(active?.handoffToken ? [`Handoff Token: ${active.handoffToken}`] : []),
        ].join('\n') + '\n',
      );
      return 0;
    }

    if (subcommand === 'export') {
      const exported = handoffManager.exportBundle(
        runId,
        parsed.values.request,
        parsed.values.out,
      );
      if (asJson) {
        io.stdout.write(`${JSON.stringify(exported, null, 2)}\n`);
      } else if (exported.exportedTo) {
        io.stdout.write(
          [
            `已导出外部交接包到: ${exported.exportedTo}`,
            `Request ID: ${exported.task.requestId}`,
            `包含文件: task.md, handoff-request.json, context-manifest.json`,
          ].join('\n') + '\n',
        );
      } else {
        io.stdout.write(`${exported.copyablePrompt}\n`);
      }
      return 0;
    }

    const tekonRoot = getRepoRoot();
    const gateway = createCommandGateway({ repositories: repos });
    const mockRequested = parsed.values.agent === 'mock';
    const adapters: Record<string, AgentAdapter> = {};
    if (mockRequested) {
      const mockAdapter = createAgentRuntime({
        agent: 'mock',
        repoPath,
        gateway,
      }).adapter;
      adapters.mock = mockAdapter;
      adapters['claude-code'] = mockAdapter;
      adapters.codex = mockAdapter;
      adapters.agy = mockAdapter;
    }
    const discovery = createAgentDiscoveryRegistry({
      includeMock: mockRequested,
    });
    const resolver = createProviderAdapterResolver({
      repoPath,
      gateway,
      defaultDriver: mockRequested ? 'mock' : 'claude-code',
      adapters,
    });

    const runtime = createWorkbenchRuntime({
      db,
      writeQueue,
      repoPath,
      builtInRolesDir: getBuiltInRolesDir(),
      builtInWorkflowsDir: join(tekonRoot, 'workflows'),
      discovery,
      resolver,
      commandGateway: gateway,
      repositories: repos,
    });

    try {
      if (subcommand === 'submit') {
        const requestId =
          parsed.values.request ?? handoffManager.getActiveOffer(runId)?.task.requestId;
        if (!requestId) {
          throw new Error('HANDOFF_REQUEST_REQUIRED: 请通过 --request 指定外部交接请求 ID。');
        }
        const handoffToken = parsed.values.token?.trim();
        if (!handoffToken) {
          throw new Error('HANDOFF_TOKEN_REQUIRED: 请通过 --token 提供交接令牌。');
        }
        const summary = parsed.values.summary?.trim();
        if (!summary) {
          throw new Error('HANDOFF_SUMMARY_REQUIRED: 请通过 --summary 提供外部执行结论摘要。');
        }
        let documentContent: string | undefined;
        if (parsed.values.doc) {
          const docPath = resolve(parsed.values.doc);
          if (!existsSync(docPath)) {
            throw new Error(`DOC_FILE_NOT_FOUND: 文档文件不存在：${parsed.values.doc}`);
          }
          documentContent = readFileSync(docPath, 'utf8');
        }

        await runtime.submitExternalHandoff(runId, {
          requestId,
          handoffToken,
          summary,
          documentContent,
          executorIdentity: parsed.values.executor,
          idempotencyKey: parsed.values['idempotency-key'],
          evidencePaths: parsed.values.evidence ?? [],
        });
        await runtime.waitForIdle(runId);

        const updated = runtime.getTaskDetail(runId);
        if (asJson) {
          io.stdout.write(
            `${JSON.stringify(
              {
                runId,
                requestId,
                status: updated.status,
                pauseReason: updated.pauseReason,
                evidenceCount: updated.evidenceItems.length,
              },
              null,
              2,
            )}\n`,
          );
        } else {
          io.stdout.write(
            [
              `外部交接结果已校验入库: ${requestId}`,
              `任务状态: ${updated.status}${updated.pauseReason ? ` (${updated.pauseReason})` : ''}`,
              `归档证据数: ${updated.evidenceItems.length}`,
            ].join('\n') + '\n',
          );
        }
        return 0;
      }

      if (subcommand === 'reject') {
        const reason = parsed.values.reason?.trim();
        if (!reason) {
          throw new Error('HANDOFF_REJECTION_REASON_REQUIRED: 请通过 --reason 填写驳回原因。');
        }
        const updated = await runtime.rejectExternalHandoff(runId, {
          requestId: parsed.values.request,
          reason,
        });
        if (asJson) {
          io.stdout.write(
            `${JSON.stringify(
              {
                runId,
                status: updated.status,
                reason,
              },
              null,
              2,
            )}\n`,
          );
        } else {
          io.stdout.write(`已驳回外部交接任务（${runId}），任务状态更新为 ${updated.status}。\n`);
        }
        return 0;
      }

      throw new Error(`未知 handoff 子命令: ${subcommand}（支持 show / export / submit / reject）`);
    } finally {
      await runtime.shutdown();
    }
  });
}
