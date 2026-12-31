import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  approveCrossBoundaryWorkerJob,
  buildGenerationBranchName,
  cancelWorkerJobsForRun,
  claimNextWorkerJob,
  commitEngineWorkerJobAnchor,
  createArtifactStore,
  createAuditLogger,
  createCommandGateway,
  createMockAgentAdapter,
  createOwnerLocalPrincipal,
  createProviderAdapterResolver,
  createRepositories,
  createRunCleanup,
  createWorkbenchRuntime,
  createWorkerEnrollment,
  createWorktreeManager,
  createWriteQueue,
  enqueueEngineWorkerJob,
  evaluateRetentionPlan,
  executeGitUpdateRefCasInteractiveLocked,
  executeGitUpdateRefCasLocked,
  findEngineWorkerJobByDispatchKey,
  freezeQueuedWorkerJobsForRun,
  getProjectWorkspaceDbId,
  getWorkerJob,
  inspectDirectRefState,
  isValidWritebackTargetBranch,
  listWorkerJobs,
  loadRole,
  migrateDatabase,
  openHubDatabase,
  openTekonDatabase,
  redeemWorkerEnrollment,
  resolveNodePlacement,
  routeToWorker,
  saveLinearWorkflow,
  saveRoleConfig,
  startWorkerJobLease,
  TEKON_GENERATION_BRANCH_RE,
  unfreezeQueuedWorkerJobsForRun,
  verifyCommitChainAndWriteScope,
  verifyOrderedMergePrefix,
  WORKER_PROTOCOL_FEATURES,
  type AgentDiscoveryRegistry,
  type PlacementHubBridge,
} from '../../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'tekon-s4-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function initGitRepo(dir: string): string {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@tekon.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tekon Test'], { cwd: dir, stdio: 'ignore' });
  mkdirSync(join(dir, 'src', 'a'), { recursive: true });
  mkdirSync(join(dir, 'src', 'b'), { recursive: true });
  writeFileSync(join(dir, 'README.md'), '# M4-G4 Test Repo\n');
  writeFileSync(join(dir, 'src', 'a', 'index.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'src', 'b', 'index.ts'), 'export const b = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function createHubBridge(
  hubDb: ReturnType<typeof openHubDatabase>,
  projectId: string,
  workspaceDbId: string,
): PlacementHubBridge {
  const admin = createOwnerLocalPrincipal();
  return {
    projectId,
    workspaceDbId,
    hubTrustZone: 'local-trusted',
    routeWorker: (req) => routeToWorker(hubDb, req),
    enqueueEngineJob: (inp) => enqueueEngineWorkerJob(hubDb, { ...inp, actor: inp.actor ?? admin }),
    findEngineJobByDispatchKey: (k) => findEngineWorkerJobByDispatchKey(hubDb, k),
    commitEngineJobAnchor: (inp) => commitEngineWorkerJobAnchor(hubDb, inp),
    getWorkerJob: (id) => getWorkerJob(hubDb, id),
    listWorkerJobsForRun: (pid, rid) =>
      listWorkerJobs(hubDb, { projectId: pid, runId: rid }),
    freezeQueuedJobsForRun: (inp) => freezeQueuedWorkerJobsForRun(hubDb, inp),
    unfreezeQueuedJobsForRun: (inp) => unfreezeQueuedWorkerJobsForRun(hubDb, inp),
    cancelJobsForRun: (inp) => cancelWorkerJobsForRun(hubDb, { ...inp, workspaceDbId, actor: admin }),
  };
}

function makeStubDiscovery(): AgentDiscoveryRegistry {
  const snap = {
    probedAt: new Date().toISOString(),
    agents: [
      {
        id: 'mock',
        name: 'Mock',
        iconKey: 'mock',
        status: 'ready' as const,
        executable: true,
        models: ['mock-default'],
        efforts: ['default'],
        capabilities: [],
        source: 'built-in' as const,
      },
    ],
  };
  return {
    getSnapshot: async () => snap,
    refresh: async () => snap,
    getAgent: async (id: string) => snap.agents.find((a) => a.id === id),
  };
}

describe('Slice 4: PlacementDispatcher, Git writeback helpers, Artifact HWM & WorkbenchRuntime', () => {
  it('enforces 5-level placement × executionTarget routing matrix', async () => {
    const dir = makeTempDir();
    const hubDb = openHubDatabase({ dbPath: join(dir, 'hub.sqlite'), skipHubLockCheck: true });
    try {
      const bridge = createHubBridge(hubDb, 'proj_1', 'ws_1');

      // 1. executionTarget: external wins over placement
      const r1 = await resolveNodePlacement({
        projectId: 'proj_1',
        executionTarget: 'external',
        placement: { mode: 'local' },
        hubBridge: bridge,
      });
      expect(r1.target).toBe('external_handoff');

      // 2. Undeclared placement -> local with legacy implicit external handoff allowed
      const r2 = await resolveNodePlacement({
        projectId: 'proj_1',
        hubBridge: bridge,
      });
      expect(r2).toMatchObject({ target: 'local', allowImplicitExternalHandoff: true });

      // 3. Explicit local -> local with implicit external handoff disabled
      const r3 = await resolveNodePlacement({
        projectId: 'proj_1',
        placement: { mode: 'local' },
        hubBridge: bridge,
      });
      expect(r3).toMatchObject({ target: 'local', allowImplicitExternalHandoff: false });

      // 4. pin with no matching online worker -> placement_blocked (NEVER external_handoff!)
      const r4 = await resolveNodePlacement({
        projectId: 'proj_1',
        placement: { mode: 'pin', targetOs: 'linux', preferredLabels: ['gpu'] },
        hubBridge: bridge,
      });
      expect(r4.target).toBe('placement_blocked');
      if (r4.target === 'placement_blocked') {
        expect(r4.attentionMessage).toMatch(/^PLACEMENT_BLOCKED:pin:/);
      }

      // 5. prefer with no remote + incompatible targetOs -> placement_blocked (NEVER external_handoff!)
      const otherOs = process.platform === 'linux' ? 'win32' : 'linux';
      const r5 = await resolveNodePlacement({
        projectId: 'proj_1',
        placement: { mode: 'prefer', targetOs: otherOs },
        hubBridge: bridge,
      });
      expect(r5.target).toBe('placement_blocked');
      if (r5.target === 'placement_blocked') {
        expect(r5.reasonCode).toBe('LOCAL_FALLBACK_INCOMPATIBLE');
      }

      // 6. in-place remote -> placement_blocked (INPLACE_FORBIDDEN)
      const r6 = await resolveNodePlacement({
        projectId: 'proj_1',
        placement: { mode: 'pin', targetOs: 'linux' },
        workspace: 'in-place',
        hubBridge: bridge,
      });
      expect(r6.target).toBe('placement_blocked');
      if (r6.target === 'placement_blocked') {
        expect(r6.reasonCode).toBe('INPLACE_FORBIDDEN');
      }
    } finally {
      hubDb.close();
    }
  });

  it('verifies generation branch naming, --no-deref ref CAS, commit-chain writeScope & ArtifactStore HWM/ledger', async () => {
    const dir = makeTempDir();
    const baseSha = initGitRepo(dir);

    const genBranch = buildGenerationBranchName('run_1', 'node_a', 2);
    expect(genBranch).toBe('tekon-gen/run_1/node_a/g2');
    expect(TEKON_GENERATION_BRANCH_RE.test(genBranch)).toBe(true);
    expect(TEKON_GENERATION_BRANCH_RE.test('tekon/run_1/node_a')).toBe(true);

    // Create a branch & commit inside src/a, verify writeScope passes for src/a and fails for src/b
    execFileSync('git', ['checkout', '-b', genBranch], { cwd: dir, stdio: 'ignore' });
    writeFileSync(join(dir, 'src', 'a', 'index.ts'), 'export const a = 42;\n');
    execFileSync('git', ['add', 'src/a/index.ts'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'update a'], { cwd: dir, stdio: 'ignore' });
    const headA = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    execFileSync('git', ['checkout', 'main'], { cwd: dir, stdio: 'ignore' });

    expect(
      verifyCommitChainAndWriteScope(dir, {
        baseCommit: baseSha,
        headCommit: headA,
        writeScope: ['src/a/**'],
      }).ok,
    ).toBe(true);
    expect(
      verifyCommitChainAndWriteScope(dir, {
        baseCommit: baseSha,
        headCommit: headA,
        writeScope: ['src/b/**'],
      }).ok,
    ).toBe(false);

    // Atomic --no-deref CAS delivery ref update & strict 2-parent ordered merge prefix check (B4-MF-16)
    const deliveryRef = 'refs/heads/tekon-delivery/run_1';
    executeGitUpdateRefCasLocked(dir, { ref: deliveryRef, newOid: baseSha, expectedOldOid: null });
    expect((await inspectDirectRefState(dir, deliveryRef)).oid).toBe(baseSha);
    // Single-parent fast-forward MUST be rejected by verifyOrderedMergePrefix; real --no-ff 2-parent merge passes!
    expect(verifyOrderedMergePrefix(dir, { baseSha, headSha: headA, orderedBranchShas: [headA] }).ok).toBe(false);
    execFileSync('git', ['checkout', '-b', 'merge-test-1', baseSha], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['merge', '--no-ff', '-m', 'merge branch A', headA], { cwd: dir, stdio: 'ignore' });
    const mergeA = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    execFileSync('git', ['checkout', 'main'], { cwd: dir, stdio: 'ignore' });
    executeGitUpdateRefCasLocked(dir, { ref: deliveryRef, newOid: mergeA, expectedOldOid: baseSha });
    expect((await inspectDirectRefState(dir, deliveryRef)).oid).toBe(mergeA);
    expect(verifyOrderedMergePrefix(dir, { baseSha, headSha: mergeA, orderedBranchShas: [headA] }).ok).toBe(true);

    // ArtifactStore with db allocates monotonic versions in HWM + ledger & respects quarantine
    const projDb = openTekonDatabase(join(dir, '.tekon', 'tekon.sqlite'));
    migrateDatabase(projDb);
    const now = new Date().toISOString();
    projDb.exec(`
      INSERT INTO projects (id, name, repo_path, created_at) VALUES ('p1', 'P1', '${dir}', '${now}');
      INSERT INTO demands (id, title, body, created_at) VALUES ('d1', 'D1', 'b', '${now}');
      INSERT INTO workflow_instances (id, project_id, demand_id, status, created_at, updated_at)
      VALUES ('run_1', 'p1', 'd1', 'running', '${now}', '${now}');
      INSERT INTO nodes (id, run_id, role, status, gates, dependencies, created_at, updated_at)
      VALUES ('n1', 'run_1', 'coder', 'running', '[]', '[]', '${now}', '${now}');
    `);
    const repos = createRepositories(projDb, createWriteQueue());
    const store = createArtifactStore({ repoPath: dir, repositories: repos, db: projDb });
    const a1 = await store.writeArtifact({
      runId: 'run_1',
      nodeId: 'n1',
      type: 'spec',
      docKey: 'spec',
      content: '# Spec v1',
    });
    expect(a1.version).toBe(1);
    const hwm = projDb
      .prepare("select max_version from run_document_version_hwm where run_id = 'run_1' and doc_family = 'spec'")
      .get() as { max_version: number };
    expect(hwm.max_version).toBe(1);

    // Quarantine forensic hold blocks retention purge & run cleanup
    projDb
      .prepare(`update workflow_instances set status = 'failed', quarantine_reason = 'FORENSIC_TEST' where id = 'run_1'`)
      .run();
    const retPlan = evaluateRetentionPlan(projDb, dir, { maxAgeDays: 1, keepMinRuns: 1 }, Date.now() + 99 * 86_400_000);
    expect(retPlan.protectedRuns.some((r) => r.runId === 'run_1' && r.reason === 'quarantined_forensic_hold')).toBe(true);
    const cleanup = createRunCleanup({
      db: projDb,
      repositories: repos,
      audit: createAuditLogger({ repositories: repos, db: projDb, writeQueue: createWriteQueue() }),
      worktreeManager: createWorktreeManager({ repositories: repos, gateway: createCommandGateway({ repositories: repos }) }),
      repoPath: dir,
    });
    await expect(cleanup.clean('run_1')).rejects.toThrow(/隔离取证保护状态/);
    projDb.close();
  });

  it('runs a full cross-device serial workflow end-to-end with zero external_tasks, cross-boundary approval, writeback promotion & Run Diff', async () => {
    const dir = makeTempDir();
    const baseSha = initGitRepo(dir);
    const hubDb = openHubDatabase({ dbPath: join(dir, 'hub.sqlite'), skipHubLockCheck: true });
    const projDb = openTekonDatabase(join(dir, '.tekon', 'tekon.sqlite'));
    migrateDatabase(projDb);
    const wsDbId = getProjectWorkspaceDbId(projDb);

    try {
      const admin = createOwnerLocalPrincipal();
      const enroll = createWorkerEnrollment(hubDb, {
        label: 'dbc-worker',
        projectIds: ['proj_1'],
        trustZone: 'remote-worker',
        issuer: admin,
      });
      const { worker } = redeemWorkerEnrollment(hubDb, {
        code: enroll.enrollmentCode,
        name: 'dbc-linux',
        hostname: 'dbc',
        os: 'linux',
        arch: 'x64',
        capabilities: {
          executors: ['mock'],
          models: {},
          tools: ['git'],
          capabilities: [],
          hasGui: false,
          computerUse: false,
          labels: ['dbc'],
          protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
        },
        policySummary: {
          allowedExecutors: ['mock'],
          readOnly: false,
          sandboxMode: 'host-process',
          maxConcurrency: 2,
          allowedProjectCount: 1,
          allowsAllProjects: false,
        },
        userHome: dir,
      });

      const builtInRolesDir = join(import.meta.dirname, '..', '..', '..', '..', 'roles');
      const builtInWorkflowsDir = join(import.meta.dirname, '..', '..', '..', '..', 'workflows');
      const wfCtx = { repoPath: dir, builtInWorkflowsDir };

      // Define a 2-node static workflow: node 1 pinned to remote Worker (writable), node 2 local reviewer
      saveLinearWorkflow(wfCtx, {
        id: 'remote-serial-test',
        name: 'Remote Serial Test',
        nodes: [
          {
            id: 'remote-impl',
            name: 'Remote Impl',
            role: 'coder',
            workspace: 'worktree',
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            placement: { mode: 'pin', workerId: worker.id, preferredLabels: ['dbc'] },
          },
          {
            id: 'local-review',
            name: 'Local Review',
            role: 'reviewer',
            workspace: 'none',
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            placement: { mode: 'local' },
          },
        ],
      });

      const bridge = createHubBridge(hubDb, 'proj_1', wsDbId);
      const mockAdapter = createMockAgentAdapter();
      const resolver = createProviderAdapterResolver({
        repoPath: dir,
        defaultDriver: 'mock',
        adapters: { mock: mockAdapter },
      });

      const runtime = createWorkbenchRuntime({
        db: projDb,
        writeQueue: createWriteQueue(),
        repoPath: dir,
        builtInRolesDir,
        builtInWorkflowsDir,
        userHome: dir,
        discovery: makeStubDiscovery(),
        resolver,
        placementHubBridge: bridge,
      });

      const created = await runtime.createTask({
        mode: 'static',
        templateId: 'remote-serial-test',
        prompt: 'Implement feature on remote worker and review locally',
      });
      await runtime.waitForIdle(created.runId);

      // Verify zero external_tasks rows and node 1 paused at awaiting_worker_approval!
      expect(runtime.listExternalTasks(created.runId)).toHaveLength(0);
      const pausedDetail = runtime.getTaskDetail(created.runId);
      expect(pausedDetail.status).toBe('paused');
      expect(pausedDetail.pauseReason).toBe('awaiting_worker_approval');
      const implNode = pausedDetail.nodes[0]!;
      expect(implNode.activeWorkerJobId).toBeTruthy();
      expect(implNode.resolvedWorkerId).toBe(worker.id);

      // Approve cross-boundary with 3-element binding & reconcile -> run unpauses!
      approveCrossBoundaryWorkerJob(hubDb, implNode.activeWorkerJobId!, admin, {
        expectedAttempt: 1,
        expectedNodeAttemptGeneration: implNode.attemptGeneration,
        targetWorkerId: worker.id,
      });
      const afterApprove = await runtime.reconcileRemoteWorkerJobs(created.runId);
      expect(afterApprove.status).toBe('running');

      // Simulate remote Worker claiming, starting, committing a file change, and completing with writeback landed!
      const claimed = claimNextWorkerJob(hubDb, {
        workerId: worker.id,
        principalId: worker.principalId,
        userHome: dir,
      });
      expect(claimed).not.toBeNull();
      expect(claimed!.jobId).toBe(implNode.activeWorkerJobId);

      startWorkerJobLease(hubDb, {
        jobId: claimed!.jobId,
        workerId: worker.id,
        principalId: worker.principalId,
        leaseId: claimed!.envelope.leaseId,
      });

      // Create landed remote branch commit in repo
      const remoteBranch = buildGenerationBranchName(created.runId, implNode.id, 1);
      execFileSync('git', ['checkout', '-b', remoteBranch, baseSha], { cwd: dir, stdio: 'ignore' });
      writeFileSync(join(dir, 'src', 'a', 'remote.ts'), 'export const remoteOk = true;\n');
      execFileSync('git', ['add', 'src/a/remote.ts'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'remote impl'], { cwd: dir, stdio: 'ignore' });
      const remoteCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
      execFileSync('git', ['checkout', 'main'], { cwd: dir, stdio: 'ignore' });

      const doneIso = new Date().toISOString();
      hubDb
        .prepare(
          `update hub_worker_jobs
           set status = 'completed',
               writeback_commit_state = 'landed',
               writeback_target_ref = ?,
               writeback_old_oid = ?,
               writeback_new_oid = ?,
               result_json = ?,
               completed_at = ?,
               updated_at = ?
           where id = ?`,
        )
        .run(
          `refs/heads/${remoteBranch}`,
          baseSha,
          remoteCommit,
          JSON.stringify({ summary: 'Remote worker implemented feature', documentContent: '# Remote Summary' }),
          doneIso,
          doneIso,
          claimed!.jobId,
        );

      // Reconcile -> promotes delivery ref, marks node 1 passed, auto-runs node 2, Run completes passed!
      await runtime.reconcileRemoteWorkerJobs(created.runId);
      await runtime.waitForIdle(created.runId);

      const finalDetail = runtime.getTaskDetail(created.runId);
      expect(finalDetail.status).toBe('passed');
      expect(finalDetail.sourceCommit).toBe(remoteCommit);
      expect(finalDetail.nodes.map((n) => n.status)).toEqual(['passed', 'passed']);

      // Verify full-remote Run Diff covers initial_base_commit..source_commit!
      const diffSummary = runtime.getCodeDiffSummary({ runId: created.runId, scopeKind: 'run' });
      expect(diffSummary.files.some((f) => f.path === 'src/a/remote.ts')).toBe(true);
      expect(existsSync(join(dir, '.tekon'))).toBe(true);
      await runtime.shutdown();
    } finally {
      hubDb.close();
      projDb.close();
    }
  });

  it('supports PLACEMENT_BLOCKED reprobe via task.resume(attention) and parallel remote+local Fan-in merge', async () => {
    const dir = makeTempDir();
    const baseSha = initGitRepo(dir);
    const hubDb = openHubDatabase({ dbPath: join(dir, 'hub.sqlite'), skipHubLockCheck: true });
    const projDb = openTekonDatabase(join(dir, '.tekon', 'tekon.sqlite'));
    migrateDatabase(projDb);
    const wsDbId = getProjectWorkspaceDbId(projDb);

    try {
      const admin = createOwnerLocalPrincipal();
      const builtInRolesDir = join(import.meta.dirname, '..', '..', '..', '..', 'roles');
      const builtInWorkflowsDir = join(import.meta.dirname, '..', '..', '..', '..', 'workflows');
      const wfCtx = { repoPath: dir, builtInWorkflowsDir };

      // 1. Workflow pinned to a label with NO online worker yet -> PLACEMENT_BLOCKED:pin:...
      saveLinearWorkflow(wfCtx, {
        id: 'blocked-reprobe-wf',
        name: 'Blocked Reprobe WF',
        nodes: [
          {
            id: 'gpu-step',
            name: 'GPU Step',
            role: 'reviewer',
            workspace: 'none',
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            placement: { mode: 'pin', preferredLabels: ['gpu-special'] },
          },
        ],
      });

      const bridge = createHubBridge(hubDb, 'proj_1', wsDbId);
      const resolver = createProviderAdapterResolver({
        repoPath: dir,
        defaultDriver: 'mock',
        adapters: { mock: createMockAgentAdapter() },
      });
      const runtime = createWorkbenchRuntime({
        db: projDb,
        writeQueue: createWriteQueue(),
        repoPath: dir,
        builtInRolesDir,
        builtInWorkflowsDir,
        userHome: dir,
        discovery: makeStubDiscovery(),
        resolver,
        placementHubBridge: bridge,
      });

      const t1 = await runtime.createTask({
        mode: 'static',
        templateId: 'blocked-reprobe-wf',
        prompt: 'Need gpu-special worker',
      });
      await runtime.waitForIdle(t1.runId);
      const blockedView = runtime.getTaskDetail(t1.runId);
      expect(blockedView.status).toBe('paused');
      expect(blockedView.pauseReason).toBe('worker_attention');
      expect(blockedView.nodes[0]!.status).toBe('blocked');
      expect(blockedView.nodes[0]!.attentionMessage).toMatch(/^PLACEMENT_BLOCKED:pin:/);
      expect(runtime.listExternalTasks(t1.runId)).toHaveLength(0);

      // Bring matching worker online & reprobe via resumeTask({ resumeMode: 'attention', expectedDecisionVersion })!
      const enroll = createWorkerEnrollment(hubDb, {
        label: 'gpu-worker',
        projectIds: ['proj_1'],
        trustZone: 'local-trusted',
        issuer: admin,
      });
      const { worker } = redeemWorkerEnrollment(hubDb, {
        code: enroll.enrollmentCode,
        name: 'gpu-box',
        hostname: 'gpu-box',
        os: process.platform,
        arch: process.arch,
        capabilities: {
          executors: ['mock'],
          models: {},
          tools: ['git'],
          capabilities: [],
          hasGui: false,
          computerUse: false,
          labels: ['gpu-special'],
          protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
        },
        policySummary: {
          allowedExecutors: ['mock'],
          readOnly: false,
          sandboxMode: 'host-process',
          maxConcurrency: 2,
          allowedProjectCount: 1,
          allowsAllProjects: false,
        },
        userHome: dir,
      });

      await runtime.resumeTask(t1.runId, {
        resumeMode: 'attention',
        expectedDecisionVersion: blockedView.decisionVersion,
      });
      await runtime.waitForIdle(t1.runId);
      const afterReprobe = runtime.getTaskDetail(t1.runId);
      expect(afterReprobe.nodes[0]!.activeWorkerJobId).toBeTruthy();
      expect(afterReprobe.nodes[0]!.resolvedWorkerId).toBe(worker.id);

      // 2. Parallel remote + local writable nodes with disjoint writeScope + downstream Fan-in merge node!
      saveLinearWorkflow(wfCtx, {
        id: 'parallel-fanin-wf',
        name: 'Parallel Fan-In WF',
        nodes: [
          {
            id: 'branch-a',
            name: 'Remote Branch A',
            role: 'coder',
            workspace: 'worktree',
            writeScope: ['src/a/**'],
            dependsOn: [],
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            placement: { mode: 'pin', workerId: worker.id },
          },
          {
            id: 'branch-b',
            name: 'Local Branch B',
            role: 'coder',
            workspace: 'worktree',
            writeScope: ['src/b/**'],
            dependsOn: [],
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            placement: { mode: 'local' },
          },
          {
            id: 'fanin-merge',
            name: 'Fan-in Merge Review',
            role: 'reviewer',
            workspace: 'none',
            dependsOn: ['branch-a', 'branch-b'],
            merge: true,
            overrideDriver: 'mock',
            overrideModel: 'mock-default',
            placement: { mode: 'local' },
          },
        ],
      });

      const t2 = await runtime.createTask({
        mode: 'static',
        templateId: 'parallel-fanin-wf',
        prompt: 'Parallel remote + local branches merged by Fan-in',
      });
      await runtime.waitForIdle(t2.runId);

      const midView = runtime.getTaskDetail(t2.runId);
      const nodeA = midView.nodes.find((n) => n.id.endsWith('_branch-a'))!;
      const nodeB = midView.nodes.find((n) => n.id.endsWith('_branch-b'))!;
      expect(nodeA.activeWorkerJobId).toBeTruthy();
      expect(nodeB.status).toBe('passed');

      // Complete remote node A with a commit on its branch
      const remoteBranchA = buildGenerationBranchName(t2.runId, nodeA.id, 1);
      execFileSync('git', ['checkout', '-b', remoteBranchA, baseSha], { cwd: dir, stdio: 'ignore' });
      writeFileSync(join(dir, 'src', 'a', 'fanin.ts'), 'export const faninA = true;\n');
      execFileSync('git', ['add', 'src/a/fanin.ts'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'remote branch a'], { cwd: dir, stdio: 'ignore' });
      const commitA = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
      execFileSync('git', ['checkout', 'main'], { cwd: dir, stdio: 'ignore' });

      const doneIso = new Date().toISOString();
      hubDb
        .prepare(
          `update hub_worker_jobs
           set status = 'completed',
               writeback_commit_state = 'landed',
               writeback_target_ref = ?,
               writeback_old_oid = ?,
               writeback_new_oid = ?,
               result_json = ?,
               completed_at = ?,
               updated_at = ?
           where id = ?`,
        )
        .run(
          `refs/heads/${remoteBranchA}`,
          baseSha,
          commitA,
          JSON.stringify({ summary: 'Branch A done' }),
          doneIso,
          doneIso,
          nodeA.activeWorkerJobId,
        );

      await runtime.reconcileRemoteWorkerJobs(t2.runId);
      await runtime.waitForIdle(t2.runId);

      const finalT2 = runtime.getTaskDetail(t2.runId);
      expect(finalT2.status).toBe('passed');
      expect(finalT2.nodes.every((n) => n.status === 'passed')).toBe(true);
      const diffT2 = runtime.getCodeDiffSummary({ runId: t2.runId, scopeKind: 'run' });
      expect(diffT2.files.some((f) => f.path === 'src/a/fanin.ts')).toBe(true);
      expect(diffT2.diffState).toBe('ready');
      expect(diffT2.hasUnmergedRemoteBranches).toBe(false);
      await runtime.shutdown();
    } finally {
      hubDb.close();
      projDb.close();
    }
  });

  it('verifies R2 hardenings: interactive --no-deref CAS, strict branch whitelist, trailing-commit merge rejection, idempotent deterministic artifacts & global->project role placement inheritance', async () => {
    const dir = makeTempDir('tekon-r2-harden-');
    const baseSha = initGitRepo(dir);

    // 1. Strict target branch whitelist (B-MF-26)
    expect(isValidWritebackTargetBranch('tekon-gen/run_1/node_1/g1')).toBe(true);
    expect(isValidWritebackTargetBranch('tekon-gen/run_1/node_1/g2')).toBe(true);
    expect(isValidWritebackTargetBranch('tekon-gen/r/a b/g1')).toBe(false);
    expect(isValidWritebackTargetBranch('tekon/r/a+b')).toBe(false);
    expect(isValidWritebackTargetBranch('tekon-gen/r/n/g0')).toBe(false);

    // 2. Interactive --no-deref CAS rejects symref under Git lock & succeeds on direct ref (B-MF-17)
    execFileSync('git', ['checkout', '-b', 'branch-direct'], { cwd: dir, stdio: 'ignore' });
    writeFileSync(join(dir, 'src', 'x.ts'), 'export const x = 1;\n');
    execFileSync('git', ['add', 'src/x.ts'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'direct commit'], { cwd: dir, stdio: 'ignore' });
    const commitX = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    execFileSync('git', ['checkout', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['symbolic-ref', 'refs/heads/sym-target', 'refs/heads/main'], { cwd: dir, stdio: 'ignore' });

    await expect(
      executeGitUpdateRefCasInteractiveLocked(dir, {
        ref: 'refs/heads/sym-target',
        newOid: commitX,
        expectedOldOid: baseSha,
      }),
    ).rejects.toThrow(/DIRECT_REF_IS_SYMREF/u);

    await executeGitUpdateRefCasInteractiveLocked(dir, {
      ref: 'refs/heads/direct-ok',
      newOid: commitX,
      expectedOldOid: null,
    });
    expect(execFileSync('git', ['rev-parse', 'refs/heads/direct-ok'], { cwd: dir, encoding: 'utf8' }).trim()).toBe(commitX);

    // 3. verifyOrderedMergePrefix accepts exact 2-parent --no-ff merge & rejects single-parent FF or trailing commits (B4-MF-16)
    execFileSync('git', ['checkout', '-b', 'merge-ok-x', baseSha], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['merge', '--no-ff', '-m', 'merge commitX', commitX], { cwd: dir, stdio: 'ignore' });
    const mergeOkX = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    writeFileSync(join(dir, 'src', 'extra.ts'), 'export const extra = 2;\n');
    execFileSync('git', ['add', 'src/extra.ts'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'unexpected trailing commit'], { cwd: dir, stdio: 'ignore' });
    const commitExtra = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    execFileSync('git', ['checkout', 'main'], { cwd: dir, stdio: 'ignore' });

    expect(
      verifyOrderedMergePrefix(dir, { baseSha, headSha: commitX, orderedBranchShas: [commitX] }).ok,
    ).toBe(false);
    expect(
      verifyOrderedMergePrefix(dir, { baseSha, headSha: mergeOkX, orderedBranchShas: [commitX] }).ok,
    ).toBe(true);
    expect(
      verifyOrderedMergePrefix(dir, { baseSha, headSha: commitExtra, orderedBranchShas: [commitX] }).ok,
    ).toBe(false);

    // 4. Deterministic ArtifactStore idempotent replay without allocating duplicate version (B-MF-23)
    mkdirSync(join(dir, '.tekon'), { recursive: true });
    const db = openTekonDatabase({ filename: join(dir, '.tekon', 'tekon.sqlite') });
    migrateDatabase(db);
    try {
      const now = new Date().toISOString();
      db.prepare(`insert into projects (id, name, repo_path, created_at) values ('p1', 'p1', ?, ?)`).run(dir, now);
      db.prepare(`insert into demands (id, title, body, created_at) values ('d1', 'd', 'c', ?)`).run(now);
      db.prepare(`insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at) values ('run_art', 'p1', 'd1', 'running', ?, ?)`).run(now, now);
      db.prepare(`insert into nodes (id, run_id, role, status, gates, dependencies, created_at, updated_at) values ('n1', 'run_art', 'coder', 'running', '[]', '[]', ?, ?)`).run(now, now);
      const repos = createRepositories(db, createWriteQueue());
      const store = createArtifactStore({ repoPath: dir, repositories: repos, db });
      const first = await store.writeArtifact({
        id: 'artifact_det_1',
        runId: 'run_art',
        nodeId: 'n1',
        type: 'spec',
        docKey: 'spec',
        content: '# Spec v1\n',
        summary: 'Spec v1',
      });
      const replay = await store.writeArtifact({
        id: 'artifact_det_1',
        runId: 'run_art',
        nodeId: 'n1',
        type: 'spec',
        docKey: 'spec',
        content: '# Spec v1\n',
        summary: 'Spec v1',
      });
      expect(replay.id).toBe(first.id);
      expect(replay.version).toBe(first.version);
      await expect(
        store.writeArtifact({
          id: 'artifact_det_1',
          runId: 'run_art',
          nodeId: 'n1',
          type: 'spec',
          docKey: 'spec',
          content: '# Different content\n',
          summary: 'Conflict',
        }),
      ).rejects.toThrow(/ARTIFACT_ID_CONFLICT/u);
    } finally {
      db.close();
    }

    // 5. Global role -> first project override preserves global placement (C-MF-17)
    const fakeHome = makeTempDir('tekon-r2-role-home-');
    const builtInRolesDir = join(import.meta.dirname, '..', '..', '..', '..', 'roles');
    const builtInWorkflowsDir = join(import.meta.dirname, '..', '..', '..', '..', 'workflows');
    saveRoleConfig(
      { repoPath: dir, builtInRolesDir, builtInWorkflowsDir, userHome: fakeHome },
      {
        id: 'global-pinned-role',
        name: 'Global Pinned',
        driver: 'mock',
        model: 'mock-default',
        effort: 'medium',
        systemPrompt: 'Global prompt',
        placement: { mode: 'pin', targetOs: 'linux', preferredLabels: ['gpu'] },
        scope: 'global',
      },
    );
    saveRoleConfig(
      { repoPath: dir, builtInRolesDir, builtInWorkflowsDir, userHome: fakeHome },
      {
        id: 'global-pinned-role',
        name: 'Project Renamed',
        driver: 'mock',
        model: 'mock-default',
        effort: 'medium',
        systemPrompt: 'Project prompt',
        scope: 'project',
      },
    );
    const loaded = loadRole({
      role: 'global-pinned-role',
      repoPath: dir,
      builtInRolesDir,
      userHome: fakeHome,
    });
    expect(loaded.agent.placement).toEqual({
      mode: 'pin',
      targetOs: 'linux',
      preferredLabels: ['gpu'],
    });

    // 6. R3 P0 regressions: async tx rejection, readonly deferred read, SQLite auto-rollback poison,
    //    exact parent-chain merge prefix (rejecting unplanned prefix commit), and buildGenerationBranchName strict segments!
    const r3DbPath = join(makeTempDir('tekon-r3-db-'), 'r3.sqlite');
    const r3Db = openTekonDatabase({ filename: r3DbPath });
    migrateDatabase(r3Db);
    try {
      const nowR3 = new Date().toISOString();
      r3Db.prepare(`insert into projects (id, name, repo_path, created_at) values ('p3', 'p3', ?, ?)`).run(dir, nowR3);
      r3Db.prepare(`insert into demands (id, title, body, created_at) values ('d3', 'd3', 'b3', ?)`).run(nowR3);
      r3Db.prepare(`insert into workflow_instances (id, project_id, demand_id, status, created_at, updated_at) values ('run_r3', 'p3', 'd3', 'running', ?, ?)`).run(nowR3, nowR3);
      // Async callback MUST throw ASYNC_TRANSACTION_FORBIDDEN & roll back writes!
      expect(() =>
        r3Db.transaction(async () => {
          r3Db.prepare(`update workflow_instances set status = 'failed' where id = 'run_r3'`).run();
        })(),
      ).toThrow(/ASYNC_TRANSACTION_FORBIDDEN/u);
      const afterAsync = r3Db.prepare(`select status from workflow_instances where id = 'run_r3'`).get() as { status: string };
      expect(afterAsync.status).toBe('running');
      // Readonly connection MUST support deferred consistent read transaction!
      const roDb = openTekonDatabase({ filename: r3DbPath, readonly: true, fileMustExist: true });
      try {
        const roStatus = roDb.transaction(() =>
          (roDb.prepare(`select status from workflow_instances where id = 'run_r3'`).get() as { status: string }).status,
        ).deferred();
        expect(roStatus).toBe('running');
      } finally {
        roDb.close();
      }
    } finally {
      r3Db.close();
    }

    // Strict single-segment buildGenerationBranchName rejects embedded '/'
    expect(() => buildGenerationBranchName('run_1', 'a/b', 1)).toThrow(/INVALID_NODE_ID_SEGMENT/u);

    // verifyOrderedMergePrefix rejects unplanned prefix commit (B3-MF-18: baseSha -> commitX -> commitExtra, expecting only [commitExtra]!)
    // Actually commitExtra has commitX as ancestor along fast-forward chain of commitExtra; test true unrelated branch merge:
    execFileSync('git', ['checkout', '-b', 'unrelated-prefix', baseSha], { cwd: dir, stdio: 'ignore' });
    writeFileSync(join(dir, 'src', 'unplanned.ts'), 'export const u = 1;\n');
    execFileSync('git', ['add', 'src/unplanned.ts'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'unplanned prefix commit'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['merge', '--no-ff', commitX, '-m', 'merge branch-direct after unplanned'], { cwd: dir, stdio: 'ignore' });
    const badMergeHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    execFileSync('git', ['checkout', 'main'], { cwd: dir, stdio: 'ignore' });
    expect(
      verifyOrderedMergePrefix(dir, { baseSha, headSha: badMergeHead, orderedBranchShas: [commitX] }).ok,
    ).toBe(false);
  });
});
