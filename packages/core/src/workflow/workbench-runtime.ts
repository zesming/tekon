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
import { truncateHandoffBrief } from '../runtime/general-output.js';
import type { TekonDatabase } from '../db/connection.js';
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
  roleSchema,
} from '../types/domain.js';
import {
  canResumeBudgetPausedRun,
  ensureBudgetTripSessionEvent,
  getRunBudgetSnapshot,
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
  source: 'planner' | 'user_edit' | 'replan' | 'confirmed';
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
  decisionVersion: number;
  sourceCommit: string | null;
  mergeConflict?: PersistedMergeState | null;
  activeWorktreePath?: string | null;
  blueprintStatus: BlueprintStatus | null;
  blueprint: DynamicBlueprint | null;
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
    options?: { expectedDecisionVersion?: number },
  ): Promise<TaskDetailView>;
  pauseTask(runId: string): Promise<TaskDetailView>;
  resumeTask(runId: string, options?: { expectedDecisionVersion?: number }): Promise<TaskDetailView>;
  cancelTask(runId: string): Promise<TaskDetailView>;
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
  waitForIdle(runId?: string): Promise<void>;
  shutdown(): Promise<void>;
}

interface ActiveRunControl {
  controller: AbortController;
  promise: Promise<void>;
  reason?: 'pause' | 'cancel' | 'budget_exceeded';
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
    createWorktreeManager({ repositories, gateway: commandGateway });
  const contextManager =
    options.contextManager ??
    createContextManager({ db, writeQueue, repoPath });
  const sessionStore =
    options.sessionStore ?? createSessionEventStore(db, writeQueue);
  const subprocessRegistry =
    options.subprocessRegistry ?? createSubprocessRegistry();
  const artifactStore = createArtifactStore({ repoPath, repositories });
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

  const activeRuns = new Map<string, ActiveRunControl>();
  const liveNodeTraces = new Map<string, string[]>();
  const liveNodeErrors = new Map<string, string>();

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

    // Default: run scope
    const headSha = task.sourceCommit ?? resolveHead();
    const baseSha = anyLease?.base_head ?? resolveHead();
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
    if (input.hasJobs && input.hasJobs > 0) {
      return 'legacy';
    }
    if (input.demandSource === 'workbench') {
      return 'workbench';
    }
    if (input.planSnapshot) {
      try {
        const snap = JSON.parse(input.planSnapshot) as { version?: unknown };
        if (snap.version === 4) {
          return 'workbench';
        }
      } catch {
        // fall through to legacy
      }
    }
    return 'legacy';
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

