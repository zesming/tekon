import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createAcpAdapter } from '../../src/runtime/acp-adapter.js';
import { createCodexAdapter } from '../../src/runtime/codex-adapter.js';
import { createDshHeadlessAdapter } from '../../src/runtime/dsh-headless-adapter.js';

import {
  addHubProject,
  buildCanonicalExecAttemptKeys,
  cancelWorkerJobsForRun,
  classifyTaskExecutor,
  commitEngineWorkerJobAnchor,
  createContextManager,
  createProviderAdapterResolver,
  createSessionEventBus,
  createWorkbenchRuntime,
  createWorkerEnrollment,
  createWriteQueue,
  deleteCustomRole,
  enqueueEngineWorkerJob,
  enqueueOrchestratorOutboxInTx,
  executeOrchestratorQueryStatus,
  findEngineWorkerJobByDispatchKey,
  flushOrchestratorPostCommitOutbox,
  freezeQueuedWorkerJobsForRun,
  getProjectWorkspaceDbId,
  getWorkerJob,
  issueOrchestratorPrincipal,
  listRunQuestionsSync,
  listWorkerJobs,
  migrateDatabase,
  openHubDatabase,
  openTekonDatabase,
  ORCHESTRATOR_QUERY_LEDGER_MAX_JSON_BYTES,
  redeemWorkerEnrollment,
  routeToWorker,
  saveRoleConfig,
  unfreezeQueuedWorkerJobsForRun,
  verifyHubAuditChain,
  verifyRunAuditChainSync,
  withOrchestratorAuthLockSync,
  type AgentDiscoverySnapshot,
  type HubPrincipal,
  type OrchestratorCommandExecContext,
  type PlacementHubBridge,
  type ProviderAdapterResolver,
} from '../../src/index.js';
import { classifyProviderFailure } from '../../src/runtime/provider-diagnostics.js';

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
  };
}

const OWNER_ACTOR: HubPrincipal = {
  id: 'prn_owner_local',
  kind: 'owner-local',
  label: 'Owner',
  scopes: ['read', 'operate', 'approve', 'admin'],
  projectIds: ['*'],
  userId: null,
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  revokedAt: null,
  lastUsedAt: null,
};

function setupTestWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'tekon-m4g2-rt-'));
  const repoPath = join(root, 'repo');
  const userHome = join(root, 'home');
  execFileSync('git', ['init', '-b', 'main', repoPath], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoPath, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoPath, 'config', 'user.name', 'Test User']);
  writeFileSync(join(repoPath, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['-C', repoPath, 'add', '.']);
  execFileSync('git', ['-C', repoPath, 'commit', '-m', 'init'], { stdio: 'ignore' });

  const dbPath = join(repoPath, '.tekon', 'tekon.sqlite');
  const db = openTekonDatabase({ filename: dbPath });
  migrateDatabase(db);
  const writeQueue = createWriteQueue();

  const hubDb = openHubDatabase({ userHome });
  const project = addHubProject(hubDb, { repoPath, name: 'Demo' });
  const issuedOrch = issueOrchestratorPrincipal(hubDb, {
    label: 'orch-agent',
    projectIds: [project.id],
    ttlDays: 7,
    issuer: OWNER_ACTOR,
  });

  const discovery = makeDiscovery();
  const resolver = createProviderAdapterResolver({ repoPath, defaultDriver: 'mock' });
  const runtime = createWorkbenchRuntime({
    db,
    writeQueue,
    repoPath,
    builtInRolesDir: BUILTIN_ROLES_DIR,
    builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
    userHome,
    discovery,
    resolver,
  });

  const orchCtx: OrchestratorCommandExecContext = {
    principal: issuedOrch.principal,
    projectId: project.id,
    surface: 'cli',
    hubDb,
    userHome,
    systemActor: OWNER_ACTOR,
  };

  return {
    root,
    repoPath,
    userHome,
    db,
    hubDb,
    project,
    runtime,
    orchCtx,
    cleanup: async () => {
      await runtime.shutdown();
      db.close();
      hubDb.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function seedDynamicRun(
  db: ReturnType<typeof openTekonDatabase>,
  projectId: string,
  repoPath: string,
  opts: {
    runId?: string;
    status?: string;
    pauseReason?: string | null;
    blueprintStatus?: string | null;
    budget?: Record<string, unknown> | null;
  } = {},
): string {
  const now = new Date().toISOString();
  const runId = opts.runId ?? 'run_dyn_1';
  db.prepare(
    'insert or ignore into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)',
  ).run(projectId, 'Demo', repoPath, now);
  db.prepare(
    `insert into demands (id, title, body, source, created_at)
     values (?, 'Demo Demand', 'Build feature X', 'workbench', ?)`,
  ).run(`dem_${runId}`, now);
  db.prepare(
    `insert into workflow_instances (
       id, project_id, demand_id, status, kind, mode,
       pause_reason, blueprint_status, decision_version, planning_generation,
       budget_json, created_at, updated_at
     ) values (?, ?, ?, ?, 'workflow', 'dynamic', ?, ?, 1, 1, ?, ?, ?)`,
  ).run(
    runId,
    projectId,
    `dem_${runId}`,
    opts.status ?? 'running',
    opts.pauseReason ?? null,
    opts.blueprintStatus ?? 'planning',
    opts.budget ? JSON.stringify(opts.budget) : null,
    now,
    now,
  );
  db.prepare(
    `insert or ignore into phases (id, run_id, name, status, phase_order, created_at, updated_at)
     values (?, ?, 'main', 'pending', 1, ?, ?)`,
  ).run(`phase_${runId}_main`, runId, now, now);
  return runId;
}

describe('M4-G2 Wave 3: WorkbenchRuntime orchestrator commands, guards & question lifecycle', () => {
  it('enforces blueprint propose/revise idempotency, conflict audit persistence, and mandatory confirmBlueprint version', async () => {
    const env = setupTestWorkspace();
    try {
      const runId = seedDynamicRun(env.db, env.project.id, env.repoPath);
      const bp1 = {
        summary: 'Initial orchestrator plan',
        nodes: [
          { id: 'n1', name: 'Design', roleId: 'architect', docKey: 'design', expectedDoc: 'Design Doc' },
          { id: 'n2', name: 'Build', roleId: 'coder', docKey: 'impl', expectedDoc: 'Impl', dependsOn: ['n1'] },
        ],
      };

      // 1. Propose blueprint succeeds
      const prop = await env.runtime.orchestratorProposeBlueprint(env.orchCtx, {
        runId,
        idempotencyKey: 'prop_key_0001',
        expectedDecisionVersion: 1,
        blueprint: bp1,
        note: 'First proposal',
      });
      expect(prop.replayed).toBe(false);
      expect(prop.decisionVersion).toBe(2);
      expect(prop.status).toBe('paused');
      expect(prop.pauseReason).toBe('blueprint_review');
      expect(prop.planningGeneration).toBe(2);

      // 2. Exact replay succeeds without bumping decisionVersion and mirrors fresh replay audit
      const replay = await env.runtime.orchestratorProposeBlueprint(env.orchCtx, {
        runId,
        idempotencyKey: 'prop_key_0001',
        expectedDecisionVersion: 1,
        blueprint: bp1,
        note: 'First proposal',
      });
      expect(replay.replayed).toBe(true);
      expect(replay.commandId).toBe(prop.commandId);
      expect(replay.decisionVersion).toBe(2);

      // 3. Same idempotencyKey with different payload -> 409 IDEMPOTENCY_CONFLICT AND persists rejection audit
      await expect(
        env.runtime.orchestratorProposeBlueprint(env.orchCtx, {
          runId,
          idempotencyKey: 'prop_key_0001',
          expectedDecisionVersion: 1,
          blueprint: { ...bp1, summary: 'Tampered summary' },
          note: 'First proposal',
        }),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', httpStatus: 409 });

      // 4. Revise blueprint in blueprint_review succeeds
      const rev = await env.runtime.orchestratorReviseBlueprint(env.orchCtx, {
        runId,
        idempotencyKey: 'rev_key_0001',
        expectedDecisionVersion: 2,
        blueprint: { ...bp1, summary: 'Revised plan v2' },
        note: 'Refined',
      });
      expect(rev.decisionVersion).toBe(3);

      // 5. confirmBlueprint MUST require expectedDecisionVersion for orchestrator-originated blueprints!
      await expect(env.runtime.confirmBlueprint(runId)).rejects.toMatchObject({
        code: 'DECISION_VERSION_REQUIRED',
        httpStatus: 400,
      });
      await expect(
        env.runtime.confirmBlueprint(runId, { expectedDecisionVersion: 2 }),
      ).rejects.toThrow(/CHECKPOINT_STALE/);

      // 6. Confirm with exact version locks blueprint
      const confirmed = await env.runtime.confirmBlueprint(runId, { expectedDecisionVersion: 3 });
      expect(confirmed.blueprintStatus).toBe('locked');
      await env.runtime.waitForIdle(runId);

      // 7. Subsequent reviseBlueprint rejected because run already completed (terminal)
      const latestDv = env.runtime.getTaskDetail(runId).decisionVersion;
      await expect(
        env.runtime.orchestratorReviseBlueprint(env.orchCtx, {
          runId,
          idempotencyKey: 'rev_locked_0001',
          expectedDecisionVersion: latestDv,
          blueprint: bp1,
        }),
      ).rejects.toMatchObject({ code: 'TASK_TERMINAL', httpStatus: 409 });

      // Audit chains remain 100% valid with full principal attribution & rejection records
      const projAudit = verifyRunAuditChainSync(env.db, runId);
      expect(projAudit.valid).toBe(true);
      const rejRows = env.db
        .prepare(
          `select type, principal_id, principal_kind, payload from audit_events
           where run_id = ? and type = 'orchestrator.command.rejected'`,
        )
        .all(runId) as Array<{ type: string; principal_id: string; principal_kind: string; payload: string }>;
      expect(rejRows.length).toBeGreaterThanOrEqual(2);
      expect(rejRows.every((r) => r.principal_id === env.orchCtx.principal.id && r.principal_kind === 'orchestrator')).toBe(true);
      expect(verifyHubAuditChain(env.hubDb).valid).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  it('enforces failure classification gate, frozen pin/local immutability, and orchestrator_reassign budget billing', async () => {
    const env = setupTestWorkspace();
    try {
      const runId = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        status: 'failed',
        blueprintStatus: 'locked',
        budget: { maxReassignments: 1 },
      });
      const now = new Date().toISOString();

      const insertNode = (
        id: string,
        diagCode: string | null,
        placement: Record<string, unknown> | null,
        opts?: {
          order?: number;
          dependencies?: string[];
          attemptGeneration?: number;
          skipAttemptRow?: boolean;
          activeOwnerKind?: string | null;
          activeWorkerJobId?: string | null;
          activeWorkerAttempt?: number | null;
        },
      ) => {
        const gen = opts?.attemptGeneration ?? 1;
        env.db
          .prepare(
            `insert into nodes (
               id, run_id, name, role, status, workspace, gates, dependencies,
               node_order, attempt_generation, placement_json,
               active_owner_kind, active_worker_job_id, active_worker_attempt,
               last_diagnostic_code, last_diagnostic_source, created_at, updated_at
             ) values (?, ?, ?, 'coder', 'failed', 'none', '[]', ?, ?, ?, ?, ?, ?, ?, ?, 'local_provider', ?, ?)`,
          )
          .run(
            id,
            runId,
            id,
            JSON.stringify(opts?.dependencies ?? []),
            opts?.order ?? 1,
            gen,
            placement ? JSON.stringify(placement) : null,
            opts?.activeOwnerKind ?? null,
            opts?.activeWorkerJobId ?? null,
            opts?.activeWorkerAttempt ?? null,
            diagCode,
            now,
            now,
          );
        if (!opts?.skipAttemptRow) {
          env.db
            .prepare(
              `insert into execution_attempts (
                 id, run_id, node_id, kind, role_id, attempt_generation, status,
                 driver, placement_kind, diagnostic_code, started_at, completed_at
               ) values (?, ?, ?, 'node', 'coder', ?, 'failed', 'mock', 'local', ?, ?, ?)`,
            )
            .run(`att_${id}_g${gen}`, runId, id, gen, diagCode, now, now);
        }
      };

      // Use explicit DAG so independent sibling nodes are individually schedulable
      insertNode('n_auth', 'not-authenticated', { mode: 'prefer' }, { order: 1, dependencies: [] });
      insertNode('n_pin', 'rate-limited', { mode: 'pin', workerId: 'wrk_fixed' }, { order: 2, dependencies: [] });
      insertNode('n_local', 'rate-limited', { mode: 'local' }, { order: 3, dependencies: [] });
      insertNode('n_stale_cache', 'rate-limited', { mode: 'prefer' }, { order: 4, dependencies: [], attemptGeneration: 2, skipAttemptRow: true });
      env.db
        .prepare(
          `insert into execution_attempts (
             id, run_id, node_id, kind, role_id, attempt_generation, status,
             driver, placement_kind, diagnostic_code, started_at, completed_at
           ) values ('att_stale_g1', ?, 'n_stale_cache', 'node', 'coder', 1, 'failed', 'mock', 'local', 'rate-limited', ?, ?)`,
        )
        .run(runId, now, now);
      insertNode('n_unverified_remote', 'rate-limited', { mode: 'prefer' }, {
        order: 5,
        dependencies: [],
        activeOwnerKind: 'remote_engine',
        activeWorkerJobId: 'wjob_ghost_missing',
        activeWorkerAttempt: 1,
      });
      insertNode('n_flex', 'rate-limited', { mode: 'prefer', queueTtlMs: 90_000, noProgressTimeoutMs: 45_000 }, { order: 6, dependencies: [] });
      insertNode('n_downstream', 'rate-limited', { mode: 'prefer' }, { order: 7, dependencies: ['n_auth'] });
      insertNode('n_flex2', 'server-timeout', { mode: 'prefer' }, { order: 8, dependencies: [] });

      // 0. Strict soft-preference schema rejects local, pin, and timeout overrides!
      await expect(
        env.runtime.orchestratorReassignNode(env.orchCtx, {
          runId,
          nodeId: 'n_flex',
          idempotencyKey: 'reass_bad_mode_01',
          expectedDecisionVersion: 1,
          expectedAttemptGeneration: 1,
          placement: { mode: 'pin', workerId: 'w1' } as never,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PLACEMENT_OVERRIDE', httpStatus: 400 });
      await expect(
        env.runtime.orchestratorReassignNode(env.orchCtx, {
          runId,
          nodeId: 'n_flex',
          idempotencyKey: 'reass_bad_ttl_01',
          expectedDecisionVersion: 1,
          expectedAttemptGeneration: 1,
          placement: { mode: 'prefer', queueTtlMs: 1234 } as never,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PLACEMENT_OVERRIDE', httpStatus: 400 });

      // 0b. Stale gen-1 last_diagnostic_code cache CANNOT make gen-2 retryable without a current-gen attempt!
      await expect(
        env.runtime.orchestratorRetryNode(env.orchCtx, {
          runId,
          nodeId: 'n_stale_cache',
          idempotencyKey: 'retry_stale_g2_01',
          expectedDecisionVersion: 1,
          expectedAttemptGeneration: 2,
        }),
      ).rejects.toMatchObject({ code: 'DIAGNOSTIC_NOT_RETRYABLE', httpStatus: 409 });

      // 0c. Remote ownership release without positive Hub verification rejects with NODE_REMOTE_JOB_UNVERIFIED!
      await expect(
        env.runtime.orchestratorReassignNode(env.orchCtx, {
          runId,
          nodeId: 'n_unverified_remote',
          idempotencyKey: 'reass_unver_rem_01',
          expectedDecisionVersion: 1,
          expectedAttemptGeneration: 1,
          placement: { mode: 'prefer' },
        }),
      ).rejects.toMatchObject({ code: 'NODE_REMOTE_JOB_UNVERIFIED', httpStatus: 409 });

      // 0d. Downstream node with unmet failed dependency rejects BEFORE billing budget or bumping generation!
      await expect(
        env.runtime.orchestratorReassignNode(env.orchCtx, {
          runId,
          nodeId: 'n_downstream',
          idempotencyKey: 'reass_unsched_01',
          expectedDecisionVersion: 1,
          expectedAttemptGeneration: 1,
          placement: { mode: 'prefer' },
        }),
      ).rejects.toMatchObject({ code: 'NODE_NOT_SCHEDULABLE', httpStatus: 409 });
      const budgetBeforeValid = env.db
        .prepare('select count(*) as c from run_budget_events where run_id = ?')
        .get(runId) as { c: number };
      expect(budgetBeforeValid.c).toBe(0);

      // 1. Deterministic failure rejected even if orchestrator claims "rate-limited" in reason!
      await expect(
        env.runtime.orchestratorRetryNode(env.orchCtx, {
          runId,
          nodeId: 'n_auth',
          idempotencyKey: 'retry_auth_0001',
          expectedDecisionVersion: 1,
          expectedAttemptGeneration: 1,
          reason: 'rate-limited please retry',
        }),
      ).rejects.toMatchObject({ code: 'DIAGNOSTIC_NOT_RETRYABLE', httpStatus: 409 });

      // 2. Frozen pin placement rejects reassignNode
      await expect(
        env.runtime.orchestratorReassignNode(env.orchCtx, {
          runId,
          nodeId: 'n_pin',
          idempotencyKey: 'reass_pin_0001',
          expectedDecisionVersion: 1,
          expectedAttemptGeneration: 1,
          placement: { mode: 'prefer' },
        }),
      ).rejects.toMatchObject({ code: 'PIN_PLACEMENT_IMMUTABLE', httpStatus: 409 });

      // 3. Frozen explicit local placement rejects reassignNode
      await expect(
        env.runtime.orchestratorReassignNode(env.orchCtx, {
          runId,
          nodeId: 'n_local',
          idempotencyKey: 'reass_loc_0001',
          expectedDecisionVersion: 1,
          expectedAttemptGeneration: 1,
          placement: { mode: 'prefer' },
        }),
      ).rejects.toMatchObject({ code: 'LOCAL_PLACEMENT_IMMUTABLE', httpStatus: 409 });

      // 4. First valid reassignNode succeeds, bills 1 reassignment unit, AND ACTUALLY LAUNCHES & COMPLETES real gen-2 attempt!
      const r1 = await env.runtime.orchestratorReassignNode(env.orchCtx, {
        runId,
        nodeId: 'n_flex',
        idempotencyKey: 'reass_flex_0001',
        expectedDecisionVersion: 1,
        expectedAttemptGeneration: 1,
        placement: { mode: 'prefer', preferredLabels: ['fast'] },
      });
      expect(r1.billedReassignment).toBe(true);
      expect(r1.attemptGeneration).toBe(2);
      expect(r1.dispatchState).toBe('launched');
      expect(r1.authoritativeDiagnosticCode).toBe('rate-limited');
      await env.runtime.waitForIdle(runId);

      // Verify gen-2 attempt ACTUALLY executed & passed, and frozen placement_json timeouts were NOT mutated!
      const flexRow = env.db
        .prepare('select status, placement_json, ephemeral_placement_override_json from nodes where id = ?')
        .get('n_flex') as {
        status: string;
        placement_json: string;
        ephemeral_placement_override_json: string | null;
      };
      expect(flexRow.status).toBe('passed');
      expect(JSON.parse(flexRow.placement_json)).toEqual({
        mode: 'prefer',
        queueTtlMs: 90_000,
        noProgressTimeoutMs: 45_000,
      });
      expect(JSON.parse(flexRow.ephemeral_placement_override_json!)).toEqual({
        attemptGeneration: 2,
        placement: { mode: 'prefer', preferredLabels: ['fast'] },
      });
      const gen2Att = env.db
        .prepare('select status from execution_attempts where run_id = ? and node_id = ? and attempt_generation = 2')
        .get(runId, 'n_flex') as { status: string } | undefined;
      expect(gen2Att?.status).toBe('passed');

      // 5. Second reassignNode trips maxReassignments budget and commits trip + rejection audit!
      const dvNow = env.runtime.getTaskDetail(runId).decisionVersion;
      await expect(
        env.runtime.orchestratorReassignNode(env.orchCtx, {
          runId,
          nodeId: 'n_flex2',
          idempotencyKey: 'reass_flex_0002',
          expectedDecisionVersion: dvNow,
          expectedAttemptGeneration: 1,
          placement: { mode: 'prefer' },
        }),
      ).rejects.toMatchObject({ code: 'RUN_BUDGET_EXCEEDED', httpStatus: 409 });

      const wfAfterTrip = env.db
        .prepare('select status, pause_reason, budget_stop_active from workflow_instances where id = ?')
        .get(runId) as { status: string; pause_reason: string | null; budget_stop_active: number };
      expect(wfAfterTrip.pause_reason).toBe('budget_exceeded');
      expect(wfAfterTrip.budget_stop_active).toBe(1);
    } finally {
      await env.cleanup();
    }
  });

  it('handles orthogonal askHuman -> answerQuestion, blocker preservation, expiry sweep, safe pause/cancel, and non-mounting queryStatus', async () => {
    const env = setupTestWorkspace();
    try {
      const runId = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        status: 'running',
        blueprintStatus: 'planning',
      });

      // 1. askHuman pauses running run into awaiting_human_answer WITHOUT incrementing planning_generation!
      const ask = await env.runtime.orchestratorAskHuman(env.orchCtx, {
        runId,
        idempotencyKey: 'ask_key_0001',
        expectedDecisionVersion: 1,
        questionText: 'Should we use PostgreSQL or SQLite?',
        options: ['PostgreSQL', 'SQLite'],
        expiresInMs: 120_000,
      });
      expect(ask.status).toBe('paused');
      expect(ask.pauseReason).toBe('awaiting_human_answer');
      expect(ask.decisionVersion).toBe(2);
      const pgAfterAsk = env.db
        .prepare('select planning_generation from workflow_instances where id = ?')
        .get(runId) as { planning_generation: number };
      expect(pgAfterAsk.planning_generation).toBe(1);

      // 2. pauseRun on top of awaiting_human_answer elevates to user_pause while keeping continuous freeze_epoch!
      const paused = await env.runtime.orchestratorPauseRun(env.orchCtx, {
        runId,
        idempotencyKey: 'pause_key_0001',
        expectedDecisionVersion: 2,
        reason: 'Wait for review',
      });
      expect(paused.status).toBe('paused');
      expect(paused.pauseReason).toBe('user_pause');
      expect(paused.pauseSemantics).toBe('safe_boundary');
      expect(paused.remoteExecutionFrozenClaimed).toBe(false);
      expect(paused.effectiveFreezeEpoch).toBe(ask.effectiveFreezeEpoch);

      // 3. Human answers question -> preserves higher blocker (user_pause), does NOT resume!
      const ans = await env.runtime.answerQuestion(
        runId,
        {
          questionId: ask.question.id,
          answerText: 'Use SQLite for local mode',
          selectedOption: 'SQLite',
          expectedDecisionVersion: paused.decisionVersion,
        },
        { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
      );
      expect(ans.resumed).toBe(false);
      expect(ans.status).toBe('paused');
      expect(ans.pauseReason).toBe('user_pause');

      // Duplicate answer rejected with QUESTION_ALREADY_ANSWERED
      await expect(
        env.runtime.answerQuestion(
          runId,
          {
            questionId: ask.question.id,
            answerText: 'Second answer',
          },
          { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
        ),
      ).rejects.toMatchObject({ code: 'QUESTION_ALREADY_ANSWERED', httpStatus: 409 });

      // Verify human_answer context entry recorded
      const ctxRow = env.db
        .prepare(`select kind, content, origin_kind from task_context_entries where run_id = ? and kind = 'human_answer'`)
        .get(runId) as { kind: string; content: string; origin_kind: string } | undefined;
      expect(ctxRow?.origin_kind).toBe('local');
      expect(ctxRow?.content).toContain('Use SQLite for local mode');

      // 4. Test expiry sweep on a second run with an expired open question
      const run2 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_dyn_exp',
        status: 'running',
        blueprintStatus: 'locked',
      });
      const ask2 = await env.runtime.orchestratorAskHuman(env.orchCtx, {
        runId: run2,
        idempotencyKey: 'ask_exp_0001',
        expectedDecisionVersion: 1,
        questionText: 'Expiring question?',
        expiresInMs: 60_000,
      });
      expect(ask2.pauseReason).toBe('awaiting_human_answer');
      // Force question past expiry
      env.db
        .prepare('update run_questions set expires_at = ? where id = ?')
        .run(new Date(Date.now() - 5_000).toISOString(), ask2.question.id);
      const swept = await env.runtime.sweepExpiredRunQuestions(run2);
      expect(swept).toEqual([run2]);
      const q2Status = env.db
        .prepare('select status from run_questions where id = ?')
        .get(ask2.question.id) as { status: string };
      expect(q2Status.status).toBe('expired');
      await env.runtime.waitForIdle(run2);

      // 5. cancelRun transitions cleanly and idempotent re-cancel does NOT increment decisionVersion
      const dvBeforeCancel = env.runtime.getTaskDetail(runId).decisionVersion;
      const c1 = await env.runtime.orchestratorCancelRun(env.orchCtx, {
        runId,
        idempotencyKey: 'cancel_key_0001',
        expectedDecisionVersion: dvBeforeCancel,
        reason: 'Stop work',
      });
      expect(c1.status).toBe('cancelled');
      expect(c1.alreadyCancelled).toBe(false);
      expect(c1.decisionVersion).toBe(dvBeforeCancel + 1);

      const c2 = await env.runtime.orchestratorCancelRun(env.orchCtx, {
        runId,
        idempotencyKey: 'cancel_key_0002',
        expectedDecisionVersion: c1.decisionVersion,
        reason: 'Second cancel',
      });
      expect(c2.status).toBe('cancelled');
      expect(c2.alreadyCancelled).toBe(true);
      expect(c2.decisionVersion).toBe(c1.decisionVersion);

      // 6. Non-mounting executeOrchestratorQueryStatus works directly against Hub + Project DB (with null discovery version + replay!)
      const statusProj = await executeOrchestratorQueryStatus({
        hubDb: env.hubDb,
        projectId: env.project.id,
        runId,
        idempotencyKey: 'query_key_0001',
        expectedDecisionVersion: null,
        principal: env.orchCtx.principal,
        surface: 'cli',
        userHome: env.userHome,
        systemActor: OWNER_ACTOR,
      });
      expect(statusProj.replayed).toBe(false);
      expect(statusProj.projection.run.runId).toBe(runId);
      expect(statusProj.projection.run.status).toBe('cancelled');
      expect(statusProj.projection.questions.items.length).toBeGreaterThanOrEqual(1);

      const statusReplay = await executeOrchestratorQueryStatus({
        hubDb: env.hubDb,
        projectId: env.project.id,
        runId,
        idempotencyKey: 'query_key_0001',
        expectedDecisionVersion: null,
        principal: env.orchCtx.principal,
        surface: 'cli',
        userHome: env.userHome,
        systemActor: OWNER_ACTOR,
      });
      expect(statusReplay.replayed).toBe(true);
      expect(statusReplay.commandId).toBe(statusProj.commandId);
    } finally {
      await env.cleanup();
    }
  });

  it('closes R1 edge cases: role deletion replay, blueprint_review pause/resume, planning_generation crash fence, late pause vs cancel race, terminal answer reject, zero-side-effect query, DB-swap detection, lock non-reentrancy, missing artifact & 256KiB ledger cap', async () => {
    const env = setupTestWorkspace();
    try {
      const now = new Date().toISOString();

      // A. MF-5: Role deleted AFTER proposeBlueprint -> replay succeeds, conflict returns 409 IDEMPOTENCY_CONFLICT!
      const roleCtx = {
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
      };
      saveRoleConfig(roleCtx, {
        id: 'temp-specialist',
        name: 'Temp',
        description: 'Temp specialist role',
        category: 'general',
        driver: 'mock',
        model: 'mock-default',
        effort: 'default',
        isolated: false,
        systemPrompt: 'You are a temporary specialist.',
      });
      const runRole = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_role_idemp',
        status: 'running',
        blueprintStatus: 'planning',
      });
      const bpWithTempRole = {
        summary: 'Uses temp role',
        nodes: [{ id: 'step-temp', name: 'Step', roleId: 'temp-specialist' }],
      };
      const p1 = await env.runtime.orchestratorProposeBlueprint(env.orchCtx, {
        runId: runRole,
        idempotencyKey: 'role_del_idemp_01',
        expectedDecisionVersion: 1,
        blueprint: bpWithTempRole,
      });
      expect(p1.replayed).toBe(false);
      // Delete the role from disk!
      deleteCustomRole(roleCtx, 'temp-specialist');
      const p1Replay = await env.runtime.orchestratorProposeBlueprint(env.orchCtx, {
        runId: runRole,
        idempotencyKey: 'role_del_idemp_01',
        expectedDecisionVersion: 1,
        blueprint: bpWithTempRole,
      });
      expect(p1Replay.replayed).toBe(true);
      expect(p1Replay.commandId).toBe(p1.commandId);
      await expect(
        env.runtime.orchestratorProposeBlueprint(env.orchCtx, {
          runId: runRole,
          idempotencyKey: 'role_del_idemp_01',
          expectedDecisionVersion: 1,
          blueprint: { summary: 'Different', nodes: [{ id: 'step-temp', name: 'Diff', roleId: 'temp-specialist' }] },
        }),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', httpStatus: 409 });

      // B. MF-13: pauseRun on blueprint_review + human resumeTask preserves blueprint_review & blueprint content!
      const pPaused = await env.runtime.orchestratorPauseRun(env.orchCtx, {
        runId: runRole,
        idempotencyKey: 'pause_on_bprev_01',
        expectedDecisionVersion: p1.decisionVersion,
        reason: 'Pause review',
      });
      expect(pPaused.pauseReason).toBe('user_pause');
      const afterHumanResume = await env.runtime.resumeTask(runRole, {
        expectedDecisionVersion: pPaused.decisionVersion,
      });
      expect(afterHumanResume.status).toBe('paused');
      expect(afterHumanResume.pauseReason).toBe('blueprint_review');
      expect(afterHumanResume.blueprintStatus).toBe('review');
      expect(afterHumanResume.blueprintOriginSource).toBe('orchestrator_propose');

      // C. MF-11: Terminal run rejects answerQuestion AND preserves decisionVersion & context
      const runTerm = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_term_q',
        status: 'running',
        blueprintStatus: 'locked',
      });
      const qTerm = await env.runtime.orchestratorAskHuman(env.orchCtx, {
        runId: runTerm,
        idempotencyKey: 'ask_term_0001',
        expectedDecisionVersion: 1,
        questionText: 'Will be closed on fail?',
      });
      // Force terminal failed status directly & verify answerQuestion rejects TASK_TERMINAL!
      env.db.prepare(`update workflow_instances set status = 'failed' where id = ?`).run(runTerm);
      const dvTermBefore = env.runtime.getTaskDetail(runTerm).decisionVersion;
      await expect(
        env.runtime.answerQuestion(
          runTerm,
          { questionId: qTerm.question.id, answerText: 'Late answer' },
          { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
        ),
      ).rejects.toMatchObject({ code: 'TASK_TERMINAL', httpStatus: 409 });
      expect(env.runtime.getTaskDetail(runTerm).decisionVersion).toBe(dvTermBefore);

      // D. SF-3: >50 historical closed questions + 1 old open question -> open question is ALWAYS returned!
      const runManyQ = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_many_q',
        status: 'paused',
        blueprintStatus: 'locked',
      });
      env.db
        .prepare(
          `insert into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, created_at, updated_at)
           values ('q_old_open', ?, ?, 'orchestrator', 'Old open question still blocking', '[]', 'open', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(runManyQ, env.orchCtx.principal.id);
      for (let i = 0; i < 60; i++) {
        const ts = new Date(Date.parse('2026-02-01T00:00:00.000Z') + i * 1000).toISOString();
        env.db
          .prepare(
            `insert into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, created_at, updated_at)
             values (?, ?, ?, 'orchestrator', ?, '[]', 'answered', ?, ?)`,
          )
          .run(`q_hist_${i}`, runManyQ, env.orchCtx.principal.id, `Hist ${i}`, ts, ts);
      }
      const qList = listRunQuestionsSync(env.db, runManyQ, { limit: 50 });
      expect(qList.items.some((q) => q.id === 'q_old_open' && q.status === 'open')).toBe(true);

      // E. MF-8 + MF-17 + SF-1: queryStatus drains ONLY its own audit mirror (zero business outbox side effects),
      //    marks missing artifact file as artifact_content_unavailable + separate artifact_summary,
      //    and enforces <= 256 KiB total UTF-8 JSON budget on persisted ledger!
      const runQueryEdge = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_query_edge',
        status: 'paused',
        blueprintStatus: 'locked',
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, name, role, status, workspace, gates, dependencies, node_order, created_at, updated_at)
           values ('n_art', ?, 'Art', 'coder', 'passed', 'none', '[]', '[]', 1, ?, ?)`,
        )
        .run(runQueryEdge, now, now);
      // Seed pending business outbox item from another command -> queryStatus MUST NOT touch it!
      enqueueOrchestratorOutboxInTx(env.db, {
        dedupKey: 'biz_outbox_other_cmd_1',
        commandId: 'ocmd_other_1',
        runId: runQueryEdge,
        actionKind: 'cancel_remote_jobs',
        payload: { reason: 'pending from another command' },
        nowIso: now,
      });
      // Missing remote artifact file -> must NOT lie with artifact_content!
      env.db
        .prepare(
          `insert into artifacts (id, run_id, node_id, type, version, path, sha256, size_bytes, summary, origin_kind, created_at)
           values ('art_missing_1', ?, 'n_art', 'doc', 1, '.tekon/runs/missing/does-not-exist.md', 'deadbeef', 100, 'Fallback summary only', 'remote_worker', ?)`,
        )
        .run(runQueryEdge, now);
      // Real multibyte remote artifact + large blueprint history to stress 256 KiB total JSON cap!
      const bigRel = '.tekon/runs/run_query_edge/artifacts/n_art/big.v1.md';
      mkdirSync(join(env.repoPath, '.tekon/runs/run_query_edge/artifacts/n_art'), { recursive: true });
      const bigText = '中文测试内容🚀'.repeat(4000); // > 80 KiB UTF-8
      writeFileSync(join(env.repoPath, bigRel), bigText, 'utf8');
      const bigSha = createHash('sha256').update(Buffer.from(bigText, 'utf8')).digest('hex');
      for (let i = 0; i < 12; i++) {
        env.db
          .prepare(
            `insert into artifacts (id, run_id, node_id, type, version, path, sha256, size_bytes, summary, origin_kind, created_at)
             values (?, ?, 'n_art', 'doc', ?, ?, ?, ?, 'big', 'remote_worker', ?)`,
          )
          .run(`art_big_${i}`, runQueryEdge, i + 2, bigRel, bigSha, Buffer.byteLength(bigText, 'utf8'), now);
      }
      const qEdge = await executeOrchestratorQueryStatus({
        hubDb: env.hubDb,
        projectId: env.project.id,
        runId: runQueryEdge,
        idempotencyKey: 'query_edge_0001',
        expectedDecisionVersion: null,
        principal: env.orchCtx.principal,
        surface: 'cli',
        userHome: env.userHome,
        systemActor: OWNER_ACTOR,
      });
      // Pending business outbox item MUST remain untouched (completed_at IS NULL)!
      const bizOutboxAfter = env.db
        .prepare(`select completed_at from orchestrator_post_commit_outbox where dedup_key = 'biz_outbox_other_cmd_1'`)
        .get() as { completed_at: string | null };
      expect(bizOutboxAfter.completed_at).toBeNull();
      // Persisted ledger JSON MUST fit strictly within 256 KiB UTF-8!
      const ledgerRow = env.db
        .prepare(`select accepted_response_json from orchestrator_command_ledger where command_id = ?`)
        .get(qEdge.commandId) as { accepted_response_json: string };
      expect(Buffer.byteLength(ledgerRow.accepted_response_json, 'utf8')).toBeLessThanOrEqual(
        ORCHESTRATOR_QUERY_LEDGER_MAX_JSON_BYTES,
      );
      // Missing artifact emitted as unavailable + separate summary; real artifact preserves exact pre-truncation rawSha256!
      const unavail = qEdge.projection.untrustedRemoteOutputs.items.find(
        (x) => x.sourceRef.artifactId === 'art_missing_1' && x.fieldKind === 'artifact_content_unavailable',
      );
      const sepSum = qEdge.projection.untrustedRemoteOutputs.items.find(
        (x) => x.sourceRef.artifactId === 'art_missing_1' && x.fieldKind === 'artifact_summary',
      );
      expect(unavail?.contentUnavailable).toBe(true);
      expect(unavail?.rawSha256).toBeNull();
      expect(sepSum?.content).toBe('Fallback summary only');
      const realArt = qEdge.projection.untrustedRemoteOutputs.items.find(
        (x) => x.sourceRef.artifactId?.startsWith('art_big_') && x.fieldKind === 'artifact_content',
      );
      expect(realArt?.rawSha256).toBe(bigSha);
      expect(realArt?.truncated).toBe(true);

      // F. MF-16: classifyProviderFailure propagates structured timeoutReason: 'no-progress'
      const noProgDiag = classifyProviderFailure({
        provider: 'claude-code',
        command: 'claude',
        result: {
          status: 'executed',
          exitCode: null,
          signal: 'SIGTERM',
          timedOut: true,
          timeoutReason: 'no-progress',
          durationMs: 60_000,
        },
      });
      expect(noProgDiag.code).toBe('timeout');
      expect(noProgDiag.timeoutReason).toBe('no-progress');

      // G. SF-5: Shared classifyTaskExecutor consistency
      expect(classifyTaskExecutor({ runId: 'run_1', demandSource: 'workbench', planSnapshot: null, hasJobs: 1 })).toBe('legacy');
      expect(classifyTaskExecutor({ runId: 'run_2', demandSource: 'cli', planSnapshot: JSON.stringify({ version: 4 }), hasJobs: 0 })).toBe('workbench');
      expect(classifyTaskExecutor({ runId: 'run_3', demandSource: 'workbench', planSnapshot: null, hasJobs: 0 })).toBe('workbench');

      // H. MF-6: Layer 2 sync lock forbids silent reentrancy AND detects same-path SQLite DB swap!
      expect(() =>
        withOrchestratorAuthLockSync(
          env.userHome,
          () => withOrchestratorAuthLockSync(env.userHome, () => 'nested', { hubDbPath: env.hubDb.filenamePath }),
          { hubDbPath: env.hubDb.filenamePath },
        ),
      ).toThrow(/ORCHESTRATOR_AUTH_LOCK_REENTRANT/);

      const dbPath = join(env.repoPath, '.tekon', 'tekon.sqlite');
      const backupPath = join(env.repoPath, '.tekon', 'tekon.sqlite.bak');
      env.db.pragma('wal_checkpoint(TRUNCATE)');
      renameSync(dbPath, backupPath);
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
      const swappedDb = openTekonDatabase({ filename: dbPath });
      migrateDatabase(swappedDb); // creates brand-new distinct workspace_db_id at SAME file path!
      swappedDb.close();
      await expect(
        env.runtime.orchestratorPauseRun(env.orchCtx, {
          runId: runRole,
          idempotencyKey: 'pause_after_swap_01',
          expectedDecisionVersion: afterHumanResume.decisionVersion,
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_REBOUND_OR_REMOVED', httpStatus: 409 });
      // Restore original DB file so cleanup succeeds cleanly
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
      renameSync(backupPath, dbPath);
    } finally {
      await env.cleanup();
    }
  });

  it('enforces late pause vs cancel terminal immutability (MF-10), local open-question claim guard (MF-12), and superseded planning crash fence (MF-14)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tekon-m4g2-races-'));
    const repoPath = join(root, 'repo');
    const userHome = join(root, 'home');
    execFileSync('git', ['init', '-b', 'main', repoPath], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoPath, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repoPath, 'config', 'user.name', 'Test User']);
    writeFileSync(join(repoPath, 'README.md'), '# Race\n', 'utf8');
    execFileSync('git', ['-C', repoPath, 'add', '.']);
    execFileSync('git', ['-C', repoPath, 'commit', '-m', 'init'], { stdio: 'ignore' });

    const db = openTekonDatabase({ filename: join(repoPath, '.tekon', 'tekon.sqlite') });
    migrateDatabase(db);
    const writeQueue = createWriteQueue();
    const hubDb = openHubDatabase({ userHome });
    const project = addHubProject(hubDb, { repoPath, name: 'RaceProj' });
    const issuedOrch = issueOrchestratorPrincipal(hubDb, {
      label: 'orch-race',
      projectIds: [project.id],
      ttlDays: 7,
      issuer: OWNER_ACTOR,
    });
    const orchCtx: OrchestratorCommandExecContext = {
      principal: issuedOrch.principal,
      projectId: project.id,
      surface: 'cli',
      hubDb,
      userHome,
      systemActor: OWNER_ACTOR,
    };

    let releaseSlowAdapter!: () => void;
    let adapterStartedResolve!: () => void;
    const adapterStarted = new Promise<void>((r) => {
      adapterStartedResolve = r;
    });
    let providerCalls = 0;

    let planStartedResolve!: () => void;
    const planStarted = new Promise<void>((r) => {
      planStartedResolve = r;
    });
    let triggerPlanCrash!: () => void;
    const planCrashGate = new Promise<void>((r) => {
      triggerPlanCrash = r;
    });

    const slowResolver = createProviderAdapterResolver({
      repoPath,
      defaultDriver: 'claude-code',
      adapters: {
        'claude-code': {
          name: 'claude-code',
          async runAgent(input) {
            providerCalls += 1;
            if (input.roleConfig.role === 'orchestrator') {
              planStartedResolve();
              await planCrashGate;
              throw new Error('LATE_SUPERSEDED_PLAN_CRASH');
            }
            adapterStartedResolve();
            // Simulate a slow local provider that ignores abort briefly until released AFTER cancel commits!
            await new Promise<void>((resolve) => {
              releaseSlowAdapter = resolve;
            });
            return {
              provider: 'claude-code',
              exitCode: null,
              durationMs: 50,
              outputFiles: [],
              cancelled: true,
            };
          },
        },
      },
    });

    const claudeFirstDiscovery = {
      async getSnapshot(): Promise<AgentDiscoverySnapshot> {
        return {
          probedAt: new Date().toISOString(),
          agents: [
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
      },
      async refresh(): Promise<AgentDiscoverySnapshot> {
        return this.getSnapshot();
      },
    };

    const runtime = createWorkbenchRuntime({
      db,
      writeQueue,
      repoPath,
      builtInRolesDir: BUILTIN_ROLES_DIR,
      builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
      userHome,
      discovery: claudeFirstDiscovery,
      resolver: slowResolver,
    });

    try {
      const waitWithDiag = async (p: Promise<void>, label: string, runIdForDiag: string) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            p,
            new Promise<never>((_, rej) => {
              timer = setTimeout(() => {
                const td = runtime.getTaskDetail(runIdForDiag);
                const atts = db.prepare('select status, driver, error_message from execution_attempts where run_id = ?').all(runIdForDiag);
                rej(
                  new Error(
                    `TIMEOUT waiting for ${label}: status=${td.status} pauseReason=${td.pauseReason} bpStatus=${td.blueprintStatus} bpErr=${td.blueprint?.error ?? ''} atts=${JSON.stringify(atts)} nodes=${JSON.stringify(td.nodes.map((n) => ({ id: n.id, status: n.status, err: n.error })))}`,
                  ),
                );
              }, 1500);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };

      // 1. MF-10: Pause signals abort on slow local provider, then cancel commits BEFORE provider exits ->
      //    late pause cleanup MUST NOT overwrite `cancelled` back to `paused`!
      const created = await runtime.createTask({
        mode: 'static',
        templateId: 'quick-dev',
        prompt: 'Test pause-then-cancel race',
      });
      await waitWithDiag(adapterStarted, 'adapterStarted', created.runId);
      const dvRun = runtime.getTaskDetail(created.runId).decisionVersion;
      const paused = await runtime.orchestratorPauseRun(orchCtx, {
        runId: created.runId,
        idempotencyKey: 'race_pause_0001',
        expectedDecisionVersion: dvRun,
      });
      expect(paused.status).toBe('paused');
      // Release slow provider 60ms later (AFTER cancelRun commits `cancelled` in SQLite, while cancel awaits active promise!)
      setTimeout(() => releaseSlowAdapter(), 60);
      const cancelled = await runtime.orchestratorCancelRun(orchCtx, {
        runId: created.runId,
        idempotencyKey: 'race_cancel_0001',
        expectedDecisionVersion: paused.decisionVersion,
      });
      expect(cancelled.status).toBe('cancelled');
      await runtime.waitForIdle(created.runId);
      const wfFinal = db
        .prepare('select status, pause_reason from workflow_instances where id = ?')
        .get(created.runId) as { status: string; pause_reason: string | null };
      expect(wfFinal.status).toBe('cancelled');
      expect(wfFinal.pause_reason).toBeNull();

      // 2. MF-14: Live dynamic planner superseded by proposeBlueprint, then old planner throws uncaught error ->
      //    launchBackground.catch fence MUST preserve blueprint_status = 'review' & zero corruption!
      const dynCreated = await runtime.createTask({
        mode: 'dynamic',
        prompt: 'Test superseded planner crash fence',
      });
      await waitWithDiag(planStarted, 'planStarted', dynCreated.runId);
      const dvPlan = runtime.getTaskDetail(dynCreated.runId).decisionVersion;
      // Unleash superseded planner's late crash 60ms later (AFTER proposeBlueprint commits review & bumps planning_generation!)
      setTimeout(() => triggerPlanCrash(), 60);
      const prop = await runtime.orchestratorProposeBlueprint(orchCtx, {
        runId: dynCreated.runId,
        idempotencyKey: 'race_propose_0001',
        expectedDecisionVersion: dvPlan,
        blueprint: {
          summary: 'Orchestrator wins cleanly',
          nodes: [{ id: 'n-win', name: 'Win', roleId: 'coder' }],
        },
      });
      expect(prop.blueprintStatus).toBe('review');
      await runtime.waitForIdle(dynCreated.runId);
      const dynAfterCrash = runtime.getTaskDetail(dynCreated.runId);
      expect(dynAfterCrash.status).toBe('paused');
      expect(dynAfterCrash.pauseReason).toBe('blueprint_review');
      expect(dynAfterCrash.blueprintStatus).toBe('review');
      expect(dynAfterCrash.blueprintOriginSource).toBe('orchestrator_propose');

      // 3. MF-12: Open human question prevents local claim TX from ever creating running role_runs or calling provider!
      const callsBeforeQ = providerCalls;
      const runQGuard = seedDynamicRun(db, project.id, repoPath, {
        runId: 'run_q_guard_local',
        status: 'running',
        blueprintStatus: 'locked',
      });
      const now = new Date().toISOString();
      db.prepare(
        `insert into nodes (id, run_id, name, role, status, workspace, gates, dependencies, node_order, created_at, updated_at)
         values ('n_guarded', ?, 'Guarded', 'coder', 'pending', 'none', '[]', '[]', 1, ?, ?)`,
      ).run(runQGuard, now, now);
      await runtime.orchestratorAskHuman(orchCtx, {
        runId: runQGuard,
        idempotencyKey: 'q_guard_local_01',
        expectedDecisionVersion: 1,
        questionText: 'Block local execution before claim?',
      });
      const runningRoles = db
        .prepare(`select count(*) as c from role_runs where run_id = ? and status = 'running'`)
        .get(runQGuard) as { c: number };
      expect(runningRoles.c).toBe(0);
      expect(providerCalls).toBe(callsBeforeQ);
    } finally {
      await runtime.shutdown();
      db.close();
      hubDb.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('closes R2-02/03/04/05/08/11/13/S1 & AC-04/06/07/08/09: multi-attempt stop observation, diagnostic cache clearing, anchor & sibling blocker guards, multi-blocker unfreeze outbox, compaction provenance, and 256KiB oversized-blueprint cap', async () => {
    const env = setupTestWorkspace();
    const now = new Date().toISOString();
    const wsId = getProjectWorkspaceDbId(env.db);
    try {
      // 1. R2-02 & AC-06: Multi-attempt stop observation (missing attempt row => awaiting_remote_observation; workspace & standaloneManual isolation)
      const runStop = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r2_stop_obs',
        status: 'cancelled',
        blueprintStatus: 'locked',
      });
      env.hubDb
        .prepare(
          `insert into hub_worker_jobs (id, project_id, run_id, node_id, job_kind, driver, payload_json, status, attempt, managed_by, workspace_db_id, owner_workspace_db_id, error_message, created_at, updated_at)
           values ('wjob_multi_2', ?, ?, 'n1', 'node_exec', 'mock', '{"prompt":"x"}', 'cancelled', 2, 'engine', ?, ?, 'Independent remote worker failure text', ?, ?)`,
        )
        .run(env.project.id, runStop, wsId, wsId, now, now);
      // Only attempt 1 exists & exited; attempt 2 row is MISSING -> MUST be awaiting_remote_observation!
      env.hubDb
        .prepare(
          `insert into hub_worker_job_attempts (job_id, attempt, reservation_id, queued_at, initial_queue_ttl_ms, executed, stop_exit_verified, created_at, updated_at)
           values ('wjob_multi_2', 1, 'wres:wjob_multi_2:a1', ?, 60000, 1, 1, ?, ?)`,
        )
        .run(now, now, now);
      // Also seed an UNBOUND workspace job (workspace_db_id = NULL) and a standaloneManual job -> MUST be ignored!
      env.hubDb
        .prepare(
          `insert into hub_worker_jobs (id, project_id, run_id, node_id, job_kind, driver, payload_json, status, attempt, managed_by, workspace_db_id, owner_workspace_db_id, error_message, created_at, updated_at)
           values ('wjob_other_ws', ?, ?, 'n1', 'node_exec', 'mock', '{}', 'running', 1, 'engine', null, null, 'Other workspace error should NOT leak', ?, ?)`,
        )
        .run(env.project.id, runStop, now, now);
      env.hubDb
        .prepare(
          `insert into hub_worker_jobs (id, project_id, run_id, node_id, job_kind, driver, payload_json, status, attempt, managed_by, workspace_db_id, owner_workspace_db_id, error_message, created_at, updated_at)
           values ('wjob_standalone', ?, ?, 'n1', 'node_exec', 'mock', '{"standaloneManual":true}', 'running', 1, 'manual', ?, ?, 'Standalone error should NOT leak', ?, ?)`,
        )
        .run(env.project.id, runStop, wsId, wsId, now, now);

      const qStop1 = await executeOrchestratorQueryStatus({
        hubDb: env.hubDb,
        projectId: env.project.id,
        runId: runStop,
        idempotencyKey: 'r2_stop_obs_0001',
        expectedDecisionVersion: null,
        principal: env.orchCtx.principal,
        surface: 'cli',
        userHome: env.userHome,
        systemActor: OWNER_ACTOR,
      });
      expect(qStop1.projection.remoteStopObservation).toBe('awaiting_remote_observation');
      // AC-09: Independent worker_error_message when result_json is NULL + workspace/standalone isolation!
      const errEnvs = qStop1.projection.untrustedRemoteOutputs.items.filter(
        (x) => x.fieldKind === 'worker_error_message',
      );
      expect(errEnvs.map((e) => e.sourceRef.jobId)).toEqual(['wjob_multi_2']);
      const expectedErrSha = createHash('sha256')
        .update(Buffer.from('Independent remote worker failure text', 'utf8'))
        .digest('hex');
      expect(errEnvs[0]?.rawSha256).toBe(expectedErrSha);

      // Now add attempt 2 proven exited -> transitions to confirmed_stopped!
      env.hubDb
        .prepare(
          `insert into hub_worker_job_attempts (job_id, attempt, reservation_id, queued_at, initial_queue_ttl_ms, executed, stop_exit_verified, created_at, updated_at)
           values ('wjob_multi_2', 2, 'wres:wjob_multi_2:a2', ?, 60000, 1, 1, ?, ?)`,
        )
        .run(now, now, now);
      const qStop2 = await executeOrchestratorQueryStatus({
        hubDb: env.hubDb,
        projectId: env.project.id,
        runId: runStop,
        idempotencyKey: 'r2_stop_obs_0002',
        expectedDecisionVersion: null,
        principal: env.orchCtx.principal,
        surface: 'cli',
        userHome: env.userHome,
        systemActor: OWNER_ACTOR,
      });
      expect(qStop2.projection.remoteStopObservation).toBe('confirmed_stopped');

      // 2. R2-03: Manual retryNode & reworkFromNode BOTH directly clear nodes.last_diagnostic_code & last_diagnostic_source
      const runDiagClr = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r2_diag_clr',
        status: 'failed',
        blueprintStatus: 'locked',
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, last_diagnostic_code, last_diagnostic_source, created_at, updated_at)
           values ('n_clr_1', ?, 'Step1', 'coder', 'failed', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', 'rate-limited', 'remote_hub', ?, ?)`,
        )
        .run(runDiagClr, now, now);
      await env.runtime.reworkFromNode(runDiagClr, 'n_clr_1', 'Please fix');
      await env.runtime.waitForIdle(runDiagClr);
      const afterReworkRow = env.db
        .prepare('select last_diagnostic_code, last_diagnostic_source from nodes where id = ?')
        .get('n_clr_1') as { last_diagnostic_code: string | null; last_diagnostic_source: string | null };
      expect(afterReworkRow.last_diagnostic_code).toBeNull();
      expect(afterReworkRow.last_diagnostic_source).toBeNull();

      // Now explicitly test manual `retryNode` clears stale diagnostic cache directly on DB row!
      env.db
        .prepare(
          `update nodes set status = 'failed', last_diagnostic_code = 'timeout', last_diagnostic_source = 'remote_hub' where id = 'n_clr_1'`,
        )
        .run();
      env.db.prepare(`update workflow_instances set status = 'failed' where id = ?`).run(runDiagClr);
      await env.runtime.retryNode(runDiagClr, 'n_clr_1');
      await env.runtime.waitForIdle(runDiagClr);
      const afterManualRetryRow = env.db
        .prepare('select last_diagnostic_code, last_diagnostic_source from nodes where id = ?')
        .get('n_clr_1') as { last_diagnostic_code: string | null; last_diagnostic_source: string | null };
      expect(afterManualRetryRow.last_diagnostic_code).toBeNull();
      expect(afterManualRetryRow.last_diagnostic_source).toBeNull();
      const qDiagAfter = await executeOrchestratorQueryStatus({
        hubDb: env.hubDb,
        projectId: env.project.id,
        runId: runDiagClr,
        idempotencyKey: 'r2_diag_clr_0001',
        expectedDecisionVersion: null,
        principal: env.orchCtx.principal,
        surface: 'cli',
        userHome: env.userHome,
        systemActor: OWNER_ACTOR,
      });
      const nDiagView = qDiagAfter.projection.nodes.find((n) => n.nodeId === 'n_clr_1');
      expect(nDiagView?.diagnosticCode).toBeNull();
      expect(nDiagView?.diagnosticSource).toBeNull();

      // 3. R2-04 & R2-05 & AC-04: Reject null/mismatched active_worker_attempt, reject cancelled Hub job,
      //    and reject BEFORE billing when an independent sibling is blocked/worker_attention!
      const runReass = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r2_reass_guards',
        status: 'failed',
        blueprintStatus: 'locked',
        budget: { maxAttempts: 10, maxReassignments: 5 },
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt, created_at, updated_at)
           values ('n_anchor', ?, 'Anchor', 'coder', 'failed', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', 'remote_engine', 'wjob_anc', 'wjob_anc', null, ?, ?)`,
        )
        .run(runReass, now, now);
      env.db
        .prepare(
          `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, model, placement_kind, worker_job_id, worker_attempt, diagnostic_code, started_at, completed_at)
           values ('att_anc_g1', ?, 'n_anchor', 'node', 'coder', 1, 'failed', 'mock', 'mock-default', 'worker', 'wjob_anc', 1, 'lease_expired', ?, ?)`,
        )
        .run(runReass, now, now);
      env.hubDb
        .prepare(
          `insert into hub_worker_jobs (id, project_id, run_id, node_id, job_kind, driver, payload_json, status, attempt, managed_by, workspace_db_id, owner_workspace_db_id, created_at, updated_at)
           values ('wjob_anc', ?, ?, 'n_anchor', 'node_exec', 'mock', '{}', 'failed', 1, 'engine', ?, ?, ?, ?)`,
        )
        .run(env.project.id, runReass, wsId, wsId, now, now);
      env.hubDb
        .prepare(
          `insert into hub_worker_job_attempts (job_id, attempt, reservation_id, queued_at, initial_queue_ttl_ms, executed, stop_exit_verified, diagnostic_code, created_at, updated_at)
           values ('wjob_anc', 1, 'wres:wjob_anc:a1', ?, 60000, 1, 1, 'lease_expired', ?, ?)`,
        )
        .run(now, now, now);
      const ancKeys = buildCanonicalExecAttemptKeys('wjob_anc', 1);
      env.db
        .prepare(
          `insert into run_budget_events (
             idempotency_key, run_id, source, attempt_units, reassignment_units,
             tokens, cost_usd, cost_known, tokens_known, identity_json,
             reservation_id, reservation_origin_version,
             resolved_unknown_tokens, resolved_unknown_cost,
             reserved_driver, reserved_model, created_at
           ) values (?, ?, 'worker_job', 1, 0, 100, 0.001, 1, 1, '{}', 'wres:wjob_anc:a1', 14, 0, 0, 'mock', 'mock-default', ?)`,
        )
        .run(ancKeys.execKey, runReass, now);
      const bridgeStub = {
        projectId: env.project.id,
        async listWorkerJobsForRun() {
          const row = env.hubDb.prepare('select * from hub_worker_jobs where id = ?').get('wjob_anc') as {
            id: string;
            node_id: string;
            status: string;
            attempt: number;
            managed_by: string;
          };
          return [
            {
              id: row.id,
              nodeId: row.node_id,
              status: row.status,
              attempt: row.attempt,
              managedBy: row.managed_by,
              payload: {},
            },
          ];
        },
        async verifyJobAttemptsBudgetSettled() {
          return { ok: true as const };
        },
      };
      const rtBridge = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        placementHubBridge: bridgeStub as never,
      });
      try {
        // 3a. NULL active_worker_attempt MUST be rejected with NODE_REMOTE_JOB_UNVERIFIED!
        await expect(
          rtBridge.orchestratorReassignNode(env.orchCtx, {
            runId: runReass,
            nodeId: 'n_anchor',
            idempotencyKey: 'r2_null_att_0001',
            expectedDecisionVersion: 1,
            expectedAttemptGeneration: 1,
            placement: { mode: 'prefer', preferredLabels: ['gpu'] },
          }),
        ).rejects.toMatchObject({ code: 'NODE_REMOTE_JOB_UNVERIFIED', httpStatus: 409 });

        // 3b. Mismatched active_worker_attempt (2 != 1) MUST be rejected!
        env.db.prepare(`update nodes set active_worker_attempt = 2 where id = 'n_anchor'`).run();
        await expect(
          rtBridge.orchestratorReassignNode(env.orchCtx, {
            runId: runReass,
            nodeId: 'n_anchor',
            idempotencyKey: 'r2_mism_att_0001',
            expectedDecisionVersion: 1,
            expectedAttemptGeneration: 1,
            placement: { mode: 'prefer', preferredLabels: ['gpu'] },
          }),
        ).rejects.toMatchObject({ code: 'NODE_REMOTE_JOB_UNVERIFIED', httpStatus: 409 });

        // 3c. Hub job status === 'cancelled' MUST be rejected (only failed|interrupted|needs_worker_attention allowed)!
        env.db.prepare(`update nodes set active_worker_attempt = 1 where id = 'n_anchor'`).run();
        env.hubDb.prepare(`update hub_worker_jobs set status = 'cancelled' where id = 'wjob_anc'`).run();
        await expect(
          rtBridge.orchestratorReassignNode(env.orchCtx, {
            runId: runReass,
            nodeId: 'n_anchor',
            idempotencyKey: 'r2_canc_job_0001',
            expectedDecisionVersion: 1,
            expectedAttemptGeneration: 1,
            placement: { mode: 'prefer', preferredLabels: ['gpu'] },
          }),
        ).rejects.toMatchObject({ code: 'NODE_REMOTE_JOB_UNVERIFIED', httpStatus: 409 });

        // 3d. R2-05: Independent sibling node in blocked/worker_attention rejects reassign BEFORE billing!
        env.hubDb.prepare(`update hub_worker_jobs set status = 'interrupted' where id = 'wjob_anc'`).run();
        env.db
          .prepare(
            `insert into nodes (id, run_id, name, role, status, pause_reason, workspace, gates, dependencies, node_order, attempt_generation, created_at, updated_at)
             values ('n_sib_blk', ?, 'BlockedSib', 'coder', 'blocked', 'worker_attention', 'none', '[]', '[]', 2, 1, ?, ?)`,
          )
          .run(runReass, now, now);
        const budgetBeforeSib = env.db
          .prepare(`select count(*) as c from run_budget_events where run_id = ?`)
          .get(runReass) as { c: number };
        await expect(
          rtBridge.orchestratorReassignNode(env.orchCtx, {
            runId: runReass,
            nodeId: 'n_anchor',
            idempotencyKey: 'r2_sib_blk_0001',
            expectedDecisionVersion: 1,
            expectedAttemptGeneration: 1,
            placement: { mode: 'prefer', preferredLabels: ['gpu'] },
          }),
        ).rejects.toMatchObject({ code: 'RUN_BLOCKED_BY_HUMAN_GATE', httpStatus: 409 });
        const budgetAfterSib = env.db
          .prepare(`select count(*) as c from run_budget_events where run_id = ?`)
          .get(runReass) as { c: number };
        expect(budgetAfterSib.c).toBe(budgetBeforeSib.c);

        // Clear sibling blocker -> valid interrupted anchor succeeds, bills 1 reassignment, persists ephemeral preference across restart!
        env.db.prepare(`delete from nodes where id = 'n_sib_blk'`).run();
        // Also verify AC-08: independent expectedAttemptGeneration conflict (version ok, generation stale!)
        await expect(
          rtBridge.orchestratorReassignNode(env.orchCtx, {
            runId: runReass,
            nodeId: 'n_anchor',
            idempotencyKey: 'r2_gen_conf_0001',
            expectedDecisionVersion: 1,
            expectedAttemptGeneration: 99,
            placement: { mode: 'prefer', preferredLabels: ['gpu'] },
          }),
        ).rejects.toMatchObject({ code: 'ATTEMPT_GENERATION_STALE', httpStatus: 409 });

        const okReass = await rtBridge.orchestratorReassignNode(env.orchCtx, {
          runId: runReass,
          nodeId: 'n_anchor',
          idempotencyKey: 'r2_valid_reass_01',
          expectedDecisionVersion: 1,
          expectedAttemptGeneration: 1,
          placement: { mode: 'prefer', preferredLabels: ['gpu'] },
        });
        expect(okReass.attemptGeneration).toBe(2);
        await rtBridge.waitForIdle(runReass);
      } finally {
        await rtBridge.shutdown();
      }

      // 4. R2-11 & AC-07: Multi-blocker unfreeze (question + confirm_checkpoint -> answer question keeps freeze,
      //    then approveCheckpoint atomically clears queue_freeze_since_at & enqueues unfreeze_queued_jobs outbox!)
      const runMultiBlk = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r2_multi_blk',
        status: 'paused',
        blueprintStatus: 'locked',
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, name, role, status, pause_reason, confirm_after, workspace, gates, dependencies, node_order, created_at, updated_at)
           values ('n_cp_1', ?, 'CP', 'coder', 'paused', 'confirm_checkpoint', 1, 'none', '[]', '[]', 1, ?, ?)`,
        )
        .run(runMultiBlk, now, now);
      env.db
        .prepare(
          `insert into nodes (id, run_id, name, role, status, workspace, gates, dependencies, node_order, created_at, updated_at)
           values ('n_cp_2', ?, 'Next', 'coder', 'pending', 'none', '[]', '["n_cp_1"]', 2, ?, ?)`,
        )
        .run(runMultiBlk, now, now);
      env.db
        .prepare(
          `update workflow_instances set pause_reason = 'confirm_checkpoint', current_node_id = 'n_cp_1', freeze_epoch = 3, queue_freeze_since_at = ? where id = ?`,
        )
        .run(now, runMultiBlk);
      const askedMulti = await env.runtime.orchestratorAskHuman(env.orchCtx, {
        runId: runMultiBlk,
        idempotencyKey: 'r2_multi_ask_0001',
        expectedDecisionVersion: 1,
        questionText: 'Confirm rollout?',
      });
      // Answer question first -> Run stays paused at confirm_checkpoint AND queue_freeze_since_at stays set!
      const ansMulti = await env.runtime.answerQuestion(
        runMultiBlk,
        {
          questionId: askedMulti.question.id,
          answerText: 'Yes',
          expectedDecisionVersion: askedMulti.decisionVersion,
        },
        { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
      );
      expect(ansMulti.resumed).toBe(false);
      expect(ansMulti.pauseReason).toBe('confirm_checkpoint');
      const wfStillFrozen = env.db
        .prepare('select queue_freeze_since_at, freeze_epoch from workflow_instances where id = ?')
        .get(runMultiBlk) as { queue_freeze_since_at: string | null; freeze_epoch: number };
      expect(wfStillFrozen.queue_freeze_since_at).not.toBeNull();
      // Now approveCheckpoint (without Hub bridge so outbox remains pending, simulating crash before post-commit delivery!)
      await env.runtime.approveCheckpoint(runMultiBlk, {
        expectedDecisionVersion: ansMulti.decisionVersion,
      });
      await env.runtime.waitForIdle(runMultiBlk);
      const wfUnfrozen = env.db
        .prepare('select queue_freeze_since_at from workflow_instances where id = ?')
        .get(runMultiBlk) as { queue_freeze_since_at: string | null };
      expect(wfUnfrozen.queue_freeze_since_at).toBeNull();
      const unfreezeOutbox = env.db
        .prepare(
          `select action_kind, payload_json, completed_at from orchestrator_post_commit_outbox
           where run_id = ? and action_kind = 'unfreeze_queued_jobs'`,
        )
        .all(runMultiBlk) as Array<{ action_kind: string; payload_json: string; completed_at: string | null }>;
      expect(unfreezeOutbox.length).toBeGreaterThanOrEqual(1);
      expect(JSON.parse(unfreezeOutbox[0]!.payload_json)).toMatchObject({
        expectedFreezeEpoch: wfStillFrozen.freeze_epoch,
      });
      // Post-restart outbox recovery flushes pending unfreeze_queued_jobs cleanly!
      const flushed = flushOrchestratorPostCommitOutbox(env.db, env.hubDb, {
        projectId: env.project.id,
        systemActor: OWNER_ACTOR,
        runId: runMultiBlk,
      });
      expect(flushed.completed).toBeGreaterThanOrEqual(1);

      // 5. R2-13 & AC-09: compactContext preserves remote_worker provenance on compacted handoff
      //    AND marks mixed remote_worker + external_handoff non-handoff compaction_summary as unknown_legacy!
      const runComp = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r2_compact_prov',
        status: 'paused',
        blueprintStatus: 'locked',
      });
      const cm = createContextManager({ db: env.db, writeQueue: createWriteQueue(), repoPath: env.repoPath });
      await cm.appendGeneralEntry({
        runId: runComp,
        nodeId: 'n_rem',
        kind: 'handoff',
        content: 'Remote handoff output '.repeat(120),
        originKind: 'remote_worker',
        originWorkerId: 'wrk_comp_1',
        originJobId: 'wjob_comp_1',
      });
      await cm.appendGeneralEntry({
        runId: runComp,
        nodeId: 'n_rem',
        kind: 'followup',
        content: 'Remote followup text '.repeat(120),
        originKind: 'remote_worker',
        originWorkerId: 'wrk_comp_1',
        originJobId: 'wjob_comp_1',
      });
      await cm.appendGeneralEntry({
        runId: runComp,
        nodeId: 'n_rem',
        kind: 'followup',
        content: 'External handoff followup text '.repeat(120),
        originKind: 'external_handoff',
      });
      // Append 2 recent trailing entries so compactContext keeps them uncompacted and genuinely compacts all 3 earlier untrusted entries!
      await cm.appendGeneralEntry({ runId: runComp, kind: 'constraint', content: 'Recent constraint 1' });
      await cm.appendGeneralEntry({ runId: runComp, kind: 'constraint', content: 'Recent constraint 2' });
      await cm.compactContext(runComp);
      const compactedHandoff = env.db
        .prepare(
          `select id, kind, content, origin_kind, origin_worker_id, origin_job_id
           from task_context_entries where run_id = ? and kind = 'handoff' and node_id is null and status = 'active'`,
        )
        .get(runComp) as
        | {
            id: string;
            kind: string;
            content: string;
            origin_kind: string;
            origin_worker_id: string | null;
            origin_job_id: string | null;
          }
        | undefined;
      expect(compactedHandoff).toBeDefined();
      expect(compactedHandoff!.origin_kind).toBe('remote_worker');
      expect(compactedHandoff!.origin_worker_id).toBe('wrk_comp_1');
      expect(compactedHandoff!.origin_job_id).toBe('wjob_comp_1');

      const compSummary = env.db
        .prepare(
          `select id, kind, content, origin_kind
           from task_context_entries where run_id = ? and kind = 'compaction_summary' and status = 'active'`,
        )
        .get(runComp) as { id: string; kind: string; content: string; origin_kind: string } | undefined;
      expect(compSummary).toBeDefined();
      expect(compSummary!.origin_kind).toBe('unknown_legacy');

      const qComp = await executeOrchestratorQueryStatus({
        hubDb: env.hubDb,
        projectId: env.project.id,
        runId: runComp,
        idempotencyKey: 'r2_comp_prov_0001',
        expectedDecisionVersion: null,
        principal: env.orchCtx.principal,
        surface: 'cli',
        userHome: env.userHome,
        systemActor: OWNER_ACTOR,
      });
      const handoffEnv = qComp.projection.untrustedRemoteOutputs.items.find(
        (x) => x.sourceRef.contextEntryId === compactedHandoff!.id,
      );
      expect(handoffEnv?.origin).toBe('remote_worker');
      expect(handoffEnv?.rawSha256).toBe(
        createHash('sha256').update(Buffer.from(compactedHandoff!.content, 'utf8')).digest('hex'),
      );
      const summaryEnv = qComp.projection.untrustedRemoteOutputs.items.find(
        (x) => x.sourceRef.contextEntryId === compSummary!.id,
      );
      expect(summaryEnv?.origin).toBe('unknown_legacy');
      expect(summaryEnv?.rawSha256).toBe(
        createHash('sha256').update(Buffer.from(compSummary!.content, 'utf8')).digest('hex'),
      );

      // 6. R2-S1: Single oversized blueprint.current (> 300 KiB multibyte UTF-8) STILL fits strictly <= 256 KiB JSON!
      const runHugeBp = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r2_huge_bp',
        status: 'paused',
        blueprintStatus: 'review',
      });
      const hugeBp = {
        summary: '超大蓝图摘要🔥'.repeat(15_000),
        nodes: Array.from({ length: 80 }, (_, idx) => ({
          id: `n_huge_${idx}`,
          name: `超大节点_${idx}_`.repeat(40),
          roleId: 'coder',
          reason: '详细规划理由🚀'.repeat(40),
        })),
      };
      env.db
        .prepare(`update workflow_instances set blueprint_json = ? where id = ?`)
        .run(JSON.stringify(hugeBp), runHugeBp);
      const qHuge = await executeOrchestratorQueryStatus({
        hubDb: env.hubDb,
        projectId: env.project.id,
        runId: runHugeBp,
        idempotencyKey: 'r2_huge_bp_00001',
        expectedDecisionVersion: null,
        principal: env.orchCtx.principal,
        surface: 'cli',
        userHome: env.userHome,
        systemActor: OWNER_ACTOR,
      });
      const hugeLedger = env.db
        .prepare(`select accepted_response_json from orchestrator_command_ledger where command_id = ?`)
        .get(qHuge.commandId) as { accepted_response_json: string };
      expect(Buffer.byteLength(hugeLedger.accepted_response_json, 'utf8')).toBeLessThanOrEqual(
        ORCHESTRATOR_QUERY_LEDGER_MAX_JSON_BYTES,
      );
    } finally {
      await env.cleanup();
    }
  });

  it('closes R2-07/08/09/10 & AC-03: uncaught launchBackground.catch with orthogonal question, planning role failure closes questions, late pause loses ownership, and failover question barrier prevents second provider call', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tekon-m4g2-r2-barriers-'));
    const repoPath = join(root, 'repo');
    const userHome = join(root, 'home');
    execFileSync('git', ['init', '-b', 'main', repoPath], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoPath, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repoPath, 'config', 'user.name', 'Test User']);
    writeFileSync(join(repoPath, 'README.md'), '# Barriers\n', 'utf8');
    execFileSync('git', ['-C', repoPath, 'add', '.']);
    execFileSync('git', ['-C', repoPath, 'commit', '-m', 'init'], { stdio: 'ignore' });

    const db = openTekonDatabase({ filename: join(repoPath, '.tekon', 'tekon.sqlite') });
    migrateDatabase(db);
    const writeQueue = createWriteQueue();
    const hubDb = openHubDatabase({ userHome });
    const project = addHubProject(hubDb, { repoPath, name: 'BarrierProj' });
    const issuedOrch = issueOrchestratorPrincipal(hubDb, {
      label: 'orch-barrier',
      projectIds: [project.id],
      ttlDays: 7,
      issuer: OWNER_ACTOR,
    });
    const orchCtx: OrchestratorCommandExecContext = {
      principal: issuedOrch.principal,
      projectId: project.id,
      surface: 'cli',
      hubDb,
      userHome,
      systemActor: OWNER_ACTOR,
    };

    const eventBus = createSessionEventBus();
    const emittedEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    eventBus.subscribeAll((ev) => {
      emittedEvents.push({ type: ev.type, payload: (ev.payload ?? {}) as Record<string, unknown> });
    });

    // 1) R2-08 & R2-10: Deterministic uncaught throw OUTSIDE runDynamicPlanning's inner try/catch via resolver.resolve()!
    //    Wait on a deterministic barrier inside discovery.getSnapshot() so we can submit orthogonal askHuman
    //    while blueprint_status = 'planning', then throw from resolver.resolve() -> launchBackground.catch MUST run,
    //    transition Run to failed + blueprint_status = 'failed', AND close open question to 'cancelled'!
    let hitPlanResolveBarrier!: () => void;
    const planAtBarrier = new Promise<void>((r) => {
      hitPlanResolveBarrier = r;
    });
    let releasePlanBarrier!: () => void;
    const planGate = new Promise<void>((r) => {
      releasePlanBarrier = r;
    });
    let throwInResolve = false;
    let planBarrierArmed = true;
    let planSnapCalls = 0;

    const barrierResolver: ProviderAdapterResolver = {
      has: () => true,
      listDrivers: () => ['claude-code', 'codex'],
      resolve(driver) {
        return {
          driver,
          adapter: {
            name: driver,
            async runAgent() {
              return { provider: driver as 'claude-code', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: '{"summary":"ok","nodes":[{"id":"n1","name":"S1","roleId":"coder"}]}' };
            },
          },
        };
      },
    };
    const barrierDiscovery = {
      async getSnapshot(): Promise<AgentDiscoverySnapshot> {
        planSnapCalls += 1;
        // Call #1 is inside resolveRoleExecutionSpec; call #2 is AFTER planning_generation is claimed and
        // OUTSIDE the attempt try/catch -> throwing here goes straight into launchBackground().catch()!
        if (planBarrierArmed && planSnapCalls >= 2) {
          planBarrierArmed = false;
          hitPlanResolveBarrier();
          await planGate;
          if (throwInResolve) {
            throw new Error('UNCAUGHT_OUTER_PLANNING_CRASH');
          }
        }
        return {
          probedAt: new Date().toISOString(),
          agents: [
            { id: 'claude-code', name: 'Claude', iconKey: 'claude-code', status: 'ready', models: ['claude-sonnet-4-6'], efforts: ['default'], capabilities: ['code_edit', 'shell'], source: 'built-in' },
            { id: 'codex', name: 'Codex', iconKey: 'codex', status: 'ready', models: ['gpt-5.4'], efforts: ['default'], capabilities: ['code_edit', 'shell'], source: 'built-in' },
          ],
        };
      },
      async refresh(): Promise<AgentDiscoverySnapshot> {
        return this.getSnapshot();
      },
    };

    const rtPlanCrash = createWorkbenchRuntime({
      db,
      writeQueue,
      repoPath,
      builtInRolesDir: BUILTIN_ROLES_DIR,
      builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
      userHome,
      discovery: barrierDiscovery,
      resolver: barrierResolver,
      eventBus,
    });

    try {
      const dynOrtho = await rtPlanCrash.createTask({
        mode: 'dynamic',
        prompt: 'Test uncaught launchBackground.catch during orthogonal question',
      });
      await planAtBarrier;
      const askedOrtho = await rtPlanCrash.orchestratorAskHuman(orchCtx, {
        runId: dynOrtho.runId,
        idempotencyKey: 'r2_ortho_crash_01',
        expectedDecisionVersion: rtPlanCrash.getTaskDetail(dynOrtho.runId).decisionVersion,
        questionText: 'Orthogonal question while planning',
      });
      expect(askedOrtho.pauseReason).toBe('awaiting_human_answer');
      // Now arm outer resolver.resolve() crash and release barrier -> enters launchBackground().catch()!
      throwInResolve = true;
      releasePlanBarrier();
      await rtPlanCrash.waitForIdle(dynOrtho.runId);
      const wfOrtho = db
        .prepare('select status, pause_reason, blueprint_status from workflow_instances where id = ?')
        .get(dynOrtho.runId) as { status: string; pause_reason: string | null; blueprint_status: string | null };
      expect(wfOrtho.status).toBe('failed');
      expect(wfOrtho.blueprint_status).toBe('failed');
      expect(wfOrtho.pause_reason).toBeNull();
      const qOrtho = db
        .prepare('select status from run_questions where id = ?')
        .get(askedOrtho.question.id) as { status: string };
      expect(qOrtho.status).toBe('cancelled');

      // 2) R2-08: Planning role resolution failure (invalid defaultOrchestrator during replan) atomically closes open questions!
      throwInResolve = false;
      const dynNoRole = await rtPlanCrash.createTask({
        mode: 'dynamic',
        prompt: 'Test missing planner role closes question',
      });
      await rtPlanCrash.waitForIdle(dynNoRole.runId);
      const cmPref = createContextManager({ db, writeQueue, repoPath });
      await cmPref.updatePreferences({ defaultOrchestrator: 'nonexistent-orch-role-r2' });
      const nowIso = new Date().toISOString();
      db.prepare(
        `insert into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, created_at, updated_at)
         values ('q_role_fail', ?, ?, 'orchestrator', 'Will role failure close me?', '[]', 'open', ?, ?)`,
      ).run(dynNoRole.runId, orchCtx.principal.id, nowIso, nowIso);
      await rtPlanCrash.replanBlueprint(dynNoRole.runId, 'trigger missing role');
      await rtPlanCrash.waitForIdle(dynNoRole.runId);
      const qRoleFailRow = db
        .prepare('select status from run_questions where id = ?')
        .get('q_role_fail') as { status: string };
      expect(qRoleFailRow.status).toBe('cancelled');
      await cmPref.updatePreferences({ defaultOrchestrator: 'orchestrator' });
    } finally {
      await rtPlanCrash.shutdown();
    }

    // 3) R2-07 & R2-09:
    //    (a) R2-09: Failover prep window — question submitted right after `workbench.failover.switched` event
    //        (after pendingFailoverCommit DB/audit/event) BEFORE second provider runs ->
    //        second provider MUST NEVER be called, reservation released, node restored!
    //    (b) R2-07: Late pause callback after ownership/pause-intent moved -> MUST NOT overwrite Run status or emit stale node/status!
    let primaryCalls = 0;
    let fallbackCalls = 0;
    let failoverRunId = '';
    const failoverBus = createSessionEventBus();
    failoverBus.subscribeAll((ev) => {
      if (
        ev.type === 'node/status' &&
        (ev.payload as Record<string, unknown>)?.driver === 'codex' &&
        failoverRunId
      ) {
        // Inject open human question right in the window AFTER pendingFailoverCommit & BEFORE activeAdapter.runAgent('codex')!
        const ts = new Date().toISOString();
        db.prepare(
          `insert or ignore into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, created_at, updated_at)
           values ('q_failover_window', ?, ?, 'orchestrator', 'Stop before fallback call!', '[]', 'open', ?, ?)`,
        ).run(failoverRunId, orchCtx.principal.id, ts, ts);
      }
    });

    let releaseLatePause!: () => void;
    let latePauseStartedResolve!: () => void;
    const latePauseStarted = new Promise<void>((r) => {
      latePauseStartedResolve = r;
    });
    const failoverAndLatePauseResolver = createProviderAdapterResolver({
      repoPath,
      defaultDriver: 'claude-code',
      adapters: {
        'claude-code': {
          name: 'claude-code',
          async runAgent(inp) {
            if (inp.runContext.runId === failoverRunId) {
              primaryCalls += 1;
              return {
                provider: 'claude-code',
                exitCode: 1,
                durationMs: 10,
                outputFiles: [],
                diagnostic: { code: 'unclassified', message: 'HTTP 401 unauthorized invalid api key' },
              };
            }
            latePauseStartedResolve();
            await new Promise<void>((r) => {
              releaseLatePause = r;
            });
            return { provider: 'claude-code', exitCode: null, durationMs: 10, outputFiles: [], cancelled: true };
          },
        },
        codex: {
          name: 'codex',
          async runAgent(inp) {
            if (inp.runContext.runId === failoverRunId) {
              fallbackCalls += 1;
              return { provider: 'codex', exitCode: 0, durationMs: 10, outputFiles: [], assistantText: 'SHOULD NOT RUN' };
            }
            latePauseStartedResolve();
            await new Promise<void>((r) => {
              releaseLatePause = r;
            });
            return { provider: 'codex', exitCode: null, durationMs: 10, outputFiles: [], cancelled: true };
          },
        },
      },
    });
    const rtFailover = createWorkbenchRuntime({
      db,
      writeQueue,
      repoPath,
      builtInRolesDir: BUILTIN_ROLES_DIR,
      builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
      userHome,
      discovery: {
        async getSnapshot(): Promise<AgentDiscoverySnapshot> {
          return {
            probedAt: new Date().toISOString(),
            agents: [
              { id: 'claude-code', name: 'Claude', iconKey: 'claude-code', status: 'ready', models: ['claude-sonnet-4-6'], efforts: ['default'], capabilities: ['code_edit', 'shell'], source: 'built-in' },
              { id: 'codex', name: 'Codex', iconKey: 'codex', status: 'ready', models: ['gpt-5.4'], efforts: ['default'], capabilities: ['code_edit', 'shell'], source: 'built-in' },
            ],
          };
        },
        async refresh() {
          return this.getSnapshot();
        },
      },
      resolver: failoverAndLatePauseResolver,
      eventBus: failoverBus,
      failoverBackoffBaseMs: 5,
    });

    try {
      saveRoleConfig(
        {
          repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome,
        },
        {
          id: 'r2-failover-role',
          name: 'Failover Role',
          description: 'Failover test role',
          category: 'general',
          driver: 'claude-code',
          model: 'claude-sonnet-4-6',
          effort: 'default',
          systemPrompt: 'Work',
          fallbackPolicy: 'cross_provider',
          fallbackOnAuthError: true,
          fallbacks: [{ driver: 'codex', model: 'gpt-5.4', effort: 'default' }],
        },
      );
      failoverRunId = seedDynamicRun(db, project.id, repoPath, {
        runId: 'run_r2_failover_guard',
        status: 'paused',
        blueprintStatus: 'review',
      });
      const foNow = new Date().toISOString();
      db.prepare(
        `insert or ignore into workspaces (id, root, created_at)
         values ('ws_r2_fo', ?, ?)`,
      ).run(repoPath, foNow);
      db.prepare(
        `insert into sessions (id, workspace_id, run_id, title, status, profile, created_at, updated_at)
         values ('sess_r2_failover', 'ws_r2_fo', ?, 'Failover Session', 'active', 'workbench', ?, ?)`,
      ).run(failoverRunId, foNow, foNow);
      db.prepare(
        `update workflow_instances set pause_reason = 'blueprint_review', blueprint_json = ? where id = ?`,
      ).run(
        JSON.stringify({
          summary: 'Failover test',
          nodes: [{ id: 'n_fo', name: 'FO', roleId: 'r2-failover-role' }],
        }),
        failoverRunId,
      );
      await rtFailover.confirmBlueprint(failoverRunId, { expectedDecisionVersion: 1 });
      await rtFailover.waitForIdle(failoverRunId);
      expect(primaryCalls).toBe(1);
      expect(fallbackCalls).toBe(0);
      const resLeft = db
        .prepare('select count(*) as c from run_budget_reservations where run_id = ?')
        .get(failoverRunId) as { c: number };
      expect(resLeft.c).toBe(0);
      const wfFo = db
        .prepare('select status, pause_reason, decision_version from workflow_instances where id = ?')
        .get(failoverRunId) as { status: string; pause_reason: string | null; decision_version: number };
      expect(wfFo.status).toBe('paused');
      expect(wfFo.pause_reason).toBe('awaiting_human_answer');

      // R3-05: Answer the blocking question -> resume executes fallback (`codex`) ONCE (never re-invoking primary),
      // settles EXACTLY 1 failover reassignment unit in `run_budget_events`, and clears `pendingFailoverReassign`!
      const ansFo = await rtFailover.answerQuestion(
        failoverRunId,
        {
          questionId: 'q_failover_window',
          answerText: 'Proceed with fallback',
          expectedDecisionVersion: wfFo.decision_version,
        },
        { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
      );
      expect(ansFo.resumed).toBe(true);
      await rtFailover.waitForIdle(failoverRunId);
      expect(primaryCalls).toBe(1);
      expect(fallbackCalls).toBe(1);
      const foBudgetRows = db
        .prepare(
          `select source, reassignment_units from run_budget_events where run_id = ? and source = 'failover'`,
        )
        .all(failoverRunId) as Array<{ source: string; reassignment_units: number }>;
      expect(foBudgetRows).toHaveLength(1);
      expect(foBudgetRows[0]!.reassignment_units).toBe(1);
      const fbStateAfterFo = db
        .prepare('select fallback_state_json from nodes where run_id = ?')
        .get(failoverRunId) as { fallback_state_json: string | null };
      expect(JSON.parse(fbStateAfterFo.fallback_state_json ?? '{}').pendingFailoverReassign).toBeUndefined();

      // R2-07: Late pause callback after node generation/ownership already moved MUST NOT overwrite workflow_instances!
      const lateRunId = seedDynamicRun(db, project.id, repoPath, {
        runId: 'run_r2_late_pause_owner',
        status: 'paused',
        blueprintStatus: 'review',
      });
      db.prepare(
        `update workflow_instances set pause_reason = 'blueprint_review', blueprint_json = ? where id = ?`,
      ).run(
        JSON.stringify({
          summary: 'Late pause owner test',
          nodes: [{ id: 'n_lp', name: 'LP', roleId: 'r2-failover-role' }],
        }),
        lateRunId,
      );
      await rtFailover.confirmBlueprint(lateRunId, { expectedDecisionVersion: 1 });
      await latePauseStarted;
      const pausePromise = rtFailover.pauseTask(lateRunId);
      // Wait one microtask so pauseTask has set user_pause_active=1 & aborted signal, then simulate concurrent
      // ownership transfer / generation bump + resume BEFORE old provider finishes!
      await new Promise((r) => setImmediate(r));
      db.prepare(
        `update nodes set attempt_generation = attempt_generation + 1, active_owner_id = 'att_newer_gen' where run_id = ?`,
      ).run(lateRunId);
      db.prepare(
        `update workflow_instances set status = 'running', pause_reason = null, user_pause_active = 0 where id = ?`,
      ).run(lateRunId);
      releaseLatePause();
      await pausePromise;
      const wfLate = db
        .prepare('select status, pause_reason from workflow_instances where id = ?')
        .get(lateRunId) as { status: string; pause_reason: string | null };
      expect(wfLate.status).toBe('running');
      expect(wfLate.pause_reason).toBeNull();
    } finally {
      await rtFailover.shutdown();
      db.close();
      hubDb.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('closes R3-01..R3-09 & R3-S1: cross-epoch freeze convergence, node retry unfreeze, paused dynamic planning resume, exhausted budget precheck, provider-initiated cancel, failNode ownership fence, mixed/partial compaction provenance, and 256KiB hard completeness flags', async () => {
    const env = setupTestWorkspace();
    const now = new Date().toISOString();
    const wsId = getProjectWorkspaceDbId(env.db);
    try {
      // 1. R3-01: Cross-freeze-epoch convergence (epoch 1 delayed unfreeze + epoch 2 takeover + epoch 2 unfreeze)
      const runEp = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r3_cross_epoch',
        status: 'paused',
        blueprintStatus: 'locked',
      });
      const { job: epJob } = enqueueEngineWorkerJob(env.hubDb, {
        projectId: env.project.id,
        workspaceDbId: wsId,
        runId: runEp,
        nodeId: 'n_ep',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        placement: { mode: 'prefer' },
        requiresWrite: false,
        payload: { prompt: 'cross epoch', driver: 'mock', model: 'mock-default' },
        actor: OWNER_ACTOR,
      });
      commitEngineWorkerJobAnchor(env.hubDb, { jobId: epJob.id, attempt: 1 });
      // Round 1 freeze (epoch 1)
      freezeQueuedWorkerJobsForRun(env.hubDb, {
        projectId: env.project.id,
        runId: runEp,
        freezeEpoch: 1,
        workspaceDbId: wsId,
      });
      const ttlAfterEp1 = (
        env.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(epJob.id) as {
          queue_ttl_remaining_ms: number | null;
        }
      ).queue_ttl_remaining_ms;
      expect(ttlAfterEp1).not.toBeNull();
      // Simulate Round 1 unfreeze outbox delayed while Round 2 (epoch 2) freezes!
      env.db
        .prepare('update workflow_instances set freeze_epoch = 2, queue_freeze_since_at = ? where id = ?')
        .run(now, runEp);
      enqueueOrchestratorOutboxInTx(env.db, {
        dedupKey: 'delayed_unfreeze_ep1',
        commandId: 'cmd_ep1',
        runId: runEp,
        actionKind: 'unfreeze_queued_jobs',
        payload: { expectedFreezeEpoch: 1 },
        nowIso: now,
      });
      // Delayed epoch 1 unfreeze sees epoch mismatch -> skipped cleanly; Round 2 freeze adopts job preserving exact TTL!
      flushOrchestratorPostCommitOutbox(env.db, env.hubDb, {
        projectId: env.project.id,
        systemActor: OWNER_ACTOR,
        runId: runEp,
      });
      freezeQueuedWorkerJobsForRun(env.hubDb, {
        projectId: env.project.id,
        runId: runEp,
        freezeEpoch: 2,
        workspaceDbId: wsId,
      });
      const attEp2 = env.hubDb
        .prepare('select frozen_in_epoch from hub_worker_job_attempts where job_id = ? and attempt = 1')
        .get(epJob.id) as { frozen_in_epoch: number | null };
      expect(attEp2.frozen_in_epoch).toBe(2);
      const ttlAfterEp2 = (
        env.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(epJob.id) as {
          queue_ttl_remaining_ms: number | null;
        }
      ).queue_ttl_remaining_ms;
      expect(ttlAfterEp2).toBe(ttlAfterEp1);
      // Round 2 unfreezes cleanly -> job is no longer frozen!
      const unfrozenEp2 = unfreezeQueuedWorkerJobsForRun(env.hubDb, {
        projectId: env.project.id,
        runId: runEp,
        freezeEpoch: 2,
        workspaceDbId: wsId,
      });
      expect(unfrozenEp2).toEqual([epJob.id]);
      const jobAfterEp2Unfreeze = env.hubDb
        .prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(epJob.id) as { queue_ttl_remaining_ms: number | null };
      expect(jobAfterEp2Unfreeze.queue_ttl_remaining_ms).toBeNull();

      // 2. R3-02: Node retry clearing last blocker after question answered atomically clears queue_freeze_since_at & unfreezes Hub job!
      const runRetryUnfrz = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r3_retry_unfrz',
        status: 'paused',
        blueprintStatus: 'locked',
        budget: { maxAttempts: 10, maxReassignments: 5 },
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, name, role, status, pause_reason, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, created_at, updated_at)
           values ('n_ru_1', ?, 'RU1', 'coder', 'paused', 'worker_attention', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?)`,
        )
        .run(runRetryUnfrz, now, now);
      env.db
        .prepare(
          `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, model, placement_kind, diagnostic_code, started_at, completed_at)
           values ('att_ru_1', ?, 'n_ru_1', 'node', 'coder', 1, 'failed', 'mock', 'mock-default', 'local', 'rate-limited', ?, ?)`,
        )
        .run(runRetryUnfrz, now, now);
      const { job: sibFrozenJob } = enqueueEngineWorkerJob(env.hubDb, {
        projectId: env.project.id,
        workspaceDbId: wsId,
        runId: runRetryUnfrz,
        nodeId: 'n_ru_sib',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        placement: { mode: 'prefer' },
        requiresWrite: false,
        payload: { prompt: 'sib frozen', driver: 'mock', model: 'mock-default' },
        actor: OWNER_ACTOR,
      });
      commitEngineWorkerJobAnchor(env.hubDb, { jobId: sibFrozenJob.id, attempt: 1 });
      env.db
        .prepare(
          `update workflow_instances set pause_reason = 'worker_attention', freeze_epoch = 4, queue_freeze_since_at = ? where id = ?`,
        )
        .run(now, runRetryUnfrz);
      freezeQueuedWorkerJobsForRun(env.hubDb, {
        projectId: env.project.id,
        runId: runRetryUnfrz,
        freezeEpoch: 4,
        workspaceDbId: wsId,
      });
      const askRu = await env.runtime.orchestratorAskHuman(env.orchCtx, {
        runId: runRetryUnfrz,
        idempotencyKey: 'r3_ru_ask_0001',
        expectedDecisionVersion: 1,
        questionText: 'Answer first, then retry node',
      });
      const ansRu = await env.runtime.answerQuestion(
        runRetryUnfrz,
        { questionId: askRu.question.id, answerText: 'OK', expectedDecisionVersion: askRu.decisionVersion },
        { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
      );
      expect(ansRu.resumed).toBe(false);
      // Orchestrator retry clears last blocker -> atomically clears queue_freeze_since_at & flushes unfreeze_queued_jobs to Hub!
      await env.runtime.orchestratorRetryNode(env.orchCtx, {
        runId: runRetryUnfrz,
        nodeId: 'n_ru_1',
        idempotencyKey: 'r3_ru_retry_0001',
        expectedDecisionVersion: ansRu.decisionVersion,
        expectedAttemptGeneration: 1,
      });
      await env.runtime.waitForIdle(runRetryUnfrz);
      expect(
        (env.db.prepare('select queue_freeze_since_at from workflow_instances where id = ?').get(runRetryUnfrz) as { queue_freeze_since_at: string | null }).queue_freeze_since_at,
      ).toBeNull();
      expect(
        (env.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(sibFrozenJob.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms,
      ).toBeNull();

      // 3. R3-04: Exhausted maxAttempts / maxTokens / maxCostUsd rejects preference-retry BEFORE billing reassignment!
      for (const bCase of [
        { id: 'run_r3_b_att', budget: { maxAttempts: 1, maxReassignments: 5 }, tokens: 10, cost: 0.01 },
        { id: 'run_r3_b_tok', budget: { maxAttempts: 10, maxTokens: 100, maxReassignments: 5 }, tokens: 100, cost: 0.01 },
        { id: 'run_r3_b_cost', budget: { maxAttempts: 10, maxCostUsd: 0.5, maxReassignments: 5 }, tokens: 10, cost: 0.5 },
      ]) {
        seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: bCase.id,
          status: 'failed',
          blueprintStatus: 'locked',
          budget: bCase.budget,
        });
        env.db
          .prepare(
            `insert into nodes (id, run_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, created_at, updated_at)
             values (?, ?, 'B', 'coder', 'failed', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?)`,
          )
          .run(`n_${bCase.id}`, bCase.id, now, now);
        env.db
          .prepare(
            `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, model, placement_kind, diagnostic_code, started_at, completed_at)
             values (?, ?, ?, 'node', 'coder', 1, 'failed', 'mock', 'mock-default', 'local', 'rate-limited', ?, ?)`,
          )
          .run(`att_${bCase.id}`, bCase.id, `n_${bCase.id}`, now, now);
        env.db
          .prepare(
            `insert into run_budget_events (idempotency_key, run_id, source, attempt_units, reassignment_units, tokens, cost_usd, cost_known, tokens_known, identity_json, reservation_id, reservation_origin_version, resolved_unknown_tokens, resolved_unknown_cost, reserved_driver, reserved_model, created_at)
             values (?, ?, 'local_invocation', 1, 0, ?, ?, 1, 1, '{}', null, 14, 0, 0, 'mock', 'mock-default', ?)`,
          )
          .run(`ev_${bCase.id}`, bCase.id, bCase.tokens, bCase.cost, now);
        await expect(
          env.runtime.orchestratorRetryNode(env.orchCtx, {
            runId: bCase.id,
            nodeId: `n_${bCase.id}`,
            idempotencyKey: `key_${bCase.id}`,
            expectedDecisionVersion: 1,
            expectedAttemptGeneration: 1,
            overridePlacement: { mode: 'prefer', preferredLabels: ['gpu'] },
          }),
        ).rejects.toMatchObject({ code: 'RUN_BUDGET_EXCEEDED', httpStatus: 409 });
        // Verify ZERO reassignment billed AND attempt_generation unchanged!
        const rEvs = env.db
          .prepare(`select count(*) as c from run_budget_events where run_id = ? and source = 'orchestrator_reassign'`)
          .get(bCase.id) as { c: number };
        expect(rEvs.c).toBe(0);
        const nGen = env.db
          .prepare('select attempt_generation from nodes where id = ?')
          .get(`n_${bCase.id}`) as { attempt_generation: number };
        expect(nGen.attempt_generation).toBe(1);
      }

      // 4. R3-09: Compaction provenance over mixed (local + remote_worker -> unknown_legacy) AND
      //    partial worker/job attribution (two remote_worker rows where one has null workerId -> workerId=null!)
      const runMix = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r3_comp_mix',
        status: 'paused',
        blueprintStatus: 'locked',
      });
      const cm3 = createContextManager({ db: env.db, writeQueue: createWriteQueue(), repoPath: env.repoPath });
      await cm3.appendGeneralEntry({ runId: runMix, kind: 'followup', content: 'Local note '.repeat(80), originKind: 'local' });
      await cm3.appendGeneralEntry({
        runId: runMix,
        kind: 'followup',
        content: 'Remote note '.repeat(80),
        originKind: 'remote_worker',
        originWorkerId: 'w_only_1',
        originJobId: 'j_only_1',
      });
      await cm3.appendGeneralEntry({
        runId: runMix,
        nodeId: 'n_h',
        kind: 'handoff',
        content: 'Remote handoff with worker '.repeat(80),
        originKind: 'remote_worker',
        originWorkerId: 'w_only_1',
        originJobId: 'j_only_1',
      });
      await cm3.appendGeneralEntry({
        runId: runMix,
        nodeId: 'n_h',
        kind: 'handoff',
        content: 'Remote handoff missing worker '.repeat(80),
        originKind: 'remote_worker',
      });
      await cm3.appendGeneralEntry({ runId: runMix, kind: 'constraint', content: 'Tail 1' });
      await cm3.appendGeneralEntry({ runId: runMix, kind: 'constraint', content: 'Tail 2' });
      await cm3.compactContext(runMix);
      const mixSum = env.db
        .prepare(`select origin_kind, origin_worker_id, origin_job_id from task_context_entries where run_id = ? and kind = 'compaction_summary' and status = 'active'`)
        .get(runMix) as { origin_kind: string; origin_worker_id: string | null; origin_job_id: string | null };
      expect(mixSum.origin_kind).toBe('unknown_legacy');
      expect(mixSum.origin_worker_id).toBeNull();
      expect(mixSum.origin_job_id).toBeNull();
      const partialHandoff = env.db
        .prepare(`select origin_kind, origin_worker_id, origin_job_id from task_context_entries where run_id = ? and kind = 'handoff' and node_id is null and status = 'active'`)
        .get(runMix) as { origin_kind: string; origin_worker_id: string | null; origin_job_id: string | null };
      expect(partialHandoff.origin_kind).toBe('unknown_legacy');
      expect(partialHandoff.origin_worker_id).toBeNull();
      expect(partialHandoff.origin_job_id).toBeNull();

      // 5. R3-S1: Huge blueprint + 400 nodes + multibyte text enforces <= 256 KiB AND sets explicit completeness flags!
      const runCap = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r3_cap_flags',
        status: 'paused',
        blueprintStatus: 'locked',
      });
      for (let i = 0; i < 420; i++) {
        env.db
          .prepare(
            `insert into nodes (id, run_id, name, role, status, workspace, gates, dependencies, node_order, placement_json, created_at, updated_at)
             values (?, ?, ?, 'coder', 'passed', 'none', '[]', '[]', ?, ?, ?, ?)`,
          )
          .run(
            `n_cap_${i}`,
            runCap,
            `节点标题🚀_${i}_${'多字节内容'.repeat(30)}`,
            i + 1,
            JSON.stringify({ mode: 'prefer', preferredLabels: Array.from({ length: 10 }, (_, k) => `lbl_${i}_${k}`) }),
            now,
            now,
          );
      }
      const qCap = await executeOrchestratorQueryStatus({
        hubDb: env.hubDb,
        projectId: env.project.id,
        runId: runCap,
        idempotencyKey: 'r3_cap_flags_0001',
        expectedDecisionVersion: null,
        principal: env.orchCtx.principal,
        surface: 'cli',
        userHome: env.userHome,
        systemActor: OWNER_ACTOR,
      });
      const capLedger = env.db
        .prepare('select accepted_response_json from orchestrator_command_ledger where command_id = ?')
        .get(qCap.commandId) as { accepted_response_json: string };
      expect(Buffer.byteLength(capLedger.accepted_response_json, 'utf8')).toBeLessThanOrEqual(
        ORCHESTRATOR_QUERY_LEDGER_MAX_JSON_BYTES,
      );
      expect(qCap.projection.nodesTotalCount).toBe(420);
      expect(qCap.projection.nodesTruncated).toBe(true);
      expect(qCap.projection.nodes.length).toBeLessThan(420);

      // 6. R3-03 + R3-06 + R3-08: Dedicated runtime for (a) paused dynamic planning resumed after question answer AND expiry,
      //    (b) provider-initiated `cancelled: true` closing open questions in both planning & node execution,
      //    and (c) late `failNode` losing ownership emitting ZERO stale node/workflow failure events!
      let modeForProvider: 'plan_ok' | 'provider_cancel' | 'late_fail' = 'plan_ok';
      let lateFailStartedResolve!: () => void;
      const lateFailStarted = new Promise<void>((r) => {
        lateFailStartedResolve = r;
      });
      let releaseLateFail!: () => void;
      const lateFailGate = new Promise<void>((r) => {
        releaseLateFail = r;
      });
      const r3Bus = createSessionEventBus();
      const r3Events: Array<{ type: string; payload: Record<string, unknown> }> = [];
      r3Bus.subscribeAll((ev) => {
        r3Events.push({ type: ev.type, payload: (ev.payload ?? {}) as Record<string, unknown> });
      });
      const r3MockAdapter = {
        name: 'mock',
        async runAgent(inp: { roleConfig: { role: string } }) {
          if (modeForProvider === 'provider_cancel') {
            return { provider: 'mock' as const, exitCode: null, durationMs: 5, outputFiles: [], cancelled: true };
          }
          if (modeForProvider === 'late_fail') {
            lateFailStartedResolve();
            await lateFailGate;
            return {
              provider: 'mock' as const,
              exitCode: 1,
              durationMs: 5,
              outputFiles: [],
              diagnostic: { code: 'unclassified' as const, message: 'LATE_STALE_FAIL' },
            };
          }
          if (inp.roleConfig.role === 'orchestrator') {
            return {
              provider: 'mock' as const,
              exitCode: 0,
              durationMs: 5,
              outputFiles: [],
              assistantText: '{"summary":"Resumed plan","nodes":[{"id":"np1","name":"P1","roleId":"coder"}]}',
            };
          }
          return { provider: 'mock' as const, exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'done' };
        },
      };
      const r3Rt = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        eventBus: r3Bus,
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(driver) {
            return { driver, adapter: { ...r3MockAdapter, name: driver } };
          },
        } as ProviderAdapterResolver,
      });
      try {
        // 6a. R3-03: Dynamic planning paused + open question -> clear user_pause (stays paused at awaiting_human_answer,
        //     NO planner running) -> answer question -> wakes runDynamicPlanning and enters `blueprint_review`!
        const runPlanRes = seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: 'run_r3_plan_resume_ans',
          status: 'paused',
          blueprintStatus: 'planning',
        });
        env.db
          .prepare(`update workflow_instances set user_pause_active = 1, pause_reason = 'user_pause' where id = ?`)
          .run(runPlanRes);
        const qPlanAns = await r3Rt.orchestratorAskHuman(env.orchCtx, {
          runId: runPlanRes,
          idempotencyKey: 'r3_plan_ask_0001',
          expectedDecisionVersion: 1,
          questionText: 'Approve planning?',
        });
        await r3Rt.resumeTask(runPlanRes, { resumeMode: 'clear_user_pause', expectedDecisionVersion: qPlanAns.decisionVersion });
        const dvAfterClr = r3Rt.getTaskDetail(runPlanRes).decisionVersion;
        expect(r3Rt.getTaskDetail(runPlanRes).pauseReason).toBe('awaiting_human_answer');
        const ansPlan = await r3Rt.answerQuestion(
          runPlanRes,
          { questionId: qPlanAns.question.id, answerText: 'Go ahead', expectedDecisionVersion: dvAfterClr },
          { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
        );
        expect(ansPlan.resumed).toBe(true);
        await r3Rt.waitForIdle(runPlanRes);
        const afterPlanAns = r3Rt.getTaskDetail(runPlanRes);
        expect(afterPlanAns.blueprintStatus).toBe('review');
        expect(afterPlanAns.pauseReason).toBe('blueprint_review');

        // 6b. R3-03 natural expiry path: dynamic planning paused at awaiting_human_answer with no active planner ->
        //     sweepExpiredRunQuestions wakes runDynamicPlanning and reaches `blueprint_review`!
        const runPlanExp = seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: 'run_r3_plan_resume_exp',
          status: 'paused',
          blueprintStatus: 'planning',
        });
        env.db
          .prepare(`update workflow_instances set pause_reason = 'awaiting_human_answer' where id = ?`)
          .run(runPlanExp);
        env.db
          .prepare(
            `insert into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, expires_at, created_at, updated_at)
             values ('q_r3_plan_exp', ?, ?, 'orchestrator', 'Expire planning q', '[]', 'open', ?, ?, ?)`,
          )
          .run(runPlanExp, env.orchCtx.principal.id, new Date(Date.now() - 500).toISOString(), now, now);
        await r3Rt.sweepExpiredRunQuestions(runPlanExp);
        await r3Rt.waitForIdle(runPlanExp);
        expect(r3Rt.getTaskDetail(runPlanExp).blueprintStatus).toBe('review');

        // 6c. R3-06: Provider-initiated `cancelled: true` during dynamic planning closes open questions & bumps decision_version!
        modeForProvider = 'provider_cancel';
        const runProvCancPlan = seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: 'run_r3_provcanc_plan',
          status: 'paused',
          blueprintStatus: 'planning',
        });
        env.db
          .prepare(`update workflow_instances set pause_reason = 'user_pause', user_pause_active = 1 where id = ?`)
          .run(runProvCancPlan);
        env.db
          .prepare(
            `insert into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, created_at, updated_at)
             values ('q_r3_pc_plan', ?, ?, 'orchestrator', 'Open during provider cancel', '[]', 'open', ?, ?)`,
          )
          .run(runProvCancPlan, env.orchCtx.principal.id, now, now);
        // Directly wake planning with provider returning cancelled: true
        env.db
          .prepare(`update workflow_instances set status = 'running', pause_reason = null, user_pause_active = 0 where id = ?`)
          .run(runProvCancPlan);
        // Trigger replanBlueprint by setting blueprint_status='failed' first
        env.db.prepare(`update workflow_instances set blueprint_status = 'failed' where id = ?`).run(runProvCancPlan);
        const dvBeforePlanCanc = r3Rt.getTaskDetail(runProvCancPlan).decisionVersion;
        await r3Rt.replanBlueprint(runProvCancPlan, 'provider cancels');
        await r3Rt.waitForIdle(runProvCancPlan);
        expect(
          (env.db.prepare('select status from workflow_instances where id = ?').get(runProvCancPlan) as { status: string }).status,
        ).toBe('cancelled');
        expect(
          (env.db.prepare('select status from run_questions where id = ?').get('q_r3_pc_plan') as { status: string }).status,
        ).toBe('cancelled');
        expect(r3Rt.getTaskDetail(runProvCancPlan).decisionVersion).toBeGreaterThan(dvBeforePlanCanc);

        // 6c-2. R3-06: Provider-initiated `cancelled: true` during NORMAL NODE EXECUTION closes open questions & bumps decision_version!
        const runProvCancNode = seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: 'run_r3_provcanc_node',
          status: 'paused',
          blueprintStatus: 'review',
        });
        env.db
          .prepare(`update workflow_instances set pause_reason = 'blueprint_review', blueprint_json = ? where id = ?`)
          .run(
            JSON.stringify({ summary: 'PCNode', nodes: [{ id: 'npc1', name: 'PC1', roleId: 'coder' }] }),
            runProvCancNode,
          );
        await r3Rt.confirmBlueprint(runProvCancNode, { expectedDecisionVersion: 1 });
        // Insert an open question right before/during execution? No — confirmBlueprint already starts provider_cancel;
        // verify with a barrier in Test 10 for deterministic open question during active node execution!
        await r3Rt.waitForIdle(runProvCancNode);
        expect(
          (env.db.prepare('select status from workflow_instances where id = ?').get(runProvCancNode) as { status: string }).status,
        ).toBe('cancelled');

        // 6d. R3-08: Late `failNode` after ownership/generation moved MUST NOT touch nodes/workflow_instances OR emit failed events!
        modeForProvider = 'late_fail';
        const runLateFail = seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: 'run_r3_late_fail_fence',
          status: 'paused',
          blueprintStatus: 'review',
        });
        env.db
          .prepare(`insert or ignore into workspaces (id, root, created_at) values ('ws_r3_lf', ?, ?)`)
          .run(env.repoPath, now);
        env.db
          .prepare(
            `insert into sessions (id, workspace_id, run_id, title, status, profile, created_at, updated_at)
             values ('sess_r3_lf', 'ws_r3_lf', ?, 'LF', 'active', 'workbench', ?, ?)`,
          )
          .run(runLateFail, now, now);
        env.db
          .prepare(`update workflow_instances set pause_reason = 'blueprint_review', blueprint_json = ? where id = ?`)
          .run(
            JSON.stringify({ summary: 'LF', nodes: [{ id: 'nlf', name: 'LF', roleId: 'coder' }] }),
            runLateFail,
          );
        await r3Rt.confirmBlueprint(runLateFail, { expectedDecisionVersion: 1 });
        await lateFailStarted;
        // Transfer ownership & bump generation BEFORE old provider returns failure!
        env.db
          .prepare(`update nodes set attempt_generation = attempt_generation + 1, active_owner_id = 'new_owner_99', status = 'running' where run_id = ?`)
          .run(runLateFail);
        r3Events.length = 0;
        releaseLateFail();
        await r3Rt.waitForIdle(runLateFail);
        const nodeAfterStaleFail = env.db
          .prepare('select status, active_owner_id from nodes where run_id = ?')
          .get(runLateFail) as { status: string; active_owner_id: string | null };
        expect(nodeAfterStaleFail.status).toBe('running');
        expect(nodeAfterStaleFail.active_owner_id).toBe('new_owner_99');
        expect(
          (env.db.prepare('select status from workflow_instances where id = ?').get(runLateFail) as { status: string }).status,
        ).toBe('running');
        expect(
          r3Events.some(
            (e) =>
              (e.type === 'node/status' && e.payload.status === 'failed') ||
              (e.type === 'workflow/status' && e.payload.status === 'failed'),
          ),
        ).toBe(false);
      } finally {
        await r3Rt.shutdown();
      }
    } finally {
      await env.cleanup();
    }
  });

  it('closes remaining R3-10 evidence: AC-03 superseded/cancel barriers, AC-04 manual retry + restart preference dispatch, AC-06 cancel cascade + child process restart, AC-08 remote retry replay + mirror recovery, AC-09 restart hashes & isolation', async () => {
    const env = setupTestWorkspace();
    try {
      const now = new Date().toISOString();
      const wsId = getProjectWorkspaceDbId(env.db);

      // -----------------------------------------------------------------------
      // 1. AC-03: (a) superseded planning outer crash, (b) superseded planning normal return,
      //    and (c) cancel-before-planning-commit — all driven by deterministic barriers!
      // -----------------------------------------------------------------------
      let ac03Mode: 'superseded_throw' | 'superseded_ok' | 'cancel_before_commit' = 'superseded_throw';
      let ac03SnapCount = 0;
      let ac03BarrierHit!: () => void;
      let ac03BarrierPromise = new Promise<void>((r) => {
        ac03BarrierHit = r;
      });
      let ac03Release!: () => void;
      let ac03Gate = new Promise<void>((r) => {
        ac03Release = r;
      });
      const resetAc03Barrier = () => {
        ac03SnapCount = 0;
        ac03BarrierPromise = new Promise<void>((r) => {
          ac03BarrierHit = r;
        });
        ac03Gate = new Promise<void>((r) => {
          ac03Release = r;
        });
      };
      const ac03Discovery = {
        async getSnapshot(): Promise<AgentDiscoverySnapshot> {
          ac03SnapCount += 1;
          if ((ac03Mode === 'superseded_throw' || ac03Mode === 'superseded_ok') && ac03SnapCount === 2) {
            ac03BarrierHit();
            await ac03Gate;
            if (ac03Mode === 'superseded_throw') {
              throw new Error('SUPERSEDED_OUTER_CRASH');
            }
          }
          return {
            probedAt: new Date().toISOString(),
            agents: [
              { id: 'mock', name: 'Mock', iconKey: 'mock', status: 'ready', models: ['mock-default'], efforts: ['default'], capabilities: ['code_edit', 'shell'], source: 'built-in' },
              { id: 'claude-code', name: 'Claude', iconKey: 'claude-code', status: 'ready', models: ['claude-sonnet-4-6'], efforts: ['default'], capabilities: ['code_edit', 'shell'], source: 'built-in' },
            ],
          };
        },
        async refresh(): Promise<AgentDiscoverySnapshot> {
          return this.getSnapshot();
        },
      };
      const ac03Resolver: ProviderAdapterResolver = {
        has: () => true,
        listDrivers: () => ['mock', 'claude-code'],
        resolve(driver) {
          return {
            driver,
            adapter: {
              name: driver,
              async runAgent() {
                if (ac03Mode === 'cancel_before_commit') {
                  ac03BarrierHit();
                  await ac03Gate;
                }
                return {
                  provider: driver as 'mock',
                  exitCode: 0,
                  durationMs: 5,
                  outputFiles: [],
                  assistantText: '{"summary":"STALE_PLANNER_OUTPUT","nodes":[{"id":"n-stale","name":"Stale","roleId":"coder"}]}',
                };
              },
            },
          };
        },
      };
      const rtAc03 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: ac03Discovery,
        resolver: ac03Resolver,
      });
      try {
        // 1a. Superseded planning outer exception MUST NOT clobber orchestrator's committed blueprint_review!
        ac03Mode = 'superseded_throw';
        resetAc03Barrier();
        const tSupThrow = await rtAc03.createTask({ mode: 'dynamic', prompt: 'AC-03 superseded throw' });
        await ac03BarrierPromise;
        await rtAc03.orchestratorProposeBlueprint(env.orchCtx, {
          runId: tSupThrow.runId,
          idempotencyKey: 'ac03_sup_throw_bp',
          expectedDecisionVersion: rtAc03.getTaskDetail(tSupThrow.runId).decisionVersion,
          blueprint: { summary: 'ORCH_WINS_THROW', nodes: [{ id: 'n-o1', name: 'O1', roleId: 'coder' }] },
        });
        ac03Release();
        await rtAc03.waitForIdle(tSupThrow.runId);
        const detSupThrow = rtAc03.getTaskDetail(tSupThrow.runId);
        expect(detSupThrow.blueprintStatus).toBe('review');
        expect(detSupThrow.pauseReason).toBe('blueprint_review');
        expect(detSupThrow.blueprint?.summary).toBe('ORCH_WINS_THROW');

        // 1b. Superseded planning normal return MUST NOT overwrite orchestrator's committed blueprint!
        ac03Mode = 'superseded_ok';
        resetAc03Barrier();
        const tSupOk = await rtAc03.createTask({ mode: 'dynamic', prompt: 'AC-03 superseded normal return' });
        await ac03BarrierPromise;
        await rtAc03.orchestratorProposeBlueprint(env.orchCtx, {
          runId: tSupOk.runId,
          idempotencyKey: 'ac03_sup_ok_bp',
          expectedDecisionVersion: rtAc03.getTaskDetail(tSupOk.runId).decisionVersion,
          blueprint: { summary: 'ORCH_WINS_OK', nodes: [{ id: 'n-o2', name: 'O2', roleId: 'coder' }] },
        });
        ac03Release();
        await rtAc03.waitForIdle(tSupOk.runId);
        const detSupOk = rtAc03.getTaskDetail(tSupOk.runId);
        expect(detSupOk.blueprintStatus).toBe('review');
        expect(detSupOk.blueprint?.summary).toBe('ORCH_WINS_OK');

        // 1c. Cancel-before-planning-commit: provider finishes with valid JSON after cancelTask committed!
        ac03Mode = 'cancel_before_commit';
        resetAc03Barrier();
        const tCanc = await rtAc03.createTask({ mode: 'dynamic', prompt: 'AC-03 cancel before commit' });
        await ac03BarrierPromise;
        const cancelP = rtAc03.cancelTask(tCanc.runId);
        // Wait until cancelTask has committed `status = 'cancelled'` in DB before releasing provider return!
        for (let i = 0; i < 100; i++) {
          const st = (env.db.prepare('select status from workflow_instances where id = ?').get(tCanc.runId) as { status: string }).status;
          if (st === 'cancelled') break;
          await new Promise((r) => setTimeout(r, 10));
        }
        ac03Release();
        await cancelP;
        await rtAc03.waitForIdle(tCanc.runId);
        const detCanc = rtAc03.getTaskDetail(tCanc.runId);
        expect(detCanc.status).toBe('cancelled');
        expect(detCanc.blueprintStatus).not.toBe('review');
      } finally {
        await rtAc03.shutdown();
      }

      // -----------------------------------------------------------------------
      // 2. AC-04: Manual `retryNode` clears `nodes.last_diagnostic_code` AND
      //    orchestrator reassign preference survives DB close/reopen and drives gen-2 remote dispatch!
      // -----------------------------------------------------------------------
      const runManualRetry = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_ac04_manual_retry',
        status: 'failed',
        blueprintStatus: 'locked',
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, last_diagnostic_code, created_at, updated_at)
           values ('n_ac04_mr', ?, ?, 'ManualRetry', 'coder', 'failed', 'none', '[]', '[]', 1, 1, 'provider-unavailable', ?, ?)`,
        )
        .run(runManualRetry, `phase_${runManualRetry}_main`, now, now);
      await env.runtime.retryNode(runManualRetry, 'n_ac04_mr');
      expect(
        (env.db.prepare('select last_diagnostic_code from nodes where id = ?').get('n_ac04_mr') as { last_diagnostic_code: string | null }).last_diagnostic_code,
      ).toBeNull();
      const qMr = await executeOrchestratorQueryStatus({
        hubDb: env.hubDb,
        projectId: env.project.id,
        runId: runManualRetry,
        idempotencyKey: 'ac04_mr_q_01',
        expectedDecisionVersion: null,
        principal: env.orchCtx.principal,
        surface: 'cli',
        userHome: env.userHome,
        systemActor: OWNER_ACTOR,
      });
      expect(qMr.projection.nodes.find((n) => n.nodeId === 'n_ac04_mr')?.diagnosticCode).toBeNull();
      await env.runtime.waitForIdle(runManualRetry);

      // Reassign preference persisted -> shutdown -> reopen fresh DB & runtime -> gen-2 dispatch carries recovered preference!
      const runReassignRestart = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_ac04_reassign_restart',
        status: 'paused',
        pauseReason: 'worker_attention',
        blueprintStatus: 'locked',
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, pause_reason, workspace, gates, dependencies, node_order, attempt_generation, last_diagnostic_code, placement_json, created_at, updated_at)
           values ('n_ac04_rr', ?, ?, 'ReassignRestart', 'coder', 'failed', 'worker_attention', 'none', '[]', '[]', 1, 1, 'provider-unavailable', ?, ?, ?)`,
        )
        .run(runReassignRestart, `phase_${runReassignRestart}_main`, JSON.stringify({ mode: 'prefer' }), now, now);
      env.db
        .prepare(
          `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, diagnostic_code, started_at, completed_at)
           values ('att_ac04_rr_1', ?, 'n_ac04_rr', 'node', 'coder', 1, 'failed', 'mock', 'provider-unavailable', ?, ?)`,
        )
        .run(runReassignRestart, now, now);
      // Use a dedicated runtime whose discovery blocks until shutdown so orchestratorReassignNode commits gen-2 + preference
      // and simulates a clean process crash/restart BEFORE gen-2 executes!
      let crashGateRelease!: () => void;
      const crashGate = new Promise<void>((r) => {
        crashGateRelease = r;
      });
      const rtBeforeCrash = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot() {
            await crashGate;
            return makeDiscovery().getSnapshot();
          },
          async refresh() {
            return makeDiscovery().getSnapshot();
          },
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(driver) {
            return {
              driver,
              adapter: {
                name: driver,
                async runAgent() {
                  return { provider: driver as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'never' };
                },
              },
            };
          },
        },
      });
      const reassRes = await rtBeforeCrash.orchestratorReassignNode(env.orchCtx, {
        runId: runReassignRestart,
        nodeId: 'n_ac04_rr',
        idempotencyKey: 'ac04_rr_cmd_01',
        expectedDecisionVersion: 1,
        expectedAttemptGeneration: 1,
        reason: 'Prefer GPU worker after restart',
        placement: { mode: 'prefer', preferredLabels: ['gpu-fast'] },
      });
      expect(reassRes.attemptGeneration).toBe(2);
      // Shut down before gen-2 runs (simulating restart right after commit!)
      const shutP = rtBeforeCrash.shutdown();
      crashGateRelease();
      await shutP;
      // Verify persisted override survives a brand-new DB connection + fresh runtime!
      const dbReopenPath = join(env.repoPath, '.tekon', 'tekon.sqlite');
      const dbReopen = openTekonDatabase({ filename: dbReopenPath });
      try {
        const nodeAfterReopen = dbReopen
          .prepare('select attempt_generation, ephemeral_placement_override_json, status from nodes where id = ?')
          .get('n_ac04_rr') as {
          attempt_generation: number;
          ephemeral_placement_override_json: string | null;
          status: string;
        };
        expect(nodeAfterReopen.attempt_generation).toBe(2);
        expect(JSON.parse(nodeAfterReopen.ephemeral_placement_override_json ?? '{}')).toMatchObject({
          attemptGeneration: 2,
          placement: {
            mode: 'prefer',
            preferredLabels: ['gpu-fast'],
          },
        });
        // Enroll a real online worker with label `gpu-fast` in Hub and resume on the fresh runtime -> gen-2 dispatches with recovered preference!
        const enrGpu = createWorkerEnrollment(env.hubDb, {
          label: 'gpu-worker-ac04',
          projectIds: [env.project.id],
          trustZone: 'local-trusted',
          issuer: OWNER_ACTOR,
        });
        redeemWorkerEnrollment(env.hubDb, {
          code: enrGpu.enrollmentCode,
          name: 'gpu-worker-ac04',
          os: 'linux',
          arch: 'x64',
          hostname: 'gpu-host',
          userHome: env.userHome,
          capabilities: {
            executors: ['mock', 'claude-code'],
            models: {},
            tools: [],
            capabilities: ['code_edit', 'shell'],
            hasGui: false,
            computerUse: false,
            labels: ['gpu-fast'],
            executorAuth: { mock: 'authenticated', 'claude-code': 'authenticated' },
            protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
          },
          policySummary: {
            readOnly: false,
            maxConcurrency: 2,
            allowedExecutors: ['mock', 'claude-code'],
            sandboxMode: 'host-process',
            allowedProjectCount: 1,
            allowsAllProjects: false,
            allowDangerousSkipPermissions: false,
          },
          maxConcurrency: 2,
        });
        const makeTestBridge = (): PlacementHubBridge => ({
          projectId: env.project.id,
          workspaceDbId: wsId,
          hubTrustZone: 'local-trusted',
          routeWorker: (req) => routeToWorker(env.hubDb, req),
          enqueueEngineJob: (inp) => enqueueEngineWorkerJob(env.hubDb, { ...inp, actor: inp.actor ?? OWNER_ACTOR }),
          findEngineJobByDispatchKey: (k) => findEngineWorkerJobByDispatchKey(env.hubDb, k),
          commitEngineJobAnchor: (inp) => commitEngineWorkerJobAnchor(env.hubDb, inp),
          getWorkerJob: (id) => getWorkerJob(env.hubDb, id),
          listWorkerJobsForRun: (pid, rid) => listWorkerJobs(env.hubDb, { projectId: pid, runId: rid }),
          freezeQueuedJobsForRun: (inp) => freezeQueuedWorkerJobsForRun(env.hubDb, inp),
          unfreezeQueuedJobsForRun: (inp) => unfreezeQueuedWorkerJobsForRun(env.hubDb, inp),
          cancelJobsForRun: (inp) => cancelWorkerJobsForRun(env.hubDb, { ...inp, workspaceDbId: wsId, actor: OWNER_ACTOR }),
        });
        const rtReopen = createWorkbenchRuntime({
          db: dbReopen,
          writeQueue: createWriteQueue(),
          repoPath: env.repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome: env.userHome,
          discovery: makeDiscovery(),
          resolver: {
            has: () => true,
            listDrivers: () => ['mock', 'claude-code'],
            resolve(driver) {
              return {
                driver,
                adapter: {
                  name: driver,
                  async runAgent() {
                    return { provider: driver as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'gen2 ok' };
                  },
                },
              };
            },
          },
          placementHubBridge: makeTestBridge(),
        });
        try {
          // Resume/reconcile on fresh runtime after restart (now with Hub worker online) -> gen-2 dispatches remotely using recovered preference!
          const detailReopen = rtReopen.getTaskDetail(runReassignRestart);
          if (detailReopen.pauseReason === 'worker_attention') {
            await rtReopen.resumeTask(runReassignRestart, {
              resumeMode: 'attention',
              expectedDecisionVersion: detailReopen.decisionVersion,
            });
          } else {
            await rtReopen.reconcileRemoteWorkerJobs(runReassignRestart);
          }
          await rtReopen.waitForIdle(runReassignRestart);
          const gen2Job = env.hubDb
            .prepare(`select placement_json, dispatch_key from hub_worker_jobs where run_id = ? and node_id = 'n_ac04_rr' order by created_at desc limit 1`)
            .get(runReassignRestart) as { placement_json: string; dispatch_key: string } | undefined;
          expect(gen2Job).toBeDefined();
          expect(gen2Job!.dispatch_key).toContain(':g2');
          expect(JSON.parse(gen2Job!.placement_json)).toMatchObject({
            mode: 'prefer',
            preferredLabels: ['gpu-fast'],
          });
        } finally {
          await rtReopen.shutdown();
        }
      } finally {
        dbReopen.close();
      }

      // -----------------------------------------------------------------------
      // 3. AC-06: Real `cancelTask` cascade (closes open questions + cancels queued Hub job + clears freeze)
      //    + real controlled child process exit + restart attribution!
      // -----------------------------------------------------------------------
      const runCancCasc = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_ac06_cancel_cascade',
        status: 'paused',
        pauseReason: 'awaiting_human_answer',
        blueprintStatus: 'locked',
      });
      env.db
        .prepare(`update workflow_instances set queue_freeze_since_at = ?, freeze_epoch = 1 where id = ?`)
        .run(now, runCancCasc);
      env.db
        .prepare(
          `insert into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, created_at, updated_at)
           values ('q_ac06_casc', ?, ?, 'orchestrator', 'Cancel cascade q', '[]', 'open', ?, ?)`,
        )
        .run(runCancCasc, env.orchCtx.principal.id, now, now);
      const { job: cascJob } = enqueueEngineWorkerJob(env.hubDb, {
        projectId: env.project.id,
        workspaceDbId: wsId,
        runId: runCancCasc,
        nodeId: 'n_ac06_q',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        placement: { mode: 'prefer' },
        requiresWrite: false,
        payload: { prompt: 'queued', driver: 'mock', model: 'mock-default' },
        actor: OWNER_ACTOR,
      });
      commitEngineWorkerJobAnchor(env.hubDb, { jobId: cascJob.id, attempt: 1 });
      freezeQueuedWorkerJobsForRun(env.hubDb, { projectId: env.project.id, runId: runCancCasc, freezeEpoch: 1 });
      const rtCancCasc = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: createProviderAdapterResolver({ repoPath: env.repoPath, defaultDriver: 'mock' }),
        placementHubBridge: {
          projectId: env.project.id,
          workspaceDbId: wsId,
          hubTrustZone: 'local-trusted',
          routeWorker: (req) => routeToWorker(env.hubDb, req),
          enqueueEngineJob: (inp) => enqueueEngineWorkerJob(env.hubDb, { ...inp, actor: inp.actor ?? OWNER_ACTOR }),
          findEngineJobByDispatchKey: (k) => findEngineWorkerJobByDispatchKey(env.hubDb, k),
          commitEngineJobAnchor: (inp) => commitEngineWorkerJobAnchor(env.hubDb, inp),
          getWorkerJob: (id) => getWorkerJob(env.hubDb, id),
          listWorkerJobsForRun: (pid, rid) => listWorkerJobs(env.hubDb, { projectId: pid, runId: rid }),
          freezeQueuedJobsForRun: (inp) => freezeQueuedWorkerJobsForRun(env.hubDb, inp),
          unfreezeQueuedJobsForRun: (inp) => unfreezeQueuedWorkerJobsForRun(env.hubDb, inp),
          cancelJobsForRun: (inp) => cancelWorkerJobsForRun(env.hubDb, { ...inp, workspaceDbId: wsId, actor: OWNER_ACTOR }),
        },
      });
      try {
        await rtCancCasc.cancelTask(runCancCasc);
        expect(
          (env.db.prepare('select status from run_questions where id = ?').get('q_ac06_casc') as { status: string }).status,
        ).toBe('cancelled');
        expect(
          (env.db.prepare('select queue_freeze_since_at from workflow_instances where id = ?').get(runCancCasc) as { queue_freeze_since_at: string | null }).queue_freeze_since_at,
        ).toBeNull();
        const cascJobAfter = env.hubDb
          .prepare('select status from hub_worker_jobs where id = ?')
          .get(cascJob.id) as { status: string };
        expect(['cancelled', 'cancel_requested']).toContain(cascJobAfter.status);
      } finally {
        await rtCancCasc.shutdown();
      }

      // Real controlled local child process exit + fresh DB reopen attribution check
      const runChildExit = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_ac06_child_proc',
        status: 'paused',
        pauseReason: 'blueprint_review',
        blueprintStatus: 'review',
      });
      env.db
        .prepare(`update workflow_instances set blueprint_json = ? where id = ?`)
        .run(JSON.stringify({ summary: 'ChildProc', nodes: [{ id: 'n-cp1', name: 'CP1', roleId: 'coder' }] }), runChildExit);
      const rtChild = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(driver) {
            return {
              driver,
              adapter: {
                name: driver,
                async runAgent() {
                  execFileSync(process.execPath, ['-e', 'process.exit(0)']);
                  return { provider: driver as 'mock', exitCode: 0, durationMs: 10, outputFiles: [], assistantText: 'child done' };
                },
              },
            };
          },
        },
      });
      try {
        await rtChild.confirmBlueprint(runChildExit, { expectedDecisionVersion: 1 });
        await rtChild.waitForIdle(runChildExit);
      } finally {
        await rtChild.shutdown();
      }
      const dbChildReopen = openTekonDatabase({ filename: dbReopenPath });
      try {
        const cpAtt = dbChildReopen
          .prepare(`select status, driver from execution_attempts where run_id = ? and kind = 'node'`)
          .get(runChildExit) as { status: string; driver: string } | undefined;
        expect(cpAtt?.status).toBe('passed');
      } finally {
        dbChildReopen.close();
      }

      // -----------------------------------------------------------------------
      // 4. AC-08: Remote retry gen-2 running + 2 consecutive idempotent replays +
      //    post-commit crash with pending `hub_audit_mirror` outbox recovery!
      // -----------------------------------------------------------------------
      const runRemReplay = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_ac08_rem_replay',
        status: 'paused',
        pauseReason: 'worker_attention',
        blueprintStatus: 'locked',
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, pause_reason, workspace, gates, dependencies, node_order, attempt_generation, last_diagnostic_code, placement_json, created_at, updated_at)
           values ('n_ac08_rr', ?, ?, 'RemReplay', 'coder', 'failed', 'worker_attention', 'none', '[]', '[]', 1, 1, 'provider-unavailable', ?, ?, ?)`,
        )
        .run(runRemReplay, `phase_${runRemReplay}_main`, JSON.stringify({ mode: 'prefer' }), now, now);
      env.db
        .prepare(
          `insert into execution_attempts (id, run_id, node_id, kind, role_id, attempt_generation, status, driver, diagnostic_code, started_at, completed_at)
           values ('att_ac08_1', ?, 'n_ac08_rr', 'node', 'coder', 1, 'failed', 'mock', 'provider-unavailable', ?, ?)`,
        )
        .run(runRemReplay, now, now);
      const retry1 = await env.runtime.orchestratorRetryNode(env.orchCtx, {
        runId: runRemReplay,
        nodeId: 'n_ac08_rr',
        idempotencyKey: 'ac08_rem_retry_key_01',
        expectedDecisionVersion: 1,
        expectedAttemptGeneration: 1,
        reason: 'Retry remote failure',
      });
      expect(retry1.attemptGeneration).toBe(2);
      // Mark gen-2 node actively running remotely, then fire 2 consecutive idempotent replays!
      env.db
        .prepare(`update nodes set status = 'running', active_owner_kind = 'remote_engine', active_owner_id = 'wjob_gen2_live' where id = 'n_ac08_rr'`)
        .run();
      const replay1 = await env.runtime.orchestratorRetryNode(env.orchCtx, {
        runId: runRemReplay,
        nodeId: 'n_ac08_rr',
        idempotencyKey: 'ac08_rem_retry_key_01',
        expectedDecisionVersion: 1,
        expectedAttemptGeneration: 1,
        reason: 'Retry remote failure',
      });
      const replay2 = await env.runtime.orchestratorRetryNode(env.orchCtx, {
        runId: runRemReplay,
        nodeId: 'n_ac08_rr',
        idempotencyKey: 'ac08_rem_retry_key_01',
        expectedDecisionVersion: 1,
        expectedAttemptGeneration: 1,
        reason: 'Retry remote failure',
      });
      expect(replay1.replayed).toBe(true);
      expect(replay2.replayed).toBe(true);
      expect(replay1.commandId).toBe(retry1.commandId);
      expect(replay2.commandId).toBe(retry1.commandId);
      expect(
        (env.db.prepare('select attempt_generation from nodes where id = ?').get('n_ac08_rr') as { attempt_generation: number }).attempt_generation,
      ).toBe(2);

      // Post-commit crash simulation: enqueue pending `hub_audit_mirror` outbox row -> reopen DB -> flush -> Hub has mirrored audit + valid chain!
      enqueueOrchestratorOutboxInTx(env.db, {
        dedupKey: 'mirror:cmd_ac08_crash_mirror',
        runId: runRemReplay,
        commandId: 'cmd_ac08_crash_mirror',
        actionKind: 'hub_audit_mirror',
        payload: {
          type: 'hub.orchestrator.command.accepted',
          principalId: env.orchCtx.principal.id,
          principalKind: 'orchestrator',
          surface: 'cli',
          auditPayload: {
            commandId: 'cmd_ac08_crash_mirror',
            commandType: 'retry_node',
            projectId: env.project.id,
            runId: runRemReplay,
          },
        },
        nowIso: now,
      });
      const dbOutboxReopen = openTekonDatabase({ filename: dbReopenPath });
      try {
        const flushedMirror = flushOrchestratorPostCommitOutbox(dbOutboxReopen, env.hubDb, {
          projectId: env.project.id,
          systemActor: OWNER_ACTOR,
          runId: runRemReplay,
        });
        expect(flushedMirror.completed).toBeGreaterThanOrEqual(1);
        const mirrored = env.hubDb
          .prepare(`select payload from hub_audit_events where type = 'hub.orchestrator.command.accepted' and payload like '%cmd_ac08_crash_mirror%'`)
          .all();
        expect(mirrored.length).toBe(1);
        expect(verifyHubAuditChain(env.hubDb).valid).toBe(true);
      } finally {
        dbOutboxReopen.close();
      }

      // -----------------------------------------------------------------------
      // 5. AC-09: Restart verification of persisted summary, document, legacy provenance SHA-256 + cross-project isolation!
      // -----------------------------------------------------------------------
      const runAc09 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_ac09_restart_iso',
        status: 'paused',
        blueprintStatus: 'locked',
      });
      const cm09 = createContextManager({ db: env.db, writeQueue: createWriteQueue(), repoPath: env.repoPath });
      const legacyText = 'Legacy pre-v14 untrusted entry body';
      const legacyEntry = await cm09.appendGeneralEntry({
        runId: runAc09,
        kind: 'handoff',
        content: legacyText,
        originKind: 'unknown_legacy',
      });
      const docContent = '# Remote Doc\nUntrusted remote doc markdown payload';
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, created_at, updated_at)
           values ('n_doc_src', ?, ?, 'DocSrc', 'coder', 'passed', 'none', '[]', '[]', 1, ?, ?)`,
        )
        .run(runAc09, `phase_${runAc09}_main`, now, now);
      await cm09.appendGeneralEntry({
        runId: runAc09,
        nodeId: 'n_doc_src',
        kind: 'handoff',
        content: docContent,
        originKind: 'remote_worker',
        originWorkerId: 'wrk_ac09_1',
        originJobId: 'wjob_ac09_1',
      });
      const docSaved = await cm09.promoteHandoffToDocument({
        runId: runAc09,
        nodeId: 'n_doc_src',
        title: 'Remote Spec',
      });
      const persistedDocContent = cm09.getDocumentContent(runAc09, docSaved.id).content;
      // Reopen fresh DB handle to verify persisted hashes after restart
      const dbAc09 = openTekonDatabase({ filename: dbReopenPath });
      try {
        const qRestart = await executeOrchestratorQueryStatus({
          hubDb: env.hubDb,
          projectId: env.project.id,
          runId: runAc09,
          idempotencyKey: 'ac09_restart_q_01',
          expectedDecisionVersion: null,
          principal: env.orchCtx.principal,
          surface: 'cli',
          userHome: env.userHome,
          systemActor: OWNER_ACTOR,
          mountedProject: { db: dbAc09, repoPath: env.repoPath, writeQueue: createWriteQueue() },
        });
        const legItem = qRestart.projection.untrustedRemoteOutputs.items.find(
          (i) => i.sourceRef.contextEntryId === legacyEntry.id,
        );
        expect(legItem?.origin).toBe('unknown_legacy');
        expect(legItem?.rawSha256).toBe(createHash('sha256').update(Buffer.from(legacyText, 'utf8')).digest('hex'));
        const docItem = qRestart.projection.untrustedRemoteOutputs.items.find(
          (i) => i.sourceRef.artifactId === docSaved.id,
        );
        expect(docItem?.origin).toBe('remote_worker');
        expect(docItem?.rawSha256).toBe(createHash('sha256').update(Buffer.from(persistedDocContent, 'utf8')).digest('hex'));

        // Cross-project isolation: principal scoped strictly to Project B MUST be rejected when querying Project A's run!
        const repoOther = join(env.root, 'repo-other');
        execFileSync('git', ['init', '-b', 'main', repoOther], { stdio: 'ignore' });
        const projB = addHubProject(env.hubDb, { repoPath: repoOther, name: 'OtherProj' });
        const issuedOther = issueOrchestratorPrincipal(env.hubDb, {
          label: 'orch-other',
          projectIds: [projB.id],
          ttlDays: 7,
          issuer: OWNER_ACTOR,
        });
        await expect(
          executeOrchestratorQueryStatus({
            hubDb: env.hubDb,
            projectId: env.project.id,
            runId: runAc09,
            idempotencyKey: 'ac09_xproj_deny_01',
            expectedDecisionVersion: null,
            principal: issuedOther.principal,
            surface: 'cli',
            userHome: env.userHome,
            systemActor: OWNER_ACTOR,
            mountedProject: { db: dbAc09, repoPath: env.repoPath, writeQueue: createWriteQueue() },
          }),
        ).rejects.toMatchObject({ httpStatus: 403 });
      } finally {
        dbAc09.close();
      }
    } finally {
      await env.cleanup();
    }
  }, 30_000);

  it('closes R4-01..R4-08, R4-S1 & R4-09 core gaps: delayed freeze TTL preservation, rework unfreeze, dynamic planning restart recovery, failover cross-gen/idempotency, late fail/success fencing, run-level worker_attention, conservative provenance, live orchestrator cancel, and O(log N) projection trimming', async () => {
    const env = setupTestWorkspace();
    const { spawn } = await import('node:child_process');
    const { sweepExpiredWorkerLeases } = await import('../../src/index.js');
    try {
      const now = new Date().toISOString();
      const wsId = getProjectWorkspaceDbId(env.db);
      const dbPath = join(env.repoPath, '.tekon', 'tekon.sqlite');
      const makeBridge = (): PlacementHubBridge => ({
        projectId: env.project.id,
        workspaceDbId: wsId,
        hubTrustZone: 'local-trusted',
        routeWorker: (req) => routeToWorker(env.hubDb, req),
        enqueueEngineJob: (inp) => enqueueEngineWorkerJob(env.hubDb, { ...inp, actor: inp.actor ?? OWNER_ACTOR }),
        findEngineJobByDispatchKey: (k) => findEngineWorkerJobByDispatchKey(env.hubDb, k),
        commitEngineJobAnchor: (inp) => commitEngineWorkerJobAnchor(env.hubDb, inp),
        getWorkerJob: (id) => getWorkerJob(env.hubDb, id),
        listWorkerJobsForRun: (pid, rid) => listWorkerJobs(env.hubDb, { projectId: pid, runId: rid }),
        freezeQueuedJobsForRun: (inp) => freezeQueuedWorkerJobsForRun(env.hubDb, inp),
        unfreezeQueuedJobsForRun: (inp) => unfreezeQueuedWorkerJobsForRun(env.hubDb, inp),
        cancelJobsForRun: (inp) => cancelWorkerJobsForRun(env.hubDb, { ...inp, workspaceDbId: wsId, actor: OWNER_ACTOR }),
      });

      // -----------------------------------------------------------------------
      // 1. R4-01: Delayed freeze outbox across deadline + premature sweepExpiredWorkerLeases
      //    MUST use authoritative Project `queue_freeze_since_at` (frozenAtIso) and preserve remaining TTL!
      // -----------------------------------------------------------------------
      const runR401 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r401_delayed_freeze',
        status: 'running',
        blueprintStatus: 'locked',
      });
      const freezeAnchorMs = Date.now() - 8_000;
      const freezeAnchorIso = new Date(freezeAnchorMs).toISOString();
      // Job had 2s remaining at freezeAnchorIso (deadline = freezeAnchorMs + 2000, which is 6s in the PAST now!)
      const { job: r401Job } = enqueueEngineWorkerJob(env.hubDb, {
        projectId: env.project.id,
        workspaceDbId: wsId,
        runId: runR401,
        nodeId: 'n_r401',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        placement: { mode: 'prefer' },
        requiresWrite: false,
        queueTtlMs: 2_000,
        payload: { prompt: 'r401', driver: 'mock', model: 'mock-default' },
        actor: OWNER_ACTOR,
      });
      commitEngineWorkerJobAnchor(env.hubDb, { jobId: r401Job.id, attempt: 1 });
      env.hubDb
        .prepare('update hub_worker_jobs set queue_deadline_at = ? where id = ?')
        .run(new Date(freezeAnchorMs + 2_000).toISOString(), r401Job.id);
      // Simulate premature sweeper expiring job BEFORE delayed freeze outbox arrived!
      const premSwept = sweepExpiredWorkerLeases(env.hubDb);
      expect(premSwept.expiredQueuedJobIds).toContain(r401Job.id);
      expect(
        (env.hubDb.prepare('select status, attention_reason from hub_worker_jobs where id = ?').get(r401Job.id) as { status: string; attention_reason: string | null }),
      ).toMatchObject({ status: 'needs_worker_attention', attention_reason: 'queue_ttl_expired' });
      // Project already persisted freeze_since = freezeAnchorIso & pending freeze_queued_jobs outbox!
      env.db
        .prepare(`update workflow_instances set status = 'paused', pause_reason = 'awaiting_human_answer', freeze_epoch = 1, queue_freeze_since_at = ? where id = ?`)
        .run(freezeAnchorIso, runR401);
      enqueueOrchestratorOutboxInTx(env.db, {
        dedupKey: `r401_freeze_ep1`,
        commandId: 'cmd_r401_ask',
        runId: runR401,
        actionKind: 'freeze_queued_jobs',
        payload: { freezeEpoch: 1, frozenAtIso: freezeAnchorIso },
        nowIso: freezeAnchorIso,
      });
      const flR401 = flushOrchestratorPostCommitOutbox(env.db, env.hubDb, {
        projectId: env.project.id,
        systemActor: OWNER_ACTOR,
        runId: runR401,
      });
      expect(flR401.completed).toBe(1);
      const r401Restored = env.hubDb
        .prepare('select status, attention_reason, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(r401Job.id) as { status: string; attention_reason: string | null; queue_ttl_remaining_ms: number | null };
      expect(r401Restored.status).toBe('queued');
      expect(r401Restored.attention_reason).toBeNull();
      expect(r401Restored.queue_ttl_remaining_ms).toBe(2_000);
      // Unfreeze now restores a fresh future deadline (never expires!)
      const unfr401 = unfreezeQueuedWorkerJobsForRun(env.hubDb, {
        projectId: env.project.id,
        runId: runR401,
        freezeEpoch: 1,
        workspaceDbId: wsId,
      });
      expect(unfr401).toContain(r401Job.id);
      const r401Unfrozen = env.hubDb
        .prepare('select status, queue_ttl_remaining_ms, queue_deadline_at from hub_worker_jobs where id = ?')
        .get(r401Job.id) as { status: string; queue_ttl_remaining_ms: number | null; queue_deadline_at: string };
      expect(r401Unfrozen.status).toBe('queued');
      expect(r401Unfrozen.queue_ttl_remaining_ms).toBeNull();
      expect(Date.parse(r401Unfrozen.queue_deadline_at)).toBeGreaterThan(Date.now());

      // -----------------------------------------------------------------------
      // 2. R4-02: Reworking node A at confirm_checkpoint after question answered
      //    atomically clears queue_freeze_since_at & unfreezes independent sibling node B!
      // -----------------------------------------------------------------------
      const runR402 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r402_rework_unfreeze',
        status: 'paused',
        pauseReason: 'confirm_checkpoint',
        blueprintStatus: 'locked',
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, pause_reason, workspace, gates, dependencies, node_order, created_at, updated_at)
           values ('n_r402_a', ?, ?, 'NodeA', 'coder', 'paused', 'confirm_checkpoint', 'none', '[]', '[]', 1, ?, ?),
                  ('n_r402_b', ?, ?, 'NodeB', 'coder', 'pending', null, 'none', '[]', '[]', 2, ?, ?)`,
        )
        .run(runR402, `phase_${runR402}_main`, now, now, runR402, `phase_${runR402}_main`, now, now);
      const { job: sibJob } = enqueueEngineWorkerJob(env.hubDb, {
        projectId: env.project.id,
        workspaceDbId: wsId,
        runId: runR402,
        nodeId: 'n_r402_b',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        placement: { mode: 'prefer' },
        requiresWrite: false,
        queueTtlMs: 30_000,
        payload: { prompt: 'sib', driver: 'mock', model: 'mock-default' },
        actor: OWNER_ACTOR,
      });
      commitEngineWorkerJobAnchor(env.hubDb, { jobId: sibJob.id, attempt: 1 });
      const rtR402 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: { name: d, async runAgent() { return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'reworked' }; } },
            };
          },
        },
        placementHubBridge: makeBridge(),
      });
      try {
        const q402 = await rtR402.orchestratorAskHuman(env.orchCtx, {
          runId: runR402,
          idempotencyKey: 'r402_ask_key_0001',
          expectedDecisionVersion: 1,
          questionText: 'Check sibling freeze',
        });
        expect(
          (env.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(sibJob.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms,
        ).not.toBeNull();
        // Answer question -> confirm_checkpoint remains so sibling stays frozen!
        await rtR402.answerQuestion(
          runR402,
          { questionId: q402.question.id, answerText: 'Will rework A', expectedDecisionVersion: q402.decisionVersion },
          { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
        );
        expect(
          (env.db.prepare('select queue_freeze_since_at from workflow_instances where id = ?').get(runR402) as { queue_freeze_since_at: string | null }).queue_freeze_since_at,
        ).not.toBeNull();
        // Rework node A (independent sibling B not in downstream rework set!) -> unfreezes B!
        await rtR402.reworkFromNode(runR402, 'n_r402_a', 'Fix A');
        await rtR402.waitForIdle(runR402);
        expect(
          (env.db.prepare('select queue_freeze_since_at from workflow_instances where id = ?').get(runR402) as { queue_freeze_since_at: string | null }).queue_freeze_since_at,
        ).toBeNull();
        expect(
          (env.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(sibJob.id) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms,
        ).toBeNull();
      } finally {
        await rtR402.shutdown();
      }

      // -----------------------------------------------------------------------
      // 3. R4-03: Dynamic planning restart recovery via reconcileRemoteWorkerJobs (0 Hub jobs!)
      //    AND second unlock order (answer first -> clear_user_pause second)!
      // -----------------------------------------------------------------------
      const runR403Crash = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r403_plan_restart',
        status: 'running',
        blueprintStatus: 'planning',
      });
      env.db
        .prepare(`update workflow_instances set recompute_requested_seq = 2, recompute_handled_seq = 0 where id = ?`)
        .run(runR403Crash);
      const db403 = openTekonDatabase({ filename: dbPath });
      const rt403 = createWorkbenchRuntime({
        db: db403,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  return {
                    provider: d as 'mock',
                    exitCode: 0,
                    durationMs: 5,
                    outputFiles: [],
                    assistantText: '{"summary":"Recovered dynamic plan","nodes":[{"id":"np403","name":"Recovered","roleId":"coder"}]}',
                  };
                },
              },
            };
          },
        },
        placementHubBridge: makeBridge(),
      });
      try {
        await rt403.reconcileRemoteWorkerJobs(runR403Crash);
        await rt403.waitForIdle(runR403Crash);
        expect(rt403.getTaskDetail(runR403Crash).blueprintStatus).toBe('review');
        expect(rt403.getTaskDetail(runR403Crash).pauseReason).toBe('blueprint_review');

        // Second unlock order: answer FIRST (stays paused at user_pause) -> clear_user_pause SECOND -> wakes dynamic planning!
        const runR403Order2 = seedDynamicRun(db403, env.project.id, env.repoPath, {
          runId: 'run_r403_order2',
          status: 'paused',
          blueprintStatus: 'planning',
        });
        db403
          .prepare(`update workflow_instances set user_pause_active = 1, pause_reason = 'user_pause' where id = ?`)
          .run(runR403Order2);
        const q403 = await rt403.orchestratorAskHuman(env.orchCtx, {
          runId: runR403Order2,
          idempotencyKey: 'r403_ord2_ask_001',
          expectedDecisionVersion: 1,
          questionText: 'Order 2?',
        });
        const ans403 = await rt403.answerQuestion(
          runR403Order2,
          { questionId: q403.question.id, answerText: 'Answered while user paused', expectedDecisionVersion: q403.decisionVersion },
          { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
        );
        expect(ans403.resumed).toBe(false);
        expect(rt403.getTaskDetail(runR403Order2).pauseReason).toBe('user_pause');
        const dvAfterAns403 = rt403.getTaskDetail(runR403Order2).decisionVersion;
        await rt403.resumeTask(runR403Order2, { resumeMode: 'clear_user_pause', expectedDecisionVersion: dvAfterAns403 });
        await rt403.waitForIdle(runR403Order2);
        expect(rt403.getTaskDetail(runR403Order2).blueprintStatus).toBe('review');
      } finally {
        await rt403.shutdown();
        db403.close();
      }

      // -----------------------------------------------------------------------
      // 4. R4-04: pendingFailoverReassign bound to (attemptGeneration, targetDriver, targetModel, settlementKey):
      //    (a) Manual retry back to primary driver in gen-2 MUST NOT bill failover reassignment;
      //    (b) Already-settled settlementKey in run_budget_events MUST NOT double-bill on crash recovery!
      // -----------------------------------------------------------------------
      const runR404 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r404_fo_bound',
        status: 'paused',
        blueprintStatus: 'locked',
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, fallback_state_json, created_at, updated_at)
           values ('n_r404_gen', ?, ?, 'FoGen', 'coder', 'failed', 'none', '[]', '[]', 1, 1, 'claude-code', 'claude-sonnet-4-6', ?, ?, ?)`,
        )
        .run(
          runR404,
          `phase_${runR404}_main`,
          JSON.stringify({
            pendingFailoverReassign: {
              attemptGeneration: 1,
              targetDriver: 'claude-code',
              targetModel: 'claude-sonnet-4-6',
              settlementKey: 'fo_key_r404_1',
            },
          }),
          now,
          now,
        );
      await env.runtime.retryNode(runR404, 'n_r404_gen', { driver: 'mock', model: 'mock-default' });
      await env.runtime.waitForIdle(runR404);
      const foEventsR404 = env.db
        .prepare(`select source, reassignment_units from run_budget_events where run_id = ? and source = 'failover'`)
        .all(runR404);
      expect(foEventsR404.length).toBe(0);

      // Crash-idempotent settlementKey: already settled event prevents double billing even if flag still on node!
      const runR404Idem = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r404_fo_idem',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(runR404Idem);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, fallback_state_json, created_at, updated_at)
           values ('n_r404_idem', ?, ?, 'FoIdem', 'coder', 'pending', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?, ?)`,
        )
        .run(
          runR404Idem,
          `phase_${runR404Idem}_main`,
          JSON.stringify({
            pendingFailoverReassign: {
              attemptGeneration: 1,
              targetDriver: 'mock',
              targetModel: 'mock-default',
              settlementKey: 'fo_already_settled_key_1',
            },
          }),
          now,
          now,
        );
      const { settleRunBudgetEvent } = await import('../../src/index.js');
      settleRunBudgetEvent(env.db, {
        runId: runR404Idem,
        idempotencyKey: 'fo_already_settled_key_1',
        source: 'failover',
        attemptUnits: 1,
        reassignmentUnits: 1,
        nowIso: now,
      });
      await env.runtime.resumeTask(runR404Idem, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
      await env.runtime.waitForIdle(runR404Idem);
      const foIdemCnt = (
        env.db
          .prepare(`select count(*) as c from run_budget_events where run_id = ? and source = 'failover'`)
          .get(runR404Idem) as { c: number }
      ).c;
      expect(foIdemCnt).toBe(1);

      // -----------------------------------------------------------------------
      // 5. R4-05 + R3-06 + AC-06: Dedicated fencing tests:
      //    (a) ownership-only change, (b) generation-only change,
      //    (c) orchestratorCancelRun committed BEFORE failNode -> node stays 'cancelled' & 0 failed events,
      //    (d) late local success after ownership moved -> ZERO handoff, ZERO node clobber, ZERO passed event,
      //    (e) provider-initiated `cancelled: true` during active node execution with open question,
      //    (f) AC-06: real `orchestratorCancelRun` kills live spawned child process & persists principal across DB reopen!
      // -----------------------------------------------------------------------
      const fenceBus = createSessionEventBus();
      const fenceEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
      fenceBus.subscribeAll((ev) => fenceEvents.push({ type: ev.type, payload: (ev.payload ?? {}) as Record<string, unknown> }));
      let fenceScenario: 'fail' | 'success' | 'prov_cancel' | 'live_child' = 'fail';
      let fStarted!: () => void;
      let fStartedP = new Promise<void>((r) => {
        fStarted = r;
      });
      let fRelease!: () => void;
      let fGate = new Promise<void>((r) => {
        fRelease = r;
      });
      const resetFence = () => {
        fStartedP = new Promise<void>((r) => {
          fStarted = r;
        });
        fGate = new Promise<void>((r) => {
          fRelease = r;
        });
      };
      let spawnedChildPid: number | null = null;
      const rtFence = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        eventBus: fenceBus,
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent(inp: { signal?: AbortSignal }) {
                  if (fenceScenario === 'live_child') {
                    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
                    spawnedChildPid = child.pid ?? null;
                    fStarted();
                    await new Promise<void>((resolveExit) => {
                      const onAbort = () => {
                        try {
                          child.kill('SIGTERM');
                        } catch {
                          // ignore
                        }
                      };
                      inp.signal?.addEventListener('abort', onAbort, { once: true });
                      child.on('exit', () => resolveExit());
                    });
                    return { provider: d as 'mock', exitCode: null, durationMs: 10, outputFiles: [], cancelled: true };
                  }
                  fStarted();
                  await fGate;
                  if (fenceScenario === 'prov_cancel') {
                    return { provider: d as 'mock', exitCode: null, durationMs: 5, outputFiles: [], cancelled: true };
                  }
                  if (fenceScenario === 'success') {
                    return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'STALE_SUCCESS_HANDOFF' };
                  }
                  return {
                    provider: d as 'mock',
                    exitCode: 1,
                    durationMs: 5,
                    outputFiles: [],
                    diagnostic: { code: 'unclassified' as const, message: 'STALE_FAIL' },
                  };
                },
              },
            };
          },
        },
      });
      const seedLockedSingle = (runId: string, nodeId: string) => {
        seedDynamicRun(env.db, env.project.id, env.repoPath, { runId, status: 'paused', blueprintStatus: 'review' });
        env.db.prepare(`insert or ignore into workspaces (id, root, created_at) values ('ws_fence', ?, ?)`).run(env.repoPath, now);
        env.db
          .prepare(`insert into sessions (id, workspace_id, run_id, title, status, profile, created_at, updated_at) values (?, 'ws_fence', ?, 'F', 'active', 'workbench', ?, ?)`)
          .run(`sess_${runId}`, runId, now, now);
        env.db
          .prepare(`update workflow_instances set pause_reason = 'blueprint_review', blueprint_json = ? where id = ?`)
          .run(JSON.stringify({ summary: 'Fence', nodes: [{ id: nodeId, name: 'F1', roleId: 'coder' }] }), runId);
      };
      try {
        // 5a. Ownership-only change (generation unchanged!)
        fenceScenario = 'fail';
        resetFence();
        seedLockedSingle('run_r405_own_only', 'nf1');
        await rtFence.confirmBlueprint('run_r405_own_only', { expectedDecisionVersion: 1 });
        await fStartedP;
        env.db.prepare(`update nodes set active_owner_id = 'other_owner_only' where run_id = 'run_r405_own_only'`).run();
        fenceEvents.length = 0;
        fRelease();
        await rtFence.waitForIdle('run_r405_own_only');
        expect((env.db.prepare('select status, active_owner_id from nodes where run_id = ?').get('run_r405_own_only') as { status: string; active_owner_id: string })).toMatchObject({
          status: 'running',
          active_owner_id: 'other_owner_only',
        });
        expect(fenceEvents.some((e) => e.type === 'node/status' && e.payload.status === 'failed')).toBe(false);

        // 5b. Generation-only change (owner unchanged!)
        fenceScenario = 'fail';
        resetFence();
        seedLockedSingle('run_r405_gen_only', 'nf2');
        await rtFence.confirmBlueprint('run_r405_gen_only', { expectedDecisionVersion: 1 });
        await fStartedP;
        env.db.prepare(`update nodes set attempt_generation = attempt_generation + 1 where run_id = 'run_r405_gen_only'`).run();
        fenceEvents.length = 0;
        fRelease();
        await rtFence.waitForIdle('run_r405_gen_only');
        expect((env.db.prepare('select status from nodes where run_id = ?').get('run_r405_gen_only') as { status: string }).status).toBe('running');
        expect(fenceEvents.some((e) => e.type === 'node/status' && e.payload.status === 'failed')).toBe(false);

        // 5c. orchestratorCancelRun commits BEFORE stale failNode -> node stays 'cancelled', 0 failed events!
        fenceScenario = 'fail';
        resetFence();
        seedLockedSingle('run_r405_cancel_first', 'nf3');
        await rtFence.confirmBlueprint('run_r405_cancel_first', { expectedDecisionVersion: 1 });
        await fStartedP;
        const cancP = rtFence.orchestratorCancelRun(env.orchCtx, {
          runId: 'run_r405_cancel_first',
          idempotencyKey: 'r405_canc_first_01',
          expectedDecisionVersion: rtFence.getTaskDetail('run_r405_cancel_first').decisionVersion,
          reason: 'Cancel before late fail',
        });
        for (let i = 0; i < 100; i++) {
          const st = (env.db.prepare('select status from workflow_instances where id = ?').get('run_r405_cancel_first') as { status: string }).status;
          if (st === 'cancelled') break;
          await new Promise((r) => setTimeout(r, 10));
        }
        fenceEvents.length = 0;
        fRelease();
        await cancP;
        await rtFence.waitForIdle('run_r405_cancel_first');
        expect((env.db.prepare('select status from nodes where run_id = ?').get('run_r405_cancel_first') as { status: string }).status).toBe('cancelled');
        expect(fenceEvents.some((e) => e.type === 'node/status' && e.payload.status === 'failed')).toBe(false);

        // 5d. Late local success after ownership moved -> ZERO handoff, ZERO node clobber, ZERO passed event!
        fenceScenario = 'success';
        resetFence();
        seedLockedSingle('run_r405_late_pass', 'nf4');
        await rtFence.confirmBlueprint('run_r405_late_pass', { expectedDecisionVersion: 1 });
        await fStartedP;
        env.db.prepare(`update nodes set active_owner_id = 'new_pass_owner' where run_id = 'run_r405_late_pass'`).run();
        fenceEvents.length = 0;
        fRelease();
        await rtFence.waitForIdle('run_r405_late_pass');
        expect((env.db.prepare('select status, active_owner_id from nodes where run_id = ?').get('run_r405_late_pass') as { status: string; active_owner_id: string })).toMatchObject({
          status: 'running',
          active_owner_id: 'new_pass_owner',
        });
        expect(
          (env.db.prepare(`select count(*) as c from task_context_entries where run_id = 'run_r405_late_pass' and content like '%STALE_SUCCESS_HANDOFF%'`).get() as { c: number }).c,
        ).toBe(0);
        expect(fenceEvents.some((e) => e.type === 'node/status' && e.payload.status === 'passed')).toBe(false);

        // 5e. R3-06: Provider-initiated `cancelled: true` during NORMAL NODE EXECUTION with open question closes question & bumps decision_version!
        fenceScenario = 'prov_cancel';
        resetFence();
        seedLockedSingle('run_r306_node_pc', 'nf5');
        await rtFence.confirmBlueprint('run_r306_node_pc', { expectedDecisionVersion: 1 });
        await fStartedP;
        const qPcNode = await rtFence.orchestratorAskHuman(env.orchCtx, {
          runId: 'run_r306_node_pc',
          idempotencyKey: 'r306_node_pc_q01',
          expectedDecisionVersion: rtFence.getTaskDetail('run_r306_node_pc').decisionVersion,
          questionText: 'Open while node provider cancels',
        });
        const dvBeforeNodePc = qPcNode.decisionVersion;
        fRelease();
        await rtFence.waitForIdle('run_r306_node_pc');
        expect((env.db.prepare('select status from workflow_instances where id = ?').get('run_r306_node_pc') as { status: string }).status).toBe('cancelled');
        expect((env.db.prepare('select status from run_questions where id = ?').get(qPcNode.question.id) as { status: string }).status).toBe('cancelled');
        expect(rtFence.getTaskDetail('run_r306_node_pc').decisionVersion).toBeGreaterThan(dvBeforeNodePc);

        // 5f. AC-06: Real `orchestratorCancelRun` terminates live spawned child process & persists principal attribution across DB reopen!
        fenceScenario = 'live_child';
        resetFence();
        spawnedChildPid = null;
        seedLockedSingle('run_ac06_live_orch_cancel', 'nf6');
        await rtFence.confirmBlueprint('run_ac06_live_orch_cancel', { expectedDecisionVersion: 1 });
        await fStartedP;
        expect(spawnedChildPid).toBeGreaterThan(0);
        await rtFence.orchestratorCancelRun(env.orchCtx, {
          runId: 'run_ac06_live_orch_cancel',
          idempotencyKey: 'ac06_live_canc_01',
          expectedDecisionVersion: rtFence.getTaskDetail('run_ac06_live_orch_cancel').decisionVersion,
          reason: 'Stop live controlled child',
        });
        await rtFence.waitForIdle('run_ac06_live_orch_cancel');
        // Verify process actually exited
        let alive = true;
        for (let i = 0; i < 30; i++) {
          try {
            process.kill(spawnedChildPid!, 0);
            await new Promise((r) => setTimeout(r, 25));
          } catch {
            alive = false;
            break;
          }
        }
        expect(alive).toBe(false);
        const dbCheckCanc = openTekonDatabase({ filename: dbPath });
        try {
          const wfCanc = dbCheckCanc
            .prepare('select status, cancelled_by_principal_id, cancelled_by_principal_kind from workflow_instances where id = ?')
            .get('run_ac06_live_orch_cancel') as {
            status: string;
            cancelled_by_principal_id: string | null;
            cancelled_by_principal_kind: string | null;
          };
          expect(wfCanc).toEqual({
            status: 'cancelled',
            cancelled_by_principal_id: env.orchCtx.principal.id,
            cancelled_by_principal_kind: 'orchestrator',
          });
        } finally {
          dbCheckCanc.close();
        }
      } finally {
        await rtFence.shutdown();
      }

      // -----------------------------------------------------------------------
      // 6. R4-07: Run-level `worker_attention` via `run_attention_message` (0 blocked nodes!)
      //    MUST NOT be overridden by askHuman or cleared by answerQuestion / expiry;
      //    ONLY explicit `resumeTask(..., { resumeMode: 'attention' })` clears it!
      // -----------------------------------------------------------------------
      const runR407 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r407_run_attn',
        status: 'paused',
        pauseReason: 'worker_attention',
        blueprintStatus: 'locked',
      });
      env.db
        .prepare(`update workflow_instances set run_attention_message = 'GIT_PROBE_FAILED: repo check failed' where id = ?`)
        .run(runR407);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, created_at, updated_at)
           values ('n_r407_1', ?, ?, 'WaitAttn', 'coder', 'pending', 'none', '[]', '[]', 1, ?, ?)`,
        )
        .run(runR407, `phase_${runR407}_main`, now, now);
      const q407 = await env.runtime.orchestratorAskHuman(env.orchCtx, {
        runId: runR407,
        idempotencyKey: 'r407_ask_runattn_1',
        expectedDecisionVersion: 1,
        questionText: 'Orthogonal question under run attention',
      });
      expect(q407.pauseReason).toBe('worker_attention');
      const ans407 = await env.runtime.answerQuestion(
        runR407,
        { questionId: q407.question.id, answerText: 'Answered', expectedDecisionVersion: q407.decisionVersion },
        { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
      );
      expect(ans407.resumed).toBe(false);
      expect(env.runtime.getTaskDetail(runR407).status).toBe('paused');
      expect(env.runtime.getTaskDetail(runR407).pauseReason).toBe('worker_attention');
      // Explicit attention resume clears run_attention_message and resumes cleanly!
      const dv407 = env.runtime.getTaskDetail(runR407).decisionVersion;
      await env.runtime.resumeTask(runR407, { resumeMode: 'attention', expectedDecisionVersion: dv407 });
      await env.runtime.waitForIdle(runR407);
      expect(
        (env.db.prepare('select run_attention_message from workflow_instances where id = ?').get(runR407) as { run_attention_message: string | null }).run_attention_message,
      ).toBeNull();

      // -----------------------------------------------------------------------
      // 7. R4-08: All 5 compaction provenance combinations (missing worker, missing job,
      //    diff worker, diff job -> unknown_legacy/null/null; exact match -> remote_worker/W1/J1)!
      // -----------------------------------------------------------------------
      const cm408 = createContextManager({ db: env.db, writeQueue: createWriteQueue(), repoPath: env.repoPath });
      const provCases: Array<{
        runId: string;
        a: { w?: string; j?: string };
        b: { w?: string; j?: string };
        expectKind: string;
        expectW: string | null;
        expectJ: string | null;
      }> = [
        { runId: 'run_r408_miss_w', a: { w: 'w1', j: 'j1' }, b: { j: 'j1' }, expectKind: 'unknown_legacy', expectW: null, expectJ: null },
        { runId: 'run_r408_miss_j', a: { w: 'w1', j: 'j1' }, b: { w: 'w1' }, expectKind: 'unknown_legacy', expectW: null, expectJ: null },
        { runId: 'run_r408_diff_w', a: { w: 'w1', j: 'j1' }, b: { w: 'w2', j: 'j1' }, expectKind: 'unknown_legacy', expectW: null, expectJ: null },
        { runId: 'run_r408_diff_j', a: { w: 'w1', j: 'j1' }, b: { w: 'w1', j: 'j2' }, expectKind: 'unknown_legacy', expectW: null, expectJ: null },
        { runId: 'run_r408_same', a: { w: 'w1', j: 'j1' }, b: { w: 'w1', j: 'j1' }, expectKind: 'remote_worker', expectW: 'w1', expectJ: 'j1' },
      ];
      for (const pc of provCases) {
        seedDynamicRun(env.db, env.project.id, env.repoPath, { runId: pc.runId, status: 'paused', blueprintStatus: 'locked' });
        await cm408.appendGeneralEntry({
          runId: pc.runId,
          nodeId: 'n1',
          kind: 'handoff',
          content: 'Handoff A '.repeat(80),
          originKind: 'remote_worker',
          originWorkerId: pc.a.w ?? null,
          originJobId: pc.a.j ?? null,
        });
        await cm408.appendGeneralEntry({
          runId: pc.runId,
          nodeId: 'n1',
          kind: 'handoff',
          content: 'Handoff B '.repeat(80),
          originKind: 'remote_worker',
          originWorkerId: pc.b.w ?? null,
          originJobId: pc.b.j ?? null,
        });
        await cm408.appendGeneralEntry({ runId: pc.runId, kind: 'constraint', content: 'Tail 1' });
        await cm408.appendGeneralEntry({ runId: pc.runId, kind: 'constraint', content: 'Tail 2' });
        await cm408.compactContext(pc.runId);
        const row = env.db
          .prepare(`select origin_kind, origin_worker_id, origin_job_id from task_context_entries where run_id = ? and kind = 'handoff' and node_id is null and status = 'active'`)
          .get(pc.runId) as { origin_kind: string; origin_worker_id: string | null; origin_job_id: string | null };
        expect(row).toEqual({
          origin_kind: pc.expectKind,
          origin_worker_id: pc.expectW,
          origin_job_id: pc.expectJ,
        });
      }

      // -----------------------------------------------------------------------
      // 8. R4-S1: Combined large onlineWorkers (250) + large nodes (420) + multibyte UTF-8
      //    trims cleanly in O(log N) with explicit completeness flags and <= 256 KiB!
      // -----------------------------------------------------------------------
      const futureLease = new Date(Date.now() + 600_000).toISOString();
      const insPrn = env.hubDb.prepare(
        `insert into hub_principals (id, kind, label, token_sha256, scopes_json, project_ids_json, created_at, expires_at)
         values (?, 'worker', ?, ?, '["worker"]', ?, ?, ?)`,
      );
      const insWrk = env.hubDb.prepare(
        `insert into hub_workers (id, name, principal_id, status, os, arch, hostname, capabilities_json, policy_summary_json, max_concurrency, active_jobs, last_heartbeat_at, lease_expires_at, created_at, updated_at)
         values (?, ?, ?, 'online', 'linux', 'x64', 'h', ?, '{}', 2, 0, ?, ?, ?, ?)`,
      );
      for (let i = 0; i < 250; i++) {
        insPrn.run(`prn_s1_${i}`, `w-${i}`, `hash_s1_${i}`, JSON.stringify([env.project.id]), now, futureLease);
        insWrk.run(
          `wrk_s1_${i}`,
          `worker-节点-${i}`,
          `prn_s1_${i}`,
          JSON.stringify({ executors: ['mock'], labels: Array.from({ length: 12 }, (_, k) => `tag_中文_${i}_${k}`) }),
          now,
          futureLease,
          now,
          now,
        );
      }
      const runS1 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r4s1_combined_trim',
        status: 'paused',
        blueprintStatus: 'locked',
      });
      for (let i = 0; i < 420; i++) {
        env.db
          .prepare(
            `insert into nodes (id, run_id, name, role, status, workspace, gates, dependencies, node_order, placement_json, created_at, updated_at)
             values (?, ?, ?, 'coder', ?, 'none', '[]', '[]', ?, ?, ?, ?)`,
          )
          .run(
            `n_s1_${i}`,
            runS1,
            `节点🚀_${i}_${'中文多字节'.repeat(24)}`,
            i < 3 ? 'running' : 'passed',
            i + 1,
            JSON.stringify({ mode: 'prefer', preferredLabels: Array.from({ length: 8 }, (_, k) => `lbl_${i}_${k}`) }),
            now,
            now,
          );
      }
      const t0 = Date.now();
      const qS1 = await executeOrchestratorQueryStatus({
        hubDb: env.hubDb,
        projectId: env.project.id,
        runId: runS1,
        idempotencyKey: 'r4s1_combined_001',
        expectedDecisionVersion: null,
        principal: env.orchCtx.principal,
        surface: 'cli',
        userHome: env.userHome,
        systemActor: OWNER_ACTOR,
      });
      const elapsedS1 = Date.now() - t0;
      expect(elapsedS1).toBeLessThan(3_000);
      expect(qS1.projection.nodesTotalCount).toBe(420);
      expect(qS1.projection.nodesTruncated).toBe(true);
      expect(qS1.projection.onlineWorkersTotalCount).toBeGreaterThanOrEqual(250);
      expect(qS1.projection.onlineWorkersTruncated).toBe(true);
      // Active/running nodes preserved ahead of passed nodes!
      expect(qS1.projection.nodes.slice(0, 3).map((n) => n.nodeId)).toEqual(['n_s1_0', 'n_s1_1', 'n_s1_2']);
      const ledS1 = env.db
        .prepare('select accepted_response_json from orchestrator_command_ledger where command_id = ?')
        .get(qS1.commandId) as { accepted_response_json: string };
      expect(Buffer.byteLength(ledS1.accepted_response_json, 'utf8')).toBeLessThanOrEqual(
        ORCHESTRATOR_QUERY_LEDGER_MAX_JSON_BYTES,
      );
    } finally {
      await env.cleanup();
    }
  }, 30_000);

  it('closes R5-01..R5-08 core regressions & gaps: failed->rework execution, deferred recompute_handled_seq on dynamic planning crash, onBeforeFallbackInvocation atomic failover settlement, real worktree late-success Git fence, parallel sibling ownership release, empty/whitespace provenance, AC-03 post-gen pre-commit cancel, R4-07 expiry & reverse unlock, and v13->v14 upgraded query', async () => {
    const env = setupTestWorkspace();
    const { readFileSync } = await import('node:fs');
    try {
      const now = new Date().toISOString();
      const wsId = getProjectWorkspaceDbId(env.db);
      const dbPath = join(env.repoPath, '.tekon', 'tekon.sqlite');
      const makeBridge = (): PlacementHubBridge => ({
        projectId: env.project.id,
        workspaceDbId: wsId,
        hubTrustZone: 'local-trusted',
        routeWorker: (req) => routeToWorker(env.hubDb, req),
        enqueueEngineJob: (inp) => enqueueEngineWorkerJob(env.hubDb, { ...inp, actor: inp.actor ?? OWNER_ACTOR }),
        findEngineJobByDispatchKey: (k) => findEngineWorkerJobByDispatchKey(env.hubDb, k),
        commitEngineJobAnchor: (inp) => commitEngineWorkerJobAnchor(env.hubDb, inp),
        getWorkerJob: (id) => getWorkerJob(env.hubDb, id),
        listWorkerJobsForRun: (pid, rid) => listWorkerJobs(env.hubDb, { projectId: pid, runId: rid }),
        freezeQueuedJobsForRun: (inp) => freezeQueuedWorkerJobsForRun(env.hubDb, inp),
        unfreezeQueuedJobsForRun: (inp) => unfreezeQueuedWorkerJobsForRun(env.hubDb, inp),
        cancelJobsForRun: (inp) => cancelWorkerJobsForRun(env.hubDb, { ...inp, workspaceDbId: wsId, actor: OWNER_ACTOR }),
      });

      // -----------------------------------------------------------------------
      // 1. R5-02: `failed` Run -> reworkFromNode MUST reopen & ACTUALLY execute gen-2 to `passed`!
      // -----------------------------------------------------------------------
      const runFailRework = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r502_fail_rework',
        status: 'failed',
        blueprintStatus: 'locked',
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, last_diagnostic_code, created_at, updated_at)
           values ('n_r502', ?, ?, 'FailRework', 'coder', 'failed', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', 'provider-unavailable', ?, ?)`,
        )
        .run(runFailRework, `phase_${runFailRework}_main`, now, now);
      let gen2Executed = false;
      const rt502 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  gen2Executed = true;
                  return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'gen2 rework passed' };
                },
              },
            };
          },
        },
      });
      try {
        await rt502.reworkFromNode(runFailRework, 'n_r502', 'Fix after failure');
        await rt502.waitForIdle(runFailRework);
        expect(gen2Executed).toBe(true);
        expect(rt502.getTaskDetail(runFailRework).status).toBe('passed');
        expect(
          (env.db.prepare('select attempt_generation, status from nodes where id = ?').get('n_r502') as { attempt_generation: number; status: string }),
        ).toEqual({ attempt_generation: 2, status: 'passed' });

        // R5-02 part B: `failed -> rework` while another blocker (open human question) exists MUST NOT unfreeze or run until question is answered!
        const runFailReworkBlk = seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: 'run_r502_fail_rework_blk',
          status: 'failed',
          blueprintStatus: 'locked',
        });
        env.db
          .prepare(`update workflow_instances set queue_freeze_since_at = ?, freeze_epoch = 1 where id = ?`)
          .run(now, runFailReworkBlk);
        env.db
          .prepare(
            `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, created_at, updated_at)
             values ('n_r502_blk', ?, ?, 'FailReworkBlk', 'coder', 'failed', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?)`,
          )
          .run(runFailReworkBlk, `phase_${runFailReworkBlk}_main`, now, now);
        env.db
          .prepare(
            `insert into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, created_at, updated_at)
             values ('q_r502_blk', ?, ?, 'orchestrator', 'Hold rework until answered', '[]', 'open', ?, ?)`,
          )
          .run(runFailReworkBlk, env.orchCtx.principal.id, now, now);
        gen2Executed = false;
        await rt502.reworkFromNode(runFailReworkBlk, 'n_r502_blk', 'Fix but blocked by open question');
        await rt502.waitForIdle(runFailReworkBlk);
        expect(gen2Executed).toBe(false);
        expect(rt502.getTaskDetail(runFailReworkBlk).status).toBe('paused');
        expect(rt502.getTaskDetail(runFailReworkBlk).pauseReason).toBe('awaiting_human_answer');
        expect(
          (env.db.prepare('select queue_freeze_since_at from workflow_instances where id = ?').get(runFailReworkBlk) as { queue_freeze_since_at: string | null }).queue_freeze_since_at,
        ).toBe(now);
        await rt502.answerQuestion(
          runFailReworkBlk,
          { questionId: 'q_r502_blk', answerText: 'Proceed now', expectedDecisionVersion: rt502.getTaskDetail(runFailReworkBlk).decisionVersion },
          { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
        );
        await rt502.waitForIdle(runFailReworkBlk);
        expect(gen2Executed).toBe(true);
        expect(rt502.getTaskDetail(runFailReworkBlk).status).toBe('passed');
      } finally {
        await rt502.shutdown();
      }

      // -----------------------------------------------------------------------
      // 2. R5-03: Dynamic planning crash AFTER reconcileRemoteWorkerJobs & BEFORE planning commits
      //    MUST preserve recompute_requested_seq > recompute_handled_seq so second restart STILL discovers & completes!
      // -----------------------------------------------------------------------
      const run503 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r503_recompute_crash',
        status: 'paused',
        blueprintStatus: 'planning',
      });
      env.db.prepare(`update workflow_instances set pause_reason = 'awaiting_human_answer' where id = ?`).run(run503);
      env.db
        .prepare(
          `insert into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, created_at, updated_at)
           values ('q_r503', ?, ?, 'orchestrator', 'Answer then crash', '[]', 'open', ?, ?)`,
        )
        .run(run503, env.orchCtx.principal.id, now, now);
      let block503Release!: () => void;
      const block503Gate = new Promise<void>((r) => {
        block503Release = r;
      });
      let hit503!: () => void;
      const hit503P = new Promise<void>((r) => {
        hit503 = r;
      });
      const rt503Crash = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot() {
            hit503();
            await block503Gate;
            return makeDiscovery().getSnapshot();
          },
          async refresh() {
            return makeDiscovery().getSnapshot();
          },
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: { name: d, async runAgent() { return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: '{}' }; } },
            };
          },
        },
        placementHubBridge: makeBridge(),
      });
      await rt503Crash.answerQuestion(
        run503,
        { questionId: 'q_r503', answerText: 'Go plan', expectedDecisionVersion: 1 },
        { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
      );
      await hit503P;
      const shut503 = rt503Crash.shutdown();
      block503Release();
      await shut503;
      // After crash before planning committed: recompute_requested_seq MUST STILL exceed recompute_handled_seq!
      const seqAfterCrash = env.db
        .prepare('select recompute_requested_seq, recompute_handled_seq, blueprint_status from workflow_instances where id = ?')
        .get(run503) as { recompute_requested_seq: number; recompute_handled_seq: number; blueprint_status: string };
      expect(seqAfterCrash.recompute_requested_seq).toBeGreaterThan(seqAfterCrash.recompute_handled_seq);
      expect(seqAfterCrash.blueprint_status).toBe('planning');
      // Fresh runtime after restart rediscovers & completes planning -> enters blueprint_review & catches up handled_seq!
      const db503B = openTekonDatabase({ filename: dbPath });
      const rt503Recover = createWorkbenchRuntime({
        db: db503B,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  return {
                    provider: d as 'mock',
                    exitCode: 0,
                    durationMs: 5,
                    outputFiles: [],
                    assistantText: '{"summary":"R503 recovered","nodes":[{"id":"np503","name":"N503","roleId":"coder"}]}',
                  };
                },
              },
            };
          },
        },
        placementHubBridge: makeBridge(),
      });
      try {
        await rt503Recover.reconcileRemoteWorkerJobs(run503);
        await rt503Recover.waitForIdle(run503);
        expect(rt503Recover.getTaskDetail(run503).blueprintStatus).toBe('review');
        const seqAfterRec = db503B
          .prepare('select recompute_requested_seq, recompute_handled_seq from workflow_instances where id = ?')
          .get(run503) as { recompute_requested_seq: number; recompute_handled_seq: number };
        expect(seqAfterRec.recompute_handled_seq).toBe(seqAfterRec.recompute_requested_seq);
      } finally {
        await rt503Recover.shutdown();
        db503B.close();
      }

      // -----------------------------------------------------------------------
      // 3. R5-04: Session-reuse fallback (`onBeforeFallbackInvocation`) settles `:resume_miss` (1 failover unit)
      //    and pauses on open question -> answer -> resume -> total reassignment_units MUST be strictly 1!
      // -----------------------------------------------------------------------
      const run504 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r504_resume_miss_fo',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run504);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, fallback_state_json, created_at, updated_at)
           values ('n_r504', ?, ?, 'FoResumeMiss', 'coder', 'pending', 'none', '[]', '[]', 1, 1, 'mock', 'mock-default', ?, ?, ?)`,
        )
        .run(
          run504,
          `phase_${run504}_main`,
          JSON.stringify({
            pendingFailoverReassign: {
              attemptGeneration: 1,
              targetDriver: 'mock',
              targetModel: 'mock-default',
              settlementKey: 'fo_r504_key_1',
            },
          }),
          now,
          now,
        );
      let r504Calls = 0;
      const rt504 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent(inp: { onBeforeFallbackInvocation?: (first: { tokenUsage?: { inputTokens: number; outputTokens: number } }) => Promise<void> }) {
                  r504Calls += 1;
                  if (r504Calls === 1 && inp.onBeforeFallbackInvocation) {
                    // Insert open question right before fallback invocation so onBeforeFallbackInvocation settles `:resume_miss` and throws QUESTION_PAUSED_BEFORE_FALLBACK!
                    env.db
                      .prepare(
                        `insert into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, created_at, updated_at)
                         values ('q_r504_miss', ?, ?, 'orchestrator', 'Block fallback', '[]', 'open', ?, ?)`,
                      )
                      .run(run504, env.orchCtx.principal.id, now, now);
                    await inp.onBeforeFallbackInvocation({ tokenUsage: { inputTokens: 10, outputTokens: 5 } });
                  }
                  return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'r504 done' };
                },
              },
            };
          },
        },
      });
      try {
        await rt504.resumeTask(run504, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt504.waitForIdle(run504);
        expect(rt504.getTaskDetail(run504).pauseReason).toBe('awaiting_human_answer');
        const dv504 = rt504.getTaskDetail(run504).decisionVersion;
        await rt504.answerQuestion(
          run504,
          { questionId: 'q_r504_miss', answerText: 'Continue after miss', expectedDecisionVersion: dv504 },
          { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
        );
        await rt504.waitForIdle(run504);
        expect(rt504.getTaskDetail(run504).status).toBe('passed');
        const sumReassign = (
          env.db
            .prepare(`select coalesce(sum(reassignment_units), 0) as total from run_budget_events where run_id = ?`)
            .get(run504) as { total: number }
        ).total;
        expect(sumReassign).toBe(1);
      } finally {
        await rt504.shutdown();
      }

      // -----------------------------------------------------------------------
      // 4. R5-05: Real Git worktree late-success competition -> cancelTask commits BEFORE Git promote ->
      //    delivery branch HEAD & nodes.commit_sha & workflow_instances.source_commit remain UNTOUCHED!
      // -----------------------------------------------------------------------
      const run505Wt = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r505_wt_fence',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run505Wt);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, created_at, updated_at)
           values ('n_r505_wt', ?, ?, 'WtFence', 'coder', 'pending', 'worktree', '[]', '[]', 1, 'mock', 'mock-default', ?, ?)`,
        )
        .run(run505Wt, `phase_${run505Wt}_main`, now, now);
      let wtHit!: () => void;
      const wtHitP = new Promise<void>((r) => {
        wtHit = r;
      });
      let wtRel!: () => void;
      const wtGate = new Promise<void>((r) => {
        wtRel = r;
      });
      const rt505 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent(inp: { worktreeLease: { worktreePath: string } }) {
                  writeFileSync(join(inp.worktreeLease.worktreePath, 'stale-edit.txt'), 'should never promote\n', 'utf8');
                  wtHit();
                  await wtGate;
                  return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'stale wt success' };
                },
              },
            };
          },
        },
      });
      try {
        await rt505.resumeTask(run505Wt, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await wtHitP;
        const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: env.repoPath, encoding: 'utf8' }).trim();
        const canc505P = rt505.cancelTask(run505Wt);
        for (let i = 0; i < 100; i++) {
          const st = (env.db.prepare('select status from workflow_instances where id = ?').get(run505Wt) as { status: string }).status;
          if (st === 'cancelled') break;
          await new Promise((r) => setTimeout(r, 10));
        }
        wtRel();
        await canc505P;
        await rt505.waitForIdle(run505Wt);
        const nodeWtAfter = env.db
          .prepare('select status, commit_sha, active_owner_id from nodes where id = ?')
          .get('n_r505_wt') as { status: string; commit_sha: string | null; active_owner_id: string | null };
        expect(nodeWtAfter.status).toBe('cancelled');
        expect(nodeWtAfter.commit_sha).toBeNull();
        expect(nodeWtAfter.active_owner_id).toBeNull();
        const wfWtAfter = env.db
          .prepare('select status, source_commit from workflow_instances where id = ?')
          .get(run505Wt) as { status: string; source_commit: string | null };
        expect(wfWtAfter.status).toBe('cancelled');
        expect(wfWtAfter.source_commit).toBe(headBefore);
        // Verify delivery branch ref was NOT promoted beyond headBefore after cancel!
        let delivHeadAfterCancel: string | null = null;
        try {
          delivHeadAfterCancel = execFileSync('git', ['rev-parse', `refs/heads/tekon-delivery/${run505Wt}`], {
            cwd: env.repoPath,
            encoding: 'utf8',
          }).trim();
        } catch {
          delivHeadAfterCancel = null;
        }
        expect(delivHeadAfterCancel === null || delivHeadAfterCancel === headBefore).toBe(true);
      } finally {
        await rt505.shutdown();
      }

      // R5-05 part B: Late failNode AFTER cancelTask + fallback_choice cancel race MUST NOT mutate cancelled node/Run!
      const run505FailRace = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r505_late_fail_race',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run505FailRace);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, created_at, updated_at)
           values ('n_r505_fail', ?, ?, 'LateFail', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', ?, ?)`,
        )
        .run(run505FailRace, `phase_${run505FailRace}_main`, now, now);
      let failRaceHit!: () => void;
      const failRaceHitP = new Promise<void>((r) => {
        failRaceHit = r;
      });
      let failRaceRel!: () => void;
      const failRaceGate = new Promise<void>((r) => {
        failRaceRel = r;
      });
      const rt505Fail = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  failRaceHit();
                  await failRaceGate;
                  // Return non-transient failure AFTER cancel committed (hits failNode directly with zero backoff!)
                  return {
                    provider: d as 'mock',
                    exitCode: 1,
                    durationMs: 5,
                    outputFiles: [],
                    stderr: 'late fatal failure after cancel',
                  };
                },
              },
            };
          },
        },
      });
      try {
        await rt505Fail.resumeTask(run505FailRace, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await failRaceHitP;
        const cFailP = rt505Fail.cancelTask(run505FailRace);
        for (let i = 0; i < 100; i++) {
          const st = (env.db.prepare('select status from workflow_instances where id = ?').get(run505FailRace) as { status: string }).status;
          if (st === 'cancelled') break;
          await new Promise((r) => setTimeout(r, 10));
        }
        failRaceRel();
        await cFailP;
        await rt505Fail.waitForIdle(run505FailRace);
        expect(rt505Fail.getTaskDetail(run505FailRace).status).toBe('cancelled');
        expect(
          (env.db.prepare('select status, pause_reason, active_owner_id from nodes where id = ?').get('n_r505_fail') as { status: string; pause_reason: string | null; active_owner_id: string | null }),
        ).toEqual({ status: 'cancelled', pause_reason: null, active_owner_id: null });
      } finally {
        await rt505Fail.shutdown();
      }

      // -----------------------------------------------------------------------
      // 5. R5-06: Parallel wave A & B -> A fails first (Run becomes `failed`), B finishes cleanly ->
      //    B MUST release local ownership (`status = 'passed'`, `active_owner_id = null`) -> retry A -> entire DAG passes!
      // -----------------------------------------------------------------------
      const run506 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r506_parallel_rel',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run506);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, created_at, updated_at)
           values ('n_p_a', ?, ?, 'ParA', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', ?, ?),
                  ('n_p_b', ?, ?, 'ParB', 'coder', 'pending', 'none', '[]', '[]', 2, 'mock', 'mock-default', ?, ?)`,
        )
        .run(run506, `phase_${run506}_main`, now, now, run506, `phase_${run506}_main`, now, now);
      let aFailsOnce = true;
      let bStarted!: () => void;
      const bStartedP = new Promise<void>((r) => {
        bStarted = r;
      });
      let bRelease!: () => void;
      const bGate = new Promise<void>((r) => {
        bRelease = r;
      });
      const rt506 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent(inp: { worktreeLease: { nodeId: string } }) {
                  if (inp.worktreeLease.nodeId === 'n_p_a') {
                    await bStartedP;
                    if (aFailsOnce) {
                      aFailsOnce = false;
                      setTimeout(() => bRelease(), 30);
                      return {
                        provider: d as 'mock',
                        exitCode: 1,
                        durationMs: 5,
                        outputFiles: [],
                        stderr: 'A fatal task error',
                      };
                    }
                    return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'A retried ok' };
                  }
                  bStarted();
                  await bGate;
                  return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'B finished ok' };
                },
              },
            };
          },
        },
      });
      try {
        await rt506.resumeTask(run506, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt506.waitForIdle(run506);
        const nodeBAfterA = env.db
          .prepare('select status, active_owner_kind, active_owner_id from nodes where id = ?')
          .get('n_p_b') as { status: string; active_owner_kind: string | null; active_owner_id: string | null };
        expect(nodeBAfterA).toEqual({ status: 'passed', active_owner_kind: null, active_owner_id: null });
        // Retry A -> entire DAG converges cleanly to `passed`!
        await rt506.retryNode(run506, 'n_p_a');
        await rt506.waitForIdle(run506);
        expect(rt506.getTaskDetail(run506).status).toBe('passed');
      } finally {
        await rt506.shutdown();
      }

      // R5-06 part B: Parallel wave A fails first, B ALSO fails -> B MUST release local ownership (`status = 'failed', active_owner_id = null`) -> retry A & B -> DAG passes!
      const run506Fail = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r506_parallel_both_fail',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run506Fail);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, created_at, updated_at)
           values ('n_pf_a', ?, ?, 'ParFA', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', ?, ?),
                  ('n_pf_b', ?, ?, 'ParFB', 'coder', 'pending', 'none', '[]', '[]', 2, 'mock', 'mock-default', ?, ?)`,
        )
        .run(run506Fail, `phase_${run506Fail}_main`, now, now, run506Fail, `phase_${run506Fail}_main`, now, now);
      let pfAFails = true;
      let pfBFails = true;
      let pfBStart!: () => void;
      const pfBStartP = new Promise<void>((r) => {
        pfBStart = r;
      });
      let pfBRel!: () => void;
      const pfBGate = new Promise<void>((r) => {
        pfBRel = r;
      });
      const rt506Fail = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent(inp: { worktreeLease: { nodeId: string } }) {
                  if (inp.worktreeLease.nodeId === 'n_pf_a') {
                    if (pfAFails) {
                      await pfBStartP;
                      pfAFails = false;
                      setTimeout(() => pfBRel(), 30);
                      return { provider: d as 'mock', exitCode: 1, durationMs: 5, outputFiles: [], stderr: 'FA fatal fail' };
                    }
                    return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'FA ok' };
                  }
                  if (pfBFails) {
                    pfBStart();
                    await pfBGate;
                    pfBFails = false;
                    return { provider: d as 'mock', exitCode: 1, durationMs: 5, outputFiles: [], stderr: 'FB fatal fail' };
                  }
                  return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'FB ok' };
                },
              },
            };
          },
        },
      });
      try {
        await rt506Fail.resumeTask(run506Fail, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt506Fail.waitForIdle(run506Fail);
        expect(
          env.db.prepare('select status, active_owner_kind, active_owner_id from nodes where id = ?').get('n_pf_b'),
        ).toEqual({ status: 'failed', active_owner_kind: null, active_owner_id: null });
        await rt506Fail.retryNode(run506Fail, 'n_pf_a');
        await rt506Fail.waitForIdle(run506Fail);
        await rt506Fail.retryNode(run506Fail, 'n_pf_b');
        await rt506Fail.waitForIdle(run506Fail);
        expect(rt506Fail.getTaskDetail(run506Fail).status).toBe('passed');
      } finally {
        await rt506Fail.shutdown();
      }

      // -----------------------------------------------------------------------
      // 6. R5-07: Empty string '' & whitespace '   ' workerId/jobId MUST downgrade to `unknown_legacy`
      //    and persist identically after DB reopen + executeOrchestratorQueryStatus!
      // -----------------------------------------------------------------------
      const cm507 = createContextManager({ db: env.db, writeQueue: createWriteQueue(), repoPath: env.repoPath });
      for (const blankCase of [
        { runId: 'run_r507_empty_w', w: '', j: 'job_ok' },
        { runId: 'run_r507_ws_j', w: 'wrk_ok', j: '   ' },
      ]) {
        seedDynamicRun(env.db, env.project.id, env.repoPath, { runId: blankCase.runId, status: 'paused', blueprintStatus: 'locked' });
        // Direct SQL insert bypassing appendGeneralEntry normalization to also test legacy dirty rows!
        env.db
          .prepare(
            `insert into task_context_entries (id, run_id, node_id, kind, content, status, attempt_generation, origin_kind, origin_worker_id, origin_job_id, created_at)
             values (?, ?, 'n1', 'handoff', ?, 'active', 1, 'remote_worker', ?, ?, ?),
                    (?, ?, 'n1', 'handoff', ?, 'active', 1, 'remote_worker', ?, ?, ?)`,
          )
          .run(
            `ctx_a_${blankCase.runId}`,
            blankCase.runId,
            'Blank A '.repeat(80),
            blankCase.w,
            blankCase.j,
            now,
            `ctx_b_${blankCase.runId}`,
            blankCase.runId,
            'Blank B '.repeat(80),
            blankCase.w,
            blankCase.j,
            now,
          );
        await cm507.appendGeneralEntry({ runId: blankCase.runId, kind: 'constraint', content: 'T1' });
        await cm507.appendGeneralEntry({ runId: blankCase.runId, kind: 'constraint', content: 'T2' });
        await cm507.compactContext(blankCase.runId);
        const db507 = openTekonDatabase({ filename: dbPath });
        try {
          const q507 = await executeOrchestratorQueryStatus({
            hubDb: env.hubDb,
            projectId: env.project.id,
            runId: blankCase.runId,
            idempotencyKey: `q507_${blankCase.runId}`,
            expectedDecisionVersion: null,
            principal: env.orchCtx.principal,
            surface: 'cli',
            userHome: env.userHome,
            systemActor: OWNER_ACTOR,
            mountedProject: { db: db507, repoPath: env.repoPath, writeQueue: createWriteQueue() },
          });
          const compacted = db507
            .prepare(`select id, origin_kind, origin_worker_id, origin_job_id from task_context_entries where run_id = ? and kind = 'handoff' and node_id is null and status = 'active'`)
            .get(blankCase.runId) as { id: string; origin_kind: string; origin_worker_id: string | null; origin_job_id: string | null };
          expect(compacted.origin_kind).toBe('unknown_legacy');
          expect(compacted.origin_worker_id).toBeNull();
          expect(compacted.origin_job_id).toBeNull();
          const projItem = q507.projection.untrustedRemoteOutputs.items.find((i) => i.sourceRef.contextEntryId === compacted.id);
          expect(projItem?.origin).toBe('unknown_legacy');
        } finally {
          db507.close();
        }
      }

      // -----------------------------------------------------------------------
      // 7. R5-08 (R4-07 reverse unlock & natural expiry) + AC-03 post-generation pre-commit cancel barrier
      //    + genuine v13->v14 upgraded DB restart query!
      // -----------------------------------------------------------------------
      const run508Attn = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r508_attn_rev',
        status: 'paused',
        pauseReason: 'worker_attention',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set run_attention_message = 'GIT_PROBE_FAILED: check' where id = ?`).run(run508Attn);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, created_at, updated_at)
           values ('n_508_att', ?, ?, 'AttRev', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', ?, ?)`,
        )
        .run(run508Attn, `phase_${run508Attn}_main`, now, now);
      expect(env.runtime.getTaskDetail(run508Attn).runAttentionMessage).toBe('GIT_PROBE_FAILED: check');
      // Natural expiry under run_attention_message MUST preserve worker_attention!
      env.db
        .prepare(
          `insert into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, expires_at, created_at, updated_at)
           values ('q_508_exp', ?, ?, 'orchestrator', 'Expire under run attn', '[]', 'open', ?, ?, ?)`,
        )
        .run(run508Attn, env.orchCtx.principal.id, new Date(Date.now() - 500).toISOString(), now, now);
      await env.runtime.sweepExpiredRunQuestions(run508Attn);
      expect(env.runtime.getTaskDetail(run508Attn).pauseReason).toBe('worker_attention');
      // Reverse unlock: ask new open question -> clear run_attention_message FIRST -> stays paused at awaiting_human_answer -> answer -> resumes!
      const q508Rev = await env.runtime.orchestratorAskHuman(env.orchCtx, {
        runId: run508Attn,
        idempotencyKey: 'r508_rev_ask_0001',
        expectedDecisionVersion: env.runtime.getTaskDetail(run508Attn).decisionVersion,
        questionText: 'Reverse unlock q',
      });
      await env.runtime.resumeTask(run508Attn, { resumeMode: 'attention', expectedDecisionVersion: q508Rev.decisionVersion });
      expect(env.runtime.getTaskDetail(run508Attn).runAttentionMessage).toBeNull();
      expect(env.runtime.getTaskDetail(run508Attn).status).toBe('paused');
      expect(env.runtime.getTaskDetail(run508Attn).pauseReason).toBe('awaiting_human_answer');
      await env.runtime.answerQuestion(
        run508Attn,
        { questionId: q508Rev.question.id, answerText: 'Now resume', expectedDecisionVersion: env.runtime.getTaskDetail(run508Attn).decisionVersion },
        { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
      );
      await env.runtime.waitForIdle(run508Attn);
      expect(env.runtime.getTaskDetail(run508Attn).status).toBe('passed');

      // AC-03 post-generation pre-commit cancel barrier: runAgent RETURNS valid JSON while writeQueue is held right before blueprint_review commit!
      const qAc03Post = createWriteQueue();
      let postGenHoldRel!: () => void;
      const postGenHold = new Promise<void>((r) => {
        postGenHoldRel = r;
      });
      let returnedJson!: () => void;
      const returnedJsonP = new Promise<void>((r) => {
        returnedJson = r;
      });
      const rtAc03Post = createWorkbenchRuntime({
        db: env.db,
        writeQueue: qAc03Post,
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  // Hold writeQueue right as runAgent returns valid blueprint JSON so blueprint commit queues behind our barrier!
                  void qAc03Post.enqueue(async () => {
                    returnedJson();
                    await postGenHold;
                  });
                  return {
                    provider: d as 'mock',
                    exitCode: 0,
                    durationMs: 5,
                    outputFiles: [],
                    assistantText: '{"summary":"POST_GEN_SHOULD_NOT_COMMIT","nodes":[{"id":"np03","name":"N03","roleId":"coder"}]}',
                  };
                },
              },
            };
          },
        },
      });
      try {
        const tPostGen = await rtAc03Post.createTask({ mode: 'dynamic', prompt: 'AC-03 post-gen pre-commit cancel' });
        await returnedJsonP;
        // Commit `cancelled` directly in DB (simulating concurrent cancel winning the commit lock right BEFORE planner's review commit!)
        env.db
          .prepare(`update workflow_instances set status = 'cancelled', pause_reason = null, decision_version = decision_version + 1 where id = ?`)
          .run(tPostGen.runId);
        postGenHoldRel();
        await rtAc03Post.waitForIdle(tPostGen.runId);
        const detPostGen = rtAc03Post.getTaskDetail(tPostGen.runId);
        expect(detPostGen.status).toBe('cancelled');
        expect(detPostGen.blueprintStatus).not.toBe('review');
      } finally {
        await rtAc03Post.shutdown();
      }

      // Genuine v13->v14 static fixture upgrade -> reopen -> executeOrchestratorQueryStatus sees `unknown_legacy` provenance!
      const v13Repo = join(env.root, 'repo-v13-ac09');
      mkdirSync(join(v13Repo, '.tekon'), { recursive: true });
      execFileSync('git', ['init', '-b', 'main', v13Repo], { stdio: 'ignore' });
      const v13Sql = readFileSync(join(REPO_ROOT_DIR, 'packages/core/__tests__/fixtures/project-v13.sql'), 'utf8');
      const v13DbPath = join(v13Repo, '.tekon', 'tekon.sqlite');
      const DatabaseCtor = (await import('better-sqlite3')).default;
      const rawV13 = new DatabaseCtor(v13DbPath);
      rawV13.function('tekon_project_writer_protocol_version', () => 13);
      rawV13.exec(v13Sql);
      rawV13
        .prepare(`insert into projects (id, name, repo_path, created_at) values ('p_v13', 'V13', ?, ?)`)
        .run(v13Repo, now);
      rawV13
        .prepare(`insert into demands (id, title, body, source, created_at) values ('d_v13', 'V13', 'Body', 'workbench', ?)`)
        .run(now);
      rawV13
        .prepare(`insert into workflow_instances (id, project_id, demand_id, status, kind, mode, blueprint_status, decision_version, created_at, updated_at) values ('run_v13_leg', 'p_v13', 'd_v13', 'paused', 'workflow', 'dynamic', 'locked', 1, ?, ?)`)
        .run(now, now);
      rawV13
        .prepare(`insert into task_context_entries (id, run_id, kind, content, status, attempt_generation, created_at) values ('ctx_v13_leg', 'run_v13_leg', 'handoff', 'Pre-v14 handoff content', 'active', 1, ?)`)
        .run(now);
      rawV13.close();
      // Upgrade v13 -> v14, close, reopen fresh, and query via executeOrchestratorQueryStatus!
      const upgDb = openTekonDatabase({ filename: v13DbPath });
      migrateDatabase(upgDb);
      upgDb.close();
      const projV13 = addHubProject(env.hubDb, { repoPath: v13Repo, name: 'V13Proj' });
      const issuedV13 = issueOrchestratorPrincipal(env.hubDb, {
        label: 'orch-v13',
        projectIds: [projV13.id],
        ttlDays: 7,
        issuer: OWNER_ACTOR,
      });
      const qV13 = await executeOrchestratorQueryStatus({
        hubDb: env.hubDb,
        projectId: projV13.id,
        runId: 'run_v13_leg',
        idempotencyKey: 'ac09_v13_upgraded_01',
        expectedDecisionVersion: null,
        principal: issuedV13.principal,
        surface: 'cli',
        userHome: env.userHome,
        systemActor: OWNER_ACTOR,
      });
      const v13Item = qV13.projection.untrustedRemoteOutputs.items.find(
        (i) => i.sourceRef.contextEntryId === 'ctx_v13_leg',
      );
      expect(v13Item?.origin).toBe('unknown_legacy');
      expect(v13Item?.rawSha256).toBe(
        createHash('sha256').update(Buffer.from('Pre-v14 handoff content', 'utf8')).digest('hex'),
      );
    } finally {
      await env.cleanup();
    }
  }, 30_000);

  it('closes R6-01..R6-08: post-unfreeze job TTL immunity, dynamic NULL blueprint convergence, abrupt planning crash fence, auto-failover & external-handoff cancel fences, parallel fallback/budget ownership release, uncompacted/raw provenance downgrade, real resumeThreadId session-reuse, post-abort-check Git/failNode barriers, and exact post-parse AC-03 cancel barrier', async () => {
    const env = setupTestWorkspace();
    const dbPath = join(env.repoPath, '.tekon', 'tekon.sqlite');
    const now = new Date().toISOString();
    const wsId = getProjectWorkspaceDbId(env.db);
    const makeBridge = (): PlacementHubBridge => ({
      projectId: env.project.id,
      workspaceDbId: wsId,
      listOnlineWorkers: async () => [],
      enqueueEngineJob: async () => {
        throw new Error('unused');
      },
      findEngineJobByDispatchKey: async () => null,
      commitEngineJobAnchor: async () => {},
      listWorkerJobsForRun: async (pid, rid) =>
        listWorkerJobs(env.hubDb, { projectId: pid, runId: rid }),
      cancelJobsForRun: async () => 0,
      freezeQueuedJobsForRun: async (inp) =>
        freezeQueuedWorkerJobsForRun(env.hubDb, { ...inp, workspaceDbId: wsId }),
      unfreezeQueuedJobsForRun: async (inp) =>
        unfreezeQueuedWorkerJobsForRun(env.hubDb, { ...inp, workspaceDbId: wsId }),
      getWorkerJob: async (jid) => getWorkerJob(env.hubDb, jid),
    });

    try {
      // -----------------------------------------------------------------------
      // 1. R6-01: Human answer marks unfreeze outbox completed; post-unfreeze new Job B
      //    and normal-expired Job C MUST NOT be extended/resurrected by replayed old-epoch unfreeze!
      // -----------------------------------------------------------------------
      const run601 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r601_ttl_immune',
        status: 'paused',
        pauseReason: 'awaiting_human_answer',
        blueprintStatus: 'locked',
      });
      const frozenAt601 = new Date(Date.now() - 600_000).toISOString(); // 10 minutes ago
      env.db
        .prepare(`update workflow_instances set freeze_epoch = 1, queue_freeze_since_at = ? where id = ?`)
        .run(frozenAt601, run601);
      env.db
        .prepare(
          `insert into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, created_at, updated_at)
           values ('q_r601', ?, ?, 'orchestrator', 'Answer to unfreeze', '[]', 'open', ?, ?)`,
        )
        .run(run601, env.orchCtx.principal.id, frozenAt601, frozenAt601);
      const rt601 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: createProviderAdapterResolver({ repoPath: env.repoPath, defaultDriver: 'mock' }),
        placementHubBridge: makeBridge(),
      });
      try {
        await rt601.answerQuestion(
          run601,
          { questionId: 'q_r601', answerText: 'Unfreeze now', expectedDecisionVersion: 1 },
          { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
        );
        // Direct unfreeze MUST mark its own outbox row completed!
        const out601 = env.db
          .prepare(`select completed_at from orchestrator_post_commit_outbox where dedup_key = 'orch_unfreeze_ans:q_r601'`)
          .get() as { completed_at: string | null };
        expect(out601.completed_at).not.toBeNull();
        // Enqueue new Job B AFTER answerQuestion (TTL 30s) AND normal-expired Job C AFTER answerQuestion
        const { job: jobB } = enqueueEngineWorkerJob(env.hubDb, {
          projectId: env.project.id,
          workspaceDbId: wsId,
          runId: run601,
          nodeId: 'n_r601_b',
          attemptGeneration: 1,
          expectedRunExecutionEpoch: 1,
          driver: 'mock',
          placement: { mode: 'prefer', queueTtlMs: 30_000 },
          requiresWrite: false,
          payload: { prompt: 'new job B', driver: 'mock', model: 'mock-default' },
          actor: OWNER_ACTOR,
        });
        const origDeadlineB = getWorkerJob(env.hubDb, jobB.id)!.queueDeadlineAt;
        const { job: jobC } = enqueueEngineWorkerJob(env.hubDb, {
          projectId: env.project.id,
          workspaceDbId: wsId,
          runId: run601,
          nodeId: 'n_r601_c',
          attemptGeneration: 1,
          expectedRunExecutionEpoch: 1,
          driver: 'mock',
          placement: { mode: 'prefer', queueTtlMs: 30_000 },
          requiresWrite: false,
          payload: { prompt: 'expired job C', driver: 'mock', model: 'mock-default' },
          actor: OWNER_ACTOR,
        });
        env.hubDb
          .prepare(`update hub_worker_jobs set status = 'needs_worker_attention', attention_reason = 'queue_ttl_expired' where id = ?`)
          .run(jobC.id);
        // Replay stale epoch-1 unfreeze directly -> MUST NOT extend Job B OR resurrect Job C!
        const unf601 = unfreezeQueuedWorkerJobsForRun(env.hubDb, {
          projectId: env.project.id,
          workspaceDbId: wsId,
          runId: run601,
          freezeEpoch: 1,
          frozenAtIso: frozenAt601,
        });
        expect(unf601).not.toContain(jobB.id);
        expect(unf601).not.toContain(jobC.id);
        expect(getWorkerJob(env.hubDb, jobB.id)!.queueDeadlineAt).toBe(origDeadlineB);
        expect(getWorkerJob(env.hubDb, jobC.id)!.status).toBe('needs_worker_attention');
      } finally {
        await rt601.shutdown();
      }

      // -----------------------------------------------------------------------
      // 2. R6-03 + R6-08 #1: (a) dynamic + blueprint_status=NULL + pending recompute -> single planning run & convergence!
      //    (b) zero-Hub-jobs reconcileRemoteWorkerJobs -> abrupt crash WITHOUT shutdown -> DB preserves pending recompute -> fresh instance recovers once!
      // -----------------------------------------------------------------------
      const run603Null = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r603_null_bp',
        status: 'running',
        blueprintStatus: null,
      });
      env.db
        .prepare(`update workflow_instances set blueprint_status = null, recompute_requested_seq = 2, recompute_handled_seq = 0 where id = ?`)
        .run(run603Null);
      let nullPlanCalls = 0;
      const rt603Null = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  nullPlanCalls += 1;
                  return {
                    provider: d as 'mock',
                    exitCode: 0,
                    durationMs: 5,
                    outputFiles: [],
                    assistantText: '{"summary":"R603 NULL plan","nodes":[{"id":"np603","name":"N603","roleId":"coder"}]}',
                  };
                },
              },
            };
          },
        },
        placementHubBridge: makeBridge(),
      });
      try {
        await rt603Null.reconcileRemoteWorkerJobs(run603Null);
        await rt603Null.waitForIdle(run603Null);
        expect(nullPlanCalls).toBe(1);
        expect(rt603Null.getTaskDetail(run603Null).blueprintStatus).toBe('review');
        const seq603 = env.db
          .prepare('select recompute_requested_seq, recompute_handled_seq, planning_generation from workflow_instances where id = ?')
          .get(run603Null) as { recompute_requested_seq: number; recompute_handled_seq: number; planning_generation: number };
        expect(seq603.recompute_handled_seq).toBe(seq603.recompute_requested_seq);
        expect(seq603.planning_generation).toBe(2);
      } finally {
        await rt603Null.shutdown();
      }

      // R6-08 #1: Abrupt crash BEFORE planning claims (NO shutdown() call before inspecting DB!) after reconcileRemoteWorkerJobs zero-jobs path!
      const run608Crash = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r608_abrupt_plan',
        status: 'running',
        blueprintStatus: 'planning',
      });
      env.db
        .prepare(`update workflow_instances set recompute_requested_seq = 2, recompute_handled_seq = 0 where id = ?`)
        .run(run608Crash);
      let hit608Crash!: () => void;
      const hit608CrashP = new Promise<void>((r) => {
        hit608Crash = r;
      });
      let rel608Crash!: () => void;
      const gate608Crash = new Promise<void>((r) => {
        rel608Crash = r;
      });
      const rt608Abrupt = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot() {
            hit608Crash();
            await gate608Crash;
            return makeDiscovery().getSnapshot();
          },
          async refresh() {
            return makeDiscovery().getSnapshot();
          },
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['mock'],
          resolve(d) {
            return { driver: d, adapter: { name: d, async runAgent() { return { provider: d as 'mock', exitCode: 0, durationMs: 1, outputFiles: [], assistantText: '{}' }; } } };
          },
        },
        placementHubBridge: makeBridge(),
      });
      await rt608Abrupt.reconcileRemoteWorkerJobs(run608Crash);
      await hit608CrashP;
      // Inspect DB directly WITHOUT calling shutdown() — proves reconcileRemoteWorkerJobs did NOT prematurely acknowledge recompute_handled_seq!
      const dbSnap608 = openTekonDatabase({ filename: dbPath });
      try {
        const snapRow = dbSnap608
          .prepare('select recompute_requested_seq, recompute_handled_seq, blueprint_status from workflow_instances where id = ?')
          .get(run608Crash) as { recompute_requested_seq: number; recompute_handled_seq: number; blueprint_status: string };
        expect(snapRow).toEqual({ recompute_requested_seq: 2, recompute_handled_seq: 0, blueprint_status: 'planning' });
      } finally {
        dbSnap608.close();
      }
      // Cleanly abort stale rt608Abrupt (simulate dead process by marking run cancelled on rt608Abrupt's signal ONLY via shutdown after test or let fresh instance take over cleanly)
      rel608Crash();
      await rt608Abrupt.shutdown();
      // Reset to exact pre-crash snapshot (2 > 0, planning_generation = 1) to prove fresh restart recovers with strictly 1 blueprint_versions row!
      env.db
        .prepare(`update workflow_instances set blueprint_status = 'planning', status = 'running', pause_reason = null, planning_generation = 1, recompute_requested_seq = 2, recompute_handled_seq = 0 where id = ?`)
        .run(run608Crash);
      env.db.prepare('delete from blueprint_versions where run_id = ?').run(run608Crash);
      const db608Rec = openTekonDatabase({ filename: dbPath });
      const rt608Rec = createWorkbenchRuntime({
        db: db608Rec,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  return {
                    provider: d as 'mock',
                    exitCode: 0,
                    durationMs: 5,
                    outputFiles: [],
                    assistantText: '{"summary":"Recovered once","nodes":[{"id":"np608","name":"N608","roleId":"coder"}]}',
                  };
                },
              },
            };
          },
        },
        placementHubBridge: makeBridge(),
      });
      try {
        await rt608Rec.reconcileRemoteWorkerJobs(run608Crash);
        await rt608Rec.waitForIdle(run608Crash);
        expect(rt608Rec.getTaskDetail(run608Crash).blueprintStatus).toBe('review');
        expect(
          (db608Rec.prepare('select count(*) as c from blueprint_versions where run_id = ?').get(run608Crash) as { c: number }).c,
        ).toBe(1);
      } finally {
        await rt608Rec.shutdown();
        db608Rec.close();
      }

      // -----------------------------------------------------------------------
      // 3. R6-04: Auto failover switch cancel fence — cancel commits during fallback discovery ->
      //    ZERO second attempt inserted, ZERO driver mutation, ZERO workbench.failover.switched event!
      // -----------------------------------------------------------------------
      const run604 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r604_failover_fence',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run604);
      const foRoleAuto = JSON.stringify({
        roleId: 'coder',
        name: 'Coder',
        driver: 'mock',
        model: 'mock-default',
        effort: 'default',
        systemPrompt: 'sys',
        fallbackPolicy: 'cross_provider',
        fallbacks: [{ driver: 'claude-code', model: 'claude-sonnet-4-6' }],
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, frozen_role_json, created_at, updated_at)
           values ('n_r604', ?, ?, 'FoFence', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', ?, ?, ?)`,
        )
        .run(run604, `phase_${run604}_main`, foRoleAuto, now, now);
      let mock604Ran = false;
      let foDiscHit!: () => void;
      const foDiscHitP = new Promise<void>((r) => {
        foDiscHit = r;
      });
      let foDiscRel!: () => void;
      const foDiscGate = new Promise<void>((r) => {
        foDiscRel = r;
      });
      let foSecondCalled = false;
      const rt604 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot() {
            // Trigger barrier strictly on fallback discovery AFTER mock runAgent returned model-unavailable!
            if (mock604Ran) {
              foDiscHit();
              await foDiscGate;
            }
            return makeDiscovery().getSnapshot();
          },
          async refresh() {
            return makeDiscovery().getSnapshot();
          },
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  if (d === 'claude-code') {
                    foSecondCalled = true;
                    return { provider: d as 'claude-code', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'should never run' };
                  }
                  mock604Ran = true;
                  return {
                    provider: d as 'mock',
                    exitCode: 1,
                    durationMs: 5,
                    outputFiles: [],
                    stderr: 'model unavailable',
                    diagnostic: { code: 'model-unavailable' as const, message: 'model unavailable' },
                  };
                },
              },
            };
          },
        },
      });
      try {
        await rt604.resumeTask(run604, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await foDiscHitP;
        // Commit cancel directly in DB (without aborting signal) so execution genuinely enters B:5547 pendingFailoverCommit fence!
        env.db
          .prepare(`update workflow_instances set status = 'cancelled', pause_reason = null where id = ?`)
          .run(run604);
        env.db
          .prepare(`update nodes set status = 'cancelled', active_owner_kind = null, active_owner_id = null where id = 'n_r604'`)
          .run();
        foDiscRel();
        await rt604.waitForIdle(run604);
        expect(foSecondCalled).toBe(false);
        expect(
          env.db.prepare('select status, resolved_driver, active_owner_id from nodes where id = ?').get('n_r604'),
        ).toEqual({ status: 'cancelled', resolved_driver: 'mock', active_owner_id: null });
        expect(
          (env.db.prepare('select count(*) as c from execution_attempts where run_id = ?').get(run604) as { c: number }).c,
        ).toBe(1);
        expect(
          (env.db.prepare(`select count(*) as c from audit_events where run_id = ? and type = 'workbench.failover.switched'`).get(run604) as { c: number }).c,
        ).toBe(0);
      } finally {
        await rt604.shutdown();
      }

      // -----------------------------------------------------------------------
      // 4. R6-05: Late external handoff cancel fence — node claimed local_engine, discovery blocks ->
      //    orchestratorCancelRun commits cancelled -> release discovery -> ZERO offered external_tasks!
      // -----------------------------------------------------------------------
      const run605 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r605_ext_fence',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run605);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values ('n_r605', ?, ?, 'ExtFence', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', 'external', '["computer_use"]', ?, ?)`,
        )
        .run(run605, `phase_${run605}_main`, now, now);
      let extHit!: () => void;
      const extHitP = new Promise<void>((r) => {
        extHit = r;
      });
      let extRel!: () => void;
      const extGate = new Promise<void>((r) => {
        extRel = r;
      });
      const rt605 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot() {
            // Trigger barrier strictly AFTER node claimed local_engine ownership and entered capability routing!
            const nCur = env.db
              .prepare(`select active_owner_kind from nodes where id = 'n_r605'`)
              .get() as { active_owner_kind: string | null } | undefined;
            if (nCur?.active_owner_kind === 'local_engine') {
              extHit();
              await extGate;
            }
            return makeDiscovery().getSnapshot();
          },
          async refresh() {
            return makeDiscovery().getSnapshot();
          },
        },
        resolver: createProviderAdapterResolver({ repoPath: env.repoPath, defaultDriver: 'mock' }),
      });
      try {
        await rt605.resumeTask(run605, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await extHitP;
        const cancelP = rt605.orchestratorCancelRun(env.orchCtx, {
          runId: run605,
          idempotencyKey: 'r605_cancel_ext_001',
          expectedDecisionVersion: rt605.getTaskDetail(run605).decisionVersion,
          reason: 'Cancel before external offer',
        });
        for (let i = 0; i < 100; i++) {
          const st = (env.db.prepare('select status from workflow_instances where id = ?').get(run605) as { status: string }).status;
          if (st === 'cancelled') break;
          await new Promise((r) => setTimeout(r, 10));
        }
        extRel();
        await cancelP;
        await rt605.waitForIdle(run605);
        expect(rt605.getTaskDetail(run605).status).toBe('cancelled');
        expect(
          env.db.prepare('select status, active_owner_kind, active_owner_id from nodes where id = ?').get('n_r605'),
        ).toEqual({ status: 'cancelled', active_owner_kind: null, active_owner_id: null });
        expect(
          (env.db.prepare(`select count(*) as c from external_tasks where run_id = ? and status = 'offered'`).get(run605) as { c: number }).c,
        ).toBe(0);
      } finally {
        await rt605.shutdown();
      }

      // -----------------------------------------------------------------------
      // 5. R6-06: Parallel sibling ownership release across ALL 3 remaining exit paths:
      //    (a) A fails first -> B hits `fallback_choice` -> releases ownership & closes attempts -> retry A & B -> DAG passes!
      //    (b) A fails first -> B hits post-invocation `budget_exceeded` -> releases ownership & closes attempts!
      //    (c) A fails first -> B hits backoff `budget_exceeded` -> releases ownership & closes attempts!
      // -----------------------------------------------------------------------
      // (a) fallback_choice on failed Run
      const run606Fc = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r606_par_fc',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run606Fc);
      const foRoleAsk = JSON.stringify({
        roleId: 'coder',
        name: 'Coder',
        driver: 'mock',
        model: 'mock-default',
        effort: 'default',
        systemPrompt: 'sys',
        fallbackPolicy: 'ask',
        fallbacks: [{ driver: 'claude-code', model: 'claude-sonnet-4-6' }],
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, frozen_role_json, created_at, updated_at)
           values ('n_606fc_a', ?, ?, 'FcA', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', null, ?, ?),
                  ('n_606fc_b', ?, ?, 'FcB', 'coder', 'pending', 'none', '[]', '[]', 2, 'mock', 'mock-default', ?, ?, ?)`,
        )
        .run(run606Fc, `phase_${run606Fc}_main`, now, now, run606Fc, `phase_${run606Fc}_main`, foRoleAsk, now, now);
      let fcAFail = true;
      let fcBFail = true;
      let fcBStart!: () => void;
      const fcBStartP = new Promise<void>((r) => {
        fcBStart = r;
      });
      let fcBRel!: () => void;
      const fcBGate = new Promise<void>((r) => {
        fcBRel = r;
      });
      const rt606Fc = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent(inp: { worktreeLease: { nodeId: string } }) {
                  if (inp.worktreeLease.nodeId === 'n_606fc_a') {
                    if (fcAFail) {
                      await fcBStartP;
                      fcAFail = false;
                      setTimeout(() => fcBRel(), 30);
                      return { provider: d as 'mock', exitCode: 1, durationMs: 5, outputFiles: [], stderr: 'FcA fail' };
                    }
                    return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'FcA ok' };
                  }
                  if (fcBFail) {
                    fcBStart();
                    await fcBGate;
                    fcBFail = false;
                    return {
                      provider: d as 'mock',
                      exitCode: 1,
                      durationMs: 5,
                      outputFiles: [],
                      stderr: 'model unavailable',
                      diagnostic: { code: 'model-unavailable' as const, message: 'model unavailable' },
                    };
                  }
                  return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'FcB ok' };
                },
              },
            };
          },
        },
      });
      try {
        await rt606Fc.resumeTask(run606Fc, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt606Fc.waitForIdle(run606Fc);
        expect(
          env.db.prepare('select status, active_owner_kind, active_owner_id from nodes where id = ?').get('n_606fc_b'),
        ).toEqual({ status: 'failed', active_owner_kind: null, active_owner_id: null });
        expect(
          (env.db.prepare(`select count(*) as c from execution_attempts where node_id = 'n_606fc_b' and status = 'running'`).get() as { c: number }).c,
        ).toBe(0);
        expect(
          (env.db.prepare(`select count(*) as c from role_runs where node_id = 'n_606fc_b' and status = 'running'`).get() as { c: number }).c,
        ).toBe(0);
        await rt606Fc.retryNode(run606Fc, 'n_606fc_a');
        await rt606Fc.waitForIdle(run606Fc);
        await rt606Fc.retryNode(run606Fc, 'n_606fc_b');
        await rt606Fc.waitForIdle(run606Fc);
        expect(rt606Fc.getTaskDetail(run606Fc).status).toBe('passed');
      } finally {
        await rt606Fc.shutdown();
      }

      // (b) A fails first -> B hits post-invocation budget_exceeded -> releases ownership & closes role_runs/execution_attempts!
      const run606Bud = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r606_par_bud',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run606Bud);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, created_at, updated_at)
           values ('n_606bud_a', ?, ?, 'BudA', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', ?, ?),
                  ('n_606bud_b', ?, ?, 'BudB', 'coder', 'pending', 'none', '[]', '[]', 2, 'mock', 'mock-default', ?, ?)`,
        )
        .run(run606Bud, `phase_${run606Bud}_main`, now, now, run606Bud, `phase_${run606Bud}_main`, now, now);
      let budBStart!: () => void;
      const budBStartP = new Promise<void>((r) => {
        budBStart = r;
      });
      let budBRel!: () => void;
      const budBGate = new Promise<void>((r) => {
        budBRel = r;
      });
      const rt606Bud = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent(inp: { worktreeLease: { nodeId: string } }) {
                  if (inp.worktreeLease.nodeId === 'n_606bud_a') {
                    await budBStartP;
                    setTimeout(() => {
                      // Delayed budget trip persisted on already-failed Run before B returns!
                      env.db.prepare(`update workflow_instances set pause_reason = 'budget_exceeded', budget_stop_active = 1 where id = ?`).run(run606Bud);
                      budBRel();
                    }, 30);
                    return { provider: d as 'mock', exitCode: 1, durationMs: 5, outputFiles: [], stderr: 'BudA fail' };
                  }
                  budBStart();
                  await budBGate;
                  return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'BudB done' };
                },
              },
            };
          },
        },
      });
      try {
        await rt606Bud.resumeTask(run606Bud, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt606Bud.waitForIdle(run606Bud);
        expect(
          env.db.prepare('select status, pause_reason, active_owner_kind, active_owner_id from nodes where id = ?').get('n_606bud_b'),
        ).toEqual({ status: 'paused', pause_reason: 'budget_exceeded', active_owner_kind: null, active_owner_id: null });
        expect(
          (env.db.prepare(`select count(*) as c from execution_attempts where node_id = 'n_606bud_b' and status = 'running'`).get() as { c: number }).c,
        ).toBe(0);
        expect(
          (env.db.prepare(`select count(*) as c from role_runs where node_id = 'n_606bud_b' and status = 'running'`).get() as { c: number }).c,
        ).toBe(0);
      } finally {
        await rt606Bud.shutdown();
      }

      // (c) A fails first -> B enters transient backoff & receives budget_exceeded abort -> releases ownership!
      const run606Bo = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r606_par_bo_bud',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run606Bo);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, frozen_role_json, created_at, updated_at)
           values ('n_606bo_a', ?, ?, 'BoA', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', null, ?, ?),
                  ('n_606bo_b', ?, ?, 'BoB', 'coder', 'pending', 'none', '[]', '[]', 2, 'mock', 'mock-default', ?, ?, ?)`,
        )
        .run(run606Bo, `phase_${run606Bo}_main`, now, now, run606Bo, `phase_${run606Bo}_main`, foRoleAuto, now, now);
      let boBHit!: () => void;
      const boBHitP = new Promise<void>((r) => {
        boBHit = r;
      });
      const rt606Bo = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        failoverBackoffBaseMs: 5_000,
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent(inp: { worktreeLease: { nodeId: string } }) {
                  if (inp.worktreeLease.nodeId === 'n_606bo_a') {
                    await boBHitP;
                    return { provider: d as 'mock', exitCode: 1, durationMs: 5, outputFiles: [], stderr: 'BoA fail' };
                  }
                  boBHit();
                  return {
                    provider: d as 'mock',
                    exitCode: 1,
                    durationMs: 5,
                    outputFiles: [],
                    stderr: 'rate limit 429',
                    diagnostic: { code: 'rate-limit' as const, message: 'rate limit 429' },
                  };
                },
              },
            };
          },
        },
      });
      try {
        await rt606Bo.resumeTask(run606Bo, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        // Wait for A to fail the Run while B is sleeping in 5s backoff
        for (let i = 0; i < 100; i++) {
          const st = (env.db.prepare('select status from workflow_instances where id = ?').get(run606Bo) as { status: string }).status;
          if (st === 'failed') break;
          await new Promise((r) => setTimeout(r, 10));
        }
        // Persist delayed budget trip & abort backoff via pauseTask/budget signal!
        env.db.prepare(`update workflow_instances set pause_reason = 'budget_exceeded', budget_stop_active = 1 where id = ?`).run(run606Bo);
        await rt606Bo.shutdown();
        expect(
          env.db.prepare('select status, pause_reason, active_owner_kind, active_owner_id from nodes where id = ?').get('n_606bo_b'),
        ).toEqual({ status: 'paused', pause_reason: 'budget_exceeded', active_owner_kind: null, active_owner_id: null });
        expect(
          (env.db.prepare(`select count(*) as c from execution_attempts where node_id = 'n_606bo_b' and status = 'running'`).get() as { c: number }).c,
        ).toBe(0);
      } finally {
        await rt606Bo.shutdown();
      }

      // -----------------------------------------------------------------------
      // 6. R6-07: Uncompacted appendGeneralEntry AND raw dirty rows in DB MUST all downgrade to
      //    `unknown_legacy` with null workerId/jobId on write AND on reopened queryStatus projection!
      // -----------------------------------------------------------------------
      const run607 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r607_raw_prov',
        status: 'paused',
        blueprintStatus: 'locked',
      });
      const cm607 = createContextManager({ db: env.db, writeQueue: createWriteQueue(), repoPath: env.repoPath });
      const writtenBlank = await cm607.appendGeneralEntry({
        runId: run607,
        nodeId: 'n1',
        kind: 'handoff',
        content: 'Uncompacted blank worker handoff',
        originKind: 'remote_worker',
        originWorkerId: '   ',
        originJobId: 'job_partial_607',
      });
      expect(
        env.db
          .prepare('select origin_kind, origin_worker_id, origin_job_id from task_context_entries where id = ?')
          .get(writtenBlank.id),
      ).toEqual({ origin_kind: 'unknown_legacy', origin_worker_id: null, origin_job_id: null });
      // Also insert a raw legacy dirty row directly via SQL (bypassing appendGeneralEntry)
      env.db
        .prepare(
          `insert into task_context_entries (id, run_id, node_id, kind, content, status, attempt_generation, origin_kind, origin_worker_id, origin_job_id, created_at)
           values ('ctx_r607_dirty_raw', ?, 'n1', 'handoff', 'Raw dirty partial remote row', 'active', 1, 'remote_worker', ' ', 'job_dirty_raw', ?)`,
        )
        .run(run607, now);
      const db607 = openTekonDatabase({ filename: dbPath });
      try {
        const q607 = await executeOrchestratorQueryStatus({
          hubDb: env.hubDb,
          projectId: env.project.id,
          runId: run607,
          idempotencyKey: 'q607_raw_prov_01',
          expectedDecisionVersion: null,
          principal: env.orchCtx.principal,
          surface: 'cli',
          userHome: env.userHome,
          systemActor: OWNER_ACTOR,
          mountedProject: { db: db607, repoPath: env.repoPath, writeQueue: createWriteQueue() },
        });
        const items607 = q607.projection.untrustedRemoteOutputs.items.filter(
          (i) =>
            i.sourceRef.contextEntryId === writtenBlank.id ||
            i.sourceRef.contextEntryId === 'ctx_r607_dirty_raw',
        );
        expect(items607.length).toBe(2);
        for (const it of items607) {
          expect(it.origin).toBe('unknown_legacy');
          expect(it.sourceRef.workerId).toBeNull();
          expect(it.sourceRef.jobId).toBeNull();
        }
      } finally {
        db607.close();
      }

      // -----------------------------------------------------------------------
      // 7. R6-08 #2 (real role_sessions resumeThreadId + fallbackPrompt), #3 (post-abort-check
      //    Git promote & late failNode barriers), and #5 (exact 3rd-enqueue post-parse AC-03 cancel barrier)!
      // -----------------------------------------------------------------------
      // #2: Real 2-node same-role session reuse -> node 1 produces real role_sessions row + providerThreadId
      //     -> node 2 genuinely receives resumeThreadId & fallbackPrompt -> onBeforeFallbackInvocation settles strictly 1 unit!
      const run608Reuse = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r608_real_reuse',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run608Reuse);
      const reuseRoleJson = JSON.stringify({
        roleId: 'coder',
        name: 'Coder',
        driver: 'claude-code',
        model: 'claude-sonnet-4-6',
        effort: 'default',
        systemPrompt: 'Coder system prompt',
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, context_mode, gates, dependencies, node_order, attempt_generation, resolved_driver, resolved_model, resolved_effort, frozen_role_json, fallback_state_json, created_at, updated_at)
           values ('n_r608_prev', ?, ?, 'PrevCoder', 'coder', 'pending', 'none', 'auto', '[]', '[]', 1, 1, 'claude-code', 'claude-sonnet-4-6', 'default', ?, null, ?, ?),
                  ('n_r608_reuse', ?, ?, 'RealReuse', 'coder', 'pending', 'none', 'reuse', '[]', '["n_r608_prev"]', 2, 1, 'claude-code', 'claude-sonnet-4-6', 'default', ?, ?, ?, ?)`,
        )
        .run(
          run608Reuse,
          `phase_${run608Reuse}_main`,
          reuseRoleJson,
          now,
          now,
          run608Reuse,
          `phase_${run608Reuse}_main`,
          reuseRoleJson,
          JSON.stringify({
            pendingFailoverReassign: {
              attemptGeneration: 1,
              targetDriver: 'claude-code',
              targetModel: 'claude-sonnet-4-6',
              settlementKey: 'fo_r608_reuse_k1',
            },
          }),
          now,
          now,
        );
      let observedResumeThread: string | undefined;
      let observedFallbackPrompt = false;
      let reuseNode2Calls = 0;
      const rt608Reuse = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent(inp: {
                  worktreeLease: { nodeId: string };
                  resumeThreadId?: string;
                  fallbackPrompt?: string;
                  onBeforeFallbackInvocation?: (first: { tokenUsage?: { inputTokens: number; outputTokens: number } }) => Promise<void>;
                }) {
                  if (inp.worktreeLease.nodeId === 'n_r608_prev') {
                    return {
                      provider: d as 'mock',
                      exitCode: 0,
                      durationMs: 5,
                      outputFiles: [],
                      assistantText: 'node 1 establishes real role session',
                      providerThreadId: 'thr_expired_r608',
                    };
                  }
                  reuseNode2Calls += 1;
                  if (reuseNode2Calls === 1) {
                    observedResumeThread = inp.resumeThreadId;
                    observedFallbackPrompt = Boolean(inp.fallbackPrompt && inp.fallbackPrompt.length > 0);
                    env.db
                      .prepare(
                        `insert into run_questions (id, run_id, asked_by_principal_id, asked_by_principal_kind, question_text, options_json, status, created_at, updated_at)
                         values ('q_r608_reuse', ?, ?, 'orchestrator', 'Hold before fallback', '[]', 'open', ?, ?)`,
                      )
                      .run(run608Reuse, env.orchCtx.principal.id, now, now);
                    await inp.onBeforeFallbackInvocation?.({ tokenUsage: { inputTokens: 12, outputTokens: 6 } });
                  }
                  return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'reuse ok' };
                },
              },
            };
          },
        },
      });
      try {
        await rt608Reuse.resumeTask(run608Reuse, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt608Reuse.waitForIdle(run608Reuse);
        expect(observedResumeThread).toBe('thr_expired_r608');
        expect(observedFallbackPrompt).toBe(true);
        expect(rt608Reuse.getTaskDetail(run608Reuse).pauseReason).toBe('awaiting_human_answer');
        await rt608Reuse.answerQuestion(
          run608Reuse,
          { questionId: 'q_r608_reuse', answerText: 'Go', expectedDecisionVersion: rt608Reuse.getTaskDetail(run608Reuse).decisionVersion },
          { principalId: OWNER_ACTOR.id, principalKind: OWNER_ACTOR.kind },
        );
        await rt608Reuse.waitForIdle(run608Reuse);
        expect(rt608Reuse.getTaskDetail(run608Reuse).status).toBe('passed');
        expect(
          (env.db.prepare(`select coalesce(sum(reassignment_units), 0) as total from run_budget_events where run_id = ?`).get(run608Reuse) as { total: number }).total,
        ).toBe(1);
      } finally {
        await rt608Reuse.shutdown();
      }

      // #3: Post-abort-check real Git promote fence & late failNode fence (cancel committed in DB WITHOUT aborting signal
      //     so execution genuinely passes `if (signal.aborted)` and hits the exact B:6597 Git promote fence & B:6499 failNode fence!)
      const headNow = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: env.repoPath, encoding: 'utf8' }).trim();
      const run608Git = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r608_post_abort_git',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run608Git);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, created_at, updated_at)
           values ('n_608_git', ?, ?, 'GitFencePostAbort', 'coder', 'pending', 'worktree', '[]', '[]', 1, 'mock', 'mock-default', ?, ?)`,
        )
        .run(run608Git, `phase_${run608Git}_main`, now, now);
      const rt608Git = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent(inp: { worktreeLease: { worktreePath: string } }) {
                  writeFileSync(join(inp.worktreeLease.worktreePath, 'post-abort-file.txt'), 'must not promote\n', 'utf8');
                  // Commit cancel in DB WITHOUT aborting signal -> executeSingleNode skips `if (signal.aborted)` and hits B:6550/B:6597!
                  env.db.prepare(`update workflow_instances set status = 'cancelled', pause_reason = null where id = ?`).run(run608Git);
                  env.db.prepare(`update nodes set status = 'cancelled', active_owner_kind = null, active_owner_id = null where id = 'n_608_git'`).run();
                  return { provider: d as 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'late wt done' };
                },
              },
            };
          },
        },
      });
      try {
        await rt608Git.resumeTask(run608Git, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt608Git.waitForIdle(run608Git);
        // Delivery branch was created before runAgent, and MUST remain pinned at headNow (NOT promoted!)
        const delivOid = execFileSync('git', ['rev-parse', `refs/heads/tekon-delivery/${run608Git}`], { cwd: env.repoPath, encoding: 'utf8' }).trim();
        expect(delivOid).toBe(headNow);
        expect(
          env.db.prepare('select status, commit_sha, active_owner_id from nodes where id = ?').get('n_608_git'),
        ).toEqual({ status: 'cancelled', commit_sha: null, active_owner_id: null });
        expect(
          (env.db.prepare('select source_commit from workflow_instances where id = ?').get(run608Git) as { source_commit: string }).source_commit,
        ).toBe(headNow);
      } finally {
        await rt608Git.shutdown();
      }

      // Late failNode post-abort-check fence (genuinely invokes failNode and records `workbench.node.failed` with `ownedNode: false`!)
      const run608Fail = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r608_post_abort_fail',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run608Fail);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, created_at, updated_at)
           values ('n_608_fail', ?, ?, 'FailFencePostAbort', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', ?, ?)`,
        )
        .run(run608Fail, `phase_${run608Fail}_main`, now, now);
      const rt608Fail = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  env.db.prepare(`update workflow_instances set status = 'cancelled', pause_reason = null where id = ?`).run(run608Fail);
                  env.db.prepare(`update nodes set status = 'cancelled', active_owner_kind = null, active_owner_id = null where id = 'n_608_fail'`).run();
                  return { provider: d as 'mock', exitCode: 1, durationMs: 5, outputFiles: [], stderr: 'late fatal error' };
                },
              },
            };
          },
        },
      });
      try {
        await rt608Fail.resumeTask(run608Fail, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt608Fail.waitForIdle(run608Fail);
        expect(rt608Fail.getTaskDetail(run608Fail).status).toBe('cancelled');
        expect(
          env.db.prepare('select status, active_owner_id from nodes where id = ?').get('n_608_fail'),
        ).toEqual({ status: 'cancelled', active_owner_id: null });
        const failAudit = env.db
          .prepare(`select payload from audit_events where run_id = ? and type = 'workbench.node.failed' order by id desc limit 1`)
          .get(run608Fail) as { payload: string } | undefined;
        expect(failAudit).toBeDefined();
        expect(JSON.parse(failAudit!.payload).ownedNode).toBe(false);
      } finally {
        await rt608Fail.shutdown();
      }

      // #5: Exact post-parse pre-commit AC-03 cancel barrier (lets planning claim + provider_invocations commit complete,
      //     then intercepts the exact blueprint_review commit enqueue AFTER parseDynamicBlueprint succeeded!)
      const rawQ608 = createWriteQueue();
      let postReturnEnqueues = 0;
      let providerReturned = false;
      let bpCommitIntercepted!: () => void;
      const bpCommitInterceptedP = new Promise<void>((r) => {
        bpCommitIntercepted = r;
      });
      let bpCommitRelease!: () => void;
      const bpCommitGate = new Promise<void>((r) => {
        bpCommitRelease = r;
      });
      const interceptQ608: ReturnType<typeof createWriteQueue> = {
        ...rawQ608,
        enqueue<T>(op: () => T | Promise<T>): Promise<T> {
          if (providerReturned) {
            postReturnEnqueues += 1;
            // 1st enqueue after runAgent returns is `provider_invocations` insert; 2nd is the exact `blueprint_review` commit AFTER parseDynamicBlueprint!
            if (postReturnEnqueues === 2) {
              return rawQ608.enqueue(async () => {
                bpCommitIntercepted();
                await bpCommitGate;
                return op();
              });
            }
          }
          return rawQ608.enqueue(op);
        },
      };
      const rt608Bp = createWorkbenchRuntime({
        db: env.db,
        writeQueue: interceptQ608,
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock', 'claude-code'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  providerReturned = true;
                  return {
                    provider: d as 'mock',
                    exitCode: 0,
                    durationMs: 5,
                    outputFiles: [],
                    assistantText: '{"summary":"POST_PARSE_CANCEL","nodes":[{"id":"np608c","name":"N608C","roleId":"coder"}]}',
                  };
                },
              },
            };
          },
        },
      });
      try {
        const tBp608 = await rt608Bp.createTask({ mode: 'dynamic', prompt: 'Exact post-parse cancel' });
        await bpCommitInterceptedP;
        // Confirm provider_invocations WAS already committed (1st post-return enqueue finished!), and blueprint_review has NOT committed yet!
        expect(
          (env.db.prepare('select count(*) as c from provider_invocations where run_id = ?').get(tBp608.runId) as { c: number }).c,
        ).toBeGreaterThanOrEqual(1);
        const dvBeforeCancel = (env.db.prepare('select decision_version from workflow_instances where id = ?').get(tBp608.runId) as { decision_version: number }).decision_version;
        env.db
          .prepare(`update workflow_instances set status = 'cancelled', pause_reason = null, decision_version = decision_version + 1 where id = ?`)
          .run(tBp608.runId);
        bpCommitRelease();
        await rt608Bp.waitForIdle(tBp608.runId);
        const detBp608 = rt608Bp.getTaskDetail(tBp608.runId);
        expect(detBp608.status).toBe('cancelled');
        expect(detBp608.blueprintStatus).not.toBe('review');
        expect(detBp608.decisionVersion).toBe(dvBeforeCancel + 1);
        expect(
          (env.db.prepare('select count(*) as c from blueprint_versions where run_id = ?').get(tBp608.runId) as { c: number }).c,
        ).toBe(0);
      } finally {
        await rt608Bp.shutdown();
      }
    } finally {
      await env.cleanup();
    }
  }, 30_000);

  it('closes R7-01..R7-07: late-freeze immunity after unfreeze, NULL blueprint pre-claim crash convergence, real cost-eligible auto-failover cancel & pause recovery, atomic external handoff rollback, first-attempt & pre-runAgent final fences, deterministic-first parallel diagnostics rejecting retry/reassign, and real budget trip + recovery', async () => {
    const env = setupTestWorkspace();
    const dbPath = join(env.repoPath, '.tekon', 'tekon.sqlite');
    const now = new Date().toISOString();
    const wsId = getProjectWorkspaceDbId(env.db);
    const makeRichDiscovery = () => {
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
          {
            id: 'codex',
            name: 'Codex',
            iconKey: 'codex',
            status: 'ready',
            models: ['gpt-5.4'],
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
      };
    };
    const makeBridge = (): PlacementHubBridge => ({
      projectId: env.project.id,
      workspaceDbId: wsId,
      listOnlineWorkers: async () => [],
      enqueueEngineJob: async () => {
        throw new Error('unused');
      },
      findEngineJobByDispatchKey: async () => null,
      commitEngineJobAnchor: async () => {},
      listWorkerJobsForRun: async (pid, rid) =>
        listWorkerJobs(env.hubDb, { projectId: pid, runId: rid }),
      cancelJobsForRun: async () => 0,
      freezeQueuedJobsForRun: async (inp) =>
        freezeQueuedWorkerJobsForRun(env.hubDb, { ...inp, workspaceDbId: wsId }),
      unfreezeQueuedJobsForRun: async (inp) =>
        unfreezeQueuedWorkerJobsForRun(env.hubDb, { ...inp, workspaceDbId: wsId }),
      getWorkerJob: async (jid) => getWorkerJob(env.hubDb, jid),
    });

    try {
      // -----------------------------------------------------------------------
      // 1. R7-01: Late freeze for epoch 1 AFTER epoch 1 was already unfrozen MUST NOT re-freeze job!
      // -----------------------------------------------------------------------
      const run701 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r701_late_freeze',
        status: 'running',
        blueprintStatus: 'locked',
      });
      const t0Iso = new Date(Date.now() - 5_000).toISOString();
      const { job: job701 } = enqueueEngineWorkerJob(env.hubDb, {
        projectId: env.project.id,
        workspaceDbId: wsId,
        runId: run701,
        nodeId: 'n_r701',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        placement: { mode: 'prefer', queueTtlMs: 60_000 },
        requiresWrite: false,
        payload: { prompt: 'r701', driver: 'mock', model: 'mock-default' },
        actor: OWNER_ACTOR,
      });
      env.hubDb
        .prepare('update hub_worker_jobs set created_at = ? where id = ?')
        .run(new Date(Date.now() - 10_000).toISOString(), job701.id);
      env.hubDb
        .prepare('update hub_worker_job_attempts set created_at = ? where job_id = ?')
        .run(new Date(Date.now() - 10_000).toISOString(), job701.id);
      // Epoch 1 unfreeze completes FIRST (marking unfrozen_after_epoch = 1)
      unfreezeQueuedWorkerJobsForRun(env.hubDb, {
        projectId: env.project.id,
        workspaceDbId: wsId,
        runId: run701,
        freezeEpoch: 1,
        frozenAtIso: t0Iso,
      });
      // Late cross-process freeze for epoch 1 arrives AFTER unfreeze -> MUST be ignored!
      const lateFrozen = freezeQueuedWorkerJobsForRun(env.hubDb, {
        projectId: env.project.id,
        workspaceDbId: wsId,
        runId: run701,
        freezeEpoch: 1,
        frozenAtIso: t0Iso,
      });
      expect(lateFrozen).toEqual([]);
      const j701After = env.hubDb
        .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ?')
        .get(job701.id) as { status: string; queue_ttl_remaining_ms: number | null };
      expect(j701After).toEqual({ status: 'queued', queue_ttl_remaining_ms: null });

      // -----------------------------------------------------------------------
      // 2. R7-02: NULL blueprint pre-claim discovery exception MUST converge in 1 attempt (no infinite wake loop!)
      // -----------------------------------------------------------------------
      const run702 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r702_null_preclaim_err',
        status: 'running',
        blueprintStatus: null,
      });
      env.db
        .prepare(`update workflow_instances set blueprint_status = null, recompute_requested_seq = 2, recompute_handled_seq = 0 where id = ?`)
        .run(run702);
      let disc702Calls = 0;
      const rt702 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot() {
            disc702Calls += 1;
            throw new Error('SIMULATED_PRE_CLAIM_DISCOVERY_ERROR');
          },
          async refresh() {
            throw new Error('SIMULATED_PRE_CLAIM_DISCOVERY_ERROR');
          },
        },
        resolver: createProviderAdapterResolver({ repoPath: env.repoPath, defaultDriver: 'mock' }),
        placementHubBridge: makeBridge(),
      });
      try {
        await rt702.reconcileRemoteWorkerJobs(run702);
        await rt702.waitForIdle(run702);
        await new Promise((r) => setTimeout(r, 80));
        expect(disc702Calls).toBe(1);
        const wf702 = env.db
          .prepare('select status, blueprint_status, recompute_requested_seq, recompute_handled_seq from workflow_instances where id = ?')
          .get(run702) as { status: string; blueprint_status: string; recompute_requested_seq: number; recompute_handled_seq: number };
        expect(wf702).toEqual({
          status: 'failed',
          blueprint_status: 'failed',
          recompute_requested_seq: 2,
          recompute_handled_seq: 2,
        });
        expect(
          (env.db.prepare('select count(*) as c from blueprint_versions where run_id = ?').get(run702) as { c: number }).c,
        ).toBe(0);
      } finally {
        await rt702.shutdown();
      }

      // -----------------------------------------------------------------------
      // 3. R7-07 + R6-04 + R7-03 Path A + R7-05: REAL cost-eligible failover (`claude-sonnet-4-6 -> gpt-5.4`):
      //    (a) Control proof: without cancel/pause, `codex / gpt-5.4` IS genuinely selected & completes!
      //    (b) Cancel during fallback discovery -> pendingFailoverCommit rejects, 0 second attempt, 0 leaked budget reservation!
      //    (c) Pause during fallback discovery -> node releases ownership cleanly as `paused/user_pause` -> resume completes!
      //    (d) Cancel AFTER failover commit & BEFORE `codex` runAgent (at `node/status` event) -> `codex` called 0 times, 0 leaked reservation!
      // -----------------------------------------------------------------------
      const eligibleFoRoleJson = JSON.stringify({
        roleId: 'coder',
        name: 'Coder',
        driver: 'claude-code',
        model: 'claude-sonnet-4-6',
        effort: 'default',
        systemPrompt: 'Coder system prompt',
        fallbackPolicy: 'cross_provider',
        fallbacks: [{ driver: 'codex', model: 'gpt-5.4' }],
      });

      // (a) Control run proving `claude-sonnet-4-6 -> gpt-5.4` passes cost/capability checks & runs codex!
      const run704Ctrl = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r704_ctrl_eligible',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run704Ctrl);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, frozen_role_json, created_at, updated_at)
           values ('n_704_ctrl', ?, ?, 'CtrlFo', 'coder', 'pending', 'none', '[]', '[]', 1, 'claude-code', 'claude-sonnet-4-6', ?, ?, ?)`,
        )
        .run(run704Ctrl, `phase_${run704Ctrl}_main`, eligibleFoRoleJson, now, now);
      let ctrlCodexCalled = false;
      const rt704Ctrl = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeRichDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['claude-code', 'codex'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  if (d === 'codex') {
                    ctrlCodexCalled = true;
                    return { provider: 'codex', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'codex ok' };
                  }
                  return {
                    provider: 'claude-code',
                    exitCode: 1,
                    durationMs: 5,
                    outputFiles: [],
                    stderr: 'model unavailable',
                    diagnostic: { code: 'model-unavailable' as const, message: 'model unavailable' },
                  };
                },
              },
            };
          },
        },
      });
      try {
        await rt704Ctrl.resumeTask(run704Ctrl, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt704Ctrl.waitForIdle(run704Ctrl);
        expect(ctrlCodexCalled).toBe(true);
        expect(rt704Ctrl.getTaskDetail(run704Ctrl).status).toBe('passed');
      } finally {
        await rt704Ctrl.shutdown();
      }

      // (b) Cancel during REAL eligible fallback discovery (`claude-sonnet-4-6 -> gpt-5.4`)!
      const run704Canc = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r704_eligible_canc',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
        budget: { maxReassignments: 3 },
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run704Canc);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, frozen_role_json, created_at, updated_at)
           values ('n_704_canc', ?, ?, 'CancFo', 'coder', 'pending', 'none', '[]', '[]', 1, 'claude-code', 'claude-sonnet-4-6', ?, ?, ?)`,
        )
        .run(run704Canc, `phase_${run704Canc}_main`, eligibleFoRoleJson, now, now);
      let claude704Ran = false;
      let hit704C!: () => void;
      const hit704CP = new Promise<void>((r) => {
        hit704C = r;
      });
      let rel704C!: () => void;
      const gate704C = new Promise<void>((r) => {
        rel704C = r;
      });
      let codex704CancCalled = false;
      const rt704Canc = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot() {
            if (claude704Ran) {
              hit704C();
              await gate704C;
            }
            return makeRichDiscovery().getSnapshot();
          },
          async refresh() {
            return makeRichDiscovery().getSnapshot();
          },
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['claude-code', 'codex'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  if (d === 'codex') {
                    codex704CancCalled = true;
                    return { provider: 'codex', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'never' };
                  }
                  claude704Ran = true;
                  return {
                    provider: 'claude-code',
                    exitCode: 1,
                    durationMs: 5,
                    outputFiles: [],
                    stderr: 'model unavailable',
                    diagnostic: { code: 'model-unavailable' as const, message: 'model unavailable' },
                  };
                },
              },
            };
          },
        },
      });
      try {
        await rt704Canc.resumeTask(run704Canc, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await hit704CP;
        env.db.prepare(`update workflow_instances set status = 'cancelled', pause_reason = null where id = ?`).run(run704Canc);
        env.db.prepare(`update nodes set status = 'cancelled', active_owner_kind = null, active_owner_id = null where id = 'n_704_canc'`).run();
        rel704C();
        await rt704Canc.waitForIdle(run704Canc);
        expect(codex704CancCalled).toBe(false);
        expect(
          env.db.prepare('select status, resolved_driver, active_owner_id from nodes where id = ?').get('n_704_canc'),
        ).toEqual({ status: 'cancelled', resolved_driver: 'claude-code', active_owner_id: null });
        expect(
          (env.db.prepare('select count(*) as c from execution_attempts where run_id = ?').get(run704Canc) as { c: number }).c,
        ).toBe(1);
        expect(
          (env.db.prepare(`select count(*) as c from audit_events where run_id = ? and type = 'workbench.failover.switched'`).get(run704Canc) as { c: number }).c,
        ).toBe(0);
        expect(
          (env.db.prepare(`select count(*) as c from run_budget_reservations where run_id = ?`).get(run704Canc) as { c: number }).c,
        ).toBe(0);
        expect(
          (env.db.prepare(`select coalesce(sum(reassignment_units), 0) as r from run_budget_events where run_id = ?`).get(run704Canc) as { r: number }).r,
        ).toBe(0);
        expect(
          (env.db.prepare(`select count(*) as c from run_budget_events where run_id = ? and source = 'failover'`).get(run704Canc) as { c: number }).c,
        ).toBe(0);
      } finally {
        await rt704Canc.shutdown();
      }

      // (c) R7-03 Path A: Pause during REAL eligible auto-failover discovery -> node cleanly releases as `paused/user_pause` -> resume runs & passes!
      const run703Pause = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r703_fo_pause',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run703Pause);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, frozen_role_json, created_at, updated_at)
           values ('n_703_fop', ?, ?, 'FoPause', 'coder', 'pending', 'none', '[]', '[]', 1, 'claude-code', 'claude-sonnet-4-6', ?, ?, ?)`,
        )
        .run(run703Pause, `phase_${run703Pause}_main`, eligibleFoRoleJson, now, now);
      let failOnce703 = true;
      let hit703P!: () => void;
      const hit703PP = new Promise<void>((r) => {
        hit703P = r;
      });
      let rel703P!: () => void;
      const gate703P = new Promise<void>((r) => {
        rel703P = r;
      });
      let pausedBlocked703 = false;
      const rt703Pause = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot() {
            if (!failOnce703 && !pausedBlocked703) {
              pausedBlocked703 = true;
              hit703P();
              await gate703P;
            }
            return makeRichDiscovery().getSnapshot();
          },
          async refresh() {
            return makeRichDiscovery().getSnapshot();
          },
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['claude-code', 'codex'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  if (failOnce703) {
                    failOnce703 = false;
                    return {
                      provider: 'claude-code',
                      exitCode: 1,
                      durationMs: 5,
                      outputFiles: [],
                      stderr: 'model unavailable',
                      diagnostic: { code: 'model-unavailable' as const, message: 'model unavailable' },
                    };
                  }
                  return { provider: d as 'claude-code', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'resumed ok' };
                },
              },
            };
          },
        },
      });
      try {
        await rt703Pause.resumeTask(run703Pause, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await hit703PP;
        await rt703Pause.orchestratorPauseRun(env.orchCtx, {
          runId: run703Pause,
          idempotencyKey: 'r703_fo_pause_001',
          expectedDecisionVersion: rt703Pause.getTaskDetail(run703Pause).decisionVersion,
          reason: 'Pause during failover discovery',
        });
        rel703P();
        await rt703Pause.waitForIdle(run703Pause);
        expect(
          env.db.prepare('select status, pause_reason, active_owner_kind, active_owner_id from nodes where id = ?').get('n_703_fop'),
        ).toEqual({ status: 'paused', pause_reason: 'user_pause', active_owner_kind: null, active_owner_id: null });
        expect(
          (env.db.prepare(`select count(*) as c from role_runs where node_id = 'n_703_fop' and status = 'running'`).get() as { c: number }).c,
        ).toBe(0);
        // Resume after user_pause MUST cleanly execute & complete to `passed`!
        await rt703Pause.resumeTask(run703Pause, {
          resumeMode: 'clear_user_pause',
          expectedDecisionVersion: rt703Pause.getTaskDetail(run703Pause).decisionVersion,
        });
        await rt703Pause.waitForIdle(run703Pause);
        expect(rt703Pause.getTaskDetail(run703Pause).status).toBe('passed');
      } finally {
        await rt703Pause.shutdown();
      }

      // (d) R7-05: Cancel injected AFTER failover commit (`node/status` event for `codex`) & BEFORE `codex` runAgent -> `codex` called 0 times, 0 leaked reservation!
      const run705Pre = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r705_post_fo_pre_call',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
        budget: { maxReassignments: 3 },
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run705Pre);
      env.db
        .prepare(`insert or ignore into workspaces (id, root, created_at) values (?, ?, ?)`)
        .run(wsId, env.repoPath, now);
      env.db
        .prepare(`insert into sessions (id, workspace_id, title, profile, status, run_id, created_at, updated_at) values ('sess_r705_pre', ?, 'R705', 'default', 'active', ?, ?, ?)`)
        .run(wsId, run705Pre, now, now);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, frozen_role_json, created_at, updated_at)
           values ('n_705_pre', ?, ?, 'PreCallFence', 'coder', 'pending', 'none', '[]', '[]', 1, 'claude-code', 'claude-sonnet-4-6', ?, ?, ?)`,
        )
        .run(run705Pre, `phase_${run705Pre}_main`, eligibleFoRoleJson, now, now);
      const bus705 = createSessionEventBus();
      let bus705Fired = false;
      bus705.subscribeAll((ev) => {
        if (
          ev.type === 'node/status' &&
          (ev.payload as Record<string, unknown>)?.runId === run705Pre &&
          (ev.payload as Record<string, unknown>)?.driver === 'codex'
        ) {
          bus705Fired = true;
          // Inject cross-process cancel RIGHT AFTER failover commit & BEFORE activeAdapter.runAgent('codex')!
          env.db.prepare(`update workflow_instances set status = 'cancelled', pause_reason = null where id = ?`).run(run705Pre);
          env.db.prepare(`update nodes set status = 'cancelled', active_owner_kind = null, active_owner_id = null where id = 'n_705_pre'`).run();
        }
      });
      let codex705Called = 0;
      const rt705Pre = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeRichDiscovery(),
        eventBus: bus705,
        resolver: {
          has: () => true,
          listDrivers: () => ['claude-code', 'codex'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  if (d === 'codex') {
                    codex705Called += 1;
                    return { provider: 'codex', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'never' };
                  }
                  return {
                    provider: 'claude-code',
                    exitCode: 1,
                    durationMs: 5,
                    outputFiles: [],
                    stderr: 'model unavailable',
                    diagnostic: { code: 'model-unavailable' as const, message: 'model unavailable' },
                  };
                },
              },
            };
          },
        },
      });
      try {
        await rt705Pre.resumeTask(run705Pre, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt705Pre.waitForIdle(run705Pre);
        expect(bus705Fired).toBe(true);
        expect(codex705Called).toBe(0);
        expect(
          (env.db.prepare(`select count(*) as c from run_budget_reservations where run_id = ?`).get(run705Pre) as { c: number }).c,
        ).toBe(0);
        expect(
          (env.db.prepare(`select count(*) as c from execution_attempts where run_id = ? and status = 'running'`).get(run705Pre) as { c: number }).c,
        ).toBe(0);
        expect(
          (env.db.prepare(`select coalesce(sum(reassignment_units), 0) as r from run_budget_events where run_id = ?`).get(run705Pre) as { r: number }).r,
        ).toBe(0);
        expect(
          (env.db.prepare(`select count(*) as c from run_budget_events where run_id = ? and source = 'failover'`).get(run705Pre) as { c: number }).c,
        ).toBe(0);
      } finally {
        await rt705Pre.shutdown();
      }

      // -----------------------------------------------------------------------
      // 4. R7-04 + R7-03 Path B1/B2 + R7-05 (first local attempt):
      //    (a) Atomic external handoff rollback when cancel wins right before createOffer TX -> reopen DB -> 0 offered external_tasks, 0 attempts, 0 running role_runs!
      //    (b) Pause before external handoff -> releases ownership cleanly -> resume creates offer!
      //    (c) Cancel before ordinary local first execution_attempts INSERT -> 0 execution_attempts inserted, 0 provider calls!
      // -----------------------------------------------------------------------
      // (a) R7-04 atomic external handoff rollback
      const run704Ext = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r704_atomic_ho',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run704Ext);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values ('n_704_ho', ?, ?, 'AtomHo', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', 'external', '["computer_use"]', ?, ?)`,
        )
        .run(run704Ext, `phase_${run704Ext}_main`, now, now);
      let hoReady = false;
      const rawQ704Ho = createWriteQueue();
      const wrapQ704Ho: ReturnType<typeof createWriteQueue> = {
        ...rawQ704Ho,
        enqueue<T>(op: () => T | Promise<T>): Promise<T> {
          if (hoReady) {
            hoReady = false;
            // Cancel commits RIGHT BEFORE createOffer's atomic SQLite TX runs!
            env.db.prepare(`update workflow_instances set status = 'cancelled', pause_reason = null where id = ?`).run(run704Ext);
            env.db.prepare(`update nodes set status = 'cancelled', active_owner_kind = null, active_owner_id = null where id = 'n_704_ho'`).run();
          }
          return rawQ704Ho.enqueue(op);
        },
      };
      const rt704Ho = createWorkbenchRuntime({
        db: env.db,
        writeQueue: wrapQ704Ho,
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot() {
            const nRow = env.db.prepare(`select active_owner_kind from nodes where id = 'n_704_ho'`).get() as { active_owner_kind: string | null };
            if (nRow?.active_owner_kind === 'local_engine') {
              hoReady = true;
            }
            return makeRichDiscovery().getSnapshot();
          },
          async refresh() {
            return makeRichDiscovery().getSnapshot();
          },
        },
        resolver: createProviderAdapterResolver({ repoPath: env.repoPath, defaultDriver: 'mock' }),
      });
      try {
        await rt704Ho.resumeTask(run704Ext, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt704Ho.waitForIdle(run704Ext);
      } finally {
        await rt704Ho.shutdown();
      }
      // Verify on fresh reopened DB handle: ZERO external_tasks rows (rolled back!), ZERO attempts, ZERO running role_runs!
      const dbHoCheck = openTekonDatabase({ filename: dbPath, readonly: true });
      try {
        expect((dbHoCheck.prepare('select count(*) as c from external_tasks where run_id = ?').get(run704Ext) as { c: number }).c).toBe(0);
        expect((dbHoCheck.prepare('select count(*) as c from execution_attempts where run_id = ?').get(run704Ext) as { c: number }).c).toBe(0);
        expect((dbHoCheck.prepare(`select count(*) as c from role_runs where run_id = ? and status = 'running'`).get(run704Ext) as { c: number }).c).toBe(0);
        expect((dbHoCheck.prepare('select status, active_owner_id from nodes where id = ?').get('n_704_ho') as { status: string; active_owner_id: string | null })).toEqual({ status: 'cancelled', active_owner_id: null });
      } finally {
        dbHoCheck.close();
      }

      // (b) R7-03 Path B1: Pause before external handoff -> releases ownership cleanly -> resume creates offer!
      const run703HoP = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r703_ho_pause',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run703HoP);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values ('n_703_hop', ?, ?, 'HoPause', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', 'external', '["computer_use"]', ?, ?)`,
        )
        .run(run703HoP, `phase_${run703HoP}_main`, now, now);
      let hoPauseOnce = true;
      let hitHoP!: () => void;
      const hitHoPP = new Promise<void>((r) => {
        hitHoP = r;
      });
      let relHoP!: () => void;
      const gateHoP = new Promise<void>((r) => {
        relHoP = r;
      });
      const rt703HoP = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot() {
            const nRow = env.db.prepare(`select active_owner_kind from nodes where id = 'n_703_hop'`).get() as { active_owner_kind: string | null };
            if (nRow?.active_owner_kind === 'local_engine' && hoPauseOnce) {
              hoPauseOnce = false;
              hitHoP();
              await gateHoP;
            }
            return makeRichDiscovery().getSnapshot();
          },
          async refresh() {
            return makeRichDiscovery().getSnapshot();
          },
        },
        resolver: createProviderAdapterResolver({ repoPath: env.repoPath, defaultDriver: 'mock' }),
      });
      try {
        await rt703HoP.resumeTask(run703HoP, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await hitHoPP;
        await rt703HoP.orchestratorPauseRun(env.orchCtx, {
          runId: run703HoP,
          idempotencyKey: 'r703_ho_pause_001',
          expectedDecisionVersion: rt703HoP.getTaskDetail(run703HoP).decisionVersion,
          reason: 'Pause before external handoff',
        });
        relHoP();
        await rt703HoP.waitForIdle(run703HoP);
        expect(
          env.db.prepare('select status, pause_reason, active_owner_kind, active_owner_id from nodes where id = ?').get('n_703_hop'),
        ).toEqual({ status: 'paused', pause_reason: 'user_pause', active_owner_kind: null, active_owner_id: null });
        expect((env.db.prepare('select count(*) as c from external_tasks where run_id = ?').get(run703HoP) as { c: number }).c).toBe(0);
        // Resume after user_pause MUST cleanly proceed & create the external offer!
        await rt703HoP.resumeTask(run703HoP, {
          resumeMode: 'clear_user_pause',
          expectedDecisionVersion: rt703HoP.getTaskDetail(run703HoP).decisionVersion,
        });
        await rt703HoP.waitForIdle(run703HoP);
        expect(rt703HoP.getTaskDetail(run703HoP).pauseReason).toBe('awaiting_external');
        expect((env.db.prepare(`select count(*) as c from external_tasks where run_id = ? and status = 'offered'`).get(run703HoP) as { c: number }).c).toBe(1);
      } finally {
        await rt703HoP.shutdown();
      }

      // (c) R7-05: Ordinary local route cancelled during discovery BEFORE first execution_attempts INSERT -> 0 attempts & 0 provider calls!
      const run705First = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r705_first_att',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run705First);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, created_at, updated_at)
           values ('n_705_first', ?, ?, 'FirstAtt', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', ?, ?)`,
        )
        .run(run705First, `phase_${run705First}_main`, now, now);
      let local705Calls = 0;
      const rt705First = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot() {
            const nRow = env.db.prepare(`select active_owner_kind from nodes where id = 'n_705_first'`).get() as { active_owner_kind: string | null };
            if (nRow?.active_owner_kind === 'local_engine') {
              env.db.prepare(`update workflow_instances set status = 'cancelled', pause_reason = null where id = ?`).run(run705First);
              env.db.prepare(`update nodes set status = 'cancelled', active_owner_kind = null, active_owner_id = null where id = 'n_705_first'`).run();
            }
            return makeRichDiscovery().getSnapshot();
          },
          async refresh() {
            return makeRichDiscovery().getSnapshot();
          },
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['mock'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  local705Calls += 1;
                  return { provider: 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'never' };
                },
              },
            };
          },
        },
      });
      try {
        await rt705First.resumeTask(run705First, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt705First.waitForIdle(run705First);
        expect(local705Calls).toBe(0);
        expect((env.db.prepare('select count(*) as c from execution_attempts where run_id = ?').get(run705First) as { c: number }).c).toBe(0);
        expect((env.db.prepare(`select count(*) as c from role_runs where run_id = ? and status = 'running'`).get(run705First) as { c: number }).c).toBe(0);
      } finally {
        await rt705First.shutdown();
      }

      // -----------------------------------------------------------------------
      // 5. R7-06: Parallel sibling failure with MIXED deterministic+429 errors MUST persist
      //    deterministic diagnostic (`not-authenticated` / `quota-exhausted`) and reject orchestrator retry & reassign with `DIAGNOSTIC_NOT_RETRYABLE`!
      // -----------------------------------------------------------------------
      const foRoleAskCodex = (policy: 'ask' | 'cross_provider') =>
        JSON.stringify({
          roleId: 'coder',
          name: 'Coder',
          driver: 'claude-code',
          model: 'claude-sonnet-4-6',
          effort: 'default',
          systemPrompt: 'sys',
          fallbackPolicy: policy,
          fallbacks: [{ driver: 'codex', model: 'gpt-5.4' }],
        });
      for (const mixedCase of [
        {
          runId: 'run_r706_auth_429',
          nodeA: 'n_706a_1',
          nodeB: 'n_706b_1',
          policy: 'ask' as const,
          viaFile: true,
          stderr: '401 Unauthorized and HTTP 429',
          expectedDiag: 'not-authenticated',
        },
        {
          runId: 'run_r706_quota_429',
          nodeA: 'n_706a_2',
          nodeB: 'n_706b_2',
          policy: 'ask' as const,
          viaFile: false,
          stderr: 'insufficient_quota HTTP 429',
          expectedDiag: 'quota-exhausted',
        },
        {
          runId: 'run_r706_auto_auth_429',
          nodeA: 'n_706a_3',
          nodeB: 'n_706b_3',
          policy: 'cross_provider' as const,
          viaFile: true,
          stderr: '401 Unauthorized and HTTP 429',
          expectedDiag: 'not-authenticated',
        },
      ]) {
        seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: mixedCase.runId,
          status: 'paused',
          pauseReason: 'user_pause',
          blueprintStatus: 'locked',
        });
        env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(mixedCase.runId);
        env.db
          .prepare(
            `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, frozen_role_json, created_at, updated_at)
             values (?, ?, ?, 'MixA', 'coder', 'pending', 'none', '[]', '[]', 1, 'claude-code', 'claude-sonnet-4-6', null, ?, ?),
                    (?, ?, ?, 'MixB', 'coder', 'pending', 'none', '[]', '[]', 2, 'claude-code', 'claude-sonnet-4-6', ?, ?, ?)`,
          )
          .run(
            mixedCase.nodeA,
            mixedCase.runId,
            `phase_${mixedCase.runId}_main`,
            now,
            now,
            mixedCase.nodeB,
            mixedCase.runId,
            `phase_${mixedCase.runId}_main`,
            foRoleAskCodex(mixedCase.policy),
            now,
            now,
          );
        let mBStart!: () => void;
        const mBStartP = new Promise<void>((r) => {
          mBStart = r;
        });
        let mBRel!: () => void;
        const mBGate = new Promise<void>((r) => {
          mBRel = r;
        });
        const stderrFile = join(env.userHome, `${mixedCase.nodeB}.stderr.log`);
        if (mixedCase.viaFile) {
          writeFileSync(stderrFile, `${mixedCase.stderr}\n`, 'utf8');
        }
        const rt706 = createWorkbenchRuntime({
          db: env.db,
          writeQueue: createWriteQueue(),
          repoPath: env.repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome: env.userHome,
          discovery: makeRichDiscovery(),
          failoverBackoffBaseMs: 5,
          resolver: {
            has: () => true,
            listDrivers: () => ['claude-code', 'codex'],
            resolve(d) {
              return {
                driver: d,
                adapter: {
                  name: d,
                  async runAgent(inp: { worktreeLease: { nodeId: string } }) {
                    if (inp.worktreeLease.nodeId === mixedCase.nodeA) {
                      await mBStartP;
                      setTimeout(() => mBRel(), 20);
                      return {
                        provider: 'claude-code',
                        exitCode: 1,
                        durationMs: 5,
                        outputFiles: [],
                        diagnostic: { code: 'exit-nonzero', message: 'MixA fatal fail' },
                      };
                    }
                    mBStart();
                    await mBGate;
                    return {
                      provider: 'claude-code',
                      exitCode: 1,
                      durationMs: 5,
                      outputFiles: mixedCase.viaFile ? ['', stderrFile] : [],
                      diagnostic: {
                        code: 'rate-limited',
                        message: mixedCase.viaFile ? '' : mixedCase.stderr,
                      },
                    };
                  },
                },
              };
            },
          },
        });
        try {
          await rt706.resumeTask(mixedCase.runId, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
          await rt706.waitForIdle(mixedCase.runId);
          expect(
            env.db.prepare('select status, last_diagnostic_code, active_owner_id from nodes where id = ?').get(mixedCase.nodeB),
          ).toEqual({ status: 'failed', last_diagnostic_code: mixedCase.expectedDiag, active_owner_id: null });
          expect(
            (env.db.prepare('select diagnostic_code from execution_attempts where node_id = ? order by started_at desc limit 1').get(mixedCase.nodeB) as { diagnostic_code: string }).diagnostic_code,
          ).toBe(mixedCase.expectedDiag);
          const dv706 = rt706.getTaskDetail(mixedCase.runId).decisionVersion;
          await expect(
            rt706.orchestratorRetryNode(env.orchCtx, {
              runId: mixedCase.runId,
              nodeId: mixedCase.nodeB,
              idempotencyKey: `r706_retry_${mixedCase.nodeB}`,
              expectedDecisionVersion: dv706,
              expectedAttemptGeneration: 1,
              reason: 'Should reject deterministic mixed failure',
            }),
          ).rejects.toThrow(/DIAGNOSTIC_NOT_RETRYABLE/u);
          await expect(
            rt706.orchestratorReassignNode(env.orchCtx, {
              runId: mixedCase.runId,
              nodeId: mixedCase.nodeB,
              idempotencyKey: `r706_reass_${mixedCase.nodeB}`,
              expectedDecisionVersion: dv706,
              expectedAttemptGeneration: 1,
              placement: { mode: 'prefer', preferredLabels: ['gpu'] },
              reason: 'Should reject deterministic mixed failure',
            }),
          ).rejects.toThrow(/DIAGNOSTIC_NOT_RETRYABLE/u);
        } finally {
          await rt706.shutdown();
        }
      }

      // -----------------------------------------------------------------------
      // 6. R7-07: Real delayed budget trip on already-failed Run via real tokenUsage settlement
      //    -> B releases ownership cleanly -> update budget / clear stop & retry A -> DAG completes to `passed`!
      // -----------------------------------------------------------------------
      const run707Bud = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r707_real_bud_rec',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
        budget: { maxTokens: 50 },
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run707Bud);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, created_at, updated_at)
           values ('n_707_a', ?, ?, 'RealBudA', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', ?, ?),
                  ('n_707_b', ?, ?, 'RealBudB', 'coder', 'pending', 'none', '[]', '[]', 2, 'mock', 'mock-default', ?, ?)`,
        )
        .run(run707Bud, `phase_${run707Bud}_main`, now, now, run707Bud, `phase_${run707Bud}_main`, now, now);
      let fail707A = true;
      let b707First = true;
      let b707Start!: () => void;
      const b707StartP = new Promise<void>((r) => {
        b707Start = r;
      });
      let b707Rel!: () => void;
      const b707Gate = new Promise<void>((r) => {
        b707Rel = r;
      });
      const waitUntilRunFailed707 = async (): Promise<void> => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const r = env.db.prepare('select status from workflow_instances where id = ?').get(run707Bud) as
            | { status: string }
            | undefined;
          if (r?.status === 'failed') return;
          await new Promise((res) => setTimeout(res, 10));
        }
      };
      const rt707Bud = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeRichDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                maxCallTokens: 20,
                async runAgent(inp: { worktreeLease: { nodeId: string } }) {
                  if (inp.worktreeLease.nodeId === 'n_707_a') {
                    if (fail707A) {
                      await b707StartP;
                      fail707A = false;
                      b707Rel();
                      return {
                        provider: 'mock',
                        exitCode: 1,
                        durationMs: 5,
                        outputFiles: [],
                        tokenUsage: { inputTokens: 5, outputTokens: 5 },
                        diagnostic: { code: 'exit-nonzero', message: 'BudA fail' },
                      };
                    }
                    return { provider: 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'BudA ok', tokenUsage: { inputTokens: 10, outputTokens: 5 } };
                  }
                  if (b707First) {
                    b707First = false;
                    b707Start();
                    await b707Gate;
                    await waitUntilRunFailed707();
                    // Real tokenUsage exceeds maxTokens=50 -> triggers REAL delayed budget settlement on already-failed Run!
                    return { provider: 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'BudB ok', tokenUsage: { inputTokens: 100, outputTokens: 50 } };
                  }
                  return { provider: 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'BudB recovered', tokenUsage: { inputTokens: 10, outputTokens: 5 } };
                },
              },
            };
          },
        },
      });
      try {
        await rt707Bud.resumeTask(run707Bud, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt707Bud.waitForIdle(run707Bud);
        const wf707After = env.db
          .prepare('select status, budget_stop_active from workflow_instances where id = ?')
          .get(run707Bud) as { status: string; budget_stop_active: number };
        expect(wf707After.status).toBe('failed');
        expect(wf707After.budget_stop_active).toBe(1);
        // B released local ownership cleanly & closed role_runs/execution_attempts
        expect(
          env.db.prepare('select active_owner_kind, active_owner_id from nodes where id = ?').get('n_707_b'),
        ).toEqual({ active_owner_kind: null, active_owner_id: null });
        expect(
          (env.db.prepare(`select count(*) as c from role_runs where node_id = 'n_707_b' and status = 'running'`).get() as { c: number }).c,
        ).toBe(0);
        expect(
          (env.db.prepare(`select count(*) as c from execution_attempts where node_id = 'n_707_b' and status = 'running'`).get() as { c: number }).c,
        ).toBe(0);
        // R8-07 #3: Explicit intermediate assertions:
        // (1) Before updateBudget, retryNode MUST be rejected!
        await expect(rt707Bud.retryNode(run707Bud, 'n_707_a')).rejects.toThrow(/RUN_BUDGET_EXCEEDED/u);
        // (2) After updateBudget (BEFORE resumeTask(budget)), retryNode MUST STILL be rejected!
        const ver707 = env.db
          .prepare('select decision_version, budget_fact_version from workflow_instances where id = ?')
          .get(run707Bud) as { decision_version: number; budget_fact_version: number };
        await rt707Bud.updateBudget(
          run707Bud,
          { maxTokens: 10_000 },
          {
            expectedDecisionVersion: ver707.decision_version,
            expectedBudgetFactVersion: ver707.budget_fact_version,
          },
        );
        await expect(rt707Bud.retryNode(run707Bud, 'n_707_a')).rejects.toThrow(/RUN_BUDGET_EXCEEDED/u);
        // (3) resumeTask(budget) clears budget_stop_active=0, keeps Run in `failed`, and resets budget-paused sibling B to `pending`!
        const afterBudRes = await rt707Bud.resumeTask(run707Bud, {
          resumeMode: 'budget',
          expectedDecisionVersion: rt707Bud.getTaskDetail(run707Bud).decisionVersion,
        });
        expect(afterBudRes.status).toBe('failed');
        expect(afterBudRes.budget?.budgetStopActive).toBe(false);
        expect(
          (env.db.prepare('select budget_stop_active from workflow_instances where id = ?').get(run707Bud) as { budget_stop_active: number }).budget_stop_active,
        ).toBe(0);
        expect(
          (env.db.prepare('select status, pause_reason from nodes where id = ?').get('n_707_b') as { status: string; pause_reason: string | null }),
        ).toEqual({ status: 'pending', pause_reason: null });
        // (4) Retrying ONLY A (zero conditional fallback on B!) completes BOTH A and B and converges DAG to `passed`!
        await rt707Bud.retryNode(run707Bud, 'n_707_a');
        await rt707Bud.waitForIdle(run707Bud);
        expect(rt707Bud.getTaskDetail(run707Bud).status).toBe('passed');
        expect((env.db.prepare('select status from nodes where id = ?').get('n_707_a') as { status: string }).status).toBe('passed');
        expect((env.db.prepare('select status from nodes where id = ?').get('n_707_b') as { status: string }).status).toBe('passed');
      } finally {
        await rt707Bud.shutdown();
      }
    } finally {
      await env.cleanup();
    }
  }, 30_000);

  it('closes R8-03..R8-07: post-reject resume ownership settlement, post-claim exception safety net, plain pauseTask convergence, real CodexAdapter session-resume fallback cancel fence, exact fallback_choice/pendingFailoverCommit mixed diagnostics, external handoff sibling failure & real backoff budget trip', async () => {
    const env = setupTestWorkspace();
    const now = new Date().toISOString();
    const makeRichDiscovery = () => {
      const snap = {
        probedAt: now,
        agents: [
          {
            id: 'mock',
            name: 'Mock',
            iconKey: 'mock',
            status: 'ready' as const,
            models: ['mock-default'],
            efforts: ['default'],
            capabilities: ['code_edit', 'shell'],
            source: 'built-in' as const,
          },
          {
            id: 'claude-code',
            name: 'Claude Code',
            iconKey: 'claude-code',
            status: 'ready' as const,
            models: ['claude-sonnet-4-6'],
            efforts: ['default'],
            capabilities: ['code_edit', 'shell'],
            source: 'built-in' as const,
          },
          {
            id: 'codex',
            name: 'Codex',
            iconKey: 'codex',
            status: 'ready' as const,
            models: ['gpt-5.4'],
            efforts: ['default'],
            capabilities: ['code_edit', 'shell'],
            source: 'built-in' as const,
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
      };
    };

    try {
      // -----------------------------------------------------------------------
      // 1. R8-03 Path A / R9-04 #2: Deterministic barrier proving pause is cleared AFTER createOffer rejects
      //    and BEFORE settlement TX runs -> settleOwnedNodeOnEarlyExitInTx hits the default branch:
      //    (a) If we still own exact (gen=1, local_engine, attemptId), releases node back to `pending`,
      //        clears ownership, closes role_runs as `interrupted`, and increments `recompute_requested_seq`!
      //    (b) If ownership already moved to gen=2 (`remote_engine`), leaves gen-2 owner 100% UNTOUCHED
      //        and closes only stale gen-1 role_runs as `cancelled`!
      // -----------------------------------------------------------------------
      for (const pathAMode of ['still_owned', 'moved_to_gen2'] as const) {
        const run803A = seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: `run_r803_path_a_${pathAMode}`,
          status: 'paused',
          pauseReason: 'user_pause',
          blueprintStatus: 'locked',
        });
        env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run803A);
        const nodeId803A = `n_803a_${pathAMode}`;
        env.db
          .prepare(
            `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
             values (?, ?, ?, 'ExtPathA', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', 'external', '["computer_use"]', ?, ?)`,
          )
          .run(nodeId803A, run803A, `phase_${run803A}_main`, now, now);
        let pauseInjected = false;
        let postPauseEnqueues = 0;
        let deterministicBarrierFired = false;
        let seqBeforeSettlement = 0;
        const innerQueue = createWriteQueue();
        const interceptQueue = {
          enqueue<T>(fn: () => T | Promise<T>): Promise<T> {
            // Deterministic barrier:
            // - Enqueue #1 after pauseInjected is `handoffManager.createOffer` (runs with user_pause_active=1 -> throws HANDOFF_COMMIT_ABORTED & rolls back!).
            // - Enqueue #2 after pauseInjected is `catch (HANDOFF_COMMIT_ABORTED)` settlement TX -> mutate DB RIGHT BEFORE settlement TX executes!
            if (pauseInjected && !deterministicBarrierFired) {
              postPauseEnqueues += 1;
              if (postPauseEnqueues === 2) {
                const wfNow = env.db
                  .prepare('select user_pause_active, recompute_requested_seq from workflow_instances where id = ?')
                  .get(run803A) as { user_pause_active: number; recompute_requested_seq: number | null };
                if (wfNow.user_pause_active === 1) {
                  deterministicBarrierFired = true;
                  seqBeforeSettlement = Number(wfNow.recompute_requested_seq ?? 0);
                  // Clear user_pause -> Run is now `running` BEFORE settlement TX runs!
                  env.db
                    .prepare(`update workflow_instances set user_pause_active = 0, status = 'running', pause_reason = null where id = ?`)
                    .run(run803A);
                  if (pathAMode === 'moved_to_gen2') {
                    env.db
                      .prepare(
                        `update nodes set status = 'pending', attempt_generation = 2, active_owner_kind = 'remote_engine', active_owner_id = 'wjob_gen2_keep' where id = ?`,
                      )
                      .run(nodeId803A);
                  }
                }
              }
            }
            return innerQueue.enqueue(fn);
          },
          getQueueDepth: () => innerQueue.getQueueDepth(),
          drain: () => innerQueue.drain(),
        };
        const rt803A = createWorkbenchRuntime({
          db: env.db,
          writeQueue: interceptQueue as unknown as ReturnType<typeof createWriteQueue>,
          repoPath: env.repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome: env.userHome,
          discovery: {
            async getSnapshot() {
              const nRow = env.db.prepare('select active_owner_kind from nodes where id = ?').get(nodeId803A) as { active_owner_kind: string | null };
              if (!pauseInjected && nRow?.active_owner_kind === 'local_engine') {
                pauseInjected = true;
                env.db
                  .prepare(`update workflow_instances set user_pause_active = 1, status = 'paused', pause_reason = 'user_pause' where id = ?`)
                  .run(run803A);
              }
              return makeRichDiscovery().getSnapshot();
            },
            async refresh() {
              return makeRichDiscovery().getSnapshot();
            },
          },
          resolver: {
            has: () => false,
            listDrivers: () => [],
            resolve() {
              throw new Error('no local');
            },
          },
        });
        try {
          await rt803A.resumeTask(run803A, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
          await rt803A.waitForIdle(run803A);
          // Proves deterministic barrier fired BEFORE settlement TX ran!
          expect(deterministicBarrierFired).toBe(true);
          if (pathAMode === 'still_owned') {
            // Re-scheduled cleanly via recompute_requested_seq bump (then on 2nd pass created offer) — NEVER stuck `running/local_engine`!
            const wfAfterA = env.db
              .prepare('select recompute_requested_seq from workflow_instances where id = ?')
              .get(run803A) as { recompute_requested_seq: number };
            expect(wfAfterA.recompute_requested_seq).toBeGreaterThan(seqBeforeSettlement);
            const rrInterrupted = env.db
              .prepare(`select count(*) as c from role_runs where node_id = ? and status = 'interrupted'`)
              .get(nodeId803A) as { c: number };
            expect(rrInterrupted.c).toBeGreaterThanOrEqual(1);
            expect((env.db.prepare(`select count(*) as c from role_runs where node_id = ? and status = 'running'`).get(nodeId803A) as { c: number }).c).toBe(0);
          } else {
            // Gen-2 owner MUST remain 100% untouched, while stale gen-1 role_runs is closed as `cancelled`!
            expect(
              env.db.prepare('select status, attempt_generation, active_owner_kind, active_owner_id from nodes where id = ?').get(nodeId803A),
            ).toEqual({
              status: 'pending',
              attempt_generation: 2,
              active_owner_kind: 'remote_engine',
              active_owner_id: 'wjob_gen2_keep',
            });
            expect(
              (env.db.prepare(`select count(*) as c from role_runs where node_id = ? and attempt_generation = 1 and status = 'cancelled'`).get(nodeId803A) as { c: number }).c,
            ).toBe(1);
          }
        } finally {
          await rt803A.shutdown();
        }
      }

      // -----------------------------------------------------------------------
      // 2. R8-03 Path B: Unexpected post-claim exceptions (1) discovery throws, (2) SQLite error during createOffer
      //    -> safety net catches, releases exact ownership, closes role_runs/attempts, marks node/Run failed (0 leaked slots)!
      // -----------------------------------------------------------------------
      for (const crashKind of ['discovery_throw', 'offer_db_throw'] as const) {
        const run803B = seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: `run_r803b_${crashKind}`,
          status: 'paused',
          pauseReason: 'user_pause',
          blueprintStatus: 'locked',
        });
        env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run803B);
        env.db
          .prepare(
            `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
             values (?, ?, ?, 'CrashNode', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', 'external', '["computer_use"]', ?, ?)`,
          )
          .run(`n_803b_${crashKind}`, run803B, `phase_${run803B}_main`, now, now);
        if (crashKind === 'offer_db_throw') {
          env.db.exec(`
            create temp trigger if not exists trig_r803b_abort_offer
            after insert on external_tasks
            when new.run_id = '${run803B}'
            begin
              select raise(abort, 'SIMULATED_POST_INSERT_IO_ERROR');
            end;
          `);
        }
        const rt803B = createWorkbenchRuntime({
          db: env.db,
          writeQueue: createWriteQueue(),
          repoPath: env.repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome: env.userHome,
          discovery: {
            async getSnapshot() {
              if (crashKind === 'discovery_throw') {
                throw new Error('SIMULATED_POST_CLAIM_DISCOVERY_ERROR');
              }
              return { probedAt: now, agents: [{ driver: 'claude-code', installed: false, authenticated: false, models: [] }] };
            },
            async refresh() {
              return { probedAt: now, agents: [] };
            },
          },
          resolver: {
            has: () => false,
            listDrivers: () => [],
            resolve() {
              throw new Error('no local');
            },
          },
        });
        try {
          await rt803B.resumeTask(run803B, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
          await rt803B.waitForIdle(run803B);
          expect(
            env.db.prepare('select status, active_owner_kind, active_owner_id from nodes where id = ?').get(`n_803b_${crashKind}`),
          ).toEqual({ status: 'failed', active_owner_kind: null, active_owner_id: null });
          expect((env.db.prepare('select status from workflow_instances where id = ?').get(run803B) as { status: string }).status).toBe('failed');
          expect((env.db.prepare(`select count(*) as c from role_runs where run_id = ? and status = 'running'`).get(run803B) as { c: number }).c).toBe(0);
          expect((env.db.prepare(`select count(*) as c from external_tasks where run_id = ?`).get(run803B) as { c: number }).c).toBe(0);
        } finally {
          await rt803B.shutdown();
          if (crashKind === 'offer_db_throw') {
            env.db.exec('drop trigger if exists temp.trig_r803b_abort_offer');
          }
        }
      }

      // -----------------------------------------------------------------------
      // 3. R8-04: Plain workbench `pauseTask` (NOT orchestratorPauseRun!) during BOTH
      //    (a) external handoff discovery AND (b) auto-failover discovery
      //    -> Run converges cleanly to `status='paused', pause_reason='user_pause'` (NEVER stuck `running`!)
      //    -> Plain `resumeTask(user_pause)` succeeds & completes!
      // -----------------------------------------------------------------------
      // (a) External handoff discovery + plain pauseTask
      const run804Ho = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r804_pause_ho',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run804Ho);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values ('n_804_ho', ?, ?, 'PlainPauseHo', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', 'external', '["computer_use"]', ?, ?)`,
        )
        .run(run804Ho, `phase_${run804Ho}_main`, now, now);
      let hoDiscEntered!: () => void;
      const hoDiscEnteredP = new Promise<void>((r) => {
        hoDiscEntered = r;
      });
      let hoDiscRel!: () => void;
      const hoDiscGate = new Promise<void>((r) => {
        hoDiscRel = r;
      });
      let hoDiscFirst = true;
      const rt804Ho = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot() {
            const nRow = env.db.prepare(`select active_owner_kind from nodes where id = 'n_804_ho'`).get() as { active_owner_kind: string | null };
            if (hoDiscFirst && nRow?.active_owner_kind === 'local_engine') {
              hoDiscFirst = false;
              hoDiscEntered();
              await hoDiscGate;
            }
            return { probedAt: now, agents: [{ driver: 'claude-code', installed: false, authenticated: false, models: [] }] };
          },
          async refresh() {
            return { probedAt: now, agents: [{ driver: 'claude-code', installed: false, authenticated: false, models: [] }] };
          },
        },
        resolver: {
          has: () => false,
          listDrivers: () => [],
          resolve() {
            throw new Error('no local');
          },
        },
      });
      try {
        await rt804Ho.resumeTask(run804Ho, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await hoDiscEnteredP;
        const pauseP = rt804Ho.pauseTask(run804Ho);
        await new Promise((r) => setTimeout(r, 20));
        hoDiscRel();
        const pausedDetail = await pauseP;
        expect(pausedDetail.status).toBe('paused');
        expect(pausedDetail.pauseReason).toBe('user_pause');
        expect(
          env.db.prepare('select status, pause_reason, active_owner_kind from nodes where id = ?').get('n_804_ho'),
        ).toEqual({ status: 'paused', pause_reason: 'user_pause', active_owner_kind: null });
        expect((env.db.prepare(`select count(*) as c from external_tasks where run_id = ?`).get(run804Ho) as { c: number }).c).toBe(0);
        // Plain `resumeTask(user_pause)` succeeds & creates the external offer!
        await rt804Ho.resumeTask(run804Ho, { resumeMode: 'user_pause', expectedDecisionVersion: pausedDetail.decisionVersion });
        await rt804Ho.waitForIdle(run804Ho);
        expect(rt804Ho.getTaskDetail(run804Ho).pauseReason).toBe('awaiting_external');
      } finally {
        await rt804Ho.shutdown();
      }

      // (b) Auto-failover discovery + plain pauseTask
      const foRoleAuto804 = JSON.stringify({
        roleId: 'coder',
        name: 'Coder',
        driver: 'claude-code',
        model: 'claude-sonnet-4-6',
        effort: 'default',
        systemPrompt: 'sys',
        fallbackPolicy: 'cross_provider',
        fallbacks: [{ driver: 'codex', model: 'gpt-5.4' }],
      });
      const run804Fo = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r804_pause_fo',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run804Fo);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, frozen_role_json, created_at, updated_at)
           values ('n_804_fo', ?, ?, 'PlainPauseFo', 'coder', 'pending', 'none', '[]', '[]', 1, 'claude-code', 'claude-sonnet-4-6', ?, ?, ?)`,
        )
        .run(run804Fo, `phase_${run804Fo}_main`, foRoleAuto804, now, now);
      let foDisc804Entered!: () => void;
      const foDisc804EnteredP = new Promise<void>((r) => {
        foDisc804Entered = r;
      });
      let foDisc804Rel!: () => void;
      const foDisc804Gate = new Promise<void>((r) => {
        foDisc804Rel = r;
      });
      let fo804DiscCalls = 0;
      let fo804FailOnce = true;
      const rt804Fo = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot() {
            fo804DiscCalls += 1;
            if (fo804DiscCalls === 2) {
              foDisc804Entered();
              await foDisc804Gate;
            }
            return makeRichDiscovery().getSnapshot();
          },
          async refresh() {
            return makeRichDiscovery().getSnapshot();
          },
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['claude-code', 'codex'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  if (d === 'claude-code' && fo804FailOnce) {
                    fo804FailOnce = false;
                    return {
                      provider: 'claude-code',
                      exitCode: 1,
                      durationMs: 5,
                      outputFiles: [],
                      diagnostic: { code: 'model-unavailable', message: 'model unavailable' },
                    };
                  }
                  return { provider: d as 'claude-code' | 'codex', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'recovered' };
                },
              },
            };
          },
        },
      });
      try {
        await rt804Fo.resumeTask(run804Fo, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await foDisc804EnteredP;
        const pauseFoP = rt804Fo.pauseTask(run804Fo);
        await new Promise((r) => setTimeout(r, 20));
        foDisc804Rel();
        const pausedFoDetail = await pauseFoP;
        expect(pausedFoDetail.status).toBe('paused');
        expect(pausedFoDetail.pauseReason).toBe('user_pause');
        expect(
          env.db.prepare('select status, pause_reason, active_owner_kind from nodes where id = ?').get('n_804_fo'),
        ).toEqual({ status: 'paused', pause_reason: 'user_pause', active_owner_kind: null });
        // Plain `resumeTask(user_pause)` completes Run to `passed`!
        await rt804Fo.resumeTask(run804Fo, { resumeMode: 'user_pause', expectedDecisionVersion: pausedFoDetail.decisionVersion });
        await rt804Fo.waitForIdle(run804Fo);
        expect(rt804Fo.getTaskDetail(run804Fo).status).toBe('passed');
      } finally {
        await rt804Fo.shutdown();
      }

      // -----------------------------------------------------------------------
      // 4. R8-05 (P0): REAL createCodexAdapter + controlled CommandGateway session-not-found fallback
      //    while cross-process cancelRun commits mid-call -> settles `:resume_miss` accurately (1 event),
      //    then checkPreInvocationGateSnapshot REJECTS fallback BEFORE reserveRunBudgetSlot ->
      //    gatewayCalls === 1 (ZERO second Provider call!), 0 active reservations, 0 fallback budget events!
      // -----------------------------------------------------------------------
      const run805 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r805_real_codex_fallback_cancel',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
        budget: { maxAttempts: 10 },
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run805);
      const codexRole805 = JSON.stringify({
        roleId: 'coder',
        name: 'Coder',
        driver: 'codex',
        model: 'gpt-5.4',
        effort: 'default',
        systemPrompt: 'sys',
      });
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, frozen_role_json, context_mode, created_at, updated_at)
           values ('n_805_1', ?, ?, 'SeedThread', 'coder', 'pending', 'none', '[]', '[]', 1, 'codex', 'gpt-5.4', ?, 'auto', ?, ?),
                  ('n_805_2', ?, ?, 'ReuseCancel', 'coder', 'pending', 'none', '[]', '["n_805_1"]', 2, 'codex', 'gpt-5.4', ?, 'reuse', ?, ?)`,
        )
        .run(
          run805,
          `phase_${run805}_main`,
          codexRole805,
          now,
          now,
          run805,
          `phase_${run805}_main`,
          codexRole805,
          now,
          now,
        );
      let gatewayCalls805 = 0;
      const realCodexAdapter805 = createCodexAdapter(
        {
          provider: 'codex',
          command: 'codex',
          args: [],
          promptMode: 'stdin',
          outputFormat: 'json',
          timeoutMs: 10_000,
          permissionProfile: {
            sandbox: 'workspace-write',
            approval: 'on-request',
            filesystemScope: [env.repoPath, realpathSync(env.repoPath)],
            network: 'restricted',
            tools: { allow: ['git'], deny: [] },
          },
        },
        {
          async run(req) {
            gatewayCalls805 += 1;
            const outDir = join(env.userHome, `codex_gw_805_${gatewayCalls805}`);
            mkdirSync(outDir, { recursive: true });
            const stdoutPath = join(outDir, 'stdout.log');
            const stderrPath = join(outDir, 'stderr.log');
            if (gatewayCalls805 === 1) {
              // Node 1 succeeds and establishes real Codex thread in role_sessions
              writeFileSync(
                stdoutPath,
                '{"type":"thread.started","thread_id":"thr_r805_expired_001"}\n{"type":"item.completed","item":{"type":"agent_message","text":"Seed ok"}}\n',
                'utf8',
              );
              writeFileSync(stderrPath, '', 'utf8');
              return {
                status: 'executed',
                command: req.command,
                exitCode: 0,
                timedOut: false,
                durationMs: 5,
                stdoutPath,
                stderrPath,
              };
            }
            // Node 2 (reuse) receives real resumeThreadId -> returns session-not-found!
            // R9-03: Install an AFTER INSERT trigger on `run_budget_events` for `:resume_miss` that simulates
            // a cross-process cancel committing RIGHT AFTER `:resume_miss` settles and BEFORE `reserveRunBudgetSlot`
            // acquires its IMMEDIATE write lock -> proves `preAdmitCheck` inside the SAME IMMEDIATE TX rejects!
            expect(req.command.args.join(' ')).toContain('thr_r805_expired_001');
            writeFileSync(stdoutPath, '', 'utf8');
            writeFileSync(stderrPath, 'Error: thread not found: thr_r805_expired_001\n', 'utf8');
            if (gatewayCalls805 === 2) {
              env.db.exec(`
                create temp trigger if not exists trig_r903_cancel_after_miss
                after insert on run_budget_events
                when new.run_id = '${run805}' and new.idempotency_key like '%:resume_miss'
                begin
                  update workflow_instances set status = 'cancelled', pause_reason = null where id = '${run805}';
                  update nodes set status = 'cancelled', active_owner_kind = null, active_owner_id = null where run_id = '${run805}' and id = 'n_805_2';
                end;
              `);
            }
            return {
              status: 'executed',
              command: req.command,
              exitCode: 1,
              timedOut: false,
              durationMs: 5,
              stdoutPath,
              stderrPath,
            };
          },
        },
      );
      const rt805 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeRichDiscovery(),
        resolver: {
          has: (d) => d === 'codex',
          listDrivers: () => ['codex'],
          resolve() {
            return { driver: 'codex', adapter: realCodexAdapter805 };
          },
        },
      });
      try {
        await rt805.resumeTask(run805, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt805.waitForIdle(run805);
        // MUST execute call #1 (n_805_1) + call #2 (n_805_2 session-not-found), NEVER call #3 fallback after post-miss cancel!
        expect(gatewayCalls805).toBe(2);
        // n_805_1 settled 1 attempt + n_805_2 `:resume_miss` settled 1 attempt -> 2 total events, ZERO fallback events, ZERO active reservations!
        const ev805 = env.db
          .prepare('select idempotency_key, attempt_units from run_budget_events where run_id = ?')
          .all(run805) as Array<{ idempotency_key: string; attempt_units: number }>;
        expect(ev805.length).toBe(2);
        expect(ev805.some((e) => e.idempotency_key.endsWith(':resume_miss') && e.attempt_units === 1)).toBe(true);
        expect(ev805.some((e) => e.idempotency_key.includes(':fallback'))).toBe(false);
        expect((env.db.prepare('select count(*) as c from run_budget_reservations where run_id = ?').get(run805) as { c: number }).c).toBe(0);
        expect((env.db.prepare(`select count(*) as c from role_runs where node_id = 'n_805_2' and status = 'running'`).get() as { c: number }).c).toBe(0);
        expect((env.db.prepare(`select count(*) as c from execution_attempts where node_id = 'n_805_2' and status = 'running'`).get() as { c: number }).c).toBe(0);
      } finally {
        env.db.exec('drop trigger if exists temp.trig_r903_cancel_after_miss');
        await rt805.shutdown();
      }

      // -----------------------------------------------------------------------
      // 5. R8-07 #2: Direct target branch verification for `fallback_choice` (B:6618) AND
      //    `pendingFailoverCommit` (B:5850) AFTER 2 backoff attempts exhaust `maxBackoffAttempts`!
      // -----------------------------------------------------------------------
      for (const directCase of [
        {
          runId: 'run_r807_direct_fc',
          nodeA: 'n_807fc_a',
          nodeB: 'n_807fc_b',
          policy: 'ask' as const,
          stderr: '401 Unauthorized and HTTP 429',
          expectedDiag: 'not-authenticated',
        },
        {
          runId: 'run_r807_direct_pfc',
          nodeA: 'n_807pfc_a',
          nodeB: 'n_807pfc_b',
          policy: 'cross_provider' as const,
          stderr: 'insufficient_quota HTTP 429',
          expectedDiag: 'quota-exhausted',
        },
      ]) {
        seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: directCase.runId,
          status: 'paused',
          pauseReason: 'user_pause',
          blueprintStatus: 'locked',
        });
        env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(directCase.runId);
        const roleJson = JSON.stringify({
          roleId: 'coder',
          name: 'Coder',
          driver: 'claude-code',
          model: 'claude-sonnet-4-6',
          effort: 'default',
          systemPrompt: 'sys',
          fallbackPolicy: directCase.policy,
          fallbacks: [{ driver: 'codex', model: 'gpt-5.4' }],
        });
        env.db
          .prepare(
            `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, frozen_role_json, created_at, updated_at)
             values (?, ?, ?, 'DirectA', 'coder', 'pending', 'none', '[]', '[]', 1, 'claude-code', 'claude-sonnet-4-6', null, ?, ?),
                    (?, ?, ?, 'DirectB', 'coder', 'pending', 'none', '[]', '[]', 2, 'claude-code', 'claude-sonnet-4-6', ?, ?, ?)`,
          )
          .run(
            directCase.nodeA,
            directCase.runId,
            `phase_${directCase.runId}_main`,
            now,
            now,
            directCase.nodeB,
            directCase.runId,
            `phase_${directCase.runId}_main`,
            roleJson,
            now,
            now,
          );
        let bCalls = 0;
        let codexCalls = 0;
        let hitCall3!: () => void;
        const hitCall3P = new Promise<void>((r) => {
          hitCall3 = r;
        });
        const rtDirect = createWorkbenchRuntime({
          db: env.db,
          writeQueue: createWriteQueue(),
          repoPath: env.repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome: env.userHome,
          discovery: makeRichDiscovery(),
          failoverBackoffBaseMs: 5,
          resolver: {
            has: () => true,
            listDrivers: () => ['claude-code', 'codex'],
            resolve(d) {
              return {
                driver: d,
                adapter: {
                  name: d,
                  async runAgent(inp: { worktreeLease: { nodeId: string } }) {
                    if (d === 'codex') {
                      codexCalls += 1;
                      return { provider: 'codex', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'never' };
                    }
                    if (inp.worktreeLease.nodeId === directCase.nodeA) {
                      await hitCall3P;
                      return {
                        provider: 'claude-code',
                        exitCode: 1,
                        durationMs: 5,
                        outputFiles: [],
                        diagnostic: { code: 'exit-nonzero', message: 'DirectA fail after B backoff exhausted' },
                      };
                    }
                    bCalls += 1;
                    // R17-04: Deterministic auth (`401 + 429`) and quota (`insufficient_quota + 429`) NEVER perform
                    // transient 429 backoff retries, so trigger sibling A failure on the 1st (and only) call!
                    if (bCalls === 1) {
                      hitCall3();
                      const dl = Date.now() + 5_000;
                      while (Date.now() < dl) {
                        const r = env.db.prepare('select status from workflow_instances where id = ?').get(directCase.runId) as { status: string };
                        if (r?.status === 'failed') break;
                        await new Promise((res) => setTimeout(res, 10));
                      }
                    }
                    return {
                      provider: 'claude-code',
                      exitCode: 1,
                      durationMs: 5,
                      outputFiles: [],
                      diagnostic: { code: 'rate-limited', message: directCase.stderr },
                    };
                  },
                },
              };
            },
          },
        });
        try {
          await rtDirect.resumeTask(directCase.runId, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
          await rtDirect.waitForIdle(directCase.runId);
          expect(bCalls).toBe(1);
          expect(codexCalls).toBe(0);
          expect(
            (env.db.prepare(`select count(*) as c from audit_events where run_id = ? and type = 'workbench.failover.backoff'`).get(directCase.runId) as { c: number }).c,
          ).toBe(0);
          expect(
            env.db.prepare('select status, last_diagnostic_code, active_owner_id from nodes where id = ?').get(directCase.nodeB),
          ).toEqual({ status: 'failed', last_diagnostic_code: directCase.expectedDiag, active_owner_id: null });
          const dvD = rtDirect.getTaskDetail(directCase.runId).decisionVersion;
          await expect(
            rtDirect.orchestratorRetryNode(env.orchCtx, {
              runId: directCase.runId,
              nodeId: directCase.nodeB,
              idempotencyKey: `r807d_ret_${directCase.nodeB}`,
              expectedDecisionVersion: dvD,
              expectedAttemptGeneration: 1,
              reason: 'Reject deterministic mixed diag',
            }),
          ).rejects.toThrow(/DIAGNOSTIC_NOT_RETRYABLE/u);
        } finally {
          await rtDirect.shutdown();
        }
      }

      // -----------------------------------------------------------------------
      // 6. R8-07 #4: External handoff parallel sibling failure rollback AND real backoff budget trip!
      // -----------------------------------------------------------------------
      const run807HoFail = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r807_ho_sib_fail',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run807HoFail);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values ('n_807ho_a', ?, ?, 'LocalSib', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', 'local', '[]', ?, ?),
                  ('n_807ho_b', ?, ?, 'ExtSib', 'coder', 'pending', 'none', '[]', '[]', 2, 'mock', 'mock-default', 'external', '["computer_use"]', ?, ?)`,
        )
        .run(run807HoFail, `phase_${run807HoFail}_main`, now, now, run807HoFail, `phase_${run807HoFail}_main`, now, now);
      let hoFailDiscEntered!: () => void;
      const hoFailDiscEnteredP = new Promise<void>((r) => {
        hoFailDiscEntered = r;
      });
      let hoFailDiscRel!: () => void;
      const hoFailDiscGate = new Promise<void>((r) => {
        hoFailDiscRel = r;
      });
      let hoFailOnce = true;
      const rt807HoFail = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot() {
            const nRow = env.db.prepare(`select active_owner_kind from nodes where id = 'n_807ho_b'`).get() as { active_owner_kind: string | null };
            if (hoFailOnce && nRow?.active_owner_kind === 'local_engine') {
              hoFailOnce = false;
              hoFailDiscEntered();
              await hoFailDiscGate;
              const dl = Date.now() + 5_000;
              while (Date.now() < dl) {
                const r = env.db.prepare('select status from workflow_instances where id = ?').get(run807HoFail) as { status: string };
                if (r?.status === 'failed') break;
                await new Promise((res) => setTimeout(res, 10));
              }
            }
            return {
              probedAt: now,
              agents: [
                { driver: 'mock', installed: true, authenticated: true, executablePath: '/usr/bin/mock', models: [{ id: 'mock-default', name: 'Mock', supportsEffort: false }] },
                { driver: 'claude-code', installed: false, authenticated: false, models: [] },
              ],
            };
          },
          async refresh() {
            return { probedAt: now, agents: [] };
          },
        },
        resolver: {
          has: (d) => d === 'mock',
          listDrivers: () => ['mock'],
          resolve() {
            return {
              driver: 'mock',
              adapter: {
                name: 'mock',
                async runAgent() {
                  await hoFailDiscEnteredP;
                  hoFailDiscRel();
                  return { provider: 'mock', exitCode: 1, durationMs: 5, outputFiles: [], diagnostic: { code: 'exit-nonzero', message: 'LocalSib fail' } };
                },
              },
            };
          },
        },
      });
      try {
        await rt807HoFail.resumeTask(run807HoFail, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt807HoFail.waitForIdle(run807HoFail);
        expect((env.db.prepare(`select count(*) as c from external_tasks where run_id = ?`).get(run807HoFail) as { c: number }).c).toBe(0);
        expect(
          env.db.prepare('select status, active_owner_kind, active_owner_id from nodes where id = ?').get('n_807ho_b'),
        ).toEqual({ status: 'failed', active_owner_kind: null, active_owner_id: null });
        expect((env.db.prepare(`select count(*) as c from role_runs where run_id = ? and status = 'running'`).get(run807HoFail) as { c: number }).c).toBe(0);
      } finally {
        await rt807HoFail.shutdown();
      }

      // Real backoff budget trip: sibling A settles real tokenUsage > maxTokens while B is sleeping in backoff!
      const run807BoBud = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r807_real_bo_bud',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
        budget: { maxTokens: 50 },
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run807BoBud);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, frozen_role_json, created_at, updated_at)
           values ('n_807bo_a', ?, ?, 'BudSibA', 'coder', 'pending', 'none', '[]', '[]', 1, 'claude-code', 'claude-sonnet-4-6', null, ?, ?),
                  ('n_807bo_b', ?, ?, 'BackoffB', 'coder', 'pending', 'none', '[]', '[]', 2, 'claude-code', 'claude-sonnet-4-6', ?, ?, ?)`,
        )
        .run(run807BoBud, `phase_${run807BoBud}_main`, now, now, run807BoBud, `phase_${run807BoBud}_main`, foRoleAuto804, now, now);
      let bEnteredBackoff!: () => void;
      const bEnteredBackoffP = new Promise<void>((r) => {
        bEnteredBackoff = r;
      });
      const rt807BoBud = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeRichDiscovery(),
        failoverBackoffBaseMs: 2_000,
        resolver: {
          has: () => true,
          listDrivers: () => ['claude-code', 'codex'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                maxCallTokens: 20,
                async runAgent(inp: { worktreeLease: { nodeId: string } }) {
                  if (inp.worktreeLease.nodeId === 'n_807bo_b') {
                    setTimeout(() => bEnteredBackoff(), 30);
                    return {
                      provider: 'claude-code',
                      exitCode: 1,
                      durationMs: 5,
                      outputFiles: [],
                      tokenUsage: { inputTokens: 5, outputTokens: 5 },
                      diagnostic: { code: 'rate-limited', message: 'HTTP 429 rate limit' },
                    };
                  }
                  await bEnteredBackoffP;
                  return {
                    provider: 'claude-code',
                    exitCode: 0,
                    durationMs: 5,
                    outputFiles: [],
                    assistantText: 'tripped budget',
                    tokenUsage: { inputTokens: 100, outputTokens: 50 },
                  };
                },
              },
            };
          },
        },
      });
      try {
        await rt807BoBud.resumeTask(run807BoBud, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt807BoBud.waitForIdle(run807BoBud);
        expect(
          env.db.prepare('select status, pause_reason, active_owner_kind from nodes where id = ?').get('n_807bo_b'),
        ).toEqual({ status: 'paused', pause_reason: 'budget_exceeded', active_owner_kind: null });
        expect((env.db.prepare(`select count(*) as c from role_runs where node_id = 'n_807bo_b' and status = 'running'`).get() as { c: number }).c).toBe(0);
        expect((env.db.prepare(`select count(*) as c from execution_attempts where node_id = 'n_807bo_b' and status = 'running'`).get() as { c: number }).c).toBe(0);
      } finally {
        await rt807BoBud.shutdown();
      }

      // -----------------------------------------------------------------------
      // 7. R9-01: Plain `pauseTask` re-verifies live `queue_freeze_since_at` inside project lifecycle lock
      //    AFTER awaiting active execution -> if another runtime resumes + unfreezes + enqueues a new job
      //    (`unfrozen_after_epoch=0`) before `deliverLockedFreezeForRun`, stale epoch-1 freeze is SKIPPED!
      // -----------------------------------------------------------------------
      const run901 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r901_pause_late_freeze',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1 where id = ?`).run(run901);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, created_at, updated_at)
           values ('n_901', ?, ?, 'PauseLateFreeze', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', ?, ?)`,
        )
        .run(run901, `phase_${run901}_main`, now, now);
      let n901Entered!: () => void;
      const n901EnteredP = new Promise<void>((r) => {
        n901Entered = r;
      });
      let n901Rel!: () => void;
      const n901Gate = new Promise<void>((r) => {
        n901Rel = r;
      });
      let freezeBridgeCalls901 = 0;
      const wsId901 = getProjectWorkspaceDbId(env.db);
      let newJobId901 = '';
      const rt901 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeRichDiscovery(),
        placementHubBridge: {
          projectId: env.project.id,
          workspaceDbId: wsId901,
          routeWorker: async () => {
            throw new Error('unused');
          },
          enqueueEngineJob: async () => {
            throw new Error('unused');
          },
          findEngineJobByDispatchKey: async () => null,
          commitEngineJobAnchor: async () => true,
          listWorkerJobsForRun: async () => [],
          getWorkerJob: async () => null,
          cancelJobsForRun: async () => ({ cancelledJobIds: [], skippedPendingJobIds: [] }),
          freezeQueuedJobsForRun: async (inp) => {
            freezeBridgeCalls901 += 1;
            return freezeQueuedWorkerJobsForRun(env.hubDb, { ...inp, workspaceDbId: wsId901 });
          },
          unfreezeQueuedJobsForRun: async (inp) =>
            unfreezeQueuedWorkerJobsForRun(env.hubDb, { ...inp, workspaceDbId: wsId901 }),
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['mock'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  n901Entered();
                  await n901Gate;
                  // Right as active execution exits (BEFORE pauseTask calls deliverLockedFreezeForRun!),
                  // simulate another process resuming the Run (clearing queue_freeze_since_at) and enqueuing a brand-new job!
                  env.db
                    .prepare(`update workflow_instances set user_pause_active = 0, status = 'running', pause_reason = null, queue_freeze_since_at = null where id = ?`)
                    .run(run901);
                  const { job: nj } = enqueueEngineWorkerJob(env.hubDb, {
                    projectId: env.project.id,
                    workspaceDbId: wsId901,
                    runId: run901,
                    nodeId: 'n_901_new',
                    attemptGeneration: 1,
                    expectedRunExecutionEpoch: 1,
                    driver: 'mock',
                    placement: { mode: 'prefer', queueTtlMs: 60_000 },
                    requiresWrite: false,
                    payload: { prompt: 'new after resume', driver: 'mock', model: 'mock-default' },
                    actor: OWNER_ACTOR,
                  });
                  newJobId901 = nj.id;
                  return { provider: 'mock', exitCode: 1, durationMs: 5, outputFiles: [], cancelled: true };
                },
              },
            };
          },
        },
      });
      try {
        await rt901.resumeTask(run901, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await n901EnteredP;
        const p901 = rt901.pauseTask(run901);
        await new Promise((r) => setTimeout(r, 20));
        n901Rel();
        await p901;
        // deliverLockedFreezeForRun re-checked live queue_freeze_since_at inside lock -> SKIPPED stale freeze!
        expect(freezeBridgeCalls901).toBe(0);
        expect(newJobId901).not.toBe('');
        expect(
          (env.hubDb.prepare('select queue_ttl_remaining_ms from hub_worker_jobs where id = ?').get(newJobId901) as { queue_ttl_remaining_ms: number | null }).queue_ttl_remaining_ms,
        ).toBeNull();
      } finally {
        await rt901.shutdown();
      }
    } finally {
      await env.cleanup();
    }
  }, 40_000);

  it('closes R18-04, R18-06, R18-07 & R18-08: reverse fail->checkpoint atomic convergence & unexpected-throw preservation, DSH async-preflight launch barrier, cancelled worktree no-branch guard, and Hub anchor reject rollback', async () => {
    const env = setupTestWorkspace();
    try {
      const now = new Date().toISOString();

      // -----------------------------------------------------------------------
      // 1. R18-04A: Reverse completion order (B normal fail FIRST -> A confirm_checkpoint SECOND)
      //    MUST converge Run atomically to `paused / confirm_checkpoint` with bumped `decision_version`
      //    & `queue_freeze_since_at`, and approving A MUST converge Run cleanly to `failed` (focus B)!
      // -----------------------------------------------------------------------
      const run1804a = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r18_04a',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1, decision_version = 5 where id = ?`).run(run1804a);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, confirm_after, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values
             ('n_1804a_cp', ?, ?, 'CpA', 'coder', 'pending', 'none', 1, '[]', '[]', 1, 'mock', 'mock-default', 'local', '[]', ?, ?),
             ('n_1804a_fail', ?, ?, 'FailB', 'coder', 'pending', 'none', 0, '[]', '[]', 2, 'mock', 'mock-default', 'local', '[]', ?, ?)`,
        )
        .run(run1804a, `phase_${run1804a}_main`, now, now, run1804a, `phase_${run1804a}_main`, now, now);
      let aEnteredFirst!: () => void;
      const aEnteredFirstP = new Promise<void>((r) => { aEnteredFirst = r; });
      let bFailedFirst!: () => void;
      const bFailedFirstP = new Promise<void>((r) => { bFailedFirst = r; });
      const rt1804a = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent(inp: { worktreeLease: { nodeId: string } }) {
                  if (inp.worktreeLease.nodeId === 'n_1804a_fail') {
                    // Wait until A is genuinely in-flight holding local ownership, then fail B FIRST!
                    await aEnteredFirstP;
                    return {
                      provider: 'mock',
                      exitCode: 1,
                      durationMs: 5,
                      outputFiles: [],
                      diagnostic: { code: 'exit-nonzero', message: 'B failed before A checkpoint' },
                    };
                  }
                  aEnteredFirst();
                  // Wait until B has actually transitioned Run to `failed`, then A commits `confirm_checkpoint` SECOND!
                  const dl = Date.now() + 5_000;
                  while (Date.now() < dl) {
                    const wf = env.db.prepare('select status from workflow_instances where id = ?').get(run1804a) as { status: string };
                    if (wf.status === 'failed') {
                      bFailedFirst();
                      break;
                    }
                    await new Promise((r) => setTimeout(r, 10));
                  }
                  await bFailedFirstP;
                  return { provider: 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'A done' };
                },
              },
            };
          },
        },
      });
      try {
        await rt1804a.resumeTask(run1804a, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 5 });
        await rt1804a.waitForIdle(run1804a);
        const wfAfterRev = env.db
          .prepare('select status, pause_reason, current_node_id, decision_version, queue_freeze_since_at from workflow_instances where id = ?')
          .get(run1804a) as { status: string; pause_reason: string | null; current_node_id: string | null; decision_version: number; queue_freeze_since_at: string | null };
        expect(wfAfterRev.status).toBe('paused');
        expect(wfAfterRev.pause_reason).toBe('confirm_checkpoint');
        expect(wfAfterRev.current_node_id).toBe('n_1804a_cp');
        expect(wfAfterRev.decision_version).toBeGreaterThan(6);
        expect(wfAfterRev.queue_freeze_since_at).toBeTruthy();
        // Approving A MUST succeed and converge Run to `failed` focused on B!
        await rt1804a.approveCheckpoint(run1804a, {
          expectedDecisionVersion: wfAfterRev.decision_version,
          expectedNodeId: 'n_1804a_cp',
        });
        await rt1804a.waitForIdle(run1804a);
        const wfAfterApprove = env.db
          .prepare('select status, pause_reason, current_node_id from workflow_instances where id = ?')
          .get(run1804a) as { status: string; pause_reason: string | null; current_node_id: string | null };
        expect(wfAfterApprove).toEqual({ status: 'failed', pause_reason: null, current_node_id: 'n_1804a_fail' });
      } finally {
        await rt1804a.shutdown();
      }

      // -----------------------------------------------------------------------
      // 2. R18-04B: A confirm_checkpoint FIRST -> B unexpected throw SECOND MUST preserve `paused / confirm_checkpoint`!
      // -----------------------------------------------------------------------
      const run1804b = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r18_04b',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1, decision_version = 5 where id = ?`).run(run1804b);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, confirm_after, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values
             ('n_1804b_cp', ?, ?, 'CpA', 'coder', 'pending', 'none', 1, '[]', '[]', 1, 'mock', 'mock-default', 'local', '[]', ?, ?),
             ('n_1804b_err', ?, ?, 'ErrB', 'coder', 'pending', 'none', 0, '[]', '[]', 2, 'mock', 'mock-default', 'local', '[]', ?, ?)`,
        )
        .run(run1804b, `phase_${run1804b}_main`, now, now, run1804b, `phase_${run1804b}_main`, now, now);
      const rt1804b = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent(inp: { worktreeLease: { nodeId: string } }) {
                  if (inp.worktreeLease.nodeId === 'n_1804b_cp') {
                    return { provider: 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'A done' };
                  }
                  const dl = Date.now() + 5_000;
                  while (Date.now() < dl) {
                    const nA = env.db.prepare('select status, pause_reason from nodes where id = ?').get('n_1804b_cp') as { status: string; pause_reason: string | null };
                    if (nA.status === 'paused' && nA.pause_reason === 'confirm_checkpoint') break;
                    await new Promise((r) => setTimeout(r, 10));
                  }
                  throw new Error('Unexpected crash after sibling checkpoint');
                },
              },
            };
          },
        },
      });
      try {
        await rt1804b.resumeTask(run1804b, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 5 });
        await rt1804b.waitForIdle(run1804b);
        const wfErrPreserved = env.db
          .prepare('select status, pause_reason, current_node_id, queue_freeze_since_at from workflow_instances where id = ?')
          .get(run1804b) as { status: string; pause_reason: string | null; current_node_id: string | null; queue_freeze_since_at: string | null };
        expect(wfErrPreserved.status).toBe('paused');
        expect(wfErrPreserved.pause_reason).toBe('confirm_checkpoint');
        expect(wfErrPreserved.current_node_id).toBe('n_1804b_cp');
        expect(wfErrPreserved.queue_freeze_since_at).toBeTruthy();
      } finally {
        await rt1804b.shutdown();
      }

      // -----------------------------------------------------------------------
      // 3. R18-06: Real `createDshHeadlessAdapter` async preflight paused cross-process ->
      //    post-preflight `runWithLaunchBarrier` blocks `gateway.run` (0 calls, 0 settled attempts)!
      // -----------------------------------------------------------------------
      const run1806 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r18_06_dsh',
        status: 'running',
        blueprintStatus: 'planning',
      });
      env.db
        .prepare(`update workflow_instances set planning_generation = 1, budget_json = ? where id = ?`)
        .run(
          JSON.stringify({ maxAttempts: 5 }),
          run1806,
        );
      let preflightStarted!: () => void;
      const preflightStartedP = new Promise<void>((r) => { preflightStarted = r; });
      let releasePreflight!: () => void;
      const releasePreflightP = new Promise<void>((r) => { releasePreflight = r; });
      let dshGatewayCalls = 0;
      const dshAdapter = createDshHeadlessAdapter(
        {
          provider: 'dsh-headless',
          command: 'dsh',
          acknowledgeUnrestrictedNetwork: true,
          permissionProfile: {
            sandbox: 'workspace-write',
            approval: 'on-request',
            network: 'enabled',
            filesystemScope: [env.repoPath],
          },
        },
        {
          async run() {
            dshGatewayCalls += 1;
            return { status: 'rejected', reason: 'should never be called', cancelled: true };
          },
        },
        {
          async probeVersion() {
            preflightStarted();
            await releasePreflightP;
            return '0.1.0\n';
          },
          async probeHelp() {
            return 'usage: print the final assistant message\n';
          },
          async probeConfig() {
            return '- id: headless-runner\n- id: sandbox-policy\n- id: approval\n- id: session-persistence-jsonl\n- id: agent-default-model\n';
          },
          allowVersion: '0.1.0',
          hostNodeVersion: '22.20.0',
        },
      );
      const dshDiscovery = {
        async getSnapshot(): Promise<AgentDiscoverySnapshot> {
          return {
            probedAt: new Date().toISOString(),
            agents: [
              {
                id: 'dsh-headless',
                name: 'DSH',
                iconKey: 'dsh-headless',
                status: 'ready',
                models: ['default'],
                efforts: ['default'],
                capabilities: ['code_edit', 'shell'],
                source: 'built-in',
              },
            ],
          };
        },
        async refresh(): Promise<AgentDiscoverySnapshot> {
          return this.getSnapshot();
        },
      };
      saveRoleConfig(
        {
          repoPath: env.repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome: env.userHome,
        },
        {
          id: 'orchestrator',
          name: 'Orchestrator DSH',
          description: 'DSH planning role',
          category: 'general',
          driver: 'dsh-headless',
          model: 'default',
          effort: 'default',
          isolated: false,
          systemPrompt: 'Plan with dsh',
        },
      );
      const rt1806 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: dshDiscovery,
        resolver: {
          has: () => true,
          listDrivers: () => ['dsh-headless'],
          resolve: () => ({ driver: 'dsh-headless', adapter: dshAdapter }),
        },
      });
      try {
        // Trigger planning via replanBlueprint (uses our resolver's DSH adapter!)
        env.db.prepare(`update workflow_instances set status = 'paused', pause_reason = 'blueprint_review', blueprint_status = 'review' where id = ?`).run(run1806);
        await rt1806.replanBlueprint(run1806, 'plan with dsh preflight barrier');
        await preflightStartedP;
        // Simulate another process committing `paused / user_pause` while DSH async preflight is awaiting!
        env.db
          .prepare(`update workflow_instances set status = 'paused', pause_reason = 'user_pause', user_pause_active = 1 where id = ?`)
          .run(run1806);
        releasePreflight();
        await rt1806.waitForIdle(run1806);
        const att1806 = env.db.prepare(`select status, error_message from execution_attempts where run_id = ? order by started_at desc limit 1`).get(run1806);
        expect(dshGatewayCalls).toBe(0);
        expect(att1806).toEqual({ status: 'cancelled', error_message: null });
        expect(
          (env.db.prepare(`select count(*) as c from run_budget_events where run_id = ?`).get(run1806) as { c: number }).c,
        ).toBe(0);
      } finally {
        await rt1806.shutdown();
      }

      // -----------------------------------------------------------------------
      // 4. R18-07: Local `worktree` node cancelled during Git probe MUST NOT invoke `ensureRunBranch` or `createLease`!
      // -----------------------------------------------------------------------
      const run1807 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r18_07_wt_cancel',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      const headSha1807 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: env.repoPath, encoding: 'utf8' }).trim();
      env.db.prepare(`update workflow_instances set user_pause_active = 1, decision_version = 1, initial_base_commit = ?, source_commit = ? where id = ?`).run(headSha1807, headSha1807, run1807);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values ('n_1807_wt', ?, ?, 'WtNode', 'coder', 'pending', 'worktree', '[]', '[]', 1, 'mock', 'mock-default', 'local', '[]', ?, ?)`,
        )
        .run(run1807, `phase_${run1807}_main`, now, now);
      let gitProbeHit!: () => void;
      const gitProbeHitP = new Promise<void>((r) => { gitProbeHit = r; });
      let releaseGitProbe!: () => void;
      const releaseGitProbeP = new Promise<void>((r) => { releaseGitProbe = r; });
      let ensureBranchCalls1807 = 0;
      let createLeaseCalls1807 = 0;
      let gitProbeCount1807 = 0;
      const seenCmds1807: string[] = [];
      const rt1807 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock'],
          resolve(d) {
            return {
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  return { provider: 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'done' };
                },
              },
            };
          },
        },
        commandGateway: {
          async run(req) {
            seenCmds1807.push(`${req.command.tool} ${req.command.args.join(' ')}`);
            if (req.command.tool === 'git' && req.command.args.includes('--show-toplevel')) {
              gitProbeCount1807 += 1;
              if (gitProbeCount1807 === 2) {
                // Pause specifically on the worktree-prep Git probe (after baseline already passed)!
                gitProbeHit();
                await releaseGitProbeP;
              }
              const outFile = join(env.repoPath, '.tekon', `git_probe_1807_${gitProbeCount1807}.out`);
              mkdirSync(dirname(outFile), { recursive: true });
              writeFileSync(outFile, `${env.repoPath}\n`);
              return { status: 'executed', exitCode: 0, signal: null, timedOut: false, durationMs: 1, stdoutPath: outFile, stderrPath: outFile };
            }
            return { status: 'rejected', reason: 'unexpected cmd' };
          },
        },
        worktreeManager: {
          async ensureRunBranch() {
            ensureBranchCalls1807 += 1;
            return 'tekon/run/never';
          },
          async createLease() {
            createLeaseCalls1807 += 1;
            throw new Error('createLease must not be called after cancel');
          },
          async getLeaseHead() { return 'deadbeef'; },
          async commitAllChanges() { return false; },
          async promoteLeaseToRunBranch() {},
          async releaseLease() {},
          async cleanupRun() {},
        },
      });
      try {
        await rt1807.resumeTask(run1807, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await gitProbeHitP;
        // Cancel run while Git probe is in-flight!
        const cancelP = rt1807.cancelTask(run1807);
        await new Promise((r) => setTimeout(r, 20));
        releaseGitProbe();
        await cancelP;
        await rt1807.waitForIdle(run1807);
        expect(ensureBranchCalls1807).toBe(0);
        expect(createLeaseCalls1807).toBe(0);
        // R19-S1: Worktree prep cancel MUST also close `execution_attempts` (never leave `running`!)
        expect(
          (env.db.prepare(`select status from execution_attempts where run_id = ? order by started_at desc limit 1`).get(run1807) as { status: string }).status,
        ).toBe('cancelled');
      } finally {
        await rt1807.shutdown();
      }

      // -----------------------------------------------------------------------
      // 5. R18-08: Fast-attach when Hub `commitEngineJobAnchor` rejects (concurrently cancelled job)
      //    MUST rollback Project ownership cleanly instead of leaving dangling `active_worker_job_id`!
      // -----------------------------------------------------------------------
      const run1808 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r18_08_fast_rb',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1, decision_version = 1 where id = ?`).run(run1808);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, placement_json, requires_capabilities, created_at, updated_at)
           values ('n_1808_rb', ?, ?, 'RemoteRb', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', 'remote', ?, '[]', ?, ?)`,
        )
        .run(run1808, `phase_${run1808}_main`, JSON.stringify({ mode: 'pin', workerId: 'w_r18_08' }), now, now);
      const wsId1808 = getProjectWorkspaceDbId(env.db);
      const { job: deadJob1808 } = enqueueEngineWorkerJob(env.hubDb, {
        projectId: env.project.id,
        workspaceDbId: wsId1808,
        runId: run1808,
        nodeId: 'n_1808_rb',
        attemptGeneration: 1,
        expectedRunExecutionEpoch: 1,
        driver: 'mock',
        targetWorkerId: 'w_r18_08',
        placement: { mode: 'pin', workerId: 'w_r18_08' },
        requiresWrite: false,
        crossBoundaryApproved: true,
        approvedWorkerId: 'w_r18_08',
        payload: { prompt: 'r18-08', driver: 'mock', model: 'mock-default' },
        actor: OWNER_ACTOR,
      });
      let commitCalls1808 = 0;
      const rt1808 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        placementHubBridge: {
          projectId: env.project.id,
          workspaceDbId: wsId1808,
          routeWorker: async () => ({ ok: false, reasonCode: 'WORKER_OFFLINE', reason: 'stop after fast-attach rollback' }),
          enqueueEngineJob: async () => { throw new Error('should not enqueue'); },
          findEngineJobByDispatchKey: async (dk) => findEngineWorkerJobByDispatchKey(env.hubDb, dk),
          commitEngineJobAnchor: async ({ jobId }) => {
            commitCalls1808 += 1;
            // Simulate concurrent cancel right before Hub anchor commit -> Hub rejects with false!
            env.hubDb.prepare(`update hub_worker_jobs set status = 'cancelled', dispatch_key = null where id = ?`).run(jobId);
            return false;
          },
          getWorkerJob: async (id) => getWorkerJob(env.hubDb, id),
          listWorkerJobsForRun: async () => [],
          cancelJobsForRun: async () => ({ cancelledJobIds: [], skippedPendingJobIds: [] }),
          freezeQueuedJobsForRun: async () => [],
          unfreezeQueuedJobsForRun: async () => [],
        },
      });
      try {
        await rt1808.resumeTask(run1808, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt1808.waitForIdle(run1808);
        expect(commitCalls1808).toBe(1);
        const node1808 = env.db
          .prepare('select active_owner_kind, active_worker_job_id from nodes where id = ?')
          .get('n_1808_rb') as { active_owner_kind: string | null; active_worker_job_id: string | null };
        expect(node1808).toEqual({ active_owner_kind: null, active_worker_job_id: null });
        expect(
          (env.hubDb.prepare('select status, anchor_committed from hub_worker_jobs where id = ?').get(deadJob1808.id)),
        ).toEqual({ status: 'cancelled', anchor_committed: 0 });
      } finally {
        await rt1808.shutdown();
      }
    } finally {
      await env.cleanup();
    }
  }, 40_000);

  it('closes R19-01, R19-04, R19-05, R19-06 & R19-07: end-to-end >16KB quota persistence & orchestrator rejection, stale wave non-re-pause after concurrent approve, ordinary node DSH launch barrier, cancelled/paused no-commit Git guard, and cross-boundary anchor reject freeze/recompute recovery', async () => {
    const env = setupTestWorkspace();
    try {
      const now = new Date().toISOString();

      // -----------------------------------------------------------------------
      // 1. R19-01: End-to-end >16KB `HTTP 429 ... quota exhausted` failure MUST persist
      //    `quota-exhausted` on BOTH `nodes` and `execution_attempts` AND reject `orchestratorRetryNode`!
      // -----------------------------------------------------------------------
      const run1901 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r19_01_quota_e2e',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1, decision_version = 1 where id = ?`).run(run1901);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values ('n_1901', ?, ?, 'QuotaNode', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', 'local', '[]', ?, ?)`,
        )
        .run(run1901, `phase_${run1901}_main`, now, now);
      const outPath1901 = join(env.repoPath, '.tekon', 'out_1901.log');
      const errPath1901 = join(env.repoPath, '.tekon', 'err_1901.log');
      mkdirSync(dirname(outPath1901), { recursive: true });
      writeFileSync(outPath1901, '');
      writeFileSync(errPath1901, '');
      const diag1901 = classifyProviderFailure({
        provider: 'codex',
        command: 'codex',
        protocolError: `HTTP 429: ${'x'.repeat(16_450)} quota exhausted for billing account`,
        result: {
          status: 'executed',
          exitCode: 1,
          signal: null,
          timedOut: false,
          durationMs: 12,
          stdoutPath: outPath1901,
          stderrPath: errPath1901,
        },
      });
      const rt1901 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock'],
          resolve: (d) => ({
            driver: d,
            adapter: {
              name: d,
              async runAgent() {
                return {
                  provider: 'codex',
                  exitCode: 1,
                  durationMs: 12,
                  outputFiles: [outPath1901, errPath1901],
                  diagnostic: diag1901,
                };
              },
            },
          }),
        },
      });
      try {
        await rt1901.resumeTask(run1901, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt1901.waitForIdle(run1901);
        expect(
          env.db.prepare('select status, last_diagnostic_code from nodes where id = ?').get('n_1901'),
        ).toEqual({ status: 'failed', last_diagnostic_code: 'quota-exhausted' });
        expect(
          env.db.prepare('select status, diagnostic_code from execution_attempts where run_id = ? order by started_at desc limit 1').get(run1901),
        ).toEqual({ status: 'failed', diagnostic_code: 'quota-exhausted' });
        const dv1901 = rt1901.getTaskDetail(run1901).decisionVersion;
        await expect(
          rt1901.orchestratorRetryNode(env.orchCtx, {
            runId: run1901,
            nodeId: 'n_1901',
            idempotencyKey: `idem_r1901_${Date.now()}`,
            expectedDecisionVersion: dv1901,
            expectedAttemptGeneration: 1,
            reason: 'must reject quota-exhausted',
          }),
        ).rejects.toThrow(/DIAGNOSTIC_NOT_RETRYABLE/u);
      } finally {
        await rt1901.shutdown();
      }

      // -----------------------------------------------------------------------
      // 2. R19-04: Parallel wave where A commits confirm_checkpoint, another runtime approves A
      //    BEFORE sibling B finishes -> old wave reconciliation MUST NOT re-pause Run into confirm_checkpoint!
      // -----------------------------------------------------------------------
      const run1904 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r19_04_stale_wave',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1, decision_version = 1 where id = ?`).run(run1904);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, confirm_after, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values
             ('n_1904_a', ?, ?, 'CpA', 'coder', 'pending', 'none', 1, '[]', '[]', 1, 'mock', 'mock-default', 'local', '[]', ?, ?),
             ('n_1904_b', ?, ?, 'SibB', 'coder', 'pending', 'none', 0, '[]', '[]', 2, 'mock', 'mock-default', 'local', '[]', ?, ?)`,
        )
        .run(run1904, `phase_${run1904}_main`, now, now, run1904, `phase_${run1904}_main`, now, now);
      let bInFlight!: () => void;
      const bInFlightP = new Promise<void>((r) => { bInFlight = r; });
      let releaseB!: () => void;
      const releaseBP = new Promise<void>((r) => { releaseB = r; });
      const rt1904 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock'],
          resolve: (d) => ({
            driver: d,
            adapter: {
              name: d,
              async runAgent(inp: { worktreeLease: { nodeId: string } }) {
                if (inp.worktreeLease.nodeId === 'n_1904_b') {
                  bInFlight();
                  await releaseBP;
                  return { provider: 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'B done' };
                }
                await bInFlightP;
                return { provider: 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'A done' };
              },
            },
          }),
        },
      });
      try {
        await rt1904.resumeTask(run1904, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        // Wait for A to commit `paused / confirm_checkpoint` while B is still in-flight!
        const dl1904 = Date.now() + 5_000;
        while (Date.now() < dl1904) {
          const wf = env.db.prepare('select status, pause_reason from workflow_instances where id = ?').get(run1904) as { status: string; pause_reason: string | null };
          if (wf.status === 'paused' && wf.pause_reason === 'confirm_checkpoint') break;
          await new Promise((r) => setTimeout(r, 10));
        }
        // Simulate another runtime approving A's checkpoint BEFORE B finishes!
        env.db
          .prepare(`update nodes set status = 'passed', pause_reason = null where id = 'n_1904_a' and run_id = ?`)
          .run(run1904);
        env.db
          .prepare(`update workflow_instances set status = 'running', pause_reason = null, decision_version = decision_version + 1, queue_freeze_since_at = null where id = ?`)
          .run(run1904);
        releaseB();
        await rt1904.waitForIdle(run1904);
        const wf1904Final = env.db
          .prepare('select status, pause_reason from workflow_instances where id = ?')
          .get(run1904) as { status: string; pause_reason: string | null };
        expect(wf1904Final.status).not.toBe('paused');
        expect(wf1904Final.pause_reason).toBeNull();
      } finally {
        await rt1904.shutdown();
      }

      // -----------------------------------------------------------------------
      // 3. R19-05: Ordinary local node using real `createDshHeadlessAdapter` paused cross-process
      //    mid-preflight -> `runWithLaunchBarrier` blocks `gateway.run` (0 calls, 0 billed attempts)!
      // -----------------------------------------------------------------------
      const run1905 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r19_05_node_dsh_barrier',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db
        .prepare(`update workflow_instances set user_pause_active = 1, decision_version = 1, budget_json = ? where id = ?`)
        .run(JSON.stringify({ maxAttempts: 5 }), run1905);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values ('n_1905_dsh', ?, ?, 'DshNode', 'dsh-coder', 'pending', 'in-place', '[]', '[]', 1, 'dsh-headless', 'default', 'local', '[]', ?, ?)`,
        )
        .run(run1905, `phase_${run1905}_main`, now, now);
      let dshNodePreflightHit!: () => void;
      const dshNodePreflightHitP = new Promise<void>((r) => { dshNodePreflightHit = r; });
      let releaseDshNodePreflight!: () => void;
      const releaseDshNodePreflightP = new Promise<void>((r) => { releaseDshNodePreflight = r; });
      let dshNodeGatewayCalls = 0;
      const dshNodeAdapter = createDshHeadlessAdapter(
        {
          provider: 'dsh-headless',
          command: 'dsh',
          acknowledgeUnrestrictedNetwork: true,
          permissionProfile: {
            sandbox: 'workspace-write',
            approval: 'on-request',
            network: 'enabled',
            filesystemScope: [env.repoPath],
          },
        },
        {
          async run() {
            dshNodeGatewayCalls += 1;
            return { status: 'rejected', reason: 'should never reach gateway', cancelled: true };
          },
        },
        {
          async probeVersion() {
            dshNodePreflightHit();
            await releaseDshNodePreflightP;
            return '0.1.0\n';
          },
          async probeHelp() {
            return 'usage: print the final assistant message\n';
          },
          async probeConfig() {
            return '- id: headless-runner\n- id: sandbox-policy\n- id: approval\n- id: session-persistence-jsonl\n- id: agent-default-model\n';
          },
          allowVersion: '0.1.0',
          hostNodeVersion: '22.20.0',
        },
      );
      saveRoleConfig(
        {
          repoPath: env.repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome: env.userHome,
        },
        {
          id: 'dsh-coder',
          name: 'Coder DSH',
          description: 'DSH coder role',
          category: 'general',
          driver: 'dsh-headless',
          model: 'default',
          effort: 'default',
          isolated: false,
          systemPrompt: 'Code with dsh',
        },
      );
      const rt1905 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot(): Promise<AgentDiscoverySnapshot> {
            return {
              probedAt: new Date().toISOString(),
              agents: [{ id: 'dsh-headless', name: 'DSH', iconKey: 'dsh', status: 'ready', models: ['default'], efforts: ['default'], capabilities: ['code_edit', 'shell'], source: 'built-in' }],
            };
          },
          async refresh() { return this.getSnapshot(); },
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['dsh-headless'],
          resolve: () => ({ driver: 'dsh-headless', adapter: dshNodeAdapter }),
        },
      });
      try {
        await rt1905.resumeTask(run1905, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        let dshTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          dshNodePreflightHitP,
          new Promise((_, rej) => {
            dshTimer = setTimeout(() => {
              const nd = env.db.prepare('select status, pause_reason, attention_message from nodes where id = ?').get('n_1905_dsh');
              const att = env.db.prepare('select status, error_message from execution_attempts where run_id = ?').all(run1905);
              rej(new Error(`TIMEOUT dshNodePreflightHitP nd=${JSON.stringify(nd)} att=${JSON.stringify(att)}`));
            }, 1000);
          }),
        ]).finally(() => { if (dshTimer) clearTimeout(dshTimer); });
        // Simulate cross-process pause while DSH preflight is awaiting!
        env.db
          .prepare(`update workflow_instances set status = 'paused', pause_reason = 'user_pause', user_pause_active = 1 where id = ?`)
          .run(run1905);
        releaseDshNodePreflight();
        await rt1905.waitForIdle(run1905);
        expect(dshNodeGatewayCalls).toBe(0);
        expect(
          (env.db.prepare(`select count(*) as c from run_budget_events where run_id = ?`).get(run1905) as { c: number }).c,
        ).toBe(0);
        expect(
          (env.db.prepare(`select status from execution_attempts where run_id = ? order by started_at desc limit 1`).get(run1905) as { status: string }).status,
        ).toBe('paused');
      } finally {
        await rt1905.shutdown();
      }

      // -----------------------------------------------------------------------
      // 4. R19-06 + R19-S1: Local worktree node cancelled OR user-paused before Git commit ->
      //    ZERO `commitLeaseChanges`, ZERO `ensureRunBranch`, ZERO `promoteLeaseToRunBranch`, `source_commit` unchanged, lease released!
      // -----------------------------------------------------------------------
      const headSha1906 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: env.repoPath, encoding: 'utf8' }).trim();
      for (const mode of ['cancelled', 'user_pause'] as const) {
        const run1906 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: `run_r19_06_${mode}`,
          status: 'paused',
          pauseReason: 'user_pause',
          blueprintStatus: 'locked',
        });
        env.db
          .prepare(`update workflow_instances set user_pause_active = 1, decision_version = 1, initial_base_commit = ?, source_commit = ? where id = ?`)
          .run(headSha1906, headSha1906, run1906);
        env.db
          .prepare(
            `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
             values (?, ?, ?, 'GitNode', 'coder', 'pending', 'worktree', '[]', '[]', 1, 'mock', 'mock-default', 'local', '[]', ?, ?)`,
          )
          .run(`n_1906_${mode}`, run1906, `phase_${run1906}_main`, now, now);
        let commitCalls = 0;
        let promoteCalls = 0;
        let releaseCalls = 0;
        const rt1906 = createWorkbenchRuntime({
          db: env.db,
          writeQueue: createWriteQueue(),
          repoPath: env.repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome: env.userHome,
          discovery: makeDiscovery(),
          resolver: {
            has: () => true,
            listDrivers: () => ['mock'],
            resolve: (d) => ({
              driver: d,
              adapter: {
                name: d,
                async runAgent() {
                  // Cross-process cancel or user_pause committed right as provider finishes, BEFORE Git commit!
                  if (mode === 'cancelled') {
                    env.db.prepare(`update workflow_instances set status = 'cancelled', pause_reason = null where id = ?`).run(run1906);
                  } else {
                    env.db.prepare(`update workflow_instances set status = 'paused', pause_reason = 'user_pause', user_pause_active = 1 where id = ?`).run(run1906);
                  }
                  return { provider: 'mock', exitCode: 0, durationMs: 5, outputFiles: [], assistantText: 'done' };
                },
              },
            }),
          },
          worktreeManager: {
            async ensureRunBranch() { return 'main'; },
            async createLease(inp) {
              return { id: `lease_${mode}`, runId: inp.runId, nodeId: inp.nodeId, role: inp.role, repoPath: inp.repoPath, worktreePath: env.repoPath, branchName: `tekon/node/${mode}`, baseHead: headSha1906, createdAt: now };
            },
            async commitLeaseChanges() { commitCalls += 1; return true; },
            async getLeaseHead() { return 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; },
            async promoteLeaseToRunBranch() { promoteCalls += 1; },
            async releaseLease() { releaseCalls += 1; },
            async cleanupRun() {},
          },
        });
        try {
          await rt1906.resumeTask(run1906, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
          await rt1906.waitForIdle(run1906);
          expect(commitCalls).toBe(0);
          expect(promoteCalls).toBe(0);
          expect(releaseCalls).toBeGreaterThanOrEqual(1);
          expect(
            (env.db.prepare('select source_commit from workflow_instances where id = ?').get(run1906) as { source_commit: string }).source_commit,
          ).toBe(headSha1906);
        } finally {
          await rt1906.shutdown();
        }
      }

      // -----------------------------------------------------------------------
      // 5. R19-07: Cross-boundary main dispatch whose Hub `commitEngineJobAnchor` rejects ->
      //    MUST rollback Project ownership, clear `queue_freeze_since_at` (unfreeze), AND bump `recompute_requested_seq`!
      // -----------------------------------------------------------------------
      const run1907 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r19_07_anchor_rb',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare(`update workflow_instances set user_pause_active = 1, decision_version = 1 where id = ?`).run(run1907);
      const wsId1907 = getProjectWorkspaceDbId(env.db);
      const enr1907 = createWorkerEnrollment(env.hubDb, {
        label: 'xzone-w',
        projectIds: [env.project.id],
        trustZone: 'external-cloud',
        issuer: OWNER_ACTOR,
      });
      const red1907 = redeemWorkerEnrollment(env.hubDb, {
        code: enr1907.enrollmentCode,
        name: 'xzone-w',
        os: 'linux',
        arch: 'arm64',
        hostname: 'xzone-host',
        userHome: env.userHome,
        capabilities: {
          executors: ['mock'],
          models: {},
          tools: [],
          capabilities: [],
          hasGui: false,
          computerUse: false,
          labels: [],
          executorAuth: { mock: 'authenticated' },
          protocolFeatures: ['writeback_v1', 'progress_v1', 'wip_v1', 'execution_token_v1'],
        },
        policySummary: {
          allowedExecutors: ['mock'],
          maxConcurrency: 2,
          readOnly: false,
          sandboxMode: 'host-process',
          allowedProjectCount: 1,
          allowsAllProjects: false,
        },
      });
      env.hubDb
        .prepare('update hub_workers set lease_expires_at = ? where id = ?')
        .run(new Date(Date.now() + 300_000).toISOString(), red1907.worker.id);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, placement_json, requires_capabilities, created_at, updated_at)
           values ('n_1907_xzone', ?, ?, 'XZoneNode', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', 'remote', ?, '[]', ?, ?)`,
        )
        .run(run1907, `phase_${run1907}_main`, JSON.stringify({ mode: 'pin', workerId: red1907.worker.id }), now, now);
      let unfreezeCalled1907 = 0;
      const rt1907 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        placementHubBridge: {
          projectId: env.project.id,
          workspaceDbId: wsId1907,
          hubTrustZone: 'local-lan',
          routeWorker: (req) => routeToWorker(env.hubDb, req),
          enqueueEngineJob: async (inp) => enqueueEngineWorkerJob(env.hubDb, { ...inp, actor: OWNER_ACTOR }),
          findEngineJobByDispatchKey: async () => null,
          commitEngineJobAnchor: async ({ jobId }) => {
            env.hubDb.prepare(`update hub_worker_jobs set status = 'cancelled', dispatch_key = null where id = ?`).run(jobId);
            return false;
          },
          getWorkerJob: async (id) => getWorkerJob(env.hubDb, id),
          listWorkerJobsForRun: async () => [],
          cancelJobsForRun: async () => ({ cancelledJobIds: [], skippedPendingJobIds: [] }),
          freezeQueuedJobsForRun: async () => [],
          unfreezeQueuedJobsForRun: async () => { unfreezeCalled1907 += 1; return []; },
        },
      });
      try {
        await rt1907.resumeTask(run1907, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt1907.waitForIdle(run1907);
        const wf1907 = env.db
          .prepare('select status, pause_reason, queue_freeze_since_at, recompute_requested_seq, recompute_handled_seq from workflow_instances where id = ?')
          .get(run1907) as {
            status: string;
            pause_reason: string | null;
            queue_freeze_since_at: string | null;
            recompute_requested_seq: number;
            recompute_handled_seq: number;
          };
        expect(wf1907.status).toBe('running');
        expect(wf1907.pause_reason).toBeNull();
        expect(wf1907.queue_freeze_since_at).toBeNull();
        expect(wf1907.recompute_requested_seq).toBeGreaterThan(wf1907.recompute_handled_seq);
        expect(unfreezeCalled1907).toBeGreaterThanOrEqual(1);
        expect(
          env.db.prepare('select active_owner_kind, active_worker_job_id, status from nodes where id = ?').get('n_1907_xzone'),
        ).toEqual({ active_owner_kind: null, active_worker_job_id: null, status: 'pending' });
      } finally {
        await rt1907.shutdown();
      }
    } finally {
      await env.cleanup();
    }
  }, 40_000);

  it('closes R20-01/02/04/05/06/S1: DSH & >512KB stderr authoritative diagnostics, stdout/not-installed isolation, ACP launch barrier, awaiting_worker_approval/awaiting_external/awaiting_serial_promotion local blocks, locked safeResetDirtyBeforeReplay Git guard, and MCP prep lease cleanup', async () => {
    const env = setupTestWorkspace();
    try {
      const now = new Date().toISOString();

      // -----------------------------------------------------------------------
      // 1. R20-01 & R20-02: Real `createDshHeadlessAdapter` (>16KB stderr), Codex (>525KB stderr),
      //    mixed 17KB stderr + stdout `"429 tests passed"`, and `"command not found\nHTTP 429"`
      //    ALL persist authoritative deterministic codes and reject BOTH `retryNode` AND `reassignNode`!
      // -----------------------------------------------------------------------
      saveRoleConfig(
        {
          repoPath: env.repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome: env.userHome,
        },
        {
          id: 'r20-dsh-coder',
          name: 'R20 DSH Coder',
          description: 'DSH coder for R20-01',
          category: 'general',
          driver: 'dsh-headless',
          model: 'default',
          effort: 'default',
          isolated: false,
          systemPrompt: 'Execute via dsh',
        },
      );
      const dshStderrFile = join(env.root, 'r20-dsh-17k.stderr');
      const dshStdoutFile = join(env.root, 'r20-dsh.stdout');
      writeFileSync(dshStdoutFile, '', 'utf8');
      writeFileSync(
        dshStderrFile,
        `quota exhausted on workspace\n${'x'.repeat(17_000)}\nHTTP 429 Too Many Requests\n`,
        'utf8',
      );
      const dshAdapter2001 = createDshHeadlessAdapter(
        {
          provider: 'dsh-headless',
          command: 'dsh',
          args: [],
          promptMode: 'arg-append',
          outputFormat: 'text',
          acknowledgeUnrestrictedNetwork: true,
          permissionProfile: {
            sandbox: 'workspace-write',
            approval: 'on-request',
            filesystemScope: [env.repoPath],
            network: 'enabled',
            tools: { allow: [], deny: [] },
          },
        },
        {
          run: async () => ({
            status: 'executed' as const,
            exitCode: 1,
            signal: null,
            durationMs: 12,
            timedOut: false,
            stdoutPath: dshStdoutFile,
            stderrPath: dshStderrFile,
          }),
        } as never,
        {
          probeVersion: async () => '0.1.0\n',
          probeHelp: async () => 'usage: print the final assistant message\n',
          probeConfig: async () =>
            '- id: headless-runner\n- id: sandbox-policy\n- id: approval\n- id: session-persistence-jsonl\n- id: agent-default-model\n',
          allowVersion: '0.1.0',
          hostNodeVersion: '22.20.0',
        },
      );
      const run2001Dsh = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r20_01_dsh',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare('update workflow_instances set user_pause_active = 1, decision_version = 1 where id = ?').run(run2001Dsh);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values ('n_2001_dsh', ?, ?, 'DshNode', 'r20-dsh-coder', 'pending', 'in-place', '[]', '[]', 1, 'dsh-headless', 'default', 'local', '[]', ?, ?)`,
        )
        .run(run2001Dsh, `phase_${run2001Dsh}_main`, now, now);
      const rt2001Dsh = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot(): Promise<AgentDiscoverySnapshot> {
            return {
              probedAt: new Date().toISOString(),
              agents: [
                { id: 'dsh-headless', name: 'DSH', iconKey: 'dsh', status: 'ready', models: ['default'], efforts: ['default'], capabilities: ['code_edit', 'shell'], source: 'built-in' },
                { id: 'codex', name: 'Codex', iconKey: 'codex', status: 'ready', models: ['gpt-5'], efforts: ['medium'], capabilities: ['code_edit', 'shell'], source: 'built-in' },
              ],
            };
          },
          async refresh() { return this.getSnapshot(); },
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['dsh-headless', 'codex'],
          resolve: () => ({ driver: 'dsh-headless', adapter: dshAdapter2001 }),
        },
      });
      try {
        await rt2001Dsh.resumeTask(run2001Dsh, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt2001Dsh.waitForIdle(run2001Dsh);
        expect(
          env.db.prepare('select status, last_diagnostic_code from nodes where id = ?').get('n_2001_dsh'),
        ).toEqual({ status: 'failed', last_diagnostic_code: 'quota-exhausted' });
        expect(
          (env.db.prepare('select diagnostic_code from execution_attempts where node_id = ? order by started_at desc limit 1').get('n_2001_dsh') as { diagnostic_code: string }).diagnostic_code,
        ).toBe('quota-exhausted');
        const dvDsh = rt2001Dsh.getTaskDetail(run2001Dsh).decisionVersion;
        await expect(
          rt2001Dsh.orchestratorRetryNode(env.orchCtx, {
            runId: run2001Dsh,
            nodeId: 'n_2001_dsh',
            idempotencyKey: 'r2001_dsh_retry',
            expectedDecisionVersion: dvDsh,
            expectedAttemptGeneration: 1,
            reason: 'Must reject deterministic DSH quota-exhausted',
          }),
        ).rejects.toThrow(/DIAGNOSTIC_NOT_RETRYABLE/u);
        await expect(
          rt2001Dsh.orchestratorReassignNode(env.orchCtx, {
            runId: run2001Dsh,
            nodeId: 'n_2001_dsh',
            targetDriver: 'codex',
            targetModel: 'gpt-5',
            idempotencyKey: 'r2001_dsh_reassign',
            expectedDecisionVersion: dvDsh,
            expectedAttemptGeneration: 1,
            reason: 'Must reject deterministic DSH quota-exhausted reassign',
          }),
        ).rejects.toThrow(/DIAGNOSTIC_NOT_RETRYABLE/u);
      } finally {
        await rt2001Dsh.shutdown();
      }

      // Codex 525KB stderr + Mixed 17KB stderr/stdout `"429 tests passed"` + `"command not found\nHTTP 429"`
      const diagCases: Array<{
        id: string;
        stderr: string;
        stdout: string;
        exitCode: number;
        expected: string;
      }> = [
        {
          id: 'huge525k',
          stderr: `quota exhausted on account\n${'z'.repeat(525_000)}\nHTTP 429\n`,
          stdout: '',
          exitCode: 1,
          expected: 'quota-exhausted',
        },
        {
          id: 'stdout429',
          stderr: `fatal: bad arguments\n${'x'.repeat(17_000)}\n`,
          stdout: '429 tests passed\n',
          exitCode: 1,
          expected: 'exit-nonzero',
        },
        {
          id: 'cmdnotfound429',
          stderr: 'command not found\nHTTP 429\n',
          stdout: '',
          exitCode: 127,
          expected: 'not-installed',
        },
      ];
      for (const dc of diagCases) {
        const stderrP = join(env.root, `r20_${dc.id}.stderr`);
        const stdoutP = join(env.root, `r20_${dc.id}.stdout`);
        writeFileSync(stderrP, dc.stderr, 'utf8');
        writeFileSync(stdoutP, dc.stdout, 'utf8');
        const computed = classifyProviderFailure({
          provider: 'codex',
          command: 'codex',
          result: {
            status: 'executed',
            exitCode: dc.exitCode,
            signal: null,
            durationMs: 10,
            timedOut: false,
            stdoutPath: stdoutP,
            stderrPath: stderrP,
          },
        });
        const rId = seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: `run_r20_diag_${dc.id}`,
          status: 'paused',
          pauseReason: 'user_pause',
          blueprintStatus: 'locked',
        });
        env.db.prepare('update workflow_instances set user_pause_active = 1, decision_version = 1 where id = ?').run(rId);
        env.db
          .prepare(
            `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
             values (?, ?, ?, 'DiagNode', 'coder', 'pending', 'none', '[]', '[]', 1, 'codex', 'gpt-5', 'local', '[]', ?, ?)`,
          )
          .run(`n_20_${dc.id}`, rId, `phase_${rId}_main`, now, now);
        const rtDc = createWorkbenchRuntime({
          db: env.db,
          writeQueue: createWriteQueue(),
          repoPath: env.repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome: env.userHome,
          discovery: makeDiscovery(),
          resolver: {
            has: () => true,
            listDrivers: () => ['codex', 'claude-code'],
            resolve: () => ({
              driver: 'codex',
              adapter: {
                providerName: 'codex',
                async runAgent() {
                  return {
                    provider: 'codex',
                    exitCode: dc.exitCode,
                    durationMs: 10,
                    outputFiles: [stdoutP, stderrP],
                    diagnostic: computed,
                  };
                },
              },
            }),
          },
        });
        try {
          await rtDc.resumeTask(rId, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
          await rtDc.waitForIdle(rId);
          expect(
            env.db.prepare('select status, last_diagnostic_code from nodes where id = ?').get(`n_20_${dc.id}`),
          ).toEqual({ status: 'failed', last_diagnostic_code: dc.expected });
          expect(
            (env.db.prepare('select diagnostic_code from execution_attempts where node_id = ? order by started_at desc limit 1').get(`n_20_${dc.id}`) as { diagnostic_code: string }).diagnostic_code,
          ).toBe(dc.expected);
          const dvDc = rtDc.getTaskDetail(rId).decisionVersion;
          await expect(
            rtDc.orchestratorRetryNode(env.orchCtx, {
              runId: rId,
              nodeId: `n_20_${dc.id}`,
              idempotencyKey: `r20_retry_${dc.id}`,
              expectedDecisionVersion: dvDc,
              expectedAttemptGeneration: 1,
              reason: `Reject ${dc.expected}`,
            }),
          ).rejects.toThrow(/DIAGNOSTIC_NOT_RETRYABLE/u);
          await expect(
            rtDc.orchestratorReassignNode(env.orchCtx, {
              runId: rId,
              nodeId: `n_20_${dc.id}`,
              targetDriver: 'claude-code',
              targetModel: 'claude-sonnet-4-6',
              idempotencyKey: `r20_reassign_${dc.id}`,
              expectedDecisionVersion: dvDc,
              expectedAttemptGeneration: 1,
              reason: `Reject reassign ${dc.expected}`,
            }),
          ).rejects.toThrow(/DIAGNOSTIC_NOT_RETRYABLE/u);
        } finally {
          await rtDc.shutdown();
        }
      }

      // -----------------------------------------------------------------------
      // 2. R20-04: Built-in ACP adapter honors `runWithLaunchBarrier` right before `session/prompt`:
      //    cross-process `paused/user_pause` during `session/new` yields 0 `session/prompt` requests & 0 budget charges!
      // -----------------------------------------------------------------------
      const run2004 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r20_04_acp',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare('update workflow_instances set user_pause_active = 1, decision_version = 1 where id = ?').run(run2004);
      const acpSessionNewMarker = join(env.root, 'acp-session-new-hit');
      const acpReleaseFile = join(env.root, 'acp-release-session-new');
      const acpPromptMarker = join(env.root, 'acp-prompt-received');
      const fakeAcpScript = join(env.root, 'fake-acp-server.mjs');
      writeFileSync(
        fakeAcpScript,
        `import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    writeFileSync(${JSON.stringify(acpSessionNewMarker)}, 'hit', 'utf8');
    const dl = Date.now() + 5000;
    while (!existsSync(${JSON.stringify(acpReleaseFile)}) && Date.now() < dl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_acp_r20' } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    writeFileSync(${JSON.stringify(acpPromptMarker)}, 'PROMPT_SENT', 'utf8');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', outputText: 'oops' } }) + '\\n');
  }
});
`,
        'utf8',
      );
      const acpAdapter2004 = createAcpAdapter(
        {
          provider: 'acp',
          command: process.execPath,
          args: [fakeAcpScript],
          promptMode: 'arg-append',
          outputFormat: 'text',
          permissionProfile: {
            sandbox: 'workspace-write',
            approval: 'on-request',
            filesystemScope: [env.repoPath],
            network: 'enabled',
            tools: { allow: [], deny: [] },
          },
        },
        { command: process.execPath, args: [fakeAcpScript], timeoutMs: 15_000 },
      );
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values ('n_2004_acp', ?, ?, 'AcpNode', 'coder', 'pending', 'none', '[]', '[]', 1, 'acp', 'default', 'local', '[]', ?, ?)`,
        )
        .run(run2004, `phase_${run2004}_main`, now, now);
      const rt2004 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot(): Promise<AgentDiscoverySnapshot> {
            return {
              probedAt: new Date().toISOString(),
              agents: [{ id: 'acp', name: 'ACP', iconKey: 'acp', status: 'ready', models: ['default'], efforts: ['default'], capabilities: ['code_edit', 'shell'], source: 'built-in' }],
            };
          },
          async refresh() { return this.getSnapshot(); },
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['acp'],
          resolve: () => ({ driver: 'acp', adapter: acpAdapter2004 }),
        },
      });
      try {
        await rt2004.resumeTask(run2004, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        // Wait until fake ACP server receives `session/new`
        const dlAcp = Date.now() + 5_000;
        while (!existsSync(acpSessionNewMarker) && Date.now() < dlAcp) {
          await new Promise((r) => setTimeout(r, 15));
        }
        expect(existsSync(acpSessionNewMarker)).toBe(true);
        // Simulate cross-process pause while ACP is finishing `session/new` (local AbortSignal NOT aborted!)
        env.db
          .prepare(`update workflow_instances set status = 'paused', pause_reason = 'user_pause', user_pause_active = 1 where id = ?`)
          .run(run2004);
        writeFileSync(acpReleaseFile, 'go', 'utf8');
        await rt2004.waitForIdle(run2004);
        expect(existsSync(acpPromptMarker)).toBe(false);
        expect(
          (env.db.prepare('select count(*) as c from run_budget_events where run_id = ?').get(run2004) as { c: number }).c,
        ).toBe(0);
        expect(
          (env.db.prepare('select count(*) as c from run_budget_reservations where run_id = ?').get(run2004) as { c: number }).c,
        ).toBe(0);
      } finally {
        await rt2004.shutdown();
      }

      // -----------------------------------------------------------------------
      // 3. R20-05: Local pre-invocation & launch barrier blocks ALL 3 missing Run-level pause states:
      //    `awaiting_worker_approval`, `awaiting_external`, and `awaiting_serial_promotion`!
      // -----------------------------------------------------------------------
      for (const pauseReason of [
        'awaiting_worker_approval',
        'awaiting_external',
        'awaiting_serial_promotion',
      ] as const) {
        const run2005 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: `run_r20_05_${pauseReason}`,
          status: 'paused',
          pauseReason: 'user_pause',
          blueprintStatus: 'locked',
        });
        env.db.prepare('update workflow_instances set user_pause_active = 1, decision_version = 1 where id = ?').run(run2005);
        env.db
          .prepare(
            `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
             values (?, ?, ?, 'LocalBarrierNode', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', 'local', '[]', ?, ?)`,
          )
          .run(`n_2005_${pauseReason}`, run2005, `phase_${run2005}_main`, now, now);
        let providerExecCalls = 0;
        const rt2005 = createWorkbenchRuntime({
          db: env.db,
          writeQueue: createWriteQueue(),
          repoPath: env.repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome: env.userHome,
          discovery: makeDiscovery(),
          resolver: {
            has: () => true,
            listDrivers: () => ['mock'],
            resolve: () => ({
              driver: 'mock',
              adapter: {
                providerName: 'mock',
                async runAgent(inp) {
                  // Simulate sibling entering pause state during async preflight right before launch barrier!
                  env.db
                    .prepare(`update workflow_instances set status = 'paused', pause_reason = ? where id = ?`)
                    .run(pauseReason, run2005);
                  if (inp.runWithLaunchBarrier) {
                    const b = await inp.runWithLaunchBarrier(() => {
                      providerExecCalls += 1;
                      return 'ran';
                    });
                    if (!b.admitted) {
                      return { provider: 'mock', exitCode: null, durationMs: 1, outputFiles: [], cancelled: true };
                    }
                  } else {
                    providerExecCalls += 1;
                  }
                  return { provider: 'mock', exitCode: 0, durationMs: 1, outputFiles: [], assistantText: 'done' };
                },
              },
            }),
          },
        });
        try {
          await rt2005.resumeTask(run2005, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
          await rt2005.waitForIdle(run2005);
          expect(providerExecCalls).toBe(0);
          expect(
            (env.db.prepare('select count(*) as c from run_budget_events where run_id = ?').get(run2005) as { c: number }).c,
          ).toBe(0);
          expect(
            env.db.prepare('select active_owner_kind, active_owner_id from nodes where id = ?').get(`n_2005_${pauseReason}`),
          ).toEqual({ active_owner_kind: null, active_owner_id: null });
        } finally {
          await rt2005.shutdown();
        }
      }

      // -----------------------------------------------------------------------
      // 4. R20-06: `safeResetDirtyBeforeReplay` acquires Layer 1 lock + checks Run admission before
      //    `git reset --hard` / `git clean -fd` on BOTH backoff AND failover paths when cancelled or user-paused!
      // -----------------------------------------------------------------------
      const head2006 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: env.repoPath, encoding: 'utf8' }).trim();
      saveRoleConfig(
        {
          repoPath: env.repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome: env.userHome,
        },
        {
          id: 'r20-failover-wt',
          name: 'R20 Failover WT',
          description: 'Role with fallback for R20-06',
          category: 'general',
          driver: 'claude-code',
          model: 'claude-sonnet-4-6',
          effort: 'medium',
          isolated: false,
          systemPrompt: 'Worktree failover test',
          fallbackPolicy: 'cross_provider',
          fallbacks: [{ driver: 'codex', model: 'gpt-5', effort: 'medium' }],
        },
      );
      for (const scenario of [
        { mode: 'cancelled', failCode: 'rate-limited', failMsg: 'HTTP 429 rate limited' },
        { mode: 'user_pause', failCode: 'not-authenticated', failMsg: 'not logged in' },
      ] as const) {
        const run2006 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
          runId: `run_r20_06_${scenario.mode}`,
          status: 'paused',
          pauseReason: 'user_pause',
          blueprintStatus: 'locked',
        });
        env.db
          .prepare('update workflow_instances set user_pause_active = 1, decision_version = 1, initial_base_commit = ?, source_commit = ? where id = ?')
          .run(head2006, head2006, run2006);
        env.db
          .prepare(
            `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
             values (?, ?, ?, 'WtResetGuard', 'r20-failover-wt', 'pending', 'worktree', '[]', '[]', 1, 'claude-code', 'claude-sonnet-4-6', 'local', '[]', ?, ?)`,
          )
          .run(`n_2006_${scenario.mode}`, run2006, `phase_${run2006}_main`, now, now);
        let providerCalls2006 = 0;
        let capturedWtPath = '';
        const rt2006 = createWorkbenchRuntime({
          db: env.db,
          writeQueue: createWriteQueue(),
          repoPath: env.repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome: env.userHome,
          failoverBackoffBaseMs: 5,
          discovery: {
            async getSnapshot(): Promise<AgentDiscoverySnapshot> {
              return {
                probedAt: new Date().toISOString(),
                agents: [
                  { id: 'claude-code', name: 'Claude', iconKey: 'claude', status: 'ready', models: ['claude-sonnet-4-6'], efforts: ['medium'], capabilities: ['code_edit', 'shell'], source: 'built-in' },
                  { id: 'codex', name: 'Codex', iconKey: 'codex', status: 'ready', models: ['gpt-5'], efforts: ['medium'], capabilities: ['code_edit', 'shell'], source: 'built-in' },
                ],
              };
            },
            async refresh() { return this.getSnapshot(); },
          },
          resolver: {
            has: () => true,
            listDrivers: () => ['claude-code', 'codex'],
            resolve: (drv) => ({
              driver: drv,
              adapter: {
                providerName: drv as 'claude-code' | 'codex',
                async runAgent(inp) {
                  providerCalls2006 += 1;
                  capturedWtPath = inp.worktreeLease.worktreePath;
                  // Mutate tracked README + create untracked file in the real worktree
                  writeFileSync(join(capturedWtPath, 'README.md'), 'DIRTY_TRACKED_R20_06\n', 'utf8');
                  writeFileSync(join(capturedWtPath, 'untracked-r20-06.txt'), 'DIRTY_UNTRACKED_R20_06\n', 'utf8');
                  // Cross-process cancel or pause right before adapter returns retryable/failover error!
                  if (scenario.mode === 'cancelled') {
                    env.db
                      .prepare(`update workflow_instances set status = 'cancelled', pause_reason = null where id = ?`)
                      .run(run2006);
                    env.db
                      .prepare(`update nodes set active_owner_kind = null, active_owner_id = null where id = ?`)
                      .run(`n_2006_${scenario.mode}`);
                  } else {
                    env.db
                      .prepare(`update workflow_instances set status = 'paused', pause_reason = 'user_pause', user_pause_active = 1 where id = ?`)
                      .run(run2006);
                  }
                  return {
                    provider: 'claude-code',
                    exitCode: 1,
                    durationMs: 5,
                    outputFiles: [],
                    diagnostic: {
                      code: scenario.failCode === 'not-authenticated' ? 'not-authenticated' : 'exit-nonzero',
                      authoritativeCode: scenario.failCode,
                      message: scenario.failMsg,
                    },
                  };
                },
              },
            }),
          },
        });
        try {
          await rt2006.resumeTask(run2006, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
          await rt2006.waitForIdle(run2006);
          expect(providerCalls2006).toBe(1);
          expect(capturedWtPath).toBeTruthy();
          // Worktree dirty tracked edit AND untracked file MUST remain intact (no git reset --hard / git clean -fd!)
          expect(existsSync(join(capturedWtPath, 'untracked-r20-06.txt'))).toBe(true);
          expect(
            execFileSync('git', ['status', '--porcelain'], { cwd: capturedWtPath, encoding: 'utf8' }),
          ).toContain('untracked-r20-06.txt');
          expect(
            execFileSync('git', ['diff', '--', 'README.md'], { cwd: capturedWtPath, encoding: 'utf8' }),
          ).toContain('DIRTY_TRACKED_R20_06');
        } finally {
          await rt2006.shutdown();
        }
      }

      // -----------------------------------------------------------------------
      // 5. R20-S1: Exception thrown during `resolveActiveMcps` AFTER acquiring `realLease`
      //    MUST release the worktree lease cleanly via the expanded `try/finally` block!
      // -----------------------------------------------------------------------
      saveRoleConfig(
        {
          repoPath: env.repoPath,
          builtInRolesDir: BUILTIN_ROLES_DIR,
          builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
          userHome: env.userHome,
        },
        {
          id: 'r20-s1-mcp-throw',
          name: 'R20 S1 MCP Throw',
          description: 'Role with required missing MCP to trigger resolveActiveMcps throw',
          category: 'general',
          driver: 'claude-code',
          model: 'claude-sonnet-4-6',
          effort: 'medium',
          isolated: false,
          systemPrompt: 'MCP fail role',
          mcps: [{ id: 'missing-mcp-r20-s1', required: true }],
        },
      );
      const run20S1 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r20_s1_mcp_cleanup',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db
        .prepare('update workflow_instances set user_pause_active = 1, decision_version = 1, initial_base_commit = ?, source_commit = ? where id = ?')
        .run(head2006, head2006, run20S1);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, frozen_role_json, created_at, updated_at)
           values ('n_20s1_mcp', ?, ?, 'McpCleanupNode', 'r20-s1-mcp-throw', 'pending', 'worktree', '[]', '[]', 1, 'claude-code', 'claude-sonnet-4-6', 'local', '[]', ?, ?, ?)`,
        )
        .run(
          run20S1,
          `phase_${run20S1}_main`,
          JSON.stringify({
            id: 'r20-s1-mcp-throw',
            name: 'R20 S1 MCP Throw',
            driver: 'claude-code',
            model: 'claude-sonnet-4-6',
            effort: 'medium',
            isolated: false,
            systemPrompt: 'MCP fail role',
            mcps: [{ id: 'missing-mcp-r20-s1', required: true }],
            frozenMcpFingerprints: { 'missing-mcp-r20-s1': 'sha256:stale_fingerprint' },
          }),
          now,
          now,
        );
      let s1CreateLeaseCalls = 0;
      let s1ReleaseLeaseCalls = 0;
      const rt20S1 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot(): Promise<AgentDiscoverySnapshot> {
            return {
              probedAt: new Date().toISOString(),
              agents: [
                {
                  id: 'claude-code',
                  name: 'Claude',
                  iconKey: 'claude',
                  status: 'ready',
                  models: ['claude-sonnet-4-6'],
                  efforts: ['medium'],
                  capabilities: ['code_edit', 'shell'],
                  source: 'built-in',
                },
              ],
            };
          },
          async refresh() {
            return this.getSnapshot();
          },
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['claude-code'],
          resolve: () => ({
            driver: 'claude-code',
            adapter: {
              providerName: 'claude-code',
              async runAgent() {
                return { provider: 'claude-code', exitCode: 0, durationMs: 1, outputFiles: [] };
              },
            },
          }),
        },
        worktreeManager: {
          ensureRunBranch: async () => 'tekon/run_r20_s1',
          createLease: async ({ runId, nodeId, role }) => {
            s1CreateLeaseCalls += 1;
            return {
              id: 'lease_r20_s1',
              runId,
              nodeId,
              role,
              repoPath: env.repoPath,
              worktreePath: env.repoPath,
              branchName: 'tekon/wt_r20_s1',
              baseHead: head2006,
              createdAt: now,
            };
          },
          commitLeaseChanges: async () => ({ committed: false, commitSha: null }),
          promoteLeaseToRunBranch: async () => ({ promoted: false, commitSha: null, headSha: head2006 }),
          releaseLease: async () => {
            s1ReleaseLeaseCalls += 1;
          },
          cleanupRun: async () => {},
        } as never,
      });
      try {
        await rt20S1.resumeTask(run20S1, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt20S1.waitForIdle(run20S1);
        expect(s1CreateLeaseCalls).toBe(1);
        expect(s1ReleaseLeaseCalls).toBe(1);
      } finally {
        await rt20S1.shutdown();
      }
    } finally {
      await env.cleanup();
    }
  }, 60_000);

  it('closes R21-02/03B/04/07: missing declared stderr fail-closed, ACP pre-truncation authoritative classification, AGY_ACTION_DENIED deterministic precedence over 429, and ACP zero-prompt shutdown during launch-lock wait', async () => {
    const env = setupTestWorkspace();
    try {
      const now = new Date().toISOString();

      // 1. R21-03 Path B: ACP long JSON-RPC error (`HTTP 429` + 660 chars + `quota exhausted`) classifies
      //    BEFORE 600-char display truncation -> persists `quota-exhausted` & rejects retry + reassign!
      const run2103 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r21_03_acp_long_err',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare('update workflow_instances set user_pause_active = 1, decision_version = 1 where id = ?').run(run2103);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values ('n_2103_acp', ?, ?, 'AcpLongErr', 'coder', 'pending', 'none', '[]', '[]', 1, 'acp', 'default', 'local', '[]', ?, ?)`,
        )
        .run(run2103, `phase_${run2103}_main`, now, now);
      const acpLongErrScript = join(env.root, 'fake-acp-long-err.mjs');
      writeFileSync(
        acpLongErrScript,
        `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_r2103' } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'HTTP 429 ' + 'x'.repeat(660) + ' quota exhausted' } }) + '\\n');
  }
});
`,
        'utf8',
      );
      const acpAdapter2103 = createAcpAdapter(
        {
          provider: 'acp',
          command: process.execPath,
          args: [acpLongErrScript],
          promptMode: 'arg-append',
          outputFormat: 'text',
          permissionProfile: {
            sandbox: 'workspace-write',
            approval: 'on-request',
            filesystemScope: [env.repoPath],
            network: 'enabled',
            tools: { allow: [], deny: [] },
          },
        },
        { command: process.execPath, args: [acpLongErrScript], timeoutMs: 15_000 },
      );
      const rt2103 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot(): Promise<AgentDiscoverySnapshot> {
            return {
              probedAt: new Date().toISOString(),
              agents: [
                { id: 'acp', name: 'ACP', iconKey: 'acp', status: 'ready', models: ['default'], efforts: ['default'], capabilities: ['code_edit', 'shell'], source: 'built-in' },
                { id: 'codex', name: 'Codex', iconKey: 'codex', status: 'ready', models: ['gpt-5'], efforts: ['medium'], capabilities: ['code_edit', 'shell'], source: 'built-in' },
              ],
            };
          },
          async refresh() { return this.getSnapshot(); },
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['acp', 'codex'],
          resolve: () => ({ driver: 'acp', adapter: acpAdapter2103 }),
        },
      });
      try {
        await rt2103.resumeTask(run2103, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt2103.waitForIdle(run2103);
        expect(
          env.db.prepare('select status, last_diagnostic_code from nodes where id = ?').get('n_2103_acp'),
        ).toEqual({ status: 'failed', last_diagnostic_code: 'quota-exhausted' });
        expect(
          (env.db.prepare('select diagnostic_code from execution_attempts where node_id = ? order by started_at desc limit 1').get('n_2103_acp') as { diagnostic_code: string }).diagnostic_code,
        ).toBe('quota-exhausted');
        const dv2103 = rt2103.getTaskDetail(run2103).decisionVersion;
        await expect(
          rt2103.orchestratorRetryNode(env.orchCtx, {
            runId: run2103,
            nodeId: 'n_2103_acp',
            idempotencyKey: 'r2103_retry',
            expectedDecisionVersion: dv2103,
            expectedAttemptGeneration: 1,
            reason: 'Reject ACP truncated quota',
          }),
        ).rejects.toThrow(/DIAGNOSTIC_NOT_RETRYABLE/u);
        await expect(
          rt2103.orchestratorReassignNode(env.orchCtx, {
            runId: run2103,
            nodeId: 'n_2103_acp',
            targetDriver: 'codex',
            targetModel: 'gpt-5',
            idempotencyKey: 'r2103_reassign',
            expectedDecisionVersion: dv2103,
            expectedAttemptGeneration: 1,
            reason: 'Reject ACP truncated quota reassign',
          }),
        ).rejects.toThrow(/DIAGNOSTIC_NOT_RETRYABLE/u);
      } finally {
        await rt2103.shutdown();
      }

      // 2. R21-02 (runtime): Adapter without pre-computed `authoritativeCode`, missing declared `stderrPath`,
      //    and transient `HTTP 429` message -> fails closed as `exit-nonzero` (NEVER `rate-limited`)!
      const run2102 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r21_02_missing_stderr',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare('update workflow_instances set user_pause_active = 1, decision_version = 1 where id = ?').run(run2102);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values ('n_2102_miss', ?, ?, 'MissStderr', 'coder', 'pending', 'none', '[]', '[]', 1, 'mock', 'mock-default', 'local', '[]', ?, ?)`,
        )
        .run(run2102, `phase_${run2102}_main`, now, now);
      const rt2102 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: makeDiscovery(),
        resolver: {
          has: () => true,
          listDrivers: () => ['mock'],
          resolve: () => ({
            driver: 'mock',
            adapter: {
              providerName: 'mock',
              async runAgent() {
                return {
                  provider: 'mock',
                  exitCode: 1,
                  durationMs: 5,
                  outputFiles: [join(env.root, 'no-out.log'), join(env.root, 'missing-r2102.stderr')],
                  diagnostic: { code: 'exit-nonzero', message: 'HTTP 429 Too Many Requests' },
                };
              },
            },
          }),
        },
      });
      try {
        await rt2102.resumeTask(run2102, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await rt2102.waitForIdle(run2102);
        expect(
          env.db.prepare('select status, last_diagnostic_code from nodes where id = ?').get('n_2102_miss'),
        ).toEqual({ status: 'failed', last_diagnostic_code: 'exit-nonzero' });
      } finally {
        await rt2102.shutdown();
      }

      // 3. R21-04 (runtime): `AGY_ACTION_DENIED` + `HTTP 429` persists `approval-blocked` & rejects retry!
      const agyOut2104 = join(env.root, 'agy_r2104.stdout');
      const agyErr2104 = join(env.root, 'agy_r2104.stderr');
      writeFileSync(
        agyOut2104,
        JSON.stringify({ status: 'SUCCESS', conversation_id: 'c1', denied_actions: ['write'], response: '', num_turns: 1 }),
        'utf8',
      );
      writeFileSync(agyErr2104, 'HTTP 429 Too Many Requests\n', 'utf8');
      const agyDiag2104 = classifyProviderFailure({
        provider: 'agy',
        command: 'agy',
        result: {
          status: 'executed',
          exitCode: 1,
          signal: null,
          durationMs: 10,
          timedOut: false,
          stdoutPath: agyOut2104,
          stderrPath: agyErr2104,
        },
      });
      expect(agyDiag2104.authoritativeCode).toBe('approval-blocked');

      // 4. R21-07: ACP waiting on launch barrier receives `shutdown()` while Run stays `running` in DB ->
      //    ZERO `session/prompt` requests, ZERO budget charges, ZERO leaked reservations!
      const run2107 = seedDynamicRun(env.db, env.project.id, env.repoPath, {
        runId: 'run_r21_07_acp_shutdown',
        status: 'paused',
        pauseReason: 'user_pause',
        blueprintStatus: 'locked',
      });
      env.db.prepare('update workflow_instances set user_pause_active = 1, decision_version = 1 where id = ?').run(run2107);
      env.db
        .prepare(
          `insert into nodes (id, run_id, phase_id, name, role, status, workspace, gates, dependencies, node_order, resolved_driver, resolved_model, execution_target, requires_capabilities, created_at, updated_at)
           values ('n_2107_acp', ?, ?, 'AcpShutdown', 'coder', 'pending', 'none', '[]', '[]', 1, 'acp', 'default', 'local', '[]', ?, ?)`,
        )
        .run(run2107, `phase_${run2107}_main`, now, now);
      const acp2107PromptMarker = join(env.root, 'acp-r2107-prompt-hit');
      const acp2107Script = join(env.root, 'fake-acp-r2107.mjs');
      writeFileSync(
        acp2107Script,
        `import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_r2107' } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    writeFileSync(${JSON.stringify(acp2107PromptMarker)}, 'PROMPT_SENT', 'utf8');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', outputText: 'oops' } }) + '\\n');
  }
});
`,
        'utf8',
      );
      const baseAcp2107 = createAcpAdapter(
        {
          provider: 'acp',
          command: process.execPath,
          args: [acp2107Script],
          promptMode: 'arg-append',
          outputFormat: 'text',
          permissionProfile: {
            sandbox: 'workspace-write',
            approval: 'on-request',
            filesystemScope: [env.repoPath],
            network: 'enabled',
            tools: { allow: [], deny: [] },
          },
        },
        { command: process.execPath, args: [acp2107Script], timeoutMs: 15_000 },
      );
      let barrierWaitHit!: () => void;
      const barrierWaitHitP = new Promise<void>((r) => { barrierWaitHit = r; });
      let releaseBarrierWait!: () => void;
      const releaseBarrierWaitP = new Promise<void>((r) => { releaseBarrierWait = r; });
      const rt2107 = createWorkbenchRuntime({
        db: env.db,
        writeQueue: createWriteQueue(),
        repoPath: env.repoPath,
        builtInRolesDir: BUILTIN_ROLES_DIR,
        builtInWorkflowsDir: BUILTIN_WORKFLOWS_DIR,
        userHome: env.userHome,
        discovery: {
          async getSnapshot(): Promise<AgentDiscoverySnapshot> {
            return {
              probedAt: new Date().toISOString(),
              agents: [{ id: 'acp', name: 'ACP', iconKey: 'acp', status: 'ready', models: ['default'], efforts: ['default'], capabilities: ['code_edit', 'shell'], source: 'built-in' }],
            };
          },
          async refresh() { return this.getSnapshot(); },
        },
        resolver: {
          has: () => true,
          listDrivers: () => ['acp'],
          resolve: () => ({
            driver: 'acp',
            adapter: {
              providerName: 'acp',
              async runAgent(inp) {
                // Hold the FIRST `runWithLaunchBarrier` acquisition while `rt2107.shutdown()` fires!
                let firstBarrier = true;
                return baseAcp2107.runAgent({
                  ...inp,
                  runWithLaunchBarrier: async (launch) => {
                    if (firstBarrier) {
                      firstBarrier = false;
                      barrierWaitHit();
                      await releaseBarrierWaitP;
                    }
                    return inp.runWithLaunchBarrier!(launch);
                  },
                });
              },
            },
          }),
        },
      });
      try {
        await rt2107.resumeTask(run2107, { resumeMode: 'clear_user_pause', expectedDecisionVersion: 1 });
        await barrierWaitHitP;
        // Fire shutdown WHILE ACP is waiting on the first launch barrier (DB stays `running`!)
        const shutP = rt2107.shutdown();
        releaseBarrierWait();
        await shutP;
        expect(existsSync(acp2107PromptMarker)).toBe(false);
        expect(
          (env.db.prepare('select count(*) as c from run_budget_events where run_id = ?').get(run2107) as { c: number }).c,
        ).toBe(0);
        expect(
          (env.db.prepare('select count(*) as c from run_budget_reservations where run_id = ?').get(run2107) as { c: number }).c,
        ).toBe(0);
      } finally {
        await rt2107.shutdown();
      }
    } finally {
      await env.cleanup();
    }
  }, 45_000);
});
