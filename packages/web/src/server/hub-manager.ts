import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import {
  abortWorkerReassignIntent,
  acknowledgeLegacyWorkerAttempt,
  acknowledgeWorkerAccountingException,
  acknowledgeWorkerAttemptExit,
  acquireRemoteWritebackLock,
  acquireWorkerJobWipPullLock,
  addHubProject,
  addLockedCliTool,
  addProjectMemory,
  addSkillFromDir,
  addTrustedMcpServer,
  appendHubAuditEvent,
  applyRetentionPolicy,
  applyRetentionPolicyWithLock,
  approveCrossBoundaryWorkerJob,
  assertHandoffOfferEligibleInTx,
  assertRegisteredProjectRepoIdentity,
  assertSafeLarkProfile,
  bindImAccount,
  buildGenerationBranchName,
  buildSanitizedPushPayload,
  canAccessProject,
  cancelWorkerJob,
  cancelWorkerJobsForRun,
  commitEngineWorkerJobAnchor,
  commitRemoteNodeWritebackAndHandoff,
  completePasskeyRegistration,
  completeWorkerJob,
  computeLocalHostToolsSyncPlanAsync,
  convergeProjectManualExitIsolation,
  createHubUser,
  createImCommandRouter,
  createOwnerLocalPrincipal,
  createPairingSession,
  createPasskeyRegistrationChallenge,
  createStepUpChallenge,
  createWorkerEnrollment,
  createWorkerReassignIntent,
  markWorkerReassignIntentReservationState,
  deliverPendingBudgetNotifications,
  detectContainerRuntimesAsync,
  disableHubUser,
  dispatchWebPushNotifications,
  doctorMcpServers,
  drainHubWorker,
  enqueueEngineWorkerJob,
  enqueueWorkerBudgetSettlementInTx,
  enqueueWorkerJob,
  ensureBudgetTripSessionEvent,
  ensureVapidKeyPair,
  evaluateRetentionPlan,
  evaluateRetentionPlanWithLock,
  exportReadOnlyRunBundle,
  extractAuthoritativeFact1UsageSource,
  extractWorkerJobUsageForOutbox,
  findDeviceByPrincipalId,
  findEngineWorkerJobByDispatchKey,
  buildOrchestratorStatusProjection,
  flushPendingWorkerBudgetOutbox,
  flushOrchestratorPostCommitOutbox,
  OrchestratorWakeupCoordinator,
  type WakeupDecisionOutcome,
  freezeQueuedWorkerJobsForRun,
  getHubProject,
  getHubProjectByPath,
  getHubSettings,
  getLatestWorkerWipArtifact,
  getProjectWorkspaceDbId,
  getRunBudgetSnapshot,
  getWorkerAttemptObservationSnapshot,
  getWorkerJob,
  grantProjectRole,
  isGitRepoDir,
  isHubGlobalAdmin,
  isJobBoundToWorkspace,
  isPrincipalActive,
  isWorkerJobCommitInProgress,
  isWorkerJobWipPullLockAlive,
  issueOrchestratorPrincipal,
  issueScopedToken,
  issueUserPrincipalToken,
  landVerifiedIncrementalBundle,
  LarkCliImAdapter,
  listAllWorkerJobsForRun,
  listGlobalSkills,
  listHubAuditEvents,
  listHubDevices,
  recoverAllLegacyV12LocalReservations,
  listHubPrincipals,
  listHubProjects,
  listHubUsers,
  listHubWorkers,
  getHubWorker,
  type NodePlacement,
  cancelUnanchoredEngineWorkerJob,
  enqueueOrchestratorOutboxInTx,
  requeueUnstartedLeasedJobForQuestionInTx,
  verifyHubAuditChain,
  listImBindings,
  listImTaskRoutes,
  listLarkCliProfiles,
  listLockedCliTools,
  listPasskeyCredentials,
  listProjectMemories,
  listTrustedMcpServers,
  listUnreconciledEngineRunKeys,
  listWorkerJobProgress,
  listWorkerJobs,
  loadTrustedAcpAgentSpecs,
  markWorkerJobHandoffCommitPending,
  markWorkerJobWritebackConflict,
  markWorkerJobWritebackPending,
  markWorkerJobWritebackPostCommitConflict,
  markWorkerJobWritebackProjectRecorded,
  markWorkerJobWritebackRolledBack,
  settleInterruptedWorkerJobsBudget,
  migrateDatabase,
  ModelCircuitBreaker,
  openHubDatabase,
  openTekonDatabase,
  parseWriteScopeJsonStrict,
  prevalidateHandoffSubmission,
  probeAcpAgent,
  probeLarkCliStatus,
  readGitRefOid,
  readToolsLock,
  readWorkerJobAttempt,
  rebindHubProjectPath,
  recommendModelsGroupedByRole,
  consumeWorkerJobWipPullLockWithAudit,
  reconcileImmediateWipPullOutcome,
  reconcileNotificationLinkMismatch,
  reconcileStaleWipPullLock,
  releaseProjectNodeWipPullLockVerified,
  reconcileWorkerJobHandoffFromProjectDb,
  redactSecrets,
  refreshHubProjectStatus,
  registerPushSubscription,
  releaseRemoteWritebackLock,
  releaseRunBudgetReservation,
  releaseWorkerBudgetReservationChecked,
  releaseWorkerJobWipPullLock,
  removeGlobalSkill,
  removeHubProject,
  removeLockedCliTool,
  removeProjectMemory,
  removeTrustedMcpServer,
  renameHubProject,
  reserveRunBudgetSlot,
  resolveLarkProfile,
  resolveTerminalWorkerJobOutboxUsage,
  resumeHubWorker,
  resumeOrReconcileWorkerJob,
  revokeHubDevice,
  revokeHubPrincipal,
  revokeHubWorker,
  revokeProjectRole,
  routeToWorker,
  sanitizeWorkerCompletionResult,
  sweepExpiredWorkerLeases,
  sweepOrphanedProjectWritebackLocks,
  togglePinProjectMemory,
  toPublicWorkerJobView,
  unbindImAccount,
  unfreezeQueuedWorkerJobsForRun,
  unregisterPushSubscription,
  verifyAllJobAttemptsBudgetSettledReadOnly,
  checkCompletionUsagePricingMismatch,
  collectFreezeEpochReblockCandidates,
  getWorkerReassignIntentStatus,
  hasInvalidPricingIdentity,
  markWorkerJobWipPullPendingReconcile,
  registerAbandonedLocalWipPullLock,
  resolveEffectivePricingIdentity,
  updateHubSettings,
  updateWorkerJobWipPullOids,
  verifyAndLandIncrementalBundle,
  verifyExportedRunBundle,
  verifyIncrementalBundleInIsolation,
  verifyLandedCommitPackIntegrity,
  verifyStepUpAssertion,
  verifyWorkerJobArtifactRefs,
  verifyWritebackBundleArtifact,
  TekonDomainError,
  withProjectLifecycleLock,
  withRepoWritebackLock,
  type AgentDiscoveryRegistry,
  type ArtifactDescriptor,
  type CliToolPackageManager,
  resolveBoundImPrincipal,
  type DeviceSurface,
  type ImCommandResponse,
  type HubPrincipal,
  type HubProjectRecord,
  type HubRbacRole,
  type HubSettings,
  type ImChannelKind,
  type ImCommandExecutor,
  type ImStatusCardPayload,
  type PlacementHubBridge,
  type PrincipalScope,
  type ProjectMemoryCategory,
  type ProviderAdapterResolver,
  type ReconcileHandoffOutcome,
  type TekonDatabase,
  type WorkerJobRecord,
  type WorkerJobStatus,
} from '@tekon/core';

import { createApiCaller, type ApiCaller } from './api/root.js';
import { ApiError } from './api/errors.js';
import { dispatchSession, openQuestions, sendSessionMessage, sessionLink, taskView } from './orchestrator-session.js';
import { sessionMessageInput } from '../shared/workbench-contract.js';

export interface CreateHubManagerOptions {
  defaultProjectRoot: string;
  env?: NodeJS.ProcessEnv;
  userHome?: string;
  publicBaseUrl?: string;
  /** Optional custom fetch injected for deterministic Web Push dispatch tests. */
  pushFetchFn?: typeof fetch;
  /** Optional hook invoked inside `deliverSingleBudgetNotification` for deterministic delivery & failure-retry testing. */
  onBudgetNotificationDelivered?: (info: {
    projectId: string;
    runId: string;
    sessionEventSeq: number | null;
  }) => Promise<void> | void;
  /** Optional hook invoked right before opening a project SQLite DB (deterministic TOCTOU testing). */
  onBeforeOpenProjectDb?: (dbPath: string) => void;
  workbenchDiscovery?: AgentDiscoveryRegistry;
  workbenchResolver?: ProviderAdapterResolver;
}

export interface HubManager {
  readonly hubDb: TekonDatabase;
  readonly circuitBreaker: ModelCircuitBreaker;
  readonly defaultProjectId: string;
  readonly userHome?: string;
  setServerOrigin(origin: string): void;
  getProjectApi(projectId?: string): Promise<ApiCaller>;
  getInitializedProjectApi(projectId?: string): Promise<ApiCaller>;
  /** Returns an already-mounted ApiCaller without mounting or starting any project runtime. */
  getMountedProjectApi(projectId?: string): ApiCaller | null;
  sweepOrchestratorQuestionsAndOutboxStep(): Promise<void>;
  triggerOrchestratorWakeup(
    projectId: string,
    runId: string,
    reason?: string,
  ): Promise<WakeupDecisionOutcome>;
  getProjectFingerprint(projectId: string): string | null;
  isProjectStillValid(projectId: string, expectedFingerprint: string | null): boolean;
  registerSseStream(principalId: string, response: ServerResponse): () => void;
  closePrincipalStreams(principalId: string): void;
  submitWorkerHandoffBeforeComplete(
    job: WorkerJobRecord,
    result: Record<string, unknown>,
    commitKey?: string,
  ): Promise<void>;
  reconcileWorkerJobHandoff(
    job: WorkerJobRecord,
    actor?: HubPrincipal,
  ): Promise<ReconcileHandoffOutcome>;
  reconcilePendingHandoffsStep(batchSize?: number): Promise<{ scanned: number; reconciled: number }>;
  reconcileWritebackCrashStep(batchSize?: number): Promise<{ scanned: number; reconciled: number }>;
  flushPendingBudgetOutboxStep(limit?: number): Promise<{ processed: number; settled: number; failed: number }>;
  reconcileOrphanBudgetReservationsStep(staleMs?: number): Promise<{ released: number; enqueued: number }>;
  flushPendingBudgetNotificationsStep(): Promise<void>;
  sweepOrphanedWritebackLocksStep(): Promise<{ releasedNodeLocks: number; releasedHandoffLocks: number }>;
  sweepCancelledRunWorkerJobsStep(): Promise<void>;
  onRunCancelled(projectId: string, runId: string, actor?: HubPrincipal): void;
  notifyRunWorkerJobEvent(projectId: string, runId: string): Promise<void>;
  landWorkerWritebackAndComplete(input: {
    job: WorkerJobRecord;
    workerId: string;
    principalId: string;
    leaseId: string;
    executionToken?: string | null;
    result: Record<string, unknown>;
  }): Promise<{ job: WorkerJobRecord; reconciled?: boolean }>;
  assertClaimAllowedByProjectAndBudget(job: WorkerJobRecord): Promise<void>;
  settleRemoteBudgetOnComplete(
    job: WorkerJobRecord,
    result: Record<string, unknown> | undefined,
    status: 'completed' | 'failed',
  ): Promise<void>;
  dispatchHubProcedure(input: {
    path: string;
    rawInput: unknown;
    principal: HubPrincipal;
    /** Server-derived trusted origin (NEVER client-supplied!) used for WebAuthn RP ID / Origin & pairing links. */
    serverOrigin?: string;
    /** Active project ID from request context (for step-up project binding). */
    projectId?: string;
    hasValidStepUp?: boolean;
    surface?: DeviceSurface;
    deviceId?: string | null;
  }): Promise<unknown> | null;
  close(): Promise<void>;
}

const HUB_NAMESPACES = new Set([
  'hub',
  'token',
  'orchestratorAdmin',
  'orchestratorSession',
  'tool',
  'failover',
  'device',
  'push',
  'inbox',
  'im',
  'worker',
  'acp',
  'sandbox',
  'user',
  'memory',
  'eval',
  'retention',
  'export',
]);

export function isHubLevelProcedure(path: string): boolean {
  const ns = path.split('.')[0] ?? '';
  return HUB_NAMESPACES.has(ns);
}

