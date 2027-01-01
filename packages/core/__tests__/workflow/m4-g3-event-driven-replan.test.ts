import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  addHubProject,
  createMockAgentAdapter,
  createCommandGateway,
  reserveRunBudgetSlot,
  type CommandGateway,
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

function createRuntimeEnv(
  options: {
    resolver?: ProviderAdapterResolver;
    commandGateway?: CommandGateway;
  } = {},
) {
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
  const hubDb = openHubDatabase({ userHome });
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
      repoPath,
      defaultDriver: 'mock',
    });

  const runtime = createWorkbenchRuntime({
    db,
    writeQueue,
    repoPath,
    commandGateway: options.commandGateway,
    builtInRolesDir: BUILTIN_ROLES_DIR,
    builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
    eventBus: bus,
    failoverBackoffBaseMs: 1,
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

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function seedRun(env: ReturnType<typeof createRuntimeEnv>, runId: string) {
  const now = new Date().toISOString();
  env.db
    .prepare('insert or ignore into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)')
    .run(env.projectId, 'M4G3Repo', env.repoPath, now);
  env.db
    .prepare(
      `insert into demands (id, title, body, source, created_at) values (?, 'Mono', 'Test monotonic replan', 'workbench', ?)`,
    )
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
    .run(`custom_${runId}`, runId, now, now);
}

const readNode = {
  id: 'n1',
  name: '设计',
  roleId: 'architect',
  overrideDriver: 'mock',
  overrideModel: 'mock-default',
  overrideEffort: 'default',
};

async function startPlan(
  env: ReturnType<typeof createRuntimeEnv>,
  runId: string,
  node: unknown = readNode,
) {
  seedRun(env, runId);
  const proposed = await env.runtime.orchestratorProposeBlueprint(env.orchCtx, {
    runId,
    idempotencyKey: 'test_propose_01',
    expectedDecisionVersion: 1,
    blueprint: { nodes: Array.isArray(node) ? node : [node] },
  });
  await env.runtime.confirmBlueprint(runId, { expectedDecisionVersion: proposed.decisionVersion });
  return (nodes: unknown[], key = 'test_revise_01') =>
    env.runtime.orchestratorReviseBlueprint(env.orchCtx, {
      runId,
      idempotencyKey: key,
      expectedDecisionVersion: env.runtime.getTaskDetail(runId).decisionVersion,
      blueprint: { nodes },
    });
}

describe('M4-G3: Monotonic risk envelope runtime replanning & event-driven wakeup', () => {
  it('auto-applies a monotonic runtime reviseBlueprint on a locked run while preserving passed nodes', async () => {
    const executedNodes: string[] = [];
    let shouldFailNode2 = true;

    const mockBase = createMockAgentAdapter();
    const resolver: ProviderAdapterResolver = {
      defaultDriver: 'mock',
      has: (d) => d === 'mock',
      resolve: (driver) => ({
        driver,
        adapter: {
          providerName: 'mock',
          async runAgent(input) {
            if (input.runContext.nodeId === 'run_m4g3_mono_n2' && shouldFailNode2) {
              return {
                provider: 'mock',
                exitCode: 1,
                durationMs: 5,
                outputFiles: [],
                diagnostic: {
                  code: 'rate-limited',
                  message: 'HTTP 429 too many requests',
                  authoritativeCode: 'rate-limited',
                },
              };
            }
            executedNodes.push(input.runContext.nodeId);
            return mockBase.runAgent(input);
          },
        },
      }),
    };

    const env = createRuntimeEnv({ resolver });
    try {
      const runId = 'run_m4g3_mono';
      seedRun(env, runId);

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

      shouldFailNode2 = false;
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
      expect(finalDetail.nodes.map((n) => n.attemptGeneration)).toEqual([1, 2, 1]);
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
            if (driver === 'mock' && input.runContext.nodeId === 'run_m4g3_expand_n2' && failNode2) {
              failNode2 = false;
              return {
                provider: 'mock',
                exitCode: 1,
                durationMs: 5,
                outputFiles: [],
                diagnostic: {
                  code: 'not-authenticated',
                  message: 'invalid api key',
                  authoritativeCode: 'not-authenticated',
                },
              };
            }
            executedNodes.push(input.runContext.nodeId);
            return mockBase.runAgent(input);
          },
        },
      }),
    };

    const env = createRuntimeEnv({ resolver });
    try {
      const runId = 'run_m4g3_expand';
      seedRun(env, runId);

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

  it.each(['replace', 'recreate', 'placement-review'])(
    'discards an old pending snapshot before claim or failure writeback (%s)',
    async (scenario) => {
      const gate = barrier();
      const entered = barrier();
      const gateway = createCommandGateway();
      const env = createRuntimeEnv({
        commandGateway: {
          async run(input) {
            entered.resolve();
            await gate.promise;
            return gateway.run(input);
          },
        },
      });
      const runId = 'run_g3_pending';
      try {
        const blocked = { ...readNode, placement: { mode: 'local' }, requires: ['missing'] };
        const revise = await startPlan(env, runId, scenario === 'placement-review' ? blocked : readNode);
        await entered.promise;
        if (scenario === 'placement-review') {
          const review = await revise([readNode]);
          expect(review.pauseReason).toBe('blueprint_review');
          gate.resolve();
          await env.runtime.waitForIdle(runId);
          expect(env.runtime.getTaskDetail(runId)).toMatchObject({
            pauseReason: 'blueprint_review',
            blueprintStatus: 'review',
            blueprintEnvelopeViolations: review.envelopeViolations,
            nodes: [{ status: 'pending', attemptGeneration: 1 }],
          });
          expect(
            env.db
              .prepare("select 1 from audit_events where run_id = ? and type = 'placement.blocked'")
              .get(runId),
          ).toBeUndefined();
          await env.runtime.confirmBlueprint(runId, { expectedDecisionVersion: review.decisionVersion });
          await env.runtime.waitForIdle(runId);
          expect(env.runtime.getTaskDetail(runId).status).toBe('passed');
          return;
        }
        const recreate = scenario === 'recreate';
        const first = { ...readNode, id: 'before' };
        if (recreate) expect((await revise([first], 'remove_n1')).appliedMode).toBe('auto_applied');
        expect((await revise([first, { ...readNode, dependsOn: ['before'] }])).appliedMode).toBe(
          'auto_applied',
        );
        gate.resolve();
        await env.runtime.waitForIdle(runId);
        expect(env.runtime.getTaskDetail(runId).status).toBe('passed');
        expect(
          env.db
            .prepare('select node_id, attempt_generation from role_runs where run_id = ? order by rowid')
            .all(runId),
        ).toEqual([
          { node_id: runId + '_before', attempt_generation: recreate ? 2 : 1 },
          { node_id: runId + '_n1', attempt_generation: recreate ? 1 : 2 },
        ]);
      } finally {
        gate.resolve();
        await env.close();
      }
    },
  );

  it.each(['rename', 'local'])(
    'pauses before a revised node can bypass an execution restriction (%s)',
    async (scenario) => {
      const env = createRuntimeEnv();
      const runId = 'run_g3_constraint';
      try {
        const gate = { ...readNode, confirmAfter: true };
        const next = {
          ...readNode,
          id: 'write',
          roleId: 'coder',
          dependsOn: ['n1'],
          placement: { mode: 'local' },
          requires: ['missing'],
        };
        const revise = await startPlan(env, runId, [gate, next]);
        await env.runtime.waitForIdle(runId);
        expect(env.runtime.getTaskDetail(runId).pauseReason).toBe('confirm_checkpoint');
        const candidate =
          scenario === 'rename'
            ? { ...next, id: 'replacement', dependsOn: [] }
            : { ...next, placement: undefined };
        const result = await revise([gate, candidate]);
        expect(result.pauseReason).toBe('blueprint_review');
        const detail = env.runtime.getTaskDetail(runId);
        expect(detail.blueprintEnvelopeViolations).toContainEqual(
          expect.objectContaining({
            code: scenario === 'rename' ? 'GATE_DOWNGRADED' : 'EXECUTION_CONSTRAINT_DOWNGRADED',
          }),
        );
        expect(detail.nodes.map((n) => n.status)).toEqual(['paused', 'pending']);
        expect(
          env.db.prepare('select count(*) as n from role_runs where run_id = ?').get(runId),
        ).toEqual({ n: 1 });
      } finally {
        await env.close();
      }
    },
  );

  it('rejects changes to protected context and artifact metadata on revision and confirmation', async () => {
    const env = createRuntimeEnv();
    const runId = 'run_g3_metadata';
    try {
      const first = { ...readNode, contextMode: 'isolated' };
      const gate = { ...readNode, id: 'gate', docKey: 'original', confirmAfter: true };
      const revise = await startPlan(env, runId, [first, gate]);
      await env.runtime.waitForIdle(runId);
      const result = await revise([
        { ...first, contextMode: 'reuse' },
        { ...gate, docKey: 'newdoc', expectedDoc: 'changed' },
      ]);
      expect(
        result.envelopeViolations
          .filter((v) => v.code === 'COMPLETED_NODE_MUTATED')
          .map((v) => v.nodeId),
      ).toEqual(['n1', 'gate']);
      await expect(
        env.runtime.confirmBlueprint(runId, { expectedDecisionVersion: result.decisionVersion }),
      ).rejects.toThrow(/COMPLETED_NODE_MUTATED/);
      expect(
        env.db
          .prepare(
            "select count(*) as n from blueprint_versions where run_id = ? and source = 'confirmed'",
          )
          .get(runId),
      ).toEqual({ n: 1 });
      expect(
        env.db
          .prepare(
            'select context_mode, doc_key, expected_doc from nodes where run_id = ? order by node_order',
          )
          .all(runId),
      ).toMatchObject([{ context_mode: 'isolated' }, { doc_key: 'original', expected_doc: null }]);
    } finally {
      await env.close();
    }
  });

  it('preserves a live node, checks reserved budget and protects the new node across chained revisions', async () => {
    const entered = barrier();
    const gate = barrier();
    const mock = createMockAgentAdapter();
    const env = createRuntimeEnv({
      resolver: {
        defaultDriver: 'mock',
        has: (d) => d === 'mock',
        resolve: (driver) => ({
          driver,
          adapter: {
            async runAgent(input) {
              entered.resolve();
              await gate.promise;
              return mock.runAgent(input);
            },
          },
        }),
      },
    });
    const runId = 'run_g3_live';
    try {
      const revise = await startPlan(env, runId);
      await entered.promise;
      const second = { ...readNode, id: 'second', confirmAfter: true };
      env.db
        .prepare('update workflow_instances set budget_json = ? where id = ?')
        .run('{"maxAttempts":2}', runId);
      expect((await revise([readNode, second])).appliedMode).toBe('auto_applied');
      gate.resolve();
      await env.runtime.waitForIdle(runId);
      const detail = env.runtime.getTaskDetail(runId);
      expect(detail.pauseReason).toBe('confirm_checkpoint');
      expect(detail.nodes.map((n) => n.attemptGeneration)).toEqual([1, 1]);
      const bad = await revise([readNode, { ...second, confirmAfter: false }], 'test_chain_02');
      expect(bad.envelopeViolations).toContainEqual(
        expect.objectContaining({ code: 'COMPLETED_NODE_MUTATED', nodeId: 'second' }),
      );
      await expect(
        env.runtime.confirmBlueprint(runId, { expectedDecisionVersion: bad.decisionVersion }),
      ).rejects.toThrow(/COMPLETED_NODE_MUTATED/);
      const again = await revise([readNode], 'test_chain_03');
      expect(again.envelopeViolations.map((v) => v.code)).toContain('COMPLETED_NODE_MUTATED');
      expect(env.runtime.getTaskDetail(runId).blueprintEnvelopeViolations).toEqual(
        again.envelopeViolations,
      );
    } finally {
      gate.resolve();
      await env.close();
    }
  });

  it.each([
    'retry',
    'auth',
    'reserved',
    'tokens',
    'cost',
    'remote-budget',
    'renamed-remote',
    'unverified',
    'role-change',
    'fallback-change',
    'merge',
    'stopped',
  ])('checks first-node recovery before rematerializing (%s)', async (scenario) => {
    let fail = true;
    const mock = createMockAgentAdapter();
    const env = createRuntimeEnv({
      resolver: {
        defaultDriver: 'mock',
        has: (d) => d === 'mock' || d === 'claude-code',
        resolve: (driver) => ({
          driver,
          adapter: {
            async runAgent(input) {
              if (!fail) return mock.runAgent(input);
              const code = scenario === 'auth' ? 'not-authenticated' : 'rate-limited';
              return {
                provider: 'mock',
                exitCode: 1,
                durationMs: 1,
                outputFiles: [],
                diagnostic: { code, authoritativeCode: code, message: code },
              };
            },
          },
        }),
      },
    });
    const runId = 'run_g3_first';
    try {
      const roleDir = join(env.userHome, '.tekon', 'roles', 'architect');
      const useDriver = (driver: string, fallbacks: { driver: string; model: string }[] = []) => {
        mkdirSync(roleDir, { recursive: true });
        writeFileSync(
          join(roleDir, 'agent.yaml'),
          JSON.stringify({ role: 'architect', driver, fallbacks }),
        );
        writeFileSync(join(roleDir, 'system.md'), '设计');
      };
      const implicit = { id: 'n1', name: '设计', roleId: 'architect' };
      const customRole = scenario === 'role-change' || scenario === 'fallback-change';
      if (customRole) useDriver('mock');
      const preferred = { ...readNode, placement: { mode: 'prefer' } };
      const initial = scenario === 'renamed-remote' ? preferred : readNode;
      const revise = await startPlan(env, runId, customRole ? implicit : initial);
      await env.runtime.waitForIdle(runId);
      expect(env.runtime.getTaskDetail(runId).status).toBe('failed');
      fail = false;
      const { db } = env;
      if (scenario === 'merge' || scenario === 'stopped') {
        db.prepare(
          'update workflow_instances set merge_conflict_json = ?, budget_stop_active = ? where id = ?',
        ).run(scenario === 'merge' ? '{}' : null, scenario === 'stopped' ? 1 : 0, runId);
        await expect(revise([readNode])).rejects.toThrow(
          scenario === 'merge' ? /RUN_BLOCKED_BY_HUMAN_GATE/ : /RUN_BUDGET_EXCEEDED/,
        );
        return;
      }
      if (scenario === 'retry') {
        db.prepare(
          'update workflow_instances set paused_at = created_at, queue_freeze_since_at = created_at, freeze_epoch = 2 where id = ?',
        ).run(runId);
        expect((await revise([readNode])).appliedMode).toBe('auto_applied');
        await env.runtime.waitForIdle(runId);
        expect(env.runtime.getTaskDetail(runId).nodes[0]).toMatchObject({
          attemptGeneration: 2,
          status: 'passed',
        });
        expect(
          db
            .prepare('select paused_at, queue_freeze_since_at from workflow_instances where id = ?')
            .get(runId),
        ).toEqual({ paused_at: null, queue_freeze_since_at: null });
        return;
      }
      if (customRole) {
        if (scenario === 'role-change') useDriver('claude-code');
        else useDriver('mock', [{ driver: 'claude-code', model: 'claude-sonnet-4-6' }]);
        const result = await revise([implicit]);
        expect(result.appliedMode).toBe('review_required');
        expect(result.envelopeViolations.map((v) => v.code)).toContain('EXECUTOR_ADDED');
        return;
      }
      if (scenario === 'unverified') {
        db.prepare(
          "update execution_attempts set placement_kind = 'worker', worker_job_id = 'unverified' where run_id = ?",
        ).run(runId);
        const result = await revise([readNode]);
        expect(result.appliedMode).toBe('review_required');
        await expect(
          env.runtime.confirmBlueprint(runId, { expectedDecisionVersion: result.decisionVersion }),
        ).rejects.toThrow(/NODE_REMOTE_JOB_UNVERIFIED/);
        expect(env.runtime.getTaskDetail(runId).nodes[0]?.attemptGeneration).toBe(1);
        return;
      }
      if (scenario === 'remote-budget' || scenario === 'renamed-remote') {
        expect(
          reserveRunBudgetSlot(db, { runId, kind: 'orchestrator_reassign', reassignmentUnits: 1 })
            .allowed,
        ).toBe(true);
      }
      if (scenario === 'renamed-remote') {
        // No Worker bridge: prefer fell back to the local adapter and failed with an authoritative 429.
        const usage = env.runtime.getTaskDetail(runId).budget!.usage;
        for (const limit of [1, 2]) {
          db.prepare('update workflow_instances set budget_json = ? where id = ?').run(
            JSON.stringify({ maxReassignments: limit }),
            runId,
          );
          const result = await revise([{ ...preferred, id: 'replacement' }], 'rename_remote_' + limit);
          expect(result.pauseReason).toBe('blueprint_review');
          expect(result.envelopeViolations).toContainEqual(
            expect.objectContaining({ code: 'REASSIGNMENT_REVIEW_REQUIRED', nodeId: 'replacement' }),
          );
          const detail = env.runtime.getTaskDetail(runId);
          expect(detail.nodes).toMatchObject([
            { id: runId + '_n1', status: 'failed', attemptGeneration: 1 },
          ]);
          expect(detail.budget!.usage).toEqual(usage);
        }
        return;
      }
      if (scenario === 'remote-budget') {
        db.prepare("update execution_attempts set placement_kind = 'worker' where run_id = ?").run(
          runId,
        );
        db.prepare('update workflow_instances set budget_json = ? where id = ?').run(
          '{"maxReassignments":1}',
          runId,
        );
      } else if (scenario !== 'auth') {
        const usage = env.runtime.getTaskDetail(runId).budget!.usage;
        const limits =
          scenario === 'reserved'
            ? { maxAttempts: usage.attempts + 1 }
            : scenario === 'tokens'
              ? { maxTokens: 10 }
              : { maxCostUsd: 1 };
        db.prepare('update workflow_instances set budget_json = ? where id = ?').run(
          JSON.stringify(limits),
          runId,
        );
        expect(
          reserveRunBudgetSlot(db, {
            runId,
            kind: 'local_invocation',
            attemptUnits: 1,
            maxCallTokens: 10,
            maxCallCostUsd: 1,
            driver: 'mock',
            model: 'mock-default',
          }).allowed,
        ).toBe(true);
      }
      const result = await revise([readNode]);
      expect(result.appliedMode).toBe('review_required');
      expect(result.envelopeViolations.map((v) => v.code)).toContain(
        scenario === 'auth' ? 'DIAGNOSTIC_NOT_RETRYABLE' : 'BUDGET_EXCEEDED',
      );
      expect(env.runtime.getTaskDetail(runId).nodes[0]).toMatchObject({
        attemptGeneration: 1,
        status: 'failed',
      });
    } finally {
      await env.close();
    }
  });

  it('serializes explicit evaluations and coalesces notifications until shutdown drains the run', async () => {
    const entered = barrier();
    const release = barrier();
    let active = 0;
    let peak = 0;
    let count = 0;
    const coord = new OrchestratorWakeupCoordinator({
      resolveAuthorizedPrincipal: () => ({
        enabled: true,
        principal: { ...makeOwner(), kind: 'orchestrator' },
      }),
      async queryRunProjection() {
        count++;
        peak = Math.max(peak, ++active);
        entered.resolve();
        await release.promise;
        active--;
        return null;
      },
      async reassignNode() {
        throw new Error('unexpected reassign');
      },
      async retryNode() {
        throw new Error('unexpected retry');
      },
      async askHuman() {
        throw new Error('unexpected escalation');
      },
    });
    const trigger = { projectId: 'project', runId: 'run', reason: 'test' };
    const first = coord.evaluateNow(trigger);
    await entered.promise;
    const second = coord.evaluateNow(trigger);
    coord.notify(trigger);
    coord.notify(trigger);
    const drain = coord.waitForAllIdle();
    release.resolve();
    await Promise.all([first, second, drain]);
    expect({ peak, active, count }).toEqual({ peak: 1, active: 0, count: 3 });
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

    let alternate: string | null = 'wrk_3';
    const coord = new OrchestratorWakeupCoordinator({
      resolveAuthorizedPrincipal: () => authState,
      queryRunProjection: async () => currentProj,
      findAlternateWorkerId: () => alternate,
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
      onlineWorkers: [],
      untrustedRemoteOutputs: { items: [], totalCount: 0, collectionTruncated: false },
    });

    // 1. Transient lease_expired on paused/worker_attention -> auto reassign to wrk_3!
    currentProj = baseProjection({
      nodeStatus: 'paused',
      pauseReason: 'worker_attention',
      diagnosticCode: 'lease_expired',
    });
    const out1 = await coord.evaluateNow({ projectId: 'prj_1', runId: 'run_w', reason: 'lease' });
    expect(out1.action).toBe('auto_reassigned');
    expect(out1.targetWorkerId).toBe('wrk_3');
    expect(calls.at(-1)).toContain('reassign:run_w_n1->wrk_3');

    // 2. Transient failure on pinned node -> retryNode (cannot override frozen pin!)
    currentProj = baseProjection({
      nodeStatus: 'failed',
      diagnosticCode: 'rate-limited',
      frozenPlacement: { mode: 'pin', workerId: 'wrk_1' },
    });
    const out2 = await coord.evaluateNow({ projectId: 'prj_1', runId: 'run_w', reason: '429' });
    expect(out2.action).toBe('auto_retried');
    expect(calls.at(-1)).toContain('retry:run_w_n1');

    alternate = null;
    currentProj = baseProjection({ nodeStatus: 'failed', diagnosticCode: 'lease_expired' });
    const beforeSameWorker = calls.length;
    const noAlternate = await coord.evaluateNow({
      projectId: 'prj_1',
      runId: 'run_w',
      reason: 'no alternate',
    });
    expect(noAlternate.action).toBe('auto_retried');
    expect(calls.slice(beforeSameWorker).every((call) => call.startsWith('retry:'))).toBe(true);

    alternate = 'wrk_3';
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

    // A genuine in-flight remote job can settle later, while an unverified process exit needs
    // an actionable human question so a lost worker cannot leave the run stuck forever.
    reassignError = new TekonDomainError('NODE_REMOTE_JOB_ACTIVE', 'Remote job is still active', 409);
    currentProj = baseProjection({
      nodeStatus: 'failed',
      diagnosticCode: 'lease_expired',
      frozenPlacement: { mode: 'prefer' },
    });
    const waiting = await coord.evaluateNow({
      projectId: 'prj_1',
      runId: 'run_w',
      reason: 'active remote',
    });
    expect(waiting.action).toBe('skipped_waiting_settlement');
    for (const code of [
      'WORKER_PROCESS_EXIT_UNVERIFIED',
      'NODE_REMOTE_JOB_UNVERIFIED',
      'NODE_PROCESS_EXIT_UNVERIFIED',
    ]) {
      reassignError = new TekonDomainError(code, code, 409);
      const beforeUnverified = calls.length;
      const unverified = await coord.evaluateNow({
        projectId: 'prj_1',
        runId: 'run_w',
        reason: 'unverified process',
      });
      expect(unverified.action).toBe('escalated_to_human');
      expect(calls.slice(beforeUnverified).some((call) => call.startsWith('ask:'))).toBe(true);
    }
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
        .prepare(
          `insert into demands (id, title, body, source, created_at) values (?, 'AskFailed', 'Body', 'workbench', ?)`,
        )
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
