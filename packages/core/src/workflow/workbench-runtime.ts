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
import { loadRole } from '../role/loader.js';
import { assertSafeProviderOverrideValue } from '../role/override-safety.js';
import { listRolesDetailed } from '../role/role-store.js';
import type {
  AgentRunInput,
  AgentRunResult,
  OutputStreamLine,
  RoleProviderOverrides,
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
}

export const dynamicBlueprintNodeSchema = z.object({
  id: identifierSchema.optional(),
  name: z.string().min(1).max(120),
  roleId: roleSchema,
  docKey: identifierSchema.optional(),
  expectedDoc: z.string().max(120).optional(),
  reason: z.string().max(300).optional(),
  confirmAfter: z.boolean().optional(),
  overrideModel: z.string().max(128).optional(),
  overrideEffort: z.string().max(32).optional(),
  contextMode: nodeContextModeSchema.optional(),
  executionTarget: nodeExecutionTargetSchema.optional(),
  requires: z.array(z.string().min(1).max(64)).optional(),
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
}

export interface WorkbenchRuntime {
  contextManager: ContextManager;
  discovery: AgentDiscoveryRegistry;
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
  }): Promise<{
    runId: string;
    sessionId: string;
    task: TaskDetailView;
  }>;
  pauseTask(runId: string): Promise<TaskDetailView>;
  resumeTask(runId: string): Promise<TaskDetailView>;
  cancelTask(runId: string): Promise<TaskDetailView>;
  appendConstraint(runId: string, text: string): Promise<TaskDetailView>;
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
    blueprint: { nodes: Array<z.input<typeof dynamicBlueprintNodeSchema>> },
  ): Promise<TaskDetailView>;
  replanBlueprint(runId: string, instruction?: string): Promise<TaskDetailView>;
  confirmBlueprint(runId: string): Promise<TaskDetailView>;
  saveTaskAsTemplate(
    runId: string,
    input: { id?: string; name: string; description?: string },
  ): Promise<{ id: string; name: string }>;
  waitForIdle(runId?: string): Promise<void>;
  shutdown(): Promise<void>;
}

interface ActiveRunControl {
  controller: AbortController;
  promise: Promise<void>;
  reason?: 'pause' | 'cancel';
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

