import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  addHubProject,
  createMockAgentAdapter,
  createProviderAdapterResolver,
  createSessionEventBus,
  createWorkbenchRuntime,
  createWriteQueue,
  issueOrchestratorPrincipal,
  listRunQuestionsSync,
  migrateDatabase,
  openHubDatabase,
  openTekonDatabase,
  OrchestratorWakeupCoordinator,
  TekonDomainError,
  verifyRunAuditChainSync,
  type AgentDiscoverySnapshot,
  type HubPrincipal,
  type OrchestratorCommandExecContext,
  type OrchestratorStatusProjection,
  type ProviderAdapterResolver,
} from '../../src/index.js';

const REPO_ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const BUILTIN_ROLES_DIR = join(REPO_ROOT_DIR, 'roles');
const BUILTIN_WORKFLOWS_DIR = join(REPO_ROOT_DIR, 'workflows');

function makeDiscovery() {
  const snap: AgentDiscoverySnapshot = {
    probedAt: new Date().toISOString(),
    agents: [
      {
        id: 'mock',
        name: 'Mock',
        iconKey: 'mock',
        status: 'ready',
        models: ['mock-default'],
        efforts: ['default'],
        capabilities: ['code_edit', 'shell'],
        source: 'built-in',
      },
      {
        id: 'claude-code',
        name: 'Claude Code',
        iconKey: 'claude-code',
        status: 'ready',
        models: ['claude-sonnet-4-6'],
        efforts: ['default'],
        capabilities: ['code_edit', 'shell'],
        source: 'built-in',
      },
    ],
  };
  return {
    async getSnapshot() {
      return snap;
    },
    async refresh() {
      return snap;
    },
    getCachedSnapshot() {
      return snap;
    },
  };
}

