import {
  type AuditEvent,
  auditEventSchema,
  type Artifact,
  type ArtifactType,
  artifactSchema,
  type DeliveryPullRequest,
  deliveryPullRequestSchema,
  type Demand,
  demandSchema,
  type GateResult,
  type GateStatus,
  gateResultSchema,
  type HumanDecision,
  humanDecisionSchema,
  type Node,
  type NodeInput,
  nodeSchema,
  type NodeStatus,
  type Phase,
  phaseSchema,
  type Project,
  projectSchema,
  type RoleRun,
  roleRunSchema,
  type RunProviderConfig,
  runProviderConfigSchema,
  type WorkflowInstance,
  type WorkflowInstanceInput,
  type WorkflowStatus,
  workflowInstanceSchema,
} from '../types/domain.js';
import { type WorktreeLease, worktreeLeaseSchema } from '../types/config.js';
import { createAdmissionStore, type AdmissionStore } from './admission-store.js';
import type { TekonDatabase } from './connection.js';
import { createWriteQueue, type WriteQueue } from './write-queue.js';
import {
  reserveRunBudgetSlot,
  settleRunBudgetEvent,
  type ReserveRunBudgetInput,
  type ReserveRunBudgetResult,
  type SettleRunBudgetInput,
  type SettleRunBudgetResult,
} from '../workflow/run-budget.js';

type NodeRow = {
  id: string;
  run_id: string;
  phase_id: string | null;
  role: Node['role'];
  prompt: string | null;
  workspace: Node['workspace'];
  status: Node['status'];
  inputs: string;
  outputs: string;
  gates: string;
  dependencies: string;
  node_order: number;
  created_at: string;
  updated_at: string;
};

type GateResultRow = {
  id: string;
  run_id: string;
  node_id: string;
  gate_type: GateResult['gateType'];
  gate_key: string | null;
  status: GateResult['status'];
  output_path: string | null;
  duration_ms: number;
  retries: number;
  fix_attempt_id: string | null;
  failure_classification: string | null;
  created_at: string;
};

type WorkflowInstanceRow = {
  id: string;
  project_id: string;
  demand_id: string;
  status: WorkflowInstance['status'];
  kind: WorkflowInstance['kind'];
  allow_dirty_base: number | null;
  plan_snapshot?: string | null;
  plan_digest?: string | null;
  current_node_id: string | null;
  created_at: string;
  updated_at: string;
};

type PhaseRow = {
  id: string;
  run_id: string;
  name: string;
  status: Phase['status'];
  phase_order: number;
  created_at: string;
  updated_at: string;
};

type AuditEventRow = {
  id: string;
  run_id: string;
  type: string;
  payload: string;
  principal_id?: string | null;
  principal_kind?: string | null;
  prev_hash: string | null;
  hash: string;
  created_at: string;
};

type RoleRunRow = {
  id: string;
  run_id: string;
  node_id: string;
  role: RoleRun['role'];
  status: RoleRun['status'];
  started_at: string;
  completed_at: string | null;
  interrupted_at: string | null;
};

type ArtifactRow = {
  id: string;
  run_id: string;
  node_id: string;
  type: Artifact['type'];
  version: number;
  path: string;
  sha256: string;
  size_bytes: number;
  summary: string | null;
  doc_key?: string | null;
  title?: string | null;
  pinned?: number | null;
  archived?: number | null;
  created_at: string;
};

type HumanDecisionRow = {
  id: string;
  run_id: string;
  node_id: string;
  gate_result_id: string | null;
  status: HumanDecision['status'];
  actor: string | null;
  note: string | null;
  request_note?: string | null;
  created_at: string;
  decided_at: string | null;
};

type WorktreeLeaseRow = {
  id: string;
  run_id: string;
  node_id: string;
  role: WorktreeLease['role'];
  repo_path: string;
  worktree_path: string;
  branch_name: string;
  base_head: string | null;
  created_at: string;
  released_at: string | null;
};

type DeliveryPullRequestRow = {
  id: string;
  run_id: string;
  branch: string;
  base_branch: string;
  title: string;
  body_path: string | null;
  remote_name: string | null;
  remote_url: string | null;
  status: DeliveryPullRequest['status'];
  pr_url: string | null;
  approved_by: string | null;
  approved_at: string | null;
  branch_pushed_at: string | null;
  pr_created_at: string | null;
  failure_stage: string | null;
  last_error: string | null;
  attempt_count: number;
  created_at: string;
  updated_at: string;
};

type RunProviderConfigRow = {
  run_id: string;
  provider: RunProviderConfig['provider'];
  config_summary: string;
  created_at: string;
};

export interface RecoverableRun {
  runId: string;
  nodeId: string;
  role: Node['role'];
  interruptedRoleRunId: string | null;
}