  async function recordBlueprintVersion(input: {
    runId: string;
    source: BlueprintVersionRecord['source'];
    blueprint: DynamicBlueprint;
    note?: string;
    attemptId?: string;
  }): Promise<number> {
    let version = 1;
    await writeQueue.enqueue(() => {
      const row = db
        .prepare(
          `select coalesce(max(version), 0) as max_v from blueprint_versions where run_id = ?`,
        )
        .get(input.runId) as { max_v: number };
      version = (row?.max_v ?? 0) + 1;
      db.prepare(
        `insert into blueprint_versions (
           id, run_id, version, source, blueprint_json, summary, note, attempt_id, created_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `bpv_${randomUUID()}`,
        input.runId,
        version,
        input.source,
        JSON.stringify(input.blueprint),
        input.blueprint.summary ?? null,
        input.note ?? null,
        input.attemptId ?? null,
        new Date().toISOString(),
      );
    });
    return version;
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
  ): Promise<void> {
    if (!sessionId) return;
    try {
      const ev = await sessionStore.appendEvent({
        sessionId,
        type,
        payload,
        visibility: 'ui-only',
        modelVisible: false,
      });
      eventBus?.publish(ev);
    } catch {
      // non-fatal event projection error
    }
  }

  async function resolveRoleExecutionSpec(
    roleId: string,
    overrides?: {
      model?: string;
      effort?: string;
      executionTarget?: NodeExecutionTarget;
      /** When true (e.g. dynamic planning), external/human targets are NOT exempted and fail closed. */
      requireLocal?: boolean;
    },
  ): Promise<
    | { ok: true; snapshot: FrozenRoleSnapshot }
    | { ok: false; blocker: Omit<PreflightBlocker, 'nodeId' | 'nodeName'> }
  > {
    const discoverySnap = await getAgentsSnapshot();
    const readyAgents = discoverySnap.agents.filter((a) => isAgentExecutable(a));

    let loaded;
    try {
      loaded = loadRole({
        role: roleId,
        repoPath,
        builtInRolesDir,
        userHome,
      });
    } catch {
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

    const declaredDriver = loaded.agent.driver?.trim();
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

    const driver =
      declaredDriver ||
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
      agent?.models[0] ||
      'default';
    const effort =
      overrides?.effort?.trim() ||
      loaded.agent.effort?.trim() ||
      agent?.efforts[0] ||
      'default';

    if (model && model !== 'default') {
      assertSafeProviderOverrideValue('model', model);
    }
    if (effort && effort !== 'default') {
      assertSafeProviderOverrideValue('effort', effort);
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
                cache_reuse_percent, cost_usd, execution_target, requires_capabilities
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
      };
    });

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
      blueprintStatus: row.blueprint_status,
      blueprint,
      currentNodeId: row.current_node_id,
      lastRoleId: row.last_role_id,
      nodes,
      documents: contextManager.listRunDocuments(runId),
      queuedConstraints: generalEntries.filter((e) => e.status === 'queued_next'),
      followUps: contextManager.listFollowUpTurns(runId),
      activeHandoff: handoffManager.getActiveOffer(runId),
      evidenceItems: handoffManager.evidenceStore.listEvidence(runId),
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
           where id = ? and status not in ('cancelled', 'passed')`,
        )
        .run(nowIso(), runId);
      started = info.changes === 1;
    });
    if (!started) {
      return;
    }

    const nodeRows = db
      .prepare(
        `select id, name, role, status, workspace, prompt, resolved_driver, resolved_model,
                resolved_effort, frozen_role_json, context_mode, doc_key, expected_doc,
                confirm_after, attempt_generation, node_order,
                execution_target, requires_capabilities
         from nodes
         where run_id = ?
         order by node_order asc, id asc`,
      )
      .all(runId) as Array<{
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
    }>;

    for (const node of nodeRows) {
      if (node.status === 'passed' || node.status === 'skipped') {
        continue;
      }

      // Check abort before starting node
      if (signal.aborted) {
        const isPause =
          signal.reason === JOB_ABORT_REASON_PAUSE ||
          activeRuns.get(runId)?.reason === 'pause';
        await writeQueue.enqueue(() => {
          db.prepare(
            `update workflow_instances
             set status = ?, pause_reason = ?, paused_at = ?, updated_at = ?
             where id = ?`,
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

      // Read current run-level sourceCommit (if an upstream worktree node promoted commits)
      const wfMeta = db
        .prepare(`select source_commit from workflow_instances where id = ?`)
        .get(runId) as { source_commit: string | null } | undefined;
      let effectiveSourceCommit = wfMeta?.source_commit ?? null;

      await writeQueue.enqueue(() => {
        db.prepare(
          `update nodes set status = 'running', updated_at = ? where id = ?`,
        ).run(startedAt, node.id);
        db.prepare(
          `update workflow_instances
           set status = 'running', current_node_id = ?, last_role_id = ?, updated_at = ?
           where id = ?`,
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
      const pkg = contextManager.inspectNodeContext({ runId, nodeId: node.id });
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
             where id = ?`,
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
        return;
      }

      // Persist redacted prompt & context manifest outside outputDir (preserves Codex 4-segment invariant!)
      const attemptArtifacts = persistAttemptArtifacts({
        runId,
        attemptId,
        prompt,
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
          ).run(durMs, errMsg, finished, attemptId);
          db.prepare(
            `update workflow_instances set status = 'failed', updated_at = ? where id = ?`,
          ).run(finished, runId);
        });
        await recordAudit(runId, 'workbench.node.failed', {
          nodeId: node.id,
          attemptId,
          durationMs: durMs,
          error: errMsg,
        });
        await emitEvent(sessionId, 'node/status', {
          runId,
          nodeId: node.id,
          status: 'failed',
          error: errMsg,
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
          return;
        }
        try {
          const runBranch = await worktreeManager.ensureRunBranch({
            repoPath,
            runId,
            baseRef: 'HEAD',
          });
          realLease = await worktreeManager.createLease({
            repoPath,
            runId,
            nodeId: node.id,
            role: node.role,
            baseRef: runBranch,
            allowDirtyBase: true,
          });
          effectiveLease = realLease;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await failNode(
            `创建隔离 worktree 失败：${msg}`,
            Date.now() - startMs,
          );
          return;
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
            return;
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
          ? isReadOnlyWorkspace && effectiveSourceCommit
            ? `${fallbackBasePrompt}\n\n---\n\n> 代码快照绑定：当前只读工作区已检出上游提交 \`${effectiveSourceCommit}\`，请基于该提交审查源码。`
            : fallbackBasePrompt
          : undefined;
      const runInput: AgentRunInput = {
        roleConfig: { role: node.role, name: frozenRole.name },
        prompt,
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
        onOutputLine,
        allowGeneralFallback: true,
        readOnlyWorkspace: isReadOnlyWorkspace,
      };

      let result: AgentRunResult;
      try {
        try {
          result = await adapter.runAgent(runInput);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          result = {
            provider: 'custom' as const,
            exitCode: 1,
            durationMs: Date.now() - startMs,
            outputFiles: [],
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
            attemptId,
            runId,
            node.id,
            driver,
            model,
            effort,
            resumeThreadId ?? null,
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

        // Distinguish Pause abort vs Cancel abort!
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
            ).run(isPause ? 'paused' : 'cancelled', durationMs, finishedAt, attemptId);
            db.prepare(
              `update workflow_instances
               set status = ?, pause_reason = ?, paused_at = ?, updated_at = ?
               where id = ?`,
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
            { nodeId: node.id, attemptId, durationMs },
          );
          await emitEvent(sessionId, 'node/status', {
            runId,
            nodeId: node.id,
            status: isPause ? 'paused' : 'interrupted',
          });
          return;
        }

        if (result.exitCode !== 0 || result.timedOut) {
          const errMsg =
            result.diagnostic?.message ||
            (result.timedOut ? '节点执行超时' : `退出码 ${result.exitCode ?? 1}`);
          await failNode(errMsg, durationMs);
          return;
        }

        if (realLease) {
          try {
            const committed = await worktreeManager.commitLeaseChanges(
              realLease.id,
              { message: `tekon(${runId}): ${node.name ?? node.id}` },
            );
            const currentHead = await worktreeManager.getLeaseHead(realLease.id);
            if (committed || (realLease.baseHead && currentHead !== realLease.baseHead)) {
              await worktreeManager.promoteLeaseToRunBranch({
                leaseId: realLease.id,
              });
              effectiveSourceCommit = currentHead;
              await writeQueue.enqueue(() => {
                db.prepare(
                  `update workflow_instances set source_commit = ?, updated_at = ? where id = ?`,
                ).run(currentHead, nowIso(), runId);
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
            return;
          }
        }
      } finally {
        if (readOnlySnapshot) {
          await readOnlySnapshot.release().catch(() => {});
        }
        if (realLease) {
          await worktreeManager.releaseLease(realLease.id).catch(() => {});
          await worktreeManager.cleanupRun(runId, repoPath).catch(() => {});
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
          driver,
          model,
          effort,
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
          driver,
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
        db.prepare(
          `update nodes
           set status = 'passed',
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
          attemptId,
        );
      });

      await recordAudit(runId, 'workbench.node.completed', {
        nodeId: node.id,
        attemptId,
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
        await writeQueue.enqueue(() => {
          db.prepare(
            `update workflow_instances
             set status = 'paused',
                 pause_reason = 'confirm_checkpoint',
                 decision_version = decision_version + 1,
                 current_node_id = ?,
                 paused_at = ?,
                 updated_at = ?
             where id = ?`,
          ).run(node.id, finishedAt, finishedAt, runId);
        });
        await recordAudit(runId, 'workbench.checkpoint.waiting', {
          nodeId: node.id,
          attemptId,
        });
        await emitEvent(sessionId, 'checkpoint/waiting', {
          runId,
          nodeId: node.id,
          nodeName: node.name ?? node.id,
        });
        return;
      }
    }

    // All nodes passed!
    const doneAt = nowIso();
    await writeQueue.enqueue(() => {
      db.prepare(
        `update workflow_instances
         set status = 'passed', pause_reason = null, current_node_id = null, updated_at = ?
         where id = ?`,
      ).run(doneAt, runId);
    });
    await recordAudit(runId, 'workbench.run.completed', { runId });
    await emitEvent(sessionId, 'node/status', {
      runId,
      status: 'passed',
    });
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
             where id = ? and status not in ('cancelled', 'passed')`,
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

    const basePrompt = [
      resolved.snapshot.systemPrompt,
      `# 可用角色库\n${roleCatalogText}`,
      `# 用户需求\n${prompt}`,
      ...(attachmentsSection ? [attachmentsSection] : []),
      ...(extraInstruction ? [`# 补充调整要求\n${extraInstruction}`] : []),
      [
        '# 输出格式要求',
        '请仅输出一个合法的 JSON 对象，包含 `summary` 和 `nodes`（2~5 个有序节点），每个节点含：',
        '`{"name":"节点名","roleId":"可用角色id","docKey":"kebab-case","expectedDoc":"预期文档名","reason":"推荐理由","confirmAfter":false}`。',
      ].join('\n'),
    ].join('\n\n---\n\n');

    const handlePlanningAbort = async (): Promise<void> => {
      const isPause =
        signal.reason === JOB_ABORT_REASON_PAUSE ||
        activeRuns.get(runId)?.reason === 'pause';
      const now = nowIso();
      await writeQueue.enqueue(() => {
        db.prepare(
          `update workflow_instances
           set status = ?, pause_reason = ?, paused_at = ?, updated_at = ?
           where id = ?`,
        ).run(
          isPause ? 'paused' : 'cancelled',
          isPause ? 'user_pause' : null,
          isPause ? now : null,
          now,
          runId,
        );
      });
      await emitEvent(sessionId, 'workflow/status', {
        runId,
        status: isPause ? 'paused' : 'cancelled',
      });
    };

    let lastError = '编排者未返回合法蓝图 JSON';
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (signal.aborted) {
        await handlePlanningAbort();
        return;
      }
      const attemptPrompt =
        attempt === 1
          ? basePrompt
          : `${basePrompt}\n\n# 上次输出校验失败（请修正并仅输出合法 JSON）\n${lastError}`;

      const planNodeId = `plan-attempt-${attempt}`;
      const outputDir = resolveSafeTekonPath(
        repoPath,
        `.tekon/runs/${runId}/${planNodeId}`,
      );
      mkdirSync(outputDir, { recursive: true });

      const planAttemptId = `att_${randomUUID()}`;
      const planStartedAt = nowIso();
      const planStartMs = Date.now();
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
               where id = ? and status not in ('cancelled', 'passed')`,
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
           where id = ? and status not in ('cancelled', 'passed')`,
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
    overrideModel?: string;
    overrideEffort?: string;
    overridePrompt?: string;
    executionTarget?: NodeExecutionTarget;
    requires?: string[];
  };

  type PreparedNodeSpec = {
    node: MaterializableNodeInput;
    frozen: FrozenRoleSnapshot;
  };

  async function resolveNodesForRun(
    nodesInput: MaterializableNodeInput[],
  ): Promise<{ blockers: PreflightBlocker[]; prepared: PreparedNodeSpec[] }> {
    const blockers: PreflightBlocker[] = [];
    const prepared: PreparedNodeSpec[] = [];

    for (const n of nodesInput) {
      const res = await resolveRoleExecutionSpec(n.roleId, {
        model: n.overrideModel,
        effort: n.overrideEffort,
        executionTarget: n.executionTarget,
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
         execution_target, requires_capabilities, created_at, updated_at
       ) values (
         ?, ?, ?, ?, 'pending', ?, ?, '[]', '[]',
         '[]', ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?,
         ?, 1, 0,
         ?, ?, ?, ?
       )`,
    );
    for (let i = 0; i < prepared.length; i += 1) {
      const { node, frozen } = prepared[i]!;
      const deps = i > 0 ? [prepared[i - 1]!.node.id] : [];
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
    listEvidenceItems: (runId) => handoffManager.evidenceStore.listEvidence(runId),
    exportHandoffBundle: (runId, requestId, outDir) =>
      handoffManager.exportBundle(runId, requestId, outDir),

    async submitExternalHandoff(runId, input) {
      assertNotActivelyRunning(runId);
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      const submitted = await handoffManager.submitHandoff(runId, input);
      if (submitted.idempotentReplay) {
        return getTaskDetail(runId);
      }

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

      const summary = input.summary.trim();
      const docBody = input.documentContent?.trim() || summary;
      if (nodeRow.doc_key && docBody) {
        await artifactStore.writeArtifact({
          runId,
          nodeId: nodeRow.id,
          type: nodeRow.doc_key,
          docKey: nodeRow.doc_key,
          title: nodeRow.expected_doc ?? nodeRow.name ?? nodeRow.doc_key,
          summary: summary.slice(0, 200),
          content: docBody,
        });
        await emitEvent(task.sessionId, 'doc/created', {
          runId,
          nodeId: nodeRow.id,
          count: 1,
        });
      }

      const evidenceSummary =
        submitted.evidenceItems.length > 0
          ? `\n\n已归档证据 (${submitted.evidenceItems.length})：${submitted.evidenceItems.map((e) => `${e.title} (${e.kind}, ${e.filePath})`).join('；')}`
          : '';
      await contextManager.appendGeneralEntry({
        runId,
        nodeId: nodeRow.id,
        kind: 'handoff',
        content: truncateHandoffBrief(`${summary}${evidenceSummary}`).text,
        attemptGeneration: nodeRow.attempt_generation ?? 1,
      });

      const finishedAt = new Date().toISOString();
      await writeQueue.enqueue(() => {
        db.prepare(
          `update nodes set status = 'passed', updated_at = ? where id = ?`,
        ).run(finishedAt, nodeRow.id);
        db.prepare(
          `update execution_attempts set status = 'passed', completed_at = ? where id = ?`,
        ).run(finishedAt, extTask.attemptId);
        db.prepare(
          `update role_runs set status = 'passed', completed_at = ? where run_id = ? and node_id = ? and status = 'paused'`,
        ).run(finishedAt, runId, nodeRow.id);
      });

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
        status: 'passed',
      });

      if (nodeRow.confirm_after) {
        await writeQueue.enqueue(() => {
          db.prepare(
            `update workflow_instances
             set status = 'paused',
                 pause_reason = 'confirm_checkpoint',
                 decision_version = decision_version + 1,
                 current_node_id = ?,
                 paused_at = ?,
                 updated_at = ?
             where id = ?`,
          ).run(nodeRow.id, finishedAt, finishedAt, runId);
        });
        await emitEvent(task.sessionId, 'checkpoint/waiting', {
          runId,
          nodeId: nodeRow.id,
          nodeName: nodeRow.name ?? nodeRow.id,
        });
        return getTaskDetail(runId);
      }

      await writeQueue.enqueue(() => {
        db.prepare(
          `update workflow_instances
           set status = 'running',
               pause_reason = null,
               paused_at = null,
               decision_version = decision_version + 1,
               updated_at = ?
           where id = ?`,
        ).run(finishedAt, runId);
      });
      launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
      return getTaskDetail(runId);
    },

    async rejectExternalHandoff(runId, input) {
      assertNotActivelyRunning(runId);
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      const rejected = await handoffManager.rejectHandoff(runId, input);
      const now = new Date().toISOString();
      liveNodeErrors.set(
        `${runId}:${rejected.nodeId}`,
        `外部交接已驳回：${rejected.rejectionReason ?? input.reason}`,
      );
      await writeQueue.enqueue(() => {
        db.prepare(
          `update nodes set status = 'failed', updated_at = ? where id = ?`,
        ).run(now, rejected.nodeId);
        db.prepare(
          `update execution_attempts
           set status = 'failed', error_message = ?, completed_at = ?
           where id = ?`,
        ).run(rejected.rejectionReason ?? input.reason, now, rejected.attemptId);
        db.prepare(
          `update workflow_instances
           set status = 'failed',
               pause_reason = null,
               decision_version = decision_version + 1,
               updated_at = ?
           where id = ?`,
        ).run(now, runId);
      });
      await recordAudit(runId, 'workbench.handoff.rejected', {
        nodeId: rejected.nodeId,
        requestId: rejected.requestId,
        reason: rejected.rejectionReason ?? input.reason,
      });
      await emitEvent(task.sessionId, 'node/status', {
        runId,
        nodeId: rejected.nodeId,
        status: 'failed',
        error: rejected.rejectionReason ?? input.reason,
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
            overrideModel: n.overrideModel,
            overrideEffort: n.overrideEffort,
            overridePrompt: n.overridePrompt,
            executionTarget: n.executionTarget,
            requires: n.requires,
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
               id, project_id, demand_id, status, kind, mode, plan_snapshot, created_at, updated_at
             ) values (?, ?, ?, 'pending', 'workflow', 'static', ?, ?, ?)`,
          ).run(
            runId,
            projectId,
            demandId,
            JSON.stringify({
              version: 4,
              templateId: wf.id,
              templateName: wf.name,
            }),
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
             id, project_id, demand_id, status, kind, mode, blueprint_status, plan_snapshot, created_at, updated_at
           ) values (?, ?, ?, 'running', 'workflow', 'dynamic', 'planning', ?, ?, ?)`,
        ).run(
          runId,
          projectId,
          demandId,
          JSON.stringify({ version: 4, templateName: '动态编排' }),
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

    async resumeTask(runId) {
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      if (task.status === 'cancelled' || task.status === 'passed') {
        throw new Error(`TASK_TERMINAL: 任务处于终态 '${task.status}'，无法继续。`);
      }
      if (task.status !== 'paused' || task.pauseReason !== 'user_pause') {
        throw new Error(
          `TASK_NOT_RESUMABLE: 仅人工暂停的任务可通过继续恢复（当前状态：${task.status}/${task.pauseReason ?? 'none'}）。`,
        );
      }
      assertNotActivelyRunning(runId);
      if (task.mode === 'dynamic' && task.blueprintStatus !== 'locked') {
        await writeQueue.enqueue(() => {
          db.prepare(
            `update workflow_instances
             set status = 'running', pause_reason = null, blueprint_status = 'planning', updated_at = ?
             where id = ?`,
          ).run(new Date().toISOString(), runId);
        });
        launchBackground(runId, (sig) =>
          runDynamicPlanning(runId, task.prompt, undefined, sig),
        );
        return getTaskDetail(runId);
      }
      await writeQueue.enqueue(() => {
        db.prepare(
          `update workflow_instances
           set status = 'running', pause_reason = null, updated_at = ?
           where id = ?`,
        ).run(new Date().toISOString(), runId);
      });
      launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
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
      const active = activeRuns.get(runId);
      if (active) {
        active.reason = 'cancel';
        active.controller.abort('cancel');
        subprocessRegistry.killAll(runId, 'SIGTERM');
        await active.promise;
      }
      const now = new Date().toISOString();
      await handoffManager.cancelActiveOffers(runId);
      await writeQueue.enqueue(() => {
        db.prepare(
          `update workflow_instances
           set status = 'cancelled', pause_reason = null, updated_at = ?
           where id = ? and status != 'passed'`,
        ).run(now, runId);
      });
      return getTaskDetail(runId);
    },

    async appendConstraint(runId, text) {
      const content = text.trim();
      if (!content) return getTaskDetail(runId);
      const task = getTaskDetail(runId);
      assertWorkbenchOwnedTask(task);
      if (task.status === 'cancelled') {
        throw new Error('TASK_CANCELLED: 已取消任务不可补充约束。');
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
      await emitEvent(task.sessionId, 'context/updated', { runId });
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
      await writeQueue.enqueue(() => {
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
          .run(new Date().toISOString(), runId, task.decisionVersion);
        updatedRows = info.changes;
      });
      if (updatedRows !== 1) {
        throw new Error('CHECKPOINT_STALE: 任务状态已并发变更，无法确认并继续执行。');
      }
      await recordAudit(runId, 'workbench.checkpoint.approved', {
        nodeId: task.currentNodeId,
        decisionVersion: task.decisionVersion + 1,
      });
      launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
      return getTaskDetail(runId);
    },

    async reworkFromNode(runId, targetNodeId, note) {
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

      await contextManager.appendGeneralEntry({
        runId,
        nodeId: targetNodeId,
        kind: 'rework_feedback',
        content: `打回目标「${task.nodes[targetIdx]!.name}」：${feedback}`,
      });

      const now = new Date().toISOString();
      const nodesToRework = task.nodes.slice(targetIdx);
      await handoffManager.cancelActiveOffers(runId);
      // T12: Supersede stale handoffs from reworked/downstream nodes & reset their role sessions
      const supersededCount = await contextManager.supersedeEntriesForNodes(
        runId,
        nodesToRework.map((n) => n.id),
      );
      const resetRoles = [...new Set(nodesToRework.map((n) => n.role))];
      await contextManager.resetRoleSessions(runId, resetRoles);

      await writeQueue.enqueue(() => {
        for (const n of nodesToRework) {
          const nextStatus: NodeStatus =
            n.status === 'pending' ? 'pending' : 'needs-revision';
          db.prepare(
            `update nodes
             set status = ?,
                 attempt_generation = attempt_generation + 1,
                 rework_count = rework_count + ?,
                 updated_at = ?
             where id = ?`,
          ).run(nextStatus, n.id === targetNodeId ? 1 : 0, now, n.id);
        }
        db.prepare(
          `update workflow_instances
           set status = 'running',
               pause_reason = null,
               paused_at = null,
               decision_version = decision_version + 1,
               updated_at = ?
           where id = ?`,
        ).run(now, runId);
      });

      await recordAudit(runId, 'workbench.rework.triggered', {
        targetNodeId,
        note: feedback,
        supersededCount,
        resetRoles,
      });

      launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
      return getTaskDetail(runId);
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

      await handoffManager.cancelActiveOffers(runId);

      const now = new Date().toISOString();
      let retryUpdated = false;
      await writeQueue.enqueue(() => {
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
             where id = ? and status not in ('cancelled', 'passed')`,
          )
          .run(now, runId);
        if (wfInfo.changes !== 1) {
          return;
        }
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
           where id = ?`,
        ).run(nextDriver, nextModel, nextEffort, frozenJson, now, nodeId);
        retryUpdated = true;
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
      const outputDir = resolveSafeTekonPath(
        repoPath,
        `.tekon/runs/${runId}/${followNodeId}`,
      );
      mkdirSync(outputDir, { recursive: true });

      const attemptId = `att_${randomUUID()}`;
      const startedAt = new Date().toISOString();
      const startMs = Date.now();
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
          allowGeneralFallback: true,
          readOnlyWorkspace: true,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await writeQueue.enqueue(() => {
          db.prepare(
            `update execution_attempts set status = 'failed', duration_ms = ?, error_message = ?, completed_at = ? where id = ?`,
          ).run(Date.now() - startMs, msg, new Date().toISOString(), attemptId);
        });
        throw new Error(`FOLLOWUP_FAILED: 追问执行失败（${msg}）。`);
      }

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
      const bp: DynamicBlueprint = {
        summary: task.blueprint?.summary,
        nodes: parsed.nodes.map((n, idx) => ({
          ...n,
          id: n.id || `n${idx + 1}`,
          docKey: n.docKey || `step-${idx + 1}`,
        })),
      };
      let bpUpdated = 0;
      await writeQueue.enqueue(() => {
        const info = db
          .prepare(
            `update workflow_instances set blueprint_json = ?, updated_at = ?
             where id = ? and status = 'paused' and pause_reason = 'blueprint_review' and blueprint_status = 'review'`,
          )
          .run(JSON.stringify(bp), new Date().toISOString(), runId);
        bpUpdated = info.changes;
      });
      if (bpUpdated !== 1) {
        throw new Error('BLUEPRINT_NOT_EDITABLE: 任务状态已变化，无法保存蓝图修改。');
      }
      const ver = await recordBlueprintVersion({
        runId,
        source: 'user_edit',
        blueprint: bp,
      });
      await recordAudit(runId, 'workbench.blueprint.updated', {
        version: ver,
        nodeCount: bp.nodes.length,
      });
      return getTaskDetail(runId);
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
      if (task.blueprintStatus === 'locked') {
        throw new Error('BLUEPRINT_NOT_EDITABLE: 计划已确认并锁定执行，无法重新规划。');
      }
      let replanUpdated = 0;
      await writeQueue.enqueue(() => {
        const info = db
          .prepare(
            `update workflow_instances
             set status = 'running', pause_reason = null, blueprint_status = 'planning', updated_at = ?
             where id = ? and status not in ('cancelled', 'passed') and coalesce(blueprint_status, '') != 'locked'`,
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

    async confirmBlueprint(runId) {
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
      const phaseId = `phase_${runId}_main`;
      const { blockers, prepared } = await resolveNodesForRun(
        task.blueprint.nodes.map((n, idx) => ({
          id: `${runId}_${n.id || `n${idx + 1}`}`,
          name: n.name,
          roleId: n.roleId,
          contextMode: n.contextMode,
          docKey: n.docKey,
          expectedDoc: n.expectedDoc,
          confirmAfter: n.confirmAfter,
          overrideModel: n.overrideModel,
          overrideEffort: n.overrideEffort,
          executionTarget: n.executionTarget,
          requires: n.requires,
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
      await writeQueue.enqueue(() => {
        const info = db
          .prepare(
            `update workflow_instances
             set status = 'running', pause_reason = null, blueprint_status = 'locked', updated_at = ?
             where id = ? and status = 'paused' and pause_reason = 'blueprint_review' and blueprint_status = 'review'`,
          )
          .run(now, runId);
        updatedRows = info.changes;
        if (updatedRows === 1) {
          insertPreparedNodesSync(runId, phaseId, prepared, now);
        }
      });
      if (updatedRows !== 1) {
        throw new Error('BLUEPRINT_NOT_READY: 任务状态已变化，无法确认并启动动态蓝图。');
      }
      const confirmVer = await recordBlueprintVersion({
        runId,
        source: 'confirmed',
        blueprint: task.blueprint,
      });
      await recordAudit(runId, 'workbench.blueprint.confirmed', {
        version: confirmVer,
        nodeCount: prepared.length,
      });

      launchBackground(runId, (sig) => executeSequentialNodes(runId, sig));
      return getTaskDetail(runId);
    },

    async saveTaskAsTemplate(runId, input) {
      const task = getTaskDetail(runId);
      const sourceNodes: LinearWorkflowNodeInput[] =
        task.blueprint?.nodes.length
          ? task.blueprint.nodes.map((n, idx) => ({
              id: n.id || `n${idx + 1}`,
              name: n.name,
              role: n.roleId,
              docKey: n.docKey,
              expectedDoc: n.expectedDoc,
              confirmAfter: n.confirmAfter,
              overrideModel: n.overrideModel,
              overrideEffort: n.overrideEffort,
              contextMode: n.contextMode ?? 'auto',
              executionTarget: n.executionTarget,
              requires: n.requires,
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