    if (!isExternalTarget && !resolver.has(driver)) {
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

    if (!isExternalTarget && driver !== 'mock' && !isAgentExecutable(agent)) {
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
                wi.decision_version as decision_version,
                wi.source_commit as source_commit,
                wi.merge_conflict_json as merge_conflict_json,
                wi.blueprint_json as blueprint_json,
                wi.blueprint_status as blueprint_status,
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
          decision_version: number | null;
          source_commit: string | null;
          merge_conflict_json: string | null;
          blueprint_json: string | null;
          blueprint_status: BlueprintStatus | null;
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
                fallback_state_json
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
      decisionVersion: row.decision_version ?? 0,
      sourceCommit: row.source_commit ?? null,
      mergeConflict,
      activeWorktreePath: activeLeaseRow?.worktree_path ?? null,
      blueprintStatus: row.blueprint_status,
      blueprint,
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
    fn: (signal: AbortSignal) => Promise<void>,
  ): void {
    assertNotActivelyRunning(runId);
    const controller = new AbortController();
    const control: ActiveRunControl = {
      controller,
      promise: Promise.resolve(),
    };
    const promise = fn(controller.signal)
      .catch(async (err) => {
        const message = err instanceof Error ? err.message : String(err);
        const now = new Date().toISOString();
        try {
          await writeQueue.enqueue(() => {
            db.prepare(
              `update nodes set status = 'failed', updated_at = ? where run_id = ? and status = 'running'`,
            ).run(now, runId);
            db.prepare(
              `update role_runs set status = 'failed', completed_at = ? where run_id = ? and status = 'running'`,
            ).run(now, runId);
            db.prepare(
              `update workflow_instances
               set status = 'failed', pause_reason = null, updated_at = ?
               where id = ? and status in ('running', 'pending')`,
            ).run(now, runId);
          });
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
  };

  async function executeSequentialNodes(
    runId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const sessionId = getSessionIdForRun(runId);
    const nowIso = () => new Date().toISOString();

    let started = false;
    await writeQueue.enqueue(() => {
      const info = db
        .prepare(
          `update workflow_instances
           set status = 'running', pause_reason = null, paused_at = null, updated_at = ?
           where id = ? and status not in ('cancelled', 'passed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
        )
        .run(nowIso(), runId);
      started = info.changes === 1;
    });
    if (!started) {
      return;
    }

    const loadNodes = (): ExecutableNodeRow[] =>
      db
        .prepare(
          `select id, name, role, status, workspace, prompt, resolved_driver, resolved_model,
                  resolved_effort, frozen_role_json, context_mode, doc_key, expected_doc,
                  confirm_after, attempt_generation, node_order,
                  execution_target, requires_capabilities,
                  dependencies, write_scope_json, is_merge_node, branch_name, commit_sha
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
             where id = ? and coalesce(pause_reason, '') != 'budget_exceeded'`,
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

      const readyNodes = hasExplicitDag
        ? remaining.filter((n) => parseDeps(n.dependencies).every((d) => doneSet.has(d)))
        : [remaining[0]!];

      if (readyNodes.length === 0) {
        return;
      }

      // Build wave: merge nodes and in-place nodes always run alone; otherwise up to maxParallel
      let wave: ExecutableNodeRow[];
      if (!hasExplicitDag || readyNodes[0]!.is_merge_node || readyNodes[0]!.workspace === 'in-place') {
        wave = [readyNodes[0]!];
      } else {
        wave = readyNodes
          .filter((n) => !n.is_merge_node && n.workspace !== 'in-place')
          .slice(0, maxParallel);
        if (wave.length === 0) {
          wave = [readyNodes[0]!];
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

        if (upstreamBranches.length >= 1 && (await isGitRepository(commandGateway, repoPath))) {
          const deliveryRef = await worktreeManager.ensureRunBranch({
            repoPath,
            runId,
            baseRef: 'HEAD',
          });
          const deliveryFullRef = deliveryRef.startsWith('refs/')
            ? deliveryRef
            : `refs/heads/${deliveryRef}`;
          const wfCur = db
            .prepare('select source_commit, decision_version from workflow_instances where id = ?')
            .get(runId) as { source_commit: string | null; decision_version: number | null } | undefined;
          const baseSha =
            wfCur?.source_commit ??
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

          if (unmergedBranches.length > 0) {
            const mergeOutcome = startFanInMerge({
              repoPath,
              runId,
              mergeNodeId: mergeNode.id,
              deliveryRef: deliveryFullRef,
              baseSha,
              branches: unmergedBranches,
              decisionVersion: (wfCur?.decision_version ?? 0) + 1,
            });
            const mergedAt = nowIso();
            if (mergeOutcome.status === 'conflict') {
              let conflictApplied = false;
              await writeQueue.enqueue(() => {
                // CAS guard: NEVER overwrite a concurrent `budget_exceeded` / pause / terminal transition (R4-21)!
                const upd = db.prepare(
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
                     and decision_version = ?`,
                ).run(
                  JSON.stringify(mergeOutcome.state),
                  mergeNode.id,
                  mergedAt,
                  mergedAt,
                  runId,
                  wfCur?.decision_version ?? 0,
                );
                conflictApplied = upd.changes === 1;
              });
              if (conflictApplied) {
                await recordAudit(runId, 'dag.fanin.conflict', {
                  mergeNodeId: mergeNode.id,
                  conflictingBranch: mergeOutcome.state.conflictingBranch?.branchName,
                  conflictFiles: mergeOutcome.state.conflictFiles,
                });
                await emitEvent(sessionId, 'workflow/status', {
                  runId,
                  status: 'paused',
                  pauseReason: 'merge_conflict',
                });
              }
              return;
            }

            await writeQueue.enqueue(() => {
              db.prepare(
                `update workflow_instances
                 set source_commit = ?, merge_conflict_json = null, updated_at = ?
                 where id = ?`,
              ).run(mergeOutcome.finalSha, mergedAt, runId);
            });
            await recordAudit(runId, 'dag.fanin.merged', {
              mergeNodeId: mergeNode.id,
              finalSha: mergeOutcome.finalSha,
              deliveryRef: mergeOutcome.deliveryRef,
              branches: mergeOutcome.completedBranches.map((b) => b.branchName),
            });
            await worktreeManager.cleanupRun(runId, repoPath).catch(() => {});
          }
        }
      }

      // Check Run maxParallelFanout BEFORE launching parallel wave
      const waveBudgetSnap = getRunBudgetSnapshot(db, runId);
      if (
        waveBudgetSnap?.limits?.maxParallelFanout !== undefined &&
        wave.length > waveBudgetSnap.limits.maxParallelFanout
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

      // MF-15: Only defer branch promotion when >= 2 writable worktree nodes run in the same wave!
      const writableWaveCount = wave.filter((n) => n.workspace === 'worktree').length;
      const deferBranchPromotion = writableWaveCount > 1;
      if (
        writableWaveCount > 0 &&
        (await isGitRepository(commandGateway, repoPath))
      ) {
        await worktreeManager.ensureRunBranch({
          repoPath,
          runId,
          baseRef: 'HEAD',
        });
      }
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
      const confirmTarget = outcomes.find((o) => o.outcome === 'confirm_checkpoint');
      if (confirmTarget && isParallelWave) {
        const pausedAt = nowIso();
        let pausedConfirm = false;
        await writeQueue.enqueue(() => {
          const upd = db
            .prepare(
              `update workflow_instances
               set status = 'paused',
                   pause_reason = 'confirm_checkpoint',
                   decision_version = decision_version + 1,
                   current_node_id = ?,
                   paused_at = ?,
                   updated_at = ?
               where id = ? and status = 'running' and coalesce(pause_reason, '') != 'budget_exceeded'`,
            )
            .run(confirmTarget.node.id, pausedAt, pausedAt, runId);
          pausedConfirm = upd.changes === 1;
        });
        if (pausedConfirm) {
          await emitEvent(sessionId, 'checkpoint/waiting', {
            runId,
            nodeId: confirmTarget.node.id,
            nodeName: confirmTarget.node.name ?? confirmTarget.node.id,
          });
        }
        return;
      }

      if (outcomes.some((o) => o.outcome !== 'passed')) {
        return;
      }
    }

    // MF-15: Before marking run passed, verify every committed node branch is in delivery ref history
    if (await isGitRepository(commandGateway, repoPath)) {
      const finalNodes = loadNodes();
      const committedNodes = finalNodes.filter((n) => n.branch_name && n.commit_sha);
      if (committedNodes.length > 0) {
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
        if (unmerged.length > 0) {
          const wfCurFinal = db
            .prepare('select decision_version from workflow_instances where id = ?')
            .get(runId) as { decision_version: number | null } | undefined;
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
            decisionVersion: (wfCurFinal?.decision_version ?? 0) + 1,
          });
          if (outcome.status === 'conflict') {
            // MF-15: Final delivery merge conflict MUST pause for human resolution — NEVER mark passed!
            const pausedAt = nowIso();
            let pausedConflict = false;
            await writeQueue.enqueue(() => {
              const upd = db
                .prepare(
                  `update workflow_instances
                   set status = 'paused',
                       pause_reason = 'merge_conflict',
                       merge_conflict_json = ?,
                       decision_version = decision_version + 1,
                       paused_at = ?,
                       updated_at = ?
                   where id = ? and status not in ('cancelled', 'passed', 'failed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
                )
                .run(JSON.stringify(outcome.state), pausedAt, pausedAt, runId);
              pausedConflict = upd.changes === 1;
            });
            if (pausedConflict) {
              await recordAudit(runId, 'dag.fanin.conflict', {
                mergeNodeId: 'final-delivery-sync',
                conflictingBranch: outcome.state.conflictingBranch?.branchName,
                conflictFiles: outcome.state.conflictFiles,
              });
              await emitEvent(sessionId, 'workflow/status', {
                runId,
                status: 'paused',
                pauseReason: 'merge_conflict',
              });
            }
            return;
          }
          await writeQueue.enqueue(() => {
            db.prepare(
              `update workflow_instances set source_commit = ?, merge_conflict_json = null, updated_at = ? where id = ?`,
            ).run(outcome.finalSha, nowIso(), runId);
          });
          await worktreeManager.cleanupRun(runId, repoPath).catch(() => {});
        }
        // MF-15: Re-verify ALL committed node branches are ancestors of deliveryFullRef before marking passed!
        const verifiedDeliveryHead = execFileSync('git', ['rev-parse', deliveryFullRef], {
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
            const upd = db
              .prepare(
                `update workflow_instances set status = 'failed', updated_at = ?
                 where id = ? and status = 'running' and coalesce(pause_reason, '') != 'budget_exceeded'`,
              )
              .run(failAt, runId);
            markedFailed = upd.changes === 1;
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

    // All nodes passed! Never overwrite a concurrent budget_exceeded pause or cancellation!
    const doneAt = nowIso();
    let markedPassed = false;
    await writeQueue.enqueue(() => {
      const upd = db
        .prepare(
          `update workflow_instances
           set status = 'passed', pause_reason = null, current_node_id = null, updated_at = ?
           where id = ? and status = 'running' and coalesce(pause_reason, '') != 'budget_exceeded'`,
        )
        .run(doneAt, runId);
      markedPassed = upd.changes === 1;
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
  }

  async function executeSingleNode(
    runId: string,
    node: ExecutableNodeRow,
    sessionId: string | null,
    signal: AbortSignal,
    isParallelWave: boolean,
    reconcileAtWave = false,
  ): Promise<'passed' | 'paused' | 'budget_exceeded' | 'confirm_checkpoint' | 'failed' | 'cancelled'> {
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

      // MF-15: Prefer direct upstream dependency commit_sha when present (multi-layer DAG fidelity),
      // falling back to run-level source_commit!
      const wfMeta = db
        .prepare(`select source_commit from workflow_instances where id = ?`)
        .get(runId) as { source_commit: string | null } | undefined;
      let effectiveSourceCommit = wfMeta?.source_commit ?? null;
      if (node.dependencies) {
        try {
          const directDeps = JSON.parse(node.dependencies) as string[];
          if (Array.isArray(directDeps) && directDeps.length === 1) {
            const depRow = db
              .prepare(`select commit_sha from nodes where id = ? and run_id = ?`)
              .get(directDeps[0], runId) as { commit_sha: string | null } | undefined;
            if (depRow?.commit_sha) {
              effectiveSourceCommit = depRow.commit_sha;
            }
          }
        } catch {
          // ignore
        }
      }

      await writeQueue.enqueue(() => {
        db.prepare(
          `update nodes set status = 'running', updated_at = ? where id = ?`,
        ).run(startedAt, node.id);
        db.prepare(
          `update workflow_instances
           set status = 'running', current_node_id = ?, last_role_id = ?, updated_at = ?
           where id = ? and status not in ('cancelled', 'passed', 'failed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
        ).run(node.id, node.role, startedAt, runId);
        db.prepare(
          `insert into role_runs (id, run_id, node_id, role, status, started_at, attempt_generation)
           values (?, ?, ?, ?, 'running', ?, ?)`,
        ).run(roleRunId, runId, node.id, node.role, startedAt, attemptGen);
      });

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
      const route = resolveNodeExecutionRoute({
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
        await writeQueue.enqueue(() => {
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
        });

        const offer = await handoffManager.createOffer({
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
        });

        const pausedAt = nowIso();
        await writeQueue.enqueue(() => {
          db.prepare(
            `update nodes set status = 'paused', updated_at = ? where id = ?`,
          ).run(pausedAt, node.id);
          db.prepare(
            `update role_runs set status = 'paused', interrupted_at = ? where id = ?`,
          ).run(pausedAt, roleRunId);
          db.prepare(
            `update workflow_instances
             set status = 'paused',
                 pause_reason = 'awaiting_external',
                 decision_version = decision_version + 1,
                 current_node_id = ?,
                 paused_at = ?,
                 updated_at = ?
             where id = ? and status not in ('cancelled', 'passed', 'failed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
          ).run(node.id, pausedAt, pausedAt, runId);
        });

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

      await writeQueue.enqueue(() => {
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
      });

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
      const failNode = async (errMsg: string, durMs: number) => {
        const finished = nowIso();
        liveNodeErrors.set(`${runId}:${node.id}`, errMsg);
        await writeQueue.enqueue(() => {
          db.prepare(
            `update nodes set status = 'failed', duration_ms = ?, updated_at = ? where id = ?`,
          ).run(durMs, finished, node.id);
          db.prepare(
            `update role_runs set status = 'failed', completed_at = ? where id = ?`,
          ).run(finished, roleRunId);
          db.prepare(
            `update execution_attempts
             set status = 'failed', duration_ms = ?, error_message = ?, completed_at = ?
             where id = ?`,
          ).run(durMs, errMsg, finished, activeAttemptId);
          db.prepare(
            `update workflow_instances set status = 'failed', updated_at = ?
             where id = ? and status not in ('cancelled', 'passed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
          ).run(finished, runId);
        });
        await recordAudit(runId, 'workbench.node.failed', {
          nodeId: node.id,
          attemptId: activeAttemptId,
          durationMs: durMs,
          error: errMsg,
        });
        await emitEvent(sessionId, 'node/status', {
          runId,
          nodeId: node.id,
          status: 'failed',
          error: errMsg,
        });
        // R3-04: Emit explicit terminal workflow/status event on node failure!
        await emitEvent(sessionId, 'workflow/status', {
          runId,
          status: 'failed',
        });
      };

      let effectiveLease: WorktreeLease;
      if (node.workspace === 'worktree') {
        const gitRepo = await isGitRepository(commandGateway, repoPath);
        if (!gitRepo) {
          await failNode(
            "工作区隔离模式 'worktree' 需要 Git 仓库，当前目录不是有效的 Git 仓库。",
            Date.now() - startMs,
          );
          return 'failed';
        }
        try {
          const runBranch = await worktreeManager.ensureRunBranch({
            repoPath,
            runId,
            baseRef: 'HEAD',
          });
          // MF-15: Base writable worktree on direct upstream commit_sha when present (multi-layer DAG fidelity)!
          realLease = await worktreeManager.createLease({
            repoPath,
            runId,
            nodeId: node.id,
            role: node.role,
            baseRef: effectiveSourceCommit ?? runBranch,
            allowDirtyBase: true,
          });
          effectiveLease = realLease;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await failNode(
            `创建隔离 worktree 失败：${msg}`,
            Date.now() - startMs,
          );
          return 'failed';
        }
      } else {
        // P0-B: When workspace='none' and upstream promoted a sourceCommit, mount a
        // detached read-only worktree snapshot at sourceCommit so reviewer inspects
        // the committed delivery code instead of the user's dirty primary working tree!
        let snapshotPath = repoPath;
        if (
          isReadOnlyWorkspace &&
          effectiveSourceCommit &&
          worktreeManager.createReadOnlySnapshot &&
          (await isGitRepository(commandGateway, repoPath))
        ) {
          try {
            readOnlySnapshot = await worktreeManager.createReadOnlySnapshot({
              repoPath,
              runId,
              nodeId: node.id,
              commitSha: effectiveSourceCommit,
            });
            snapshotPath = readOnlySnapshot.worktreePath;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            await failNode(
              `创建只读代码快照（${effectiveSourceCommit}）失败：${msg}`,
              Date.now() - startMs,
            );
            return 'failed';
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
      let activeDriver = driver;
      let activeModel = model;
      let activeEffort = effort;
      let activeAdapter = adapter;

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

      let result!: AgentRunResult;
      let nodeCompletedNormally = false;
      const triedKeys = new Set<string>([`${activeDriver}::${activeModel}`]);
      const failoverHistory: Array<Record<string, unknown>> = [];

      const safeResetDirtyBeforeReplay = async (
        failedAttId: string,
      ): Promise<void> => {
        if (!realLease || node.workspace !== 'worktree' || !realLease.baseHead) {
          return;
        }
        const leaseMeta = db
          .prepare(
            `select opened_tree_digest, human_touched from worktree_leases where id = ?`,
          )
          .get(realLease.id) as
          | { opened_tree_digest: string | null; human_touched: number | null }
          | undefined;
        const archivePath = resolveSafeTekonPath(
          repoPath,
          `.tekon/runs/${runId}/attempts/${failedAttId}/failure-diff.redacted.patch`,
        );
        const resetRes = archiveAndResetDirtyWorktree({
          repoPath,
          worktreePath: realLease.worktreePath,
          baseHead: realLease.baseHead,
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
      };

      try {
        let backoffAttempts = 0;
        const maxBackoffAttempts = 2;
        let isFailoverNextCall = false;
        let pendingFailoverCommit: {
          prevAttemptId: string;
          prevDriver: string;
          prevModel: string;
          nextAttemptId: string;
          availCode: string | null;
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

          // Atomic 5-dimension hard budget admission & reservation BEFORE EVERY invocation
          // and BEFORE persisting any failover attempt/resolved_driver mutation!
          const invocationAttemptId = pendingFailoverCommit?.nextAttemptId ?? activeAttemptId;
          const invocationBudgetKey = `local_inv:${invocationAttemptId}:${backoffAttempts}:${triedKeys.size}:${randomUUID().slice(0, 8)}`;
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
            await writeQueue.enqueue(() => {
              db.prepare(
                `update nodes set status = 'paused', pause_reason = 'budget_exceeded', updated_at = ? where id = ?`,
              ).run(trip.trippedAt, node.id);
              db.prepare(
                `update execution_attempts set status = 'paused', completed_at = ? where id = ? and status = 'running'`,
              ).run(trip.trippedAt, activeAttemptId);
            });
            await recordAudit(runId, 'workbench.budget.tripped', {
              nodeId: node.id,
              attemptId: activeAttemptId,
              ...trip,
            });
            await emitEvent(sessionId, 'node/status', {
              runId,
              nodeId: node.id,
              status: 'paused',
              pauseReason: 'budget_exceeded',
              trip,
            });
            return 'budget_exceeded';
          }
          const activeBudgetReservationId = budgetAdmission.reservationId;
          const settledReassignUnits = isFailoverNextCall ? 1 : 0;
          isFailoverNextCall = false;

          if (pendingFailoverCommit) {
            const pf = pendingFailoverCommit;
            pendingFailoverCommit = null;
            activeAttemptId = pf.nextAttemptId;
            try {
              await writeQueue.enqueue(() => {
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
                  activeAttemptId,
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
                  nowIso(),
                );
                db.prepare(
                  `update nodes
                   set resolved_driver = ?, resolved_model = ?, resolved_effort = ?,
                       fallback_state_json = ?, updated_at = ?
                   where id = ?`,
                ).run(
                  activeDriver,
                  activeModel,
                  activeEffort,
                  JSON.stringify({ history: failoverHistory, evaluations: pf.evaluations }),
                  nowIso(),
                  node.id,
                );
              });
            } catch (persistErr) {
              releaseRunBudgetReservation(db, activeBudgetReservationId);
              throw persistErr;
            }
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

          let activeResIdForCall: string | null = activeBudgetReservationId;
          let fallbackReservationId: string | null = null;
          let budgetTrippedOnResumeFallback = false;
          try {
            result = await activeAdapter.runAgent({
              ...runInput,
              onBeforeFallbackInvocation: async (firstAttempt) => {
                if (activeResIdForCall) {
                  const ft = firstAttempt?.tokenUsage;
                  const hasFirstUsage =
                    ft != null &&
                    typeof ft.inputTokens === 'number' &&
                    Number.isInteger(ft.inputTokens) &&
                    typeof ft.outputTokens === 'number' &&
                    Number.isInteger(ft.outputTokens);
                  settleRunBudgetEvent(db, {
                    runId,
                    idempotencyKey: `${invocationBudgetKey}:resume_miss`,
                    source: settledReassignUnits > 0 ? 'failover' : 'local_invocation',
                    reservationId: activeResIdForCall,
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
                    nowIso: nowIso(),
                  });
                  activeResIdForCall = null;
                }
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
              },
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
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

          const durationMs = result.durationMs ?? Date.now() - startMs;
          const finishedAt = nowIso();
          const u = result.tokenUsage;
          const invInput = u?.inputTokens ?? null;
          const invCached = u?.cachedInputTokens ?? null;
          const invCacheWrite = u?.cacheWriteTokens ?? null;
          const invOutput = u?.outputTokens ?? null;

          const settledBudget = budgetTrippedOnResumeFallback
            ? { recorded: false, tripped: true, trip: null, usage: readRunBudgetUsage(db, runId) }
            : settleRunBudgetEvent(db, {
                runId,
                idempotencyKey: invocationBudgetKey,
                source: settledReassignUnits > 0 ? 'failover' : 'local_invocation',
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
              db.prepare(
                `update nodes set status = 'paused', pause_reason = 'budget_exceeded', duration_ms = ?, updated_at = ? where id = ?`,
              ).run(durationMs, finishedAt, node.id);
              db.prepare(
                `update role_runs set status = 'paused', interrupted_at = ? where id = ?`,
              ).run(finishedAt, roleRunId);
              db.prepare(
                `update execution_attempts set status = 'paused', duration_ms = ?, completed_at = ? where id = ?`,
              ).run(durationMs, finishedAt, activeAttemptId);
            });
            return 'budget_exceeded';
          }
          if (signal.aborted || result.cancelled) {
            const isPause =
              signal.reason === JOB_ABORT_REASON_PAUSE ||
              activeRuns.get(runId)?.reason === 'pause';
            await writeQueue.enqueue(() => {
              db.prepare(
                `update nodes set status = ?, duration_ms = ?, updated_at = ? where id = ?`,
              ).run(isPause ? 'paused' : 'interrupted', durationMs, finishedAt, node.id);
              db.prepare(
                `update role_runs set status = ?, interrupted_at = ? where id = ?`,
              ).run(isPause ? 'paused' : 'interrupted', finishedAt, roleRunId);
              db.prepare(
                `update execution_attempts
                 set status = ?, duration_ms = ?, completed_at = ?
                 where id = ?`,
              ).run(isPause ? 'paused' : 'cancelled', durationMs, finishedAt, activeAttemptId);
              db.prepare(
                `update workflow_instances
                 set status = ?, pause_reason = ?, paused_at = ?, updated_at = ?
                 where id = ? and coalesce(pause_reason, '') != 'budget_exceeded'`,
              ).run(
                isPause ? 'paused' : 'cancelled',
                isPause ? 'user_pause' : null,
                isPause ? finishedAt : null,
                finishedAt,
                runId,
              );
            });
            await recordAudit(
              runId,
              isPause ? 'workbench.node.paused' : 'workbench.node.cancelled',
              { nodeId: node.id, attemptId: activeAttemptId, durationMs },
            );
            await emitEvent(sessionId, 'node/status', {
              runId,
              nodeId: node.id,
              status: isPause ? 'paused' : 'interrupted',
            });
            return isPause ? 'paused' : 'cancelled';
          }

          if (result.exitCode === 0 && !result.timedOut) {
            break;
          }

          // M1a D3: Availability Failover Engine
          const diagMsg = result.diagnostic?.message ?? '';
          const stderrPath = result.outputFiles?.[1];
          let stderrTail = '';
          if (stderrPath && existsSync(stderrPath)) {
            try {
              stderrTail = readFileSync(stderrPath, 'utf8').slice(-16_384);
            } catch {
              stderrTail = '';
            }
          }
          const availCode = classifyAvailabilityDiagnostic({
            protocolError: diagMsg,
            stderrTail,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            cancelled: result.cancelled,
          });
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
              await safeResetDirtyBeforeReplay(activeAttemptId);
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
                  db.prepare(
                    `update nodes set status = 'paused', pause_reason = 'budget_exceeded', duration_ms = ?, updated_at = ? where id = ?`,
                  ).run(Date.now() - startMs, abortedAt, node.id);
                  db.prepare(
                    `update role_runs set status = 'paused', interrupted_at = ? where id = ?`,
                  ).run(abortedAt, roleRunId);
                  db.prepare(
                    `update execution_attempts set status = 'paused', duration_ms = ?, completed_at = ? where id = ?`,
                  ).run(Date.now() - startMs, abortedAt, activeAttemptId);
                });
                return 'budget_exceeded';
              }
              const isPause =
                signal.reason === JOB_ABORT_REASON_PAUSE ||
                activeRuns.get(runId)?.reason === 'pause';
              await writeQueue.enqueue(() => {
                db.prepare(
                  `update nodes set status = ?, duration_ms = ?, updated_at = ? where id = ?`,
                ).run(isPause ? 'paused' : 'interrupted', Date.now() - startMs, abortedAt, node.id);
                db.prepare(
                  `update role_runs set status = ?, interrupted_at = ? where id = ?`,
                ).run(isPause ? 'paused' : 'interrupted', abortedAt, roleRunId);
                db.prepare(
                  `update execution_attempts set status = ?, duration_ms = ?, completed_at = ? where id = ?`,
                ).run(isPause ? 'paused' : 'cancelled', Date.now() - startMs, abortedAt, activeAttemptId);
                db.prepare(
                  `update workflow_instances set status = ?, pause_reason = ?, paused_at = ?, updated_at = ?
                   where id = ? and coalesce(pause_reason, '') != 'budget_exceeded'`,
                ).run(
                  isPause ? 'paused' : 'cancelled',
                  isPause ? 'user_pause' : null,
                  isPause ? abortedAt : null,
                  abortedAt,
                  runId,
                );
              });
              return isPause ? 'paused' : 'cancelled';
            }
            continue;
          }

          if (
            action !== 'none' &&
            configuredFallbacks.length > 0 &&
            fallbackPolicy === 'ask'
          ) {
            // MF-14: Explicit pause with fallback_choice when policy === 'ask'
            const pausedAt = nowIso();
            await writeQueue.enqueue(() => {
              db.prepare(
                `update nodes set status = 'paused', fallback_state_json = ?, updated_at = ? where id = ?`,
              ).run(
                JSON.stringify({ history: [...failoverHistory, { event: 'awaiting_human_choice', reason: availCode }] }),
                pausedAt,
                node.id,
              );
              db.prepare(
                `update workflow_instances
                 set status = 'paused', pause_reason = 'fallback_choice',
                     decision_version = decision_version + 1, current_node_id = ?,
                     paused_at = ?, updated_at = ?
                 where id = ? and status not in ('cancelled', 'passed', 'failed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
              ).run(node.id, pausedAt, pausedAt, runId);
            });
            await recordAudit(runId, 'workbench.failover.awaiting_choice', {
              nodeId: node.id,
              attemptId: activeAttemptId,
              reason: availCode,
            });
            return 'paused';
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
                await safeResetDirtyBeforeReplay(activeAttemptId);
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
                `update nodes set fallback_state_json = ?, updated_at = ? where id = ?`,
              ).run(
                JSON.stringify({ history: failoverHistory, evaluations }),
                nowIso(),
                node.id,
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
          await failNode(errMsg, durationMs);
          return 'failed';
        }

        if (realLease) {
          try {
            const declaredScope: string[] = (() => {
              const rowWs = db
                .prepare('select write_scope_json from nodes where id = ?')
                .get(node.id) as { write_scope_json: string | null } | undefined;
              try {
                const parsed = JSON.parse(rowWs?.write_scope_json ?? '[]');
                return Array.isArray(parsed)
                  ? parsed.filter((x): x is string => typeof x === 'string')
                  : [];
              } catch {
                return [];
              }
            })();

            const committed = await worktreeManager.commitLeaseChanges(
              realLease.id,
              { message: `tekon(${runId}): ${node.name ?? node.id}` },
            );
            const currentHead = await worktreeManager.getLeaseHead(realLease.id);
            if (committed || (realLease.baseHead && currentHead !== realLease.baseHead)) {
              if (declaredScope.length > 0 && realLease.baseHead) {
                // MF-16: Use NUL-delimited -z output so spaces/special filenames & renames parse reliably!
                const rawZ = execFileSync(
                  'git',
                  ['diff', '--name-status', '-M', '-z', `${realLease.baseHead}..${currentHead}`],
                  { cwd: repoPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
                );
                const tokensZ = rawZ.split('\0');
                const touchedPaths: string[] = [];
                for (let ti = 0; ti < tokensZ.length; ) {
                  const st = tokensZ[ti++];
                  if (!st) break;
                  if (st.startsWith('R') || st.startsWith('C')) {
                    const oldP = tokensZ[ti++];
                    const newP = tokensZ[ti++];
                    if (oldP) touchedPaths.push(oldP);
                    if (newP) touchedPaths.push(newP);
                  } else {
                    const fp = tokensZ[ti++];
                    if (fp) touchedPaths.push(fp);
                  }
                }
                const scopeCheck = checkWriteScopeCompliance(touchedPaths, declaredScope);
                if (!scopeCheck.ok) {
                  await failNode(
                    `WRITE_SCOPE_VIOLATION: 节点越界修改了写域外文件：${scopeCheck.violations.join(', ')}`,
                    Date.now() - startMs,
                  );
                  return 'failed';
                }
              }

              // MF-15: Only immediately promote to deliveryRef when this lease was based on the
              // current deliveryRef HEAD (never fail CAS for a multi-layer DAG branch descendant
              // like A -> C -> Merge whose upstream A is still pending fan-in merge!).
              let shouldPromoteNow = !isParallelWave;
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
                  if (realLease.baseHead !== deliveryHead) {
                    shouldPromoteNow = false;
                  }
                } catch {
                  shouldPromoteNow = false;
                }
              }
              if (shouldPromoteNow) {
                await worktreeManager.promoteLeaseToRunBranch({
                  leaseId: realLease.id,
                });
                effectiveSourceCommit = currentHead;
              }
              await writeQueue.enqueue(() => {
                db.prepare(
                  `update nodes set branch_name = ?, commit_sha = ?, remote_base_sha = null, updated_at = ? where id = ?`,
                ).run(realLease!.branchName, currentHead, nowIso(), node.id);
                if (shouldPromoteNow) {
                  db.prepare(
                    `update workflow_instances set source_commit = ?, updated_at = ? where id = ?`,
                  ).run(currentHead, nowIso(), runId);
                }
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
        if (realLease && nodeCompletedNormally) {
          await worktreeManager.releaseLease(realLease.id).catch(() => {});
          if (!isParallelWave) {
            await worktreeManager.cleanupRun(runId, repoPath).catch(() => {});
          }
        }
      }

      const durationMs = result.durationMs ?? Date.now() - startMs;
      const finishedAt = nowIso();

      // Node succeeded! Persist handoff brief (with explicit truncation marker, T14),
      // private trace archive, role session, normalized token usage, and attempt completion.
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

      if (!frozenRole.isolated && node.context_mode !== 'isolated') {
        const prevSession = contextManager.getRoleSession(runId, node.role);
        const matchKey = computeSessionMatchKey({
          driver: activeDriver,
          model: activeModel,
          effort: activeEffort,
          systemPromptHash: hashSystemPrompt(frozenRole.systemPrompt),
          workspaceMode: node.workspace,
        });
        // T8: Do not double-count cached prefix across turns — window occupancy equals latest turn's total input + output!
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

      // Update node title/docKey metadata if artifacts were created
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

      await writeQueue.enqueue(() => {
        // MF-18: Keep confirmAfter nodes in 'paused' with explicit pause_reason='confirm_checkpoint'
        // until human explicitly approves (never mark 'passed' before approval, never confuse with awaiting_external!)
        const nextNodeStatus = node.confirm_after ? 'paused' : 'passed';
        const nextNodePauseReason = node.confirm_after ? 'confirm_checkpoint' : null;
        db.prepare(
          `update nodes
           set status = ?,
               pause_reason = ?,
               duration_ms = ?,
               token_input = ?,
               token_cached = ?,
               token_cache_write = ?,
               token_output = ?,
               cache_reuse_percent = ?,
               cost_usd = ?,
               updated_at = ?
           where id = ?`,
        ).run(
          nextNodeStatus,
          nextNodePauseReason,
          durationMs,
          inputTokens,
          cachedTokens,
          cacheWriteTokens,
          outputTokens,
          cacheReusePercent,
          costUsd,
          finishedAt,
          node.id,
        );
        db.prepare(
          `update role_runs set status = 'passed', completed_at = ? where id = ?`,
        ).run(finishedAt, roleRunId);
        db.prepare(
          `update execution_attempts
           set status = 'passed',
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
           where id = ?`,
        ).run(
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
          // MF-18: Inside a parallel wave, keep node paused for individual confirmation
          // so sibling confirmAfter checkpoints never overwrite each other!
          await writeQueue.enqueue(() => {
            db.prepare(
              `update nodes set status = 'paused', updated_at = ? where id = ?`,
            ).run(finishedAt, node.id);
          });
          await recordAudit(runId, 'workbench.checkpoint.waiting', {
            nodeId: node.id,
            attemptId: activeAttemptId,
          });
          return 'confirm_checkpoint';
        }
        let pausedConfirm = false;
        await writeQueue.enqueue(() => {
          const upd = db
            .prepare(
              `update workflow_instances
               set status = 'paused',
                   pause_reason = 'confirm_checkpoint',
                   decision_version = decision_version + 1,
                   current_node_id = ?,
                   paused_at = ?,
                   updated_at = ?
               where id = ? and status = 'running' and coalesce(pause_reason, '') != 'budget_exceeded'`,
            )
            .run(node.id, finishedAt, finishedAt, runId);
          pausedConfirm = upd.changes === 1;
        });
        if (!pausedConfirm) return 'budget_exceeded';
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
    }
  }

  async function runDynamicPlanning(
    runId: string,
    prompt: string,
    extraInstruction: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const sessionId = getSessionIdForRun(runId);
    const prefs = contextManager.getPreferences();
    const orchRoleId = prefs.defaultOrchestrator || 'orchestrator';
    const resolved = await resolveRoleExecutionSpec(orchRoleId, {
      requireLocal: true,
    });
    const nowIso = () => new Date().toISOString();

    if (!resolved.ok) {
      const bp: DynamicBlueprint = {
        nodes: [],
        error: resolved.blocker.message,
      };
      let updated = false;
      await writeQueue.enqueue(() => {
        const info = db
          .prepare(
            `update workflow_instances
             set status = 'failed', blueprint_status = 'failed', blueprint_json = ?, updated_at = ?
             where id = ? and status not in ('cancelled', 'passed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
          )
          .run(JSON.stringify(bp), nowIso(), runId);
        updated = info.changes === 1;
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
      const isPause =
        signal.reason === JOB_ABORT_REASON_PAUSE ||
        activeRuns.get(runId)?.reason === 'pause';
      const now = nowIso();
      let updatedAbort = false;
      await writeQueue.enqueue(() => {
        const upd = db
          .prepare(
            `update workflow_instances
             set status = ?, pause_reason = ?, paused_at = ?, updated_at = ?
             where id = ? and (? = 'cancelled' or coalesce(pause_reason, '') != 'budget_exceeded')`,
          )
          .run(
            isPause ? 'paused' : 'cancelled',
            isPause ? 'user_pause' : null,
            isPause ? now : null,
            now,
            runId,
            isPause ? 'paused' : 'cancelled',
          );
        updatedAbort = upd.changes === 1;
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
      // Enforce Run-level budget admission before dynamic planning invocation
      const planAttemptId = `att_${randomUUID()}`;
      const planInvocationId = `plan:${planAttemptId}`;
      const planBudgetRes = reserveRunBudgetSlot(db, {
        runId,
        kind: 'planning',
        invocationId: planInvocationId,
        attemptUnits: 1,
        fanoutSlots: 1,
        maxCallTokens: resolved.snapshot.driver === 'mock' ? 100 : null,
        maxCallCostUsd: resolved.snapshot.driver === 'mock' ? 0.0001 : null,
        driver: resolved.snapshot.driver,
        model: resolved.snapshot.model,
      });
      if (!planBudgetRes.allowed) {
        await recordAudit(runId, 'workbench.budget.tripped', { ...planBudgetRes.trip });
        await emitWorkbenchBudgetTripStatus(sessionId, runId);
        return;
      }
      const planReservationId = planBudgetRes.reservationId;
      const attemptPrompt =
        attempt === 1
          ? basePrompt
          : `${basePrompt}\n\n# 上次输出校验失败（请修正并仅输出合法 JSON）\n${lastError}`;

      const planNodeId = `plan-attempt-${attempt}`;
      let outputDir: string;
      const planStartedAt = nowIso();
      const planStartMs = Date.now();
      let planArtifacts: ReturnType<typeof persistAttemptArtifacts>;
      try {
        outputDir = resolveSafeTekonPath(
          repoPath,
          `.tekon/runs/${runId}/${planNodeId}`,
        );
        mkdirSync(outputDir, { recursive: true });
        planArtifacts = persistAttemptArtifacts({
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
      } catch (prepErr) {
        releaseRunBudgetReservation(db, planReservationId);
        throw prepErr;
      }

      const planOverrides = normalizeProviderOverrides(
        resolved.snapshot.model,
        resolved.snapshot.effort,
      );

      let res;
      try {
        res = await adapter.runAgent({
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
        });
      } catch (err) {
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
        if (signal.aborted) {
          await handlePlanningAbort();
          return;
        }
        lastError = msg;
        continue;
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
        const bpVersion = await recordBlueprintVersion({
          runId,
          source: extraInstruction ? 'replan' : 'planner',
          blueprint: bp,
          note: extraInstruction,
          attemptId: planAttemptId,
          probeCatalogSha256,
          probeCatalogJson,
        });
        let reviewUpdated = false;
        await writeQueue.enqueue(() => {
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
          const info = db
            .prepare(
              `update workflow_instances
               set status = 'paused',
                   pause_reason = 'blueprint_review',
                   decision_version = decision_version + 1,
                   blueprint_status = 'review',
                   blueprint_json = ?,
                   paused_at = ?,
                   updated_at = ?
               where id = ? and status not in ('cancelled', 'passed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
            )
            .run(JSON.stringify(bp), nowIso(), nowIso(), runId);
          reviewUpdated = info.changes === 1;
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
      const info = db
        .prepare(
          `update workflow_instances
           set status = 'failed', blueprint_status = 'failed', blueprint_json = ?, updated_at = ?
           where id = ? and status not in ('cancelled', 'passed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
        )
        .run(JSON.stringify(failedBp), nowIso(), runId);
      failedUpdated = info.changes === 1;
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
         created_at, updated_at
       ) values (
         ?, ?, ?, ?, 'pending', ?, ?, '[]', '[]',
         '[]', ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?,
         ?, 1, 0,
         ?, ?,
         ?, ?, ?, ?,
         ?, ?
       )`,
    );
    for (let i = 0; i < prepared.length; i += 1) {
      const { node, frozen } = prepared[i]!;
      const deps =
        node.dependsOn !== undefined
          ? node.dependsOn
          : i > 0
            ? [prepared[i - 1]!.node.id]
            : [];
      const ws: NodeWorkspace =
        node.workspace ?? (node.roleId === 'coder' ? 'worktree' : 'none');
      const execTarget: NodeExecutionTarget =
        node.executionTarget ?? frozen.executionTarget ?? 'local';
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
        JSON.stringify(node.writeScope ?? []),
        node.merge ? 1 : 0,
        node.overrideDriver ?? null,
        node.fallbackPolicy ?? frozen.fallbackPolicy ?? null,
        now,
        now,
      );
    }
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
      const downstreamIds = new Set<string>([targetNodeId]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const n of task.nodes) {
          if (downstreamIds.has(n.id)) continue;
          const deps = n.dependencies ?? [];
          if (deps.some((d) => downstreamIds.has(d))) {
            downstreamIds.add(n.id);
            grew = true;
          }
        }
      }
      const nodesToRework =
        task.nodes.some((n) => (n.dependencies?.length ?? 0) > 0)
          ? task.nodes.filter((n) => downstreamIds.has(n.id))
          : task.nodes.slice(targetIdx);

      let applied = true;
      let supersededCount = 0;
      const resetRoles = [...new Set(nodesToRework.map((n) => n.role))];
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          // Atomically verify writeback lock & budget_exceeded BEFORE mutating offers, nodes, context, sessions, or workflow!
          const curWf = db
            .prepare('select status, pause_reason from workflow_instances where id = ?')
            .get(runId) as { status: string; pause_reason: string | null } | undefined;
          if (!curWf || curWf.status === 'cancelled' || curWf.status === 'passed') {
            throw new Error(
              `TASK_TERMINAL: 任务处于终态 '${curWf?.status ?? 'missing'}'，不可发起返工。`,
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
          db.prepare(
            `update external_tasks
             set status = 'cancelled', updated_at = ?
             where run_id = ? and status = 'offered' and pending_writeback_job_id is null`,
          ).run(now, runId);
          const supStmt = db.prepare(
            `update task_context_entries
             set status = 'superseded'
             where run_id = ? and node_id = ? and kind = 'handoff' and status = 'active'`,
          );
          for (const n of nodesToRework) {
            const nextStatus: NodeStatus =
              n.status === 'pending' ? 'pending' : 'needs-revision';
            db.prepare(
              `update nodes
               set status = ?,
                   pause_reason = null,
                   attempt_generation = attempt_generation + 1,
                   rework_count = rework_count + ?,
                   updated_at = ?
               where id = ?`,
            ).run(nextStatus, n.id === targetNodeId ? 1 : 0, now, n.id);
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
          const wfUpd = db
            .prepare(
              `update workflow_instances
               set status = 'running',
                   pause_reason = null,
                   paused_at = null,
                   decision_version = decision_version + 1,
                   updated_at = ?
               where id = ? and status not in ('cancelled', 'passed') and coalesce(pause_reason, '') != 'budget_exceeded'`,
            )
            .run(now, runId);
          if (wfUpd.changes !== 1) {
            throw new Error('TASK_TERMINAL: 任务状态已变更为终态或预算熔断，返工被安全中止。');
          }
          // Persist rework feedback inside the exact same atomic IMMEDIATE tx (R4-05)!
          db.prepare(
            `insert into task_context_entries (id, run_id, node_id, kind, content, status, attempt_generation, created_at)
             values (?, ?, ?, 'rework_feedback', ?, 'active', 1, ?)`,
          ).run(`ctx_${randomUUID()}`, runId, targetNodeId, reworkFeedbackContent, now);
        });
        tx.immediate();
      });

      if (!applied) {
        return getTaskDetail(runId);
      }

      await recordAudit(runId, 'workbench.rework.triggered', {
        targetNodeId,
        note: feedback,
        supersededCount,
        resetRoles,
        ...(reviewBatchId ? { reviewBatchId } : {}),
      });

      launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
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

      // MF-18: On idempotent replay, ONLY recover a crashed transition if ALL bindings match:
      // 1) workflow is still paused on `awaiting_external`
      // 2) workflow `current_node_id` matches THIS handoff's exact `nodeId`
      // 3) the handoff's `attemptId` is the latest attempt for this node (matches current `attempt_generation`)
      // This prevents a historical Node A replay from ever overwriting Node B or a newer reworked attempt!
      if (submitted.idempotentReplay) {
        const wfNow = db
          .prepare('select pause_reason, current_node_id from workflow_instances where id = ?')
          .get(runId) as { pause_reason: string | null; current_node_id: string | null } | undefined;
        const attRow = db
          .prepare(
            'select attempt_generation from execution_attempts where id = ? and run_id = ? and node_id = ?',
          )
          .get(extTask.attemptId, runId, extTask.nodeId) as
          | { attempt_generation: number | null }
          | undefined;
        const isCurrentWaitingHandoff =
          wfNow?.pause_reason === 'awaiting_external' &&
          wfNow.current_node_id === extTask.nodeId &&
          attRow !== undefined &&
          (attRow.attempt_generation ?? 1) === (nodeRow.attempt_generation ?? 1);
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
      const verifiedDocBody = submitted.idempotentReplay
        ? hadExplicitDoc
          ? persistedDoc
          : verifiedSummary
        : input.documentContent?.trim() || verifiedSummary;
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
            summary: verifiedSummary.slice(0, 200),
            content: verifiedDocBody,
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
        });
      }

      const finishedAt = new Date().toISOString();
      // MF-18: Write node status, pause_reason, attempt/role_run completion AND checkpoint/resume
      // atomically in ONE transaction, re-verifying pause_reason, current_node_id AND attempt_generation!
      let transitioned = false;
      await writeQueue.enqueue(() => {
        db.transaction(() => {
          const wfGuard = db
            .prepare(
              `select pause_reason, current_node_id from workflow_instances where id = ?`,
            )
            .get(runId) as { pause_reason: string | null; current_node_id: string | null } | undefined;
          const nodeGuard = db
            .prepare(`select attempt_generation from nodes where id = ? and run_id = ?`)
            .get(nodeRow.id, runId) as { attempt_generation: number | null } | undefined;
          const attGuard = db
            .prepare(
              `select attempt_generation from execution_attempts where id = ? and run_id = ? and node_id = ?`,
            )
            .get(extTask.attemptId, runId, nodeRow.id) as { attempt_generation: number | null } | undefined;
          if (
            wfGuard?.pause_reason !== 'awaiting_external' ||
            wfGuard.current_node_id !== nodeRow.id ||
            !nodeGuard ||
            !attGuard ||
            (attGuard.attempt_generation ?? 1) !== (nodeGuard.attempt_generation ?? 1)
          ) {
            return;
          }
          db.prepare(
            `update nodes set status = ?, pause_reason = ?, updated_at = ? where id = ?`,
          ).run(
            nodeRow.confirm_after ? 'paused' : 'passed',
            nodeRow.confirm_after ? 'confirm_checkpoint' : null,
            finishedAt,
            nodeRow.id,
          );
          db.prepare(
            `update execution_attempts set status = 'passed', completed_at = ? where id = ?`,
          ).run(finishedAt, extTask.attemptId);
          db.prepare(
            `update role_runs set status = 'passed', completed_at = ? where run_id = ? and node_id = ? and status = 'paused'`,
          ).run(finishedAt, runId, nodeRow.id);
          if (nodeRow.confirm_after) {
            db.prepare(
              `update workflow_instances
               set status = 'paused',
                   pause_reason = 'confirm_checkpoint',
                   decision_version = decision_version + 1,
                   current_node_id = ?,
                   paused_at = ?,
                   updated_at = ?
               where id = ? and pause_reason = 'awaiting_external' and current_node_id = ?`,
            ).run(nodeRow.id, finishedAt, finishedAt, runId, nodeRow.id);
          } else {
            db.prepare(
              `update workflow_instances
               set status = 'running',
                   pause_reason = null,
                   paused_at = null,
                   decision_version = decision_version + 1,
                   updated_at = ?
               where id = ? and pause_reason = 'awaiting_external' and current_node_id = ?`,
            ).run(finishedAt, runId, nodeRow.id);
          }
          transitioned = true;
        })();
      });
      if (!transitioned) {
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
          db.prepare(
            `update nodes set status = 'failed', updated_at = ? where id = ? and run_id = ?`,
          ).run(now, target.node_id, runId);
          db.prepare(
            `update execution_attempts
             set status = 'failed', error_message = ?, completed_at = ?
             where id = ?`,
          ).run(reason, now, target.attempt_id);
          const wfUpd = db
            .prepare(
              `update workflow_instances
               set status = 'failed',
                   pause_reason = null,
                   decision_version = decision_version + 1,
                   updated_at = ?
               where id = ?
                 and status not in ('cancelled', 'passed')
                 and coalesce(pause_reason, '') != 'budget_exceeded'`,
            )
            .run(now, runId);
          if (wfUpd.changes !== 1) {
            throw new Error('RUN_BUDGET_PAUSED: 任务状态已变化或处于预算熔断暂停，拒绝覆盖。');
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

      launchBackground(runId, (sig) =>
        runDynamicPlanning(runId, prompt, undefined, sig),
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
      const active = activeRuns.get(runId);
      if (active) {
        active.reason = 'pause';
        active.controller.abort(JOB_ABORT_REASON_PAUSE);
        subprocessRegistry.killAll(runId, 'SIGTERM');
        await active.promise;
      } else {
        const now = new Date().toISOString();
        await writeQueue.enqueue(() => {
          // Only pause running/pending runs; never clobber confirm_checkpoint or blueprint_review
          db.prepare(
            `update workflow_instances
             set status = 'paused', pause_reason = 'user_pause', paused_at = ?, updated_at = ?
             where id = ? and status in ('running', 'pending')`,
          ).run(now, now, runId);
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
            bumpDecisionVersion: true,
            auditEventType: 'workbench.budget.updated',
          });
          const afterRow = db
            .prepare('select pause_reason from workflow_instances where id = ?')
            .get(runId) as { pause_reason: string | null } | undefined;
          return {
            snap,
            trippedNow: !wasBudgetPaused && afterRow?.pause_reason === 'budget_exceeded',
          };
        });
        return tx.immediate();
      });
      if (trippedNow) {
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
      const isDynamicUnplanned = task.mode === 'dynamic' && task.blueprintStatus !== 'locked';
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const cur = db
            .prepare('select status, pause_reason, decision_version from workflow_instances where id = ?')
            .get(runId) as
            | { status: string; pause_reason: string | null; decision_version: number }
            | undefined;
          if (
            !cur ||
            cur.status !== 'paused' ||
            (cur.pause_reason !== 'user_pause' && cur.pause_reason !== 'budget_exceeded')
          ) {
            throw new Error(
              `TASK_NOT_RESUMABLE: 仅人工暂停或预算调整后的任务可通过继续恢复（当前状态：${cur?.status ?? 'missing'}/${cur?.pause_reason ?? 'none'}）。`,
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
          if (cur.pause_reason === 'budget_exceeded') {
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
          const upd = isDynamicUnplanned
            ? db
                .prepare(
                  `update workflow_instances
                   set status = 'running', pause_reason = null, budget_trip_json = null,
                       blueprint_status = 'planning', decision_version = decision_version + 1, updated_at = ?
                   where id = ? and status = 'paused' and decision_version = ?`,
                )
                .run(nowTs, runId, cur.decision_version)
            : db
                .prepare(
                  `update workflow_instances
                   set status = 'running', pause_reason = null, budget_trip_json = null,
                       decision_version = decision_version + 1, updated_at = ?
                   where id = ? and status = 'paused' and decision_version = ?`,
                )
                .run(nowTs, runId, cur.decision_version);
          if (upd.changes !== 1) {
            throw new Error('CHECKPOINT_STALE: 任务状态已并发变更，无法恢复执行。');
          }
        });
        tx.immediate();
      });
      if (isDynamicUnplanned) {
        launchBackground(runId, (sig) =>
          runDynamicPlanning(runId, task.prompt, undefined, sig),
        );
      } else {
        launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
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
      // Commit `cancelled` + cancel offers atomically inside ONE IMMEDIATE tx BEFORE aborting/killing
      // any running executor so a concurrent writeback lock rejection NEVER leaves an aborted run!
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const curWf = db
            .prepare('select status from workflow_instances where id = ?')
            .get(runId) as { status: string } | undefined;
          if (curWf?.status === 'passed') {
            throw new Error('TASK_TERMINAL: 已完成的任务不可终止。');
          }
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
          db.prepare(
            `update external_tasks
             set status = 'cancelled', updated_at = ?
             where run_id = ? and status = 'offered' and pending_writeback_job_id is null`,
          ).run(now, runId);
          db.prepare(
            `update workflow_instances
             set status = 'cancelled', pause_reason = null, updated_at = ?
             where id = ? and status != 'passed'`,
          ).run(now, runId);
        });
        tx.immediate();
      });
      const active = activeRuns.get(runId);
      if (active) {
        active.reason = 'cancel';
        active.controller.abort('cancel');
        subprocessRegistry.killAll(runId, 'SIGTERM');
        await active.promise;
      }
      return getTaskDetail(runId);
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
      let nextPendingConfirmNodeId: string | null = null;
      await writeQueue.enqueue(() => {
        // MF-18: Execute workflow CAS + node status promotion inside a SINGLE atomic transaction!
        // Match other pending confirm nodes strictly via `pause_reason = 'confirm_checkpoint'`
        // so nodes waiting on external handoff are NEVER confused with pending checkpoints.
        db.transaction(() => {
          const nowTs = new Date().toISOString();
          const otherConfirm = db
            .prepare(
              `select id from nodes
               where run_id = ? and status = 'paused' and pause_reason = 'confirm_checkpoint' and id != ?
               order by node_order asc limit 1`,
            )
            .get(runId, task.currentNodeId ?? '') as { id: string } | undefined;
          if (otherConfirm) {
            const info = db
              .prepare(
                `update workflow_instances
                 set current_node_id = ?,
                     decision_version = decision_version + 1,
                     updated_at = ?
                 where id = ?
                   and status = 'paused'
                   and pause_reason = 'confirm_checkpoint'
                   and decision_version = ?`,
              )
              .run(otherConfirm.id, nowTs, runId, task.decisionVersion);
            updatedRows = info.changes;
            if (updatedRows === 1) {
              nextPendingConfirmNodeId = otherConfirm.id;
              if (task.currentNodeId) {
                db.prepare(
                  `update nodes set status = 'passed', pause_reason = null, updated_at = ? where id = ? and status = 'paused'`,
                ).run(nowTs, task.currentNodeId);
              }
            }
          } else {
            const info = db
              .prepare(
                `update workflow_instances
                 set status = 'running',
                     pause_reason = null,
                     decision_version = decision_version + 1,
                     updated_at = ?
                 where id = ?
                   and status = 'paused'
                   and pause_reason = 'confirm_checkpoint'
                   and decision_version = ?`,
              )
              .run(nowTs, runId, task.decisionVersion);
            updatedRows = info.changes;
            if (updatedRows === 1 && task.currentNodeId) {
              db.prepare(
                `update nodes set status = 'passed', pause_reason = null, updated_at = ? where id = ? and status = 'paused'`,
              ).run(nowTs, task.currentNodeId);
            }
          }
        })();
      });
      if (updatedRows !== 1) {
        throw new Error('CHECKPOINT_STALE: 任务状态已并发变更，无法确认并继续执行。');
      }
      await recordAudit(runId, 'workbench.checkpoint.approved', {
        nodeId: task.currentNodeId,
        decisionVersion: task.decisionVersion + 1,
      });
      if (!nextPendingConfirmNodeId) {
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
        .prepare('select pending_writeback_job_id from nodes where id = ? and run_id = ?')
        .get(nodeId, runId) as { pending_writeback_job_id: string | null } | undefined;
      if (lockedNode?.pending_writeback_job_id) {
        throw new Error(
          `WRITEBACK_COMMIT_PENDING: 节点 '${nodeId}' 正在执行远端代码回写提交，暂不可重试。`,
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
      const isExternalTarget =
        (target.executionTarget === 'external' || target.executionTarget === 'human') &&
        !override?.driver;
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

      const now = new Date().toISOString();
      let retryUpdated = false;
      await writeQueue.enqueue(() => {
        const tx = db.transaction(() => {
          const curWf = db
            .prepare('select status, pause_reason from workflow_instances where id = ?')
            .get(runId) as { status: string; pause_reason: string | null } | undefined;
          if (curWf?.pause_reason === 'budget_exceeded') {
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
          db.prepare(
            `update external_tasks
             set status = 'cancelled', updated_at = ?
             where run_id = ? and status = 'offered' and pending_writeback_job_id is null`,
          ).run(now, runId);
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
             set status = 'running',
                 resolved_driver = ?,
                 resolved_model = ?,
                 resolved_effort = ?,
                 frozen_role_json = ?,
                 attempt_generation = attempt_generation + 1,
                 updated_at = ?
             where id = ? and pending_writeback_job_id is null`,
          ).run(nextDriver, nextModel, nextEffort, frozenJson, now, nodeId);
          retryUpdated = true;
        });
        tx.immediate();
      });
      if (!retryUpdated) {
        throw new Error('TASK_TERMINAL: 任务已进入终态，无法重试节点。');
      }

      liveNodeErrors.delete(`${runId}:${nodeId}`);
      await recordAudit(runId, 'workbench.retry.triggered', {
        nodeId,
        driver: override?.driver ?? target.driver,
        model: override?.model ?? target.model,
        effort: override?.effort ?? target.effort,
      });
      launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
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
      let replanUpdated = 0;
      await writeQueue.enqueue(() => {
        // MF-B12/B14 (#8): Increment decision_version atomically on blueprint replan while preserving budget_exceeded!
        const info = db
          .prepare(
            `update workflow_instances
             set status = 'running', pause_reason = null, blueprint_status = 'planning',
                 decision_version = decision_version + 1, updated_at = ?
             where id = ?
               and status not in ('cancelled', 'passed')
               and coalesce(pause_reason, '') != 'budget_exceeded'
               and coalesce(blueprint_status, '') != 'locked'`,
          )
          .run(new Date().toISOString(), runId);
        replanUpdated = info.changes;
      });
      if (replanUpdated !== 1) {
        throw new Error('BLUEPRINT_NOT_EDITABLE: 任务状态已变化，无法重新规划。');
      }
      launchBackground(runId, (sig) =>
        runDynamicPlanning(runId, task.prompt, instruction, sig),
      );
      return getTaskDetail(runId);
    },

    async confirmBlueprint(runId, options) {
      assertNotActivelyRunning(runId);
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
            db.prepare('delete from nodes where run_id = ?').run(runId);
            insertPreparedNodesSync(runId, phaseId, prepared, now);
            confirmVer = recordBlueprintVersionSync({
              runId,
              source: 'confirmed',
              blueprint: task.blueprint!,
            });
          }
        });
        tx.immediate();
      });
      if (updatedRows !== 1) {
        throw new Error('CHECKPOINT_STALE: 蓝图内容或任务状态已被并发修改，请刷新后重新确认。');
      }
      await recordAudit(runId, 'workbench.blueprint.confirmed', {
        version: confirmVer,
        nodeCount: prepared.length,
      });

      launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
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
      return computeGitDiffSummary({
        repoPath,
        scopeKind,
        baseSha,
        headSha,
        worktreePath,
        ignoreWhitespace: input.ignoreWhitespace,
      });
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
      await writeQueue.enqueue(() => {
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
        resumedAfterMerge = upd.changes === 1;
      });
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

    async waitForIdle(runId) {
      if (runId) {
        const active = activeRuns.get(runId);
        if (active) await active.promise;
        return;
      }
      await Promise.all([...activeRuns.values()].map((a) => a.promise));
    },

    async shutdown() {
      for (const [runId, active] of activeRuns.entries()) {
        active.reason = 'cancel';
        active.controller.abort('shutdown');
        subprocessRegistry.killAll(runId, 'SIGTERM');
      }
      await Promise.allSettled([...activeRuns.values()].map((a) => a.promise));
    },
  };
}
