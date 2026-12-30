import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { openTekonDatabase } from '../../src/db/connection.js';
import { migrateDatabase } from '../../src/db/migrations.js';
import { createWriteQueue } from '../../src/db/write-queue.js';
import { saveRoleConfig } from '../../src/role/role-store.js';
import type { AgentAdapter } from '../../src/runtime/agent-adapter.js';
import type { AgentDiscoveryRegistry } from '../../src/runtime/agent-discovery.js';
import { createProviderAdapterResolver } from '../../src/runtime/provider-resolver.js';
import { resolveNodeExecutionRoute } from '../../src/workflow/external-handoff.js';
import { saveLinearWorkflow } from '../../src/workflow/template-store.js';
import { createWorkbenchRuntime } from '../../src/workflow/workbench-runtime.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..', '..');
const BUILT_IN_ROLES = join(REPO_ROOT, 'roles');
const BUILT_IN_WORKFLOWS = join(REPO_ROOT, 'workflows');

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tekon-handoff-e2e-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeDiscovery(agentCaps: string[] = ['code_edit', 'shell', 'read_repo']): AgentDiscoveryRegistry {
  const snap = {
    probedAt: new Date().toISOString(),
    agents: [
      {
        id: 'claude-code',
        name: 'Claude Code',
        iconKey: 'claude-code',
        status: 'ready' as const,
        models: ['claude-sonnet-4-6'],
        efforts: ['default'],
        capabilities: agentCaps,
        source: 'built-in' as const,
      },
    ],
  };
  return {
    async getSnapshot() { return snap; },
    async refresh() { return snap; },
  };
}