export interface TekonRepositories {
  createDemand(demand: Demand): Promise<Demand>;
  getDemand(demandId: string): Promise<Demand | null>;
  createProject(project: Project): Promise<Project>;
  getProject(projectId: string): Promise<Project | null>;
  createWorkflowInstance(
    instance: WorkflowInstanceInput,
  ): Promise<WorkflowInstance>;
  getWorkflowInstance(runId: string): Promise<WorkflowInstance | null>;
  recordRunProviderConfig(
    config: RunProviderConfig,
  ): Promise<RunProviderConfig>;
  getRunProviderConfig(runId: string): Promise<RunProviderConfig | null>;
  /**
   * PD-05：--rebind 在一个事务内替换冻结绑定（plan_snapshot/plan_digest、
   * run_provider_configs）并重写非终态节点的物化门禁。终态运行或存在活跃
   * 作业时拒绝写入（applied=false 并带 reason）；运行不存在时抛错。
   */
  applyRunRebind(input: {
    runId: string;
    planSnapshot: string;
    planDigest: string;
    provider: RunProviderConfig;
    nodeGates: Array<{ nodeId: string; gates: Node['gates'] }>;
    /** 零差异重绑定：仍跑终态/活跃作业守卫，但跳过实际写入。 */
    unchanged: boolean;
  }): Promise<{ applied: boolean; reason?: 'terminal' | 'active-job' }>;
  updateWorkflowInstanceStatus(
    runId: string,
    status: WorkflowStatus,
    currentNodeId?: string | null,
  ): Promise<WorkflowInstance | null>;
  /**
   * Guarded status write: applies only when the run is NOT already terminal
   * (passed/failed/cancelled). Used by interrupt/abort recovery so a stale or
   * fenced executor can never revert a terminal run to a non-terminal status
   * (terminal-state monotonicity). Returns the current row regardless.
   */
  updateWorkflowInstanceStatusIfActive(
    runId: string,
    status: WorkflowStatus,
    currentNodeId?: string | null,
  ): Promise<WorkflowInstance | null>;
  casWorkflowInstanceStatus(
    runId: string,
    expectedFrom: WorkflowStatus,
    to: WorkflowStatus,
    currentNodeId?: string | null,
  ): Promise<{ changed: boolean; workflow: WorkflowInstance | null }>;
  createPhase(phase: Phase): Promise<Phase>;
  listPhases(runId: string): Promise<Phase[]>;
  createNode(node: NodeInput): Promise<Node>;
  getNode(nodeId: string): Promise<Node | null>;
  listNodes(runId: string): Promise<Node[]>;
  hasPendingWriteback?(runId: string): Promise<boolean>;
  reserveRunBudget?(input: ReserveRunBudgetInput): ReserveRunBudgetResult;
  settleRunBudget?(input: SettleRunBudgetInput): SettleRunBudgetResult;
  transitionNode(nodeId: string, status: NodeStatus): Promise<void>;
  recordGateResult(gateResult: GateResult): Promise<GateResult>;
  updateGateResultStatus(
    gateResultId: string,
    patch: { status: GateStatus; failureClassification?: string | null },
  ): Promise<GateResult | null>;
  listGateResults(runId: string): Promise<GateResult[]>;
  appendAuditEvent(event: AuditEvent): Promise<AuditEvent>;
  listAuditEvents(runId: string): Promise<AuditEvent[]>;
  recordArtifact(artifact: Artifact): Promise<Artifact>;
  listArtifacts(
    runId: string,
    nodeId?: string,
    type?: ArtifactType,
  ): Promise<Artifact[]>;
  createHumanDecision(decision: HumanDecision): Promise<HumanDecision>;
  updateHumanDecision(
    decisionId: string,
    patch: Pick<HumanDecision, 'status' | 'actor' | 'note' | 'decidedAt'>,
    /**
     * Optional CAS guard: when provided, the update only applies if the row's
     * current status equals `expectedStatus`. A mismatch (concurrent decision
     * already flipped it) returns null without writing — makes approve/reject
     * idempotent under a concurrent double-submit (no duplicate audit / node
     * transitions). Omitted → unconditional update (legacy CLI path).
     */
    expectedStatus?: HumanDecision['status'],
  ): Promise<HumanDecision | null>;
  getHumanDecision(decisionId: string): Promise<HumanDecision | null>;
  listHumanDecisions(runId: string): Promise<HumanDecision[]>;
  recordWorktreeLease(lease: WorktreeLease): Promise<WorktreeLease>;
  releaseWorktreeLease(
    leaseId: string,
    releasedAt: string,
  ): Promise<WorktreeLease | null>;
  /** CD-09 MF-R1：同节点再执行时重新激活已释放的合成租约（清 releasedAt）。 */
  reactivateWorktreeLease(leaseId: string): Promise<WorktreeLease | null>;
  getWorktreeLease(leaseId: string): Promise<WorktreeLease | null>;
  listWorktreeLeases(runId: string): Promise<WorktreeLease[]>;
  upsertDeliveryPullRequest(
    delivery: DeliveryPullRequest,
  ): Promise<DeliveryPullRequest>;
  getDeliveryPullRequest(runId: string): Promise<DeliveryPullRequest | null>;
  markDeliveryPullRequestCreated(input: {
    runId: string;
    prUrl: string;
    remoteName?: string | null;
    remoteUrl?: string | null;
    createdAt: string;
  }): Promise<DeliveryPullRequest | null>;
  markDeliveryPullRequestFailed(input: {
    runId: string;
    failureStage: string;
    lastError: string;
    failedAt: string;
  }): Promise<DeliveryPullRequest | null>;
  createRoleRun(roleRun: RoleRun): Promise<RoleRun>;
  getRoleRun(roleRunId: string): Promise<RoleRun | null>;
  markRoleRunCompleted(input: {
    roleRunId: string;
    completedAt: string;
  }): Promise<RoleRun | null>;
  markRoleRunInterrupted(input: {
    roleRunId: string;
    interruptedAt: string;
  }): Promise<RoleRun | null>;
  getLatestRoleRunForNode(
    runId: string,
    nodeId: string,
  ): Promise<RoleRun | null>;
  findRecoverableRun(runId?: string): Promise<RecoverableRun | null>;
  getDatabase(): TekonDatabase;
  getWriteQueue(): WriteQueue;
  admissionStore: AdmissionStore;
  mustGetWorkflow(runId: string): Promise<WorkflowInstance>;
}

