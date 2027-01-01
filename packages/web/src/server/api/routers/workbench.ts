import {
  deleteCustomRole,
  deleteCustomWorkflow,
  duplicateLinearWorkflow,
  duplicateRoleConfig,
  executeOrchestratorQueryStatus,
  getLinearWorkflow,
  listLinearWorkflows,
  listRolesDetailed,
  resetBuiltInRole,
  resetBuiltInWorkflow,
  saveLinearWorkflow,
  saveRoleConfig,
  TekonDomainError,
  type NodePlacement,
  type TekonDatabase,
  type WorkbenchPreferences,
  type WorkbenchRuntime,
  type WriteQueue,
} from '@tekon/core';

import type { RpcCallContext } from '../context.js';
import { ApiError, type ApiErrorCode } from '../errors.js';

function domainHttpStatusToApiCode(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return 'BAD_REQUEST';
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 422:
      return 'UNPROCESSABLE_ENTITY';
    default:
      return status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST';
  }
}

export function mapWorkbenchError(error: unknown): never {
  if (error instanceof ApiError) throw error;
  if (error instanceof TekonDomainError) {
    throw new ApiError(domainHttpStatusToApiCode(error.httpStatus), error.message, {
      alreadyAudited: error.alreadyAudited,
    });
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (
    msg.startsWith('TASK_NOT_FOUND') ||
    msg.startsWith('NODE_NOT_FOUND') ||
    msg.startsWith('DOCUMENT_NOT_FOUND') ||
    msg.startsWith('ARCHIVE_NOT_FOUND') ||
    msg.startsWith('HANDOFF_NOT_FOUND') ||
    msg.startsWith('ATTEMPT_NOT_FOUND') ||
    msg.startsWith('EVIDENCE_NOT_FOUND') ||
    msg.startsWith('DIFF_COMMENT_NOT_FOUND') ||
    msg.startsWith('NO_ACTIVE_WORKTREE')
  ) {
    throw new ApiError('NOT_FOUND', msg);
  }
  if (msg.startsWith('HANDOFF_TOKEN_INVALID')) {
    throw new ApiError('UNAUTHORIZED', msg);
  }
  if (
    msg.startsWith('DIFF_COMMENT_FORBIDDEN') ||
    msg.startsWith('PROJECT_EXEC_INJECTION_DENIED')
  ) {
    throw new ApiError('FORBIDDEN', msg);
  }
  if (
    msg.startsWith('PREFLIGHT_BLOCKED') ||
    msg.startsWith('NO_MERGE_CONFLICT') ||
    msg.startsWith('DIFF_COMMENT_IMMUTABLE') ||
    msg.startsWith('DIFF_LIVE_DIGEST_CHANGED') ||
    msg.startsWith('MERGE_CONFLICT_UNRESOLVED') ||
    msg.startsWith('ROLE_IN_USE') ||
    msg.startsWith('ROLE_BUILTIN_PROTECTED') ||
    msg.startsWith('WORKFLOW_BUILTIN_PROTECTED') ||
    msg.startsWith('LAST_NODE_RUNNING') ||
    msg.startsWith('TASK_TERMINAL') ||
    msg.startsWith('TASK_CANCELLED') ||
    msg.startsWith('BLUEPRINT_NOT_EDITABLE') ||
    msg.startsWith('BLUEPRINT_NOT_READY') ||
    msg.startsWith('NO_PENDING_CHECKPOINT') ||
    msg.startsWith('CHECKPOINT_STALE') ||
    msg.startsWith('HANDOFF_INVALID_STATE') ||
    msg.startsWith('HANDOFF_EXPIRED') ||
    msg.startsWith('HANDOFF_BINDING_MISMATCH') ||
    msg.startsWith('TASK_NOT_COMPLETED') ||
    msg.startsWith('TASK_ALREADY_RUNNING') ||
    msg.startsWith('TASK_NOT_RESUMABLE') ||
    msg.startsWith('TASK_NOT_PAUSABLE') ||
    msg.startsWith('RUN_BUDGET_EXCEEDED') ||
    msg.startsWith('RUN_QUARANTINED') ||
    msg.startsWith('PLACEMENT_BLOCKED') ||
    msg.startsWith('DECISION_VERSION_MISMATCH') ||
    msg.startsWith('STALE_DECISION_VERSION') ||
    msg.startsWith('BUDGET_FACT_VERSION_STALE') ||
    msg.startsWith('PIN_WORKER_IMMUTABLE') ||
    msg.startsWith('NODE_OWNERSHIP_CONFLICT') ||
    msg.startsWith('NO_REPROBABLE_PLACEMENT_BLOCKED_NODE') ||
    msg.startsWith('RETRY_PROMOTED_NODE_REQUIRES_REWORK') ||
    msg.startsWith('RETRY_FORBIDDEN_POST_COMMIT_CONFLICT') ||
    msg.startsWith('WORKER_EXECUTION_EXIT_UNVERIFIED') ||
    msg.startsWith('LEGACY_TASK_READONLY')
  ) {
    throw new ApiError('CONFLICT', msg);
  }
  if (msg.startsWith('WRITEBACK_')) {
    throw new ApiError('UNPROCESSABLE_ENTITY', msg);
  }
  if (msg.startsWith('FOLLOWUP_FAILED')) {
    throw new ApiError('INTERNAL_ERROR', msg);
  }
  throw new ApiError('BAD_REQUEST', msg);
}

export interface CreateWorkbenchRoutersDeps {
  runtime: WorkbenchRuntime;
  db?: TekonDatabase;
  writeQueue?: WriteQueue;
  repoPath: string;
  builtInRolesDir: string;
  builtInWorkflowsDir: string;
  userHome?: string;
}

export function createWorkbenchRouters(deps: CreateWorkbenchRoutersDeps) {
  const { runtime, db, writeQueue, repoPath, builtInRolesDir, builtInWorkflowsDir, userHome } =
    deps;
  const roleCtx = {
    repoPath,
    builtInRolesDir,
    builtInWorkflowsDir,
    userHome,
  };
  const wfCtx = { repoPath, builtInWorkflowsDir };
  const assertWorkbenchTask = (runId: string) => {
    const task = runtime.getTaskDetail(runId);
    if (task.executor !== 'workbench') {
      throw new Error(
        'LEGACY_TASK_READONLY: 旧版执行器创建的任务在文档与上下文面板为只读，不可执行工作台写操作。',
      );
    }
  };

  return {
    agent: {
      async list() {
        return runtime.getAgentsSnapshot();
      },
      async refresh() {
        return runtime.refreshAgents();
      },
    },

    prefs: {
      async get() {
        return {
          workspace: runtime.getWorkspaceInfo(),
          prefs: runtime.contextManager.getPreferences(),
        };
      },
      async update(input: Partial<WorkbenchPreferences>) {
        const prefs = await runtime.contextManager.updatePreferences(input);
        return { workspace: runtime.getWorkspaceInfo(), prefs };
      },
    },

    roleExtensions: {
      async listDetailed(input?: { includeDelivery?: boolean }) {
        try {
          return { roles: listRolesDetailed(roleCtx, input) };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async save(input: {
        id: string;
        name?: string;
        description?: string;
        driver?: string;
        model?: string;
        effort?: string;
        isolated?: boolean;
        executionTarget?: 'local' | 'external' | 'human';
        placement?: {
          mode: 'local' | 'prefer' | 'pin';
          workerId?: string;
          targetOs?: 'darwin' | 'linux' | 'win32';
          preferredLabels?: string[];
          queueTtlMs?: number;
          noProgressTimeoutMs?: number;
        };
        capabilities?: string[];
        scope?: 'global' | 'project';
        skills?: string[];
        mcps?: Array<{ id: string; required: boolean }>;
        fallbacks?: Array<{ driver: string; model: string; effort?: string }>;
        fallbackPolicy?: 'cross_provider' | 'same_provider' | 'pin' | 'ask';
        fallbackOnAuthError?: boolean;
        maxCostMultiplier?: number;
        systemPrompt: string;
      }) {
        try {
          const resolvedAgent = input.driver
            ? (await runtime.getAgentsSnapshot()).agents.find(
                (a) => a.id === input.driver,
              )
            : undefined;
          return saveRoleConfig(roleCtx, input, { resolvedAgent });
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async duplicate(input: {
        sourceId: string;
        newId?: string;
        newName?: string;
      }) {
        try {
          return {
            role: duplicateRoleConfig(
              roleCtx,
              input.sourceId,
              input.newId,
              input.newName,
            ),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async delete(input: { id: string }) {
        try {
          const prefs = runtime.contextManager.getPreferences();
          deleteCustomRole(roleCtx, input.id, {
            defaultOrchestrator: prefs.defaultOrchestrator,
          });
          return { deleted: true as const };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async resetBuiltIn(input: { id: string }) {
        try {
          const snap = await runtime.getAgentsSnapshot();
          const result = resetBuiltInRole(roleCtx, input.id, {
            resolvedAgent: snap.agents.find(
              (a) => a.status === 'ready' && a.executable !== false,
            ),
          });
          return result;
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
    },

    workflowExtensions: {
      async listDetailed(input?: { includeDelivery?: boolean }) {
        try {
          return { workflows: listLinearWorkflows(wfCtx, input) };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async get(input: { id: string }) {
        try {
          return { workflow: getLinearWorkflow(wfCtx, input.id) };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async save(input: {
        id: string;
        name: string;
        description?: string;
        nodes: Parameters<typeof saveLinearWorkflow>[1]['nodes'];
      }) {
        try {
          return { workflow: saveLinearWorkflow(wfCtx, input) };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async duplicate(input: {
        sourceId: string;
        newId?: string;
        newName?: string;
      }) {
        try {
          return {
            workflow: duplicateLinearWorkflow(
              wfCtx,
              input.sourceId,
              input.newId,
              input.newName,
            ),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async delete(input: { id: string }) {
        try {
          deleteCustomWorkflow(wfCtx, input.id);
          return { deleted: true as const };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async resetBuiltIn(input: { id: string }) {
        try {
          return { workflow: resetBuiltInWorkflow(wfCtx, input.id) };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
    },

    task: {
      async list(input?: {
        filter?: 'all' | 'running' | 'attention' | 'done';
        q?: string;
      }) {
        return {
          workspace: runtime.getWorkspaceInfo(),
          tasks: runtime.listTasks(input),
        };
      },
      async get(input: { runId: string }) {
        try {
          return { task: runtime.getTaskDetail(input.runId) };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async create(input: {
        mode: 'static' | 'dynamic';
        templateId?: string;
        prompt: string;
        attachments?: Array<{ name: string; content: string }>;
        budget?: {
          maxTokens?: number;
          maxCostUsd?: number;
          maxAttempts?: number;
          maxReassignments?: number;
          maxParallelFanout?: number;
        };
      }) {
        try {
          return await runtime.createTask(input);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async updateBudget(input: {
        runId: string;
        budget: {
          maxTokens?: number;
          maxCostUsd?: number;
          maxAttempts?: number;
          maxReassignments?: number;
          maxParallelFanout?: number;
        } | null;
        expectedDecisionVersion?: number;
        expectedBudgetFactVersion?: number;
        acknowledgeUnknownTokens?: boolean;
        acknowledgeUnknownCost?: boolean;
      }) {
        try {
          return {
            task: await runtime.updateBudget(input.runId, input.budget, {
              expectedDecisionVersion: input.expectedDecisionVersion,
              expectedBudgetFactVersion: input.expectedBudgetFactVersion,
              acknowledgeUnknownTokens: input.acknowledgeUnknownTokens,
              acknowledgeUnknownCost: input.acknowledgeUnknownCost,
            }),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async pause(input: { runId: string }) {
        try {
          return { task: await runtime.pauseTask(input.runId) };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async resume(input: {
        runId: string;
        expectedDecisionVersion?: number;
        resumeMode?: 'auto' | 'user_pause' | 'budget' | 'attention' | 'clear_user_pause';
        nodeId?: string;
      }) {
        try {
          return {
            task: await runtime.resumeTask(input.runId, {
              expectedDecisionVersion: input.expectedDecisionVersion,
              resumeMode: input.resumeMode,
              nodeId: input.nodeId,
            }),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async cancel(input: { runId: string }) {
        try {
          return { task: await runtime.cancelTask(input.runId) };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async appendConstraint(input: { runId: string; text: string }) {
        try {
          return {
            task: await runtime.appendConstraint(input.runId, input.text),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async approveCheckpoint(input: {
        runId: string;
        expectedNodeId?: string;
        expectedAttemptGeneration?: number;
        expectedDecisionVersion?: number;
      }) {
        try {
          return {
            task: await runtime.approveCheckpoint(input.runId, {
              expectedNodeId: input.expectedNodeId,
              expectedAttemptGeneration: input.expectedAttemptGeneration,
              expectedDecisionVersion: input.expectedDecisionVersion,
            }),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async attempts(input: { runId: string }) {
        try {
          return { attempts: runtime.listExecutionAttempts(input.runId) };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async attemptDetail(input: { runId: string; attemptId: string }) {
        try {
          return runtime.getAttemptDetail(input.runId, input.attemptId);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async auditSummary(input: { runId: string }) {
        try {
          return await runtime.getAuditSummary(input.runId);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async reworkFromNode(input: {
        runId: string;
        targetNodeId: string;
        note: string;
      }) {
        try {
          return {
            task: await runtime.reworkFromNode(
              input.runId,
              input.targetNodeId,
              input.note,
            ),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async retryNode(input: {
        runId: string;
        nodeId: string;
        override?: { driver?: string; model?: string; effort?: string };
      }) {
        try {
          return {
            task: await runtime.retryNode(
              input.runId,
              input.nodeId,
              input.override,
            ),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async followUp(input: {
        runId: string;
        roleId?: string;
        prompt: string;
      }) {
        try {
          return {
            task: await runtime.followUp(input.runId, {
              roleId: input.roleId,
              prompt: input.prompt,
            }),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async updateBlueprint(input: {
        runId: string;
        nodes: Parameters<WorkbenchRuntime['updateBlueprint']>[1]['nodes'];
        expectedDecisionVersion?: number;
      }) {
        try {
          return {
            task: await runtime.updateBlueprint(input.runId, {
              nodes: input.nodes,
              expectedDecisionVersion: input.expectedDecisionVersion,
            }),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async replanBlueprint(input: { runId: string; instruction?: string }) {
        try {
          return {
            task: await runtime.replanBlueprint(input.runId, input.instruction),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async confirmBlueprint(input: { runId: string; expectedDecisionVersion?: number }) {
        try {
          return {
            task: await runtime.confirmBlueprint(input.runId, {
              expectedDecisionVersion: input.expectedDecisionVersion,
            }),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async answerQuestion(
        input: {
          runId: string;
          questionId: string;
          answerText: string;
          selectedOption?: string;
          expectedDecisionVersion?: number;
        },
        callContext?: RpcCallContext,
      ) {
        try {
          if (
            !callContext?.principal ||
            callContext.principal.kind === 'orchestrator' ||
            callContext.principal.kind === 'worker'
          ) {
            throw new ApiError(
              'FORBIDDEN',
              'HUMAN_PRINCIPAL_REQUIRED: 仅人类操作主体可回答主控提问。',
            );
          }
          return await runtime.answerQuestion(
            input.runId,
            {
              questionId: input.questionId,
              answerText: input.answerText,
              selectedOption: input.selectedOption,
              expectedDecisionVersion: input.expectedDecisionVersion,
            },
            {
              principalId: callContext.principal.id,
              principalKind: callContext.principal.kind,
            },
          );
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async saveAsTemplate(input: {
        runId: string;
        id?: string;
        name: string;
        description?: string;
        expectedDecisionVersion?: number;
      }) {
        try {
          return await runtime.saveTaskAsTemplate(input.runId, input);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async resolveMergeConflict(input: {
        runId: string;
        expectedDecisionVersion?: number;
      }) {
        try {
          return {
            task: await runtime.resolveMergeConflict(
              input.runId,
              input.expectedDecisionVersion,
            ),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async steer(input: { runId: string; note: string; nodeId?: string }) {
        try {
          return {
            task: await runtime.appendConstraint(
              input.runId,
              input.note,
              input.nodeId ? { nodeId: input.nodeId } : undefined,
            ),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
    },

    doc: {
      async list(input: { runId: string }) {
        return { documents: runtime.contextManager.listRunDocuments(input.runId) };
      },
      async get(input: { runId: string; docId: string; version?: number }) {
        try {
          return runtime.contextManager.getDocumentContent(
            input.runId,
            input.docId,
            input.version,
          );
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async diff(input: {
        runId: string;
        docKey: string;
        fromVersion: number;
        toVersion: number;
      }) {
        try {
          return runtime.contextManager.diffDocuments(
            input.runId,
            input.docKey,
            input.fromVersion,
            input.toVersion,
          );
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async togglePin(input: { runId: string; docId: string }) {
        try {
          assertWorkbenchTask(input.runId);
          return {
            document: await runtime.contextManager.toggleDocumentPin(
              input.runId,
              input.docId,
            ),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async promoteFromHandoff(input: {
        runId: string;
        nodeId: string;
        title?: string;
      }) {
        try {
          assertWorkbenchTask(input.runId);
          return {
            document: await runtime.contextManager.promoteHandoffToDocument(input),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async export(input: { runId: string; docId: string }) {
        try {
          return runtime.contextManager.exportDocument(input.runId, input.docId);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
    },

    context: {
      async inspectNode(input: { runId: string; nodeId: string }) {
        try {
          return {
            context: runtime.contextManager.inspectNodeContext(input),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async setNodeReuseMode(input: {
        runId: string;
        roleId: string;
        reuseMode: 'reuse' | 'reset';
      }) {
        try {
          assertWorkbenchTask(input.runId);
          await runtime.contextManager.setRoleSessionReuseMode(
            input.runId,
            input.roleId,
            input.reuseMode,
          );
          return { updated: true as const };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async compact(input: { runId: string }) {
        try {
          assertWorkbenchTask(input.runId);
          return await runtime.contextManager.compactContext(input.runId);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async listArchives(input: { runId: string }) {
        return { archives: runtime.contextManager.listArchives(input.runId) };
      },
      async getArchive(input: { runId: string; archiveId: string }) {
        try {
          return runtime.contextManager.getArchiveContent(
            input.runId,
            input.archiveId,
          );
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async toggleArchiveMount(input: { runId: string; archiveId: string }) {
        try {
          assertWorkbenchTask(input.runId);
          return {
            archive: await runtime.contextManager.toggleArchiveMount(
              input.runId,
              input.archiveId,
            ),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
    },

    handoff: {
      async get(input: { runId: string }) {
        try {
          return {
            activeHandoff: runtime.getActiveHandoff(input.runId),
            tasks: runtime.listExternalTasks(input.runId),
            evidenceItems: runtime.listEvidenceItems(input.runId),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async export(input: { runId: string; requestId?: string }) {
        try {
          return runtime.exportHandoffBundle(input.runId, input.requestId);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async submit(input: {
        runId: string;
        requestId: string;
        handoffToken: string;
        summary: string;
        documentContent?: string;
        executorIdentity?: string;
        idempotencyKey?: string;
        evidenceFiles?: Array<{
          title: string;
          filename?: string;
          mimeType?: string;
          kind?: 'screenshot' | 'recording' | 'log' | 'json' | 'file';
          base64: string;
        }>;
        writebackCommit?: {
          jobId: string;
          branchName: string;
          baseCommitSha: string;
          headCommitSha: string;
          attemptGeneration: number;
        };
      }) {
        try {
          assertWorkbenchTask(input.runId);
          const evidenceBuffers = (input.evidenceFiles ?? []).map((f) => ({
            title: f.title,
            filename: f.filename,
            mimeType: f.mimeType,
            kind: f.kind,
            buffer: Buffer.from(f.base64, 'base64'),
          }));
          return {
            task: await runtime.submitExternalHandoff(input.runId, {
              requestId: input.requestId,
              handoffToken: input.handoffToken,
              summary: input.summary,
              documentContent: input.documentContent,
              executorIdentity: input.executorIdentity,
              idempotencyKey: input.idempotencyKey,
              evidenceBuffers,
              writebackCommit: input.writebackCommit,
            }),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async reject(input: { runId: string; requestId?: string; reason: string }) {
        try {
          assertWorkbenchTask(input.runId);
          return {
            task: await runtime.rejectExternalHandoff(input.runId, {
              requestId: input.requestId,
              reason: input.reason,
            }),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
    },

    diff: {
      async summary(input: {
        runId: string;
        scopeKind?: 'run' | 'node' | 'live';
        nodeId?: string;
        ignoreWhitespace?: boolean;
      }) {
        try {
          return runtime.getCodeDiffSummary(input);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async file(input: {
        runId: string;
        filePath: string;
        scopeKind?: 'run' | 'node' | 'live';
        nodeId?: string;
        contextLines?: number;
        ignoreWhitespace?: boolean;
        maxLines?: number;
      }) {
        try {
          return runtime.getCodeDiffFile(input);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async listComments(input: {
        runId: string;
        filePath?: string;
        status?: 'draft' | 'open' | 'resolved' | 'migrated' | 'outdated';
        principalId?: string;
      }) {
        try {
          return {
            comments: runtime.listDiffComments({
              runId: input.runId,
              filePath: input.filePath,
              status: input.status,
              viewerPrincipalId: input.principalId,
            }),
          };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async createComment(input: Parameters<WorkbenchRuntime['createDiffComment']>[0]) {
        try {
          return { comment: runtime.createDiffComment(input) };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async updateComment(input: { commentId: string; body: string; principalId?: string }) {
        try {
          return { comment: runtime.updateDiffComment(input) };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async deleteComment(input: { commentId: string; principalId?: string }) {
        try {
          return { deleted: runtime.deleteDiffComment(input) };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async resolveComment(input: { commentId: string; principalId?: string }) {
        try {
          return { comment: runtime.resolveDiffComment(input.commentId, input.principalId) };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async listBatches(input: { runId: string }) {
        try {
          return { batches: runtime.listDiffReviewBatches(input.runId) };
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async submitReview(input: Parameters<WorkbenchRuntime['submitDiffReview']>[0]) {
        try {
          assertWorkbenchTask(input.runId);
          return await runtime.submitDiffReview(input);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
    },

    escape: {
      async links(input: { runId: string; nodeId?: string }) {
        try {
          return runtime.getEscapeLinks(input.runId, input.nodeId);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async open(input: {
        runId: string;
        nodeId?: string;
        target: 'ide' | 'terminal';
      }) {
        try {
          return await runtime.openEscapeHatch(input);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
    },

    orchestrator: {
      async queryStatus(
        input: {
          runId: string;
          idempotencyKey: string;
          expectedDecisionVersion: number | null;
        },
        callContext?: RpcCallContext,
      ) {
        try {
          if (!callContext || callContext.principal.kind !== 'orchestrator') {
            throw new ApiError(
              'FORBIDDEN',
              'ORCHESTRATOR_PRINCIPAL_REQUIRED: 仅 orchestrator 主体可调用 orchestrator.queryStatus。',
            );
          }
          return await executeOrchestratorQueryStatus({
            hubDb: callContext.hubDb,
            projectId: callContext.projectId,
            principal: callContext.principal,
            surface: callContext.surface,
            userHome: callContext.userHome,
            systemActor: callContext.systemActor,
            mountedProject: db ? { db, repoPath, writeQueue } : null,
            runId: input.runId,
            idempotencyKey: input.idempotencyKey,
            expectedDecisionVersion: input.expectedDecisionVersion,
          });
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async proposeBlueprint(
        input: {
          runId: string;
          idempotencyKey: string;
          expectedDecisionVersion: number;
          blueprint: unknown;
          note?: string;
        },
        callContext?: RpcCallContext,
      ) {
        try {
          if (!callContext || callContext.principal.kind !== 'orchestrator') {
            throw new ApiError(
              'FORBIDDEN',
              'ORCHESTRATOR_PRINCIPAL_REQUIRED: 仅 orchestrator 主体可调用 orchestrator.proposeBlueprint。',
            );
          }
          return await runtime.orchestratorProposeBlueprint(callContext, input);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async reviseBlueprint(
        input: {
          runId: string;
          idempotencyKey: string;
          expectedDecisionVersion: number;
          blueprint: unknown;
          note?: string;
        },
        callContext?: RpcCallContext,
      ) {
        try {
          if (!callContext || callContext.principal.kind !== 'orchestrator') {
            throw new ApiError(
              'FORBIDDEN',
              'ORCHESTRATOR_PRINCIPAL_REQUIRED: 仅 orchestrator 主体可调用 orchestrator.reviseBlueprint。',
            );
          }
          return await runtime.orchestratorReviseBlueprint(callContext, input);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async retryNode(
        input: {
          runId: string;
          nodeId: string;
          idempotencyKey: string;
          expectedDecisionVersion: number;
          expectedAttemptGeneration: number;
          preferPlacement?: NodePlacement;
          reason?: string;
        },
        callContext?: RpcCallContext,
      ) {
        try {
          if (!callContext || callContext.principal.kind !== 'orchestrator') {
            throw new ApiError(
              'FORBIDDEN',
              'ORCHESTRATOR_PRINCIPAL_REQUIRED: 仅 orchestrator 主体可调用 orchestrator.retryNode。',
            );
          }
          return await runtime.orchestratorRetryNode(callContext, input);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async reassignNode(
        input: {
          runId: string;
          nodeId: string;
          idempotencyKey: string;
          expectedDecisionVersion: number;
          expectedAttemptGeneration: number;
          placement: NodePlacement;
          reason?: string;
        },
        callContext?: RpcCallContext,
      ) {
        try {
          if (!callContext || callContext.principal.kind !== 'orchestrator') {
            throw new ApiError(
              'FORBIDDEN',
              'ORCHESTRATOR_PRINCIPAL_REQUIRED: 仅 orchestrator 主体可调用 orchestrator.reassignNode。',
            );
          }
          return await runtime.orchestratorReassignNode(callContext, input);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async pauseRun(
        input: {
          runId: string;
          idempotencyKey: string;
          expectedDecisionVersion: number;
          reason?: string;
        },
        callContext?: RpcCallContext,
      ) {
        try {
          if (!callContext || callContext.principal.kind !== 'orchestrator') {
            throw new ApiError(
              'FORBIDDEN',
              'ORCHESTRATOR_PRINCIPAL_REQUIRED: 仅 orchestrator 主体可调用 orchestrator.pauseRun。',
            );
          }
          return await runtime.orchestratorPauseRun(callContext, input);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async cancelRun(
        input: {
          runId: string;
          idempotencyKey: string;
          expectedDecisionVersion: number;
          reason?: string;
        },
        callContext?: RpcCallContext,
      ) {
        try {
          if (!callContext || callContext.principal.kind !== 'orchestrator') {
            throw new ApiError(
              'FORBIDDEN',
              'ORCHESTRATOR_PRINCIPAL_REQUIRED: 仅 orchestrator 主体可调用 orchestrator.cancelRun。',
            );
          }
          return await runtime.orchestratorCancelRun(callContext, input);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
      async askHuman(
        input: {
          runId: string;
          idempotencyKey: string;
          expectedDecisionVersion: number;
          questionText: string;
          options?: string[];
          nodeId?: string;
          expiresInMs?: number;
        },
        callContext?: RpcCallContext,
      ) {
        try {
          if (!callContext || callContext.principal.kind !== 'orchestrator') {
            throw new ApiError(
              'FORBIDDEN',
              'ORCHESTRATOR_PRINCIPAL_REQUIRED: 仅 orchestrator 主体可调用 orchestrator.askHuman。',
            );
          }
          return await runtime.orchestratorAskHuman(callContext, input);
        } catch (err) {
          mapWorkbenchError(err);
        }
      },
    },
  };
}
