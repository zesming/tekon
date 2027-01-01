import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';

import { z } from 'zod';

import {
  createArtifactStore,
  resolveSafeTekonPath,
  writeFileAtomically,
} from '../artifact/store.js';
import {
  appendAuditEventTxn,
  createAuditLogger,
  type AuditLogger,
  type AuditVerifyDetailedResult,
} from '../audit/logger.js';
import {
  createContextManager,
  validateTaskAttachments,
  type ContextManager,
  type FollowUpTurnRecord,
  type SolidifiedDocumentItem,
} from '../context/context-manager.js';
import {
  computeSessionMatchKey,
  DEFAULT_RESUME_TTL_MS,
  hashSystemPrompt,
  renderNodeContextPrompt,
  resolveSameRoleReuseMode,
  type ContextGeneralEntry,
} from '../context/context-package.js';
import { redactSecrets } from '../security/secrets.js';
import { TekonDomainError } from './errors.js';
import {
  classifyTaskExecutor,
  collectFreezeEpochReblockCandidates,
  enqueueOrchestratorOutboxInTx,
  flushOrchestratorPostCommitOutbox,
  listRunQuestionsSync,
  type RunQuestionView,
} from './orchestrator-commands.js';
import {
  isTransientDiagnosticCode,
  mergeAuthoritativeCode,
  readTail,
  scanFailureSignalsForAuthoritativeCode,
} from '../runtime/provider-diagnostics.js';
import { classifyLocalFailureDiagnosticCode } from './orchestrator-failure-policy.js';
import {
  isPersistedNodeProtected,
  toLogicalBlueprintNodeId,
  type EnvelopeNodeSpec,
  type RiskEnvelopeViolation,
} from './risk-envelope.js';
import {
  executeAnswerRunQuestion,
  executeOrchestratorAskHuman,
  executeOrchestratorCancelRun,
  executeOrchestratorPauseRun,
  executeOrchestratorProposeBlueprint,
  executeOrchestratorReassignNode,
  executeOrchestratorRetryNode,
  executeOrchestratorReviseBlueprint,
  executeSweepExpiredRunQuestions,
  type OrchestratorCommandExecContext,
  type OrchestratorRuntimeHooks,
} from './orchestrator-runtime-ops.js';
import type { HubPrincipal } from '../hub/principal-store.js';
import { truncateHandoffBrief } from '../runtime/general-output.js';
import { withProjectLifecycleLock, type TekonDatabase } from '../db/connection.js';
import { createRepositories, type TekonRepositories } from '../db/repositories.js';
import type { WriteQueue } from '../db/write-queue.js';
import { assertAllProjectRolesSafe, loadRole } from '../role/loader.js';
import { assertSafeProviderOverrideValue } from '../role/override-safety.js';
import { listRolesDetailed } from '../role/role-store.js';
import {
  resolveAndFreezeRoleSkills,
  type InjectedSkillEntry,
} from '../tools/skill-registry.js';
import {
  resolveRoleMcpPlan,
  type RoleMcpRef,
  type TrustedMcpEntry,
} from '../tools/mcp-registry.js';
import { ModelCircuitBreaker } from '../runtime/circuit-breaker.js';
import { ActiveTurnSteerHub } from '../runtime/turn-steer.js';
import { buildProjectMemoryContextBlock } from '../memory/project-memory.js';
import {
  buildSanitizedProbeCatalog,
  supportsDynamicMcp,
  supportsReadOnlySandbox,
} from '../runtime/probe-projection.js';
import {
  DEFAULT_HUB_SETTINGS,
  type HubSettings,
} from '../hub/hub-settings.js';
import {
  buildRemoteEscapeLinks,
  computeWorktreeContentDigest,
  launchHostEscapeApp,
  type EscapeLinksResult,
  type EscapeTargetApp,
} from '../runtime/escape-hatch.js';
import {
  computeGitDiffFileDetail,
  computeGitDiffSummary,
  type DiffFileDetailResult,
  type DiffScopeKind,
  type DiffSummaryResult,
} from '../review/git-diff.js';
import {
  commitDiffReviewBatch,
  createDiffCommentDraft,
  deleteDiffCommentDraft,
  listDiffComments,
  listDiffReviewBatches,
  markDiffReviewBatchReworkApplied,
  migrateDiffCommentsAfterRework,
  resolveDiffComment,
  rollbackDiffReviewBatch,
  updateDiffCommentDraft,
  type DiffCommentSide,
  type DiffReviewBatchRecord,
  type DiffReviewCommentRecord,
} from '../review/diff-review-store.js';
import {
  checkWriteScopeCompliance,
  validateWorkflowDag,
} from './write-scope.js';
import {
  resolveNodeAgentBinding,
  type NodeRecommendation,
} from './agent-binding.js';
import {
  classifyAvailabilityDiagnostic,
  evaluateFallbackCandidates,
  getFailoverAction,
  parseRetryAfterMs,
  sleepCancelable,
  type FallbackCandidate,
  type FallbackPolicy,
} from './failover-executor.js';
import {
  cleanupTempMergeWorktree,
  resumeFanInMergeAfterResolution,
  startFanInMerge,
  type FanInBranchInput,
  type PersistedMergeState,
} from './merge-coordinator.js';
import type {
  AgentRunInput,
  AgentRunResult,
  OutputStreamLine,
  RoleProviderOverrides,
} from '../runtime/agent-adapter.js';
import {
  extractTokenUsageFromError,
} from '../runtime/agent-adapter.js';
import {
  applyAgentExecutability,
  detectLocalSimulatorCapabilities,
  isAgentExecutable,
  type AgentDiscoveryRegistry,
  type AgentDiscoverySnapshot,
} from '../runtime/agent-discovery.js';
import {
  createCommandGateway,
  type CommandGateway,
} from '../runtime/command-gateway.js';
import type { ProviderAdapterResolver } from '../runtime/provider-resolver.js';
import {
  archiveAndResetDirtyWorktree,
  createWorktreeManager,
  isGitRepository,
  probeGitRepositoryState,
  type WorktreeManager,
} from '../runtime/worktree-manager.js';
import type { WorktreeLease } from '../types/config.js';
import type { SessionEventBus } from '../session/event-bus.js';
import {
  createSessionEventStore,
  type SessionEventStore,
} from '../session/session-store.js';
import {
  createSubprocessRegistry,
  type SubprocessRegistry,
} from '../session/subprocess-registry.js';
import type {
  BlueprintStatus,
  NodeContextMode,
  NodeExecutionTarget,
  NodePlacement,
  NodeStatus,
  NodeWorkspace,
  Role,
  WorkflowPauseReason,
  WorkflowStatus,
} from '../types/domain.js';
import {
  identifierSchema,
  nodeContextModeSchema,
  nodeExecutionTargetSchema,
  nodePlacementSchema,
  roleSchema,
  validateNodePlacement,
} from '../types/domain.js';
import {
  executeGitUpdateRefCasInteractiveLocked,
  executeGitUpdateRefCasLocked,
  readGitRefOid,
  verifyCommitChainAndWriteScope,
  withRepoWritebackLock,
} from '../worker/git-bundle-sync.js';
import type { WorkerJobRecord } from '../worker/worker-jobs.js';
import {
  formatPlacementBlockedMessage,
  parsePlacementBlockedMessage,
  resolveNodePlacement,
  type PlacementHubBridge,
} from './placement-dispatcher.js';
import {
  canResumeBudgetPausedRun,
  ensureBudgetTripSessionEvent,
  getRunBudgetSnapshot,
  recoverAllLegacyV12LocalReservations,
  hasAnyBudgetLimit,
  persistBudgetTripInTx,
  readRunBudgetUsage,
  releaseRunBudgetReservation,
  reserveRunBudgetSlot,
  runBudgetLimitsSchema,
  setRunBudgetLimits,
  settleRunBudgetEvent,
  type RunBudgetLimits,
  type RunBudgetSnapshot,
  type RunBudgetTripRecord,
} from './run-budget.js';
import {
  createExternalHandoffManager,
  resolveNodeExecutionRoute,
  type EvidenceItemRecord,
  type ExternalHandoffView,
  type ExternalTaskRecord,
  type HandoffBundleExport,
  type SubmitExternalHandoffInput,
} from './external-handoff.js';
import {
  getLinearWorkflow,
  saveLinearWorkflow,
  type LinearWorkflowNodeInput,
} from './template-store.js';
import { defaultCommandPolicy } from './workflow-runtime.js';

export const JOB_ABORT_REASON_PAUSE = 'TEKON_PAUSE_REQUESTED';

export interface FrozenRoleSnapshot {
  roleId: Role;
  name: string;
  driver: string;
  model: string;
  effort: string;
  systemPrompt: string;
  isolated: boolean;
  executionTarget?: NodeExecutionTarget;
  capabilities?: string[];
  skills?: InjectedSkillEntry[];
  mcps?: RoleMcpRef[];
  frozenMcpFingerprints?: Record<string, string>;
  fallbacks?: FallbackCandidate[];
  fallbackPolicy?: FallbackPolicy;
  fallbackOnAuthError?: boolean;
  maxCostMultiplier?: number;
  placement?: NodePlacement;
}

export const dynamicBlueprintNodeSchema = z.object({
  id: identifierSchema.optional(),
  name: z.string().min(1).max(120),
  roleId: roleSchema,
  docKey: identifierSchema.optional(),
  expectedDoc: z.string().max(120).optional(),
  reason: z.string().max(300).optional(),
  confirmAfter: z.boolean().optional(),
  overrideDriver: z.string().max(64).optional(),
  overrideModel: z.string().max(128).optional(),
  overrideEffort: z.string().max(32).optional(),
  contextMode: nodeContextModeSchema.optional(),
  executionTarget: nodeExecutionTargetSchema.optional(),
  requires: z.array(z.string().min(1).max(64)).optional(),
  dependsOn: z.array(z.string().min(1)).optional(),
  writeScope: z.array(z.string().min(1).max(256)).optional(),
  merge: z.boolean().optional(),
  fallbackPolicy: z
    .enum(['cross_provider', 'same_provider', 'pin', 'ask'])
    .optional(),
  placement: nodePlacementSchema.optional(),
  recommendation: z
    .object({
      driver: z.string().max(64).optional(),
      model: z.string().max(128).optional(),
      effort: z.string().max(32).optional(),
      reason: z.string().max(300).optional(),
    })
    .optional(),
});

export const dynamicBlueprintSchema = z.object({
  summary: z.string().max(500).optional(),
  nodes: z.array(dynamicBlueprintNodeSchema).min(1).max(12),
});

export type DynamicBlueprintNode = z.infer<typeof dynamicBlueprintNodeSchema> & {
  id: string;
};
export type DynamicBlueprint = {
  summary?: string;
  nodes: DynamicBlueprintNode[];
  error?: string;
};

export type TaskExecutorKind = 'workbench' | 'legacy';

export interface LegacyTaskController {
  pauseRun(runId: string): Promise<void>;
  cancelRun(runId: string): Promise<void>;
}

export interface TaskListItem {
  runId: string;
  sessionId: string | null;
  executor: TaskExecutorKind;
  canControl: boolean;
  title: string;
  mode: 'static' | 'dynamic';
  templateName: string;
  status: WorkflowStatus;
  pauseReason: WorkflowPauseReason | null;
  blueprintStatus: BlueprintStatus | null;
  uiCategory: 'running' | 'attention' | 'done';
  progressLabel: string;
  completedNodes: number;
  totalNodes: number;
  updatedAt: string;
  createdAt: string;
}

export interface ExecutionAttemptRecord {
  id: string;
  runId: string;
  nodeId: string | null;
  kind: 'node' | 'planning' | 'followup' | 'repair' | 'external';
  roleId: string;
  attemptGeneration: number;
  status: string;
  driver: string | null;
  model: string | null;
  effort: string | null;
  promptPath: string | null;
  promptSha256: string | null;
  contextManifestPath: string | null;
  contextManifestSha256: string | null;
  sourceCommit: string | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  totalInputTokens: number | null;
  cacheReusePercent: number | null;
  costUsd: number | null;
  durationMs: number | null;
  errorMessage: string | null;
  startedAt: string;
  completedAt: string | null;
}

export interface ProviderInvocationRecord {
  id: string;
  attemptId: string;
  runId: string;
  nodeId: string | null;
  driver: string;
  model: string | null;
  effort: string | null;
  resumeThreadId: string | null;
  returnedThreadId: string | null;
  resumeFallback: boolean;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  stdoutPath: string | null;
  stderrPath: string | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  totalInputTokens: number | null;
  cacheReusePercent: number | null;
  costUsd: number | null;
  durationMs: number | null;
  createdAt: string;
}

export interface ExecutionAttemptDetail {
  attempt: ExecutionAttemptRecord;
  invocations: ProviderInvocationRecord[];
  promptRedacted: string | null;
  contextManifest: Record<string, unknown> | null;
}

export interface BlueprintVersionRecord {
  id: string;
  runId: string;
  version: number;
  source:
    | 'planner'
    | 'user_edit'
    | 'replan'
    | 'confirmed'
    | 'orchestrator_propose'
    | 'orchestrator_revise'
    | 'orchestrator_auto_revise';
  blueprint: DynamicBlueprint;
  summary: string | null;
  note: string | null;
  attemptId: string | null;
  createdAt: string;
}

export interface ApproveCheckpointOptions {
  expectedNodeId?: string;
  expectedAttemptGeneration?: number;
  expectedDecisionVersion?: number;
}

export interface TaskNodeView {
  id: string;
  name: string;
  role: Role;
  status: NodeStatus;
  order: number;
  driver: string;
  model: string;
  effort: string;
  contextMode: NodeContextMode;
  executionTarget: NodeExecutionTarget;
  /** Effective execution target for the current attemptGeneration (stays 'external' after dynamic handoff completes even without evidence attachments). */
  resolvedExecutionTarget?: NodeExecutionTarget;
  /** Authoritative workspace mode from runtime node definition (`'worktree'` or `'none'`). */
  workspace?: 'worktree' | 'none';
  /** Authoritative write-capability requirement derived from runtime `workspace !== 'none'` (P0-07). */
  requiresWrite?: boolean;
  requiresCapabilities: string[];
  placement?: NodePlacement | null;
  activeOwnerKind?: string | null;
  activeWorkerJobId?: string | null;
  activeWorkerAttempt?: number | null;
  resolvedWorkerId?: string | null;
  pauseReason?: WorkflowPauseReason | null;
  attentionMessage?: string | null;
  lastDiagnosticCode?: string | null;
  lastDiagnosticSource?: string | null;
  docKey: string | null;
  expectedDoc: string | null;
  confirmAfter: boolean;
  attemptGeneration: number;
  reworkCount: number;
  durationMs: number | null;
  tokenInput: number | null;
  tokenCached: number | null;
  tokenCacheWrite: number | null;
  tokenOutput: number | null;
  cacheReusePercent: number | null;
  costUsd: number | null;
  handoffBrief: string | null;
  traceSummary: string | null;
  traceLines: string[];
  errorMessage: string | null;
  reuseAnchorOrder: number | null;
  reuseMode: 'new' | 'isolated' | 'reuse' | 'reset';
  dependencies?: string[];
  writeScope?: string[];
  isMergeNode?: boolean;
  branchName?: string | null;
  commitSha?: string | null;
  fallbackState?: Record<string, unknown> | null;
}

export interface TaskDetailView {
  runId: string;
  sessionId: string | null;
  executor: TaskExecutorKind;
  canControl: boolean;
  title: string;
  prompt: string;
  mode: 'static' | 'dynamic';
  templateId: string | null;
  templateName: string;
  status: WorkflowStatus;
  pauseReason: WorkflowPauseReason | null;
  runAttentionMessage?: string | null;
  decisionVersion: number;
  sourceCommit: string | null;
  initialBaseCommit?: string | null;
  diffState?: 'no_changes' | 'ready' | 'pending_remote_merge' | 'mixed_partial';
  hasUnmergedRemoteBranches?: boolean;
  mergeConflict?: PersistedMergeState | null;
  activeWorktreePath?: string | null;
  blueprintStatus: BlueprintStatus | null;
  blueprintOriginPrincipalId?: string | null;
  blueprintOriginSource?: string | null;
  blueprintEnvelopeViolations?: RiskEnvelopeViolation[];
  blueprint: DynamicBlueprint | null;
  questions?: RunQuestionView[];
  currentNodeId: string | null;
  lastRoleId: string | null;
  nodes: TaskNodeView[];
  documents: SolidifiedDocumentItem[];
  queuedConstraints: ContextGeneralEntry[];
  followUps: FollowUpTurnRecord[];
  activeHandoff: ExternalHandoffView | null;
  evidenceItems: EvidenceItemRecord[];
  budget?: RunBudgetSnapshot | null;
  createdAt: string;
  updatedAt: string;
}

export interface PreflightBlocker {
  nodeId: string;
  nodeName: string;
  roleId: string;
  agentId: string;
  status: 'unauthenticated' | 'not_installed' | 'unsupported' | 'missing_role';
  message: string;
  loginHint?: string;
  installHint?: string;
}

export interface CreateWorkbenchRuntimeOptions {
  db: TekonDatabase;
  writeQueue: WriteQueue;
  repoPath: string;
  builtInRolesDir: string;
  builtInWorkflowsDir: string;
  userHome?: string;
  discovery: AgentDiscoveryRegistry;
  resolver: ProviderAdapterResolver;
  commandGateway?: CommandGateway;
  worktreeManager?: WorktreeManager;
  legacyController?: LegacyTaskController;
  eventBus?: SessionEventBus;
  subprocessRegistry?: SubprocessRegistry;
  repositories?: TekonRepositories;
  contextManager?: ContextManager;
  sessionStore?: SessionEventStore;
  auditLogger?: AuditLogger;
  circuitBreaker?: ModelCircuitBreaker;
  getHubSettings?: () => HubSettings;
  /** Optional Hub bridge enabling first-class remote Worker placement (`pin`/`prefer`). */
  placementHubBridge?: PlacementHubBridge;
  /** Override failover backoff base delay in ms (useful for fast deterministic tests). */
  failoverBackoffBaseMs?: number;
}

export interface WorkbenchRuntime {
  contextManager: ContextManager;
  discovery: AgentDiscoveryRegistry;
  circuitBreaker: ModelCircuitBreaker;
  getAgentsSnapshot(options?: { forceRefresh?: boolean }): Promise<AgentDiscoverySnapshot>;
  refreshAgents(): Promise<AgentDiscoverySnapshot>;
  getWorkspaceInfo(): { name: string; path: string };
  listTasks(options?: {
    filter?: 'all' | 'running' | 'attention' | 'done';
    q?: string;
  }): TaskListItem[];
  getTaskDetail(runId: string): TaskDetailView;
  listExecutionAttempts(runId: string): ExecutionAttemptRecord[];
  getAttemptDetail(runId: string, attemptId: string): ExecutionAttemptDetail;
  listBlueprintVersions(runId: string): BlueprintVersionRecord[];
  getAuditSummary(runId: string): Promise<AuditVerifyDetailedResult>;
  getActiveHandoff(runId: string): ExternalHandoffView | null;
  listExternalTasks(runId: string): ExternalTaskRecord[];
  listEvidenceItems(runId: string): EvidenceItemRecord[];
  exportHandoffBundle(
    runId: string,
    requestId?: string,
    outDir?: string,
  ): HandoffBundleExport;
  submitExternalHandoff(
    runId: string,
    input: SubmitExternalHandoffInput,
  ): Promise<TaskDetailView>;
  rejectExternalHandoff(
    runId: string,
    input: { requestId?: string; reason: string },
  ): Promise<TaskDetailView>;
  createTask(input: {
    mode: 'static' | 'dynamic';
    templateId?: string;
    prompt: string;
    attachments?: Array<{ name: string; content: string }>;
    budget?: RunBudgetLimits;
  }): Promise<{
    runId: string;
    sessionId: string;
    task: TaskDetailView;
  }>;
  updateBudget(
    runId: string,
    budget: RunBudgetLimits | null,
    options?: {
      expectedDecisionVersion?: number;
      expectedBudgetFactVersion?: number;
      acknowledgeUnknownTokens?: boolean;
      acknowledgeUnknownCost?: boolean;
    },
  ): Promise<TaskDetailView>;
  pauseTask(runId: string): Promise<TaskDetailView>;
  resumeTask(
    runId: string,
    options?: {
      expectedDecisionVersion?: number;
      resumeMode?: 'auto' | 'user_pause' | 'budget' | 'attention' | 'clear_user_pause';
      nodeId?: string;
    },
  ): Promise<TaskDetailView>;
  cancelTask(runId: string): Promise<TaskDetailView>;
  /** Reconciles engine-managed remote Worker jobs for a run (Attach-First, approvals, terminal states & writeback promotion). */
  reconcileRemoteWorkerJobs(runId: string): Promise<TaskDetailView>;
  /** Single-flight notification hook invoked by Hub when a Worker job changes state. */
  notifyWorkerJobEvent(runId: string): Promise<void>;
  appendConstraint(runId: string, text: string, options?: { nodeId?: string }): Promise<TaskDetailView>;
  approveCheckpoint(
    runId: string,
    options?: ApproveCheckpointOptions,
  ): Promise<TaskDetailView>;
  reworkFromNode(
    runId: string,
    targetNodeId: string,
    note: string,
  ): Promise<TaskDetailView>;
  retryNode(
    runId: string,
    nodeId: string,
    override?: { driver?: string; model?: string; effort?: string },
  ): Promise<TaskDetailView>;
  followUp(
    runId: string,
    input: { roleId?: string; prompt: string },
  ): Promise<TaskDetailView>;
  updateBlueprint(
    runId: string,
    blueprint: {
      nodes: Array<z.input<typeof dynamicBlueprintNodeSchema>>;
      expectedDecisionVersion?: number;
    },
  ): Promise<TaskDetailView>;
  replanBlueprint(runId: string, instruction?: string): Promise<TaskDetailView>;
  confirmBlueprint(
    runId: string,
    options?: { expectedDecisionVersion?: number },
  ): Promise<TaskDetailView>;
  saveTaskAsTemplate(
    runId: string,
    input: {
      id?: string;
      name: string;
      description?: string;
      expectedDecisionVersion?: number;
    },
  ): Promise<{ id: string; name: string }>;
  // M1a D4: Code Diff review & line-level rework comments + IDE/Terminal escape hatch
  getCodeDiffSummary(input: {
    runId: string;
    scopeKind?: DiffScopeKind;
    nodeId?: string;
    ignoreWhitespace?: boolean;
  }): DiffSummaryResult;
  getCodeDiffFile(input: {
    runId: string;
    filePath: string;
    scopeKind?: DiffScopeKind;
    nodeId?: string;
    contextLines?: number;
    ignoreWhitespace?: boolean;
    maxLines?: number;
  }): DiffFileDetailResult;
  listDiffComments(input: {
    runId: string;
    viewerPrincipalId?: string | null;
    filePath?: string;
    status?: 'draft' | 'open' | 'resolved' | 'migrated' | 'outdated';
  }): DiffReviewCommentRecord[];
  createDiffComment(input: {
    runId: string;
    principalId?: string | null;
    scopeKind: DiffScopeKind;
    nodeId?: string | null;
    baseSha: string;
    headSha: string;
    liveDigest?: string | null;
    filePath: string;
    side: DiffCommentSide;
    startLine: number;
    endLine: number;
    snippet: string;
    body: string;
  }): DiffReviewCommentRecord;
  updateDiffComment(input: {
    commentId: string;
    body: string;
    principalId?: string | null;
  }): DiffReviewCommentRecord;
  deleteDiffComment(input: {
    commentId: string;
    principalId?: string | null;
  }): boolean;
  resolveDiffComment(commentId: string, principalId?: string | null): DiffReviewCommentRecord;
  listDiffReviewBatches(runId: string): DiffReviewBatchRecord[];
  submitDiffReview(input: {
    runId: string;
    targetNodeId: string;
    scopeKind: DiffScopeKind;
    baseSha: string;
    headSha: string;
    liveDigest?: string | null;
    action: 'rework' | 'record';
    summaryNote?: string;
    idempotencyKey?: string;
    principalId?: string | null;
    expectedDecisionVersion?: number;
    commentIds?: string[];
  }): Promise<{
    batch: DiffReviewBatchRecord;
    comments: DiffReviewCommentRecord[];
    replayed: boolean;
    task: TaskDetailView;
  }>;
  getEscapeLinks(runId: string, nodeId?: string): EscapeLinksResult;
  openEscapeHatch(input: {
    runId: string;
    nodeId?: string;
    target: EscapeTargetApp;
  }): Promise<{ command: string; args: string[]; worktreePath: string }>;
  // M1a D5: Fan-in merge conflict resolution
  resolveMergeConflict(
    runId: string,
    expectedDecisionVersion?: number,
  ): Promise<TaskDetailView>;
  /** M3 (#14): 活跃 turn 实时流式 steer 注册中心。 */
  liveSteerHub: ActiveTurnSteerHub;
  // M4-G2: Orchestrator commands & human question lifecycle
  answerQuestion(
    runId: string,
    input: {
      questionId: string;
      answerText: string;
      selectedOption?: string;
      expectedDecisionVersion?: number;
    },
    actor: { principalId: string; principalKind: string },
  ): Promise<{
    decisionVersion: number;
    status: WorkflowStatus;
    pauseReason: WorkflowPauseReason | null;
    resumed: boolean;
    task: TaskDetailView;
  }>;
  sweepExpiredRunQuestions(runId?: string): Promise<string[]>;
  flushOrchestratorOutbox(
    ctx: { hubDb: TekonDatabase; projectId: string; systemActor: HubPrincipal },
    options?: {
      runId?: string;
      commandId?: string;
      actionKinds?: Array<
        'hub_audit_mirror' | 'cancel_remote_jobs' | 'freeze_queued_jobs' | 'unfreeze_queued_jobs'
      >;
      excludeActionKinds?: Array<
        'hub_audit_mirror' | 'cancel_remote_jobs' | 'freeze_queued_jobs' | 'unfreeze_queued_jobs'
      >;
      limit?: number;
    },
  ): Promise<{ processed: number; completed: number; failed: number }>;
  orchestratorProposeBlueprint(
    ctx: OrchestratorCommandExecContext,
    input: {
      runId: string;
      idempotencyKey: string;
      expectedDecisionVersion: number;
      blueprint: unknown;
      note?: string;
    },
  ): ReturnType<typeof executeOrchestratorProposeBlueprint>;
  orchestratorReviseBlueprint(
    ctx: OrchestratorCommandExecContext,
    input: {
      runId: string;
      idempotencyKey: string;
      expectedDecisionVersion: number;
      blueprint: unknown;
      note?: string;
    },
  ): ReturnType<typeof executeOrchestratorReviseBlueprint>;
  orchestratorRetryNode(
    ctx: OrchestratorCommandExecContext,
    input: {
      runId: string;
      nodeId: string;
      idempotencyKey: string;
      expectedDecisionVersion: number;
      expectedAttemptGeneration: number;
      preferPlacement?: NodePlacement;
      reason?: string;
    },
  ): ReturnType<typeof executeOrchestratorRetryNode>;
  orchestratorReassignNode(
    ctx: OrchestratorCommandExecContext,
    input: {
      runId: string;
      nodeId: string;
      idempotencyKey: string;
      expectedDecisionVersion: number;
      expectedAttemptGeneration: number;
      placement: NodePlacement;
      reason?: string;
    },
  ): ReturnType<typeof executeOrchestratorReassignNode>;
  orchestratorPauseRun(
    ctx: OrchestratorCommandExecContext,
    input: {
      runId: string;
      idempotencyKey: string;
      expectedDecisionVersion: number;
      reason?: string;
    },
  ): ReturnType<typeof executeOrchestratorPauseRun>;
  orchestratorCancelRun(
    ctx: OrchestratorCommandExecContext,
    input: {
      runId: string;
      idempotencyKey: string;
      expectedDecisionVersion: number;
      reason?: string;
    },
  ): ReturnType<typeof executeOrchestratorCancelRun>;
  orchestratorAskHuman(
    ctx: OrchestratorCommandExecContext,
    input: {
      runId: string;
      idempotencyKey: string;
      expectedDecisionVersion: number;
      questionText: string;
      options?: string[];
      nodeId?: string;
      expiresInMs?: number;
    },
  ): ReturnType<typeof executeOrchestratorAskHuman>;
  waitForIdle(runId?: string): Promise<void>;
  shutdown(): Promise<void>;
}

interface ActiveRunControl {
  controller: AbortController;
  promise: Promise<void>;
  reason?:
    | 'pause'
    | 'cancel'
    | 'budget_exceeded'
    | 'shutdown'
    | 'superseded_by_blueprint_proposal';
  finalizingTerminal?: boolean;
}

function deriveTitle(prompt: string): string {
  const oneLine = prompt.replace(/\s+/gu, ' ').trim();
  return oneLine.length > 48 ? `${oneLine.slice(0, 47)}…` : oneLine || '未命名任务';
}

function slugifyId(text: string, prefix: string): string {
  const ascii = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32);
  const candidate = ascii && /^[a-z]/u.test(ascii) ? ascii : `${prefix}-${Date.now().toString(36).slice(-5)}`;
  return candidate;
}

function classifyUiCategory(
  status: WorkflowStatus,
  pauseReason: WorkflowPauseReason | null,
  blueprintStatus: BlueprintStatus | null,
): 'running' | 'attention' | 'done' {
  if (status === 'passed' || status === 'cancelled') return 'done';
  if (
    status === 'failed' ||
    status === 'blocked' ||
    status === 'paused' ||
    pauseReason !== null ||
    blueprintStatus === 'review' ||
    blueprintStatus === 'failed'
  ) {
    return 'attention';
  }
  return 'running';
}

export function createWorkbenchRuntime(
  options: CreateWorkbenchRuntimeOptions,
): WorkbenchRuntime {
  const {
    db,
    writeQueue,
    repoPath,
    builtInRolesDir,
    builtInWorkflowsDir,
    userHome,
    discovery,
    resolver,
    legacyController,
    eventBus,
  } = options;

  const repositories =
    options.repositories ?? createRepositories(db, writeQueue);
  const commandGateway =
    options.commandGateway ?? createCommandGateway({ repositories });
  const worktreeManager =
    options.worktreeManager ??
    createWorktreeManager({ repositories, gateway: commandGateway, db });
  const contextManager =
    options.contextManager ??
    createContextManager({ db, writeQueue, repoPath });
  const sessionStore =
    options.sessionStore ?? createSessionEventStore(db, writeQueue);
  const subprocessRegistry =
    options.subprocessRegistry ?? createSubprocessRegistry();
  const artifactStore = createArtifactStore({ repoPath, repositories, db });
  const placementHubBridge = options.placementHubBridge ?? null;
  const auditLogger =
    options.auditLogger ??
    createAuditLogger({ repositories, db, writeQueue });
  const handoffManager = createExternalHandoffManager({
    db,
    writeQueue,
    repoPath,
  });
  const circuitBreaker = options.circuitBreaker ?? new ModelCircuitBreaker();
  const liveSteerHub = new ActiveTurnSteerHub();
  const getHubSettings = options.getHubSettings ?? (() => DEFAULT_HUB_SETTINGS);
  const failoverBackoffBaseMs = options.failoverBackoffBaseMs ?? 2000;

  let shuttingDown = false;
  const activeRuns = new Map<string, ActiveRunControl>();
  const liveNodeTraces = new Map<string, string[]>();
  const liveNodeErrors = new Map<string, string>();

  // Recover any unconverted v12 legacy local reservations on startup across ALL Run statuses (MF-13)
  if (!db.isReadOnlyConnection) {
    try {
      recoverAllLegacyV12LocalReservations(db);
    } catch {
      // Non-fatal on uninitialized test DBs; periodic sweep retries cleanly
    }
  }

  function normalizeProviderOverrides(
    model?: string,
    effort?: string,
  ): RoleProviderOverrides | undefined {
    const out: RoleProviderOverrides = {};
    if (model && model !== 'default') out.model = model;
    if (effort && effort !== 'default') out.effort = effort;
    return Object.keys(out).length > 0 ? out : undefined;
  }

  function persistAttemptArtifacts(input: {
    runId: string;
    attemptId: string;
    prompt: string;
    contextManifest: Record<string, unknown>;
  }): {
    promptPath: string;
    promptSha256: string;
    contextManifestPath: string;
    contextManifestSha256: string;
  } {
    const promptRel = `.tekon/runs/${input.runId}/attempts/${input.attemptId}/prompt.redacted.md`;
    const manifestRel = `.tekon/runs/${input.runId}/attempts/${input.attemptId}/context-manifest.json`;
    const redactedPrompt = redactSecrets(input.prompt).content;
    const manifestJson = JSON.stringify(input.contextManifest, null, 2);
    writeFileAtomically(resolveSafeTekonPath(repoPath, promptRel), redactedPrompt);
    writeFileAtomically(resolveSafeTekonPath(repoPath, manifestRel), manifestJson);
    return {
      promptPath: promptRel,
      promptSha256: createHash('sha256').update(redactedPrompt).digest('hex'),
      contextManifestPath: manifestRel,
      contextManifestSha256: createHash('sha256').update(manifestJson).digest('hex'),
    };
  }

  async function recordAudit(
    runId: string,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      await auditLogger.append({ runId, type, payload });
    } catch {
      // non-fatal audit append guard
    }
  }

  function recordBlueprintVersionSync(input: {
    runId: string;
    source: BlueprintVersionRecord['source'];
    blueprint: DynamicBlueprint;
    note?: string;
    attemptId?: string;
    probeCatalogSha256?: string;
    probeCatalogJson?: string;
  }): number {
    const row = db
      .prepare(
        `select coalesce(max(version), 0) as max_v from blueprint_versions where run_id = ?`,
      )
      .get(input.runId) as { max_v: number };
    const version = (row?.max_v ?? 0) + 1;
    db.prepare(
      `insert into blueprint_versions (
         id, run_id, version, source, blueprint_json, summary, note, attempt_id,
         probe_catalog_sha256, probe_catalog_json, created_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `bpv_${randomUUID()}`,
      input.runId,
      version,
      input.source,
      JSON.stringify(input.blueprint),
      input.blueprint.summary ?? null,
      input.note ?? null,
      input.attemptId ?? null,
      input.probeCatalogSha256 ?? null,
      input.probeCatalogJson ?? null,
      new Date().toISOString(),
    );
    return version;
  }

  async function recordBlueprintVersion(input: {
    runId: string;
    source: BlueprintVersionRecord['source'];
    blueprint: DynamicBlueprint;
    note?: string;
    attemptId?: string;
    probeCatalogSha256?: string;
    probeCatalogJson?: string;
  }): Promise<number> {
    let version = 1;
    await writeQueue.enqueue(() => {
      version = recordBlueprintVersionSync(input);
    });
    return version;
  }

  function resolveDiffEndpoints(
    runId: string,
    scopeKind: DiffScopeKind,
    nodeId?: string,
  ): { baseSha: string; headSha: string; worktreePath?: string } {
    const task = getTaskDetail(runId);
    const activeLease = (
      nodeId
        ? db
            .prepare(
              `select worktree_path, base_head from worktree_leases
               where run_id = ? and node_id = ? and released_at is null
               order by created_at desc limit 1`,
            )
            .get(runId, nodeId)
        : db
            .prepare(
              `select worktree_path, base_head from worktree_leases
               where run_id = ? and released_at is null
               order by created_at desc limit 1`,
            )
            .get(runId)
    ) as { worktree_path: string; base_head: string | null } | undefined;

    const anyLease = db
      .prepare(
        `select worktree_path, base_head from worktree_leases
         where run_id = ? order by created_at asc limit 1`,
      )
      .get(runId) as { worktree_path: string; base_head: string | null } | undefined;

    const resolveHead = (): string => {
      try {
        return execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: repoPath,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      } catch {
        return 'HEAD';
      }
    };

    if (scopeKind === 'live') {
      const wt = activeLease?.worktree_path ?? anyLease?.worktree_path;
      if (!wt || !existsSync(wt)) {
        throw new Error('NO_ACTIVE_WORKTREE: 当前任务没有可审查的活动 worktree。');
      }
      const base = activeLease?.base_head ?? anyLease?.base_head ?? resolveHead();
      const head = (() => {
        try {
          return execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: wt,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          }).trim();
        } catch {
          return base;
        }
      })();
      return { baseSha: base, headSha: head, worktreePath: wt };
    }

    if (scopeKind === 'node') {
      if (!nodeId) {
        throw new Error('NODE_ID_REQUIRED: node 范围 Diff 必须指定 nodeId。');
      }
      const node = task.nodes.find((n) => n.id === nodeId);
      if (!node) {
        throw new Error(`NODE_NOT_FOUND: 节点 '${nodeId}' 不存在。`);
      }
      const leaseRow = db
        .prepare(
          `select base_head, released_at from worktree_leases
           where run_id = ? and node_id = ? order by created_at desc limit 1`,
        )
        .get(runId, nodeId) as { base_head: string | null; released_at: string | null } | undefined;
      const remoteBaseRow = db
        .prepare('select remote_base_sha from nodes where id = ? and run_id = ?')
        .get(nodeId, runId) as { remote_base_sha: string | null } | undefined;
      const hasActiveLocalLease = Boolean(leaseRow && !leaseRow.released_at && leaseRow.base_head);
      const headSha = node.commitSha ?? task.sourceCommit ?? resolveHead();
      const baseSha = hasActiveLocalLease
        ? leaseRow!.base_head!
        : (remoteBaseRow?.remote_base_sha ?? leaseRow?.base_head ?? task.sourceCommit ?? `${headSha}~1`);
      return { baseSha, headSha };
    }

    // Default: run scope — prefer frozen initial_base_commit for full-remote & mixed runs!
    const wfBaseRow = db
      .prepare('select initial_base_commit from workflow_instances where id = ?')
      .get(runId) as { initial_base_commit: string | null } | undefined;
    const headSha = task.sourceCommit ?? resolveHead();
    const baseSha = wfBaseRow?.initial_base_commit ?? anyLease?.base_head ?? resolveHead();
    return { baseSha, headSha };
  }

  function resolveActiveWorktreeForEscape(
    runId: string,
    nodeId?: string,
  ): string {
    const task = getTaskDetail(runId);
    if (task.mergeConflict?.worktreePath && existsSync(task.mergeConflict.worktreePath)) {
      return task.mergeConflict.worktreePath;
    }
    const row = (
      nodeId
        ? db
            .prepare(
              `select worktree_path from worktree_leases
               where run_id = ? and node_id = ? and released_at is null
               order by created_at desc limit 1`,
            )
            .get(runId, nodeId)
        : db
            .prepare(
              `select worktree_path from worktree_leases
               where run_id = ? and released_at is null
               order by created_at desc limit 1`,
            )
            .get(runId)
    ) as { worktree_path: string } | undefined;
    if (row?.worktree_path && existsSync(row.worktree_path)) {
      return row.worktree_path;
    }
    throw new Error('NO_ACTIVE_WORKTREE: 当前任务没有可接管的活动 worktree。');
  }

  function listExecutionAttempts(runId: string): ExecutionAttemptRecord[] {
    const rows = db
      .prepare(
        `select id, run_id, node_id, kind, role_id, attempt_generation, status,
                driver, model, effort, prompt_path, prompt_sha256,
                context_manifest_path, context_manifest_sha256, source_commit,
                input_tokens, cached_input_tokens, cache_write_tokens, output_tokens,
                total_input_tokens, cache_reuse_percent, cost_usd, duration_ms,
                error_message, started_at, completed_at
         from execution_attempts
         where run_id = ?
         order by started_at asc, rowid asc`,
      )
      .all(runId) as Array<{
      id: string;
      run_id: string;
      node_id: string | null;
      kind: ExecutionAttemptRecord['kind'];
      role_id: string;
      attempt_generation: number;
      status: string;
      driver: string | null;
      model: string | null;
      effort: string | null;
      prompt_path: string | null;
      prompt_sha256: string | null;
      context_manifest_path: string | null;
      context_manifest_sha256: string | null;
      source_commit: string | null;
      input_tokens: number | null;
      cached_input_tokens: number | null;
      cache_write_tokens: number | null;
      output_tokens: number | null;
      total_input_tokens: number | null;
      cache_reuse_percent: number | null;
      cost_usd: number | null;
      duration_ms: number | null;
      error_message: string | null;
      started_at: string;
      completed_at: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      nodeId: r.node_id,
      kind: r.kind,
      roleId: r.role_id,
      attemptGeneration: r.attempt_generation,
      status: r.status,
      driver: r.driver,
      model: r.model,
      effort: r.effort,
      promptPath: r.prompt_path,
      promptSha256: r.prompt_sha256,
      contextManifestPath: r.context_manifest_path,
      contextManifestSha256: r.context_manifest_sha256,
      sourceCommit: r.source_commit,
      inputTokens: r.input_tokens,
      cachedInputTokens: r.cached_input_tokens,
      cacheWriteTokens: r.cache_write_tokens,
      outputTokens: r.output_tokens,
      totalInputTokens: r.total_input_tokens,
      cacheReusePercent: r.cache_reuse_percent,
      costUsd: r.cost_usd,
      durationMs: r.duration_ms,
      errorMessage: r.error_message,
      startedAt: r.started_at,
      completedAt: r.completed_at,
    }));
  }

  function getAttemptDetail(
    runId: string,
    attemptId: string,
  ): ExecutionAttemptDetail {
    const attempt = listExecutionAttempts(runId).find((a) => a.id === attemptId);
    if (!attempt) {
      throw new Error(`ATTEMPT_NOT_FOUND: 执行记录 '${attemptId}' 不存在。`);
    }
    const invRows = db
      .prepare(
        `select id, attempt_id, run_id, node_id, driver, model, effort,
                resume_thread_id, returned_thread_id, resume_fallback,
                exit_code, timed_out, cancelled, stdout_path, stderr_path,
                input_tokens, cached_input_tokens, cache_write_tokens, output_tokens,
                total_input_tokens, cache_reuse_percent, cost_usd, duration_ms, created_at
         from provider_invocations
         where attempt_id = ? and run_id = ?
         order by created_at asc, rowid asc`,
      )
      .all(attemptId, runId) as Array<{
      id: string;
      attempt_id: string;
      run_id: string;
      node_id: string | null;
      driver: string;
      model: string | null;
      effort: string | null;
      resume_thread_id: string | null;
      returned_thread_id: string | null;
      resume_fallback: number;
      exit_code: number | null;
      timed_out: number;
      cancelled: number;
      stdout_path: string | null;
      stderr_path: string | null;
      input_tokens: number | null;
      cached_input_tokens: number | null;
      cache_write_tokens: number | null;
      output_tokens: number | null;
      total_input_tokens: number | null;
      cache_reuse_percent: number | null;
      cost_usd: number | null;
      duration_ms: number | null;
      created_at: string;
    }>;

    const invocations: ProviderInvocationRecord[] = invRows.map((r) => ({
      id: r.id,
      attemptId: r.attempt_id,
      runId: r.run_id,
      nodeId: r.node_id,
      driver: r.driver,
      model: r.model,
      effort: r.effort,
      resumeThreadId: r.resume_thread_id,
      returnedThreadId: r.returned_thread_id,
      resumeFallback: Boolean(r.resume_fallback),
      exitCode: r.exit_code,
      timedOut: Boolean(r.timed_out),
      cancelled: Boolean(r.cancelled),
      stdoutPath: r.stdout_path,
      stderrPath: r.stderr_path,
      inputTokens: r.input_tokens,
      cachedInputTokens: r.cached_input_tokens,
      cacheWriteTokens: r.cache_write_tokens,
      outputTokens: r.output_tokens,
      totalInputTokens: r.total_input_tokens,
      cacheReusePercent: r.cache_reuse_percent,
      costUsd: r.cost_usd,
      durationMs: r.duration_ms,
      createdAt: r.created_at,
    }));

    let promptRedacted: string | null = null;
    if (attempt.promptPath) {
      try {
        const abs = resolveSafeTekonPath(repoPath, attempt.promptPath);
        if (existsSync(abs)) promptRedacted = readFileSync(abs, 'utf8');
      } catch {
        promptRedacted = null;
      }
    }

    let contextManifest: Record<string, unknown> | null = null;
    if (attempt.contextManifestPath) {
      try {
        const abs = resolveSafeTekonPath(repoPath, attempt.contextManifestPath);
        if (existsSync(abs)) {
          contextManifest = JSON.parse(readFileSync(abs, 'utf8')) as Record<
            string,
            unknown
          >;
        }
      } catch {
        contextManifest = null;
      }
    }

    return { attempt, invocations, promptRedacted, contextManifest };
  }

  function listBlueprintVersions(runId: string): BlueprintVersionRecord[] {
    const rows = db
      .prepare(
        `select id, run_id, version, source, blueprint_json, summary, note, attempt_id, created_at
         from blueprint_versions
         where run_id = ?
         order by version asc`,
      )
      .all(runId) as Array<{
      id: string;
      run_id: string;
      version: number;
      source: BlueprintVersionRecord['source'];
      blueprint_json: string;
      summary: string | null;
      note: string | null;
      attempt_id: string | null;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      version: r.version,
      source: r.source,
      blueprint: JSON.parse(r.blueprint_json) as DynamicBlueprint,
      summary: r.summary,
      note: r.note,
      attemptId: r.attempt_id,
      createdAt: r.created_at,
    }));
  }

  async function getAuditSummary(runId: string): Promise<AuditVerifyDetailedResult> {
    return auditLogger.verifyDetailed(runId);
  }

  async function getAgentsSnapshot(
    opts?: { forceRefresh?: boolean },
  ): Promise<AgentDiscoverySnapshot> {
    const snap = await discovery.getSnapshot(opts);
    return applyAgentExecutability(snap, (id) => resolver.has(id));
  }

  async function refreshAgents(): Promise<AgentDiscoverySnapshot> {
    const snap = await discovery.refresh();
    return applyAgentExecutability(snap, (id) => resolver.has(id));
  }

  function detectTaskExecutor(input: {
    runId: string;
    demandSource: string | null;
    planSnapshot: string | null;
    hasJobs?: number;
  }): TaskExecutorKind {
    return classifyTaskExecutor(input);
  }

  function assertWorkbenchOwnedTask(task: TaskDetailView): void {
    if (task.executor !== 'workbench') {
      throw new Error(
        'LEGACY_TASK_READONLY: 旧版执行器创建的任务仅支持查看、暂停或终止，请通过原 CLI 或会话接口操作。',
      );
    }
  }

  function getWorkspaceInfo() {
    return { name: basename(repoPath) || repoPath, path: repoPath };
  }

  async function ensureWorkspaceRow(): Promise<string> {
    const existing = db
      .prepare('select id from workspaces where root = ? limit 1')
      .get(repoPath) as { id: string } | undefined;
    if (existing) return existing.id;
    const id = `ws_${randomUUID()}`;
    await writeQueue.enqueue(() => {
      db.prepare(
        `insert into workspaces (id, root, created_at) values (?, ?, ?)`,
      ).run(id, repoPath, new Date().toISOString());
    });
    return id;
  }

  async function emitEvent(
    sessionId: string | null,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<number | null> {
    if (!sessionId) return null;
    try {
      const ev = await sessionStore.appendEvent({
        sessionId,
        type,
        payload,
        visibility: 'ui-only',
        modelVisible: false,
      });
      eventBus?.publish(ev);
      return ev.seq;
    } catch {
      // non-fatal event projection error
      return null;
    }
  }

  /**
   * Single unified emitter for ALL Workbench-originated `budget_exceeded` pauses
   * (wave fanout, normal node execution, planning, and `updateTaskBudget`):
   * - Attaches the exact persisted `run_budget_notifications.id` (`budgetNotificationId`)
   * - Persists `session_event_seq` WITHOUT stamping `delivered_at` (leaving external Push/IM confirmation to Hub!)
   * - Deduplicates if `session_event_seq` was already written for this notification!
   */
  async function emitWorkbenchBudgetTripStatus(
    sessionId: string | null,
    runId: string,
  ): Promise<void> {
    if (!sessionId) return;
    try {
      const res = await writeQueue.enqueue(() =>
        ensureBudgetTripSessionEvent(db, {
          runId,
          sessionId,
        }),
      );
      if (res.inserted && res.event) {
        eventBus?.publish(res.event);
      }
    } catch {
      // non-fatal event projection error
    }
  }

  async function resolveRoleExecutionSpec(
    roleId: string,
    overrides?: {
      driver?: string;
      model?: string;
      effort?: string;
      executionTarget?: NodeExecutionTarget;
      workspace?: NodeWorkspace;
      fallbackPolicy?: FallbackPolicy;
      recommendation?: NodeRecommendation;
      placement?: NodePlacement;
      requires?: string[];
      /** When true (e.g. dynamic planning), external/human targets are NOT exempted and fail closed. */
      requireLocal?: boolean;
    },
  ): Promise<
    | { ok: true; snapshot: FrozenRoleSnapshot }
    | { ok: false; blocker: Omit<PreflightBlocker, 'nodeId' | 'nodeName'> }
  > {
    // I-03: Validate project roles BEFORE any agent discovery subprocess is spawned!
    assertAllProjectRolesSafe(repoPath);

    let loaded;
    try {
      loaded = loadRole({
        role: roleId,
        repoPath,
        builtInRolesDir,
        userHome,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.includes('PROJECT_EXEC_INJECTION_DENIED')) {
        throw err;
      }
      return {
        ok: false,
        blocker: {
          roleId,
          agentId: 'unknown',
          status: 'missing_role',
          message: `角色「${roleId}」不存在或已损坏`,
        },
      };
    }

    const discoverySnap = await getAgentsSnapshot();
    const readyAgents = discoverySnap.agents.filter((a) => isAgentExecutable(a));
    const probeCatalog = buildSanitizedProbeCatalog(discoverySnap);

    const declaredDriver =
      overrides?.driver?.trim() || loaded.agent.driver?.trim();
    const effectiveTarget =
      overrides?.executionTarget ?? loaded.agent.executionTarget ?? 'local';
    const isExternalTarget =
      effectiveTarget === 'external' || effectiveTarget === 'human';
    const effectivePlacement = overrides?.placement ?? loaded.agent.placement;
    if (effectivePlacement) {
      validateNodePlacement(effectivePlacement, {
        workspace: overrides?.workspace ?? (roleId === 'coder' ? 'worktree' : 'none'),
        requires: overrides?.requires,
      });
    }
    // M4-G4: Remote-capable placements (`pin`/`prefer`) are exempt from local binary preflight;
    // their driver/capability eligibility is validated at remote dispatch / fallback time!
    const exemptLocalDriverPreflight =
      !overrides?.requireLocal &&
      (isExternalTarget ||
        effectivePlacement?.mode === 'pin' ||
        effectivePlacement?.mode === 'prefer');

    if (overrides?.requireLocal && isExternalTarget) {
      return {
        ok: false,
        blocker: {
          roleId,
          agentId: declaredDriver || effectiveTarget,
          status: 'unsupported',
          message: `动态编排角色「${loaded.agent.name ?? roleId}」声明为 ${effectiveTarget}，不支持作为本机动态编排器；请切换为本机可执行 Agent 角色`,
        },
      };
    }

    const isReadOnlyWs =
      (overrides?.workspace ?? (roleId === 'coder' ? 'worktree' : 'none')) ===
      'none';
    const hasRequiredMcp = Boolean(loaded.agent.mcps?.some((m) => m.required));

    const binding = resolveNodeAgentBinding({
      nodeExplicit: {
        driver: overrides?.driver,
        model: overrides?.model,
        effort: overrides?.effort,
      },
      roleDefault: {
        driver: loaded.agent.driver,
        model: loaded.agent.model,
        effort: loaded.agent.effort,
      },
      recommendation: overrides?.recommendation,
      systemDefault: {
        driver:
          readyAgents[0]?.id ||
          (isExternalTarget ? 'external' : resolver.defaultDriver),
      },
      catalog: probeCatalog,
      readOnlyWorkspace: isReadOnlyWs,
      requiresDynamicMcp: hasRequiredMcp,
    });

    const driver =
      declaredDriver ||
      binding.driver ||
      readyAgents[0]?.id ||
      (isExternalTarget ? 'external' : resolver.defaultDriver);
    const agent = discoverySnap.agents.find((a) => a.id === driver);

    if (!exemptLocalDriverPreflight && !resolver.has(driver)) {
      return {
        ok: false,
        blocker: {
          roleId,
          agentId: driver,
          status: 'unsupported',
          message:
            agent?.unsupportedHint ??
            `执行驱动「${driver}」尚未注册到当前运行时，请在设置中切换为可用 Agent`,
          installHint: agent?.installHint,
        },
      };
    }

    if (!exemptLocalDriverPreflight && driver !== 'mock' && !isAgentExecutable(agent)) {
      const status =
        agent?.status === 'unauthenticated'
          ? 'unauthenticated'
          : agent?.status === 'unsupported'
            ? 'unsupported'
            : 'not_installed';
      return {
        ok: false,
        blocker: {
          roleId,
          agentId: driver,
          status,
          message:
            status === 'unauthenticated'
              ? `Agent「${driver}」未登录，无法启动`
              : status === 'unsupported'
                ? agent?.unsupportedHint ??
                  `执行驱动「${driver}」尚未注册到当前运行时，请在设置中切换为可用 Agent`
                : `Agent「${driver}」未安装或未就绪，无法启动`,
          loginHint: agent?.loginHint,
          installHint: agent?.installHint,
        },
      };
    }

    const model =
      overrides?.model?.trim() ||
      loaded.agent.model?.trim() ||
      binding.model ||
      agent?.models[0] ||
      'default';
    const effort =
      overrides?.effort?.trim() ||
      loaded.agent.effort?.trim() ||
      binding.effort ||
      agent?.efforts[0] ||
      'default';

    if (model && model !== 'default') {
      assertSafeProviderOverrideValue('model', model);
    }
    if (effort && effort !== 'default') {
      assertSafeProviderOverrideValue('effort', effort);
    }

    // D2: Freeze global Skills & verify trusted MCPs at admission time
    const frozenSkills = loaded.agent.skills?.length
      ? resolveAndFreezeRoleSkills(loaded.agent.skills, { userHome }).skills
      : undefined;

    let frozenMcpFingerprints: Record<string, string> | undefined;
    if (loaded.agent.mcps?.length && !isExternalTarget) {
      const mcpPlan = resolveRoleMcpPlan({
        refs: loaded.agent.mcps,
        readOnlyWorkspace: isReadOnlyWs,
        driverSupportsDynamicMcp: supportsDynamicMcp(driver),
        driverName: driver,
        userHome,
      });
      // MF-07: Always freeze the exact admission-allowed MCP set (even if empty `{}` so failover never expands it!)
      frozenMcpFingerprints = Object.fromEntries(
        mcpPlan.mounted.map((m) => [m.id, m.configSha256]),
      );
    }

    return {
      ok: true,
      snapshot: {
        roleId,
        name: loaded.agent.name ?? roleId,
        driver,
        model,
        effort,
        systemPrompt: loaded.systemPrompt,
        isolated: Boolean(loaded.agent.isolated),
        ...(loaded.agent.executionTarget
          ? { executionTarget: loaded.agent.executionTarget }
          : {}),
        ...(loaded.agent.capabilities?.length
          ? { capabilities: [...loaded.agent.capabilities] }
          : {}),
        ...(frozenSkills?.length ? { skills: frozenSkills } : {}),
        ...(loaded.agent.mcps?.length
          ? { mcps: loaded.agent.mcps.map((m) => ({ ...m })) }
          : {}),
        ...(frozenMcpFingerprints ? { frozenMcpFingerprints } : {}),
        ...(loaded.agent.fallbacks?.length
          ? { fallbacks: loaded.agent.fallbacks.map((f) => ({ ...f })) }
          : {}),
        ...(overrides?.fallbackPolicy ?? loaded.agent.fallbackPolicy
          ? {
              fallbackPolicy:
                overrides?.fallbackPolicy ?? loaded.agent.fallbackPolicy,
            }
          : {}),
        ...(loaded.agent.fallbackOnAuthError !== undefined
          ? { fallbackOnAuthError: loaded.agent.fallbackOnAuthError }
          : {}),
        ...(loaded.agent.maxCostMultiplier !== undefined
          ? { maxCostMultiplier: loaded.agent.maxCostMultiplier }
          : {}),
        ...(effectivePlacement ? { placement: effectivePlacement } : {}),
      },
    };
  }

  function getSessionIdForRun(runId: string): string | null {
    const row = db
      .prepare('select id from sessions where run_id = ? order by created_at desc limit 1')
      .get(runId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  function listTasks(
    opts: { filter?: 'all' | 'running' | 'attention' | 'done'; q?: string } = {},
  ): TaskListItem[] {
    const rows = db
      .prepare(
        `select wi.id as run_id,
                (select s.id from sessions s where s.run_id = wi.id order by s.created_at desc limit 1) as session_id,
                d.title as title,
                d.source as demand_source,
                wi.mode as mode,
                wi.plan_snapshot as plan_snapshot,
                wi.status as status,
                wi.pause_reason as pause_reason,
                wi.blueprint_status as blueprint_status,
                wi.created_at as created_at,
                wi.updated_at as updated_at,
                (select count(*) from jobs j join sessions s on s.id = j.session_id where s.run_id = wi.id) as job_count,
                (select count(*) from nodes n where n.run_id = wi.id) as total_nodes,
                (select count(*) from nodes n where n.run_id = wi.id and n.status = 'passed') as completed_nodes
         from workflow_instances wi
         join demands d on d.id = wi.demand_id
         order by wi.updated_at desc`,
      )
      .all() as Array<{
      run_id: string;
      session_id: string | null;
      title: string;
      demand_source: string | null;
      mode: 'static' | 'dynamic' | null;
      plan_snapshot: string | null;
      status: WorkflowStatus;
      pause_reason: WorkflowPauseReason | null;
      blueprint_status: BlueprintStatus | null;
      created_at: string;
      updated_at: string;
      job_count: number;
      total_nodes: number;
      completed_nodes: number;
    }>;

    const query = (opts.q ?? '').trim().toLowerCase();
    const filter = opts.filter ?? 'all';

    const items: TaskListItem[] = [];
    for (const r of rows) {
      let templateName = r.mode === 'dynamic' ? '动态编排' : '工作流';
      if (r.plan_snapshot) {
        try {
          const snap = JSON.parse(r.plan_snapshot) as {
            templateName?: string;
            template?: { name?: string };
          };
          templateName = snap.templateName ?? snap.template?.name ?? templateName;
        } catch {
          // ignore
        }
      }
      const mode = r.mode ?? 'static';
      const executor = detectTaskExecutor({
        runId: r.run_id,
        demandSource: r.demand_source,
        planSnapshot: r.plan_snapshot,
        hasJobs: r.job_count,
      });
      const uiCategory = classifyUiCategory(
        r.status,
        r.pause_reason,
        r.blueprint_status,
      );
      if (filter !== 'all' && uiCategory !== filter) continue;
      if (
        query &&
        !r.title.toLowerCase().includes(query) &&
        !templateName.toLowerCase().includes(query)
      ) {
        continue;
      }

      let progressLabel = `${r.completed_nodes}/${r.total_nodes}`;
      if (r.status === 'cancelled') {
        progressLabel = '已取消';
      } else if (mode === 'dynamic' && r.blueprint_status === 'planning') {
        progressLabel = '编排中';
      } else if (mode === 'dynamic' && r.blueprint_status === 'review') {
        progressLabel = '蓝图待确认';
      } else if (mode === 'dynamic' && r.blueprint_status === 'failed') {
        progressLabel = '编排失败';
      } else if (r.status === 'failed') {
        progressLabel = `${r.completed_nodes}/${r.total_nodes} 失败`;
      } else if (r.pause_reason === 'confirm_checkpoint') {
        progressLabel = `${r.completed_nodes}/${r.total_nodes} 待确认`;
      } else if (r.pause_reason === 'awaiting_external') {
        progressLabel = `${r.completed_nodes}/${r.total_nodes} 待外部交接`;
      } else if (r.pause_reason === 'user_pause') {
        progressLabel = '已暂停';
      }

      items.push({
        runId: r.run_id,
        sessionId: r.session_id,
        executor,
        canControl: executor === 'workbench' || Boolean(legacyController),
        title: r.title,
        mode,
        templateName,
        status: r.status,
        pauseReason: r.pause_reason,
        blueprintStatus: r.blueprint_status,
        uiCategory,
        progressLabel,
        completedNodes: r.completed_nodes,
        totalNodes: r.total_nodes,
        updatedAt: r.updated_at,
        createdAt: r.created_at,
      });
    }
    return items;
  }

  function getTaskDetail(runId: string): TaskDetailView {
    const row = db
      .prepare(
        `select wi.id as run_id,
                d.title as title,
                d.body as prompt,
                d.source as demand_source,
                wi.mode as mode,
                wi.plan_snapshot as plan_snapshot,
                wi.status as status,
                wi.pause_reason as pause_reason,
                wi.run_attention_message as run_attention_message,
                wi.decision_version as decision_version,
                wi.source_commit as source_commit,
                wi.initial_base_commit as initial_base_commit,
                wi.merge_conflict_json as merge_conflict_json,
                wi.blueprint_json as blueprint_json,
                wi.blueprint_status as blueprint_status,
                wi.blueprint_origin_principal_id as blueprint_origin_principal_id,
                wi.blueprint_origin_source as blueprint_origin_source,
                wi.current_node_id as current_node_id,
                wi.last_role_id as last_role_id,
                wi.created_at as created_at,
                wi.updated_at as updated_at,
                (select count(*) from jobs j join sessions s on s.id = j.session_id where s.run_id = wi.id) as job_count
         from workflow_instances wi
         join demands d on d.id = wi.demand_id
         where wi.id = ?`,
      )
      .get(runId) as
      | {
          run_id: string;
          title: string;
          prompt: string;
          demand_source: string | null;
          mode: 'static' | 'dynamic' | null;
          plan_snapshot: string | null;
          status: WorkflowStatus;
          pause_reason: WorkflowPauseReason | null;
          run_attention_message: string | null;
          decision_version: number | null;
          source_commit: string | null;
          initial_base_commit: string | null;
          merge_conflict_json: string | null;
          blueprint_json: string | null;
          blueprint_status: BlueprintStatus | null;
          blueprint_origin_principal_id: string | null;
          blueprint_origin_source: string | null;
          current_node_id: string | null;
          last_role_id: string | null;
          created_at: string;
          updated_at: string;
          job_count: number;
        }
      | undefined;

    if (!row) {
      throw new Error(`TASK_NOT_FOUND: 任务 '${runId}' 不存在。`);
    }

    const executor = detectTaskExecutor({
      runId: row.run_id,
      demandSource: row.demand_source,
      planSnapshot: row.plan_snapshot,
      hasJobs: row.job_count,
    });

    let templateId: string | null = null;
    let templateName = row.mode === 'dynamic' ? '动态编排' : '工作流';
    if (row.plan_snapshot) {
      try {
        const snap = JSON.parse(row.plan_snapshot) as {
          templateId?: string;
          templateName?: string;
          template?: { id?: string; name?: string };
        };
        templateId = snap.templateId ?? snap.template?.id ?? null;
        templateName = snap.templateName ?? snap.template?.name ?? templateName;
      } catch {
        // ignore
      }
    }

    let blueprint: DynamicBlueprint | null = null;
    if (row.blueprint_json) {
      try {
        blueprint = JSON.parse(row.blueprint_json) as DynamicBlueprint;
      } catch {
        blueprint = null;
      }
    }

    const nodeRows = db
      .prepare(
        `select id, name, role, status, node_order, resolved_driver, resolved_model,
                resolved_effort, frozen_role_json, context_mode, doc_key, expected_doc,
                confirm_after, attempt_generation, rework_count, duration_ms,
                token_input, token_cached, token_cache_write, token_output,
                cache_reuse_percent, cost_usd, execution_target, requires_capabilities,
                workspace, dependencies, write_scope_json, is_merge_node, branch_name, commit_sha,
                fallback_state_json, placement_json, active_owner_kind,
                active_worker_job_id, active_worker_attempt, resolved_worker_id,
                pause_reason, attention_message, last_diagnostic_code, last_diagnostic_source
         from nodes
         where run_id = ?
         order by node_order asc, id asc`,
      )
      .all(runId) as Array<{
      id: string;
      name: string | null;
      role: Role;
      status: NodeStatus;
      node_order: number;
      resolved_driver: string | null;
      resolved_model: string | null;
      resolved_effort: string | null;
      frozen_role_json: string | null;
      context_mode: NodeContextMode | null;
      doc_key: string | null;
      expected_doc: string | null;
      confirm_after: number | null;
      attempt_generation: number | null;
      rework_count: number | null;
      duration_ms: number | null;
      token_input: number | null;
      token_cached: number | null;
      token_cache_write: number | null;
      token_output: number | null;
      cache_reuse_percent: number | null;
      cost_usd: number | null;
      execution_target: NodeExecutionTarget | null;
      requires_capabilities: string | null;
      workspace: 'worktree' | 'none' | null;
      dependencies: string | null;
      write_scope_json: string | null;
      is_merge_node: number | null;
      branch_name: string | null;
      commit_sha: string | null;
      fallback_state_json: string | null;
      placement_json: string | null;
      active_owner_kind: string | null;
      active_worker_job_id: string | null;
      active_worker_attempt: number | null;
      resolved_worker_id: string | null;
      pause_reason: WorkflowPauseReason | null;
      attention_message: string | null;
    }>;

    const generalEntries = contextManager.listGeneralEntries(runId);
    const archives = contextManager.listArchives(runId);
    const latestAttemptByNodeGen = new Map<
      string,
      { kind: string; driver: string | null }
    >();
    const attemptRows = db
      .prepare(
        `select node_id, attempt_generation, kind, driver
         from execution_attempts
         where run_id = ? and node_id is not null
         order by started_at asc, rowid asc`,
      )
      .all(runId) as Array<{
      node_id: string;
      attempt_generation: number | null;
      kind: string;
      driver: string | null;
    }>;
    for (const att of attemptRows) {
      latestAttemptByNodeGen.set(
        `${att.node_id}:${att.attempt_generation ?? 1}`,
        { kind: att.kind, driver: att.driver },
      );
    }

    const externalTaskNodeGens = new Set<string>();
    const extRows = db
      .prepare(
        `select et.node_id as node_id, ea.attempt_generation as attempt_generation
         from external_tasks et
         left join execution_attempts ea on ea.id = et.attempt_id
         where et.run_id = ?`,
      )
      .all(runId) as Array<{
      node_id: string;
      attempt_generation: number | null;
    }>;
    for (const ext of extRows) {
      if (ext.attempt_generation != null) {
        externalTaskNodeGens.add(`${ext.node_id}:${ext.attempt_generation}`);
      }
    }

    const nodes: TaskNodeView[] = nodeRows.map((n, idx) => {
      const handoff = generalEntries
        .filter((e) => e.kind === 'handoff' && e.nodeId === n.id)
        .at(-1);
      const traceArchive = archives.find(
        (a) => a.kind === 'private_trace' && a.nodeId === n.id,
      );
      const liveLines = liveNodeTraces.get(`${runId}:${n.id}`) ?? [];
      let traceLines = liveLines;
      if (traceLines.length === 0 && traceArchive) {
        try {
          const { content } = contextManager.getArchiveContent(
            runId,
            traceArchive.id,
          );
          traceLines = content
            .split(/\r?\n/u)
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(-30);
        } catch {
          traceLines = [];
        }
      }

      let roleIsolated = n.role === 'reviewer';
      if (n.frozen_role_json) {
        try {
          const f = JSON.parse(n.frozen_role_json) as { isolated?: boolean };
          if (typeof f.isolated === 'boolean') roleIsolated = f.isolated;
        } catch {
          // ignore
        }
      }

      let reuseAnchorOrder: number | null = null;
      let reuseMode: TaskNodeView['reuseMode'] =
        n.context_mode === 'isolated' || roleIsolated ? 'isolated' : 'new';
      if (reuseMode !== 'isolated') {
        for (let i = idx - 1; i >= 0; i -= 1) {
          if (nodeRows[i]!.role === n.role) {
            reuseAnchorOrder = i + 1;
            const rs = contextManager.getRoleSession(runId, n.role);
            const sameDriver =
              !rs?.driver || !n.resolved_driver || rs.driver === n.resolved_driver;
            reuseMode = resolveSameRoleReuseMode(
              n.context_mode ?? 'auto',
              sameDriver ? (rs?.reuseMode ?? 'reuse') : 'reset',
            );
            break;
          }
        }
      }

      const totalInput =
        n.token_cache_write != null
          ? (n.token_input ?? 0) + (n.token_cached ?? 0) + n.token_cache_write
          : n.token_input ?? 0;
      const cacheReusePercent =
        n.cache_reuse_percent ??
        (totalInput > 0 && n.token_cached != null
          ? Math.min(100, Math.round((n.token_cached / totalInput) * 100))
          : null);

      let requiresCapabilities: string[] = [];
      if (n.requires_capabilities) {
        try {
          const parsedCaps = JSON.parse(n.requires_capabilities);
          if (Array.isArray(parsedCaps)) {
            requiresCapabilities = parsedCaps.filter(
              (c): c is string => typeof c === 'string',
            );
          }
        } catch {
          requiresCapabilities = [];
        }
      }

      const declaredTarget: NodeExecutionTarget = n.execution_target ?? 'local';
      const attemptGen = n.attempt_generation ?? 1;
      const genKey = `${n.id}:${attemptGen}`;
      const latestAttempt = latestAttemptByNodeGen.get(genKey);
      const resolvedExecutionTarget: NodeExecutionTarget =
        declaredTarget === 'human'
          ? 'human'
          : declaredTarget === 'external'
            ? 'external'
            : latestAttempt?.kind === 'external' ||
                latestAttempt?.driver === 'external' ||
                externalTaskNodeGens.has(genKey)
              ? 'external'
              : 'local';

      const workspaceMode: 'worktree' | 'none' = n.workspace === 'none' ? 'none' : 'worktree';

      return {
        id: n.id,
        name: n.name ?? n.id,
        role: n.role,
        status: n.status,
        order: n.node_order,
        driver: n.resolved_driver ?? resolver.defaultDriver,
        model: n.resolved_model ?? 'default',
        effort: n.resolved_effort ?? 'default',
        contextMode: n.context_mode ?? 'auto',
        executionTarget: declaredTarget,
        resolvedExecutionTarget,
        workspace: workspaceMode,
        requiresWrite: workspaceMode !== 'none',
        requiresCapabilities,
        placement: (() => {
          if (!n.placement_json) return null;
          try {
            return JSON.parse(n.placement_json) as NodePlacement;
          } catch {
            return null;
          }
        })(),
        activeOwnerKind: n.active_owner_kind ?? null,
        activeWorkerJobId: n.active_worker_job_id ?? null,
        activeWorkerAttempt: n.active_worker_attempt ?? null,
        resolvedWorkerId: n.resolved_worker_id ?? null,
        pauseReason: n.pause_reason ?? null,
        attentionMessage: n.attention_message ?? null,
        lastDiagnosticCode: (n as { last_diagnostic_code?: string | null }).last_diagnostic_code ?? null,
        lastDiagnosticSource: (n as { last_diagnostic_source?: string | null }).last_diagnostic_source ?? null,
        docKey: n.doc_key ?? null,
        expectedDoc: n.expected_doc ?? null,
        confirmAfter: Boolean(n.confirm_after),
        attemptGeneration: n.attempt_generation ?? 1,
        reworkCount: n.rework_count ?? 0,
        durationMs: n.duration_ms ?? null,
        tokenInput: n.token_input ?? null,
        tokenCached: n.token_cached ?? null,
        tokenCacheWrite: n.token_cache_write ?? null,
        tokenOutput: n.token_output ?? null,
        cacheReusePercent,
        costUsd: n.cost_usd ?? null,
        handoffBrief: handoff?.content ?? null,
        traceSummary:
          traceArchive?.summary ||
          (traceLines.length > 0 ? `${traceLines.length} 条过程日志` : null),
        traceLines,
        errorMessage: liveNodeErrors.get(`${runId}:${n.id}`) ?? null,
        reuseAnchorOrder,
        reuseMode,
        dependencies: (() => {
          try {
            const p = JSON.parse(n.dependencies ?? '[]');
            return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [];
          } catch {
            return [];
          }
        })(),
        writeScope: (() => {
          try {
            const p = JSON.parse(n.write_scope_json ?? '[]');
            return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [];
          } catch {
            return [];
          }
        })(),
        isMergeNode: Boolean(n.is_merge_node),
        branchName: n.branch_name ?? null,
        commitSha: n.commit_sha ?? null,
        fallbackState: (() => {
          if (!n.fallback_state_json) return null;
          try {
            return JSON.parse(n.fallback_state_json) as Record<string, unknown>;
          } catch {
            return null;
          }
        })(),
      };
    });

    let mergeConflict: PersistedMergeState | null = null;
    if (row.merge_conflict_json) {
      try {
        mergeConflict = JSON.parse(row.merge_conflict_json) as PersistedMergeState;
      } catch {
        mergeConflict = null;
      }
    }
    const activeLeaseRow = db
      .prepare(
        `select worktree_path from worktree_leases
         where run_id = ? and released_at is null
         order by created_at desc limit 1`,
      )
      .get(runId) as { worktree_path: string } | undefined;

    const computeRunDiffMeta = (
      targetRunId: string,
      sourceCommit: string | null,
      initialBaseCommit: string | null,
      taskNodes: Array<{
        id: string;
        commitSha?: string | null;
        branchName?: string | null;
        resolvedWorkerId?: string | null;
        status: NodeStatus;
      }>,
    ): {
      initialBaseCommit: string | null;
      hasUnmergedRemoteBranches: boolean;
      diffState: 'no_changes' | 'ready' | 'pending_remote_merge' | 'mixed_partial';
    } => {
      // ONLY count CURRENT-generation remote Worker commits (never historical g1 Worker attempts after g2 local fallback! B4-MF-25 / C4-MF-24)
      const remoteWorkerNodeIds = new Set(
        (
          db
            .prepare(
              `select distinct ea.node_id
               from execution_attempts ea
               join nodes n on n.id = ea.node_id and n.run_id = ea.run_id
               where ea.run_id = ?
                 and ea.placement_kind = 'worker'
                 and ea.attempt_generation = n.attempt_generation`,
            )
            .all(targetRunId) as Array<{ node_id: string }>
        ).map((r) => r.node_id),
      );
      const committedRemote = taskNodes.filter(
        (n) =>
          Boolean(n.commitSha) &&
          n.status !== 'failed' &&
          (remoteWorkerNodeIds.has(n.id) ||
            Boolean(n.branchName?.startsWith('tekon-gen/'))),
      );
      let hasUnmerged = false;
      for (const n of committedRemote) {
        const sha = n.commitSha!;
        if (!sourceCommit) {
          hasUnmerged = true;
          break;
        }
        if (sha === sourceCommit) continue;
        try {
          execFileSync('git', ['merge-base', '--is-ancestor', sha, sourceCommit], {
            cwd: repoPath,
            stdio: 'ignore',
          });
        } catch {
          hasUnmerged = true;
          break;
        }
      }
      const hasPromotedChanges = Boolean(
        sourceCommit && initialBaseCommit && sourceCommit !== initialBaseCommit,
      );
      const diffState: 'no_changes' | 'ready' | 'pending_remote_merge' | 'mixed_partial' =
        hasUnmerged && hasPromotedChanges
          ? 'mixed_partial'
          : hasUnmerged
            ? 'pending_remote_merge'
            : hasPromotedChanges
              ? 'ready'
              : 'no_changes';
      return {
        initialBaseCommit,
        hasUnmergedRemoteBranches: hasUnmerged,
        diffState,
      };
    };

    const diffMeta = computeRunDiffMeta(
      runId,
      row.source_commit ?? null,
      row.initial_base_commit ?? null,
      nodes,
    );

    let blueprintEnvelopeViolations: RiskEnvelopeViolation[] = [];
    if (row.blueprint_status === 'review') {
      const latestBpVerRow = db
        .prepare('select version from blueprint_versions where run_id = ? order by version desc limit 1')
        .get(runId) as { version: number } | undefined;
      const latestReviewAudit = db
        .prepare(
          `select payload from audit_events
           where run_id = ? and type = 'orchestrator.blueprint.review_required'
           order by rowid desc limit 1`,
        )
        .get(runId) as { payload: string } | undefined;
      if (latestBpVerRow && latestReviewAudit?.payload) {
        try {
          const parsed = JSON.parse(latestReviewAudit.payload) as {
            blueprintVersion?: number;
            violations?: RiskEnvelopeViolation[];
          };
          if (
            parsed.blueprintVersion === latestBpVerRow.version &&
            Array.isArray(parsed.violations)
          ) {
            blueprintEnvelopeViolations = parsed.violations;
          }
        } catch {
          // ignore malformed audit payload
        }
      }
    }

    return {
      runId: row.run_id,
      sessionId: getSessionIdForRun(runId),
      executor,
      canControl: executor === 'workbench' || Boolean(legacyController),
      title: row.title,
      prompt: row.prompt,
      mode: row.mode ?? 'static',
      templateId,
      templateName,
      status: row.status,
      pauseReason: row.pause_reason,
      runAttentionMessage: row.run_attention_message ?? null,
      decisionVersion: row.decision_version ?? 0,
      sourceCommit: row.source_commit ?? null,
      initialBaseCommit: diffMeta.initialBaseCommit,
      diffState: diffMeta.diffState,
      hasUnmergedRemoteBranches: diffMeta.hasUnmergedRemoteBranches,
      mergeConflict,
      activeWorktreePath: activeLeaseRow?.worktree_path ?? null,
      blueprintStatus: row.blueprint_status,
      blueprintOriginPrincipalId: row.blueprint_origin_principal_id ?? null,
      blueprintOriginSource: row.blueprint_origin_source ?? null,
      blueprintEnvelopeViolations,
      blueprint,
      questions: listRunQuestionsSync(db, runId, { nowIso: new Date().toISOString(), limit: 50 }).items,
      currentNodeId: row.current_node_id,
      lastRoleId: row.last_role_id,
      nodes,
      documents: contextManager.listRunDocuments(runId),
      queuedConstraints: generalEntries.filter((e) => e.status === 'queued_next'),
      followUps: contextManager.listFollowUpTurns(runId),
      activeHandoff: handoffManager.getActiveOffer(runId),
      evidenceItems: handoffManager.listConfirmedEvidence(runId),
      budget: getRunBudgetSnapshot(db, runId),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function assertNotActivelyRunning(runId: string): void {
    if (activeRuns.has(runId)) {
      throw new Error('TASK_ALREADY_RUNNING: 任务正在执行中，请勿重复触发。');
    }
  }

  function launchBackground(
    runId: string,
    fn: (signal: AbortSignal, setPlanningGeneration: (gen: number) => void) => Promise<void>,
    meta?: { kind: 'planning' | 'execution'; planningGeneration?: number },
  ): void {
    assertNotActivelyRunning(runId);
    const controller = new AbortController();
    const control: ActiveRunControl = {
      controller,
      promise: Promise.resolve(),
    };
    let capturedPlanningGeneration = meta?.planningGeneration;
    const setPlanningGeneration = (gen: number) => {
      capturedPlanningGeneration = gen;
    };
    const promise = fn(controller.signal, setPlanningGeneration)
      .catch(async (err) => {
        const message = err instanceof Error ? err.message : String(err);
        const now = new Date().toISOString();
        try {
          let shouldEmitFailure = false;
          await writeQueue.enqueue(() => {
            const tx = db.transaction(() => {
              if (meta?.kind === 'planning') {
                const wfPlan = db
                  .prepare(
                    `select status, blueprint_status, planning_generation
                     from workflow_instances where id = ?`,
                  )
                  .get(runId) as
                  | {
                      status: string;
                      blueprint_status: string | null;
                      planning_generation: number | null;
                    }
                  | undefined;
                if (
                  !wfPlan ||
                  (wfPlan.blueprint_status !== 'planning' && wfPlan.blueprint_status !== null) ||
                  wfPlan.status === 'cancelled' ||
                  wfPlan.status === 'passed' ||
                  wfPlan.status === 'failed' ||
                  (capturedPlanningGeneration !== undefined &&
                    Number(wfPlan.planning_generation ?? 0) !== capturedPlanningGeneration)
                ) {
                  // Superseded or terminal planning run: clean exit without corrupting active state!
                  return;
                }
                const updPlan = db
                  .prepare(
                    `update workflow_instances
                     set status = 'failed', pause_reason = null, blueprint_status = 'failed',
                         blueprint_json = ?,
                         recompute_handled_seq = coalesce(recompute_requested_seq, 0),
                         updated_at = ?
                     where id = ?
                       and (blueprint_status = 'planning' or blueprint_status is null)
                       and status not in ('cancelled', 'passed', 'failed')
                       and coalesce(planning_generation, 0) = coalesce(?, coalesce(planning_generation, 0))
                       and coalesce(user_pause_active, 0) = 0
                       and coalesce(budget_stop_active, 0) = 0
                       and quarantine_reason is null
                       and coalesce(pause_reason, '') != 'budget_exceeded'
                       and (
                         status in ('running', 'pending')
                         or (status = 'paused' and pause_reason = 'awaiting_human_answer')
                       )`,
                  )
                  .run(
                    JSON.stringify({ nodes: [], error: message }),
                    now,
                    runId,
                    capturedPlanningGeneration ?? null,
                  );
                if (updPlan.changes === 1) {
                  closeOpenQuestionsInTx(runId, now);
                  shouldEmitFailure = true;
                }
                return;
              }
              const updWf = db
                .prepare(
                  `update workflow_instances
                   set status = 'failed', pause_reason = null, updated_at = ?
                   where id = ? and status in ('running', 'pending')`,
                )
                .run(now, runId);
              if (updWf.changes === 1) {
                db.prepare(
                  `update nodes set status = 'failed', active_owner_kind = null, active_owner_id = null, updated_at = ?
                   where run_id = ? and status = 'running'`,
                ).run(now, runId);
                db.prepare(
                  `update role_runs set status = 'failed', completed_at = ?
                   where run_id = ? and status = 'running'`,
                ).run(now, runId);
                closeOpenQuestionsInTx(runId, now);
                shouldEmitFailure = true;
              }
            });
            tx.immediate();
          });
          if (!shouldEmitFailure) return;
          const curNode = db
            .prepare(`select current_node_id from workflow_instances where id = ?`)
            .get(runId) as { current_node_id: string | null } | undefined;
          if (curNode?.current_node_id) {
            liveNodeErrors.set(`${runId}:${curNode.current_node_id}`, message);
          }
          await emitEvent(getSessionIdForRun(runId), 'workflow/status', {
            runId,
            status: 'failed',
            error: message,
          });
        } catch {
          // ignore secondary cleanup errors
        }
      })
      .finally(() => {
        if (activeRuns.get(runId) === control) {
          activeRuns.delete(runId);
          // Re-check persisted recompute_requested_seq so mixed parallel waves never lose a wakeup (closes B-MF-10!)
          try {
            if (!shuttingDown && !db.isClosed()) {
              const wfRecomp = db
                .prepare(
                  `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason,
                          recompute_requested_seq, recompute_handled_seq,
                          recompute_runner_id, recompute_runner_heartbeat_at
                   from workflow_instances where id = ?`,
                )
                .get(runId) as
                | {
                    status: string;
                    pause_reason: string | null;
                    user_pause_active: number | null;
                    budget_stop_active: number | null;
                    quarantine_reason: string | null;
                    recompute_requested_seq: number | null;
                    recompute_handled_seq: number | null;
                    recompute_runner_id: string | null;
                    recompute_runner_heartbeat_at: string | null;
                  }
                | undefined;
              const otherRunnerHoldsValidLease =
                Boolean(wfRecomp?.recompute_runner_id) &&
                Boolean(wfRecomp?.recompute_runner_heartbeat_at) &&
                Date.now() - Date.parse(wfRecomp!.recompute_runner_heartbeat_at!) < 30_000;
              if (
                wfRecomp &&
                !otherRunnerHoldsValidLease &&
                wfRecomp.status === 'running' &&
                !wfRecomp.pause_reason &&
                Number(wfRecomp.user_pause_active ?? 0) === 0 &&
                Number(wfRecomp.budget_stop_active ?? 0) === 0 &&
                !wfRecomp.quarantine_reason &&
                Number(wfRecomp.recompute_requested_seq ?? 0) > Number(wfRecomp.recompute_handled_seq ?? 0)
              ) {
                wakeRunExecutionInternal(runId);
              }
            }
          } catch {
            // ignore on shutdown
          }
        }
      });
    control.promise = promise;
    activeRuns.set(runId, control);
  }

  type ExecutableNodeRow = {
    id: string;
    name: string | null;
    role: Role;
    status: NodeStatus;
    workspace: NodeWorkspace;
    prompt: string | null;
    resolved_driver: string | null;
    resolved_model: string | null;
    resolved_effort: string | null;
    frozen_role_json: string | null;
    context_mode: NodeContextMode | null;
    doc_key: string | null;
    expected_doc: string | null;
    confirm_after: number | null;
    attempt_generation: number | null;
    node_order: number;
    execution_target: NodeExecutionTarget | null;
    requires_capabilities: string | null;
    dependencies: string | null;
    write_scope_json: string | null;
    is_merge_node: number | null;
    branch_name: string | null;
    commit_sha: string | null;
    placement_json: string | null;
    ephemeral_placement_override_json: string | null;
    is_parallel_writable: number | null;
    write_scope_sha256: string | null;
    active_owner_kind: string | null;
    active_worker_job_id: string | null;
    active_worker_attempt: number | null;
    resolved_worker_id: string | null;
    pause_reason: WorkflowPauseReason | null;
    attention_message: string | null;
    input_source_commit: string | null;
    effective_output_commit: string | null;
  };

  function closeOpenQuestionsInTx(targetRunId: string, ts: string): void {
    db.prepare(
      `update run_questions set status = 'cancelled', updated_at = ?
       where run_id = ? and status = 'open'`,
    ).run(ts, targetRunId);
  }

  function hasOpenUnexpiredRunQuestionInTx(targetRunId: string, nowTs = new Date().toISOString()): boolean {
    return Boolean(
      db
        .prepare(
          `select 1 from run_questions
           where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
           limit 1`,
        )
        .get(targetRunId, nowTs),
    );
  }

  function finalizeUnfreezeIfRunningInTx(
    targetRunId: string,
    derivedStatus: WorkflowStatus,
    dedupTag: string,
    ts: string,
  ): {
    freezeEpoch: number;
    outboxDedupKey: string;
    frozenAtIso: string;
    onlyHandoffClaims?: boolean;
  } | null {
    const wfRow = db
      .prepare(
        'select status, pause_reason, user_pause_active, freeze_epoch, queue_freeze_since_at from workflow_instances where id = ?',
      )
      .get(targetRunId) as
      | {
          status: string;
          pause_reason: string | null;
          user_pause_active: number | null;
          freeze_epoch: number | null;
          queue_freeze_since_at: string | null;
        }
      | undefined;
    if (!wfRow?.queue_freeze_since_at) return null;
    const fe = Number(wfRow.freeze_epoch ?? 0);
    const frozenAtIso = wfRow.queue_freeze_since_at;
    if (derivedStatus === 'running') {
      db.prepare(
        `update workflow_instances set queue_freeze_since_at = null, updated_at = ? where id = ?`,
      ).run(ts, targetRunId);
      const outboxDedupKey = `unfreeze:${targetRunId}:${dedupTag}:ep${fe}`;
      enqueueOrchestratorOutboxInTx(db, {
        dedupKey: outboxDedupKey,
        commandId: `unfreeze_${dedupTag}`,
        runId: targetRunId,
        actionKind: 'unfreeze_queued_jobs',
        payload: { expectedFreezeEpoch: fe, frozenAtIso },
        nowIso: ts,
      });
      return { freezeEpoch: fe, outboxDedupKey, frozenAtIso };
    }
    // R14-02: When clearing a blocking pause leaves the Run ONLY waiting on `awaiting_external`,
    // keep `queue_freeze_since_at` intact for `node_exec` siblings while unfreezing `handoff_claim` jobs
    // so the external handoff can be claimed and advance the Run!
    if (
      derivedStatus === 'paused' &&
      wfRow.pause_reason === 'awaiting_external' &&
      Number(wfRow.user_pause_active ?? 0) !== 1 &&
      !hasOpenUnexpiredRunQuestionInTx(targetRunId, ts)
    ) {
      const outboxDedupKey = `unfreeze_handoff:${targetRunId}:${dedupTag}:ep${fe}`;
      enqueueOrchestratorOutboxInTx(db, {
        dedupKey: outboxDedupKey,
        commandId: `unfreeze_handoff_${dedupTag}`,
        runId: targetRunId,
        actionKind: 'unfreeze_queued_jobs',
        payload: { expectedFreezeEpoch: fe, frozenAtIso, onlyHandoffClaims: true },
        nowIso: ts,
      });
      return { freezeEpoch: fe, outboxDedupKey, frozenAtIso, onlyHandoffClaims: true };
    }
    return null;
  }

  /**
   * Unified transactional freeze-cycle & durable outbox helper (R12-01 / R12-02 / R13-01..R13-03 / R14-03..R14-04):
   * Whenever a Project TX leaves a Run in a queue-freezing pause (paused or user_pause_active,
   * excluding terminal states and budget_exceeded), atomically establishes `freeze_epoch`
   * (incrementing on a new freeze cycle when `queue_freeze_since_at` was NULL), stamps
   * `queue_freeze_since_at`, and persists a durable `freeze_queued_jobs` outbox row!
   * Under pure `awaiting_external`, `excludeHandoffClaims` freezes `node_exec` siblings while
   * keeping `handoff_claim` jobs claimable.
   */
  function enqueueRunFreezeOutboxIfActiveInTx(
    targetRunId: string,
    dedupTag: string,
    ts: string,
  ): { freezeEpoch: number; outboxDedupKey: string; reblockAtIso: string } | null {
    db.prepare(
      `update workflow_instances
       set freeze_epoch = case when queue_freeze_since_at is null then freeze_epoch + 1 else freeze_epoch end,
           queue_freeze_since_at = coalesce(queue_freeze_since_at, ?),
           updated_at = ?
       where id = ?
         and status not in ('cancelled', 'passed', 'failed')
         and coalesce(budget_stop_active, 0) = 0
         and coalesce(pause_reason, '') != 'budget_exceeded'
         and (status = 'paused' or coalesce(user_pause_active, 0) = 1)`,
    ).run(ts, ts, targetRunId);
    const wfRow = db
      .prepare(
        `select status, pause_reason, budget_stop_active, user_pause_active, freeze_epoch, queue_freeze_since_at
         from workflow_instances where id = ?`,
      )
      .get(targetRunId) as
      | {
          status: string;
          pause_reason: string | null;
          budget_stop_active: number | null;
          user_pause_active: number | null;
          freeze_epoch: number | null;
          queue_freeze_since_at: string | null;
        }
      | undefined;
    if (
      !wfRow ||
      wfRow.status === 'cancelled' ||
      wfRow.status === 'passed' ||
      wfRow.status === 'failed' ||
      Number(wfRow.budget_stop_active ?? 0) === 1 ||
      wfRow.pause_reason === 'budget_exceeded' ||
      (wfRow.status !== 'paused' && Number(wfRow.user_pause_active ?? 0) !== 1) ||
      !wfRow.queue_freeze_since_at
    ) {
      return null;
    }
    const fe = Number(wfRow.freeze_epoch ?? 0);
    if (fe <= 0) return null;
    const excludeHandoffClaims =
      wfRow.status === 'paused' &&
      wfRow.pause_reason === 'awaiting_external' &&
      Number(wfRow.user_pause_active ?? 0) !== 1 &&
      !hasOpenUnexpiredRunQuestionInTx(targetRunId, ts);
    const outboxDedupKey = `freeze:${targetRunId}:${dedupTag}:ep${fe}`;
    enqueueOrchestratorOutboxInTx(db, {
      dedupKey: outboxDedupKey,
      commandId: `freeze_${dedupTag}`,
      runId: targetRunId,
      actionKind: 'freeze_queued_jobs',
      payload: {
        freezeEpoch: fe,
        frozenAtIso: wfRow.queue_freeze_since_at,
        reblockAtIso: ts,
        ...(excludeHandoffClaims ? { excludeHandoffClaims: true } : {}),
      },
      nowIso: ts,
    });
    return { freezeEpoch: fe, outboxDedupKey, reblockAtIso: ts };
  }

  async function deliverLockedFreezeForRun(
    targetRunId: string,
    freezeEpoch: number,
    options?: { alreadyLocked?: boolean; outboxDedupKey?: string | null; reblockAtIso?: string | null },
  ): Promise<void> {
    if (!placementHubBridge) return;
    const exec = async () => {
      const liveWf = db
        .prepare(
          'select status, pause_reason, user_pause_active, queue_freeze_since_at, freeze_epoch from workflow_instances where id = ?',
        )
        .get(targetRunId) as
        | {
            status: string;
            pause_reason: string | null;
            user_pause_active: number | null;
            queue_freeze_since_at: string | null;
            freeze_epoch: number | null;
          }
        | undefined;
      // R9-01 / R14-03: Re-verify live freeze epoch & `awaiting_external` status inside Layer 1 project lifecycle lock
      // so a late freeze after resume can NEVER re-freeze newly created queued jobs, and pure `awaiting_external`
      // freezes `node_exec` siblings while leaving `handoff_claim` claimable!
      if (
        liveWf &&
        (liveWf.status === 'paused' || Number(liveWf.user_pause_active ?? 0) === 1) &&
        liveWf.queue_freeze_since_at &&
        Number(liveWf.freeze_epoch ?? 0) === freezeEpoch
      ) {
        const excludeHandoffClaims =
          liveWf.status === 'paused' &&
          liveWf.pause_reason === 'awaiting_external' &&
          Number(liveWf.user_pause_active ?? 0) !== 1 &&
          !hasOpenUnexpiredRunQuestionInTx(targetRunId);
        const reblockCandidatesIso = collectFreezeEpochReblockCandidates(
          db,
          targetRunId,
          freezeEpoch,
          options?.reblockAtIso ?? null,
        );
        await placementHubBridge.freezeQueuedJobsForRun({
          projectId: placementHubBridge.projectId,
          runId: targetRunId,
          freezeEpoch,
          frozenAtIso: liveWf.queue_freeze_since_at,
          reblockAtIso: options?.reblockAtIso ?? null,
          reblockCandidatesIso,
          excludeHandoffClaims,
        });
      }
      if (options?.outboxDedupKey) {
        const doneTs = new Date().toISOString();
        await writeQueue.enqueue(() => {
          db.prepare(
            `update orchestrator_post_commit_outbox
             set completed_at = coalesce(completed_at, ?), attempts = attempts + 1, last_error = null, updated_at = ?
             where dedup_key = ? and completed_at is null`,
          ).run(doneTs, doneTs, options.outboxDedupKey);
        });
      }
    };
    if (options?.alreadyLocked) {
      await exec();
    } else {
      await withProjectLifecycleLock(repoPath, exec);
    }
  }

  async function deliverLockedUnfreezeForRun(
    targetRunId: string,
    freezeEpoch: number,
    frozenAtIso?: string | null,
    options?: { alreadyLocked?: boolean; onlyHandoffClaims?: boolean },
  ): Promise<void> {
    if (!placementHubBridge) return;
    const exec = async () => {
      const liveWf = db
        .prepare(
          'select status, pause_reason, user_pause_active, queue_freeze_since_at, freeze_epoch from workflow_instances where id = ?',
        )
        .get(targetRunId) as
        | {
            status: string;
            pause_reason: string | null;
            user_pause_active: number | null;
            queue_freeze_since_at: string | null;
            freeze_epoch: number | null;
          }
        | undefined;
      if (options?.onlyHandoffClaims) {
        if (
          !liveWf ||
          liveWf.status !== 'paused' ||
          liveWf.pause_reason !== 'awaiting_external' ||
          Number(liveWf.user_pause_active ?? 0) === 1 ||
          hasOpenUnexpiredRunQuestionInTx(targetRunId) ||
          Number(liveWf.freeze_epoch ?? 0) !== freezeEpoch
        ) {
          return;
        }
        const unfreezeReblockCandidates = collectFreezeEpochReblockCandidates(
          db,
          targetRunId,
          freezeEpoch,
        );
        await placementHubBridge.unfreezeQueuedJobsForRun({
          projectId: placementHubBridge.projectId,
          runId: targetRunId,
          freezeEpoch,
          frozenAtIso: frozenAtIso ?? null,
          reblockCandidatesIso: unfreezeReblockCandidates,
          onlyHandoffClaims: true,
        });
        return;
      }
      // R9-01: Only full-unfreeze under lock if Run is no longer frozen in that exact cycle!
      if (liveWf?.queue_freeze_since_at || Number(liveWf?.freeze_epoch ?? 0) !== freezeEpoch) {
        return;
      }
      const unfreezeReblockCandidates = collectFreezeEpochReblockCandidates(
        db,
        targetRunId,
        freezeEpoch,
      );
      await placementHubBridge.unfreezeQueuedJobsForRun({
        projectId: placementHubBridge.projectId,
        runId: targetRunId,
        freezeEpoch,
        frozenAtIso: frozenAtIso ?? null,
        reblockCandidatesIso: unfreezeReblockCandidates,
      });
    };
    if (options?.alreadyLocked) {
      await exec();
    } else {
      await withProjectLifecycleLock(repoPath, exec);
    }
  }

  async function deliverUnfreezeAfterCommit(
    targetRunId: string,
    unfreeze: {
      freezeEpoch: number;
      outboxDedupKey: string;
      frozenAtIso?: string | null;
      onlyHandoffClaims?: boolean;
    } | null,
    options?: { alreadyLocked?: boolean },
  ): Promise<void> {
    if (!unfreeze || !placementHubBridge) return;
    const exec = async () => {
      const liveWf = db
        .prepare(
          'select status, pause_reason, user_pause_active, queue_freeze_since_at, freeze_epoch from workflow_instances where id = ?',
        )
        .get(targetRunId) as
        | {
            status: string;
            pause_reason: string | null;
            user_pause_active: number | null;
            queue_freeze_since_at: string | null;
            freeze_epoch: number | null;
          }
        | undefined;
      if (unfreeze.onlyHandoffClaims) {
        if (
          liveWf &&
          liveWf.status === 'paused' &&
          liveWf.pause_reason === 'awaiting_external' &&
          Number(liveWf.user_pause_active ?? 0) !== 1 &&
          !hasOpenUnexpiredRunQuestionInTx(targetRunId) &&
          Number(liveWf.freeze_epoch ?? 0) === unfreeze.freezeEpoch
        ) {
          const unfreezeReblockCandidates = collectFreezeEpochReblockCandidates(
            db,
            targetRunId,
            unfreeze.freezeEpoch,
          );
          await placementHubBridge.unfreezeQueuedJobsForRun({
            projectId: placementHubBridge.projectId,
            runId: targetRunId,
            freezeEpoch: unfreeze.freezeEpoch,
            frozenAtIso: unfreeze.frozenAtIso ?? null,
            reblockCandidatesIso: unfreezeReblockCandidates,
            onlyHandoffClaims: true,
          });
        }
      } else if (!liveWf?.queue_freeze_since_at && Number(liveWf?.freeze_epoch ?? 0) === unfreeze.freezeEpoch) {
        const unfreezeReblockCandidates = collectFreezeEpochReblockCandidates(
          db,
          targetRunId,
          unfreeze.freezeEpoch,
        );
        await placementHubBridge.unfreezeQueuedJobsForRun({
          projectId: placementHubBridge.projectId,
          runId: targetRunId,
          freezeEpoch: unfreeze.freezeEpoch,
          frozenAtIso: unfreeze.frozenAtIso ?? null,
          reblockCandidatesIso: unfreezeReblockCandidates,
        });
      }
      const doneTs = new Date().toISOString();
      await writeQueue.enqueue(() => {
        db.prepare(
          `update orchestrator_post_commit_outbox
           set completed_at = coalesce(completed_at, ?), attempts = attempts + 1, last_error = null, updated_at = ?
           where dedup_key = ? and completed_at is null`,
        ).run(doneTs, doneTs, unfreeze.outboxDedupKey);
      });
    };
    if (options?.alreadyLocked) {
      await exec();
    } else {
      await withProjectLifecycleLock(repoPath, exec);
    }
  }

  function wakeRunExecutionInternal(targetRunId: string): void {
    if (activeRuns.has(targetRunId)) return;
    const wfWake = db
      .prepare(
        `select wi.mode, wi.blueprint_status, coalesce(wi.planning_generation, 0) as pg, d.body as prompt
         from workflow_instances wi
         left join demands d on d.id = wi.demand_id
         where wi.id = ?`,
      )
      .get(targetRunId) as
      | { mode: string | null; blueprint_status: string | null; pg: number; prompt: string | null }
      | undefined;
    if (!wfWake) return;
    if (wfWake.mode === 'dynamic') {
      if (wfWake.blueprint_status === 'planning' || wfWake.blueprint_status === null) {
        launchBackground(
          targetRunId,
          (sig, setPlanGen) =>
            runDynamicPlanning(targetRunId, wfWake.prompt ?? '', undefined, sig, setPlanGen),
          { kind: 'planning', planningGeneration: Number(wfWake.pg ?? 0) },
        );
        return;
      }
      if (wfWake.blueprint_status !== 'locked') {
        return;
      }
    }
    launchBackground(targetRunId, (sig) => executeSequentialNodes(targetRunId, sig));
  }

  function deriveRunDecisionFactsInTx(
    targetRunId: string,
    options?: { allowRecoverFromFailedForHumanGate?: boolean },
  ): {
    status: WorkflowStatus;
    pauseReason: WorkflowPauseReason | null;
    focusNodeId: string | null;
  } {
    const wf = db
      .prepare(
        `select status, pause_reason, blueprint_status, user_pause_active, budget_stop_active,
                quarantine_reason, run_attention_message, merge_conflict_json, current_node_id
         from workflow_instances where id = ?`,
      )
      .get(targetRunId) as
      | {
          status: WorkflowStatus;
          pause_reason: WorkflowPauseReason | null;
          blueprint_status: string | null;
          user_pause_active: number | null;
          budget_stop_active: number | null;
          quarantine_reason: string | null;
          run_attention_message: string | null;
          merge_conflict_json: string | null;
          current_node_id: string | null;
        }
      | undefined;
    if (!wf) return { status: 'cancelled', pauseReason: null, focusNodeId: null };
    if (
      wf.status === 'cancelled' ||
      wf.status === 'passed' ||
      (wf.status === 'failed' && !options?.allowRecoverFromFailedForHumanGate)
    ) {
      return { status: wf.status, pauseReason: wf.pause_reason, focusNodeId: wf.current_node_id };
    }
    if (wf.quarantine_reason !== null) {
      return { status: 'paused', pauseReason: 'worker_attention', focusNodeId: wf.current_node_id };
    }
    if (Number(wf.budget_stop_active ?? 0) === 1 || wf.pause_reason === 'budget_exceeded') {
      return { status: 'paused', pauseReason: 'budget_exceeded', focusNodeId: wf.current_node_id };
    }
    // Check authoritative `user_pause_active === 1` ONLY (never let stale `pause_reason='user_pause'` block `clear_user_pause`!)
    if (Number(wf.user_pause_active ?? 0) === 1) {
      return { status: 'paused', pauseReason: 'user_pause', focusNodeId: wf.current_node_id };
    }
    if (wf.blueprint_status === 'review' || wf.pause_reason === 'blueprint_review') {
      return { status: 'paused', pauseReason: 'blueprint_review', focusNodeId: wf.current_node_id };
    }
    if (wf.pause_reason === 'merge_conflict' || wf.merge_conflict_json) {
      return { status: 'paused', pauseReason: 'merge_conflict', focusNodeId: wf.current_node_id };
    }
    const nRows = db
      .prepare(
        `select id, status, pause_reason, fallback_state_json, active_owner_kind, active_worker_job_id
         from nodes where run_id = ? order by node_order asc, id asc`,
      )
      .all(targetRunId) as Array<{
      id: string;
      status: NodeStatus;
      pause_reason: WorkflowPauseReason | null;
      fallback_state_json: string | null;
      active_owner_kind: string | null;
      active_worker_job_id: string | null;
    }>;
    const fallbackNode = nRows.find(
      (n) =>
        n.status === 'paused' &&
        (n.pause_reason === 'fallback_choice' ||
          (n.fallback_state_json && n.fallback_state_json.includes('awaiting_human_choice'))),
    );
    if (fallbackNode || wf.pause_reason === 'fallback_choice') {
      return {
        status: 'paused',
        pauseReason: 'fallback_choice',
        focusNodeId: fallbackNode?.id ?? wf.current_node_id,
      };
    }
    const confirmNode = nRows.find(
      (n) => n.status === 'paused' && n.pause_reason === 'confirm_checkpoint',
    );
    if (confirmNode) {
      return { status: 'paused', pauseReason: 'confirm_checkpoint', focusNodeId: confirmNode.id };
    }
    const approvalNode = nRows.find(
      (n) => n.status === 'paused' && n.pause_reason === 'awaiting_worker_approval',
    );
    if (approvalNode) {
      return {
        status: 'paused',
        pauseReason: 'awaiting_worker_approval',
        focusNodeId: approvalNode.id,
      };
    }
    const serialPromoNode = nRows.find(
      (n) => n.status === 'paused' && n.pause_reason === 'awaiting_serial_promotion',
    );
    if (serialPromoNode) {
      return {
        status: 'paused',
        pauseReason: 'awaiting_serial_promotion',
        focusNodeId: serialPromoNode.id,
      };
    }
    const attentionNode = nRows.find(
      (n) =>
        (n.status === 'paused' || n.status === 'blocked') &&
        n.pause_reason === 'worker_attention',
    );
    if (attentionNode || (wf.run_attention_message !== null && wf.run_attention_message.trim().length > 0)) {
      return {
        status: 'paused',
        pauseReason: 'worker_attention',
        focusNodeId: attentionNode?.id ?? wf.current_node_id,
      };
    }
    const extNode = nRows.find(
      (n) => n.status === 'paused' && n.pause_reason === 'awaiting_external',
    );
    const activeOffer = db
      .prepare(`select node_id from external_tasks where run_id = ? and status = 'offered' limit 1`)
      .get(targetRunId) as { node_id: string } | undefined;
    if (extNode || activeOffer) {
      return {
        status: 'paused',
        pauseReason: 'awaiting_external',
        focusNodeId: extNode?.id ?? activeOffer?.node_id ?? wf.current_node_id,
      };
    }
    // Lowest-priority orthogonal pause reason: open unexpired human question (NEVER overrides higher blockers!)
    const openQuestion = db
      .prepare(
        `select node_id from run_questions
         where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
         order by created_at asc, id asc
         limit 1`,
      )
      .get(targetRunId, new Date().toISOString()) as { node_id: string | null } | undefined;
    if (openQuestion) {
      return {
        status: 'paused',
        pauseReason: 'awaiting_human_answer',
        focusNodeId: openQuestion.node_id ?? wf.current_node_id,
      };
    }
    const failedNode = nRows.find((n) => n.status === 'failed');
    const hasActiveExecution = nRows.some(
      (n) =>
        n.status === 'running' ||
        n.status === 'needs-revision' ||
        n.active_owner_kind !== null ||
        n.active_worker_job_id !== null,
    );
    if (failedNode && !hasActiveExecution) {
      return {
        status: 'failed',
        pauseReason: null,
        focusNodeId: failedNode.id,
      };
    }
    return { status: 'running', pauseReason: null, focusNodeId: wf.current_node_id };
  }

  async function doesEngineJobNeedCrossBoundaryApproval(
    job: Pick<
      WorkerJobRecord,
      'id' | 'attempt' | 'targetWorkerId' | 'crossBoundaryApproved' | 'approvedAttempt' | 'approvedWorkerId' | 'approvedTrustZone'
    >,
  ): Promise<boolean> {
    // Authoritative Hub attempt check first so same-zone reassignments are NEVER falsely forced into approval (closes B-MF-07!)
    if (placementHubBridge?.getWorkerAttempt) {
      const att = await placementHubBridge.getWorkerAttempt(job.id, job.attempt);
      if (att && !att.requiresApproval) {
        return false;
      }
    }
    if (!job.crossBoundaryApproved || job.approvedAttempt !== job.attempt) {
      return job.targetWorkerId !== null || Boolean(placementHubBridge?.getWorkerAttempt);
    }
    if (job.approvedWorkerId !== null) {
      return job.targetWorkerId !== null && job.approvedWorkerId !== job.targetWorkerId;
    }
    // Hub already validated approvedTrustZone matches the target Worker's trust zone during approval (B3-MF-04!)
    if (job.approvedTrustZone !== null) {
      return false;
    }
    return true;
  }

  async function executeSequentialNodes(
    runId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const sessionId = getSessionIdForRun(runId);
    const nowIso = () => new Date().toISOString();
    const runnerId = `runner_${randomUUID().slice(0, 8)}`;

    let started = false;
    await writeQueue.enqueue(() => {
      // Exclusive persistent Runner lease CAS: claim ONLY when no live runner holds it (stale > 30s)! (B3-MF-07)
      const nowMs = Date.now();
      const nowStart = new Date(nowMs).toISOString();
      const staleCutoff = new Date(nowMs - 30_000).toISOString();
      const info = db
        .prepare(
          `update workflow_instances
           set status = 'running', pause_reason = null, paused_at = null,
               recompute_runner_id = ?, recompute_runner_heartbeat_at = ?,
               updated_at = ?
           where id = ?
             and status not in ('cancelled', 'passed', 'failed')
             and not (mode = 'dynamic' and coalesce(blueprint_status, '') != 'locked')
             and coalesce(user_pause_active, 0) = 0
             and coalesce(budget_stop_active, 0) = 0
             and quarantine_reason is null
             and (
               recompute_runner_id is null
               or recompute_runner_heartbeat_at is null
               or recompute_runner_heartbeat_at < ?
             )
             and coalesce(pause_reason, '') not in (
               'budget_exceeded', 'user_pause', 'confirm_checkpoint',
               'merge_conflict', 'awaiting_external', 'awaiting_worker_approval',
               'awaiting_serial_promotion', 'fallback_choice',
               'blueprint_review', 'worker_attention', 'awaiting_human_answer'
             )`,
        )
        .run(runnerId, nowStart, nowStart, runId, staleCutoff);
      started = info.changes === 1;
    });
    if (!started) {
      return;
    }

    // Background heartbeat timer (5s) keeps persistent Runner lease alive during >30s local Provider calls
    // and detects lease loss immediately! (B4-MF-01)
    let runnerLeaseLost = false;
    const heartbeatTimer = setInterval(() => {
      try {
        const hbRes = db
          .prepare(
            `update workflow_instances
             set recompute_runner_heartbeat_at = ?
             where id = ? and recompute_runner_id = ?`,
          )
          .run(nowIso(), runId, runnerId);
        if (hbRes.changes !== 1) {
          runnerLeaseLost = true;
        }
      } catch {
        // best-effort background heartbeat
      }
    }, 5_000);
    heartbeatTimer.unref?.();

    try {

    const loadNodes = (): ExecutableNodeRow[] =>
      db
        .prepare(
          `select id, name, role, status, workspace, prompt, resolved_driver, resolved_model,
                  resolved_effort, frozen_role_json, context_mode, doc_key, expected_doc,
                  confirm_after, attempt_generation, node_order,
                  execution_target, requires_capabilities,
                  dependencies, write_scope_json, is_merge_node, branch_name, commit_sha,
                  placement_json, ephemeral_placement_override_json, is_parallel_writable, write_scope_sha256,
                  active_owner_kind, active_worker_job_id, active_worker_attempt,
                  resolved_worker_id, pause_reason, attention_message,
                  input_source_commit, effective_output_commit
           from nodes
           where run_id = ?
           order by node_order asc, id asc`,
        )
        .all(runId) as ExecutableNodeRow[];

    const parseDeps = (raw: string | null): string[] => {
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed)
          ? parsed.filter((x): x is string => typeof x === 'string')
          : [];
      } catch {
        return [];
      }
    };

    const maxParallel = Math.max(
      1,
      Math.min(8, getHubSettings().maxHubConcurrency ?? 3),
    );

    while (true) {
      const seqSnapRow = db
        .prepare('select recompute_requested_seq from workflow_instances where id = ?')
        .get(runId) as { recompute_requested_seq: number | null } | undefined;
      const waveStartRecomputeSeq = Number(seqSnapRow?.recompute_requested_seq ?? 0);
      // Heartbeat runner lease; abort immediately if lease was lost! (B4-MF-01)
      let heartbeatOk = false;
      await writeQueue.enqueue(() => {
        const hb = db
          .prepare(
            `update workflow_instances
             set recompute_runner_heartbeat_at = ?
             where id = ? and recompute_runner_id = ?`,
          )
          .run(nowIso(), runId, runnerId);
        heartbeatOk = hb.changes === 1;
      });
      if (!heartbeatOk || runnerLeaseLost) {
        return;
      }

      // R16-02: Re-read authoritative Run status at the top of EVERY wave BEFORE scheduling new nodes,
      // so a sibling `confirm_checkpoint` / `worker_attention` / `user_pause` / `merge_conflict` / terminal state
      // NEVER launches a next wave or overwrites checkpoint focus!
      const wfWaveTop = db
        .prepare(
          `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason
           from workflow_instances where id = ?`,
        )
        .get(runId) as
        | {
            status: string;
            pause_reason: string | null;
            user_pause_active: number | null;
            budget_stop_active: number | null;
            quarantine_reason: string | null;
          }
        | undefined;
      if (
        !wfWaveTop ||
        wfWaveTop.status !== 'running' ||
        Number(wfWaveTop.user_pause_active ?? 0) === 1 ||
        Number(wfWaveTop.budget_stop_active ?? 0) === 1 ||
        wfWaveTop.quarantine_reason !== null ||
        wfWaveTop.pause_reason !== null
      ) {
        if (wfWaveTop?.status === 'paused') {
          await writeQueue.enqueue(() => {
            db.prepare(
              `update workflow_instances
               set recompute_handled_seq = max(coalesce(recompute_handled_seq, 0), ?)
               where id = ? and recompute_runner_id = ?`,
            ).run(waveStartRecomputeSeq, runId, runnerId);
          });
        }
        return;
      }

      // Pause safely before starting a new wave if an open unexpired human question exists
      const openQAtWaveTop = db
        .prepare(
          `select id from run_questions
           where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
           limit 1`,
        )
        .get(runId, nowIso());
      if (openQAtWaveTop) {
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            const derivedQ = deriveRunDecisionFactsInTx(runId);
            db.prepare(
              `update workflow_instances
               set status = ?, pause_reason = ?, paused_at = coalesce(paused_at, ?), updated_at = ?
               where id = ? and status not in ('cancelled', 'passed', 'failed')`,
            ).run(derivedQ.status, derivedQ.pauseReason, nowIso(), nowIso(), runId);
          });
          tx.immediate();
        });
        return;
      }

      const nodeRows = loadNodes();
      const doneSet = new Set(
        nodeRows
          .filter((n) => n.status === 'passed' || n.status === 'skipped')
          .map((n) => n.id),
      );
      const remaining = nodeRows.filter((n) => !doneSet.has(n.id));
      if (remaining.length === 0) {
        break;
      }

      if (signal.aborted) {
        const isShutdown =
          signal.reason === 'shutdown' ||
          activeRuns.get(runId)?.reason === 'shutdown' ||
          shuttingDown;
        if (isShutdown) {
          // Graceful shutdown preserves remote anchors/leases and NEVER marks Run cancelled (closes B-MF-28!)
          return;
        }
        const isBudget =
          signal.reason === 'budget_exceeded' ||
          activeRuns.get(runId)?.reason === 'budget_exceeded' ||
          (db.prepare('select pause_reason from workflow_instances where id = ?').get(runId) as { pause_reason: string | null } | undefined)?.pause_reason === 'budget_exceeded';
        if (isBudget) {
          return;
        }
        const isPause =
          signal.reason === JOB_ABORT_REASON_PAUSE ||
          activeRuns.get(runId)?.reason === 'pause';
        await writeQueue.enqueue(() => {
          db.prepare(
            `update workflow_instances
             set status = ?, pause_reason = ?, paused_at = ?, updated_at = ?
             where id = ? and status not in ('cancelled', 'passed', 'failed')
               and coalesce(pause_reason, '') != 'budget_exceeded'`,
          ).run(
            isPause ? 'paused' : 'cancelled',
            isPause ? 'user_pause' : null,
            isPause ? nowIso() : null,
            nowIso(),
            runId,
          );
        });
        return;
      }

      const hasExplicitDag = nodeRows.some((n, idx) => {
        const deps = parseDeps(n.dependencies);
        if (n.is_merge_node) return true;
        if (idx === 0) return deps.length > 0;
        const linearPrev = nodeRows[idx - 1]!.id;
        return deps.length !== 1 || deps[0] !== linearPrev;
      });

      const RUNNABLE_NODE_STATUSES = new Set<NodeStatus>(['pending', 'needs-revision', 'interrupted']);
      const isRunnableNode = (n: ExecutableNodeRow): boolean =>
        RUNNABLE_NODE_STATUSES.has(n.status) &&
        !n.active_worker_job_id &&
        !n.active_owner_kind;

      // Count ALL persisted active slots (local, remote_engine, external_handoff, manual_worker) across Run! (Closes B-MF-27 / C-MF-24!)
      const activeSlotNodes = nodeRows.filter(
        (n) =>
          n.status === 'running' ||
          n.active_owner_kind === 'local_engine' ||
          n.active_owner_kind === 'remote_engine' ||
          n.active_owner_kind === 'external_handoff' ||
          n.active_owner_kind === 'manual_worker' ||
          Boolean(n.active_worker_job_id),
      );
      const activeSlotCount = activeSlotNodes.length;
      const hasExclusiveActiveSlot = activeSlotNodes.some(
        (n) => Boolean(n.is_merge_node) || n.workspace === 'in-place',
      );
      const availableSlots = Math.max(0, maxParallel - activeSlotCount);
      if (availableSlots === 0 || hasExclusiveActiveSlot) {
        // Acknowledge current recompute seq before returning while waiting for active slot completion (prevents infinite spin loop! B3-MF-30)
        await writeQueue.enqueue(() => {
          db.prepare(
            `update workflow_instances
             set recompute_handled_seq = max(coalesce(recompute_handled_seq, 0), ?)
             where id = ? and recompute_runner_id = ?`,
          ).run(waveStartRecomputeSeq, runId, runnerId);
        });
        return;
      }

      const readyNodes = hasExplicitDag
        ? remaining.filter(
            (n) =>
              parseDeps(n.dependencies).every((d) => doneSet.has(d)) &&
              isRunnableNode(n),
          )
        : isRunnableNode(remaining[0]!)
          ? [remaining[0]!]
          : [];

      if (readyNodes.length === 0) {
        let convergedToFailed = false;
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            if (activeSlotCount === 0) {
              // Mixed parallel convergence: if a sibling failed earlier while another sibling was active,
              // once the last active sibling finishes, deriveRunDecisionFactsInTx converges the Run to `failed`! (MF-06)
              const derivedEnd = deriveRunDecisionFactsInTx(runId);
              if (derivedEnd.status === 'failed') {
                const tsFail = nowIso();
                const updFail = db
                  .prepare(
                    `update workflow_instances
                     set status = 'failed', pause_reason = null,
                         recompute_handled_seq = max(coalesce(recompute_handled_seq, 0), ?),
                         decision_version = decision_version + 1,
                         updated_at = ?
                     where id = ? and status = 'running'`,
                  )
                  .run(waveStartRecomputeSeq, tsFail, runId);
                if (updFail.changes === 1) {
                  closeOpenQuestionsInTx(runId, tsFail);
                  convergedToFailed = true;
                  return;
                }
              }
            }
            db.prepare(
              `update workflow_instances
               set recompute_handled_seq = max(coalesce(recompute_handled_seq, 0), ?)
               where id = ?`,
            ).run(waveStartRecomputeSeq, runId);
          });
          tx.immediate();
        });
        if (convergedToFailed) {
          await emitEvent(sessionId, 'workflow/status', { runId, status: 'failed' });
        }
        return;
      }

      // Build wave respecting persisted capacity AND bidirectional merge/in-place exclusivity!
      // Also prioritize ready multi-dependency fan-in nodes alone when no active slots exist (closes B-MF-19 / B-MF-27 / C-MF-24!)
      let wave: ExecutableNodeRow[];
      const fanInReady = readyNodes.find(
        (n) => Boolean(n.is_merge_node) || parseDeps(n.dependencies).length >= 2,
      );
      const firstReady = readyNodes[0]!;
      if (!hasExplicitDag) {
        wave = [firstReady];
      } else if (fanInReady && activeSlotCount === 0) {
        wave = [fanInReady];
      } else if (firstReady.is_merge_node || firstReady.workspace === 'in-place') {
        if (activeSlotCount > 0) {
          // Wait for existing active slots to finish before entering exclusive merge/in-place node
          const nonExclusive = readyNodes
            .filter(
              (n) =>
                !n.is_merge_node &&
                n.workspace !== 'in-place' &&
                parseDeps(n.dependencies).length < 2,
            )
            .slice(0, availableSlots);
          if (nonExclusive.length === 0) {
            await writeQueue.enqueue(() => {
              db.prepare(
                `update workflow_instances
                 set recompute_handled_seq = max(coalesce(recompute_handled_seq, 0), ?)
                 where id = ? and recompute_runner_id = ?`,
              ).run(waveStartRecomputeSeq, runId, runnerId);
            });
            return;
          }
          wave = nonExclusive;
        } else {
          wave = [firstReady];
        }
      } else {
        wave = readyNodes
          .filter(
            (n) =>
              !n.is_merge_node &&
              n.workspace !== 'in-place' &&
              parseDeps(n.dependencies).length < 2,
          )
          .slice(0, availableSlots);
        if (wave.length === 0) {
          if (activeSlotCount > 0) {
            await writeQueue.enqueue(() => {
              db.prepare(
                `update workflow_instances
                 set recompute_handled_seq = max(coalesce(recompute_handled_seq, 0), ?)
                 where id = ? and recompute_runner_id = ?`,
              ).run(waveStartRecomputeSeq, runId, runnerId);
            });
            return;
          }
          wave = [firstReady];
        }
      }

      // D5 / MF-15: Fan-in merge collects ALL unpromoted ancestor writable branches
      // (runs for explicit merge nodes AND any fan-in node with >= 2 upstream dependencies!)
      if (
        wave.length === 1 &&
        (wave[0]!.is_merge_node || parseDeps(wave[0]!.dependencies).length >= 2)
      ) {
        const mergeNode = wave[0]!;
        const byId = new Map(nodeRows.map((r) => [r.id, r]));
        const ancestorIds = new Set<string>();
        const queue = [...parseDeps(mergeNode.dependencies)];
        while (queue.length > 0) {
          const cur = queue.shift()!;
          if (ancestorIds.has(cur)) continue;
          ancestorIds.add(cur);
          const rec = byId.get(cur);
          if (rec && !rec.is_merge_node) {
            for (const p of parseDeps(rec.dependencies)) queue.push(p);
          }
        }
        const upstreamBranches = nodeRows
          .filter((r) => ancestorIds.has(r.id) && r.branch_name && r.commit_sha)
          .map((r) => ({
            nodeId: r.id,
            branchName: r.branch_name!,
            commitSha: r.commit_sha!,
          }));

        if (upstreamBranches.length >= 1) {
          // 3-state Git probe for intermediate Fan-in: NEVER silently skip merge on probe error! (MF-11)
          const fanInGitState = await probeGitRepositoryState(commandGateway, repoPath);
          if (fanInGitState === 'error') {
            const attnAt = nowIso();
            let fanInProbeFreeze: { freezeEpoch: number; outboxDedupKey: string } | null = null;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                const upd = db
                  .prepare(
                    `update workflow_instances
                     set status = 'paused',
                         pause_reason = 'worker_attention',
                         run_attention_message = 'GIT_PROBE_FAILED: 中间 Fan-in 汇合前探测 Git 仓库状态失败，拒绝跳过分支合并。',
                         decision_version = decision_version + 1,
                         paused_at = coalesce(paused_at, ?),
                         updated_at = ?
                     where id = ? and status = 'running' and quarantine_reason is null`,
                  )
                  .run(attnAt, attnAt, runId);
                if (upd.changes === 1) {
                  fanInProbeFreeze = enqueueRunFreezeOutboxIfActiveInTx(
                    runId,
                    `fanin_git_probe_${mergeNode.id}`,
                    attnAt,
                  );
                }
              });
              tx.immediate();
            });
            if (fanInProbeFreeze !== null) {
              const fpf = fanInProbeFreeze as { freezeEpoch: number; outboxDedupKey: string };
              await deliverLockedFreezeForRun(runId, fpf.freezeEpoch, {
                outboxDedupKey: fpf.outboxDedupKey,
              });
            }
            await emitEvent(sessionId, 'workflow/status', {
              runId,
              status: 'paused',
              pauseReason: 'worker_attention',
            });
            return;
          }
          if (fanInGitState === 'git') {
          // R15-09 / R17-07: Hold Layer 1 project lifecycle lock across live-state verification, `ensureRunBranch`
          // Git branch creation, Git ref promotion, and DB `source_commit`/conflict commit so a concurrent
          // `cancelRun`/`pauseRun` can NEVER leave Git branches created or refs/source_commit mutated after cancel!
          let fanInAbortedOrStopped = false;
          let fanInConflictAudit: { conflictingBranch?: string; conflictFiles: string[] } | null = null;
          let fanInMergedInfo: { finalSha: string; deliveryRef: string; branches: string[]; worktreePath?: string } | null = null;
          await withProjectLifecycleLock(repoPath, async () => {
            if (signal.aborted) {
              fanInAbortedOrStopped = true;
              return;
            }
            const wfCur = db
              .prepare(
                `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason,
                        source_commit, decision_version, recompute_runner_id
                 from workflow_instances where id = ?`,
              )
              .get(runId) as
              | {
                  status: string;
                  pause_reason: string | null;
                  user_pause_active: number | null;
                  budget_stop_active: number | null;
                  quarantine_reason: string | null;
                  source_commit: string | null;
                  decision_version: number | null;
                  recompute_runner_id: string | null;
                }
              | undefined;
            if (
              !wfCur ||
              wfCur.status !== 'running' ||
              Number(wfCur.user_pause_active ?? 0) === 1 ||
              Number(wfCur.budget_stop_active ?? 0) === 1 ||
              wfCur.quarantine_reason !== null ||
              wfCur.pause_reason === 'budget_exceeded' ||
              wfCur.recompute_runner_id !== runnerId
            ) {
              fanInAbortedOrStopped = true;
              return;
            }
            const deliveryRef = await worktreeManager.ensureRunBranch({
              repoPath,
              runId,
              baseRef: 'HEAD',
            });
            if (signal.aborted) {
              fanInAbortedOrStopped = true;
              return;
            }
            const deliveryFullRef = deliveryRef.startsWith('refs/')
              ? deliveryRef
              : `refs/heads/${deliveryRef}`;
            const baseSha =
              wfCur.source_commit ??
              execFileSync('git', ['rev-parse', deliveryFullRef], {
                cwd: repoPath,
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
              }).trim();

            // Filter out branches already merged into baseSha OR superseded by a descendant branch in the same fan-in set (MF-15)
            const notInBase = upstreamBranches.filter((b) => {
              try {
                execFileSync('git', ['merge-base', '--is-ancestor', b.commitSha, baseSha], {
                  cwd: repoPath,
                  stdio: 'ignore',
                });
                return false;
              } catch {
                return true;
              }
            });
            const unmergedBranches = notInBase.filter((b) =>
              !notInBase.some((other) => {
                if (other.nodeId === b.nodeId || other.commitSha === b.commitSha) return false;
                try {
                  execFileSync('git', ['merge-base', '--is-ancestor', b.commitSha, other.commitSha], {
                    cwd: repoPath,
                    stdio: 'ignore',
                  });
                  return true;
                } catch {
                  return false;
                }
              }),
            );

            if (unmergedBranches.length === 0) return;

            // 5-phase recoverable Fan-in: isolated prepareId, Git promote -> DB commit -> cleanup LAST! (Closes B-MF-21!)
            const mergeOutcome = startFanInMerge({
              repoPath,
              runId,
              mergeNodeId: mergeNode.id,
              deliveryRef: deliveryFullRef,
              baseSha,
              branches: unmergedBranches,
              decisionVersion: (wfCur.decision_version ?? 0) + 1,
              prepareId: randomUUID().slice(0, 8),
              deferCleanup: true,
            });
            const mergedAt = nowIso();
            if (mergeOutcome.status === 'conflict') {
              let conflictApplied = false;
              let conflictFreeze: { freezeEpoch: number; outboxDedupKey: string } | null = null;
              await writeQueue.enqueue(() => {
                const tx = db.transaction(() => {
                  // CAS guard: NEVER overwrite a concurrent `budget_exceeded` / pause / terminal transition (R4-21)!
                  const upd = db
                    .prepare(
                      `update workflow_instances
                       set status = 'paused',
                           pause_reason = 'merge_conflict',
                           merge_conflict_json = ?,
                           decision_version = decision_version + 1,
                           current_node_id = ?,
                           paused_at = ?,
                           updated_at = ?
                       where id = ?
                         and status = 'running'
                         and coalesce(user_pause_active, 0) = 0
                         and coalesce(budget_stop_active, 0) = 0
                         and quarantine_reason is null
                         and decision_version = ?
                         and recompute_runner_id = ?`,
                    )
                    .run(
                      JSON.stringify(mergeOutcome.state),
                      mergeNode.id,
                      mergedAt,
                      mergedAt,
                      runId,
                      wfCur.decision_version ?? 0,
                      runnerId,
                    );
                  conflictApplied = upd.changes === 1;
                  if (conflictApplied) {
                    conflictFreeze = enqueueRunFreezeOutboxIfActiveInTx(
                      runId,
                      `fanin_conflict_${mergeNode.id}`,
                      mergedAt,
                    );
                  }
                });
                tx.immediate();
              });
              if (conflictApplied) {
                if (conflictFreeze !== null) {
                  const cf = conflictFreeze as { freezeEpoch: number; outboxDedupKey: string };
                  await deliverLockedFreezeForRun(runId, cf.freezeEpoch, {
                    alreadyLocked: true,
                    outboxDedupKey: cf.outboxDedupKey,
                  });
                }
                fanInConflictAudit = {
                  conflictingBranch: mergeOutcome.state.conflictingBranch?.branchName,
                  conflictFiles: mergeOutcome.state.conflictFiles,
                };
              }
              fanInAbortedOrStopped = true;
              return;
            }

            let midCommitChanges = 0;
            await writeQueue.enqueue(() => {
              const updMid = db
                .prepare(
                  `update workflow_instances
                   set source_commit = ?, merge_conflict_json = null, updated_at = ?
                   where id = ?
                     and status = 'running'
                     and coalesce(user_pause_active, 0) = 0
                     and coalesce(budget_stop_active, 0) = 0
                     and quarantine_reason is null
                     and recompute_runner_id = ?`,
                )
                .run(mergeOutcome.finalSha, mergedAt, runId, runnerId);
              midCommitChanges = updMid.changes;
            });
            if (midCommitChanges !== 1) {
              // R16-04: Never report merged if DB commit did not land; preserve audit evidence!
              await recordAudit(runId, 'dag.fanin.commit_aborted_after_ref', {
                mergeNodeId: mergeNode.id,
                finalSha: mergeOutcome.finalSha,
                deliveryRef: mergeOutcome.deliveryRef,
                baseSha,
              });
              fanInAbortedOrStopped = true;
              return;
            }
            fanInMergedInfo = {
              finalSha: mergeOutcome.finalSha,
              deliveryRef: mergeOutcome.deliveryRef,
              branches: mergeOutcome.completedBranches.map((b) => b.branchName),
              worktreePath: mergeOutcome.worktreePath,
            };
          });
          if (fanInConflictAudit !== null) {
            const fca = fanInConflictAudit as { conflictingBranch?: string; conflictFiles: string[] };
            await recordAudit(runId, 'dag.fanin.conflict', {
              mergeNodeId: mergeNode.id,
              conflictingBranch: fca.conflictingBranch,
              conflictFiles: fca.conflictFiles,
            });
            await emitEvent(sessionId, 'workflow/status', {
              runId,
              status: 'paused',
              pauseReason: 'merge_conflict',
            });
          }
          if (fanInAbortedOrStopped) {
            return;
          }
          if (fanInMergedInfo !== null) {
            const fmi = fanInMergedInfo as {
              finalSha: string;
              deliveryRef: string;
              branches: string[];
              worktreePath?: string;
            };
            if (fmi.worktreePath) {
              cleanupTempMergeWorktree(repoPath, fmi.worktreePath);
            }
            await recordAudit(runId, 'dag.fanin.merged', {
              mergeNodeId: mergeNode.id,
              finalSha: fmi.finalSha,
              deliveryRef: fmi.deliveryRef,
              branches: fmi.branches,
            });
            await worktreeManager.cleanupRun(runId, repoPath).catch(() => {});
          }
          }
        }
      }

      // Check Run maxParallelFanout BEFORE launching parallel wave (accounting for activeFanout!)
      const waveBudgetSnap = getRunBudgetSnapshot(db, runId);
      if (
        waveBudgetSnap?.limits?.maxParallelFanout !== undefined &&
        waveBudgetSnap.usage.activeFanout + wave.length > waveBudgetSnap.limits.maxParallelFanout
      ) {
        const trip: RunBudgetTripRecord = {
          dimension: 'maxParallelFanout',
          reason: 'RUN_BUDGET_FANOUT_EXCEEDED',
          limit: waveBudgetSnap.limits.maxParallelFanout,
          current: waveBudgetSnap.usage.activeFanout,
          projected: waveBudgetSnap.usage.activeFanout + wave.length,
          trippedAt: nowIso(),
        };
        let waveBudgetTripped = false;
        await writeQueue.enqueue(() => {
          const tripTx = db.transaction(() =>
            persistBudgetTripInTx(db, runId, trip, trip.trippedAt),
          );
          waveBudgetTripped = tripTx.immediate();
        });
        if (waveBudgetTripped) {
          await recordAudit(runId, 'workbench.budget.tripped', { ...trip });
          await emitWorkbenchBudgetTripStatus(sessionId, runId);
        }
        return;
      }

      // MF-15 / R17-07: Only defer branch promotion when >= 2 writable worktree nodes run in the same wave.
      // Per-node baseline branch creation is performed strictly inside Layer 1 project lifecycle lock inside
      // `executeSingleNode` (never unguarded at wave level where a concurrent cancel could race!).
      const writableWaveCount = wave.filter((n) => n.workspace === 'worktree').length;
      const deferBranchPromotion = writableWaveCount > 1;
      // MF-18: Use Promise.allSettled so sibling parallel nodes settle cleanly,
      // then reconcile workflow_instances state ONCE deterministically!
      const isParallelWave = wave.length > 1;
      const settled = await Promise.allSettled(
        wave.map((node) =>
          executeSingleNode(runId, node, sessionId, signal, deferBranchPromotion, isParallelWave),
        ),
      );
      const outcomes = settled.map((s, i) =>
        s.status === 'fulfilled'
          ? { outcome: s.value, node: wave[i]! }
          : { outcome: 'failed' as const, node: wave[i]! },
      );

      // Never overwrite a budget_exceeded pause with confirm_checkpoint or cancelled from sibling nodes!
      const budgetTrippedInWave =
        outcomes.some((o) => o.outcome === 'budget_exceeded') ||
        (db
          .prepare('select pause_reason from workflow_instances where id = ?')
          .get(runId) as { pause_reason: string | null } | undefined)?.pause_reason ===
          'budget_exceeded';
      if (budgetTrippedInWave) {
        await emitWorkbenchBudgetTripStatus(sessionId, runId);
        return;
      }

      // Reconcile parallel confirm_checkpoint cleanly so multiple confirmAfter nodes never clobber each other
      // R13-03 / R18-04 / R19-04: Node-level confirm_checkpoint already converges Run atomically under Layer 1 lock
      // in `executeSingleNode`; this wave reconciliation re-verifies live persisted `confirm_checkpoint` nodes
      // (and runner ownership) inside the TX so an already-approved checkpoint can NEVER be re-paused!
      const confirmTarget = outcomes.find((o) => o.outcome === 'confirm_checkpoint');
      if (confirmTarget && isParallelWave) {
        const pausedAt = nowIso();
        let pausedConfirm = false;
        let liveConfirmNodeId: string | null = null;
        let confirmFreezeInfo: { freezeEpoch: number; outboxDedupKey: string; reblockAtIso: string } | null = null;
        await withProjectLifecycleLock(repoPath, async () => {
          await writeQueue.enqueue(() => {
            const tx = db.transaction(() => {
              const livePendingCp = db
                .prepare(
                  `select id from nodes
                   where run_id = ? and status = 'paused' and pause_reason = 'confirm_checkpoint'
                   order by node_order asc, id asc
                   limit 1`,
                )
                .get(runId) as { id: string } | undefined;
              if (!livePendingCp) {
                return;
              }
              liveConfirmNodeId = livePendingCp.id;
              const upd = db
                .prepare(
                  `update workflow_instances
                   set status = 'paused',
                       pause_reason = 'confirm_checkpoint',
                       decision_version = decision_version + 1,
                       current_node_id = ?,
                       paused_at = coalesce(paused_at, ?),
                       updated_at = ?
                   where id = ?
                     and status in ('running', 'failed')
                     and coalesce(pause_reason, '') != 'budget_exceeded'
                     and recompute_runner_id = ?`,
                )
                .run(livePendingCp.id, pausedAt, pausedAt, runId, runnerId);
              pausedConfirm = upd.changes === 1;
              if (pausedConfirm) {
                confirmFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
                  runId,
                  `wave_confirm_${livePendingCp.id}`,
                  pausedAt,
                );
              }
            });
            tx.immediate();
          });
          if (pausedConfirm && confirmFreezeInfo !== null) {
            const cfi = confirmFreezeInfo as { freezeEpoch: number; outboxDedupKey: string; reblockAtIso: string };
            await deliverLockedFreezeForRun(runId, cfi.freezeEpoch, {
              alreadyLocked: true,
              outboxDedupKey: cfi.outboxDedupKey,
              reblockAtIso: cfi.reblockAtIso,
            });
          }
        });
        if (pausedConfirm && liveConfirmNodeId) {
          await emitEvent(sessionId, 'checkpoint/waiting', {
            runId,
            nodeId: liveConfirmNodeId,
            nodeName: confirmTarget.node.name ?? liveConfirmNodeId,
          });
        }
        return;
      }

      // Never advance `recompute_handled_seq` if the wave was cut short by graceful shutdown,
      // so post-restart `reconcileRemoteWorkerJobs` deterministically wakes and executes the interrupted wave!
      if (
        signal.aborted &&
        (signal.reason === 'shutdown' || activeRuns.get(runId)?.reason === 'shutdown' || shuttingDown)
      ) {
        return;
      }

      // Advance recompute_handled_seq ONLY AFTER wave settled cleanly (closes B-MF-10 / C-MF-11!)
      await writeQueue.enqueue(() => {
        db.prepare(
          `update workflow_instances
           set recompute_handled_seq = max(coalesce(recompute_handled_seq, 0), ?)
           where id = ?`,
        ).run(waveStartRecomputeSeq, runId);
      });

      if (outcomes.some((o) => o.outcome === 'remote_dispatched')) {
        // Check if a remote sibling completed while local siblings in this wave were running (closes B-MF-10!)
        const latestSeqRow = db
          .prepare('select recompute_requested_seq from workflow_instances where id = ?')
          .get(runId) as { recompute_requested_seq: number | null } | undefined;
        if (Number(latestSeqRow?.recompute_requested_seq ?? 0) > waveStartRecomputeSeq) {
          continue;
        }
        return;
      }

      if (outcomes.some((o) => o.outcome !== 'passed')) {
        return;
      }
    }

    // MF-15: Before marking run passed, verify every committed node branch is in delivery ref history (3-state Git probe! B5-MF-06)
    const preFinalGitState = await probeGitRepositoryState(commandGateway, repoPath);
    if (preFinalGitState === 'error') {
      const attnAt = nowIso();
      let preFinalFreeze: { freezeEpoch: number; outboxDedupKey: string } | null = null;
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const upd = db
            .prepare(
              `update workflow_instances
               set status = 'paused',
                   pause_reason = 'worker_attention',
                   run_attention_message = 'GIT_PROBE_FAILED: 最终汇合前探测 Git 仓库状态失败，拒绝跳过未合入分支检查。',
                   decision_version = decision_version + 1,
                   paused_at = coalesce(paused_at, ?),
                   updated_at = ?
               where id = ? and status = 'running' and quarantine_reason is null`,
            )
            .run(attnAt, attnAt, runId);
          if (upd.changes === 1) {
            preFinalFreeze = enqueueRunFreezeOutboxIfActiveInTx(runId, 'pre_final_git_probe', attnAt);
          }
        });
        tx.immediate();
      });
      if (preFinalFreeze !== null) {
        const pf = preFinalFreeze as { freezeEpoch: number; outboxDedupKey: string };
        await deliverLockedFreezeForRun(runId, pf.freezeEpoch, { outboxDedupKey: pf.outboxDedupKey });
      }
      await emitEvent(sessionId, 'workflow/status', {
        runId,
        status: 'paused',
        pauseReason: 'worker_attention',
      });
      return;
    }
    if (preFinalGitState === 'git') {
      const finalNodes = loadNodes();
      const committedNodes = finalNodes.filter((n) => n.branch_name && n.commit_sha);
      if (committedNodes.length > 0) {
        // R15-09 / R15-01 / R17-07: Hold Layer 1 project lifecycle lock across live-state check, `ensureRunBranch`,
        // final Fan-in Git ref advance, and DB commit so concurrent cancel/pause can NEVER interleave with Git!
        let finalFanInStopped = false;
        let finalFanInStatusEmit: { status: WorkflowStatus; pauseReason?: WorkflowPauseReason } | null = null;
        let finalFanInConflictAudit: { conflictingBranch?: string; conflictFiles: string[] } | null = null;
        let finalFanInMerged = false;
        let finalDeliveryFullRef: string | null = null;
        await withProjectLifecycleLock(repoPath, async () => {
          if (signal.aborted) {
            finalFanInStopped = true;
            return;
          }
          const wfCurFinal = db
            .prepare(
              `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason,
                      source_commit, decision_version, recompute_runner_id
               from workflow_instances where id = ?`,
            )
            .get(runId) as
            | {
                status: string;
                pause_reason: string | null;
                user_pause_active: number | null;
                budget_stop_active: number | null;
                quarantine_reason: string | null;
                source_commit: string | null;
                decision_version: number | null;
                recompute_runner_id: string | null;
              }
            | undefined;
          if (
            !wfCurFinal ||
            wfCurFinal.status !== 'running' ||
            Number(wfCurFinal.user_pause_active ?? 0) === 1 ||
            Number(wfCurFinal.budget_stop_active ?? 0) === 1 ||
            wfCurFinal.quarantine_reason !== null ||
            wfCurFinal.pause_reason === 'budget_exceeded' ||
            wfCurFinal.recompute_runner_id !== runnerId
          ) {
            finalFanInStopped = true;
            return;
          }
          const deliveryRef = await worktreeManager.ensureRunBranch({
            repoPath,
            runId,
            baseRef: 'HEAD',
          });
          if (signal.aborted) {
            finalFanInStopped = true;
            return;
          }
          const deliveryFullRef = deliveryRef.startsWith('refs/')
            ? deliveryRef
            : `refs/heads/${deliveryRef}`;
          finalDeliveryFullRef = deliveryFullRef;
          const deliveryHead = execFileSync('git', ['rev-parse', deliveryFullRef], {
            cwd: repoPath,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          }).trim();
          const unmerged = committedNodes.filter((n) => {
            try {
              execFileSync('git', ['merge-base', '--is-ancestor', n.commit_sha!, deliveryHead], {
                cwd: repoPath,
                stdio: 'ignore',
              });
              return false;
            } catch {
              return true;
            }
          });
          if (unmerged.length === 0) return;

          // Refuse to adopt an externally drifted delivery ref as Fan-in baseSha! (MF-10)
          const authoritativeFinalSrc = wfCurFinal.source_commit ?? null;
          if (authoritativeFinalSrc && deliveryHead !== authoritativeFinalSrc) {
            const attnAt = nowIso();
            let driftFreeze: { freezeEpoch: number; outboxDedupKey: string } | null = null;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                const upd = db
                  .prepare(
                    `update workflow_instances
                     set status = 'paused',
                         pause_reason = 'worker_attention',
                         run_attention_message = ?,
                         decision_version = decision_version + 1,
                         paused_at = coalesce(paused_at, ?),
                         updated_at = ?
                     where id = ? and status = 'running' and quarantine_reason is null`,
                  )
                  .run(
                    `DELIVERY_HEAD_DRIFTED: 最终汇合前交付分支 HEAD (${deliveryHead.slice(0, 8)}) 与权威提交 (${authoritativeFinalSrc.slice(0, 8)}) 不一致，拒绝采纳漂移引用。`,
                    attnAt,
                    attnAt,
                    runId,
                  );
                if (upd.changes === 1) {
                  driftFreeze = enqueueRunFreezeOutboxIfActiveInTx(runId, 'final_head_drift', attnAt);
                }
              });
              tx.immediate();
            });
            if (driftFreeze !== null) {
              const df = driftFreeze as { freezeEpoch: number; outboxDedupKey: string };
              await deliverLockedFreezeForRun(runId, df.freezeEpoch, {
                alreadyLocked: true,
                outboxDedupKey: df.outboxDedupKey,
              });
            }
            finalFanInStatusEmit = { status: 'paused', pauseReason: 'worker_attention' };
            finalFanInStopped = true;
            return;
          }
          const outcome = startFanInMerge({
            repoPath,
            runId,
            mergeNodeId: 'final-delivery-sync',
            deliveryRef: deliveryFullRef,
            baseSha: deliveryHead,
            branches: unmerged.map((n) => ({
              nodeId: n.id,
              branchName: n.branch_name!,
              commitSha: n.commit_sha!,
            })),
            decisionVersion: (wfCurFinal.decision_version ?? 0) + 1,
          });
          if (outcome.status === 'conflict') {
            // MF-15: Final delivery merge conflict MUST pause for human resolution — NEVER mark passed!
            const pausedAt = nowIso();
            let pausedConflict = false;
            let conflictFreezeFinal: { freezeEpoch: number; outboxDedupKey: string } | null = null;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                const upd = db
                  .prepare(
                    `update workflow_instances
                     set status = 'paused',
                         pause_reason = 'merge_conflict',
                         merge_conflict_json = ?,
                         decision_version = decision_version + 1,
                         paused_at = ?,
                         updated_at = ?
                     where id = ?
                       and status = 'running'
                       and coalesce(user_pause_active, 0) = 0
                       and coalesce(budget_stop_active, 0) = 0
                       and quarantine_reason is null
                       and recompute_runner_id = ?`,
                  )
                  .run(JSON.stringify(outcome.state), pausedAt, pausedAt, runId, runnerId);
                pausedConflict = upd.changes === 1;
                if (pausedConflict) {
                  conflictFreezeFinal = enqueueRunFreezeOutboxIfActiveInTx(
                    runId,
                    'final_merge_conflict',
                    pausedAt,
                  );
                }
              });
              tx.immediate();
            });
            if (pausedConflict) {
              if (conflictFreezeFinal !== null) {
                const cff = conflictFreezeFinal as { freezeEpoch: number; outboxDedupKey: string };
                await deliverLockedFreezeForRun(runId, cff.freezeEpoch, {
                  alreadyLocked: true,
                  outboxDedupKey: cff.outboxDedupKey,
                });
              }
              finalFanInConflictAudit = {
                conflictingBranch: outcome.state.conflictingBranch?.branchName,
                conflictFiles: outcome.state.conflictFiles,
              };
              finalFanInStatusEmit = { status: 'paused', pauseReason: 'merge_conflict' };
            }
            finalFanInStopped = true;
            return;
          }
          let finalCommitChanges = 0;
          await writeQueue.enqueue(() => {
            const updFinal = db
              .prepare(
                `update workflow_instances
                 set source_commit = ?, merge_conflict_json = null, updated_at = ?
                 where id = ?
                   and status = 'running'
                   and coalesce(user_pause_active, 0) = 0
                   and coalesce(budget_stop_active, 0) = 0
                   and quarantine_reason is null
                   and recompute_runner_id = ?`,
              )
              .run(outcome.finalSha, nowIso(), runId, runnerId);
            finalCommitChanges = updFinal.changes;
          });
          if (finalCommitChanges !== 1) {
            // R16-04: Never report final Fan-in merged if DB `source_commit` update did not land!
            await recordAudit(runId, 'dag.fanin.commit_aborted_after_ref', {
              mergeNodeId: 'final-delivery-sync',
              finalSha: outcome.finalSha,
              deliveryRef: deliveryFullRef,
              baseSha: deliveryHead,
            });
            finalFanInStopped = true;
            return;
          }
          finalFanInMerged = true;
        });
        if (finalFanInConflictAudit !== null) {
          const ffca = finalFanInConflictAudit as { conflictingBranch?: string; conflictFiles: string[] };
          await recordAudit(runId, 'dag.fanin.conflict', {
            mergeNodeId: 'final-delivery-sync',
            conflictingBranch: ffca.conflictingBranch,
            conflictFiles: ffca.conflictFiles,
          });
        }
        if (finalFanInStatusEmit !== null) {
          const ffse = finalFanInStatusEmit as { status: WorkflowStatus; pauseReason?: WorkflowPauseReason };
          await emitEvent(sessionId, 'workflow/status', {
            runId,
            status: ffse.status,
            ...(ffse.pauseReason ? { pauseReason: ffse.pauseReason } : {}),
          });
        }
        if (finalFanInStopped) {
          return;
        }
        if (finalFanInMerged) {
          await worktreeManager.cleanupRun(runId, repoPath).catch(() => {});
        }
        // MF-15: Re-verify ALL committed node branches are ancestors of deliveryFullRef before marking passed!
        const verifiedDeliveryHead = execFileSync('git', ['rev-parse', finalDeliveryFullRef!], {
          cwd: repoPath,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
        const stillMissing = committedNodes.filter((n) => {
          try {
            execFileSync('git', ['merge-base', '--is-ancestor', n.commit_sha!, verifiedDeliveryHead], {
              cwd: repoPath,
              stdio: 'ignore',
            });
            return false;
          } catch {
            return true;
          }
        });
        if (stillMissing.length > 0) {
          const failAt = nowIso();
          let markedFailed = false;
          await writeQueue.enqueue(() => {
            const tx = db.transaction(() => {
              const upd = db
                .prepare(
                  `update workflow_instances set status = 'failed', pause_reason = null, updated_at = ?
                   where id = ? and status = 'running' and coalesce(pause_reason, '') != 'budget_exceeded'`,
                )
                .run(failAt, runId);
              markedFailed = upd.changes === 1;
              if (markedFailed) {
                closeOpenQuestionsInTx(runId, failAt);
              }
            });
            tx.immediate();
          });
          if (markedFailed) {
            await recordAudit(runId, 'dag.delivery.incomplete', {
              missingNodes: stillMissing.map((n) => n.id),
            });
            // R3-04: Emit terminal workflow/status event on delivery integrity failure!
            await emitEvent(sessionId, 'workflow/status', { runId, status: 'failed' });
          }
          return;
        }
      }
    }

    // Final `passed` transition inside Project lifecycle lock with all 8 conditions verified atomically (closes B-MF-22 / C-MF-14!)
    let markedPassed = false;
    await withProjectLifecycleLock(repoPath, async () => {
      if (placementHubBridge?.verifyJobAttemptsBudgetSettled) {
        if (placementHubBridge.flushOutboxForRun) {
          await placementHubBridge.flushOutboxForRun(placementHubBridge.projectId, runId);
        }
        const runHubJobs = await placementHubBridge.listWorkerJobsForRun(
          placementHubBridge.projectId,
          runId,
        );
        for (const hj of runHubJobs) {
          // Verify ALL project-bound jobs (engine, handoff_claim, manual), not just engine! (Closes B-MF-22 / C-MF-14!)
          if (hj.payload.standaloneManual === true) continue;
          const settledProof = await placementHubBridge.verifyJobAttemptsBudgetSettled(hj.id, {
            requirePhysicalExitVerified: true,
          });
          if (!settledProof.ok) {
            const attnAt = nowIso();
            let settledFreeze: { freezeEpoch: number; outboxDedupKey: string } | null = null;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                const upd = db
                  .prepare(
                    `update workflow_instances
                     set status = 'paused',
                         pause_reason = 'worker_attention',
                         run_attention_message = ?,
                         decision_version = decision_version + 1,
                         paused_at = coalesce(paused_at, ?),
                         updated_at = ?
                     where id = ? and status = 'running' and quarantine_reason is null`,
                  )
                  .run(`${settledProof.code}: ${settledProof.reason}`, attnAt, attnAt, runId);
                if (upd.changes === 1) {
                  settledFreeze = enqueueRunFreezeOutboxIfActiveInTx(runId, 'final_budget_unsettled', attnAt);
                }
              });
              tx.immediate();
            });
            if (settledFreeze !== null) {
              const sf = settledFreeze as { freezeEpoch: number; outboxDedupKey: string };
              await deliverLockedFreezeForRun(runId, sf.freezeEpoch, {
                alreadyLocked: true,
                outboxDedupKey: sf.outboxDedupKey,
              });
            }
            await emitEvent(sessionId, 'workflow/status', {
              runId,
              status: 'paused',
              pauseReason: 'worker_attention',
            });
            return;
          }
        }
      }

      // Verify delivery HEAD matches authoritative `source_commit` (not externally drifted!) using 3-state Git probe
      // and hold Git native ref lock around the final `passed` DB commit! (B4-MF-17 / C4-MF-04)
      const finalGitState = await probeGitRepositoryState(commandGateway, repoPath);
      if (finalGitState === 'error') {
        const attnAt = nowIso();
        let finalProbeFreeze: { freezeEpoch: number; outboxDedupKey: string } | null = null;
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            const upd = db
              .prepare(
                `update workflow_instances
                 set status = 'paused',
                     pause_reason = 'worker_attention',
                     run_attention_message = 'GIT_PROBE_FAILED: 最终交付校验阶段无法探测 Git 仓库状态，拒绝认证通过。',
                     decision_version = decision_version + 1,
                     paused_at = coalesce(paused_at, ?),
                     updated_at = ?
                 where id = ? and status = 'running' and quarantine_reason is null`,
              )
              .run(attnAt, attnAt, runId);
            if (upd.changes === 1) {
              finalProbeFreeze = enqueueRunFreezeOutboxIfActiveInTx(runId, 'final_git_probe', attnAt);
            }
          });
          tx.immediate();
        });
        if (finalProbeFreeze !== null) {
          const fpf = finalProbeFreeze as { freezeEpoch: number; outboxDedupKey: string };
          await deliverLockedFreezeForRun(runId, fpf.freezeEpoch, {
            alreadyLocked: true,
            outboxDedupKey: fpf.outboxDedupKey,
          });
        }
        await emitEvent(sessionId, 'workflow/status', {
          runId,
          status: 'paused',
          pauseReason: 'worker_attention',
        });
        return;
      }
      const wfFinalSnap = db
        .prepare(
          `select source_commit, decision_version,
                  coalesce(budget_fact_version, 0) as budget_fact_version,
                  coalesce(recompute_requested_seq, 0) as req_seq
           from workflow_instances where id = ?`,
        )
        .get(runId) as
        | {
            source_commit: string | null;
            decision_version: number;
            budget_fact_version: number;
            req_seq: number;
          }
        | undefined;
      const committedNodesForCheck = loadNodes().filter((n) => n.branch_name && n.commit_sha);
      const expectedDeliveryCommit = wfFinalSnap?.source_commit ?? null;
      const expectedDecisionVer = wfFinalSnap?.decision_version ?? 0;
      const expectedBudgetFactVer = Number(wfFinalSnap?.budget_fact_version ?? 0);
      const expectedReqSeq = Number(wfFinalSnap?.req_seq ?? 0);

      // Fail closed if Run has persisted Git commits but repo is no longer recognized as Git! (C5-MF-03)
      if (committedNodesForCheck.length > 0 && expectedDeliveryCommit && finalGitState !== 'git') {
        const attnAt = nowIso();
        let missingRepoFreeze: { freezeEpoch: number; outboxDedupKey: string } | null = null;
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            const upd = db
              .prepare(
                `update workflow_instances
                 set status = 'paused',
                     pause_reason = 'worker_attention',
                     run_attention_message = 'GIT_REPO_MISSING_AT_FINAL_CHECK: 存在已提交节点但仓库已非有效 Git 仓库，拒绝跳过交付校验。',
                     decision_version = decision_version + 1,
                     paused_at = coalesce(paused_at, ?),
                     updated_at = ?
                 where id = ? and status = 'running' and quarantine_reason is null`,
              )
              .run(attnAt, attnAt, runId);
            if (upd.changes === 1) {
              missingRepoFreeze = enqueueRunFreezeOutboxIfActiveInTx(runId, 'final_git_missing', attnAt);
            }
          });
          tx.immediate();
        });
        if (missingRepoFreeze !== null) {
          const mrf = missingRepoFreeze as { freezeEpoch: number; outboxDedupKey: string };
          await deliverLockedFreezeForRun(runId, mrf.freezeEpoch, {
            alreadyLocked: true,
            outboxDedupKey: mrf.outboxDedupKey,
          });
        }
        await emitEvent(sessionId, 'workflow/status', {
          runId,
          status: 'paused',
          pauseReason: 'worker_attention',
        });
        return;
      }

      const commitPassedInProject = async (): Promise<void> => {
        const doneAt = nowIso();
        await writeQueue.enqueue(() => {
          const upd = db
            .prepare(
              `update workflow_instances
               set status = 'passed', pause_reason = null, current_node_id = null,
                   recompute_runner_id = null,
                   recompute_handled_seq = max(coalesce(recompute_handled_seq, 0), coalesce(recompute_requested_seq, 0)),
                   updated_at = ?
               where id = ?
                 and status = 'running'
                 and quarantine_reason is null
                 and merge_conflict_json is null
                 and pending_git_init_json is null
                 and pending_fanin_promotion_json is null
                 and decision_version = ?
                 and coalesce(budget_fact_version, 0) = ?
                 and coalesce(recompute_requested_seq, 0) = ?
                 and (blueprint_status is null or blueprint_status in ('confirmed', 'locked', 'static'))
                 and coalesce(user_pause_active, 0) = 0
                 and coalesce(budget_stop_active, 0) = 0
                 and coalesce(pause_reason, '') = ''
                 and recompute_runner_id = ?
                 and exists (select 1 from nodes n0 where n0.run_id = workflow_instances.id)
                 and not exists (
                   select 1 from nodes n
                   where n.run_id = workflow_instances.id
                     and (
                       n.status not in ('passed', 'skipped')
                       or n.active_owner_kind is not null
                       or n.active_worker_job_id is not null
                       or n.pending_writeback_job_id is not null
                       or n.pending_promotion_json is not null
                     )
                 )
                 and not exists (
                   select 1 from external_tasks et
                   where et.run_id = workflow_instances.id
                     and (et.status = 'offered' or et.pending_writeback_job_id is not null)
                 )
                 and not exists (
                   select 1 from run_budget_reservations rbr
                   where rbr.run_id = workflow_instances.id
                 )`,
            )
            .run(doneAt, runId, expectedDecisionVer, expectedBudgetFactVer, expectedReqSeq, runnerId);
          markedPassed = upd.changes === 1;
          if (markedPassed) {
            db.prepare(
              `update run_questions set status = 'cancelled', updated_at = ?
               where run_id = ? and status = 'open'`,
            ).run(doneAt, runId);
            const ctrl = activeRuns.get(runId);
            if (ctrl) ctrl.finalizingTerminal = true;
          }
        });
      };

      if (finalGitState === 'git' && committedNodesForCheck.length > 0 && expectedDeliveryCommit) {
        const deliveryRef = await worktreeManager.ensureRunBranch({
          repoPath,
          runId,
          baseRef: 'HEAD',
        });
        const deliveryFullRef = deliveryRef.startsWith('refs/')
          ? deliveryRef
          : `refs/heads/${deliveryRef}`;
        const actualHead = await readGitRefOid(repoPath, deliveryFullRef);
        if (!actualHead || actualHead !== expectedDeliveryCommit) {
          const attnAt = nowIso();
          let lockedDriftFreeze: { freezeEpoch: number; outboxDedupKey: string } | null = null;
          await writeQueue.enqueue(() => {
            const tx = db.transaction(() => {
              const upd = db
                .prepare(
                  `update workflow_instances
                   set status = 'paused',
                       pause_reason = 'worker_attention',
                       run_attention_message = ?,
                       decision_version = decision_version + 1,
                       paused_at = coalesce(paused_at, ?),
                       updated_at = ?
                   where id = ? and status = 'running' and quarantine_reason is null`,
                )
                .run(
                  `DELIVERY_HEAD_DRIFTED: 交付分支 HEAD (${actualHead ? actualHead.slice(0, 8) : 'missing'}) 与权威提交 (${expectedDeliveryCommit.slice(0, 8)}) 不一致，拒绝认证通过。`,
                  attnAt,
                  attnAt,
                  runId,
                );
              if (upd.changes === 1) {
                lockedDriftFreeze = enqueueRunFreezeOutboxIfActiveInTx(runId, 'final_locked_head_drift', attnAt);
              }
            });
            tx.immediate();
          });
          if (lockedDriftFreeze !== null) {
            const ldf = lockedDriftFreeze as { freezeEpoch: number; outboxDedupKey: string };
            await deliverLockedFreezeForRun(runId, ldf.freezeEpoch, {
              alreadyLocked: true,
              outboxDedupKey: ldf.outboxDedupKey,
            });
          }
          await emitEvent(sessionId, 'workflow/status', {
            runId,
            status: 'paused',
            pauseReason: 'worker_attention',
          });
          return;
        }
        // Hold native Git ref lock (verify deliveryFullRef === expectedDeliveryCommit) while committing passed in Project DB!
        await withRepoWritebackLock(repoPath, async () => {
          await executeGitUpdateRefCasInteractiveLocked(repoPath, {
            ref: deliveryFullRef,
            newOid: expectedDeliveryCommit,
            expectedOldOid: expectedDeliveryCommit,
            beforeCommit: commitPassedInProject,
          });
        });
      } else {
        await commitPassedInProject();
      }
    });

    if (!markedPassed) return;
    await recordAudit(runId, 'workbench.run.completed', { runId });
    await emitEvent(sessionId, 'node/status', {
      runId,
      status: 'passed',
    });
    // R3-04: Emit explicit terminal workflow/status event on normal completion!
    await emitEvent(sessionId, 'workflow/status', {
      runId,
      status: 'passed',
    });
    } finally {
      clearInterval(heartbeatTimer);
      try {
        if (!db.isClosed()) {
          db.prepare(
            `update workflow_instances
             set recompute_runner_id = null
             where id = ? and recompute_runner_id = ?`,
          ).run(runId, runnerId);
        }
      } catch {
        // ignore on close
      }
    }
  }

  async function executeSingleNode(
    runId: string,
    node: ExecutableNodeRow,
    sessionId: string | null,
    signal: AbortSignal,
    isParallelWave: boolean,
    reconcileAtWave = false,
  ): Promise<
    | 'passed'
    | 'paused'
    | 'budget_exceeded'
    | 'confirm_checkpoint'
    | 'failed'
    | 'cancelled'
    | 'remote_dispatched'
  > {
    const nowIso = () => new Date().toISOString();
    {
      // Activate queued user constraints & check auto-compaction at node start boundary (T9)
      await contextManager.activateQueuedConstraints(runId);
      await contextManager.maybeAutoCompact(runId);

      // Parse frozen role snapshot (NEVER reads disk `.tekon/roles/` during execution!)
      let frozenRole: FrozenRoleSnapshot;
      if (node.frozen_role_json) {
        frozenRole = JSON.parse(node.frozen_role_json) as FrozenRoleSnapshot;
      } else {
        frozenRole = {
          roleId: node.role,
          name: node.role,
          driver: node.resolved_driver ?? resolver.defaultDriver,
          model: node.resolved_model ?? 'default',
          effort: node.resolved_effort ?? 'default',
          systemPrompt: `你是 ${node.role}。请按要求完成当前节点任务。`,
          isolated: node.role === 'reviewer',
        };
      }

      const driver = node.resolved_driver ?? frozenRole.driver;
      const model = node.resolved_model ?? frozenRole.model;
      const effort = node.resolved_effort ?? frozenRole.effort;
      const attemptGen = node.attempt_generation ?? 1;
      const attemptId = `att_${randomUUID()}`;
      const isReadOnlyWorkspace = node.workspace === 'none';

      liveNodeErrors.delete(`${runId}:${node.id}`);
      const traceBuf: string[] = [];
      liveNodeTraces.set(`${runId}:${node.id}`, traceBuf);

      const roleRunId = `rr_${randomUUID()}`;
      const startedAt = nowIso();
      const startMs = Date.now();

      // MF-15 / M4-G4 / R15-01: Freeze initial_base_commit & source_commit on first Git node using 3-state Git probe (B5-MF-06).
      // On probe failure, atomically establish a real Project freeze cycle & enqueue freeze outbox so parallel remote jobs stay aligned!
      const nodeGitState = await probeGitRepositoryState(commandGateway, repoPath);
      if (nodeGitState === 'error') {
        const attnAt = nowIso();
        let nodeGitFreeze: { freezeEpoch: number; outboxDedupKey: string } | null = null;
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            const upd = db
              .prepare(
                `update workflow_instances
                 set status = 'paused',
                     pause_reason = 'worker_attention',
                     run_attention_message = ?,
                     decision_version = decision_version + 1,
                     paused_at = coalesce(paused_at, ?),
                     updated_at = ?
                 where id = ? and status = 'running' and quarantine_reason is null`,
              )
              .run(
                formatPlacementBlockedMessage('local', 'GIT_PROBE_FAILED', '节点启动前 Git 仓库探测失败，请检查仓库状态后重试。'),
                attnAt,
                attnAt,
                runId,
              );
            if (upd.changes === 1) {
              nodeGitFreeze = enqueueRunFreezeOutboxIfActiveInTx(
                runId,
                `node_git_probe_${node.id}_g${attemptGen}`,
                attnAt,
              );
            }
          });
          tx.immediate();
        });
        if (nodeGitFreeze !== null) {
          const ngf = nodeGitFreeze as { freezeEpoch: number; outboxDedupKey: string };
          await deliverLockedFreezeForRun(runId, ngf.freezeEpoch, {
            outboxDedupKey: ngf.outboxDedupKey,
          });
        }
        await emitEvent(sessionId, 'workflow/status', {
          runId,
          status: 'paused',
          pauseReason: 'worker_attention',
        });
        return 'paused';
      }
      const isGitRepo = nodeGitState === 'git';
      if (isGitRepo) {
        // R16-06: Guard baseline branch creation & `initial_base_commit` / `source_commit` write inside
        // Layer 1 project lifecycle lock with live cancel/pause verification so a cancelled Run NEVER has
        // Git refs created or baseline commits overwritten after cancellation!
        let baselineAborted = false;
        await withProjectLifecycleLock(repoPath, async () => {
          if (signal.aborted) {
            baselineAborted = true;
            return;
          }
          const wfGit = db
            .prepare(
              `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason,
                      initial_base_commit, source_commit
               from workflow_instances where id = ?`,
            )
            .get(runId) as
            | {
                status: string;
                pause_reason: string | null;
                user_pause_active: number | null;
                budget_stop_active: number | null;
                quarantine_reason: string | null;
                initial_base_commit: string | null;
                source_commit: string | null;
              }
            | undefined;
          if (
            !wfGit ||
            wfGit.status === 'cancelled' ||
            wfGit.status === 'passed' ||
            wfGit.status === 'failed' ||
            wfGit.quarantine_reason !== null ||
            Number(wfGit.user_pause_active ?? 0) === 1 ||
            Number(wfGit.budget_stop_active ?? 0) === 1 ||
            wfGit.pause_reason === 'budget_exceeded'
          ) {
            baselineAborted = true;
            return;
          }
          if (!wfGit.initial_base_commit || !wfGit.source_commit) {
            const deliveryRef = await worktreeManager.ensureRunBranch({
              repoPath,
              runId,
              baseRef: 'HEAD',
            });
            if (signal.aborted) {
              baselineAborted = true;
              return;
            }
            const deliveryFullRef = deliveryRef.startsWith('refs/')
              ? deliveryRef
              : `refs/heads/${deliveryRef}`;
            const baseOid = execFileSync('git', ['rev-parse', deliveryFullRef], {
              cwd: repoPath,
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
            }).trim();
            await writeQueue.enqueue(() => {
              db.prepare(
                `update workflow_instances
                 set initial_base_commit = coalesce(initial_base_commit, ?),
                     source_commit = coalesce(source_commit, ?),
                     updated_at = ?
                 where id = ?
                   and status not in ('cancelled', 'passed', 'failed')
                   and coalesce(user_pause_active, 0) = 0
                   and coalesce(budget_stop_active, 0) = 0
                   and quarantine_reason is null`,
              ).run(baseOid, baseOid, startedAt, runId);
            });
          }
        });
        if (baselineAborted) {
          return signal.aborted &&
            (signal.reason === JOB_ABORT_REASON_PAUSE || activeRuns.get(runId)?.reason === 'pause')
            ? 'paused'
            : 'cancelled';
        }
      }
      const wfMeta = db
        .prepare(`select source_commit, run_execution_epoch from workflow_instances where id = ?`)
        .get(runId) as { source_commit: string | null; run_execution_epoch: number | null } | undefined;
      let effectiveSourceCommit = wfMeta?.source_commit ?? null;
      if (node.dependencies) {
        try {
          const directDeps = JSON.parse(node.dependencies) as string[];
          if (Array.isArray(directDeps) && directDeps.length === 1) {
            const depRow = db
              .prepare(`select effective_output_commit, commit_sha from nodes where id = ? and run_id = ?`)
              .get(directDeps[0], runId) as
              | { effective_output_commit: string | null; commit_sha: string | null }
              | undefined;
            if (depRow?.effective_output_commit || depRow?.commit_sha) {
              const depCommit = depRow.effective_output_commit ?? depRow.commit_sha!;
              // Only override delivery head when depCommit is NOT already contained in authoritative source_commit (B5-MF-02)!
              let alreadyContained = false;
              if (effectiveSourceCommit && effectiveSourceCommit !== depCommit && isGitRepo) {
                try {
                  execFileSync('git', ['merge-base', '--is-ancestor', depCommit, effectiveSourceCommit], {
                    cwd: repoPath,
                    stdio: 'ignore',
                  });
                  alreadyContained = true;
                } catch {
                  alreadyContained = false;
                }
              }
              if (!alreadyContained) {
                effectiveSourceCommit = depCommit;
              }
            }
          }
        } catch {
          // ignore
        }
      }

      // Parse frozen placement for M4-G4 First-Class Worker Placement, applying per-generation ephemeral override if matching
      let effectivePlacement: NodePlacement | undefined = frozenRole.placement;
      if (node.placement_json) {
        try {
          effectivePlacement = JSON.parse(node.placement_json) as NodePlacement;
        } catch {
          // ignore
        }
      }
      if (node.ephemeral_placement_override_json) {
        try {
          const parsedEph = JSON.parse(node.ephemeral_placement_override_json) as {
            attemptGeneration?: number;
            placement?: {
              mode?: string;
              workerId?: string;
              targetOs?: 'darwin' | 'linux' | 'win32';
              preferredLabels?: string[];
            };
          };
          if (
            parsedEph?.attemptGeneration === attemptGen &&
            parsedEph.placement &&
            parsedEph.placement.mode === 'prefer'
          ) {
            // Merge ONLY allowed soft-preference routing hints onto frozen placement,
            // preserving frozen queueTtlMs / noProgressTimeoutMs!
            effectivePlacement = {
              ...(effectivePlacement ?? { mode: 'prefer' as const }),
              mode: 'prefer',
              ...(parsedEph.placement.workerId !== undefined
                ? { workerId: parsedEph.placement.workerId }
                : {}),
              ...(parsedEph.placement.targetOs !== undefined
                ? { targetOs: parsedEph.placement.targetOs }
                : {}),
              ...(parsedEph.placement.preferredLabels !== undefined
                ? { preferredLabels: parsedEph.placement.preferredLabels }
                : {}),
            };
          }
        } catch {
          // ignore malformed ephemeral override
        }
      }
      let requiredCapabilitiesPre: string[] = [];
      if (node.requires_capabilities) {
        try {
          const parsedCaps = JSON.parse(node.requires_capabilities);
          if (Array.isArray(parsedCaps)) {
            requiredCapabilitiesPre = parsedCaps.filter((x): x is string => typeof x === 'string');
          }
        } catch {
          requiredCapabilitiesPre = [];
        }
      }

      // R18-08: Shared Hub anchor verification + Project ownership rollback helper.
      // Whenever `commitEngineJobAnchor` returns `false`, re-read the Hub job to distinguish idempotent
      // success (`anchorCommitted && active`) from real failure (e.g. cancelled/missing job), and rollback
      // Project ownership cleanly instead of reporting `remote_dispatched` on a dead job!
      const verifyOrRollbackEngineAnchor = async (
        jobId: string,
        attempt: number,
        hubAnchored: boolean,
      ): Promise<boolean> => {
        if (hubAnchored) return true;
        if (placementHubBridge) {
          const fresh = await placementHubBridge.getWorkerJob(jobId);
          if (
            fresh &&
            fresh.id === jobId &&
            fresh.attempt === attempt &&
            fresh.anchorCommitted &&
            (fresh.status === 'queued' || fresh.status === 'leased' || fresh.status === 'running')
          ) {
            return true;
          }
        }
        const rollbackTs = nowIso();
        let unfreezeOnRollback: { freezeEpoch: number; outboxDedupKey: string; frozenAtIso?: string | null; onlyHandoffClaims?: boolean } | null = null;
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            const relUpd = db
              .prepare(
                `update nodes
                 set status = 'pending',
                     pause_reason = null,
                     active_owner_kind = null,
                     active_owner_id = null,
                     active_worker_job_id = null,
                     active_worker_attempt = null,
                     updated_at = ?
                 where id = ? and run_id = ? and attempt_generation = ?
                   and active_owner_kind = 'remote_engine' and active_worker_job_id = ?`,
              )
              .run(rollbackTs, node.id, runId, attemptGen, jobId);
            if (relUpd.changes === 1) {
              // R19-07: Restore full Run decision state, clear stale freeze anchor (unfreeze outbox),
              // AND bump `recompute_requested_seq` when returning to `running` so the Run NEVER stalls
              // in pseudo-running state with a leftover `queue_freeze_since_at`!
              const derivedAfterRollback = deriveRunDecisionFactsInTx(runId);
              db.prepare(
                `update workflow_instances
                 set status = ?,
                     pause_reason = ?,
                     current_node_id = coalesce(?, current_node_id),
                     paused_at = case when ? = 'running' then null else paused_at end,
                     recompute_requested_seq = case when ? = 'running' then coalesce(recompute_requested_seq, 0) + 1 else recompute_requested_seq end,
                     updated_at = ?
                 where id = ? and status not in ('cancelled', 'passed', 'failed')
                   and coalesce(pause_reason, '') != 'budget_exceeded'`,
              ).run(
                derivedAfterRollback.status,
                derivedAfterRollback.pauseReason,
                derivedAfterRollback.focusNodeId,
                derivedAfterRollback.status,
                derivedAfterRollback.status,
                rollbackTs,
                runId,
              );
              unfreezeOnRollback = finalizeUnfreezeIfRunningInTx(
                runId,
                derivedAfterRollback.status,
                `anchor_rb_${jobId}_a${attempt}`,
                rollbackTs,
              );
            }
          });
          tx.immediate();
        });
        if (unfreezeOnRollback) {
          await deliverUnfreezeAfterCommit(runId, unfreezeOnRollback, { alreadyLocked: true });
        }
        return false;
      };

      // Attach-First pre-check (R18-08): Run INSIDE Layer 1 project lifecycle lock so existing-job fast-attach
      // serializes against cancel/pause/recovery, enforces node eligibility + sibling checkpoint checks, AND
      // verifies `commitEngineJobAnchor` return value (rolling back Project ownership on Hub rejection)!
      if (placementHubBridge && effectivePlacement && effectivePlacement.mode !== 'local') {
        const preDispatchKey = `engine:${placementHubBridge.workspaceDbId}:${placementHubBridge.projectId}:${runId}:${node.id}:g${attemptGen}`;
        let fastAttachedOk = false;
        let fastAttachAbortStatus: 'cancelled' | 'paused' | null = null;
        await withProjectLifecycleLock(repoPath, async () => {
          if (signal.aborted) {
            fastAttachAbortStatus =
              signal.reason === JOB_ABORT_REASON_PAUSE || activeRuns.get(runId)?.reason === 'pause'
                ? 'paused'
                : 'cancelled';
            return;
          }
          const existingEngineJob = await placementHubBridge.findEngineJobByDispatchKey(preDispatchKey);
          if (!existingEngineJob || existingEngineJob.status !== 'queued') {
            return;
          }
          const needsApproval = await doesEngineJobNeedCrossBoundaryApproval(existingEngineJob);
          const anchorAt = nowIso();
          let anchored = false;
          let freezeInfoToSync: { freezeEpoch: number; outboxDedupKey: string; reblockAtIso: string } | null = null;
          await writeQueue.enqueue(() => {
            const tx = db.transaction(() => {
              const wfValid = db
                .prepare(
                  `select status, pause_reason, quarantine_reason, user_pause_active, budget_stop_active,
                          coalesce(run_execution_epoch, 1) as run_execution_epoch, freeze_epoch
                   from workflow_instances where id = ?`,
                )
                .get(runId) as
                | {
                    status: string;
                    pause_reason: string | null;
                    quarantine_reason: string | null;
                    user_pause_active: number | null;
                    budget_stop_active: number | null;
                    run_execution_epoch: number;
                    freeze_epoch: number;
                  }
                | undefined;
              if (
                !wfValid ||
                wfValid.status === 'cancelled' ||
                wfValid.status === 'passed' ||
                wfValid.status === 'failed' ||
                wfValid.quarantine_reason !== null ||
                Number(wfValid.user_pause_active ?? 0) === 1 ||
                Number(wfValid.budget_stop_active ?? 0) === 1 ||
                wfValid.pause_reason === 'budget_exceeded' ||
                wfValid.pause_reason === 'confirm_checkpoint' ||
                wfValid.pause_reason === 'user_pause'
              ) {
                return;
              }
              const siblingCpFast = db
                .prepare(
                  `select id from nodes where run_id = ? and id != ? and status = 'paused' and pause_reason = 'confirm_checkpoint' limit 1`,
                )
                .get(runId, node.id);
              if (siblingCpFast) {
                return;
              }
              if (
                existingEngineJob.expectedRunExecutionEpoch !== null &&
                Number(wfValid.run_execution_epoch) !== existingEngineJob.expectedRunExecutionEpoch
              ) {
                return;
              }
              const upd = db
                .prepare(
                  `update nodes
                   set status = ?,
                       pause_reason = ?,
                       active_owner_kind = 'remote_engine',
                       active_owner_id = ?,
                       active_worker_job_id = ?,
                       active_worker_attempt = ?,
                       resolved_worker_id = coalesce(?, resolved_worker_id),
                       input_source_commit = coalesce(?, input_source_commit),
                       attention_message = null,
                       updated_at = ?
                   where id = ? and run_id = ? and attempt_generation = ?
                     and active_owner_kind is null
                     and status in ('pending', 'ready', 'paused', 'interrupted', 'needs-revision')`,
                )
                .run(
                  needsApproval ? 'paused' : 'pending',
                  needsApproval ? 'awaiting_worker_approval' : null,
                  existingEngineJob.id,
                  existingEngineJob.id,
                  existingEngineJob.attempt,
                  existingEngineJob.targetWorkerId,
                  effectiveSourceCommit,
                  anchorAt,
                  node.id,
                  runId,
                  attemptGen,
                );
              anchored = upd.changes === 1;
              if (anchored) {
                const derivedExisting = deriveRunDecisionFactsInTx(runId);
                if (needsApproval || derivedExisting.status === 'paused') {
                  db.prepare(
                    `update workflow_instances
                     set status = ?,
                         pause_reason = ?,
                         current_node_id = coalesce(?, current_node_id),
                         freeze_epoch = case when queue_freeze_since_at is null then freeze_epoch + 1 else freeze_epoch end,
                         queue_freeze_since_at = coalesce(queue_freeze_since_at, ?),
                         decision_version = decision_version + 1,
                         paused_at = coalesce(paused_at, ?),
                         updated_at = ?
                     where id = ? and status not in ('cancelled', 'passed', 'failed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
                  ).run(
                    derivedExisting.status,
                    derivedExisting.pauseReason,
                    derivedExisting.focusNodeId ?? node.id,
                    anchorAt,
                    anchorAt,
                    anchorAt,
                    runId,
                  );
                  freezeInfoToSync = enqueueRunFreezeOutboxIfActiveInTx(
                    runId,
                    `attach_${existingEngineJob.id}_a${existingEngineJob.attempt}`,
                    anchorAt,
                  );
                }
              }
            });
            tx.immediate();
          });
          if (anchored) {
            const hubAnchorRes = await placementHubBridge.commitEngineJobAnchor({
              jobId: existingEngineJob.id,
              attempt: existingEngineJob.attempt,
            });
            const verifiedAnchor = await verifyOrRollbackEngineAnchor(
              existingEngineJob.id,
              existingEngineJob.attempt,
              Boolean(hubAnchorRes),
            );
            if (!verifiedAnchor) {
              return;
            }
            if (freezeInfoToSync !== null) {
              const fi = freezeInfoToSync as { freezeEpoch: number; outboxDedupKey: string; reblockAtIso: string };
              await deliverLockedFreezeForRun(runId, fi.freezeEpoch, {
                alreadyLocked: true,
                outboxDedupKey: fi.outboxDedupKey,
                reblockAtIso: fi.reblockAtIso,
              });
            }
            fastAttachedOk = true;
          }
        });
        if (fastAttachAbortStatus) return fastAttachAbortStatus;
        if (fastAttachedOk) return 'remote_dispatched';
      }

      const placementDecision = await resolveNodePlacement({
        projectId: placementHubBridge?.projectId ?? '',
        executionTarget: node.execution_target ?? frozenRole.executionTarget,
        placement: effectivePlacement,
        workspace: node.workspace,
        driver,
        requiresCapabilities: requiredCapabilitiesPre,
        requiresWrite: !isReadOnlyWorkspace,
        writebackRequired: !isReadOnlyWorkspace && isGitRepo,
        noProgressTimeoutMs: effectivePlacement?.noProgressTimeoutMs,
        hubBridge: placementHubBridge,
        checkLocalEligibility: async (checkIn) => {
          const snap = await getAgentsSnapshot();
          const d = checkIn.driver ?? driver;
          const ag = snap.agents.find((a) => a.id === d);
          if (d !== 'mock' && (!resolver.has(d) || !isAgentExecutable(ag))) {
            return { ok: false, reason: `本机执行器 '${d}' 不可用或未登录` };
          }
          if (checkIn.requiresCapabilities?.length) {
            const localCaps = new Set([
              ...(ag?.capabilities ?? []),
              ...(frozenRole.capabilities ?? []),
              ...detectLocalSimulatorCapabilities(),
            ]);
            for (const c of checkIn.requiresCapabilities) {
              if (!localCaps.has(c)) {
                return { ok: false, reason: `本机缺少能力 '${c}'` };
              }
            }
          }
          return { ok: true };
        },
      });

      if (placementDecision.target === 'placement_blocked') {
        // Zero external_tasks and zero Hub Jobs! Persist PLACEMENT_BLOCKED + durable freeze outbox (closes B-MF-14 / R12-02!)
        const blockedAt = nowIso();
        let blockedFreezeInfo: { freezeEpoch: number; outboxDedupKey: string } | null = null;
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            db.prepare(
              `update nodes
               set status = 'blocked',
                   pause_reason = 'worker_attention',
                   active_owner_kind = null,
                   active_owner_id = null,
                   active_worker_job_id = null,
                   active_worker_attempt = null,
                   attention_message = ?,
                   updated_at = ?
               where id = ?`,
            ).run(placementDecision.attentionMessage, blockedAt, node.id);
            db.prepare(
              `update workflow_instances
               set status = 'paused',
                   pause_reason = 'worker_attention',
                   current_node_id = ?,
                   freeze_epoch = case when queue_freeze_since_at is null then freeze_epoch + 1 else freeze_epoch end,
                   queue_freeze_since_at = coalesce(queue_freeze_since_at, ?),
                   decision_version = decision_version + 1,
                   paused_at = coalesce(paused_at, ?),
                   updated_at = ?
               where id = ? and status not in ('cancelled', 'passed', 'failed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
            ).run(node.id, blockedAt, blockedAt, blockedAt, runId);
            blockedFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
              runId,
              `placement_blocked_${node.id}_g${attemptGen}`,
              blockedAt,
            );
          });
          tx.immediate();
        });
        if (placementHubBridge && blockedFreezeInfo !== null) {
          const bfi = blockedFreezeInfo as { freezeEpoch: number; outboxDedupKey: string };
          await deliverLockedFreezeForRun(runId, bfi.freezeEpoch, {
            outboxDedupKey: bfi.outboxDedupKey,
          });
        }
        await recordAudit(runId, 'placement.blocked', {
          nodeId: node.id,
          mode: placementDecision.mode,
          reasonCode: placementDecision.reasonCode,
          detail: placementDecision.detail,
        });
        await emitEvent(sessionId, 'node/status', {
          runId,
          nodeId: node.id,
          status: 'blocked',
          attentionMessage: placementDecision.attentionMessage,
        });
        await emitEvent(sessionId, 'workflow/status', {
          runId,
          status: 'paused',
          pauseReason: 'worker_attention',
        });
        return 'paused';
      }

      if (placementDecision.target === 'remote_worker' && placementHubBridge && effectivePlacement) {
        // Hard admission checks for remote execution — persist explicit blocked/attention state instead of throwing into Promise.allSettled! (Closes B-MF-04!)
        const persistRemoteAdmissionFailure = async (
          code: string,
          reason: string,
          reprobableMode?: 'local' | 'pin' | 'prefer',
        ) => {
          const failAt = nowIso();
          const msg = reprobableMode
            ? formatPlacementBlockedMessage(reprobableMode, 'GIT_PROBE_FAILED', `${code}: ${reason}`)
            : `${code}: ${reason}`;
          let admissionFreezeInfo: { freezeEpoch: number; outboxDedupKey: string } | null = null;
          await writeQueue.enqueue(() => {
            const tx = db.transaction(() => {
              db.prepare(
                `update nodes
                 set status = 'blocked',
                     pause_reason = 'worker_attention',
                     attention_message = ?,
                     updated_at = ?
                 where id = ? and run_id = ?
                   and active_owner_kind is null and active_worker_job_id is null`,
              ).run(msg, failAt, node.id, runId);
              const derivedAdm = deriveRunDecisionFactsInTx(runId);
              db.prepare(
                `update workflow_instances
                 set status = ?,
                     pause_reason = ?,
                     current_node_id = coalesce(?, current_node_id),
                     decision_version = decision_version + 1,
                     paused_at = coalesce(paused_at, ?),
                     updated_at = ?
                 where id = ? and status not in ('cancelled', 'passed', 'failed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
              ).run(derivedAdm.status, derivedAdm.pauseReason, derivedAdm.focusNodeId ?? node.id, failAt, failAt, runId);
              // R13-02: Establish freeze cycle & durable freeze outbox in the SAME TX so queued siblings never expire!
              if (derivedAdm.status === 'paused') {
                admissionFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
                  runId,
                  `remote_admission_fail_${node.id}_g${attemptGen}`,
                  failAt,
                );
              }
            });
            tx.immediate();
          });
          if (admissionFreezeInfo !== null) {
            const afi = admissionFreezeInfo as { freezeEpoch: number; outboxDedupKey: string };
            await deliverLockedFreezeForRun(runId, afi.freezeEpoch, {
              outboxDedupKey: afi.outboxDedupKey,
            });
          }
          await recordAudit(runId, 'placement.admission_rejected', {
            nodeId: node.id,
            code,
            reason,
          });
          await emitEvent(sessionId, 'node/status', {
            runId,
            nodeId: node.id,
            status: 'blocked',
            attentionMessage: msg,
          });
          await emitEvent(sessionId, 'workflow/status', {
            runId,
            status: 'paused',
            pauseReason: 'worker_attention',
          });
        };
        if (!isReadOnlyWorkspace && (!isGitRepo || !effectiveSourceCommit)) {
          await persistRemoteAdmissionFailure(
            'WRITEBACK_SOURCE_COMMIT_MISSING',
            '可写远端节点必须在有效 Git 仓库且具备基线提交后才可派发。',
            effectivePlacement.mode,
          );
          return 'paused';
        }
        const requiredLocalMcps = (frozenRole.mcps ?? []).filter((m) => m.required);
        if (requiredLocalMcps.length > 0) {
          await persistRemoteAdmissionFailure(
            'REMOTE_REQUIRED_MCP_UNSUPPORTED',
            `角色 '${node.role}' 依赖必需本地 MCP (${requiredLocalMcps.map((m) => m.id).join(', ')})，暂不支持派发到远端 Worker。`,
          );
          return 'paused';
        }
        // M4-G4 First-Class Remote Worker Dispatch (Attach-First: zero external_tasks!)
        const rawPkgRemote = contextManager.inspectNodeContext({ runId, nodeId: node.id });
        const pkgRemote = frozenRole.skills?.length
          ? { ...rawPkgRemote, injectedSkills: frozenRole.skills }
          : rawPkgRemote;
        const basePromptRemote = renderNodeContextPrompt({
          pkg: pkgRemote,
          systemPrompt: frozenRole.systemPrompt,
          overridePrompt: node.prompt ?? undefined,
          docKey: node.doc_key ?? undefined,
          expectedDoc: node.expected_doc ?? undefined,
          readOnlyWorkspace: isReadOnlyWorkspace,
        });
        const remotePrompt =
          isReadOnlyWorkspace && effectiveSourceCommit
            ? `${basePromptRemote}\n\n---\n\n> 代码快照绑定：当前只读工作区已检出上游提交 \`${effectiveSourceCommit}\`，请基于该提交审查源码。`
            : basePromptRemote;

        let writeScopeList: string[] = [];
        if (node.write_scope_json) {
          // Strict write_scope_json parse: NEVER degrade corrupted scope to unrestricted []! (B5-MF-08)
          let parsedWs: unknown;
          try {
            parsedWs = JSON.parse(node.write_scope_json);
          } catch {
            await persistRemoteAdmissionFailure(
              'WRITEBACK_SCOPE_CORRUPTED',
              '节点冻结 write_scope_json 损坏，拒绝降级为无限制远端写回。',
            );
            return 'paused';
          }
          if (!Array.isArray(parsedWs) || !parsedWs.every((x): x is string => typeof x === 'string')) {
            await persistRemoteAdmissionFailure(
              'WRITEBACK_SCOPE_CORRUPTED',
              '节点冻结 write_scope_json 格式非法，拒绝派发。',
            );
            return 'paused';
          }
          writeScopeList = parsedWs;
          if (node.write_scope_sha256) {
            const actualSha = createHash('sha256')
              .update(JSON.stringify([...writeScopeList].sort()))
              .digest('hex');
            if (actualSha !== node.write_scope_sha256) {
              await persistRemoteAdmissionFailure(
                'WRITEBACK_SCOPE_CORRUPTED',
                '节点写域摘要与冻结值不匹配，拒绝派发。',
              );
              return 'paused';
            }
          }
        }
        if (Number(node.is_parallel_writable ?? 0) === 1 && writeScopeList.length === 0) {
          await persistRemoteAdmissionFailure(
            'PARALLEL_WRITE_SCOPE_MISSING',
            '并行可写远端节点缺少非空 writeScope，拒绝派发。',
          );
          return 'paused';
        }

        const writebackReq = !isReadOnlyWorkspace && isGitRepo;
        if (writebackReq && !effectiveSourceCommit) {
          throw new Error(
            'WRITEBACK_SOURCE_COMMIT_MISSING: 可写远端节点缺少有效的 Git 基线提交，拒绝派发。',
          );
        }

        // Attach-First Steps 1, 2 & 3 (R16-06 / R17-08): Serialize live-state verification, Hub enqueue,
        // Project anchor commit, Hub `commitEngineJobAnchor`, and strict unanchored-only compensation INSIDE
        // ONE SINGLE Layer 1 project lifecycle lock!
        // - Prevents startup recovery or cancel/pause from interleaving between enqueue and anchor.
        // - If aborted or Project anchor CAS fails, verifies the node did NOT already bind `engineJob.id`,
        //   then calls `cancelUnanchoredEngineJob` (strictly `anchor_committed = 0 and status = 'queued'`,
        //   clearing `dispatch_key = null` so pause->resume at the same generation creates a fresh queued job!).
        const anchorAt = nowIso();
        let anchorCommittedInProject = false;
        let engineJob: WorkerJobRecord | null = null;
        let needsApproval = false;
        let preDispatchAbortStatus: 'cancelled' | 'paused' | null = null;
        let dispatchFreezeInfo: { freezeEpoch: number; outboxDedupKey: string } | null = null;
        await withProjectLifecycleLock(repoPath, async () => {
          if (signal.aborted) {
            preDispatchAbortStatus =
              signal.reason === JOB_ABORT_REASON_PAUSE || activeRuns.get(runId)?.reason === 'pause'
                ? 'paused'
                : 'cancelled';
            return;
          }
          const wfBeforeRemoteEnq = db
            .prepare(
              `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason
               from workflow_instances where id = ?`,
            )
            .get(runId) as
            | {
                status: string;
                pause_reason: string | null;
                user_pause_active: number | null;
                budget_stop_active: number | null;
                quarantine_reason: string | null;
              }
            | undefined;
          if (
            !wfBeforeRemoteEnq ||
            wfBeforeRemoteEnq.status !== 'running' ||
            Number(wfBeforeRemoteEnq.user_pause_active ?? 0) === 1 ||
            Number(wfBeforeRemoteEnq.budget_stop_active ?? 0) === 1 ||
            wfBeforeRemoteEnq.quarantine_reason !== null ||
            wfBeforeRemoteEnq.pause_reason !== null
          ) {
            preDispatchAbortStatus = wfBeforeRemoteEnq?.status === 'cancelled' ? 'cancelled' : 'paused';
            return;
          }
          // R16-02 / R17-02: Also block dispatching a new remote node if any sibling node is waiting on confirm_checkpoint!
          const siblingCpRemote = db
            .prepare(
              `select id from nodes where run_id = ? and id != ? and status = 'paused' and pause_reason = 'confirm_checkpoint' limit 1`,
            )
            .get(runId, node.id);
          if (siblingCpRemote) {
            preDispatchAbortStatus = 'paused';
            return;
          }

          // Attach-First Step 1: Enqueue engine job in Hub with `anchor_committed = 0` (Poll cannot claim yet!)
          const enq = await placementHubBridge.enqueueEngineJob({
            projectId: placementHubBridge.projectId,
            workspaceDbId: placementHubBridge.workspaceDbId,
            runId,
            nodeId: node.id,
            attemptGeneration: attemptGen,
            expectedRunExecutionEpoch: Number(wfMeta?.run_execution_epoch ?? 1),
            driver,
            targetWorkerId: placementDecision.worker.id,
            placement: effectivePlacement,
            requiresCapabilities: requiredCapabilitiesPre,
            requiresWrite: !isReadOnlyWorkspace,
            targetOs: effectivePlacement.targetOs ?? null,
            crossBoundaryApproved: !placementDecision.crossBoundaryApprovalRequired,
            approvedWorkerId: !placementDecision.crossBoundaryApprovalRequired
              ? placementDecision.worker.id
              : null,
            queueTtlMs: effectivePlacement.queueTtlMs ?? null,
            noProgressTimeoutMs: effectivePlacement.noProgressTimeoutMs ?? null,
            writebackRequired: writebackReq,
            writebackSourceCommit: effectiveSourceCommit,
            writebackWriteScope: writeScopeList,
            verifiedWriteScopeSha256: node.write_scope_sha256 ?? null,
            payload: {
              prompt: remotePrompt,
              driver,
              ...(model && model !== 'default' ? { model } : {}),
              ...(effort && effort !== 'default' ? { effort } : {}),
              roleId: node.role,
              ...(node.doc_key ? { docKey: node.doc_key } : {}),
              ...(node.expected_doc ? { expectedDoc: node.expected_doc } : {}),
              ...(effectiveSourceCommit ? { hasGitBundle: true, sourceCommit: effectiveSourceCommit } : {}),
              ...(writebackReq ? { writebackRequired: true } : {}),
              ...(writeScopeList.length > 0 ? { writeScope: writeScopeList } : {}),
            },
          });
          engineJob = enq.job;
          needsApproval =
            placementDecision.crossBoundaryApprovalRequired &&
            !(
              engineJob.crossBoundaryApproved &&
              engineJob.approvedAttempt === engineJob.attempt &&
              engineJob.approvedWorkerId === placementDecision.worker.id
            );

          if (signal.aborted || engineJob.status !== 'queued') {
            if (engineJob.status === 'queued' && !engineJob.anchorCommitted) {
              // R18-08: Always re-verify Project DB before compensating so a concurrently attached job is NEVER cancelled!
              const alreadyBoundAbort = db
                .prepare(
                  `select 1 from nodes where id = ? and run_id = ? and active_worker_job_id = ? limit 1`,
                )
                .get(node.id, runId, engineJob.id);
              if (!alreadyBoundAbort) {
                await placementHubBridge.cancelUnanchoredEngineJob?.({
                  jobId: engineJob.id,
                  attempt: engineJob.attempt,
                  reason: 'RUN_ABORTED_BEFORE_ANCHOR: 运行在锚定前已中止，回收未锚定远端任务。',
                });
              }
            }
            preDispatchAbortStatus =
              signal.reason === JOB_ABORT_REASON_PAUSE || activeRuns.get(runId)?.reason === 'pause'
                ? 'paused'
                : 'cancelled';
            return;
          }

          await writeQueue.enqueue(() => {
            const tx = db.transaction(() => {
              const wfAnchorCheck = db
                .prepare(
                  `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason
                   from workflow_instances where id = ?`,
                )
                .get(runId) as
                | {
                    status: string;
                    pause_reason: string | null;
                    user_pause_active: number | null;
                    budget_stop_active: number | null;
                    quarantine_reason: string | null;
                  }
                | undefined;
              if (
                !wfAnchorCheck ||
                wfAnchorCheck.status === 'cancelled' ||
                wfAnchorCheck.status === 'passed' ||
                wfAnchorCheck.status === 'failed' ||
                wfAnchorCheck.quarantine_reason !== null ||
                Number(wfAnchorCheck.user_pause_active ?? 0) === 1 ||
                Number(wfAnchorCheck.budget_stop_active ?? 0) === 1 ||
                wfAnchorCheck.pause_reason === 'budget_exceeded' ||
                wfAnchorCheck.pause_reason === 'confirm_checkpoint' ||
                wfAnchorCheck.pause_reason === 'user_pause'
              ) {
                return;
              }
              const anchorUpd = db
                .prepare(
                  `update nodes
                   set status = ?,
                       pause_reason = ?,
                       active_owner_kind = 'remote_engine',
                       active_owner_id = ?,
                       active_worker_job_id = ?,
                       active_worker_attempt = ?,
                       resolved_worker_id = ?,
                       input_source_commit = coalesce(?, input_source_commit),
                       attention_message = null,
                       updated_at = ?
                   where id = ? and run_id = ? and attempt_generation = ?
                     and active_owner_kind is null
                     and status in ('pending', 'ready', 'paused', 'interrupted', 'needs-revision')`,
                )
                .run(
                  needsApproval ? 'paused' : 'pending',
                  needsApproval ? 'awaiting_worker_approval' : null,
                  engineJob!.id,
                  engineJob!.id,
                  engineJob!.attempt,
                  placementDecision.worker.id,
                  effectiveSourceCommit,
                  anchorAt,
                  node.id,
                  runId,
                  attemptGen,
                );
              anchorCommittedInProject = anchorUpd.changes === 1;
              if (!anchorCommittedInProject) return;
              // ALWAYS derive Run status from FULL persisted decision facts so sibling pauses/approvals are NEVER overwritten! (B4-MF-08 / C4-MF-07)
              const derivedOnAnchor = deriveRunDecisionFactsInTx(runId);
              if (needsApproval || derivedOnAnchor.status === 'paused') {
                db.prepare(
                  `update workflow_instances
                   set status = ?,
                       pause_reason = ?,
                       current_node_id = coalesce(?, current_node_id),
                       freeze_epoch = case when queue_freeze_since_at is null then freeze_epoch + 1 else freeze_epoch end,
                       queue_freeze_since_at = coalesce(queue_freeze_since_at, ?),
                       decision_version = decision_version + 1,
                       paused_at = coalesce(paused_at, ?),
                       updated_at = ?
                   where id = ? and status not in ('cancelled', 'passed', 'failed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
                ).run(
                  derivedOnAnchor.status,
                  derivedOnAnchor.pauseReason,
                  derivedOnAnchor.focusNodeId ?? node.id,
                  anchorAt,
                  anchorAt,
                  anchorAt,
                  runId,
                );
                // R12-02: Persist durable freeze outbox in the SAME Project TX so a crash after
                // anchor commit but before immediate delivery still protects existing queued siblings!
                dispatchFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
                  runId,
                  `dispatch_${engineJob!.id}_a${engineJob!.attempt}`,
                  anchorAt,
                );
              } else {
                db.prepare(
                  `update workflow_instances
                   set status = 'running',
                       pause_reason = null,
                       current_node_id = ?,
                       last_role_id = ?,
                       updated_at = ?
                   where id = ? and status not in ('cancelled', 'passed', 'failed')
                     and coalesce(user_pause_active, 0) = 0
                     and coalesce(budget_stop_active, 0) = 0
                     and coalesce(pause_reason, '') != 'budget_exceeded'`,
                ).run(node.id, node.role, anchorAt, runId);
              }
            });
            tx.immediate();
          });
          if (!anchorCommittedInProject) {
            // R17-08: Re-check whether this exact job was ALREADY legitimately bound in Project (e.g. startup recovery)
            // BEFORE compensating; only cancel unanchored `queued` jobs (`anchor_committed = 0`)!
            const alreadyBound = db
              .prepare(
                `select 1 from nodes where id = ? and run_id = ? and active_worker_job_id = ? limit 1`,
              )
              .get(node.id, runId, engineJob.id);
            if (!alreadyBound) {
              await placementHubBridge.cancelUnanchoredEngineJob?.({
                jobId: engineJob.id,
                attempt: engineJob.attempt,
                reason: 'RUN_CANCELLED_OR_PAUSED_BEFORE_ANCHOR: 运行已取消/暂停或节点所有权变更，回收未锚定远端任务。',
              });
            }
            return;
          }
          // Attach-First Step 3 (R18-08): Commit anchor on Hub INSIDE the same Layer 1 lifecycle lock
          // AND verify return value (rolling back Project ownership if Hub rejected the anchor)!
          const hubAnchorOk = await placementHubBridge.commitEngineJobAnchor({
            jobId: engineJob.id,
            attempt: engineJob.attempt,
          });
          const anchorVerified = await verifyOrRollbackEngineAnchor(
            engineJob.id,
            engineJob.attempt,
            Boolean(hubAnchorOk),
          );
          if (!anchorVerified) {
            anchorCommittedInProject = false;
            return;
          }
          // R12-02: Deliver locked freeze whenever persisted Project freeze state was established
          if (dispatchFreezeInfo !== null) {
            const dfi = dispatchFreezeInfo as { freezeEpoch: number; outboxDedupKey: string; reblockAtIso: string };
            await deliverLockedFreezeForRun(runId, dfi.freezeEpoch, {
              alreadyLocked: true,
              outboxDedupKey: dfi.outboxDedupKey,
              reblockAtIso: dfi.reblockAtIso,
            });
          }
        });
        if (!anchorCommittedInProject || !engineJob) {
          if (preDispatchAbortStatus) return preDispatchAbortStatus;
          return signal.aborted &&
            !(signal.reason === JOB_ABORT_REASON_PAUSE || activeRuns.get(runId)?.reason === 'pause')
            ? 'cancelled'
            : 'paused';
        }
        const anchoredEngineJob: WorkerJobRecord = engineJob;

        await recordAudit(runId, 'placement.remote_dispatched', {
          nodeId: node.id,
          jobId: anchoredEngineJob.id,
          workerId: placementDecision.worker.id,
          workerName: placementDecision.worker.name,
          needsApproval,
          writebackRequired: writebackReq,
          sourceCommit: effectiveSourceCommit,
        });
        await emitEvent(sessionId, 'node/status', {
          runId,
          nodeId: node.id,
          status: needsApproval ? 'paused' : 'running',
          workerId: placementDecision.worker.id,
          workerJobId: anchoredEngineJob.id,
        });
        if (needsApproval) {
          await emitEvent(sessionId, 'workflow/status', {
            runId,
            status: 'paused',
            pauseReason: 'awaiting_worker_approval',
          });
        }
        return 'remote_dispatched';
      }

      // Atomic local execution pre-start authorization & ownership claim (closes B-MF-29 / B-MF-11!)
      const preClaimNodeStatus: NodeStatus =
        node.status === 'needs-revision' ? 'needs-revision' : 'pending';
      let localClaimed = false;
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const wfCheck = db
            .prepare(
              `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason
               from workflow_instances where id = ?`,
            )
            .get(runId) as
            | {
                status: string;
                pause_reason: string | null;
                user_pause_active: number | null;
                budget_stop_active: number | null;
                quarantine_reason: string | null;
              }
            | undefined;
          if (
            !wfCheck ||
            wfCheck.status !== 'running' ||
            wfCheck.quarantine_reason !== null ||
            Number(wfCheck.user_pause_active ?? 0) === 1 ||
            Number(wfCheck.budget_stop_active ?? 0) === 1 ||
            wfCheck.pause_reason !== null
          ) {
            return;
          }
          // R16-02: Never claim a new local node or overwrite `current_node_id` when any sibling node
          // is paused on `confirm_checkpoint` awaiting human approval!
          const pendingCheckpointNode = db
            .prepare(
              `select id from nodes
               where run_id = ? and status = 'paused' and pause_reason = 'confirm_checkpoint'
               limit 1`,
            )
            .get(runId);
          if (pendingCheckpointNode) {
            return;
          }
          const openQInClaim = db
            .prepare(
              `select id from run_questions
               where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
               limit 1`,
            )
            .get(runId, startedAt);
          if (openQInClaim) {
            const derivedQ = deriveRunDecisionFactsInTx(runId);
            db.prepare(
              `update workflow_instances
               set status = ?, pause_reason = ?, paused_at = coalesce(paused_at, ?), updated_at = ?
               where id = ? and status not in ('cancelled', 'passed', 'failed')`,
            ).run(derivedQ.status, derivedQ.pauseReason, startedAt, startedAt, runId);
            return;
          }
          const nClaim = db
            .prepare(
              `update nodes
               set status = 'running',
                   active_owner_kind = 'local_engine',
                   active_owner_id = ?,
                   input_source_commit = coalesce(?, input_source_commit),
                   updated_at = ?
               where id = ? and run_id = ? and attempt_generation = ?
                 and active_owner_kind is null
                 and status in ('pending', 'ready', 'interrupted', 'paused', 'needs-revision')`,
            )
            .run(attemptId, effectiveSourceCommit, startedAt, node.id, runId, attemptGen);
          if (nClaim.changes !== 1) return;
          localClaimed = true;
          // Only update workflow_instances.status to running if no other decision pause is active!
          db.prepare(
            `update workflow_instances
             set current_node_id = ?, last_role_id = ?, updated_at = ?
             where id = ? and status not in ('cancelled', 'passed', 'failed')`,
          ).run(node.id, node.role, startedAt, runId);
          db.prepare(
            `insert into role_runs (id, run_id, node_id, role, status, started_at, attempt_generation)
             values (?, ?, ?, ?, 'running', ?, ?)`,
          ).run(roleRunId, runId, node.id, node.role, startedAt, attemptGen);
        });
        tx.immediate();
      });
      if (!localClaimed) {
        return 'paused';
      }

      // R7-03 / R7-05 / R8-03 / R8-04: Shared atomic local-ownership release helper for ALL early-exit,
      // rejected-fence, AND unexpected post-claim error paths!
      // Releases exact `(node.id, attemptGen, 'local_engine', attemptId)` into the exact recoverable/terminal state
      // matching live Run facts, converges `workflow_instances` on `user_pause_active=1`, and closes `role_runs`
      // & `execution_attempts` cleanly — NEVER assuming ownership moved without re-checking exact ownership!
      const settleOwnedNodeOnEarlyExitInTx = (opts: {
        ts: string;
        attemptIdToClose?: string;
        diagCode?: string | null;
        errorMsg?: string | null;
        openQuestionActive?: boolean;
        onUnexpectedError?: boolean;
      }): 'paused' | 'failed' | 'budget_exceeded' | 'cancelled' => {
        const wfLive = db
          .prepare(
            `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason
             from workflow_instances where id = ?`,
          )
          .get(runId) as
          | {
              status: string;
              pause_reason: string | null;
              user_pause_active: number | null;
              budget_stop_active: number | null;
              quarantine_reason: string | null;
            }
          | undefined;
        const elapsedMs = Date.now() - startMs;
        if (!wfLive || wfLive.status === 'cancelled' || wfLive.status === 'passed') {
          db.prepare(
            `update role_runs set status = 'cancelled', interrupted_at = ? where id = ? and status = 'running'`,
          ).run(opts.ts, roleRunId);
          if (opts.attemptIdToClose) {
            db.prepare(
              `update execution_attempts set status = 'cancelled', duration_ms = ?, completed_at = ?
               where id = ? and status in ('running', 'awaiting_external')`,
            ).run(elapsedMs, opts.ts, opts.attemptIdToClose);
          }
          return 'cancelled';
        }
        if (wfLive.pause_reason === 'budget_exceeded' || Number(wfLive.budget_stop_active ?? 0) === 1) {
          db.prepare(
            `update nodes
             set status = 'paused', pause_reason = 'budget_exceeded',
                 active_owner_kind = null, active_owner_id = null,
                 duration_ms = ?, updated_at = ?
             where id = ? and attempt_generation = ?
               and active_owner_kind = 'local_engine' and active_owner_id = ?`,
          ).run(elapsedMs, opts.ts, node.id, attemptGen, attemptId);
          db.prepare(
            `update role_runs set status = 'paused', interrupted_at = ? where id = ? and status = 'running'`,
          ).run(opts.ts, roleRunId);
          if (opts.attemptIdToClose) {
            db.prepare(
              `update execution_attempts set status = 'paused', duration_ms = ?, completed_at = ?
               where id = ? and status in ('running', 'awaiting_external')`,
            ).run(elapsedMs, opts.ts, opts.attemptIdToClose);
          }
          return 'budget_exceeded';
        }
        if (wfLive.status === 'failed') {
          const authDiag = opts.diagCode ?? 'unknown-error';
          db.prepare(
            `update nodes
             set status = 'failed',
                 active_owner_kind = null, active_owner_id = null,
                 last_diagnostic_code = ?, last_diagnostic_source = 'local_provider',
                 duration_ms = ?, updated_at = ?
             where id = ? and attempt_generation = ?
               and active_owner_kind = 'local_engine' and active_owner_id = ?`,
          ).run(authDiag, elapsedMs, opts.ts, node.id, attemptGen, attemptId);
          db.prepare(
            `update role_runs set status = 'failed', completed_at = ? where id = ? and status = 'running'`,
          ).run(opts.ts, roleRunId);
          if (opts.attemptIdToClose) {
            db.prepare(
              `update execution_attempts
               set status = 'failed', diagnostic_code = ?, error_message = coalesce(?, error_message),
                   duration_ms = ?, completed_at = ?
               where id = ? and status in ('running', 'awaiting_external')`,
            ).run(authDiag, opts.errorMsg ?? null, elapsedMs, opts.ts, opts.attemptIdToClose);
          }
          return 'failed';
        }
        if (wfLive.quarantine_reason !== null) {
          db.prepare(
            `update nodes
             set status = 'paused', pause_reason = 'worker_attention',
                 active_owner_kind = null, active_owner_id = null,
                 duration_ms = ?, updated_at = ?
             where id = ? and attempt_generation = ?
               and active_owner_kind = 'local_engine' and active_owner_id = ?`,
          ).run(elapsedMs, opts.ts, node.id, attemptGen, attemptId);
          db.prepare(
            `update role_runs set status = 'paused', interrupted_at = ? where id = ? and status = 'running'`,
          ).run(opts.ts, roleRunId);
          if (opts.attemptIdToClose) {
            db.prepare(
              `update execution_attempts set status = 'paused', duration_ms = ?, completed_at = ?
               where id = ? and status in ('running', 'awaiting_external')`,
            ).run(elapsedMs, opts.ts, opts.attemptIdToClose);
          }
          return 'paused';
        }
        if (Number(wfLive.user_pause_active ?? 0) === 1 || wfLive.pause_reason === 'user_pause') {
          const nPauseUpd = db.prepare(
            `update nodes
             set status = 'paused', pause_reason = 'user_pause',
                 active_owner_kind = null, active_owner_id = null,
                 duration_ms = ?, updated_at = ?
             where id = ? and attempt_generation = ?
               and active_owner_kind = 'local_engine' and active_owner_id = ?`,
          ).run(elapsedMs, opts.ts, node.id, attemptGen, attemptId);
          db.prepare(
            `update role_runs set status = 'paused', interrupted_at = ? where id = ? and status = 'running'`,
          ).run(opts.ts, roleRunId);
          if (opts.attemptIdToClose) {
            db.prepare(
              `update execution_attempts set status = 'paused', duration_ms = ?, completed_at = ?
               where id = ? and status in ('running', 'awaiting_external')`,
            ).run(elapsedMs, opts.ts, opts.attemptIdToClose);
          }
          // R8-04: Also converge `workflow_instances` from `running` when user_pause_active=1 (e.g. plain workbench pauseTask)!
          if (nPauseUpd.changes === 1 && wfLive.status === 'running') {
            const derivedPause = deriveRunDecisionFactsInTx(runId);
            db.prepare(
              `update workflow_instances
               set status = ?, pause_reason = ?, paused_at = coalesce(paused_at, ?), updated_at = ?
               where id = ? and status = 'running' and user_pause_active = 1`,
            ).run(derivedPause.status, derivedPause.pauseReason, opts.ts, opts.ts, runId);
          }
          return 'paused';
        }
        if (opts.openQuestionActive) {
          db.prepare(
            `update nodes
             set status = ?, active_owner_kind = null, active_owner_id = null, updated_at = ?
             where id = ? and status = 'running' and attempt_generation = ?
               and active_owner_kind = 'local_engine' and active_owner_id = ?`,
          ).run(preClaimNodeStatus, opts.ts, node.id, attemptGen, attemptId);
          db.prepare(
            `update role_runs set status = 'paused', interrupted_at = ? where id = ? and status = 'running'`,
          ).run(opts.ts, roleRunId);
          if (opts.attemptIdToClose) {
            db.prepare(
              `update execution_attempts set status = 'paused', duration_ms = ?, completed_at = ?
               where id = ? and status in ('running', 'awaiting_external')`,
            ).run(elapsedMs, opts.ts, opts.attemptIdToClose);
          }
          const derivedQ = deriveRunDecisionFactsInTx(runId);
          db.prepare(
            `update workflow_instances
             set status = ?, pause_reason = ?, paused_at = coalesce(paused_at, ?), updated_at = ?
             where id = ? and status not in ('cancelled', 'passed', 'failed')`,
          ).run(derivedQ.status, derivedQ.pauseReason, opts.ts, opts.ts, runId);
          return 'paused';
        }
        // R8-03 Path A & Path B: NEVER assume ownership moved without re-checking exact `(attemptGen, 'local_engine', attemptId)`!
        if (opts.onUnexpectedError) {
          const authDiag = opts.diagCode ?? 'exit-nonzero';
          const nErrUpd = db.prepare(
            `update nodes
             set status = 'failed',
                 pause_reason = null,
                 active_owner_kind = null,
                 active_owner_id = null,
                 last_diagnostic_code = ?,
                 last_diagnostic_source = 'local_provider',
                 duration_ms = ?,
                 updated_at = ?
             where id = ? and attempt_generation = ?
               and active_owner_kind = 'local_engine' and active_owner_id = ?`,
          ).run(authDiag, elapsedMs, opts.ts, node.id, attemptGen, attemptId);
          db.prepare(
            `update role_runs set status = 'failed', completed_at = ? where id = ? and status = 'running'`,
          ).run(opts.ts, roleRunId);
          if (opts.attemptIdToClose) {
            db.prepare(
              `update execution_attempts
               set status = 'failed', diagnostic_code = ?, error_message = coalesce(?, error_message),
                   duration_ms = ?, completed_at = ?
               where id = ? and status in ('running', 'awaiting_external')`,
            ).run(authDiag, opts.errorMsg ?? null, elapsedMs, opts.ts, opts.attemptIdToClose);
          }
          if (nErrUpd.changes === 1) {
            // R18-04: Preserve any pending human decision gate (e.g., sibling `confirm_checkpoint`) on unexpected
            // error exit instead of blindly overwriting Run to `failed / null`!
            const derivedErr = deriveRunDecisionFactsInTx(runId);
            if (derivedErr.status === 'paused') {
              const wfBeforeErr = db
                .prepare('select status, pause_reason from workflow_instances where id = ?')
                .get(runId) as { status: string; pause_reason: string | null } | undefined;
              if (wfBeforeErr?.status === 'running') {
                db.prepare(
                  `update workflow_instances
                   set status = 'paused',
                       pause_reason = ?,
                       decision_version = decision_version + 1,
                       current_node_id = coalesce(?, current_node_id),
                       paused_at = coalesce(paused_at, ?),
                       updated_at = ?
                   where id = ? and status = 'running' and coalesce(pause_reason, '') != 'budget_exceeded'`,
                ).run(derivedErr.pauseReason, derivedErr.focusNodeId, opts.ts, opts.ts, runId);
                enqueueRunFreezeOutboxIfActiveInTx(runId, `unexpected_err_pause_${node.id}`, opts.ts);
              }
              return 'paused';
            }
            const wfErrUpd = db.prepare(
              `update workflow_instances
               set status = 'failed', pause_reason = null, updated_at = ?
               where id = ? and status not in ('cancelled', 'passed', 'failed')
                 and coalesce(pause_reason, '') != 'budget_exceeded'`,
            ).run(opts.ts, runId);
            if (wfErrUpd.changes === 1) {
              closeOpenQuestionsInTx(runId, opts.ts);
            }
          }
          return nErrUpd.changes === 1 ? 'failed' : 'cancelled';
        }
        // Normal fence rejection where blocker (e.g. user_pause) was cleared before settlement TX -> Run is now `running`!
        // Re-check exact ownership: if we STILL hold it, release back to recoverable status & bump recompute_requested_seq;
        // if ownership truly moved to another owner/generation, leave the new owner untouched!
        const nStillOwned = db.prepare(
          `update nodes
           set status = ?,
               pause_reason = null,
               active_owner_kind = null,
               active_owner_id = null,
               duration_ms = ?,
               updated_at = ?
           where id = ? and attempt_generation = ?
             and active_owner_kind = 'local_engine' and active_owner_id = ?`,
        ).run(
          preClaimNodeStatus,
          elapsedMs,
          opts.ts,
          node.id,
          attemptGen,
          attemptId,
        );
        if (nStillOwned.changes === 1) {
          db.prepare(
            `update workflow_instances
             set recompute_requested_seq = coalesce(recompute_requested_seq, 0) + 1, updated_at = ?
             where id = ? and status = 'running'`,
          ).run(opts.ts, runId);
          db.prepare(
            `update role_runs set status = 'interrupted', interrupted_at = ? where id = ? and status = 'running'`,
          ).run(opts.ts, roleRunId);
          if (opts.attemptIdToClose) {
            db.prepare(
              `update execution_attempts set status = 'interrupted', duration_ms = ?, completed_at = ?
               where id = ? and status in ('running', 'awaiting_external')`,
            ).run(elapsedMs, opts.ts, opts.attemptIdToClose);
          }
          return 'paused';
        }
        // Ownership genuinely moved to another generation/owner -> close only our stale role_run/attempt!
        db.prepare(
          `update role_runs set status = 'cancelled', interrupted_at = ? where id = ? and status = 'running'`,
        ).run(opts.ts, roleRunId);
        if (opts.attemptIdToClose) {
          db.prepare(
            `update execution_attempts set status = 'cancelled', duration_ms = ?, completed_at = ?
             where id = ? and status in ('running', 'awaiting_external')`,
          ).run(elapsedMs, opts.ts, opts.attemptIdToClose);
        }
        return 'cancelled';
      };

      // R8-05 / R9-03: Shared synchronous in-TX pre-invocation gate used BOTH before outer `activeAdapter.runAgent()`
      // AND inside `reserveRunBudgetSlot.preAdmitCheck` (ONE single SQLite IMMEDIATE write transaction on session-resume fallback!)
      const evaluatePreInvocationGateInTx = (): {
        allowed: boolean;
        openQuestionActive: boolean;
        reason: string | null;
      } => {
        const checkNow = nowIso();
        const openQ = db
          .prepare(
            `select id from run_questions
             where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
             limit 1`,
          )
          .get(runId, checkNow);
        const wf = db
          .prepare(
            `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason
             from workflow_instances where id = ?`,
          )
          .get(runId) as
          | {
              status: string;
              pause_reason: string | null;
              user_pause_active: number | null;
              budget_stop_active: number | null;
              quarantine_reason: string | null;
            }
          | undefined;
        const owned = db
          .prepare(
            `select 1 from nodes
             where id = ? and run_id = ? and attempt_generation = ?
               and active_owner_kind = 'local_engine' and active_owner_id = ?`,
          )
          .get(node.id, runId, attemptGen, attemptId);
        const openQuestionActive = Boolean(openQ) || wf?.pause_reason === 'awaiting_human_answer';
        if (openQuestionActive) {
          return { allowed: false, openQuestionActive: true, reason: 'open_question' };
        }
        if (!owned) {
          return { allowed: false, openQuestionActive: false, reason: 'ownership_lost' };
        }
        if (!wf) {
          return { allowed: false, openQuestionActive: false, reason: 'run_missing' };
        }
        if (wf.status === 'cancelled' || wf.status === 'passed' || wf.status === 'failed') {
          return { allowed: false, openQuestionActive: false, reason: `run_${wf.status}` };
        }
        if (wf.pause_reason === 'budget_exceeded' || Number(wf.budget_stop_active ?? 0) === 1) {
          return { allowed: false, openQuestionActive: false, reason: 'budget_stopped' };
        }
        if (Number(wf.user_pause_active ?? 0) === 1 || wf.pause_reason === 'user_pause') {
          return { allowed: false, openQuestionActive: false, reason: 'user_paused' };
        }
        if (wf.quarantine_reason !== null) {
          return { allowed: false, openQuestionActive: false, reason: 'quarantined' };
        }
        // R16-02 / R17-02 / R20-05: Fail-closed block on starting a brand-new local Provider invocation
        // whenever the Run is in ANY non-`running` state (including `awaiting_worker_approval`,
        // `awaiting_external`, `awaiting_serial_promotion`, `confirm_checkpoint`, `worker_attention`,
        // `merge_conflict`, `fallback_choice`, `blueprint_review`, etc.) OR a sibling `confirm_checkpoint`
        // is persisted (even before parallel wave settles)!
        if (wf.status !== 'running') {
          return {
            allowed: false,
            openQuestionActive: false,
            reason: wf.pause_reason ? `run_${wf.pause_reason}` : `run_${wf.status}`,
          };
        }
        const siblingCpInGate = db
          .prepare(
            `select id from nodes
             where run_id = ? and id != ? and status = 'paused' and pause_reason = 'confirm_checkpoint'
             limit 1`,
          )
          .get(runId, node.id);
        if (siblingCpInGate) {
          return { allowed: false, openQuestionActive: false, reason: 'sibling_confirm_checkpoint' };
        }
        return { allowed: true, openQuestionActive: false, reason: null };
      };

      const checkPreInvocationGateSnapshot = (): {
        allowed: boolean;
        openQuestionActive: boolean;
        reason: string | null;
      } => {
        const snapTx = db.transaction(() => evaluatePreInvocationGateInTx());
        return snapTx();
      };

      // R8-03 Path B: Post-claim safety net wrapping ALL post-claim logic so ANY unexpected exception
      // (discovery throw, handoff I/O throw, failover TX throw, etc.) releases budget reservations and settles
      // exact local ownership cleanly instead of leaking `running/local_engine`!
      let safetyAttemptIdToClose: string | undefined;
      let safetyBudgetResId: string | null = null;
      try {

      await emitEvent(sessionId, 'node/status', {
        runId,
        nodeId: node.id,
        status: 'running',
        driver,
        model,
        effort,
      });

      // Single Source of Truth context package (identical to context.inspectNode!)
      const rawPkg = contextManager.inspectNodeContext({ runId, nodeId: node.id });
      const pkg = frozenRole.skills?.length
        ? { ...rawPkg, injectedSkills: frozenRole.skills }
        : rawPkg;
      const basePrompt = renderNodeContextPrompt({
        pkg,
        systemPrompt: frozenRole.systemPrompt,
        overridePrompt: node.prompt ?? undefined,
        docKey: node.doc_key ?? undefined,
        expectedDoc: node.expected_doc ?? undefined,
        readOnlyWorkspace: isReadOnlyWorkspace,
      });
      const prompt =
        isReadOnlyWorkspace && effectiveSourceCommit
          ? `${basePrompt}\n\n---\n\n> 代码快照绑定：当前只读工作区已检出上游提交 \`${effectiveSourceCommit}\`，请基于该提交审查源码。`
          : basePrompt;

      // P1-A: Check capability routing (deterministic CLI > local capable > external/human handoff)
      let requiredCapabilities: string[] = [];
      if (node.requires_capabilities) {
        try {
          const parsed = JSON.parse(node.requires_capabilities);
          if (Array.isArray(parsed)) {
            requiredCapabilities = parsed.filter((x): x is string => typeof x === 'string');
          }
        } catch {
          requiredCapabilities = [];
        }
      }
      const discoverySnap = await getAgentsSnapshot();
      const agentCaps = [
        ...(discoverySnap.agents.find((a) => a.id === driver)?.capabilities ?? []),
        ...(frozenRole.capabilities ?? []),
      ];
      const route =
        placementDecision.target === 'local' && !placementDecision.allowImplicitExternalHandoff
          ? {
              target: 'local' as const,
              reason: placementDecision.reason,
              missingCapabilities: [] as string[],
            }
          : resolveNodeExecutionRoute({
              executionTarget: node.execution_target ?? frozenRole.executionTarget ?? 'local',
              requiresCapabilities: requiredCapabilities,
              agentCapabilities: agentCaps,
              localSimulatorCapabilities: detectLocalSimulatorCapabilities(),
            });

      if (route.target === 'external' || route.target === 'human') {
        const externalContextManifest = {
          runId,
          nodeId: node.id,
          roleId: node.role,
          attemptGeneration: attemptGen,
          executionTarget: route.target,
          routeReason: route.reason,
          requiredCapabilities,
          missingCapabilities: route.missingCapabilities,
          sourceCommit: effectiveSourceCommit,
          documentRefs: pkg.documents.map((d) => ({
            id: d.id,
            docKey: d.docKey,
            version: d.version,
            delivery: d.delivery,
            pinned: d.pinned,
            filePath: d.filePath,
            sha256: d.sha256,
          })),
        };
        const extArtifacts = persistAttemptArtifacts({
          runId,
          attemptId,
          prompt,
          contextManifest: externalContextManifest,
        });
        // R7-04 + R7-03: Atomically publish `external_tasks ('offered')`, `execution_attempts ('awaiting_external')`,
        // `nodes ('external_handoff')`, `role_runs ('paused')`, and `workflow_instances` in ONE SINGLE SQLite IMMEDIATE TX!
        // If Run became cancelled/paused/failed/budget-stopped or ownership was lost, the ENTIRE transaction rolls back
        // (ZERO orphan `offered` task ever committed!) and local ownership is cleanly released!
        let offer: Awaited<ReturnType<typeof handoffManager.createOffer>>;
        let extOfferFreezeInfo: { freezeEpoch: number; outboxDedupKey: string } | null = null;
        try {
          offer = await handoffManager.createOffer({
            runId,
            nodeId: node.id,
            nodeName: node.name ?? node.id,
            attemptId,
            targetAgent:
              route.missingCapabilities.includes('computer_use')
                ? 'chatgpt-desktop'
                : route.target === 'human'
                  ? 'human'
                  : 'external-agent',
            requiredCapabilities:
              requiredCapabilities.length > 0
                ? requiredCapabilities
                : route.missingCapabilities,
            prompt,
            contextManifest: externalContextManifest,
            sourceCommit: effectiveSourceCommit,
            commitInTx: ({ requestId: reqIdInTx, nowIso: pausedAt }) => {
              const nExtUpd = db
                .prepare(
                  `update nodes
                   set status = 'paused',
                       pause_reason = 'awaiting_external',
                       active_owner_kind = 'external_handoff',
                       active_owner_id = ?,
                       updated_at = ?
                   where id = ? and run_id = ? and attempt_generation = ?
                     and active_owner_kind = 'local_engine' and active_owner_id = ?
                     and exists (
                       select 1 from workflow_instances wi
                       where wi.id = nodes.run_id
                         and wi.status not in ('cancelled', 'passed', 'failed')
                         and coalesce(wi.pause_reason, '') != 'budget_exceeded'
                         and coalesce(wi.user_pause_active, 0) = 0
                         and coalesce(wi.budget_stop_active, 0) = 0
                         and wi.quarantine_reason is null
                     )`,
                )
                .run(reqIdInTx, pausedAt, node.id, runId, attemptGen, attemptId);
              if (nExtUpd.changes !== 1) {
                return false;
              }
              db.prepare(
                `insert into execution_attempts (
                   id, run_id, node_id, kind, role_id, attempt_generation, status,
                   driver, model, effort, prompt_path, prompt_sha256,
                   context_manifest_path, context_manifest_sha256, source_commit, started_at
                 ) values (?, ?, ?, 'external', ?, ?, 'awaiting_external', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              ).run(
                attemptId,
                runId,
                node.id,
                node.role,
                attemptGen,
                route.target,
                null,
                null,
                extArtifacts.promptPath,
                extArtifacts.promptSha256,
                extArtifacts.contextManifestPath,
                extArtifacts.contextManifestSha256,
                effectiveSourceCommit,
                startedAt,
              );
              db.prepare(
                `update role_runs set status = 'paused', interrupted_at = ? where id = ?`,
              ).run(pausedAt, roleRunId);
              const derived = deriveRunDecisionFactsInTx(runId);
              db.prepare(
                `update workflow_instances
                 set status = ?,
                     pause_reason = ?,
                     decision_version = decision_version + 1,
                     current_node_id = ?,
                     paused_at = coalesce(paused_at, ?),
                     updated_at = ?
                 where id = ? and status not in ('cancelled', 'passed', 'failed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
              ).run(derived.status, derived.pauseReason ?? 'awaiting_external', derived.focusNodeId ?? node.id, pausedAt, pausedAt, runId);
              // R14-03: Establish freeze cycle + durable outbox for `node_exec` siblings during `awaiting_external`
              // (with `excludeHandoffClaims: true` so the `handoff_claim` job remains claimable!).
              extOfferFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
                runId,
                `awaiting_external_${reqIdInTx}`,
                pausedAt,
              );
              return true;
            },
          });
        } catch (hoErr) {
          if (hoErr instanceof Error && hoErr.message.startsWith('HANDOFF_COMMIT_ABORTED')) {
            let earlyOutcome: 'paused' | 'failed' | 'budget_exceeded' | 'cancelled' = 'cancelled';
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                earlyOutcome = settleOwnedNodeOnEarlyExitInTx({ ts: nowIso() });
              });
              tx.immediate();
            });
            return earlyOutcome;
          }
          throw hoErr;
        }
        if (extOfferFreezeInfo !== null) {
          const efi = extOfferFreezeInfo as { freezeEpoch: number; outboxDedupKey: string };
          await deliverLockedFreezeForRun(runId, efi.freezeEpoch, {
            outboxDedupKey: efi.outboxDedupKey,
          });
        }

        // Never log plaintext handoffToken in audit_events!
        await recordAudit(runId, 'workbench.handoff.offered', {
          nodeId: node.id,
          attemptId,
          requestId: offer.task.requestId,
          targetAgent: offer.task.targetAgent,
          requiredCapabilities: offer.task.requiredCapabilities,
          routeReason: route.reason,
          inputDigest: offer.task.inputDigest,
          sourceCommit: effectiveSourceCommit,
          expiresAt: offer.task.expiresAt,
        });
        await emitEvent(sessionId, 'handoff/offered', {
          runId,
          nodeId: node.id,
          requestId: offer.task.requestId,
          targetAgent: offer.task.targetAgent,
          requiredCapabilities: offer.task.requiredCapabilities,
        });
        return 'paused';
      }

      // MF-8: Freeze Project Memory injection BEFORE persisting attempt evidence so recorded prompt,
      // initial execution, resume fallback, and provider failover ALL use the exact same frozen prompt!
      const memoryRes = buildProjectMemoryContextBlock(db, {
        query: `${node.role} ${node.name ?? ''} ${node.prompt ?? ''}`,
        maxEntries: 6,
        maxBytes: 3200,
      });
      const frozenMemoryBlock = memoryRes.text;
      const frozenMemorySha256 = frozenMemoryBlock
        ? createHash('sha256').update(frozenMemoryBlock, 'utf8').digest('hex')
        : null;
      const effectiveFrozenPrompt = frozenMemoryBlock
        ? `${prompt}\n\n---\n\n${frozenMemoryBlock}`
        : prompt;

      // Persist redacted prompt & context manifest outside outputDir (preserves Codex 4-segment invariant!)
      const attemptArtifacts = persistAttemptArtifacts({
        runId,
        attemptId,
        prompt: effectiveFrozenPrompt,
        contextManifest: {
          runId,
          nodeId: node.id,
          roleId: node.role,
          attemptGeneration: attemptGen,
          driver,
          model,
          effort,
          workspace: node.workspace,
          sourceCommit: effectiveSourceCommit,
          session: pkg.session,
          projectMemoryIds: memoryRes.entryIds,
          projectMemorySha256: frozenMemorySha256,
          documentRefs: pkg.documents.map((d) => ({
            id: d.id,
            docKey: d.docKey,
            version: d.version,
            delivery: d.delivery,
            pinned: d.pinned,
            filePath: d.filePath,
            sha256: d.sha256,
          })),
          generalEntryIds: pkg.generalEntries.map((e) => e.id),
          mountedArchiveIds: pkg.mountedArchives.map((a) => a.id),
        },
      });

      // R7-05 / R20-05: Atomically verify unified pre-invocation gate (local ownership, `running` Run with
      // zero pause/approval/external/serial-promotion/checkpoint/question/budget/quarantine blockers) BEFORE
      // inserting the first execution_attempts row!
      let firstAttemptInserted = false;
      let firstAttemptRejectOutcome: 'paused' | 'failed' | 'budget_exceeded' | 'cancelled' = 'paused';
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const checkTs = nowIso();
          const gateFirst = evaluatePreInvocationGateInTx();
          if (!gateFirst.allowed) {
            firstAttemptRejectOutcome = settleOwnedNodeOnEarlyExitInTx({
              ts: checkTs,
              openQuestionActive: gateFirst.openQuestionActive,
            });
            return;
          }
          db.prepare(
            `insert into execution_attempts (
               id, run_id, node_id, kind, role_id, attempt_generation, status,
               driver, model, effort, prompt_path, prompt_sha256,
               context_manifest_path, context_manifest_sha256, source_commit, started_at
             ) values (?, ?, ?, 'node', ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            attemptId,
            runId,
            node.id,
            node.role,
            attemptGen,
            driver,
            model,
            effort,
            attemptArtifacts.promptPath,
            attemptArtifacts.promptSha256,
            attemptArtifacts.contextManifestPath,
            attemptArtifacts.contextManifestSha256,
            effectiveSourceCommit,
            startedAt,
          );
          firstAttemptInserted = true;
          safetyAttemptIdToClose = attemptId;
        });
        tx.immediate();
      });
      if (!firstAttemptInserted) {
        return firstAttemptRejectOutcome;
      }

      await recordAudit(runId, 'workbench.node.started', {
        nodeId: node.id,
        role: node.role,
        attemptId,
        attemptGeneration: attemptGen,
        driver,
        model,
        effort,
        workspace: node.workspace,
        sourceCommit: effectiveSourceCommit,
        promptSha256: attemptArtifacts.promptSha256,
        contextManifestSha256: attemptArtifacts.contextManifestSha256,
      });

      // Exact 4-segment `.tekon/runs/<runId>/<nodeId>` layout matching Codex adapter contract
      const outputDir = resolveSafeTekonPath(
        repoPath,
        `.tekon/runs/${runId}/${node.id}`,
      );
      mkdirSync(outputDir, { recursive: true });
      if (attemptGen > 1) {
        // T15: Clear stale artifact-manifest.json, handoff.json, and doc files from prior attempt
        rmSync(join(outputDir, 'artifact-manifest.json'), { force: true });
        rmSync(join(outputDir, 'handoff.json'), { force: true });
        if (node.doc_key) {
          rmSync(join(outputDir, `${node.doc_key}.md`), { force: true });
        }
      }

      let lastProgressEmit = 0;
      const onOutputLine = (ev: OutputStreamLine) => {
        traceBuf.push(ev.line);
        if (traceBuf.length > 200) traceBuf.shift();
        const now = Date.now();
        if (now - lastProgressEmit >= 250) {
          lastProgressEmit = now;
          void emitEvent(sessionId, 'node/progress', {
            runId,
            nodeId: node.id,
            line: ev.line,
            count: traceBuf.length,
          });
        }
      };

      const { adapter } = resolver.resolve(driver);
      let realLease: WorktreeLease | null = null;
      let readOnlySnapshot: { worktreePath: string; release: () => Promise<void> } | null = null;
      let activeAttemptId = attemptId;
      let failedAfterProviderExec = false;
      const failNode = async (errMsg: string, durMs: number, diagnosticCode?: string) => {
        failedAfterProviderExec = true;
        const finished = nowIso();
        const authoritativeDiag =
          diagnosticCode ?? classifyLocalFailureDiagnosticCode({ errorText: errMsg });
        let ownedNodeOnFail = false;
        let wfFailedOnFail = false;
        let failPauseFreezeInfo: { freezeEpoch: number; outboxDedupKey: string; reblockAtIso: string } | null = null;
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            // R4-05 / R5-06: Never mutate nodes if Run is cancelled/passed/budget_exceeded!
            // If Run is already `failed` (e.g. parallel sibling A failed first while B still holds exact ownership),
            // allow B to mark itself failed and release its own local ownership WITHOUT re-failing workflow_instances!
            const wfLiveFail = db
              .prepare('select status, pause_reason from workflow_instances where id = ?')
              .get(runId) as { status: string; pause_reason: string | null } | undefined;
            const runAllowsNodeFail =
              Boolean(wfLiveFail) &&
              wfLiveFail!.status !== 'cancelled' &&
              wfLiveFail!.status !== 'passed' &&
              wfLiveFail!.pause_reason !== 'budget_exceeded';
            if (runAllowsNodeFail) {
              const nodeUpd = db
                .prepare(
                  `update nodes
                   set status = 'failed',
                       active_owner_kind = null,
                       active_owner_id = null,
                       last_diagnostic_code = ?,
                       last_diagnostic_source = 'local_provider',
                       duration_ms = ?,
                       updated_at = ?
                   where id = ? and attempt_generation = ?
                     and active_owner_kind = 'local_engine' and active_owner_id = ?`,
                )
                .run(authoritativeDiag, durMs, finished, node.id, attemptGen, attemptId);
              ownedNodeOnFail = nodeUpd.changes === 1;
            }
            db.prepare(
              `update role_runs set status = 'failed', completed_at = ? where id = ? and status = 'running'`,
            ).run(finished, roleRunId);
            db.prepare(
              `update execution_attempts
               set status = 'failed', diagnostic_code = ?, duration_ms = ?, error_message = ?, completed_at = ?
               where id = ? and status = 'running'`,
            ).run(authoritativeDiag, durMs, errMsg, finished, activeAttemptId);
            if (ownedNodeOnFail) {
              // R17-03 / R18-04: Preserve any already-pending human decision gate (e.g. sibling `confirm_checkpoint`)
              // from `deriveRunDecisionFactsInTx` WITH proper `decision_version` increment & freeze outbox if Run
              // was still `running`, while still transitioning Run to `failed` immediately when no human gate is
              // pending (so running parallel siblings abort failover instead of entering fallback_choice)!
              const derivedAfterFail = deriveRunDecisionFactsInTx(runId);
              if (derivedAfterFail.status === 'paused') {
                if (wfLiveFail?.status === 'running') {
                  const wfPauseRes = db
                    .prepare(
                      `update workflow_instances
                       set status = 'paused',
                           pause_reason = ?,
                           decision_version = decision_version + 1,
                           current_node_id = coalesce(?, current_node_id),
                           paused_at = coalesce(paused_at, ?),
                           updated_at = ?
                       where id = ? and status = 'running' and coalesce(pause_reason, '') != 'budget_exceeded'`,
                    )
                    .run(
                      derivedAfterFail.pauseReason,
                      derivedAfterFail.focusNodeId,
                      finished,
                      finished,
                      runId,
                    );
                  if (wfPauseRes.changes === 1) {
                    failPauseFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
                      runId,
                      `fail_preserve_gate_${node.id}`,
                      finished,
                    );
                  }
                }
              } else {
                const wfFailRes = db
                  .prepare(
                    `update workflow_instances
                     set status = 'failed',
                         pause_reason = null,
                         updated_at = ?
                     where id = ? and status not in ('cancelled', 'passed', 'failed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
                  )
                  .run(finished, runId);
                if (wfFailRes.changes === 1) {
                  wfFailedOnFail = true;
                  closeOpenQuestionsInTx(runId, finished);
                }
              }
            }
          });
          tx.immediate();
        });
        if (failPauseFreezeInfo !== null) {
          const fpfi = failPauseFreezeInfo as { freezeEpoch: number; outboxDedupKey: string; reblockAtIso: string };
          await deliverLockedFreezeForRun(runId, fpfi.freezeEpoch, {
            outboxDedupKey: fpfi.outboxDedupKey,
            reblockAtIso: fpfi.reblockAtIso,
          });
        }
        if (ownedNodeOnFail) {
          liveNodeErrors.set(`${runId}:${node.id}`, errMsg);
        }
        await recordAudit(runId, 'workbench.node.failed', {
          nodeId: node.id,
          attemptId: activeAttemptId,
          diagnosticCode: authoritativeDiag,
          durationMs: durMs,
          error: errMsg,
          ownedNode: ownedNodeOnFail,
        });
        if (ownedNodeOnFail) {
          await emitEvent(sessionId, 'node/status', {
            runId,
            nodeId: node.id,
            status: 'failed',
            error: errMsg,
          });
        }
        if (wfFailedOnFail) {
          // R3-04: Emit explicit terminal workflow/status event on node failure ONLY when this attempt actually transitioned Run!
          await emitEvent(sessionId, 'workflow/status', {
            runId,
            status: 'failed',
          });
        }
      };

      let effectiveLease: WorktreeLease;
      let prepAbortedBeforeExec = false;
      const canCreateGitWorkspaceInLock = (): 'ok' | 'paused' | 'cancelled' => {
        if (signal.aborted) {
          return signal.reason === JOB_ABORT_REASON_PAUSE || activeRuns.get(runId)?.reason === 'pause'
            ? 'paused'
            : 'cancelled';
        }
        const liveWfWs = db
          .prepare(
            `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason
             from workflow_instances where id = ?`,
          )
          .get(runId) as
          | {
              status: string;
              pause_reason: string | null;
              user_pause_active: number | null;
              budget_stop_active: number | null;
              quarantine_reason: string | null;
            }
          | undefined;
        if (
          !liveWfWs ||
          liveWfWs.status === 'cancelled' ||
          liveWfWs.status === 'passed' ||
          liveWfWs.status === 'failed'
        ) {
          return 'cancelled';
        }
        if (
          liveWfWs.status !== 'running' ||
          Number(liveWfWs.user_pause_active ?? 0) === 1 ||
          Number(liveWfWs.budget_stop_active ?? 0) === 1 ||
          liveWfWs.quarantine_reason !== null ||
          liveWfWs.pause_reason !== null
        ) {
          return 'paused';
        }
        const liveNodeWs = db
          .prepare('select attempt_generation, active_owner_kind, active_owner_id from nodes where id = ?')
          .get(node.id) as
          | { attempt_generation: number; active_owner_kind: string | null; active_owner_id: string | null }
          | undefined;
        if (
          !liveNodeWs ||
          liveNodeWs.attempt_generation !== attemptGen ||
          liveNodeWs.active_owner_kind !== 'local_engine' ||
          liveNodeWs.active_owner_id !== attemptId
        ) {
          return 'cancelled';
        }
        return 'ok';
      };

      let result!: AgentRunResult;
      let nodeCompletedNormally = false;
      let activeDriver = driver;
      let activeModel = model;
      let activeEffort = effort;
      let activeAdapter = adapter;
      // R20-S1: Open resource-cleanup `try/finally` BEFORE acquiring `realLease` or `readOnlySnapshot`
      // so ANY exception during pre-exec prep (including `resolveActiveMcps` trust/fingerprint errors!)
      // releases acquired leases/snapshots cleanly while still preserving dirty worktrees after real Provider failures.
      try {
      if (node.workspace === 'worktree') {
        const wtGitState = await probeGitRepositoryState(commandGateway, repoPath);
        if (wtGitState !== 'git') {
          await failNode(
            wtGitState === 'error'
              ? 'GIT_PROBE_FAILED: 创建 worktree 前探测 Git 仓库状态失败，拒绝降级执行。'
              : "工作区隔离模式 'worktree' 需要 Git 仓库，当前目录不是有效的 Git 仓库。",
            Date.now() - startMs,
          );
          return 'failed';
        }
        // R18-07: Serialize `ensureRunBranch` + `createLease` inside Layer 1 project lifecycle lock and re-verify
        // cancel/pause/node-ownership so concurrent cancellation can NEVER create a delivery branch or worktree!
        let wsPrepAbort: 'paused' | 'cancelled' | null = null;
        try {
          realLease = await withProjectLifecycleLock(repoPath, async (): Promise<WorktreeLease | null> => {
            const admit = canCreateGitWorkspaceInLock();
            if (admit !== 'ok') {
              wsPrepAbort = admit;
              return null;
            }
            const runBranch = await worktreeManager.ensureRunBranch({
              repoPath,
              runId,
              baseRef: 'HEAD',
            });
            // MF-15: Base writable worktree on direct upstream commit_sha when present (multi-layer DAG fidelity)!
            return worktreeManager.createLease({
              repoPath,
              runId,
              nodeId: node.id,
              role: node.role,
              baseRef: effectiveSourceCommit ?? runBranch,
              allowDirtyBase: true,
            });
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await failNode(
            `创建隔离 worktree 失败：${msg}`,
            Date.now() - startMs,
          );
          return 'failed';
        }
        if (wsPrepAbort !== null || !realLease) {
          prepAbortedBeforeExec = true;
          let prepOutcome: 'paused' | 'failed' | 'budget_exceeded' | 'cancelled' = wsPrepAbort ?? 'cancelled';
          await writeQueue.enqueue(() => {
            const tx = db.transaction(() => {
              prepOutcome = settleOwnedNodeOnEarlyExitInTx({
                ts: nowIso(),
                attemptIdToClose: activeAttemptId,
              });
            });
            tx.immediate();
          });
          return prepOutcome;
        }
        effectiveLease = realLease;
      } else {
        // P0-B: When workspace='none' and upstream promoted a sourceCommit, mount a
        // detached read-only worktree snapshot at sourceCommit so reviewer inspects
        // the committed delivery code instead of the user's dirty primary working tree!
        let snapshotPath = repoPath;
        if (
          isReadOnlyWorkspace &&
          effectiveSourceCommit &&
          worktreeManager.createReadOnlySnapshot
        ) {
          const frozenCommitSha = effectiveSourceCommit;
          // 3-state Git probe: NEVER silently fall back to dirty main working tree when effectiveSourceCommit is frozen! (B5-MF-06)
          const roGitState = await probeGitRepositoryState(commandGateway, repoPath);
          if (roGitState !== 'git') {
            await failNode(
              roGitState === 'error'
                ? `GIT_PROBE_FAILED: 无法探测 Git 仓库状态以挂载只读快照（${frozenCommitSha}），拒绝回退到主工作区。`
                : `GIT_REPO_MISSING: 已冻结交付提交（${frozenCommitSha}）但仓库已非有效 Git 仓库，拒绝回退到主工作区。`,
              Date.now() - startMs,
            );
            return 'failed';
          }
          // R18-07: Serialize `createReadOnlySnapshot` inside Layer 1 project lifecycle lock!
          let roPrepAbort: 'paused' | 'cancelled' | null = null;
          try {
            readOnlySnapshot = await withProjectLifecycleLock(
              repoPath,
              async (): Promise<{ worktreePath: string; release: () => Promise<void> } | null> => {
                const admit = canCreateGitWorkspaceInLock();
                if (admit !== 'ok') {
                  roPrepAbort = admit;
                  return null;
                }
                return worktreeManager.createReadOnlySnapshot!({
                  repoPath,
                  runId,
                  nodeId: node.id,
                  commitSha: frozenCommitSha,
                });
              },
            );
            if (readOnlySnapshot) {
              snapshotPath = readOnlySnapshot.worktreePath;
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            await failNode(
              `创建只读代码快照（${frozenCommitSha}）失败：${msg}`,
              Date.now() - startMs,
            );
            return 'failed';
          }
          if (roPrepAbort !== null) {
            prepAbortedBeforeExec = true;
            let roOutcome: 'paused' | 'failed' | 'budget_exceeded' | 'cancelled' = roPrepAbort;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                roOutcome = settleOwnedNodeOnEarlyExitInTx({
                  ts: nowIso(),
                  attemptIdToClose: activeAttemptId,
                });
              });
              tx.immediate();
            });
            return roOutcome;
          }
        }
        effectiveLease = {
          id: `lease_${runId}_${node.id}`,
          runId,
          nodeId: node.id,
          role: node.role,
          repoPath,
          worktreePath: snapshotPath,
          branchName: isReadOnlyWorkspace ? 'read-only' : 'in-place',
          ...(effectiveSourceCommit ? { baseHead: effectiveSourceCommit } : {}),
          createdAt: startedAt,
        };
      }

      const normalizedOverrides = normalizeProviderOverrides(model, effort);
      const resumeThreadId =
        pkg.session.mode === 'reuse' && pkg.session.providerThreadId
          ? pkg.session.providerThreadId
          : undefined;
      // MF-1: When sending a delta prompt with resumeThreadId, also build the full stateless
      // prefix prompt as fallbackPrompt so session_not_found fallback replays full context!
      const fallbackBasePrompt = resumeThreadId
        ? renderNodeContextPrompt({
            pkg: {
              ...pkg,
              session: {
                ...pkg.session,
                mode: 'reset',
                providerThreadId: undefined,
              },
            },
            systemPrompt: frozenRole.systemPrompt,
            overridePrompt: node.prompt ?? undefined,
            docKey: node.doc_key ?? undefined,
            expectedDoc: node.expected_doc ?? undefined,
            readOnlyWorkspace: isReadOnlyWorkspace,
          })
        : undefined;
      const fallbackPrompt =
        fallbackBasePrompt !== undefined
          ? (() => {
              const withSnap =
                isReadOnlyWorkspace && effectiveSourceCommit
                  ? `${fallbackBasePrompt}\n\n---\n\n> 代码快照绑定：当前只读工作区已检出上游提交 \`${effectiveSourceCommit}\`，请基于该提交审查源码。`
                  : fallbackBasePrompt;
              return frozenMemoryBlock ? `${withSnap}\n\n---\n\n${frozenMemoryBlock}` : withSnap;
            })()
          : undefined;
      const resolveActiveMcps = (drv: string): TrustedMcpEntry[] | undefined => {
        if (!frozenRole.mcps?.length) return undefined;
        // MF-07: Restrict failover mounting strictly to admission-frozen MCP IDs!
        const allowedIds = frozenRole.frozenMcpFingerprints
          ? Object.keys(frozenRole.frozenMcpFingerprints)
          : undefined;
        const plan = resolveRoleMcpPlan({
          refs: frozenRole.mcps,
          readOnlyWorkspace: isReadOnlyWorkspace,
          driverSupportsDynamicMcp: supportsDynamicMcp(drv),
          driverName: drv,
          frozenFingerprints: frozenRole.frozenMcpFingerprints,
          allowedIds,
          userHome,
        });
        return plan.mounted.length > 0 ? plan.mounted : undefined;
      };

      let activeMountedMcps = resolveActiveMcps(activeDriver);

      let runInput: AgentRunInput = {
        roleConfig: { role: node.role, name: frozenRole.name },
        prompt: effectiveFrozenPrompt,
        worktreeLease: effectiveLease,
        outputDir,
        commandPolicy: defaultCommandPolicy(effectiveLease.worktreePath),
        runContext: {
          runId,
          nodeId: node.id,
          projectId: basename(repoPath) || 'default',
          repoPath,
          dataDir: join(repoPath, '.tekon'),
        },
        artifactStore,
        requiredArtifactTypes: node.doc_key ? [node.doc_key] : [],
        signal,
        ...(normalizedOverrides ? { providerOverrides: normalizedOverrides } : {}),
        ...(resumeThreadId ? { resumeThreadId } : {}),
        ...(fallbackPrompt ? { fallbackPrompt } : {}),
        ...(activeMountedMcps ? { mountedMcps: activeMountedMcps } : {}),
        onOutputLine,
        onRegisterLiveSteer: (deliver) =>
          liveSteerHub.register({
            runId,
            nodeId: node.id,
            driver: activeDriver,
            deliver,
          }),
        allowGeneralFallback: true,
        readOnlyWorkspace: isReadOnlyWorkspace,
      };

      const triedKeys = new Set<string>([`${activeDriver}::${activeModel}`]);
      const failoverHistory: Array<Record<string, unknown>> = [];

      // R20-06: Serialize destructive `git reset --hard` + `git clean -fd` inside Layer 1 project lifecycle lock
      // and re-verify live Run admission + node ownership BEFORE touching the worktree! If the Run was cancelled,
      // paused, or ownership was revoked while Provider ran, abort replay cleanly and preserve the dirty worktree!
      const safeResetDirtyBeforeReplay = async (
        failedAttId: string,
      ): Promise<{ allowed: boolean; openQuestionActive: boolean; reason: string | null }> => {
        const activeLease = realLease;
        const activeBaseHead = activeLease?.baseHead;
        if (!activeLease || node.workspace !== 'worktree' || !activeBaseHead) {
          return { allowed: true, openQuestionActive: false, reason: null };
        }
        return withProjectLifecycleLock(repoPath, async () => {
          if (signal.aborted) {
            return { allowed: false, openQuestionActive: false, reason: 'signal_aborted' };
          }
          const gate = checkPreInvocationGateSnapshot();
          if (!gate.allowed) {
            return gate;
          }
          const leaseMeta = db
            .prepare(
              `select opened_tree_digest, human_touched from worktree_leases where id = ?`,
            )
            .get(activeLease.id) as
            | { opened_tree_digest: string | null; human_touched: number | null }
            | undefined;
          const archivePath = resolveSafeTekonPath(
            repoPath,
            `.tekon/runs/${runId}/attempts/${failedAttId}/failure-diff.redacted.patch`,
          );
          const resetRes = archiveAndResetDirtyWorktree({
            repoPath,
            worktreePath: activeLease.worktreePath,
            baseHead: activeBaseHead,
            archiveOutputPath: archivePath,
            openedTreeDigest: leaseMeta?.opened_tree_digest,
            humanTouched: Boolean(leaseMeta?.human_touched),
            computeDigest: computeWorktreeContentDigest,
            redact: (t) => redactSecrets(t).content,
            writeAtomic: writeFileAtomically,
            sha256: (t) => createHash('sha256').update(t, 'utf8').digest('hex'),
            execGit: (cwd, args) =>
              execFileSync('git', args, {
                cwd,
                encoding: 'utf8',
                maxBuffer: 32 * 1024 * 1024,
                stdio: ['ignore', 'pipe', 'pipe'],
              }),
            readFileBuf: (absPath) => readFileSync(absPath),
          });
          if (resetRes.wasDirty && resetRes.archivedDiffPath) {
            await writeQueue.enqueue(() => {
              db.prepare(
                `update execution_attempts
                 set failure_diff_path = ?, failure_diff_sha256 = ?
                 where id = ?`,
              ).run(
                resetRes.archivedDiffPath,
                resetRes.archivedDiffSha256 ?? null,
                failedAttId,
              );
            });
          }
          return { allowed: true, openQuestionActive: false, reason: null };
        });
      };

        let backoffAttempts = 0;
        const maxBackoffAttempts = 2;
        let lastAuthoritativeFailureDiag: string | null = null;
        let lastFailureErrorMsg: string | null = null;
        // R3-05 / R4-04: Restore persisted pendingFailoverReassign ONLY when attemptGeneration,
        // targetDriver, AND targetModel all match AND the bound settlementKey was NOT already settled!
        let isFailoverNextCall = false;
        let restoredFailoverSettlementKey: string | null = null;
        try {
          const prevFbRow = db
            .prepare('select fallback_state_json from nodes where id = ?')
            .get(node.id) as { fallback_state_json: string | null } | undefined;
          if (prevFbRow?.fallback_state_json) {
            const parsedFb = JSON.parse(prevFbRow.fallback_state_json) as {
              pendingFailoverReassign?: {
                attemptGeneration?: number;
                targetDriver?: string;
                targetModel?: string;
                settlementKey?: string;
              } | boolean;
              history?: Array<Record<string, unknown>>;
            };
            const pfr = parsedFb?.pendingFailoverReassign;
            if (
              pfr &&
              typeof pfr === 'object' &&
              pfr.attemptGeneration === attemptGen &&
              pfr.targetDriver === activeDriver &&
              pfr.targetModel === activeModel &&
              typeof pfr.settlementKey === 'string' &&
              pfr.settlementKey.length > 0
            ) {
              const alreadySettled = db
                .prepare(
                  'select 1 from run_budget_events where idempotency_key in (?, ?) limit 1',
                )
                .get(pfr.settlementKey, `${pfr.settlementKey}:resume_miss`);
              if (!alreadySettled) {
                isFailoverNextCall = true;
                restoredFailoverSettlementKey = pfr.settlementKey;
              }
            }
            if (Array.isArray(parsedFb?.history)) {
              failoverHistory.push(...parsedFb.history);
            }
          }
        } catch {
          // ignore malformed legacy json
        }
        let pendingFailoverCommit: {
          prevAttemptId: string;
          prevDriver: string;
          prevModel: string;
          nextAttemptId: string;
          availCode: string | null;
          authoritativeDiagCode: string;
          diagMsg: string;
          finishedAt: string;
          costRatio: number | null;
          evaluations: unknown;
        } | null = null;

        while (true) {
          // Uniform final read-only sandbox capability guard before ANY adapter invocation
          // (covers initial execution, manual retry, and automatic failover)!
          if (
            isReadOnlyWorkspace &&
            activeDriver !== 'mock' &&
            !supportsReadOnlySandbox(activeDriver)
          ) {
            await failNode(
              `READONLY_SANDBOX_UNSUPPORTED: 驱动 '${activeDriver}' 不支持只读沙箱隔离，已拒绝在只读节点执行。`,
              Date.now() - startMs,
            );
            return 'failed';
          }

          // Guard BEFORE EVERY provider invocation (initial, retry backoff, and failover):
          // if an open unexpired human question arrived, atomically release ownership & pause without invoking Provider!
          const openQBeforeCall = db
            .prepare(
              `select id from run_questions
               where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
               limit 1`,
            )
            .get(runId, nowIso());
          if (openQBeforeCall) {
            const pausedAt = nowIso();
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                db.prepare(
                  `update nodes
                   set status = ?, active_owner_kind = null, active_owner_id = null, updated_at = ?
                   where id = ? and status = 'running' and active_owner_id = ?`,
                ).run(preClaimNodeStatus, pausedAt, node.id, attemptId);
                db.prepare(
                  `update role_runs set status = 'paused', interrupted_at = ?
                   where id = ? and status = 'running'`,
                ).run(pausedAt, roleRunId);
                db.prepare(
                  `update execution_attempts set status = 'paused', completed_at = ?
                   where id = ? and status = 'running'`,
                ).run(pausedAt, activeAttemptId);
                const derivedQ = deriveRunDecisionFactsInTx(runId);
                db.prepare(
                  `update workflow_instances
                   set status = ?, pause_reason = ?, paused_at = coalesce(paused_at, ?), updated_at = ?
                   where id = ? and status not in ('cancelled', 'passed', 'failed')`,
                ).run(derivedQ.status, derivedQ.pauseReason, pausedAt, pausedAt, runId);
              });
              tx.immediate();
            });
            return 'paused';
          }

          // Atomic 5-dimension hard budget admission & reservation BEFORE EVERY invocation
          // and BEFORE persisting any failover attempt/resolved_driver mutation!
          const invocationAttemptId = pendingFailoverCommit?.nextAttemptId ?? activeAttemptId;
          const invocationBudgetKey =
            isFailoverNextCall && restoredFailoverSettlementKey
              ? restoredFailoverSettlementKey
              : `local_inv:${invocationAttemptId}:${backoffAttempts}:${triedKeys.size}:${randomUUID().slice(0, 8)}`;
          restoredFailoverSettlementKey = null;
          const adapterAny = activeAdapter as unknown as {
            maxCallTokens?: number;
            maxCallCostUsd?: number;
          };
          const budgetAdmission = reserveRunBudgetSlot(db, {
            runId,
            kind: isFailoverNextCall ? 'failover' : 'local_invocation',
            invocationId: invocationBudgetKey,
            attemptUnits: 1,
            reassignmentUnits: isFailoverNextCall ? 1 : 0,
            fanoutSlots: 1,
            maxCallTokens: typeof adapterAny.maxCallTokens === 'number' ? adapterAny.maxCallTokens : null,
            maxCallCostUsd: typeof adapterAny.maxCallCostUsd === 'number' ? adapterAny.maxCallCostUsd : null,
            driver: activeDriver,
            model: activeModel,
          });
          if (!budgetAdmission.allowed) {
            const trip = budgetAdmission.trip;
            const activeCtrl = activeRuns.get(runId);
            if (activeCtrl) {
              activeCtrl.reason = 'budget_exceeded';
              activeCtrl.controller.abort('budget_exceeded');
            }
            let budgetPausedOwnedNode = false;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                // R6-06: Allow sibling still holding exact ownership on a `failed` Run to release ownership on budget exit!
                const nUpd = db
                  .prepare(
                    `update nodes
                     set status = 'paused', pause_reason = 'budget_exceeded',
                         active_owner_kind = null, active_owner_id = null, updated_at = ?
                     where id = ? and attempt_generation = ?
                       and active_owner_kind = 'local_engine' and active_owner_id = ?
                       and exists (
                         select 1 from workflow_instances wi
                         where wi.id = nodes.run_id and wi.status not in ('cancelled', 'passed')
                       )`,
                  )
                  .run(trip.trippedAt, node.id, attemptGen, attemptId);
                budgetPausedOwnedNode = nUpd.changes === 1;
                db.prepare(
                  `update role_runs set status = 'paused', interrupted_at = ? where id = ? and status = 'running'`,
                ).run(trip.trippedAt, roleRunId);
                db.prepare(
                  `update execution_attempts set status = 'paused', completed_at = ? where id = ? and status = 'running'`,
                ).run(trip.trippedAt, activeAttemptId);
              });
              tx.immediate();
            });
            await recordAudit(runId, 'workbench.budget.tripped', {
              nodeId: node.id,
              attemptId: activeAttemptId,
              ownedNode: budgetPausedOwnedNode,
              ...trip,
            });
            if (budgetPausedOwnedNode) {
              await emitEvent(sessionId, 'node/status', {
                runId,
                nodeId: node.id,
                status: 'paused',
                pauseReason: 'budget_exceeded',
                trip,
              });
            }
            return 'budget_exceeded';
          }
          const activeBudgetReservationId = budgetAdmission.reservationId;
          safetyBudgetResId = activeBudgetReservationId;
          let settledReassignUnits = isFailoverNextCall ? 1 : 0;
          isFailoverNextCall = false;

          if (pendingFailoverCommit) {
            const pf = pendingFailoverCommit;
            pendingFailoverCommit = null;
            // R6-04: Atomic fenced failover commit verifying exact local ownership & non-terminal Run!
            let failoverCommitted = false;
            try {
              await writeQueue.enqueue(() => {
                const tx = db.transaction(() => {
                  const switchAt = nowIso();
                  const nFailoverUpd = db
                    .prepare(
                      `update nodes
                       set resolved_driver = ?, resolved_model = ?, resolved_effort = ?,
                           fallback_state_json = ?, updated_at = ?
                       where id = ? and run_id = ? and attempt_generation = ?
                         and active_owner_kind = 'local_engine' and active_owner_id = ?
                         and exists (
                           select 1 from workflow_instances wi
                           where wi.id = nodes.run_id
                             and wi.status not in ('cancelled', 'passed', 'failed')
                             and coalesce(wi.pause_reason, '') != 'budget_exceeded'
                             and coalesce(wi.user_pause_active, 0) = 0
                             and coalesce(wi.budget_stop_active, 0) = 0
                             and wi.quarantine_reason is null
                         )`,
                    )
                    .run(
                      activeDriver,
                      activeModel,
                      activeEffort,
                      JSON.stringify({
                        history: failoverHistory,
                        evaluations: pf.evaluations,
                        pendingFailoverReassign: {
                          attemptGeneration: attemptGen,
                          targetDriver: activeDriver,
                          targetModel: activeModel,
                          settlementKey: invocationBudgetKey,
                        },
                      }),
                      switchAt,
                      node.id,
                      runId,
                      attemptGen,
                      attemptId,
                    );
                  if (nFailoverUpd.changes !== 1) return;
                  db.prepare(
                    `update execution_attempts
                     set status = 'failed', diagnostic_code = ?, error_message = ?, completed_at = ?
                     where id = ?`,
                  ).run(pf.availCode, pf.diagMsg || 'provider unavailable', pf.finishedAt, pf.prevAttemptId);
                  db.prepare(
                    `insert into execution_attempts (
                       id, run_id, node_id, kind, role_id, attempt_generation, status,
                       driver, model, effort, prompt_path, prompt_sha256,
                       context_manifest_path, context_manifest_sha256,
                       source_commit, fallback_of_attempt_id, fallback_reason, started_at
                     ) values (?, ?, ?, 'node', ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                  ).run(
                    pf.nextAttemptId,
                    runId,
                    node.id,
                    node.role,
                    attemptGen,
                    activeDriver,
                    activeModel,
                    activeEffort,
                    attemptArtifacts.promptPath,
                    attemptArtifacts.promptSha256,
                    attemptArtifacts.contextManifestPath,
                    attemptArtifacts.contextManifestSha256,
                    effectiveSourceCommit,
                    pf.prevAttemptId,
                    pf.availCode,
                    switchAt,
                  );
                  failoverCommitted = true;
                });
                tx.immediate();
              });
            } catch (persistErr) {
              releaseRunBudgetReservation(db, activeBudgetReservationId);
              throw persistErr;
            }
            if (!failoverCommitted) {
              releaseRunBudgetReservation(db, activeBudgetReservationId);
              safetyBudgetResId = null;
              // R7-03 / R7-06: Uniform ownership release for pause/budget/failed/cancelled using authoritative deterministic-first diagnostic!
              let foAbortOutcome: 'paused' | 'failed' | 'budget_exceeded' | 'cancelled' = 'cancelled';
              await writeQueue.enqueue(() => {
                const tx = db.transaction(() => {
                  foAbortOutcome = settleOwnedNodeOnEarlyExitInTx({
                    ts: nowIso(),
                    attemptIdToClose: pf.prevAttemptId,
                    diagCode: pf.authoritativeDiagCode,
                    errorMsg: pf.diagMsg || 'failover aborted after state transition',
                  });
                });
                tx.immediate();
              });
              return foAbortOutcome;
            }
            activeAttemptId = pf.nextAttemptId;
            safetyAttemptIdToClose = activeAttemptId;
            await recordAudit(runId, 'workbench.failover.switched', {
              nodeId: node.id,
              fromAttemptId: pf.prevAttemptId,
              toAttemptId: activeAttemptId,
              from: `${pf.prevDriver}/${pf.prevModel}`,
              to: `${activeDriver}/${activeModel}`,
              reason: pf.availCode,
              costRatio: pf.costRatio,
            });
            await emitEvent(sessionId, 'node/status', {
              runId,
              nodeId: node.id,
              status: 'running',
              driver: activeDriver,
              model: activeModel,
              effort: activeEffort,
            });
          }

          // R7-05 / R8-05: Uniform single-snapshot final pre-invocation gate RIGHT BEFORE EVERY activeAdapter.runAgent()
          // Checks generation, local ownership, Run status (cancel/pass/fail), user_pause, budget_stop,
          // quarantine AND open unexpired human questions in ONE consistent SQLite snapshot!
          const preCallGate = checkPreInvocationGateSnapshot();
          if (!preCallGate.allowed) {
            releaseRunBudgetReservation(db, activeBudgetReservationId);
            safetyBudgetResId = null;
            let preCallOutcome: 'paused' | 'failed' | 'budget_exceeded' | 'cancelled' = 'paused';
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                preCallOutcome = settleOwnedNodeOnEarlyExitInTx({
                  ts: nowIso(),
                  attemptIdToClose: activeAttemptId,
                  openQuestionActive: preCallGate.openQuestionActive,
                  diagCode: lastAuthoritativeFailureDiag ?? undefined,
                  errorMsg: lastFailureErrorMsg ?? undefined,
                });
              });
              tx.immediate();
            });
            return preCallOutcome;
          }

          let activeResIdForCall: string | null = activeBudgetReservationId;
          let fallbackReservationId: string | null = null;
          let budgetTrippedOnResumeFallback = false;
          // R19-05: Wire Layer 1 launch barrier into EVERY ordinary local node invocation (1st call,
          // backoff retry, failover, AND session-resume fallback) so adapters with async preflight
          // (e.g. `dsh-headless-adapter` capability probe) re-acquire Layer 1 lifecycle lock and re-verify
          // pause/cancel/question/checkpoint gates right at the irrevocable `gateway.run(...)` boundary!
          let nodeLaunchBarrierDenied = false;
          let nodeLaunchBarrierQuestionActive = false;
          const runOutsideNodeLaunchLock = AsyncLocalStorage.snapshot();
          try {
            result = await activeAdapter.runAgent({
              ...runInput,
              runWithLaunchBarrier: async (launch) => {
                return runOutsideNodeLaunchLock(() =>
                  withProjectLifecycleLock(repoPath, async () => {
                    // R21-07: Check local abort signal & runtime shutdown INSIDE the launch barrier
                    // so shutdown/cancel arriving while waiting on Layer 1 lock NEVER launches a provider!
                    if (signal.aborted || shuttingDown) {
                      nodeLaunchBarrierDenied = true;
                      return { admitted: false as const };
                    }
                    const barrierGate = checkPreInvocationGateSnapshot();
                    if (!barrierGate.allowed) {
                      nodeLaunchBarrierDenied = true;
                      nodeLaunchBarrierQuestionActive = barrierGate.openQuestionActive;
                      return { admitted: false as const };
                    }
                    return { admitted: true as const, result: launch() };
                  }),
                );
              },
              onBeforeFallbackInvocation: async (firstAttempt) => {
                if (activeResIdForCall) {
                  const ft = firstAttempt?.tokenUsage;
                  const hasFirstUsage =
                    ft != null &&
                    typeof ft.inputTokens === 'number' &&
                    Number.isInteger(ft.inputTokens) &&
                    typeof ft.outputTokens === 'number' &&
                    Number.isInteger(ft.outputTokens);
                  const settleMissAt = nowIso();
                  if (settledReassignUnits > 0) {
                    // R5-04: Atomically settle failover reassignment unit AND consume pendingFailoverReassign!
                    const txMiss = db.transaction(() => {
                      settleRunBudgetEvent(db, {
                        runId,
                        idempotencyKey: `${invocationBudgetKey}:resume_miss`,
                        source: 'failover',
                        reservationId: activeResIdForCall!,
                        invocationId: invocationBudgetKey,
                        attemptUnits: 1,
                        reassignmentUnits: settledReassignUnits,
                        usage: hasFirstUsage
                          ? {
                              inputTokens: ft.inputTokens!,
                              outputTokens: ft.outputTokens!,
                              costUsd: ft.costUsd ?? null,
                              driver: activeDriver,
                              model: activeModel,
                            }
                          : null,
                        nowIso: settleMissAt,
                      });
                      const fbRowMiss = db
                        .prepare('select fallback_state_json from nodes where id = ? and attempt_generation = ?')
                        .get(node.id, attemptGen) as { fallback_state_json: string | null } | undefined;
                      if (fbRowMiss?.fallback_state_json) {
                        try {
                          const parsed = JSON.parse(fbRowMiss.fallback_state_json) as Record<string, unknown>;
                          if (parsed.pendingFailoverReassign) {
                            delete parsed.pendingFailoverReassign;
                            db.prepare(
                              'update nodes set fallback_state_json = ?, updated_at = ? where id = ? and attempt_generation = ?',
                            ).run(JSON.stringify(parsed), settleMissAt, node.id, attemptGen);
                          }
                        } catch {
                          // ignore
                        }
                      }
                    });
                    txMiss.immediate();
                    settledReassignUnits = 0;
                  } else {
                    settleRunBudgetEvent(db, {
                      runId,
                      idempotencyKey: `${invocationBudgetKey}:resume_miss`,
                      source: 'local_invocation',
                      reservationId: activeResIdForCall,
                      invocationId: invocationBudgetKey,
                      attemptUnits: 1,
                      reassignmentUnits: 0,
                      usage: hasFirstUsage
                        ? {
                            inputTokens: ft.inputTokens!,
                            outputTokens: ft.outputTokens!,
                            costUsd: ft.costUsd ?? null,
                            driver: activeDriver,
                            model: activeModel,
                          }
                        : null,
                      nowIso: settleMissAt,
                    });
                  }
                  activeResIdForCall = null;
                  safetyBudgetResId = null;
                }
                // R8-05 / R9-03: Execute the FULL pre-invocation gate AND fallback budget reservation inside
                // ONE SINGLE SQLite IMMEDIATE write transaction (`preAdmitCheck`) AFTER settling `:resume_miss`!
                // Eliminates any cross-process cancel/pause/ownership TOCTOU window before the second Provider call!
                const fbAdmission = reserveRunBudgetSlot(db, {
                  runId,
                  kind: 'local_invocation',
                  invocationId: `${invocationBudgetKey}:fallback`,
                  attemptUnits: 1,
                  fanoutSlots: 1,
                  maxCallTokens: typeof adapterAny.maxCallTokens === 'number' ? adapterAny.maxCallTokens : null,
                  maxCallCostUsd: typeof adapterAny.maxCallCostUsd === 'number' ? adapterAny.maxCallCostUsd : null,
                  driver: activeDriver,
                  model: activeModel,
                  preAdmitCheck: () => {
                    const preFallbackGate = evaluatePreInvocationGateInTx();
                    if (!preFallbackGate.allowed) {
                      throw new Error(
                        `PRE_FALLBACK_GATE_BLOCKED:${preFallbackGate.openQuestionActive ? 'question' : (preFallbackGate.reason ?? 'blocked')}`,
                      );
                    }
                  },
                });
                if (!fbAdmission.allowed) {
                  budgetTrippedOnResumeFallback = true;
                  const activeCtrl = activeRuns.get(runId);
                  if (activeCtrl) {
                    activeCtrl.reason = 'budget_exceeded';
                    activeCtrl.controller.abort('budget_exceeded');
                  }
                  await recordAudit(runId, 'workbench.budget.tripped', {
                    nodeId: node.id,
                    attemptId: activeAttemptId,
                    ...fbAdmission.trip,
                  });
                  throw new Error(
                    `RUN_BUDGET_EXCEEDED: 会话回退重放触发预算熔断 (${fbAdmission.trip.dimension}: ${fbAdmission.trip.reason})。`,
                  );
                }
                fallbackReservationId = fbAdmission.reservationId;
                safetyBudgetResId = fallbackReservationId;
              },
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (message.startsWith('PRE_FALLBACK_GATE_BLOCKED:')) {
              const isQuestionBlock = message.endsWith(':question');
              let fbGateOutcome: 'paused' | 'failed' | 'budget_exceeded' | 'cancelled' = 'cancelled';
              await writeQueue.enqueue(() => {
                const tx = db.transaction(() => {
                  fbGateOutcome = settleOwnedNodeOnEarlyExitInTx({
                    ts: nowIso(),
                    attemptIdToClose: activeAttemptId,
                    openQuestionActive: isQuestionBlock,
                    diagCode: lastAuthoritativeFailureDiag ?? undefined,
                    errorMsg: lastFailureErrorMsg ?? undefined,
                  });
                });
                tx.immediate();
              });
              return fbGateOutcome;
            }
            const caughtTokenUsage = extractTokenUsageFromError(err);
            result = {
              provider: 'custom' as const,
              exitCode: 1,
              durationMs: Date.now() - startMs,
              outputFiles: [],
              ...(caughtTokenUsage ? { tokenUsage: caughtTokenUsage } : {}),
              diagnostic: { code: 'unclassified' as const, message },
            };
          }

          if (nodeLaunchBarrierDenied) {
            // R19-05: Blocked at post-preflight launch barrier before spawning command (0 provider calls):
            // release active budget reservation (0 settled attempts) and close attempt/ownership cleanly!
            const resToRelease = fallbackReservationId ?? activeResIdForCall;
            if (resToRelease) {
              releaseRunBudgetReservation(db, resToRelease);
            }
            safetyBudgetResId = null;
            let barrierOutcome: 'paused' | 'failed' | 'budget_exceeded' | 'cancelled' = 'paused';
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                barrierOutcome = settleOwnedNodeOnEarlyExitInTx({
                  ts: nowIso(),
                  attemptIdToClose: activeAttemptId,
                  openQuestionActive: nodeLaunchBarrierQuestionActive,
                  diagCode: lastAuthoritativeFailureDiag ?? undefined,
                  errorMsg: lastFailureErrorMsg ?? undefined,
                });
              });
              tx.immediate();
            });
            return barrierOutcome;
          }

          const durationMs = result.durationMs ?? Date.now() - startMs;
          const finishedAt = nowIso();
          const u = result.tokenUsage;
          const invInput = u?.inputTokens ?? null;
          const invCached = u?.cachedInputTokens ?? null;
          const invCacheWrite = u?.cacheWriteTokens ?? null;
          const invOutput = u?.outputTokens ?? null;

          let settledBudget: ReturnType<typeof settleRunBudgetEvent> | { recorded: boolean; tripped: boolean; trip: null; usage: ReturnType<typeof readRunBudgetUsage> };
          if (budgetTrippedOnResumeFallback) {
            settledBudget = { recorded: false, tripped: true, trip: null, usage: readRunBudgetUsage(db, runId) };
          } else if (settledReassignUnits > 0) {
            // R4-04: Atomically settle failover reassignment budget AND consume pendingFailoverReassign in ONE TX!
            let settledInTx!: ReturnType<typeof settleRunBudgetEvent>;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                settledInTx = settleRunBudgetEvent(db, {
                  runId,
                  idempotencyKey: invocationBudgetKey,
                  source: 'failover',
                  reservationId: fallbackReservationId ?? activeResIdForCall,
                  invocationId: fallbackReservationId
                    ? `${invocationBudgetKey}:fallback`
                    : invocationBudgetKey,
                  attemptUnits: 1,
                  reassignmentUnits: activeResIdForCall ? settledReassignUnits : 0,
                  usage: u
                    ? {
                        inputTokens: invInput,
                        outputTokens: invOutput,
                        cachedTokens: invCached,
                        cacheWriteTokens: invCacheWrite,
                        costUsd: u.costUsd ?? null,
                        driver: activeDriver,
                        model: activeModel,
                      }
                    : null,
                  nowIso: finishedAt,
                });
                const fbRow = db
                  .prepare('select fallback_state_json from nodes where id = ? and attempt_generation = ?')
                  .get(node.id, attemptGen) as { fallback_state_json: string | null } | undefined;
                if (fbRow?.fallback_state_json) {
                  try {
                    const parsed = JSON.parse(fbRow.fallback_state_json) as Record<string, unknown>;
                    if (parsed.pendingFailoverReassign) {
                      delete parsed.pendingFailoverReassign;
                      db.prepare(
                        'update nodes set fallback_state_json = ?, updated_at = ? where id = ? and attempt_generation = ?',
                      ).run(JSON.stringify(parsed), finishedAt, node.id, attemptGen);
                    }
                  } catch {
                    // ignore
                  }
                }
              });
              tx.immediate();
            });
            settledBudget = settledInTx;
          } else {
            settledBudget = settleRunBudgetEvent(db, {
              runId,
              idempotencyKey: invocationBudgetKey,
              source: 'local_invocation',
              reservationId: fallbackReservationId ?? activeResIdForCall,
              invocationId: fallbackReservationId
                ? `${invocationBudgetKey}:fallback`
                : invocationBudgetKey,
              attemptUnits: 1,
              reassignmentUnits: 0,
              usage: u
                ? {
                    inputTokens: invInput,
                    outputTokens: invOutput,
                    cachedTokens: invCached,
                    cacheWriteTokens: invCacheWrite,
                    costUsd: u.costUsd ?? null,
                    driver: activeDriver,
                    model: activeModel,
                  }
                : null,
              nowIso: finishedAt,
            });
          }
          safetyBudgetResId = null;
          if (settledBudget.tripped && settledBudget.trip) {
            const activeCtrl = activeRuns.get(runId);
            if (activeCtrl) {
              activeCtrl.reason = 'budget_exceeded';
              activeCtrl.controller.abort('budget_exceeded');
            }
            await recordAudit(runId, 'workbench.budget.tripped', {
              nodeId: node.id,
              attemptId: activeAttemptId,
              ...settledBudget.trip,
            });
          }

          const invTotalInput =
            u?.totalInputTokens ??
            (invCacheWrite != null
              ? (invInput ?? 0) + (invCached ?? 0) + invCacheWrite
              : invInput);
          const invCachePct =
            u?.cacheReusePercent ??
            (invTotalInput && invTotalInput > 0 && invCached != null
              ? Math.min(100, Math.round((invCached / invTotalInput) * 100))
              : null);
          const invCostUsd = u?.costUsd ?? null;

          // Record provider invocation ledger row (dual table for full retrospective)
          await writeQueue.enqueue(() => {
            db.prepare(
              `insert into provider_invocations (
                 id, attempt_id, run_id, node_id, driver, model, effort,
                 resume_thread_id, returned_thread_id, resume_fallback,
                 exit_code, timed_out, cancelled, stdout_path, stderr_path,
                 input_tokens, cached_input_tokens, cache_write_tokens, output_tokens,
                 total_input_tokens, cache_reuse_percent, cost_usd, duration_ms, created_at
               ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              `inv_${randomUUID()}`,
              activeAttemptId,
              runId,
              node.id,
              activeDriver,
              activeModel,
              activeEffort,
              runInput.resumeThreadId ?? null,
              result.providerThreadId ?? null,
              result.sessionResumeFallback ? 1 : 0,
              result.exitCode ?? null,
              result.timedOut ? 1 : 0,
              result.cancelled || signal.aborted ? 1 : 0,
              result.outputFiles?.[0] ?? null,
              result.outputFiles?.[1] ?? null,
              invInput,
              invCached,
              invCacheWrite,
              invOutput,
              invTotalInput,
              invCachePct,
              invCostUsd,
              durationMs,
              finishedAt,
            );
          });

          // Distinguish Budget-Trip abort vs Pause abort vs Cancel abort!
          const budgetRowAfter = db
            .prepare('select pause_reason from workflow_instances where id = ?')
            .get(runId) as { pause_reason: string | null } | undefined;
          const isBudgetTripped =
            signal.reason === 'budget_exceeded' ||
            activeRuns.get(runId)?.reason === 'budget_exceeded' ||
            budgetRowAfter?.pause_reason === 'budget_exceeded';
          if (isBudgetTripped) {
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                // R6-06: Allow sibling still holding exact ownership on a `failed` Run to release ownership on post-invocation budget exit!
                db.prepare(
                  `update nodes
                   set status = 'paused', pause_reason = 'budget_exceeded',
                       active_owner_kind = null, active_owner_id = null,
                       duration_ms = ?, updated_at = ?
                   where id = ? and attempt_generation = ?
                     and active_owner_kind = 'local_engine' and active_owner_id = ?
                     and exists (
                       select 1 from workflow_instances wi
                       where wi.id = nodes.run_id and wi.status not in ('cancelled', 'passed')
                     )`,
                ).run(durationMs, finishedAt, node.id, attemptGen, attemptId);
                db.prepare(
                  `update role_runs set status = 'paused', interrupted_at = ? where id = ? and status = 'running'`,
                ).run(finishedAt, roleRunId);
                db.prepare(
                  `update execution_attempts set status = 'paused', duration_ms = ?, completed_at = ? where id = ? and status = 'running'`,
                ).run(durationMs, finishedAt, activeAttemptId);
              });
              tx.immediate();
            });
            return 'budget_exceeded';
          }
          if (signal.aborted || result.cancelled) {
            const isShutdown =
              signal.reason === 'shutdown' ||
              activeRuns.get(runId)?.reason === 'shutdown' ||
              shuttingDown;
            const isPause =
              !isShutdown &&
              (signal.reason === JOB_ABORT_REASON_PAUSE ||
                activeRuns.get(runId)?.reason === 'pause');
            let effectiveCancelledByTerminal = false;
            let ownedNodeOnAbort = false;
            let effectivePauseOnAbort = false;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                const wfLive = db
                  .prepare('select status, pause_reason, user_pause_active from workflow_instances where id = ?')
                  .get(runId) as
                  | { status: string; pause_reason: string | null; user_pause_active: number | null }
                  | undefined;
                const isAlreadyTerminal =
                  !wfLive ||
                  wfLive.status === 'cancelled' ||
                  wfLive.status === 'passed' ||
                  wfLive.status === 'failed';
                if (isAlreadyTerminal) {
                  effectiveCancelledByTerminal = true;
                }
                const hasLivePauseIntent =
                  Number(wfLive?.user_pause_active ?? 0) === 1 || wfLive?.pause_reason === 'user_pause';
                const effectivePause = isPause && !isAlreadyTerminal && hasLivePauseIntent;
                effectivePauseOnAbort = effectivePause;
                const nodeUpd = db
                  .prepare(
                    `update nodes
                     set status = ?, pause_reason = ?,
                         active_owner_kind = null, active_owner_id = null,
                         duration_ms = ?, updated_at = ?
                     where id = ? and attempt_generation = ?
                       and active_owner_kind = 'local_engine' and active_owner_id = ?`,
                  )
                  .run(
                    effectivePause ? 'paused' : 'interrupted',
                    effectivePause ? 'user_pause' : null,
                    durationMs,
                    finishedAt,
                    node.id,
                    attemptGen,
                    attemptId,
                  );
                ownedNodeOnAbort = nodeUpd.changes === 1;
                db.prepare(
                  `update role_runs set status = ?, interrupted_at = ? where id = ? and status = 'running'`,
                ).run(effectivePause ? 'paused' : 'interrupted', finishedAt, roleRunId);
                db.prepare(
                  `update execution_attempts
                   set status = ?, duration_ms = ?, completed_at = ?
                   where id = ? and status = 'running'`,
                ).run(
                  effectivePause ? 'paused' : isShutdown ? 'interrupted' : 'cancelled',
                  durationMs,
                  finishedAt,
                  activeAttemptId,
                );
                // Only touch workflow_instances if this attempt STILL owned the node at abort commit time,
                // never overwrite terminal runs, and never pause if pause intent was already cleared!
                if (ownedNodeOnAbort && !isShutdown && !isAlreadyTerminal && (!isPause || hasLivePauseIntent)) {
                  const wfUpd = db
                    .prepare(
                      `update workflow_instances
                       set status = ?, pause_reason = ?, paused_at = ?,
                           decision_version = decision_version + 1, updated_at = ?
                       where id = ? and status not in ('cancelled', 'passed', 'failed')
                         and coalesce(pause_reason, '') != 'budget_exceeded'`,
                    )
                    .run(
                      effectivePause ? 'paused' : 'cancelled',
                      effectivePause ? 'user_pause' : null,
                      effectivePause ? finishedAt : null,
                      finishedAt,
                      runId,
                    );
                  if (wfUpd.changes === 1 && !effectivePause) {
                    closeOpenQuestionsInTx(runId, finishedAt);
                  }
                }
              });
              tx.immediate();
            });
            const finalIsPause = effectivePauseOnAbort;
            await recordAudit(
              runId,
              finalIsPause
                ? 'workbench.node.paused'
                : isShutdown
                  ? 'workbench.node.shutdown_interrupted'
                  : 'workbench.node.cancelled',
              { nodeId: node.id, attemptId: activeAttemptId, durationMs, ownedNode: ownedNodeOnAbort },
            );
            if (ownedNodeOnAbort && !effectiveCancelledByTerminal && (!isPause || finalIsPause)) {
              await emitEvent(sessionId, 'node/status', {
                runId,
                nodeId: node.id,
                status: finalIsPause ? 'paused' : 'interrupted',
              });
            }
            return finalIsPause ? 'paused' : 'cancelled';
          }

          if (result.exitCode === 0 && !result.timedOut) {
            break;
          }

          // M1a D3 / R16-03 / R17-04 / R18-05 / R20-01 / R20-02 / R21-02 / R21-S1:
          // Availability Failover Engine & authoritative deterministic-first failure classification.
          // STRICTLY isolate assistant stdout/tool output & display messages:
          // - Use bounded `readTail(stderrPath)` (NEVER `readFileSync(stderrPath)` whole-file allocation!).
          // - When `diagAuthoritativeCode` was pre-computed by `classifyProviderFailure` / `acp-adapter`,
          //   trust it DIRECTLY — NEVER re-scan display `diagMsg`!
          // - When absent, stream-scan FULL `stderrPath` via `scanFailureSignalsForAuthoritativeCode`; if
          //   `incompleteRead` is true (missing declared file / EIO / premature EOF), fail closed so
          //   transient display text can NEVER relax the failure into retryable transient codes!
          const diagMsg = result.diagnostic?.message ?? '';
          const safeDiagMsg = result.diagnostic?.messageIsStdoutFallback ? '' : diagMsg;
          const diagRawReason = result.diagnostic?.rawReason ?? '';
          const diagAuthoritativeCode = result.diagnostic?.authoritativeCode;
          const stderrPath = result.outputFiles?.[1];
          const stderrTail =
            stderrPath && (!diagAuthoritativeCode || !diagMsg || isTransientDiagnosticCode(diagAuthoritativeCode))
              ? readTail(stderrPath)
              : '';
          const rawAvailCode = diagAuthoritativeCode
            ? null
            : classifyAvailabilityDiagnostic({
                protocolError: diagRawReason || safeDiagMsg,
                stderrTail,
                exitCode: result.exitCode,
                timedOut: result.timedOut,
                cancelled: result.cancelled,
              });
          let authoritativeFailureDiag: string;
          if (diagAuthoritativeCode) {
            authoritativeFailureDiag = diagAuthoritativeCode;
          } else {
            const fullStderrScan = scanFailureSignalsForAuthoritativeCode({
              stderrPath,
              protocolError: diagRawReason || safeDiagMsg,
            });
            const codeFromDiag = classifyLocalFailureDiagnosticCode({
              providerDiagnosticCode: result.diagnostic?.code ?? rawAvailCode,
              timeoutReason: result.timedOut
                ? (result.diagnostic?.timeoutReason ?? 'timeout')
                : null,
              errorText: [diagRawReason, safeDiagMsg].filter((s) => s.length > 0).join('\n'),
            });
            if (fullStderrScan.incompleteRead) {
              // R21-02: Declared stderr log was missing/unreadable/truncated -> NEVER let transient
              // display text upgrade into retryable transient classification!
              const safeDiagCode = isTransientDiagnosticCode(codeFromDiag) ? 'exit-nonzero' : codeFromDiag;
              authoritativeFailureDiag = mergeAuthoritativeCode(
                safeDiagCode,
                fullStderrScan.authoritativeCode,
              );
            } else {
              authoritativeFailureDiag = mergeAuthoritativeCode(
                codeFromDiag,
                fullStderrScan.authoritativeCode,
              );
            }
          }
          // Unify availability failover code with deterministic-first authoritative classification:
          // deterministic outcomes (`quota-exhausted`, `exit-nonzero`, timeouts, etc.) NEVER trigger backoff!
          const availCode =
            authoritativeFailureDiag === 'not-authenticated'
              ? 'not-authenticated'
              : authoritativeFailureDiag === 'model-unavailable'
                ? 'model-unavailable'
                : authoritativeFailureDiag === 'not-installed'
                  ? 'not-installed'
                  : authoritativeFailureDiag === 'rate-limited' ||
                      authoritativeFailureDiag === 'provider-unavailable' ||
                      authoritativeFailureDiag === 'network-unreachable' ||
                      authoritativeFailureDiag === 'server-timeout'
                    ? (rawAvailCode ??
                        (authoritativeFailureDiag === 'server-timeout'
                          ? 'provider-unavailable'
                          : authoritativeFailureDiag))
                    : null;
          lastAuthoritativeFailureDiag = authoritativeFailureDiag;
          lastFailureErrorMsg = diagMsg || stderrTail.slice(0, 500) || null;
          const action = getFailoverAction(availCode, {
            fallbackOnAuthError: frozenRole.fallbackOnAuthError ?? true,
          });
          const fallbackPolicy: FallbackPolicy =
            frozenRole.fallbackPolicy ?? 'cross_provider';
          const configuredFallbacks = frozenRole.fallbacks ?? [];

          if (
            action === 'backoff-then-switch' &&
            backoffAttempts < maxBackoffAttempts &&
            configuredFallbacks.length > 0 &&
            fallbackPolicy !== 'pin'
          ) {
            backoffAttempts += 1;
            const retryAfter = parseRetryAfterMs(`${diagMsg}\n${stderrTail}`);
            const waitMs =
              retryAfter ??
              failoverBackoffBaseMs * Math.pow(2, backoffAttempts - 1);
            failoverHistory.push({
              event: 'backoff',
              driver: activeDriver,
              model: activeModel,
              reason: availCode,
              attempt: backoffAttempts,
              waitMs,
            });
            await recordAudit(runId, 'workbench.failover.backoff', {
              nodeId: node.id,
              attemptId: activeAttemptId,
              driver: activeDriver,
              model: activeModel,
              reason: availCode,
              backoffAttempt: backoffAttempts,
              waitMs,
            });
            try {
              const resetGate = await safeResetDirtyBeforeReplay(activeAttemptId);
              if (!resetGate.allowed) {
                // R20-06: Preserve dirty worktree & stop replay cleanly when Run was cancelled/paused/revoked!
                failedAfterProviderExec = true;
                let resetDeniedOutcome: 'paused' | 'failed' | 'budget_exceeded' | 'cancelled' = 'paused';
                await writeQueue.enqueue(() => {
                  const tx = db.transaction(() => {
                    resetDeniedOutcome = settleOwnedNodeOnEarlyExitInTx({
                      ts: nowIso(),
                      attemptIdToClose: activeAttemptId,
                      openQuestionActive: resetGate.openQuestionActive,
                      diagCode: lastAuthoritativeFailureDiag ?? undefined,
                      errorMsg: lastFailureErrorMsg ?? undefined,
                    });
                  });
                  tx.immediate();
                });
                return resetDeniedOutcome;
              }
            } catch (resetErr) {
              await failNode(
                resetErr instanceof Error ? resetErr.message : String(resetErr),
                durationMs,
              );
              return 'failed';
            }
            const waited = await sleepCancelable(waitMs, signal);
            if (!waited) {
              const wfRowBackoff = db
                .prepare('select pause_reason from workflow_instances where id = ?')
                .get(runId) as { pause_reason: string | null } | undefined;
              const isBudgetAbort =
                signal.reason === 'budget_exceeded' ||
                activeRuns.get(runId)?.reason === 'budget_exceeded' ||
                wfRowBackoff?.pause_reason === 'budget_exceeded';
              const abortedAt = nowIso();
              if (isBudgetAbort) {
                await writeQueue.enqueue(() => {
                  const tx = db.transaction(() => {
                    // R6-06: Allow sibling still holding exact ownership on a `failed` Run to release ownership on backoff budget abort!
                    db.prepare(
                      `update nodes
                       set status = 'paused', pause_reason = 'budget_exceeded',
                           active_owner_kind = null, active_owner_id = null,
                           duration_ms = ?, updated_at = ?
                       where id = ? and attempt_generation = ?
                         and active_owner_kind = 'local_engine' and active_owner_id = ?
                         and exists (
                           select 1 from workflow_instances wi
                           where wi.id = nodes.run_id and wi.status not in ('cancelled', 'passed')
                         )`,
                    ).run(Date.now() - startMs, abortedAt, node.id, attemptGen, attemptId);
                    db.prepare(
                      `update role_runs set status = 'paused', interrupted_at = ? where id = ? and status = 'running'`,
                    ).run(abortedAt, roleRunId);
                    db.prepare(
                      `update execution_attempts set status = 'paused', duration_ms = ?, completed_at = ? where id = ? and status = 'running'`,
                    ).run(Date.now() - startMs, abortedAt, activeAttemptId);
                  });
                  tx.immediate();
                });
                return 'budget_exceeded';
              }
              const isShutdown =
                signal.reason === 'shutdown' ||
                activeRuns.get(runId)?.reason === 'shutdown' ||
                shuttingDown;
              const isPause =
                !isShutdown &&
                (signal.reason === JOB_ABORT_REASON_PAUSE ||
                  activeRuns.get(runId)?.reason === 'pause');
              let backoffAlreadyTerminal = false;
              let backoffEffPause = false;
              let backoffSettledOutcome: 'paused' | 'failed' | 'budget_exceeded' | 'cancelled' | null = null;
              await writeQueue.enqueue(() => {
                const tx = db.transaction(() => {
                  const wfLive = db
                    .prepare('select status, pause_reason, user_pause_active from workflow_instances where id = ?')
                    .get(runId) as
                    | { status: string; pause_reason: string | null; user_pause_active: number | null }
                    | undefined;
                  if (wfLive?.status === 'failed') {
                    backoffSettledOutcome = settleOwnedNodeOnEarlyExitInTx({
                      ts: abortedAt,
                      attemptIdToClose: activeAttemptId,
                      diagCode: lastAuthoritativeFailureDiag ?? undefined,
                      errorMsg: lastFailureErrorMsg ?? undefined,
                    });
                    return;
                  }
                  backoffAlreadyTerminal =
                    !wfLive ||
                    wfLive.status === 'cancelled' ||
                    wfLive.status === 'passed';
                  const hasLivePauseIntent =
                    Number(wfLive?.user_pause_active ?? 0) === 1 || wfLive?.pause_reason === 'user_pause';
                  const effPause = isPause && !backoffAlreadyTerminal && hasLivePauseIntent;
                  backoffEffPause = effPause;
                  // Always write pause_reason = 'user_pause' on backoff pause & release local ownership ONLY when still owned!
                  const nodeUpd = db
                    .prepare(
                      `update nodes
                       set status = ?, pause_reason = ?,
                           active_owner_kind = null, active_owner_id = null,
                           duration_ms = ?, updated_at = ?
                       where id = ? and attempt_generation = ?
                         and active_owner_kind = 'local_engine' and active_owner_id = ?`,
                    )
                    .run(
                      effPause ? 'paused' : 'interrupted',
                      effPause ? 'user_pause' : null,
                      Date.now() - startMs,
                      abortedAt,
                      node.id,
                      attemptGen,
                      attemptId,
                    );
                  db.prepare(
                    `update role_runs set status = ?, interrupted_at = ? where id = ? and status = 'running'`,
                  ).run(effPause ? 'paused' : 'interrupted', abortedAt, roleRunId);
                  db.prepare(
                    `update execution_attempts set status = ?, duration_ms = ?, completed_at = ? where id = ? and status = 'running'`,
                  ).run(
                    effPause ? 'paused' : isShutdown ? 'interrupted' : 'cancelled',
                    Date.now() - startMs,
                    abortedAt,
                    activeAttemptId,
                  );
                  if (nodeUpd.changes === 1 && !isShutdown && !backoffAlreadyTerminal && (!isPause || hasLivePauseIntent)) {
                    const wfUpdBackoff = db
                      .prepare(
                        `update workflow_instances
                         set status = ?, pause_reason = ?, paused_at = ?,
                             decision_version = decision_version + 1, updated_at = ?
                         where id = ? and status not in ('cancelled', 'passed', 'failed')
                           and coalesce(pause_reason, '') != 'budget_exceeded'`,
                      )
                      .run(
                        effPause ? 'paused' : 'cancelled',
                        effPause ? 'user_pause' : null,
                        effPause ? abortedAt : null,
                        abortedAt,
                        runId,
                      );
                    if (wfUpdBackoff.changes === 1 && !effPause) {
                      closeOpenQuestionsInTx(runId, abortedAt);
                    }
                  }
                });
                tx.immediate();
              });
              return backoffSettledOutcome ?? (backoffEffPause ? 'paused' : 'cancelled');
            }
            continue;
          }

          if (
            action !== 'none' &&
            configuredFallbacks.length > 0 &&
            fallbackPolicy === 'ask'
          ) {
            // MF-14 / R5-05 / R6-06 / R7-06: Fenced pause with fallback_choice when policy === 'ask'
            // Uses authoritative deterministic-first diagnostic on failed Run so mixed auth/quota+429 is NEVER misclassified as retryable!
            const pausedAt = nowIso();
            let ownedForChoice = false;
            let releasedOnFailedRun = false;
            let fallbackChoiceFreezeInfo: { freezeEpoch: number; outboxDedupKey: string } | null = null;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                const wfChoice = db
                  .prepare('select status, pause_reason from workflow_instances where id = ?')
                  .get(runId) as { status: string; pause_reason: string | null } | undefined;
                if (wfChoice?.status === 'failed' && wfChoice.pause_reason !== 'budget_exceeded') {
                  const nRel = db
                    .prepare(
                      `update nodes
                       set status = 'failed',
                           active_owner_kind = null,
                           active_owner_id = null,
                           last_diagnostic_code = ?,
                           last_diagnostic_source = 'local_provider',
                           duration_ms = ?,
                           updated_at = ?
                       where id = ? and attempt_generation = ?
                         and active_owner_kind = 'local_engine' and active_owner_id = ?`,
                    )
                    .run(authoritativeFailureDiag, Date.now() - startMs, pausedAt, node.id, attemptGen, attemptId);
                  releasedOnFailedRun = nRel.changes === 1;
                  db.prepare(
                    `update role_runs set status = 'failed', completed_at = ? where id = ? and status = 'running'`,
                  ).run(pausedAt, roleRunId);
                  db.prepare(
                    `update execution_attempts set status = 'failed', diagnostic_code = ?, duration_ms = ?, completed_at = ?
                     where id = ? and status = 'running'`,
                  ).run(authoritativeFailureDiag, Date.now() - startMs, pausedAt, activeAttemptId);
                  return;
                }
                const nUpd = db
                  .prepare(
                    `update nodes
                     set status = 'paused',
                         pause_reason = 'fallback_choice',
                         active_owner_kind = null,
                         active_owner_id = null,
                         fallback_state_json = ?,
                         updated_at = ?
                     where id = ? and attempt_generation = ?
                       and active_owner_kind = 'local_engine' and active_owner_id = ?
                       and exists (
                         select 1 from workflow_instances wi
                         where wi.id = nodes.run_id
                           and wi.status not in ('cancelled', 'passed', 'failed')
                           and coalesce(wi.pause_reason, '') != 'budget_exceeded'
                       )`,
                  )
                  .run(
                    JSON.stringify({ history: [...failoverHistory, { event: 'awaiting_human_choice', reason: availCode }] }),
                    pausedAt,
                    node.id,
                    attemptGen,
                    attemptId,
                  );
                ownedForChoice = nUpd.changes === 1;
                db.prepare(
                  `update role_runs set status = ?, interrupted_at = ? where id = ? and status = 'running'`,
                ).run(ownedForChoice ? 'paused' : 'cancelled', pausedAt, roleRunId);
                db.prepare(
                  `update execution_attempts set status = ?, duration_ms = ?, completed_at = ? where id = ? and status = 'running'`,
                ).run(ownedForChoice ? 'paused' : 'cancelled', Date.now() - startMs, pausedAt, activeAttemptId);
                if (ownedForChoice) {
                  db.prepare(
                    `update workflow_instances
                     set status = 'paused', pause_reason = 'fallback_choice',
                         decision_version = decision_version + 1, current_node_id = ?,
                         paused_at = coalesce(paused_at, ?), updated_at = ?
                     where id = ? and status not in ('cancelled', 'passed', 'failed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
                  ).run(node.id, pausedAt, pausedAt, runId);
                  fallbackChoiceFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
                    runId,
                    `fallback_choice_${node.id}_g${attemptGen}`,
                    pausedAt,
                  );
                }
              });
              tx.immediate();
            });
            if (ownedForChoice) {
              if (fallbackChoiceFreezeInfo !== null) {
                const fcf = fallbackChoiceFreezeInfo as { freezeEpoch: number; outboxDedupKey: string };
                await deliverLockedFreezeForRun(runId, fcf.freezeEpoch, {
                  outboxDedupKey: fcf.outboxDedupKey,
                });
              }
              await recordAudit(runId, 'workbench.failover.awaiting_choice', {
                nodeId: node.id,
                attemptId: activeAttemptId,
                reason: availCode,
              });
            }
            return ownedForChoice ? 'paused' : releasedOnFailedRun ? 'failed' : 'cancelled';
          }

          if (
            action !== 'none' &&
            configuredFallbacks.length > 0 &&
            fallbackPolicy !== 'pin'
          ) {
            circuitBreaker.trip({
              driver: activeDriver,
              model: activeModel,
              reason: availCode ?? 'unavailable',
              runId,
              nodeId: node.id,
            });

            const discoverySnap = await getAgentsSnapshot();
            const probeCatalog = buildSanitizedProbeCatalog(discoverySnap);
            const evaluations = evaluateFallbackCandidates({
              primary: { driver, model, effort },
              candidates: configuredFallbacks,
              policy: fallbackPolicy,
              maxCostMultiplier: frozenRole.maxCostMultiplier ?? 2.0,
              readOnlyWorkspace: isReadOnlyWorkspace,
              requiresDynamicMcp: Boolean(
                frozenRole.mcps?.some((m) => m.required),
              ),
              requiredCapabilities: [
                ...new Set([...requiredCapabilities, ...(frozenRole.capabilities ?? [])]),
              ],
              catalog: probeCatalog,
              circuitBreaker,
              alreadyTriedKeys: triedKeys,
            });
            const chosen = evaluations.find(
              (e) => e.eligible && resolver.has(e.candidate.driver),
            );

            if (chosen) {
              try {
                const resetGate = await safeResetDirtyBeforeReplay(activeAttemptId);
                if (!resetGate.allowed) {
                  // R20-06: Preserve dirty worktree & stop failover cleanly when Run was cancelled/paused/revoked!
                  failedAfterProviderExec = true;
                  let resetDeniedOutcome: 'paused' | 'failed' | 'budget_exceeded' | 'cancelled' = 'paused';
                  await writeQueue.enqueue(() => {
                    const tx = db.transaction(() => {
                      resetDeniedOutcome = settleOwnedNodeOnEarlyExitInTx({
                        ts: nowIso(),
                        attemptIdToClose: activeAttemptId,
                        openQuestionActive: resetGate.openQuestionActive,
                        diagCode: lastAuthoritativeFailureDiag ?? undefined,
                        errorMsg: lastFailureErrorMsg ?? undefined,
                      });
                    });
                    tx.immediate();
                  });
                  return resetDeniedOutcome;
                }
              } catch (resetErr) {
                await failNode(
                  resetErr instanceof Error ? resetErr.message : String(resetErr),
                  durationMs,
                );
                return 'failed';
              }

              const prevAttemptId = activeAttemptId;
              const prevDriver = activeDriver;
              const prevModel = activeModel;
              activeDriver = chosen.candidate.driver;
              activeModel = chosen.candidate.model;
              activeEffort = chosen.candidate.effort ?? 'default';
              triedKeys.add(`${activeDriver}::${activeModel}`);
              activeAdapter = resolver.resolve(activeDriver).adapter;
              activeMountedMcps = resolveActiveMcps(activeDriver);
              const nextAttemptId = `att_${randomUUID()}`;
              backoffAttempts = 0;

              const statelessReplayPrompt = fallbackPrompt ?? effectiveFrozenPrompt;
              const nextOverrides = normalizeProviderOverrides(
                activeModel,
                activeEffort,
              );
              runInput = {
                ...runInput,
                prompt: statelessReplayPrompt,
                resumeThreadId: undefined,
                fallbackPrompt: undefined,
                providerOverrides: nextOverrides,
                mountedMcps: activeMountedMcps,
              };

              failoverHistory.push({
                event: 'switched',
                from: `${prevDriver}/${prevModel}`,
                to: `${activeDriver}/${activeModel}`,
                reason: availCode,
                costRatio: chosen.costRatio,
              });

              // Defer failover attempt row + resolved_driver persistence until budget admission passes!
              pendingFailoverCommit = {
                prevAttemptId,
                prevDriver,
                prevModel,
                nextAttemptId,
                availCode,
                authoritativeDiagCode: authoritativeFailureDiag,
                diagMsg,
                finishedAt,
                costRatio: chosen.costRatio ?? null,
                evaluations,
              };
              isFailoverNextCall = true;
              continue;
            }

            // Exhausted all fallback candidates
            failoverHistory.push({
              event: 'exhausted',
              reason: availCode,
              skipped: evaluations.map((e) => ({
                driver: e.candidate.driver,
                model: e.candidate.model,
                skipReason: e.skipReason,
              })),
            });
            await writeQueue.enqueue(() => {
              db.prepare(
                `update nodes set fallback_state_json = ?, updated_at = ?
                 where id = ? and attempt_generation = ?
                   and active_owner_kind = 'local_engine' and active_owner_id = ?
                   and exists (
                     select 1 from workflow_instances wi
                     where wi.id = nodes.run_id and wi.status not in ('cancelled', 'passed')
                       and coalesce(wi.pause_reason, '') != 'budget_exceeded'
                   )`,
              ).run(
                JSON.stringify({ history: failoverHistory, evaluations }),
                nowIso(),
                node.id,
                attemptGen,
                attemptId,
              );
            });
            await recordAudit(runId, 'workbench.failover.exhausted', {
              nodeId: node.id,
              attemptId: activeAttemptId,
              reason: availCode,
              evaluations,
            });
          }

          const errMsg =
            result.diagnostic?.message ||
            (result.timedOut ? '节点执行超时' : `退出码 ${result.exitCode ?? 1}`);
          // R19-01: Reuse the already-computed authoritative deterministic-first diagnostic (which honored
          // pre-truncation `authoritativeCode` and isolated stdout fallback) instead of re-classifying from
          // truncated `rawReason` / `result.diagnostic?.code`!
          const localDiag =
            authoritativeFailureDiag ??
            lastAuthoritativeFailureDiag ??
            'exit-nonzero';
          await failNode(errMsg, durationMs, localDiag);
          return 'failed';
        }

        if (realLease) {
          try {
            const rowWs = db
              .prepare('select write_scope_json, write_scope_sha256, is_parallel_writable from nodes where id = ?')
              .get(node.id) as
              | { write_scope_json: string | null; write_scope_sha256: string | null; is_parallel_writable: number | null }
              | undefined;
            let declaredScope: string[] = [];
            if (rowWs?.write_scope_json !== null && rowWs?.write_scope_json !== undefined) {
              try {
                const parsed = JSON.parse(rowWs.write_scope_json);
                if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== 'string' || !x.trim())) {
                  await failNode(
                    'WRITE_SCOPE_CORRUPTED: 节点写域 JSON 损坏，拒绝降级为无限制写域。',
                    Date.now() - startMs,
                  );
                  return 'failed';
                }
                declaredScope = parsed;
              } catch {
                await failNode(
                  'WRITE_SCOPE_CORRUPTED: 节点写域 JSON 无法解析，拒绝降级为无限制写域。',
                  Date.now() - startMs,
                );
                return 'failed';
              }
            }
            if (rowWs?.write_scope_sha256) {
              const actualHash = createHash('sha256')
                .update(JSON.stringify([...declaredScope].sort()))
                .digest('hex');
              if (actualHash !== rowWs.write_scope_sha256) {
                await failNode(
                  'WRITE_SCOPE_SHA256_MISMATCH: 节点写域内容与冻结校验摘要不一致，拒绝提交变更。',
                  Date.now() - startMs,
                );
                return 'failed';
              }
            }
            if (Number(rowWs?.is_parallel_writable ?? 0) === 1 && declaredScope.length === 0) {
              await failNode(
                'PARALLEL_WRITE_SCOPE_MISSING: 并行可写节点缺失声明的写域约束，拒绝无边界写回。',
                Date.now() - startMs,
              );
              return 'failed';
            }

            // R5-05 / R18-07 / R19-06: Serialize `commitLeaseChanges`, `ensureRunBranch`,
            // `promoteLeaseToRunBranch`, AND DB commit writeback INSIDE ONE Layer 1 lifecycle lock!
            // Verify cancel, user_pause, generation, and ownership BEFORE any `git add/commit` or ref update!
            const leaseForPromote = realLease;
            let abortedBeforeGitPromote = false;
            let abortedGitWasPause = false;
            let gitChainFailureReason: string | null = null;
            await withProjectLifecycleLock(repoPath, async () => {
              const isCancelAbort =
                signal.aborted &&
                signal.reason !== JOB_ABORT_REASON_PAUSE &&
                activeRuns.get(runId)?.reason !== 'pause' &&
                signal.reason !== 'shutdown' &&
                !shuttingDown;
              if (isCancelAbort) {
                abortedBeforeGitPromote = true;
                return;
              }
              const liveWfGit = db
                .prepare(
                  `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason
                   from workflow_instances where id = ?`,
                )
                .get(runId) as
                | {
                    status: string;
                    pause_reason: string | null;
                    user_pause_active: number | null;
                    budget_stop_active: number | null;
                    quarantine_reason: string | null;
                  }
                | undefined;
              const liveNodeGit = db
                .prepare('select attempt_generation, active_owner_kind, active_owner_id from nodes where id = ?')
                .get(node.id) as
                | { attempt_generation: number; active_owner_kind: string | null; active_owner_id: string | null }
                | undefined;
              const stillOwnsForGit =
                Boolean(liveNodeGit) &&
                liveNodeGit!.attempt_generation === attemptGen &&
                liveNodeGit!.active_owner_kind === 'local_engine' &&
                liveNodeGit!.active_owner_id === attemptId;
              const runUserPausedForGit =
                Boolean(liveWfGit) &&
                (Number(liveWfGit!.user_pause_active ?? 0) === 1 ||
                  (liveWfGit!.status === 'paused' && liveWfGit!.pause_reason === 'user_pause'));
              const runAllowsGitCommit =
                Boolean(liveWfGit) &&
                liveWfGit!.status !== 'cancelled' &&
                liveWfGit!.status !== 'passed' &&
                liveWfGit!.pause_reason !== 'budget_exceeded' &&
                Number(liveWfGit!.budget_stop_active ?? 0) === 0 &&
                !runUserPausedForGit;
              if (!stillOwnsForGit || !runAllowsGitCommit) {
                abortedBeforeGitPromote = true;
                abortedGitWasPause = runUserPausedForGit;
                return;
              }

              const committed = await worktreeManager.commitLeaseChanges(
                leaseForPromote.id,
                { message: `tekon(${runId}): ${node.name ?? node.id}` },
              );
              const currentHead = await worktreeManager.getLeaseHead(leaseForPromote.id);
              if (committed || (leaseForPromote.baseHead && currentHead !== leaseForPromote.baseHead)) {
                if (leaseForPromote.baseHead) {
                  // ALWAYS verify linear commit chain & ancestry even when declaredScope is empty! (B3-MF-17)
                  const chainCheck = verifyCommitChainAndWriteScope(repoPath, {
                    baseCommit: leaseForPromote.baseHead,
                    headCommit: currentHead,
                    writeScope: declaredScope,
                    requireNonEmptyWriteScope: Number(rowWs?.is_parallel_writable ?? 0) === 1,
                  });
                  if (!chainCheck.ok) {
                    gitChainFailureReason = chainCheck.reason;
                    return;
                  }
                }

                // Use persistent DAG topology (`is_parallel_writable === 0`) alongside `!isParallelWave` (B3-MF-16)
                // R19-06: Delivery branch promotion & `source_commit` advancement strictly require Run to be
                // live `running` (never promote while `paused`, `failed`, `user_pause_active`, or `quarantined`)!
                let shouldPromoteNow =
                  !isParallelWave &&
                  Number(node.is_parallel_writable ?? 0) === 0 &&
                  liveWfGit!.status === 'running' &&
                  Number(liveWfGit!.user_pause_active ?? 0) === 0 &&
                  Number(liveWfGit!.budget_stop_active ?? 0) === 0 &&
                  liveWfGit!.quarantine_reason === null;
                if (shouldPromoteNow) {
                  try {
                    const deliveryRef = await worktreeManager.ensureRunBranch({
                      repoPath,
                      runId,
                      baseRef: 'HEAD',
                    });
                    const deliveryFullRef = deliveryRef.startsWith('refs/')
                      ? deliveryRef
                      : `refs/heads/${deliveryRef}`;
                    const deliveryHead = execFileSync('git', ['rev-parse', deliveryFullRef], {
                      cwd: repoPath,
                      encoding: 'utf8',
                      stdio: ['ignore', 'pipe', 'pipe'],
                    }).trim();
                    if (leaseForPromote.baseHead !== deliveryHead) {
                      shouldPromoteNow = false;
                    }
                  } catch {
                    shouldPromoteNow = false;
                  }
                }
                if (shouldPromoteNow) {
                  // Pass exact verified commit OID into promoteLeaseToRunBranch for atomic source+target Git ref verify! (B3-MF-31)
                  await worktreeManager.promoteLeaseToRunBranch({
                    leaseId: leaseForPromote.id,
                    expectedHeadOid: currentHead,
                  });
                  effectiveSourceCommit = currentHead;
                }
                await writeQueue.enqueue(() => {
                  const txGit = db.transaction(() => {
                    const nGitUpd = db
                      .prepare(
                        `update nodes set branch_name = ?, commit_sha = ?, remote_base_sha = null, updated_at = ?
                         where id = ? and attempt_generation = ?
                           and active_owner_kind = 'local_engine' and active_owner_id = ?`,
                      )
                      .run(leaseForPromote.branchName, currentHead, nowIso(), node.id, attemptGen, attemptId);
                    if (nGitUpd.changes === 1 && shouldPromoteNow) {
                      db.prepare(
                        `update workflow_instances set source_commit = ?, updated_at = ?
                         where id = ? and status = 'running'
                           and coalesce(user_pause_active, 0) = 0
                           and coalesce(budget_stop_active, 0) = 0
                           and quarantine_reason is null`,
                      ).run(currentHead, nowIso(), runId);
                    }
                  });
                  txGit.immediate();
                });

                migrateDiffCommentsAfterRework(db, {
                  runId,
                  targetNodeId: node.id,
                  readNewFileContent: (fp) => {
                    try {
                      return execFileSync('git', ['show', `${currentHead}:${fp}`], {
                        cwd: repoPath,
                        encoding: 'utf8',
                        stdio: ['ignore', 'pipe', 'ignore'],
                      });
                    } catch {
                      return null;
                    }
                  },
                });
              }
            });
            if (gitChainFailureReason) {
              await failNode(gitChainFailureReason, Date.now() - startMs);
              return 'failed';
            }
            if (abortedBeforeGitPromote) {
              if (abortedGitWasPause) {
                let pauseGitOutcome: 'paused' | 'failed' | 'budget_exceeded' | 'cancelled' = 'paused';
                await writeQueue.enqueue(() => {
                  const tx = db.transaction(() => {
                    pauseGitOutcome = settleOwnedNodeOnEarlyExitInTx({
                      ts: nowIso(),
                      attemptIdToClose: activeAttemptId,
                    });
                  });
                  tx.immediate();
                });
                return pauseGitOutcome;
              }
              await writeQueue.enqueue(() => {
                const tsAb = nowIso();
                db.prepare(
                  `update role_runs set status = 'cancelled', completed_at = ? where id = ? and status = 'running'`,
                ).run(tsAb, roleRunId);
                db.prepare(
                  `update execution_attempts set status = 'cancelled', completed_at = ? where id = ? and status = 'running'`,
                ).run(tsAb, activeAttemptId);
              });
              return 'cancelled';
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const hint =
              /user\.name|user\.email|Author identity unknown/iu.test(msg)
                ? '（请先配置 git config user.name 与 user.email）'
                : '';
            await failNode(
              `提交并提升 worktree 改动失败：${msg}${hint}`,
              Date.now() - startMs,
            );
            return 'failed';
          }
        }
        nodeCompletedNormally = true;
      } finally {
        if (readOnlySnapshot) {
          await readOnlySnapshot.release().catch(() => {});
        }
        // R19-S1: Release worktree lease on normal completion AND on ANY early-exit abort/pause/cancel/prep-abort
        // (preserving worktree only when execution actually failed after Provider ran)!
        if (realLease && (nodeCompletedNormally || prepAbortedBeforeExec || !failedAfterProviderExec)) {
          await worktreeManager.releaseLease(realLease.id).catch(() => {});
          if (!isParallelWave && nodeCompletedNormally) {
            await worktreeManager.cleanupRun(runId, repoPath).catch(() => {});
          }
        }
      }

      const durationMs = result.durationMs ?? Date.now() - startMs;
      const finishedAt = nowIso();

      // Normalized token/cache/cost accounting (T8)
      const u = result.tokenUsage;
      const inputTokens = u?.inputTokens ?? null;
      const cachedTokens = u?.cachedInputTokens ?? null;
      const cacheWriteTokens = u?.cacheWriteTokens ?? null;
      const outputTokens = u?.outputTokens ?? null;
      const totalInputTokens =
        u?.totalInputTokens ??
        (cacheWriteTokens != null
          ? (inputTokens ?? 0) + (cachedTokens ?? 0) + cacheWriteTokens
          : inputTokens);
      const cacheReusePercent =
        u?.cacheReusePercent ??
        (totalInputTokens && totalInputTokens > 0 && cachedTokens != null
          ? Math.min(100, Math.round((cachedTokens / totalInputTokens) * 100))
          : null);
      const costUsd = u?.costUsd ?? null;

      // R4-05 / R5-06 / R18-04 / R19-03: Atomically verify generation + local ownership + Run allows completion BEFORE writing handoff!
      // When `node.confirm_after` is enabled, acquire Layer 1 `withProjectLifecycleLock` so checkpoint creation,
      // `approveCheckpoint`, `/poll`, and `/start` serialize strictly across processes with ZERO bidirectional race!
      let ownedNodeOnPass = false;
      let atomicCheckpointTransitioned = false;
      let atomicCheckpointFreezeInfo: { freezeEpoch: number; outboxDedupKey: string; reblockAtIso: string } | null = null;
      const runPassCommitTx = async () => {
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            const wfLivePass = db
              .prepare('select status, pause_reason from workflow_instances where id = ?')
              .get(runId) as { status: string; pause_reason: string | null } | undefined;
            const runAllowsPass =
              Boolean(wfLivePass) &&
              wfLivePass!.status !== 'cancelled' &&
              wfLivePass!.status !== 'passed' &&
              wfLivePass!.pause_reason !== 'budget_exceeded';
            if (runAllowsPass) {
              const nextNodeStatus = node.confirm_after ? 'paused' : 'passed';
              const nextNodePauseReason = node.confirm_after ? 'confirm_checkpoint' : null;
              const passUpd = db
                .prepare(
                  `update nodes
                   set status = ?,
                       pause_reason = ?,
                       active_owner_kind = null,
                       active_owner_id = null,
                       effective_output_commit = coalesce(commit_sha, ?, effective_output_commit),
                       duration_ms = ?,
                       token_input = ?,
                       token_cached = ?,
                       token_cache_write = ?,
                       token_output = ?,
                       cache_reuse_percent = ?,
                       cost_usd = ?,
                       updated_at = ?
                   where id = ? and attempt_generation = ?
                     and active_owner_kind = 'local_engine' and active_owner_id = ?`,
                )
                .run(
                  nextNodeStatus,
                  nextNodePauseReason,
                  effectiveSourceCommit,
                  durationMs,
                  inputTokens,
                  cachedTokens,
                  cacheWriteTokens,
                  outputTokens,
                  cacheReusePercent,
                  costUsd,
                  finishedAt,
                  node.id,
                  attemptGen,
                  attemptId,
                );
              ownedNodeOnPass = passUpd.changes === 1;
              if (ownedNodeOnPass && node.confirm_after) {
                const derivedCp = deriveRunDecisionFactsInTx(runId, {
                  allowRecoverFromFailedForHumanGate: true,
                });
                if (derivedCp.status === 'paused') {
                  const cpUpd = db
                    .prepare(
                      `update workflow_instances
                       set status = ?,
                           pause_reason = ?,
                           decision_version = decision_version + 1,
                           current_node_id = coalesce(?, current_node_id),
                           paused_at = coalesce(paused_at, ?),
                           updated_at = ?
                       where id = ?
                         and status not in ('cancelled', 'passed')
                         and coalesce(pause_reason, '') != 'budget_exceeded'`,
                    )
                    .run(
                      derivedCp.status,
                      derivedCp.pauseReason,
                      derivedCp.focusNodeId ?? node.id,
                      finishedAt,
                      finishedAt,
                      runId,
                    );
                  atomicCheckpointTransitioned = cpUpd.changes === 1;
                  if (atomicCheckpointTransitioned) {
                    atomicCheckpointFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
                      runId,
                      `confirm_${node.id}_g${attemptGen}`,
                      finishedAt,
                    );
                  }
                }
              }
            }
            const finalAttStatus = ownedNodeOnPass ? 'passed' : 'cancelled';
            db.prepare(
              `update role_runs set status = ?, completed_at = ? where id = ? and status = 'running'`,
            ).run(finalAttStatus, finishedAt, roleRunId);
            db.prepare(
              `update execution_attempts
               set status = ?,
                   source_commit = ?,
                   input_tokens = ?,
                   cached_input_tokens = ?,
                   cache_write_tokens = ?,
                   output_tokens = ?,
                   total_input_tokens = ?,
                   cache_reuse_percent = ?,
                   cost_usd = ?,
                   duration_ms = ?,
                   completed_at = ?
               where id = ? and status = 'running'`,
            ).run(
              finalAttStatus,
              effectiveSourceCommit,
              inputTokens,
              cachedTokens,
              cacheWriteTokens,
              outputTokens,
              totalInputTokens,
              cacheReusePercent,
              costUsd,
              durationMs,
              finishedAt,
              activeAttemptId,
            );
          });
          tx.immediate();
        });
      };
      if (node.confirm_after) {
        await withProjectLifecycleLock(repoPath, async () => {
          await runPassCommitTx();
          if (ownedNodeOnPass && atomicCheckpointFreezeInfo !== null) {
            const acfi = atomicCheckpointFreezeInfo as { freezeEpoch: number; outboxDedupKey: string; reblockAtIso: string };
            await deliverLockedFreezeForRun(runId, acfi.freezeEpoch, {
              alreadyLocked: true,
              outboxDedupKey: acfi.outboxDedupKey,
              reblockAtIso: acfi.reblockAtIso,
            });
          }
        });
      } else {
        await runPassCommitTx();
      }

      if (!ownedNodeOnPass) {
        return 'cancelled';
      }

      // Node succeeded with verified ownership! Persist handoff brief, trace archive, role session, and artifacts.
      const handoffBrief =
        result.handoffBrief?.trim() ||
        (result.assistantText?.trim()
          ? truncateHandoffBrief(result.assistantText.trim()).text
          : `已完成「${node.name ?? node.id}」。`);
      await contextManager.appendGeneralEntry({
        runId,
        nodeId: node.id,
        kind: 'handoff',
        content: handoffBrief,
        attemptGeneration: attemptGen,
      });

      const prefs = contextManager.getPreferences();
      const traceLines = result.traceLines?.length ? result.traceLines : traceBuf;
      if (prefs.autoArchiveLogs && traceLines.length > 0) {
        await contextManager.recordArchive({
          runId,
          nodeId: node.id,
          kind: 'private_trace',
          title: `${node.name ?? node.id} 私有过程日志 (${traceLines.length})`,
          summary: `${traceLines.length} 条过程日志 · ${Math.max(1, Math.round(durationMs / 1000))}s`,
          content: traceLines.join('\n'),
        });
      }

      if (!frozenRole.isolated && node.context_mode !== 'isolated') {
        const prevSession = contextManager.getRoleSession(runId, node.role);
        const matchKey = computeSessionMatchKey({
          driver: activeDriver,
          model: activeModel,
          effort: activeEffort,
          systemPromptHash: hashSystemPrompt(frozenRole.systemPrompt),
          workspaceMode: node.workspace,
        });
        const currentWindowTokens =
          (totalInputTokens ?? Math.ceil(prompt.length / 4)) +
          (outputTokens ?? Math.ceil(handoffBrief.length / 4));
        await contextManager.upsertRoleSession({
          runId,
          roleId: node.role,
          driver: activeDriver,
          providerThreadId: result.sessionResumeFallback
            ? (result.providerThreadId ?? null)
            : (result.providerThreadId ?? prevSession?.providerThreadId ?? null),
          anchorNodeId: node.id,
          matchKey,
          lastUsedAt: finishedAt,
          lastDeliveredAt: finishedAt,
          invalidated: false,
          windowTokens: currentWindowTokens,
        });
      }

      if (result.artifacts && result.artifacts.length > 0) {
        await writeQueue.enqueue(() => {
          for (const art of result.artifacts!) {
            if (node.expected_doc && !art.title) {
              db.prepare(
                `update artifacts set title = ?, doc_key = coalesce(doc_key, ?) where id = ?`,
              ).run(node.expected_doc, node.doc_key ?? art.type, art.id);
            }
          }
        });
        await emitEvent(sessionId, 'doc/created', {
          runId,
          nodeId: node.id,
          count: result.artifacts.length,
        });
      }

      await recordAudit(runId, 'workbench.node.completed', {
        nodeId: node.id,
        attemptId: activeAttemptId,
        driver: activeDriver,
        model: activeModel,
        effort: activeEffort,
        durationMs,
        sourceCommit: effectiveSourceCommit,
        totalInputTokens,
        cachedTokens,
        cacheReusePercent,
        outputTokens,
        costUsd,
      });

      await emitEvent(sessionId, 'node/status', {
        runId,
        nodeId: node.id,
        status: 'passed',
        durationMs,
      });

      // Human confirmation checkpoint after node (bump decision_version for CAS)
      if (node.confirm_after) {
        if (reconcileAtWave) {
          // MF-18 / R18-04: Run was already atomically transitioned to `paused / confirm_checkpoint` above!
          await recordAudit(runId, 'workbench.checkpoint.waiting', {
            nodeId: node.id,
            attemptId: activeAttemptId,
          });
          if (atomicCheckpointTransitioned) {
            await emitEvent(sessionId, 'checkpoint/waiting', {
              runId,
              nodeId: node.id,
              nodeName: node.name ?? node.id,
            });
          }
          return 'confirm_checkpoint';
        }
        if (!atomicCheckpointTransitioned) {
          let pausedConfirm = false;
          let serialConfirmFreezeInfo: { freezeEpoch: number; outboxDedupKey: string; reblockAtIso: string } | null = null;
          await writeQueue.enqueue(() => {
            const tx = db.transaction(() => {
              const upd = db
                .prepare(
                  `update workflow_instances
                   set status = 'paused',
                       pause_reason = 'confirm_checkpoint',
                       decision_version = decision_version + 1,
                       current_node_id = ?,
                       paused_at = coalesce(paused_at, ?),
                       updated_at = ?
                   where id = ? and status in ('running', 'failed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
                )
                .run(node.id, finishedAt, finishedAt, runId);
              pausedConfirm = upd.changes === 1;
              if (pausedConfirm) {
                serialConfirmFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
                  runId,
                  `serial_confirm_${node.id}_g${attemptGen}`,
                  finishedAt,
                );
              }
            });
            tx.immediate();
          });
          if (!pausedConfirm) return 'budget_exceeded';
          if (serialConfirmFreezeInfo !== null) {
            const scf = serialConfirmFreezeInfo as { freezeEpoch: number; outboxDedupKey: string; reblockAtIso: string };
            await deliverLockedFreezeForRun(runId, scf.freezeEpoch, {
              outboxDedupKey: scf.outboxDedupKey,
              reblockAtIso: scf.reblockAtIso,
            });
          }
        }
        await recordAudit(runId, 'workbench.checkpoint.waiting', {
          nodeId: node.id,
          attemptId: activeAttemptId,
        });
        await emitEvent(sessionId, 'checkpoint/waiting', {
          runId,
          nodeId: node.id,
          nodeName: node.name ?? node.id,
        });
        return 'paused';
      }
      return 'passed';
      } catch (unhandledClaimedErr) {
        if (safetyBudgetResId) {
          try {
            releaseRunBudgetReservation(db, safetyBudgetResId);
          } catch {
            // ignore already-settled/released reservation
          }
          safetyBudgetResId = null;
        }
        const errMsg =
          unhandledClaimedErr instanceof Error
            ? unhandledClaimedErr.message
            : String(unhandledClaimedErr);
        const errDiag = classifyLocalFailureDiagnosticCode({ errorText: errMsg });
        let errOutcome: 'paused' | 'failed' | 'budget_exceeded' | 'cancelled' = 'failed';
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            errOutcome = settleOwnedNodeOnEarlyExitInTx({
              ts: nowIso(),
              attemptIdToClose: safetyAttemptIdToClose,
              diagCode: errDiag,
              errorMsg: errMsg,
              onUnexpectedError: true,
            });
          });
          tx.immediate();
        });
        if (errOutcome === 'failed') {
          await recordAudit(runId, 'workbench.node.failed', {
            nodeId: node.id,
            attemptId: safetyAttemptIdToClose ?? attemptId,
            error: errMsg,
            diagnosticCode: errDiag,
          }).catch(() => {});
        }
        return errOutcome;
      }
    }
  }

  async function runDynamicPlanning(
    runId: string,
    prompt: string,
    extraInstruction: string | undefined,
    signal: AbortSignal,
    onPlanningGeneration?: (gen: number) => void,
  ): Promise<void> {
    const sessionId = getSessionIdForRun(runId);
    const prefs = contextManager.getPreferences();
    const orchRoleId = prefs.defaultOrchestrator || 'orchestrator';
    const resolved = await resolveRoleExecutionSpec(orchRoleId, {
      requireLocal: true,
    });
    const nowIso = () => new Date().toISOString();

    // Capture independent planning_generation fence (orthogonal askHuman NEVER increments this!)
    // Atomically verify the run is still in expected `blueprint_status = 'planning'` state before claiming a planning generation.
    let myPlanGen = 0;
    let claimedPlanning = false;
    await writeQueue.enqueue(() => {
      const tx = db.transaction(() => {
        // R6-03: Align dynamic planning claim SQL with wakeRunExecutionInternal (`planning` OR `NULL` -> promote atomically to `planning`)!
        const updPg = db
          .prepare(
            `update workflow_instances
             set blueprint_status = 'planning',
                 planning_generation = coalesce(planning_generation, 0) + 1,
                 updated_at = ?
             where id = ?
               and (blueprint_status = 'planning' or blueprint_status is null)
               and status not in ('cancelled', 'passed', 'failed')`,
          )
          .run(nowIso(), runId);
        if (updPg.changes !== 1) return;
        const pgRow = db
          .prepare('select coalesce(planning_generation, 0) as pg from workflow_instances where id = ?')
          .get(runId) as { pg: number } | undefined;
        myPlanGen = pgRow?.pg ?? 0;
        claimedPlanning = true;
      });
      tx.immediate();
    });
    if (!claimedPlanning) {
      return;
    }
    onPlanningGeneration?.(myPlanGen);

    if (!resolved.ok) {
      const bp: DynamicBlueprint = {
        nodes: [],
        error: resolved.blocker.message,
      };
      let updated = false;
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const failAt = nowIso();
          const info = db
            .prepare(
              `update workflow_instances
               set status = 'failed', pause_reason = null, blueprint_status = 'failed', blueprint_json = ?, updated_at = ?
               where id = ?
                 and blueprint_status = 'planning'
                 and planning_generation = ?
                 and status not in ('cancelled', 'passed', 'failed')
                 and coalesce(user_pause_active, 0) = 0
                 and coalesce(budget_stop_active, 0) = 0
                 and quarantine_reason is null
                 and coalesce(pause_reason, '') != 'budget_exceeded'`,
            )
            .run(JSON.stringify(bp), failAt, runId, myPlanGen);
          updated = info.changes === 1;
          if (updated) {
            closeOpenQuestionsInTx(runId, failAt);
          }
        });
        tx.immediate();
      });
      if (updated) {
        await emitEvent(sessionId, 'blueprint/updated', {
          runId,
          blueprintStatus: 'failed',
          error: resolved.blocker.message,
        });
      }
      return;
    }

    const availableRoles = listRolesDetailed({
      repoPath,
      builtInRolesDir,
      builtInWorkflowsDir,
      userHome,
    });
    const roleIds = new Set(availableRoles.map((r) => r.id));
    const roleCatalogText = availableRoles
      .map(
        (r) =>
          `- ${r.id}（${r.name}）：${r.description || r.systemPrompt.slice(0, 80)}`,
      )
      .join('\n');

    const { adapter } = resolver.resolve(resolved.snapshot.driver);
    // T7: Include user-uploaded task attachments so the orchestrator plans with reference context
    const attachmentDocs = contextManager
      .listRunDocuments(runId)
      .filter((d) => d.source === 'attachment');
    const attachmentsSection =
      attachmentDocs.length > 0
        ? `# 参考附件\n\n${attachmentDocs
            .map((d) => {
              try {
                const { content } = contextManager.getDocumentContent(runId, d.id);
                return `## ${d.title} (${d.docKey})\n${content}`;
              } catch {
                return `## ${d.title} (${d.docKey})\n${d.summary}`;
              }
            })
            .join('\n\n---\n\n')}`
        : '';

    const discoverySnapForPlan = await getAgentsSnapshot();
    const probeCatalog = buildSanitizedProbeCatalog(discoverySnapForPlan);
    const probeCatalogJson = JSON.stringify(probeCatalog);
    // SF-08: Use semantic timestamp-free catalogSha256 from buildSanitizedProbeCatalog!
    const probeCatalogSha256 = probeCatalog.catalogSha256;
    const probeCatalogPromptText =
      probeCatalog.drivers.length > 0
        ? probeCatalog.drivers
            .map(
              (d) =>
                `- ${d.driver}: models=[${d.models
                  .map((m) => `${m.id}(${m.costTier}, efforts:${m.efforts.join('/')})`)
                  .join(', ')}], readOnlySandbox=${d.supportsReadOnlySandbox}, dynamicMcp=${d.supportsDynamicMcp}`,
            )
            .join('\n')
        : '（暂无就绪驱动，沿用角色默认配置）';

    const basePrompt = [
      resolved.snapshot.systemPrompt,
      `# 可用角色库\n${roleCatalogText}`,
      `# 当前本机就绪 Agent 与模型目录（脱敏投影）\n${probeCatalogPromptText}`,
      `# 用户需求\n${prompt}`,
      ...(attachmentsSection ? [attachmentsSection] : []),
      ...(extraInstruction ? [`# 补充调整要求\n${extraInstruction}`] : []),
      [
        '# 输出格式要求',
        '请仅输出一个合法的 JSON 对象，包含 `summary` 和 `nodes`（2~6 个节点），每个节点含：',
        '`{"id":"n1","name":"节点名","roleId":"可用角色id","docKey":"kebab-case","expectedDoc":"预期文档名","reason":"推荐理由","confirmAfter":false,"dependsOn":[],"writeScope":[],"merge":false,"recommendation":{"driver":"可选","model":"可选","effort":"可选","reason":"可选"}}`。',
        '如需并行编码，请为并行节点指定互斥的 `writeScope`（文件路径前缀），并在下游汇聚节点设置 `merge: true` 与 `dependsOn`；推荐的 driver/model/effort 必须来自上方就绪目录。',
      ].join('\n'),
    ].join('\n\n---\n\n');

    const handlePlanningAbort = async (): Promise<void> => {
      // Early exit when superseded by an orchestrator.proposeBlueprint proposal!
      if (
        signal.reason === 'superseded_by_blueprint_proposal' ||
        activeRuns.get(runId)?.reason === 'superseded_by_blueprint_proposal'
      ) {
        return;
      }
      // Shutdown MUST NEVER turn an active dynamic planning run into `cancelled`! (B3-MF-25)
      const isShutdown =
        signal.reason === 'shutdown' ||
        activeRuns.get(runId)?.reason === 'shutdown' ||
        shuttingDown;
      if (isShutdown) {
        await writeQueue.enqueue(() => {
          db.prepare(
            `update workflow_instances
             set recompute_requested_seq = coalesce(recompute_requested_seq, 0) + 1, updated_at = ?
             where id = ? and status not in ('cancelled', 'passed', 'failed')`,
          ).run(nowIso(), runId);
        });
        return;
      }
      const isPause =
        signal.reason === JOB_ABORT_REASON_PAUSE ||
        activeRuns.get(runId)?.reason === 'pause';
      const now = nowIso();
      let updatedAbort = false;
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const upd = db
            .prepare(
              `update workflow_instances
               set status = ?, pause_reason = ?, paused_at = ?,
                   decision_version = decision_version + 1, updated_at = ?
               where id = ?
                 and blueprint_status = 'planning'
                 and planning_generation = ?
                 and status not in ('cancelled', 'passed', 'failed')
                 and (? = 'cancelled' or coalesce(pause_reason, '') != 'budget_exceeded')`,
            )
            .run(
              isPause ? 'paused' : 'cancelled',
              isPause ? 'user_pause' : null,
              isPause ? now : null,
              now,
              runId,
              myPlanGen,
              isPause ? 'paused' : 'cancelled',
            );
          updatedAbort = upd.changes === 1;
          if (updatedAbort && !isPause) {
            closeOpenQuestionsInTx(runId, now);
          }
        });
        tx.immediate();
      });
      if (updatedAbort) {
        await emitEvent(sessionId, 'workflow/status', {
          runId,
          status: isPause ? 'paused' : 'cancelled',
        });
      }
    };

    let lastError = '编排者未返回合法蓝图 JSON';
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (signal.aborted) {
        await handlePlanningAbort();
        return;
      }
      // R15-10 / R16-05: Prepare disk artifacts FIRST (zero DB/budget side effect), then serialize
      // budget reservation (with atomic `preAdmitCheck`) + planning attempt insert inside Layer 1
      // project lifecycle lock, and re-verify synchronously RIGHT BEFORE invoking Provider!
      const isPlanningStillAdmitted = (): boolean => {
        if (signal.aborted) return false;
        const wfPlanGuard = db
          .prepare(
            `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason,
                    blueprint_status, planning_generation
             from workflow_instances where id = ?`,
          )
          .get(runId) as
          | {
              status: string;
              pause_reason: string | null;
              user_pause_active: number | null;
              budget_stop_active: number | null;
              quarantine_reason: string | null;
              blueprint_status: string | null;
              planning_generation: number | null;
            }
          | undefined;
        return Boolean(
          wfPlanGuard &&
            wfPlanGuard.status === 'running' &&
            Number(wfPlanGuard.user_pause_active ?? 0) === 0 &&
            Number(wfPlanGuard.budget_stop_active ?? 0) === 0 &&
            wfPlanGuard.quarantine_reason === null &&
            wfPlanGuard.pause_reason !== 'user_pause' &&
            wfPlanGuard.pause_reason !== 'budget_exceeded' &&
            wfPlanGuard.blueprint_status === 'planning' &&
            Number(wfPlanGuard.planning_generation ?? 0) === myPlanGen,
        );
      };
      if (!isPlanningStillAdmitted()) {
        if (signal.aborted || shuttingDown) {
          await handlePlanningAbort();
        }
        return;
      }

      const planAttemptId = `att_${randomUUID()}`;
      const planInvocationId = `plan:${planAttemptId}`;
      const attemptPrompt =
        attempt === 1
          ? basePrompt
          : `${basePrompt}\n\n# 上次输出校验失败（请修正并仅输出合法 JSON）\n${lastError}`;
      const planNodeId = `plan-attempt-${attempt}`;
      const planStartedAt = nowIso();
      const planStartMs = Date.now();
      const outputDir = resolveSafeTekonPath(repoPath, `.tekon/runs/${runId}/${planNodeId}`);
      mkdirSync(outputDir, { recursive: true });
      const planArtifacts = persistAttemptArtifacts({
        runId,
        attemptId: planAttemptId,
        prompt: attemptPrompt,
        contextManifest: {
          runId,
          kind: 'planning',
          attempt,
          roleId: orchRoleId,
          driver: resolved.snapshot.driver,
          model: resolved.snapshot.model,
          effort: resolved.snapshot.effort,
          attachmentIds: attachmentDocs.map((d) => d.id),
          extraInstruction: extraInstruction ?? null,
        },
      });
      const planOverrides = normalizeProviderOverrides(
        resolved.snapshot.model,
        resolved.snapshot.effort,
      );

      // R17-05 / R17-06 / R18-06: Serialize final admission, budget reservation, attempt insert, AND synchronous
      // Provider launch initiation (`adapter.runAgent(...)`, NOT awaited inside the lock!) inside Layer 1
      // project lifecycle lock, PLUS provide `runWithLaunchBarrier` so adapters with async preflight
      // (e.g. `dsh-headless-adapter`'s capability probe) re-acquire the Layer 1 lock right at the irrevocable
      // `gateway.run(...)` boundary before spawning any command!
      let planReservationId: string | null = null;
      let planBudgetTrip: { dimension: string; limit: number; current: number; projected: number; reason: string; trippedAt: string } | null = null;
      let planRunPromise: ReturnType<typeof adapter.runAgent> | null = null;
      let insideInitialPlanLock = false;
      let planLaunchBarrierDenied = false;
      // Capture AsyncLocalStorage snapshot OUTSIDE the initial Layer 1 lock so an adapter that yields
      // across async preflight (e.g. DSH capability gate) can cleanly re-acquire Layer 1 lock via
      // `runWithLaunchBarrier` without inheriting a stale re-entrancy marker from the exited outer lock!
      const runOutsideInitialPlanLock = AsyncLocalStorage.snapshot();
      await withProjectLifecycleLock(repoPath, async () => {
        if (!isPlanningStillAdmitted()) return;
        let planBudgetRes: ReturnType<typeof reserveRunBudgetSlot>;
        try {
          planBudgetRes = reserveRunBudgetSlot(db, {
            runId,
            kind: 'planning',
            invocationId: planInvocationId,
            attemptUnits: 1,
            fanoutSlots: 1,
            maxCallTokens: resolved.snapshot.driver === 'mock' ? 100 : null,
            maxCallCostUsd: resolved.snapshot.driver === 'mock' ? 0.0001 : null,
            driver: resolved.snapshot.driver,
            model: resolved.snapshot.model,
            preAdmitCheck: () => {
              if (!isPlanningStillAdmitted()) {
                throw new Error('PLANNING_ADMISSION_REVOKED');
              }
            },
          });
        } catch (admitErr) {
          if (admitErr instanceof Error && admitErr.message === 'PLANNING_ADMISSION_REVOKED') {
            return;
          }
          throw admitErr;
        }
        if (!planBudgetRes.allowed) {
          planBudgetTrip = planBudgetRes.trip;
          return;
        }
        planReservationId = planBudgetRes.reservationId;
        try {
          await writeQueue.enqueue(() => {
            db.prepare(
              `insert into execution_attempts (
                 id, run_id, node_id, kind, role_id, attempt_generation, status,
                 driver, model, effort, prompt_path, prompt_sha256,
                 context_manifest_path, context_manifest_sha256, started_at
               ) values (?, ?, null, 'planning', ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              planAttemptId,
              runId,
              orchRoleId,
              attempt,
              resolved.snapshot.driver,
              resolved.snapshot.model,
              resolved.snapshot.effort,
              planArtifacts.promptPath,
              planArtifacts.promptSha256,
              planArtifacts.contextManifestPath,
              planArtifacts.contextManifestSha256,
              planStartedAt,
            );
          });
          // Final synchronous check INSIDE the Layer 1 lock right before initiating `adapter.runAgent`!
          if (!isPlanningStillAdmitted()) {
            releaseRunBudgetReservation(db, planReservationId);
            await writeQueue.enqueue(() => {
              db.prepare(
                `update execution_attempts set status = 'cancelled', completed_at = ? where id = ? and status = 'running'`,
              ).run(nowIso(), planAttemptId);
            });
            return;
          }
          insideInitialPlanLock = true;
          try {
            // Initiate Provider execution inside the lock (lock releases immediately upon Promise creation!)
            planRunPromise = adapter.runAgent({
              roleConfig: { role: orchRoleId, name: resolved.snapshot.name },
              prompt: attemptPrompt,
              worktreeLease: {
                id: `lease_${runId}_${planNodeId}`,
                runId,
                nodeId: planNodeId,
                role: orchRoleId,
                repoPath,
                worktreePath: repoPath,
                branchName: 'read-only',
                createdAt: planStartedAt,
              },
              outputDir,
              commandPolicy: defaultCommandPolicy(repoPath),
              runContext: {
                runId,
                nodeId: planNodeId,
                projectId: basename(repoPath) || 'default',
                repoPath,
                dataDir: join(repoPath, '.tekon'),
              },
              signal,
              ...(planOverrides ? { providerOverrides: planOverrides } : {}),
              allowGeneralFallback: true,
              readOnlyWorkspace: true,
              runWithLaunchBarrier: async (launch) => {
                if (insideInitialPlanLock) {
                  if (!isPlanningStillAdmitted()) {
                    planLaunchBarrierDenied = true;
                    return { admitted: false as const };
                  }
                  return { admitted: true as const, result: launch() };
                }
                // Adapter yielded for async preflight (e.g. DSH capability gate): re-acquire Layer 1 lock
                // from the outer ALS snapshot right at the irrevocable command launch boundary!
                return runOutsideInitialPlanLock(() =>
                  withProjectLifecycleLock(repoPath, async () => {
                    if (!isPlanningStillAdmitted()) {
                      planLaunchBarrierDenied = true;
                      return { admitted: false as const };
                    }
                    return { admitted: true as const, result: launch() };
                  }),
                );
              },
            });
            // Prevent unhandled rejection if lock cleanup throws before `await planRunPromise`
            planRunPromise.catch(() => {});
          } finally {
            insideInitialPlanLock = false;
          }
        } catch (prepErr) {
          releaseRunBudgetReservation(db, planReservationId);
          throw prepErr;
        }
      });
      if (planBudgetTrip) {
        await recordAudit(runId, 'workbench.budget.tripped', { ...(planBudgetTrip as Record<string, unknown>) });
        await emitWorkbenchBudgetTripStatus(sessionId, runId);
        return;
      }
      if (!planRunPromise) {
        // R17-06: Preserve shutdown `recompute_requested_seq` and abort semantics on EVERY early exit!
        if (signal.aborted || shuttingDown) {
          await handlePlanningAbort();
        }
        return;
      }

      let res: Awaited<ReturnType<typeof adapter.runAgent>>;
      try {
        res = await (planRunPromise as ReturnType<typeof adapter.runAgent>);
      } catch (err) {
        if (planLaunchBarrierDenied) {
          if (planReservationId) releaseRunBudgetReservation(db, planReservationId);
          await writeQueue.enqueue(() => {
            db.prepare(
              `update execution_attempts set status = 'cancelled', completed_at = ? where id = ? and status = 'running'`,
            ).run(nowIso(), planAttemptId);
          });
          if (signal.aborted || shuttingDown) {
            await handlePlanningAbort();
          }
          return;
        }
        const caughtPlanUsage = extractTokenUsageFromError(err);
        settleRunBudgetEvent(db, {
          runId,
          idempotencyKey: `planning:${planAttemptId}:failed`,
          source: 'planning',
          invocationId: planInvocationId,
          reservationId: planReservationId,
          attemptUnits: 1,
          usage: caughtPlanUsage
            ? {
                inputTokens: caughtPlanUsage.inputTokens!,
                outputTokens: caughtPlanUsage.outputTokens!,
                cachedTokens: caughtPlanUsage.cachedInputTokens ?? null,
                cacheWriteTokens: caughtPlanUsage.cacheWriteTokens ?? null,
                costUsd: caughtPlanUsage.costUsd ?? null,
                driver: resolved.snapshot.driver,
                model: resolved.snapshot.model ?? null,
              }
            : null,
        });
        const msg = err instanceof Error ? err.message : String(err);
        await writeQueue.enqueue(() => {
          db.prepare(
            `update execution_attempts set status = 'failed', duration_ms = ?, error_message = ?, completed_at = ? where id = ?`,
          ).run(Date.now() - planStartMs, msg, nowIso(), planAttemptId);
        });
        if (signal.aborted || !isPlanningStillAdmitted()) {
          if (signal.aborted || shuttingDown) {
            await handlePlanningAbort();
          }
          return;
        }
        lastError = msg;
        continue;
      }

      if (planLaunchBarrierDenied) {
        // R18-06: Command was blocked at the post-preflight launch barrier (0 provider invocations):
        // release budget reservation (0 settled attempts) and mark attempt cancelled cleanly!
        if (planReservationId) releaseRunBudgetReservation(db, planReservationId);
        await writeQueue.enqueue(() => {
          db.prepare(
            `update execution_attempts set status = 'cancelled', completed_at = ? where id = ? and status = 'running'`,
          ).run(nowIso(), planAttemptId);
        });
        if (signal.aborted || shuttingDown) {
          await handlePlanningAbort();
        }
        return;
      }

      const planDurationMs = res.durationMs ?? Date.now() - planStartMs;
      const planFinishedAt = nowIso();
      const pu = res.tokenUsage;
      const planSettled = settleRunBudgetEvent(db, {
        runId,
        idempotencyKey: `planning:${planAttemptId}:done`,
        source: 'planning',
        invocationId: planInvocationId,
        reservationId: planReservationId,
        attemptUnits: 1,
        usage:
          pu &&
          typeof pu.inputTokens === 'number' &&
          typeof pu.outputTokens === 'number'
            ? {
                inputTokens: pu.inputTokens,
                cachedTokens: pu.cachedInputTokens,
                cacheWriteTokens: pu.cacheWriteTokens,
                outputTokens: pu.outputTokens,
                costUsd: pu.costUsd ?? null,
                driver: resolved.snapshot.driver,
                model: resolved.snapshot.model,
              }
            : null,
      });
      if (planSettled.tripped && planSettled.trip) {
        await recordAudit(runId, 'workbench.budget.tripped', { ...planSettled.trip });
        await emitWorkbenchBudgetTripStatus(sessionId, runId);
        return;
      }
      await writeQueue.enqueue(() => {
        db.prepare(
          `insert into provider_invocations (
             id, attempt_id, run_id, node_id, driver, model, effort,
             returned_thread_id, exit_code, timed_out, cancelled,
             stdout_path, stderr_path, input_tokens, cached_input_tokens,
             cache_write_tokens, output_tokens, total_input_tokens,
             cache_reuse_percent, cost_usd, duration_ms, created_at
           ) values (?, ?, ?, null, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          `inv_${randomUUID()}`,
          planAttemptId,
          runId,
          resolved.snapshot.driver,
          resolved.snapshot.model,
          resolved.snapshot.effort,
          res.providerThreadId ?? null,
          res.exitCode ?? null,
          res.timedOut ? 1 : 0,
          res.cancelled || signal.aborted ? 1 : 0,
          res.outputFiles?.[0] ?? null,
          res.outputFiles?.[1] ?? null,
          pu?.inputTokens ?? null,
          pu?.cachedInputTokens ?? null,
          pu?.cacheWriteTokens ?? null,
          pu?.outputTokens ?? null,
          pu?.totalInputTokens ?? pu?.inputTokens ?? null,
          pu?.cacheReusePercent ?? null,
          pu?.costUsd ?? null,
          planDurationMs,
          planFinishedAt,
        );
      });

      if (signal.aborted || res.cancelled) {
        await writeQueue.enqueue(() => {
          db.prepare(
            `update execution_attempts set status = 'cancelled', duration_ms = ?, completed_at = ? where id = ?`,
          ).run(planDurationMs, planFinishedAt, planAttemptId);
        });
        await handlePlanningAbort();
        return;
      }

      if (res.exitCode !== 0 || res.timedOut) {
        lastError = res.diagnostic?.message ?? '编排者执行超时或异常退出';
        await writeQueue.enqueue(() => {
          db.prepare(
            `update execution_attempts set status = 'failed', duration_ms = ?, error_message = ?, completed_at = ? where id = ?`,
          ).run(planDurationMs, lastError, planFinishedAt, planAttemptId);
        });
        continue;
      }

      const rawText = (res.assistantText ?? res.handoffBrief ?? '').trim();
      const jsonMatch = rawText.match(/\{[\s\S]*\}/u);
      if (!jsonMatch) {
        lastError = '输出中未找到 JSON 对象';
        await writeQueue.enqueue(() => {
          db.prepare(
            `update execution_attempts set status = 'failed', duration_ms = ?, error_message = ?, completed_at = ? where id = ?`,
          ).run(planDurationMs, lastError, planFinishedAt, planAttemptId);
        });
        continue;
      }
      try {
        const parsed = dynamicBlueprintSchema.parse(JSON.parse(jsonMatch[0]));
        const invalidRole = parsed.nodes.find((n) => !roleIds.has(n.roleId));
        if (invalidRole) {
          lastError = `引用了不存在的角色 '${invalidRole.roleId}'`;
          await writeQueue.enqueue(() => {
            db.prepare(
              `update execution_attempts set status = 'failed', duration_ms = ?, error_message = ?, completed_at = ? where id = ?`,
            ).run(planDurationMs, lastError, planFinishedAt, planAttemptId);
          });
          continue;
        }
        const bp: DynamicBlueprint = {
          summary: parsed.summary,
          nodes: parsed.nodes.map((n, idx) => ({
            ...n,
            id: n.id || `n${idx + 1}`,
            docKey: n.docKey || `step-${idx + 1}`,
          })),
        };
        let reviewUpdated = false;
        let bpVersion = 0;
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            db.prepare(
              `update execution_attempts
               set status = 'passed', input_tokens = ?, cached_input_tokens = ?,
                   cache_write_tokens = ?, output_tokens = ?, total_input_tokens = ?,
                   cache_reuse_percent = ?, cost_usd = ?, duration_ms = ?, completed_at = ?
               where id = ?`,
            ).run(
              pu?.inputTokens ?? null,
              pu?.cachedInputTokens ?? null,
              pu?.cacheWriteTokens ?? null,
              pu?.outputTokens ?? null,
              pu?.totalInputTokens ?? pu?.inputTokens ?? null,
              pu?.cacheReusePercent ?? null,
              pu?.costUsd ?? null,
              planDurationMs,
              planFinishedAt,
              planAttemptId,
            );
            // Atomic planning_generation fence: preserves cancel/terminal/budget/quarantine/user_pause guards
            // while allowing orthogonal awaiting_human_answer to coexist without losing planned blueprint!
            const info = db
              .prepare(
                `update workflow_instances
                 set status = 'paused',
                     pause_reason = 'blueprint_review',
                     decision_version = decision_version + 1,
                     recompute_handled_seq = coalesce(recompute_requested_seq, 0),
                     blueprint_status = 'review',
                     blueprint_json = ?,
                     blueprint_origin_principal_id = null,
                     blueprint_origin_source = ?,
                     paused_at = coalesce(paused_at, ?),
                     updated_at = ?
                 where id = ?
                   and blueprint_status = 'planning'
                   and planning_generation = ?
                   and status not in ('cancelled', 'passed', 'failed')
                   and coalesce(user_pause_active, 0) = 0
                   and coalesce(budget_stop_active, 0) = 0
                   and quarantine_reason is null
                   and coalesce(pause_reason, '') != 'budget_exceeded'`,
              )
              .run(
                JSON.stringify(bp),
                extraInstruction ? 'replan' : 'planner',
                nowIso(),
                nowIso(),
                runId,
                myPlanGen,
              );
            if (info.changes === 1) {
              bpVersion = recordBlueprintVersionSync({
                runId,
                source: extraInstruction ? 'replan' : 'planner',
                blueprint: bp,
                note: extraInstruction,
                attemptId: planAttemptId,
                probeCatalogSha256,
                probeCatalogJson,
              });
              const derivedBp = deriveRunDecisionFactsInTx(runId);
              db.prepare(
                `update workflow_instances set status = ?, pause_reason = ?, updated_at = ? where id = ?`,
              ).run(derivedBp.status, derivedBp.pauseReason, nowIso(), runId);
              reviewUpdated = true;
            }
          });
          tx.immediate();
        });
        if (reviewUpdated) {
          await recordAudit(runId, 'workbench.blueprint.planned', {
            attemptId: planAttemptId,
            version: bpVersion,
            nodeCount: bp.nodes.length,
            summary: bp.summary ?? null,
          });
          await emitEvent(sessionId, 'blueprint/updated', {
            runId,
            blueprintStatus: 'review',
            nodeCount: bp.nodes.length,
          });
        }
        return;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        await writeQueue.enqueue(() => {
          db.prepare(
            `update execution_attempts set status = 'failed', duration_ms = ?, error_message = ?, completed_at = ? where id = ?`,
          ).run(planDurationMs, lastError, nowIso(), planAttemptId);
        });
      }
    }

    const failedBp: DynamicBlueprint = { nodes: [], error: lastError };
    let failedUpdated = false;
    await writeQueue.enqueue(() => {
      const tx = db.transaction(() => {
        const failAt = nowIso();
        const info = db
          .prepare(
            `update workflow_instances
             set status = 'failed', pause_reason = null, blueprint_status = 'failed', blueprint_json = ?, updated_at = ?
             where id = ?
               and blueprint_status = 'planning'
               and planning_generation = ?
               and status not in ('cancelled', 'passed', 'failed')
               and coalesce(user_pause_active, 0) = 0
               and coalesce(budget_stop_active, 0) = 0
               and quarantine_reason is null
               and coalesce(pause_reason, '') != 'budget_exceeded'`,
          )
          .run(JSON.stringify(failedBp), failAt, runId, myPlanGen);
        failedUpdated = info.changes === 1;
        if (failedUpdated) {
          closeOpenQuestionsInTx(runId, failAt);
        }
      });
      tx.immediate();
    });
    if (failedUpdated) {
      await emitEvent(sessionId, 'blueprint/updated', {
        runId,
        blueprintStatus: 'failed',
        error: lastError,
      });
    }
  }

  type MaterializableNodeInput = {
    id: string;
    name: string;
    roleId: Role;
    workspace?: NodeWorkspace;
    contextMode?: NodeContextMode;
    docKey?: string;
    expectedDoc?: string;
    confirmAfter?: boolean;
    overrideDriver?: string;
    overrideModel?: string;
    overrideEffort?: string;
    overridePrompt?: string;
    executionTarget?: NodeExecutionTarget;
    requires?: string[];
    dependsOn?: string[];
    writeScope?: string[];
    merge?: boolean;
    fallbackPolicy?: FallbackPolicy;
    recommendation?: NodeRecommendation;
  };

  type PreparedNodeSpec = {
    node: MaterializableNodeInput;
    frozen: FrozenRoleSnapshot;
  };

  async function resolveNodesForRun(
    nodesInput: MaterializableNodeInput[],
  ): Promise<{ blockers: PreflightBlocker[]; prepared: PreparedNodeSpec[] }> {
    assertAllProjectRolesSafe(repoPath);
    const blockers: PreflightBlocker[] = [];
    const prepared: PreparedNodeSpec[] = [];

    const hasExplicitDag = nodesInput.some(
      (n) => n.dependsOn !== undefined || n.writeScope?.length || n.merge,
    );
    if (hasExplicitDag) {
      const dagDescriptors = nodesInput.map((n, idx) => ({
        id: n.id,
        workspace: (n.workspace ?? (n.roleId === 'coder' ? 'worktree' : 'none')) as
          | 'worktree'
          | 'in-place'
          | 'none',
        dependencies:
          n.dependsOn !== undefined
            ? n.dependsOn
            : idx > 0
              ? [nodesInput[idx - 1]!.id]
              : [],
        writeScope: n.writeScope,
        merge: n.merge,
      }));
      const dagCheck = validateWorkflowDag(dagDescriptors);
      if (!dagCheck.valid) {
        throw new Error(
          `DAG_INVALID: ${dagCheck.errors.map((e) => `${e.code}: ${e.message}`).join('；')}`,
        );
      }
    }

    for (const n of nodesInput) {
      const res = await resolveRoleExecutionSpec(n.roleId, {
        driver: n.overrideDriver,
        model: n.overrideModel,
        effort: n.overrideEffort,
        executionTarget: n.executionTarget,
        workspace: n.workspace,
        fallbackPolicy: n.fallbackPolicy,
        recommendation: n.recommendation,
        placement: (n as { placement?: NodePlacement }).placement,
        requires: n.requires,
      });
      if (!res.ok) {
        blockers.push({
          nodeId: n.id,
          nodeName: n.name,
          ...res.blocker,
        });
      } else {
        prepared.push({ node: n, frozen: res.snapshot });
      }
    }

    return { blockers, prepared };
  }

  function insertPreparedNodesSync(
    runId: string,
    phaseId: string,
    prepared: PreparedNodeSpec[],
    now: string,
  ): void {
    db.prepare(`delete from nodes where run_id = ?`).run(runId);
    const stmt = db.prepare(
      `insert into nodes (
         id, run_id, phase_id, role, status, prompt, workspace, inputs, outputs,
         gates, dependencies, node_order, name, resolved_driver, resolved_model,
         resolved_effort, frozen_role_json, context_mode, doc_key, expected_doc,
         confirm_after, attempt_generation, rework_count,
         execution_target, requires_capabilities,
         write_scope_json, is_merge_node, override_driver, fallback_policy,
         placement_json, is_parallel_writable, write_scope_sha256,
         created_at, updated_at
       ) values (
         ?, ?, ?, ?, 'pending', ?, ?, '[]', '[]',
         '[]', ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?,
         ?, 1, 0,
         ?, ?,
         ?, ?, ?, ?,
         ?, ?, ?,
         ?, ?
       )`,
    );
    // Compute true DAG concurrency for `is_parallel_writable` via reachability (only writable nodes
    // that have at least one non-ancestor/non-descendant writable sibling! Closes B-MF-19!)
    const resolvedDepsMap = new Map<string, string[]>();
    const nodeWsMap = new Map<string, NodeWorkspace>();
    for (let i = 0; i < prepared.length; i += 1) {
      const { node } = prepared[i]!;
      const deps =
        node.dependsOn !== undefined
          ? node.dependsOn
          : i > 0
            ? [prepared[i - 1]!.node.id]
            : [];
      resolvedDepsMap.set(node.id, deps);
      nodeWsMap.set(node.id, node.workspace ?? (node.roleId === 'coder' ? 'worktree' : 'none'));
    }
    const ancestorsOf = new Map<string, Set<string>>();
    for (const { node } of prepared) {
      const anc = new Set<string>();
      const q = [...(resolvedDepsMap.get(node.id) ?? [])];
      while (q.length > 0) {
        const cur = q.shift()!;
        if (anc.has(cur)) continue;
        anc.add(cur);
        for (const p of resolvedDepsMap.get(cur) ?? []) q.push(p);
      }
      ancestorsOf.set(node.id, anc);
    }
    const writableNonMergeIds = prepared
      .filter(({ node }) => nodeWsMap.get(node.id) === 'worktree' && !node.merge)
      .map(({ node }) => node.id);
    const parallelWritableSet = new Set<string>();
    for (const a of writableNonMergeIds) {
      for (const b of writableNonMergeIds) {
        if (a === b) continue;
        if (!ancestorsOf.get(a)!.has(b) && !ancestorsOf.get(b)!.has(a)) {
          parallelWritableSet.add(a);
          break;
        }
      }
    }
    for (let i = 0; i < prepared.length; i += 1) {
      const { node, frozen } = prepared[i]!;
      const deps = resolvedDepsMap.get(node.id) ?? [];
      const ws: NodeWorkspace = nodeWsMap.get(node.id) ?? 'none';
      const execTarget: NodeExecutionTarget =
        node.executionTarget ?? frozen.executionTarget ?? 'local';
      const nodePlacement = (node as { placement?: NodePlacement }).placement ?? frozen.placement ?? null;
      const writeScopeArr = node.writeScope ?? [];
      const isParallelWritable = parallelWritableSet.has(node.id) ? 1 : 0;
      const writeScopeSha256 =
        writeScopeArr.length > 0
          ? createHash('sha256').update(JSON.stringify([...writeScopeArr].sort())).digest('hex')
          : null;
      stmt.run(
        node.id,
        runId,
        phaseId,
        node.roleId,
        node.overridePrompt?.trim() || null,
        ws,
        JSON.stringify(deps),
        i,
        node.name,
        frozen.driver,
        frozen.model,
        frozen.effort,
        JSON.stringify(frozen),
        node.contextMode ?? (frozen.isolated ? 'isolated' : 'auto'),
        node.docKey ?? null,
        node.expectedDoc ?? null,
        node.confirmAfter ? 1 : 0,
        execTarget,
        JSON.stringify(node.requires ?? []),
        JSON.stringify(writeScopeArr),
        node.merge ? 1 : 0,
        node.overrideDriver ?? null,
        node.fallbackPolicy ?? frozen.fallbackPolicy ?? null,
        nodePlacement ? JSON.stringify(nodePlacement) : null,
        isParallelWritable,
        writeScopeSha256,
        now,
        now,
      );
    }
  }

  function applyPreparedNodesPreservingProtectedSync(
    runId: string,
    phaseId: string,
    prepared: PreparedNodeSpec[],
    now: string,
  ): { preservedIds: string[]; replacedIds: string[] } {
    const existingRows = db
      .prepare(
        `select id, status, pause_reason, active_owner_kind, active_worker_job_id, pending_writeback_job_id
         from nodes where run_id = ?`,
      )
      .all(runId) as Array<{
      id: string;
      status: string;
      pause_reason: string | null;
      active_owner_kind: string | null;
      active_worker_job_id: string | null;
      pending_writeback_job_id: string | null;
    }>;

    const protectedNodeIds = new Set<string>();
    const removableNodeIds: string[] = [];
    for (const r of existingRows) {
      const isProt = isPersistedNodeProtected({
        id: r.id,
        blueprintNodeId: toLogicalBlueprintNodeId(runId, r.id),
        status: r.status,
        pauseReason: r.pause_reason,
        active: Boolean(
          r.active_owner_kind !== null ||
            r.active_worker_job_id !== null ||
            r.pending_writeback_job_id !== null,
        ),
      });
      if (isProt) {
        protectedNodeIds.add(r.id);
      } else {
        removableNodeIds.push(r.id);
      }
    }

    if (protectedNodeIds.size === 0) {
      insertPreparedNodesSync(runId, phaseId, prepared, now);
      return {
        preservedIds: [],
        replacedIds: prepared.map((p) => p.node.id),
      };
    }

    const deleteNodeStmt = db.prepare(`delete from nodes where run_id = ? and id = ?`);
    for (const rid of removableNodeIds) {
      deleteNodeStmt.run(runId, rid);
    }

    const resolvedDepsMap = new Map<string, string[]>();
    const nodeWsMap = new Map<string, NodeWorkspace>();
    for (let i = 0; i < prepared.length; i += 1) {
      const { node } = prepared[i]!;
      const deps =
        node.dependsOn !== undefined
          ? node.dependsOn
          : i > 0
            ? [prepared[i - 1]!.node.id]
            : [];
      resolvedDepsMap.set(node.id, deps);
      nodeWsMap.set(node.id, node.workspace ?? (node.roleId === 'coder' ? 'worktree' : 'none'));
    }
    const ancestorsOf = new Map<string, Set<string>>();
    for (const { node } of prepared) {
      const anc = new Set<string>();
      const q = [...(resolvedDepsMap.get(node.id) ?? [])];
      while (q.length > 0) {
        const cur = q.shift()!;
        if (anc.has(cur)) continue;
        anc.add(cur);
        for (const p of resolvedDepsMap.get(cur) ?? []) q.push(p);
      }
      ancestorsOf.set(node.id, anc);
    }
    const writableNonMergeIds = prepared
      .filter(({ node }) => nodeWsMap.get(node.id) === 'worktree' && !node.merge)
      .map(({ node }) => node.id);
    const parallelWritableSet = new Set<string>();
    for (const a of writableNonMergeIds) {
      for (const b of writableNonMergeIds) {
        if (a === b) continue;
        if (!ancestorsOf.get(a)!.has(b) && !ancestorsOf.get(b)!.has(a)) {
          parallelWritableSet.add(a);
          break;
        }
      }
    }

    const insertStmt = db.prepare(
      `insert into nodes (
         id, run_id, phase_id, role, status, prompt, workspace, inputs, outputs,
         gates, dependencies, node_order, name, resolved_driver, resolved_model,
         resolved_effort, frozen_role_json, context_mode, doc_key, expected_doc,
         confirm_after, attempt_generation, rework_count,
         execution_target, requires_capabilities,
         write_scope_json, is_merge_node, override_driver, fallback_policy,
         placement_json, is_parallel_writable, write_scope_sha256,
         created_at, updated_at
       ) values (
         ?, ?, ?, ?, 'pending', ?, ?, '[]', '[]',
         '[]', ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?,
         ?, 1, 0,
         ?, ?,
         ?, ?, ?, ?,
         ?, ?, ?,
         ?, ?
       )`,
    );
    const updateOrderStmt = db.prepare(
      `update nodes set node_order = ?, updated_at = ? where run_id = ? and id = ?`,
    );

    const preservedIds: string[] = [];
    const replacedIds: string[] = [];
    for (let i = 0; i < prepared.length; i += 1) {
      const { node, frozen } = prepared[i]!;
      if (protectedNodeIds.has(node.id)) {
        updateOrderStmt.run(i, now, runId, node.id);
        preservedIds.push(node.id);
        continue;
      }
      const deps = resolvedDepsMap.get(node.id) ?? [];
      const ws: NodeWorkspace = nodeWsMap.get(node.id) ?? 'none';
      const execTarget: NodeExecutionTarget =
        node.executionTarget ?? frozen.executionTarget ?? 'local';
      const nodePlacement = (node as { placement?: NodePlacement }).placement ?? frozen.placement ?? null;
      const writeScopeArr = node.writeScope ?? [];
      const isParallelWritable = parallelWritableSet.has(node.id) ? 1 : 0;
      const writeScopeSha256 =
        writeScopeArr.length > 0
          ? createHash('sha256').update(JSON.stringify([...writeScopeArr].sort())).digest('hex')
          : null;
      insertStmt.run(
        node.id,
        runId,
        phaseId,
        node.roleId,
        node.overridePrompt?.trim() || null,
        ws,
        JSON.stringify(deps),
        i,
        node.name,
        frozen.driver,
        frozen.model,
        frozen.effort,
        JSON.stringify(frozen),
        node.contextMode ?? (frozen.isolated ? 'isolated' : 'auto'),
        node.docKey ?? null,
        node.expectedDoc ?? null,
        node.confirmAfter ? 1 : 0,
        execTarget,
        JSON.stringify(node.requires ?? []),
        JSON.stringify(writeScopeArr),
        node.merge ? 1 : 0,
        node.overrideDriver ?? null,
        node.fallbackPolicy ?? frozen.fallbackPolicy ?? null,
        nodePlacement ? JSON.stringify(nodePlacement) : null,
        isParallelWritable,
        writeScopeSha256,
        now,
        now,
      );
      replacedIds.push(node.id);
    }
    return { preservedIds, replacedIds };
  }

  async function materializePreparedNodes(
    runId: string,
    phaseId: string,
    prepared: PreparedNodeSpec[],
  ): Promise<void> {
    const now = new Date().toISOString();
    await writeQueue.enqueue(() => {
      insertPreparedNodesSync(runId, phaseId, prepared, now);
    });
  }

  const inFlightReviewBatches = new Map<string, Promise<ReturnType<typeof getTaskDetail>>>();

  async function executeReworkFromNode(
    runId: string,
    targetNodeId: string,
    note: string,
    reviewBatchId?: string,
  ): Promise<ReturnType<typeof getTaskDetail>> {
    // MF-20: Synchronous single-flight gate per reviewBatchId BEFORE any `await` so concurrent
    // same-key requests on an unclaimed batch share one execution (zero duplicate feedback/archive/reset)!
    if (reviewBatchId) {
      const existingFlight = inFlightReviewBatches.get(reviewBatchId);
      if (existingFlight) {
        return existingFlight;
      }
      const alreadyApplied = db
        .prepare(
          'select triggered_attempt_generation from diff_review_batches where id = ?',
        )
        .get(reviewBatchId) as { triggered_attempt_generation: number | null } | undefined;
      if (alreadyApplied && alreadyApplied.triggered_attempt_generation !== null) {
        return getTaskDetail(runId);
      }
    }

    const runPromise = (async () => {
      assertNotActivelyRunning(runId);
      const feedback = note.trim();
      if (!feedback) {
        throw new Error('REWORK_NOTE_REQUIRED: 请填写打回修改意见。');
      }
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      if (task.status === 'cancelled' || task.status === 'passed') {
        throw new Error(`TASK_TERMINAL: 任务处于终态 '${task.status}'，不可发起返工。`);
      }
      const targetIdx = task.nodes.findIndex((n) => n.id === targetNodeId);
      if (targetIdx < 0) {
        throw new Error(`NODE_NOT_FOUND: 打回目标节点 '${targetNodeId}' 不存在。`);
      }
      // Reject concurrent rework while a remote writeback landing holds project lock
      const lockedWritebackNode = db
        .prepare(
          `select id, pending_writeback_job_id from nodes
           where run_id = ? and pending_writeback_job_id is not null limit 1`,
        )
        .get(runId) as { id: string; pending_writeback_job_id: string } | undefined;
      if (lockedWritebackNode) {
        throw new Error(
          `WRITEBACK_COMMIT_PENDING: 节点 '${lockedWritebackNode.id}' 正在执行远端代码回写提交 (${lockedWritebackNode.pending_writeback_job_id})，暂不可发起返工。`,
        );
      }
      // MF-17: Never allow reworkFromNode to bypass an active merge_conflict (protects human conflict resolution worktree!)
      if (task.status === 'paused' && task.pauseReason === 'merge_conflict') {
        throw new Error(
          'MERGE_CONFLICT_PENDING: 当前任务存在待处理的合并冲突，禁止通过返工绕过冲突恢复流程。',
        );
      }
      // MF-18: Prevent reworkFromNode from bypassing an unapproved confirm_checkpoint!
      if (task.status === 'paused' && task.pauseReason === 'confirm_checkpoint') {
        const curIdx = task.nodes.findIndex((n) => n.id === task.currentNodeId);
        if (curIdx >= 0 && targetIdx > curIdx) {
          throw new Error(
            'CHECKPOINT_APPROVAL_REQUIRED: 当前存在未审批的人工确认点，禁止跳过确认点直接返工下游节点。',
          );
        }
      }

      // Archive existing docs before rework so old versions stay inspectable
      for (const doc of task.documents) {
        if (doc.source === 'artifact') {
          try {
            const { content } = contextManager.getDocumentContent(runId, doc.id);
            await contextManager.recordArchive({
              runId,
              nodeId: doc.nodeId,
              kind: 'doc_snapshot',
              title: `${doc.title} v${doc.version} 快照`,
              summary: `返工前归档 · ${doc.summary}`,
              content,
            });
          } catch {
            // ignore missing doc file
          }
        }
      }

      const now = new Date().toISOString();
      const reworkFeedbackContent = `打回目标「${task.nodes[targetIdx]!.name}」：${feedback}`;
      // Compute full pollution closure: topological downstream + any node whose input_source_commit
      // was derived from a promoted reworked node's commit_sha (closes B-MF-16!)
      const downstreamIds = new Set<string>([targetNodeId]);
      const nodeMetaRows = db
        .prepare(
          `select id, commit_sha, input_source_commit, active_worker_job_id
           from nodes where run_id = ?`,
        )
        .all(runId) as Array<{
        id: string;
        commit_sha: string | null;
        input_source_commit: string | null;
        active_worker_job_id: string | null;
      }>;
      const nodeMetaById = new Map(nodeMetaRows.map((r) => [r.id, r]));
      let grew = true;
      while (grew) {
        grew = false;
        const pollutedCommits = new Set<string>();
        for (const id of downstreamIds) {
          const sha = nodeMetaById.get(id)?.commit_sha;
          if (sha) pollutedCommits.add(sha);
        }
        for (const n of task.nodes) {
          if (downstreamIds.has(n.id)) continue;
          const deps = n.dependencies ?? [];
          if (deps.some((d) => downstreamIds.has(d))) {
            downstreamIds.add(n.id);
            grew = true;
            continue;
          }
          const inSha = nodeMetaById.get(n.id)?.input_source_commit;
          if (inSha && pollutedCommits.size > 0) {
            for (const pSha of pollutedCommits) {
              if (inSha === pSha) {
                downstreamIds.add(n.id);
                grew = true;
                break;
              }
              try {
                execFileSync('git', ['merge-base', '--is-ancestor', pSha, inSha], {
                  cwd: repoPath,
                  stdio: 'ignore',
                });
                downstreamIds.add(n.id);
                grew = true;
                break;
              } catch {
                // not descended from polluted commit
              }
            }
          }
        }
      }
      const nodesToRework =
        task.nodes.some((n) => (n.dependencies?.length ?? 0) > 0)
          ? task.nodes.filter((n) => downstreamIds.has(n.id))
          : task.nodes.slice(targetIdx);

      // Verify ALL prior remote jobs (both active anchors AND historical cleared-anchor jobs!)
      // on reworked nodes have exited & settled before clearing anchors or bumping generation! (MF-03)
      if (placementHubBridge?.verifyJobAttemptsBudgetSettled) {
        const reworkNodeIdSet = new Set(nodesToRework.map((n) => n.id));
        const reworkJobIds = new Set<string>();
        for (const n of nodesToRework) {
          const activeJobId = nodeMetaById.get(n.id)?.active_worker_job_id;
          if (activeJobId) reworkJobIds.add(activeJobId);
        }
        const allRunJobsForRework = await placementHubBridge.listWorkerJobsForRun(
          placementHubBridge.projectId,
          runId,
        );
        for (const rj of allRunJobsForRework) {
          if (reworkNodeIdSet.has(rj.nodeId) && rj.payload.standaloneManual !== true) {
            reworkJobIds.add(rj.id);
          }
        }
        if (reworkJobIds.size > 0 && placementHubBridge.flushOutboxForRun) {
          await placementHubBridge.flushOutboxForRun(placementHubBridge.projectId, runId);
        }
        for (const jId of reworkJobIds) {
          const proof = await placementHubBridge.verifyJobAttemptsBudgetSettled(jId, {
            requirePhysicalExitVerified: true,
          });
          if (!proof.ok) {
            throw new Error(
              `REWORK_REMOTE_EXIT_UNVERIFIED: 返工节点关联的远端任务 (${jId}) 尚未退出或结清账务 (${proof.code}: ${proof.reason})，禁止直接清空所有权返工。`,
            );
          }
        }
      }

      let applied = true;
      let supersededCount = 0;
      let reworkDerivedStatus: WorkflowStatus = 'running';
      let unfreezeAfterRework: { freezeEpoch: number; outboxDedupKey: string } | null = null;
      const resetRoles = [...new Set(nodesToRework.map((n) => n.role))];
      const reworkGitState = await probeGitRepositoryState(commandGateway, repoPath);
      await withProjectLifecycleLock(repoPath, async () => {
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          // Atomically verify writeback lock & budget_exceeded BEFORE mutating offers, nodes, context, sessions, or workflow!
          const curWf = db
            .prepare('select status, pause_reason, quarantine_reason from workflow_instances where id = ?')
            .get(runId) as { status: string; pause_reason: string | null; quarantine_reason: string | null } | undefined;
          if (!curWf || curWf.status === 'cancelled' || curWf.status === 'passed') {
            throw new Error(
              `TASK_TERMINAL: 任务处于终态 '${curWf?.status ?? 'missing'}'，不可发起返工。`,
            );
          }
          if (curWf.quarantine_reason) {
            throw new Error(
              `RUN_QUARANTINED: 任务处于取证隔离态 (${curWf.quarantine_reason})，不可发起返工。`,
            );
          }
          if (curWf.pause_reason === 'budget_exceeded') {
            throw new Error(
              'RUN_BUDGET_EXCEEDED: 任务已触发预算熔断，请先调整预算并恢复后再发起返工。',
            );
          }
          const lockedNodeInTx = db
            .prepare(
              `select id, pending_writeback_job_id from nodes
               where run_id = ? and pending_writeback_job_id is not null limit 1`,
            )
            .get(runId) as { id: string; pending_writeback_job_id: string } | undefined;
          const lockedExtInTx = db
            .prepare(
              `select id, pending_writeback_job_id from external_tasks
               where run_id = ? and pending_writeback_job_id is not null limit 1`,
            )
            .get(runId) as { id: string; pending_writeback_job_id: string } | undefined;
          if (lockedNodeInTx || lockedExtInTx) {
            throw new Error(
              `WRITEBACK_COMMIT_PENDING: 节点 '${lockedNodeInTx?.id ?? lockedExtInTx?.id}' 正在执行远端代码回写提交，暂不可发起返工。`,
            );
          }
          // Conditionally claim THAT EXACT batch BEFORE mutating node generations or decision_version!
          if (reviewBatchId) {
            const curTargetRow = db
              .prepare(`select attempt_generation from nodes where id = ?`)
              .get(targetNodeId) as { attempt_generation: number } | undefined;
            const nextGen = (curTargetRow?.attempt_generation ?? 1) + 1;
            const claimed = markDiffReviewBatchReworkApplied(db, reviewBatchId, nextGen);
            if (!claimed) {
              applied = false;
              return;
            }
          }
          // Scope external_tasks cancellation ONLY to reworked nodes (preserve independent sibling offers! Closes B-MF-16!)
          const cancelExtStmt = db.prepare(
            `update external_tasks
             set status = 'cancelled', updated_at = ?
             where run_id = ? and node_id = ? and status = 'offered' and pending_writeback_job_id is null`,
          );
          const supStmt = db.prepare(
            `update task_context_entries
             set status = 'superseded'
             where run_id = ? and node_id = ? and kind = 'handoff' and status = 'active'`,
          );
          // Roll back delivery ref & source_commit when reworking a promoted node so discarded code NEVER leaks into g2! (B5-MF-01)
          const wfBeforeRework = db
            .prepare('select source_commit, initial_base_commit from workflow_instances where id = ?')
            .get(runId) as { source_commit: string | null; initial_base_commit: string | null } | undefined;
          let reworkRollbackTarget: string | null = null;
          if (wfBeforeRework?.source_commit) {
            for (const rn of nodesToRework) {
              const rnRow = db
                .prepare('select commit_sha, input_source_commit from nodes where id = ? and run_id = ?')
                .get(rn.id, runId) as { commit_sha: string | null; input_source_commit: string | null } | undefined;
              if (rnRow?.commit_sha && rnRow.input_source_commit) {
                reworkRollbackTarget = rnRow.input_source_commit;
                break;
              }
            }
            if (!reworkRollbackTarget && nodesToRework.some((rn) => rn.commitSha === wfBeforeRework.source_commit)) {
              reworkRollbackTarget = wfBeforeRework.initial_base_commit ?? null;
            }
          }
          if (
            reworkRollbackTarget &&
            wfBeforeRework?.source_commit &&
            reworkRollbackTarget !== wfBeforeRework.source_commit
          ) {
            // Distinguish `not_git` vs `error` vs missing ref (`show-ref` exit 1): NEVER skip CAS on Git probe/exec failure! (MF-10)
            if (reworkGitState === 'error') {
              throw new TekonDomainError(
                'REWORK_DELIVERY_ROLLBACK_FAILED',
                'REWORK_DELIVERY_ROLLBACK_FAILED: 返工回退前探测 Git 仓库状态失败，拒绝跳过交付分支回退直接重置数据库。',
                409,
              );
            }
            if (reworkGitState === 'git') {
              const delivRef = `refs/heads/tekon-delivery/${runId}`;
              let delivExists = false;
              try {
                execFileSync('git', ['show-ref', '--verify', '--quiet', delivRef], {
                  cwd: repoPath,
                  stdio: 'ignore',
                });
                delivExists = true;
              } catch (refErr) {
                const status = (refErr as { status?: number } | undefined)?.status;
                if (status === 1) {
                  delivExists = false;
                } else {
                  throw new TekonDomainError(
                    'REWORK_DELIVERY_ROLLBACK_FAILED',
                    `REWORK_DELIVERY_ROLLBACK_FAILED: 返工回退校验交付分支存在性失败 (${refErr instanceof Error ? refErr.message : String(refErr)})，已中止换代。`,
                    409,
                  );
                }
              }
              if (delivExists) {
                try {
                  executeGitUpdateRefCasLocked(repoPath, {
                    ref: delivRef,
                    newOid: reworkRollbackTarget,
                    expectedOldOid: wfBeforeRework.source_commit,
                  });
                } catch (casErr) {
                  throw new TekonDomainError(
                    'REWORK_DELIVERY_ROLLBACK_FAILED',
                    `REWORK_DELIVERY_ROLLBACK_FAILED: 返工回退交付分支 CAS 失败，已中止换代以保证 Git 与数据库一致 (${casErr instanceof Error ? casErr.message : String(casErr)})。`,
                    409,
                  );
                }
              }
            }
            db.prepare('update workflow_instances set source_commit = ?, updated_at = ? where id = ?').run(
              reworkRollbackTarget,
              now,
              runId,
            );
          }

          for (const n of nodesToRework) {
            cancelExtStmt.run(now, runId, n.id);
            const nextStatus: NodeStatus =
              n.status === 'pending' ? 'pending' : 'needs-revision';
            const nReset = db
              .prepare(
                `update nodes
                 set status = ?,
                     pause_reason = null,
                     attention_message = null,
                     active_owner_kind = null,
                     active_owner_id = null,
                     active_worker_job_id = null,
                     active_worker_attempt = null,
                     resolved_worker_id = null,
                     last_consumed_worker_event_key = null,
                     last_diagnostic_code = null,
                     last_diagnostic_source = null,
                     fallback_state_json = null,
                     branch_name = null,
                     commit_sha = null,
                     effective_output_commit = null,
                     input_source_commit = null,
                     attempt_generation = attempt_generation + 1,
                     rework_count = rework_count + ?,
                     updated_at = ?
                 where id = ? and run_id = ? and attempt_generation = ?`,
              )
              .run(nextStatus, n.id === targetNodeId ? 1 : 0, now, n.id, runId, n.attemptGeneration);
            if (nReset.changes !== 1) {
              throw new Error(`CHECKPOINT_STALE: 节点 '${n.id}' 代次在返工期间已并发变更，请刷新后重试。`);
            }
            supersededCount += supStmt.run(runId, n.id).changes;
          }
          const resetRoleStmt = db.prepare(
            `update role_sessions
             set provider_thread_id = null,
                 invalidated = 1,
                 window_tokens = 0,
                 updated_at = ?
             where run_id = ? and role_id = ?`,
          );
          for (const roleId of resetRoles) {
            resetRoleStmt.run(now, runId, roleId);
          }
          // R5-02: Re-open `failed` Run before deriving residual blockers so `failed -> rework` actually resumes execution!
          if (curWf.status === 'failed') {
            db.prepare(
              `update workflow_instances
               set status = 'running', pause_reason = null, paused_at = null, updated_at = ?
               where id = ? and status = 'failed'`,
            ).run(now, runId);
          }
          // R4-02: Derive full Run state after rework resets nodes; only clear queue freeze & wake when ALL blockers are clear!
          const derivedAfterRework = deriveRunDecisionFactsInTx(runId);
          reworkDerivedStatus = derivedAfterRework.status;
          const wfUpd = db
            .prepare(
              `update workflow_instances
               set status = ?,
                   pause_reason = ?,
                   paused_at = case when ? = 'running' then null else coalesce(paused_at, ?) end,
                   decision_version = decision_version + 1,
                   recompute_requested_seq = coalesce(recompute_requested_seq, 0) + 1,
                   updated_at = ?
               where id = ? and status not in ('cancelled', 'passed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
            )
            .run(
              derivedAfterRework.status,
              derivedAfterRework.pauseReason,
              derivedAfterRework.status,
              now,
              now,
              runId,
            );
          if (wfUpd.changes !== 1) {
            throw new Error('TASK_TERMINAL: 任务状态已变更为终态或预算熔断，返工被安全中止。');
          }
          unfreezeAfterRework = finalizeUnfreezeIfRunningInTx(
            runId,
            derivedAfterRework.status,
            `rework_${targetNodeId}_${randomUUID().slice(0, 8)}`,
            now,
          );
          // Persist rework feedback inside the exact same atomic IMMEDIATE tx (R4-05)!
          db.prepare(
            `insert into task_context_entries (id, run_id, node_id, kind, content, status, attempt_generation, created_at)
             values (?, ?, ?, 'rework_feedback', ?, 'active', 1, ?)`,
          ).run(`ctx_${randomUUID()}`, runId, targetNodeId, reworkFeedbackContent, now);
        });
        tx.immediate();
      });
      });

      if (!applied) {
        return getTaskDetail(runId);
      }

      await deliverUnfreezeAfterCommit(runId, unfreezeAfterRework);

      await recordAudit(runId, 'workbench.rework.triggered', {
        targetNodeId,
        note: feedback,
        supersededCount,
        resetRoles,
        ...(reviewBatchId ? { reviewBatchId } : {}),
      });

      if (reworkDerivedStatus === 'running') {
        wakeRunExecutionInternal(runId);
      }
      return getTaskDetail(runId);
    })();

    if (reviewBatchId) {
      inFlightReviewBatches.set(reviewBatchId, runPromise);
      try {
        return await runPromise;
      } finally {
        inFlightReviewBatches.delete(reviewBatchId);
      }
    }
    return runPromise;
  }

  function buildOrchestratorRuntimeHooks(): OrchestratorRuntimeHooks {
    return {
      db,
      writeQueue,
      repoPath,
      placementHubBridge: placementHubBridge ?? undefined,
      getMaxHubConcurrency: () => Math.max(1, Math.min(8, getHubSettings().maxHubConcurrency ?? 3)),
      deriveRunDecisionFactsInTx,
      recordBlueprintVersionSync: (bpIn) =>
        recordBlueprintVersionSync({
          runId: bpIn.runId,
          source: bpIn.source,
          blueprint: bpIn.blueprint as DynamicBlueprint,
          note: bpIn.note,
        }),
      listAvailableRoleIds: () =>
        new Set(
          listRolesDetailed({
            repoPath,
            builtInRolesDir,
            builtInWorkflowsDir,
            userHome,
          }).map((r) => r.id),
        ),
      validateBlueprintInput: (raw) => {
        const parsed = dynamicBlueprintSchema.parse(raw);
        return {
          summary: parsed.summary,
          nodes: parsed.nodes.map((n, idx) => ({
            ...n,
            id: n.id || `n${idx + 1}`,
            docKey: n.docKey || `step-${idx + 1}`,
          })),
        };
      },
      resolveBlueprintNodesForEnvelope: async (runId, bp) => {
        const bpNodes = bp.nodes as unknown as DynamicBlueprintNode[];
        const bpIdMap = new Map(
          bpNodes.map((n, idx) => [
            n.id || `n${idx + 1}`,
            `${runId}_${n.id || `n${idx + 1}`}`,
          ]),
        );
        const { blockers, prepared } = await resolveNodesForRun(
          bpNodes.map((n, idx) => ({
            id: `${runId}_${n.id || `n${idx + 1}`}`,
            name: n.name,
            roleId: n.roleId,
            contextMode: n.contextMode,
            docKey: n.docKey,
            expectedDoc: n.expectedDoc,
            confirmAfter: n.confirmAfter,
            overrideDriver: n.overrideDriver,
            overrideModel: n.overrideModel,
            overrideEffort: n.overrideEffort,
            executionTarget: n.executionTarget,
            requires: n.requires,
            ...(n.dependsOn !== undefined
              ? {
                  dependsOn: n.dependsOn.map(
                    (d) => bpIdMap.get(d) ?? `${runId}_${d}`,
                  ),
                }
              : {}),
            ...(n.writeScope?.length ? { writeScope: n.writeScope } : {}),
            ...(n.merge !== undefined ? { merge: n.merge } : {}),
            ...(n.fallbackPolicy ? { fallbackPolicy: n.fallbackPolicy } : {}),
            ...(n.placement ? { placement: n.placement } : {}),
            ...(n.recommendation ? { recommendation: n.recommendation } : {}),
          })),
        );
        const envelopeNodes: EnvelopeNodeSpec[] = prepared.map((p, idx) => {
          const logicalId = toLogicalBlueprintNodeId(runId, p.node.id);
          const rawDeps =
            p.node.dependsOn !== undefined
              ? p.node.dependsOn.map((d) => toLogicalBlueprintNodeId(runId, d))
              : idx > 0
                ? [toLogicalBlueprintNodeId(runId, prepared[idx - 1]!.node.id)]
                : [];
          const effWs: NodeWorkspace =
            p.node.workspace ?? (p.node.roleId === 'coder' ? 'worktree' : 'none');
          const effPlacement =
            (p.node as { placement?: NodePlacement }).placement ?? p.frozen.placement;
          return {
            id: logicalId,
            roleId: p.node.roleId,
            workspace: effWs,
            driver: p.frozen.driver,
            writeScope: p.node.writeScope,
            placement: effPlacement,
            dependsOn: rawDeps,
            merge: p.node.merge,
          };
        });
        return {
          blockers: blockers.map((b) => ({ message: b.message })),
          envelopeNodes,
          prepared,
        };
      },
      applyPreparedNodesPreservingProtectedSync: (runId, phaseId, prepared, now) =>
        applyPreparedNodesPreservingProtectedSync(
          runId,
          phaseId,
          prepared as PreparedNodeSpec[],
          now,
        ),
      isRunActiveInProcess: (runId) => activeRuns.has(runId),
      abortPlanningForProposal: async (runId) => {
        const active = activeRuns.get(runId);
        if (active) {
          active.reason = 'superseded_by_blueprint_proposal';
          active.controller.abort('superseded_by_blueprint_proposal');
          subprocessRegistry.killAll(runId, 'SIGTERM');
          await Promise.race([
            active.promise.catch(() => {}),
            new Promise((r) => setTimeout(r, 2_000)),
          ]);
        }
      },
      signalPauseActiveRun: (runId) => {
        const active = activeRuns.get(runId);
        if (active) {
          active.reason = 'pause';
          active.controller.abort(JOB_ABORT_REASON_PAUSE);
          subprocessRegistry.killAll(runId, 'SIGTERM');
        }
      },
      abortAndKillActiveRun: async (runId) => {
        const active = activeRuns.get(runId);
        if (active) {
          active.reason = 'cancel';
          active.controller.abort('cancel');
          subprocessRegistry.killAll(runId, 'SIGTERM');
          await active.promise.catch(() => {});
        }
      },
      wakeRunExecution: (runId) => {
        wakeRunExecutionInternal(runId);
      },
      emitSessionStatus: async (runId, payload) => {
        const sid = getSessionIdForRun(runId);
        await emitEvent(sid, 'workflow/status', payload);
      },
      detectTaskExecutorInTx: (runId) => {
        const r = db
          .prepare(
            `select wi.id as run_id, d.source as demand_source, wi.plan_snapshot as plan_snapshot,
                    (select count(*) from jobs j join sessions s on s.id = j.session_id where s.run_id = wi.id) as job_count
             from workflow_instances wi
             join demands d on d.id = wi.demand_id
             where wi.id = ?`,
          )
          .get(runId) as
          | {
              run_id: string;
              demand_source: string | null;
              plan_snapshot: string | null;
              job_count: number;
            }
          | undefined;
        if (!r) return null;
        return detectTaskExecutor({
          runId: r.run_id,
          demandSource: r.demand_source,
          planSnapshot: r.plan_snapshot,
          hasJobs: r.job_count,
        });
      },
    };
  }

  return {
    contextManager,
    discovery,
    getAgentsSnapshot,
    refreshAgents,
    getWorkspaceInfo,
    listTasks,
    getTaskDetail,
    listExecutionAttempts,
    getAttemptDetail,
    listBlueprintVersions,
    getAuditSummary,
    getActiveHandoff: (runId) => handoffManager.getActiveOffer(runId),
    listExternalTasks: (runId) => handoffManager.listTasks(runId),
    listEvidenceItems: (runId) => handoffManager.listConfirmedEvidence(runId),
    exportHandoffBundle: (runId, requestId, outDir) =>
      handoffManager.exportBundle(runId, requestId, outDir),

    async submitExternalHandoff(runId, input) {
      assertNotActivelyRunning(runId);
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      const submitted = await handoffManager.submitHandoff(runId, input);
      const extTask = submitted.task;
      const nodeRow = db
        .prepare(
          `select id, name, role, doc_key, expected_doc, confirm_after, attempt_generation
           from nodes where id = ? and run_id = ?`,
        )
        .get(extTask.nodeId, runId) as
        | {
            id: string;
            name: string | null;
            role: Role;
            doc_key: string | null;
            expected_doc: string | null;
            confirm_after: number | null;
            attempt_generation: number | null;
          }
        | undefined;
      if (!nodeRow) {
        throw new Error(`NODE_NOT_FOUND: 节点 '${extTask.nodeId}' 不存在。`);
      }

      // Support parallel external handoffs: validate per-node ownership/attempt instead of global current_node_id (closes B-MF-30!)
      if (submitted.idempotentReplay) {
        const wfNow = db
          .prepare('select status, pause_reason, current_node_id from workflow_instances where id = ?')
          .get(runId) as { status: string; pause_reason: string | null; current_node_id: string | null } | undefined;
        const nOwn = db
          .prepare(
            `select status, pause_reason, active_owner_kind, active_owner_id, attempt_generation
             from nodes where id = ? and run_id = ?`,
          )
          .get(extTask.nodeId, runId) as
          | {
              status: string;
              pause_reason: string | null;
              active_owner_kind: string | null;
              active_owner_id: string | null;
              attempt_generation: number | null;
            }
          | undefined;
        const attRow = db
          .prepare(
            'select attempt_generation from execution_attempts where id = ? and run_id = ? and node_id = ?',
          )
          .get(extTask.attemptId, runId, extTask.nodeId) as
          | { attempt_generation: number | null }
          | undefined;
        const nodeWaitingThisHandoff =
          (nOwn?.active_owner_kind === 'external_handoff' &&
            nOwn.active_owner_id === extTask.requestId) ||
          (nOwn?.active_owner_kind === null &&
            wfNow?.pause_reason === 'awaiting_external' &&
            wfNow.current_node_id === extTask.nodeId);
        const isCurrentWaitingHandoff =
          wfNow?.status !== 'cancelled' &&
          wfNow?.status !== 'passed' &&
          nodeWaitingThisHandoff &&
          attRow !== undefined &&
          (attRow.attempt_generation ?? 1) === (nOwn?.attempt_generation ?? 1);
        if (!isCurrentWaitingHandoff) {
          return getTaskDetail(runId);
        }
      }

      // MF-18: Bind artifact idempotency strictly to THIS external task (`__verifiedArtifactId`)
      // and distinguish explicit document vs summary-only delivery!
      const verifiedSummary = submitted.idempotentReplay
        ? (extTask.summary ?? '').trim()
        : input.summary.trim();
      const hadExplicitDoc = extTask.result?.__verifiedHasDocumentContent === true;
      const persistedDoc =
        typeof extTask.result?.__verifiedDocumentContent === 'string'
          ? extTask.result.__verifiedDocumentContent.trim()
          : '';
      if (submitted.idempotentReplay && hadExplicitDoc && !persistedDoc) {
        throw new Error(
          'HANDOFF_RECOVERY_INCOMPLETE: 外部交接原始独立文档正文缺失，禁止降级为摘要或推进状态。',
        );
      }
      // Isolate handoff summary from public document content when no explicit documentContent was provided! (B4-MF-19)
      const explicitDocInput = !submitted.idempotentReplay ? (input.documentContent?.trim() ?? '') : '';
      const hasExplicitPublicDoc = submitted.idempotentReplay ? hadExplicitDoc : explicitDocInput.length > 0;
      const verifiedDocBody = submitted.idempotentReplay
        ? hadExplicitDoc
          ? persistedDoc
          : `# ${nodeRow.expected_doc ?? nodeRow.name ?? nodeRow.doc_key ?? '外部交接产物'}\n\n（该节点由外部交接完成，未提供独立公开文档正文。）`
        : explicitDocInput ||
          `# ${nodeRow.expected_doc ?? nodeRow.name ?? nodeRow.doc_key ?? '外部交接产物'}\n\n（该节点由外部交接完成，未提供独立公开文档正文。）`;
      const publicDocSummaryForExt = hasExplicitPublicDoc
        ? (verifiedDocBody
            .split(/\r?\n/u)
            .map((l) => l.replace(/^#+\s*/u, '').trim())
            .find((l) => l.length > 0) ?? `节点 ${nodeRow.name ?? nodeRow.id} 固化产物`).slice(0, 200)
        : `节点 ${nodeRow.name ?? nodeRow.id} 外部交接固化产物`;
      const attemptGen = nodeRow.attempt_generation ?? 1;

      if (nodeRow.doc_key) {
        // MF-18: Use the pre-allocated deterministic task-scoped artifact ID (`artifact_ext_<extTask.id>`)!
        // Immune to system clock rollback, same-millisecond identical V1/V2 content, and two-step write-back crashes!
        const expectedArtId =
          typeof extTask.result?.__verifiedArtifactId === 'string' &&
          extTask.result.__verifiedArtifactId.trim()
            ? extTask.result.__verifiedArtifactId.trim()
            : `artifact_ext_${extTask.id}`;
        const alreadyWrittenForThisTask = db
          .prepare(`select id from artifacts where id = ? and run_id = ?`)
          .get(expectedArtId, runId) as { id: string } | undefined;
        if (!alreadyWrittenForThisTask) {
          if (!verifiedDocBody) {
            throw new Error(
              'HANDOFF_RECOVERY_INCOMPLETE: 外部交接崩溃恢复缺少已校验的文档正文，无法推进状态。',
            );
          }
          await artifactStore.writeArtifact({
            id: expectedArtId,
            runId,
            nodeId: nodeRow.id,
            type: nodeRow.doc_key,
            docKey: nodeRow.doc_key,
            title: nodeRow.expected_doc ?? nodeRow.name ?? nodeRow.doc_key,
            summary: publicDocSummaryForExt,
            content: verifiedDocBody,
            originKind: 'external_handoff',
          });
          await emitEvent(task.sessionId, 'doc/created', {
            runId,
            nodeId: nodeRow.id,
            count: 1,
          });
        }
      }

      const existingHandoffEntry = db
        .prepare(
          `select id from task_context_entries
           where run_id = ? and node_id = ? and kind = 'handoff' and attempt_generation = ?
           limit 1`,
        )
        .get(runId, nodeRow.id, attemptGen) as { id: string } | undefined;
      if (!existingHandoffEntry) {
        const evidenceSummary =
          submitted.evidenceItems.length > 0
            ? `\n\n已归档证据 (${submitted.evidenceItems.length})：${submitted.evidenceItems.map((e) => `${e.title} (${e.kind}, ${e.filePath})`).join('；')}`
            : '';
        await contextManager.appendGeneralEntry({
          runId,
          nodeId: nodeRow.id,
          kind: 'handoff',
          content: truncateHandoffBrief(`${verifiedSummary || '外部交接已完成'}${evidenceSummary}`).text,
          attemptGeneration: attemptGen,
          originKind: 'external_handoff',
        });
      }

      const finishedAt = new Date().toISOString();
      // Support parallel external handoffs: verify per-node ownership/attempt (or legacy current_node_id),
      // clear active_owner_kind, persist effective_output_commit, and derive Run status from remaining facts! (Closes B-MF-30!)
      let transitioned = false;
      let shouldWakeAfterHandoff = false;
      let unfreezeAfterHandoff: {
        freezeEpoch: number;
        outboxDedupKey: string;
        frozenAtIso?: string | null;
        onlyHandoffClaims?: boolean;
      } | null = null;
      let freezeAfterHandoff: { freezeEpoch: number; outboxDedupKey: string } | null = null;
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const wfGuard = db
            .prepare(
              `select status, pause_reason, current_node_id, quarantine_reason from workflow_instances where id = ?`,
            )
            .get(runId) as
            | {
                status: string;
                pause_reason: string | null;
                current_node_id: string | null;
                quarantine_reason: string | null;
              }
            | undefined;
          const nodeGuard = db
            .prepare(
              `select attempt_generation, active_owner_kind, active_owner_id, input_source_commit
               from nodes where id = ? and run_id = ?`,
            )
            .get(nodeRow.id, runId) as
            | {
                attempt_generation: number | null;
                active_owner_kind: string | null;
                active_owner_id: string | null;
                input_source_commit: string | null;
              }
            | undefined;
          const attGuard = db
            .prepare(
              `select attempt_generation from execution_attempts where id = ? and run_id = ? and node_id = ?`,
            )
            .get(extTask.attemptId, runId, nodeRow.id) as { attempt_generation: number | null } | undefined;
          const matchesNodeHandoff =
            (nodeGuard?.active_owner_kind === 'external_handoff' &&
              nodeGuard.active_owner_id === extTask.requestId) ||
            (wfGuard?.pause_reason === 'awaiting_external' && wfGuard.current_node_id === nodeRow.id);
          if (
            !wfGuard ||
            wfGuard.status === 'cancelled' ||
            wfGuard.status === 'passed' ||
            wfGuard.quarantine_reason !== null ||
            !matchesNodeHandoff ||
            !nodeGuard ||
            !attGuard ||
            (attGuard.attempt_generation ?? 1) !== (nodeGuard.attempt_generation ?? 1)
          ) {
            return;
          }
          db.prepare(
            `update nodes
             set status = ?,
                 pause_reason = ?,
                 active_owner_kind = null,
                 active_owner_id = null,
                 effective_output_commit = coalesce(commit_sha, ?, effective_output_commit),
                 updated_at = ?
             where id = ?`,
          ).run(
            nodeRow.confirm_after ? 'paused' : 'passed',
            nodeRow.confirm_after ? 'confirm_checkpoint' : null,
            nodeGuard.input_source_commit,
            finishedAt,
            nodeRow.id,
          );
          db.prepare(
            `update execution_attempts set status = 'passed', completed_at = ? where id = ?`,
          ).run(finishedAt, extTask.attemptId);
          db.prepare(
            `update role_runs set status = 'passed', completed_at = ? where run_id = ? and node_id = ? and status = 'paused'`,
          ).run(finishedAt, runId, nodeRow.id);

          const derived = deriveRunDecisionFactsInTx(runId);
          db.prepare(
            `update workflow_instances
             set status = ?,
                 pause_reason = ?,
                 current_node_id = ?,
                 paused_at = case when ? = 'paused' then coalesce(paused_at, ?) else null end,
                 decision_version = decision_version + 1,
                 recompute_requested_seq = recompute_requested_seq + 1,
                 updated_at = ?
             where id = ? and status not in ('cancelled', 'passed', 'failed')`,
          ).run(
            derived.status,
            derived.pauseReason,
            derived.focusNodeId,
            derived.status,
            finishedAt,
            finishedAt,
            runId,
          );
          unfreezeAfterHandoff = finalizeUnfreezeIfRunningInTx(
            runId,
            derived.status,
            `handoff_${extTask.requestId}`,
            finishedAt,
          );
          // R14-04: When `handoff.submit` enters `confirm_checkpoint` (or another queue-freezing pause),
          // establish freeze cycle + durable outbox in the SAME TX so queued siblings never expire!
          if (derived.status === 'paused') {
            freezeAfterHandoff = enqueueRunFreezeOutboxIfActiveInTx(
              runId,
              `handoff_submit_${extTask.requestId}`,
              finishedAt,
            );
          }
          shouldWakeAfterHandoff = derived.status === 'running';
          transitioned = true;
        });
        tx.immediate();
      });
      if (!transitioned) {
        return getTaskDetail(runId);
      }
      if (freezeAfterHandoff !== null) {
        const fh = freezeAfterHandoff as { freezeEpoch: number; outboxDedupKey: string };
        await deliverLockedFreezeForRun(runId, fh.freezeEpoch, {
          outboxDedupKey: fh.outboxDedupKey,
        });
      }
      await deliverUnfreezeAfterCommit(runId, unfreezeAfterHandoff);
      if (!shouldWakeAfterHandoff && !nodeRow.confirm_after) {
        return getTaskDetail(runId);
      }

      await recordAudit(runId, 'workbench.handoff.submitted', {
        nodeId: nodeRow.id,
        requestId: extTask.requestId,
        attemptId: extTask.attemptId,
        executorIdentity: extTask.executorIdentity,
        evidenceIds: submitted.evidenceItems.map((e) => e.id),
      });
      await recordAudit(runId, 'workbench.handoff.verified', {
        nodeId: nodeRow.id,
        requestId: extTask.requestId,
        inputDigest: extTask.inputDigest,
        sourceCommit: extTask.sourceCommit,
      });
      await recordAudit(runId, 'workbench.handoff.completed', {
        nodeId: nodeRow.id,
        requestId: extTask.requestId,
      });

      await emitEvent(task.sessionId, 'node/status', {
        runId,
        nodeId: nodeRow.id,
        status: nodeRow.confirm_after ? 'paused' : 'passed',
      });

      if (nodeRow.confirm_after) {
        await emitEvent(task.sessionId, 'checkpoint/waiting', {
          runId,
          nodeId: nodeRow.id,
          nodeName: nodeRow.name ?? nodeRow.id,
        });
        return getTaskDetail(runId);
      }

      launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
      return getTaskDetail(runId);
    },

    async rejectExternalHandoff(runId, input) {
      assertNotActivelyRunning(runId);
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      const reason = input.reason.trim();
      if (!reason) {
        throw new Error('HANDOFF_REJECTION_REASON_REQUIRED: 请填写驳回原因。');
      }
      const now = new Date().toISOString();
      let rejectedInfo: { id: string; requestId: string; nodeId: string; attemptId: string } | null = null;
      // Atomically validate Run budget/terminal state AND reject external_tasks + nodes + execution_attempts + workflow_instances
      // inside ONE IMMEDIATE transaction so a concurrent budget trip NEVER leaves external_tasks orphaned as 'rejected'!
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const curWf = db
            .prepare('select status, pause_reason from workflow_instances where id = ?')
            .get(runId) as { status: string; pause_reason: string | null } | undefined;
          if (!curWf || curWf.status === 'cancelled' || curWf.status === 'passed') {
            throw new Error(`TASK_TERMINAL: 任务处于终态 '${curWf?.status ?? 'missing'}'，不可驳回交接。`);
          }
          if (curWf.pause_reason === 'budget_exceeded') {
            throw new Error('RUN_BUDGET_PAUSED: 任务当前因预算熔断暂停，请先调整预算或取消任务，禁止覆盖预算熔断状态。');
          }
          const target = input.requestId
            ? (db
                .prepare(
                  `select id, request_id, node_id, attempt_id, status, pending_writeback_job_id
                   from external_tasks where run_id = ? and request_id = ?`,
                )
                .get(runId, input.requestId) as
                | {
                    id: string;
                    request_id: string;
                    node_id: string;
                    attempt_id: string;
                    status: string;
                    pending_writeback_job_id: string | null;
                  }
                | undefined)
            : (db
                .prepare(
                  `select id, request_id, node_id, attempt_id, status, pending_writeback_job_id
                   from external_tasks where run_id = ? and status = 'offered' order by created_at desc limit 1`,
                )
                .get(runId) as
                | {
                    id: string;
                    request_id: string;
                    node_id: string;
                    attempt_id: string;
                    status: string;
                    pending_writeback_job_id: string | null;
                  }
                | undefined);
          if (!target) {
            throw new Error('HANDOFF_NOT_FOUND: 未找到可驳回的外部交接任务。');
          }
          if (target.status !== 'offered') {
            throw new Error(
              `HANDOFF_INVALID_STATE: 交接请求 '${target.request_id}' 当前状态为 '${target.status}'，不可驳回。`,
            );
          }
          if (target.pending_writeback_job_id) {
            throw new Error(
              `WRITEBACK_COMMIT_PENDING: 交接请求 '${target.request_id}' 正在执行远端代码回写提交，无法驳回。`,
            );
          }
          const lockedNodeRow = db
            .prepare('select pending_writeback_job_id from nodes where id = ? and run_id = ?')
            .get(target.node_id, runId) as { pending_writeback_job_id: string | null } | undefined;
          if (lockedNodeRow?.pending_writeback_job_id) {
            throw new Error(
              `WRITEBACK_COMMIT_PENDING: 节点 '${target.node_id}' 正持有回写/WIP 锁 (${lockedNodeRow.pending_writeback_job_id})，无法驳回交接。`,
            );
          }
          const extUpd = db
            .prepare(
              `update external_tasks
               set status = 'rejected', rejection_reason = ?, updated_at = ?
               where id = ? and status = 'offered' and pending_writeback_job_id is null`,
            )
            .run(reason, now, target.id);
          if (extUpd.changes !== 1) {
            throw new Error(
              `WRITEBACK_COMMIT_PENDING: 交接请求 '${target.request_id}' 已锁定回写或状态已变化，无法驳回。`,
            );
          }
          const nodeRejUpd = db
            .prepare(
              `update nodes
               set status = 'failed',
                   pause_reason = null,
                   active_owner_kind = case when active_owner_kind = 'external_handoff' and active_owner_id = ? then null else active_owner_kind end,
                   active_owner_id = case when active_owner_kind = 'external_handoff' and active_owner_id = ? then null else active_owner_id end,
                   updated_at = ?
               where id = ? and run_id = ?
                 and (active_owner_kind is null or (active_owner_kind = 'external_handoff' and active_owner_id = ?))`,
            )
            .run(target.request_id, target.request_id, now, target.node_id, runId, target.request_id);
          if (nodeRejUpd.changes !== 1) {
            throw new Error(
              `HANDOFF_OWNERSHIP_CONFLICT: 节点 '${target.node_id}' 当前所有权与交接请求 '${target.request_id}' 不匹配，拒绝覆盖。`,
            );
          }
          db.prepare(
            `update execution_attempts
             set status = 'failed', error_message = ?, completed_at = ?
             where id = ?`,
          ).run(reason, now, target.attempt_id);
          const derivedAfterReject = deriveRunDecisionFactsInTx(runId);
          const nextRunStatus =
            derivedAfterReject.status === 'paused' ? 'paused' : 'failed';
          const nextRunPauseReason =
            derivedAfterReject.status === 'paused' ? derivedAfterReject.pauseReason : null;
          const wfUpd = db
            .prepare(
              `update workflow_instances
               set status = ?,
                   pause_reason = ?,
                   decision_version = decision_version + 1,
                   updated_at = ?
               where id = ?
                 and status not in ('cancelled', 'passed')
                 and coalesce(budget_stop_active, 0) = 0
                 and coalesce(pause_reason, '') != 'budget_exceeded'`,
            )
            .run(nextRunStatus, nextRunPauseReason, now, runId);
          if (wfUpd.changes !== 1) {
            throw new Error('RUN_BUDGET_PAUSED: 任务状态已变化或处于预算熔断暂停，拒绝覆盖。');
          }
          if (nextRunStatus === 'failed') {
            closeOpenQuestionsInTx(runId, now);
          }
          rejectedInfo = {
            id: target.id,
            requestId: target.request_id,
            nodeId: target.node_id,
            attemptId: target.attempt_id,
          };
        });
        tx.immediate();
      });
      const rejected = rejectedInfo!;
      liveNodeErrors.set(
        `${runId}:${rejected.nodeId}`,
        `外部交接已驳回：${reason}`,
      );
      await recordAudit(runId, 'workbench.handoff.rejected', {
        nodeId: rejected.nodeId,
        requestId: rejected.requestId,
        reason,
      });
      await emitEvent(task.sessionId, 'node/status', {
        runId,
        nodeId: rejected.nodeId,
        status: 'failed',
        error: reason,
      });
      return getTaskDetail(runId);
    },

    async createTask(input) {
      const prompt = input.prompt.trim();
      if (!prompt) {
        throw new Error('TASK_PROMPT_REQUIRED: 请输入任务目标或需求。');
      }
      if (input.attachments?.length) {
        validateTaskAttachments(input.attachments);
      }
      let validatedBudget: RunBudgetLimits | null = null;
      if (input.budget !== undefined && input.budget !== null) {
        const parsed = runBudgetLimitsSchema.parse(input.budget);
        if (!hasAnyBudgetLimit(parsed)) {
          throw new Error(
            'INVALID_BUDGET_LIMITS: 预算对象至少需配置一项上限；若不限制请省略 budget 或传入 null。',
          );
        }
        validatedBudget = parsed;
      }
      const budgetJson = validatedBudget ? JSON.stringify(validatedBudget) : null;

      const runId = `run_${randomUUID().slice(0, 12)}`;
      const demandId = `demand_${randomUUID().slice(0, 12)}`;
      const projectId = `proj_${randomUUID().slice(0, 12)}`;
      const phaseId = `phase_${runId}_main`;
      const sessionId = `sess_${randomUUID().slice(0, 12)}`;
      const workspaceId = await ensureWorkspaceRow();
      const title = deriveTitle(prompt);
      const now = new Date().toISOString();

      if (input.mode === 'static') {
        const templateId = input.templateId?.trim() || 'deep-research';
        const wf = getLinearWorkflow(
          { repoPath, builtInWorkflowsDir },
          templateId,
        );

        // Single-pass preflight & role snapshot freeze BEFORE creating any DB rows (eliminates TOCTOU)
        const idMap = new Map(
          wf.nodes.map((n, idx) => [n.id || `n${idx + 1}`, `${runId}_${n.id || `n${idx + 1}`}`]),
        );
        const { blockers, prepared } = await resolveNodesForRun(
          wf.nodes.map((n, idx) => ({
            id: `${runId}_${n.id || `n${idx + 1}`}`,
            name: n.name,
            roleId: n.role,
            workspace: n.workspace,
            contextMode: n.contextMode,
            docKey: n.docKey,
            expectedDoc: n.expectedDoc,
            confirmAfter: n.confirmAfter,
            overrideDriver: n.overrideDriver,
            overrideModel: n.overrideModel,
            overrideEffort: n.overrideEffort,
            overridePrompt: n.overridePrompt,
            executionTarget: n.executionTarget,
            requires: n.requires,
            ...(n.dependsOn !== undefined
              ? {
                  dependsOn: n.dependsOn.map((d) => idMap.get(d) ?? `${runId}_${d}`),
                }
              : {}),
            ...(n.writeScope?.length ? { writeScope: n.writeScope } : {}),
            ...(n.merge !== undefined ? { merge: n.merge } : {}),
            ...(n.fallbackPolicy ? { fallbackPolicy: n.fallbackPolicy } : {}),
            ...(n.placement ? { placement: n.placement } : {}),
          })),
        );
        if (blockers.length > 0) {
          const err = new Error(
            `PREFLIGHT_BLOCKED: ${blockers.map((b) => b.message).join('；')}`,
          ) as Error & { blockers?: PreflightBlocker[] };
          err.blockers = blockers;
          throw err;
        }

        await writeQueue.enqueue(() => {
          db.prepare(
            `insert into demands (id, title, body, source, created_at) values (?, ?, ?, 'workbench', ?)`,
          ).run(demandId, title, prompt, now);
          db.prepare(
            `insert into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)`,
          ).run(projectId, basename(repoPath), repoPath, now);
          db.prepare(
            `insert into workflow_instances (
               id, project_id, demand_id, status, kind, mode, plan_snapshot, budget_json, created_at, updated_at
             ) values (?, ?, ?, 'pending', 'workflow', 'static', ?, ?, ?, ?)`,
          ).run(
            runId,
            projectId,
            demandId,
            JSON.stringify({
              version: 4,
              templateId: wf.id,
              templateName: wf.name,
              ...(validatedBudget ? { budget: validatedBudget } : {}),
              delivery: {
                deliverable: true,
              },
            }),
            budgetJson,
            now,
            now,
          );
          db.prepare(
            `insert into phases (id, run_id, name, status, phase_order, created_at, updated_at)
             values (?, ?, ?, 'pending', 0, ?, ?)`,
          ).run(phaseId, runId, wf.name, now, now);
          db.prepare(
            `insert into sessions (id, workspace_id, title, profile, status, run_id, created_at, updated_at)
             values (?, ?, ?, 'workbench', 'active', ?, ?, ?)`,
          ).run(sessionId, workspaceId, title, runId, now, now);
        });

        await contextManager.appendGeneralEntry({
          runId,
          kind: 'goal',
          content: prompt,
        });
        if (input.attachments?.length) {
          await contextManager.addTaskAttachments(runId, input.attachments);
        }

        await materializePreparedNodes(runId, phaseId, prepared);

        await recordAudit(runId, 'workbench.task.created', {
          mode: 'static',
          templateId: wf.id,
          nodeCount: prepared.length,
        });

        launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
        return { runId, sessionId, task: getTaskDetail(runId) };
      }

      // Dynamic orchestration task: preflight requires an executable local driver
      // for the orchestrator role (external/human targets are NOT exempted, MF-11).
      const dynPrefs = contextManager.getPreferences();
      const dynOrchRoleId = dynPrefs.defaultOrchestrator || 'orchestrator';
      const dynOrchResolved = await resolveRoleExecutionSpec(dynOrchRoleId, {
        requireLocal: true,
      });
      if (!dynOrchResolved.ok) {
        const blocker: PreflightBlocker = {
          nodeId: '__dynamic__',
          nodeName: '动态编排',
          ...dynOrchResolved.blocker,
        };
        const err = new Error(
          `PREFLIGHT_BLOCKED: ${blocker.message}`,
        ) as Error & { blockers?: PreflightBlocker[] };
        err.blockers = [blocker];
        throw err;
      }

      await writeQueue.enqueue(() => {
        db.prepare(
          `insert into demands (id, title, body, source, created_at) values (?, ?, ?, 'workbench', ?)`,
        ).run(demandId, title, prompt, now);
        db.prepare(
          `insert into projects (id, name, repo_path, created_at) values (?, ?, ?, ?)`,
        ).run(projectId, basename(repoPath), repoPath, now);
        db.prepare(
          `insert into workflow_instances (
             id, project_id, demand_id, status, kind, mode, blueprint_status, plan_snapshot, budget_json, created_at, updated_at
           ) values (?, ?, ?, 'running', 'workflow', 'dynamic', 'planning', ?, ?, ?, ?)`,
        ).run(
          runId,
          projectId,
          demandId,
          JSON.stringify({
            version: 4,
            templateName: '动态编排',
            ...(validatedBudget ? { budget: validatedBudget } : {}),
            delivery: {
              deliverable: true,
            },
          }),
          budgetJson,
          now,
          now,
        );
        db.prepare(
          `insert into phases (id, run_id, name, status, phase_order, created_at, updated_at)
           values (?, ?, '动态编排', 'pending', 0, ?, ?)`,
        ).run(phaseId, runId, now, now);
        db.prepare(
          `insert into sessions (id, workspace_id, title, profile, status, run_id, created_at, updated_at)
           values (?, ?, ?, 'workbench', 'active', ?, ?, ?)`,
        ).run(sessionId, workspaceId, title, runId, now, now);
      });

      await contextManager.appendGeneralEntry({
        runId,
        kind: 'goal',
        content: prompt,
      });
      if (input.attachments?.length) {
        await contextManager.addTaskAttachments(runId, input.attachments);
      }

      await recordAudit(runId, 'workbench.task.created', {
        mode: 'dynamic',
        attachmentCount: input.attachments?.length ?? 0,
      });

      const planGenRowCreate = db
        .prepare('select coalesce(planning_generation, 0) as pg from workflow_instances where id = ?')
        .get(runId) as { pg: number } | undefined;
      launchBackground(
        runId,
        (sig, setPlanGen) => runDynamicPlanning(runId, prompt, undefined, sig, setPlanGen),
        { kind: 'planning', planningGeneration: Number(planGenRowCreate?.pg ?? 0) },
      );
      return { runId, sessionId, task: getTaskDetail(runId) };
    },

    async pauseTask(runId) {
      const existing = getTaskDetail(runId);
      if (existing.executor !== 'workbench') {
        if (!legacyController) {
          throw new Error(
            'LEGACY_TASK_READONLY: 旧版执行器创建的任务在当前上下文为只读，请通过原 CLI 或会话接口暂停。',
          );
        }
        await legacyController.pauseRun(runId);
        return getTaskDetail(runId);
      }
      const now = new Date().toISOString();
      let freezeEpoch = 0;
      let pauseFreezeOutboxDedupKey: string | null = null;
      // R16-04: Acquire Layer 1 project lifecycle lock around the initial pause DB transaction so manual
      // `pauseTask` serializes cleanly against Fan-in Git promotion & planning admission, while keeping
      // `await active.promise` strictly OUTSIDE the lock to prevent any reverse-wait deadlock!
      await withProjectLifecycleLock(repoPath, async () => {
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            const upd = db
              .prepare(
                `update workflow_instances
                 set user_pause_active = 1,
                     freeze_epoch = case when queue_freeze_since_at is null then freeze_epoch + 1 else freeze_epoch end,
                     queue_freeze_since_at = coalesce(queue_freeze_since_at, ?),
                     decision_version = decision_version + 1,
                     recompute_requested_seq = recompute_requested_seq + 1,
                     updated_at = ?
                 where id = ? and status not in ('passed', 'cancelled')`,
              )
              .run(now, now, runId);
            const row = db
              .prepare('select freeze_epoch, queue_freeze_since_at from workflow_instances where id = ?')
              .get(runId) as { freeze_epoch: number; queue_freeze_since_at: string | null } | undefined;
            freezeEpoch = Number(row?.freeze_epoch ?? 1);
            // R10-02: Persist a durable `freeze_queued_jobs` outbox row in the SAME transaction as `queue_freeze_since_at`
            // so any lease sweep that fires while `pauseTask` awaits local execution abort pre-flushes the freeze FIRST!
            if (upd.changes === 1 && row?.queue_freeze_since_at) {
              pauseFreezeOutboxDedupKey = `pause_freeze:${runId}:ep${freezeEpoch}:${randomUUID().slice(0, 8)}`;
              enqueueOrchestratorOutboxInTx(db, {
                dedupKey: pauseFreezeOutboxDedupKey,
                commandId: `pause_${runId}_ep${freezeEpoch}`,
                runId,
                actionKind: 'freeze_queued_jobs',
                payload: { freezeEpoch, frozenAtIso: row.queue_freeze_since_at, reblockAtIso: now },
                nowIso: now,
              });
            }
          });
          tx.immediate();
        });
      });

      const active = activeRuns.get(runId);
      if (active) {
        active.reason = 'pause';
        active.controller.abort(JOB_ABORT_REASON_PAUSE);
        subprocessRegistry.killAll(runId, 'SIGTERM');
        await active.promise;
        // R8-04: Converge workflow_instances from `running` when active execution exited via early-exit fence
        // while `user_pause_active = 1` is still active, so Run NEVER stalls in `running + user_pause_active=1`!
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            const wfAfterAbort = db
              .prepare('select status, user_pause_active from workflow_instances where id = ?')
              .get(runId) as { status: string; user_pause_active: number | null } | undefined;
            if (wfAfterAbort?.status === 'running' && Number(wfAfterAbort.user_pause_active ?? 0) === 1) {
              const derived = deriveRunDecisionFactsInTx(runId);
              db.prepare(
                `update workflow_instances
                 set status = ?, pause_reason = ?,
                     current_node_id = coalesce(?, current_node_id),
                     paused_at = coalesce(paused_at, ?), updated_at = ?
                 where id = ? and status = 'running' and user_pause_active = 1`,
              ).run(derived.status, derived.pauseReason, derived.focusNodeId, now, now, runId);
            }
          });
          tx.immediate();
        });
      } else {
        await writeQueue.enqueue(() => {
          // Only pause running/pending runs; never clobber confirm_checkpoint or blueprint_review
          db.prepare(
            `update workflow_instances
             set status = 'paused', pause_reason = 'user_pause', paused_at = coalesce(paused_at, ?), updated_at = ?
             where id = ? and status in ('running', 'pending')`,
          ).run(now, now, runId);
        });
      }
      if (placementHubBridge) {
        await deliverLockedFreezeForRun(runId, freezeEpoch, {
          outboxDedupKey: pauseFreezeOutboxDedupKey,
          reblockAtIso: now,
        });
      }
      return getTaskDetail(runId);
    },

    async updateBudget(runId, budget, options) {
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      if (options?.expectedDecisionVersion === undefined) {
        throw new Error(
          'DECISION_VERSION_REQUIRED: 修改运行预算必须显式传入 expectedDecisionVersion（包括初始版本 0）。',
        );
      }
      if (options?.expectedBudgetFactVersion === undefined) {
        throw new TekonDomainError(
          'BUDGET_FACT_VERSION_REQUIRED',
          'BUDGET_FACT_VERSION_REQUIRED: 修改运行预算必须显式传入 expectedBudgetFactVersion（包括初始版本 0），防止覆盖并发预占事实。',
          409,
        );
      }
      const { trippedNow } = await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const curRow = db
            .prepare('select status, pause_reason, decision_version from workflow_instances where id = ?')
            .get(runId) as { status: string; pause_reason: string | null; decision_version: number } | undefined;
          if (!curRow) {
            throw new Error(`TASK_NOT_FOUND: 找不到运行 ${runId}。`);
          }
          if (curRow.status === 'cancelled' || curRow.status === 'passed') {
            throw new Error(`TASK_TERMINAL: 任务处于终态 '${curRow.status}'，不可修改预算。`);
          }
          const wasBudgetPaused = curRow.pause_reason === 'budget_exceeded';
          // Single atomic CAS + atomic audit inside ONE IMMEDIATE tx (R4-20)!
          const snap = setRunBudgetLimits(db, runId, budget, {
            expectedDecisionVersion: options.expectedDecisionVersion,
            expectedBudgetFactVersion: options.expectedBudgetFactVersion,
            acknowledgeUnknownTokens: options.acknowledgeUnknownTokens,
            acknowledgeUnknownCost: options.acknowledgeUnknownCost,
            bumpDecisionVersion: true,
            auditEventType: 'workbench.budget.updated',
          });
          const afterRow = db
            .prepare('select pause_reason, budget_stop_generation from workflow_instances where id = ?')
            .get(runId) as { pause_reason: string | null; budget_stop_generation: number | null } | undefined;
          return {
            snap,
            trippedNow: !wasBudgetPaused && afterRow?.pause_reason === 'budget_exceeded',
            stopGeneration: Number(afterRow?.budget_stop_generation ?? 1) || 1,
          };
        });
        return tx.immediate();
      });
      if (trippedNow) {
        if (placementHubBridge) {
          await placementHubBridge.cancelJobsForRun({
            projectId: placementHubBridge.projectId,
            runId,
            cancelSource: 'budget',
            stopGeneration: Number(
              (
                db
                  .prepare('select budget_stop_generation from workflow_instances where id = ?')
                  .get(runId) as { budget_stop_generation: number | null } | undefined
              )?.budget_stop_generation ?? 1,
            ),
            reason: 'RUN_BUDGET_EXCEEDED: 预算限额更新触发熔断，已级联中止远端 Worker 任务。',
          });
        }
        const sid = getSessionIdForRun(runId);
        await emitWorkbenchBudgetTripStatus(sid, runId);
      }
      return getTaskDetail(runId);
    },

    async resumeTask(runId, options) {
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      if (task.status === 'cancelled' || task.status === 'passed') {
        throw new Error(`TASK_TERMINAL: 任务处于终态 '${task.status}'，无法继续。`);
      }
      assertNotActivelyRunning(runId);
      const resumeMode = options?.resumeMode ?? 'auto';
      const isDynamicUnplanned =
        task.mode === 'dynamic' &&
        task.blueprintStatus !== 'locked' &&
        task.blueprintStatus !== 'review';

      // Dedicated M4-G4 `attention` reprobe mode for `PLACEMENT_BLOCKED:` nodes AND Run-level `run_attention_message` (R4-07)
      const hasRunAttentionMessage = Boolean(
        (
          db
            .prepare('select run_attention_message from workflow_instances where id = ?')
            .get(runId) as { run_attention_message: string | null } | undefined
        )?.run_attention_message?.trim(),
      );
      if (
        resumeMode === 'attention' ||
        (resumeMode === 'auto' &&
          task.status === 'paused' &&
          task.pauseReason === 'worker_attention' &&
          (hasRunAttentionMessage ||
            task.nodes.some(
              (n) =>
                n.status === 'blocked' &&
                n.pauseReason === 'worker_attention' &&
                Boolean(parsePlacementBlockedMessage(n.attentionMessage)),
            )))
      ) {
        if (options?.expectedDecisionVersion === undefined) {
          throw new Error(
            'DECISION_VERSION_REQUIRED: 恢复 worker_attention 节点必须显式传入 expectedDecisionVersion。',
          );
        }
        const curWf = db
          .prepare('select decision_version, freeze_epoch from workflow_instances where id = ?')
          .get(runId) as { decision_version: number; freeze_epoch: number } | undefined;
        if (!curWf || curWf.decision_version !== options.expectedDecisionVersion) {
          throw new Error(
            `CHECKPOINT_STALE: 决策版本已变更（期望 ${options.expectedDecisionVersion}，当前 ${curWf?.decision_version ?? 'missing'}）。`,
          );
        }
        const blockedCandidates = task.nodes.filter(
          (n) =>
            (!options?.nodeId || n.id === options.nodeId) &&
            n.status === 'blocked' &&
            n.pauseReason === 'worker_attention' &&
            !n.activeWorkerJobId &&
            !n.activeOwnerKind &&
            Boolean(parsePlacementBlockedMessage(n.attentionMessage)),
        );
        if (blockedCandidates.length === 0 && !(hasRunAttentionMessage && !options?.nodeId)) {
          throw new Error(
            'NO_REPROBABLE_PLACEMENT_BLOCKED_NODE: 当前没有可重新探测的 PLACEMENT_BLOCKED 节点。',
          );
        }
        const readyIds: string[] = [];
        const stillBlockedMsgs = new Map<string, string>();
        for (const bn of blockedCandidates) {
          // Load frozenRole.capabilities and real persisted workspace so re-probe uses the EXACT same inputs as initial dispatch (closes C3-MF-18!)
          let frozenRoleCaps: string[] = [];
          const frRow = db
            .prepare('select frozen_role_json, workspace from nodes where id = ? and run_id = ?')
            .get(bn.id, runId) as { frozen_role_json: string | null; workspace: string | null } | undefined;
          if (frRow?.frozen_role_json) {
            try {
              const parsedFr = JSON.parse(frRow.frozen_role_json) as { capabilities?: unknown };
              if (Array.isArray(parsedFr.capabilities)) {
                frozenRoleCaps = parsedFr.capabilities.filter((x): x is string => typeof x === 'string');
              }
            } catch {
              frozenRoleCaps = [];
            }
          }
          const gitProbeStateForReprobe = await probeGitRepositoryState(commandGateway, repoPath);
          if (gitProbeStateForReprobe === 'error') {
            stillBlockedMsgs.set(
              bn.id,
              formatPlacementBlockedMessage(
                bn.placement?.mode ?? 'prefer',
                'GIT_PROBE_FAILED',
                '无法核验工作区 Git 仓库状态，禁止误判写回要求。',
              ),
            );
            continue;
          }
          const isGitRepoForReprobe = gitProbeStateForReprobe === 'git';
          const rawWs = frRow?.workspace ?? bn.workspace ?? 'worktree';
          const probeWorkspace: 'worktree' | 'in-place' | 'none' =
            rawWs === 'in-place' ? 'in-place' : rawWs === 'none' ? 'none' : 'worktree';
          const probeRes = await resolveNodePlacement({
            projectId: placementHubBridge?.projectId ?? '',
            executionTarget: bn.executionTarget,
            placement: bn.placement ?? undefined,
            workspace: probeWorkspace,
            driver: bn.driver,
            requiresCapabilities: bn.requiresCapabilities,
            requiresWrite: bn.requiresWrite,
            writebackRequired: probeWorkspace !== 'none' && bn.requiresWrite && isGitRepoForReprobe,
            hubBridge: placementHubBridge,
            checkLocalEligibility: async (checkIn) => {
              const snap = await getAgentsSnapshot();
              const d = checkIn.driver ?? bn.driver;
              const ag = snap.agents.find((a) => a.id === d);
              if (d !== 'mock' && (!resolver.has(d) || !isAgentExecutable(ag))) {
                return { ok: false, reason: `本机执行器 '${d}' 不可用或未登录` };
              }
              if (checkIn.requiresCapabilities?.length) {
                const localCaps = new Set([
                  ...(ag?.capabilities ?? []),
                  ...frozenRoleCaps,
                  ...detectLocalSimulatorCapabilities(),
                ]);
                for (const c of checkIn.requiresCapabilities) {
                  if (!localCaps.has(c)) {
                    return { ok: false, reason: `本机缺少能力 '${c}'` };
                  }
                }
              }
              return { ok: true };
            },
          });
          if (probeRes.target === 'placement_blocked') {
            stillBlockedMsgs.set(bn.id, probeRes.attentionMessage);
          } else {
            readyIds.push(bn.id);
          }
        }
        const nowTs = new Date().toISOString();
        let didExitFreeze = false;
        let unfreezeAfterReprobe: { freezeEpoch: number; outboxDedupKey: string } | null = null;
        await withProjectLifecycleLock(repoPath, async () => {
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            // Re-verify terminal status, quarantine, stops AND decision_version for ALL branches (closes B-MF-13 / C-MF-18!)
            const wfCas = db
              .prepare(
                `select status, decision_version, user_pause_active, budget_stop_active, quarantine_reason
                 from workflow_instances where id = ?`,
              )
              .get(runId) as
              | {
                  status: string;
                  decision_version: number;
                  user_pause_active: number | null;
                  budget_stop_active: number | null;
                  quarantine_reason: string | null;
                }
              | undefined;
            if (!wfCas || wfCas.status === 'cancelled' || wfCas.status === 'passed' || wfCas.status === 'failed') {
              throw new Error(
                `TASK_TERMINAL: 任务处于终态 '${wfCas?.status ?? 'missing'}'，拒绝重探测恢复。`,
              );
            }
            if (wfCas.decision_version !== curWf.decision_version) {
              throw new Error('CHECKPOINT_STALE: 重探测期间任务决策版本已并发变化，请刷新后重试。');
            }
            if (wfCas.quarantine_reason || wfCas.user_pause_active === 1 || wfCas.budget_stop_active === 1) {
              throw new Error('TASK_NOT_RESUMABLE: 当前任务处于暂停、预算熔断或取证隔离态，无法解冻。');
            }
            const lockedGit = db
              .prepare(
                `select 1 from nodes where run_id = ? and (pending_writeback_job_id is not null or pending_promotion_json is not null) limit 1`,
              )
              .get(runId);
            const activeRunGitIntent = db
              .prepare(
                `select 1 from workflow_instances
                 where id = ? and (pending_git_init_json is not null or merge_conflict_json is not null)
                 limit 1`,
              )
              .get(runId);
            if (lockedGit || activeRunGitIntent) {
              throw new Error('WRITEBACK_COMMIT_PENDING: 存在进行中的 Git 回写/提升/初始化意图，暂不可重探测恢复。');
            }
            for (const [nid, msg] of stillBlockedMsgs.entries()) {
              const candBlocked = blockedCandidates.find((c) => c.id === nid);
              db.prepare(
                `update nodes set attention_message = ?, updated_at = ?
                 where id = ? and run_id = ? and status = 'blocked'
                   and active_owner_kind is null and active_worker_job_id is null
                   and attempt_generation = ?`,
              ).run(msg, nowTs, nid, runId, candBlocked?.attemptGeneration ?? 1);
            }
            const actuallyResumedIds: string[] = [];
            for (const rid of readyIds) {
              const candNode = blockedCandidates.find((c) => c.id === rid);
              const updNode = db
                .prepare(
                  `update nodes
                   set status = 'pending', pause_reason = null, attention_message = null, updated_at = ?
                   where id = ? and run_id = ? and status = 'blocked'
                     and active_owner_kind is null and active_worker_job_id is null
                     and attempt_generation = ?`,
                )
                .run(nowTs, rid, runId, candNode?.attemptGeneration ?? 1);
              if (updNode.changes !== 1) {
                throw new Error(
                  `CHECKPOINT_STALE: 节点 '${rid}' 状态或代次在重探测期间已发生变化，请刷新后重试。`,
                );
              }
              actuallyResumedIds.push(rid);
            }
            // R4-07: Explicit `attention` resume clears Run-level `run_attention_message` (never cleared implicitly by ask/answer!)
            if (hasRunAttentionMessage && !options?.nodeId) {
              db.prepare(
                `update workflow_instances set run_attention_message = null, updated_at = ? where id = ?`,
              ).run(nowTs, runId);
            }
            // Derive Run status from FULL persisted decision facts (NEVER unfreeze if another paused decision exists! Closes C-MF-18!)
            const derived = deriveRunDecisionFactsInTx(runId);
            if ((actuallyResumedIds.length > 0 || (hasRunAttentionMessage && !options?.nodeId)) && derived.status === 'running' && derived.pauseReason === null) {
              const updWf = db
                .prepare(
                  `update workflow_instances
                   set status = 'running', pause_reason = null,
                       current_node_id = coalesce(?, current_node_id),
                       decision_version = decision_version + 1,
                       recompute_requested_seq = recompute_requested_seq + 1,
                       updated_at = ?
                   where id = ? and status not in ('cancelled', 'passed', 'failed') and decision_version = ?`,
                )
                .run(derived.focusNodeId, nowTs, runId, curWf.decision_version);
              if (updWf.changes !== 1) {
                throw new Error('CHECKPOINT_STALE: 重探测提交决策版本冲突，请刷新后重试。');
              }
              unfreezeAfterReprobe = finalizeUnfreezeIfRunningInTx(
                runId,
                'running',
                `reprobe_v${curWf.decision_version + 1}`,
                nowTs,
              );
              didExitFreeze = true;
            } else {
              const updWf = db
                .prepare(
                  `update workflow_instances
                   set status = ?, pause_reason = ?,
                       current_node_id = coalesce(?, current_node_id),
                       decision_version = decision_version + 1, updated_at = ?
                   where id = ? and status not in ('cancelled', 'passed', 'failed') and decision_version = ?`,
                )
                .run(derived.status, derived.pauseReason, derived.focusNodeId, nowTs, runId, curWf.decision_version);
              if (updWf.changes !== 1) {
                throw new Error('CHECKPOINT_STALE: 重探测提交决策版本冲突，请刷新后重试。');
              }
              // R15-02: Even when Run remains paused on pure `awaiting_external`, invoke the unified unfreeze
              // helper so `handoff_claim` jobs are partially unfrozen while keeping `node_exec` siblings frozen!
              unfreezeAfterReprobe = finalizeUnfreezeIfRunningInTx(
                runId,
                derived.status,
                `reprobe_v${curWf.decision_version + 1}`,
                nowTs,
              );
            }
          });
          tx.immediate();
        });
        });
        if (unfreezeAfterReprobe) {
          await deliverUnfreezeAfterCommit(runId, unfreezeAfterReprobe);
        } else if (didExitFreeze && placementHubBridge) {
          await deliverLockedUnfreezeForRun(runId, curWf.freeze_epoch);
        }
        if (didExitFreeze) {
          launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
        }
        return getTaskDetail(runId);
      }

      // Check authoritative DB stop flags FIRST so mismatched `resumeMode` can NEVER bypass budget/exit proofs! (Closes B-MF-15 / A-MF-19!)
      const preResumeWf = db
        .prepare(
          `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason
           from workflow_instances where id = ?`,
        )
        .get(runId) as
        | {
            status: string;
            pause_reason: string | null;
            user_pause_active: number | null;
            budget_stop_active: number | null;
            quarantine_reason: string | null;
          }
        | undefined;
      if (!preResumeWf) {
        throw new Error(`TASK_NOT_FOUND: 找不到运行 ${runId}。`);
      }
      if (preResumeWf.quarantine_reason) {
        throw new Error(`RUN_QUARANTINED: 任务处于取证隔离态 (${preResumeWf.quarantine_reason})，无法恢复。`);
      }
      const isActualBudgetStopped =
        Number(preResumeWf.budget_stop_active ?? 0) === 1 ||
        preResumeWf.pause_reason === 'budget_exceeded';
      if (resumeMode === 'user_pause' && isActualBudgetStopped) {
        throw new Error(
          'RESUME_MODE_MISMATCH: 当前任务处于预算熔断停机态，禁止使用 user_pause 模式绕过预算与远端退出核验，请使用 budget 模式恢复。',
        );
      }
      if (resumeMode === 'budget' && !isActualBudgetStopped) {
        throw new Error(
          'RESUME_MODE_MISMATCH: 当前任务未处于预算熔断停机态，请使用正确的恢复模式。',
        );
      }

      // Before resuming from budget pause, verify ALL project-bound jobs INSIDE Project lifecycle lock!
      // Nodes whose remote exit is unverified move to `worker_attention` preserving exact (jobId, attempt) ownership! (Closes A3-MF-18 / B3-MF-12!)
      const unverifiedExitByNode = new Map<
        string,
        { jobId: string; attempt: number; message: string }
      >();
      const verifiedExitedJobIds = new Set<string>();
      const verifiedBudgetCancelledJobIds = new Set<string>();
      let unfreezeEpoch: number | null = null;
      let unfreezeHandle: { freezeEpoch: number; outboxDedupKey: string } | null = null;
      let shouldLaunchDynamicPlanning = false;
      await withProjectLifecycleLock(repoPath, async () => {
      if (isActualBudgetStopped && resumeMode !== 'clear_user_pause') {
        const hasRemoteAnchoredNode = Boolean(
          db
            .prepare(
              `select 1 from nodes
               where run_id = ? and (active_worker_job_id is not null or active_owner_kind = 'remote_engine')
               limit 1`,
            )
            .get(runId),
        );
        if (hasRemoteAnchoredNode && !placementHubBridge?.verifyJobAttemptsBudgetSettled) {
          throw new Error(
            'WORKER_BUDGET_PROOF_UNAVAILABLE: 存在远端锚定节点但缺少 Hub 账务与物理退出核验桥接，禁止恢复预算停机任务。',
          );
        }
        if (placementHubBridge?.verifyJobAttemptsBudgetSettled) {
          if (placementHubBridge.flushOutboxForRun) {
            await placementHubBridge.flushOutboxForRun(placementHubBridge.projectId, runId);
          }
          const hubJobs = await placementHubBridge.listWorkerJobsForRun(
            placementHubBridge.projectId,
            runId,
          );
          for (const hj of hubJobs) {
            if (hj.payload.standaloneManual === true) continue;
            const proof = await placementHubBridge.verifyJobAttemptsBudgetSettled(hj.id, {
              requirePhysicalExitVerified: true,
            });
            if (!proof.ok) {
              if (proof.code === 'WORKER_PROCESS_EXIT_UNVERIFIED' && hj.managedBy === 'engine') {
                unverifiedExitByNode.set(hj.nodeId, {
                  jobId: hj.id,
                  attempt: hj.attempt,
                  message: `${proof.code}: ${proof.reason}`,
                });
                continue;
              }
              throw new Error(`${proof.code}: ${proof.reason}`);
            }
            verifiedExitedJobIds.add(hj.id);
            if (hj.status === 'cancelled' && hj.cancelSource === 'budget') {
              verifiedBudgetCancelledJobIds.add(hj.id);
            }
          }
        }
      }
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const cur = db
            .prepare(
              `select status, pause_reason, decision_version, user_pause_active,
                      budget_stop_active, freeze_epoch
               from workflow_instances where id = ?`,
            )
            .get(runId) as
            | {
                status: string;
                pause_reason: string | null;
                decision_version: number;
                user_pause_active: number;
                budget_stop_active: number;
                freeze_epoch: number;
              }
            | undefined;
          const isFailedDeferredBudgetStop =
            cur?.status === 'failed' &&
            Number(cur.budget_stop_active ?? 0) === 1 &&
            (resumeMode === 'budget' || resumeMode === 'auto');
          if (resumeMode === 'clear_user_pause') {
            if (!cur || cur.user_pause_active !== 1) {
              throw new Error('USER_PAUSE_NOT_ACTIVE: 当前任务未处于人工暂停标记状态。');
            }
            if (
              options?.expectedDecisionVersion !== undefined &&
              cur.decision_version !== options.expectedDecisionVersion
            ) {
              throw new Error(
                `CHECKPOINT_STALE: 决策版本已变更（期望 ${options.expectedDecisionVersion}，当前 ${cur.decision_version}），请刷新后重试。`,
              );
            }
            const nowTs = new Date().toISOString();
            // Clear BOTH user_pause_active=0 AND stale pause_reason='user_pause' BEFORE re-deriving! (B3-MF-09 / C3-MF-17)
            db.prepare(
              `update workflow_instances
               set user_pause_active = 0,
                   pause_reason = case when pause_reason = 'user_pause' then null else pause_reason end,
                   resume_epoch = resume_epoch + 1,
                   decision_version = decision_version + 1,
                   updated_at = ?
               where id = ? and decision_version = ?`,
            ).run(nowTs, runId, cur.decision_version);
            // Reset locally user-paused nodes to interrupted regardless of whether user_pause was primary or secondary!
            db.prepare(
              `update nodes
               set status = 'interrupted', pause_reason = null,
                   active_owner_kind = null, active_owner_id = null, updated_at = ?
               where run_id = ? and status = 'paused' and pause_reason = 'user_pause'
                 and (active_owner_kind is null or active_owner_kind = 'local_engine')`,
            ).run(nowTs, runId);
            const derivedAfterClear = deriveRunDecisionFactsInTx(runId);
            db.prepare(
              `update workflow_instances
               set status = ?, pause_reason = ?,
                   current_node_id = coalesce(?, current_node_id),
                   recompute_requested_seq = case when ? = 'running' then coalesce(recompute_requested_seq, 0) + 1 else recompute_requested_seq end,
                   updated_at = ?
               where id = ?`,
            ).run(
              derivedAfterClear.status,
              derivedAfterClear.pauseReason,
              derivedAfterClear.focusNodeId,
              derivedAfterClear.status,
              nowTs,
              runId,
            );
            unfreezeHandle = finalizeUnfreezeIfRunningInTx(
              runId,
              derivedAfterClear.status,
              `clear_user_pause_v${cur.decision_version + 1}`,
              nowTs,
            );
            if (derivedAfterClear.status === 'running') {
              unfreezeEpoch = cur.freeze_epoch;
              const liveBpClear = db
                .prepare('select blueprint_status from workflow_instances where id = ?')
                .get(runId) as { blueprint_status: string | null } | undefined;
              shouldLaunchDynamicPlanning =
                isDynamicUnplanned &&
                (liveBpClear?.blueprint_status === 'planning' || liveBpClear?.blueprint_status === null);
            }
            return;
          }
          if (cur?.status === 'paused' && cur.pause_reason === 'awaiting_human_answer') {
            const expNowIso = new Date().toISOString();
            const expRows = db
              .prepare(
                `select id from run_questions
                 where run_id = ? and status = 'open' and expires_at is not null and expires_at <= ?`,
              )
              .all(runId, expNowIso) as Array<{ id: string }>;
            for (const q of expRows) {
              db.prepare(
                `update run_questions set status = 'expired', updated_at = ? where id = ? and status = 'open'`,
              ).run(expNowIso, q.id);
              appendAuditEventTxn(db, {
                runId,
                type: 'orchestrator.question.expired',
                payload: { questionId: q.id },
              });
            }
            const stillOpen = db
              .prepare(
                `select id from run_questions
                 where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
                 limit 1`,
              )
              .get(runId, expNowIso);
            if (stillOpen) {
              throw new TekonDomainError(
                'RUN_AWAITING_HUMAN_ANSWER',
                'RUN_AWAITING_HUMAN_ANSWER: 仍有未过期的开放人类提问，请先回答后再继续任务。',
                409,
              );
            }
          } else if (isFailedDeferredBudgetStop) {
            // Allow explicit budget-stop recovery on a `failed` Run that incurred a deferred budget trip!
            // It validates `canResumeBudgetPausedRun` + remote exit proofs, resets budget-paused siblings to `pending`,
            // clears `budget_stop_active` / `budget_trip_json`, and preserves `status = 'failed'` so `retryNode` can proceed.
          } else if (
            !cur ||
            cur.status !== 'paused' ||
            (cur.pause_reason !== 'user_pause' && cur.pause_reason !== 'budget_exceeded')
          ) {
            throw new Error(
              `TASK_NOT_RESUMABLE: 仅人工暂停、预算调整后或提问已过期的任务可通过继续恢复（当前状态：${cur?.status ?? 'missing'}/${cur?.pause_reason ?? 'none'}）。`,
            );
          }
          if (
            options?.expectedDecisionVersion !== undefined &&
            options.expectedDecisionVersion !== cur.decision_version
          ) {
            throw new Error(
              `CHECKPOINT_STALE: 决策版本已变更（期望 ${options.expectedDecisionVersion}，当前 ${cur.decision_version}），请刷新后重试。`,
            );
          }
          const isBudgetResume =
            cur.pause_reason === 'budget_exceeded' ||
            Number(cur.budget_stop_active ?? 0) === 1 ||
            resumeMode === 'budget';
          if (isBudgetResume) {
            if (options?.expectedDecisionVersion === undefined) {
              throw new Error(
                'DECISION_VERSION_REQUIRED: 从预算熔断恢复必须显式传入 expectedDecisionVersion。',
              );
            }
            const check = canResumeBudgetPausedRun(db, runId);
            if (!check.ok) {
              throw new Error(
                `RUN_BUDGET_EXCEEDED: 维度 ${check.dimension} 当前用量 (${check.current}) 仍已达上限 (${check.limit})，请先调整预算后再恢复。`,
              );
            }
          }
          const nowTs = new Date().toISOString();
          // Isolate exit-unverified nodes to `worker_attention` PRESERVING exact (jobId, attempt) ownership! (Closes A3-MF-18 / B3-MF-12!)
          for (const [unvNodeId, unvInfo] of unverifiedExitByNode.entries()) {
            db.prepare(
              `update nodes
               set status = 'paused',
                   pause_reason = 'worker_attention',
                   attention_message = ?,
                   updated_at = ?
               where id = ? and run_id = ?
                 and active_worker_job_id = ?
                 and coalesce(active_worker_attempt, ?) = ?`,
            ).run(
              unvInfo.message,
              nowTs,
              unvNodeId,
              runId,
              unvInfo.jobId,
              unvInfo.attempt,
              unvInfo.attempt,
            );
          }
          // Reset locally user-paused nodes ONLY when clearing user_pause (not on pure budget resume if user_pause_active=1!)
          const clearUserPause = resumeMode === 'user_pause' || resumeMode === 'auto' || Number(cur.user_pause_active ?? 0) === 0;
          if (clearUserPause) {
            db.prepare(
              `update nodes
               set status = 'interrupted',
                   pause_reason = null,
                   active_owner_kind = null,
                   active_owner_id = null,
                   updated_at = ?
               where run_id = ? and status = 'paused' and pause_reason = 'user_pause'
                 and (active_owner_kind is null or active_owner_kind = 'local_engine')`,
            ).run(nowTs, runId);
          }
          // Reset ONLY exit-verified budget-paused OR budget-cancelled-anchored nodes (exact job/generation CAS! Closes C4-MF-20)
          if (isBudgetResume) {
            const budgetNodes = db
              .prepare(
                `select id, active_worker_job_id, active_worker_attempt, attempt_generation
                 from nodes
                 where run_id = ?
                   and (
                     (status = 'paused' and pause_reason = 'budget_exceeded')
                     or (status = 'pending' and active_worker_job_id is not null)
                   )`,
              )
              .all(runId) as Array<{
                id: string;
                active_worker_job_id: string | null;
                active_worker_attempt: number | null;
                attempt_generation: number | null;
              }>;
            for (const bn of budgetNodes) {
              if (unverifiedExitByNode.has(bn.id)) continue;
              // ONLY clear pending anchors that were genuinely budget-cancelled — NEVER clear already-completed deferred promotions! (C5-MF-17)
              const isPausedBudget =
                Boolean(
                  db
                    .prepare(
                      `select 1 from nodes where id = ? and run_id = ? and status = 'paused' and pause_reason = 'budget_exceeded'`,
                    )
                    .get(bn.id, runId),
                );
              if (!isPausedBudget) {
                if (!bn.active_worker_job_id || !verifiedBudgetCancelledJobIds.has(bn.active_worker_job_id)) {
                  continue;
                }
              } else if (bn.active_worker_job_id && !verifiedExitedJobIds.has(bn.active_worker_job_id)) {
                continue;
              }
              db.prepare(
                `update nodes
                 set status = 'pending',
                     pause_reason = null,
                     active_owner_kind = null,
                     active_owner_id = null,
                     active_worker_job_id = null,
                     active_worker_attempt = null,
                     last_diagnostic_code = null,
                     last_diagnostic_source = null,
                     attempt_generation = attempt_generation + 1,
                     updated_at = ?
                 where id = ? and run_id = ?
                   and (
                     (status = 'paused' and pause_reason = 'budget_exceeded')
                     or (status = 'pending' and active_worker_job_id is not null)
                   )
                   and attempt_generation = ?
                   and coalesce(active_worker_job_id, '') = ?`,
              ).run(nowTs, bn.id, runId, bn.attempt_generation ?? 1, bn.active_worker_job_id ?? '');
            }
          }
          // Clear ONLY the stop flag(s) requested by this resume, then derive final Run state!
          if (isFailedDeferredBudgetStop) {
            db.prepare(
              `update workflow_instances
               set budget_trip_json = null,
                   budget_stop_active = 0,
                   pause_reason = null,
                   updated_at = ?
               where id = ? and status = 'failed' and decision_version = ?`,
            ).run(nowTs, runId, cur.decision_version);
          } else {
            db.prepare(
              `update workflow_instances
               set budget_trip_json = case when ? = 1 then null else budget_trip_json end,
                   budget_stop_active = case when ? = 1 then 0 else budget_stop_active end,
                   user_pause_active = case when ? = 1 then 0 else user_pause_active end,
                   pause_reason = null,
                   status = 'running',
                   updated_at = ?
               where id = ? and status = 'paused' and decision_version = ?`,
            ).run(
              isBudgetResume ? 1 : 0,
              isBudgetResume ? 1 : 0,
              clearUserPause ? 1 : 0,
              nowTs,
              runId,
              cur.decision_version,
            );
          }
          const derivedAfterResume = deriveRunDecisionFactsInTx(runId);
          const upd = isDynamicUnplanned
            ? db
                .prepare(
                  `update workflow_instances
                   set status = ?, pause_reason = ?,
                       current_node_id = coalesce(?, current_node_id),
                       resume_epoch = resume_epoch + 1,
                       blueprint_status = case when ? = 'running' then 'planning' else blueprint_status end,
                       decision_version = decision_version + 1,
                       recompute_requested_seq = recompute_requested_seq + 1,
                       updated_at = ?
                   where id = ? and decision_version = ?`,
                )
                .run(
                  derivedAfterResume.status,
                  derivedAfterResume.pauseReason,
                  derivedAfterResume.focusNodeId,
                  derivedAfterResume.status,
                  nowTs,
                  runId,
                  cur.decision_version,
                )
            : db
                .prepare(
                  `update workflow_instances
                   set status = ?, pause_reason = ?,
                       current_node_id = coalesce(?, current_node_id),
                       resume_epoch = resume_epoch + 1,
                       decision_version = decision_version + 1,
                       recompute_requested_seq = recompute_requested_seq + 1,
                       updated_at = ?
                   where id = ? and decision_version = ?`,
                )
                .run(
                  derivedAfterResume.status,
                  derivedAfterResume.pauseReason,
                  derivedAfterResume.focusNodeId,
                  nowTs,
                  runId,
                  cur.decision_version,
                );
          if (upd.changes !== 1) {
            throw new Error('CHECKPOINT_STALE: 任务状态已并发变更，无法恢复执行。');
          }
          unfreezeHandle = finalizeUnfreezeIfRunningInTx(
            runId,
            derivedAfterResume.status,
            `resume_v${cur.decision_version + 1}`,
            nowTs,
          );
          if (derivedAfterResume.status === 'running') {
            unfreezeEpoch = cur.freeze_epoch;
            const liveBp = db
              .prepare('select blueprint_status from workflow_instances where id = ?')
              .get(runId) as { blueprint_status: string | null } | undefined;
            shouldLaunchDynamicPlanning =
              isDynamicUnplanned &&
              (liveBp?.blueprint_status === 'planning' || liveBp?.blueprint_status === null);
          }
        });
        tx.immediate();
      });
      });
      if (unfreezeHandle) {
        await deliverUnfreezeAfterCommit(runId, unfreezeHandle);
      } else if (unfreezeEpoch !== null && placementHubBridge) {
        await deliverLockedUnfreezeForRun(runId, unfreezeEpoch);
      }
      if (unfreezeEpoch !== null) {
        if (shouldLaunchDynamicPlanning) {
          const planGenRowResume = db
            .prepare('select coalesce(planning_generation, 0) as pg from workflow_instances where id = ?')
            .get(runId) as { pg: number } | undefined;
          launchBackground(
            runId,
            (sig, setPlanGen) => runDynamicPlanning(runId, task.prompt, undefined, sig, setPlanGen),
            { kind: 'planning', planningGeneration: Number(planGenRowResume?.pg ?? 0) },
          );
        } else {
          launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
        }
      }
      return getTaskDetail(runId);
    },

    async cancelTask(runId) {
      const existing = getTaskDetail(runId);
      if (existing.status === 'passed') {
        throw new Error('TASK_TERMINAL: 已完成的任务不可终止。');
      }
      if (existing.executor !== 'workbench') {
        if (!legacyController) {
          throw new Error(
            'LEGACY_TASK_READONLY: 旧版执行器创建的任务在当前上下文为只读，请通过原 CLI 或会话接口终止。',
          );
        }
        await legacyController.cancelRun(runId);
        return getTaskDetail(runId);
      }
      const now = new Date().toISOString();
      // Commit `cancelled` + bump `decision_version` atomically INSIDE `withProjectLifecycleLock`
      // so cancel NEVER races with reconcile or attention re-probe! (Closes B-MF-08 / B-MF-13!)
      await withProjectLifecycleLock(repoPath, async () => {
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const curWf = db
            .prepare('select status, quarantine_reason from workflow_instances where id = ?')
            .get(runId) as { status: string; quarantine_reason: string | null } | undefined;
          if (curWf?.status === 'passed') {
            throw new Error('TASK_TERMINAL: 已完成的任务不可终止。');
          }
          if (!curWf?.quarantine_reason) {
            const lockedNode = db
              .prepare(
                `select id, pending_writeback_job_id from nodes
                 where run_id = ? and pending_writeback_job_id is not null limit 1`,
              )
              .get(runId) as { id: string; pending_writeback_job_id: string } | undefined;
            const lockedExt = db
              .prepare(
                `select id, pending_writeback_job_id from external_tasks
                 where run_id = ? and pending_writeback_job_id is not null limit 1`,
              )
              .get(runId) as { id: string; pending_writeback_job_id: string } | undefined;
            if (lockedNode || lockedExt) {
              throw new Error(
                `WRITEBACK_COMMIT_PENDING: 节点 '${lockedNode?.id ?? lockedExt?.id}' 正在执行远端代码回写提交，请待回写收敛后再终止任务。`,
              );
            }
          }
          // Transition any unverified_isolated local leases into unverified_cancelled atomically
          db.prepare(
            `update local_invocation_leases
             set exit_status = 'unverified_cancelled', updated_at = ?
             where run_id = ? and exit_status = 'unverified_isolated'`,
          ).run(now, runId);
          db.prepare(
            `update external_tasks
             set status = 'cancelled', updated_at = ?
             where run_id = ? and status = 'offered' and pending_writeback_job_id is null`,
          ).run(now, runId);
          db.prepare(
            `update run_questions
             set status = 'cancelled', updated_at = ?
             where run_id = ? and status = 'open'`,
          ).run(now, runId);
          db.prepare(
            `update nodes
             set status = 'cancelled',
                 pause_reason = null,
                 active_owner_kind = null,
                 active_owner_id = null,
                 updated_at = ?
             where run_id = ? and active_owner_kind = 'local_engine' and status not in ('passed', 'cancelled')`,
          ).run(now, runId);
          db.prepare(
            `update workflow_instances
             set status = 'cancelled', pause_reason = null, queue_freeze_since_at = null,
                 run_attention_message = null,
                 planning_generation = coalesce(planning_generation, 0) + 1,
                 decision_version = decision_version + 1, updated_at = ?
             where id = ? and status != 'passed'`,
          ).run(now, runId);
        });
        tx.immediate();
      });
      });
      if (placementHubBridge) {
        await placementHubBridge.cancelJobsForRun({
          projectId: placementHubBridge.projectId,
          runId,
          cancelSource: 'operator',
          reason: '所属 Run 已由用户终止。',
        });
      }
      const active = activeRuns.get(runId);
      if (active) {
        active.reason = 'cancel';
        active.controller.abort('cancel');
        subprocessRegistry.killAll(runId, 'SIGTERM');
        await active.promise;
      }
      return getTaskDetail(runId);
    },

    async reconcileRemoteWorkerJobs(runId) {
      if (!placementHubBridge) {
        return getTaskDetail(runId);
      }
      let shouldWakeScheduler = false;
      const sessionId = getSessionIdForRun(runId);

      await withProjectLifecycleLock(repoPath, async () => {
        const wf = db
          .prepare(
            `select status, pause_reason, quarantine_reason, source_commit,
                    run_execution_epoch, user_pause_active, budget_trip_json, budget_stop_active,
                    coalesce(recompute_requested_seq, 0) as recompute_requested_seq,
                    coalesce(recompute_handled_seq, 0) as recompute_handled_seq
             from workflow_instances where id = ?`,
          )
          .get(runId) as
          | {
              status: string;
              pause_reason: string | null;
              quarantine_reason: string | null;
              source_commit: string | null;
              run_execution_epoch: number | null;
              user_pause_active: number | null;
              budget_trip_json: string | null;
              budget_stop_active: number | null;
              recompute_requested_seq: number;
              recompute_handled_seq: number;
            }
          | undefined;
        if (!wf || wf.status === 'cancelled' || wf.status === 'passed' || wf.quarantine_reason) {
          return;
        }
        // Wake scheduler if a persisted recompute request is still unhandled (e.g. post-restart after remote consumption! MF-07)
        if (
          wf.status === 'running' &&
          !wf.pause_reason &&
          Number(wf.user_pause_active ?? 0) === 0 &&
          Number(wf.budget_stop_active ?? 0) === 0 &&
          wf.recompute_requested_seq > wf.recompute_handled_seq
        ) {
          shouldWakeScheduler = true;
        }

        if (placementHubBridge.flushOutboxForRun) {
          await placementHubBridge.flushOutboxForRun(placementHubBridge.projectId, runId);
        }

        const hubJobs = await placementHubBridge.listWorkerJobsForRun(
          placementHubBridge.projectId,
          runId,
        );
        const engineJobs = hubJobs.filter((j) => j.managedBy === 'engine');
        // R5-03: Never prematurely ack `recompute_handled_seq` before `runDynamicPlanning` actually commits!
        if (engineJobs.length === 0) return;

        const nowIso = () => new Date().toISOString();

        for (const job of engineJobs) {
          const nodeRow = db
            .prepare(
              `select id, name, role, status, workspace, doc_key, expected_doc,
                      confirm_after, attempt_generation, active_worker_job_id,
                      active_worker_attempt, pause_reason, last_diagnostic_code,
                      input_source_commit, last_consumed_worker_event_key, is_parallel_writable
               from nodes where id = ? and run_id = ?`,
            )
            .get(job.nodeId, runId) as
            | {
                id: string;
                name: string | null;
                role: Role;
                status: NodeStatus;
                workspace: NodeWorkspace;
                doc_key: string | null;
                expected_doc: string | null;
                confirm_after: number | null;
                attempt_generation: number;
                active_worker_job_id: string | null;
                active_worker_attempt: number | null;
                pause_reason: WorkflowPauseReason | null;
                last_diagnostic_code: string | null;
                input_source_commit: string | null;
                last_consumed_worker_event_key: string | null;
                is_parallel_writable: number | null;
              }
            | undefined;
          if (!nodeRow) continue;
          // Enforce run_execution_epoch & attempt_generation guard (closes B-MF-08!)
          if (
            job.expectedRunExecutionEpoch != null &&
            wf.run_execution_epoch != null &&
            Number(job.expectedRunExecutionEpoch) !== Number(wf.run_execution_epoch)
          ) {
            continue;
          }
          if (
            job.writebackAttemptGeneration != null &&
            nodeRow.attempt_generation !== job.writebackAttemptGeneration
          ) {
            continue;
          }

          // Case A/B/C: Unanchored queued engine job -> attach anchor with strict `active_owner_kind IS NULL` CAS! (Closes B-MF-06 / B-MF-07!)
          if (job.status === 'queued' && !job.anchorCommitted) {
            const needsApproval = await doesEngineJobNeedCrossBoundaryApproval(job);
            const ts = nowIso();
            let anchoredOk = false;
            let unfreezeAfterAnchor: {
              freezeEpoch: number;
              outboxDedupKey: string;
              frozenAtIso?: string | null;
              onlyHandoffClaims?: boolean;
            } | null = null;
            let reanchorFreezeInfo: { freezeEpoch: number; outboxDedupKey: string } | null = null;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                const wfInTx = db
                  .prepare(
                    `select status, quarantine_reason, coalesce(run_execution_epoch, 1) as run_execution_epoch
                     from workflow_instances where id = ?`,
                  )
                  .get(runId) as
                  | { status: string; quarantine_reason: string | null; run_execution_epoch: number }
                  | undefined;
                if (
                  !wfInTx ||
                  wfInTx.status === 'cancelled' ||
                  wfInTx.status === 'passed' ||
                  wfInTx.status === 'failed' ||
                  wfInTx.quarantine_reason !== null
                ) {
                  return;
                }
                if (
                  job.expectedRunExecutionEpoch != null &&
                  Number(wfInTx.run_execution_epoch) !== job.expectedRunExecutionEpoch
                ) {
                  return;
                }
                // Allow either fresh unowned attach (`active_owner_kind IS NULL`) OR re-anchoring SAME job after reassign,
                // ONLY from valid pre-states (NEVER overwrite 'passed' or 'failed' nodes! B4-MF-03)
                const upd = db
                  .prepare(
                    `update nodes
                     set active_owner_kind = 'remote_engine',
                         active_owner_id = ?,
                         active_worker_job_id = ?,
                         active_worker_attempt = ?,
                         resolved_worker_id = coalesce(?, resolved_worker_id),
                         input_source_commit = coalesce(?, input_source_commit),
                         status = ?,
                         pause_reason = ?,
                         attention_message = null,
                         updated_at = ?
                     where id = ? and run_id = ? and attempt_generation = ?
                       and status in ('pending', 'interrupted', 'blocked', 'paused')
                       and (active_owner_kind is null or (active_owner_kind = 'remote_engine' and active_worker_job_id = ?))`,
                  )
                  .run(
                    job.id,
                    job.id,
                    job.attempt,
                    job.targetWorkerId,
                    job.writebackSourceCommit ?? wf.source_commit,
                    needsApproval ? 'paused' : 'pending',
                    needsApproval ? 'awaiting_worker_approval' : null,
                    ts,
                    nodeRow.id,
                    runId,
                    nodeRow.attempt_generation,
                    job.id,
                  );
                anchoredOk = upd.changes === 1;
                if (!anchoredOk) return;
                const derived = deriveRunDecisionFactsInTx(runId);
                db.prepare(
                  `update workflow_instances
                   set status = ?, pause_reason = ?,
                       current_node_id = coalesce(?, current_node_id),
                       decision_version = decision_version + 1,
                       updated_at = ?
                   where id = ? and status not in ('cancelled', 'passed', 'failed')`,
                ).run(
                  derived.status,
                  derived.pauseReason,
                  derived.focusNodeId,
                  ts,
                  runId,
                );
                // R10-01 / R11-01 / R14-03: Delegate anchor-recovery freeze cycle & durable outbox to the
                // single unified helper so normal dispatch, attachment, and crash recovery share identical semantics!
                if (derived.status !== 'running') {
                  reanchorFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
                    runId,
                    `reanchor_${job.id}_a${job.attempt}`,
                    ts,
                  );
                }
                unfreezeAfterAnchor = finalizeUnfreezeIfRunningInTx(
                  runId,
                  derived.status,
                  `reanchor_${job.id}_a${job.attempt}`,
                  ts,
                );
              });
              tx.immediate();
            });
            if (anchoredOk) {
              const hubReanchorOk = await placementHubBridge.commitEngineJobAnchor({
                jobId: job.id,
                attempt: job.attempt,
              });
              let reanchorVerified = Boolean(hubReanchorOk);
              if (!reanchorVerified) {
                const freshReanchorJob = await placementHubBridge.getWorkerJob(job.id);
                reanchorVerified = Boolean(
                  freshReanchorJob &&
                    freshReanchorJob.id === job.id &&
                    freshReanchorJob.attempt === job.attempt &&
                    freshReanchorJob.anchorCommitted &&
                    (freshReanchorJob.status === 'queued' ||
                      freshReanchorJob.status === 'leased' ||
                      freshReanchorJob.status === 'running'),
                );
              }
              if (!reanchorVerified) {
                // R18-08 / R19-07: Hub rejected anchor (e.g., job cancelled concurrently): rollback Project
                // ownership, clear stale freeze anchor (unfreeze outbox), AND bump `recompute_requested_seq`!
                const rbTs = nowIso();
                let unfreezeOnReanchorRb: { freezeEpoch: number; outboxDedupKey: string; frozenAtIso?: string | null; onlyHandoffClaims?: boolean } | null = null;
                await writeQueue.enqueue(() => {
                  const tx = db.transaction(() => {
                    const rbUpd = db
                      .prepare(
                        `update nodes
                         set status = 'pending',
                             pause_reason = null,
                             active_owner_kind = null,
                             active_owner_id = null,
                             active_worker_job_id = null,
                             active_worker_attempt = null,
                             updated_at = ?
                         where id = ? and run_id = ? and attempt_generation = ?
                           and active_owner_kind = 'remote_engine' and active_worker_job_id = ?`,
                      )
                      .run(rbTs, nodeRow.id, runId, nodeRow.attempt_generation, job.id);
                    if (rbUpd.changes === 1) {
                      const derivedRb = deriveRunDecisionFactsInTx(runId);
                      db.prepare(
                        `update workflow_instances
                         set status = ?,
                             pause_reason = ?,
                             current_node_id = coalesce(?, current_node_id),
                             paused_at = case when ? = 'running' then null else paused_at end,
                             recompute_requested_seq = case when ? = 'running' then coalesce(recompute_requested_seq, 0) + 1 else recompute_requested_seq end,
                             updated_at = ?
                         where id = ? and status not in ('cancelled', 'passed', 'failed')
                           and coalesce(pause_reason, '') != 'budget_exceeded'`,
                      ).run(
                        derivedRb.status,
                        derivedRb.pauseReason,
                        derivedRb.focusNodeId,
                        derivedRb.status,
                        derivedRb.status,
                        rbTs,
                        runId,
                      );
                      unfreezeOnReanchorRb = finalizeUnfreezeIfRunningInTx(
                        runId,
                        derivedRb.status,
                        `reanchor_rb_${job.id}_a${job.attempt}`,
                        rbTs,
                      );
                    }
                  });
                  tx.immediate();
                });
                if (unfreezeOnReanchorRb) {
                  await deliverUnfreezeAfterCommit(runId, unfreezeOnReanchorRb, { alreadyLocked: true });
                }
                continue;
              }
              if (unfreezeAfterAnchor) {
                await deliverUnfreezeAfterCommit(runId, unfreezeAfterAnchor, { alreadyLocked: true });
              }
              if (reanchorFreezeInfo !== null) {
                const rfi = reanchorFreezeInfo as { freezeEpoch: number; outboxDedupKey: string; reblockAtIso: string };
                await deliverLockedFreezeForRun(runId, rfi.freezeEpoch, {
                  alreadyLocked: true,
                  outboxDedupKey: rfi.outboxDedupKey,
                  reblockAtIso: rfi.reblockAtIso,
                });
              }
            }
            continue;
          }

          if (
            nodeRow.active_worker_job_id !== job.id ||
            (nodeRow.active_worker_attempt != null && nodeRow.active_worker_attempt !== job.attempt)
          ) {
            continue;
          }

          // Sync project node status pending -> running when remote worker actually started! (C5-MF-10)
          if (job.status === 'running' && nodeRow.status === 'pending') {
            const runSyncTs = nowIso();
            await writeQueue.enqueue(() => {
              db.prepare(
                `update nodes set status = 'running', updated_at = ?
                 where id = ? and run_id = ? and active_owner_kind = 'remote_engine'
                   and active_worker_job_id = ? and active_worker_attempt = ? and status = 'pending'`,
              ).run(runSyncTs, nodeRow.id, runId, job.id, job.attempt);
            });
          }

          // R6-02: Recover node if Hub prematurely expired queue TTL while frozen, Project consumed `queue_ttl_expired`,
          // and delayed freeze/unfreeze subsequently restored the exact same (job, attempt, gen) back to queued/leased/running!
          if (
            (job.status === 'queued' || job.status === 'leased' || job.status === 'running') &&
            nodeRow.status === 'paused' &&
            nodeRow.pause_reason === 'worker_attention' &&
            nodeRow.last_diagnostic_code === 'queue_ttl_expired' &&
            nodeRow.active_worker_job_id === job.id &&
            nodeRow.active_worker_attempt === job.attempt
          ) {
            const recTs = nowIso();
            let recoveredToRunning = false;
            let unfreezeRecHandle: { freezeEpoch: number; outboxDedupKey: string; frozenAtIso: string | null } | null = null;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                const nRec = db
                  .prepare(
                    `update nodes
                     set status = ?,
                         pause_reason = null,
                         attention_message = null,
                         last_diagnostic_code = null,
                         last_diagnostic_source = null,
                         last_consumed_worker_event_key = null,
                         updated_at = ?
                     where id = ? and run_id = ? and attempt_generation = ?
                       and active_worker_job_id = ? and active_worker_attempt = ?
                       and status = 'paused' and pause_reason = 'worker_attention'
                       and last_diagnostic_code = 'queue_ttl_expired'`,
                  )
                  .run(
                    job.status === 'running' ? 'running' : 'pending',
                    recTs,
                    nodeRow.id,
                    runId,
                    nodeRow.attempt_generation,
                    job.id,
                    job.attempt,
                  );
                if (nRec.changes !== 1) return;
                db.prepare(
                  `delete from execution_attempts
                   where id = ? and status = 'interrupted' and diagnostic_code = 'queue_ttl_expired'`,
                ).run(`att_wjob_${job.id}_a${job.attempt}`);
                const derivedRec = deriveRunDecisionFactsInTx(runId);
                db.prepare(
                  `update workflow_instances
                   set status = ?,
                       pause_reason = ?,
                       current_node_id = coalesce(?, current_node_id),
                       paused_at = case when ? = 'running' then null else paused_at end,
                       decision_version = decision_version + 1,
                       updated_at = ?
                   where id = ? and status not in ('cancelled', 'passed', 'failed')`,
                ).run(
                  derivedRec.status,
                  derivedRec.pauseReason,
                  derivedRec.focusNodeId,
                  derivedRec.status,
                  recTs,
                  runId,
                );
                unfreezeRecHandle = finalizeUnfreezeIfRunningInTx(
                  runId,
                  derivedRec.status,
                  `ttl_rec_${job.id}_a${job.attempt}`,
                  recTs,
                );
                recoveredToRunning = derivedRec.status === 'running';
              });
              tx.immediate();
            });
            if (unfreezeRecHandle) {
              await deliverUnfreezeAfterCommit(runId, unfreezeRecHandle, { alreadyLocked: true });
            }
            if (recoveredToRunning) {
              await emitEvent(sessionId, 'workflow/status', { runId, status: 'running' });
            }
            continue;
          }

          // Approval granted sync using shared authoritative approval predicate + deriveRunDecisionFactsInTx (closes B5-MF-09!)
          if (
            (job.status === 'queued' || job.status === 'leased' || job.status === 'running') &&
            nodeRow.status === 'paused' &&
            nodeRow.pause_reason === 'awaiting_worker_approval' &&
            !(await doesEngineJobNeedCrossBoundaryApproval(job))
          ) {
            const ts = nowIso();
            let exitedApprovalFreezeEpoch: number | null = null;
            let unfreezeApprovalHandle: { freezeEpoch: number; outboxDedupKey: string } | null = null;
            let approvalDerivedStatus: WorkflowStatus = 'running';
            let approvalDerivedPauseReason: WorkflowPauseReason | null = null;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                const feRow = db
                  .prepare('select freeze_epoch from workflow_instances where id = ?')
                  .get(runId) as { freeze_epoch: number } | undefined;
                db.prepare(
                  `update nodes
                   set status = 'pending', pause_reason = null, updated_at = ?
                   where id = ? and run_id = ? and active_worker_job_id = ? and status = 'paused' and pause_reason = 'awaiting_worker_approval'`,
                ).run(ts, nodeRow.id, runId, job.id);
                const derived = deriveRunDecisionFactsInTx(runId);
                approvalDerivedStatus = derived.status;
                approvalDerivedPauseReason = derived.pauseReason;
                db.prepare(
                  `update workflow_instances
                   set status = ?, pause_reason = ?,
                       current_node_id = coalesce(?, current_node_id),
                       paused_at = case when ? = 'running' then null else paused_at end,
                       decision_version = decision_version + 1, updated_at = ?
                   where id = ? and status not in ('cancelled', 'passed', 'failed')`,
                ).run(derived.status, derived.pauseReason, derived.focusNodeId, derived.status, ts, runId);
                unfreezeApprovalHandle = finalizeUnfreezeIfRunningInTx(
                  runId,
                  derived.status,
                  `worker_approval_${job.id}_a${job.attempt}`,
                  ts,
                );
                if (derived.status === 'running' && feRow) {
                  exitedApprovalFreezeEpoch = Number(feRow.freeze_epoch);
                }
              });
              tx.immediate();
            });
            if (unfreezeApprovalHandle) {
              await deliverUnfreezeAfterCommit(runId, unfreezeApprovalHandle, { alreadyLocked: true });
              await emitEvent(sessionId, 'workflow/status', {
                runId,
                status: approvalDerivedStatus,
                ...(approvalDerivedPauseReason ? { pauseReason: approvalDerivedPauseReason } : {}),
              });
            } else if (exitedApprovalFreezeEpoch !== null) {
              await deliverLockedUnfreezeForRun(runId, exitedApprovalFreezeEpoch, null, { alreadyLocked: true });
              await emitEvent(sessionId, 'workflow/status', {
                runId,
                status: approvalDerivedStatus,
                ...(approvalDerivedPauseReason ? { pauseReason: approvalDerivedPauseReason } : {}),
              });
            }
            continue;
          }

          // Terminal: `completed` (and writeback landed or not required)
          if (
            job.status === 'completed' &&
            (job.writebackCommitState === null || job.writebackCommitState === 'landed')
          ) {
            // Verify budget settlement BEFORE consuming remote completion (closes B-MF-15!)
            if (placementHubBridge.verifyJobAttemptsBudgetSettled) {
              const compProof = await placementHubBridge.verifyJobAttemptsBudgetSettled(job.id, {
                requirePhysicalExitVerified: true,
              });
              if (!compProof.ok) {
                continue;
              }
            }
            const ts = nowIso();
            const landedCommit = job.writebackNewOid ?? null;
            const landedBranch = job.writebackTargetRef
              ? job.writebackTargetRef.replace(/^refs\/heads\//u, '')
              : null;

            // Re-read authoritative Run & Node authorization BEFORE any Git promotion or Artifact side effect! (B3-MF-05 / B3-MF-15)
            const preGitWf = db
              .prepare(
                `select status, source_commit, user_pause_active, budget_trip_json, budget_stop_active,
                        quarantine_reason, coalesce(run_execution_epoch, 1) as run_execution_epoch
                 from workflow_instances where id = ?`,
              )
              .get(runId) as
              | {
                  status: string;
                  source_commit: string | null;
                  user_pause_active: number | null;
                  budget_trip_json: string | null;
                  budget_stop_active: number | null;
                  quarantine_reason: string | null;
                  run_execution_epoch: number;
                }
              | undefined;
            const preGitNode = db
              .prepare(
                `select 1 from nodes
                 where id = ? and run_id = ? and active_owner_kind = 'remote_engine'
                   and active_worker_job_id = ? and active_worker_attempt = ? and attempt_generation = ?`,
              )
              .get(nodeRow.id, runId, job.id, job.attempt, nodeRow.attempt_generation);
            if (
              !preGitWf ||
              !preGitNode ||
              preGitWf.status === 'cancelled' ||
              preGitWf.status === 'passed' ||
              preGitWf.status === 'failed' ||
              preGitWf.quarantine_reason !== null ||
              (job.expectedRunExecutionEpoch != null &&
                Number(preGitWf.run_execution_epoch) !== job.expectedRunExecutionEpoch)
            ) {
              continue;
            }

            // Serial delivery promotion when eligible (writable commit, single serial input matching live source_commit, no parallel siblings)
            let promotedDeliverySha: string | null = null;
            const isDeferredDueToPause =
              Number(preGitWf.user_pause_active ?? 0) === 1 ||
              preGitWf.budget_trip_json !== null ||
              Number(preGitWf.budget_stop_active ?? 0) === 1;
            const parallelSiblings =
              Number(nodeRow.is_parallel_writable ?? 0) === 1 ||
              Boolean(
                db
                  .prepare(
                    `select 1 from nodes
                     where run_id = ? and id != ? and workspace = 'worktree'
                       and (status in ('running', 'paused') or active_worker_job_id is not null)
                     limit 1`,
                  )
                  .get(runId, nodeRow.id),
              );
            const serialPromoGitState = await probeGitRepositoryState(commandGateway, repoPath);
            const needsSerialPromotion =
              Boolean(landedCommit) &&
              !parallelSiblings &&
              Boolean(nodeRow.input_source_commit) &&
              Boolean(preGitWf.source_commit) &&
              nodeRow.input_source_commit === preGitWf.source_commit &&
              serialPromoGitState === 'git';
            if (Boolean(landedCommit) && !parallelSiblings && serialPromoGitState === 'error') {
              continue;
            }
            if (needsSerialPromotion && isDeferredDueToPause) {
              // Defer consuming serial delivery commit while paused instead of silently skipping promotion! (B3-MF-15)
              continue;
            }
            if (needsSerialPromotion && landedCommit) {
              const deliveryRef = await worktreeManager.ensureRunBranch({
                repoPath,
                runId,
                baseRef: 'HEAD',
              });
              const deliveryFullRef = deliveryRef.startsWith('refs/')
                ? deliveryRef
                : `refs/heads/${deliveryRef}`;
              // Persist durable pending_promotion_json BEFORE Git CAS so mid-crash recovery is idempotent! (B4-MF-12 / C4-MF-05)
              const promoPayload = JSON.stringify({
                jobId: job.id,
                attempt: job.attempt,
                oldOid: preGitWf.source_commit,
                newOid: landedCommit,
                branch: landedBranch,
              });
              const existingPromoRow = db
                .prepare('select pending_promotion_json from nodes where id = ? and run_id = ?')
                .get(nodeRow.id, runId) as { pending_promotion_json: string | null } | undefined;
              const currentDeliveryOid = await readGitRefOid(repoPath, deliveryFullRef);
              let alreadyPromotedBeforeCrash = false;
              if (currentDeliveryOid === landedCommit && existingPromoRow?.pending_promotion_json) {
                try {
                  const parsedPromo = JSON.parse(existingPromoRow.pending_promotion_json) as {
                    jobId?: string;
                    newOid?: string;
                  };
                  if (parsedPromo.jobId === job.id && parsedPromo.newOid === landedCommit) {
                    alreadyPromotedBeforeCrash = true;
                  }
                } catch {
                  alreadyPromotedBeforeCrash = false;
                }
              }
              if (!alreadyPromotedBeforeCrash) {
                await writeQueue.enqueue(() => {
                  db.prepare(
                    `update nodes set pending_promotion_json = ?, updated_at = ?
                     where id = ? and run_id = ? and active_worker_job_id = ? and attempt_generation = ?`,
                  ).run(promoPayload, nowIso(), nodeRow.id, runId, job.id, nodeRow.attempt_generation);
                });
                await withRepoWritebackLock(repoPath, async () => {
                  await executeGitUpdateRefCasInteractiveLocked(repoPath, {
                    ref: deliveryFullRef,
                    newOid: landedCommit,
                    expectedOldOid: preGitWf.source_commit,
                    verifySourceRef: landedBranch
                      ? { ref: `refs/heads/${landedBranch}`, expectedOid: landedCommit }
                      : undefined,
                  });
                });
              }
              promotedDeliverySha = landedCommit;
            }

            // Separate handoff summary from public document summary so isolated reviewers NEVER see upstream handoff via doc index! (Closes B-MF-24!)
            const docContent =
              job.result && typeof job.result.documentContent === 'string' && job.result.documentContent.trim()
                ? job.result.documentContent.trim()
                : null;
            const handoffSummaryText =
              job.result && typeof job.result.summary === 'string' && job.result.summary.trim()
                ? job.result.summary.trim()
                : docContent?.slice(0, 240) ?? `远端 Worker 完成节点 ${nodeRow.name ?? nodeRow.id}`;
            const publicDocSummary = docContent
              ? (docContent
                  .split(/\r?\n/u)
                  .map((l) => l.replace(/^#+\s*/u, '').trim())
                  .find((l) => l.length > 0) ?? `节点 ${nodeRow.name ?? nodeRow.id} 固化产物`).slice(0, 200)
              : `节点 ${nodeRow.name ?? nodeRow.id} 固化产物`;

            const confirmAfter = Boolean(nodeRow.confirm_after);
            const attemptId = `att_wjob_${job.id}_a${job.attempt}`;
            const roleRunId = `rr_wjob_${job.id}_a${job.attempt}`;
            const handoffEntryId = `ctx_handoff_${runId}_${nodeRow.id}_g${nodeRow.attempt_generation}_a${job.attempt}`;
            const remoteUsageRaw =
              job.result &&
              job.result.usage &&
              typeof job.result.usage === 'object' &&
              !Array.isArray(job.result.usage)
                ? (job.result.usage as Record<string, unknown>)
                : null;
            const remInTok = typeof remoteUsageRaw?.inputTokens === 'number' ? remoteUsageRaw.inputTokens : null;
            const remOutTok = typeof remoteUsageRaw?.outputTokens === 'number' ? remoteUsageRaw.outputTokens : null;
            const remCostUsd = typeof remoteUsageRaw?.costUsd === 'number' ? remoteUsageRaw.costUsd : null;

            // Pre-check authorization & persist deterministic idempotent artifact BEFORE clearing node anchor!
            // If crash occurs after artifact write and before node commit, next reconcile replays idempotently without loss;
            // if Run is already cancelled/quarantined/epoch-stale, zero artifact is written! (B3-MF-20 / C3-MF-24)
            const preArtWf = db
              .prepare(
                `select status, quarantine_reason, coalesce(run_execution_epoch, 1) as run_execution_epoch
                 from workflow_instances where id = ?`,
              )
              .get(runId) as
              | { status: string; quarantine_reason: string | null; run_execution_epoch: number }
              | undefined;
            const preArtNode = db
              .prepare(
                `select 1 from nodes
                 where id = ? and run_id = ? and active_owner_kind = 'remote_engine'
                   and active_worker_job_id = ? and active_worker_attempt = ? and attempt_generation = ?`,
              )
              .get(nodeRow.id, runId, job.id, job.attempt, nodeRow.attempt_generation);
            if (
              !preArtWf ||
              !preArtNode ||
              preArtWf.status === 'cancelled' ||
              preArtWf.status === 'passed' ||
              preArtWf.status === 'failed' ||
              preArtWf.quarantine_reason !== null ||
              (job.expectedRunExecutionEpoch != null &&
                Number(preArtWf.run_execution_epoch) !== job.expectedRunExecutionEpoch)
            ) {
              continue;
            }
            if (docContent || nodeRow.doc_key) {
              const artBody = docContent ?? `# ${nodeRow.expected_doc ?? nodeRow.name ?? nodeRow.id}\n\n${publicDocSummary}`;
              const wArtId = `artifact_wjob_${job.id}_a${job.attempt}`;
              await artifactStore.writeArtifact({
                id: wArtId,
                runId,
                nodeId: nodeRow.id,
                type: nodeRow.doc_key ?? 'output',
                ...(nodeRow.doc_key ? { docKey: nodeRow.doc_key } : {}),
                content: artBody,
                summary: publicDocSummary,
                originKind: 'remote_worker',
                originWorkerId: job.assignedWorkerId ?? job.targetWorkerId ?? null,
                originJobId: job.id,
              });
            }

            let committedCompletion = false;
            let derivedAfterComplete: ReturnType<typeof deriveRunDecisionFactsInTx> | null = null;
            let completeFreezeInfo: { freezeEpoch: number; outboxDedupKey: string } | null = null;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                // Re-verify Run validity, quarantine & run_execution_epoch INSIDE transaction BEFORE committing ANY completion facts!
                const wfInTx = db
                  .prepare(
                    `select status, quarantine_reason, coalesce(run_execution_epoch, 1) as run_execution_epoch
                     from workflow_instances where id = ?`,
                  )
                  .get(runId) as
                  | { status: string; quarantine_reason: string | null; run_execution_epoch: number }
                  | undefined;
                if (
                  !wfInTx ||
                  wfInTx.status === 'cancelled' ||
                  wfInTx.status === 'passed' ||
                  wfInTx.status === 'failed' ||
                  wfInTx.quarantine_reason !== null
                ) {
                  return;
                }
                if (
                  job.expectedRunExecutionEpoch != null &&
                  Number(wfInTx.run_execution_epoch) !== job.expectedRunExecutionEpoch
                ) {
                  return;
                }
                const nodeUpd = db
                  .prepare(
                    `update nodes
                     set status = ?,
                         pause_reason = ?,
                         active_owner_kind = null,
                         active_owner_id = null,
                         active_worker_job_id = null,
                         active_worker_attempt = null,
                         pending_promotion_json = null,
                         last_consumed_worker_event_key = null,
                         attention_message = null,
                         branch_name = coalesce(?, branch_name),
                         commit_sha = coalesce(?, commit_sha),
                         effective_output_commit = coalesce(?, ?, effective_output_commit),
                         token_input = coalesce(?, token_input),
                         token_output = coalesce(?, token_output),
                         cost_usd = coalesce(?, cost_usd),
                         updated_at = ?
                     where id = ? and run_id = ? and active_owner_kind = 'remote_engine'
                       and active_worker_job_id = ? and active_worker_attempt = ? and attempt_generation = ?`,
                  )
                  .run(
                    confirmAfter ? 'paused' : 'passed',
                    confirmAfter ? 'confirm_checkpoint' : null,
                    landedBranch,
                    landedCommit,
                    landedCommit,
                    nodeRow.input_source_commit,
                    remInTok,
                    remOutTok,
                    remCostUsd,
                    ts,
                    nodeRow.id,
                    runId,
                    job.id,
                    job.attempt,
                    nodeRow.attempt_generation,
                  );
                if (nodeUpd.changes !== 1) {
                  return;
                }
                committedCompletion = true;
                // Record canonical `placement_kind = 'worker'`
                db.prepare(
                  `insert or ignore into execution_attempts (
                     id, run_id, node_id, kind, role_id, attempt_generation, status,
                     driver, model, placement_kind, worker_job_id, worker_attempt, worker_id,
                     source_commit, started_at, completed_at
                   ) values (?, ?, ?, 'node', ?, ?, 'passed', ?, ?, 'worker', ?, ?, ?, ?, ?, ?)`,
                ).run(
                  attemptId,
                  runId,
                  nodeRow.id,
                  nodeRow.role,
                  nodeRow.attempt_generation,
                  job.driver,
                  typeof job.payload.model === 'string' ? job.payload.model : null,
                  job.id,
                  job.attempt,
                  job.assignedWorkerId ?? job.targetWorkerId,
                  landedCommit ?? nodeRow.input_source_commit,
                  job.createdAt,
                  ts,
                );
                // Record provider_invocations for remote execution audit & cost/token telemetry
                const remCachedTok =
                  typeof remoteUsageRaw?.cachedTokens === 'number' ? remoteUsageRaw.cachedTokens : null;
                const remCacheWriteTok =
                  typeof remoteUsageRaw?.cacheWriteTokens === 'number'
                    ? remoteUsageRaw.cacheWriteTokens
                    : null;
                const remTotalInTok =
                  remInTok !== null
                    ? remInTok + (remCachedTok ?? 0) + (remCacheWriteTok ?? 0)
                    : null;
                db.prepare(
                  `insert or ignore into provider_invocations (
                     id, attempt_id, run_id, node_id, driver, model,
                     exit_code, input_tokens, cached_input_tokens, cache_write_tokens,
                     output_tokens, total_input_tokens, cost_usd, created_at
                   ) values (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
                ).run(
                  `pinv_wjob_${job.id}_a${job.attempt}`,
                  attemptId,
                  runId,
                  nodeRow.id,
                  job.driver ?? 'worker',
                  typeof job.payload.model === 'string' ? job.payload.model : null,
                  remInTok,
                  remCachedTok,
                  remCacheWriteTok,
                  remOutTok,
                  remTotalInTok,
                  remCostUsd,
                  ts,
                );
                db.prepare(
                  `insert or ignore into role_runs (
                     id, run_id, node_id, role, status, started_at, completed_at, attempt_generation
                   ) values (?, ?, ?, ?, 'passed', ?, ?, ?)`,
                ).run(roleRunId, runId, nodeRow.id, nodeRow.role, job.createdAt, ts, nodeRow.attempt_generation);
                db.prepare(
                  `insert or ignore into task_context_entries (
                     id, run_id, kind, node_id, content, status, attempt_generation,
                     origin_kind, origin_worker_id, origin_job_id, created_at
                   ) values (?, ?, 'handoff', ?, ?, 'active', ?, 'remote_worker', ?, ?, ?)`,
                ).run(
                  handoffEntryId,
                  runId,
                  nodeRow.id,
                  truncateHandoffBrief(handoffSummaryText).text,
                  nodeRow.attempt_generation,
                  job.assignedWorkerId ?? job.targetWorkerId ?? null,
                  job.id,
                  ts,
                );

                if (promotedDeliverySha) {
                  db.prepare(
                    `update workflow_instances set source_commit = ?, updated_at = ? where id = ?`,
                  ).run(promotedDeliverySha, ts, runId);
                }
                derivedAfterComplete = deriveRunDecisionFactsInTx(runId);
                db.prepare(
                  `update workflow_instances
                   set status = ?,
                       pause_reason = ?,
                       current_node_id = coalesce(?, current_node_id),
                       freeze_epoch = case
                         when ? = 'paused' and coalesce(?, '') != 'budget_exceeded' and queue_freeze_since_at is null
                           then freeze_epoch + 1
                         else freeze_epoch
                       end,
                       queue_freeze_since_at = case
                         when ? = 'paused' and coalesce(?, '') != 'budget_exceeded'
                           then coalesce(queue_freeze_since_at, ?)
                         else queue_freeze_since_at
                       end,
                       paused_at = case when ? = 'paused' then coalesce(paused_at, ?) else paused_at end,
                       decision_version = decision_version + 1,
                       recompute_requested_seq = recompute_requested_seq + 1,
                       updated_at = ?
                   where id = ? and status not in ('cancelled', 'passed', 'failed')`,
                ).run(
                  derivedAfterComplete.status,
                  derivedAfterComplete.pauseReason,
                  derivedAfterComplete.focusNodeId,
                  derivedAfterComplete.status,
                  derivedAfterComplete.pauseReason,
                  derivedAfterComplete.status,
                  derivedAfterComplete.pauseReason,
                  ts,
                  derivedAfterComplete.status,
                  ts,
                  ts,
                  runId,
                );
                if (derivedAfterComplete.status === 'paused') {
                  completeFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
                    runId,
                    `reconcile_complete_${job.id}_a${job.attempt}`,
                    ts,
                  );
                }
              });
              tx.immediate();
            });
            if (!committedCompletion) continue;
            if (completeFreezeInfo !== null) {
              const cfi = completeFreezeInfo as { freezeEpoch: number; outboxDedupKey: string };
              await deliverLockedFreezeForRun(runId, cfi.freezeEpoch, {
                alreadyLocked: true,
                outboxDedupKey: cfi.outboxDedupKey,
              });
            }

            await emitEvent(sessionId, 'node/status', {
              runId,
              nodeId: nodeRow.id,
              status: confirmAfter ? 'paused' : 'passed',
            });
            // Wake scheduler ONLY when derived Run status is 'running' (preserves fallback_choice & all decisions! Closes B-MF-11 / C-MF-15!)
            if (
              !confirmAfter &&
              !isDeferredDueToPause &&
              derivedAfterComplete !== null &&
              (derivedAfterComplete as { status: WorkflowStatus }).status === 'running'
            ) {
              shouldWakeScheduler = true;
            }
            continue;
          }

          // Terminal: non-success matrix (`failed`, `interrupted`, `needs_worker_attention`, `conflict`, `post_commit_conflict`, `cancelled`)
          const eventKey = `${job.id}:${job.attempt}:${job.status}:${job.writebackCommitState ?? 'none'}:${job.cancelSource ?? 'none'}:${job.attentionReason ?? 'none'}`;
          if (nodeRow.last_consumed_worker_event_key === eventKey) {
            continue;
          }

          const isConflictState =
            job.writebackCommitState === 'conflict' ||
            job.writebackCommitState === 'post_commit_conflict';

          const hubAttemptMeta = placementHubBridge?.getWorkerAttempt
            ? await placementHubBridge.getWorkerAttempt(job.id, job.attempt)
            : null;
          // Strictly honor Hub attempt-level diagnostic_code; NEVER fabricate diagnostics for legacy NULL rows!
          const authoritativeRemoteDiag = hubAttemptMeta?.diagnosticCode ?? null;

          if (job.status === 'failed' && (job.writebackCommitState === null || job.writebackCommitState === 'rolled_back')) {
            const ts = nowIso();
            const failedAttemptId = `att_wjob_${job.id}_a${job.attempt}`;
            let wfFailedTransitioned = false;
            let failFreezeInfo: { freezeEpoch: number; outboxDedupKey: string } | null = null;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                const nUpd = db
                  .prepare(
                    `update nodes
                     set status = 'failed',
                         pause_reason = null,
                         active_owner_kind = null,
                         active_owner_id = null,
                         active_worker_job_id = null,
                         active_worker_attempt = null,
                         last_diagnostic_code = ?,
                         last_diagnostic_source = 'remote_hub',
                         attention_message = ?,
                         last_consumed_worker_event_key = ?,
                         updated_at = ?
                     where id = ? and run_id = ? and active_owner_kind = 'remote_engine'
                       and active_worker_job_id = ? and active_worker_attempt = ?`,
                  )
                  .run(
                    authoritativeRemoteDiag,
                    job.errorMessage ?? '远端 Worker 执行失败',
                    eventKey,
                    ts,
                    nodeRow.id,
                    runId,
                    job.id,
                    job.attempt,
                  );
                if (nUpd.changes !== 1) return;
                // Record failed remote execution_attempts row with canonical `placement_kind = 'worker'` and Hub-authoritative diagnostic_code!
                db.prepare(
                  `insert or ignore into execution_attempts (
                     id, run_id, node_id, kind, role_id, attempt_generation, status,
                     driver, model, placement_kind, worker_job_id, worker_attempt, worker_id,
                     diagnostic_code, error_message, started_at, completed_at
                   ) values (?, ?, ?, 'node', ?, ?, 'failed', ?, ?, 'worker', ?, ?, ?, ?, ?, ?, ?)`,
                ).run(
                  failedAttemptId,
                  runId,
                  nodeRow.id,
                  nodeRow.role,
                  nodeRow.attempt_generation,
                  job.driver,
                  typeof job.payload.model === 'string' ? job.payload.model : null,
                  job.id,
                  job.attempt,
                  job.assignedWorkerId ?? job.targetWorkerId,
                  authoritativeRemoteDiag,
                  job.errorMessage ?? '远端 Worker 执行失败',
                  job.createdAt,
                  ts,
                );
                // Use unified decision derivation so parallel active remote/local siblings can finish & be consumed! (MF-06)
                const derivedFail = deriveRunDecisionFactsInTx(runId);
                const wfFailUpd = db
                  .prepare(
                    `update workflow_instances
                     set status = ?, pause_reason = ?,
                         current_node_id = coalesce(?, current_node_id),
                         freeze_epoch = case
                           when ? = 'paused' and coalesce(?, '') != 'budget_exceeded' and queue_freeze_since_at is null
                             then freeze_epoch + 1
                           else freeze_epoch
                         end,
                         queue_freeze_since_at = case
                           when ? = 'paused' and coalesce(?, '') != 'budget_exceeded'
                             then coalesce(queue_freeze_since_at, ?)
                           else queue_freeze_since_at
                         end,
                         paused_at = case when ? = 'paused' then coalesce(paused_at, ?) else paused_at end,
                         decision_version = decision_version + 1,
                         recompute_requested_seq = recompute_requested_seq + 1, updated_at = ?
                     where id = ? and status = 'running' and coalesce(pause_reason, '') != 'budget_exceeded'
                       and coalesce(budget_stop_active, 0) = 0`,
                  )
                  .run(
                    derivedFail.status,
                    derivedFail.pauseReason,
                    derivedFail.focusNodeId,
                    derivedFail.status,
                    derivedFail.pauseReason,
                    derivedFail.status,
                    derivedFail.pauseReason,
                    ts,
                    derivedFail.status,
                    ts,
                    ts,
                    runId,
                  );
                if (wfFailUpd.changes === 1 && derivedFail.status === 'paused') {
                  failFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
                    runId,
                    `reconcile_fail_${job.id}_a${job.attempt}`,
                    ts,
                  );
                }
                if (wfFailUpd.changes === 1 && derivedFail.status === 'failed') {
                  db.prepare(
                    `update run_questions set status = 'cancelled', updated_at = ?
                     where run_id = ? and status = 'open'`,
                  ).run(ts, runId);
                  wfFailedTransitioned = true;
                }
              });
              tx.immediate();
            });
            if (failFreezeInfo !== null) {
              const ffi = failFreezeInfo as { freezeEpoch: number; outboxDedupKey: string };
              await deliverLockedFreezeForRun(runId, ffi.freezeEpoch, {
                alreadyLocked: true,
                outboxDedupKey: ffi.outboxDedupKey,
              });
            }
            if (wfFailedTransitioned) {
              await emitEvent(sessionId, 'workflow/status', { runId, status: 'failed' });
            }
          } else if (
            job.status === 'cancelled' &&
            isConflictState
          ) {
            // First-time conflict + cancelled establishes conflict diagnosis & pause_reason while preserving anchor;
            // duplicate cancel after already-consumed conflict records eventKey without bumping decision_version! (B3-MF-06)
            const ts = nowIso();
            const msg =
              job.writebackCommitState === 'post_commit_conflict'
                ? `WRITEBACK_POST_COMMIT_CONFLICT: ${job.errorMessage ?? '提交后冲突'}`
                : `WRITEBACK_CONFLICT: ${job.errorMessage ?? '写域或分支冲突'}`;
            let conflictCancelFreezeInfo: { freezeEpoch: number; outboxDedupKey: string } | null = null;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                const alreadyConflict =
                  nodeRow.status === 'paused' &&
                  nodeRow.pause_reason === 'worker_attention';
                const upd = db
                  .prepare(
                    `update nodes
                     set status = 'paused',
                         pause_reason = 'worker_attention',
                         last_diagnostic_code = ?,
                         last_diagnostic_source = 'remote_hub',
                         attention_message = coalesce(attention_message, ?),
                         last_consumed_worker_event_key = ?,
                         updated_at = ?
                     where id = ? and run_id = ? and active_worker_job_id = ?
                       and active_worker_attempt = ? and attempt_generation = ?`,
                  )
                  .run(
                    authoritativeRemoteDiag,
                    msg,
                    eventKey,
                    ts,
                    nodeRow.id,
                    runId,
                    job.id,
                    job.attempt,
                    nodeRow.attempt_generation,
                  );
                if (upd.changes !== 1) return;
                db.prepare(
                  `insert or ignore into execution_attempts (
                     id, run_id, node_id, kind, role_id, attempt_generation, status,
                     driver, model, placement_kind, worker_job_id, worker_attempt, worker_id,
                     diagnostic_code, error_message, started_at, completed_at
                   ) values (?, ?, ?, 'node', ?, ?, 'interrupted', ?, ?, 'worker', ?, ?, ?, ?, ?, ?, ?)`,
                ).run(
                  `att_wjob_${job.id}_a${job.attempt}`,
                  runId,
                  nodeRow.id,
                  nodeRow.role,
                  nodeRow.attempt_generation,
                  job.driver,
                  typeof job.payload.model === 'string' ? job.payload.model : null,
                  job.id,
                  job.attempt,
                  job.assignedWorkerId ?? job.targetWorkerId,
                  authoritativeRemoteDiag,
                  msg,
                  job.createdAt,
                  ts,
                );
                if (alreadyConflict) return;
                const derived = deriveRunDecisionFactsInTx(runId);
                db.prepare(
                  `update workflow_instances
                   set status = ?, pause_reason = ?, current_node_id = coalesce(?, current_node_id),
                       freeze_epoch = case
                         when ? = 'paused' and coalesce(?, '') != 'budget_exceeded' and queue_freeze_since_at is null
                           then freeze_epoch + 1
                         else freeze_epoch
                       end,
                       queue_freeze_since_at = case
                         when ? = 'paused' and coalesce(?, '') != 'budget_exceeded'
                           then coalesce(queue_freeze_since_at, ?)
                         else queue_freeze_since_at
                       end,
                       decision_version = decision_version + 1,
                       recompute_requested_seq = recompute_requested_seq + 1,
                       paused_at = coalesce(paused_at, ?), updated_at = ?
                   where id = ? and status not in ('cancelled', 'passed', 'failed')`,
                ).run(
                  derived.status,
                  derived.pauseReason,
                  derived.focusNodeId,
                  derived.status,
                  derived.pauseReason,
                  derived.status,
                  derived.pauseReason,
                  ts,
                  ts,
                  ts,
                  runId,
                );
                if (derived.status === 'paused') {
                  conflictCancelFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
                    runId,
                    `reconcile_conflict_cancel_${job.id}_a${job.attempt}`,
                    ts,
                  );
                }
              });
              tx.immediate();
            });
            if (conflictCancelFreezeInfo !== null) {
              const ccfi = conflictCancelFreezeInfo as { freezeEpoch: number; outboxDedupKey: string };
              await deliverLockedFreezeForRun(runId, ccfi.freezeEpoch, {
                alreadyLocked: true,
                outboxDedupKey: ccfi.outboxDedupKey,
              });
            }
          } else if (
            job.status === 'interrupted' ||
            job.status === 'needs_worker_attention' ||
            isConflictState
          ) {
            const ts = nowIso();
            const msg =
              job.writebackCommitState === 'post_commit_conflict'
                ? `WRITEBACK_POST_COMMIT_CONFLICT: ${job.errorMessage ?? '提交后冲突'}`
                : job.writebackCommitState === 'conflict'
                  ? `WRITEBACK_CONFLICT: ${job.errorMessage ?? '写域或分支冲突'}`
                  : job.errorMessage ?? job.attentionReason ?? '远端任务需要人工关注';
            let attTransitioned = false;
            let attFreezeInfo: { freezeEpoch: number; outboxDedupKey: string } | null = null;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                // R6-02: Guard against consuming a premature `queue_ttl_expired` event while this Run holds an authoritative freeze!
                if (job.status === 'needs_worker_attention' && job.attentionReason === 'queue_ttl_expired') {
                  const wfFreezeCheck = db
                    .prepare('select queue_freeze_since_at from workflow_instances where id = ?')
                    .get(runId) as { queue_freeze_since_at: string | null } | undefined;
                  if (
                    wfFreezeCheck?.queue_freeze_since_at &&
                    job.queueDeadlineAt &&
                    Date.parse(job.queueDeadlineAt) > Date.parse(wfFreezeCheck.queue_freeze_since_at)
                  ) {
                    return;
                  }
                }
                const upd = db
                  .prepare(
                    `update nodes
                     set status = 'paused',
                         pause_reason = 'worker_attention',
                         last_diagnostic_code = ?,
                         last_diagnostic_source = 'remote_hub',
                         attention_message = ?,
                         last_consumed_worker_event_key = ?,
                         updated_at = ?
                     where id = ? and run_id = ? and active_worker_job_id = ?
                       and active_worker_attempt = ? and attempt_generation = ?`,
                  )
                  .run(
                    authoritativeRemoteDiag,
                    msg,
                    eventKey,
                    ts,
                    nodeRow.id,
                    runId,
                    job.id,
                    job.attempt,
                    nodeRow.attempt_generation,
                  );
                if (upd.changes !== 1) return;
                db.prepare(
                  `insert or ignore into execution_attempts (
                     id, run_id, node_id, kind, role_id, attempt_generation, status,
                     driver, model, placement_kind, worker_job_id, worker_attempt, worker_id,
                     diagnostic_code, error_message, started_at, completed_at
                   ) values (?, ?, ?, 'node', ?, ?, 'interrupted', ?, ?, 'worker', ?, ?, ?, ?, ?, ?, ?)`,
                ).run(
                  `att_wjob_${job.id}_a${job.attempt}`,
                  runId,
                  nodeRow.id,
                  nodeRow.role,
                  nodeRow.attempt_generation,
                  job.driver,
                  typeof job.payload.model === 'string' ? job.payload.model : null,
                  job.id,
                  job.attempt,
                  job.assignedWorkerId ?? job.targetWorkerId,
                  authoritativeRemoteDiag,
                  msg,
                  job.createdAt,
                  ts,
                );
                attTransitioned = true;
                const derived = deriveRunDecisionFactsInTx(runId);
                db.prepare(
                  `update workflow_instances
                   set status = ?,
                       pause_reason = ?,
                       current_node_id = coalesce(?, current_node_id),
                       freeze_epoch = case
                         when ? = 'paused' and coalesce(?, '') != 'budget_exceeded' and queue_freeze_since_at is null
                           then freeze_epoch + 1
                         else freeze_epoch
                       end,
                       queue_freeze_since_at = case
                         when ? = 'paused' and coalesce(?, '') != 'budget_exceeded'
                           then coalesce(queue_freeze_since_at, ?)
                         else queue_freeze_since_at
                       end,
                       decision_version = decision_version + 1,
                       recompute_requested_seq = recompute_requested_seq + 1,
                       paused_at = coalesce(paused_at, ?),
                       updated_at = ?
                   where id = ? and status not in ('cancelled', 'passed', 'failed')`,
                ).run(
                  derived.status,
                  derived.pauseReason,
                  derived.focusNodeId,
                  derived.status,
                  derived.pauseReason,
                  derived.status,
                  derived.pauseReason,
                  ts,
                  ts,
                  ts,
                  runId,
                );
                if (derived.status === 'paused') {
                  attFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
                    runId,
                    `reconcile_att_${job.id}_a${job.attempt}`,
                    ts,
                  );
                }
              });
              tx.immediate();
            });
            if (attFreezeInfo !== null) {
              const afi = attFreezeInfo as { freezeEpoch: number; outboxDedupKey: string };
              await deliverLockedFreezeForRun(runId, afi.freezeEpoch, {
                alreadyLocked: true,
                outboxDedupKey: afi.outboxDedupKey,
              });
            }
            if (attTransitioned) {
              await emitEvent(sessionId, 'workflow/status', {
                runId,
                status: 'paused',
                pauseReason: 'worker_attention',
              });
            }
          } else if (job.status === 'cancelled') {
            const ts = nowIso();
            const isBudget = job.cancelSource === 'budget';
            // Strictly verify stopGeneration > 0 AND matches current Project budget_stop_generation! (B3-MF-06)
            if (isBudget) {
              const wfStopGenRow = db
                .prepare('select budget_stop_generation, budget_stop_active from workflow_instances where id = ?')
                .get(runId) as
                | { budget_stop_generation: number | null; budget_stop_active: number | null }
                | undefined;
              const curStopGen = Number(wfStopGenRow?.budget_stop_generation ?? 0);
              if (curStopGen <= 0 || Number(wfStopGenRow?.budget_stop_active ?? 0) !== 1) {
                continue;
              }
              if (placementHubBridge?.getWorkerAttempt) {
                const attStop = await placementHubBridge.getWorkerAttempt(job.id, job.attempt);
                if (
                  !attStop ||
                  attStop.stopRequestedGeneration == null ||
                  attStop.stopRequestedGeneration <= 0 ||
                  attStop.stopRequestedGeneration !== curStopGen
                ) {
                  continue;
                }
              }
            }
            const keepAnchor = isBudget;
            let cancelFreezeInfo: { freezeEpoch: number; outboxDedupKey: string } | null = null;
            await writeQueue.enqueue(() => {
              const tx = db.transaction(() => {
                const nUpd = db
                  .prepare(
                    `update nodes
                     set status = 'paused',
                         pause_reason = ?,
                         attention_message = ?,
                         active_owner_kind = case when ? then active_owner_kind else null end,
                         active_owner_id = case when ? then active_owner_id else null end,
                         active_worker_job_id = case when ? then active_worker_job_id else null end,
                         active_worker_attempt = case when ? then active_worker_attempt else null end,
                         last_consumed_worker_event_key = ?,
                         updated_at = ?
                     where id = ? and run_id = ? and active_worker_job_id = ?`,
                  )
                  .run(
                    isBudget ? 'budget_exceeded' : 'worker_attention',
                    isBudget ? (job.errorMessage ?? 'BUDGET_EXCEEDED') : 'WORKER_JOB_CANCELLED',
                    keepAnchor ? 1 : 0,
                    keepAnchor ? 1 : 0,
                    keepAnchor ? 1 : 0,
                    keepAnchor ? 1 : 0,
                    eventKey,
                    ts,
                    nodeRow.id,
                    runId,
                    job.id,
                  );
                if (nUpd.changes === 1 && !isBudget) {
                  const derived = deriveRunDecisionFactsInTx(runId);
                  db.prepare(
                    `update workflow_instances
                     set status = ?,
                         pause_reason = ?,
                         current_node_id = coalesce(?, current_node_id),
                         decision_version = decision_version + 1,
                         recompute_requested_seq = recompute_requested_seq + 1,
                         paused_at = coalesce(paused_at, ?),
                         updated_at = ?
                     where id = ? and status not in ('cancelled', 'passed', 'failed')`,
                  ).run(derived.status, derived.pauseReason, derived.focusNodeId, ts, ts, runId);
                  // R13-01: Plain non-budget worker cancellation transitions Run into `worker_attention`;
                  // establish freeze cycle & durable outbox so queued sibling jobs never falsely expire!
                  if (derived.status === 'paused') {
                    cancelFreezeInfo = enqueueRunFreezeOutboxIfActiveInTx(
                      runId,
                      `reconcile_cancel_${job.id}_a${job.attempt}`,
                      ts,
                    );
                  }
                }
              });
              tx.immediate();
            });
            if (cancelFreezeInfo !== null) {
              const cfi = cancelFreezeInfo as { freezeEpoch: number; outboxDedupKey: string };
              await deliverLockedFreezeForRun(runId, cfi.freezeEpoch, {
                alreadyLocked: true,
                outboxDedupKey: cfi.outboxDedupKey,
              });
            }
          }
        }
      });

      if (shouldWakeScheduler && !activeRuns.has(runId)) {
        wakeRunExecutionInternal(runId);
      }
      return getTaskDetail(runId);
    },

    async notifyWorkerJobEvent(runId) {
      await this.reconcileRemoteWorkerJobs(runId);
    },

    async appendConstraint(runId, text, options) {
      const content = text.trim();
      if (!content) {
        throw new Error('CONSTRAINT_EMPTY: 补充约束内容不能为空。');
      }
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      if (task.status === 'cancelled' || task.status === 'passed' || task.status === 'failed') {
        throw new Error('TASK_TERMINAL: 已结束任务不可补充约束，请改用追问或重试。');
      }
      // R2-6 + R3-3 + R4-3: Enforce strict disambiguation, reject whitespace-only nodeId, & targeted-node scope isolation!
      const runningNodes = task.nodes.filter((n) => n.status === 'running');
      if (options?.nodeId !== undefined && !options.nodeId.trim()) {
        throw new Error('STEER_NODE_INVALID: nodeId 不能为空白字符。');
      }
      const requestedNodeId = options?.nodeId?.trim() || undefined;
      if (requestedNodeId) {
        const existsNode = task.nodes.find((n) => n.id === requestedNodeId);
        if (!existsNode) {
          throw new Error(`STEER_NODE_NOT_FOUND: 任务中不存在目标节点 '${requestedNodeId}'。`);
        }
        // R3-3: Explicit `nodeId` MUST target an actively running node (even if runningNodes.length === 0!)
        if (task.status !== 'running' || existsNode.status !== 'running') {
          throw new Error(
            `STEER_NODE_NOT_RUNNING: 目标节点 '${requestedNodeId}' 当前状态为 '${existsNode.status}'（任务状态 '${task.status}'），仅可对运行中节点定向注入指令。`,
          );
        }
        // Targeted mid-turn steer MUST be acknowledged live; NEVER silently widen to a run-wide queued constraint!
        const liveDelivery = await liveSteerHub.tryDeliverLive(runId, content, requestedNodeId);
        if (!liveDelivery.delivered) {
          throw new Error(
            `STEER_LIVE_UNSUPPORTED: 目标运行节点 '${requestedNodeId}' 未挂载支持实时确认的流式 Steer 通道，拒绝静默扩大为全局队列约束。`,
          );
        }
        await contextManager.appendGeneralEntry({
          runId,
          nodeId: liveDelivery.nodeId ?? requestedNodeId,
          kind: 'constraint',
          content,
          status: 'active',
        });
        await recordAudit(runId, 'workbench.steer.delivered_live', {
          nodeId: liveDelivery.nodeId ?? requestedNodeId,
          driver: liveDelivery.driver,
          acknowledged: true,
          targeted: true,
          contentLength: content.length,
        });
        await emitEvent(task.sessionId, 'context/updated', {
          runId,
          mode: 'delivered_live',
          nodeId: liveDelivery.nodeId ?? requestedNodeId,
        });
        return getTaskDetail(runId);
      }

      if (task.status === 'running' && runningNodes.length > 1) {
        throw new Error(
          `STEER_NODE_REQUIRED: 当前有 ${runningNodes.length} 个并行节点运行中（${runningNodes.map((n) => n.id).join(', ')}），请显式指定目标 nodeId。`,
        );
      }

      // M3 (#14): Single running node without explicit nodeId — try acknowledged live steer first,
      // otherwise cleanly fall back to run-level node-boundary queue!
      if (task.status === 'running' && runningNodes.length === 1) {
        const liveDelivery = await liveSteerHub.tryDeliverLive(runId, content, runningNodes[0]!.id);
        if (liveDelivery.delivered) {
          await contextManager.appendGeneralEntry({
            runId,
            nodeId: liveDelivery.nodeId ?? runningNodes[0]!.id,
            kind: 'constraint',
            content,
            status: 'active',
          });
          await recordAudit(runId, 'workbench.steer.delivered_live', {
            nodeId: liveDelivery.nodeId ?? runningNodes[0]!.id,
            driver: liveDelivery.driver,
            acknowledged: true,
            targeted: false,
            contentLength: content.length,
          });
          await emitEvent(task.sessionId, 'context/updated', {
            runId,
            mode: 'delivered_live',
            nodeId: liveDelivery.nodeId ?? runningNodes[0]!.id,
          });
          return getTaskDetail(runId);
        }
      }
      const lastNode = task.nodes[task.nodes.length - 1];
      if (
        task.status === 'running' &&
        lastNode &&
        lastNode.status === 'running'
      ) {
        throw new Error(
          'LAST_NODE_RUNNING: 当前已是最后一个节点运行中，请先暂停后调整或等待完成后追问。',
        );
      }
      await contextManager.appendGeneralEntry({
        runId,
        kind: 'constraint',
        content,
        status: 'queued_next',
      });
      await recordAudit(runId, 'workbench.steer.queued', {
        nodeId: null,
        contentLength: content.length,
      });
      await emitEvent(task.sessionId, 'context/updated', { runId, mode: 'queued_boundary' });
      return getTaskDetail(runId);
    },

    async approveCheckpoint(runId, options) {
      assertNotActivelyRunning(runId);
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      if (task.status !== 'paused' || task.pauseReason !== 'confirm_checkpoint') {
        throw new Error('NO_PENDING_CHECKPOINT: 当前任务没有待确认的人工确认点。');
      }
      if (
        options?.expectedDecisionVersion !== undefined &&
        options.expectedDecisionVersion !== task.decisionVersion
      ) {
        throw new Error(
          `CHECKPOINT_STALE: 确认点版本已过期（预期 ${options.expectedDecisionVersion}，当前 ${task.decisionVersion}），请刷新后重试。`,
        );
      }
      if (
        options?.expectedNodeId !== undefined &&
        options.expectedNodeId !== task.currentNodeId
      ) {
        throw new Error(
          `CHECKPOINT_STALE: 确认点节点已变化（预期 ${options.expectedNodeId}，当前 ${task.currentNodeId ?? 'none'}），请刷新后重试。`,
        );
      }
      if (options?.expectedAttemptGeneration !== undefined) {
        const curNode = task.nodes.find((n) => n.id === task.currentNodeId);
        if (!curNode || curNode.attemptGeneration !== options.expectedAttemptGeneration) {
          throw new Error(
            `CHECKPOINT_STALE: 节点执行代次已变化（预期 ${options.expectedAttemptGeneration}），请刷新后重试。`,
          );
        }
      }
      let updatedRows = 0;
      let shouldLaunchAfterConfirm = false;
      let unfreezeAfterCheckpoint: { freezeEpoch: number; outboxDedupKey: string; frozenAtIso?: string | null; onlyHandoffClaims?: boolean } | null = null;
      // R19-03: Serialize checkpoint approval + unfreeze delivery under Layer 1 `withProjectLifecycleLock`
      // so concurrent remote `/poll` & `/start` and local `confirm_after` commits NEVER race!
      await withProjectLifecycleLock(repoPath, async () => {
        await writeQueue.enqueue(() => {
          // Re-derive Run state via single authoritative `deriveRunDecisionFactsInTx` so OTHER pending decisions
          // (e.g. awaiting_worker_approval, fallback_choice, awaiting_external) are NEVER overwritten! (B3-MF-08 / C3-MF-16)
          db.transaction(() => {
            const nowTs = new Date().toISOString();
            const curWf = db
              .prepare(
                `select status, pause_reason, decision_version from workflow_instances
                 where id = ? and status = 'paused' and pause_reason = 'confirm_checkpoint' and decision_version = ?`,
              )
              .get(runId, task.decisionVersion) as
              | { status: string; pause_reason: string | null; decision_version: number }
              | undefined;
            if (!curWf) return;
            if (task.currentNodeId) {
              const nodeUpd = db
                .prepare(
                  `update nodes set status = 'passed', pause_reason = null, updated_at = ?
                   where id = ? and run_id = ? and status = 'paused' and pause_reason = 'confirm_checkpoint'`,
                )
                .run(nowTs, task.currentNodeId, runId);
              if (nodeUpd.changes !== 1) return;
            }
            const derived = deriveRunDecisionFactsInTx(runId);
            const info = db
              .prepare(
                `update workflow_instances
                 set status = ?,
                     pause_reason = ?,
                     current_node_id = ?,
                     paused_at = case when ? = 'running' then null else paused_at end,
                     decision_version = decision_version + 1,
                     recompute_requested_seq = case when ? = 'running' then coalesce(recompute_requested_seq, 0) + 1 else recompute_requested_seq end,
                     updated_at = ?
                 where id = ?
                   and status = 'paused'
                   and pause_reason = 'confirm_checkpoint'
                   and decision_version = ?`,
              )
              .run(
                derived.status,
                derived.pauseReason,
                derived.focusNodeId,
                derived.status,
                derived.status,
                nowTs,
                runId,
                task.decisionVersion,
              );
            updatedRows = info.changes;
            shouldLaunchAfterConfirm = updatedRows === 1 && derived.status === 'running';
            if (updatedRows === 1) {
              unfreezeAfterCheckpoint = finalizeUnfreezeIfRunningInTx(
                runId,
                derived.status,
                `checkpoint_v${task.decisionVersion + 1}`,
                nowTs,
              );
            }
          }).immediate();
        });
        if (updatedRows === 1) {
          if (unfreezeAfterCheckpoint) {
            await deliverUnfreezeAfterCommit(runId, unfreezeAfterCheckpoint, { alreadyLocked: true });
          } else if (shouldLaunchAfterConfirm && placementHubBridge) {
            const feRowConf = db
              .prepare('select freeze_epoch from workflow_instances where id = ?')
              .get(runId) as { freeze_epoch: number } | undefined;
            if (feRowConf) {
              await deliverLockedUnfreezeForRun(runId, Number(feRowConf.freeze_epoch ?? 0), undefined, {
                alreadyLocked: true,
              });
            }
          }
        }
      });
      if (updatedRows !== 1) {
        throw new Error('CHECKPOINT_STALE: 任务状态已并发变更，无法确认并继续执行。');
      }
      await recordAudit(runId, 'workbench.checkpoint.approved', {
        nodeId: task.currentNodeId,
        decisionVersion: task.decisionVersion + 1,
      });
      if (shouldLaunchAfterConfirm) {
        launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
      }
      return getTaskDetail(runId);
    },

    async reworkFromNode(runId, targetNodeId, note) {
      return executeReworkFromNode(runId, targetNodeId, note);
    },

    async retryNode(runId, nodeId, override) {
      assertNotActivelyRunning(runId);
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      if (task.status === 'cancelled' || task.status === 'passed') {
        throw new Error(`TASK_TERMINAL: 任务处于终态 '${task.status}'，不可重试节点。`);
      }
      const target = task.nodes.find((n) => n.id === nodeId);
      if (!target) {
        throw new Error(`NODE_NOT_FOUND: 节点 '${nodeId}' 不存在。`);
      }
      // Reject retryNode while a remote writeback landing holds project lock or Run is budget-paused
      if (task.status === 'paused' && task.pauseReason === 'budget_exceeded') {
        throw new Error(
          'RUN_BUDGET_EXCEEDED: 任务已触发预算熔断，请先调整预算并恢复后再重试节点。',
        );
      }
      const lockedNode = db
        .prepare(
          `select pending_writeback_job_id, manual_exit_isolation, active_owner_kind
           from nodes where id = ? and run_id = ?`,
        )
        .get(nodeId, runId) as
        | {
            pending_writeback_job_id: string | null;
            manual_exit_isolation: number | null;
            active_owner_kind: string | null;
          }
        | undefined;
      if (lockedNode?.pending_writeback_job_id) {
        throw new Error(
          `WRITEBACK_COMMIT_PENDING: 节点 '${nodeId}' 正在执行远端代码回写提交，暂不可重试。`,
        );
      }
      if (Number(lockedNode?.manual_exit_isolation ?? 0) === 1 || lockedNode?.active_owner_kind === 'manual_worker') {
        throw new Error(
          `MANUAL_EXIT_ISOLATION_ACTIVE: 节点 '${nodeId}' 存在未解除的手工远端执行退出隔离，请先确认旧进程退出后再重试。`,
        );
      }
      // MF-17: Never allow retryNode to bypass an active merge_conflict (protects human conflict worktree!)
      if (task.status === 'paused' && task.pauseReason === 'merge_conflict') {
        throw new Error(
          'MERGE_CONFLICT_PENDING: 当前任务存在待处理的合并冲突，禁止通过重试节点绕过冲突恢复流程。',
        );
      }
      // MF-18: Prevent retryNode (operate-scoped) from bypassing an unapproved confirm_checkpoint!
      if (task.status === 'paused' && task.pauseReason === 'confirm_checkpoint') {
        if (nodeId !== task.currentNodeId) {
          throw new Error(
            'CHECKPOINT_APPROVAL_REQUIRED: 任务正等待人工确认点审批，禁止通过重试其他节点跳过审批。',
          );
        }
      }
      const unapprovedConfirmNode = db
        .prepare(
          `select id from nodes
           where run_id = ? and id != ? and status = 'paused' and pause_reason = 'confirm_checkpoint'
           limit 1`,
        )
        .get(runId, nodeId) as { id: string } | undefined;
      if (unapprovedConfirmNode) {
        throw new Error(
          `CHECKPOINT_APPROVAL_REQUIRED: 节点 '${unapprovedConfirmNode.id}' 尚未通过人工确认，禁止绕过审批继续执行。`,
        );
      }

      if (override?.driver) {
        assertSafeProviderOverrideValue('model', override.driver);
      }
      if (override?.model && override.model !== 'default') {
        assertSafeProviderOverrideValue('model', override.model);
      }
      if (override?.effort && override.effort !== 'default') {
        assertSafeProviderOverrideValue('effort', override.effort);
      }

      const candidateDriver = override?.driver?.trim() || target.driver;
      const isRemotePlaced =
        target.placement?.mode === 'pin' || target.placement?.mode === 'prefer';
      const isExternalTarget =
        ((target.executionTarget === 'external' || target.executionTarget === 'human') &&
          !override?.driver) ||
        isRemotePlaced;
      // Refuse ordinary retryNode on promoted passed OR confirm-checkpoint-paused nodes with commits! (B3-MF-13)
      if (
        (target.status === 'passed' ||
          (target.status === 'paused' && target.pauseReason === 'confirm_checkpoint')) &&
        target.commitSha &&
        task.sourceCommit
      ) {
        throw new Error(
          `RETRY_PROMOTED_NODE_REQUIRES_REWORK: 节点 '${nodeId}' 已完成并包含代码提交 (${target.commitSha.slice(0, 8)})，请使用返工 (reworkFromNode) 而非普通重试。`,
        );
      }
      if (!isExternalTarget) {
        const snap = await getAgentsSnapshot();
        const candidateAgent = snap.agents.find((a) => a.id === candidateDriver);
        if (!resolver.has(candidateDriver)) {
          throw new Error(
            `PREFLIGHT_BLOCKED: ${
              candidateAgent?.unsupportedHint ??
              `执行驱动「${candidateDriver}」尚未注册到当前运行时，请切换为可用 Agent 后再重试`
            }`,
          );
        }
        if (candidateDriver !== 'mock' && !isAgentExecutable(candidateAgent)) {
          const msg =
            candidateAgent?.status === 'unauthenticated'
              ? `Agent「${candidateDriver}」未登录，无法重试`
              : candidateAgent?.status === 'unsupported'
                ? candidateAgent.unsupportedHint ??
                  `执行驱动「${candidateDriver}」尚未注册到当前运行时，请切换为可用 Agent`
                : `Agent「${candidateDriver}」未安装或未就绪，无法重试`;
          throw new Error(`PREFLIGHT_BLOCKED: ${msg}`);
        }
      }

      // Verify ALL prior remote attempts (both active anchor AND historical cleared-anchor jobs for this node!)
      // have verified physical/operator exit & settled accounting before retryNode! (MF-03)
      if (placementHubBridge?.verifyJobAttemptsBudgetSettled) {
        const candidateJobIds = new Set<string>();
        if (target.activeWorkerJobId) candidateJobIds.add(target.activeWorkerJobId);
        const allRunJobs = await placementHubBridge.listWorkerJobsForRun(
          placementHubBridge.projectId,
          runId,
        );
        for (const rj of allRunJobs) {
          if (rj.nodeId === nodeId && rj.payload.standaloneManual !== true) {
            candidateJobIds.add(rj.id);
          }
        }
        if (candidateJobIds.size > 0 && placementHubBridge.flushOutboxForRun) {
          await placementHubBridge.flushOutboxForRun(placementHubBridge.projectId, runId);
        }
        for (const jId of candidateJobIds) {
          const retryProof = await placementHubBridge.verifyJobAttemptsBudgetSettled(jId, {
            requirePhysicalExitVerified: true,
          });
          if (!retryProof.ok) {
            throw new Error(
              `RETRY_REMOTE_EXIT_UNVERIFIED: 节点 '${nodeId}' 的远端任务 (${jId}) 尚未退出或结清账务 (${retryProof.code}: ${retryProof.reason})，禁止直接清空所有权重试。`,
            );
          }
        }
      }

      const now = new Date().toISOString();
      let retryUpdated = false;
      let retryDerivedStatus: WorkflowStatus = 'running';
      let unfreezeAfterRetry: { freezeEpoch: number; outboxDedupKey: string } | null = null;
      await withProjectLifecycleLock(repoPath, async () => {
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const curWf = db
            .prepare('select status, pause_reason, budget_stop_active, quarantine_reason from workflow_instances where id = ?')
            .get(runId) as
            | { status: string; pause_reason: string | null; budget_stop_active: number | null; quarantine_reason: string | null }
            | undefined;
          if (curWf?.quarantine_reason) {
            throw new Error(
              `RUN_QUARANTINED: 任务处于取证隔离态 (${curWf.quarantine_reason})，无法重试节点。`,
            );
          }
          if (curWf?.pause_reason === 'budget_exceeded' || Number(curWf?.budget_stop_active ?? 0) === 1) {
            throw new Error(
              'RUN_BUDGET_EXCEEDED: 任务已触发预算熔断，请先调整预算并恢复后再重试节点。',
            );
          }
          const lockedNodeInTx = db
            .prepare(
              `select id from nodes where run_id = ? and pending_writeback_job_id is not null limit 1`,
            )
            .get(runId) as { id: string } | undefined;
          const lockedExtInTx = db
            .prepare(
              `select id from external_tasks where run_id = ? and pending_writeback_job_id is not null limit 1`,
            )
            .get(runId) as { id: string } | undefined;
          if (lockedNodeInTx || lockedExtInTx) {
            throw new Error(
              `WRITEBACK_COMMIT_PENDING: 节点 '${lockedNodeInTx?.id ?? lockedExtInTx?.id}' 正在执行远端代码回写提交，暂不可重试。`,
            );
          }
          const row = db
            .prepare(
              `select resolved_driver, resolved_model, resolved_effort, frozen_role_json
               from nodes where id = ?`,
            )
            .get(nodeId) as {
            resolved_driver: string | null;
            resolved_model: string | null;
            resolved_effort: string | null;
            frozen_role_json: string | null;
          };
          const wfInfo = db
            .prepare(
              `update workflow_instances set status = 'running', pause_reason = null, updated_at = ?
               where id = ? and status not in ('cancelled', 'passed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
            )
            .run(now, runId);
          if (wfInfo.changes !== 1) {
            return;
          }
          // Scope external_tasks cancellation ONLY to this retried node (preserve sibling offers! Closes B-MF-16!)
          db.prepare(
            `update external_tasks
             set status = 'cancelled', updated_at = ?
             where run_id = ? and node_id = ? and status = 'offered' and pending_writeback_job_id is null`,
          ).run(now, runId, nodeId);
          const nextDriver = override?.driver || row.resolved_driver || target.driver;
          const nextModel = override?.model || row.resolved_model || target.model;
          const nextEffort = override?.effort || row.resolved_effort || target.effort;
          let frozenJson = row.frozen_role_json;
          if (frozenJson) {
            try {
              const parsed = JSON.parse(frozenJson) as FrozenRoleSnapshot;
              parsed.driver = nextDriver;
              parsed.model = nextModel;
              parsed.effort = nextEffort;
              frozenJson = JSON.stringify(parsed);
            } catch {
              // ignore
            }
          }
          db.prepare(
            `update nodes
             set status = 'needs-revision',
                 pause_reason = null,
                 attention_message = null,
                 active_owner_kind = null,
                 active_owner_id = null,
                 active_worker_job_id = null,
                 active_worker_attempt = null,
                 resolved_worker_id = null,
                 last_consumed_worker_event_key = null,
                 last_diagnostic_code = null,
                 last_diagnostic_source = null,
                 fallback_state_json = null,
                 branch_name = null,
                 commit_sha = null,
                 input_source_commit = null,
                 effective_output_commit = null,
                 resolved_driver = ?,
                 resolved_model = ?,
                 resolved_effort = ?,
                 frozen_role_json = ?,
                 attempt_generation = attempt_generation + 1,
                 updated_at = ?
             where id = ? and pending_writeback_job_id is null`,
          ).run(nextDriver, nextModel, nextEffort, frozenJson, now, nodeId);
          const derivedRetry = deriveRunDecisionFactsInTx(runId);
          retryDerivedStatus = derivedRetry.status;
          db.prepare(
            `update workflow_instances
             set status = ?, pause_reason = ?, decision_version = decision_version + 1, updated_at = ?
             where id = ?`,
          ).run(derivedRetry.status, derivedRetry.pauseReason, now, runId);
          unfreezeAfterRetry = finalizeUnfreezeIfRunningInTx(
            runId,
            derivedRetry.status,
            `manual_retry_${nodeId}_${now}`,
            now,
          );
          retryUpdated = true;
        });
        tx.immediate();
      });
      });
      if (!retryUpdated) {
        throw new Error('TASK_TERMINAL: 任务已进入终态，无法重试节点。');
      }

      await deliverUnfreezeAfterCommit(runId, unfreezeAfterRetry);
      liveNodeErrors.delete(`${runId}:${nodeId}`);
      await recordAudit(runId, 'workbench.retry.triggered', {
        nodeId,
        driver: override?.driver ?? target.driver,
        model: override?.model ?? target.model,
        effort: override?.effort ?? target.effort,
      });
      if (retryDerivedStatus === 'running') {
        wakeRunExecutionInternal(runId);
      }
      return getTaskDetail(runId);
    },

    async followUp(runId, input) {
      const userPrompt = input.prompt.trim();
      if (!userPrompt) {
        throw new Error('FOLLOWUP_REQUIRED: 请输入追问内容。');
      }
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      if (task.status !== 'passed') {
        throw new Error('TASK_NOT_COMPLETED: 仅已完成的任务支持直接追问。');
      }
      const roleId = input.roleId?.trim() || task.lastRoleId || 'designer';
      const resolved = await resolveRoleExecutionSpec(roleId);
      if (!resolved.ok) {
        throw new Error(`PREFLIGHT_BLOCKED: ${resolved.blocker.message}`);
      }

      // T6 + SF-3: Validate driver, matchKey (model/effort/systemPromptHash), invalidation, and TTL
      // before reusing thread; build full stateless prompt as fallbackPrompt (MF-1)!
      const roleSession = contextManager.getRoleSession(runId, roleId);
      const expectedFollowMatchPrefix = [
        resolved.snapshot.driver,
        resolved.snapshot.model,
        resolved.snapshot.effort,
        hashSystemPrompt(resolved.snapshot.systemPrompt),
      ].join('|');
      const matchKeyCompatible =
        !roleSession?.matchKey ||
        roleSession.matchKey.startsWith(`${expectedFollowMatchPrefix}|`);
      const canReuseThread = Boolean(
        roleSession?.providerThreadId &&
          roleSession.driver === resolved.snapshot.driver &&
          matchKeyCompatible &&
          !roleSession.invalidated &&
          roleSession.reuseMode !== 'reset' &&
          (!roleSession.lastUsedAt ||
            Date.now() - Date.parse(roleSession.lastUsedAt) <= DEFAULT_RESUME_TTL_MS),
      );

      const docsSummary = task.documents
        .map((d) => {
          const { content } = contextManager.getDocumentContent(runId, d.id);
          return `## ${d.title} (${d.docKey} v${d.version})\n${content}`;
        })
        .join('\n\n---\n\n');
      const statelessFullPrompt = [
        resolved.snapshot.systemPrompt,
        `# 任务原始目标\n${task.prompt}`,
        docsSummary ? `# 最新固化文档\n${docsSummary}` : '',
        `# 用户追问\n${userPrompt}`,
      ]
        .filter(Boolean)
        .join('\n\n---\n\n');

      let fullPrompt: string;
      if (canReuseThread) {
        const anchorTs = roleSession?.lastDeliveredAt
          ? Date.parse(roleSession.lastDeliveredAt)
          : Number.NaN;
        const newDocs = task.documents.filter((d) => {
          if (!Number.isFinite(anchorTs)) return false;
          const ts = Date.parse(d.createdAt);
          return Number.isFinite(ts) && ts > anchorTs;
        });
        const deltaDocsSummary = newDocs
          .map((d) => {
            const { content } = contextManager.getDocumentContent(runId, d.id);
            return `## ${d.title} (${d.docKey} v${d.version})\n${content}`;
          })
          .join('\n\n---\n\n');
        fullPrompt = [
          deltaDocsSummary ? `# 新增/更新固化文档\n${deltaDocsSummary}` : '',
          `# 用户追问\n${userPrompt}`,
        ]
          .filter(Boolean)
          .join('\n\n---\n\n');
      } else {
        fullPrompt = statelessFullPrompt;
      }

      const followNodeId = `followup-${Date.now()}`;
      const attemptId = `att_${randomUUID()}`;
      const followInv1Id = `followup:${attemptId}:inv1`;
      const followInv2Id = `followup:${attemptId}:inv2`;
      const followBudgetRes = reserveRunBudgetSlot(db, {
        runId,
        kind: 'followup',
        invocationId: followInv1Id,
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: resolved.snapshot.driver === 'mock' ? 100 : null,
        maxCallCostUsd: resolved.snapshot.driver === 'mock' ? 0.0001 : null,
        driver: resolved.snapshot.driver,
        model: resolved.snapshot.model,
      });
      if (!followBudgetRes.allowed) {
        await recordAudit(runId, 'workbench.budget.tripped', { ...followBudgetRes.trip });
        throw new Error(
          `RUN_BUDGET_EXCEEDED: 追问前触发预算上限 (${followBudgetRes.trip.dimension}: ${followBudgetRes.trip.reason})。`,
        );
      }
      let followReservationId: string | null = followBudgetRes.reservationId;
      let followFallbackResId: string | null = null;
      let followFallbackTripped = false;

      const startedAt = new Date().toISOString();
      const startMs = Date.now();
      let outputDir: string;
      try {
        outputDir = resolveSafeTekonPath(
          repoPath,
          `.tekon/runs/${runId}/${followNodeId}`,
        );
        mkdirSync(outputDir, { recursive: true });
        const attemptArtifacts = persistAttemptArtifacts({
          runId,
          attemptId,
          prompt: fullPrompt,
          contextManifest: {
            runId,
            kind: 'followup',
            roleId,
            driver: resolved.snapshot.driver,
            model: resolved.snapshot.model,
            effort: resolved.snapshot.effort,
            reusedThread: canReuseThread,
            resumeThreadId: canReuseThread ? roleSession?.providerThreadId : null,
          },
        });
        await writeQueue.enqueue(() => {
          db.prepare(
            `insert into execution_attempts (
               id, run_id, node_id, kind, role_id, attempt_generation, status,
               driver, model, effort, prompt_path, prompt_sha256,
               context_manifest_path, context_manifest_sha256, started_at
             ) values (?, ?, null, 'followup', ?, 1, 'running', ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            attemptId,
            runId,
            roleId,
            resolved.snapshot.driver,
            resolved.snapshot.model,
            resolved.snapshot.effort,
            attemptArtifacts.promptPath,
            attemptArtifacts.promptSha256,
            attemptArtifacts.contextManifestPath,
            attemptArtifacts.contextManifestSha256,
            startedAt,
          );
        });
      } catch (prepErr) {
        releaseRunBudgetReservation(db, followReservationId);
        throw prepErr;
      }

      const followOverrides = normalizeProviderOverrides(
        resolved.snapshot.model,
        resolved.snapshot.effort,
      );
      const { adapter } = resolver.resolve(resolved.snapshot.driver);
      let res;
      try {
        res = await adapter.runAgent({
          roleConfig: { role: roleId, name: resolved.snapshot.name },
          prompt: fullPrompt,
          worktreeLease: {
            id: `lease_${runId}_${followNodeId}`,
            runId,
            nodeId: followNodeId,
            role: roleId,
            repoPath,
            worktreePath: repoPath,
            branchName: 'read-only',
            createdAt: startedAt,
          },
          outputDir,
          commandPolicy: defaultCommandPolicy(repoPath),
          runContext: {
            runId,
            nodeId: followNodeId,
            projectId: basename(repoPath) || 'default',
            repoPath,
            dataDir: join(repoPath, '.tekon'),
          },
          ...(followOverrides ? { providerOverrides: followOverrides } : {}),
          ...(canReuseThread && roleSession?.providerThreadId
            ? {
                resumeThreadId: roleSession.providerThreadId,
                fallbackPrompt: statelessFullPrompt,
              }
            : {}),
          onBeforeFallbackInvocation: async (firstAttempt) => {
            if (followReservationId) {
              const ft = firstAttempt?.tokenUsage;
              const hasFirstUsage =
                ft != null &&
                typeof ft.inputTokens === 'number' &&
                Number.isInteger(ft.inputTokens) &&
                typeof ft.outputTokens === 'number' &&
                Number.isInteger(ft.outputTokens);
              settleRunBudgetEvent(db, {
                runId,
                idempotencyKey: `followup:${attemptId}:resume_miss`,
                source: 'followup',
                invocationId: followInv1Id,
                reservationId: followReservationId,
                attemptUnits: 1,
                usage: hasFirstUsage
                  ? {
                      inputTokens: ft.inputTokens!,
                      cachedTokens: ft.cachedInputTokens,
                      cacheWriteTokens: ft.cacheWriteTokens,
                      outputTokens: ft.outputTokens!,
                      costUsd: ft.costUsd ?? null,
                      driver: resolved.snapshot.driver,
                      model: resolved.snapshot.model,
                    }
                  : null,
              });
              followReservationId = null;
            }
            const fbRes = reserveRunBudgetSlot(db, {
              runId,
              kind: 'followup',
              invocationId: followInv2Id,
              attemptUnits: 1,
              fanoutSlots: 1,
              maxCallTokens: resolved.snapshot.driver === 'mock' ? 100 : null,
              maxCallCostUsd: resolved.snapshot.driver === 'mock' ? 0.0001 : null,
              driver: resolved.snapshot.driver,
              model: resolved.snapshot.model,
            });
            if (!fbRes.allowed) {
              followFallbackTripped = true;
              await recordAudit(runId, 'workbench.budget.tripped', { ...fbRes.trip });
              throw new Error(
                `RUN_BUDGET_EXCEEDED: 追问会话回退重放触发预算上限 (${fbRes.trip.dimension}: ${fbRes.trip.reason})。`,
              );
            }
            followFallbackResId = fbRes.reservationId;
          },
          allowGeneralFallback: true,
          readOnlyWorkspace: true,
        });
      } catch (err) {
        if (!followFallbackTripped) {
          const caughtFollowUsage = extractTokenUsageFromError(err);
          settleRunBudgetEvent(db, {
            runId,
            idempotencyKey: `followup:${attemptId}:failed`,
            source: 'followup',
            invocationId: followFallbackResId ? followInv2Id : followInv1Id,
            reservationId: followFallbackResId ?? followReservationId,
            attemptUnits: 1,
            usage: caughtFollowUsage
              ? {
                  inputTokens: caughtFollowUsage.inputTokens!,
                  outputTokens: caughtFollowUsage.outputTokens!,
                  cachedTokens: caughtFollowUsage.cachedInputTokens ?? null,
                  cacheWriteTokens: caughtFollowUsage.cacheWriteTokens ?? null,
                  costUsd: caughtFollowUsage.costUsd ?? null,
                  driver: resolved.snapshot.driver,
                  model: resolved.snapshot.model ?? null,
                }
              : null,
          });
        }
        const msg = err instanceof Error ? err.message : String(err);
        await writeQueue.enqueue(() => {
          db.prepare(
            `update execution_attempts set status = 'failed', duration_ms = ?, error_message = ?, completed_at = ? where id = ?`,
          ).run(Date.now() - startMs, msg, new Date().toISOString(), attemptId);
        });
        throw new Error(`FOLLOWUP_FAILED: 追问执行失败（${msg}）。`);
      }
      settleRunBudgetEvent(db, {
        runId,
        idempotencyKey: `followup:${attemptId}:done`,
        source: 'followup',
        invocationId: followFallbackResId ? followInv2Id : followInv1Id,
        reservationId: followFallbackResId ?? followReservationId,
        attemptUnits: 1,
        usage:
          res.tokenUsage &&
          typeof res.tokenUsage.inputTokens === 'number' &&
          typeof res.tokenUsage.outputTokens === 'number'
            ? {
                inputTokens: res.tokenUsage.inputTokens,
                cachedTokens: res.tokenUsage.cachedInputTokens,
                cacheWriteTokens: res.tokenUsage.cacheWriteTokens,
                outputTokens: res.tokenUsage.outputTokens,
                costUsd: res.tokenUsage.costUsd ?? null,
                driver: resolved.snapshot.driver,
                model: resolved.snapshot.model,
              }
            : null,
      });

      const durMs = res.durationMs ?? Date.now() - startMs;
      const finishedAt = new Date().toISOString();
      const fu = res.tokenUsage;
      await writeQueue.enqueue(() => {
        db.prepare(
          `insert into provider_invocations (
             id, attempt_id, run_id, node_id, driver, model, effort,
             resume_thread_id, returned_thread_id, resume_fallback,
             exit_code, timed_out, cancelled, stdout_path, stderr_path,
             input_tokens, cached_input_tokens, cache_write_tokens, output_tokens,
             total_input_tokens, cache_reuse_percent, cost_usd, duration_ms, created_at
           ) values (?, ?, ?, null, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          `inv_${randomUUID()}`,
          attemptId,
          runId,
          resolved.snapshot.driver,
          resolved.snapshot.model,
          resolved.snapshot.effort,
          canReuseThread ? (roleSession?.providerThreadId ?? null) : null,
          res.providerThreadId ?? null,
          res.sessionResumeFallback ? 1 : 0,
          res.exitCode ?? null,
          res.timedOut ? 1 : 0,
          res.cancelled ? 1 : 0,
          res.outputFiles?.[0] ?? null,
          res.outputFiles?.[1] ?? null,
          fu?.inputTokens ?? null,
          fu?.cachedInputTokens ?? null,
          fu?.cacheWriteTokens ?? null,
          fu?.outputTokens ?? null,
          fu?.totalInputTokens ?? fu?.inputTokens ?? null,
          fu?.cacheReusePercent ?? null,
          fu?.costUsd ?? null,
          durMs,
          finishedAt,
        );
      });

      const failFollowUp = async (errMsg: string): Promise<never> => {
        await writeQueue.enqueue(() => {
          db.prepare(
            `update execution_attempts set status = 'failed', duration_ms = ?, error_message = ?, completed_at = ? where id = ?`,
          ).run(durMs, errMsg, finishedAt, attemptId);
        });
        throw new Error(errMsg);
      };

      if (res.cancelled) {
        await failFollowUp('FOLLOWUP_FAILED: 追问已取消，请重试。');
      }
      if (res.timedOut) {
        const detail = res.diagnostic?.message?.trim();
        await failFollowUp(
          `FOLLOWUP_FAILED: 追问执行超时${detail ? `（${detail}）` : ''}，请重试。`,
        );
      }
      if (res.exitCode !== 0) {
        const detail =
          res.diagnostic?.message?.trim() || `退出码 ${res.exitCode ?? 1}`;
        await failFollowUp(`FOLLOWUP_FAILED: 追问执行失败（${detail}）。`);
      }

      const reply = res.assistantText?.trim() || res.handoffBrief?.trim();
      if (!reply) {
        await failFollowUp('FOLLOWUP_FAILED: Agent 未返回有效追问回复，请重试。');
      }

      await writeQueue.enqueue(() => {
        db.prepare(
          `update execution_attempts
           set status = 'passed', input_tokens = ?, cached_input_tokens = ?,
               cache_write_tokens = ?, output_tokens = ?, total_input_tokens = ?,
               cache_reuse_percent = ?, cost_usd = ?, duration_ms = ?, completed_at = ?
           where id = ?`,
        ).run(
          fu?.inputTokens ?? null,
          fu?.cachedInputTokens ?? null,
          fu?.cacheWriteTokens ?? null,
          fu?.outputTokens ?? null,
          fu?.totalInputTokens ?? fu?.inputTokens ?? null,
          fu?.cacheReusePercent ?? null,
          fu?.costUsd ?? null,
          durMs,
          finishedAt,
          attemptId,
        );
      });

      // T6: Update role session providerThreadId & timestamps after follow-up
      if (!resolved.snapshot.isolated) {
        const nextThreadId = res.sessionResumeFallback
          ? (res.providerThreadId ?? null)
          : (res.providerThreadId ?? roleSession?.providerThreadId ?? null);
        await contextManager.upsertRoleSession({
          runId,
          roleId,
          driver: resolved.snapshot.driver,
          providerThreadId: nextThreadId,
          lastUsedAt: finishedAt,
          lastDeliveredAt: finishedAt,
          invalidated: false,
          windowTokens:
            (fu?.totalInputTokens ?? fu?.inputTokens ?? Math.ceil(fullPrompt.length / 4)) +
            (fu?.outputTokens ?? Math.ceil(reply!.length / 4)),
        });
      }

      await contextManager.recordFollowUpTurn({
        runId,
        roleId,
        driver: resolved.snapshot.driver,
        model: resolved.snapshot.model,
        userText: userPrompt,
        assistantText: reply!,
      });
      await recordAudit(runId, 'workbench.followup.completed', {
        attemptId,
        roleId,
        driver: resolved.snapshot.driver,
        model: resolved.snapshot.model,
        reusedThread: canReuseThread,
      });
      await emitEvent(task.sessionId, 'followup/completed', { runId, roleId });
      return getTaskDetail(runId);
    },

    async updateBlueprint(runId, input) {
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      if (task.status === 'cancelled' || task.status === 'passed') {
        throw new Error(`TASK_TERMINAL: 任务处于终态 '${task.status}'，不可编辑蓝图。`);
      }
      if (
        task.mode !== 'dynamic' ||
        task.status !== 'paused' ||
        task.pauseReason !== 'blueprint_review' ||
        task.blueprintStatus !== 'review'
      ) {
        throw new Error('BLUEPRINT_NOT_EDITABLE: 仅处于等待蓝图确认暂停状态的动态蓝图可编辑。');
      }
      const parsed = dynamicBlueprintSchema.parse({ nodes: input.nodes });
      const bpNodes = parsed.nodes.map((n, idx) => ({
        ...n,
        id: n.id || `n${idx + 1}`,
        docKey: n.docKey || `step-${idx + 1}`,
      }));
      // R3-03: Reject duplicate node IDs up front before saving!
      const seenNodeIds = new Set<string>();
      for (const n of bpNodes) {
        if (seenNodeIds.has(n.id)) {
          throw new Error(`BLUEPRINT_DUPLICATE_NODE_ID: 蓝图节点 ID '${n.id}' 重复，请保证每个节点 ID 唯一。`);
        }
        seenNodeIds.add(n.id);
      }
      const bp: DynamicBlueprint = {
        summary: task.blueprint?.summary,
        nodes: bpNodes,
      };
      const expectedVer = input.expectedDecisionVersion;
      if (expectedVer !== undefined && expectedVer !== task.decisionVersion) {
        throw new Error(
          `CHECKPOINT_STALE: 蓝图已被其他端修改（预期 v${expectedVer}，当前 v${task.decisionVersion}），请刷新后重新审阅。`,
        );
      }
      let bpUpdated = 0;
      let savedSnapshot: TaskDetailView | null = null;
      let savedVer = 1;
      await writeQueue.enqueue(() => {
        // R3-02 + R5-01: Execute CAS + version history + frozen task snapshot inside ONE atomic IMMEDIATE transaction!
        const tx = db.transaction(() => {
          const info =
            expectedVer !== undefined
              ? db
                  .prepare(
                    `update workflow_instances
                     set blueprint_json = ?, decision_version = decision_version + 1, updated_at = ?
                     where id = ? and status = 'paused' and pause_reason = 'blueprint_review'
                       and blueprint_status = 'review' and decision_version = ?`,
                  )
                  .run(JSON.stringify(bp), new Date().toISOString(), runId, expectedVer)
              : db
                  .prepare(
                    `update workflow_instances
                     set blueprint_json = ?, decision_version = decision_version + 1, updated_at = ?
                     where id = ? and status = 'paused' and pause_reason = 'blueprint_review'
                       and blueprint_status = 'review'`,
                  )
                  .run(JSON.stringify(bp), new Date().toISOString(), runId);
          bpUpdated = info.changes;
          if (bpUpdated === 1) {
            savedVer = recordBlueprintVersionSync({
              runId,
              source: 'user_edit',
              blueprint: bp,
            });
            // Capture the EXACT committed snapshot (with exact new decisionVersion) before releasing transaction lock!
            savedSnapshot = getTaskDetail(runId);
          }
        });
        tx.immediate();
      });
      if (bpUpdated !== 1 || !savedSnapshot) {
        throw new Error('CHECKPOINT_STALE: 蓝图状态或版本已变化，无法保存修改，请刷新后重试。');
      }
      await recordAudit(runId, 'workbench.blueprint.updated', {
        version: savedVer,
        nodeCount: bp.nodes.length,
      });
      return savedSnapshot;
    },

    async replanBlueprint(runId, instruction) {
      assertNotActivelyRunning(runId);
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      if (task.mode !== 'dynamic') {
        throw new Error('NOT_DYNAMIC_TASK: 该任务不是动态编排任务。');
      }
      if (task.status === 'cancelled' || task.status === 'passed') {
        throw new Error(`TASK_TERMINAL: 任务处于终态 '${task.status}'，不可重新规划。`);
      }
      if (task.pauseReason === 'budget_exceeded') {
        throw new Error('RUN_BUDGET_PAUSED: 任务当前因预算熔断暂停，请先调整预算后恢复，禁止直接重新规划覆盖熔断状态。');
      }
      if (task.blueprintStatus === 'locked') {
        throw new Error('BLUEPRINT_NOT_EDITABLE: 计划已确认并锁定执行，无法重新规划。');
      }
      // R15-10: Check authoritative `user_pause_active` / `budget_stop_active` / `quarantine_reason`
      // inside Layer 1 project lifecycle lock so a paused Run can NEVER re-open into `running / planning`
      // or invoke a Provider while `user_pause_active = 1`!
      let planGenAfterReplan = 0;
      await withProjectLifecycleLock(repoPath, async () => {
        await writeQueue.enqueue(() => {
          const tx = db.transaction(() => {
            const wfPre = db
              .prepare(
                `select status, pause_reason, user_pause_active, budget_stop_active,
                        quarantine_reason, blueprint_status, coalesce(planning_generation, 0) as pg
                 from workflow_instances where id = ?`,
              )
              .get(runId) as
              | {
                  status: string;
                  pause_reason: string | null;
                  user_pause_active: number | null;
                  budget_stop_active: number | null;
                  quarantine_reason: string | null;
                  blueprint_status: string | null;
                  pg: number;
                }
              | undefined;
            if (!wfPre) {
              throw new Error(`TASK_NOT_FOUND: 找不到运行 ${runId}。`);
            }
            if (wfPre.status === 'cancelled' || wfPre.status === 'passed') {
              throw new Error(`TASK_TERMINAL: 任务处于终态 '${wfPre.status}'，不可重新规划。`);
            }
            if (Number(wfPre.budget_stop_active ?? 0) === 1 || wfPre.pause_reason === 'budget_exceeded') {
              throw new Error('RUN_BUDGET_PAUSED: 任务当前因预算熔断暂停，请先调整预算后恢复，禁止直接重新规划覆盖熔断状态。');
            }
            if (wfPre.quarantine_reason) {
              throw new Error(`RUN_QUARANTINED: 任务处于取证隔离态 (${wfPre.quarantine_reason})，不可重新规划。`);
            }
            if (Number(wfPre.user_pause_active ?? 0) === 1 || wfPre.pause_reason === 'user_pause') {
              throw new TekonDomainError(
                'RUN_PAUSED',
                'RUN_PAUSED: 任务当前处于人工暂停状态，请先恢复后再重新规划。',
                409,
              );
            }
            if (wfPre.blueprint_status === 'locked') {
              throw new Error('BLUEPRINT_NOT_EDITABLE: 计划已确认并锁定执行，无法重新规划。');
            }
            // MF-B12/B14 (#8) / R15-10: Increment decision_version atomically on blueprint replan while
            // strictly refusing to reopen `user_pause_active`, `budget_stop_active`, or `quarantine_reason`!
            const info = db
              .prepare(
                `update workflow_instances
                 set status = 'running', pause_reason = null, blueprint_status = 'planning',
                     decision_version = decision_version + 1, updated_at = ?
                 where id = ?
                   and status not in ('cancelled', 'passed')
                   and coalesce(user_pause_active, 0) = 0
                   and coalesce(budget_stop_active, 0) = 0
                   and quarantine_reason is null
                   and coalesce(pause_reason, '') not in ('budget_exceeded', 'user_pause')
                   and coalesce(blueprint_status, '') != 'locked'`,
              )
              .run(new Date().toISOString(), runId);
            if (info.changes !== 1) {
              throw new Error('BLUEPRINT_NOT_EDITABLE: 任务状态已变化，无法重新规划。');
            }
            planGenAfterReplan = Number(wfPre.pg ?? 0);
          });
          tx.immediate();
        });
      });
      launchBackground(
        runId,
        (sig, setPlanGen) => runDynamicPlanning(runId, task.prompt, instruction, sig, setPlanGen),
        { kind: 'planning', planningGeneration: planGenAfterReplan },
      );
      return getTaskDetail(runId);
    },

    async confirmBlueprint(runId, options) {
      // If superseded local planning is finishing abort, wait briefly (<=2s) before rejecting as PLANNING_ABORTING_RETRY
      const activePlan = activeRuns.get(runId);
      if (activePlan) {
        if (activePlan.reason === 'superseded_by_blueprint_proposal') {
          await Promise.race([
            activePlan.promise.catch(() => {}),
            new Promise((r) => setTimeout(r, 2_000)),
          ]);
        }
        if (activeRuns.has(runId)) {
          throw new TekonDomainError(
            'PLANNING_ABORTING_RETRY',
            'PLANNING_ABORTING_RETRY: 旧规划进程正在退出，请稍后重试确认蓝图。',
            409,
          );
        }
      }
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      if (task.status === 'cancelled' || task.status === 'passed') {
        throw new Error(`TASK_TERMINAL: 任务处于终态 '${task.status}'，不可确认蓝图。`);
      }
      if (
        task.mode !== 'dynamic' ||
        task.status !== 'paused' ||
        task.pauseReason !== 'blueprint_review' ||
        task.blueprintStatus !== 'review' ||
        !task.blueprint ||
        task.blueprint.nodes.length === 0
      ) {
        throw new Error('BLUEPRINT_NOT_READY: 仅等待蓝图确认的暂停任务可确认并启动执行。');
      }
      const latestBpRow = db
        .prepare('select source from blueprint_versions where run_id = ? order by version desc limit 1')
        .get(runId) as { source: string } | undefined;
      const isOrchestratorOriginated =
        task.blueprintOriginSource === 'orchestrator_propose' ||
        task.blueprintOriginSource === 'orchestrator_revise' ||
        latestBpRow?.source === 'orchestrator_propose' ||
        latestBpRow?.source === 'orchestrator_revise';
      if (isOrchestratorOriginated && options?.expectedDecisionVersion === undefined) {
        throw new TekonDomainError(
          'DECISION_VERSION_REQUIRED',
          'DECISION_VERSION_REQUIRED: 确认由主控提议或修订的蓝图必须显式提供 expectedDecisionVersion，防止绕过审阅。',
          400,
        );
      }
      const expectedVersion = options?.expectedDecisionVersion ?? task.decisionVersion;
      if (
        options?.expectedDecisionVersion !== undefined &&
        options.expectedDecisionVersion !== task.decisionVersion
      ) {
        throw new Error(
          `CHECKPOINT_STALE: 蓝图版本已过期（预期 v${options.expectedDecisionVersion}，当前 v${task.decisionVersion}），请刷新后重试。`,
        );
      }
      const phaseId = `phase_${runId}_main`;
      // R3-03: Validate node ID uniqueness BEFORE touching SQLite!
      const seenBpIds = new Set<string>();
      for (let idx = 0; idx < task.blueprint.nodes.length; idx++) {
        const nid = task.blueprint.nodes[idx]!.id || `n${idx + 1}`;
        if (seenBpIds.has(nid)) {
          throw new Error(`BLUEPRINT_DUPLICATE_NODE_ID: 蓝图节点 ID '${nid}' 重复，无法确认执行。`);
        }
        seenBpIds.add(nid);
      }
      const bpIdMap = new Map(
        task.blueprint.nodes.map((n, idx) => [
          n.id || `n${idx + 1}`,
          `${runId}_${n.id || `n${idx + 1}`}`,
        ]),
      );
      const { blockers, prepared } = await resolveNodesForRun(
        task.blueprint.nodes.map((n, idx) => ({
          id: `${runId}_${n.id || `n${idx + 1}`}`,
          name: n.name,
          roleId: n.roleId,
          contextMode: n.contextMode,
          docKey: n.docKey,
          expectedDoc: n.expectedDoc,
          confirmAfter: n.confirmAfter,
          overrideDriver: n.overrideDriver,
          overrideModel: n.overrideModel,
          overrideEffort: n.overrideEffort,
          executionTarget: n.executionTarget,
          requires: n.requires,
          ...(n.dependsOn !== undefined
            ? {
                dependsOn: n.dependsOn.map(
                  (d) => bpIdMap.get(d) ?? `${runId}_${d}`,
                ),
              }
            : {}),
          ...(n.writeScope?.length ? { writeScope: n.writeScope } : {}),
          ...(n.merge !== undefined ? { merge: n.merge } : {}),
          ...(n.fallbackPolicy ? { fallbackPolicy: n.fallbackPolicy } : {}),
          ...(n.placement ? { placement: n.placement } : {}),
          ...(n.recommendation ? { recommendation: n.recommendation } : {}),
        })),
      );
      if (blockers.length > 0) {
        const err = new Error(
          `PREFLIGHT_BLOCKED: ${blockers.map((b) => b.message).join('；')}`,
        ) as Error & { blockers?: PreflightBlocker[] };
        err.blockers = blockers;
        throw err;
      }

      const now = new Date().toISOString();
      let updatedRows = 0;
      let confirmVer = 1;
      let derivedAfterConfirmStatus: WorkflowStatus = 'running';
      let unfreezeAfterConfirm: { freezeEpoch: number; outboxDedupKey: string } | null = null;
      await writeQueue.enqueue(() => {
        // R3-03 + R4-02: Execute version CAS + node replace + confirmed blueprint history inside ONE atomic SQLite IMMEDIATE transaction!
        const tx = db.transaction(() => {
          const info = db
            .prepare(
              `update workflow_instances
               set status = 'running', pause_reason = null, blueprint_status = 'locked',
                   decision_version = decision_version + 1, updated_at = ?
               where id = ? and status = 'paused' and pause_reason = 'blueprint_review'
                 and blueprint_status = 'review' and decision_version = ?`,
            )
            .run(now, runId, expectedVersion);
          updatedRows = info.changes;
          if (updatedRows === 1) {
            applyPreparedNodesPreservingProtectedSync(runId, phaseId, prepared, now);
            confirmVer = recordBlueprintVersionSync({
              runId,
              source: 'confirmed',
              blueprint: task.blueprint!,
            });
            const derivedConfirm = deriveRunDecisionFactsInTx(runId);
            derivedAfterConfirmStatus = derivedConfirm.status;
            if (derivedConfirm.status !== 'running') {
              db.prepare(
                `update workflow_instances set status = ?, pause_reason = ?, paused_at = coalesce(paused_at, ?), updated_at = ? where id = ?`,
              ).run(derivedConfirm.status, derivedConfirm.pauseReason, now, now, runId);
            } else {
              unfreezeAfterConfirm = finalizeUnfreezeIfRunningInTx(
                runId,
                'running',
                `bp_confirm_v${confirmVer}`,
                now,
              );
            }
          }
        });
        tx.immediate();
      });
      if (updatedRows !== 1) {
        throw new Error('CHECKPOINT_STALE: 蓝图内容或任务状态已被并发修改，请刷新后重新确认。');
      }
      await deliverUnfreezeAfterCommit(runId, unfreezeAfterConfirm);
      await recordAudit(runId, 'workbench.blueprint.confirmed', {
        version: confirmVer,
        nodeCount: prepared.length,
      });

      if (derivedAfterConfirmStatus === 'running') {
        launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
      }
      return getTaskDetail(runId);
    },

    async saveTaskAsTemplate(runId, input) {
      // R5-02: Atomically verify expectedDecisionVersion & read matching blueprint snapshot in one transaction!
      const task = db.transaction(() => {
        const snap = getTaskDetail(runId);
        if (
          input.expectedDecisionVersion !== undefined &&
          snap.decisionVersion !== input.expectedDecisionVersion
        ) {
          throw new Error(
            `CHECKPOINT_STALE: 蓝图版本已变化（预期 v${input.expectedDecisionVersion}，当前 v${snap.decisionVersion}），拒绝另存未经审阅的模板，请刷新后重试。`,
          );
        }
        return snap;
      })();
      const sourceNodes: LinearWorkflowNodeInput[] =
        task.blueprint?.nodes.length
          ? task.blueprint.nodes.map((n, idx) => ({
              id: n.id || `n${idx + 1}`,
              name: n.name,
              role: n.roleId,
              docKey: n.docKey,
              expectedDoc: n.expectedDoc,
              confirmAfter: n.confirmAfter,
              overrideDriver: n.overrideDriver,
              overrideModel: n.overrideModel,
              overrideEffort: n.overrideEffort,
              contextMode: n.contextMode ?? 'auto',
              executionTarget: n.executionTarget,
              requires: n.requires,
              ...(n.dependsOn !== undefined ? { dependsOn: n.dependsOn } : {}),
              ...(n.writeScope?.length ? { writeScope: n.writeScope } : {}),
              ...(n.merge !== undefined ? { merge: n.merge } : {}),
              ...(n.fallbackPolicy ? { fallbackPolicy: n.fallbackPolicy } : {}),
              ...(n.placement ? { placement: n.placement } : {}),
            }))
          : task.nodes.map((n, idx) => ({
              id: `n${idx + 1}`,
              name: n.name,
              role: n.role,
              docKey: n.docKey ?? undefined,
              expectedDoc: n.expectedDoc ?? undefined,
              confirmAfter: n.confirmAfter,
              contextMode: n.contextMode,
              executionTarget: n.executionTarget,
              requires: n.requiresCapabilities.length > 0 ? n.requiresCapabilities : undefined,
              ...(n.writeScope?.length ? { writeScope: n.writeScope } : {}),
              ...(n.isMergeNode ? { merge: true } : {}),
              ...(n.placement ? { placement: n.placement } : {}),
            }));

      const templateId = input.id?.trim() || slugifyId(input.name, 'tpl');
      const saved = saveLinearWorkflow(
        { repoPath, builtInWorkflowsDir },
        {
          id: templateId,
          name: input.name.trim(),
          description: input.description?.trim() || '由动态编排保存',
          nodes: sourceNodes,
        },
      );
      return { id: saved.id, name: saved.name };
    },

    circuitBreaker,

    getCodeDiffSummary(input) {
      const scopeKind = input.scopeKind ?? 'run';
      const { baseSha, headSha, worktreePath } = resolveDiffEndpoints(
        input.runId,
        scopeKind,
        input.nodeId,
      );
      const summary = computeGitDiffSummary({
        repoPath,
        scopeKind,
        baseSha,
        headSha,
        worktreePath,
        ignoreWhitespace: input.ignoreWhitespace,
      });
      if (scopeKind === 'run') {
        const task = getTaskDetail(input.runId);
        return {
          ...summary,
          initialBaseCommit: task.initialBaseCommit ?? null,
          diffState: task.diffState ?? (summary.files.length > 0 ? 'ready' : 'no_changes'),
          hasUnmergedRemoteBranches: task.hasUnmergedRemoteBranches ?? false,
        };
      }
      return summary;
    },

    getCodeDiffFile(input) {
      const scopeKind = input.scopeKind ?? 'run';
      const { baseSha, headSha, worktreePath } = resolveDiffEndpoints(
        input.runId,
        scopeKind,
        input.nodeId,
      );
      return computeGitDiffFileDetail({
        repoPath,
        scopeKind,
        baseSha,
        headSha,
        filePath: input.filePath,
        worktreePath,
        contextLines: input.contextLines,
        ignoreWhitespace: input.ignoreWhitespace,
        maxLines: input.maxLines,
      });
    },

    listDiffComments(input) {
      return listDiffComments(db, input);
    },

    createDiffComment(input) {
      return createDiffCommentDraft(db, input);
    },

    updateDiffComment(input) {
      return updateDiffCommentDraft(db, input);
    },

    deleteDiffComment(input) {
      return deleteDiffCommentDraft(db, input);
    },

    resolveDiffComment(commentId, principalId) {
      return resolveDiffComment(db, commentId, principalId);
    },

    listDiffReviewBatches(runId) {
      return listDiffReviewBatches(db, runId);
    },

    async submitDiffReview(input) {
      const task = getTaskDetail(input.runId);
      assertWorkbenchOwnedTask(task);
      // MF-20: If an idempotent batch already exists and completed its rework (or is record-only),
      // return the idempotent replay cleanly even if decision_version already advanced!
      if (input.idempotencyKey) {
        const preExisting = db
          .prepare(
            `select action, triggered_attempt_generation from diff_review_batches
             where run_id = ? and idempotency_key = ?`,
          )
          .get(input.runId, input.idempotencyKey) as
          | { action: string; triggered_attempt_generation: number | null }
          | undefined;
        if (
          preExisting &&
          (preExisting.action === 'record' || preExisting.triggered_attempt_generation !== null)
        ) {
          const replayed = commitDiffReviewBatch(db, {
            ...input,
            liveDigest: input.liveDigest ?? null,
          });
          return { ...replayed, task };
        }
      }
      if (
        input.expectedDecisionVersion !== undefined &&
        task.decisionVersion !== input.expectedDecisionVersion
      ) {
        throw new Error(
          `CHECKPOINT_STALE: 决策版本已过期（预期 ${input.expectedDecisionVersion}，当前 ${task.decisionVersion}）。`,
        );
      }
      // MF-20: Validate rework eligibility BEFORE committing the batch so terminal/running tasks never orphan batches!
      if (input.action === 'rework') {
        const activeCtrl = activeRuns.get(input.runId);
        if (activeCtrl?.finalizingTerminal) {
          await activeCtrl.promise;
        }
        assertNotActivelyRunning(input.runId);
        if (task.status === 'cancelled' || task.status === 'passed') {
          throw new Error(`TASK_TERMINAL: 任务处于终态 '${task.status}'，不可打回返工。`);
        }
        if (!task.nodes.some((n) => n.id === input.targetNodeId)) {
          throw new Error(`NODE_NOT_FOUND: 打回目标节点 '${input.targetNodeId}' 不存在。`);
        }
      }
      // MF-20: Recompute live worktree digest server-side when scopeKind === 'live'
      let verifiedLiveDigest = input.liveDigest ?? null;
      if (input.scopeKind === 'live') {
        const { worktreePath } = resolveDiffEndpoints(input.runId, 'live');
        if (worktreePath) {
          const currentDigest = computeWorktreeContentDigest(worktreePath);
          if (input.liveDigest && input.liveDigest !== currentDigest) {
            throw new Error(
              'DIFF_LIVE_DIGEST_CHANGED: 实时工作区在提交前已发生变化，请刷新 Diff 后再提交。',
            );
          }
          verifiedLiveDigest = currentDigest;
        }
      }

      const committed = commitDiffReviewBatch(db, {
        ...input,
        liveDigest: verifiedLiveDigest,
      });
      await recordAudit(input.runId, 'diff.review.submitted', {
        batchId: committed.batch.id,
        targetNodeId: input.targetNodeId,
        action: input.action,
        commentCount: committed.comments.length,
        contentSha256: committed.batch.contentSha256,
        principalId: input.principalId ?? null,
        replayed: committed.replayed,
      });

      // MF-20: Pass exact `committed.batch.id` into `executeReworkFromNode` so the single SQLite
      // transaction conditionally claims `where id = ? and triggered_attempt_generation is null`
      // (preventing wrong-batch marking, manual rework interference, and concurrent duplicate rework!).
      const needsRework =
        input.action === 'rework' &&
        (!committed.replayed || committed.batch.triggeredAttemptGeneration === null);
      if (needsRework) {
        try {
          const updated = await executeReworkFromNode(
            input.runId,
            input.targetNodeId,
            committed.formattedFeedback,
            committed.batch.id,
          );
          const freshBatchRow = db
            .prepare(`select triggered_attempt_generation from diff_review_batches where id = ?`)
            .get(committed.batch.id) as { triggered_attempt_generation: number | null } | undefined;
          committed.batch.triggeredAttemptGeneration =
            freshBatchRow?.triggered_attempt_generation ?? committed.batch.triggeredAttemptGeneration;
          return { ...committed, task: updated };
        } catch (err) {
          // MF-20: Roll back batch and restore comments to draft if fresh rework transition fails!
          if (!committed.replayed) {
            rollbackDiffReviewBatch(db, committed.batch.id);
          }
          throw err;
        }
      }
      return { ...committed, task: getTaskDetail(input.runId) };
    },

    getEscapeLinks(runId, nodeId) {
      const wtPath = resolveActiveWorktreeForEscape(runId, nodeId);
      return buildRemoteEscapeLinks(wtPath, getHubSettings());
    },

    async openEscapeHatch(input) {
      const wtPath = resolveActiveWorktreeForEscape(input.runId, input.nodeId);
      // MF-11: Await async launchHostEscapeApp so spawn errors return clean RPC errors
      const launched = await launchHostEscapeApp({
        repoPath,
        worktreePath: wtPath,
        target: input.target,
        settings: getHubSettings(),
      });
      // MF-13: Preserve the FIRST baseline opened_tree_digest via coalesce() so repeated opens never overwrite human edits!
      await writeQueue.enqueue(() => {
        db.prepare(
          `update worktree_leases
           set opened_at = coalesce(opened_at, ?),
               opened_tree_digest = coalesce(opened_tree_digest, ?)
           where run_id = ? and worktree_path = ? and released_at is null`,
        ).run(new Date().toISOString(), launched.digest, input.runId, wtPath);
      });
      await recordAudit(input.runId, 'worktree.escape.opened', {
        target: input.target,
        worktreePath: launched.worktreePath,
        command: launched.command,
      });
      return {
        command: launched.command,
        args: launched.args,
        worktreePath: launched.worktreePath,
      };
    },

    async resolveMergeConflict(runId, expectedDecisionVersion) {
      assertNotActivelyRunning(runId);
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      if (task.pauseReason !== 'merge_conflict' || !task.mergeConflict) {
        throw new Error('NO_MERGE_CONFLICT: 当前任务不存在待裁决的合并冲突。');
      }
      const targetVersion = expectedDecisionVersion ?? task.decisionVersion;
      if (targetVersion !== task.decisionVersion) {
        throw new Error(
          `CHECKPOINT_STALE: 合并决策版本已过期（预期 ${targetVersion}，当前 ${task.decisionVersion}）。`,
        );
      }

      // MF-17: Claim decision_version atomically via CAS BEFORE mutating git state!
      let claimed = false;
      const claimNow = new Date().toISOString();
      await writeQueue.enqueue(() => {
        const info = db
          .prepare(
            `update workflow_instances
             set decision_version = decision_version + 1, updated_at = ?
             where id = ? and pause_reason = 'merge_conflict' and decision_version = ?`,
          )
          .run(claimNow, runId, targetVersion);
        claimed = info.changes === 1;
      });
      if (!claimed) {
        throw new Error('CHECKPOINT_STALE: 合并冲突决策已被并发处理，请刷新页面。');
      }

      let outcome: ReturnType<typeof resumeFanInMergeAfterResolution>;
      try {
        outcome = resumeFanInMergeAfterResolution({
          repoPath,
          state: task.mergeConflict,
          deferCleanup: true,
        });
      } catch (err) {
        throw err;
      }

      const now = new Date().toISOString();
      if (outcome.status === 'conflict') {
        await writeQueue.enqueue(() => {
          db.prepare(
            `update workflow_instances
             set merge_conflict_json = ?, updated_at = ?
             where id = ?`,
          ).run(JSON.stringify(outcome.state), now, runId);
        });
        await recordAudit(runId, 'dag.fanin.conflict', {
          mergeNodeId: outcome.state.mergeNodeId,
          conflictingBranch: outcome.state.conflictingBranch?.branchName,
          conflictFiles: outcome.state.conflictFiles,
        });
        return getTaskDetail(runId);
      }

      let resumedAfterMerge = false;
      let unfreezeAfterMerge: { freezeEpoch: number; outboxDedupKey: string } | null = null;
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const upd = db
            .prepare(
              `update workflow_instances
               set source_commit = ?, merge_conflict_json = null, status = 'running',
                   pause_reason = null, decision_version = decision_version + 1, updated_at = ?
               where id = ?
                 and status = 'paused'
                 and pause_reason = 'merge_conflict'
                 and decision_version = ?`,
            )
            .run(outcome.finalSha, now, runId, targetVersion + 1);
          if (upd.changes !== 1) return;
          const derivedMerge = deriveRunDecisionFactsInTx(runId);
          if (derivedMerge.status !== 'running') {
            db.prepare(
              `update workflow_instances set status = ?, pause_reason = ?, paused_at = coalesce(paused_at, ?), updated_at = ? where id = ?`,
            ).run(derivedMerge.status, derivedMerge.pauseReason, now, now, runId);
          } else {
            unfreezeAfterMerge = finalizeUnfreezeIfRunningInTx(
              runId,
              'running',
              `merge_v${targetVersion + 2}`,
              now,
            );
            resumedAfterMerge = true;
          }
        });
        tx.immediate();
      });
      if (outcome.worktreePath) {
        cleanupTempMergeWorktree(repoPath, outcome.worktreePath);
      }
      await deliverUnfreezeAfterCommit(runId, unfreezeAfterMerge);
      await recordAudit(runId, 'dag.fanin.merged', {
        finalSha: outcome.finalSha,
        deliveryRef: outcome.deliveryRef,
        branches: outcome.completedBranches.map((b) => b.branchName),
      });
      await worktreeManager.cleanupRun(runId, repoPath).catch(() => {});
      if (resumedAfterMerge) {
        launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
      }
      return getTaskDetail(runId);
    },

    liveSteerHub,

    async answerQuestion(runId, input, actor) {
      const hooks = buildOrchestratorRuntimeHooks();
      const res = await executeAnswerRunQuestion(hooks, {
        runId,
        questionId: input.questionId,
        answerText: input.answerText,
        selectedOption: input.selectedOption,
        expectedDecisionVersion: input.expectedDecisionVersion,
        actor,
      });
      return {
        ...res,
        task: getTaskDetail(runId),
      };
    },

    async sweepExpiredRunQuestions(runId) {
      return executeSweepExpiredRunQuestions(buildOrchestratorRuntimeHooks(), runId);
    },

    async flushOrchestratorOutbox(ctx, options) {
      return flushOrchestratorPostCommitOutbox(db, ctx.hubDb, {
        projectId: ctx.projectId,
        systemActor: ctx.systemActor,
        runId: options?.runId,
        commandId: options?.commandId,
        actionKinds: options?.actionKinds,
        excludeActionKinds: options?.excludeActionKinds,
        limit: options?.limit,
      });
    },

    async orchestratorProposeBlueprint(ctx, input) {
      return executeOrchestratorProposeBlueprint(buildOrchestratorRuntimeHooks(), ctx, input);
    },

    async orchestratorReviseBlueprint(ctx, input) {
      return executeOrchestratorReviseBlueprint(buildOrchestratorRuntimeHooks(), ctx, input);
    },

    async orchestratorRetryNode(ctx, input) {
      return executeOrchestratorRetryNode(buildOrchestratorRuntimeHooks(), ctx, input);
    },

    async orchestratorReassignNode(ctx, input) {
      return executeOrchestratorReassignNode(buildOrchestratorRuntimeHooks(), ctx, input);
    },

    async orchestratorPauseRun(ctx, input) {
      return executeOrchestratorPauseRun(buildOrchestratorRuntimeHooks(), ctx, input);
    },

    async orchestratorCancelRun(ctx, input) {
      return executeOrchestratorCancelRun(buildOrchestratorRuntimeHooks(), ctx, input);
    },

    async orchestratorAskHuman(ctx, input) {
      return executeOrchestratorAskHuman(buildOrchestratorRuntimeHooks(), ctx, input);
    },

    async waitForIdle(runId) {
      if (runId) {
        const active = activeRuns.get(runId);
        if (active) await active.promise;
        return;
      }
      await Promise.all([...activeRuns.values()].map((a) => a.promise));
    },

    async shutdown() {
      // Graceful shutdown uses dedicated 'shutdown' reason (NEVER 'cancel'!) so mixed/remote runs remain recoverable (closes B-MF-28!)
      shuttingDown = true;
      for (const [runId, active] of activeRuns.entries()) {
        active.reason = 'shutdown';
        active.controller.abort('shutdown');
        subprocessRegistry.killAll(runId, 'SIGTERM');
      }
      await Promise.allSettled([...activeRuns.values()].map((a) => a.promise));
    },
  };
}