describe('P1-A: Cross-Agent Capability Handoff (External Task + EvidenceStore + Workflow Resume)', () => {
  it('routes capability requirements deterministically: deterministic CLI > local capable > external handoff', () => {
    // 1. iOS simulator requirement satisfied by local deterministic xcrun/simctl when agent has shell
    const simRoute = resolveNodeExecutionRoute({
      requiresCapabilities: ['ios_sim'],
      agentCapabilities: ['code_edit', 'shell'],
      localSimulatorCapabilities: ['ios_sim_cli'],
    });
    expect(simRoute.target).toBe('local');
    expect(simRoute.reason).toBe('deterministic_cli_preferred');
    expect(simRoute.satisfiedByDeterministicCli).toEqual(['ios_sim']);

    // 2. computer_use requirement NOT available locally -> routes to external handoff!
    const cuRoute = resolveNodeExecutionRoute({
      requiresCapabilities: ['computer_use'],
      agentCapabilities: ['code_edit', 'shell'],
      localSimulatorCapabilities: ['ios_sim_cli'],
    });
    expect(cuRoute.target).toBe('external');
    expect(cuRoute.reason).toBe('missing_local_capabilities');
    expect(cuRoute.missingCapabilities).toEqual(['computer_use']);

    // 3. Explicit executionTarget='external' always routes to external handoff
    const explicitRoute = resolveNodeExecutionRoute({
      executionTarget: 'external',
      requiresCapabilities: [],
      agentCapabilities: ['code_edit', 'shell', 'computer_use'],
    });
    expect(explicitRoute.target).toBe('external');
    expect(explicitRoute.reason).toBe('explicit_target');
  });

  it('pauses at awaiting_external, generates Handoff Bundle, enforces token/secret/symlink checks, ingests binary PNG evidence, supports idempotent submit, and resumes downstream node automatically', async () => {
    const repoPath = makeTmp();
    const db = openTekonDatabase(join(repoPath, '.tekon', 'tekon.db'));
    migrateDatabase(db);
    const writeQueue = createWriteQueue();

    const executedLocalNodes: Array<{ nodeId: string; prompt: string }> = [];
    const localAdapter: AgentAdapter = {
      async runAgent(input) {
        executedLocalNodes.push({ nodeId: input.runContext.nodeId, prompt: input.prompt });
        const docKey = input.requiredArtifactTypes?.[0];
        if (docKey) {
          writeFileSync(join(input.outputDir, `${docKey}.md`), `# ${docKey}\n本地节点输出`, 'utf8');
          const { ingestGeneralNodeOutput } = await import('../../src/runtime/general-output.js');
          const ingested = await ingestGeneralNodeOutput({ runInput: input, assistantText: '本地节点完成' });
          return {
            provider: 'claude-code',
            exitCode: 0,
            durationMs: 10,
            outputFiles: [],
            artifacts: ingested.artifacts,
            handoffBrief: ingested.handoffBrief,
            assistantText: '本地节点完成',
          };
        }
        return {
          provider: 'claude-code',
          exitCode: 0,
          durationMs: 10,
          outputFiles: [],
          assistantText: '本地节点完成',
        };
      },
    };

    const roleCtx = { repoPath, builtInRolesDir: BUILT_IN_ROLES, builtInWorkflowsDir: BUILT_IN_WORKFLOWS };
    for (const id of ['designer', 'reviewer'] as const) {
      saveRoleConfig(roleCtx, {
        id,
        driver: 'claude-code',
        model: 'claude-sonnet-4-6',
        effort: 'default',
        isolated: false,
        systemPrompt: `PROMPT_${id}`,
      });
    }

    // 3-node workflow: n1 local design -> n2 computer_use external handoff -> n3 local summary
    saveLinearWorkflow({ repoPath, builtInWorkflowsDir: BUILT_IN_WORKFLOWS }, {
      id: 'mobile-sim-handoff',
      name: '模拟器交接流程',
      nodes: [
        { id: 'n1', name: '设计验证步骤', role: 'designer', workspace: 'none', docKey: 'test-plan', expectedDoc: '验证步骤' },
        { id: 'n2', name: 'ChatGPT Desktop 模拟器实测', role: 'designer', workspace: 'none', requires: ['computer_use'], docKey: 'sim-result', expectedDoc: '模拟器实测报告' },
        { id: 'n3', name: '汇总验收结论', role: 'reviewer', workspace: 'none', docKey: 'final-report', expectedDoc: '验收结论' },
      ],
    });

    const runtime = createWorkbenchRuntime({
      db,
      writeQueue,
      repoPath,
      builtInRolesDir: BUILT_IN_ROLES,
      builtInWorkflowsDir: BUILT_IN_WORKFLOWS,
      discovery: makeDiscovery(),
      resolver: createProviderAdapterResolver({
        repoPath,
        defaultDriver: 'claude-code',
        adapters: { 'claude-code': localAdapter },
      }),
    });

    try {
      const created = await runtime.createTask({
        mode: 'static',
        templateId: 'mobile-sim-handoff',
        prompt: '在 iOS 模拟器上点击登录页并截图验收',
      });
      await runtime.waitForIdle(created.runId);

      // Should complete n1 locally, then pause at n2 with awaiting_external!
      const paused = runtime.getTaskDetail(created.runId);
      expect(paused.status).toBe('paused');
      expect(paused.pauseReason).toBe('awaiting_external');
      expect(paused.nodes[0]?.status).toBe('passed');
      expect(paused.nodes[1]?.status).toBe('paused');
      expect(paused.nodes[2]?.status).toBe('pending');
      expect(executedLocalNodes).toHaveLength(1);

      // Active handoff bundle exists with token & copyable prompt
      const activeHandoff = runtime.getActiveHandoff(created.runId);
      expect(activeHandoff).not.toBeNull();
      expect(activeHandoff!.task.status).toBe('offered');
      expect(activeHandoff!.task.requiredCapabilities).toEqual(['computer_use']);
      expect(activeHandoff!.handoffToken).toMatch(/^tkn_ho_/u);
      expect(activeHandoff!.copyablePrompt).toContain(activeHandoff!.task.requestId);
      expect(activeHandoff!.copyablePrompt).toContain('tekon handoff submit');

      // Export bundle to external directory works
      const exportDir = makeTmp();
      const exported = runtime.exportHandoffBundle(created.runId, activeHandoff!.task.requestId, exportDir);
      expect(existsSync(join(exportDir, 'task.md'))).toBe(true);
      expect(existsSync(join(exportDir, 'handoff-request.json'))).toBe(true);
      expect(existsSync(join(exportDir, 'context-manifest.json'))).toBe(true);
      expect(exported.exportedTo).toBe(exportDir);

      // Security: invalid token is rejected
      await expect(
        runtime.submitExternalHandoff(created.runId, {
          requestId: activeHandoff!.task.requestId,
          handoffToken: 'tkn_ho_wrong_token',
          summary: '伪造回传',
        }),
      ).rejects.toThrow(/HANDOFF_TOKEN_INVALID/u);

      // Security: secret in summary is rejected
      await expect(
        runtime.submitExternalHandoff(created.runId, {
          requestId: activeHandoff!.task.requestId,
          handoffToken: activeHandoff!.handoffToken!,
          summary: 'Leaked key ghp_1234567890abcdefghijklmnopqrstuvwxyz1234',
        }),
      ).rejects.toThrow(/HANDOFF_SECRET_DETECTED/u);

      // Security: symlink evidence path is rejected
      const realPng = join(exportDir, 'real.png');
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
      writeFileSync(realPng, pngBytes);
      const symPng = join(exportDir, 'link.png');
      symlinkSync(realPng, symPng);
      await expect(
        runtime.submitExternalHandoff(created.runId, {
          requestId: activeHandoff!.task.requestId,
          handoffToken: activeHandoff!.handoffToken!,
          summary: '附带软链证据',
          evidencePaths: [symPng],
        }),
      ).rejects.toThrow(/EVIDENCE_UNSAFE_FILE/u);

      // MF-2: Oversized (>20MB) single evidence buffer must reject BEFORE mutating status (remains 'offered' & submittable!)
      const oversizedBuf = Buffer.alloc(20 * 1024 * 1024 + 1024, 0x41);
      await expect(
        runtime.submitExternalHandoff(created.runId, {
          requestId: activeHandoff!.task.requestId,
          handoffToken: activeHandoff!.handoffToken!,
          summary: '超限单文件测试',
          evidenceBuffers: [{ title: 'huge.bin', buffer: oversizedBuf }],
        }),
      ).rejects.toThrow(/EVIDENCE_TOO_LARGE/u);
      expect(runtime.getActiveHandoff(created.runId)?.task.status).toBe('offered');

      // Valid submission with binary PNG screenshot + document content + idempotency key!
      await runtime.submitExternalHandoff(created.runId, {
        requestId: activeHandoff!.task.requestId,
        handoffToken: activeHandoff!.handoffToken!,
        executorIdentity: 'chatgpt-desktop/computer-use',
        idempotencyKey: 'idem_001',
        summary: 'iOS 模拟器登录页点击通过，首屏渲染正常。',
        documentContent: '# 模拟器实测报告\n\n- 登录页按钮响应 < 120ms\n- 截图已归档',
        evidencePaths: [realPng],
      });
      await runtime.waitForIdle(created.runId);

      // Downstream node n3 ran automatically and received the solidified sim-result doc!
      const finished = runtime.getTaskDetail(created.runId);
      expect(finished.status).toBe('passed');
      expect(finished.nodes[1]?.status).toBe('passed');
      expect(finished.nodes[2]?.status).toBe('passed');
      expect(executedLocalNodes).toHaveLength(2);
      expect(executedLocalNodes[1]?.prompt).toContain('登录页按钮响应 < 120ms');

      // Evidence stored as binary content-addressed file with sha256!
      const evidence = runtime.listEvidenceItems(created.runId);
      expect(evidence).toHaveLength(1);
      expect(evidence[0]?.kind).toBe('screenshot');
      expect(evidence[0]?.mimeType).toBe('image/png');
      expect(evidence[0]?.sizeBytes).toBe(pngBytes.byteLength);
      const storedBytes = readFileSync(join(repoPath, evidence[0]!.filePath));
      expect(storedBytes.equals(pngBytes)).toBe(true);

      // Idempotent replay with matching idempotencyKey + payload/evidence succeeds without duplicate node run,
      // while omitting evidence or changing payload on the same idempotencyKey is rejected with HANDOFF_IDEMPOTENCY_CONFLICT!
      await expect(
        runtime.submitExternalHandoff(created.runId, {
          requestId: activeHandoff!.task.requestId,
          handoffToken: activeHandoff!.handoffToken!,
          idempotencyKey: 'idem_001',
          summary: 'iOS 模拟器登录页点击通过，首屏渲染正常。',
        }),
      ).rejects.toThrow(/HANDOFF_IDEMPOTENCY_CONFLICT/u);

      const replay = await runtime.submitExternalHandoff(created.runId, {
        requestId: activeHandoff!.task.requestId,
        handoffToken: activeHandoff!.handoffToken!,
        idempotencyKey: 'idem_001',
        summary: 'iOS 模拟器登录页点击通过，首屏渲染正常。',
        documentContent: '# 模拟器实测报告\n\n- 登录页按钮响应 < 120ms\n- 截图已归档',
        evidencePaths: [realPng],
      });
      expect(replay.status).toBe('passed');
      expect(executedLocalNodes).toHaveLength(2);

      // Audit chain records handoff lifecycle events cleanly!
      const auditSummary = await runtime.getAuditSummary(created.runId);
      expect(auditSummary.valid).toBe(true);
      expect(auditSummary.coverageStatus).toBe('present');
      expect(auditSummary.eventCount).toBeGreaterThanOrEqual(5);

      // MF-11 #10: Dynamic external handoff completed WITHOUT evidence attachments keeps resolvedExecutionTarget='external'
      saveLinearWorkflow({ repoPath, builtInWorkflowsDir: BUILT_IN_WORKFLOWS }, {
        id: 'ext-no-evidence-wf',
        name: '无附件动态外部交接测试',
        nodes: [
          {
            id: 'n1',
            name: '动态外部节点',
            role: 'designer',
            workspace: 'none',
            executionTarget: 'local',
            requires: ['computer_use'],
          },
        ],
      });
      const noEvTask = await runtime.createTask({
        mode: 'static',
        templateId: 'ext-no-evidence-wf',
        prompt: '动态转外部并无附件回传',
      });
      await runtime.waitForIdle(noEvTask.runId);
      const noEvOffer = runtime.getActiveHandoff(noEvTask.runId)!;
      expect(noEvOffer).not.toBeNull();
      await runtime.submitExternalHandoff(noEvTask.runId, {
        requestId: noEvOffer.task.requestId,
        handoffToken: noEvOffer.handoffToken!,
        summary: '无附件完成',
      });
      await runtime.waitForIdle(noEvTask.runId);
      const noEvFinished = runtime.getTaskDetail(noEvTask.runId);
      expect(noEvFinished.status).toBe('passed');
      expect(noEvFinished.activeHandoff).toBeNull();
      expect(noEvFinished.evidenceItems).toHaveLength(0);
      expect(noEvFinished.nodes[0]?.executionTarget).toBe('local');
      expect(noEvFinished.nodes[0]?.resolvedExecutionTarget).toBe('external');

      // MF-11 #11: Dynamic orchestration rejects external/human orchestrator role at preflight
      saveRoleConfig(
        { repoPath, builtInRolesDir: BUILT_IN_ROLES, builtInWorkflowsDir: BUILT_IN_WORKFLOWS },
        {
          id: 'ext-orch',
          name: '外部编排器',
          executionTarget: 'external',
          systemPrompt: 'External orchestrator',
        },
      );
      await runtime.contextManager.updatePreferences({ defaultOrchestrator: 'ext-orch' });
      await expect(
        runtime.createTask({
          mode: 'dynamic',
          prompt: '尝试用 external 角色进行动态编排',
        }),
      ).rejects.toThrow(/PREFLIGHT_BLOCKED/u);
    } finally {
      await runtime.shutdown();
      db.close();
    }
  });

  it('rejectExternalHandoff transitions external task to rejected and node to failed', async () => {
    const repoPath = makeTmp();
    const db = openTekonDatabase(join(repoPath, '.tekon', 'tekon.db'));
    migrateDatabase(db);
    const writeQueue = createWriteQueue();

    saveRoleConfig(
      { repoPath, builtInRolesDir: BUILT_IN_ROLES, builtInWorkflowsDir: BUILT_IN_WORKFLOWS },
      { id: 'designer', driver: 'claude-code', model: 'claude-sonnet-4-6', effort: 'default', systemPrompt: 'P' },
    );
    saveLinearWorkflow({ repoPath, builtInWorkflowsDir: BUILT_IN_WORKFLOWS }, {
      id: 'ext-reject-wf',
      name: '驳回交接测试',
      nodes: [
        { id: 'n1', name: '外部人工验证', role: 'designer', workspace: 'none', executionTarget: 'external', docKey: 'verify' },
      ],
    });

    const runtime = createWorkbenchRuntime({
      db,
      writeQueue,
      repoPath,
      builtInRolesDir: BUILT_IN_ROLES,
      builtInWorkflowsDir: BUILT_IN_WORKFLOWS,
      discovery: makeDiscovery(),
      resolver: createProviderAdapterResolver({
        repoPath,
        defaultDriver: 'claude-code',
        adapters: {
          'claude-code': {
            async runAgent() {
              return { provider: 'claude-code', exitCode: 0, durationMs: 1, outputFiles: [] };
            },
          },
        },
      }),
    });

    try {
      const created = await runtime.createTask({
        mode: 'static',
        templateId: 'ext-reject-wf',
        prompt: '等待外部验证',
      });
      await runtime.waitForIdle(created.runId);
      const offer = runtime.getActiveHandoff(created.runId)!;
      expect(offer.task.status).toBe('offered');

      const afterReject = await runtime.rejectExternalHandoff(created.runId, {
        requestId: offer.task.requestId,
        reason: '模拟器环境不可用，需调整步骤',
      });
      expect(afterReject.status).toBe('failed');
      expect(afterReject.nodes[0]?.status).toBe('failed');
      const tasks = runtime.listExternalTasks(created.runId);
      expect(tasks[0]?.status).toBe('rejected');
      expect(tasks[0]?.rejectionReason).toContain('模拟器环境不可用');

      // MF-4: Retrying a rejected external node succeeds without requiring a local driver and creates a new offer!
      await runtime.retryNode(created.runId, afterReject.nodes[0]!.id);
      await runtime.waitForIdle(created.runId);
      const retriedOffer = runtime.getActiveHandoff(created.runId);
      expect(retriedOffer?.task.status).toBe('offered');
      expect(retriedOffer?.task.requestId).not.toBe(offer.task.requestId);
    } finally {
      await runtime.shutdown();
      db.close();
    }
  });
});