export function createRepositories(
  db: TekonDatabase,
  writeQueue: WriteQueue = createWriteQueue({
    isClosed: () => db.isClosed?.() ?? false,
  }),
): TekonRepositories {
  const now = () => new Date().toISOString();

  return {
    async createDemand(input) {
      const demand = demandSchema.parse(input);
      return writeQueue.enqueue(() => {
        db.prepare(
          `insert into demands (id, title, body, source, created_at)
           values (@id, @title, @body, @source, @createdAt)`,
        ).run({ ...demand, source: demand.source ?? null });
        return demand;
      });
    },

    async getDemand(demandId) {
      const row = db
        .prepare('select * from demands where id = ?')
        .get(demandId) as
        | {
            id: string;
            title: string;
            body: string;
            source: string | null;
            created_at: string;
          }
        | undefined;
      return row
        ? demandSchema.parse({
            id: row.id,
            title: row.title,
            body: row.body,
            source: row.source ?? undefined,
            createdAt: row.created_at,
          })
        : null;
    },

    async createProject(input) {
      const project = projectSchema.parse(input);
      return writeQueue.enqueue(() => {
        db.prepare(
          `insert into projects (id, name, repo_path, created_at)
           values (@id, @name, @repoPath, @createdAt)`,
        ).run(project);
        return project;
      });
    },

    async getProject(projectId) {
      const row = db
        .prepare('select * from projects where id = ?')
        .get(projectId) as
        | {
            id: string;
            name: string;
            repo_path: string;
            created_at: string;
          }
        | undefined;
      return row
        ? projectSchema.parse({
            id: row.id,
            name: row.name,
            repoPath: row.repo_path,
            createdAt: row.created_at,
          })
        : null;
    },

    async createWorkflowInstance(input) {
      const instance = workflowInstanceSchema.parse(input);
      return writeQueue.enqueue(() => {
        db.prepare(
          `insert into workflow_instances (
             id, project_id, demand_id, status, kind, allow_dirty_base, plan_snapshot, plan_digest, current_node_id, created_at, updated_at
           ) values (@id, @projectId, @demandId, @status, @kind, @allowDirtyBase, @planSnapshot, @planDigest, @currentNodeId, @createdAt, @updatedAt)`,
        ).run({
          ...instance,
          allowDirtyBase: instance.allowDirtyBase ? 1 : 0,
          planSnapshot: instance.planSnapshot ?? null,
          planDigest: instance.planDigest ?? null,
          currentNodeId: instance.currentNodeId ?? null,
        });
        return instance;
      });
    },

    async getWorkflowInstance(runId) {
      const row = db
        .prepare('select * from workflow_instances where id = ?')
        .get(runId) as WorkflowInstanceRow | undefined;
      return row ? mapWorkflowInstance(row) : null;
    },

    async recordRunProviderConfig(input) {
      const config = runProviderConfigSchema.parse(input);
      return writeQueue.enqueue(() => {
        db.prepare(
          `insert into run_provider_configs (
             run_id, provider, config_summary, created_at
           ) values (
             @runId, @provider, @configSummary, @createdAt
           )
           on conflict(run_id) do update set
             provider = excluded.provider,
             config_summary = excluded.config_summary,
             created_at = excluded.created_at`,
        ).run(toRunProviderConfigParams(config));
        return config;
      });
    },

    async getRunProviderConfig(runId) {
      const row = db
        .prepare('select * from run_provider_configs where run_id = ?')
        .get(runId) as RunProviderConfigRow | undefined;
      return row ? mapRunProviderConfig(row) : null;
    },

    async applyRunRebind(input) {
      return writeQueue.enqueue(() => {
        const txn = db.transaction(() => {
          const current = db
            .prepare(
              'select status from workflow_instances where id = ?',
            )
            .get(input.runId) as { status: WorkflowStatus } | undefined;
          if (!current) {
            throw new Error(
              `workflow instance not found: ${input.runId}`,
            );
          }
          if (
            current.status === 'passed' ||
            current.status === 'failed' ||
            current.status === 'cancelled'
          ) {
            return { applied: false as const, reason: 'terminal' as const };
          }
          // 事务内复查活跃作业，消除 service 前置检查与本事务之间的
          // TOCTOU 窗口：resume 作业可能在间隙被认领并按旧计划载入内存，
          // 此时换绑定会让两个执行方按不同身份操作同一运行。与
          // session-store 的活跃判定同形（同 kind/状态集合，同库连接可见
          // 已提交的 jobs 行）。
          const activeJob = db
            .prepare(
              `select 1 from jobs j
                 join sessions s on s.id = j.session_id
                where s.run_id = ?
                  and j.kind in ('workflow-run', 'workflow-resume', 'goal-run')
                  and j.status in ('queued', 'running', 'paused', 'cancelling')
                limit 1`,
            )
            .get(input.runId);
          if (activeJob) {
            return { applied: false as const, reason: 'active-job' as const };
          }
          // 零差异：安全守卫已跑完，绑定身份未变，跳过全部写入。
          if (input.unchanged) {
            return { applied: true as const };
          }
          db.prepare(
            `update workflow_instances
               set plan_snapshot = ?, plan_digest = ?, updated_at = ?
             where id = ?`,
          ).run(input.planSnapshot, input.planDigest, now(), input.runId);
          db.prepare(
            `insert into run_provider_configs (
               run_id, provider, config_summary, created_at
             ) values (@runId, @provider, @configSummary, @createdAt)
             on conflict(run_id) do update set
               provider = excluded.provider,
               config_summary = excluded.config_summary,
               created_at = excluded.created_at`,
          ).run(toRunProviderConfigParams(input.provider));
          const updateNodeGates = db.prepare(
            'update nodes set gates = ?, updated_at = ? where id = ? and run_id = ?',
          );
          const timestamp = now();
          for (const entry of input.nodeGates) {
            updateNodeGates.run(
              JSON.stringify(entry.gates),
              timestamp,
              entry.nodeId,
              input.runId,
            );
          }
          return { applied: true as const };
        });
        // immediate：先获取写锁再读，跨进程并发下把 BUSY_SNAPSHOT 硬失败
        // 变为写锁排队（与 admission-store 的事务模式对齐）。
        return txn.immediate();
      });
    },

    async updateWorkflowInstanceStatus(runId, status, currentNodeId) {
      return writeQueue.enqueue(() => {
        if (currentNodeId === undefined) {
          db.prepare(
            'update workflow_instances set status = ?, updated_at = ? where id = ?',
          ).run(status, now(), runId);
        } else {
          db.prepare(
            `update workflow_instances
             set status = ?, current_node_id = ?, updated_at = ?
             where id = ?`,
          ).run(status, currentNodeId, now(), runId);
        }

        const row = db
          .prepare('select * from workflow_instances where id = ?')
          .get(runId) as WorkflowInstanceRow | undefined;
        return row ? mapWorkflowInstance(row) : null;
      });
    },

    async updateWorkflowInstanceStatusIfActive(runId, status, currentNodeId) {
      return writeQueue.enqueue(() => {
        // Terminal-state & budget_exceeded monotonicity guard: never overwrite terminal
        // states OR a `budget_exceeded` pause from a stale/fenced interrupt write.
        if (currentNodeId === undefined) {
          db.prepare(
            `update workflow_instances
             set status = @status, updated_at = @now
             where id = @runId
               and status not in ('passed', 'failed', 'cancelled')
               and coalesce(pause_reason, '') != 'budget_exceeded'`,
          ).run({ status, now: now(), runId });
        } else {
          db.prepare(
            `update workflow_instances
             set status = @status, current_node_id = @nodeId, updated_at = @now
             where id = @runId
               and status not in ('passed', 'failed', 'cancelled')
               and coalesce(pause_reason, '') != 'budget_exceeded'`,
          ).run({ status, nodeId: currentNodeId, now: now(), runId });
        }

        const row = db
          .prepare('select * from workflow_instances where id = ?')
          .get(runId) as WorkflowInstanceRow | undefined;
        return row ? mapWorkflowInstance(row) : null;
      });
    },

    async casWorkflowInstanceStatus(runId, expectedFrom, to, currentNodeId) {
      return writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          if (to === 'cancelled') {
            const lockedNode = db
              .prepare(
                `select 1 as locked from nodes where run_id = ? and pending_writeback_job_id is not null limit 1`,
              )
              .get(runId) as { locked: number } | undefined;
            const lockedExt = db
              .prepare(
                `select 1 as locked from external_tasks where run_id = ? and pending_writeback_job_id is not null limit 1`,
              )
              .get(runId) as { locked: number } | undefined;
            if (lockedNode || lockedExt) {
              throw new Error(
                `WRITEBACK_COMMIT_PENDING: 运行 '${runId}' 正有节点执行远端代码回写提交，请待回写收敛后再取消。`,
              );
            }
          }
          // Never let ordinary CAS transitions overwrite a budget_exceeded pause unless explicitly cancelling!
          const budgetGuardSql =
            to !== 'cancelled' ? " and coalesce(pause_reason, '') != 'budget_exceeded'" : '';
          const result =
            currentNodeId === undefined
              ? db
                  .prepare(
                    `update workflow_instances
                     set status = @to, updated_at = @now
                     where id = @runId and status = @expectedFrom${budgetGuardSql}`,
                  )
                  .run({ to, now: now(), runId, expectedFrom })
              : db
                  .prepare(
                    `update workflow_instances
                     set status = @to, current_node_id = @nodeId, updated_at = @now
                     where id = @runId and status = @expectedFrom${budgetGuardSql}`,
                  )
                  .run({ to, nodeId: currentNodeId, now: now(), runId, expectedFrom });

          const row = db
            .prepare('select * from workflow_instances where id = ?')
            .get(runId) as WorkflowInstanceRow | undefined;
          return {
            changed: result.changes === 1,
            workflow: row ? mapWorkflowInstance(row) : null,
          };
        });
        return tx.immediate();
      });
    },

    async createPhase(input) {
      const phase = phaseSchema.parse(input);
      return writeQueue.enqueue(() => {
        db.prepare(
          `insert into phases (
             id, run_id, name, status, phase_order, created_at, updated_at
           ) values (
             @id, @runId, @name, @status, @order, @createdAt, @updatedAt
           )`,
        ).run(phase);
        return phase;
      });
    },

    async listPhases(runId) {
      return (
        db
          .prepare(
            'select * from phases where run_id = ? order by phase_order, id',
          )
          .all(runId) as PhaseRow[]
      ).map(mapPhase);
    },

    async createNode(input) {
      const node = nodeSchema.parse(input);
      return writeQueue.enqueue(() => {
        db.prepare(
          `insert into nodes (
             id, run_id, phase_id, role, prompt, workspace, status, inputs, outputs, gates, dependencies, node_order, created_at, updated_at
           ) values (
             @id, @runId, @phaseId, @role, @prompt, @workspace, @status, @inputs, @outputs, @gates, @dependencies, @nodeOrder, @createdAt, @updatedAt
           )`,
        ).run({
          ...node,
          phaseId: node.phaseId ?? null,
          prompt: node.prompt ?? null,
          inputs: JSON.stringify(node.inputs),
          outputs: JSON.stringify(node.outputs),
          gates: JSON.stringify(node.gates),
          dependencies: JSON.stringify(node.dependencies),
          nodeOrder: node.order,
        });
        return node;
      });
    },

    async getNode(nodeId) {
      const row = db.prepare('select * from nodes where id = ?').get(nodeId) as
        | NodeRow
        | undefined;
      return row ? mapNode(row) : null;
    },

    async listNodes(runId) {
      const rows = db
        .prepare(
          `select n.*
           from nodes n
           left join phases p on p.id = n.phase_id
           where n.run_id = ?
           order by coalesce(p.phase_order, 999999), n.node_order, n.created_at, n.id`,
        )
        .all(runId) as NodeRow[];
      return rows.map(mapNode);
    },

    async hasPendingWriteback(runId) {
      const nodeRow = db
        .prepare(
          `select 1 as locked from nodes where run_id = ? and pending_writeback_job_id is not null limit 1`,
        )
        .get(runId) as { locked: number } | undefined;
      if (nodeRow) return true;
      const extRow = db
        .prepare(
          `select 1 as locked from external_tasks where run_id = ? and pending_writeback_job_id is not null limit 1`,
        )
        .get(runId) as { locked: number } | undefined;
      return Boolean(extRow);
    },

    reserveRunBudget(input) {
      return reserveRunBudgetSlot(db, input);
    },

    settleRunBudget(input) {
      return settleRunBudgetEvent(db, input);
    },

    async transitionNode(nodeId, status) {
      return writeQueue.enqueue(() => {
        db.prepare(
          'update nodes set status = ?, updated_at = ? where id = ?',
        ).run(status, now(), nodeId);
      });
    },

    async recordGateResult(input) {
      const gateResult = gateResultSchema.parse(input);
      return writeQueue.enqueue(() => {
        db.prepare(
          `insert into gate_results (
             id, run_id, node_id, gate_type, gate_key, status, output_path, duration_ms, retries,
             fix_attempt_id, failure_classification, created_at
           ) values (
             @id, @runId, @nodeId, @gateType, @gateKey, @status, @outputPath, @durationMs, @retries,
             @fixAttemptId, @failureClassification, @createdAt
           )`,
        ).run({
          ...gateResult,
          gateKey: gateResult.gateKey ?? null,
          outputPath: gateResult.outputPath ?? null,
          fixAttemptId: gateResult.fixAttemptId ?? null,
          failureClassification: gateResult.failureClassification ?? null,
        });
        return gateResult;
      });
    },

    async updateGateResultStatus(gateResultId, patch) {
      return writeQueue.enqueue(() => {
        db.prepare(
          `update gate_results
           set status = ?,
               failure_classification = ?
           where id = ?`,
        ).run(patch.status, patch.failureClassification ?? null, gateResultId);
        const row = db
          .prepare('select * from gate_results where id = ?')
          .get(gateResultId) as GateResultRow | undefined;
        return row ? mapGateResult(row) : null;
      });
    },

    async listGateResults(runId) {
      return (
        db
          .prepare(
            'select * from gate_results where run_id = ? order by created_at, id',
          )
          .all(runId) as GateResultRow[]
      ).map(mapGateResult);
    },

    async appendAuditEvent(input) {
      const event = auditEventSchema.parse(input);
      return writeQueue.enqueue(() => {
        db.prepare(
          `insert into audit_events (id, run_id, type, payload, principal_id, principal_kind, prev_hash, hash, created_at)
           values (@id, @runId, @type, @payload, @principalId, @principalKind, @prevHash, @hash, @createdAt)`,
        ).run({
          ...event,
          payload: JSON.stringify(event.payload),
          principalId: event.principalId ?? null,
          principalKind: event.principalKind ?? null,
          prevHash: event.prevHash ?? null,
        });
        return event;
      });
    },

    async listAuditEvents(runId) {
      return (
        db
          .prepare(
            'select * from audit_events where run_id = ? order by created_at, id',
          )
          .all(runId) as AuditEventRow[]
      ).map(mapAuditEvent);
    },

    async recordArtifact(input) {
      const artifact = artifactSchema.parse(input);
      return writeQueue.enqueue(() => {
        db.prepare(
          `insert into artifacts (
             id, run_id, node_id, type, version, path, sha256, size_bytes, summary,
             doc_key, title, pinned, archived, created_at
           ) values (
             @id, @runId, @nodeId, @type, @version, @path, @sha256, @sizeBytes, @summary,
             @docKey, @title, @pinned, @archived, @createdAt
           )`,
        ).run({
          ...artifact,
          summary: artifact.summary ?? null,
          docKey: artifact.docKey ?? null,
          title: artifact.title ?? null,
          pinned: artifact.pinned ? 1 : 0,
          archived: artifact.archived ? 1 : 0,
        });
        return artifact;
      });
    },

    async listArtifacts(runId, nodeId, type) {
      const rows = db
        .prepare(
          `select * from artifacts
           where run_id = ?
             and (? is null or node_id = ?)
             and (? is null or type = ?)
           order by node_id, type, version`,
        )
        .all(
          runId,
          nodeId ?? null,
          nodeId ?? null,
          type ?? null,
          type ?? null,
        ) as ArtifactRow[];
      return rows.map(mapArtifact);
    },

    async createHumanDecision(input) {
      const decision = humanDecisionSchema.parse(input);
      return writeQueue.enqueue(() => {
        db.prepare(
          `insert into human_decisions (
             id, run_id, node_id, gate_result_id, status, actor, note, request_note,
             created_at, decided_at
           ) values (
             @id, @runId, @nodeId, @gateResultId, @status, @actor, @note, @requestNote,
             @createdAt, @decidedAt
           )`,
        ).run({
          ...decision,
          gateResultId: decision.gateResultId ?? null,
          actor: decision.actor ?? null,
          note: decision.note ?? null,
          requestNote: decision.requestNote ?? null,
          decidedAt: decision.decidedAt ?? null,
        });
        return decision;
      });
    },

    async updateHumanDecision(decisionId, patch, expectedStatus) {
      return writeQueue.enqueue(() => {
        // CAS: when expectedStatus is given, only flip if the row still holds
        // it. changes=0 means a concurrent decision already moved it — return
        // null so callers treat it as "lost the race", not a spurious success.
        const result = db
          .prepare(
            `update human_decisions
             set status = @status, actor = @actor, note = @note, decided_at = @decidedAt
             where id = @decisionId
               and (@expectedStatus is null or status = @expectedStatus)`,
          )
          .run({
            decisionId,
            status: patch.status,
            actor: patch.actor ?? null,
            note: patch.note ?? null,
            decidedAt: patch.decidedAt ?? null,
            expectedStatus: expectedStatus ?? null,
          });
        if (expectedStatus != null && result.changes === 0) {
          return null;
        }
        const row = db
          .prepare('select * from human_decisions where id = ?')
          .get(decisionId) as HumanDecisionRow | undefined;
        return row ? mapHumanDecision(row) : null;
      });
    },

    async getHumanDecision(decisionId) {
      const row = db
        .prepare('select * from human_decisions where id = ?')
        .get(decisionId) as HumanDecisionRow | undefined;
      return row ? mapHumanDecision(row) : null;
    },

    async listHumanDecisions(runId) {
      const rows = db
        .prepare(
          'select * from human_decisions where run_id = ? order by created_at, id',
        )
        .all(runId) as HumanDecisionRow[];
      return rows.map(mapHumanDecision);
    },

    async recordWorktreeLease(input) {
      const lease = worktreeLeaseSchema.parse(input);
      return writeQueue.enqueue(() => {
        db.prepare(
          `insert into worktree_leases (
             id, run_id, node_id, role, repo_path, worktree_path, branch_name, base_head, created_at, released_at
           ) values (
             @id, @runId, @nodeId, @role, @repoPath, @worktreePath, @branchName, @baseHead, @createdAt, @releasedAt
           )`,
        ).run({
          ...lease,
          baseHead: lease.baseHead ?? null,
          releasedAt: lease.releasedAt ?? null,
        });
        return lease;
      });
    },

    async releaseWorktreeLease(leaseId, releasedAt) {
      return writeQueue.enqueue(() => {
        db.prepare(
          'update worktree_leases set released_at = ? where id = ?',
        ).run(releasedAt, leaseId);
        const row = db
          .prepare('select * from worktree_leases where id = ?')
          .get(leaseId) as WorktreeLeaseRow | undefined;
        return row ? mapWorktreeLease(row) : null;
      });
    },

    async reactivateWorktreeLease(leaseId) {
      return writeQueue.enqueue(() => {
        db.prepare(
          'update worktree_leases set released_at = null where id = ?',
        ).run(leaseId);
        const row = db
          .prepare('select * from worktree_leases where id = ?')
          .get(leaseId) as WorktreeLeaseRow | undefined;
        return row ? mapWorktreeLease(row) : null;
      });
    },

    async getWorktreeLease(leaseId) {
      const row = db
        .prepare('select * from worktree_leases where id = ?')
        .get(leaseId) as WorktreeLeaseRow | undefined;
      return row ? mapWorktreeLease(row) : null;
    },

    async listWorktreeLeases(runId) {
      const rows = db
        .prepare(
          'select * from worktree_leases where run_id = ? order by created_at, id',
        )
        .all(runId) as WorktreeLeaseRow[];
      return rows.map(mapWorktreeLease);
    },

    async upsertDeliveryPullRequest(input) {
      const delivery = deliveryPullRequestSchema.parse(input);
      return writeQueue.enqueue(() => {
        db.prepare(
          `insert into delivery_pull_requests (
             id, run_id, branch, base_branch, title, body_path, remote_name, remote_url,
             status, pr_url, approved_by, approved_at, branch_pushed_at, pr_created_at,
             failure_stage, last_error, attempt_count, created_at, updated_at
           ) values (
             @id, @runId, @branch, @baseBranch, @title, @bodyPath, @remoteName, @remoteUrl,
             @status, @prUrl, @approvedBy, @approvedAt, @branchPushedAt, @prCreatedAt,
             @failureStage, @lastError, @attemptCount, @createdAt, @updatedAt
           )
           on conflict(run_id) do update set
             branch = excluded.branch,
             base_branch = excluded.base_branch,
             title = excluded.title,
             body_path = excluded.body_path,
             remote_name = excluded.remote_name,
             remote_url = excluded.remote_url,
             status = excluded.status,
             pr_url = excluded.pr_url,
             approved_by = excluded.approved_by,
             approved_at = excluded.approved_at,
             branch_pushed_at = excluded.branch_pushed_at,
             pr_created_at = excluded.pr_created_at,
             failure_stage = excluded.failure_stage,
             last_error = excluded.last_error,
             attempt_count = excluded.attempt_count,
             updated_at = excluded.updated_at`,
        ).run(toDeliveryPullRequestParams(delivery));
        return delivery;
      });
    },

    async getDeliveryPullRequest(runId) {
      const row = db
        .prepare('select * from delivery_pull_requests where run_id = ?')
        .get(runId) as DeliveryPullRequestRow | undefined;
      return row ? mapDeliveryPullRequest(row) : null;
    },

    async markDeliveryPullRequestCreated(input) {
      return writeQueue.enqueue(() => {
        db.prepare(
          `update delivery_pull_requests
           set status = 'created',
               pr_url = ?,
               remote_name = coalesce(?, remote_name),
               remote_url = coalesce(?, remote_url),
               pr_created_at = ?,
               failure_stage = null,
               last_error = null,
               updated_at = ?
           where run_id = ?`,
        ).run(
          input.prUrl,
          input.remoteName ?? null,
          input.remoteUrl ?? null,
          input.createdAt,
          input.createdAt,
          input.runId,
        );
        const row = db
          .prepare('select * from delivery_pull_requests where run_id = ?')
          .get(input.runId) as DeliveryPullRequestRow | undefined;
        return row ? mapDeliveryPullRequest(row) : null;
      });
    },

    async markDeliveryPullRequestFailed(input) {
      return writeQueue.enqueue(() => {
        db.prepare(
          `update delivery_pull_requests
           set status = 'failed',
               failure_stage = ?,
               last_error = ?,
               updated_at = ?
           where run_id = ?`,
        ).run(input.failureStage, input.lastError, input.failedAt, input.runId);
        const row = db
          .prepare('select * from delivery_pull_requests where run_id = ?')
          .get(input.runId) as DeliveryPullRequestRow | undefined;
        return row ? mapDeliveryPullRequest(row) : null;
      });
    },

    async createRoleRun(input) {
      const roleRun = roleRunSchema.parse(input);
      return writeQueue.enqueue(() => {
        db.prepare(
          `insert into role_runs (
             id, run_id, node_id, role, status, started_at, completed_at, interrupted_at
           ) values (
             @id, @runId, @nodeId, @role, @status, @startedAt, @completedAt, @interruptedAt
           )`,
        ).run({
          ...roleRun,
          completedAt: roleRun.completedAt ?? null,
          interruptedAt: roleRun.interruptedAt ?? null,
        });
        return roleRun;
      });
    },

    async getRoleRun(roleRunId) {
      const row = db
        .prepare('select * from role_runs where id = ?')
        .get(roleRunId) as RoleRunRow | undefined;
      return row ? mapRoleRun(row) : null;
    },

    async markRoleRunCompleted(input) {
      return writeQueue.enqueue(() => {
        db.prepare(
          `update role_runs
           set status = 'passed', completed_at = ?
           where id = ?`,
        ).run(input.completedAt, input.roleRunId);
        const row = db
          .prepare('select * from role_runs where id = ?')
          .get(input.roleRunId) as RoleRunRow | undefined;
        return row ? mapRoleRun(row) : null;
      });
    },

    async markRoleRunInterrupted(input) {
      return writeQueue.enqueue(() => {
        db.prepare(
          `update role_runs
           set status = 'interrupted', interrupted_at = ?
           where id = ?`,
        ).run(input.interruptedAt, input.roleRunId);
        const row = db
          .prepare('select * from role_runs where id = ?')
          .get(input.roleRunId) as RoleRunRow | undefined;
        return row ? mapRoleRun(row) : null;
      });
    },

    async getLatestRoleRunForNode(runId, nodeId) {
      const row = db
        .prepare(
          `select * from role_runs
           where run_id = ? and node_id = ?
           order by started_at desc, id desc
           limit 1`,
        )
        .get(runId, nodeId) as RoleRunRow | undefined;
      return row ? mapRoleRun(row) : null;
    },

    getDatabase() {
      return db;
    },

    getWriteQueue() {
      return writeQueue;
    },

    admissionStore: createAdmissionStore({ db, writeQueue }),

    async mustGetWorkflow(runId) {
      const row = await this.getWorkflowInstance(runId);
      if (!row) throw new Error(`workflow not found: ${runId}`);
      return row;
    },

    async findRecoverableRun(runId) {
      return writeQueue.enqueue(() => {
        const recovery = db
          .prepare(
            `select n.id as node_id, n.run_id, n.role, rr.id as role_run_id
             from nodes n
             join workflow_instances wi on wi.id = n.run_id
             left join role_runs rr on rr.node_id = n.id and rr.status = 'running'
             where n.status = 'running'
               and wi.status in ('running', 'paused')
               and (? is null or n.run_id = ?)
             order by n.updated_at desc
             limit 1`,
          )
          .get(runId ?? null, runId ?? null) as
          | {
              node_id: string;
              run_id: string;
              role: Node['role'];
              role_run_id: string | null;
            }
          | undefined;

        if (!recovery) {
          return null;
        }

        if (recovery.role_run_id) {
          db.prepare(
            `update role_runs
             set status = 'interrupted', interrupted_at = ?
             where id = ? and status = 'running'`,
          ).run(now(), recovery.role_run_id);
        }

        return {
          runId: recovery.run_id,
          nodeId: recovery.node_id,
          role: recovery.role,
          interruptedRoleRunId: recovery.role_run_id,
        };
      });
    },
  };
}