function mapHubError(err: unknown): never {
  if (err instanceof ApiError) throw err;
  if (err instanceof TekonDomainError) {
    const code =
      err.httpStatus === 401
        ? 'UNAUTHORIZED'
        : err.httpStatus === 403
          ? 'FORBIDDEN'
          : err.httpStatus === 404
            ? 'NOT_FOUND'
            : err.httpStatus === 409
              ? 'CONFLICT'
              : err.httpStatus === 422
                ? 'UNPROCESSABLE_ENTITY'
                : err.httpStatus >= 500
                  ? 'INTERNAL_ERROR'
                  : 'BAD_REQUEST';
    throw new ApiError(code, err.message);
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (
    msg.startsWith('PROJECT_NOT_FOUND') ||
    msg.startsWith('PRINCIPAL_NOT_FOUND') ||
    msg.startsWith('DEVICE_NOT_FOUND') ||
    msg.startsWith('IM_BINDING_NOT_FOUND') ||
    msg.startsWith('STEP_UP_CREDENTIAL_NOT_FOUND') ||
    msg.startsWith('WORKER_NOT_FOUND') ||
    msg.startsWith('WORKER_JOB_NOT_FOUND') ||
    msg.startsWith('WORKER_WIP_NOT_FOUND') ||
    msg.startsWith('USER_NOT_FOUND') ||
    msg.startsWith('MEMORY_NOT_FOUND') ||
    msg.startsWith('RUN_NOT_FOUND') ||
    msg.startsWith('ACP_SPEC_NOT_FOUND')
  ) {
    throw new ApiError('NOT_FOUND', msg);
  }
  if (
    msg.startsWith('TOKEN_ESCALATION_DENIED') ||
    msg.startsWith('SCOPE_DENIED') ||
    msg.startsWith('OWNER_SESSION_REQUIRED') ||
    msg.startsWith('HUB_OWNER_REQUIRED') ||
    msg.startsWith('PROJECT_ACCESS_DENIED') ||
    msg.startsWith('IM_OWNER_BINDING_FORBIDDEN') ||
    msg.startsWith('IM_HIGH_RISK_FORBIDDEN') ||
    msg.startsWith('STEP_UP_') ||
    msg.startsWith('LAST_OWNER_PROTECTED') ||
    msg.startsWith('FORBIDDEN:')
  ) {
    throw new ApiError('FORBIDDEN', msg);
  }
  if (
    msg.startsWith('WRITEBACK_') ||
    msg.startsWith('ARTIFACT_INTEGRITY_FAILED') ||
    msg.startsWith('ARTIFACT_DESCRIPTOR_MISMATCH')
  ) {
    throw new ApiError('UNPROCESSABLE_ENTITY', msg);
  }
  if (
    msg.startsWith('PROJECT_EXISTS') ||
    msg.startsWith('USER_EXISTS') ||
    msg.startsWith('REPO_MISMATCH') ||
    msg.startsWith('PROJECT_REPO_MISMATCH') ||
    msg.startsWith('PROJECT_FINGERPRINT_MISSING') ||
    msg.startsWith('PUSH_ENDPOINT_CONFLICT') ||
    msg.startsWith('WORKER_LEASE_LOST') ||
    msg.startsWith('WORKER_ENROLL_USED') ||
    msg.startsWith('WORKER_JOB_NOT_INTERRUPTED') ||
    msg.startsWith('WORKER_JOB_STATE_INVALID') ||
    msg.startsWith('WORKER_PIN_BLOCKED') ||
    msg.startsWith('WORKER_JOB_COMMIT_PENDING') ||
    msg.startsWith('WORKER_JOB_CANCELLED') ||
    msg.startsWith('RUN_BUDGET_EXCEEDED') ||
    msg.startsWith('HANDOFF_RECONCILE_UNKNOWN')
  ) {
    throw new ApiError('CONFLICT', msg);
  }
  if (msg.startsWith('PASSKEY_TRUST_REQUIRED')) {
    throw new ApiError('FORBIDDEN', msg);
  }
  throw new ApiError('BAD_REQUEST', msg);
}

function toAuditActor(p: HubPrincipal): { principalId: string; principalKind: string } {
  return { principalId: p.id, principalKind: p.kind };
}

export async function createHubManager(
  options: CreateHubManagerOptions,
): Promise<HubManager> {
  const defaultRoot = resolve(options.defaultProjectRoot);
  // Prevent unit/integration tests from polluting the real user's ~/.tekon/hub/hub.sqlite!
  const isTestEnv =
    process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
  const userHome =
    options.userHome ??
    options.env?.TEKON_HOME_OVERRIDE ??
    (isTestEnv ? join(defaultRoot, '.tekon', '.hub-test-home') : undefined);
  const hubDb = openHubDatabase({ userHome });
  const circuitBreaker = new ModelCircuitBreaker();
  const projectApis = new Map<string, ApiCaller>();
  const pendingMounts = new Map<string, Promise<ApiCaller>>();
  const projectRootsById = new Map<string, string>();
  const activeSseByPrincipal = new Map<string, Set<ServerResponse>>();
  const hasExplicitEnvLarkProfile =
    options.env?.TEKON_LARK_PROFILE !== undefined || process.env.TEKON_LARK_PROFILE !== undefined;
  const initialSavedSettings = getHubSettings(hubDb);
  let rawLarkProfile: string | undefined = hasExplicitEnvLarkProfile
    ? (options.env?.TEKON_LARK_PROFILE ?? process.env.TEKON_LARK_PROFILE)
    : initialSavedSettings.larkProfile;
  let larkProfileSource: 'env' | 'settings' | 'default' = hasExplicitEnvLarkProfile
    ? 'env'
    : initialSavedSettings.larkProfile || initialSavedSettings.larkProfileError
      ? 'settings'
      : 'default';
  let larkProfile: string | undefined;
  let larkProfileError: Error | null = null;
  if (!hasExplicitEnvLarkProfile && initialSavedSettings.larkProfileError) {
    // MF-04: Corrupted persisted larkProfile MUST fail closed — NEVER fall back to default bot!
    larkProfileError = new Error(initialSavedSettings.larkProfileError);
  } else {
    try {
      larkProfile = resolveLarkProfile(rawLarkProfile, {});
    } catch (err) {
      larkProfileError = err instanceof Error ? err : new Error(String(err));
    }
  }
  let larkAdapter: LarkCliImAdapter | null = larkProfileError
    ? null
    : new LarkCliImAdapter({ profile: larkProfile ?? '' });
  let activeLarkHandlers: Parameters<LarkCliImAdapter['start']>[0] | null = null;
  let larkConfigGen = 0;
  let larkOpChain: Promise<void> = Promise.resolve();
  const runLarkOp = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = larkOpChain.then(fn, fn);
    larkOpChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const buildImConfigView = () => {
    const saved = getHubSettings(hubDb);
    return {
      profile: saved.larkProfile ?? null,
      autoStart: saved.larkAutoStart,
      effectiveProfile: larkProfileError ? null : (larkProfile ?? null),
      profileSource: larkProfileSource,
    };
  };
  const applyLarkProfileChange = async (
    nextProfile: string | undefined,
  ): Promise<{ restarted: boolean; restartError: string | null }> => {
    const prevProfile = larkProfile;
    const hadErr = Boolean(larkProfileError);

    if (!hadErr && prevProfile === nextProfile && larkAdapter) {
      larkProfileSource = nextProfile ? 'settings' : 'default';
      return { restarted: false, restartError: null };
    }
    // MF-R2-02: Detach old adapter & stop it BEFORE publishing new profile/adapter so NO outbound
    // send or notification can ever cross-fire through the dying old bot during hot-switch!
    const prevAdapter = larkAdapter;
    const wasRunning = Boolean(prevAdapter?.status().running);
    larkConfigGen += 1;
    larkAdapter = null;
    if (prevAdapter) {
      await prevAdapter.stop();
    }
    // Atomically publish new (gen, profile, error, source, adapter) tuple after old bot is fully stopped!
    larkConfigGen += 1;
    rawLarkProfile = nextProfile;
    larkProfile = nextProfile;
    larkProfileError = null;
    larkProfileSource = nextProfile ? 'settings' : 'default';
    larkAdapter = new LarkCliImAdapter({ profile: nextProfile ?? '' });
    if (wasRunning && activeLarkHandlers) {
      try {
        await larkAdapter.start(activeLarkHandlers);
        return { restarted: true, restartError: null };
      } catch (err) {
        return {
          restarted: false,
          restartError: err instanceof Error ? err.message : String(err),
        };
      }
    }
    return { restarted: false, restartError: null };
  };
  // MF-01: Single serialized writer shared by BOTH `im.updateConfig` and `hub.updateSettings`!
  const updateSerializedHubAndLarkConfig = (
    patch: Partial<HubSettings>,
    hasExplicitProfileChange: boolean,
    actor: HubPrincipal,
  ): Promise<{
    settings: HubSettings;
    restarted: boolean;
    restartError: string | null;
    probeTarget: { rawProfile: string | undefined; errMsg: string | null };
  }> =>
    runLarkOp(async () => {
      const settings = updateHubSettings(hubDb, patch, actor);
      const switchRes = hasExplicitProfileChange
        ? await applyLarkProfileChange(settings.larkProfile)
        : { restarted: false, restartError: null };
      return {
        settings,
        restarted: switchRes.restarted,
        restartError: switchRes.restartError,
        probeTarget: {
          rawProfile: larkProfileError ? rawLarkProfile : (larkProfile ?? ''),
          errMsg: larkProfileError?.message ?? null,
        },
      };
    });
  const busUnsubs: Array<() => void> = [];
  const lastNotifiedState = new Map<string, string>();
  async function reconcileWorkerJobHandoffInternal(
    job: WorkerJobRecord,
    actor?: HubPrincipal,
  ): Promise<ReconcileHandoffOutcome> {
    if (job.jobKind !== 'handoff_claim' || !job.requestId) {
      return { outcome: 'not_committed' };
    }
    let extTask:
      | {
          status?: string;
          idempotencyKey?: string | null;
          summary?: string | null;
        }
      | null = null;
    let projectApi: ApiCaller | null = null;
    try {
      const api = await resolveInitializedProjectApi(job.projectId);
      projectApi = api;
      const hoRes = (await api.handoff.get({ runId: job.runId })) as {
        tasks?: Array<{
          requestId?: string;
          status?: string;
          idempotencyKey?: string | null;
          summary?: string | null;
        }>;
      };
      extTask = hoRes.tasks?.find((t) => t.requestId === job.requestId) ?? null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        outcome: 'unknown',
        reason: `无法连接项目库校验交接状态 (${msg})`,
      };
    }

    // Active recovery for BOTH:
    // (a) normal handoffs paused in `submitted` with matching idempotencyKey (lease expired), AND
    // (b) already-`completed` external_tasks whose workbench artifact/node progression was interrupted
    //     while the workflow is STILL paused on `awaiting_external` for THIS node!
    const expectedKey = job.handoffCommitKey || `wjob:${job.id}:attempt:${job.attempt}`;
    const leaseExpired = !job.leaseExpiresAt || job.leaseExpiresAt <= new Date().toISOString();
    const needsWorkbenchReplayForCompleted = (() => {
      if (extTask?.status !== 'completed' || extTask.idempotencyKey !== expectedKey || !projectApi) {
        return false;
      }
      const wfNow = projectApi.db
        .prepare('select status, pause_reason, current_node_id from workflow_instances where id = ?')
        .get(job.runId) as { status: string; pause_reason: string | null; current_node_id: string | null } | undefined;
      return wfNow?.pause_reason === 'awaiting_external' && wfNow.current_node_id === job.nodeId;
    })();
    if (
      ((extTask?.status === 'submitted' && extTask.idempotencyKey === expectedKey && leaseExpired) ||
        needsWorkbenchReplayForCompleted) &&
      projectApi &&
      job.internalHandoffToken &&
      job.handoffCommitResultJson
    ) {
      try {
        const frozenResult = JSON.parse(job.handoffCommitResultJson) as Record<string, unknown>;
        const summary = typeof frozenResult.summary === 'string' ? frozenResult.summary.trim() : '';
        if (summary) {
          const verifiedArtifacts = verifyWorkerJobArtifactRefs(hubDb, job, frozenResult.artifactIds);
          const evidenceFiles = verifiedArtifacts
            .filter(({ record }) => record.kind !== 'git_bundle')
            .map(({ record, bytes }) => ({
              title: record.filename,
              filename: record.filename,
              mimeType: record.mimeType,
              base64: bytes.toString('base64'),
            }));
          await projectApi.handoff.submit({
            runId: job.runId,
            requestId: job.requestId,
            handoffToken: job.internalHandoffToken,
            idempotencyKey: expectedKey,
            summary,
            documentContent:
              typeof frozenResult.documentContent === 'string'
                ? frozenResult.documentContent
                : undefined,
            executorIdentity:
              typeof frozenResult.executorIdentity === 'string' && frozenResult.executorIdentity.trim()
                ? frozenResult.executorIdentity.trim()
                : `worker:${job.assignedWorkerId ?? 'remote'}`,
            evidenceFiles,
          });
          const refreshed = (await projectApi.handoff.get({ runId: job.runId })) as {
            tasks?: Array<{
              requestId?: string;
              status?: string;
              idempotencyKey?: string | null;
              summary?: string | null;
            }>;
          };
          extTask = refreshed.tasks?.find((t) => t.requestId === job.requestId) ?? extTask;
        }
      } catch (replayErr) {
        return {
          outcome: 'unknown',
          reason: `重放交接恢复失败 (${replayErr instanceof Error ? replayErr.message : String(replayErr)})`,
        };
      }
    }

    // Delegate exact three-state decision + CAS write to shared Core function!
    const finalAwaitingExternal = (() => {
      if (!projectApi) return false;
      const wfNow = projectApi.db
        .prepare('select status, pause_reason, current_node_id from workflow_instances where id = ?')
        .get(job.runId) as { status: string; pause_reason: string | null; current_node_id: string | null } | undefined;
      return (
        wfNow?.status === 'paused' &&
        wfNow.pause_reason === 'awaiting_external' &&
        wfNow.current_node_id === job.nodeId
      );
    })();
    const rec = reconcileWorkerJobHandoffFromProjectDb(hubDb, job, {
      actor,
      readExternalTask: () =>
        extTask ? { ...extTask, workbenchStillAwaitingExternal: finalAwaitingExternal } : null,
    });
    if (rec.outcome === 'committed' && job.payload.standaloneManual !== true) {
      await flushPendingBudgetOutboxInternal(10);
    }
    return rec;
  }

  // P1-10: Rotating cursor so stuck/unreconcilable records at the front NEVER starve later pending records!
  let lastReconcileCursorId = '';
  async function reconcilePendingHandoffsStepInternal(
    batchSize = 10,
  ): Promise<{ scanned: number; reconciled: number }> {
    const limit = Math.max(1, Math.min(50, batchSize));
    const nowIso = new Date().toISOString();
    // Cover ALL non-writeback handoff_commit_state='pending' jobs including expired `running` leases,
    // strictly isolating conflict/post_commit_conflict writeback states!
    const whereClause = `
      job_kind = 'handoff_claim'
      and handoff_commit_state = 'pending'
      and (writeback_commit_state is null or writeback_commit_state not in ('pending', 'project_recorded', 'conflict', 'post_commit_conflict'))
      and status in ('running', 'interrupted', 'failed', 'cancelled', 'needs_worker_attention')
      and (status != 'running' or lease_expires_at is null or lease_expires_at <= ?)
    `;
    let rows = hubDb
      .prepare(
        `select id from hub_worker_jobs
         where ${whereClause}
           and id > ?
         order by id asc
         limit ?`,
      )
      .all(nowIso, lastReconcileCursorId, limit) as Array<{ id: string }>;

    if (rows.length === 0 && lastReconcileCursorId !== '') {
      lastReconcileCursorId = '';
      rows = hubDb
        .prepare(
          `select id from hub_worker_jobs
           where ${whereClause}
           order by id asc
           limit ?`,
        )
        .all(nowIso, limit) as Array<{ id: string }>;
    }

    let reconciled = 0;
    let enqueuedOutbox = false;
    for (const row of rows) {
      lastReconcileCursorId = row.id;
      const j = getWorkerJob(hubDb, row.id);
      if (!j) continue;
      const res = await reconcileWorkerJobHandoffInternal(j);
      if (res.outcome === 'committed') {
        reconciled += 1;
      } else if (res.outcome === 'not_committed' && j.status === 'running') {
        // Expired `running` job whose P1-A handoff was never committed -> cleanly clear pending,
        // mark interrupted, AND atomically enqueue durable budget settlement outbox inside same tx!
        const ts = new Date().toISOString();
        const tx = hubDb.transaction(() => {
          const r = hubDb
            .prepare(
              `update hub_worker_jobs
               set status = 'interrupted', handoff_commit_state = null,
                   error_message = 'HANDOFF_COMMIT_INTERRUPTED: 租约过期且项目库未见交接提交，已回滚至 interrupted。',
                   updated_at = ?
               where id = ? and attempt = ? and status = 'running' and handoff_commit_state = 'pending'`,
            )
            .run(ts, j.id, j.attempt);
          if (r.changes === 1) {
            if (j.assignedWorkerId) {
              hubDb
                .prepare(`update hub_workers set active_jobs = max(0, active_jobs - 1), updated_at = ? where id = ?`)
                .run(ts, j.assignedWorkerId);
            }
            if (j.payload.standaloneManual !== true) {
              let parsedResObj: Record<string, unknown> | null = null;
              if (j.handoffCommitResultJson) {
                try {
                  const parsed = JSON.parse(j.handoffCommitResultJson);
                  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    parsedResObj = parsed as Record<string, unknown>;
                  }
                } catch {
                  parsedResObj = null;
                }
              }
              const resolvedOutbox = resolveTerminalWorkerJobOutboxUsage(j, parsedResObj, {
                defaultInterruptUnknown: true,
              });
              enqueueWorkerBudgetSettlementInTx(hubDb, {
                idempotencyKey: `worker_job:${j.id}:${j.attempt}:inv1`,
                projectId: j.projectId,
                runId: j.runId,
                jobId: j.id,
                attempt: j.attempt,
                invocationId: 'inv1',
                reservationId: `wres:${j.id}:a${j.attempt}:inv1`,
                source: 'worker_job',
                attemptUnits: 1,
                usage: resolvedOutbox.usage,
                unknownReason: resolvedOutbox.unknownReason,
                nowIso: ts,
              });
              enqueuedOutbox = true;
            }
          }
          return r.changes;
        });
        const changed = tx.immediate();
        if (changed === 1) reconciled += 1;
      }
    }
    if (enqueuedOutbox) {
      await flushPendingBudgetOutboxInternal(10);
    }
    if (rows.length < limit) {
      lastReconcileCursorId = '';
    }
    return { scanned: rows.length, reconciled };
  }

  /**
   * Shared canonical Fact 4 completion result builder used by BOTH normal writeback landing
   * AND crash recovery so both paths produce 100% equivalent sanitized results and never
   * fabricate zero-byte descriptors!
   */
  function buildCanonicalWritebackCompletionResult(input: {
    baseResult: Record<string, unknown>;
    artifactId?: string;
    artifactSha256: string;
    artifactSizeBytes: number;
    baseCommit: string;
    headCommit: string;
    branch: string;
    ref: string;
    commitCount?: number;
    changedPaths?: string[];
  }): Record<string, unknown> {
    if (!Number.isInteger(input.artifactSizeBytes) || input.artifactSizeBytes <= 0) {
      throw new Error(
        `WRITEBACK_RECOVERY_INCOMPLETE: 缺少可证明的回写 Bundle 体积 (${String(input.artifactSizeBytes)})，拒绝合成零字节描述符。`,
      );
    }
    const candidate: Record<string, unknown> = {
      ...input.baseResult,
      writeback: {
        mode: 'bundle',
        ...(input.artifactId ? { artifactId: input.artifactId } : {}),
        baseCommit: input.baseCommit,
        headCommit: input.headCommit,
        branch: input.branch,
        ref: input.ref,
        ...(typeof input.commitCount === 'number' ? { commitCount: input.commitCount } : {}),
        ...(Array.isArray(input.changedPaths) ? { changedPaths: input.changedPaths } : {}),
        descriptor: {
          kind: 'git_bundle',
          sha256: input.artifactSha256,
          sizeBytes: input.artifactSizeBytes,
          location: { type: 'git_ref', ref: input.ref, commit: input.headCommit },
        },
      },
    };
    const sanitized = sanitizeWorkerCompletionResult(candidate);
    if (!sanitized) {
      throw new Error('WRITEBACK_RECOVERY_INCOMPLETE: 无法构造合法的规范回写结果。');
    }
    return sanitized;
  }

  function resolveGitOidSync(repoPath: string, ref = 'HEAD'): string | null {
    try {
      const out = execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
        cwd: repoPath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      return /^[0-9a-f]{40}$/iu.test(out) ? out.toLowerCase() : null;
    } catch {
      return null;
    }
  }

  function resolveWritebackBranchName(job: WorkerJobRecord): string {
    const isStandalone = job.payload.standaloneManual === true;
    if (isStandalone) {
      return `tekon/manual/${job.runId}/${job.nodeId}`;
    }
    if (job.managedBy === 'engine') {
      return buildGenerationBranchName(
        job.runId,
        job.nodeId,
        job.writebackAttemptGeneration ?? 1,
      );
    }
    return `tekon/${job.runId}/${job.nodeId}`;
  }

  async function notifyRunWorkerJobEventInternal(
    projectId: string,
    runId: string,
  ): Promise<void> {
    if (!projectId || !runId) return;
    let caller = projectApis.get(projectId);
    if (!caller) {
      // Cold-cache mount without auto-init so CLI/background approvals never lose wakeup (closes C-MF-11!)
      try {
        caller = await resolveInitializedProjectApi(projectId);
      } catch {
        return;
      }
    }
    if (!caller || typeof caller.notifyWorkerJobEvent !== 'function') return;
    try {
      await caller.notifyWorkerJobEvent(runId);
    } catch (wakeErr) {
      appendHubAuditEvent(hubDb, {
        type: 'hub.worker.run_notify_failed',
        principalId: null,
        principalKind: null,
        projectId,
        payload: {
          runId,
          error: wakeErr instanceof Error ? wakeErr.message : String(wakeErr),
        },
      });
    }
  }

  function createPlacementBridgeForProject(
    projectId: string,
    projDb: TekonDatabase,
  ): PlacementHubBridge {
    const workspaceDbId = getProjectWorkspaceDbId(projDb);
    const ownerActor = createOwnerLocalPrincipal();
    return {
      projectId,
      workspaceDbId,
      routeWorker(req) {
        return routeToWorker(hubDb, req);
      },
      getWorkerTrustZone(workerId) {
        return getHubWorker(hubDb, workerId)?.trustZone ?? null;
      },
      enqueueEngineJob(input) {
        return enqueueEngineWorkerJob(hubDb, {
          projectId: input.projectId,
          workspaceDbId: input.workspaceDbId,
          runId: input.runId,
          nodeId: input.nodeId,
          attemptGeneration: input.attemptGeneration,
          expectedRunExecutionEpoch: input.expectedRunExecutionEpoch,
          driver: input.driver ?? null,
          targetWorkerId: input.targetWorkerId ?? null,
          placement: input.placement,
          requiresCapabilities: input.requiresCapabilities,
          requiresWrite: input.requiresWrite,
          targetOs: input.targetOs ?? null,
          crossBoundaryApproved: input.crossBoundaryApproved,
          approvedWorkerId: input.approvedWorkerId ?? null,
          queueTtlMs: input.queueTtlMs ?? undefined,
          noProgressTimeoutMs: input.noProgressTimeoutMs ?? undefined,
          writebackRequired: input.writebackRequired,
          writebackSourceCommit: input.writebackSourceCommit ?? null,
          writebackWriteScope: input.writebackWriteScope,
          verifiedWriteScopeSha256: input.verifiedWriteScopeSha256 ?? null,
          payload: input.payload,
          actor: input.actor ?? ownerActor,
        });
      },
      findEngineJobByDispatchKey(dispatchKey) {
        return findEngineWorkerJobByDispatchKey(hubDb, dispatchKey);
      },
      commitEngineJobAnchor(input) {
        return commitEngineWorkerJobAnchor(hubDb, input);
      },
      cancelUnanchoredEngineJob(input) {
        return cancelUnanchoredEngineWorkerJob(hubDb, {
          jobId: input.jobId,
          attempt: input.attempt,
          reason: input.reason,
        });
      },
      getWorkerJob(jobId) {
        return getWorkerJob(hubDb, jobId);
      },
      getWorkerAttempt(jobId, attempt) {
        const att = readWorkerJobAttempt(hubDb, jobId, attempt);
        if (!att) return null;
        return {
          requiresApproval: Number(att.requires_approval ?? 0) === 1,
          stopRequestedGeneration: att.stop_requested_generation,
          stopExitVerified: Number(att.stop_exit_verified ?? 0) === 1,
          operatorExitAckedAt: att.operator_exit_acked_at,
          diagnosticCode: (att as { diagnostic_code?: string | null }).diagnostic_code ?? null,
        };
      },
      listWorkerJobsForRun(pId, rId) {
        // Unbounded project-bound job scan for this workspace+run (closes A-MF-19 / B-MF-15 / C-MF-14!)
        return listAllWorkerJobsForRun(hubDb, pId, rId, { workspaceDbId });
      },
      freezeQueuedJobsForRun(input) {
        return freezeQueuedWorkerJobsForRun(hubDb, {
          ...input,
          workspaceDbId,
        });
      },
      unfreezeQueuedJobsForRun(input) {
        return unfreezeQueuedWorkerJobsForRun(hubDb, {
          ...input,
          workspaceDbId,
        });
      },
      cancelJobsForRun(input) {
        return cancelWorkerJobsForRun(hubDb, {
          projectId: input.projectId,
          runId: input.runId,
          actor: ownerActor,
          initiatedBy: input.initiatedBy,
          cancelSource: input.cancelSource,
          stopGeneration: input.stopGeneration,
          workspaceDbId,
          reason: input.reason,
        });
      },
      async flushOutboxForRun(pId, rId) {
        // Targeted unbounded flush for this exact (projectId, runId) (closes A-MF-19 / B-MF-15 / C-MF-14!)
        await flushPendingWorkerBudgetOutbox(hubDb, {
          onSettled: onWorkerBudgetSettled,
          projectId: pId,
          runId: rId,
          limit: 10_000,
          resolveProjectDb: async (targetProjId) => {
            const pApi = await resolveInitializedProjectApi(targetProjId);
            return {
              db: pApi.db,
              onTripped: async (trippedRunId, claimed) => {
                if (claimed) {
                  await deliverSingleBudgetNotification(
                    targetProjId,
                    pApi,
                    claimed.notif.runId,
                    claimed.notif.sessionEventSeq,
                    claimed.recordSessionEventSeq,
                    claimed.notif.id,
                  );
                } else {
                  await emitRemoteBudgetTrippedNotification(targetProjId, pApi, trippedRunId);
                }
              },
            };
          },
        });
      },
      verifyJobAttemptsBudgetSettled(jobId, opts) {
        return verifyAllJobAttemptsBudgetSettledReadOnly(hubDb, projDb, jobId, opts);
      },
    };
  }

  async function reconcileSingleWritebackJobInternal(
    job: WorkerJobRecord,
  ): Promise<{ outcome: 'landed' | 'rolled_back' | 'conflict' | 'active' | 'skipped'; job?: WorkerJobRecord }> {
    if (
      job.writebackCommitState !== 'pending' &&
      job.writebackCommitState !== 'project_recorded'
    ) {
      return { outcome: 'skipped' };
    }
    const nowIso = new Date().toISOString();
    // Only reconcile jobs whose active executor lease has expired (strict exclusion with active Fact 2!)
    if (job.leaseExpiresAt && job.leaseExpiresAt > nowIso) {
      return { outcome: 'active' };
    }
    const isStandalone = job.payload.standaloneManual === true;
    let verifiedRepoPath: string;
    try {
      verifiedRepoPath = assertRegisteredProjectRepoIdentity(hubDb, job.projectId, {
        requireInitializedDb: !isStandalone,
      }).repoPath;
    } catch {
      return { outcome: 'skipped' };
    }

    return withRepoWritebackLock(verifiedRepoPath, async () => {
      // Re-read fresh job & intent fields strictly INSIDE OS lock!
      const fresh = getWorkerJob(hubDb, job.id);
      if (
        !fresh ||
        fresh.attempt !== job.attempt ||
        (fresh.writebackCommitState !== 'pending' &&
          fresh.writebackCommitState !== 'project_recorded')
      ) {
        return { outcome: 'skipped' as const };
      }
      if (fresh.leaseExpiresAt && fresh.leaseExpiresAt > new Date().toISOString()) {
        return { outcome: 'active' as const };
      }
      const targetRef =
        fresh.writebackTargetRef || `refs/heads/${resolveWritebackBranchName(fresh)}`;
      const branchName = targetRef.replace(/^refs\/heads\//u, '');
      const expectedOld = fresh.writebackOldOid ?? '0000000000000000000000000000000000000000';
      const expectedNew = fresh.writebackNewOid;

      const actualOid = (await readGitRefOid(verifiedRepoPath, targetRef)) ??
        '0000000000000000000000000000000000000000';

      if (expectedNew && actualOid === expectedNew) {
        // R4-08: NEVER trust ref OID equality alone — re-prove commit reachability & pack integrity on disk!
        await verifyLandedCommitPackIntegrity(verifiedRepoPath, expectedNew, {
          baseOid: expectedOld !== '0000000000000000000000000000000000000000' ? expectedOld : null,
        });
        // Git ref landed & pack integrity verified! Replay Fact 3 if not yet project_recorded, then converge Fact 4!
        if (!isStandalone && fresh.writebackCommitState !== 'project_recorded') {
          const api = await resolveInitializedProjectApi(fresh.projectId);
          type Fact1HandoffPayload = {
            summary?: string;
            documentContent?: string;
            executorIdentity?: string;
            handoffCommitKey?: string;
            evidenceArtifactIds?: string[];
            canonicalResult?: { executorIdentity?: string };
          };
          let hoPayload: Fact1HandoffPayload | null = null;
          if (fresh.writebackHandoffPayloadJson) {
            try {
              hoPayload = JSON.parse(fresh.writebackHandoffPayloadJson) as Fact1HandoffPayload;
            } catch {
              hoPayload = null;
            }
          }
          const frozenExecIdentity =
            typeof hoPayload?.executorIdentity === 'string' && hoPayload.executorIdentity.trim()
              ? hoPayload.executorIdentity.trim()
              : typeof hoPayload?.canonicalResult?.executorIdentity === 'string' &&
                  hoPayload.canonicalResult.executorIdentity.trim()
                ? hoPayload.canonicalResult.executorIdentity.trim()
                : `worker:${fresh.assignedWorkerId ?? 'remote'}`;
          try {
            if (
              fresh.jobKind === 'handoff_claim' &&
              fresh.requestId &&
              fresh.internalHandoffToken
            ) {
              const evArtifacts = verifyWorkerJobArtifactRefs(
                hubDb,
                fresh,
                hoPayload?.evidenceArtifactIds ?? [],
              )
                .filter(({ record }) => record.kind !== 'git_bundle')
                .map(({ record, bytes }) => ({
                  title: record.filename,
                  filename: record.filename,
                  mimeType: record.mimeType,
                  base64: bytes.toString('base64'),
                }));
              await api.handoff.submit({
                runId: fresh.runId,
                requestId: fresh.requestId,
                handoffToken: fresh.internalHandoffToken,
                idempotencyKey:
                  hoPayload?.handoffCommitKey || `wjob:${fresh.id}:attempt:${fresh.attempt}`,
                summary:
                  hoPayload?.summary?.trim() ||
                  '远端代码回写已在故障恢复期间收敛落地。',
                documentContent: hoPayload?.documentContent,
                executorIdentity: frozenExecIdentity,
                evidenceFiles: evArtifacts,
                writebackCommit: {
                  jobId: fresh.id,
                  branchName,
                  baseCommitSha: fresh.writebackSourceCommit ?? expectedOld,
                  headCommitSha: expectedNew,
                  attemptGeneration: fresh.writebackAttemptGeneration ?? 1,
                },
              });
            } else if (fresh.jobKind === 'handoff_claim') {
              throw new Error(
                `WRITEBACK_RECOVERY_INCOMPLETE: handoff_claim 任务 '${fresh.id}' 缺少 requestId 或 internalHandoffToken，无法自动收敛交接状态。`,
              );
            } else {
              commitRemoteNodeWritebackAndHandoff(api.db, {
                runId: fresh.runId,
                nodeId: fresh.nodeId,
                branchName,
                baseCommitSha: fresh.writebackSourceCommit ?? expectedOld,
                headCommitSha: expectedNew,
                attemptGeneration: fresh.writebackAttemptGeneration ?? 1,
                jobId: fresh.id,
                handoff: null,
              });
            }
          } catch (fact3Err) {
            const errMsg = fact3Err instanceof Error ? fact3Err.message : String(fact3Err);
            let isDeterministicConflict =
              errMsg.startsWith('WRITEBACK_STALE_GENERATION') ||
              errMsg.startsWith('HANDOFF_IDEMPOTENCY_CONFLICT') ||
              errMsg.startsWith('HANDOFF_INVALID_STATE') ||
              errMsg.startsWith('HANDOFF_EXPIRED') ||
              errMsg.startsWith('NODE_NOT_FOUND') ||
              errMsg.startsWith('RUN_NOT_FOUND') ||
              errMsg.startsWith('WRITEBACK_RECOVERY_INCOMPLETE');
            // Also recognize unrecoverable missing project lock when Git ref ALREADY landed on newOid:
            // (a) node lock missing with ANY mismatched commit fact (branch_name, commit_sha, remote_base_sha, attempt_generation)
            // (b) handoff_claim with missing external_tasks row or missing handoff lock (even when node lock is still held by this job!)
            if (!isDeterministicConflict && errMsg.startsWith('WRITEBACK_LOCK_CONFLICT')) {
              try {
                const expectedBaseSha = fresh.writebackSourceCommit ?? expectedOld;
                const expectedGen = fresh.writebackAttemptGeneration ?? 1;
                const nCheck = api.db
                  .prepare(
                    `select pending_writeback_job_id, branch_name, commit_sha, remote_base_sha, attempt_generation
                     from nodes where id = ? and run_id = ?`,
                  )
                  .get(fresh.nodeId, fresh.runId) as
                  | {
                      pending_writeback_job_id: string | null;
                      branch_name: string | null;
                      commit_sha: string | null;
                      remote_base_sha: string | null;
                      attempt_generation: number | null;
                    }
                  | undefined;
                const nodeFactsMatch = Boolean(
                  nCheck &&
                    nCheck.branch_name === branchName &&
                    nCheck.commit_sha === expectedNew &&
                    nCheck.remote_base_sha === expectedBaseSha &&
                    Number(nCheck.attempt_generation ?? 1) === expectedGen,
                );
                if (!nCheck || (nCheck.pending_writeback_job_id === null && !nodeFactsMatch)) {
                  isDeterministicConflict = true;
                }
                if (!isDeterministicConflict && fresh.jobKind === 'handoff_claim') {
                  const extCheck = fresh.requestId
                    ? (api.db
                        .prepare(
                          `select status, pending_writeback_job_id
                           from external_tasks where run_id = ? and request_id = ?`,
                        )
                        .get(fresh.runId, fresh.requestId) as
                        | {
                            status: string;
                            pending_writeback_job_id: string | null;
                          }
                        | undefined)
                    : undefined;
                  if (
                    !extCheck ||
                    (extCheck.pending_writeback_job_id === null && extCheck.status !== 'completed') ||
                    (extCheck.pending_writeback_job_id === null &&
                      extCheck.status === 'completed' &&
                      !nodeFactsMatch)
                  ) {
                    isDeterministicConflict = true;
                  }
                }
              } catch {
                // treat DB read error as transient
              }
            }
            // DB-confirmed missing external_tasks row (`HANDOFF_NOT_FOUND`) on handoff_claim is also deterministic!
            if (
              !isDeterministicConflict &&
              errMsg.startsWith('HANDOFF_NOT_FOUND') &&
              fresh.jobKind === 'handoff_claim'
            ) {
              try {
                const extExists = fresh.requestId
                  ? api.db
                      .prepare(
                        'select 1 from external_tasks where run_id = ? and request_id = ? limit 1',
                      )
                      .get(fresh.runId, fresh.requestId)
                  : undefined;
                if (!extExists) {
                  isDeterministicConflict = true;
                }
              } catch {
                // DB read error stays transient
              }
            }
            if (!isDeterministicConflict) {
              throw fact3Err;
            }
            // Release ONLY this job's own project locks (preserving new-generation facts & other jobs' locks)
            try {
              const unlockTx = api.db.transaction(() => {
                api.db
                  .prepare(
                    `update nodes set pending_writeback_job_id = null, updated_at = ?
                     where id = ? and run_id = ? and pending_writeback_job_id = ?`,
                  )
                  .run(new Date().toISOString(), fresh.nodeId, fresh.runId, fresh.id);
                api.db
                  .prepare(
                    `update external_tasks set pending_writeback_job_id = null, updated_at = ?
                     where run_id = ? and pending_writeback_job_id = ?`,
                  )
                  .run(new Date().toISOString(), fresh.runId, fresh.id);
              });
              unlockTx.immediate();
            } catch {
              // ignore lock cleanup failure
            }
            // Reuse canonical `markWorkerJobWritebackPostCommitConflict` so `handoff_commit_state` is
            // cleared to null, frozen Fact 1 usage is preserved in budget outbox, and active_jobs is decremented!
            const safeReason = redactSecrets(errMsg).content.slice(0, 400);
            const conflictedJob = markWorkerJobWritebackPostCommitConflict(hubDb, {
              jobId: fresh.id,
              expectedAttempt: fresh.attempt,
              errorMessage: safeReason,
              allowFromPendingAfterProjectCommit: true,
            });
            if (conflictedJob) {
              await flushPendingBudgetOutboxInternal(10).catch(() => {});
              return { outcome: 'conflict' as const, job: conflictedJob };
            }
            return { outcome: 'skipped' as const };
          }
          const recorded = markWorkerJobWritebackProjectRecorded(hubDb, fresh.id, fresh.attempt);
          if (!recorded) {
            throw new Error(
              `WRITEBACK_PROJECT_RECORD_CAS_FAILED: 无法将任务 '${fresh.id}' 推进为 project_recorded，拒绝进入 Fact 4。`,
            );
          }
        }
        const convergeIso = new Date().toISOString();
        const tx = hubDb.transaction(() => {
          const cur = getWorkerJob(hubDb, fresh.id);
          if (!cur) return null;
          let recoveredResultObj: Record<string, unknown> | null = cur.result;
          if (!recoveredResultObj) {
            type ParsedWbPayload = {
              summary?: string;
              documentContent?: string;
              usage?: Record<string, unknown>;
              artifactId?: string;
              artifactSizeBytes?: number;
              commitCount?: number;
              changedPaths?: string[];
              canonicalResult?: Record<string, unknown>;
            };
            let parsedHo: ParsedWbPayload | null = null;
            if (cur.writebackHandoffPayloadJson) {
              try {
                parsedHo = JSON.parse(cur.writebackHandoffPayloadJson) as ParsedWbPayload;
              } catch {
                parsedHo = null;
              }
            }
            const baseObj: Record<string, unknown> = parsedHo?.canonicalResult
              ? { ...parsedHo.canonicalResult }
              : {
                  summary: parsedHo?.summary || '远端代码回写已在故障恢复期间收敛落地。',
                  ...(parsedHo?.documentContent ? { documentContent: parsedHo.documentContent } : {}),
                  ...(parsedHo?.usage ? { usage: parsedHo.usage } : {}),
                };
            const recoveredArt = cur.writebackArtifactSha256
              ? (hubDb
                  .prepare(
                    `select id, size_bytes from hub_worker_artifacts
                     where job_id = ? and attempt = ? and sha256 = ? and wip = 0
                     order by created_at desc limit 1`,
                  )
                  .get(cur.id, cur.attempt, cur.writebackArtifactSha256) as
                  | { id: string; size_bytes: number }
                  | undefined)
              : undefined;
            const resolvedSize = parsedHo?.artifactSizeBytes ?? recoveredArt?.size_bytes;
            const resolvedArtifactId = parsedHo?.artifactId ?? recoveredArt?.id;
            if (!cur.writebackArtifactSha256 || typeof resolvedSize !== 'number' || resolvedSize <= 0) {
              throw new Error(
                `WRITEBACK_RECOVERY_INCOMPLETE: 任务 '${cur.id}' 缺少可证明的回写 Bundle 哈希或体积事实，保持待处理以供人工核查。`,
              );
            }
            recoveredResultObj = buildCanonicalWritebackCompletionResult({
              baseResult: baseObj,
              artifactId: resolvedArtifactId,
              artifactSha256: cur.writebackArtifactSha256,
              artifactSizeBytes: resolvedSize,
              baseCommit: cur.writebackSourceCommit ?? expectedOld,
              headCommit: expectedNew,
              branch: branchName,
              ref: targetRef,
              commitCount: parsedHo?.commitCount,
              changedPaths: parsedHo?.changedPaths,
            });
          }
          const recoveredResultJson = recoveredResultObj ? JSON.stringify(recoveredResultObj) : null;
          // Project-bound jobs MUST have confirmed `project_recorded` before Fact 4; only standalone may land from `pending`!
          const allowedStateSql = isStandalone
            ? `writeback_commit_state in ('pending', 'project_recorded')`
            : `writeback_commit_state = 'project_recorded'`;
          const r = hubDb
            .prepare(
              `update hub_worker_jobs
               set status = 'completed',
                   result_json = coalesce(result_json, ?),
                   writeback_commit_state = 'landed',
                   handoff_commit_state = case when job_kind = 'handoff_claim' then 'submitted' else handoff_commit_state end,
                   completed_at = coalesce(completed_at, ?),
                   updated_at = ?
               where id = ? and attempt = ?
                 and status in ('running', 'interrupted', 'failed', 'cancelled', 'needs_worker_attention', 'completed')
                 and ${allowedStateSql}`,
            )
            .run(recoveredResultJson, convergeIso, convergeIso, fresh.id, fresh.attempt);
          if (r.changes !== 1) return null;
          if (cur.assignedWorkerId && (cur.status === 'running' || cur.status === 'leased')) {
            hubDb
              .prepare(`update hub_workers set active_jobs = max(0, active_jobs - 1), updated_at = ? where id = ?`)
              .run(convergeIso, cur.assignedWorkerId);
          }
          // Enqueue REAL preserved usage via unified Fact 1 dual-usage validator + terminal resolver inside Fact 4 tx!
          if (!isStandalone) {
            let parsedFact1Obj: Record<string, unknown> | null = null;
            if (cur.writebackHandoffPayloadJson) {
              try {
                const parsed = JSON.parse(cur.writebackHandoffPayloadJson);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  parsedFact1Obj = parsed as Record<string, unknown>;
                }
              } catch {
                parsedFact1Obj = null;
              }
            }
            const authFact1 = extractAuthoritativeFact1UsageSource(parsedFact1Obj, cur);
            const resolvedOutbox = resolveTerminalWorkerJobOutboxUsage(
              cur,
              authFact1.conflict ? null : (authFact1.usageSource ?? recoveredResultObj),
              { precheckFailed: authFact1.conflict },
            );
            enqueueWorkerBudgetSettlementInTx(hubDb, {
              idempotencyKey: `worker_job:${cur.id}:${cur.attempt}:inv1`,
              projectId: cur.projectId,
              runId: cur.runId,
              jobId: cur.id,
              attempt: cur.attempt,
              invocationId: 'inv1',
              reservationId: `wres:${cur.id}:a${cur.attempt}:inv1`,
              source: 'worker_job',
              attemptUnits: 1,
              usage: resolvedOutbox.usage,
              unknownReason: resolvedOutbox.unknownReason,
              nowIso: convergeIso,
            });
          }
          return getWorkerJob(hubDb, fresh.id);
        });
        const converged = tx.immediate();
        if (!converged) {
          return { outcome: 'skipped' as const };
        }
        if (!isStandalone) {
          await flushPendingBudgetOutboxInternal(10);
        }
        return { outcome: 'landed' as const, job: converged };
      }

      // Check if Fact 3 already committed in project DB (either Hub marked `project_recorded`, OR crash happened
      // right after project DB committed before Hub updated `project_recorded`) while Git ref diverged!
      // Verify FULL project facts: branch, commit_sha, remote_base_sha, attempt_generation, and handoff binding!
      let projectAlreadyCommitted = fresh.writebackCommitState === 'project_recorded';
      if (!projectAlreadyCommitted && !isStandalone && expectedNew) {
        try {
          const api = await resolveInitializedProjectApi(fresh.projectId);
          const nRow = api.db
            .prepare(
              'select branch_name, commit_sha, remote_base_sha, attempt_generation from nodes where id = ? and run_id = ?',
            )
            .get(fresh.nodeId, fresh.runId) as
            | {
                branch_name: string | null;
                commit_sha: string | null;
                remote_base_sha: string | null;
                attempt_generation: number | null;
              }
            | undefined;
          const nodeFactMatches = Boolean(
            nRow &&
              nRow.branch_name === branchName &&
              nRow.commit_sha === expectedNew &&
              (fresh.writebackSourceCommit == null || nRow.remote_base_sha === fresh.writebackSourceCommit) &&
              (fresh.writebackAttemptGeneration == null ||
                Number(nRow.attempt_generation) === fresh.writebackAttemptGeneration),
          );
          if (nodeFactMatches) {
            if (fresh.jobKind === 'handoff_claim' && fresh.requestId) {
              const expectedHandoffKey =
                fresh.handoffCommitKey || `wjob:${fresh.id}:attempt:${fresh.attempt}`;
              const extRow = api.db
                .prepare(
                  `select status, idempotency_key, result_json from external_tasks
                   where run_id = ? and request_id = ?`,
                )
                .get(fresh.runId, fresh.requestId) as
                | { status: string; idempotency_key: string | null; result_json: string | null }
                | undefined;
              let boundJobMatches = false;
              if (extRow?.result_json) {
                try {
                  const parsed = JSON.parse(extRow.result_json) as Record<string, unknown>;
                  boundJobMatches = parsed.__verifiedWritebackJobId === fresh.id;
                } catch {
                  boundJobMatches = false;
                }
              }
              projectAlreadyCommitted = Boolean(
                extRow &&
                  extRow.status === 'completed' &&
                  extRow.idempotency_key === expectedHandoffKey &&
                  boundJobMatches,
              );
            } else {
              projectAlreadyCommitted = true;
            }
          }
        } catch {
          // If project DB is temporarily unreachable while Git ref diverged from expectedNew, defer recovery safely!
          return { outcome: 'skipped' as const };
        }
      }
      if (projectAlreadyCommitted) {
        const postConflict = markWorkerJobWritebackPostCommitConflict(hubDb, {
          jobId: fresh.id,
          expectedAttempt: fresh.attempt,
          allowFromPendingAfterProjectCommit: fresh.writebackCommitState === 'pending',
          errorMessage: `WRITEBACK_POST_COMMIT_CONFLICT: 项目库已提交回写事实，但目标引用 '${targetRef}' 当前指向 ${actualOid}（预期 ${expectedNew ?? 'none'}），需人工核查。`,
        });
        if (!postConflict) {
          return { outcome: 'skipped' as const };
        }
        if (!isStandalone) {
          await flushPendingBudgetOutboxInternal(10);
        }
        return { outcome: 'conflict' as const, job: postConflict };
      }

      if (actualOid === expectedOld) {
        // Git ref never moved — safely roll back Hub (checking CAS result!) & release project lock!
        const rolled = markWorkerJobWritebackRolledBack(hubDb, {
          jobId: fresh.id,
          expectedAttempt: fresh.attempt,
          targetStatus: 'interrupted',
          errorMessage: 'WRITEBACK_ROLLED_BACK: 回写落地前发生中断，Git 引用未变更，已安全回滚。',
        });
        if (!rolled) {
          return { outcome: 'skipped' as const };
        }
        if (!isStandalone) {
          try {
            const api = await resolveInitializedProjectApi(fresh.projectId);
            releaseRemoteWritebackLock(api.db, {
              runId: fresh.runId,
              nodeId: fresh.nodeId,
              jobId: fresh.id,
            });
          } catch {
            // orphan sweeper will clean up once project DB is reachable
          }
          await flushPendingBudgetOutboxInternal(10);
        }
        return { outcome: 'rolled_back' as const, job: rolled };
      }

      // Third OID — mark conflict (checking CAS result!) & require human attention, never auto-rerun!
      const conflicted = markWorkerJobWritebackConflict(hubDb, {
        jobId: fresh.id,
        expectedAttempt: fresh.attempt,
        errorMessage: `WRITEBACK_CONFLICT: 目标引用 '${targetRef}' 当前指向第三提交 ${actualOid}（预期旧值 ${expectedOld} / 新值 ${expectedNew ?? 'none'}），需人工核查。`,
      });
      if (!conflicted) {
        return { outcome: 'skipped' as const };
      }
      if (!isStandalone) {
        try {
          const api = await resolveInitializedProjectApi(fresh.projectId);
          releaseRemoteWritebackLock(api.db, {
            runId: fresh.runId,
            nodeId: fresh.nodeId,
            jobId: fresh.id,
          });
        } catch {
          // orphan sweeper handles unreachable project DB
        }
        await flushPendingBudgetOutboxInternal(10);
      }
      return { outcome: 'conflict' as const, job: conflicted };
    });
  }

  let reconcileWritebackInFlight: Promise<{ scanned: number; reconciled: number }> | null = null;
  async function reconcileWritebackCrashStepInternal(
    batchSize = 10,
  ): Promise<{ scanned: number; reconciled: number }> {
    if (hubClosed) return { scanned: 0, reconciled: 0 };
    if (reconcileWritebackInFlight) {
      await reconcileWritebackInFlight.catch(() => {});
      if (hubClosed) return { scanned: 0, reconciled: 0 };
    }
    const run = (async (): Promise<{ scanned: number; reconciled: number }> => {
      const nowIso = new Date().toISOString();
      const rows = hubDb
        .prepare(
          `select id from hub_worker_jobs
           where writeback_commit_state in ('pending', 'project_recorded')
             and (lease_expires_at is null or lease_expires_at <= ?)
           order by updated_at asc
           limit ?`,
        )
        .all(nowIso, Math.max(1, Math.min(50, batchSize))) as Array<{ id: string }>;
      let reconciled = 0;
      for (const r of rows) {
        if (hubClosed) break;
        const j = getWorkerJob(hubDb, r.id);
        if (!j) continue;
        try {
          const res = await reconcileSingleWritebackJobInternal(j);
          if (res.outcome === 'landed' || res.outcome === 'rolled_back' || res.outcome === 'conflict') {
            reconciled += 1;
          } else if (res.outcome === 'skipped') {
            // Rotate skipped/unavailable jobs to back of queue so they never starve later jobs!
            hubDb
              .prepare('update hub_worker_jobs set updated_at = ? where id = ?')
              .run(new Date().toISOString(), j.id);
          }
        } catch {
          // Rotate failing job to back of queue (bump updated_at) so it never starves other jobs!
          try {
            hubDb
              .prepare('update hub_worker_jobs set updated_at = ? where id = ?')
              .run(new Date().toISOString(), j.id);
          } catch {
            // ignore
          }
        }
      }
      return { scanned: rows.length, reconciled };
    })();
    reconcileWritebackInFlight = run;
    try {
      return await run;
    } finally {
      if (reconcileWritebackInFlight === run) {
        reconcileWritebackInFlight = null;
      }
    }
  }

  async function sweepOrphanedWritebackLocksStepInternal(): Promise<{
    releasedNodeLocks: number;
    releasedHandoffLocks: number;
  }> {
    let releasedNodeLocks = 0;
    let releasedHandoffLocks = 0;
    // First reconcile any crashed/expired Hub WIP pull locks (verifying actual Git ref under OS lock!)
    const staleWipRows = hubDb
      .prepare('select id, project_id from hub_worker_jobs where wip_pull_lock_id is not null')
      .all() as Array<{ id: string; project_id: string }>;
    for (const row of staleWipRows) {
      try {
        const j = getWorkerJob(hubDb, row.id);
        if (!j || isWorkerJobWipPullLockAlive(j)) continue;
        const isStandalone = j.payload.standaloneManual === true;
        let repoPath: string | undefined;
        let projDb: TekonDatabase | undefined;
        if (isStandalone) {
          // Standalone manual jobs do NOT have a project node lock, but STILL must pass repo fingerprint verification!
          try {
            repoPath = assertRegisteredProjectRepoIdentity(hubDb, row.project_id, {
              requireInitializedDb: false,
            }).repoPath;
          } catch {
            continue;
          }
        } else {
          // NEW-02: Project-bound jobs MUST use `resolveInitializedProjectApi` so a temporarily
          // missing/unmounted `.tekon/tekon.sqlite` is NEVER auto-created as an empty DB!
          try {
            const api = await resolveInitializedProjectApi(row.project_id);
            repoPath = api.projectRoot;
            projDb = api.db;
          } catch {
            continue;
          }
        }
        await reconcileStaleWipPullLock(hubDb, { jobId: row.id, repoPath, projDb });
      } catch {
        // retry on next sweep
      }
    }

    const allProjectIds = new Set<string>([
      ...projectApis.keys(),
      ...listHubProjects(hubDb).map((p) => p.id),
    ]);
    for (const pid of allProjectIds) {
      try {
        const api = await resolveInitializedProjectApi(pid);
        const res = sweepOrphanedProjectWritebackLocks(api.db, (jobId) => {
          if (jobId.startsWith('wip_pull:')) {
            const parts = jobId.slice('wip_pull:'.length).split(':');
            const actualId = parts[0]!;
            const lockTag = parts[1];
            const j = getWorkerJob(hubDb, actualId);
            // NEVER unilaterally release a project node WIP lock while Hub STILL holds that exact
            // `wip_pull_lock_id` (whether active OR awaiting repo recovery to reconcile)!
            if (!j || !j.wipPullLockId) return false;
            return lockTag ? j.wipPullLockId === lockTag : true;
          }
          const j = getWorkerJob(hubDb, jobId);
          if (!j) return false;
          // Keep lock active unless Hub job has strictly reached a terminal non-committing state!
          if (isWorkerJobCommitInProgress(j)) return true;
          return j.status === 'queued' || j.status === 'leased' || j.status === 'running';
        });
        if (res.releasedNodeLocks > 0 || res.releasedHandoffLocks > 0) {
          appendHubAuditEvent(hubDb, {
            type: 'hub.worker.orphaned_writeback_locks_released',
            principalId: null,
            principalKind: null,
            projectId: pid,
            payload: res,
          });
        }
        releasedNodeLocks += res.releasedNodeLocks;
        releasedHandoffLocks += res.releasedHandoffLocks;
      } catch {
        // ignore unavailable/unmounted project DB
      }
    }
    return { releasedNodeLocks, releasedHandoffLocks };
  }

  async function sweepCancelledRunWorkerJobsStepInternal(): Promise<void> {
    const activeJobs = hubDb
      .prepare(
        `select distinct project_id, run_id from hub_worker_jobs
         where status in ('queued', 'leased', 'running', 'interrupted', 'needs_worker_attention')
           and (handoff_commit_state is null or handoff_commit_state != 'pending')
           and (writeback_commit_state is null or writeback_commit_state not in ('pending', 'project_recorded'))`,
      )
      .all() as Array<{ project_id: string; run_id: string }>;
    for (const pair of activeJobs) {
      try {
        const api = await resolveInitializedProjectApi(pair.project_id);
        const row = api.db
          .prepare(
            'select status, cancelled_by_principal_id, cancelled_by_principal_kind from workflow_instances where id = ?',
          )
          .get(pair.run_id) as
          | {
              status: string;
              cancelled_by_principal_id: string | null;
              cancelled_by_principal_kind: string | null;
            }
          | undefined;
        if (row?.status === 'cancelled') {
          const wsIdCancel = getProjectWorkspaceDbId(api.db);
          const initiatedBy =
            row.cancelled_by_principal_id && row.cancelled_by_principal_kind
              ? {
                  principalId: row.cancelled_by_principal_id,
                  principalKind: row.cancelled_by_principal_kind,
                }
              : undefined;
          const res = cancelWorkerJobsForRun(hubDb, {
            projectId: pair.project_id,
            runId: pair.run_id,
            workspaceDbId: wsIdCancel,
            actor: createOwnerLocalPrincipal(),
            initiatedBy,
            reason: 'RUN_CANCELLED: 关联 Run 已取消（巡检补投）。',
          });
          if (res.cancelledJobIds.length > 0) {
            await settleInterruptedRemoteBudgetsInternal(res.cancelledJobIds);
          }
        }
      } catch {
        // ignore unavailable project DB
      }
    }
  }

  async function sweepOrchestratorQuestionsAndOutboxStepInternal(): Promise<void> {
    const ownerActor = createOwnerLocalPrincipal();
    for (const [projId, api] of projectApis.entries()) {
      try {
        // R5-01 / R7-01 / R8-01: Drain ALL pending freeze_queued_jobs outbox rows strictly under
        // Layer 1 project lifecycle lock BEFORE sweeping expired questions so cross-process answer/unfreeze
        // can NEVER race with a stale freeze, even when backlog > 50 rows!
        await withProjectLifecycleLock(api.projectRoot, async () => {
          if (api.db.isClosed()) return;
          for (;;) {
            const res = flushOrchestratorPostCommitOutbox(api.db, hubDb, {
              projectId: projId,
              systemActor: ownerActor,
              actionKinds: ['freeze_queued_jobs'],
              limit: 500,
            });
            if (res.processed === 0 || res.completed === 0) break;
          }
        });
        await api.sweepExpiredRunQuestions?.();
        // R8-01 / R9-02: Drain any remaining freeze/unfreeze outbox rows strictly under project lifecycle lock,
        // then flush non-freeze/unfreeze outbox rows (hub_audit_mirror, cancel_remote_jobs) outside lock!
        await withProjectLifecycleLock(api.projectRoot, async () => {
          if (api.db.isClosed()) return;
          for (;;) {
            const res = flushOrchestratorPostCommitOutbox(api.db, hubDb, {
              projectId: projId,
              systemActor: ownerActor,
              actionKinds: ['freeze_queued_jobs', 'unfreeze_queued_jobs'],
              limit: 500,
            });
            if (res.processed === 0 || res.completed === 0) break;
          }
        });
        await api.flushOrchestratorOutbox?.(
          {
            hubDb,
            projectId: projId,
            systemActor: ownerActor,
          },
          {
            excludeActionKinds: ['freeze_queued_jobs', 'unfreeze_queued_jobs'],
          },
        );
      } catch {
        // best-effort sweep for mounted projects
      }
    }
  }

  async function deliverSingleBudgetNotification(
    projectId: string,
    api: ApiCaller,
    runId: string,
    existingSessionEventSeq: number | null,
    recordSessionEventSeq?: (seq: number) => void,
    budgetNotificationId?: string,
  ): Promise<void> {
    // Notification delivery/retry MUST NEVER cancel jobs (decoupled from budget stop propagation!)
    if (existingSessionEventSeq === null) {
      const sessRow = api.db
        .prepare('select id from sessions where run_id = ? order by created_at desc limit 1')
        .get(runId) as { id: string } | undefined;
      if (sessRow) {
        const res = ensureBudgetTripSessionEvent(api.db, {
          runId,
          sessionId: sessRow.id,
          budgetNotificationId,
        });
        if (res.seq !== null) {
          recordSessionEventSeq?.(res.seq);
        }
        if (res.inserted && res.event && typeof api.bus?.publish === 'function') {
          api.bus.publish({
            ...res.event,
            payload: {
              ...(res.event.payload && typeof res.event.payload === 'object' ? res.event.payload : {}),
              deliveryManagedByHub: true,
            },
          });
        }
      }
    }
    const projName = getHubProject(hubDb, projectId)?.name ?? 'Project';
    let wsIdForNotif = '';
    try {
      wsIdForNotif = getProjectWorkspaceDbId(api.db);
    } catch {
      wsIdForNotif = '';
    }
    let frozenTripReason: string | null = null;
    try {
      const nRow = budgetNotificationId
        ? (api.db
            .prepare('select trip_json from run_budget_notifications where id = ?')
            .get(budgetNotificationId) as { trip_json: string | null } | undefined)
        : undefined;
      const rawTrip = nRow?.trip_json ?? null;
      if (rawTrip) {
        const parsedTrip = JSON.parse(rawTrip) as { reason?: unknown; dimension?: unknown };
        if (typeof parsedTrip.reason === 'string' && parsedTrip.reason.trim()) {
          frozenTripReason = parsedTrip.reason.trim();
        } else if (typeof parsedTrip.dimension === 'string' && parsedTrip.dimension.trim()) {
          frozenTripReason = `维度 ${parsedTrip.dimension} 触发预算上限`;
        }
      }
    } catch {
      frozenTripReason = null;
    }
    await notifyTaskLifecycle(projectId, projName, runId, 'workflow/status', {
      rethrow: true,
      frozenBudgetNotification: {
        id: wsIdForNotif
          ? `${wsIdForNotif}:${budgetNotificationId ?? `budget:${runId}`}`
          : (budgetNotificationId ?? `budget:${runId}`),
        tripReason: frozenTripReason,
      },
    });
    if (options.onBudgetNotificationDelivered) {
      await options.onBudgetNotificationDelivered({
        projectId,
        runId,
        sessionEventSeq: existingSessionEventSeq,
      });
    }
  }

  async function emitRemoteBudgetTrippedNotification(
    projectId: string,
    api: ApiCaller,
    runId: string,
    options?: { rethrow?: boolean },
  ): Promise<void> {
    // Cascade budget stop ONLY if budget_stop_active is CURRENTLY 1 with valid stopGeneration & bound workspace!
    try {
      const wsId = getProjectWorkspaceDbId(api.db);
      const wfRow = api.db
        .prepare('select budget_stop_active, budget_stop_generation from workflow_instances where id = ?')
        .get(runId) as
        | { budget_stop_active: number | null; budget_stop_generation: number | null }
        | undefined;
      if (
        wfRow &&
        Number(wfRow.budget_stop_active ?? 0) === 1 &&
        Number(wfRow.budget_stop_generation ?? 0) >= 1
      ) {
        const stopGen = Number(wfRow.budget_stop_generation);
        const cancelled = cancelWorkerJobsForRun(hubDb, {
          projectId,
          runId,
          workspaceDbId: wsId,
          actor: createOwnerLocalPrincipal(),
          cancelSource: 'budget',
          stopGeneration: stopGen,
          reason: 'RUN_BUDGET_EXCEEDED: Run 触发预算熔断，已级联中止远端 Worker 任务。',
        });
        if (cancelled.cancelledJobIds.length > 0) {
          void settleInterruptedRemoteBudgetsInternal(cancelled.cancelledJobIds).catch(() => {});
        }
      }
    } catch {
      // best-effort cascade before push notification
    }
    try {
      const res = await deliverPendingBudgetNotifications(api.db, {
        runId,
        onDeliver: async (notif, helpers) => {
          await deliverSingleBudgetNotification(
            projectId,
            api,
            notif.runId,
            notif.sessionEventSeq,
            helpers.recordSessionEventSeq,
            notif.id,
          );
        },
      });
      if (res.failed > 0 && options?.rethrow) {
        throw new Error(`BUDGET_NOTIFICATION_DELIVERY_FAILED: ${res.failed} notifications failed`);
      }
      if (res.claimed === 0) {
        // Check whether a still-undelivered notification exists (e.g. currently claimed by concurrent flush)
        const stillPending = api.db
          .prepare('select 1 from run_budget_notifications where run_id = ? and delivered_at is null limit 1')
          .get(runId);
        const alreadyDelivered = api.db
          .prepare('select 1 from run_budget_notifications where run_id = ? and delivered_at is not null limit 1')
          .get(runId);
        if (!stillPending && !alreadyDelivered) {
          await deliverSingleBudgetNotification(projectId, api, runId, null);
        }
      }
    } catch (err) {
      if (options?.rethrow) throw err;
    }
  }

  async function flushPendingProjectBudgetNotificationsStepInternal(): Promise<void> {
    const allProjectIds = new Set<string>([
      ...projectApis.keys(),
      ...listHubProjects(hubDb).map((p) => p.id),
    ]);
    for (const pid of allProjectIds) {
      try {
        const api = await resolveInitializedProjectApi(pid);
        await deliverPendingBudgetNotifications(api.db, {
          onDeliver: async (notif, helpers) => {
            await deliverSingleBudgetNotification(
              pid,
              api,
              notif.runId,
              notif.sessionEventSeq,
              helpers.recordSessionEventSeq,
              notif.id,
            );
          },
        });
      } catch {
        // retry on next tick
      }
    }
  }

  async function flushPendingBudgetOutboxInternal(
    limit = 30,
  ): Promise<{ processed: number; settled: number; failed: number }> {
    // Run per-project outbox budget settlement under the shared Layer 1 Project lifecycle lock
    // so budget-stop writes serialize cleanly with /complete! (MF-12)
    const pendingProjects = hubDb
      .prepare(
        `select distinct project_id from hub_worker_budget_outbox
         where (settled_at is null or notification_pending = 1)
           and accounting_exception_reason is null
         limit 20`,
      )
      .all() as Array<{ project_id: string }>;
    let totalProcessed = 0;
    let totalSettled = 0;
    let totalFailed = 0;
    for (const p of pendingProjects) {
      let api: ApiCaller;
      try {
        api = await resolveInitializedProjectApi(p.project_id);
      } catch {
        continue;
      }
      const res = await withProjectLifecycleLock(api.projectRoot, async () =>
        flushPendingWorkerBudgetOutbox(hubDb, {
          onSettled: onWorkerBudgetSettled,
          limit,
          projectId: p.project_id,
          resolveProjectDb: async (projectId: string) => {
            const targetApi = projectId === p.project_id ? api : await resolveInitializedProjectApi(projectId);
            return {
              db: targetApi.db,
              onTripped: async (runId, claimed) => {
                if (claimed) {
                  await deliverSingleBudgetNotification(
                    projectId,
                    targetApi,
                    claimed.notif.runId,
                    claimed.notif.sessionEventSeq,
                    claimed.recordSessionEventSeq,
                    claimed.notif.id,
                  );
                } else {
                  await deliverSingleBudgetNotification(projectId, targetApi, runId, null);
                }
              },
            };
          },
        }),
      );
      totalProcessed += res.processed;
      totalSettled += res.settled;
      totalFailed += res.failed;
    }
    if (pendingProjects.length === 0) {
      const res = await flushPendingWorkerBudgetOutbox(hubDb, {
        onSettled: onWorkerBudgetSettled,
        limit,
        resolveProjectDb: async (projectId: string) => {
          const api = await resolveInitializedProjectApi(projectId);
          return {
            db: api.db,
            onTripped: async (runId, claimed) => {
              if (claimed) {
                await deliverSingleBudgetNotification(
                  projectId,
                  api,
                  claimed.notif.runId,
                  claimed.notif.sessionEventSeq,
                  claimed.recordSessionEventSeq,
                  claimed.notif.id,
                );
              } else {
                await deliverSingleBudgetNotification(projectId, api, runId, null);
              }
            },
          };
        },
      });
      return res;
    }
    return { processed: totalProcessed, settled: totalSettled, failed: totalFailed };
  }

  /**
   * Cross-DB reconciliation for abandoned/late `worker_job` & `worker_reassign` budget reservations:
   * - If Hub already committed reassignment for `worker_attempt`, enqueues settlement outbox with exact `reservationId`
   * - If Hub NEVER admitted/committed and reservation is stale or job already terminated, releases it cleanly with proof!
   */
  async function reconcileOrphanBudgetReservationsStepInternal(
    staleMs = 15_000,
  ): Promise<{ released: number; enqueued: number }> {
    let released = 0;
    let enqueued = 0;
    const nowMs = Date.now();
    // Hub-first sweep of expired/dead pending reassign intents (even when Project reservation was never created! C5-MF-18)
    const pendingHubIntents = hubDb
      .prepare(
        `select reservation_id from hub_worker_reassign_intents
         where status = 'pending' limit 50`,
      )
      .all() as Array<{ reservation_id: string }>;
    for (const hi of pendingHubIntents) {
      if (
        abortWorkerReassignIntent(hubDb, hi.reservation_id, {
          onlyIfDeadOrExpired: true,
          nowMs,
          enqueueReleaseOutbox: true,
        })
      ) {
        enqueued += 1;
      }
    }
    const allProjectIds = new Set<string>([
      ...projectApis.keys(),
      ...listHubProjects(hubDb).map((p) => p.id),
    ]);
    for (const pid of allProjectIds) {
      try {
        const api = await resolveInitializedProjectApi(pid);
        const rows = api.db
          .prepare(
            `select id, run_id, kind, worker_job_id, worker_attempt, invocation_id, created_at
             from run_budget_reservations
             where kind in ('worker_job', 'worker_reassign')
               and worker_job_id is not null
               and worker_attempt is not null
               and invocation_id is not null`,
          )
          .all() as Array<{
          id: string;
          run_id: string;
          kind: string;
          worker_job_id: string;
          worker_attempt: number;
          invocation_id: string;
          created_at: string;
        }>;
        for (const r of rows) {
          const job = getWorkerJob(hubDb, r.worker_job_id);
          const pendingOutbox = hubDb
            .prepare(
              `select 1 from hub_worker_budget_outbox
               where reservation_id = ? and settled_at is null limit 1`,
            )
            .get(r.id);
          if (pendingOutbox) continue;
          const ageMs = nowMs - Date.parse(r.created_at);
          if (r.kind === 'worker_reassign') {
            if (!job) {
              if (ageMs >= staleMs) {
                releaseWorkerBudgetReservationChecked(api.db, {
                  idempotencyKey: `orphan_release:${r.id}`,
                  runId: r.run_id,
                  reservationId: r.id,
                  workerJobId: r.worker_job_id,
                  workerAttempt: Number(r.worker_attempt),
                  invocationId: r.invocation_id,
                });
                released += 1;
              }
              continue;
            }
            if (job.attempt >= Number(r.worker_attempt)) {
              // Hub DID commit this attempt — only release if another reservation already settled this attempt!
              const alreadySettledEv = api.db
                .prepare('select 1 from run_budget_events where idempotency_key = ?')
                .get(`worker_reassign:${job.id}:${Number(r.worker_attempt)}`);
              if (alreadySettledEv) {
                releaseWorkerBudgetReservationChecked(api.db, {
                  idempotencyKey: `orphan_release:${r.id}`,
                  runId: r.run_id,
                  reservationId: r.id,
                  workerJobId: r.worker_job_id,
                  workerAttempt: Number(r.worker_attempt),
                  invocationId: r.invocation_id,
                });
                released += 1;
              } else {
                const tx = hubDb.transaction(() => {
                  enqueueWorkerBudgetSettlementInTx(hubDb, {
                    idempotencyKey: `worker_reassign:${job.id}:${Number(r.worker_attempt)}`,
                    projectId: job.projectId,
                    runId: r.run_id,
                    jobId: job.id,
                    attempt: Number(r.worker_attempt),
                    invocationId: r.invocation_id,
                    reservationId: r.id,
                    source: 'worker_reassign',
                    attemptUnits: 0,
                    reassignmentUnits: 1,
                    usage: null,
                  });
                });
                tx.immediate();
                enqueued += 1;
              }
            } else {
              // Strictly coordinate with `hub_worker_reassign_intents`:
              // - `'committed'` -> never release (Hub committed; handled by settlement)
              // - `'aborted'` -> already aborted on a prior pass whose project release failed; retry idempotently!
              // - `'pending'` -> abort ONLY if dead/expired, atomically enqueueing durable release outbox!
              // - `null` (no intent) -> Core forbids committing without a pending intent, so stale orphan can be released!
              const intentStatus = getWorkerReassignIntentStatus(hubDb, r.id);
              const canSafelyRelease =
                intentStatus === 'aborted'
                  ? true
                  : intentStatus === 'pending'
                    ? abortWorkerReassignIntent(hubDb, r.id, {
                        onlyIfDeadOrExpired: true,
                        enqueueReleaseOutbox: true,
                      })
                    : intentStatus === 'committed'
                      ? false
                      : ageMs >= Math.max(60_000, staleMs) ||
                        (job.status !== 'interrupted' && job.status !== 'needs_worker_attention');
              if (canSafelyRelease) {
                releaseWorkerBudgetReservationChecked(api.db, {
                  idempotencyKey: `orphan_release:${r.id}`,
                  runId: r.run_id,
                  reservationId: r.id,
                  workerJobId: r.worker_job_id,
                  workerAttempt: Number(r.worker_attempt),
                  invocationId: r.invocation_id,
                });
                released += 1;
              }
            }
          } else if (r.kind === 'worker_job') {
            // Preserve valid frozen/requeued reservations (`queued + executed=0 + reservation_state=2`)
            // while an orthogonal human question or pause holds the job!
            const attForOrphan = job
              ? readWorkerJobAttempt(hubDb, job.id, Number(r.worker_attempt))
              : null;
            const isValidFrozenQueuedReservation =
              Boolean(job) &&
              job!.attempt === Number(r.worker_attempt) &&
              job!.status === 'queued' &&
              Boolean(attForOrphan) &&
              Number(attForOrphan!.executed ?? 0) === 0 &&
              Number(attForOrphan!.reservation_state ?? 0) === 2;
            const isUndispatchedTerminal =
              !job ||
              job.attempt > Number(r.worker_attempt) ||
              (!job.dispatchAdmitted &&
                !isValidFrozenQueuedReservation &&
                job.status !== 'leased' &&
                job.status !== 'running' &&
                ageMs >= 5_000);
            if (isUndispatchedTerminal) {
              releaseWorkerBudgetReservationChecked(api.db, {
                idempotencyKey: `orphan_release:${r.id}`,
                runId: r.run_id,
                reservationId: r.id,
                workerJobId: r.worker_job_id,
                workerAttempt: Number(r.worker_attempt),
                invocationId: r.invocation_id,
              });
              released += 1;
            }
          }
        }
      } catch {
        // ignore unavailable project DB
      }
    }
    return { released, enqueued };
  }

  async function settleInterruptedRemoteBudgetsInternal(jobIds: string[]): Promise<void> {
    // Delegate strictly to Core's attempt-fact classifier (NEVER double-bill unstarted leased jobs! A4-MF-03 / C4-MF-01)
    settleInterruptedWorkerJobsBudget(hubDb, jobIds);
    await flushPendingBudgetOutboxInternal(30);
  }

  const unreconciledSweepCursorByProject = new Map<string, string>();

  async function sweepUnreconciledEngineRunsStepInternal(): Promise<void> {
    if (hubClosed) return;
    // 1. Recover any unanchored or unconsumed terminal engine jobs from Hub DB (closes B-MF-10 / C-MF-11!)
    const hubRunKeys = listUnreconciledEngineRunKeys(hubDb, 50);
    const notified = new Set<string>();
    for (const { projectId, runId } of hubRunKeys) {
      const k = `${projectId}:${runId}`;
      if (notified.has(k)) continue;
      notified.add(k);
      await notifyRunWorkerJobEventInternal(projectId, runId).catch(() => {});
    }
    // 2. Recover mounted projects with persisted `recompute_requested_seq > recompute_handled_seq`
    //    using fair rotating cursor pagination so local paused runs never starve remote wakeups! (C5-MF-13)
    for (const [projId, pApi] of projectApis.entries()) {
      try {
        if (pApi.db.isClosed()) continue;
        // Convert any unconverted v12 legacy local reservations across all Run statuses (MF-13)
        try {
          recoverAllLegacyV12LocalReservations(pApi.db);
        } catch {
          // ignore
        }
        const cursor = unreconciledSweepCursorByProject.get(projId) ?? '';
        let pendingRuns = pApi.db
          .prepare(
            `select id, status, pause_reason, coalesce(recompute_requested_seq, 0) as req_seq
             from workflow_instances
             where status in ('running', 'paused')
               and quarantine_reason is null
               and coalesce(recompute_requested_seq, 0) > coalesce(recompute_handled_seq, 0)
               and id > ?
             order by id asc
             limit 20`,
          )
          .all(cursor) as Array<{ id: string; status: string; pause_reason: string | null; req_seq: number }>;
        if (pendingRuns.length === 0 && cursor) {
          unreconciledSweepCursorByProject.delete(projId);
          pendingRuns = pApi.db
            .prepare(
              `select id, status, pause_reason, coalesce(recompute_requested_seq, 0) as req_seq
               from workflow_instances
               where status in ('running', 'paused')
                 and quarantine_reason is null
                 and coalesce(recompute_requested_seq, 0) > coalesce(recompute_handled_seq, 0)
               order by id asc
               limit 20`,
            )
            .all() as Array<{ id: string; status: string; pause_reason: string | null; req_seq: number }>;
        }
        if (pendingRuns.length === 20) {
          unreconciledSweepCursorByProject.set(projId, pendingRuns[pendingRuns.length - 1]!.id);
        } else {
          unreconciledSweepCursorByProject.delete(projId);
        }
        for (const pr of pendingRuns) {
          const k = `${projId}:${pr.id}`;
          if (notified.has(k)) continue;
          notified.add(k);
          await notifyRunWorkerJobEventInternal(projId, pr.id).catch(() => {});
          if (pr.status === 'paused' && pr.pause_reason === 'user_pause') {
            const hasEngineJob = Boolean(
              hubDb
                .prepare(
                  `select 1 from hub_worker_jobs where project_id = ? and run_id = ? and managed_by = 'engine' limit 1`,
                )
                .get(projId, pr.id),
            );
            if (!hasEngineJob) {
              pApi.db
                .prepare(
                  `update workflow_instances
                   set recompute_handled_seq = max(coalesce(recompute_handled_seq, 0), ?)
                   where id = ? and status = 'paused' and pause_reason = 'user_pause'`,
                )
                .run(pr.req_seq, pr.id);
            }
          }
        }
      } catch {
        // ignore project error during sweep
      }
    }
  }

  const flushMountedFreezeOutboxBeforeSweep = async (): Promise<{
    eligibleProjectCutoffs: Map<string, string>;
    incompleteProjectIds: Set<string>;
  }> => {
    const sysActor = createOwnerLocalPrincipal();
    const eligibleProjectCutoffs = new Map<string, string>();
    const incompleteProjectIds = new Set<string>();
    for (const [projId, pApi] of projectApis.entries()) {
      try {
        if (pApi.db.isClosed()) {
          incompleteProjectIds.add(projId);
          continue;
        }
        await withProjectLifecycleLock(pApi.projectRoot, async () => {
          if (pApi.db.isClosed()) {
            incompleteProjectIds.add(projId);
            return;
          }
          // R9-02 / R10-03 / R11-02: Drain BOTH freeze_queued_jobs AND unfreeze_queued_jobs compensation
          // completely INSIDE this project's lifecycle lock, then capture THIS project's exact cutoff timestamp
          // BEFORE releasing the lock! Any pause/freeze committed on this project while another project is
          // subsequently pre-flushed can NEVER cause a false queue_ttl_expired on this project!
          for (;;) {
            const res = flushOrchestratorPostCommitOutbox(pApi.db, hubDb, {
              projectId: projId,
              systemActor: sysActor,
              actionKinds: ['freeze_queued_jobs', 'unfreeze_queued_jobs'],
              limit: 500,
            });
            if (res.processed === 0 || res.completed === 0) break;
          }
          const stillPending = pApi.db
            .prepare(
              `select 1 from orchestrator_post_commit_outbox
               where action_kind in ('freeze_queued_jobs', 'unfreeze_queued_jobs')
                 and completed_at is null
               limit 1`,
            )
            .get();
          if (stillPending) {
            incompleteProjectIds.add(projId);
          } else {
            eligibleProjectCutoffs.set(projId, new Date().toISOString());
          }
        });
      } catch {
        // Lock acquisition or DB error: exclude from eligibleProjectCutoffs so no false queue_ttl_expired occurs!
        incompleteProjectIds.add(projId);
      }
    }
    return { eligibleProjectCutoffs, incompleteProjectIds };
  };

  // R21-06: Single unified locked sweep helper shared by BOTH the periodic sweeper AND manual `worker.sweepLeases`
  // so both paths always enforce locked pre-flush cutoffs AND live `isUnstartedLeaseProtected` outbox checks!
  const runLockedWorkerLeaseSweep = async () => {
    const preFlush = await flushMountedFreezeOutboxBeforeSweep();
    if (hubClosed) {
      return {
        offlineWorkers: [] as string[],
        interruptedJobIds: [] as string[],
        expiredQueuedJobIds: [] as string[],
        noProgressJobIds: [] as string[],
      };
    }
    const swept = sweepExpiredWorkerLeases(hubDb, Date.now(), {
      eligibleQueuedExpiryCutoffsByProjectId: preFlush.eligibleProjectCutoffs,
      skipQueuedExpiryProjectIds: preFlush.incompleteProjectIds,
      isUnstartedLeaseProtected: ({ projectId: jProjId, runId: jRunId }) => {
        // R20-03 / R21-06: Even after `eligibleProjectCutoffs` was captured for Project A while Project B
        // was still pre-flushing, live-check Project A's outbox before expiring an unstarted lease!
        const pApiLive = projectApis.get(jProjId);
        if (!pApiLive || pApiLive.db.isClosed()) return true;
        try {
          return Boolean(
            pApiLive.db
              .prepare(
                `select 1 from orchestrator_post_commit_outbox
                 where run_id = ?
                   and action_kind in ('freeze_queued_jobs', 'unfreeze_queued_jobs')
                   and completed_at is null
                 limit 1`,
              )
              .get(jRunId),
          );
        } catch {
          return true;
        }
      },
    });
    const interrupted = [...swept.interruptedJobIds, ...swept.noProgressJobIds];
    if (interrupted.length) await settleInterruptedRemoteBudgetsInternal(interrupted);
    const seen = new Set<string>();
    for (const jobId of [...interrupted, ...swept.expiredQueuedJobIds]) {
      const job = getWorkerJob(hubDb, jobId);
      if (job?.managedBy !== 'engine') continue;
      const { projectId, runId } = job;
      const key = `${projectId}:${runId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      await notifyRunWorkerJobEventInternal(projectId, runId);
      orchestratorWakeup.notify({ projectId, runId, reason: 'worker_lease_expired' });
    }
    return swept;
  };

  const orchestratorWakeup = new OrchestratorWakeupCoordinator({
    resolveAuthorizedPrincipal(projectId) {
      if (hubClosed) return { enabled: false, principal: null };
      const settings = getHubSettings(hubDb);
      if (!settings.autoOrchestratorEnabled) {
        return { enabled: false, principal: null };
      }
      const pid = settings.autoOrchestratorPrincipalId?.trim() || null;
      if (!pid || !isPrincipalActive(hubDb, pid)) {
        return { enabled: true, principal: null };
      }
      const candidates = listHubPrincipals(hubDb, {
        kind: 'orchestrator',
        includeRevoked: false,
      });
      const principal = candidates.find((p) => p.id === pid) ?? null;
      if (!principal || !canAccessProject(principal, projectId)) {
        return { enabled: true, principal: null };
      }
      return { enabled: true, principal };
    },
    async queryRunProjection({ projectId, runId }) {
      const api = projectApis.get(projectId);
      if (!api || api.db.isClosed()) return null;
      const repoPath = projectRootsById.get(projectId) ?? defaultRoot;
      try {
        return buildOrchestratorStatusProjection({
          projDb: api.db,
          hubDb,
          projectId,
          repoPath,
          runId,
        });
      } catch {
        return null;
      }
    },
    hasEscalated(projectId, runId, key) {
      const db = projectApis.get(projectId)?.db;
      return Boolean(
        db
          ?.prepare(
            `select 1 from orchestrator_command_ledger
           where project_id = ? and run_id = ? and command_type = 'ask_human' and idempotency_key = ?`,
          )
          .get(projectId, runId, key),
      );
    },
    findAlternateWorkerId({ projectId, runId, nodeId, attemptGeneration }) {
      const db = projectApis.get(projectId)?.db;
      if (!db || db.isClosed()) return null;
      const node = db
        .prepare(
          `select n.resolved_driver, n.requires_capabilities, n.placement_json, n.workspace, e.worker_id, e.worker_job_id
           from nodes n left join execution_attempts e
             on e.run_id = n.run_id and e.node_id = n.id and e.attempt_generation = n.attempt_generation
           where n.run_id = ? and n.id = ? and n.attempt_generation = ?
           order by e.started_at desc, e.rowid desc limit 1`,
        )
        .get(runId, nodeId, attemptGeneration) as
        | {
            resolved_driver: string | null;
            requires_capabilities: string | null;
            placement_json: string;
            workspace: string;
            worker_id: string | null;
            worker_job_id: string | null;
          }
        | undefined;
      if (!node) return null;
      const job = node.worker_job_id ? getWorkerJob(hubDb, node.worker_job_id) : null;
      const placement = JSON.parse(node.placement_json) as NodePlacement;
      const decision = routeToWorker(hubDb, {
        projectId,
        excludeWorkerId: node.worker_id ?? placement.workerId,
        driver: job?.driver ?? node.resolved_driver ?? undefined,
        requiresCapabilities: job?.requiresCapabilities ?? JSON.parse(node.requires_capabilities ?? '[]'),
        targetOs: placement.targetOs,
        preferredLabels: placement.preferredLabels,
        requiredLabels: job?.requiredLabels,
        requiresWrite: job?.requiresWrite ?? node.workspace !== 'none',
        writebackRequired: job?.writebackRequired ?? node.workspace !== 'none',
        noProgressTimeoutMs: placement.noProgressTimeoutMs,
      });
      return decision.placement === 'worker' ? decision.worker.id : null;
    },
    async reassignNode(req) {
      const api = projectApis.get(req.projectId);
      if (!api || api.db.isClosed()) throw new Error('PROJECT_NOT_MOUNTED');
      return api.workbenchRuntime.orchestratorReassignNode(
        {
          principal: req.principal,
          projectId: req.projectId,
          surface: 'hub-wakeup',
          hubDb,
          userHome,
          systemActor: createOwnerLocalPrincipal(),
        },
        {
          runId: req.runId,
          nodeId: req.nodeId,
          idempotencyKey: req.idempotencyKey,
          expectedDecisionVersion: req.expectedDecisionVersion,
          expectedAttemptGeneration: req.expectedAttemptGeneration,
          placement: req.overridePlacement,
          reason: req.reason,
        },
      );
    },
    async retryNode(req) {
      const api = projectApis.get(req.projectId);
      if (!api || api.db.isClosed()) throw new Error('PROJECT_NOT_MOUNTED');
      return api.workbenchRuntime.orchestratorRetryNode(
        {
          principal: req.principal,
          projectId: req.projectId,
          surface: 'hub-wakeup',
          hubDb,
          userHome,
          systemActor: createOwnerLocalPrincipal(),
        },
        {
          runId: req.runId,
          nodeId: req.nodeId,
          idempotencyKey: req.idempotencyKey,
          expectedDecisionVersion: req.expectedDecisionVersion,
          expectedAttemptGeneration: req.expectedAttemptGeneration,
          reason: req.reason,
        },
      );
    },
    async askHuman(req) {
      const api = projectApis.get(req.projectId);
      if (!api || api.db.isClosed()) throw new Error('PROJECT_NOT_MOUNTED');
      return api.workbenchRuntime.orchestratorAskHuman(
        {
          principal: req.principal,
          projectId: req.projectId,
          surface: 'hub-wakeup',
          hubDb,
          userHome,
          systemActor: createOwnerLocalPrincipal(),
        },
        {
          runId: req.runId,
          nodeId: req.nodeId,
          idempotencyKey: req.idempotencyKey,
          expectedDecisionVersion: req.expectedDecisionVersion,
          questionText: req.questionText,
          options: req.options,
        },
      );
    },
  });

  function sweepUnhandledWakeupsForProject(projectId: string, api: ApiCaller): void {
    if (hubClosed || !getHubSettings(hubDb).autoOrchestratorEnabled || api.db.isClosed()) return;
    const rows = api.db
      .prepare(
        `select distinct run_id from nodes
         where status in ('failed', 'interrupted')
            or (status in ('paused', 'blocked') and pause_reason = 'worker_attention')`,
      )
      .all() as Array<{ run_id: string }>;
    for (const { run_id: runId } of rows) {
      orchestratorWakeup.notify({ projectId, runId, reason: 'startup_compensation_sweep' });
    }
  }

  let hubClosed = false;

  function onWorkerBudgetSettled(projectId: string, runId: string): void {
    orchestratorWakeup.notify({ projectId, runId, reason: 'worker_budget_settled' });
  }

  let workerLeaseSweepInFlight = false;
  const workerLeaseSweeper = setInterval(() => {
    if (hubClosed || workerLeaseSweepInFlight) return;
    workerLeaseSweepInFlight = true;
    void (async () => {
      try {
        await runLockedWorkerLeaseSweep();
        if (hubClosed) return;
        void flushPendingBudgetOutboxInternal(30).catch(() => {});
        void flushPendingProjectBudgetNotificationsStepInternal().catch(() => {});
        void reconcileOrphanBudgetReservationsStepInternal().catch(() => {});
        void reconcilePendingHandoffsStepInternal(10).catch(() => {});
        void reconcileWritebackCrashStepInternal(10).catch(() => {});
        void sweepOrphanedWritebackLocksStepInternal().catch(() => {});
        void sweepCancelledRunWorkerJobsStepInternal().catch(() => {});
        void sweepUnreconciledEngineRunsStepInternal().catch(() => {});
        void sweepOrchestratorQuestionsAndOutboxStepInternal().catch(() => {});
      } catch {
        // ignore sweeper errors while closing
      } finally {
        workerLeaseSweepInFlight = false;
      }
    })();
  }, 5_000);
  if (typeof workerLeaseSweeper.unref === 'function') workerLeaseSweeper.unref();
  // Flush any durable pending budget settlements, project notifications, unreconciled engine runs & orphan reservations on startup!
  setTimeout(() => {
    void flushPendingBudgetOutboxInternal(30).catch(() => {});
    void flushPendingProjectBudgetNotificationsStepInternal().catch(() => {});
    void reconcileOrphanBudgetReservationsStepInternal(60_000).catch(() => {});
    void sweepUnreconciledEngineRunsStepInternal().catch(() => {});
    void sweepOrchestratorQuestionsAndOutboxStepInternal().catch(() => {});
  }, 100).unref();
  let defaultProjectId = 'proj_default';
  const publicBaseUrl = options.publicBaseUrl?.trim().replace(/\/+$/u, '') || '';
  let runtimeServerOrigin = '';

  const resolveTrustedOrigin = (serverOrigin?: string): { origin: string; rpId: string } => {
    const raw =
      publicBaseUrl ||
      serverOrigin?.trim().replace(/\/+$/u, '') ||
      runtimeServerOrigin ||
      'http://127.0.0.1:3000';
    try {
      const u = new URL(raw);
      return { origin: u.origin, rpId: u.hostname.toLowerCase() };
    } catch {
      return { origin: 'http://127.0.0.1:3000', rpId: '127.0.0.1' };
    }
  };

  type ImTaskDetailLike = {
    questions?: Parameters<typeof openQuestions>[0];
    blueprintEnvelopeViolations?: unknown[];
    runId: string;
    title: string;
    status: string;
    pauseReason?: string | null;
    currentNodeId?: string | null;
    prompt: string;
    decisionVersion?: number;
    blueprint?: {
      summary?: string;
      nodes?: Array<{
        id?: string;
        name: string;
        roleId: string;
        overrideDriver?: string;
        overrideModel?: string;
      }>;
    } | null;
    nodes: Array<{ id: string; name: string; status?: string; summary?: string | null }>;
  };

  // MF-B5 + Bonus: Construct IM cards using ONLY safe structured state & blueprint plan steps — NEVER raw user prompt!
  const buildSafeImCard = (
    projectId: string,
    projectName: string,
    detail: ImTaskDetailLike,
    baseUrl?: string,
  ): ImStatusCardPayload => {
    const curNode = detail.nodes.find((n) => n.id === detail.currentNodeId);
    const doneCount = detail.nodes.filter((n) => n.status === 'passed').length;
    const pauseNotes: Record<string, string> = {
      confirm_checkpoint: '等待人工批准常规确认点',
      blueprint_review: '动态工作流计划已生成，等待确认后开始执行',
      merge_conflict: '存在分支合并冲突，请前往 Web 端处理',
      awaiting_external: '等待外部代理完成并回传交接结果',
      budget_exceeded: '已触发 Run 级预算熔断，请调整预算后再恢复',
      awaiting_worker_approval: '等待跨边界远端执行审批',
      worker_attention: '远端节点需要处理',
      awaiting_human_answer: '等待人工答复',
      user_pause: '已由人工暂停',
    };
    const pauseNote = pauseNotes[detail.pauseReason ?? ''];
    const bpSteps =
      detail.pauseReason === 'blueprint_review' && detail.blueprint?.nodes?.length
        ? [
            `**待确认执行步骤（共 ${detail.blueprint.nodes.length} 步）**：`,
            ...detail.blueprint.nodes.slice(0, 8).map((bn, idx) => {
              const target = bn.overrideDriver
                ? `${bn.overrideDriver}${bn.overrideModel ? `/${bn.overrideModel}` : ''}`
                : '角色默认 Agent';
              return `${idx + 1}. ${bn.name}（角色：\`${bn.roleId}\` · ${target}）`;
            }),
            ...(detail.blueprint.nodes.length > 8
              ? [`… 其余 ${detail.blueprint.nodes.length - 8} 步请在 Web 端查看完整计划`]
              : []),
          ]
        : [];
    const summaryLines = [
      `进度：${doneCount}/${detail.nodes.length} 节点已完成`,
      ...(curNode ? [`当前节点：${curNode.name}`] : []),
      ...(pauseNote ? [`说明：${pauseNote}`] : []),
      ...bpSteps,
      ...(detail.pauseReason === 'blueprint_review'
        ? [`蓝图待人工确认 · 决策版本 v${detail.decisionVersion ?? 0}`,
          ...(detail.blueprintEnvelopeViolations?.length ? ['风险范围扩大，请 Owner 审阅。'] : [])]
        : []),
      ...openQuestions(detail.questions).slice(0, 5).map(q =>
        `待回答：${q.questionText.slice(0, 160)}\n/answer ${detail.runId} ${q.id} <答复>`),
    ];
    const origin = resolveTrustedOrigin(baseUrl).origin;
    const isHighRiskPause =
      detail.pauseReason === 'blueprint_review' ||
      detail.pauseReason === 'awaiting_worker_approval' ||
      detail.pauseReason === 'merge_conflict' ||
      detail.pauseReason === 'budget_exceeded';
    return {
      projectId,
      projectName,
      runId: detail.runId,
      title: `任务 ${detail.runId.slice(-8)} · ${detail.status}`,
      status: detail.status,
      pauseReason: detail.pauseReason,
      currentNodeName: curNode ? redactSecrets(curNode.name).content : null,
      summaryMarkdown: redactSecrets(summaryLines.join('\n')).content,
      webDeepLink: sessionLink(origin, projectId, detail.runId, taskView(detail)),
      decisionVersion: detail.decisionVersion ?? 0,
      allowApproveCheckpoint:
        !isHighRiskPause &&
        detail.status === 'paused' &&
        detail.pauseReason === 'confirm_checkpoint',
      allowConfirmBlueprint: false,
      allowPause: detail.status === 'running',
      allowResume: detail.status === 'paused' && detail.pauseReason === 'user_pause',
      requiresStrongWebAction: isHighRiskPause,
    };
  };

  async function notifyTaskLifecycle(
    projectId: string,
    projectName: string,
    runId: string,
    eventType: string,
    notifyOptions?: {
      rethrow?: boolean;
      frozenBudgetNotification?: { id: string; tripReason?: string | null };
    },
  ) {
    try {
      const api = projectApis.get(projectId);
      if (!api) return;
      const detailRes = (await api.task.get({ runId })) as {
        task: Omit<ImTaskDetailLike, 'nodes'> & {
          nodes: Array<{
            id: string;
            name: string;
            status: string;
            executionTarget?: string;
            resolvedExecutionTarget?: string;
            workspace?: 'worktree' | 'none';
            requiresWrite?: boolean;
            writeScope?: string[];
            attemptGeneration?: number;
            driver?: string;
          }>;
          activeHandoff?: {
            task?: {
              requestId?: string;
              nodeId?: string;
              targetAgent?: string;
              requiredCapabilities?: string[];
              sourceCommit?: string | null;
            };
            executionPrompt?: string;
            copyablePrompt?: string;
            handoffToken?: string | null;
          } | null;
        };
      };
      const detail = detailRes.task;

      // M2 Auto-Claim Bridge (Journey B + P0-05 + P0-06 + P0-07 + P1-08 + P1-09):
      // - NEVER auto-claim `human` executionTarget or `targetAgent === 'human'` nodes!
      // - Derive `requiresWrite` from authoritative runtime node `requiresWrite` / `workspace !== 'none'`!
      // - Pass sanitized, token-free `executionPrompt` + `hasGitBundle` / `sourceCommit` so production Worker executes end-to-end!
      // - Store `handoffToken` strictly in `internalHandoffToken` (NEVER inside payload_json!).
      // - Respect persistent `(project_id, run_id, request_id)` uniqueness even if prior job is `interrupted`!
      // Frozen budget notifications MUST NEVER run ordinary handoff auto-claim/routing! (C4-MF-25)
      const frozenBudgetEarly = notifyOptions?.frozenBudgetNotification;
      if (
        !frozenBudgetEarly &&
        (eventType === 'handoff/offered' || detail.pauseReason === 'awaiting_external') &&
        detail.activeHandoff?.task?.requestId
      ) {
        const reqId = detail.activeHandoff.task.requestId;
        const handoffNodeId = detail.activeHandoff.task.nodeId || detail.currentNodeId || '';
        const nodeRec = detail.nodes.find((n) => n.id === handoffNodeId);
        const isHumanTarget =
          detail.activeHandoff.task.targetAgent === 'human' ||
          nodeRec?.executionTarget === 'human' ||
          nodeRec?.resolvedExecutionTarget === 'human';
        const isExternalAutoEligible =
          !isHumanTarget &&
          (nodeRec?.resolvedExecutionTarget === 'external' ||
            nodeRec?.executionTarget === 'external');

        const existingAny = hubDb
          .prepare(
            'select id from hub_worker_jobs where project_id = ? and run_id = ? and request_id = ?',
          )
          .get(projectId, runId, reqId);

        if (isExternalAutoEligible && !existingAny) {
          const reqCaps = Array.isArray(detail.activeHandoff.task.requiredCapabilities)
            ? detail.activeHandoff.task.requiredCapabilities
            : [];
          // P0-07: Authoritative write mode derived from runtime `workspace !== 'none'` (fail-safe to true if absent!)
          const requiresWrite =
            typeof nodeRec?.requiresWrite === 'boolean'
              ? nodeRec.requiresWrite
              : nodeRec?.workspace !== undefined
                ? nodeRec.workspace !== 'none'
                : true;
          const driver = nodeRec?.driver && nodeRec.driver !== 'human' ? nodeRec.driver : null;
          const handoffToken = detail.activeHandoff.handoffToken ?? null;

          // P0-06: Build sanitized, token-free execution prompt for remote Worker
          let rawPrompt =
            typeof detail.activeHandoff.executionPrompt === 'string' &&
            detail.activeHandoff.executionPrompt.trim()
              ? detail.activeHandoff.executionPrompt.trim()
              : typeof detail.activeHandoff.copyablePrompt === 'string' &&
                  detail.activeHandoff.copyablePrompt.trim()
                ? (detail.activeHandoff.copyablePrompt.split(/\n## 完成后的回传方式/u)[0] ?? '').trim()
                : `请完成任务「${detail.title}」节点「${nodeRec?.name ?? handoffNodeId}」(${reqId})。`;
          if (handoffToken) {
            rawPrompt = rawPrompt.split(handoffToken).join('[REDACTED]');
          }
          const sanitizedPrompt = redactSecrets(rawPrompt).content.trim();
          const projRec = getHubProject(hubDb, projectId);
          const sourceCommit =
            typeof detail.activeHandoff.task.sourceCommit === 'string' &&
            detail.activeHandoff.task.sourceCommit.trim()
              ? detail.activeHandoff.task.sourceCommit.trim()
              : null;
          const hasGitBundle = Boolean(projRec?.repoPath && isGitRepoDir(projRec.repoPath));
          const resolvedSourceCommit =
            sourceCommit && /^[0-9a-f]{40}$/iu.test(sourceCommit)
              ? sourceCommit.toLowerCase()
              : hasGitBundle && projRec?.repoPath
                ? resolveGitOidSync(projRec.repoPath, sourceCommit ?? 'HEAD')
                : null;
          const writebackRequired = Boolean(requiresWrite && hasGitBundle && resolvedSourceCommit);
          // Read authoritative `nodes.write_scope_json` directly from project DB & validate strictly (never silently drop corrupted scope to []!)
          let writebackWriteScope: string[] | null = null;
          let writebackAttemptGeneration =
            typeof nodeRec?.attemptGeneration === 'number' ? nodeRec.attemptGeneration : 1;
          if (handoffNodeId) {
            const authNodeRow = api.db
              .prepare(
                `select write_scope_json, attempt_generation from nodes where id = ? and run_id = ?`,
              )
              .get(handoffNodeId, runId) as
              | { write_scope_json: string | null; attempt_generation: number | null }
              | undefined;
            if (!authNodeRow) {
              return;
            }
            try {
              const strictScope = parseWriteScopeJsonStrict(authNodeRow.write_scope_json);
              writebackWriteScope = strictScope.length > 0 ? strictScope : null;
            } catch {
              // Corrupted write_scope_json: refuse to auto-claim/dispatch with relaxed scope!
              return;
            }
            if (typeof authNodeRow.attempt_generation === 'number') {
              writebackAttemptGeneration = authNodeRow.attempt_generation;
            }
          }

          const route = routeToWorker(hubDb, {
            projectId,
            requiresCapabilities: reqCaps,
            requiresWrite,
            writebackRequired,
            driver: driver ?? undefined,
          });
          if (route.placement === 'worker' && handoffToken) {
            try {
              enqueueWorkerJob(hubDb, {
                projectId,
                workspaceDbId: getProjectWorkspaceDbId(api.db),
                runId,
                nodeId: handoffNodeId || 'handoff',
                requestId: reqId,
                jobKind: 'handoff_claim',
                driver: driver ?? undefined,
                targetWorkerId: route.worker.id,
                requiresCapabilities: reqCaps,
                requiresWrite,
                writebackRequired,
                writebackSourceCommit: writebackRequired ? resolvedSourceCommit : null,
                writebackWriteScope:
                  writebackRequired && writebackWriteScope ? writebackWriteScope : undefined,
                // Always freeze node attempt_generation for ALL project-bound handoffs (both read-only & writable, R4-02)!
                writebackAttemptGeneration,
                crossBoundaryApproved: !route.crossBoundaryApprovalRequired,
                approvedWorkerId: !route.crossBoundaryApprovalRequired ? route.worker.id : null,
                approvedTrustZone: null,
                internalHandoffToken: handoffToken,
                payload: {
                  requestId: reqId,
                  title: detail.title,
                  prompt: sanitizedPrompt,
                  requiredCapabilities: reqCaps,
                  ...(resolvedSourceCommit ? { sourceCommit: resolvedSourceCommit } : sourceCommit ? { sourceCommit } : {}),
                  ...(hasGitBundle ? { hasGitBundle: true } : {}),
                  ...(writebackRequired ? { writebackRequired: true } : {}),
                },
                actor: createOwnerLocalPrincipal(),
              });
            } catch {
              // Concurrent unique index conflict — already enqueued once; never duplicate!
            }
          }
        }
      }

      // 1) MF-B14/B15 (#10) & C-MF-22: Frozen budget notification branch NEVER depends on current Run status!
      //    Ordinary lifecycle path skips `budget_exceeded` (budget notifications are delivered strictly via `frozenBudgetNotification`).
      const frozenBudget = notifyOptions?.frozenBudgetNotification;
      if (!frozenBudget && eventType === 'node/status' && detail.pauseReason === 'budget_exceeded') {
        return;
      }
      let pushType: 'needs_you' | 'task_completed' | 'task_failed' | null = null;
      let pushStatus = detail.pauseReason || detail.status;
      if (frozenBudget) {
        pushType = 'needs_you';
        pushStatus = 'budget_exceeded';
      } else if (
        eventType === 'checkpoint/waiting' ||
        eventType === 'handoff/offered' ||
        (detail.status === 'paused' &&
          (detail.pauseReason === 'confirm_checkpoint' ||
            detail.pauseReason === 'blueprint_review' ||
            detail.pauseReason === 'awaiting_human_answer' ||
            detail.pauseReason === 'merge_conflict' ||
            detail.pauseReason === 'budget_exceeded' ||
            detail.pauseReason === 'awaiting_worker_approval' ||
            detail.pauseReason === 'worker_attention' ||
            detail.pauseReason === 'awaiting_external'))
      ) {
        pushType = 'needs_you';
      } else if (detail.status === 'passed') {
        pushType = 'task_completed';
      } else if (detail.status === 'failed') {
        pushType = 'task_failed';
      }
      if (!pushType) return;

      // Deduplicate repeated notifications using notification-scoped key when frozenBudget is present (closes C-MF-22!)
      const stateKey = frozenBudget
        ? `budget:${projectId}:${runId}:${frozenBudget.id}`
        : `${projectId}:${runId}`;
      const stateSig = frozenBudget
        ? `budget:${frozenBudget.id}`
        : `${pushType}:${detail.status}:${detail.pauseReason ?? ''}:${detail.decisionVersion ?? 0}`;
      if (lastNotifiedState.get(stateKey) === stateSig) {
        return;
      }

      const pushPayload = buildSanitizedPushPayload({
        type: pushType,
        projectId,
        runId,
        projectName,
        status: pushStatus,
        ...(frozenBudget ? { idempotencyKey: frozenBudget.id } : {}),
      });
      let hadDeliveryFailure = false;
      const pushRes = await dispatchWebPushNotifications(hubDb, {
        userHome,
        payload: pushPayload,
        fetchFn: options.pushFetchFn,
      });
      if (pushRes.failed > 0) {
        hadDeliveryFailure = true;
        if (notifyOptions?.rethrow) {
          throw new Error(
            `WEB_PUSH_DELIVERY_FAILED: ${pushRes.failed} Web Push 投递失败，需保留待重试。`,
          );
        }
      }

      // 2) MF-B14 + SF-05-R3 + MF-R2-02 + C3-MF-22: Pin adapter & configGen; for frozen budget notifications
      // construct IM card strictly from frozen budget snapshot (never live Run state!), and NEVER mark delivered on mid-fanout switch!
      const notifyAdapter = larkAdapter;
      const notifyGen = larkConfigGen;
      if (notifyAdapter?.status().connected) {
        const routes = listImTaskRoutes(hubDb, projectId, runId);
        if (routes.length > 0) {
          const cardDetail = frozenBudget
            ? {
                ...detail,
                status: 'paused',
                pauseReason: 'budget_exceeded',
                title: frozenBudget.tripReason
                  ? `${detail.title}（预算熔断：${frozenBudget.tripReason.slice(0, 80)}）`
                  : `${detail.title}（预算熔断）`,
              }
            : detail;
          const card = buildSafeImCard(projectId, projectName, cardDetail, runtimeServerOrigin || undefined);
          for (const route of routes) {
            if (
              notifyGen !== larkConfigGen ||
              larkAdapter !== notifyAdapter ||
              !notifyAdapter.status().connected
            ) {
              hadDeliveryFailure = true;
              if (notifyOptions?.rethrow) {
                throw new Error('IM_ADAPTER_SWITCHED_MID_FANOUT: IM 渠道在扇出期间切换或断开，需保留重试。');
              }
              break;
            }
            if (route.channel !== 'lark') continue;
            const binding = hubDb.prepare('select external_user_id from hub_im_bindings where id = ?')
              .get(route.bindingId) as { external_user_id: string } | undefined;
            if (!binding) continue;
            const bound = resolveBoundImPrincipal(hubDb, {
              channel: route.channel, externalUserId: binding.external_user_id,
              externalChatId: route.chatId, chatType: 'unknown', cardRoute: { projectId, runId },
            });
            if (bound?.binding.id !== route.bindingId || !canAccessProject(bound.principal, projectId)) continue;
            try {
              await notifyAdapter.sendStatusCard(route.chatId, card);
            } catch (imErr) {
              hadDeliveryFailure = true;
              if (notifyOptions?.rethrow) throw imErr;
            }
          }
        }
      }

      // NEVER record dedup state if ANY Push or IM channel failed (even for fire-and-forget callers!)
      if (!hadDeliveryFailure) {
        lastNotifiedState.set(stateKey, stateSig);
        if (lastNotifiedState.size > 500) {
          const firstKey = lastNotifiedState.keys().next().value;
          if (firstKey) lastNotifiedState.delete(firstKey);
        }
      }
    } catch (err) {
      if (notifyOptions?.rethrow) throw err;
      // non-fatal notification fan-out for fire-and-forget callers
    }
  }

  // Ensure default project is registered in Hub DB if it's a valid git repo
  if (isGitRepoDir(defaultRoot)) {
    const existing = getHubProjectByPath(hubDb, defaultRoot);
    if (existing) {
      defaultProjectId = existing.id;
    } else {
      const added = addHubProject(
        hubDb,
        { repoPath: defaultRoot, name: basename(defaultRoot) || 'Default Project' },
        toAuditActor(createOwnerLocalPrincipal()),
      );
      defaultProjectId = added.id;
    }
  }
  projectRootsById.set(defaultProjectId, defaultRoot);

  async function mountProject(
    projectId: string,
    repoPath: string,
    mountOptions: { allowAutoInit?: boolean } = {},
  ): Promise<ApiCaller> {
    const allowAutoInit = mountOptions.allowAutoInit !== false;
    const dbPath = join(repoPath, '.tekon', 'tekon.sqlite');
    if (!allowAutoInit && !existsSync(dbPath)) {
      throw new ApiError(
        'CONFLICT',
        `PROJECT_DB_NOT_INITIALIZED: 项目数据库不存在，后台巡检/恢复拒绝自动创建空库 (${dbPath})。`,
      );
    }
    const existing = projectApis.get(projectId);
    if (existing) return existing;
    const inflight = pendingMounts.get(projectId);
    if (inflight) return inflight;

    const task = (async () => {
      // Auto-initialize `.tekon/tekon.sqlite` ONLY on explicit foreground mounts (`allowAutoInit: true`).
      // Background sweepers & crash recovery pass `allowAutoInit: false` and open SQLite with `fileMustExist: true`
      // so even a TOCTOU disappearance between check and open NEVER creates an empty database!
      if (!existsSync(dbPath)) {
        if (!allowAutoInit) {
          throw new ApiError(
            'CONFLICT',
            `PROJECT_DB_NOT_INITIALIZED: 项目数据库不存在，后台巡检/恢复拒绝自动创建空库 (${dbPath})。`,
          );
        }
        mkdirSync(join(repoPath, '.tekon'), { recursive: true });
        const initDb = openTekonDatabase({ filename: dbPath });
        try {
          migrateDatabase(initDb);
        } finally {
          initDb.close();
        }
      }

      const caller = await createApiCaller({
        projectRoot: repoPath,
        env: options.env,
        workbenchDiscovery: options.workbenchDiscovery,
        workbenchResolver: options.workbenchResolver,
        circuitBreaker,
        getHubSettings: () => getHubSettings(hubDb),
        placementHubBridgeFactory: (projDb) =>
          createPlacementBridgeForProject(projectId, projDb),
        userHome,
        fileMustExist: !allowAutoInit,
        onBeforeOpenProjectDb: options.onBeforeOpenProjectDb,
      });
      projectApis.set(projectId, caller);
      const projName = getHubProject(hubDb, projectId)?.name ?? (basename(repoPath) || 'Project');
      if (typeof caller.bus?.subscribeAll === 'function') {
        const unsub = caller.bus.subscribeAll((ev) => {
          // MF-B14/B15 (#10 + R3-04): Subscribe to ALL real terminal/pause events emitted by WorkbenchRuntime!
          if (
            ev.type === 'checkpoint/waiting' ||
            ev.type === 'blueprint/updated' ||
            ev.type === 'handoff/offered' ||
            ev.type === 'workflow/status' ||
            ev.type === 'node/status'
          ) {
            const payload = ev.payload as
              | {
                  runId?: unknown;
                  pauseReason?: unknown;
                  deliveryManagedByHub?: unknown;
                  questionId?: unknown;
                  status?: unknown;
                }
              | undefined;
            const runId = typeof payload?.runId === 'string' ? payload.runId : '';
            if (runId) {
              if (ev.type === 'node/status' && payload?.pauseReason === 'budget_exceeded') {
                // Node-level budget pause is immediately followed by Run-level `workflow/status` ->
                // NEVER fire a parallel Push from `node/status`!
                return;
              }
              if (ev.type === 'workflow/status' && payload?.pauseReason === 'budget_exceeded') {
                if (payload?.deliveryManagedByHub === true) {
                  // Already handled by Hub's authoritative `deliverSingleBudgetNotification` -> ZERO double-send!
                  return;
                }
                // Workbench-originated budget trip -> route through Hub's single durable claim/confirm pipeline!
                void emitRemoteBudgetTrippedNotification(projectId, caller, runId);
                return;
              }
              void notifyTaskLifecycle(projectId, projName, runId, ev.type);
              // M4-G3: Event-driven orchestrator wakeup on node/run failure or worker_attention (zero polling)
              const evStatus = typeof payload?.status === 'string' ? payload.status : '';
              const evPause = typeof payload?.pauseReason === 'string' ? payload.pauseReason : '';
              // An answer can expose another failed node. The command ledger skips answered attempts.
              const isAnswer = ev.type === 'workflow/status' && typeof payload?.questionId === 'string';
              if (
                (ev.type === 'node/status' || ev.type === 'workflow/status') &&
                (evStatus === 'failed' ||
                  (!isAnswer && (evStatus === 'interrupted' || evPause === 'worker_attention')))
              ) {
                orchestratorWakeup.notify({
                  projectId,
                  runId,
                  reason: `${ev.type}:${evStatus || evPause}`,
                });
              }
            }
          }
        });
        busUnsubs.push(unsub);
      }
      // M4-G3: One-shot startup compensation sweep for unhandled failed/worker_attention runs (at-least-once)
      sweepUnhandledWakeupsForProject(projectId, caller);
      return caller;
    })();

    pendingMounts.set(projectId, task);
    try {
      return await task;
    } finally {
      pendingMounts.delete(projectId);
    }
  }

  // Eagerly mount the default project so startup errors surface immediately
  await mountProject(defaultProjectId, defaultRoot);

  function closePrincipalStreams(principalId: string): void {
    const streams = activeSseByPrincipal.get(principalId);
    if (!streams) return;
    for (const res of streams) {
      try {
        if (!res.writableEnded) {
          res.write('event: auth/revoked\ndata: {"reason":"principal_revoked"}\n\n');
          res.end();
        }
      } catch {
        // ignore closed socket
      }
    }
    activeSseByPrincipal.delete(principalId);
  }

  async function resolveInitializedProjectApi(projectId?: string): Promise<ApiCaller> {
    const targetId = projectId?.trim() || defaultProjectId;
    // Unregistered non-Git default project (`proj_default` without a Hub registry row):
    // NEVER call `assertRegisteredProjectRepoIdentity` (which would throw PROJECT_NOT_FOUND and
    // evict its active foreground connection & fallback root mapping!). Still enforce `requireInitializedDb: true`!
    if (
      targetId === defaultProjectId &&
      defaultProjectId === 'proj_default' &&
      !getHubProject(hubDb, targetId)
    ) {
      return resolveProjectApi(targetId, { requireInitializedDb: true });
    }
    try {
      assertRegisteredProjectRepoIdentity(hubDb, targetId, { requireInitializedDb: true });
    } catch (err) {
      const stale = projectApis.get(targetId);
      if (stale) {
        projectApis.delete(targetId);
        await stale.close().catch(() => {});
      }
      projectRootsById.delete(targetId);
      throw err;
    }
    return resolveProjectApi(targetId, { requireInitializedDb: true });
  }

  async function resolveProjectApi(
    projectId?: string,
    resolveOptions: { requireInitializedDb?: boolean } = {},
  ): Promise<ApiCaller> {
    const targetId = projectId?.trim() || defaultProjectId;
    const requireInitializedDb = resolveOptions.requireInitializedDb === true;
    const evictCached = async () => {
      const stale = projectApis.get(targetId);
      if (stale) {
        projectApis.delete(targetId);
        await stale.close().catch(() => {});
      }
      projectRootsById.delete(targetId);
    };

    // MF-06: Always re-verify registered Hub project identity & git fingerprint before serving!
    const rec = getHubProject(hubDb, targetId);
    if (rec) {
      const refreshed = refreshHubProjectStatus(hubDb, targetId);
      if (refreshed.status === 'repo_mismatch') {
        await evictCached();
        throw new ApiError(
          'CONFLICT',
          `REPO_MISMATCH: 项目 '${refreshed.name}' 对应目录的 Git 仓库指纹已变化，请先执行 rebind 确认。`,
        );
      }
      if (refreshed.status === 'unavailable' || !existsSync(refreshed.repoPath)) {
        await evictCached();
        throw new ApiError(
          'CONFLICT',
          `PROJECT_UNAVAILABLE: 项目目录不可达：${refreshed.repoPath}`,
        );
      }
      if (requireInitializedDb && refreshed.status === 'uninitialized') {
        await evictCached();
        throw new ApiError(
          'CONFLICT',
          `PROJECT_DB_NOT_INITIALIZED: 项目 '${refreshed.name}' 尚未初始化数据库，拒绝后台自动建库。`,
        );
      }
      const prevRoot = projectRootsById.get(refreshed.id);
      if (prevRoot && prevRoot !== refreshed.repoPath) {
        await evictCached();
      }
      projectRootsById.set(refreshed.id, refreshed.repoPath);
      return mountProject(refreshed.id, refreshed.repoPath, {
        allowAutoInit: !requireInitializedDb,
      });
    }

    // Non-git fallback default project (unit test tmp dir without `.git`)
    if (targetId === defaultProjectId && defaultProjectId === 'proj_default') {
      const fallbackRoot = projectRootsById.get(targetId);
      if (fallbackRoot && existsSync(fallbackRoot)) {
        return mountProject(targetId, fallbackRoot, {
          allowAutoInit: !requireInitializedDb,
        });
      }
    }

    await evictCached();
    throw new ApiError('NOT_FOUND', `PROJECT_NOT_FOUND: 未找到项目 '${targetId}'。`);
  }

  return {
    hubDb,
    circuitBreaker,
    defaultProjectId,
    userHome,

    setServerOrigin(origin: string) {
      runtimeServerOrigin = origin.trim().replace(/\/+$/u, '');
    },

    getProjectApi: resolveProjectApi,
    getInitializedProjectApi: resolveInitializedProjectApi,
    getMountedProjectApi(projectId?: string): ApiCaller | null {
      const targetId = projectId?.trim() || defaultProjectId;
      return projectApis.get(targetId) ?? null;
    },
    async sweepOrchestratorQuestionsAndOutboxStep(): Promise<void> {
      await sweepOrchestratorQuestionsAndOutboxStepInternal();
    },
    async triggerOrchestratorWakeup(
      projectId: string,
      runId: string,
      reason = 'manual_trigger',
    ): Promise<WakeupDecisionOutcome> {
      return orchestratorWakeup.evaluateNow({ projectId, runId, reason });
    },

    getProjectFingerprint(projectId: string): string | null {
      const rec = getHubProject(hubDb, projectId);
      return rec?.gitFingerprint ?? null;
    },

    isProjectStillValid(projectId: string, expectedFingerprint: string | null): boolean {
      if (projectId === defaultProjectId && defaultProjectId === 'proj_default') {
        return existsSync(defaultRoot);
      }
      const rec = getHubProject(hubDb, projectId);
      if (!rec) return false;
      try {
        const refreshed = refreshHubProjectStatus(hubDb, projectId);
        if (refreshed.status === 'repo_mismatch' || refreshed.status === 'unavailable') {
          return false;
        }
        if (expectedFingerprint && refreshed.gitFingerprint !== expectedFingerprint) {
          return false;
        }
        return true;
      } catch {
        return false;
      }
    },

    registerSseStream(principalId: string, response: ServerResponse): () => void {
      let set = activeSseByPrincipal.get(principalId);
      if (!set) {
        set = new Set();
        activeSseByPrincipal.set(principalId, set);
      }
      set.add(response);
      return () => {
        const s = activeSseByPrincipal.get(principalId);
        if (!s) return;
        s.delete(response);
        if (s.size === 0) activeSseByPrincipal.delete(principalId);
      };
    },

    closePrincipalStreams,

    dispatchHubProcedure({ path, rawInput, principal, serverOrigin, projectId: reqProjectId, hasValidStepUp, surface = 'web', deviceId }) {
      if (!isHubLevelProcedure(path)) return null;
      return (async () => {
        try {
          const inp = (rawInput ?? {}) as Record<string, unknown>;
          const trustedOrigin = resolveTrustedOrigin(serverOrigin);
          switch (path) {
            case 'orchestratorSession.list':
            case 'orchestratorSession.get':
            case 'orchestratorSession.create':
            case 'orchestratorSession.attachRun':
            case 'orchestratorSession.sendMessage':
              return await dispatchSession({
                hubDb, principal, projectId: reqProjectId ?? defaultProjectId, surface: surface === 'relay' ? 'web' : surface, deviceId,
                userHome, origin: '', resolveApi: resolveProjectApi,
              }, path, inp);
            case 'hub.listProjects': {
              const projects: HubProjectRecord[] = listHubProjects(hubDb, {
                allowedProjectIds: principal.projectIds,
                refresh: Boolean(inp.refresh),
              });
              // MF-03: Only include non-git fallback default project if principal can access it!
              const hasDefault = projects.some((p) => p.id === defaultProjectId);
              const canSeeDefault =
                defaultProjectId === 'proj_default' &&
                canAccessProject(principal, defaultProjectId);
              const allProjects =
                hasDefault || !canSeeDefault
                  ? projects
                  : [
                      {
                        id: defaultProjectId,
                        name: basename(defaultRoot) || 'Default Project',
                        repoPath: defaultRoot,
                        gitFingerprint: null,
                        status: 'available' as const,
                        lastCheckedAt: new Date().toISOString(),
                        createdAt: new Date().toISOString(),
                        updatedAt: new Date().toISOString(),
                      },
                      ...projects,
                    ];
              const visibleDefault = allProjects.some((p) => p.id === defaultProjectId)
                ? defaultProjectId
                : (allProjects[0]?.id ?? '');
              return { defaultProjectId: visibleDefault, projects: allProjects };
            }
            case 'hub.addProject': {
              const project = addHubProject(
                hubDb,
                {
                  repoPath: String(inp.repoPath ?? ''),
                  name: typeof inp.name === 'string' ? inp.name : undefined,
                },
                toAuditActor(principal),
              );
              projectRootsById.set(project.id, project.repoPath);
              return { project };
            }
            case 'hub.renameProject': {
              const targetPid = String(inp.projectId ?? '');
              // MF-03: Enforce project scope before renaming!
              if (!canAccessProject(principal, targetPid)) {
                throw new ApiError(
                  'FORBIDDEN',
                  `PROJECT_ACCESS_DENIED: 当前令牌无权修改项目 '${targetPid}'。`,
                );
              }
              const project = renameHubProject(
                hubDb,
                targetPid,
                String(inp.name ?? ''),
                toAuditActor(principal),
              );
              return { project };
            }
            case 'hub.rebindProject': {
              const project = rebindHubProjectPath(
                hubDb,
                String(inp.projectId ?? ''),
                String(inp.repoPath ?? ''),
                toAuditActor(principal),
              );
              projectRootsById.set(project.id, project.repoPath);
              const prevApi = projectApis.get(project.id);
              if (prevApi) {
                projectApis.delete(project.id);
                await prevApi.close();
              }
              return { project };
            }
            case 'hub.removeProject': {
              const pid = String(inp.projectId ?? '');
              removeHubProject(hubDb, pid, {
                actor: toAuditActor(principal),
              });
              const prevApi = projectApis.get(pid);
              if (prevApi) {
                projectApis.delete(pid);
                await prevApi.close();
              }
              projectRootsById.delete(pid);
              return { removed: true };
            }
            case 'hub.getSettings': {
              return { settings: getHubSettings(hubDb) };
            }
            case 'hub.updateSettings': {
              const patch = { ...(inp as Record<string, unknown>) };
              // M4-G3: Explicit Owner authorization binding for event-driven auto-orchestrator
              const curSettings = getHubSettings(hubDb);
              const effectiveAutoEnabled =
                typeof patch.autoOrchestratorEnabled === 'boolean'
                  ? patch.autoOrchestratorEnabled
                  : Boolean(curSettings.autoOrchestratorEnabled);
              const effectiveAutoPid =
                'autoOrchestratorPrincipalId' in patch
                  ? typeof patch.autoOrchestratorPrincipalId === 'string' &&
                    patch.autoOrchestratorPrincipalId.trim()
                    ? patch.autoOrchestratorPrincipalId.trim()
                    : null
                  : (curSettings.autoOrchestratorPrincipalId ?? null);
              if (
                effectiveAutoEnabled &&
                ('autoOrchestratorEnabled' in patch || 'autoOrchestratorPrincipalId' in patch)
              ) {
                if (!effectiveAutoPid || !isPrincipalActive(hubDb, effectiveAutoPid)) {
                  throw new Error(
                    'AUTO_ORCHESTRATOR_PRINCIPAL_REQUIRED: 开启事件驱动自动主控重规划前，必须显式绑定一个有效且未吊销的 orchestrator 主体。',
                  );
                }
                const validOrch = listHubPrincipals(hubDb, {
                  kind: 'orchestrator',
                  includeRevoked: false,
                }).find((p) => p.id === effectiveAutoPid);
                if (!validOrch) {
                  throw new Error(
                    `AUTO_ORCHESTRATOR_PRINCIPAL_INVALID: 主体 '${effectiveAutoPid}' 不是有效的 orchestrator 主体。`,
                  );
                }
              }
              const hasLarkProfile = 'larkProfile' in patch;
              const hasLarkFields = hasLarkProfile || 'larkAutoStart' in patch;
              if (hasLarkProfile && patch.larkProfile === null) {
                patch.larkProfile = undefined;
              }
              if (hasLarkFields) {
                // MF-01: Serialize DB read/merge/write + adapter hot-switch in the SAME queue as im.updateConfig!
                const updated = await updateSerializedHubAndLarkConfig(
                  patch as Partial<HubSettings>,
                  hasLarkProfile,
                  principal,
                );
                if (updated.restartError) {
                  throw new Error(`LARK_RESTART_FAILED: ${updated.restartError}`);
                }
                return { settings: updated.settings };
              }
              const settings = updateHubSettings(
                hubDb,
                patch as Partial<HubSettings>,
                principal,
              );
              return { settings };
            }
            case 'token.list': {
              return {
                principals: listHubPrincipals(hubDb, {
                  viewer: principal,
                  includeRevoked: Boolean(inp.includeRevoked),
                }),
              };
            }
            case 'token.create': {
              const issued = issueScopedToken(hubDb, {
                label: String(inp.label ?? ''),
                scopes: Array.isArray(inp.scopes)
                  ? (inp.scopes as PrincipalScope[])
                  : ['read'],
                projectIds: Array.isArray(inp.projectIds)
                  ? (inp.projectIds as string[])
                  : [defaultProjectId],
                ttlDays: typeof inp.ttlDays === 'number' ? inp.ttlDays : 30,
                issuer: principal,
              });
              return issued;
            }
            case 'token.revoke': {
              const targetId = String(inp.principalId ?? '');
              const affectedJobs = (
                hubDb
                  .prepare(
                    `select j.id from hub_worker_jobs j
                     join hub_workers w on w.id = j.assigned_worker_id
                     where w.principal_id = ? and j.status in ('leased', 'running')`,
                  )
                  .all(targetId) as Array<{ id: string }>
              ).map((r) => r.id);
              revokeHubPrincipal(hubDb, targetId, principal);
              closePrincipalStreams(targetId);
              if (affectedJobs.length > 0) {
                const interrupted = affectedJobs.filter((jid) => {
                  const row = hubDb
                    .prepare('select status from hub_worker_jobs where id = ?')
                    .get(jid) as { status?: string } | undefined;
                  return row?.status === 'interrupted';
                });
                await settleInterruptedRemoteBudgetsInternal(interrupted);
              }
              return { revoked: true };
            }
            case 'tool.listSkills': {
              return { skills: listGlobalSkills(userHome) };
            }
            case 'tool.addSkill': {
              const skill = addSkillFromDir(String(inp.sourceDir ?? ''), {
                id: typeof inp.id === 'string' ? inp.id : undefined,
                userHome,
              });
              return { skill };
            }
            case 'tool.removeSkill': {
              return {
                removed: removeGlobalSkill(String(inp.id ?? ''), userHome),
              };
            }
            case 'tool.listMcps': {
              return { servers: listTrustedMcpServers(userHome) };
            }
            case 'tool.addMcp': {
              const server = addTrustedMcpServer(
                {
                  id: String(inp.id ?? ''),
                  name: typeof inp.name === 'string' ? inp.name : undefined,
                  command: String(inp.command ?? ''),
                  args: Array.isArray(inp.args) ? (inp.args as string[]) : [],
                  envNames: Array.isArray(inp.envNames)
                    ? (inp.envNames as string[])
                    : [],
                  readOnlySafe: Boolean(inp.readOnlySafe),
                },
                userHome,
              );
              return { server };
            }
            case 'tool.removeMcp': {
              return {
                removed: removeTrustedMcpServer(String(inp.id ?? ''), userHome),
              };
            }
            case 'tool.doctorMcps': {
              return { checks: doctorMcpServers(userHome) };
            }
            case 'tool.listCli': {
              return { tools: listLockedCliTools(userHome) };
            }
            case 'tool.addCli': {
              const tool = addLockedCliTool(
                {
                  id: String(inp.id ?? ''),
                  binary: String(inp.binary ?? ''),
                  packageManager: String(inp.packageManager ?? 'manual') as CliToolPackageManager,
                  packageName: String(inp.packageName ?? ''),
                  versionConstraint:
                    typeof inp.versionConstraint === 'string' ? inp.versionConstraint : undefined,
                  description: typeof inp.description === 'string' ? inp.description : undefined,
                },
                userHome,
              );
              return { tool };
            }
            case 'tool.removeCli': {
              return { removed: removeLockedCliTool(String(inp.id ?? ''), userHome) };
            }
            case 'tool.syncPlan': {
              const lock = readToolsLock(userHome);
              return { plan: await computeLocalHostToolsSyncPlanAsync(lock) };
            }
            case 'failover.listCircuitBreakers': {
              return { entries: circuitBreaker.listOpen() };
            }
            case 'failover.resetCircuitBreaker': {
              if (inp.all) {
                return { resetCount: circuitBreaker.resetAll() };
              }
              const ok = circuitBreaker.reset(
                String(inp.driver ?? ''),
                String(inp.model ?? ''),
              );
              return { resetCount: ok ? 1 : 0 };
            }

            // ── M1b: Device Pairing, Passkey Step-Up, Web Push, Needs-You Inbox & Feishu IM ──
            case 'device.createPairing': {
              // SF-B10: Always use server-configured trusted origin (never untrusted client baseUrl!)
              return createPairingSession(hubDb, {
                label: String(inp.label ?? ''),
                scopes: Array.isArray(inp.scopes)
                  ? (inp.scopes as PrincipalScope[])
                  : undefined,
                projectIds: Array.isArray(inp.projectIds)
                  ? (inp.projectIds as string[])
                  : [defaultProjectId],
                tokenTtlDays: typeof inp.tokenTtlDays === 'number' ? inp.tokenTtlDays : 30,
                codeTtlSeconds:
                  typeof inp.codeTtlSeconds === 'number' ? inp.codeTtlSeconds : 300,
                baseUrl: trustedOrigin.origin,
                issuer: principal,
              });
            }
            case 'device.list': {
              // MF-B9: Filter devices strictly by viewer principal's project scope!
              return {
                devices: listHubDevices(hubDb, {
                  viewer: principal,
                  includeRevoked: Boolean(inp.includeRevoked),
                }),
              };
            }
            case 'device.revoke': {
              const revokedDev = revokeHubDevice(hubDb, String(inp.deviceId ?? ''), principal);
              closePrincipalStreams(revokedDev.principalId);
              return { revoked: true };
            }
            case 'device.createPasskeyRegChallenge': {
              // MF-B1: Server-pinned rpId & expectedOrigin; enforces trust ceremony gate!
              const dev = findDeviceByPrincipalId(hubDb, principal.id);
              const challenge = createPasskeyRegistrationChallenge(hubDb, {
                principal,
                deviceId: dev?.id ?? null,
                rpId: trustedOrigin.rpId,
                expectedOrigin: trustedOrigin.origin,
                hasValidStepUp: Boolean(hasValidStepUp),
              });
              return { challenge };
            }
            case 'device.completePasskeyRegistration': {
              const dev = findDeviceByPrincipalId(hubDb, principal.id);
              const credential = completePasskeyRegistration(hubDb, {
                principal,
                deviceId: dev?.id ?? null,
                challengeId: String(inp.challengeId ?? ''),
                credentialId: String(inp.credentialId ?? ''),
                publicKeyPem: typeof inp.publicKeyPem === 'string' ? inp.publicKeyPem : undefined,
                clientDataJsonBase64Url: String(inp.clientDataJsonBase64Url ?? ''),
                authenticatorDataBase64Url: String(inp.authenticatorDataBase64Url ?? ''),
                label: typeof inp.label === 'string' ? inp.label : undefined,
              });
              return { credential };
            }
            case 'device.listPasskeys': {
              return { credentials: listPasskeyCredentials(hubDb, principal.id) };
            }
            case 'device.createStepUpChallenge': {
              // MF-B1 & MF-B6: Server pins rpId, expectedOrigin & target projectId!
              const targetProjectId =
                (typeof inp.projectId === 'string' && inp.projectId.trim()) ||
                reqProjectId ||
                defaultProjectId;
              const challenge = createStepUpChallenge(hubDb, {
                principal,
                projectId: targetProjectId,
                rpId: trustedOrigin.rpId,
                expectedOrigin: trustedOrigin.origin,
                action: String(inp.action ?? ''),
                resourceId: String(inp.resourceId ?? ''),
              });
              return { challenge };
            }
            case 'device.verifyStepUp': {
              const dev = findDeviceByPrincipalId(hubDb, principal.id);
              return verifyStepUpAssertion(hubDb, {
                principal,
                deviceId: dev?.id ?? null,
                challengeId: String(inp.challengeId ?? ''),
                credentialId: String(inp.credentialId ?? ''),
                clientDataJsonBase64Url: String(inp.clientDataJsonBase64Url ?? ''),
                authenticatorDataBase64Url: String(inp.authenticatorDataBase64Url ?? ''),
                signatureBase64Url: String(inp.signatureBase64Url ?? ''),
              });
            }
            case 'push.getVapidKey': {
              const vapid = ensureVapidKeyPair({ userHome });
              return { publicKeyBase64Url: vapid.publicKeyBase64Url };
            }
            case 'push.subscribe': {
              const dev = findDeviceByPrincipalId(hubDb, principal.id);
              const subscription = registerPushSubscription(hubDb, {
                principalId: principal.id,
                deviceId: dev?.id ?? null,
                endpoint: String(inp.endpoint ?? ''),
                p256dh: String(inp.p256dh ?? ''),
                auth: String(inp.auth ?? ''),
              });
              return { subscription };
            }
            case 'push.unsubscribe': {
              return {
                removed: unregisterPushSubscription(
                  hubDb,
                  principal.id,
                  String(inp.endpoint ?? ''),
                ),
              };
            }
            case 'inbox.list': {
              const accessibleProjects = listHubProjects(hubDb).filter((p) =>
                canAccessProject(principal, p.id),
              );
              const projectList =
                accessibleProjects.length > 0
                  ? accessibleProjects
                  : canAccessProject(principal, defaultProjectId)
                    ? [
                        {
                          id: defaultProjectId,
                          name: basename(defaultRoot) || 'Default Project',
                          repoPath: defaultRoot,
                        },
                      ]
                    : [];
              const items: Array<{
                projectId: string;
                projectName: string;
                runId: string;
                title: string;
                status: string;
                pauseReason: string;
                currentNodeId: string | null;
                currentNodeName: string | null;
                decisionVersion: number;
                updatedAt: string;
              }> = [];
              let partialErrors = 0;
              const NEEDS_YOU_REASONS = new Set([
                'confirm_checkpoint',
                'awaiting_external',
                'awaiting_worker_approval',
                'worker_attention',
                'merge_conflict',
                'budget_exceeded',
                'blueprint_review',
                'awaiting_human_answer',
              ]);
              for (const proj of projectList) {
                let api: ApiCaller;
                let listed: {
                  tasks: Array<{ runId: string; status: string; pauseReason?: string | null }>;
                };
                try {
                  api = await resolveProjectApi(proj.id);
                  listed = (await api.task.list({})) as {
                    tasks: Array<{ runId: string; status: string; pauseReason?: string | null }>;
                  };
                } catch {
                  partialErrors += 1;
                  continue;
                }
                // SF-B6: Isolate per-task errors so one corrupted task never aborts the rest of the project!
                for (const t of listed.tasks) {
                  if (t.status === 'paused' && t.pauseReason && NEEDS_YOU_REASONS.has(t.pauseReason)) {
                    try {
                      const detail = (await api.task.get({ runId: t.runId })) as {
                        task: {
                          runId: string;
                          title: string;
                          status: string;
                          pauseReason?: string | null;
                          currentNodeId?: string | null;
                          decisionVersion?: number;
                          updatedAt: string;
                          nodes: Array<{ id: string; name: string }>;
                        };
                      };
                      const curNode = detail.task.nodes.find((n) => n.id === detail.task.currentNodeId);
                      items.push({
                        projectId: proj.id,
                        projectName: proj.name,
                        runId: detail.task.runId,
                        title: detail.task.title,
                        status: detail.task.status,
                        pauseReason: detail.task.pauseReason ?? t.pauseReason,
                        currentNodeId: detail.task.currentNodeId ?? null,
                        currentNodeName: curNode?.name ?? null,
                        decisionVersion: detail.task.decisionVersion ?? 0,
                        updatedAt: detail.task.updatedAt,
                      });
                    } catch {
                      partialErrors += 1;
                    }
                  }
                }
              }
              items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
              return { items, partialErrors };
            }
            case 'im.status': {
              // SF-04 + SF-05: Snapshot config generation before probing and only expose local profile list to Owner!
              const isOwner =
                principal.kind === 'owner-local' || principal.kind === 'owner-session';
              const snapGen = larkConfigGen;
              const snapErr = larkProfileError?.message ?? null;
              const snapProfile = larkProfileError ? rawLarkProfile : (larkProfile ?? '');
              const snapConfig = buildImConfigView();
              const snapGateway = larkAdapter
                ? larkAdapter.status()
                : { running: false, connected: false, lastError: snapErr };
              const [larkCli, availableProfiles] = await Promise.all([
                snapErr
                  ? Promise.resolve({
                      installed: false,
                      botReady: false,
                      userReady: false,
                      error: snapErr,
                    })
                  : probeLarkCliStatus({ profile: snapProfile }),
                isOwner ? listLarkCliProfiles() : Promise.resolve([]),
              ]);
              const bindings = listImBindings(hubDb);
              const consistent = snapGen === larkConfigGen;
              return {
                larkCli: larkCli as unknown as Record<string, unknown>,
                larkGateway: consistent
                  ? larkAdapter
                    ? larkAdapter.status()
                    : { running: false, connected: false, lastError: larkProfileError?.message ?? null }
                  : snapGateway,
                config: consistent ? buildImConfigView() : snapConfig,
                availableProfiles,
                bindingCount: bindings.length,
              };
            }
            case 'im.updateConfig': {
              const patch: Partial<HubSettings> = {};
              let hasProfileUpdate = false;
              if ('profile' in inp && inp.profile !== undefined) {
                hasProfileUpdate = true;
                patch.larkProfile =
                  inp.profile === null ? undefined : assertSafeLarkProfile(String(inp.profile));
              }
              if (typeof inp.autoStart === 'boolean') {
                patch.larkAutoStart = inp.autoStart;
              }
              // MF-01 + SF-06: Serialize DB write + adapter switch inside `runLarkOp`, then probe OUTSIDE lock
              // so slow external diagnostics NEVER block `im.stopLark`!
              const updated = await updateSerializedHubAndLarkConfig(
                patch,
                hasProfileUpdate,
                principal,
              );
              const snapGen = larkConfigGen;
              const snapConfig = buildImConfigView();
              const snapGateway = larkAdapter
                ? larkAdapter.status()
                : { running: false, connected: false, lastError: larkProfileError?.message ?? null };
              const [larkCli, availableProfiles] = await Promise.all([
                updated.probeTarget.errMsg
                  ? Promise.resolve({
                      installed: false,
                      botReady: false,
                      userReady: false,
                      error: updated.probeTarget.errMsg,
                    })
                  : probeLarkCliStatus({ profile: updated.probeTarget.rawProfile }),
                listLarkCliProfiles(),
              ]);
              const consistent = snapGen === larkConfigGen;
              return {
                config: consistent ? buildImConfigView() : snapConfig,
                larkCli: larkCli as unknown as Record<string, unknown>,
                larkGateway: consistent
                  ? larkAdapter
                    ? larkAdapter.status()
                    : { running: false, connected: false, lastError: larkProfileError?.message ?? null }
                  : snapGateway,
                availableProfiles,
                restarted: updated.restarted,
                restartError: updated.restartError,
              };
            }
            case 'im.listBindings': {
              return {
                bindings: listImBindings(hubDb, {
                  actor: principal,
                  channel: typeof inp.channel === 'string' ? (inp.channel as ImChannelKind) : undefined,
                  includeRevoked: Boolean(inp.includeRevoked),
                }),
              };
            }
            case 'im.bind': {
              const binding = bindImAccount(hubDb, {
                channel: String(inp.channel ?? 'lark') as ImChannelKind,
                externalUserId: String(inp.externalUserId ?? ''),
                externalChatId:
                  typeof inp.externalChatId === 'string' ? inp.externalChatId : null,
                principalId: String(inp.principalId ?? ''),
                displayName: typeof inp.displayName === 'string' ? inp.displayName : undefined,
                actor: principal,
              });
              return { binding };
            }
            case 'im.unbind': {
              unbindImAccount(hubDb, String(inp.bindingId ?? ''), principal);
              return { unbound: true };
            }
            case 'im.startLark': {
              const findProjectForRun = async (
                imPrincipal: HubPrincipal,
                runId?: string,
                explicitProjectId?: string,
              ): Promise<{ projectId: string; projectName: string; api: ApiCaller } | null> => {
                const candidates = listHubProjects(hubDb).filter((p) =>
                  canAccessProject(imPrincipal, p.id),
                );
                const fallbackList =
                  candidates.length > 0
                    ? candidates
                    : canAccessProject(imPrincipal, defaultProjectId)
                      ? [{ id: defaultProjectId, name: basename(defaultRoot) || 'Default Project' }]
                      : [];
                // MF-B12: When explicitProjectId is given (e.g. from interactive card), strictly target ONLY that project!
                if (explicitProjectId) {
                  if (!canAccessProject(imPrincipal, explicitProjectId)) {
                    throw new Error(`PROJECT_ACCESS_DENIED: 当前绑定令牌无权访问项目 '${explicitProjectId}'。`);
                  }
                  const match = fallbackList.find((p) => p.id === explicitProjectId);
                  if (!match) return null;
                  const api = await resolveProjectApi(match.id);
                  if (runId) await api.task.get({ runId });
                  return { projectId: match.id, projectName: match.name, api };
                }
                if (!runId) {
                  // MF-B12: Refuse ambiguous multi-project start without --project <id>!
                  if (fallbackList.length > 1) {
                    const listStr = fallbackList.map((p) => `${p.name} (${p.id})`).join('、');
                    throw new Error(
                      `PROJECT_AMBIGUOUS: 当前绑定令牌可访问多个项目，请使用 \`/run --project <id> <需求>\` 明确指定目标项目：${listStr}`,
                    );
                  }
                  if (fallbackList[0]) {
                    return {
                      projectId: fallbackList[0].id,
                      projectName: fallbackList[0].name,
                      api: await resolveProjectApi(fallbackList[0].id),
                    };
                  }
                  return null;
                }
                let found: { projectId: string; projectName: string; api: ApiCaller } | null = null;
                for (const p of fallbackList) {
                  let api: ApiCaller;
                  try {
                    api = await resolveProjectApi(p.id);
                    await api.task.get({ runId });
                  } catch {
                    continue;
                  }
                  if (found) throw new Error('PROJECT_AMBIGUOUS: 多个项目含同一任务，请在 Web 中选择项目。');
                  found = { projectId: p.id, projectName: p.name, api };
                }
                return found;
              };
              const chatMessage = async (
                imPrincipal: HubPrincipal,
                req: Parameters<NonNullable<ImCommandExecutor['sendSessionMessage']>>[1],
              ): Promise<ImCommandResponse> => {
                const last = !req.projectId && !req.runId
                  ? hubDb.prepare(`select project_id from hub_orchestrator_sessions
                      where im_channel = ? and im_chat_id = ? and status = 'active'
                      order by updated_at desc, rowid desc limit 1`)
                    .get(req.channel, req.chatId) as { project_id: string } | undefined
                  : undefined;
                const found = await findProjectForRun(imPrincipal, req.runId, req.projectId ?? last?.project_id);
                if (!found) throw new Error('未找到有权访问的项目或任务。');
                const response = await sendSessionMessage({
                  hubDb, principal: imPrincipal, projectId: found.projectId, userHome,
                  surface: req.channel === 'lark' ? 'im_lark' : 'im_generic',
                  origin: trustedOrigin.origin, resolveApi: async () => found.api,
                  im: { channel: req.channel, chatId: req.chatId, bindingId: req.binding.id },
                }, sessionMessageInput.parse({
                  text: req.text, runId: req.runId, mode: req.mode, templateId: req.templateId,
                  replyToQuestionId: req.replyToQuestionId,
                }));
                const { content, task, intentKind, deniedCode, webDeepLink } = response;
                if (deniedCode || intentKind === 'checkpoint_reminder' ||
                  intentKind === 'question_disambiguation' || intentKind === 'question_pending') {
                  return { ok: false, deniedCode, text: content + '\n' + webDeepLink };
                }
                if (!task) return { ok: true, text: content };
                const card = buildSafeImCard(found.projectId, found.projectName, task, serverOrigin);
                card.summaryMarkdown = content + '\n' + card.summaryMarkdown;
                return { ok: true, text: content, card };
              };
              const imExecutor: ImCommandExecutor = {
                sendSessionMessage: chatMessage,
                answerQuestion: (actor, req) => chatMessage(actor, {
                  ...req, text: '答复：' + req.answerText, replyToQuestionId: req.questionId,
                }),
                async listTasks(imPrincipal) {
                  const projs = listHubProjects(hubDb).filter((p) =>
                    canAccessProject(imPrincipal, p.id),
                  );
                  const out: Array<{ runId: string; status: string; projectId: string; projectName: string; currentNodeName?: string | null }> = [];
                  for (const p of projs) {
                    try {
                      const api = await resolveProjectApi(p.id);
                      const r = (await api.task.list({})) as {
                        tasks: Array<{ runId: string; status: string }>;
                      };
                      for (const t of r.tasks) {
                        out.push({
                          runId: t.runId,
                          status: t.status,
                          projectId: p.id,
                          projectName: p.name,
                        });
                      }
                    } catch {
                      // ignore
                    }
                  }
                  return out;
                },
                async getStatusCard(imPrincipal, runId, explicitProjectId) {
                  const found = await findProjectForRun(imPrincipal, runId, explicitProjectId);
                  if (!found) return null;
                  if (runId) {
                    const d = (await found.api.task.get({ runId })) as { task: ImTaskDetailLike };
                    return buildSafeImCard(found.projectId, found.projectName, d.task, serverOrigin);
                  }
                  return null;
                },
                async startTask(imPrincipal, req) {
                  const found = await findProjectForRun(imPrincipal, undefined, req.projectId);
                  if (!found) throw new Error('NO_ACCESSIBLE_PROJECT: 当前绑定令牌无可访问项目。');
                  const created = (await found.api.task.create({
                    mode: req.templateId ? 'static' : 'dynamic',
                    templateId: req.templateId,
                    prompt: req.prompt,
                  })) as { task: ImTaskDetailLike };
                  return buildSafeImCard(found.projectId, found.projectName, created.task, serverOrigin);
                },
                async pauseTask(imPrincipal, runId, _binding, explicitProjectId) {
                  const found = await findProjectForRun(imPrincipal, runId, explicitProjectId);
                  if (!found) throw new Error(`TASK_NOT_FOUND: 未找到任务 ${runId}`);
                  const res = (await found.api.task.pause({ runId })) as { task: ImTaskDetailLike };
                  return buildSafeImCard(found.projectId, found.projectName, res.task, serverOrigin);
                },
                async resumeTask(imPrincipal, runId, _binding, explicitProjectId) {
                  const found = await findProjectForRun(imPrincipal, runId, explicitProjectId);
                  if (!found) throw new Error(`TASK_NOT_FOUND: 未找到任务 ${runId}`);
                  const current = (await found.api.task.get({ runId }) as {task: ImTaskDetailLike}).task;
                  if (current.status !== 'paused' || current.pauseReason !== 'user_pause') {
                    throw new Error('只能恢复人工暂停的任务。');
                  }
                  const res = (await found.api.task.resume({
                    runId, resumeMode: 'user_pause', expectedDecisionVersion: current.decisionVersion,
                  })) as { task: ImTaskDetailLike };
                  return buildSafeImCard(found.projectId, found.projectName, res.task, serverOrigin);
                },
                async approveCheckpoint(imPrincipal, runId, decisionVersion, _binding, explicitProjectId) {
                  const found = await findProjectForRun(imPrincipal, runId, explicitProjectId);
                  if (!found) throw new Error(`TASK_NOT_FOUND: 未找到任务 ${runId}`);
                  const res = (await found.api.task.approveCheckpoint({
                    runId,
                    expectedDecisionVersion: decisionVersion,
                  })) as { task: ImTaskDetailLike };
                  return buildSafeImCard(found.projectId, found.projectName, res.task, serverOrigin);
                },
                async steerTask(imPrincipal, runId, note, _binding, explicitProjectId) {
                  const found = await findProjectForRun(imPrincipal, runId, explicitProjectId);
                  if (!found) throw new Error(`TASK_NOT_FOUND: 未找到任务 ${runId}`);
                  const res = (await found.api.task.steer({ runId, note })) as { task: ImTaskDetailLike };
                  return buildSafeImCard(found.projectId, found.projectName, res.task, serverOrigin);
                },
                buildWebDeepLink(runId, projectId, view = 'console') {
                  const params = new URLSearchParams();
                  if (projectId) params.set('project', projectId);
                  if (runId) params.set('task', runId);
                  params.set('view', view);
                  const qs = params.toString();
                  return `${trustedOrigin.origin}/${qs ? `?${qs}` : ''}`;
                },
              };
              const imRouter = createImCommandRouter({ hubDb, executor: imExecutor });
              const handlers: Parameters<LarkCliImAdapter['start']>[0] = {
                onMessage: (m) => imRouter.handleMessage(m),
                onCardAction: (e) => imRouter.handleCardAction(e),
              };
              return runLarkOp(async () => {
                if (larkProfileError || !larkAdapter) {
                  throw larkProfileError ?? new Error('LARK_INVALID_PROFILE: 非法的飞书 profile 配置。');
                }
                activeLarkHandlers = handlers;
                await larkAdapter.start(handlers);
                appendHubAuditEvent(hubDb, {
                  type: 'hub.im.gateway_started',
                  principalId: principal.id,
                  principalKind: principal.kind,
                  surface: 'im_lark',
                  payload: { profile: larkProfile ?? null },
                });
                return larkAdapter.status();
              });
            }
            case 'im.stopLark': {
              return runLarkOp(async () => {
                activeLarkHandlers = null;
                if (larkAdapter) {
                  await larkAdapter.stop();
                }
                appendHubAuditEvent(hubDb, {
                  type: 'hub.im.gateway_stopped',
                  principalId: principal.id,
                  principalKind: principal.kind,
                  surface: 'im_lark',
                });
                return { stopped: true };
              });
            }
            case 'im.sendTest': {
              // MF-R2-02: Serialize sendTest through runLarkOp so it waits for any in-progress profile hot-switch
              // and NEVER sends via a dying previous adapter!
              return runLarkOp(async () => {
                if (larkProfileError || !larkAdapter) {
                  throw larkProfileError ?? new Error('LARK_INVALID_PROFILE: 非法的飞书 profile 配置。');
                }
                const chatId = String(inp.chatId ?? '');
                const msg =
                  typeof inp.message === 'string' && inp.message.trim()
                    ? inp.message.trim()
                    : 'Tekon M1b 飞书出站网关连通性测试成功。';
                const sent = await larkAdapter.sendStatusCard(chatId, {
                  projectId: defaultProjectId,
                  projectName: basename(defaultRoot) || 'Tekon Hub',
                  runId: 'test_ping',
                  title: 'Tekon IM 连通性测试',
                  status: 'passed',
                  summaryMarkdown: msg,
                  webDeepLink: trustedOrigin.origin,
                  requiresStrongWebAction: true,
                });
                return { messageId: sent.messageId, sent: true };
              });
            }

            // ── M2: Cross-Device Worker Mesh ──
            case 'worker.list': {
              return {
                workers: listHubWorkers(hubDb, {
                  includeRevoked: Boolean(inp.includeRevoked),
                  viewer: principal,
                }),
              };
            }
            case 'worker.createEnrollment': {
              const created = createWorkerEnrollment(hubDb, {
                label: String(inp.label ?? ''),
                projectIds: Array.isArray(inp.projectIds)
                  ? (inp.projectIds as string[])
                  : [defaultProjectId],
                trustZone: typeof inp.trustZone === 'string' ? inp.trustZone : undefined,
                ttlMinutes: typeof inp.ttlMinutes === 'number' ? inp.ttlMinutes : 10,
                issuer: principal,
              });
              const enrollCommand = `tekon worker enroll --hub ${trustedOrigin.origin} --code ${created.enrollmentCode}`;
              return {
                enrollment: created.enrollment,
                enrollmentCode: created.enrollmentCode,
                enrollCommand,
              };
            }
            case 'worker.drain': {
              return { worker: drainHubWorker(hubDb, String(inp.workerId ?? ''), principal) };
            }
            case 'worker.resume': {
              return { worker: resumeHubWorker(hubDb, String(inp.workerId ?? ''), principal) };
            }
            case 'worker.revoke': {
              const targetWorkerId = String(inp.workerId ?? '');
              const affectedJobs = (
                hubDb
                  .prepare(
                    `select id from hub_worker_jobs
                     where assigned_worker_id = ? and status in ('leased', 'running')`,
                  )
                  .all(targetWorkerId) as Array<{ id: string }>
              ).map((r) => r.id);
              const result = revokeHubWorker(hubDb, targetWorkerId, principal);
              if (affectedJobs.length > 0) {
                const interrupted = affectedJobs.filter((jid) => {
                  const row = hubDb
                    .prepare('select status from hub_worker_jobs where id = ?')
                    .get(jid) as { status?: string } | undefined;
                  return row?.status === 'interrupted';
                });
                await settleInterruptedRemoteBudgetsInternal(interrupted);
              }
              return result;
            }
            case 'worker.listJobs': {
              // P1-09: Return sanitized public DTOs (never expose raw payload, leaseId, or handoffToken!)
              const jobs = listWorkerJobs(hubDb, {
                projectId: typeof inp.projectId === 'string' ? inp.projectId : undefined,
                runId: typeof inp.runId === 'string' ? inp.runId : undefined,
                status: typeof inp.status === 'string' ? (inp.status as WorkerJobStatus) : undefined,
                limit: typeof inp.limit === 'number' ? inp.limit : 50,
                viewer: principal,
              });
              return { jobs: jobs.map(toPublicWorkerJobView) };
            }
            case 'worker.enqueueJob': {
              // P1-10: Disallow crafting unbound `handoff_claim` via manual RPC!
              if (inp.jobKind === 'handoff_claim') {
                throw new ApiError(
                  'BAD_REQUEST',
                  'HANDOFF_JOB_INVALID: handoff_claim 任务仅由 Hub 自动交接桥接创建，禁止手工构造无绑定交接任务。',
                );
              }
              const targetProj =
                typeof inp.projectId === 'string' && inp.projectId.trim()
                  ? inp.projectId.trim()
                  : reqProjectId || defaultProjectId;
              if (!canAccessProject(principal, targetProj)) {
                throw new ApiError(
                  'FORBIDDEN',
                  `PROJECT_ACCESS_DENIED: 无权在项目 '${targetProj}' 下派发远端任务。`,
                );
              }
              const reqCaps = Array.isArray(inp.requiresCapabilities)
                ? (inp.requiresCapabilities as string[])
                : [];
              const requestedWrite = Boolean(inp.requiresWrite);
              const targetWorkerId =
                typeof inp.targetWorkerId === 'string' && inp.targetWorkerId.trim()
                  ? inp.targetWorkerId.trim()
                  : null;
              const targetOs =
                typeof inp.targetOs === 'string' && inp.targetOs.trim()
                  ? inp.targetOs.trim()
                  : null;
              const queueTtlMs =
                typeof inp.queueTtlMs === 'number' && Number.isFinite(inp.queueTtlMs)
                  ? Math.round(inp.queueTtlMs)
                  : null;
              const noProgressTimeoutMs =
                typeof inp.noProgressTimeoutMs === 'number' && Number.isFinite(inp.noProgressTimeoutMs)
                  ? Math.round(inp.noProgressTimeoutMs)
                  : 0;
              const requiresProgress = Boolean(inp.requiresProgress) || noProgressTimeoutMs > 0;
              const rawPayload =
                inp.payload && typeof inp.payload === 'object'
                  ? { ...(inp.payload as Record<string, unknown>) }
                  : {};
              // Reject explicit `null` on `payload.driver` too (before SQLite nullable column coercion)!
              if (rawPayload.driver === null) {
                throw new ApiError(
                  'BAD_REQUEST',
                  'BUDGET_INVALID_IDENTITY: 任务载荷中的 driver 不可为 null，拒绝入队。',
                );
              }
              const resolvedEnqueueIdentity = resolveEffectivePricingIdentity({
                jobDriver: rawPayload.driver,
                jobPayloadModel: rawPayload.model,
              });
              if (resolvedEnqueueIdentity.invalid) {
                throw new ApiError(
                  'BAD_REQUEST',
                  'BUDGET_INVALID_IDENTITY: 任务载荷中的 driver/model 格式非法或包含敏感片段，拒绝入队。',
                );
              }
              const driver = resolvedEnqueueIdentity.driver;
              const runId = String(inp.runId ?? '');
              const nodeId = String(inp.nodeId ?? '');

              // Hub-authoritative writeback policy binding:
              // Always verify registered project identity & git fingerprint via resolveProjectApi!
              const api = await resolveProjectApi(targetProj);
              const repoRoot = api.projectRoot;
              const hasGitRepo = isGitRepoDir(repoRoot);
              let requiresWrite = requestedWrite;
              let writebackRequired = false;
              let writebackSourceCommit: string | null = null;
              let writebackWriteScope: string[] | null = null;
              let writebackAttemptGeneration: number | null = null;

              const runRow = api.db
                .prepare('select id, source_commit from workflow_instances where id = ?')
                .get(runId) as { id: string; source_commit: string | null } | undefined;
              const isProjectBound = Boolean(runRow);
              if (runRow) {
                const nodeRow = api.db
                  .prepare(
                    `select id, workspace, attempt_generation, write_scope_json,
                            active_owner_kind, active_owner_id, active_worker_job_id,
                            manual_exit_isolation, placement_json
                     from nodes where id = ? and run_id = ?`,
                  )
                  .get(nodeId, runId) as
                  | {
                      id: string;
                      workspace: string;
                      attempt_generation: number;
                      write_scope_json: string | null;
                      active_owner_kind: string | null;
                      active_owner_id: string | null;
                      active_worker_job_id: string | null;
                      manual_exit_isolation: number | null;
                      placement_json: string | null;
                    }
                  | undefined;
                if (!nodeRow) {
                  throw new Error(`NODE_NOT_FOUND: 运行 '${runId}' 下不存在节点 '${nodeId}'。`);
                }
                // Guard single ownership: manual enqueue MUST NOT race with ANY active owner, pin/prefer placement,
                // manual_exit_isolation, or another active manual job on the same node generation (closes C-MF-04!)
                if (
                  nodeRow.active_owner_kind !== null ||
                  nodeRow.active_worker_job_id !== null
                ) {
                  throw new ApiError(
                    'CONFLICT',
                    `NODE_OWNERSHIP_CONFLICT: 节点 '${nodeId}' 当前已被 '${nodeRow.active_owner_kind ?? 'worker'}' (${nodeRow.active_owner_id ?? nodeRow.active_worker_job_id ?? 'active'}) 独占，禁止手工入队争用同一代次。`,
                  );
                }
                if (Number(nodeRow.manual_exit_isolation ?? 0) === 1) {
                  throw new ApiError(
                    'CONFLICT',
                    `NODE_OWNERSHIP_CONFLICT: 节点 '${nodeId}' 处于人工退出隔离态 (manual_exit_isolation)，禁止手工入队。`,
                  );
                }
                if (nodeRow.placement_json) {
                  try {
                    const pObj = JSON.parse(nodeRow.placement_json) as { mode?: string };
                    if (pObj.mode === 'pin' || pObj.mode === 'prefer') {
                      throw new ApiError(
                        'CONFLICT',
                        `NODE_OWNERSHIP_CONFLICT: 节点 '${nodeId}' 声明了 placement.mode=${pObj.mode}，禁止通过手工 worker.enqueueJob 绕过引擎调度。`,
                      );
                    }
                  } catch (pErr) {
                    if (pErr instanceof ApiError) throw pErr;
                  }
                }
                // Always freeze node attempt_generation for ALL project-bound jobs (both read-only & writable, R4-02)!
                writebackAttemptGeneration = Number(nodeRow.attempt_generation) || 1;
                const activeManualDup = hubDb
                  .prepare(
                    `select id from hub_worker_jobs
                     where project_id = ? and run_id = ? and node_id = ?
                       and managed_by = 'manual'
                       and coalesce(writeback_attempt_generation, 1) = ?
                       and status in ('queued', 'leased', 'running')
                     limit 1`,
                  )
                  .get(targetProj, runId, nodeId, writebackAttemptGeneration) as { id: string } | undefined;
                if (activeManualDup) {
                  throw new ApiError(
                    'CONFLICT',
                    `NODE_OWNERSHIP_CONFLICT: 节点 '${nodeId}' 同代次已存在在途手工任务 (${activeManualDup.id})，禁止重复入队。`,
                  );
                }
                if (nodeRow.workspace === 'none') {
                  requiresWrite = false;
                  writebackRequired = false;
                } else if (requestedWrite && hasGitRepo) {
                  const baseRef =
                    (runRow.source_commit && runRow.source_commit.trim()) || 'HEAD';
                  const oid = resolveGitOidSync(repoRoot, baseRef);
                  if (!oid) {
                    throw new Error(
                      `WRITEBACK_BASE_MISMATCH: 无法在项目仓库解析权威 sourceCommit '${baseRef}'。`,
                    );
                  }
                  const strictScope = parseWriteScopeJsonStrict(nodeRow.write_scope_json);
                  const parsedScope = strictScope.length > 0 ? strictScope : null;
                  writebackRequired = true;
                  writebackSourceCommit = oid;
                  writebackWriteScope = parsedScope;
                }
                delete rawPayload.standaloneManual;
              } else if (requestedWrite && hasGitRepo) {
                const requestedRef =
                  typeof rawPayload.sourceCommit === 'string' && rawPayload.sourceCommit.trim()
                    ? rawPayload.sourceCommit.trim()
                    : 'HEAD';
                const oid = resolveGitOidSync(repoRoot, requestedRef);
                if (!oid) {
                  throw new Error(
                    `WRITEBACK_BASE_MISMATCH: 无法在项目仓库解析独立可写任务的 sourceCommit '${requestedRef}'。`,
                  );
                }
                writebackRequired = true;
                writebackSourceCommit = oid;
                writebackWriteScope = null;
                writebackAttemptGeneration = 1;
                rawPayload.standaloneManual = true;
              } else {
                rawPayload.standaloneManual = true;
              }

              if (requiresProgress) {
                rawPayload.requiresProgress = true;
              }
              if (noProgressTimeoutMs > 0) {
                rawPayload.noProgressTimeoutMs = noProgressTimeoutMs;
              }
              if (writebackRequired && writebackSourceCommit) {
                rawPayload.writebackRequired = true;
                rawPayload.hasGitBundle = true;
                rawPayload.sourceCommit = writebackSourceCommit;
              } else {
                delete rawPayload.writebackRequired;
              }

              const routeDecision = routeToWorker(hubDb, {
                projectId: targetProj,
                targetWorkerId: targetWorkerId ?? undefined,
                requiresCapabilities: reqCaps,
                requiresWrite,
                targetOs: targetOs ?? undefined,
                driver: driver ?? undefined,
                writebackRequired,
                noProgressTimeoutMs,
                requiresProgress,
              });
              if (routeDecision.placement === 'blocked' && !queueTtlMs) {
                throw new Error(`WORKER_PIN_BLOCKED: ${routeDecision.reason}`);
              }
              // P0-05: Only pre-approve when a `local-trusted` non-cross-boundary worker matched;
              // bind strictly to that Worker (approvedTrustZone = null, never widened!).
              const autoApproved =
                routeDecision.placement === 'worker' &&
                !routeDecision.crossBoundaryApprovalRequired;
              const doEnqueueManual = () => {
                // R12-03 / R13-04: Under Project lifecycle lock, read live Run freeze cycle
                // (decoupled from display `status === 'paused'` so `pauseTask`'s convergence window is covered!)
                // while excluding terminal runs and `budget_exceeded` stops.
                let activeFreezeForManual: { freezeEpoch: number } | null = null;
                if (isProjectBound) {
                  const wfFreezeRow = api.db
                    .prepare(
                      `select status, pause_reason, user_pause_active, budget_stop_active, freeze_epoch, queue_freeze_since_at
                       from workflow_instances where id = ?`,
                    )
                    .get(runId) as
                    | {
                        status: string;
                        pause_reason: string | null;
                        user_pause_active: number | null;
                        budget_stop_active: number | null;
                        freeze_epoch: number | null;
                        queue_freeze_since_at: string | null;
                      }
                    | undefined;
                  if (
                    wfFreezeRow &&
                    (wfFreezeRow.status === 'paused' || Number(wfFreezeRow.user_pause_active ?? 0) === 1) &&
                    wfFreezeRow.status !== 'cancelled' &&
                    wfFreezeRow.status !== 'passed' &&
                    wfFreezeRow.status !== 'failed' &&
                    Number(wfFreezeRow.budget_stop_active ?? 0) !== 1 &&
                    wfFreezeRow.pause_reason !== 'budget_exceeded' &&
                    wfFreezeRow.queue_freeze_since_at &&
                    Number(wfFreezeRow.freeze_epoch ?? 0) > 0
                  ) {
                    activeFreezeForManual = { freezeEpoch: Number(wfFreezeRow.freeze_epoch) };
                  }
                }
                const createdJob = enqueueWorkerJob(hubDb, {
                  projectId: targetProj,
                  ...(isProjectBound ? { workspaceDbId: getProjectWorkspaceDbId(api.db) } : {}),
                  ...(activeFreezeForManual ? { initialFreeze: activeFreezeForManual } : {}),
                  runId,
                  nodeId,
                  requestId: typeof inp.requestId === 'string' ? inp.requestId : undefined,
                  jobKind: 'node_exec',
                  driver: driver ?? undefined,
                  targetWorkerId:
                    targetWorkerId ??
                    (routeDecision.placement === 'worker' ? routeDecision.worker.id : null),
                  requiresCapabilities: reqCaps,
                  requiresWrite,
                  targetOs,
                  queueTtlMs,
                  noProgressTimeoutMs,
                  writebackRequired,
                  writebackSourceCommit,
                  writebackWriteScope: writebackWriteScope ?? undefined,
                  writebackAttemptGeneration,
                  crossBoundaryApproved: autoApproved,
                  approvedWorkerId:
                    autoApproved && routeDecision.placement === 'worker'
                      ? routeDecision.worker.id
                      : null,
                  approvedTrustZone: null,
                  payload: rawPayload,
                  actor: principal,
                });
                if (isProjectBound) {
                  // Conditionally claim `manual_worker` ownership in Project DB (closes C-MF-04!)
                  const claimRes = api.db
                    .transaction(() =>
                      api.db
                        .prepare(
                          `update nodes
                           set active_owner_kind = 'manual_worker',
                               active_owner_id = ?,
                               updated_at = ?
                           where id = ? and run_id = ?
                             and attempt_generation = ?
                             and active_owner_kind is null
                             and active_worker_job_id is null
                             and coalesce(manual_exit_isolation, 0) = 0`,
                        )
                        .run(
                          createdJob.id,
                          new Date().toISOString(),
                          nodeId,
                          runId,
                          writebackAttemptGeneration ?? 1,
                        ),
                    )
                    .immediate();
                  if (claimRes.changes !== 1) {
                    try {
                      cancelWorkerJob(hubDb, {
                        jobId: createdJob.id,
                        actor: createOwnerLocalPrincipal(),
                        reason: 'NODE_OWNERSHIP_CONFLICT: 项目侧条件认领失败，自动回滚手工任务。',
                      });
                    } catch {
                      // ignore rollback error
                    }
                    throw new ApiError(
                      'CONFLICT',
                      `NODE_OWNERSHIP_CONFLICT: 节点 '${nodeId}' 所有权已被并发占用，手工入队已安全中止。`,
                    );
                  }
                }
                return createdJob;
              };
              const job = isProjectBound
                ? await withProjectLifecycleLock(repoRoot, async () => doEnqueueManual())
                : doEnqueueManual();
              return { job: toPublicWorkerJobView(job), routeDecision };
            }
            case 'worker.cancelJob': {
              const targetJobId = String(inp.jobId ?? '');
              const beforeJob = getWorkerJob(hubDb, targetJobId);
              const job = cancelWorkerJob(hubDb, {
                jobId: targetJobId,
                actor: principal,
              });
              if (
                job.managedBy === 'manual' &&
                job.jobKind === 'node_exec' &&
                job.payload.standaloneManual !== true &&
                job.status === 'cancelled'
              ) {
                try {
                  const pApi = await resolveInitializedProjectApi(job.projectId);
                  const attCancel = readWorkerJobAttempt(hubDb, job.id, job.attempt);
                  const wasExecuted = attCancel
                    ? attCancel.executed === 1
                    : beforeJob?.status === 'running';
                  await withProjectLifecycleLock(pApi.projectRoot, async () => {
                    if (wasExecuted) {
                      pApi.db
                        .prepare(
                          `update nodes set manual_exit_isolation = 1, updated_at = ?
                           where id = ? and run_id = ? and active_owner_kind = 'manual_worker' and active_owner_id = ?`,
                        )
                        .run(new Date().toISOString(), job.nodeId, job.runId, job.id);
                    } else {
                      pApi.db
                        .prepare(
                          `update nodes set active_owner_kind = null, active_owner_id = null, updated_at = ?
                           where id = ? and run_id = ? and active_owner_kind = 'manual_worker' and active_owner_id = ?`,
                        )
                        .run(new Date().toISOString(), job.nodeId, job.runId, job.id);
                    }
                  });
                } catch {
                  // non-fatal
                }
              }
              // Only settle remote budget when this call actually transitioned an in-flight leased/running job to cancelled!
              if (
                beforeJob &&
                (beforeJob.status === 'leased' || beforeJob.status === 'running') &&
                job.status === 'cancelled'
              ) {
                await settleInterruptedRemoteBudgetsInternal([job.id]);
              }
              return { job: toPublicWorkerJobView(job) };
            }
            case 'worker.jobProgress': {
              const targetJob = getWorkerJob(hubDb, String(inp.jobId ?? ''));
              if (!targetJob) {
                throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
              }
              if (!canAccessProject(principal, targetJob.projectId)) {
                throw new ApiError(
                  'FORBIDDEN',
                  `PROJECT_ACCESS_DENIED: 无权读取项目 '${targetJob.projectId}' 下任务进度。`,
                );
              }
              const allEvents = listWorkerJobProgress(hubDb, {
                jobId: targetJob.id,
                limit: typeof inp.limit === 'number' ? inp.limit : 200,
              });
              const sinceSeq = typeof inp.sinceSeq === 'number' ? inp.sinceSeq : undefined;
              const events =
                sinceSeq !== undefined ? allEvents.filter((e) => e.seq > sinceSeq) : allEvents;
              return { events };
            }
            case 'worker.pullWip': {
              const targetJob = getWorkerJob(hubDb, String(inp.jobId ?? ''));
              if (!targetJob) {
                throw new Error('WORKER_JOB_NOT_FOUND: 找不到对应的远端任务。');
              }
              if (!canAccessProject(principal, targetJob.projectId)) {
                throw new ApiError(
                  'FORBIDDEN',
                  `PROJECT_ACCESS_DENIED: 无权访问项目 '${targetJob.projectId}' 的 WIP 产物。`,
                );
              }
              if (!targetJob.requiresWrite) {
                throw new Error('WRITEBACK_READONLY_FORBIDDEN: 只读任务不允许拉回 WIP 代码分支。');
              }
              if (targetJob.writebackWriteScopeCorrupted) {
                throw new Error('WRITEBACK_SCOPE_CORRUPTED: 任务冻结写域损坏，拒绝拉回 WIP 分支。');
              }
              const wipArtifact = getLatestWorkerWipArtifact(
                hubDb,
                targetJob.id,
                targetJob.attempt,
                targetJob.assignedWorkerId,
              );
              if (!wipArtifact) {
                throw new Error('WORKER_WIP_NOT_FOUND: 该任务当前代次暂无可拉回的 WIP 代码快照。');
              }
              // Verify registered project identity & git fingerprint via resolveProjectApi!
              const initialProjIdentity = assertRegisteredProjectRepoIdentity(hubDb, targetJob.projectId, {
                requireInitializedDb: targetJob.payload.standaloneManual !== true,
              });
              const projApi = await resolveProjectApi(targetJob.projectId);
              if (!isGitRepoDir(projApi.projectRoot)) {
                throw new Error('PROJECT_UNAVAILABLE: 目标项目未绑定有效的本地 Git 仓库。');
              }
              const wipBranch = `tekon/wip/${targetJob.runId}/${targetJob.nodeId}`;
              const wipRef = `refs/heads/${wipBranch}`;
              const wipLockId = `wip_${randomUUID().slice(0, 12)}`;
              const projWipLockTag = `wip_pull:${targetJob.id}:${wipLockId}`;
              const verifyPullWipAuthorized = () => {
                // Re-read current Hub job, WIP lock ownership, latest WIP artifact, registered project identity, AND project node generation/lock!
                const freshJob = getWorkerJob(hubDb, targetJob.id);
                if (
                  !freshJob ||
                  !freshJob.requiresWrite ||
                  freshJob.writebackWriteScopeCorrupted ||
                  freshJob.attempt !== targetJob.attempt ||
                  freshJob.assignedWorkerId !== targetJob.assignedWorkerId
                ) {
                  throw new Error(
                    'WRITEBACK_STALE_GENERATION: Hub 任务身份、代次或写权限在拉回期间发生变化，拒绝落地 WIP 快照。',
                  );
                }
                if (freshJob.wipPullLockId !== wipLockId) {
                  throw new Error(
                    `WRITEBACK_LOCK_CONFLICT: Hub WIP 拉回锁归属已变化 (expected=${wipLockId}, actual=${freshJob.wipPullLockId ?? 'none'})，拒绝提交。`,
                  );
                }
                const latestWip = getLatestWorkerWipArtifact(
                  hubDb,
                  freshJob.id,
                  freshJob.attempt,
                  freshJob.assignedWorkerId,
                );
                if (!latestWip || latestWip.id !== wipArtifact.id) {
                  throw new Error(
                    'WRITEBACK_STALE_GENERATION: 当前 WIP 快照已被取代或失效，拒绝落地旧 WIP。',
                  );
                }
                const reVerifiedProj = assertRegisteredProjectRepoIdentity(hubDb, freshJob.projectId, {
                  requireInitializedDb: freshJob.payload.standaloneManual !== true,
                });
                if (
                  reVerifiedProj.repoPath !== initialProjIdentity.repoPath ||
                  reVerifiedProj.fingerprint !== initialProjIdentity.fingerprint
                ) {
                  throw new Error(
                    'PROJECT_REPO_IDENTITY_MISMATCH: 项目登记仓库路径或指纹在拉回期间发生变化，拒绝落地 WIP 快照。',
                  );
                }
                if (freshJob.payload.standaloneManual === true) return;
                if (freshJob.writebackAttemptGeneration == null) {
                  throw new Error(
                    'WRITEBACK_STALE_GENERATION: 项目绑定任务缺少冻结节点代次，拒绝拉回 WIP 快照。',
                  );
                }
                const nodeGenRow = projApi.db
                  .prepare('select attempt_generation, pending_writeback_job_id from nodes where id = ? and run_id = ?')
                  .get(freshJob.nodeId, freshJob.runId) as
                  | { attempt_generation: number; pending_writeback_job_id: string | null }
                  | undefined;
                if (!nodeGenRow || Number(nodeGenRow.attempt_generation) !== freshJob.writebackAttemptGeneration) {
                  throw new Error(
                    `WRITEBACK_STALE_GENERATION: 项目节点 '${freshJob.nodeId}' 代次已变化，拒绝拉回过期 WIP 快照。`,
                  );
                }
                if (nodeGenRow.pending_writeback_job_id !== projWipLockTag) {
                  throw new Error(
                    `WRITEBACK_LOCK_CONFLICT: 项目节点 WIP 锁归属已变化 (expected=${projWipLockTag}, actual=${nodeGenRow.pending_writeback_job_id ?? 'none'})，拒绝提交。`,
                  );
                }
              };
              const auditPullWipFailure = (err: unknown, postLandConfirmFailure = false) => {
                const rawMsg = err instanceof Error ? err.message : String(err);
                const isOutcomeUnknown =
                  postLandConfirmFailure || rawMsg.startsWith('WRITEBACK_COMMIT_OUTCOME_UNKNOWN');
                appendHubAuditEvent(hubDb, {
                  type: isOutcomeUnknown
                    ? 'hub.worker.writeback_outcome_unknown'
                    : 'hub.worker.writeback_rejected',
                  principalId: principal.id,
                  principalKind: principal.kind,
                  projectId: targetJob.projectId,
                  payload: {
                    jobId: targetJob.id,
                    runId: targetJob.runId,
                    nodeId: targetJob.nodeId,
                    attempt: targetJob.attempt,
                    artifactId: wipArtifact.id,
                    stage: postLandConfirmFailure ? 'pull_wip_post_land_confirm' : 'pull_wip',
                    reason: redactSecrets(rawMsg).content.slice(0, 300),
                  },
                });
              };
              let hubWipLocked = false;
              let projNodeWipLocked = false;
              let keepWipLockForReconcile = false;
              let gitLanded = false;
              let authoritativeOldOid: string | null = null;
              let authoritativeNewOid: string | null = wipArtifact.headCommit ?? null;
              let landed: Awaited<ReturnType<typeof verifyAndLandIncrementalBundle>>;
              try {
                // Reconcile any crashed/expired prior WIP lock on this job before acquiring a fresh lock!
                if (targetJob.wipPullLockId && !isWorkerJobWipPullLockAlive(targetJob)) {
                  await reconcileStaleWipPullLock(hubDb, {
                    jobId: targetJob.id,
                    repoPath: projApi.projectRoot,
                    projDb: projApi.db,
                  });
                }
                const preOldOid =
                  (await readGitRefOid(projApi.projectRoot, wipRef)) ??
                  '0000000000000000000000000000000000000000';
                authoritativeOldOid = preOldOid;
                // Acquire crash-recoverable cross-process commit protection across Hub job + project node BEFORE landing!
                acquireWorkerJobWipPullLock(hubDb, {
                  jobId: targetJob.id,
                  expectedAttempt: targetJob.attempt,
                  expectedWorkerId: targetJob.assignedWorkerId,
                  lockId: wipLockId,
                  targetRef: wipRef,
                  oldOid: preOldOid,
                  newOid: wipArtifact.headCommit ?? null,
                  artifactId: wipArtifact.id,
                });
                hubWipLocked = true;
                if (targetJob.payload.standaloneManual !== true) {
                  if (targetJob.writebackAttemptGeneration == null) {
                    throw new Error(
                      'WRITEBACK_STALE_GENERATION: 项目绑定任务缺少冻结节点代次，拒绝拉回 WIP 快照。',
                    );
                  }
                  const lockNodeTx = projApi.db.transaction(() => {
                    const nRow = projApi.db
                      .prepare(
                        'select attempt_generation, pending_writeback_job_id from nodes where id = ? and run_id = ?',
                      )
                      .get(targetJob.nodeId, targetJob.runId) as
                      | { attempt_generation: number; pending_writeback_job_id: string | null }
                      | undefined;
                    if (!nRow || Number(nRow.attempt_generation) !== targetJob.writebackAttemptGeneration) {
                      throw new Error(
                        `WRITEBACK_STALE_GENERATION: 项目节点 '${targetJob.nodeId}' 代次已变化，拒绝拉回过期 WIP 快照。`,
                      );
                    }
                    if (nRow.pending_writeback_job_id) {
                      throw new Error(
                        `WRITEBACK_LOCK_CONFLICT: 节点 '${targetJob.nodeId}' 正由 '${nRow.pending_writeback_job_id}' 锁定，拒绝并发拉回 WIP。`,
                      );
                    }
                    // Exclude any actively committing handoff (`submitted` / `verified`) on the same node (R4-03)!
                    const activeHandoff = projApi.db
                      .prepare(
                        `select id from external_tasks
                         where run_id = ? and node_id = ? and status in ('submitted', 'verified')
                         limit 1`,
                      )
                      .get(targetJob.runId, targetJob.nodeId);
                    if (activeHandoff) {
                      throw new Error(
                        `WRITEBACK_LOCK_CONFLICT: 节点 '${targetJob.nodeId}' 存在正在提交的外部交接，拒绝并发拉回 WIP。`,
                      );
                    }
                    const upd = projApi.db
                      .prepare(
                        `update nodes set pending_writeback_job_id = ?, updated_at = ?
                         where id = ? and run_id = ? and attempt_generation = ? and pending_writeback_job_id is null`,
                      )
                      .run(
                        projWipLockTag,
                        new Date().toISOString(),
                        targetJob.nodeId,
                        targetJob.runId,
                        targetJob.writebackAttemptGeneration,
                      );
                    if (upd.changes !== 1) {
                      throw new Error('WRITEBACK_LOCK_CONFLICT: 获取项目节点 WIP 拉回锁冲突。');
                    }
                  });
                  lockNodeTx.immediate();
                  projNodeWipLocked = true;
                }
                verifyPullWipAuthorized();
                // Strictly require Hub-authoritative frozen writebackSourceCommit (NEVER fall back to Worker self-reported baseCommit!)
                const baseCommit = targetJob.writebackSourceCommit ?? '';
                if (!/^[0-9a-f]{40}$/iu.test(baseCommit)) {
                  throw new Error('WRITEBACK_BASE_MISSING: 任务缺少 Hub 权威冻结基线 sourceCommit，拒绝拉回 WIP。');
                }
                if (
                  wipArtifact.baseCommit &&
                  baseCommit.toLowerCase() !== wipArtifact.baseCommit.toLowerCase()
                ) {
                  throw new Error('WRITEBACK_BASE_MISMATCH: WIP 产物基线与任务冻结基线不一致。');
                }
                // Layer A ONLY: isolated verification & landing to tekon/wip/* ref with re-verification inside OS lock,
                // freezing authoritative in-lock (oldOid, newOid) BEFORE prepare/commit!
                landed = await verifyAndLandIncrementalBundle({
                  repoPath: projApi.projectRoot,
                  bundlePath: wipArtifact.storagePath,
                  expectedSha256: wipArtifact.sha256,
                  expectedBaseCommit: baseCommit,
                  targetBranch: wipBranch,
                  allowedWriteScopes: targetJob.writebackWriteScope ?? undefined,
                  assertStillAuthorized: (info) => {
                    verifyPullWipAuthorized();
                    authoritativeOldOid = info.oldOid;
                    authoritativeNewOid = info.newOid;
                    const updated = updateWorkerJobWipPullOids(hubDb, {
                      jobId: targetJob.id,
                      lockId: wipLockId,
                      targetRef: info.targetRef,
                      oldOid: info.oldOid,
                      newOid: info.newOid,
                    });
                    if (!updated) {
                      throw new Error('WRITEBACK_LOCK_CONFLICT: 冻结 WIP 权威 OID 时锁已失效。');
                    }
                  },
                  onPrepared: () => {
                    verifyPullWipAuthorized();
                  },
                  onPacksInstalled: () => {
                    verifyPullWipAuthorized();
                  },
                });
                gitLanded = true;
                // NEW-02 / R4-13: Clean project node WIP lock FIRST (verified!), then atomically consume Hub
                // WIP lock + write terminal `hub.worker.wip_pulled` audit in ONE single CAS transaction!
                // On ANY unlock or audit failure, preserve lock as abandoned (`alive === false`) and THROW
                // instead of returning false success with zero audit or a permanently active lock!
                if (projNodeWipLocked) {
                  try {
                    releaseProjectNodeWipPullLockVerified(projApi.db, {
                      runId: targetJob.runId,
                      nodeId: targetJob.nodeId,
                      jobId: targetJob.id,
                      lockId: wipLockId,
                    });
                    projNodeWipLocked = false;
                  } catch (unlockProjErr) {
                    keepWipLockForReconcile = true;
                    registerAbandonedLocalWipPullLock(wipLockId);
                    try {
                      markWorkerJobWipPullPendingReconcile(hubDb, { jobId: targetJob.id, lockId: wipLockId });
                    } catch {
                      // ignore
                    }
                    throw unlockProjErr;
                  }
                }
                if (hubWipLocked) {
                  try {
                    const consumed = consumeWorkerJobWipPullLockWithAudit(hubDb, {
                      jobId: targetJob.id,
                      lockId: wipLockId,
                      expectedAttempt: targetJob.attempt,
                      auditEvent: {
                        type: 'hub.worker.wip_pulled',
                        principalId: principal.id,
                        principalKind: principal.kind,
                        projectId: targetJob.projectId,
                        payload: {
                          jobId: targetJob.id,
                          artifactId: wipArtifact.id,
                          branch: wipBranch,
                          headCommit: landed.newOid,
                        },
                      },
                    });
                    // `consumed === false` ONLY happens when the lock was already consumed by a peer
                    // (zero-row failure while lock is still held throws `WIP_LOCK_RELEASE_FAILED`!).
                    if (consumed || !getWorkerJob(hubDb, targetJob.id)?.wipPullLockId) {
                      hubWipLocked = false;
                    }
                  } catch (consumeErr) {
                    keepWipLockForReconcile = true;
                    registerAbandonedLocalWipPullLock(wipLockId);
                    try {
                      markWorkerJobWipPullPendingReconcile(hubDb, { jobId: targetJob.id, lockId: wipLockId });
                    } catch {
                      // ignore
                    }
                    throw consumeErr;
                  }
                }
              } catch (pullErr) {
                const errMsg = pullErr instanceof Error ? pullErr.message : String(pullErr);
                const isOutcomeUnknown = errMsg.startsWith('WRITEBACK_COMMIT_OUTCOME_UNKNOWN');
                // R4-13: On unknown commit outcome OR post-land confirm failure (Git ALREADY landed!),
                // enter lock-preserving state FIRST BEFORE any potentially failing audit write,
                // and NEVER emit a contradictory `writeback_rejected` audit after Git already landed!
                if (isOutcomeUnknown || gitLanded) {
                  keepWipLockForReconcile = true;
                  registerAbandonedLocalWipPullLock(wipLockId);
                  try {
                    markWorkerJobWipPullPendingReconcile(hubDb, {
                      jobId: targetJob.id,
                      lockId: wipLockId,
                    });
                  } catch {
                    // lock remains preserved in Hub & project DB
                  }
                }
                try {
                  auditPullWipFailure(pullErr, gitLanded);
                } catch {
                  // NEVER drop lock-preserving state if initial audit throws (e.g. SQLITE_BUSY)!
                }
                if (isOutcomeUnknown && !gitLanded) {
                  try {
                    const immRec = await reconcileImmediateWipPullOutcome(hubDb, {
                      jobId: targetJob.id,
                      lockId: wipLockId,
                      expectedAttempt: targetJob.attempt,
                      repoPath: projApi.projectRoot,
                      projDb: projApi.db,
                      principalId: principal.id,
                      principalKind: principal.kind,
                      artifactId: wipArtifact.id,
                      branch: wipBranch,
                      ref: wipRef,
                      expectedOldOid: authoritativeOldOid,
                      expectedNewOid: authoritativeNewOid,
                    });
                    if (immRec.reconciled || immRec.alreadyConsumed) {
                      keepWipLockForReconcile = false;
                      hubWipLocked = false;
                      projNodeWipLocked = false;
                    }
                  } catch {
                    // Fail-closed: preserve Hub WIP lock + OIDs + project node lock for subsequent sweeper reconciliation!
                    keepWipLockForReconcile = true;
                  }
                }
                throw pullErr;
              } finally {
                if (!keepWipLockForReconcile && projNodeWipLocked) {
                  try {
                    projApi.db
                      .prepare(
                        `update nodes set pending_writeback_job_id = null, updated_at = ?
                         where id = ? and run_id = ? and pending_writeback_job_id = ?`,
                      )
                      .run(new Date().toISOString(), targetJob.nodeId, targetJob.runId, projWipLockTag);
                  } catch {
                    // ignore; orphan sweeper also checks wipPullLockId
                  }
                }
                if (!keepWipLockForReconcile && hubWipLocked) {
                  try {
                    releaseWorkerJobWipPullLock(hubDb, { jobId: targetJob.id, lockId: wipLockId });
                  } catch {
                    // ignore
                  }
                }
              }
              const baseCommit = targetJob.writebackSourceCommit!;
              return {
                jobId: targetJob.id,
                branch: wipBranch,
                ref: landed.landedRef,
                headCommit: landed.newOid,
                baseCommit,
                artifactId: wipArtifact.id,
              };
            }
            case 'worker.approveCrossBoundary': {
              const targetJobId = String(inp.jobId ?? '');
              const preJob = getWorkerJob(hubDb, targetJobId);
              if (preJob && (!canAccessProject(principal, preJob.projectId) ||
                (reqProjectId && preJob.projectId !== reqProjectId))) {
                throw new ApiError('FORBIDDEN', 'PROJECT_ACCESS_DENIED: 任务与批准项目不匹配。');
              }
              const approvalOptions = {
                targetWorkerId:
                  typeof inp.targetWorkerId === 'string' ? inp.targetWorkerId : undefined,
                trustZone: typeof inp.trustZone === 'string' ? inp.trustZone : undefined,
                expectedAttempt:
                  typeof inp.expectedAttempt === 'number' ? inp.expectedAttempt : undefined,
                expectedNodeAttemptGeneration:
                  typeof inp.expectedNodeAttemptGeneration === 'number'
                    ? inp.expectedNodeAttemptGeneration
                    : undefined,
              };
              // Verify Project DB live anchor, ownership & generation INSIDE withProjectLifecycleLock (closes C-MF-05!)
              let job: WorkerJobRecord;
              if (preJob?.managedBy === 'engine') {
                const projApi = await resolveInitializedProjectApi(preJob.projectId);
                job = await withProjectLifecycleLock(projApi.projectRoot, async () => {
                  const liveWsId = getProjectWorkspaceDbId(projApi.db);
                  if (preJob.ownerWorkspaceDbId && preJob.ownerWorkspaceDbId !== liveWsId) {
                    throw new ApiError(
                      'CONFLICT',
                      `WORKSPACE_MISMATCH: 任务 '${targetJobId}' 属于其他工作区实例，拒绝跨工作区审批。`,
                    );
                  }
                  const wfRow = projApi.db
                    .prepare('select status, quarantine_reason from workflow_instances where id = ?')
                    .get(preJob.runId) as { status: string; quarantine_reason: string | null } | undefined;
                  if (
                    !wfRow ||
                    wfRow.status === 'cancelled' ||
                    wfRow.status === 'passed' ||
                    wfRow.status === 'failed' ||
                    wfRow.quarantine_reason !== null
                  ) {
                    throw new ApiError(
                      'CONFLICT',
                      `APPROVAL_RUN_INACTIVE: 关联 Run '${preJob.runId}' 已终态或被隔离，拒绝审批。`,
                    );
                  }
                  const nRow = projApi.db
                    .prepare(
                      'select attempt_generation, active_owner_kind, active_worker_job_id, active_worker_attempt from nodes where id = ? and run_id = ?',
                    )
                    .get(preJob.nodeId, preJob.runId) as
                    | {
                        attempt_generation: number;
                        active_owner_kind: string | null;
                        active_worker_job_id: string | null;
                        active_worker_attempt: number | null;
                      }
                    | undefined;
                  if (
                    !nRow ||
                    nRow.active_owner_kind !== 'remote_engine' ||
                    nRow.active_worker_job_id !== preJob.id ||
                    nRow.active_worker_attempt !== preJob.attempt ||
                    (preJob.writebackAttemptGeneration != null &&
                      Number(nRow.attempt_generation) !== preJob.writebackAttemptGeneration)
                  ) {
                    throw new ApiError(
                      'CONFLICT',
                      `APPROVAL_GENERATION_STALE: 项目节点 '${preJob.nodeId}' 代次或锚点已变更，拒绝批准过期引擎任务。`,
                    );
                  }
                  const approved = approveCrossBoundaryWorkerJob(hubDb, targetJobId, principal, approvalOptions);
                  projApi.db
                    .prepare(
                      `update workflow_instances
                       set recompute_requested_seq = coalesce(recompute_requested_seq, 0) + 1, updated_at = ?
                       where id = ?`,
                    )
                    .run(new Date().toISOString(), preJob.runId);
                  return approved;
                });
              } else {
                job = approveCrossBoundaryWorkerJob(hubDb, targetJobId, principal, approvalOptions);
              }
              if (job.managedBy === 'engine') {
                await notifyRunWorkerJobEventInternal(job.projectId, job.runId);
              }
              return { job: toPublicWorkerJobView(job) };
            }
            case 'worker.getAttemptSnapshot': {
              const jobId = String(inp.jobId ?? '');
              const attempt = Number(inp.attempt ?? 0);
              return {
                snapshot: getWorkerAttemptObservationSnapshot(hubDb, {
                  jobId,
                  attempt,
                  actor: principal,
                }),
              };
            }
            case 'worker.acknowledgeAttemptExit': {
              const jobId = String(inp.jobId ?? '');
              const attempt = Number(inp.attempt ?? 0);
              const reason = String(inp.reason ?? '');
              const existing = getWorkerJob(hubDb, jobId);
              if (existing && !canAccessProject(principal, existing.projectId)) {
                throw new ApiError('FORBIDDEN', `PROJECT_ACCESS_DENIED: 无权操作项目 '${existing.projectId}'。`);
              }
              acknowledgeWorkerAttemptExit(hubDb, {
                jobId,
                attempt,
                actor: principal,
                reason,
                expectedLeaseId:
                  inp.expectedLeaseId === null
                    ? null
                    : typeof inp.expectedLeaseId === 'string'
                      ? inp.expectedLeaseId
                      : undefined,
                expectedStatus:
                  typeof inp.expectedStatus === 'string' ? inp.expectedStatus : undefined,
                expectedStopGeneration:
                  inp.expectedStopGeneration === null
                    ? null
                    : typeof inp.expectedStopGeneration === 'number'
                      ? inp.expectedStopGeneration
                      : undefined,
              });
              if (existing?.managedBy === 'engine') {
                await notifyRunWorkerJobEventInternal(existing.projectId, existing.runId);
              } else if (existing && existing.payload.standaloneManual !== true && attempt === existing.attempt) {
                // Converge manual exit isolation via shared helper ONLY when workspace & current attempt match! (C5-MF-08 / MF-05)
                try {
                  const pApiManual = await resolveProjectApi(existing.projectId);
                  await withProjectLifecycleLock(pApiManual.projectRoot, async () => {
                    if (isJobBoundToWorkspace(existing, getProjectWorkspaceDbId(pApiManual.db))) {
                      convergeProjectManualExitIsolation(pApiManual.db, {
                        runId: existing.runId,
                        nodeId: existing.nodeId,
                        jobId: existing.id,
                      });
                    }
                  });
                } catch {
                  // non-fatal
                }
              }
              return { acknowledged: true as const, jobId, attempt };
            }
            case 'worker.acknowledgeLegacyAttempt': {
              const jobId = String(inp.jobId ?? '');
              const attempt = Number(inp.attempt ?? 0);
              const reason = String(inp.reason ?? '');
              const existing = getWorkerJob(hubDb, jobId);
              if (existing && !canAccessProject(principal, existing.projectId)) {
                throw new ApiError('FORBIDDEN', `PROJECT_ACCESS_DENIED: 无权操作项目 '${existing.projectId}'。`);
              }
              acknowledgeLegacyWorkerAttempt(hubDb, {
                jobId,
                attempt,
                actor: principal,
                reason,
                expectedLeaseId:
                  inp.expectedLeaseId === null
                    ? null
                    : typeof inp.expectedLeaseId === 'string'
                      ? inp.expectedLeaseId
                      : undefined,
                expectedStatus:
                  typeof inp.expectedStatus === 'string' ? inp.expectedStatus : undefined,
              });
              if (existing?.managedBy === 'engine') {
                await notifyRunWorkerJobEventInternal(existing.projectId, existing.runId);
              }
              return { acknowledged: true as const, jobId, attempt };
            }
            case 'worker.acknowledgeAccountingException': {
              const idempotencyKey = String(inp.idempotencyKey ?? '');
              const reason = String(inp.reason ?? '');
              const expectedExceptionReason =
                typeof inp.expectedExceptionReason === 'string' ? inp.expectedExceptionReason : '';
              acknowledgeWorkerAccountingException(hubDb, {
                idempotencyKey,
                actor: principal,
                reason,
                expectedExceptionReason,
              });
              return { acknowledged: true as const, idempotencyKey };
            }
            case 'worker.reconcileNotificationLink': {
              const targetProj =
                typeof inp.projectId === 'string' && inp.projectId.trim()
                  ? inp.projectId.trim()
                  : reqProjectId || defaultProjectId;
              if (!canAccessProject(principal, targetProj)) {
                throw new ApiError('FORBIDDEN', `PROJECT_ACCESS_DENIED: 当前令牌无权访问项目 '${targetProj}'。`);
              }
              const projApi = await resolveProjectApi(targetProj);
              const selfWsId = getProjectWorkspaceDbId(projApi.db);
              const resolutionMode =
                inp.resolutionMode === 'restore_binding'
                  ? 'restore_binding'
                  : 'confirm_no_notification';
              reconcileNotificationLinkMismatch(hubDb, projApi.db, {
                projectId: targetProj,
                selfWsId,
                runId: String(inp.runId ?? ''),
                idempotencyKey: String(inp.idempotencyKey ?? ''),
                resolutionMode,
                notificationId:
                  typeof inp.notificationId === 'string' ? inp.notificationId : null,
                expectedNotificationId:
                  typeof inp.expectedNotificationId === 'string' ? inp.expectedNotificationId : null,
                expectedExceptionReason:
                  typeof inp.expectedExceptionReason === 'string' ? inp.expectedExceptionReason : null,
                expectedNotificationBlockReason:
                  typeof inp.expectedNotificationBlockReason === 'string'
                    ? inp.expectedNotificationBlockReason
                    : null,
                acknowledgeReplacedNotificationId:
                  typeof inp.acknowledgeReplacedNotificationId === 'string'
                    ? inp.acknowledgeReplacedNotificationId
                    : null,
                acknowledgeOriginalNotificationId:
                  typeof inp.acknowledgeOriginalNotificationId === 'string'
                    ? inp.acknowledgeOriginalNotificationId
                    : null,
                confirmMissingHubOutbox:
                  typeof inp.confirmMissingHubOutbox === 'boolean'
                    ? inp.confirmMissingHubOutbox
                    : undefined,
                actor: principal,
                reason: String(inp.reason ?? ''),
              });
              return { reconciled: true as const, resolutionMode };
            }
            case 'worker.resumeJob': {
              const targetJobId = String(inp.jobId ?? '');
              const existingJob = getWorkerJob(hubDb, targetJobId);
              if (
                existingJob &&
                (existingJob.writebackCommitState === 'pending' ||
                  existingJob.writebackCommitState === 'project_recorded') &&
                canAccessProject(principal, existingJob.projectId)
              ) {
                const wbRec = await reconcileSingleWritebackJobInternal(existingJob);
                if (wbRec.outcome === 'active') {
                  throw new Error(
                    'WORKER_JOB_COMMIT_PENDING: 任务正在执行远端代码回写提交，请待收敛后再操作。',
                  );
                }
                if (wbRec.outcome === 'landed' && wbRec.job) {
                  return { job: toPublicWorkerJobView(wbRec.job), reconciled: true };
                }
                if (wbRec.outcome === 'conflict' && wbRec.job) {
                  return { job: toPublicWorkerJobView(wbRec.job), reconciled: true };
                }
              }
              let readExternalTask:
                | (() => {
                    status?: string;
                    idempotencyKey?: string | null;
                    summary?: string | null;
                    workbenchStillAwaitingExternal?: boolean;
                  } | null)
                | undefined;
              if (
                existingJob &&
                existingJob.jobKind === 'handoff_claim' &&
                existingJob.requestId &&
                canAccessProject(principal, existingJob.projectId)
              ) {
                try {
                  const api = await resolveProjectApi(existingJob.projectId);
                  const hoRes = (await api.handoff.get({ runId: existingJob.runId })) as {
                    tasks?: Array<{
                      requestId?: string;
                      status?: string;
                      idempotencyKey?: string | null;
                      summary?: string | null;
                    }>;
                  };
                  const found = hoRes.tasks?.find((t) => t.requestId === existingJob.requestId) ?? null;
                  const wfNow = api.db
                    .prepare('select status, pause_reason, current_node_id from workflow_instances where id = ?')
                    .get(existingJob.runId) as
                    | { status: string; pause_reason: string | null; current_node_id: string | null }
                    | undefined;
                  const awaitingExt =
                    wfNow?.status === 'paused' &&
                    wfNow.pause_reason === 'awaiting_external' &&
                    wfNow.current_node_id === existingJob.nodeId;
                  if (
                    existingJob.handoffCommitState === 'pending' ||
                    (found?.status === 'completed' && awaitingExt)
                  ) {
                    // Complete pending handoff three-state reconciliation BEFORE reassign preExitProof/budget reservation!
                    const recFull = await reconcileWorkerJobHandoffInternal(existingJob, principal);
                    if (recFull.outcome === 'committed') {
                      return { job: toPublicWorkerJobView(recFull.job), reconciled: true };
                    }
                    if (recFull.outcome === 'unknown') {
                      throw new Error(`HANDOFF_RECONCILE_UNKNOWN: ${recFull.reason}`);
                    }
                    // When outcome === 'not_committed', refresh existingJob & proceed to reassign guard
                  }
                  readExternalTask = () =>
                    found ? { ...found, workbenchStillAwaitingExternal: awaitingExt } : null;
                } catch (err) {
                  if (err instanceof Error && err.message.startsWith('HANDOFF_RECONCILE_UNKNOWN')) {
                    throw err;
                  }
                  throw new Error(
                    `HANDOFF_RECONCILE_UNKNOWN: 无法连接项目库校验交接状态 (${err instanceof Error ? err.message : String(err)})`,
                  );
                }
              }
              // Reserve reassignment budget with a UNIQUE per-request reservationId (NEVER delete another concurrent request's reservation!)
              let reassignReservation: { api: ApiCaller; reservationId: string | null; runId: string; jobId: string; nextAttempt: number } | null = null;
              if (
                existingJob &&
                (existingJob.status === 'interrupted' ||
                  existingJob.status === 'needs_worker_attention') &&
                existingJob.payload.standaloneManual !== true &&
                canAccessProject(principal, existingJob.projectId)
              ) {
                assertRegisteredProjectRepoIdentity(hubDb, existingJob.projectId, {
                  requireInitializedDb: true,
                });
                const api = await resolveProjectApi(existingJob.projectId);
                // Verify ALL prior attempts have verified physical/operator exit AND settled accounting BEFORE creating reassign intent! (C5-MF-01)
                const preExitProof = verifyAllJobAttemptsBudgetSettledReadOnly(
                  hubDb,
                  api.db,
                  existingJob.id,
                  { requirePhysicalExitVerified: true },
                );
                if (!preExitProof.ok) {
                  throw new TekonDomainError(preExitProof.code, preExitProof.reason, 409);
                }
                const nextAttempt = existingJob.attempt + 1;
                const reassignResId = `wreassign:${existingJob.id}:a${nextAttempt}:${randomUUID().slice(0, 8)}`;
                // Register durable Hub reassignment intent BEFORE creating project reservation so
                // startup/periodic orphan sweepers NEVER reclaim an active live request's reservation!
                createWorkerReassignIntent(hubDb, {
                  reservationId: reassignResId,
                  projectId: existingJob.projectId,
                  runId: existingJob.runId,
                  jobId: existingJob.id,
                  expectedAttempt: existingJob.attempt,
                  nextAttempt,
                });
                let reRes: ReturnType<typeof reserveRunBudgetSlot>;
                try {
                  markWorkerReassignIntentReservationState(hubDb, reassignResId, 1);
                  reRes = reserveRunBudgetSlot(api.db, {
                    reservationId: reassignResId,
                    runId: existingJob.runId,
                    kind: 'worker_reassign',
                    workerJobId: existingJob.id,
                    workerAttempt: nextAttempt,
                    invocationId: 'reassign',
                    attemptUnits: 0,
                    fanoutSlots: 0,
                    reassignmentUnits: 1,
                  });
                  if (!reRes.allowed) {
                    abortWorkerReassignIntent(hubDb, reassignResId);
                    if (reRes.newlyTripped) {
                      await emitRemoteBudgetTrippedNotification(existingJob.projectId, api, existingJob.runId);
                    }
                    throw new Error(
                      `RUN_BUDGET_EXCEEDED: Run 改派预算已达上限 (${reRes.trip.reason})，无法改派恢复任务。`,
                    );
                  }
                  markWorkerReassignIntentReservationState(hubDb, reassignResId, 2);
                } catch (resStepErr) {
                  // Compensate pending Hub intent cleanly on ANY throw during reservation! (C4-MF-26)
                  abortWorkerReassignIntent(hubDb, reassignResId, { enqueueReleaseOutbox: true });
                  throw resStepErr;
                }
                reassignReservation = {
                  api,
                  reservationId: reRes.reservationId,
                  runId: existingJob.runId,
                  jobId: existingJob.id,
                  nextAttempt,
                };
              }
              let resumeCommitted = false;
              try {
                // R12-03: For project-bound jobs, read live Run freeze state & commit reassignment under
                // Project lifecycle lock so jobs reassigned during an active freeze inherit the active
                // freeze epoch and initial remaining TTL atomically!
                const doResumeCall = () => {
                  let activeFreezeForResume: { freezeEpoch: number } | null = null;
                  if (reassignReservation && existingJob) {
                    const wfFreezeRow = reassignReservation.api.db
                      .prepare(
                        `select status, pause_reason, user_pause_active, budget_stop_active, freeze_epoch, queue_freeze_since_at
                         from workflow_instances where id = ?`,
                      )
                      .get(existingJob.runId) as
                      | {
                          status: string;
                          pause_reason: string | null;
                          user_pause_active: number | null;
                          budget_stop_active: number | null;
                          freeze_epoch: number | null;
                          queue_freeze_since_at: string | null;
                        }
                      | undefined;
                    const hasOpenQForResume = Boolean(
                      reassignReservation.api.db
                        .prepare(
                          `select 1 from run_questions
                           where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
                           limit 1`,
                        )
                        .get(existingJob.runId, new Date().toISOString()),
                    );
                    const allowHandoffClaimDuringExternal =
                      existingJob.jobKind === 'handoff_claim' &&
                      wfFreezeRow?.status === 'paused' &&
                      wfFreezeRow.pause_reason === 'awaiting_external' &&
                      Number(wfFreezeRow.user_pause_active ?? 0) !== 1 &&
                      !hasOpenQForResume;
                    if (
                      wfFreezeRow &&
                      !allowHandoffClaimDuringExternal &&
                      (wfFreezeRow.status === 'paused' || Number(wfFreezeRow.user_pause_active ?? 0) === 1) &&
                      wfFreezeRow.status !== 'cancelled' &&
                      wfFreezeRow.status !== 'passed' &&
                      wfFreezeRow.status !== 'failed' &&
                      Number(wfFreezeRow.budget_stop_active ?? 0) !== 1 &&
                      wfFreezeRow.pause_reason !== 'budget_exceeded' &&
                      wfFreezeRow.queue_freeze_since_at &&
                      Number(wfFreezeRow.freeze_epoch ?? 0) > 0
                    ) {
                      activeFreezeForResume = { freezeEpoch: Number(wfFreezeRow.freeze_epoch) };
                    }
                  }
                  return resumeOrReconcileWorkerJob(hubDb, {
                    jobId: targetJobId,
                    actor: principal,
                    expectedAttempt: existingJob?.attempt,
                    reservationId: reassignReservation?.reservationId,
                    targetWorkerId:
                      inp.targetWorkerId === null
                        ? null
                        : typeof inp.targetWorkerId === 'string'
                          ? inp.targetWorkerId
                          : undefined,
                    readExternalTask,
                    initialFreeze: activeFreezeForResume,
                  });
                };
                const res = reassignReservation
                  ? await withProjectLifecycleLock(reassignReservation.api.projectRoot, async () =>
                      doResumeCall(),
                    )
                  : doResumeCall();
                if (reassignReservation) {
                  if (res.reconciled) {
                    if (reassignReservation.reservationId) {
                      abortWorkerReassignIntent(hubDb, reassignReservation.reservationId, {
                        enqueueReleaseOutbox: true,
                      });
                      try {
                        releaseWorkerBudgetReservationChecked(reassignReservation.api.db, {
                          idempotencyKey: `orphan_release:${reassignReservation.reservationId}`,
                          runId: reassignReservation.runId,
                          reservationId: reassignReservation.reservationId,
                          workerJobId: reassignReservation.jobId,
                          workerAttempt: reassignReservation.nextAttempt,
                          invocationId: 'reassign',
                        });
                      } catch {
                        // Durable outbox enqueued above will retry idempotently
                      }
                    }
                  } else {
                    // Reassignment is ALREADY committed in Hub DB: NEVER release its consumed reservation on settle failure!
                    resumeCommitted = true;
                    try {
                      await flushPendingWorkerBudgetOutbox(hubDb, {
                        onSettled: onWorkerBudgetSettled,
                        projectId: existingJob!.projectId,
                        runId: reassignReservation.runId,
                        resolveProjectDb: async () => ({
                          db: reassignReservation.api.db,
                          onTripped: async (trippedRunId, claimed) => {
                            if (claimed) {
                              await deliverSingleBudgetNotification(
                                existingJob!.projectId,
                                reassignReservation.api,
                                claimed.notif.runId,
                                claimed.notif.sessionEventSeq,
                                claimed.recordSessionEventSeq,
                                claimed.notif.id,
                              );
                            } else {
                              await deliverSingleBudgetNotification(
                                existingJob!.projectId,
                                reassignReservation.api,
                                trippedRunId,
                                null,
                              );
                            }
                          },
                        }),
                      });
                    } catch {
                      // Durable outbox row was ALREADY written atomically inside resumeInterruptedWorkerJob tx;
                      // periodic/startup flush will settle & notify idempotently!
                    }
                  }
                }
                if (res.job.managedBy === 'engine') {
                  await notifyRunWorkerJobEventInternal(res.job.projectId, res.job.runId);
                }
                return {
                  job: toPublicWorkerJobView(res.job),
                  ...(res.reconciled ? { reconciled: true } : {}),
                };
              } catch (resumeErr) {
                if (reassignReservation && !resumeCommitted && reassignReservation.reservationId) {
                  abortWorkerReassignIntent(hubDb, reassignReservation.reservationId, {
                    enqueueReleaseOutbox: true,
                  });
                  try {
                    releaseWorkerBudgetReservationChecked(reassignReservation.api.db, {
                      idempotencyKey: `orphan_release:${reassignReservation.reservationId}`,
                      runId: reassignReservation.runId,
                      reservationId: reassignReservation.reservationId,
                      workerJobId: reassignReservation.jobId,
                      workerAttempt: reassignReservation.nextAttempt,
                      invocationId: 'reassign',
                    });
                  } catch {
                    // Durable outbox enqueued above will retry idempotently
                  }
                }
                throw resumeErr;
              }
            }
            case 'worker.routePreview': {
              const targetProj =
                typeof inp.projectId === 'string' && inp.projectId.trim()
                  ? inp.projectId.trim()
                  : reqProjectId || defaultProjectId;
              // P1-02: Enforce project access check on routePreview!
              if (!canAccessProject(principal, targetProj)) {
                throw new ApiError('FORBIDDEN', `PROJECT_ACCESS_DENIED: 无权预览项目 '${targetProj}' 的 Worker 路由。`);
              }
              const decision = routeToWorker(hubDb, {
                projectId: targetProj,
                targetWorkerId:
                  typeof inp.targetWorkerId === 'string' ? inp.targetWorkerId : undefined,
                requiresCapabilities: Array.isArray(inp.requiresCapabilities)
                  ? (inp.requiresCapabilities as string[])
                  : undefined,
                targetOs: typeof inp.targetOs === 'string' ? inp.targetOs : undefined,
                driver: typeof inp.driver === 'string' ? inp.driver : undefined,
                requiredLabels: Array.isArray(inp.requiredLabels)
                  ? (inp.requiredLabels as string[])
                  : undefined,
                preferredLabels: Array.isArray(inp.preferredLabels)
                  ? (inp.preferredLabels as string[])
                  : undefined,
                requiresWrite: Boolean(inp.requiresWrite),
                writebackRequired: Boolean(inp.writebackRequired),
                noProgressTimeoutMs:
                  typeof inp.noProgressTimeoutMs === 'number' ? inp.noProgressTimeoutMs : undefined,
                requiresProgress: Boolean(inp.requiresProgress),
              });
              return { decision };
            }
            case 'worker.sweepLeases': {
              // R8-02 / R9-02 / R10-03 / R11-02 / R21-06: Reuse the unified locked sweep helper
              // (locked pre-flush cutoffs + live `isUnstartedLeaseProtected` outbox check)!
              return runLockedWorkerLeaseSweep();
            }

            // ── M3: Open Ecosystem (ACP), Container Sandbox, Multi-User RBAC, Project Memory, Eval, Export & Retention ──
            case 'acp.list': {
              return { specs: loadTrustedAcpAgentSpecs(userHome) };
            }
            case 'acp.probe': {
              const specs = loadTrustedAcpAgentSpecs(userHome);
              const specId = typeof inp.specId === 'string' && inp.specId.trim() ? inp.specId.trim() : 'agy-acp';
              const spec = specs.find((s) => s.id === specId);
              if (!spec) {
                throw new Error(`ACP_SPEC_NOT_FOUND: 未在 ~/.tekon/agents.yaml 或内置目录中找到 ACP 规格 '${specId}'。`);
              }
              const timeoutMs = typeof inp.timeoutMs === 'number' ? inp.timeoutMs : 8_000;
              const probe = await probeAcpAgent(spec.command, spec.args, timeoutMs);
              return { spec, probe };
            }
            case 'sandbox.preflight': {
              return { preflight: await detectContainerRuntimesAsync() };
            }
            case 'user.list': {
              const allUsers = listHubUsers(hubDb, {
                includeDisabled: Boolean(inp.includeDisabled),
              });
              if (isHubGlobalAdmin(principal) && !principal.id.startsWith('prn_legacy_')) {
                return { users: allUsers };
              }
              const allowed = new Set(principal.projectIds);
              const scoped = allUsers
                .map((u) => ({
                  ...u,
                  memberships: u.memberships.filter(
                    (m) => allowed.has('*') || allowed.has(m.projectId),
                  ),
                }))
                .filter((u) => u.memberships.length > 0);
              return { users: scoped };
            }
            case 'user.create': {
              const user = createHubUser(hubDb, {
                username: String(inp.username ?? ''),
                displayName: String(inp.displayName ?? ''),
                email: typeof inp.email === 'string' ? inp.email : undefined,
                globalRole: (typeof inp.globalRole === 'string' ? inp.globalRole : 'operator') as HubRbacRole,
                actor: principal,
              });
              return { user };
            }
            case 'user.grantProjectRole': {
              const user = grantProjectRole(hubDb, {
                userId: String(inp.userId ?? ''),
                projectId: String(inp.projectId ?? ''),
                role: String(inp.role ?? '') as HubRbacRole,
                actor: principal,
              });
              return { user };
            }
            case 'user.revokeProjectRole': {
              const user = revokeProjectRole(hubDb, {
                userId: String(inp.userId ?? ''),
                projectId: String(inp.projectId ?? ''),
                actor: principal,
              });
              return { user };
            }
            case 'user.disable': {
              const targetUserId = String(inp.userId ?? '');
              const linkedPrincipals = hubDb
                .prepare('select id from hub_principals where user_id = ?')
                .all(targetUserId) as Array<{ id: string }>;
              const result = disableHubUser(hubDb, targetUserId, principal);
              for (const lp of linkedPrincipals) {
                closePrincipalStreams(lp.id);
              }
              return result;
            }
            case 'user.issueToken': {
              return issueUserPrincipalToken(hubDb, {
                userId: String(inp.userId ?? ''),
                projectIds: Array.isArray(inp.projectIds)
                  ? (inp.projectIds as string[])
                  : [defaultProjectId],
                label: typeof inp.label === 'string' ? inp.label : undefined,
                ttlDays: typeof inp.ttlDays === 'number' ? inp.ttlDays : 30,
                issuer: principal,
              });
            }
            case 'memory.list':
            case 'memory.add':
            case 'memory.togglePin':
            case 'memory.remove':
            case 'eval.recommendModels':
            case 'export.runBundle':
            case 'retention.plan':
            case 'retention.apply': {
              const targetProj =
                typeof inp.projectId === 'string' && inp.projectId.trim()
                  ? inp.projectId.trim()
                  : reqProjectId || defaultProjectId;
              if (!canAccessProject(principal, targetProj)) {
                throw new ApiError(
                  'FORBIDDEN',
                  `PROJECT_ACCESS_DENIED: 当前令牌无权访问项目 '${targetProj}'。`,
                );
              }
              const proj = getHubProject(hubDb, targetProj);
              if (!proj) {
                throw new Error(`PROJECT_NOT_FOUND: 未找到项目 '${targetProj}'。`);
              }
              const dbDir = join(proj.repoPath, '.tekon');
              if (!existsSync(dbDir)) mkdirSync(dbDir, { recursive: true });
              const projDb = openTekonDatabase({ filename: join(dbDir, 'tekon.sqlite') });
              try {
                migrateDatabase(projDb);
                if (path === 'memory.list') {
                  return {
                    entries: listProjectMemories(projDb, {
                      category: typeof inp.category === 'string' ? (inp.category as ProjectMemoryCategory) : undefined,
                      pinnedOnly: Boolean(inp.pinnedOnly),
                      limit: typeof inp.limit === 'number' ? inp.limit : 100,
                    }),
                  };
                }
                if (path === 'memory.add') {
                  return {
                    entry: addProjectMemory(projDb, {
                      category: String(inp.category ?? 'convention') as ProjectMemoryCategory,
                      title: String(inp.title ?? ''),
                      content: String(inp.content ?? ''),
                      tags: Array.isArray(inp.tags) ? (inp.tags as string[]) : undefined,
                      sourceRunId: typeof inp.sourceRunId === 'string' ? inp.sourceRunId : undefined,
                      sourceNodeId: typeof inp.sourceNodeId === 'string' ? inp.sourceNodeId : undefined,
                      pinned: Boolean(inp.pinned),
                    }),
                  };
                }
                if (path === 'memory.togglePin') {
                  return {
                    entry: togglePinProjectMemory(
                      projDb,
                      String(inp.id ?? ''),
                      typeof inp.pinned === 'boolean' ? inp.pinned : undefined,
                    ),
                  };
                }
                if (path === 'memory.remove') {
                  return { removed: removeProjectMemory(projDb, String(inp.id ?? '')) };
                }
                if (path === 'eval.recommendModels') {
                  const limitPerRole =
                    typeof inp.limitPerRole === 'number'
                      ? Math.max(1, Math.min(10, inp.limitPerRole))
                      : 3;
                  return {
                    report: recommendModelsGroupedByRole(projDb, {
                      roleId: typeof inp.roleId === 'string' ? inp.roleId : undefined,
                      limitPerRole,
                      circuitBreaker,
                    }),
                  };
                }
                if (path === 'export.runBundle') {
                  const res = exportReadOnlyRunBundle(projDb, {
                    runId: String(inp.runId ?? ''),
                    outDir: String(inp.outDir ?? ''),
                    repoPath: proj.repoPath,
                  });
                  appendHubAuditEvent(hubDb, {
                    type: 'hub.run.exported',
                    principalId: principal.id,
                    principalKind: principal.kind,
                    projectId: targetProj,
                    payload: { runId: res.manifest.runId, fileCount: res.manifest.files.length },
                  });
                  return { result: res };
                }
                if (path === 'retention.plan') {
                  return {
                    plan: await evaluateRetentionPlanWithLock(projDb, proj.repoPath, {
                      maxAgeDays: typeof inp.maxAgeDays === 'number' ? inp.maxAgeDays : undefined,
                      keepMinRuns: typeof inp.keepMinRuns === 'number' ? inp.keepMinRuns : undefined,
                    }),
                  };
                }
                // retention.apply
                const res = await applyRetentionPolicyWithLock(projDb, proj.repoPath, {
                  policy: {
                    maxAgeDays: typeof inp.maxAgeDays === 'number' ? inp.maxAgeDays : undefined,
                    keepMinRuns: typeof inp.keepMinRuns === 'number' ? inp.keepMinRuns : undefined,
                  },
                  apply: Boolean(inp.apply),
                });
                if (!res.dryRun) {
                  appendHubAuditEvent(hubDb, {
                    type: 'hub.retention.applied',
                    principalId: principal.id,
                    principalKind: principal.kind,
                    projectId: targetProj,
                    payload: {
                      purgedCount: res.purgedRunIds.length,
                      reclaimedBytes: res.reclaimedBytes,
                    },
                  });
                }
                return { result: res };
              } finally {
                projDb.markClosed();
                projDb.close();
              }
            }
            case 'export.verifyBundle': {
              return { verification: verifyExportedRunBundle(String(inp.bundleDir ?? '')) };
            }
            case 'orchestratorAdmin.issueToken': {
              if (!isHubGlobalAdmin(principal) || principal.id.startsWith('prn_legacy_')) {
                throw new ApiError(
                  'FORBIDDEN',
                  'HUB_OWNER_REQUIRED: 仅真实 Hub Owner 可签发 orchestrator 令牌。',
                );
              }
              const issued = issueOrchestratorPrincipal(hubDb, {
                label: String(inp.label ?? ''),
                projectIds: Array.isArray(inp.projectIds) ? (inp.projectIds as string[]) : [],
                ttlDays: typeof inp.ttlDays === 'number' ? inp.ttlDays : undefined,
                issuer: principal,
              });
              return {
                principal: issued.principal as unknown as Record<string, unknown>,
                token: issued.plaintextToken,
              };
            }
            case 'orchestratorAdmin.listTokens': {
              if (!isHubGlobalAdmin(principal) || principal.id.startsWith('prn_legacy_')) {
                throw new ApiError(
                  'FORBIDDEN',
                  'HUB_OWNER_REQUIRED: 仅真实 Hub Owner 可列举 orchestrator 令牌。',
                );
              }
              const principals = listHubPrincipals(hubDb, {
                kind: 'orchestrator',
                includeRevoked: inp.includeRevoked === true,
                viewer: principal,
              });
              return {
                principals: principals as unknown as Array<Record<string, unknown>>,
              };
            }
            case 'orchestratorAdmin.revokeToken': {
              if (!isHubGlobalAdmin(principal) || principal.id.startsWith('prn_legacy_')) {
                throw new ApiError(
                  'FORBIDDEN',
                  'HUB_OWNER_REQUIRED: 仅真实 Hub Owner 可吊销 orchestrator 令牌。',
                );
              }
              const targetId = String(inp.principalId ?? '').trim();
              const targetRow = hubDb
                .prepare('select kind from hub_principals where id = ?')
                .get(targetId) as { kind: string } | undefined;
              if (!targetRow) {
                throw new ApiError('NOT_FOUND', `PRINCIPAL_NOT_FOUND: 找不到主体 '${targetId}'。`);
              }
              if (targetRow.kind !== 'orchestrator') {
                throw new ApiError(
                  'BAD_REQUEST',
                  `INVALID_PRINCIPAL_KIND: orchestratorAdmin.revokeToken 仅可吊销 orchestrator 主体（目标类型为 '${targetRow.kind}'）。`,
                );
              }
              const revokedPrincipal = revokeHubPrincipal(hubDb, targetId, principal, { userHome });
              closePrincipalStreams(targetId);
              return { revoked: Boolean(revokedPrincipal.revokedAt), principalId: targetId };
            }
            case 'orchestratorAdmin.listAudit': {
              if (!isHubGlobalAdmin(principal) || principal.id.startsWith('prn_legacy_')) {
                throw new ApiError(
                  'FORBIDDEN',
                  'HUB_OWNER_REQUIRED: 仅真实 Hub Owner 可查询 Hub 审计日志。',
                );
              }
              const cur =
                inp.cursor && typeof inp.cursor === 'object'
                  ? (inp.cursor as { createdAt: string; id: string })
                  : undefined;
              const reqLimit = typeof inp.limit === 'number' ? Math.max(1, Math.min(inp.limit, 200)) : 50;
              const rows = listHubAuditEvents(hubDb, {
                projectId: typeof inp.projectId === 'string' ? inp.projectId : undefined,
                principalId: typeof inp.principalId === 'string' ? inp.principalId : undefined,
                principalKind: typeof inp.principalKind === 'string' ? inp.principalKind : undefined,
                type: typeof inp.type === 'string' ? inp.type : undefined,
                targetPath: typeof inp.targetPath === 'string' ? inp.targetPath : undefined,
                cursor: cur,
                limit: reqLimit + 1,
              });
              const hasMore = rows.length > reqLimit;
              const pageEvents = hasMore ? rows.slice(0, reqLimit) : rows;
              const last = pageEvents.at(-1);
              return {
                events: pageEvents as unknown as Array<Record<string, unknown>>,
                nextCursor: hasMore && last ? { createdAt: last.createdAt, id: last.id } : null,
              };
            }
            case 'orchestratorAdmin.verifyAudit': {
              if (!isHubGlobalAdmin(principal) || principal.id.startsWith('prn_legacy_')) {
                throw new ApiError(
                  'FORBIDDEN',
                  'HUB_OWNER_REQUIRED: 仅真实 Hub Owner 可核验 Hub 审计链。',
                );
              }
              return verifyHubAuditChain(hubDb);
            }
            default:
              throw new ApiError('NOT_FOUND', `Unknown Hub procedure: ${path}`);
          }
        } catch (err) {
          mapHubError(err);
        }
      })();
    },

    async reconcileWorkerJobHandoff(
      job: WorkerJobRecord,
      actor?: HubPrincipal,
    ): Promise<ReconcileHandoffOutcome> {
      return reconcileWorkerJobHandoffInternal(job, actor);
    },

    async reconcilePendingHandoffsStep(
      batchSize?: number,
    ): Promise<{ scanned: number; reconciled: number }> {
      return reconcilePendingHandoffsStepInternal(batchSize);
    },

    async reconcileWritebackCrashStep(
      batchSize?: number,
    ): Promise<{ scanned: number; reconciled: number }> {
      return reconcileWritebackCrashStepInternal(batchSize);
    },

    async flushPendingBudgetOutboxStep(
      limit?: number,
    ): Promise<{ processed: number; settled: number; failed: number }> {
      return flushPendingBudgetOutboxInternal(limit);
    },

    async reconcileOrphanBudgetReservationsStep(
      staleMs?: number,
    ): Promise<{ released: number; enqueued: number }> {
      return reconcileOrphanBudgetReservationsStepInternal(staleMs);
    },

    async flushPendingBudgetNotificationsStep(): Promise<void> {
      await flushPendingProjectBudgetNotificationsStepInternal();
    },

    async sweepOrphanedWritebackLocksStep(): Promise<{
      releasedNodeLocks: number;
      releasedHandoffLocks: number;
    }> {
      return sweepOrphanedWritebackLocksStepInternal();
    },

    async sweepCancelledRunWorkerJobsStep(): Promise<void> {
      await sweepCancelledRunWorkerJobsStepInternal();
    },

    onRunCancelled(projectId: string, runId: string, actor?: HubPrincipal): void {
      try {
        const mounted = projectApis.get(projectId);
        const wsId = mounted && !mounted.db.isClosed() ? getProjectWorkspaceDbId(mounted.db) : undefined;
        if (!wsId) return;
        const res = cancelWorkerJobsForRun(hubDb, {
          projectId,
          runId,
          workspaceDbId: wsId,
          actor: actor ?? createOwnerLocalPrincipal(),
          reason: 'RUN_CANCELLED: 关联 Run 已被取消。',
        });
        if (res.cancelledJobIds.length > 0) {
          void settleInterruptedRemoteBudgetsInternal(res.cancelledJobIds);
        }
      } catch {
        // non-fatal cascade; periodic sweep will also reconcile
      }
    },

    async notifyRunWorkerJobEvent(projectId: string, runId: string): Promise<void> {
      await notifyRunWorkerJobEventInternal(projectId, runId);
    },

    async assertClaimAllowedByProjectAndBudget(job: WorkerJobRecord): Promise<void> {
      if (job.writebackWriteScopeCorrupted) {
        throw new Error('WRITEBACK_SCOPE_CORRUPTED: 任务冻结写域损坏，拒绝下发远端任务。');
      }
      const isStandalone = job.payload.standaloneManual === true;
      // Standalone manual jobs without a project Run still verify repo identity if registered
      if (isStandalone) {
        if (getHubProject(hubDb, job.projectId)) {
          assertRegisteredProjectRepoIdentity(hubDb, job.projectId, { requireInitializedDb: false });
        }
        return;
      }
      // Project-bound job: NEVER auto-create empty DB if missing, NEVER treat missing Run or corrupt budget as unlimited!
      if (getHubProject(hubDb, job.projectId)) {
        assertRegisteredProjectRepoIdentity(hubDb, job.projectId, { requireInitializedDb: true });
      }
      const api = await resolveProjectApi(job.projectId);
      const pricingId = resolveEffectivePricingIdentity({
        jobDriver: job.payload.driver !== undefined ? job.payload.driver : (job.driver ?? undefined),
        jobPayloadModel: job.payload.model,
      });
      if (pricingId.invalid) {
        throw new Error(
          'BUDGET_INVALID_IDENTITY: 任务默认计价身份（driver/model）非法或包含敏感内容，拒绝回退至 mock-default 并拒绝派发。',
        );
      }
      const effectiveDriver = pricingId.driver;
      const effectiveModel = pricingId.model;
      const isTrustedMock = effectiveDriver === 'mock' && effectiveModel === 'mock-default';

      // R4-02 + R4-21 + MF-08: Run ALL eligibility checks (Run, Node, generation, concurrency,
      // bidirectional exclusivity, handoff offer) AND budget reservation inside Layer 1 Project lifecycle lock!
      const res = await withProjectLifecycleLock(api.projectRoot, async () => {
        const checkAndReserve = api.db.transaction(() => {
          const nowCheckIso = new Date().toISOString();
          const wfRow = api.db
            .prepare(
              `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason,
                      freeze_epoch, queue_freeze_since_at,
                      coalesce(run_execution_epoch, 1) as run_execution_epoch
               from workflow_instances where id = ?`,
            )
            .get(job.runId) as
            | {
                status: string;
                pause_reason: string | null;
                user_pause_active: number | null;
                budget_stop_active: number | null;
                quarantine_reason: string | null;
                freeze_epoch: number | null;
                queue_freeze_since_at: string | null;
                run_execution_epoch: number;
              }
            | undefined;
          if (!wfRow) {
            throw new Error(`RUN_NOT_FOUND: 项目库中不存在运行 '${job.runId}'，拒绝下发项目绑定远端任务。`);
          }
          if (wfRow.status === 'cancelled') {
            throw new Error(`RUN_CANCELLED: 运行 '${job.runId}' 已取消，拒绝下发远端任务。`);
          }
          if (wfRow.status === 'passed' || wfRow.status === 'failed') {
            throw new Error(`RUN_TERMINAL: 运行 '${job.runId}' 已处于终态 (${wfRow.status})，拒绝下发远端任务。`);
          }
          if (wfRow.quarantine_reason) {
            throw new Error(`RUN_QUARANTINED: 运行 '${job.runId}' 处于取证隔离态 (${wfRow.quarantine_reason})，拒绝下发远端任务。`);
          }
          if (wfRow.budget_stop_active === 1) {
            throw new Error(`RUN_BUDGET_EXCEEDED: 运行 '${job.runId}' 处于预算停机态，拒绝下发远端任务。`);
          }
          // R15-01 / R16-01 / R17-01: Never synthesize an orphan Hub `frozen_in_epoch` when Project has not opened a
          // freeze cycle. Inside Layer 1 project lifecycle lock, anchor the Project freeze cycle AND persist a durable
          // `freeze_queued_jobs` outbox row WITH exact `requeueTarget` intent in `checkAndReserve.immediate()` FIRST!
          // ONLY AFTER the Project TX commits do we execute Hub `requeueUnstartedLeasedJobForQuestionInTx` and mark the
          // outbox row completed — so a crash in the gap recovers idempotently via `flushOrchestratorPostCommitOutbox`!
          const anchorFreezeAndEnqueueRequeueInTx = (
            hasActiveProjectReservation: boolean,
          ): { freezeEpoch: number; frozenAtIso: string; reblockAtIso: string; outboxDedupKey: string } => {
            let freezeEpoch: number;
            let frozenAtIso: string;
            if (wfRow.queue_freeze_since_at && Number(wfRow.freeze_epoch ?? 0) > 0) {
              freezeEpoch = Number(wfRow.freeze_epoch);
              frozenAtIso = wfRow.queue_freeze_since_at;
            } else {
              freezeEpoch = Math.max(1, Number(wfRow.freeze_epoch ?? 0) + 1);
              frozenAtIso = wfRow.queue_freeze_since_at ?? nowCheckIso;
              api.db
                .prepare(
                  `update workflow_instances
                   set freeze_epoch = ?,
                       queue_freeze_since_at = coalesce(queue_freeze_since_at, ?),
                       updated_at = ?
                   where id = ?`,
                )
                .run(freezeEpoch, frozenAtIso, nowCheckIso, job.runId);
            }
            const outboxDedupKey = `freeze:${job.runId}:poll_requeue:${job.id}:a${job.attempt}:l${job.leaseId ?? 'none'}:ep${freezeEpoch}`;
            enqueueOrchestratorOutboxInTx(api.db, {
              dedupKey: outboxDedupKey,
              commandId: `poll_requeue_${job.id}_a${job.attempt}`,
              runId: job.runId,
              actionKind: 'freeze_queued_jobs',
              payload: {
                freezeEpoch,
                frozenAtIso,
                reblockAtIso: nowCheckIso,
                ...(job.leaseId && job.assignedWorkerId
                  ? {
                      requeueTarget: {
                        jobId: job.id,
                        attempt: job.attempt,
                        leaseId: job.leaseId,
                        workerId: job.assignedWorkerId,
                        hasActiveProjectReservation,
                      },
                    }
                  : {}),
              },
              nowIso: nowCheckIso,
            });
            return { freezeEpoch, frozenAtIso, reblockAtIso: nowCheckIso, outboxDedupKey };
          };
          // M4-G2 (MF-10 / R16-01 / R17-01): Detect open unexpired human question INSIDE the SAME project lifecycle lock;
          // commit Project freeze cycle + durable requeue outbox FIRST, then perform Hub requeue after commit!
          const openQForClaim = api.db
            .prepare(
              `select id from run_questions
               where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
               limit 1`,
            )
            .get(job.runId, nowCheckIso);
          if (openQForClaim || wfRow.pause_reason === 'awaiting_human_answer') {
            const canonicalResIdQ = `wres:${job.id}:a${job.attempt}:inv1`;
            const hasProjResQ = Boolean(
              api.db
                .prepare('select 1 from run_budget_reservations where id = ? and run_id = ? limit 1')
                .get(canonicalResIdQ, job.runId),
            );
            const cycleQ = anchorFreezeAndEnqueueRequeueInTx(hasProjResQ);
            return {
              allowed: false as const,
              pendingRequeue: {
                freezeEpoch: cycleQ.freezeEpoch,
                frozenAtIso: cycleQ.frozenAtIso,
                reblockAtIso: cycleQ.reblockAtIso,
                outboxDedupKey: cycleQ.outboxDedupKey,
                hasActiveProjectReservation: hasProjResQ,
                requeuedError: new TekonDomainError(
                  'RUN_AWAITING_HUMAN_ANSWER',
                  `RUN_AWAITING_HUMAN_ANSWER: 运行 '${job.runId}' 存在未回答的人类提问，任务已安全回退排队并冻结等待恢复。`,
                  409,
                ),
              },
            };
          }
          // R14-01 / R14-03 / R15-01 / R16-01 / R17-01 / R18-03: Whenever Run is in a recoverable pause
          // (`user_pause_active = 1`, engine job on non-running Run, active freeze cycle for non-handoff jobs,
          // OR any sibling node has persisted `paused / confirm_checkpoint`) and `/poll` raced ahead of
          // freeze outbox delivery, commit Project freeze cycle + durable requeue outbox FIRST, then requeue in Hub!
          const hasSiblingConfirmCheckpoint = Boolean(
            api.db
              .prepare(
                `select 1 from nodes
                 where run_id = ? and id != ? and status = 'paused' and pause_reason = 'confirm_checkpoint'
                 limit 1`,
              )
              .get(job.runId, job.nodeId),
          );
          const allowHandoffClaimOnExternal =
            !hasSiblingConfirmCheckpoint &&
            job.jobKind === 'handoff_claim' &&
            wfRow.status === 'paused' &&
            wfRow.pause_reason === 'awaiting_external' &&
            Number(wfRow.user_pause_active ?? 0) !== 1;
          const blockedByRecoverablePause =
            hasSiblingConfirmCheckpoint ||
            (!allowHandoffClaimOnExternal &&
              (wfRow.user_pause_active === 1 ||
                (job.managedBy === 'engine' && wfRow.status !== 'running') ||
                (wfRow.status === 'paused' && Boolean(wfRow.queue_freeze_since_at))));
          if (blockedByRecoverablePause) {
            const canonicalResIdP = `wres:${job.id}:a${job.attempt}:inv1`;
            const hasProjResP = Boolean(
              api.db
                .prepare('select 1 from run_budget_reservations where id = ? and run_id = ? limit 1')
                .get(canonicalResIdP, job.runId),
            );
            const cycleP = anchorFreezeAndEnqueueRequeueInTx(hasProjResP);
            return {
              allowed: false as const,
              pendingRequeue: {
                freezeEpoch: cycleP.freezeEpoch,
                frozenAtIso: cycleP.frozenAtIso,
                reblockAtIso: cycleP.reblockAtIso,
                outboxDedupKey: cycleP.outboxDedupKey,
                hasActiveProjectReservation: hasProjResP,
                requeuedError: new TekonDomainError(
                  'RUN_PAUSED_REQUEUED',
                  `RUN_PAUSED_REQUEUED: 运行 '${job.runId}' 当前处于暂停冻结态 (${hasSiblingConfirmCheckpoint ? 'confirm_checkpoint' : `${wfRow.status}/${wfRow.pause_reason ?? 'user_pause'}`})，任务已安全回退排队并冻结等待恢复。`,
                  409,
                ),
              },
            };
          }
          if (
            job.managedBy === 'engine' &&
            job.expectedRunExecutionEpoch !== null &&
            Number(wfRow.run_execution_epoch) !== job.expectedRunExecutionEpoch
          ) {
            throw new Error(
              `RUN_EXECUTION_EPOCH_STALE: 引擎任务执行代次 (${job.expectedRunExecutionEpoch}) 与项目当前 epoch (${wfRow.run_execution_epoch}) 不一致，拒绝下发。`,
            );
          }
          const nodeRow = api.db
            .prepare(
              `select id, status, workspace, is_merge_node, attempt_generation, pending_writeback_job_id,
                      active_owner_kind, active_owner_id, active_worker_job_id
               from nodes where id = ? and run_id = ?`,
            )
            .get(job.nodeId, job.runId) as
            | {
                id: string;
                status: string;
                workspace: string | null;
                is_merge_node: number | null;
                attempt_generation: number;
                pending_writeback_job_id: string | null;
                active_owner_kind: string | null;
                active_owner_id: string | null;
                active_worker_job_id: string | null;
              }
            | undefined;
          if (!nodeRow) {
            throw new Error(`NODE_NOT_FOUND: 运行 '${job.runId}' 下不存在节点 '${job.nodeId}'，拒绝下发远端任务。`);
          }
          if (nodeRow.status === 'passed' || nodeRow.status === 'skipped' || nodeRow.status === 'failed') {
            throw new Error(
              `NODE_TERMINAL: 节点 '${job.nodeId}' 已处于终态 (${nodeRow.status})，拒绝下发过期远端任务。`,
            );
          }
          if (nodeRow.pending_writeback_job_id !== null) {
            throw new Error(
              `WRITEBACK_LOCK_CONFLICT: 节点 '${job.nodeId}' 正在执行远端回写锁定 (${nodeRow.pending_writeback_job_id})，拒绝重复下发。`,
            );
          }
          // Enforce Run-level maxHubConcurrency & bidirectional merge/in-place exclusivity across all execution kinds! (MF-08)
          const maxConcClaim = Math.max(1, getHubSettings(hubDb).maxHubConcurrency ?? 1);
          const otherActiveNodes = api.db
            .prepare(
              `select id, workspace, is_merge_node from nodes
               where run_id = ? and id != ?
                 and (
                   status = 'running'
                   or active_owner_kind in ('local_engine', 'remote_engine', 'external_handoff', 'manual_worker')
                   or active_worker_job_id is not null
                 )`,
            )
            .all(job.runId, job.nodeId) as Array<{
            id: string;
            workspace: string | null;
            is_merge_node: number | null;
          }>;
          const selfIsExclusive =
            Number(nodeRow.is_merge_node ?? 0) === 1 || nodeRow.workspace === 'in-place';
          const otherHasExclusive = otherActiveNodes.some(
            (n) => Number(n.is_merge_node ?? 0) === 1 || n.workspace === 'in-place',
          );
          if ((selfIsExclusive && otherActiveNodes.length > 0) || otherHasExclusive) {
            throw new Error(
              `RUN_EXCLUSIVE_EXECUTION_CONFLICT: 运行 '${job.runId}' 存在独占节点（merge 或 in-place）正在执行或排队，拒绝并发认领。`,
            );
          }
          const activeOtherRemoteClaim = Number(
            (
              hubDb
                .prepare(
                  `select count(*) as cnt from hub_worker_jobs
                   where project_id = ? and run_id = ? and status in ('leased', 'running') and id != ?`,
                )
                .get(job.projectId, job.runId, job.id) as { cnt: number } | undefined
            )?.cnt ?? 0,
          );
          const occupiedOtherSlots = Math.max(otherActiveNodes.length, activeOtherRemoteClaim);
          if (occupiedOtherSlots >= maxConcClaim) {
            throw new Error(
              `RUN_CONCURRENCY_LIMIT_REACHED: 运行 '${job.runId}' 当前活跃或占位执行数 (${occupiedOtherSlots}) 已达上限 (${maxConcClaim})，暂不可认领。`,
            );
          }
          if (
            job.managedBy === 'engine' &&
            (nodeRow.active_owner_kind !== 'remote_engine' || nodeRow.active_worker_job_id !== job.id)
          ) {
            throw new Error(
              `NODE_OWNERSHIP_CONFLICT: 引擎任务 '${job.id}' 不再持有节点 '${job.nodeId}' 所有权，拒绝下发。`,
            );
          }
          if (
            job.managedBy === 'manual' &&
            job.jobKind === 'node_exec' &&
            nodeRow.active_owner_kind !== null &&
            !(nodeRow.active_owner_kind === 'manual_worker' && nodeRow.active_owner_id === job.id)
          ) {
            throw new Error(
              `NODE_OWNERSHIP_CONFLICT: 节点 '${job.nodeId}' 当前由 '${nodeRow.active_owner_kind}' 独占，拒绝下发手工任务。`,
            );
          }
          if (
            job.writebackAttemptGeneration == null ||
            Number(nodeRow.attempt_generation) !== job.writebackAttemptGeneration
          ) {
            throw new Error(
              `WRITEBACK_STALE_GENERATION: 节点 '${job.nodeId}' 执行代次已变更或缺失冻结代次，拒绝下发过期远端任务。`,
            );
          }
          if (job.jobKind === 'handoff_claim') {
            if (!job.requestId) {
              throw new Error('HANDOFF_JOB_INVALID: 交接任务缺少 requestId，拒绝下发。');
            }
            assertHandoffOfferEligibleInTx(api.db, {
              runId: job.runId,
              nodeId: job.nodeId,
              requestId: job.requestId,
              attemptGeneration: job.writebackAttemptGeneration,
              handoffToken: job.internalHandoffToken,
              jobId: job.id,
              nowIso: nowCheckIso,
            });
          }
          const snapForClaim = getRunBudgetSnapshot(api.db, job.runId);
          // M4-G2 (MF-10): Reuse existing active project reservation on re-claim after question unfreeze
          // when executed === 0 && reservation_state === 2 (never double-reserve!).
          const canonicalResId = `wres:${job.id}:a${job.attempt}:inv1`;
          const existingActiveRes = api.db
            .prepare(
              `select id from run_budget_reservations
               where id = ? and run_id = ? and kind = 'worker_job'
                 and worker_job_id = ? and worker_attempt = ? and invocation_id = 'inv1'
               limit 1`,
            )
            .get(canonicalResId, job.runId, job.id, job.attempt) as { id: string } | undefined;
          const attForRes = readWorkerJobAttempt(hubDb, job.id, job.attempt);
          if (
            existingActiveRes &&
            attForRes &&
            Number(attForRes.executed ?? 0) === 0 &&
            Number(attForRes.reservation_state ?? 0) === 2
          ) {
            return {
              allowed: true as const,
              reservationId: existingActiveRes.id,
              usage: snapForClaim!.usage,
              newlyTripped: false,
            };
          }
          return reserveRunBudgetSlot(api.db, {
            reservationId: `wres:${job.id}:a${job.attempt}:inv1`,
            runId: job.runId,
            kind: 'worker_job',
            workerJobId: job.id,
            workerAttempt: job.attempt,
            invocationId: 'inv1',
            attemptUnits: 1,
            fanoutSlots: 1,
            maxCallTokens: isTrustedMock ? 100 : null,
            maxCallCostUsd: isTrustedMock ? 0.0001 : null,
            driver: effectiveDriver,
            model: effectiveModel,
          });
        });
        const txResult = checkAndReserve.immediate();
        // R16-01 / R17-01 / R18-02: Project DB TX has now DURABLY COMMITTED `freeze_epoch` + `queue_freeze_since_at`
        // + durable `requeueTarget` outbox row. ONLY NOW execute Hub requeue!
        // If Hub requeue fails transiently (e.g. SQLITE_BUSY) or CAS misses while still leased, NEVER mark the
        // outbox completed and NEVER surface a raw error that `/poll` would misclassify as `policy_denied`!
        if (!txResult.allowed && 'pendingRequeue' in txResult) {
          let requeueConfirmed = !job.leaseId || !job.assignedWorkerId;
          if (job.leaseId && job.assignedWorkerId) {
            try {
              const pollReblockCandidates = collectFreezeEpochReblockCandidates(
                api.db,
                job.runId,
                txResult.pendingRequeue.freezeEpoch,
                txResult.pendingRequeue.reblockAtIso,
              );
              const reqRes = requeueUnstartedLeasedJobForQuestionInTx(hubDb, {
                jobId: job.id,
                attempt: job.attempt,
                leaseId: job.leaseId,
                workerId: job.assignedWorkerId,
                freezeEpoch: txResult.pendingRequeue.freezeEpoch,
                hasActiveProjectReservation: txResult.pendingRequeue.hasActiveProjectReservation,
                frozenAtIso: txResult.pendingRequeue.frozenAtIso,
                reblockAtIso: txResult.pendingRequeue.reblockAtIso,
                reblockCandidatesIso: pollReblockCandidates,
              });
              if (reqRes.requeued) {
                requeueConfirmed = true;
              } else {
                const postJob = hubDb
                  .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ? and attempt = ?')
                  .get(job.id, job.attempt) as
                  | { status: string; queue_ttl_remaining_ms: number | null }
                  | undefined;
                requeueConfirmed = Boolean(
                  postJob && postJob.status === 'queued' && postJob.queue_ttl_remaining_ms !== null,
                );
              }
            } catch (requeueErr) {
              // Transient Hub error AFTER Project durable requeue outbox committed: leave outbox pending
              // for automatic flush recovery and return the recoverable requeue error cleanly!
              const errIso = new Date().toISOString();
              const errText = (requeueErr instanceof Error ? requeueErr.message : String(requeueErr)).slice(0, 500);
              try {
                api.db
                  .prepare(
                    `update orchestrator_post_commit_outbox
                     set attempts = attempts + 1, last_error = ?, updated_at = ?
                     where dedup_key = ? and completed_at is null`,
                  )
                  .run(errText, errIso, txResult.pendingRequeue.outboxDedupKey);
              } catch {
                // ignore secondary update error
              }
              requeueConfirmed = false;
            }
          }
          if (requeueConfirmed) {
            const doneRequeueIso = new Date().toISOString();
            api.db
              .prepare(
                `update orchestrator_post_commit_outbox
                 set completed_at = coalesce(completed_at, ?), attempts = attempts + 1, last_error = null, updated_at = ?
                 where dedup_key = ? and completed_at is null`,
              )
              .run(doneRequeueIso, doneRequeueIso, txResult.pendingRequeue.outboxDedupKey);
          }
          return {
            allowed: false as const,
            requeuedError: txResult.pendingRequeue.requeuedError,
          };
        }
        return txResult;
      });
      if (!res.allowed) {
        if ('requeuedError' in res) {
          throw res.requeuedError;
        }
        if (res.newlyTripped) {
          await emitRemoteBudgetTrippedNotification(job.projectId, api, job.runId);
        }
        throw new Error(`RUN_BUDGET_EXCEEDED: ${res.trip.reason}`);
      }
    },

    async settleRemoteBudgetOnComplete(
      job: WorkerJobRecord,
      _result: Record<string, unknown> | undefined,
      _status: 'completed' | 'failed',
    ): Promise<void> {
      if (job.payload.standaloneManual === true) return;
      // Release manual_worker ownership when a project-bound manual job finishes cleanly
      if (job.managedBy === 'manual' && job.jobKind === 'node_exec') {
        try {
          const pApi = await resolveInitializedProjectApi(job.projectId);
          pApi.db
            .prepare(
              `update nodes set active_owner_kind = null, active_owner_id = null, updated_at = ?
               where id = ? and run_id = ? and active_owner_kind = 'manual_worker' and active_owner_id = ?`,
            )
            .run(new Date().toISOString(), job.nodeId, job.runId, job.id);
        } catch {
          // non-fatal
        }
      }
      // Durable settlement row was already written atomically inside completeWorkerJob tx;
      // flush it now (and any retries happen automatically via startup/periodic outbox flush)!
      await flushPendingBudgetOutboxInternal(10);
    },

    async landWorkerWritebackAndComplete(input: {
      job: WorkerJobRecord;
      workerId: string;
      principalId: string;
      leaseId: string;
      executionToken?: string | null;
      result: Record<string, unknown>;
    }): Promise<{ job: WorkerJobRecord; reconciled?: boolean }> {
      const { job, workerId, principalId, leaseId, executionToken, result } = input;
      const wbRaw =
        result.writeback && typeof result.writeback === 'object' && !Array.isArray(result.writeback)
          ? (result.writeback as Record<string, unknown>)
          : null;

      const auditWritebackRejected = (stage: string, err: unknown) => {
        const rawMsg = err instanceof Error ? err.message : String(err);
        appendHubAuditEvent(hubDb, {
          type: 'hub.worker.writeback_rejected',
          principalId,
          principalKind: 'worker',
          projectId: job.projectId,
          surface: 'worker',
          payload: {
            jobId: job.id,
            runId: job.runId,
            nodeId: job.nodeId,
            attempt: job.attempt,
            stage,
            reason: redactSecrets(rawMsg).content.slice(0, 300),
          },
        });
      };

      if (job.writebackWriteScopeCorrupted) {
        const err = new Error('WRITEBACK_SCOPE_CORRUPTED: 任务冻结写域损坏，拒绝回写落地。');
        auditWritebackRejected('pre_fact1_scope', err);
        throw err;
      }

      if (!job.writebackRequired) {
        if (wbRaw) {
          const err = new Error(
            'WRITEBACK_READONLY_FORBIDDEN: 只读或未授权回写的任务禁止提交 result.writeback。',
          );
          auditWritebackRejected('pre_fact1_readonly', err);
          throw err;
        }
        throw new Error('WRITEBACK_NOT_REQUIRED');
      }
      if (!wbRaw) {
        const err = new Error(
          'WRITEBACK_MISSING: 该可写任务必须携带 result.writeback（mode: bundle 或 no_changes）。',
        );
        auditWritebackRejected('pre_fact1_missing', err);
        throw err;
      }

      const mode = wbRaw.mode;
      const baseCommit =
        typeof wbRaw.baseCommit === 'string' ? wbRaw.baseCommit.trim().toLowerCase() : '';
      const expectedBase = (job.writebackSourceCommit ?? '').toLowerCase();
      if (!expectedBase || baseCommit !== expectedBase) {
        const err = new Error(
          `WRITEBACK_BASE_MISMATCH: 回写基线 (${baseCommit || 'none'}) 与任务冻结 sourceCommit (${expectedBase || 'none'}) 不一致。`,
        );
        auditWritebackRejected('pre_fact1_base_mismatch', err);
        throw err;
      }

      if (mode === 'no_changes') {
        let handoffDone = false;
        if (job.jobKind === 'handoff_claim') {
          const summaryStr = typeof result.summary === 'string' ? result.summary.trim() : '';
          const docStr = typeof result.documentContent === 'string' ? result.documentContent : undefined;
          const verifiedArtifacts = verifyWorkerJobArtifactRefs(hubDb, job, result.artifactIds);
          const evidencePairs = verifiedArtifacts.filter(({ record }) => record.kind !== 'git_bundle');
          // Pre-validate secrets & evidence sizes BEFORE markWorkerJobHandoffCommitPending!
          try {
            prevalidateHandoffSubmission({
              summary: summaryStr,
              documentContent: docStr,
              evidenceBuffers: evidencePairs.map(({ record, bytes }) => ({
                title: record.filename,
                filename: record.filename,
                buffer: bytes,
              })),
            });
          } catch (preErr) {
            auditWritebackRejected('pre_fact1_no_changes_handoff', preErr);
            throw preErr;
          }
          const { job: pendingJob, commitKey } = markWorkerJobHandoffCommitPending(hubDb, {
            jobId: job.id,
            workerId,
            principalId,
            leaseId,
            result,
            leaseTtlMs: 30_000,
          });
          // Use the EXACT frozen normalized summary & documentContent from pendingJob so initial submit & replay match!
          const frozenPayload = pendingJob.handoffCommitResultJson
            ? (JSON.parse(pendingJob.handoffCommitResultJson) as Record<string, unknown>)
            : {};
          const frozenSummary =
            typeof frozenPayload.summary === 'string' && frozenPayload.summary.trim()
              ? frozenPayload.summary.trim()
              : summaryStr;
          const frozenDoc =
            typeof frozenPayload.documentContent === 'string'
              ? frozenPayload.documentContent
              : docStr;
          const handoffToken = pendingJob.internalHandoffToken ?? '';
          if (!pendingJob.requestId || !handoffToken || !frozenSummary) {
            throw new Error('HANDOFF_JOB_INVALID: 交接任务缺少必需的 requestId/token/summary。');
          }
          const evidenceFiles = evidencePairs.map(({ record, bytes }) => ({
            title: record.filename,
            filename: record.filename,
            mimeType: record.mimeType,
            base64: bytes.toString('base64'),
          }));
          const api = await resolveProjectApi(pendingJob.projectId);
          try {
            await api.handoff.submit({
              runId: pendingJob.runId,
              requestId: pendingJob.requestId,
              handoffToken,
              idempotencyKey: commitKey || `wjob:${pendingJob.id}:attempt:${pendingJob.attempt}`,
              summary: frozenSummary,
              documentContent: frozenDoc,
              executorIdentity:
                typeof frozenPayload.executorIdentity === 'string' && frozenPayload.executorIdentity.trim()
                  ? frozenPayload.executorIdentity.trim()
                  : `worker:${workerId}`,
              evidenceFiles,
            });
            handoffDone = true;
          } catch (hoNoChangesErr) {
            // Reconcile 3-state handoff outcome & converge rejected no_changes handoff cleanly! (C5-MF-19)
            const recNc = await reconcileWorkerJobHandoffInternal(pendingJob);
            if (recNc.outcome === 'committed') {
              return { job: recNc.job, reconciled: true };
            }
            if (recNc.outcome === 'not_committed') {
              const failNc = completeWorkerJob(hubDb, {
                jobId: job.id,
                workerId,
                principalId,
                leaseId,
                executionToken,
                status: 'failed',
                errorMessage: `P1-A 交接校验拒绝: ${hoNoChangesErr instanceof Error ? hoNoChangesErr.message : String(hoNoChangesErr)}`,
                rejectPendingHandoffCommitKey: commitKey,
              });
              return { job: failNc };
            }
            throw hoNoChangesErr;
          }
        }
        const done = completeWorkerJob(hubDb, {
          jobId: job.id,
          workerId,
          principalId,
          leaseId,
          executionToken,
          status: 'completed',
          result,
          allowHandoffCommitted: handoffDone,
        });
        return { job: done };
      }

      if (mode !== 'bundle') {
        const err = new Error(`WRITEBACK_BUNDLE_INVALID: 不支持的回写模式 '${String(mode)}'。`);
        auditWritebackRejected('pre_fact1_mode', err);
        throw err;
      }

      const bundleArtifactId =
        typeof wbRaw.artifactId === 'string' ? wbRaw.artifactId.trim() : '';
      if (!bundleArtifactId) {
        const err = new Error('WRITEBACK_BUNDLE_INVALID: bundle 模式必须提供 artifactId。');
        auditWritebackRejected('pre_fact1_missing_artifact', err);
        throw err;
      }
      // Reject any malformed non-object descriptor declaration (keep `undefined` when omitted so optional legacy calls succeed!)
      let claimedDesc: Partial<ArtifactDescriptor> | undefined = undefined;
      if (wbRaw.descriptor !== undefined) {
        if (
          wbRaw.descriptor === null ||
          typeof wbRaw.descriptor !== 'object' ||
          Array.isArray(wbRaw.descriptor)
        ) {
          const err = new Error(
            'ARTIFACT_DESCRIPTOR_MISMATCH: 回写描述符格式非法（必须为对象），已拒收。',
          );
          auditWritebackRejected('pre_fact1_descriptor', err);
          throw err;
        }
        claimedDesc = wbRaw.descriptor as Partial<ArtifactDescriptor>;
      }
      let verifiedArt: ReturnType<typeof verifyWritebackBundleArtifact>;
      try {
        verifiedArt = verifyWritebackBundleArtifact(
          hubDb,
          job,
          bundleArtifactId,
          claimedDesc,
        );
      } catch (artErr) {
        auditWritebackRejected('pre_fact1_descriptor', artErr);
        throw artErr;
      }

      // Always verify registered project identity & git fingerprint via resolveProjectApi FIRST!
      const projectApi = await resolveProjectApi(job.projectId);
      const repoRoot = projectApi.projectRoot;
      if (!isGitRepoDir(repoRoot)) {
        throw new Error('PROJECT_UNAVAILABLE: 项目未绑定有效本地 Git 仓库，无法回写。');
      }
      const targetBranch = resolveWritebackBranchName(job);
      const targetRef = `refs/heads/${targetBranch}`;
      const isStandalone = job.payload.standaloneManual === true;
      const summary = typeof result.summary === 'string' ? result.summary.trim() : '';
      const documentContent =
        typeof result.documentContent === 'string' ? result.documentContent : undefined;
      const handoffCommitKey = `wjob:${job.id}:attempt:${job.attempt}`;

      // Pre-validate handoff submission (secret scan on summary/document + evidence size limits)
      // BEFORE Fact 1 & BEFORE any Git write so rejected secrets NEVER enter crash recovery!
      const verifiedEvidencePairs = verifyWorkerJobArtifactRefs(hubDb, job, result.artifactIds)
        .filter(({ record }) => record.kind !== 'git_bundle');
      const verifiedEvidenceIds = verifiedEvidencePairs.map(({ record }) => record.id);
      if (job.jobKind === 'handoff_claim' && job.requestId) {
        try {
          prevalidateHandoffSubmission({
            summary,
            documentContent,
            evidenceBuffers: verifiedEvidencePairs.map(({ record, bytes }) => ({
              title: record.filename,
              filename: record.filename,
              buffer: bytes,
            })),
          });
        } catch (hoValErr) {
          auditWritebackRejected('pre_fact1_handoff', hoValErr);
          throw hoValErr;
        }
      }

      // Step 1: Isolated verification BEFORE Fact 1 so Hub persists server-authoritative non-zero `tipOid`!
      let verifiedBundle: Awaited<ReturnType<typeof verifyIncrementalBundleInIsolation>>;
      try {
        verifiedBundle = await verifyIncrementalBundleInIsolation({
          repoPath: repoRoot,
          bundlePath: verifiedArt.record.storagePath,
          expectedSha256: verifiedArt.record.sha256,
          expectedBaseCommit: expectedBase,
          allowedWriteScopes: job.writebackWriteScope ?? undefined,
        });
      } catch (isoErr) {
        auditWritebackRejected('pre_fact1_isolated_verify', isoErr);
        throw isoErr;
      }

      try {
        if (
          typeof wbRaw.headCommit === 'string' &&
          wbRaw.headCommit.trim() &&
          wbRaw.headCommit.trim().toLowerCase() !== verifiedBundle.tipOid.toLowerCase()
        ) {
          const mismatchErr = new Error(
            `WRITEBACK_BUNDLE_INVALID: 声明的 headCommit (${wbRaw.headCommit}) 与 Bundle 实际 tip (${verifiedBundle.tipOid}) 不一致。`,
          );
          auditWritebackRejected('pre_fact1_head_mismatch', mismatchErr);
          throw mismatchErr;
        }

        const oldOid =
          (await readGitRefOid(repoRoot, targetRef)) ??
          '0000000000000000000000000000000000000000';

        // Reject ambiguous oldOid === tipOid unless already proven committed by this exact job!
        if (oldOid === verifiedBundle.tipOid) {
          const err = new Error(
            `WRITEBACK_REF_CONFLICT: 目标分支 '${targetBranch}' 已指向提交 ${verifiedBundle.tipOid.slice(0, 8)}，无法建立无歧义回写意图。`,
          );
          auditWritebackRejected('pre_fact1_same_oid', err);
          throw err;
        }

        // Fact 1: Persist Hub writeback pending intent with SERVER-VERIFIED `tipOid` AND FULL
        // whitelisted/sanitized canonical result + usage + descriptor metadata for BOTH node_exec and handoff_claim (R4-04 / R4-07)!
        const canonicalPreResult = sanitizeWorkerCompletionResult(result) ?? { summary };
        const persistedHandoffPayload = {
          summary: typeof canonicalPreResult.summary === 'string' ? canonicalPreResult.summary : summary,
          ...(typeof canonicalPreResult.documentContent === 'string'
            ? { documentContent: canonicalPreResult.documentContent }
            : {}),
          ...(typeof canonicalPreResult.executorIdentity === 'string'
            ? { executorIdentity: canonicalPreResult.executorIdentity }
            : {}),
          ...(canonicalPreResult.usage ? { usage: canonicalPreResult.usage } : {}),
          canonicalResult: canonicalPreResult,
          artifactId: bundleArtifactId,
          artifactSizeBytes: verifiedArt.record.sizeBytes,
          commitCount: verifiedBundle.commitCount,
          changedPaths: verifiedBundle.changedPaths,
          ...(job.jobKind === 'handoff_claim' && job.requestId
            ? {
                evidenceArtifactIds: verifiedEvidenceIds,
                handoffCommitKey,
              }
            : {}),
        };
        const pendingAfterFact1 = markWorkerJobWritebackPending(hubDb, {
          jobId: job.id,
          workerId,
          principalId,
          leaseId,
          targetRef,
          oldOid,
          newOid: verifiedBundle.tipOid,
          artifactSha256: verifiedArt.record.sha256,
          handoffPayload: persistedHandoffPayload,
          leaseTtlMs: 120_000,
        });

        // Project Lock (between Fact 1 and Fact 2) INSIDE withProjectLifecycleLock (closes B-MF-31 / C-MF-20!)
        if (!isStandalone) {
          try {
            await withProjectLifecycleLock(repoRoot, async () => {
              acquireRemoteWritebackLock(projectApi.db, {
                runId: job.runId,
                nodeId: job.nodeId,
                attemptGeneration: job.writebackAttemptGeneration ?? 1,
                jobId: job.id,
                expectedRunExecutionEpoch: job.expectedRunExecutionEpoch,
                managedBy: job.managedBy,
                handoffRequestId: job.jobKind === 'handoff_claim' ? job.requestId : null,
                handoffToken: job.jobKind === 'handoff_claim' ? job.internalHandoffToken : null,
              });
            });
          } catch (lockErr) {
            const rolled = markWorkerJobWritebackRolledBack(hubDb, {
              jobId: job.id,
              expectedAttempt: job.attempt,
              targetStatus: 'failed',
              errorMessage: lockErr instanceof Error ? lockErr.message : String(lockErr),
            });
            if (rolled) {
              auditWritebackRejected('fact2_lock', lockErr);
            }
            throw lockErr;
          }
        }

        // Fact 2: Layer A zero-gap Git ref landing with full oldOid + newOid + lease + intent + Project pause/quarantine re-check inside OS lock! (Closes B-MF-31 / C-MF-20!)
        let landed: Awaited<ReturnType<typeof landVerifiedIncrementalBundle>>;
        try {
          landed = await landVerifiedIncrementalBundle(verifiedBundle, {
            repoPath: repoRoot,
            targetBranch,
            expectedOldOid: oldOid,
            assertStillAuthorized: (info) => {
              const cur = getWorkerJob(hubDb, job.id);
              const now = new Date().toISOString();
              if (
                !cur ||
                cur.attempt !== job.attempt ||
                cur.leaseId !== leaseId ||
                cur.writebackCommitState !== 'pending' ||
                cur.writebackTargetRef !== info.targetRef ||
                cur.writebackOldOid !== info.oldOid ||
                cur.writebackNewOid !== info.newOid ||
                !cur.leaseExpiresAt ||
                cur.leaseExpiresAt <= now
              ) {
                throw new Error(
                  'WORKER_LEASE_LOST: 回写提交前任务租约、意图或授权已失效，中止 Git 落地。',
                );
              }
              if (!isStandalone) {
                // Once `acquireRemoteWritebackLock` committed `pending_writeback_job_id === job.id`,
                // writeback is in the non-interruptible phase: only reject if cancelled/quarantined or lock lost! (C4-MF-23)
                const wfLive = projectApi.db
                  .prepare(
                    `select status, quarantine_reason
                     from workflow_instances where id = ?`,
                  )
                  .get(job.runId) as
                  | {
                      status: string;
                      quarantine_reason: string | null;
                    }
                  | undefined;
                const nodeLockLive = projectApi.db
                  .prepare(
                    `select pending_writeback_job_id from nodes where id = ? and run_id = ?`,
                  )
                  .get(job.nodeId, job.runId) as { pending_writeback_job_id: string | null } | undefined;
                if (
                  !wfLive ||
                  wfLive.status === 'cancelled' ||
                  wfLive.status === 'passed' ||
                  wfLive.status === 'failed' ||
                  wfLive.quarantine_reason !== null ||
                  nodeLockLive?.pending_writeback_job_id !== job.id
                ) {
                  throw new Error(
                    'WRITEBACK_RUN_CANCELLED_OR_LOCK_LOST: 回写提交前项目运行已取消/隔离或节点回写锁已丢失，中止 Git 落地。',
                  );
                }
              }
            },
          });
        } catch (landErr) {
          const errMsg = landErr instanceof Error ? landErr.message : String(landErr);
          if (errMsg.startsWith('WRITEBACK_COMMIT_OUTCOME_UNKNOWN')) {
            // Outcome unknown: Git may have succeeded; record pending-reconcile audit (NEVER `writeback_rejected`!)
            appendHubAuditEvent(hubDb, {
              type: 'hub.worker.writeback_outcome_unknown',
              principalId,
              principalKind: 'worker',
              projectId: job.projectId,
              surface: 'worker',
              payload: {
                jobId: job.id,
                runId: job.runId,
                nodeId: job.nodeId,
                attempt: job.attempt,
                reason: redactSecrets(errMsg).content.slice(0, 300),
              },
            });
          } else {
            const rolled = markWorkerJobWritebackRolledBack(hubDb, {
              jobId: job.id,
              expectedAttempt: job.attempt,
              targetStatus: 'failed',
              errorMessage: errMsg,
            });
            if (rolled) {
              auditWritebackRejected('fact2_land', landErr);
            }
            if (!isStandalone) {
              try {
                releaseRemoteWritebackLock(projectApi.db, {
                  runId: job.runId,
                  nodeId: job.nodeId,
                  jobId: job.id,
                });
              } catch {
                // ignore
              }
            }
          }
          throw landErr;
        }

        // Fact 3: Consume the EXACT persisted Fact 1 payload so normal & crash-recovery paths are 100% identical!
        if (!isStandalone) {
          if (job.jobKind === 'handoff_claim' && job.requestId) {
            const handoffToken = job.internalHandoffToken ?? '';
            if (!handoffToken) {
              throw new Error('HANDOFF_TOKEN_MISSING: Hub 缺少该交接任务的内部令牌。');
            }
            const authoritativeHo = pendingAfterFact1.writebackHandoffPayloadJson
              ? (JSON.parse(pendingAfterFact1.writebackHandoffPayloadJson) as {
                  summary: string;
                  documentContent?: string;
                  handoffCommitKey?: string;
                  evidenceArtifactIds?: string[];
                })
              : {
                  summary,
                  documentContent,
                  handoffCommitKey,
                  evidenceArtifactIds: verifiedEvidenceIds,
                };
            const authEvidencePairs = verifyWorkerJobArtifactRefs(
              hubDb,
              job,
              authoritativeHo.evidenceArtifactIds ?? [],
            ).filter(({ record }) => record.kind !== 'git_bundle');
            const evidenceFiles = authEvidencePairs.map(({ record, bytes }) => ({
              title: record.filename,
              filename: record.filename,
              mimeType: record.mimeType,
              base64: bytes.toString('base64'),
            }));
            await projectApi.handoff.submit({
              runId: job.runId,
              requestId: job.requestId,
              handoffToken,
              idempotencyKey: authoritativeHo.handoffCommitKey || handoffCommitKey,
              summary: authoritativeHo.summary,
              documentContent: authoritativeHo.documentContent,
              executorIdentity:
                typeof canonicalPreResult.executorIdentity === 'string' &&
                canonicalPreResult.executorIdentity.trim()
                  ? canonicalPreResult.executorIdentity.trim()
                  : `worker:${workerId}`,
              evidenceFiles,
              writebackCommit: {
                jobId: job.id,
                branchName: targetBranch,
                baseCommitSha: expectedBase,
                headCommitSha: landed.newOid,
                attemptGeneration: job.writebackAttemptGeneration ?? 1,
              },
            });
          } else {
            commitRemoteNodeWritebackAndHandoff(projectApi.db, {
              runId: job.runId,
              nodeId: job.nodeId,
              branchName: targetBranch,
              baseCommitSha: expectedBase,
              headCommitSha: landed.newOid,
              attemptGeneration: job.writebackAttemptGeneration ?? 1,
              jobId: job.id,
              handoff: null,
            });
          }
          const recorded = markWorkerJobWritebackProjectRecorded(hubDb, job.id, job.attempt);
          if (!recorded) {
            throw new Error(
              `WRITEBACK_PROJECT_RECORD_CAS_FAILED: 无法将任务 '${job.id}' 标记为 project_recorded，中止进入 Fact 4。`,
            );
          }
        }

        // Fact 4: Converge Hub Worker Job to `completed` + `writeback_commit_state = 'landed'`
        // using the EXACT SAME canonical result builder as crash recovery!
        const finalResult = buildCanonicalWritebackCompletionResult({
          baseResult: canonicalPreResult,
          artifactId: bundleArtifactId,
          artifactSha256: verifiedArt.record.sha256,
          artifactSizeBytes: verifiedArt.record.sizeBytes,
          baseCommit: expectedBase,
          headCommit: landed.newOid,
          branch: targetBranch,
          ref: landed.landedRef,
          commitCount: landed.commitCount,
          changedPaths: landed.changedPaths,
        });
        const completed = completeWorkerJob(hubDb, {
          jobId: job.id,
          workerId,
          principalId,
          leaseId,
          executionToken,
          status: 'completed',
          result: finalResult,
          allowWritebackCommitted: true,
          allowHandoffCommitted: job.jobKind === 'handoff_claim',
        });
        return { job: completed };
      } finally {
        verifiedBundle.cleanup();
      }
    },

    async submitWorkerHandoffBeforeComplete(
      job: WorkerJobRecord,
      result: Record<string, unknown>,
      commitKey?: string,
    ): Promise<void> {
      // P1-10 + P1-11: Strictly reject unbound handoff_claim, validate ALL referenced artifacts
      // (ownership, size, SHA-256, limits), and submit to P1-A with persisted deterministic idempotencyKey
      // BEFORE marking the Worker Job `completed`!
      if (job.jobKind !== 'handoff_claim') {
        return;
      }
      if (!job.requestId || !job.requestId.trim()) {
        throw new Error('HANDOFF_JOB_INVALID: handoff_claim 任务缺少绑定的 requestId，拒绝直接完成。');
      }
      const handoffToken = job.internalHandoffToken ?? '';
      if (!handoffToken) {
        throw new Error('HANDOFF_TOKEN_MISSING: Hub 缺少该交接任务的内部令牌，无法回传 P1-A。');
      }
      const summary = typeof result.summary === 'string' ? result.summary.trim() : '';
      if (!summary) {
        throw new Error('WORKER_RESULT_INVALID: Worker 回传结果必须包含非空 summary。');
      }

      const verifiedArtifacts = verifyWorkerJobArtifactRefs(hubDb, job, result.artifactIds);
      // Explicitly exclude git_bundle artifacts from EvidenceStore handoff evidence!
      const evidenceFiles = verifiedArtifacts
        .filter(({ record }) => record.kind !== 'git_bundle')
        .map(({ record, bytes }) => ({
          title: record.filename,
          filename: record.filename,
          mimeType: record.mimeType,
          base64: bytes.toString('base64'),
        }));

      const api = await resolveProjectApi(job.projectId);
      await api.handoff.submit({
        runId: job.runId,
        requestId: job.requestId,
        handoffToken,
        idempotencyKey: commitKey || job.handoffCommitKey || `wjob:${job.id}:attempt:${job.attempt}`,
        summary,
        documentContent:
          typeof result.documentContent === 'string' ? result.documentContent : undefined,
        executorIdentity:
          typeof result.executorIdentity === 'string' && result.executorIdentity.trim()
            ? result.executorIdentity.trim()
            : `worker:${job.assignedWorkerId ?? 'remote'}`,
        evidenceFiles,
      });
    },

    async close(): Promise<void> {
      hubClosed = true;
      clearInterval(workerLeaseSweeper);
      for (const unsub of busUnsubs.splice(0)) {
        try {
          unsub();
        } catch {
          // ignore
        }
      }
      await orchestratorWakeup.waitForAllIdle();
      await runLarkOp(async () => {
        activeLarkHandlers = null;
        await larkAdapter?.stop().catch(() => {});
      });
      for (const principalId of [...activeSseByPrincipal.keys()]) {
        closePrincipalStreams(principalId);
      }
      await Promise.allSettled([...projectApis.values()].map((a) => a.close()));
      projectApis.clear();
      hubDb.markClosed();
      hubDb.close();
    },
  };
}