function makeOwner(): HubPrincipal {
  return {
    id: 'prn_owner_local',
    kind: 'owner-local',
    label: 'Owner',
    scopes: ['read', 'operate', 'approve', 'admin'],
    projectIds: ['*'],
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    revokedAt: null,
  };
}

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createRuntimeEnv(options: {
  resolver?: ProviderAdapterResolver;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tekon-m4g3-core-'));
  cleanupDirs.push(root);
  const userHome = join(root, 'home');
  const repoPath = join(root, 'repo');
  mkdirSync(userHome, { recursive: true });
  mkdirSync(repoPath, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoPath, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tekon Test'], { cwd: repoPath, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: repoPath, stdio: 'ignore' });
  writeFileSync(join(repoPath, 'README.md'), '# Repo\n', 'utf8');
  mkdirSync(join(repoPath, 'packages', 'core', 'src'), { recursive: true });
  writeFileSync(join(repoPath, 'packages', 'core', 'src', 'index.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoPath, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoPath, stdio: 'ignore' });

  mkdirSync(join(repoPath, '.tekon'), { recursive: true });
  const db = openTekonDatabase({ filename: join(repoPath, '.tekon', 'tekon.sqlite') });
  migrateDatabase(db);
  const hubDb = openHubDatabase(userHome);
  const proj = addHubProject(hubDb, { repoPath, name: 'M4G3Repo' });
  const owner = makeOwner();
  const { principal: orchPrincipal } = issueOrchestratorPrincipal(hubDb, {
    label: 'm4g3-orch',
    projectIds: [proj.id],
    ttlDays: 7,
    issuer: owner,
  });

  const bus = createSessionEventBus();
  const writeQueue = createWriteQueue();
  const resolver =
    options.resolver ??
    createProviderAdapterResolver({
      defaultDriver: 'mock',
    });

  const runtime = createWorkbenchRuntime({
    db,
    writeQueue,
    repoPath,
    projectId: proj.id,
    builtInRolesDir: BUILTIN_ROLES_DIR,
    builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
    bus,
    discovery: makeDiscovery(),
    resolver,
    userHome,
  });

  const orchCtx: OrchestratorCommandExecContext = {
    principal: orchPrincipal,
    projectId: proj.id,
    surface: 'test',
    hubDb,
    userHome,
    systemActor: owner,
  };

  return {
    root,
    userHome,
    repoPath,
    db,
    hubDb,
    projectId: proj.id,
    owner,
    orchPrincipal,
    orchCtx,
    runtime,
    async close() {
      await runtime.shutdown();
      db.close();
      hubDb.close();
    },
  };
}

describe('M4-G3: Monotonic risk envelope runtime replanning & event-driven wakeup', () => {
  it('auto-applies a monotonic runtime reviseBlueprint on a locked run while preserving passed nodes', async () => {
    const executedNodes: string[] = [];
    let failNode2Once = true;

    const mockBase = createMockAgentAdapter();
    const resolver: ProviderAdapterResolver = {
      defaultDriver: 'mock',
      has: (d) => d === 'mock',
      resolve: (driver) => ({
        driver,
        adapter: {
          providerName: 'mock',
          async runAgent(input) {
            if (input.node.id === 'run_m4g3_mono_n2' && failNode2Once) {
              failNode2Once = false;
              return {
                provider: 'mock',
                exitCode: 1,
                durationMs: 5,
                outputFiles: [],
                diagnosticCode: 'rate-limited',
                stderrSummary: 'HTTP 429 too many requests',
              };
            }
            executedNodes.push(input.node.id);
            return mockBase.runAgent(input);
          },
        },
      }),
    };

    const env = createRuntimeEnv({ resolver });
    try {
      const now = new Date().toISOString();
      const runId = 'run_m4g3_mono';
      env.db
        .prepare('insert or ignore into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)')
        .run(env.projectId, 'M4G3Repo', env.repoPath, now);
      env.db
        .prepare(`insert into demands (id, title, body, source, created_at) values (?, 'Mono', 'Test monotonic replan', 'workbench', ?)`)
        .run(`dem_${runId}`, now);
      env.db
        .prepare(
          `insert into workflow_instances (
             id, project_id, demand_id, status, kind, mode,
             blueprint_status, decision_version, planning_generation, created_at, updated_at
           ) values (?, ?, ?, 'running', 'workflow', 'dynamic', 'planning', 1, 1, ?, ?)`,
        )
        .run(runId, env.projectId, `dem_${runId}`, now, now);
      env.db
        .prepare(
          `insert into phases (id, run_id, name, status, phase_order, created_at, updated_at)
           values (?, ?, 'main', 'pending', 0, ?, ?)`,
        )
        .run(`phase_${runId}_main`, runId, now, now);

      const bpBaseline = {
        summary: 'Baseline two-node plan',
        nodes: [
          {
            id: 'n1',
            name: '方案设计',
            roleId: 'architect',
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            overrideEffort: 'default',
          },
          {
            id: 'n2',
            name: '核心实现 FAIL_ONCE_NODE',
            roleId: 'coder',
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            overrideEffort: 'default',
            writeScope: ['packages/core/**'],
            dependsOn: ['n1'],
          },
        ],
      };

      const proposed = await env.runtime.orchestratorProposeBlueprint(env.orchCtx, {
        runId,
        idempotencyKey: 'g3_prop_0001',
        expectedDecisionVersion: 1,
        blueprint: bpBaseline,
      });
      expect(proposed.blueprintStatus).toBe('review');

      await env.runtime.confirmBlueprint(runId, { expectedDecisionVersion: proposed.decisionVersion });
      await env.runtime.waitForIdle(runId);

      // n1 should have passed, n2 failed transiently
      const afterFail = env.runtime.getTaskDetail(runId);
      expect(afterFail.status).toBe('failed');
      expect(afterFail.nodes.find((n) => n.id === `${runId}_n1`)?.status).toBe('passed');
      expect(afterFail.nodes.find((n) => n.id === `${runId}_n2`)?.status).toBe('failed');

      // Now submit a MONOTONIC revision: n1 untouched, n2 writeScope narrowed, n3 read-only reviewer added
      const bpMonotonic = {
        summary: 'Narrowed monotonic revision',
        nodes: [
          bpBaseline.nodes[0]!,
          {
            id: 'n2',
            name: '缩小范围实现',
            roleId: 'coder',
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            overrideEffort: 'default',
            writeScope: ['packages/core/src/**'],
            dependsOn: ['n1'],
          },
          {
            id: 'n3',
            name: '最终审查',
            roleId: 'reviewer',
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            overrideEffort: 'default',
            dependsOn: ['n2'],
          },
        ],
      };

      const revised = await env.runtime.orchestratorReviseBlueprint(env.orchCtx, {
        runId,
        idempotencyKey: 'g3_rev_mono_01',
        expectedDecisionVersion: afterFail.decisionVersion,
        blueprint: bpMonotonic,
        note: '收窄写域并补充只读审查节点',
      });

      expect(revised.appliedMode).toBe('auto_applied');
      expect(revised.monotonic).toBe(true);
      expect(revised.envelopeViolations).toEqual([]);
      expect(revised.blueprintStatus).toBe('locked');

      await env.runtime.waitForIdle(runId);
      const finalDetail = env.runtime.getTaskDetail(runId);
      expect(finalDetail.status).toBe('passed');
      expect(finalDetail.blueprintOriginSource).toBe('orchestrator_auto_revise');
      expect(finalDetail.nodes.map((n) => n.status)).toEqual(['passed', 'passed', 'passed']);
      // n1 must NOT have been re-executed!
      expect(executedNodes.filter((id) => id === `${runId}_n1`)).toHaveLength(1);
      expect(verifyRunAuditChainSync(env.db, runId).valid).toBe(true);
    } finally {
      await env.close();
    }
  });

  it('pauses in blueprint_review with violations when reviseBlueprint expands risk envelope, and preserves passed nodes on human confirm', async () => {
    const executedNodes: string[] = [];
    let failNode2 = true;

    const mockBase = createMockAgentAdapter();
    const resolver: ProviderAdapterResolver = {
      defaultDriver: 'mock',
      has: (d) => d === 'mock' || d === 'claude-code',
      resolve: (driver) => ({
        driver,
        adapter: {
          providerName: driver as 'mock',
          async runAgent(input) {
            if (driver === 'mock' && input.node.id === 'run_m4g3_expand_n2' && failNode2) {
              failNode2 = false;
              return {
                provider: 'mock',
                exitCode: 1,
                durationMs: 5,
                outputFiles: [],
                diagnosticCode: 'not-authenticated',
                stderrSummary: 'invalid api key',
              };
            }
            executedNodes.push(input.node.id);
            return mockBase.runAgent(input);
          },
        },
      }),
    };

    const env = createRuntimeEnv({ resolver });
    try {
      const now = new Date().toISOString();
      const runId = 'run_m4g3_expand';
      env.db
        .prepare('insert or ignore into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)')
        .run(env.projectId, 'M4G3Repo', env.repoPath, now);
      env.db
        .prepare(`insert into demands (id, title, body, source, created_at) values (?, 'Expand', 'Test risk expansion', 'workbench', ?)`)
        .run(`dem_${runId}`, now);
      env.db
        .prepare(
          `insert into workflow_instances (
             id, project_id, demand_id, status, kind, mode,
             blueprint_status, decision_version, planning_generation, created_at, updated_at
           ) values (?, ?, ?, 'running', 'workflow', 'dynamic', 'planning', 1, 1, ?, ?)`,
        )
        .run(runId, env.projectId, `dem_${runId}`, now, now);
      env.db
        .prepare(
          `insert into phases (id, run_id, name, status, phase_order, created_at, updated_at)
           values (?, ?, 'main', 'pending', 0, ?, ?)`,
        )
        .run(`phase_${runId}_main`, runId, now, now);

      const bpBaseline = {
        summary: 'Baseline constrained plan',
        nodes: [
          {
            id: 'n1',
            name: '架构梳理',
            roleId: 'architect',
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            overrideEffort: 'default',
          },
          {
            id: 'n2',
            name: '受限实现 FAIL_FOR_EXPAND',
            roleId: 'coder',
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            overrideEffort: 'default',
            writeScope: ['packages/core/**'],
            dependsOn: ['n1'],
          },
        ],
      };

      const prop = await env.runtime.orchestratorProposeBlueprint(env.orchCtx, {
        runId,
        idempotencyKey: 'g3_exp_prop_01',
        expectedDecisionVersion: 1,
        blueprint: bpBaseline,
      });
      await env.runtime.confirmBlueprint(runId, { expectedDecisionVersion: prop.decisionVersion });
      await env.runtime.waitForIdle(runId);

      const afterFail = env.runtime.getTaskDetail(runId);
      expect(afterFail.nodes.find((n) => n.id === `${runId}_n1`)?.status).toBe('passed');

      // Expand writeScope to packages/web/** AND add claude-code driver -> MUST require human review!
      const bpExpanded = {
        summary: 'Expanded blueprint requiring human review',
        nodes: [
          bpBaseline.nodes[0]!,
          {
            id: 'n2',
            name: '跨包修改',
            roleId: 'coder',
            overrideDriver: 'claude-code',
            overrideModel: 'claude-sonnet-4-6',
            overrideEffort: 'default',
            writeScope: ['packages/web/**'],
            dependsOn: ['n1'],
          },
        ],
      };

      const revised = await env.runtime.orchestratorReviseBlueprint(env.orchCtx, {
        runId,
        idempotencyKey: 'g3_exp_rev_01',
        expectedDecisionVersion: afterFail.decisionVersion,
        blueprint: bpExpanded,
      });

      expect(revised.appliedMode).toBe('review_required');
      expect(revised.monotonic).toBe(false);
      expect(revised.blueprintStatus).toBe('review');
      expect(revised.pauseReason).toBe('blueprint_review');
      expect(revised.envelopeViolations.map((v) => v.code)).toEqual(
        expect.arrayContaining(['WRITE_SCOPE_EXPANDED', 'EXECUTOR_ADDED']),
      );

      // Web task detail exposes violations cleanly
      const reviewDetail = env.runtime.getTaskDetail(runId);
      expect(reviewDetail.blueprintEnvelopeViolations?.length).toBeGreaterThanOrEqual(2);

      // Human confirms expanded blueprint -> n1 MUST stay passed without re-running!
      await env.runtime.confirmBlueprint(runId, {
        expectedDecisionVersion: reviewDetail.decisionVersion,
      });
      await env.runtime.waitForIdle(runId);

      const doneDetail = env.runtime.getTaskDetail(runId);
      expect(doneDetail.status).toBe('passed');
      expect(executedNodes.filter((id) => id === `${runId}_n1`)).toHaveLength(1);
      expect(executedNodes.filter((id) => id === `${runId}_n2`)).toHaveLength(1);
      expect(verifyRunAuditChainSync(env.db, runId).valid).toBe(true);
    } finally {
      await env.close();
    }
  });

  it('OrchestratorWakeupCoordinator routes transient failures to reassign/retry, budget-exhausted & deterministic failures to askHuman, and stops immediately when unauthorized', async () => {
    const ownerOrch: HubPrincipal = {
      id: 'prn_orch_auto',
      kind: 'orchestrator',
      label: 'AutoOrch',
      scopes: [],
      projectIds: ['prj_1'],
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      revokedAt: null,
    };

    const calls: string[] = [];
    let authState: { enabled: boolean; principal: HubPrincipal | null } = {
      enabled: true,
      principal: ownerOrch,
    };
    let currentProj: OrchestratorStatusProjection;
    let reassignError: Error | null = null;

    const coord = new OrchestratorWakeupCoordinator({
      resolveAuthorizedPrincipal: () => authState,
      queryRunProjection: async () => currentProj,
      getLastFailedWorkerId: () => 'wrk_1',
      async reassignNode(req) {
        if (reassignError) throw reassignError;
        calls.push(`reassign:${req.nodeId}->${req.overridePlacement.workerId}:${req.idempotencyKey}`);
      },
      async retryNode(req) {
        calls.push(`retry:${req.nodeId}:${req.idempotencyKey}`);
      },
      async askHuman(req) {
        calls.push(`ask:${req.nodeId}:${req.idempotencyKey}`);
        return { question: { id: 'q_mock_1' } };
      },
    });

    const baseProjection = (overrides: {
      nodeStatus: string;
      pauseReason?: string | null;
      diagnosticCode: string | null;
      frozenPlacement?: Record<string, unknown> | null;
    }): OrchestratorStatusProjection => ({
      run: {
        runId: 'run_w',
        projectId: 'prj_1',
        mode: 'dynamic',
        executor: 'workbench',
        status: overrides.nodeStatus === 'failed' ? 'failed' : 'paused',
        pauseReason: overrides.pauseReason ?? null,
        decisionVersion: 4,
        planningGeneration: 1,
        blueprintStatus: 'locked',
        blueprintOriginPrincipalId: null,
        blueprintOriginSource: null,
        sourceCommit: null,
        updatedAt: new Date().toISOString(),
      },
      nodes: [
        {
          nodeId: 'run_w_n1',
          name: 'Remote Build',
          role: 'coder',
          status: overrides.nodeStatus,
          pauseReason: overrides.pauseReason ?? null,
          attemptGeneration: 2,
          frozenPlacement: overrides.frozenPlacement ?? { mode: 'prefer' },
          ephemeralPlacementOverride: null,
          diagnosticCode: overrides.diagnosticCode,
          diagnosticSource: 'remote_hub',
          failureCategory: null,
        },
      ],
      blueprint: { current: null, history: [], historyTotalCount: 0, historyTruncated: false },
      questions: { items: [], totalCount: 0, truncated: false },
      budget: null,
      remoteStopObservation: 'confirmed_stopped',
      onlineWorkers: [
        {
          workerId: 'wrk_1',
          name: 'Worker 1',
          os: 'linux',
          arch: 'x64',
          trustZone: 'lan',
          status: 'online',
          maxConcurrency: 2,
          activeJobs: 0,
          executors: ['codex'],
          executorAuth: { codex: 'authenticated' },
          labels: [],
        },
        {
          workerId: 'wrk_2',
          name: 'Worker 2',
          os: 'linux',
          arch: 'x64',
          trustZone: 'lan',
          status: 'online',
          maxConcurrency: 2,
          activeJobs: 0,
          executors: ['codex'],
          executorAuth: { codex: 'authenticated' },
          labels: [],
        },
      ],
      untrustedRemoteOutputs: { items: [], totalCount: 0, collectionTruncated: false },
    });

    // 1. Transient lease_expired on paused/worker_attention -> auto reassign to wrk_2!
    currentProj = baseProjection({
      nodeStatus: 'paused',
      pauseReason: 'worker_attention',
      diagnosticCode: 'lease_expired',
    });
    const out1 = await coord.evaluateNow({ projectId: 'prj_1', runId: 'run_w', reason: 'lease' });
    expect(out1.action).toBe('auto_reassigned');
    expect(out1.targetWorkerId).toBe('wrk_2');
    expect(calls.at(-1)).toContain('reassign:run_w_n1->wrk_2');

    // 2. Transient failure on pinned node -> retryNode (cannot override frozen pin!)
    currentProj = baseProjection({
      nodeStatus: 'failed',
      diagnosticCode: 'rate-limited',
      frozenPlacement: { mode: 'pin', workerId: 'wrk_1' },
    });
    const out2 = await coord.evaluateNow({ projectId: 'prj_1', runId: 'run_w', reason: '429' });
    expect(out2.action).toBe('auto_retried');
    expect(calls.at(-1)).toContain('retry:run_w_n1');

    // 3. Transient failure rejected by budget limit -> escalates via askHuman!
    reassignError = new TekonDomainError('RUN_BUDGET_EXCEEDED', 'Budget limit reached', 409);
    currentProj = baseProjection({
      nodeStatus: 'failed',
      diagnosticCode: 'network-unreachable',
      frozenPlacement: { mode: 'prefer' },
    });
    const out3 = await coord.evaluateNow({ projectId: 'prj_1', runId: 'run_w', reason: 'net' });
    expect(out3.action).toBe('escalated_to_human');
    expect(calls.at(-1)).toContain('ask:run_w_n1');
    reassignError = null;

    // 4. Deterministic failure (not-authenticated) -> NEVER retries/reassigns, escalates via askHuman!
    const beforeDetCount = calls.length;
    currentProj = baseProjection({
      nodeStatus: 'failed',
      diagnosticCode: 'not-authenticated',
      frozenPlacement: { mode: 'prefer' },
    });
    const out4 = await coord.evaluateNow({ projectId: 'prj_1', runId: 'run_w', reason: 'auth' });
    expect(out4.action).toBe('escalated_to_human');
    expect(calls.slice(beforeDetCount)).toEqual([expect.stringContaining('ask:run_w_n1')]);

    // 5. Revoked/unbound principal -> immediately stops acting!
    authState = { enabled: true, principal: null };
    const out5 = await coord.evaluateNow({ projectId: 'prj_1', runId: 'run_w', reason: 'revoked' });
    expect(out5.action).toBe('skipped_unauthorized');
  });

  it('allows orchestrator.askHuman on a failed run with a failed node to transition cleanly into paused/awaiting_human_answer', async () => {
    const env = createRuntimeEnv();
    try {
      const now = new Date().toISOString();
      const runId = 'run_m4g3_ask_failed';
      env.db
        .prepare('insert or ignore into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)')
        .run(env.projectId, 'M4G3Repo', env.repoPath, now);
      env.db
        .prepare(`insert into demands (id, title, body, source, created_at) values (?, 'AskFailed', 'Body', 'workbench', ?)`)
        .run(`dem_${runId}`, now);
      env.db
        .prepare(
          `insert into workflow_instances (
             id, project_id, demand_id, status, kind, mode,
             blueprint_status, decision_version, planning_generation, created_at, updated_at
           ) values (?, ?, ?, 'failed', 'workflow', 'dynamic', 'locked', 2, 1, ?, ?)`,
        )
        .run(runId, env.projectId, `dem_${runId}`, now, now);
      env.db
        .prepare(
          `insert into phases (id, run_id, name, status, phase_order, created_at, updated_at)
           values (?, ?, 'main', 'failed', 0, ?, ?)`,
        )
        .run(`phase_${runId}_main`, runId, now, now);
      env.db
        .prepare(
          `insert into nodes (
             id, run_id, phase_id, role, status, workspace, inputs, outputs, gates, dependencies,
             node_order, name, attempt_generation, last_diagnostic_code, created_at, updated_at
           ) values (?, ?, ?, 'coder', 'failed', 'worktree', '[]', '[]', '[]', '[]', 0, 'Code', 1, 'not-authenticated', ?, ?)`,
        )
        .run(`${runId}_n1`, runId, `phase_${runId}_main`, now, now);

      const askRes = await env.runtime.orchestratorAskHuman(env.orchCtx, {
        runId,
        nodeId: `${runId}_n1`,
        idempotencyKey: 'g3_ask_failed_01',
        expectedDecisionVersion: 2,
        questionText: '节点鉴权失败，请修复凭据后选择操作',
        options: ['已登录，重试', '取消'],
      });
      expect(askRes.status).toBe('paused');
      expect(askRes.pauseReason).toBe('awaiting_human_answer');
      expect(listRunQuestionsSync(env.db, runId).items).toHaveLength(1);
    } finally {
      await env.close();
    }
  });
});