function mapNode(row: NodeRow): Node {
  return nodeSchema.parse({
    id: row.id,
    runId: row.run_id,
    phaseId: row.phase_id ?? undefined,
    role: row.role,
    ...(row.prompt ? { prompt: row.prompt } : {}),
    workspace: row.workspace,
    status: row.status,
    inputs: JSON.parse(row.inputs) as unknown,
    outputs: JSON.parse(row.outputs) as unknown,
    gates: JSON.parse(row.gates) as unknown,
    dependencies: JSON.parse(row.dependencies) as unknown,
    order: row.node_order ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function mapWorkflowInstance(row: WorkflowInstanceRow): WorkflowInstance {
  return workflowInstanceSchema.parse({
    id: row.id,
    projectId: row.project_id,
    demandId: row.demand_id,
    status: row.status,
    kind: row.kind ?? 'workflow',
    allowDirtyBase: row.allow_dirty_base === 1,
    planSnapshot: row.plan_snapshot ?? null,
    planDigest: row.plan_digest ?? null,
    currentNodeId: row.current_node_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function mapPhase(row: PhaseRow): Phase {
  return phaseSchema.parse({
    id: row.id,
    runId: row.run_id,
    name: row.name,
    status: row.status,
    order: row.phase_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function mapGateResult(row: GateResultRow): GateResult {
  return gateResultSchema.parse({
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    gateType: row.gate_type,
    gateKey: row.gate_key,
    status: row.status,
    outputPath: row.output_path,
    durationMs: row.duration_ms,
    retries: row.retries,
    fixAttemptId: row.fix_attempt_id,
    failureClassification: row.failure_classification,
    createdAt: row.created_at,
  });
}

function mapAuditEvent(row: AuditEventRow): AuditEvent {
  return auditEventSchema.parse({
    id: row.id,
    runId: row.run_id,
    type: row.type,
    payload: JSON.parse(row.payload) as Record<string, unknown>,
    principalId: row.principal_id ?? null,
    principalKind: row.principal_kind ?? null,
    prevHash: row.prev_hash,
    hash: row.hash,
    createdAt: row.created_at,
  });
}

function mapArtifact(row: ArtifactRow): Artifact {
  return artifactSchema.parse({
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    type: row.type,
    version: row.version,
    path: row.path,
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
    summary: row.summary ?? undefined,
    docKey: row.doc_key ?? undefined,
    title: row.title ?? undefined,
    pinned: row.pinned ? true : undefined,
    archived: row.archived ? true : undefined,
    createdAt: row.created_at,
  });
}

function mapHumanDecision(row: HumanDecisionRow): HumanDecision {
  return humanDecisionSchema.parse({
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    gateResultId: row.gate_result_id,
    status: row.status,
    actor: row.actor,
    note: row.note,
    requestNote: row.request_note ?? null,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  });
}

function mapWorktreeLease(row: WorktreeLeaseRow): WorktreeLease {
  return worktreeLeaseSchema.parse({
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    role: row.role,
    repoPath: row.repo_path,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    baseHead: row.base_head,
    createdAt: row.created_at,
    releasedAt: row.released_at,
  });
}

function mapRoleRun(row: RoleRunRow): RoleRun {
  return roleRunSchema.parse({
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    role: row.role,
    status: row.status,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    interruptedAt: row.interrupted_at,
  });
}

function mapDeliveryPullRequest(
  row: DeliveryPullRequestRow,
): DeliveryPullRequest {
  return deliveryPullRequestSchema.parse({
    id: row.id,
    runId: row.run_id,
    branch: row.branch,
    baseBranch: row.base_branch,
    title: row.title,
    bodyPath: row.body_path,
    remoteName: row.remote_name,
    remoteUrl: row.remote_url,
    status: row.status,
    prUrl: row.pr_url,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    branchPushedAt: row.branch_pushed_at,
    prCreatedAt: row.pr_created_at,
    failureStage: row.failure_stage,
    lastError: row.last_error,
    attemptCount: row.attempt_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function mapRunProviderConfig(row: RunProviderConfigRow): RunProviderConfig {
  return runProviderConfigSchema.parse({
    runId: row.run_id,
    provider: row.provider,
    configSummary: JSON.parse(row.config_summary) as Record<string, unknown>,
    createdAt: row.created_at,
  });
}

function toRunProviderConfigParams(config: RunProviderConfig) {
  return {
    runId: config.runId,
    provider: config.provider,
    configSummary: JSON.stringify(config.configSummary),
    createdAt: config.createdAt,
  };
}

function toDeliveryPullRequestParams(delivery: DeliveryPullRequest) {
  return {
    ...delivery,
    bodyPath: delivery.bodyPath ?? null,
    remoteName: delivery.remoteName ?? null,
    remoteUrl: delivery.remoteUrl ?? null,
    prUrl: delivery.prUrl ?? null,
    approvedBy: delivery.approvedBy ?? null,
    approvedAt: delivery.approvedAt ?? null,
    branchPushedAt: delivery.branchPushedAt ?? null,
    prCreatedAt: delivery.prCreatedAt ?? null,
    failureStage: delivery.failureStage ?? null,
    lastError: delivery.lastError ?? null,
  };
}
