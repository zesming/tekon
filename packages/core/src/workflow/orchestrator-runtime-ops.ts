import { randomUUID } from 'node:crypto';

import { appendAuditEventTxn } from '../audit/logger.js';
import {
  withOrchestratorAuthLock,
  withProjectLifecycleLock,
  type TekonDatabase,
} from '../db/connection.js';
import { getProjectWorkspaceDbId } from '../db/migrations.js';
import type { WriteQueue } from '../db/write-queue.js';
import { appendHubAuditEvent } from '../hub/hub-db.js';
import type { HubPrincipal } from '../hub/principal-store.js';
import type { NodePlacement, WorkflowPauseReason, WorkflowStatus } from '../types/domain.js';
import {
  isJobBoundToWorkspace,
  verifyAllJobAttemptsBudgetSettledReadOnly,
} from '../worker/worker-budget-accounting.js';
import { listAllWorkerJobsForRun } from '../worker/worker-jobs.js';
import { listHubWorkers } from '../worker/worker-registry.js';
import { TekonDomainError } from './errors.js';
import {
  automaticFallbackDrivers,
  evaluateBlueprintRiskEnvelope,
  toLogicalBlueprintNodeId,
  type EnvelopeNodeSpec,
  type PersistedNodeProtectionInfo,
  type RiskEnvelopeViolation,
} from './risk-envelope.js';
import {
  assertOrchestratorAuthorizedForOpenHandleSync,
  assertValidOrchestratorIdempotencyKey,
  collectFreezeEpochReblockCandidates,
  computeOrchestratorPayloadHash,
  computeRemoteStopObservation,
  enqueueOrchestratorOutboxInTx,
  flushOrchestratorPostCommitOutbox,
  orchestratorSoftPlacementSchema,
  readAuthoritativeNodeDiagnosticSync,
  type OrchestratorCommandType,
  type OrchestratorSoftPlacement,
  type RemoteStopObservation,
  type RunQuestionView,
} from './orchestrator-commands.js';
import { classifyDiagnosticCodeForOrchestrator } from './orchestrator-failure-policy.js';
import type { PlacementHubBridge } from './placement-dispatcher.js';
import {
  getRunBudgetSnapshot,
  reserveRunBudgetSlot,
  settleRunBudgetEvent,
} from './run-budget.js';
import { areWriteScopesDisjoint } from './write-scope.js';

function commandTypeToTargetPath(commandType: OrchestratorCommandType): string {
  switch (commandType) {
    case 'query_status':
      return 'orchestrator.queryStatus';
    case 'propose_blueprint':
      return 'orchestrator.proposeBlueprint';
    case 'revise_blueprint':
      return 'orchestrator.reviseBlueprint';
    case 'retry_node':
      return 'orchestrator.retryNode';
    case 'reassign_node':
      return 'orchestrator.reassignNode';
    case 'pause_run':
      return 'orchestrator.pauseRun';
    case 'cancel_run':
      return 'orchestrator.cancelRun';
    case 'ask_human':
      return 'orchestrator.askHuman';
  }
}

export interface OrchestratorCommandExecContext {
  principal: HubPrincipal;
  projectId: string;
  surface: string;
  hubDb: TekonDatabase;
  userHome?: string;
  systemActor: HubPrincipal;
}

export interface OrchestratorLiveObservation {
  remoteStopObservation: RemoteStopObservation;
  inFlightRemoteJobs: number;
}

export interface OrchestratorCommandResultBase {
  commandId: string;
  commandType: OrchestratorCommandType;
  runId: string;
  decisionVersion: number;
  replayed: boolean;
  liveObservation: OrchestratorLiveObservation;
}

export interface OrchestratorRuntimeHooks {
  db: TekonDatabase;
  writeQueue: WriteQueue;
  repoPath: string;
  placementHubBridge?: PlacementHubBridge;
  getMaxHubConcurrency: () => number;
  deriveRunDecisionFactsInTx: (
    runId: string,
    options?: { allowRecoverFromFailedForHumanGate?: boolean },
  ) => {
    status: WorkflowStatus;
    pauseReason: WorkflowPauseReason | null;
    focusNodeId: string | null;
  };
  recordBlueprintVersionSync: (input: {
    runId: string;
    source: 'orchestrator_propose' | 'orchestrator_revise' | 'orchestrator_auto_revise';
    blueprint: { summary?: string; nodes: Array<Record<string, unknown>> };
    note?: string;
  }) => number;
  resolveBlueprintNodesForEnvelope: (
    runId: string,
    blueprint: { summary?: string; nodes: Array<Record<string, unknown> & { id: string; roleId: string }> },
  ) => Promise<{
    blockers: Array<{ message: string }>;
    envelopeNodes: EnvelopeNodeSpec[];
    verifiedWorkerJobs: Set<string>;
    prepared: unknown[];
  }>;
  applyPreparedNodesPreservingProtectedSync: (
    runId: string,
    prepared: unknown[],
    now: string,
    existing: RevisionNode[],
  ) => { preservedIds: string[]; replacedIds: string[]; removedIds: string[] };
  listAvailableRoleIds: () => Set<string>;
  validateBlueprintInput: (raw: unknown) => {
    summary?: string;
    nodes: Array<Record<string, unknown> & { id: string; roleId: string }>;
  };
  isRunActiveInProcess: (runId: string) => boolean;
  abortPlanningForProposal: (runId: string) => Promise<void>;
  signalPauseActiveRun: (runId: string) => void;
  abortAndKillActiveRun: (runId: string) => Promise<void>;
  wakeRunExecution: (runId: string) => void;
  emitSessionStatus: (runId: string, payload: Record<string, unknown>) => Promise<void>;
  detectTaskExecutorInTx: (runId: string) => 'workbench' | 'legacy' | null;
}

function assertOrchestratorAuthorizedAndBound(input: {
  hubDb: TekonDatabase;
  projDb: TekonDatabase;
  repoPath: string;
  principal: HubPrincipal;
  projectId: string;
}): void {
  assertOrchestratorAuthorizedForOpenHandleSync({
    hubDb: input.hubDb,
    projDb: input.projDb,
    openRepoPath: input.repoPath,
    principal: input.principal,
    projectId: input.projectId,
  });
}

function buildLiveObservation(
  hubDb: TekonDatabase,
  projDb: TekonDatabase,
  projectId: string,
  runId: string,
): OrchestratorLiveObservation {
  const wsId = getProjectWorkspaceDbId(projDb);
  const stopObs = computeRemoteStopObservation(hubDb, {
    projectId,
    workspaceDbId: wsId,
    runId,
  });
  const inFlightRemoteJobs = stopObs.jobs.filter(
    (j) => j.status === 'queued' || j.status === 'leased' || j.status === 'running',
  ).length;
  return {
    remoteStopObservation: stopObs.observation,
    inFlightRemoteJobs,
  };
}

type TxAdjudicationOutcome<TResponse extends Record<string, unknown>> =
  | {
      kind: 'accepted';
      commandId: string;
      decisionVersion: number;
      responseBody: TResponse;
      auditPayload: Record<string, unknown>;
      extraOutbox?: Array<{
        dedupKey: string;
        actionKind: 'cancel_remote_jobs' | 'freeze_queued_jobs' | 'unfreeze_queued_jobs';
        payload: Record<string, unknown>;
      }>;
      postCommit?: () => Promise<void> | void;
    }
  | {
      kind: 'rejected';
      code: string;
      status: number;
      message: string;
      auditPayload?: Record<string, unknown>;
    };

async function runAdjudicatedOrchestratorCommand<
  TPrecheck,
  TResponse extends Record<string, unknown>,
>(
  hooks: OrchestratorRuntimeHooks,
  ctx: OrchestratorCommandExecContext,
  spec: {
    commandType: Exclude<OrchestratorCommandType, 'query_status'>;
    runId: string;
    idempotencyKey: string;
    canonicalPayload: Record<string, unknown>;
    expectedDecisionVersion?: number | null;
    expectedAttemptGeneration?: number | null;
    precheck?: () => Promise<TPrecheck>;
    adjudicateInTx: (input: {
      commandId: string;
      nowIso: string;
      precheck: TPrecheck;
    }) => TxAdjudicationOutcome<TResponse>;
  },
): Promise<TResponse & OrchestratorCommandResultBase> {
  const idempotencyKey = assertValidOrchestratorIdempotencyKey(spec.idempotencyKey);
  const payloadSha256 = computeOrchestratorPayloadHash(spec.canonicalPayload);
  const targetPath = commandTypeToTargetPath(spec.commandType);

  const checkLedgerInTx = (
    nowIso: string,
  ):
    | { kind: 'miss' }
    | { kind: 'replayed'; commandId: string; acceptedResponse: Record<string, unknown> }
    | { kind: 'conflict'; commandId: string; message: string; runExists: boolean } => {
    const existing = hooks.db
      .prepare(
        `select command_id, payload_sha256, accepted_response_json
         from orchestrator_command_ledger
         where principal_id = ? and project_id = ? and command_type = ? and idempotency_key = ?`,
      )
      .get(ctx.principal.id, ctx.projectId, spec.commandType, idempotencyKey) as
      | {
          command_id: string;
          payload_sha256: string;
          accepted_response_json: string;
        }
      | undefined;
    if (!existing) return { kind: 'miss' };

    if (existing.payload_sha256 === payloadSha256) {
      const replayEventId = `orep_${randomUUID()}`;
      appendAuditEventTxn(hooks.db, {
        runId: spec.runId,
        type: 'orchestrator.command.replayed',
        principalId: ctx.principal.id,
        principalKind: ctx.principal.kind,
        payload: {
          replayEventId,
          commandId: existing.command_id,
          commandType: spec.commandType,
          idempotencyKey,
        },
      });
      enqueueOrchestratorOutboxInTx(hooks.db, {
        dedupKey: `orch_replay:${replayEventId}`,
        commandId: existing.command_id,
        runId: spec.runId,
        actionKind: 'hub_audit_mirror',
        payload: {
          type: 'hub.orchestrator.command_replayed',
          principalId: ctx.principal.id,
          principalKind: ctx.principal.kind,
          surface: ctx.surface,
          auditPayload: {
            targetPath,
            replayEventId,
            commandId: existing.command_id,
            commandType: spec.commandType,
            runId: spec.runId,
            idempotencyKey,
          },
        },
        nowIso,
      });
      return {
        kind: 'replayed',
        commandId: existing.command_id,
        acceptedResponse: JSON.parse(existing.accepted_response_json) as Record<string, unknown>,
      };
    }

    const rejId = `orej_${randomUUID()}`;
    const msg = `IDEMPOTENCY_CONFLICT: 幂等键 '${idempotencyKey}' 已被不同请求载荷占用，拒绝复用。`;
    const runExists = Boolean(
      hooks.db.prepare('select 1 from workflow_instances where id = ?').get(spec.runId),
    );
    if (runExists) {
      appendAuditEventTxn(hooks.db, {
        runId: spec.runId,
        type: 'orchestrator.command.rejected',
        principalId: ctx.principal.id,
        principalKind: ctx.principal.kind,
        payload: {
          commandId: rejId,
          originalCommandId: existing.command_id,
          commandType: spec.commandType,
          idempotencyKey,
          reasonCode: 'IDEMPOTENCY_CONFLICT',
        },
      });
      enqueueOrchestratorOutboxInTx(hooks.db, {
        dedupKey: `orch_rej:${rejId}`,
        commandId: rejId,
        runId: spec.runId,
        actionKind: 'hub_audit_mirror',
        payload: {
          type: 'hub.orchestrator.command_rejected',
          principalId: ctx.principal.id,
          principalKind: ctx.principal.kind,
          surface: ctx.surface,
          auditPayload: {
            targetPath,
            commandId: rejId,
            originalCommandId: existing.command_id,
            commandType: spec.commandType,
            runId: spec.runId,
            idempotencyKey,
            reasonCode: 'IDEMPOTENCY_CONFLICT',
          },
        },
        nowIso,
      });
    }
    return { kind: 'conflict', commandId: rejId, message: msg, runExists };
  };

  let postCommitToRun: (() => Promise<void> | void) | undefined;
  let finalError: TekonDomainError | null = null;
  let finalResult: (TResponse & OrchestratorCommandResultBase) | null = null;
  let outboxCommandIdToFlush: string | undefined;

  await withProjectLifecycleLock(hooks.repoPath, async () => {
    const assertAuthorizedOrAuditDenial = () => {
      try {
        assertOrchestratorAuthorizedAndBound({
          hubDb: ctx.hubDb,
          projDb: hooks.db,
          repoPath: hooks.repoPath,
          principal: ctx.principal,
          projectId: ctx.projectId,
        });
      } catch (err) {
        const code = err instanceof TekonDomainError ? err.code : 'PROJECT_REBOUND_OR_REMOVED';
        const msg = err instanceof Error ? err.message : String(err);
        const httpStatus = err instanceof TekonDomainError ? err.httpStatus : 409;
        appendHubAuditEvent(ctx.hubDb, {
          type: 'hub.orchestrator.denied',
          principalId: ctx.principal.id,
          principalKind: ctx.principal.kind,
          projectId: ctx.projectId,
          surface: ctx.surface,
          payload: {
            targetPath,
            commandType: spec.commandType,
            runId: spec.runId,
            idempotencyKey,
            reasonCode: code,
            message: msg,
          },
        });
        throw new TekonDomainError(code, msg, httpStatus, undefined, { alreadyAudited: true });
      }
    };

    // Step 2: Strict lock order: Layer 1 -> Layer 2 (withOrchestratorAuthLock) -> Layer 3 (writeQueue -> Project TX)
    const firstCheck = await withOrchestratorAuthLock(
      ctx.userHome,
      () =>
        hooks.writeQueue.enqueue(() => {
          assertAuthorizedOrAuditDenial();
          return hooks.db.transaction(() => checkLedgerInTx(new Date().toISOString())).immediate();
        }),
      { hubDbPath: ctx.hubDb.filenamePath },
    );

    if (firstCheck.kind === 'replayed') {
      outboxCommandIdToFlush = firstCheck.commandId;
      flushOrchestratorPostCommitOutbox(hooks.db, ctx.hubDb, {
        projectId: ctx.projectId,
        systemActor: ctx.systemActor,
        commandId: firstCheck.commandId,
      });
      const liveObservation = buildLiveObservation(
        ctx.hubDb,
        hooks.db,
        ctx.projectId,
        spec.runId,
      );
      finalResult = {
        ...(firstCheck.acceptedResponse as TResponse & OrchestratorCommandResultBase),
        replayed: true,
        liveObservation,
      };
      return;
    }
    if (firstCheck.kind === 'conflict') {
      if (firstCheck.runExists) {
        flushOrchestratorPostCommitOutbox(hooks.db, ctx.hubDb, {
          projectId: ctx.projectId,
          systemActor: ctx.systemActor,
          commandId: firstCheck.commandId,
        });
      } else {
        appendHubAuditEvent(ctx.hubDb, {
          type: 'hub.orchestrator.command_rejected',
          principalId: ctx.principal.id,
          principalKind: ctx.principal.kind,
          projectId: ctx.projectId,
          surface: ctx.surface,
          dedupKey: `orch_rej:${firstCheck.commandId}`,
          payload: {
            targetPath,
            commandId: firstCheck.commandId,
            commandType: spec.commandType,
            runId: spec.runId,
            idempotencyKey,
            reasonCode: 'IDEMPOTENCY_CONFLICT',
          },
        });
      }
      finalError = new TekonDomainError('IDEMPOTENCY_CONFLICT', firstCheck.message, 409, undefined, {
        alreadyAudited: true,
      });
      return;
    }

    // Step 3: Ledger MISS -> release Layer 2 (keeping Layer 1), run async cross-DB prechecks
    const precheckResult = spec.precheck ? await spec.precheck() : (undefined as TPrecheck);

    // Step 4: Re-acquire Layer 2 -> Layer 3 (writeQueue -> Project TX), re-check auth & ledger!
    const txOutcome = await withOrchestratorAuthLock(
      ctx.userHome,
      () =>
        hooks.writeQueue.enqueue(() => {
          assertAuthorizedOrAuditDenial();
          return hooks.db
            .transaction(() => {
              const nowIso = new Date().toISOString();
              const recheck = checkLedgerInTx(nowIso);
              if (recheck.kind === 'replayed') {
                return {
                  phase: 'replayed' as const,
                  commandId: recheck.commandId,
                  acceptedResponse: recheck.acceptedResponse,
                };
              }
              if (recheck.kind === 'conflict') {
                return {
                  phase: 'rejected' as const,
                  commandId: recheck.commandId,
                  code: 'IDEMPOTENCY_CONFLICT',
                  status: 409,
                  message: recheck.message,
                  runExists: recheck.runExists,
                  alreadyAudited: recheck.runExists,
                };
              }

              const commandId = `ocmd_${randomUUID()}`;
              const runRow = hooks.db
                .prepare('select id from workflow_instances where id = ?')
                .get(spec.runId) as { id: string } | undefined;
              if (!runRow) {
                return {
                  phase: 'rejected' as const,
                  commandId,
                  code: 'TASK_NOT_FOUND',
                  status: 404,
                  message: `TASK_NOT_FOUND: 任务 '${spec.runId}' 不存在。`,
                  runExists: false,
                  alreadyAudited: false,
                };
              }
              const execKind = hooks.detectTaskExecutorInTx(spec.runId);
              if (execKind !== 'workbench') {
                appendAuditEventTxn(hooks.db, {
                  runId: spec.runId,
                  type: 'orchestrator.command.rejected',
                  principalId: ctx.principal.id,
                  principalKind: ctx.principal.kind,
                  payload: {
                    commandId,
                    commandType: spec.commandType,
                    idempotencyKey,
                    reasonCode: 'LEGACY_TASK_READONLY',
                  },
                });
                enqueueOrchestratorOutboxInTx(hooks.db, {
                  dedupKey: `orch_rej:${commandId}`,
                  commandId,
                  runId: spec.runId,
                  actionKind: 'hub_audit_mirror',
                  payload: {
                    type: 'hub.orchestrator.command_rejected',
                    principalId: ctx.principal.id,
                    principalKind: ctx.principal.kind,
                    surface: ctx.surface,
                    auditPayload: {
                      targetPath,
                      commandId,
                      commandType: spec.commandType,
                      runId: spec.runId,
                      idempotencyKey,
                      reasonCode: 'LEGACY_TASK_READONLY',
                    },
                  },
                  nowIso,
                });
                return {
                  phase: 'rejected' as const,
                  commandId,
                  code: 'LEGACY_TASK_READONLY',
                  status: 409,
                  message: 'LEGACY_TASK_READONLY: 旧版执行器创建的任务不可通过主控命令修改。',
                  runExists: true,
                  alreadyAudited: true,
                };
              }

              const adjudicated = spec.adjudicateInTx({
                commandId,
                nowIso,
                precheck: precheckResult,
              });
              if (adjudicated.kind === 'rejected') {
                appendAuditEventTxn(hooks.db, {
                  runId: spec.runId,
                  type: 'orchestrator.command.rejected',
                  principalId: ctx.principal.id,
                  principalKind: ctx.principal.kind,
                  payload: {
                    commandId,
                    commandType: spec.commandType,
                    idempotencyKey,
                    reasonCode: adjudicated.code,
                    ...(adjudicated.auditPayload ?? {}),
                  },
                });
                enqueueOrchestratorOutboxInTx(hooks.db, {
                  dedupKey: `orch_rej:${commandId}`,
                  commandId,
                  runId: spec.runId,
                  actionKind: 'hub_audit_mirror',
                  payload: {
                    type: 'hub.orchestrator.command_rejected',
                    principalId: ctx.principal.id,
                    principalKind: ctx.principal.kind,
                    surface: ctx.surface,
                    auditPayload: {
                      targetPath,
                      commandId,
                      commandType: spec.commandType,
                      runId: spec.runId,
                      idempotencyKey,
                      reasonCode: adjudicated.code,
                      ...(adjudicated.auditPayload ?? {}),
                    },
                  },
                  nowIso,
                });
                return {
                  phase: 'rejected' as const,
                  commandId,
                  code: adjudicated.code,
                  status: adjudicated.status,
                  message: adjudicated.message,
                  runExists: true,
                  alreadyAudited: true,
                };
              }

              const immutableAccepted = {
                commandId: adjudicated.commandId,
                commandType: spec.commandType,
                runId: spec.runId,
                decisionVersion: adjudicated.decisionVersion,
                ...adjudicated.responseBody,
              };
              hooks.db
                .prepare(
                  `insert into orchestrator_command_ledger (
                     principal_id, project_id, command_type, idempotency_key,
                     command_id, run_id, payload_sha256,
                     expected_decision_version, expected_attempt_generation,
                     resulting_decision_version, accepted_response_json, created_at
                   ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                  ctx.principal.id,
                  ctx.projectId,
                  spec.commandType,
                  idempotencyKey,
                  adjudicated.commandId,
                  spec.runId,
                  payloadSha256,
                  spec.expectedDecisionVersion ?? null,
                  spec.expectedAttemptGeneration ?? null,
                  adjudicated.decisionVersion,
                  JSON.stringify(immutableAccepted),
                  nowIso,
                );
              appendAuditEventTxn(hooks.db, {
                runId: spec.runId,
                type: 'orchestrator.command.accepted',
                principalId: ctx.principal.id,
                principalKind: ctx.principal.kind,
                payload: {
                  commandId: adjudicated.commandId,
                  commandType: spec.commandType,
                  idempotencyKey,
                  resultingDecisionVersion: adjudicated.decisionVersion,
                  ...adjudicated.auditPayload,
                },
              });
              enqueueOrchestratorOutboxInTx(hooks.db, {
                dedupKey: `orch_cmd:${adjudicated.commandId}`,
                commandId: adjudicated.commandId,
                runId: spec.runId,
                actionKind: 'hub_audit_mirror',
                payload: {
                  type: 'hub.orchestrator.command_accepted',
                  principalId: ctx.principal.id,
                  principalKind: ctx.principal.kind,
                  surface: ctx.surface,
                  auditPayload: {
                    targetPath,
                    commandId: adjudicated.commandId,
                    commandType: spec.commandType,
                    runId: spec.runId,
                    idempotencyKey,
                    resultingDecisionVersion: adjudicated.decisionVersion,
                    ...adjudicated.auditPayload,
                  },
                },
                nowIso,
              });
              for (const extra of adjudicated.extraOutbox ?? []) {
                enqueueOrchestratorOutboxInTx(hooks.db, {
                  dedupKey: extra.dedupKey,
                  commandId: adjudicated.commandId,
                  runId: spec.runId,
                  actionKind: extra.actionKind,
                  payload: extra.payload,
                  nowIso,
                });
              }
              return {
                phase: 'accepted' as const,
                commandId: adjudicated.commandId,
                immutableAccepted,
                postCommit: adjudicated.postCommit,
              };
            })
            .immediate();
        }),
      { hubDbPath: ctx.hubDb.filenamePath },
    );

    if (txOutcome.phase === 'replayed') {
      outboxCommandIdToFlush = txOutcome.commandId;
      flushOrchestratorPostCommitOutbox(hooks.db, ctx.hubDb, {
        projectId: ctx.projectId,
        systemActor: ctx.systemActor,
        commandId: txOutcome.commandId,
      });
      const liveObservation = buildLiveObservation(
        ctx.hubDb,
        hooks.db,
        ctx.projectId,
        spec.runId,
      );
      finalResult = {
        ...(txOutcome.acceptedResponse as TResponse & OrchestratorCommandResultBase),
        replayed: true,
        liveObservation,
      };
      return;
    }

    if (txOutcome.phase === 'rejected') {
      if (txOutcome.runExists) {
        flushOrchestratorPostCommitOutbox(hooks.db, ctx.hubDb, {
          projectId: ctx.projectId,
          systemActor: ctx.systemActor,
          commandId: txOutcome.commandId,
        });
      } else {
        appendHubAuditEvent(ctx.hubDb, {
          type: 'hub.orchestrator.command_rejected',
          principalId: ctx.principal.id,
          principalKind: ctx.principal.kind,
          projectId: ctx.projectId,
          surface: ctx.surface,
          dedupKey: `orch_rej:${txOutcome.commandId}`,
          payload: {
            targetPath,
            commandId: txOutcome.commandId,
            commandType: spec.commandType,
            runId: spec.runId,
            idempotencyKey,
            reasonCode: txOutcome.code,
          },
        });
      }
      finalError = new TekonDomainError(txOutcome.code, txOutcome.message, txOutcome.status, undefined, {
        alreadyAudited: true,
      });
      return;
    }

    // Accepted: flush outbox right away (still under Layer 1 so remote cancel/freeze lands cleanly)
    outboxCommandIdToFlush = txOutcome.commandId;
    flushOrchestratorPostCommitOutbox(hooks.db, ctx.hubDb, {
      projectId: ctx.projectId,
      systemActor: ctx.systemActor,
      commandId: txOutcome.commandId,
    });
    postCommitToRun = txOutcome.postCommit;
    const liveObservation = buildLiveObservation(
      ctx.hubDb,
      hooks.db,
      ctx.projectId,
      spec.runId,
    );
    finalResult = {
      ...(txOutcome.immutableAccepted as TResponse & OrchestratorCommandResultBase),
      replayed: false,
      liveObservation,
    };
  });

  if (finalError) {
    throw finalError;
  }
  if (postCommitToRun) {
    await postCommitToRun();
  }
  void outboxCommandIdToFlush;
  // Refresh liveObservation AFTER post-commit local actions (e.g. abort/kill)
  const freshObs = buildLiveObservation(ctx.hubDb, hooks.db, ctx.projectId, spec.runId);
  return {
    ...finalResult!,
    liveObservation: freshObs,
  };
}

export async function executeOrchestratorProposeBlueprint(
  hooks: OrchestratorRuntimeHooks,
  ctx: OrchestratorCommandExecContext,
  input: {
    runId: string;
    idempotencyKey: string;
    expectedDecisionVersion: number;
    blueprint: unknown;
    note?: string;
  },
) {
  const validatedBp = hooks.validateBlueprintInput(input.blueprint);
  const seenIds = new Set<string>();
  for (const n of validatedBp.nodes) {
    if (seenIds.has(n.id)) {
      throw new TekonDomainError(
        'BLUEPRINT_DUPLICATE_NODE_ID',
        `BLUEPRINT_DUPLICATE_NODE_ID: 蓝图节点 ID '${n.id}' 重复。`,
        400,
      );
    }
    seenIds.add(n.id);
  }

  return runAdjudicatedOrchestratorCommand(hooks, ctx, {
    commandType: 'propose_blueprint',
    runId: input.runId,
    idempotencyKey: input.idempotencyKey,
    expectedDecisionVersion: input.expectedDecisionVersion,
    canonicalPayload: {
      projectId: ctx.projectId,
      runId: input.runId,
      commandType: 'propose_blueprint',
      expectedDecisionVersion: input.expectedDecisionVersion,
      blueprint: validatedBp,
      note: input.note ?? null,
    },
    adjudicateInTx: ({ commandId, nowIso }) => {
      const availableRoles = hooks.listAvailableRoleIds();
      for (const n of validatedBp.nodes) {
        if (!availableRoles.has(n.roleId)) {
          return {
            kind: 'rejected',
            code: 'INVALID_ROLE',
            status: 400,
            message: `INVALID_ROLE: 蓝图节点 '${n.id}' 引用了不存在的角色 '${n.roleId}'。`,
          };
        }
      }
      const wf = hooks.db
        .prepare(
          `select mode, status, pause_reason, blueprint_status, decision_version,
                  planning_generation, budget_stop_active, quarantine_reason
           from workflow_instances where id = ?`,
        )
        .get(input.runId) as
        | {
            mode: string | null;
            status: WorkflowStatus;
            pause_reason: WorkflowPauseReason | null;
            blueprint_status: string | null;
            decision_version: number;
            planning_generation: number | null;
            budget_stop_active: number | null;
            quarantine_reason: string | null;
          }
        | undefined;
      if (!wf) {
        return { kind: 'rejected', code: 'TASK_NOT_FOUND', status: 404, message: 'TASK_NOT_FOUND' };
      }
      if (wf.mode !== 'dynamic') {
        return {
          kind: 'rejected',
          code: 'BLUEPRINT_NOT_DYNAMIC',
          status: 409,
          message: 'BLUEPRINT_NOT_DYNAMIC: 仅动态规划模式支持提议蓝图。',
        };
      }
      if (wf.blueprint_status === 'locked') {
        return {
          kind: 'rejected',
          code: 'BLUEPRINT_ALREADY_LOCKED',
          status: 409,
          message: 'BLUEPRINT_ALREADY_LOCKED: 蓝图已确认锁定，不允许通过 proposeBlueprint 修改。',
        };
      }
      if (wf.status === 'passed' || wf.status === 'cancelled' || (wf.status === 'failed' && wf.blueprint_status !== 'failed')) {
        return {
          kind: 'rejected',
          code: 'TASK_TERMINAL',
          status: 409,
          message: `TASK_TERMINAL: 任务处于终态 '${wf.status}'，拒绝提议蓝图。`,
        };
      }
      if (Number(wf.budget_stop_active ?? 0) === 1 || wf.pause_reason === 'budget_exceeded') {
        return {
          kind: 'rejected',
          code: 'RUN_BUDGET_EXCEEDED',
          status: 409,
          message: 'RUN_BUDGET_EXCEEDED: 任务处于预算熔断状态，需人工处理后再规划。',
        };
      }
      if (wf.quarantine_reason !== null) {
        return {
          kind: 'rejected',
          code: 'RUN_QUARANTINED',
          status: 409,
          message: 'RUN_QUARANTINED: 任务处于隔离状态，禁止主控写入蓝图。',
        };
      }
      if (wf.decision_version !== input.expectedDecisionVersion) {
        return {
          kind: 'rejected',
          code: 'CHECKPOINT_STALE',
          status: 409,
          message: `CHECKPOINT_STALE: 决策版本已变更（期望 v${input.expectedDecisionVersion}，当前 v${wf.decision_version}）。`,
        };
      }

      const nextVersion = wf.decision_version + 1;
      const nextPlanGen = Number(wf.planning_generation ?? 0) + 1;
      const bpVersion = hooks.recordBlueprintVersionSync({
        runId: input.runId,
        source: 'orchestrator_propose',
        blueprint: validatedBp,
        note: input.note,
      });
      hooks.db
        .prepare(
          `update workflow_instances
           set status = 'paused',
               pause_reason = 'blueprint_review',
               blueprint_status = 'review',
               blueprint_json = ?,
               blueprint_origin_principal_id = ?,
               blueprint_origin_source = 'orchestrator_propose',
               planning_generation = ?,
               decision_version = ?,
               paused_at = coalesce(paused_at, ?),
               updated_at = ?
           where id = ? and decision_version = ?`,
        )
        .run(
          JSON.stringify(validatedBp),
          ctx.principal.id,
          nextPlanGen,
          nextVersion,
          nowIso,
          nowIso,
          input.runId,
          wf.decision_version,
        );
      const derived = hooks.deriveRunDecisionFactsInTx(input.runId);
      hooks.db
        .prepare(
          `update workflow_instances set status = ?, pause_reason = ?, updated_at = ? where id = ?`,
        )
        .run(derived.status, derived.pauseReason, nowIso, input.runId);

      return {
        kind: 'accepted',
        commandId,
        decisionVersion: nextVersion,
        responseBody: {
          status: derived.status,
          pauseReason: derived.pauseReason,
          blueprintStatus: 'review',
          blueprintVersion: bpVersion,
          planningGeneration: nextPlanGen,
          nodeCount: validatedBp.nodes.length,
        },
        auditPayload: {
          blueprintVersion: bpVersion,
          planningGeneration: nextPlanGen,
          nodeCount: validatedBp.nodes.length,
          note: input.note ?? null,
        },
        postCommit: async () => {
          await hooks.abortPlanningForProposal(input.runId);
          await hooks.emitSessionStatus(input.runId, {
            runId: input.runId,
            status: derived.status,
            pauseReason: derived.pauseReason,
            blueprintStatus: 'review',
          });
        },
      };
    },
  });
}

interface RevisionNode extends PersistedNodeProtectionInfo {
  attemptGeneration: number;
  failure?: ReturnType<typeof classifyDiagnosticCodeForOrchestrator>;
  reassignment: boolean;
  unverifiedRemote: boolean;
}

export function readRevisionNodes(
  db: TekonDatabase,
  runId: string,
  candidates: EnvelopeNodeSpec[],
  verifiedWorkerJobs: Set<string>,
): RevisionNode[] {
  const rows = db
    .prepare(
      `select id, role, status, pause_reason, workspace, resolved_driver, write_scope_json,
            resolved_model, resolved_effort, requires_capabilities, is_merge_node,
            context_mode, doc_key, expected_doc, frozen_role_json,
            placement_json, dependencies, confirm_after, execution_target, fallback_policy,
            attempt_generation, active_owner_kind, active_worker_job_id, pending_writeback_job_id,
            manual_exit_isolation, exists (
              select 1 from local_invocation_leases l where l.run_id = nodes.run_id and l.node_id = nodes.id
              and l.exit_status in ('active','abort_signaled','unverified_isolated')
            ) as live_lease
     from nodes where run_id = ?`,
    )
    .all(runId) as Array<{
    id: string;
    role: string;
    status: string;
    pause_reason: string | null;
    workspace: EnvelopeNodeSpec['workspace'];
    resolved_driver: string | null;
    resolved_model: string | null;
    resolved_effort: string | null;
    requires_capabilities: string | null;
    context_mode: EnvelopeNodeSpec['contextMode'] | null;
    doc_key: string | null;
    expected_doc: string | null;
    frozen_role_json: string | null;
    is_merge_node: number;
    write_scope_json: string | null;
    placement_json: string | null;
    dependencies: string;
    confirm_after: number;
    execution_target: EnvelopeNodeSpec['executionTarget'];
    fallback_policy: EnvelopeNodeSpec['fallbackPolicy'] | null;
    attempt_generation: number;
    active_owner_kind: string | null;
    active_worker_job_id: string | null;
    pending_writeback_job_id: string | null;
    manual_exit_isolation: number;
    live_lease: number;
  }>;
  return rows.map((r) => {
    const logicalId = toLogicalBlueprintNodeId(runId, r.id);
    const active = Boolean(
      r.active_owner_kind ||
      r.active_worker_job_id ||
      r.pending_writeback_job_id ||
      r.manual_exit_isolation ||
      r.live_lease,
    );
    const failed =
      r.status === 'failed' || r.status === 'interrupted' || r.pause_reason === 'worker_attention';
    const diag =
      failed && !active ? readAuthoritativeNodeDiagnosticSync(db, runId, r.id, r.attempt_generation) : null;
    const candidate = candidates.find((n) => n.id === logicalId);
    const remoteTarget = candidate?.placement && candidate.placement.mode !== 'local';
    return {
      id: r.id,
      blueprintNodeId: logicalId,
      status: r.status,
      pauseReason: r.pause_reason,
      active,
      attemptGeneration: r.attempt_generation,
      failure: diag ? classifyDiagnosticCodeForOrchestrator(diag.diagnosticCode) : undefined,
      unverifiedRemote:
        diag?.placementKind === 'worker' &&
        (!diag.workerJobId || !verifiedWorkerJobs.has(diag.workerJobId)),
      reassignment: Boolean(diag && candidate && (diag.placementKind === 'worker' || remoteTarget)),
      persistedSpec: {
        roleId: r.role,
        workspace: r.workspace,
        driver: r.resolved_driver ?? '',
        model: r.resolved_model ?? undefined,
        effort: r.resolved_effort ?? undefined,
        requires: parseStringArray(r.requires_capabilities),
        contextMode: r.context_mode ?? undefined,
        docKey: r.doc_key ?? undefined,
        expectedDoc: r.expected_doc ?? undefined,
        fallbackDrivers: automaticFallbackDrivers(
          r.resolved_driver ?? '',
          r.fallback_policy ?? undefined,
          r.frozen_role_json ? JSON.parse(r.frozen_role_json).fallbacks : undefined,
        ),
        merge: Boolean(r.is_merge_node),
        writeScope: parseStringArray(r.write_scope_json),
        placement: r.placement_json ? JSON.parse(r.placement_json) : undefined,
        dependsOn: parseStringArray(r.dependencies).map((dep) => toLogicalBlueprintNodeId(runId, dep)),
        confirmAfter: Boolean(r.confirm_after),
        executionTarget: r.execution_target,
        fallbackPolicy: r.fallback_policy ?? undefined,
      },
    };
  });
}

export function billOrchestratorReassignment(
  db: TekonDatabase,
  runId: string,
  nodeId: string,
  nextGen: number,
  nowIso: string,
  commandId: string = randomUUID(),
) {
  const reservationId = `ores:${commandId}`;
  const units = { runId, reservationId, attemptUnits: 0, reassignmentUnits: 1, nowIso };
  const reserved = reserveRunBudgetSlot(db, { ...units, kind: 'orchestrator_reassign' });
  if (reserved.allowed) {
    settleRunBudgetEvent(db, {
      ...units,
      source: 'orchestrator_reassign',
      idempotencyKey: `orch_reassign:${runId}:${nodeId}:g${nextGen}`,
    });
  }
  return reserved;
}

export async function executeOrchestratorReviseBlueprint(
  hooks: OrchestratorRuntimeHooks,
  ctx: OrchestratorCommandExecContext,
  input: {
    runId: string;
    idempotencyKey: string;
    expectedDecisionVersion: number;
    blueprint: unknown;
    note?: string;
  },
) {
  const validatedBp = hooks.validateBlueprintInput(input.blueprint);
  const seenIds = new Set<string>();
  for (const n of validatedBp.nodes) {
    if (seenIds.has(n.id)) {
      throw new TekonDomainError(
        'BLUEPRINT_DUPLICATE_NODE_ID',
        `BLUEPRINT_DUPLICATE_NODE_ID: 蓝图节点 ID '${n.id}' 重复。`,
        400,
      );
    }
    seenIds.add(n.id);
  }

  type RevisePrecheck = Awaited<
    ReturnType<OrchestratorRuntimeHooks['resolveBlueprintNodesForEnvelope']>
  > | null;

  return runAdjudicatedOrchestratorCommand<
    RevisePrecheck,
    {
      status: string;
      pauseReason: string | null;
      blueprintStatus: string;
      blueprintVersion: number;
      nodeCount: number;
      appliedMode: 'auto_applied' | 'review_required';
      monotonic: boolean;
      envelopeViolations: RiskEnvelopeViolation[];
    }
  >(hooks, ctx, {
    commandType: 'revise_blueprint',
    runId: input.runId,
    idempotencyKey: input.idempotencyKey,
    expectedDecisionVersion: input.expectedDecisionVersion,
    canonicalPayload: {
      projectId: ctx.projectId,
      runId: input.runId,
      commandType: 'revise_blueprint',
      expectedDecisionVersion: input.expectedDecisionVersion,
      blueprint: validatedBp,
      note: input.note ?? null,
    },
    precheck: async () => {
      const runtimeRevision = hooks.db
        .prepare(
          `select 1 from workflow_instances where id = ? and mode = 'dynamic' and
         (blueprint_status = 'locked' or exists (
           select 1 from blueprint_versions where run_id = ? and source = 'confirmed'
         ))`,
        )
        .get(input.runId, input.runId);
      return runtimeRevision ? hooks.resolveBlueprintNodesForEnvelope(input.runId, validatedBp) : null;
    },
    adjudicateInTx: ({ commandId, nowIso, precheck }) => {
      const availableRoles = hooks.listAvailableRoleIds();
      for (const n of validatedBp.nodes) {
        if (!availableRoles.has(n.roleId)) {
          return {
            kind: 'rejected',
            code: 'INVALID_ROLE',
            status: 400,
            message: `INVALID_ROLE: 蓝图节点 '${n.id}' 引用了不存在的角色 '${n.roleId}'。`,
          };
        }
      }
      const wf = hooks.db
        .prepare(
          `select mode, status, pause_reason, blueprint_status, decision_version,
                  user_pause_active, budget_stop_active, quarantine_reason,
                  freeze_epoch, queue_freeze_since_at, merge_conflict_json
           from workflow_instances where id = ?`,
        )
        .get(input.runId) as
        | {
            mode: string | null;
            status: WorkflowStatus;
            pause_reason: WorkflowPauseReason | null;
            blueprint_status: string | null;
            decision_version: number;
            user_pause_active: number | null;
            budget_stop_active: number | null;
            quarantine_reason: string | null;
            merge_conflict_json: string | null;
            freeze_epoch: number | null;
            queue_freeze_since_at: string | null;
          }
        | undefined;
      if (!wf) {
        return { kind: 'rejected', code: 'TASK_NOT_FOUND', status: 404, message: 'TASK_NOT_FOUND' };
      }
      if (wf.mode !== 'dynamic') {
        return {
          kind: 'rejected',
          code: 'BLUEPRINT_NOT_DYNAMIC',
          status: 409,
          message: 'BLUEPRINT_NOT_DYNAMIC: 仅动态规划模式支持修订蓝图。',
        };
      }
      if (wf.status === 'passed' || wf.status === 'cancelled') {
        return {
          kind: 'rejected',
          code: 'TASK_TERMINAL',
          status: 409,
          message: `TASK_TERMINAL: 任务处于终态 '${wf.status}'，禁止修订蓝图。`,
        };
      }
      if (Number(wf.budget_stop_active ?? 0) === 1 || wf.pause_reason === 'budget_exceeded') {
        return {
          kind: 'rejected',
          code: 'RUN_BUDGET_EXCEEDED',
          status: 409,
          message: 'RUN_BUDGET_EXCEEDED: 任务处于预算熔断状态，禁止修订蓝图。',
        };
      }
      if (wf.quarantine_reason !== null) {
        return {
          kind: 'rejected',
          code: 'RUN_QUARANTINED',
          status: 409,
          message: 'RUN_QUARANTINED: 任务处于隔离状态，禁止修订蓝图。',
        };
      }
      if (wf.decision_version !== input.expectedDecisionVersion) {
        return {
          kind: 'rejected',
          code: 'CHECKPOINT_STALE',
          status: 409,
          message: `CHECKPOINT_STALE: 决策版本已变更（期望 v${input.expectedDecisionVersion}，当前 v${wf.decision_version}）。`,
        };
      }

      const reviewing =
        wf.status === 'paused' &&
        wf.pause_reason === 'blueprint_review' &&
        wf.blueprint_status === 'review';
      // Initial proposals have no approved envelope yet.
      if (reviewing && !precheck) {
        const nextVersion = wf.decision_version + 1;
        const bpVersion = hooks.recordBlueprintVersionSync({
          runId: input.runId,
          source: 'orchestrator_revise',
          blueprint: validatedBp,
          note: input.note,
        });
        hooks.db
          .prepare(
            `update workflow_instances
             set blueprint_json = ?,
                 blueprint_origin_principal_id = ?,
                 blueprint_origin_source = 'orchestrator_revise',
                 decision_version = ?,
                 updated_at = ?
             where id = ? and decision_version = ?`,
          )
          .run(
            JSON.stringify(validatedBp),
            ctx.principal.id,
            nextVersion,
            nowIso,
            input.runId,
            wf.decision_version,
          );

        return {
          kind: 'accepted',
          commandId,
          decisionVersion: nextVersion,
          responseBody: {
            status: 'paused',
            pauseReason: 'blueprint_review',
            blueprintStatus: 'review',
            blueprintVersion: bpVersion,
            nodeCount: validatedBp.nodes.length,
            appliedMode: 'review_required',
            monotonic: false,
            envelopeViolations: [],
          },
          auditPayload: {
            blueprintVersion: bpVersion,
            nodeCount: validatedBp.nodes.length,
            note: input.note ?? null,
            appliedMode: 'review_required',
          },
          postCommit: async () => {
            await hooks.emitSessionStatus(input.runId, {
              runId: input.runId,
              status: 'paused',
              pauseReason: 'blueprint_review',
              blueprintStatus: 'review',
            });
          },
        };
      }

      // Path B: M4-G3 Runtime replanning on an already-confirmed (`locked`) Run via Monotonic Risk Envelope
      if (!reviewing && wf.blueprint_status !== 'locked') {
        return {
          kind: 'rejected',
          code: 'BLUEPRINT_NOT_IN_REVIEW',
          status: 409,
          message:
            'BLUEPRINT_NOT_IN_REVIEW: 仅在 blueprint_review 审阅态或已确认 locked 动态任务上允许修订蓝图。',
        };
      }
      if (Number(wf.user_pause_active ?? 0) === 1 || wf.pause_reason === 'user_pause') {
        return {
          kind: 'rejected',
          code: 'RUN_USER_PAUSED',
          status: 409,
          message: 'RUN_USER_PAUSED: 任务处于人工暂停状态，禁止主控运行时重规划。',
        };
      }
      if (
        wf.pause_reason === 'merge_conflict' ||
        wf.merge_conflict_json !== null ||
        wf.pause_reason === 'awaiting_human_answer'
      ) {
        return {
          kind: 'rejected',
          code: 'RUN_BLOCKED_BY_HUMAN_GATE',
          status: 409,
          message: 'RUN_BLOCKED_BY_HUMAN_GATE: 请先解决合并冲突或回答待处理的问题。',
        };
      }
      if (!precheck) {
        return {
          kind: 'rejected',
          code: 'CHECKPOINT_STALE',
          status: 409,
          message: 'CHECKPOINT_STALE: 任务状态已变化，请刷新后重试修订蓝图。',
        };
      }
      if (precheck.blockers.length > 0) {
        return {
          kind: 'rejected',
          code: 'PREFLIGHT_BLOCKED',
          status: 400,
          message: `PREFLIGHT_BLOCKED: ${precheck.blockers.map((b) => b.message).join('；')}`,
        };
      }

      const { runId } = input;
      const existing = readRevisionNodes(
        hooks.db,
        runId,
        precheck.envelopeNodes,
        precheck.verifiedWorkerJobs,
      );
      // The effective capabilities were frozen when the human confirmed this exact version.
      const baseline = hooks.db
        .prepare(
          `select json_extract(payload, '$.envelopeNodes') as nodes from audit_events
         where run_id = ? and type = 'workbench.blueprint.confirmed'
           and json_extract(payload, '$.version') = (
             select max(version) from blueprint_versions where run_id = ? and source = 'confirmed'
           ) order by rowid desc limit 1`,
        )
        .get(runId, runId) as { nodes: string | null } | undefined;
      const { usage, limits, budgetStopActive } = getRunBudgetSnapshot(hooks.db, runId)!;
      const zones = new Map(listHubWorkers(ctx.hubDb).map((w) => [w.id, w.trustZone]));
      const { violations } = evaluateBlueprintRiskEnvelope({
        runId,
        baselineNodes: baseline?.nodes ? JSON.parse(baseline.nodes) : null,
        candidateNodes: precheck.envelopeNodes,
        persistedNodes: existing,
        resolveWorkerTrustZone: (id) => zones.get(id) ?? null,
        remainingBudget: {
          stopped: Boolean(budgetStopActive),
          remainingAttempts:
            limits?.maxAttempts === undefined
              ? null
              : Math.max(0, limits.maxAttempts - usage.attempts - usage.reservedAttempts),
          maxFanOut: limits?.maxParallelFanout,
        },
      });
      for (const n of existing) {
        if (n.unverifiedRemote) {
          violations.push({
            code: 'NODE_REMOTE_JOB_UNVERIFIED',
            nodeId: n.blueprintNodeId,
            message: '远端执行尚未证明已退出并结清账务，暂不可重调度。',
          });
        }
        if (n.failure && !n.failure.allowed) {
          violations.push({
            code: 'DIAGNOSTIC_NOT_RETRYABLE',
            nodeId: n.blueprintNodeId,
            message: n.failure.reason,
          });
        }
      }
      // A new ID cannot prove that remote work is independent of a removed failure.
      const candidateIds = new Set(precheck.envelopeNodes.map((c) => c.id));
      if (existing.some((n) => n.failure && !candidateIds.has(n.blueprintNodeId))) {
        const existingIds = new Set(existing.map((n) => n.blueprintNodeId));
        const addedRemote = precheck.envelopeNodes.find(
          (c) => c.placement && c.placement.mode !== 'local' && !existingIds.has(c.id),
        );
        if (addedRemote) {
          violations.push({
            code: 'REASSIGNMENT_REVIEW_REQUIRED',
            nodeId: addedRemote.id,
            message: '修订同时移除失败节点并新增远端节点，请人工核实是否涉及改派。',
          });
        }
      }
      const reassignments = existing.filter((n) => n.reassignment).length;
      if (
        (limits?.maxTokens !== undefined && usage.tokens + usage.reservedTokens >= limits.maxTokens) ||
        (limits?.maxCostUsd !== undefined && usage.costUsd + usage.reservedCostUsd >= limits.maxCostUsd) ||
        (limits?.maxReassignments !== undefined &&
          usage.reassignments + usage.reservedReassignments + reassignments > limits.maxReassignments)
      ) {
        violations.push({ code: 'BUDGET_EXCEEDED', message: '剩余 Token、费用或改派预算不足。' });
      }

      const nextVersion = wf.decision_version + 1;
      if (!reviewing && violations.length === 0) {
        const applyRes = hooks.applyPreparedNodesPreservingProtectedSync(
          runId,
          precheck.prepared,
          nowIso,
          existing,
        );
        const bpVersion = hooks.recordBlueprintVersionSync({
          runId: input.runId,
          source: 'orchestrator_auto_revise',
          blueprint: validatedBp,
          note: input.note,
        });
        const derived = hooks.deriveRunDecisionFactsInTx(input.runId, {
          allowRecoverFromFailedForHumanGate: true,
        });
        const unfreeze = derived.status === 'running' && Boolean(wf.queue_freeze_since_at);
        hooks.db
          .prepare(
            `update workflow_instances
             set status = ?,
                 paused_at = case when ? = 'running' then null else paused_at end,
                 queue_freeze_since_at = case when ? then null else queue_freeze_since_at end,
                 recompute_requested_seq = coalesce(recompute_requested_seq, 0) + 1,
                 pause_reason = ?,
                 blueprint_json = ?,
                 blueprint_origin_principal_id = ?,
                 blueprint_origin_source = 'orchestrator_auto_revise',
                 decision_version = ?,
                 updated_at = ?
             where id = ? and decision_version = ?`,
          )
          .run(
            derived.status,
            derived.status,
            Number(unfreeze),
            derived.pauseReason,
            JSON.stringify(validatedBp),
            ctx.principal.id,
            nextVersion,
            nowIso,
            input.runId,
            wf.decision_version,
          );
        appendAuditEventTxn(hooks.db, {
          runId: input.runId,
          type: 'orchestrator.blueprint.auto_applied',
          principalId: ctx.principal.id,
          principalKind: ctx.principal.kind,
          payload: {
            commandId,
            blueprintVersion: bpVersion,
            monotonic: true,
            preservedNodeIds: applyRes.preservedIds,
            replacedNodeIds: applyRes.replacedIds,
            removedNodeIds: applyRes.removedIds,
            note: input.note ?? null,
          },
        });
        return {
          kind: 'accepted',
          commandId,
          decisionVersion: nextVersion,
          responseBody: {
            status: derived.status,
            pauseReason: derived.pauseReason,
            blueprintStatus: 'locked',
            blueprintVersion: bpVersion,
            nodeCount: validatedBp.nodes.length,
            appliedMode: 'auto_applied',
            monotonic: true,
            envelopeViolations: [],
          },
          auditPayload: {
            blueprintVersion: bpVersion,
            nodeCount: validatedBp.nodes.length,
            appliedMode: 'auto_applied',
            monotonic: true,
            preservedNodeIds: applyRes.preservedIds,
            replacedNodeIds: applyRes.replacedIds,
            removedNodeIds: applyRes.removedIds,
          },
          extraOutbox: unfreeze
            ? [
                {
                  dedupKey: `unfreeze:orch_revise_auto:${commandId}:ep${wf.freeze_epoch}`,
                  actionKind: 'unfreeze_queued_jobs',
                  payload: { expectedFreezeEpoch: wf.freeze_epoch, frozenAtIso: wf.queue_freeze_since_at },
                },
              ]
            : [],
          postCommit: async () => {
            await hooks.emitSessionStatus(input.runId, {
              runId: input.runId,
              status: derived.status,
              pauseReason: derived.pauseReason,
              blueprintStatus: 'locked',
              blueprintAutoApplied: true,
            });
            if (derived.status === 'running' && !hooks.isRunActiveInProcess(input.runId)) {
              hooks.wakeRunExecution(input.runId);
            }
          },
        };
      }

      // Risk envelope expanded -> deterministically pause in `blueprint_review` awaiting human confirmation!
      const alreadyFrozen = Boolean(wf.queue_freeze_since_at);
      const effectiveFreezeEpoch = alreadyFrozen
        ? Number(wf.freeze_epoch ?? 0)
        : Number(wf.freeze_epoch ?? 0) + 1;
      const effectiveFreezeSince = alreadyFrozen ? wf.queue_freeze_since_at : nowIso;
      const bpVersion = hooks.recordBlueprintVersionSync({
        runId: input.runId,
        source: 'orchestrator_revise',
        blueprint: validatedBp,
        note: input.note,
      });
      hooks.db
        .prepare(
          `update workflow_instances
           set status = 'paused',
               pause_reason = 'blueprint_review',
               paused_at = coalesce(paused_at, ?),
               blueprint_status = 'review',
               blueprint_json = ?,
               blueprint_origin_principal_id = ?,
               blueprint_origin_source = 'orchestrator_revise',
               freeze_epoch = ?,
               queue_freeze_since_at = ?,
               decision_version = ?,
               updated_at = ?
           where id = ? and decision_version = ?`,
        )
        .run(
          nowIso,
          JSON.stringify(validatedBp),
          ctx.principal.id,
          effectiveFreezeEpoch,
          effectiveFreezeSince,
          nextVersion,
          nowIso,
          input.runId,
          wf.decision_version,
        );
      appendAuditEventTxn(hooks.db, {
        runId: input.runId,
        type: 'orchestrator.blueprint.review_required',
        principalId: ctx.principal.id,
        principalKind: ctx.principal.kind,
        payload: {
          commandId,
          blueprintVersion: bpVersion,
          monotonic: false,
          violations,
          note: input.note ?? null,
        },
      });
      return {
        kind: 'accepted',
        commandId,
        decisionVersion: nextVersion,
        responseBody: {
          status: 'paused',
          pauseReason: 'blueprint_review',
          blueprintStatus: 'review',
          blueprintVersion: bpVersion,
          nodeCount: validatedBp.nodes.length,
          appliedMode: 'review_required',
          monotonic: false,
          envelopeViolations: violations,
        },
        auditPayload: {
          blueprintVersion: bpVersion,
          nodeCount: validatedBp.nodes.length,
          appliedMode: 'review_required',
          monotonic: false,
          violations,
        },
        extraOutbox: [
          {
            dedupKey: `orch_freeze_rev:${commandId}`,
            actionKind: 'freeze_queued_jobs',
            payload: {
              freezeEpoch: effectiveFreezeEpoch,
              frozenAtIso: effectiveFreezeSince,
              reblockAtIso: nowIso,
            },
          },
        ],
        postCommit: async () => {
          // Let acquired siblings settle. The persisted review gate blocks new claims.
          await hooks.emitSessionStatus(input.runId, {
            runId: input.runId,
            status: 'paused',
            pauseReason: 'blueprint_review',
            blueprintStatus: 'review',
            envelopeViolations: violations,
          });
        },
      };
    },
  });
}

async function executeRetryOrReassignNode(
  hooks: OrchestratorRuntimeHooks,
  ctx: OrchestratorCommandExecContext,
  input: {
    commandType: 'retry_node' | 'reassign_node';
    runId: string;
    nodeId: string;
    idempotencyKey: string;
    expectedDecisionVersion: number;
    expectedAttemptGeneration: number;
    overridePlacement?: OrchestratorSoftPlacement | NodePlacement | null;
    reason?: string;
  },
) {
  let parsedOverride: OrchestratorSoftPlacement | null = null;
  if (input.overridePlacement != null) {
    const parsed = orchestratorSoftPlacementSchema.safeParse(input.overridePlacement);
    if (!parsed.success) {
      throw new TekonDomainError(
        'INVALID_PLACEMENT_OVERRIDE',
        `INVALID_PLACEMENT_OVERRIDE: 主控仅允许软偏好覆盖（mode='prefer' 及路由提示字段），禁止 local/pin 或篡改冻结超时参数。`,
        400,
      );
    }
    parsedOverride = parsed.data;
  }

  type VerifiedRemoteJobSummary = {
    jobId: string;
    attempt: number;
    status: string;
    settledVerified: boolean;
  };
  type RemotePrecheckState = {
    activeRemoteJobId: string | null;
    unverifiedExitOrBudget: { code: string; reason: string } | null;
    verifiedJobs: Map<string, VerifiedRemoteJobSummary>;
  };

  return runAdjudicatedOrchestratorCommand<
    RemotePrecheckState,
    {
      nodeId: string;
      attemptGeneration: number;
      dispatchState: 'launched' | 'queued_for_next_wave';
      billedReassignment: boolean;
      authoritativeDiagnosticCode: string;
    }
  >(hooks, ctx, {
    commandType: input.commandType,
    runId: input.runId,
    idempotencyKey: input.idempotencyKey,
    expectedDecisionVersion: input.expectedDecisionVersion,
    expectedAttemptGeneration: input.expectedAttemptGeneration,
    canonicalPayload: {
      projectId: ctx.projectId,
      runId: input.runId,
      nodeId: input.nodeId,
      commandType: input.commandType,
      expectedDecisionVersion: input.expectedDecisionVersion,
      expectedAttemptGeneration: input.expectedAttemptGeneration,
      overridePlacement: parsedOverride,
      reason: input.reason ?? null,
    },
    precheck: async () => {
      if (hooks.placementHubBridge?.flushOutboxForRun) {
        await hooks.placementHubBridge.flushOutboxForRun(ctx.projectId, input.runId);
      }
      const wsId = getProjectWorkspaceDbId(hooks.db);
      const jobs = listAllWorkerJobsForRun(ctx.hubDb, ctx.projectId, input.runId, {
        workspaceDbId: wsId,
      }).filter(
        (j) =>
          j.nodeId === input.nodeId &&
          j.payload?.standaloneManual !== true &&
          isJobBoundToWorkspace(
            {
              ownerWorkspaceDbId: j.ownerWorkspaceDbId ?? null,
              workspaceDbId: j.workspaceDbId ?? null,
              legacyMigrated: j.legacyMigrated ?? false,
            },
            wsId,
          ),
      );

      const verifiedJobs = new Map<string, VerifiedRemoteJobSummary>();
      for (const j of jobs) {
        if (j.status === 'queued' || j.status === 'leased' || j.status === 'running') {
          return { activeRemoteJobId: j.id, unverifiedExitOrBudget: null, verifiedJobs };
        }
        const verified = verifyAllJobAttemptsBudgetSettledReadOnly(
          ctx.hubDb,
          hooks.db,
          j.id,
          { requirePhysicalExitVerified: true },
        );
        if (!verified.ok) {
          return {
            activeRemoteJobId: null,
            unverifiedExitOrBudget: { code: verified.code, reason: verified.reason },
            verifiedJobs,
          };
        }
        verifiedJobs.set(j.id, {
          jobId: j.id,
          attempt: j.attempt,
          status: j.status,
          settledVerified: true,
        });
      }
      return { activeRemoteJobId: null, unverifiedExitOrBudget: null, verifiedJobs };
    },
    adjudicateInTx: ({ commandId, nowIso, precheck }) => {
      const wf = hooks.db
        .prepare(
          `select mode, status, pause_reason, blueprint_status, decision_version,
                  user_pause_active, budget_stop_active, quarantine_reason, merge_conflict_json,
                  run_attention_message
           from workflow_instances where id = ?`,
        )
        .get(input.runId) as
        | {
            mode: string | null;
            status: WorkflowStatus;
            pause_reason: WorkflowPauseReason | null;
            blueprint_status: string | null;
            decision_version: number;
            user_pause_active: number | null;
            budget_stop_active: number | null;
            quarantine_reason: string | null;
            merge_conflict_json: string | null;
            run_attention_message: string | null;
          }
        | undefined;
      if (!wf) {
        return { kind: 'rejected', code: 'TASK_NOT_FOUND', status: 404, message: 'TASK_NOT_FOUND' };
      }
      if (wf.status === 'passed' || wf.status === 'cancelled') {
        return {
          kind: 'rejected',
          code: 'TASK_TERMINAL',
          status: 409,
          message: `TASK_TERMINAL: 任务处于终态 '${wf.status}'，不可重试或改派节点。`,
        };
      }
      if (wf.mode === 'dynamic' && wf.blueprint_status !== 'locked') {
        return {
          kind: 'rejected',
          code: 'BLUEPRINT_NOT_LOCKED',
          status: 409,
          message: 'BLUEPRINT_NOT_LOCKED: 动态蓝图尚未确认锁定，禁止节点级重调度。',
        };
      }
      if (wf.decision_version !== input.expectedDecisionVersion) {
        return {
          kind: 'rejected',
          code: 'CHECKPOINT_STALE',
          status: 409,
          message: `CHECKPOINT_STALE: 决策版本已变更（期望 v${input.expectedDecisionVersion}，当前 v${wf.decision_version}）。`,
        };
      }

      // Global human / safety blockers
      if (Number(wf.budget_stop_active ?? 0) === 1 || wf.pause_reason === 'budget_exceeded') {
        return {
          kind: 'rejected',
          code: 'RUN_BUDGET_EXCEEDED',
          status: 409,
          message: 'RUN_BUDGET_EXCEEDED: 任务处于预算熔断状态，禁止主控重调度。',
        };
      }
      if (Number(wf.user_pause_active ?? 0) === 1 || wf.pause_reason === 'user_pause') {
        return {
          kind: 'rejected',
          code: 'RUN_USER_PAUSED',
          status: 409,
          message: 'RUN_USER_PAUSED: 任务处于人工暂停状态，禁止主控自动恢复或重调度。',
        };
      }
      if (wf.quarantine_reason !== null) {
        return {
          kind: 'rejected',
          code: 'RUN_QUARANTINED',
          status: 409,
          message: 'RUN_QUARANTINED: 任务处于隔离状态，需人工处理。',
        };
      }
      if (wf.pause_reason === 'merge_conflict' || wf.merge_conflict_json) {
        return {
          kind: 'rejected',
          code: 'RUN_BLOCKED_BY_HUMAN_GATE',
          status: 409,
          message: 'RUN_BLOCKED_BY_HUMAN_GATE: 任务存在未解决的合并冲突，禁止重调度。',
        };
      }
      const openQ = hooks.db
        .prepare(
          `select id from run_questions
           where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
           limit 1`,
        )
        .get(input.runId, nowIso) as { id: string } | undefined;
      if (openQ || wf.pause_reason === 'awaiting_human_answer') {
        return {
          kind: 'rejected',
          code: 'RUN_AWAITING_HUMAN_ANSWER',
          status: 409,
          message: 'RUN_AWAITING_HUMAN_ANSWER: 任务存在未回答的人类提问，禁止重调度。',
        };
      }

      const allNodes = hooks.db
        .prepare(
          `select id, status, pause_reason, workspace, write_scope_json, is_merge_node,
                  dependencies, node_order,
                  placement_json, attempt_generation, active_owner_kind,
                  active_worker_job_id, active_worker_attempt,
                  manual_exit_isolation, pending_writeback_job_id,
                  last_diagnostic_code, last_diagnostic_source
           from nodes where run_id = ?
           order by node_order asc, id asc`,
        )
        .all(input.runId) as Array<{
        id: string;
        status: string;
        pause_reason: string | null;
        workspace: string;
        write_scope_json: string | null;
        is_merge_node: number | null;
        dependencies: string | null;
        node_order: number | null;
        placement_json: string | null;
        attempt_generation: number;
        active_owner_kind: string | null;
        active_worker_job_id: string | null;
        active_worker_attempt: number | null;
        manual_exit_isolation: number | null;
        pending_writeback_job_id: string | null;
        last_diagnostic_code: string | null;
        last_diagnostic_source: string | null;
      }>;

      const blockingPauseReasons = new Set([
        'confirm_checkpoint',
        'fallback_choice',
        'awaiting_worker_approval',
        'awaiting_serial_promotion',
        'awaiting_external',
        'blueprint_review',
        'merge_conflict',
      ]);
      for (const n of allNodes) {
        if (n.pending_writeback_job_id !== null) {
          return {
            kind: 'rejected',
            code: 'WRITEBACK_COMMIT_PENDING',
            status: 409,
            message: `WRITEBACK_COMMIT_PENDING: 节点 '${n.id}' 存在未完成回写提交，禁止重调度。`,
          };
        }
        if (n.status === 'paused' && n.pause_reason && blockingPauseReasons.has(n.pause_reason)) {
          return {
            kind: 'rejected',
            code: 'RUN_BLOCKED_BY_HUMAN_GATE',
            status: 409,
            message: `RUN_BLOCKED_BY_HUMAN_GATE: 节点 '${n.id}' 正在等待人工决策 (${n.pause_reason})，禁止重调度。`,
          };
        }
        // Any OTHER node paused/blocked on worker_attention would force deriveRunDecisionFactsInTx
        // to stay paused/worker_attention after billing — reject BEFORE charging budget!
        if (
          n.id !== input.nodeId &&
          (n.status === 'paused' || n.status === 'blocked') &&
          n.pause_reason === 'worker_attention'
        ) {
          return {
            kind: 'rejected',
            code: 'RUN_BLOCKED_BY_HUMAN_GATE',
            status: 409,
            message: `RUN_BLOCKED_BY_HUMAN_GATE: 兄弟节点 '${n.id}' 处于 worker_attention 阻塞，当前任务无法调度，拒绝计费改派。`,
          };
        }
      }
      // R15-08: Reject BEFORE any budget reservation or attempt_generation bump if Run holds a
      // Run-level `run_attention_message` blocker (e.g. Git probe failure) that would keep the Run paused!
      if (typeof wf.run_attention_message === 'string' && wf.run_attention_message.trim().length > 0) {
        return {
          kind: 'rejected',
          code: 'RUN_BLOCKED_BY_HUMAN_GATE',
          status: 409,
          message: `RUN_BLOCKED_BY_HUMAN_GATE: 运行存在未解除的 Run 级人工关注阻塞 (${wf.run_attention_message.trim().slice(0, 120)})，禁止计费重调度。`,
        };
      }
      const activeExtOffer = hooks.db
        .prepare(`select node_id from external_tasks where run_id = ? and status = 'offered' limit 1`)
        .get(input.runId) as { node_id: string } | undefined;
      if (activeExtOffer) {
        return {
          kind: 'rejected',
          code: 'RUN_BLOCKED_BY_HUMAN_GATE',
          status: 409,
          message: `RUN_BLOCKED_BY_HUMAN_GATE: 节点 '${activeExtOffer.node_id}' 存在未收口的外部交接，禁止重调度。`,
        };
      }

      const target = allNodes.find((n) => n.id === input.nodeId);
      if (!target) {
        return {
          kind: 'rejected',
          code: 'NODE_NOT_FOUND',
          status: 404,
          message: `NODE_NOT_FOUND: 找不到节点 '${input.nodeId}'。`,
        };
      }
      if (target.attempt_generation !== input.expectedAttemptGeneration) {
        return {
          kind: 'rejected',
          code: 'ATTEMPT_GENERATION_STALE',
          status: 409,
          message: `ATTEMPT_GENERATION_STALE: 节点尝试代次已变更（期望 g${input.expectedAttemptGeneration}，当前 g${target.attempt_generation}）。`,
        };
      }
      if (
        target.status !== 'failed' &&
        target.status !== 'interrupted' &&
        target.status !== 'blocked' &&
        target.status !== 'paused'
      ) {
        return {
          kind: 'rejected',
          code: 'NODE_NOT_RETRYABLE_STATE',
          status: 409,
          message: `NODE_NOT_RETRYABLE_STATE: 节点处于 '${target.status}' 状态，不可重调度。`,
        };
      }
      if (target.pause_reason === 'confirm_checkpoint') {
        return {
          kind: 'rejected',
          code: 'RUN_BLOCKED_BY_HUMAN_GATE',
          status: 409,
          message: 'RUN_BLOCKED_BY_HUMAN_GATE: 确认检查点节点不可由主控重试。',
        };
      }

      // Ownership & exit isolation checks
      const forbiddenOwners = new Set([
        'local_engine',
        'manual_worker',
        'handoff_claim',
        'deferred_promotion',
      ]);
      const activeLocalLease = hooks.db.prepare(
        `select exit_status from local_invocation_leases where run_id = ? and node_id = ?
         and exit_status in ('active', 'abort_signaled', 'unverified_isolated')
         order by exit_status = 'unverified_isolated' desc limit 1`,
      ).get(input.runId, input.nodeId) as {exit_status: string} | undefined;
      if (target.active_owner_kind === 'local_unverified_exit' || target.manual_exit_isolation ||
          activeLocalLease?.exit_status === 'unverified_isolated') {
        return {
          kind: 'rejected', code: 'NODE_PROCESS_EXIT_UNVERIFIED', status: 409,
          message: 'NODE_PROCESS_EXIT_UNVERIFIED: 请人工确认隔离进程已退出。',
        };
      }
      if (activeLocalLease || (target.active_owner_kind && forbiddenOwners.has(target.active_owner_kind))) {
        return {
          kind: 'rejected',
          code: 'NODE_OWNERSHIP_ACTIVE',
          status: 409,
          message: `NODE_OWNERSHIP_ACTIVE: 节点当前仍被 '${target.active_owner_kind ?? 'manual_exit_isolation'}' 占用或处于未确认退出隔离。`,
        };
      }
      if (precheck.activeRemoteJobId) {
        return {
          kind: 'rejected',
          code: 'NODE_REMOTE_JOB_ACTIVE',
          status: 409,
          message: `NODE_REMOTE_JOB_ACTIVE: 节点关联的远端任务 '${precheck.activeRemoteJobId}' 仍处于活跃状态。`,
        };
      }
      if (precheck.unverifiedExitOrBudget) {
        return {
          kind: 'rejected',
          code: precheck.unverifiedExitOrBudget.code,
          status: 409,
          message: precheck.unverifiedExitOrBudget.reason,
        };
      }
      // Positive proof for remote ownership release: anchored active_worker_job_id AND positive integer
      // active_worker_attempt MUST both be present and match verifiedJobs in approved non-active terminal state!
      if (target.active_owner_kind === 'remote_engine' || target.active_worker_job_id !== null) {
        const anchoredId = target.active_worker_job_id;
        const anchoredAttempt = target.active_worker_attempt;
        const verifiedAnchor = anchoredId ? precheck.verifiedJobs.get(anchoredId) : undefined;
        const APPROVED_NON_ACTIVE_REMOTE_STATUSES = new Set([
          'failed',
          'interrupted',
          'needs_worker_attention',
        ]);
        if (
          !anchoredId ||
          anchoredAttempt === null ||
          !Number.isInteger(anchoredAttempt) ||
          anchoredAttempt < 1 ||
          !verifiedAnchor ||
          !verifiedAnchor.settledVerified ||
          !APPROVED_NON_ACTIVE_REMOTE_STATUSES.has(verifiedAnchor.status) ||
          verifiedAnchor.attempt !== anchoredAttempt
        ) {
          return {
            kind: 'rejected',
            code: 'NODE_REMOTE_JOB_UNVERIFIED',
            status: 409,
            message: `NODE_REMOTE_JOB_UNVERIFIED: 无法正向证明当前锚定的远端任务 '${anchoredId ?? 'missing'}' (attempt=${anchoredAttempt ?? 'null'}) 已安全退出并结清账务，拒绝释放所有权。`,
          };
        }
      }

      // Authoritative diagnostic check strictly bound to current attempt_generation's latest execution_attempts row!
      // NEVER falls back to stale `nodes.last_diagnostic_code`.
      const authDiag = readAuthoritativeNodeDiagnosticSync(
        hooks.db,
        input.runId,
        input.nodeId,
        target.attempt_generation,
      );
      const authoritativeDiagCode = authDiag.diagnosticCode;
      const failureDecision = classifyDiagnosticCodeForOrchestrator(authoritativeDiagCode);
      if (!failureDecision.allowed) {
        return {
          kind: 'rejected',
          code: 'DIAGNOSTIC_NOT_RETRYABLE',
          status: 409,
          message: `DIAGNOSTIC_NOT_RETRYABLE: ${failureDecision.reason}`,
          auditPayload: {
            nodeId: input.nodeId,
            diagnosticCode: authoritativeDiagCode,
            category: failureDecision.category,
          },
        };
      }

      // Frozen placement protection (BOTH pin AND explicit local!)
      let frozenPlacement: NodePlacement | null = null;
      if (target.placement_json) {
        try {
          frozenPlacement = JSON.parse(target.placement_json) as NodePlacement;
        } catch {
          frozenPlacement = null;
        }
      }
      if (input.commandType === 'reassign_node' || parsedOverride !== null) {
        if (frozenPlacement?.mode === 'pin') {
          return {
            kind: 'rejected',
            code: 'PIN_PLACEMENT_IMMUTABLE',
            status: 409,
            message: 'PIN_PLACEMENT_IMMUTABLE: 冻结放置模式为 pin 的节点禁止改派或覆盖放置偏好。',
          };
        }
        if (frozenPlacement?.mode === 'local') {
          return {
            kind: 'rejected',
            code: 'LOCAL_PLACEMENT_IMMUTABLE',
            status: 409,
            message: 'LOCAL_PLACEMENT_IMMUTABLE: 显式冻结为 local 的节点禁止改派至远端。',
          };
        }
        if (target.workspace === 'in-place' && parsedOverride !== null) {
          return {
            kind: 'rejected',
            code: 'WORKER_INPLACE_FORBIDDEN',
            status: 409,
            message: 'WORKER_INPLACE_FORBIDDEN: in-place 工作区节点禁止改派到远端 Worker。',
          };
        }
      }

      // Verify a real schedulable recovery path exists BEFORE charging budget or bumping generation!
      const doneSet = new Set(
        allNodes
          .filter((n) => n.status === 'passed' || n.status === 'skipped')
          .map((n) => n.id),
      );
      const hasExplicitDag = allNodes.some((n, idx) => {
        const deps = parseStringArray(n.dependencies);
        if (Number(n.is_merge_node ?? 0) === 1) return true;
        if (idx === 0) return deps.length > 0;
        const linearPrev = allNodes[idx - 1]!.id;
        return deps.length !== 1 || deps[0] !== linearPrev;
      });
      if (hasExplicitDag) {
        const targetDeps = parseStringArray(target.dependencies);
        const unmetDep = targetDeps.find((d) => !doneSet.has(d));
        if (unmetDep) {
          return {
            kind: 'rejected',
            code: 'NODE_NOT_SCHEDULABLE',
            status: 409,
            message: `NODE_NOT_SCHEDULABLE: 目标节点依赖的上游节点 '${unmetDep}' 尚未完成，当前不可立即重调度。`,
          };
        }
      } else {
        const firstRemaining = allNodes.find((n) => !doneSet.has(n.id));
        if (firstRemaining && firstRemaining.id !== target.id) {
          return {
            kind: 'rejected',
            code: 'NODE_NOT_SCHEDULABLE',
            status: 409,
            message: `NODE_NOT_SCHEDULABLE: 线性工作流前置节点 '${firstRemaining.id}' 尚未完成，目标节点不可跳过前置直接调度。`,
          };
        }
      }

      // Parallel fanout, merge/in-place exclusivity, and writeScope disjointness admission
      const activeSiblings = allNodes.filter(
        (n) =>
          n.id !== target.id &&
          (n.status === 'running' || n.active_owner_kind !== null),
      );
      if (activeSiblings.length > 0) {
        if (
          target.workspace === 'in-place' ||
          Number(target.is_merge_node ?? 0) === 1 ||
          activeSiblings.some(
            (s) => s.workspace === 'in-place' || Number(s.is_merge_node ?? 0) === 1,
          )
        ) {
          return {
            kind: 'rejected',
            code: 'WRITE_SCOPE_CONFLICT',
            status: 409,
            message: 'WRITE_SCOPE_CONFLICT: 存在独占型 in-place 或 merge 节点正在运行，禁止并发重调度。',
          };
        }
        if (target.workspace !== 'none') {
          const targetScope = parseStringArray(target.write_scope_json);
          for (const sib of activeSiblings) {
            if (sib.workspace === 'none') continue;
            const sibScope = parseStringArray(sib.write_scope_json);
            if (
              targetScope.length === 0 ||
              sibScope.length === 0 ||
              !areWriteScopesDisjoint(targetScope, sibScope)
            ) {
              return {
                kind: 'rejected',
                code: 'WRITE_SCOPE_CONFLICT',
                status: 409,
                message: `WRITE_SCOPE_CONFLICT: 目标节点与活跃节点 '${sib.id}' 的写域存在重叠或未声明互斥写域。`,
              };
            }
          }
        }
      }

      const budgetSnap = getRunBudgetSnapshot(hooks.db, input.runId);
      const activeFanout = budgetSnap?.usage.activeFanout ?? 0;
      const effectiveMaxParallel = Math.min(
        Math.max(1, hooks.getMaxHubConcurrency()),
        budgetSnap?.limits?.maxParallelFanout ?? Number.POSITIVE_INFINITY,
      );
      if (Math.max(activeFanout, activeSiblings.length) + 1 > effectiveMaxParallel) {
        return {
          kind: 'rejected',
          code: 'PARALLEL_FANOUT_LIMIT_EXCEEDED',
          status: 409,
          message: `PARALLEL_FANOUT_LIMIT_EXCEEDED: 当前活跃并行度已达上限 (${effectiveMaxParallel})，禁止额外并行重调度。`,
        };
      }

      // Budget accounting (R3-04): ALWAYS check next-execution basic budget availability BEFORE
      // billing any reassignment unit so exhausted maxAttempts/maxTokens/maxCostUsd NEVER bills & bumps generation!
      if (budgetSnap?.limits) {
        const lim = budgetSnap.limits;
        const u = budgetSnap.usage;
        if (lim.maxAttempts !== undefined && u.attempts + u.reservedAttempts + 1 > lim.maxAttempts) {
          return {
            kind: 'rejected',
            code: 'RUN_BUDGET_EXCEEDED',
            status: 409,
            message: `RUN_BUDGET_EXCEEDED: 尝试次数已达预算上限 (${lim.maxAttempts})。`,
          };
        }
        if (lim.maxTokens !== undefined && u.tokens + u.reservedTokens >= lim.maxTokens) {
          return {
            kind: 'rejected',
            code: 'RUN_BUDGET_EXCEEDED',
            status: 409,
            message: `RUN_BUDGET_EXCEEDED: Token 预算已耗尽 (${lim.maxTokens})。`,
          };
        }
        if (lim.maxCostUsd !== undefined && u.costUsd + u.reservedCostUsd >= lim.maxCostUsd) {
          return {
            kind: 'rejected',
            code: 'RUN_BUDGET_EXCEEDED',
            status: 409,
            message: `RUN_BUDGET_EXCEEDED: 费用预算已耗尽 ($${lim.maxCostUsd})。`,
          };
        }
      }

      const nextGen = target.attempt_generation + 1;
      const isReassignment =
        input.commandType === 'reassign_node' ||
        parsedOverride !== null ||
        authDiag.placementKind === 'worker' ||
        target.active_owner_kind === 'remote_engine';

      if (isReassignment) {
        const reserveRes = billOrchestratorReassignment(hooks.db, input.runId, input.nodeId, nextGen, nowIso, commandId);
        if (!reserveRes.allowed) {
          return {
            kind: 'rejected',
            code: 'RUN_BUDGET_EXCEEDED',
            status: 409,
            message: `RUN_BUDGET_EXCEEDED: 改派次数已达预算上限 (${reserveRes.trip?.reason ?? 'maxReassignments'})。`,
            auditPayload: { nodeId: input.nodeId, trip: reserveRes.trip ?? null },
          };
        }
      }

      // Atomic state transition: clear stale diagnostic cache when advancing attempt_generation!
      const ephemeralJson = parsedOverride
        ? JSON.stringify({ attemptGeneration: nextGen, placement: parsedOverride })
        : null;
      hooks.db
        .prepare(
          `update nodes
           set status = 'needs-revision',
               pause_reason = null,
               active_owner_kind = null,
               active_owner_id = null,
               active_worker_job_id = null,
               active_worker_attempt = null,
               attention_message = null,
               last_diagnostic_code = null,
               last_diagnostic_source = null,
               fallback_state_json = null,
               attempt_generation = ?,
               ephemeral_placement_override_json = ?,
               updated_at = ?
           where id = ? and run_id = ? and attempt_generation = ?`,
        )
        .run(
          nextGen,
          ephemeralJson,
          nowIso,
          target.id,
          input.runId,
          target.attempt_generation,
        );

      // Re-open Run from failed/paused into running and verify no hidden residual blocker via deriveRunDecisionFactsInTx
      const preFreezeRow = hooks.db
        .prepare('select freeze_epoch, queue_freeze_since_at from workflow_instances where id = ?')
        .get(input.runId) as
        | { freeze_epoch: number | null; queue_freeze_since_at: string | null }
        | undefined;
      hooks.db
        .prepare(
          `update workflow_instances
           set status = 'running', pause_reason = null, paused_at = null, updated_at = ?
           where id = ? and status in ('running', 'paused', 'failed')`,
        )
        .run(nowIso, input.runId);
      const derived = hooks.deriveRunDecisionFactsInTx(input.runId);
      const nextVersion = wf.decision_version + 1;
      const shouldUnfreezeQueue =
        derived.status === 'running' && Boolean(preFreezeRow?.queue_freeze_since_at);
      const unfreezeEpoch = shouldUnfreezeQueue ? Number(preFreezeRow?.freeze_epoch ?? 0) : null;
      hooks.db
        .prepare(
          `update workflow_instances
           set status = ?,
               pause_reason = ?,
               current_node_id = coalesce(?, current_node_id),
               queue_freeze_since_at = case when ? = 1 then null else queue_freeze_since_at end,
               decision_version = ?,
               recompute_requested_seq = coalesce(recompute_requested_seq, 0) + 1,
               updated_at = ?
           where id = ?`,
        )
        .run(
          derived.status,
          derived.pauseReason,
          derived.focusNodeId ?? target.id,
          shouldUnfreezeQueue ? 1 : 0,
          nextVersion,
          nowIso,
          input.runId,
        );

      const extraOutbox: Array<{
        dedupKey: string;
        actionKind: 'cancel_remote_jobs' | 'freeze_queued_jobs' | 'unfreeze_queued_jobs';
        payload: Record<string, unknown>;
      }> = [];
      if (unfreezeEpoch !== null) {
        extraOutbox.push({
          dedupKey: `unfreeze:orch_${input.commandType}:${commandId}:ep${unfreezeEpoch}`,
          actionKind: 'unfreeze_queued_jobs',
          payload: {
            expectedFreezeEpoch: unfreezeEpoch,
            frozenAtIso: preFreezeRow?.queue_freeze_since_at ?? null,
          },
        });
      }

      const willLaunchNow = derived.status === 'running' && !hooks.isRunActiveInProcess(input.runId);
      return {
        kind: 'accepted',
        commandId,
        decisionVersion: nextVersion,
        responseBody: {
          nodeId: target.id,
          attemptGeneration: nextGen,
          dispatchState: willLaunchNow ? 'launched' : 'queued_for_next_wave',
          billedReassignment: isReassignment,
          authoritativeDiagnosticCode: authoritativeDiagCode!,
        },
        auditPayload: {
          nodeId: target.id,
          attemptGeneration: nextGen,
          billedReassignment: isReassignment,
          authoritativeDiagnosticCode: authoritativeDiagCode,
          overridePlacement: parsedOverride,
          reason: input.reason ?? null,
        },
        ...(extraOutbox.length > 0 ? { extraOutbox } : {}),
        postCommit: async () => {
          if (derived.status === 'running' && !hooks.isRunActiveInProcess(input.runId)) {
            hooks.wakeRunExecution(input.runId);
          }
          await hooks.emitSessionStatus(input.runId, {
            runId: input.runId,
            status: derived.status,
            pauseReason: derived.pauseReason,
          });
        },
      };
    },
  });
}

export async function executeOrchestratorRetryNode(
  hooks: OrchestratorRuntimeHooks,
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
) {
  return executeRetryOrReassignNode(hooks, ctx, {
    commandType: 'retry_node',
    runId: input.runId,
    nodeId: input.nodeId,
    idempotencyKey: input.idempotencyKey,
    expectedDecisionVersion: input.expectedDecisionVersion,
    expectedAttemptGeneration: input.expectedAttemptGeneration,
    overridePlacement: input.preferPlacement ?? null,
    reason: input.reason,
  });
}

export async function executeOrchestratorReassignNode(
  hooks: OrchestratorRuntimeHooks,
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
) {
  return executeRetryOrReassignNode(hooks, ctx, {
    commandType: 'reassign_node',
    runId: input.runId,
    nodeId: input.nodeId,
    idempotencyKey: input.idempotencyKey,
    expectedDecisionVersion: input.expectedDecisionVersion,
    expectedAttemptGeneration: input.expectedAttemptGeneration,
    overridePlacement: input.placement,
    reason: input.reason,
  });
}

export async function executeOrchestratorPauseRun(
  hooks: OrchestratorRuntimeHooks,
  ctx: OrchestratorCommandExecContext,
  input: {
    runId: string;
    idempotencyKey: string;
    expectedDecisionVersion: number;
    reason?: string;
  },
) {
  return runAdjudicatedOrchestratorCommand(hooks, ctx, {
    commandType: 'pause_run',
    runId: input.runId,
    idempotencyKey: input.idempotencyKey,
    expectedDecisionVersion: input.expectedDecisionVersion,
    canonicalPayload: {
      projectId: ctx.projectId,
      runId: input.runId,
      commandType: 'pause_run',
      expectedDecisionVersion: input.expectedDecisionVersion,
      reason: input.reason ?? null,
    },
    adjudicateInTx: ({ commandId, nowIso }) => {
      const wf = hooks.db
        .prepare(
          `select status, pause_reason, decision_version, freeze_epoch, queue_freeze_since_at
           from workflow_instances where id = ?`,
        )
        .get(input.runId) as
        | {
            status: WorkflowStatus;
            pause_reason: WorkflowPauseReason | null;
            decision_version: number;
            freeze_epoch: number | null;
            queue_freeze_since_at: string | null;
          }
        | undefined;
      if (!wf) {
        return { kind: 'rejected', code: 'TASK_NOT_FOUND', status: 404, message: 'TASK_NOT_FOUND' };
      }
      if (wf.status === 'passed' || wf.status === 'cancelled' || wf.status === 'failed') {
        return {
          kind: 'rejected',
          code: 'TASK_TERMINAL',
          status: 409,
          message: `TASK_TERMINAL: 任务处于终态 '${wf.status}'，不可暂停。`,
        };
      }
      if (wf.decision_version !== input.expectedDecisionVersion) {
        return {
          kind: 'rejected',
          code: 'CHECKPOINT_STALE',
          status: 409,
          message: `CHECKPOINT_STALE: 决策版本已变更（期望 v${input.expectedDecisionVersion}，当前 v${wf.decision_version}）。`,
        };
      }

      // Continuous freeze cycle semantics: ONLY increment freeze_epoch when entering a new freeze cycle!
      const alreadyFrozen = Boolean(wf.queue_freeze_since_at);
      const effectiveFreezeEpoch = alreadyFrozen
        ? Number(wf.freeze_epoch ?? 0)
        : Number(wf.freeze_epoch ?? 0) + 1;
      const effectiveFreezeSince = alreadyFrozen ? wf.queue_freeze_since_at : nowIso;
      const nextVersion = wf.decision_version + 1;

      hooks.db
        .prepare(
          `update workflow_instances
           set user_pause_active = 1,
               freeze_epoch = ?,
               queue_freeze_since_at = ?,
               paused_at = coalesce(paused_at, ?),
               decision_version = ?,
               recompute_requested_seq = coalesce(recompute_requested_seq, 0) + 1,
               updated_at = ?
           where id = ?`,
        )
        .run(
          effectiveFreezeEpoch,
          effectiveFreezeSince,
          nowIso,
          nextVersion,
          nowIso,
          input.runId,
        );
      const derived = hooks.deriveRunDecisionFactsInTx(input.runId);
      hooks.db
        .prepare(
          `update workflow_instances set status = ?, pause_reason = ?, updated_at = ? where id = ?`,
        )
        .run(derived.status, derived.pauseReason, nowIso, input.runId);

      return {
        kind: 'accepted',
        commandId,
        decisionVersion: nextVersion,
        responseBody: {
          status: derived.status,
          pauseReason: derived.pauseReason,
          pauseSemantics: 'safe_boundary' as const,
          remoteExecutionFrozenClaimed: false as const,
          effectiveFreezeEpoch,
        },
        auditPayload: {
          pauseSemantics: 'safe_boundary',
          effectiveFreezeEpoch,
          reason: input.reason ?? null,
        },
        extraOutbox: [
          {
            dedupKey: `orch_freeze:${commandId}`,
            actionKind: 'freeze_queued_jobs',
            payload: {
              freezeEpoch: effectiveFreezeEpoch,
              frozenAtIso: effectiveFreezeSince,
              reblockAtIso: nowIso,
            },
          },
        ],
        postCommit: async () => {
          hooks.signalPauseActiveRun(input.runId);
          await hooks.emitSessionStatus(input.runId, {
            runId: input.runId,
            status: derived.status,
            pauseReason: derived.pauseReason,
          });
        },
      };
    },
  });
}

export async function executeOrchestratorCancelRun(
  hooks: OrchestratorRuntimeHooks,
  ctx: OrchestratorCommandExecContext,
  input: {
    runId: string;
    idempotencyKey: string;
    expectedDecisionVersion: number;
    reason?: string;
  },
) {
  return runAdjudicatedOrchestratorCommand(hooks, ctx, {
    commandType: 'cancel_run',
    runId: input.runId,
    idempotencyKey: input.idempotencyKey,
    expectedDecisionVersion: input.expectedDecisionVersion,
    canonicalPayload: {
      projectId: ctx.projectId,
      runId: input.runId,
      commandType: 'cancel_run',
      expectedDecisionVersion: input.expectedDecisionVersion,
      reason: input.reason ?? null,
    },
    adjudicateInTx: ({ commandId, nowIso }) => {
      const wf = hooks.db
        .prepare(
          `select status, decision_version, quarantine_reason
           from workflow_instances where id = ?`,
        )
        .get(input.runId) as
        | {
            status: WorkflowStatus;
            decision_version: number;
            quarantine_reason: string | null;
          }
        | undefined;
      if (!wf) {
        return { kind: 'rejected', code: 'TASK_NOT_FOUND', status: 404, message: 'TASK_NOT_FOUND' };
      }
      if (wf.decision_version !== input.expectedDecisionVersion) {
        return {
          kind: 'rejected',
          code: 'CHECKPOINT_STALE',
          status: 409,
          message: `CHECKPOINT_STALE: 决策版本已变更（期望 v${input.expectedDecisionVersion}，当前 v${wf.decision_version}）。`,
        };
      }
      if (wf.status === 'passed') {
        return {
          kind: 'rejected',
          code: 'TASK_TERMINAL',
          status: 409,
          message: 'TASK_TERMINAL: 已完成的任务不可终止。',
        };
      }
      // Idempotent cancel when already cancelled: succeed WITHOUT incrementing decision_version!
      if (wf.status === 'cancelled') {
        return {
          kind: 'accepted',
          commandId,
          decisionVersion: wf.decision_version,
          responseBody: {
            status: 'cancelled' as const,
            alreadyCancelled: true,
          },
          auditPayload: {
            alreadyCancelled: true,
            reason: input.reason ?? null,
          },
        };
      }
      if (!wf.quarantine_reason) {
        const lockedNode = hooks.db
          .prepare(
            `select id from nodes where run_id = ? and pending_writeback_job_id is not null limit 1`,
          )
          .get(input.runId) as { id: string } | undefined;
        const lockedExt = hooks.db
          .prepare(
            `select id from external_tasks where run_id = ? and pending_writeback_job_id is not null limit 1`,
          )
          .get(input.runId) as { id: string } | undefined;
        if (lockedNode || lockedExt) {
          return {
            kind: 'rejected',
            code: 'WRITEBACK_COMMIT_PENDING',
            status: 409,
            message: `WRITEBACK_COMMIT_PENDING: 节点 '${lockedNode?.id ?? lockedExt?.id}' 正在执行远端代码回写提交，请待回写收敛后再终止任务。`,
          };
        }
      }

      const nextVersion = wf.decision_version + 1;
      hooks.db
        .prepare(
          `update local_invocation_leases
           set exit_status = 'unverified_cancelled', updated_at = ?
           where run_id = ? and exit_status = 'unverified_isolated'`,
        )
        .run(nowIso, input.runId);
      hooks.db
        .prepare(
          `update external_tasks
           set status = 'cancelled', updated_at = ?
           where run_id = ? and status = 'offered' and pending_writeback_job_id is null`,
        )
        .run(nowIso, input.runId);
      hooks.db
        .prepare(
          `update run_questions
           set status = 'cancelled', updated_at = ?
           where run_id = ? and status = 'open'`,
        )
        .run(nowIso, input.runId);
      hooks.db
        .prepare(
          `update nodes
           set status = 'cancelled',
               pause_reason = null,
               active_owner_kind = null,
               active_owner_id = null,
               updated_at = ?
           where run_id = ? and active_owner_kind = 'local_engine' and status not in ('passed', 'cancelled')`,
        )
        .run(nowIso, input.runId);
      hooks.db
        .prepare(
          `update role_runs set status = 'cancelled', interrupted_at = ?
           where run_id = ? and status = 'running'`,
        )
        .run(nowIso, input.runId);
      hooks.db
        .prepare(
          `update workflow_instances
           set status = 'cancelled',
               pause_reason = null,
               queue_freeze_since_at = null,
               run_attention_message = null,
               planning_generation = coalesce(planning_generation, 0) + 1,
               cancelled_by_principal_id = ?,
               cancelled_by_principal_kind = ?,
               decision_version = ?,
               updated_at = ?
           where id = ? and status != 'passed'`,
        )
        .run(
          ctx.principal.id,
          ctx.principal.kind,
          nextVersion,
          nowIso,
          input.runId,
        );

      return {
        kind: 'accepted',
        commandId,
        decisionVersion: nextVersion,
        responseBody: {
          status: 'cancelled' as const,
          alreadyCancelled: false,
        },
        auditPayload: {
          alreadyCancelled: false,
          reason: input.reason ?? null,
        },
        extraOutbox: [
          {
            dedupKey: `orch_cancel_jobs:${commandId}`,
            actionKind: 'cancel_remote_jobs',
            payload: {
              reason: input.reason ?? '所属 Run 已由主控终止。',
              initiatedBy: {
                principalId: ctx.principal.id,
                principalKind: ctx.principal.kind,
              },
            },
          },
        ],
        postCommit: async () => {
          await hooks.abortAndKillActiveRun(input.runId);
          await hooks.emitSessionStatus(input.runId, {
            runId: input.runId,
            status: 'cancelled',
          });
        },
      };
    },
  });
}

export async function executeOrchestratorAskHuman(
  hooks: OrchestratorRuntimeHooks,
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
) {
  const questionText = input.questionText.trim();
  if (questionText.length < 1 || questionText.length > 2000) {
    throw new TekonDomainError(
      'INVALID_QUESTION',
      'INVALID_QUESTION: 问题正文长度必须为 1–2000 字符。',
      400,
    );
  }
  const normalizedOptions: string[] = [];
  if (input.options) {
    const seen = new Set<string>();
    for (const rawOpt of input.options) {
      const opt = rawOpt.trim();
      if (opt.length < 1 || opt.length > 200) {
        throw new TekonDomainError(
          'INVALID_QUESTION',
          'INVALID_QUESTION: 每个选项长度必须为 1–200 字符。',
          400,
        );
      }
      if (!seen.has(opt)) {
        seen.add(opt);
        normalizedOptions.push(opt);
      }
    }
    if (normalizedOptions.length > 10) {
      throw new TekonDomainError(
        'INVALID_QUESTION',
        'INVALID_QUESTION: 最多提供 10 个候选项。',
        400,
      );
    }
  }
  if (input.expiresInMs !== undefined) {
    if (
      !Number.isInteger(input.expiresInMs) ||
      input.expiresInMs < 60_000 ||
      input.expiresInMs > 604_800_000
    ) {
      throw new TekonDomainError(
        'INVALID_QUESTION',
        'INVALID_QUESTION: expiresInMs 必须为 60000–604800000 毫秒之间的整数。',
        400,
      );
    }
  }

  return runAdjudicatedOrchestratorCommand(hooks, ctx, {
    commandType: 'ask_human',
    runId: input.runId,
    idempotencyKey: input.idempotencyKey,
    expectedDecisionVersion: input.expectedDecisionVersion,
    canonicalPayload: {
      projectId: ctx.projectId,
      runId: input.runId,
      commandType: 'ask_human',
      expectedDecisionVersion: input.expectedDecisionVersion,
      questionText,
      options: normalizedOptions,
      nodeId: input.nodeId ?? null,
      expiresInMs: input.expiresInMs ?? null,
    },
    adjudicateInTx: ({ commandId, nowIso }) => {
      const wf = hooks.db
        .prepare(
          `select status, pause_reason, decision_version, freeze_epoch, queue_freeze_since_at
           from workflow_instances where id = ?`,
        )
        .get(input.runId) as
        | {
            status: WorkflowStatus;
            pause_reason: WorkflowPauseReason | null;
            decision_version: number;
            freeze_epoch: number | null;
            queue_freeze_since_at: string | null;
          }
        | undefined;
      if (!wf) {
        return { kind: 'rejected', code: 'TASK_NOT_FOUND', status: 404, message: 'TASK_NOT_FOUND' };
      }
      if (wf.status === 'passed' || wf.status === 'cancelled') {
        return {
          kind: 'rejected',
          code: 'TASK_TERMINAL',
          status: 409,
          message: `TASK_TERMINAL: 任务处于终态 '${wf.status}'，不允许发起人工提问。`,
        };
      }
      if (wf.status === 'failed') {
        // M4-G3: Allow escalating a failed run with an actionable failed node into paused/awaiting_human_answer
        const hasFailedNode = Boolean(
          hooks.db
            .prepare(`select 1 from nodes where run_id = ? and status = 'failed' limit 1`)
            .get(input.runId),
        );
        if (!hasFailedNode) {
          return {
            kind: 'rejected',
            code: 'TASK_TERMINAL',
            status: 409,
            message: `TASK_TERMINAL: 任务处于终态 '${wf.status}'，不允许发起人工提问。`,
          };
        }
      }
      if (wf.decision_version !== input.expectedDecisionVersion) {
        return {
          kind: 'rejected',
          code: 'CHECKPOINT_STALE',
          status: 409,
          message: `CHECKPOINT_STALE: 决策版本已变更（期望 v${input.expectedDecisionVersion}，当前 v${wf.decision_version}）。`,
        };
      }
      if (input.nodeId) {
        const nodeExists = hooks.db
          .prepare('select 1 from nodes where id = ? and run_id = ?')
          .get(input.nodeId, input.runId);
        if (!nodeExists) {
          return {
            kind: 'rejected',
            code: 'NODE_NOT_FOUND',
            status: 404,
            message: `NODE_NOT_FOUND: 节点 '${input.nodeId}' 不属于当前任务。`,
          };
        }
      }

      const questionId = `q_${randomUUID()}`;
      const expiresAt =
        input.expiresInMs !== undefined
          ? new Date(Date.parse(nowIso) + input.expiresInMs).toISOString()
          : null;
      hooks.db
        .prepare(
          `insert into run_questions (
             id, run_id, node_id, asked_by_principal_id, asked_by_principal_kind,
             question_text, options_json, status, expires_at, created_at, updated_at
           ) values (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
        )
        .run(
          questionId,
          input.runId,
          input.nodeId ?? null,
          ctx.principal.id,
          ctx.principal.kind,
          questionText,
          JSON.stringify(normalizedOptions),
          expiresAt,
          nowIso,
          nowIso,
        );

      // Continuous freeze epoch semantics (NEVER increments planning_generation!)
      const alreadyFrozen = Boolean(wf.queue_freeze_since_at);
      const effectiveFreezeEpoch = alreadyFrozen
        ? Number(wf.freeze_epoch ?? 0)
        : Number(wf.freeze_epoch ?? 0) + 1;
      const effectiveFreezeSince = alreadyFrozen ? wf.queue_freeze_since_at : nowIso;
      const derived = hooks.deriveRunDecisionFactsInTx(input.runId, {
        allowRecoverFromFailedForHumanGate: wf.status === 'failed',
      });
      const nextVersion = wf.decision_version + 1;
      hooks.db
        .prepare(
          `update workflow_instances
           set status = ?,
               pause_reason = ?,
               paused_at = coalesce(paused_at, ?),
               freeze_epoch = ?,
               queue_freeze_since_at = ?,
               decision_version = ?,
               recompute_requested_seq = coalesce(recompute_requested_seq, 0) + 1,
               updated_at = ?
           where id = ?`,
        )
        .run(
          derived.status,
          derived.pauseReason,
          nowIso,
          effectiveFreezeEpoch,
          effectiveFreezeSince,
          nextVersion,
          nowIso,
          input.runId,
        );

      const questionView: RunQuestionView = {
        id: questionId,
        runId: input.runId,
        nodeId: input.nodeId ?? null,
        askedByPrincipalId: ctx.principal.id,
        askedByPrincipalKind: ctx.principal.kind,
        questionText,
        options: normalizedOptions,
        status: 'open',
        expiresAt,
        answerText: null,
        selectedOption: null,
        answeredByPrincipalId: null,
        answeredByPrincipalKind: null,
        answeredAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      return {
        kind: 'accepted',
        commandId,
        decisionVersion: nextVersion,
        responseBody: {
          question: questionView,
          status: derived.status,
          pauseReason: derived.pauseReason,
          effectiveFreezeEpoch,
        },
        auditPayload: {
          questionId,
          nodeId: input.nodeId ?? null,
          expiresAt,
          effectiveFreezeEpoch,
        },
        extraOutbox: [
          {
            dedupKey: `orch_freeze_q:${commandId}`,
            actionKind: 'freeze_queued_jobs',
            payload: {
              freezeEpoch: effectiveFreezeEpoch,
              frozenAtIso: effectiveFreezeSince,
              reblockAtIso: nowIso,
            },
          },
        ],
        postCommit: async () => {
          await hooks.emitSessionStatus(input.runId, {
            runId: input.runId,
            status: derived.status,
            pauseReason: derived.pauseReason,
            questionId,
          });
        },
      };
    },
  });
}

export async function executeAnswerRunQuestion(
  hooks: OrchestratorRuntimeHooks,
  input: {
    runId: string;
    questionId: string;
    answerText: string;
    selectedOption?: string;
    expectedDecisionVersion?: number;
    actor: { principalId: string; principalKind: string };
  },
): Promise<{
  decisionVersion: number;
  status: WorkflowStatus;
  pauseReason: WorkflowPauseReason | null;
  resumed: boolean;
}> {
  const answerText = input.answerText.trim();
  if (answerText.length < 1 || answerText.length > 4000) {
    throw new TekonDomainError(
      'INVALID_ANSWER',
      'INVALID_ANSWER: 答复正文长度必须为 1–4000 字符。',
      400,
    );
  }
  const selectedOption = input.selectedOption?.trim() || null;

  let unfreezeEpoch: number | null = null;
  let unfreezeFrozenAtIso: string | null = null;
  let unfreezeOnlyHandoff = false;
  let shouldWake = false;
  let resultStatus = 'paused' as WorkflowStatus;
  let resultPauseReason = null as WorkflowPauseReason | null;
  let resultDecisionVersion = 0;

  await withProjectLifecycleLock(hooks.repoPath, async () => {
    await hooks.writeQueue.enqueue(() => {
      const tx = hooks.db.transaction(() => {
        const nowIso = new Date().toISOString();
        const wf = hooks.db
          .prepare(
            `select status, pause_reason, decision_version, freeze_epoch, queue_freeze_since_at,
                    mode, blueprint_status
             from workflow_instances where id = ?`,
          )
          .get(input.runId) as
          | {
              status: WorkflowStatus;
              pause_reason: WorkflowPauseReason | null;
              decision_version: number;
              freeze_epoch: number | null;
              queue_freeze_since_at: string | null;
              mode: string | null;
              blueprint_status: string | null;
            }
          | undefined;
        if (!wf) {
          throw new TekonDomainError(
            'TASK_NOT_FOUND',
            `TASK_NOT_FOUND: 任务 '${input.runId}' 不存在。`,
            404,
          );
        }
        if (wf.status === 'passed' || wf.status === 'failed' || wf.status === 'cancelled') {
          throw new TekonDomainError(
            'TASK_TERMINAL',
            `TASK_TERMINAL: 任务处于终态 '${wf.status}'，不可再回答开放问题。`,
            409,
          );
        }
        if (
          input.expectedDecisionVersion !== undefined &&
          wf.decision_version !== input.expectedDecisionVersion
        ) {
          throw new TekonDomainError(
            'CHECKPOINT_STALE',
            `CHECKPOINT_STALE: 决策版本已变更（期望 v${input.expectedDecisionVersion}，当前 v${wf.decision_version}）。`,
            409,
          );
        }
        const qRow = hooks.db
          .prepare(
            `select id, run_id, node_id, question_text, options_json, status, expires_at
             from run_questions where id = ? and run_id = ?`,
          )
          .get(input.questionId, input.runId) as
          | {
              id: string;
              run_id: string;
              node_id: string | null;
              question_text: string;
              options_json: string;
              status: string;
              expires_at: string | null;
            }
          | undefined;
        if (!qRow) {
          throw new TekonDomainError(
            'QUESTION_NOT_FOUND',
            `QUESTION_NOT_FOUND: 问题 '${input.questionId}' 不存在。`,
            404,
          );
        }
        if (selectedOption !== null) {
          const opts = parseStringArray(qRow.options_json);
          if (opts.length > 0 && !opts.includes(selectedOption)) {
            throw new TekonDomainError(
              'INVALID_ANSWER_OPTION',
              `INVALID_ANSWER_OPTION: 所选选项 '${selectedOption}' 不在问题候选项列表中。`,
              400,
            );
          }
        }

        // Atomic CAS on open & unexpired question (concurrent double-answer allows strictly 1 winner!)
        const upd = hooks.db
          .prepare(
            `update run_questions
             set status = 'answered',
                 answer_text = ?,
                 selected_option = ?,
                 answered_by_principal_id = ?,
                 answered_by_principal_kind = ?,
                 answered_at = ?,
                 updated_at = ?
             where id = ? and run_id = ? and status = 'open'
               and (expires_at is null or expires_at > ?)`,
          )
          .run(
            answerText,
            selectedOption,
            input.actor.principalId,
            input.actor.principalKind,
            nowIso,
            nowIso,
            input.questionId,
            input.runId,
            nowIso,
          );
        if (upd.changes !== 1) {
          if (qRow.status === 'answered') {
            throw new TekonDomainError(
              'QUESTION_ALREADY_ANSWERED',
              `QUESTION_ALREADY_ANSWERED: 问题 '${input.questionId}' 已被回答。`,
              409,
            );
          }
          if (qRow.status === 'expired' || (qRow.expires_at && qRow.expires_at <= nowIso)) {
            hooks.db
              .prepare(
                `update run_questions set status = 'expired', updated_at = ?
                 where id = ? and status = 'open'`,
              )
              .run(nowIso, input.questionId);
            throw new TekonDomainError(
              'QUESTION_EXPIRED',
              `QUESTION_EXPIRED: 问题 '${input.questionId}' 已过期。`,
              409,
            );
          }
          throw new TekonDomainError(
            'QUESTION_CLOSED',
            `QUESTION_CLOSED: 问题 '${input.questionId}' 当前不可回答 (${qRow.status})。`,
            409,
          );
        }

        const formattedAnswer = selectedOption
          ? `问题：${qRow.question_text}\n选择：${selectedOption}\n答复：${answerText}`
          : `问题：${qRow.question_text}\n答复：${answerText}`;
        hooks.db
          .prepare(
            `insert into task_context_entries (
               id, run_id, node_id, kind, content, status, attempt_generation,
               origin_kind, created_at
             ) values (?, ?, ?, 'human_answer', ?, 'active', 1, 'local', ?)`,
          )
          .run(
            `ctx_ans_${randomUUID()}`,
            input.runId,
            qRow.node_id ?? null,
            formattedAnswer,
            nowIso,
          );

        appendAuditEventTxn(hooks.db, {
          runId: input.runId,
          type: 'orchestrator.question.answered',
          principalId: input.actor.principalId,
          principalKind: input.actor.principalKind,
          payload: {
            questionId: input.questionId,
            nodeId: qRow.node_id ?? null,
            selectedOption,
          },
        });

        // Re-derive Run state: NEVER implicitly clear higher blockers (budget_exceeded, user_pause, blueprint_review, etc.)!
        const derived = hooks.deriveRunDecisionFactsInTx(input.runId);
        const nextVersion = wf.decision_version + 1;
        const canResume = derived.status === 'running';
        const remainingOpenQ = Boolean(
          hooks.db
            .prepare(
              `select 1 from run_questions
               where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
               limit 1`,
            )
            .get(input.runId, nowIso),
        );
        const onlyUnfreezeHandoff =
          !canResume &&
          derived.status === 'paused' &&
          derived.pauseReason === 'awaiting_external' &&
          !remainingOpenQ &&
          Boolean(wf.queue_freeze_since_at);
        hooks.db
          .prepare(
            `update workflow_instances
             set status = ?,
                 pause_reason = ?,
                 current_node_id = coalesce(?, current_node_id),
                 queue_freeze_since_at = case when ? = 1 then null else queue_freeze_since_at end,
                 decision_version = ?,
                 recompute_requested_seq = coalesce(recompute_requested_seq, 0) + 1,
                 updated_at = ?
             where id = ?`,
          )
          .run(
            derived.status,
            derived.pauseReason,
            derived.focusNodeId,
            canResume ? 1 : 0,
            nextVersion,
            nowIso,
            input.runId,
          );
        if ((canResume || onlyUnfreezeHandoff) && wf.queue_freeze_since_at) {
          unfreezeEpoch = Number(wf.freeze_epoch ?? 0);
          unfreezeFrozenAtIso = wf.queue_freeze_since_at;
          unfreezeOnlyHandoff = onlyUnfreezeHandoff;
          enqueueOrchestratorOutboxInTx(hooks.db, {
            dedupKey: `orch_unfreeze_ans:${input.questionId}`,
            commandId: input.questionId,
            runId: input.runId,
            actionKind: 'unfreeze_queued_jobs',
            payload: {
              expectedFreezeEpoch: unfreezeEpoch,
              frozenAtIso: wf.queue_freeze_since_at,
              ...(onlyUnfreezeHandoff ? { onlyHandoffClaims: true } : {}),
            },
            nowIso,
          });
        }
        // R3-03: Delegate resume entrypoint selection (dynamic planning vs node execution) to wakeRunExecution!
        shouldWake = canResume && !hooks.isRunActiveInProcess(input.runId);
        resultStatus = derived.status;
        resultPauseReason = derived.pauseReason;
        resultDecisionVersion = nextVersion;
      });
      tx.immediate();
    });

    if (unfreezeEpoch !== null && hooks.placementHubBridge) {
      const ansReblockCandidates = collectFreezeEpochReblockCandidates(
        hooks.db,
        input.runId,
        unfreezeEpoch,
      );
      await hooks.placementHubBridge.unfreezeQueuedJobsForRun({
        projectId: hooks.placementHubBridge.projectId,
        runId: input.runId,
        freezeEpoch: unfreezeEpoch,
        frozenAtIso: unfreezeFrozenAtIso,
        reblockCandidatesIso: ansReblockCandidates,
        ...(unfreezeOnlyHandoff ? { onlyHandoffClaims: true } : {}),
      });
      // R6-01: Mark direct-delivered unfreeze outbox completed so periodic sweeps never re-deliver stale epochs!
      const doneTs = new Date().toISOString();
      await hooks.writeQueue.enqueue(() => {
        hooks.db
          .prepare(
            `update orchestrator_post_commit_outbox
             set completed_at = ?, updated_at = ?
             where dedup_key = ? and completed_at is null`,
          )
          .run(doneTs, doneTs, `orch_unfreeze_ans:${input.questionId}`);
      });
    }
  });

  if (shouldWake) {
    hooks.wakeRunExecution(input.runId);
  }
  await hooks.emitSessionStatus(input.runId, {
    runId: input.runId,
    status: resultStatus,
    pauseReason: resultPauseReason,
    questionId: input.questionId,
  });

  return {
    decisionVersion: resultDecisionVersion,
    status: resultStatus,
    pauseReason: resultPauseReason,
    resumed: resultStatus === 'running',
  };
}

export async function executeSweepExpiredRunQuestions(
  hooks: OrchestratorRuntimeHooks,
  targetRunId?: string,
): Promise<string[]> {
  const nowIso = new Date().toISOString();
  const candidates = (
    targetRunId
      ? hooks.db
          .prepare(
            `select distinct run_id from run_questions
             where run_id = ? and status = 'open' and expires_at is not null and expires_at <= ?`,
          )
          .all(targetRunId, nowIso)
      : hooks.db
          .prepare(
            `select distinct run_id from run_questions
             where status = 'open' and expires_at is not null and expires_at <= ?`,
          )
          .all(nowIso)
  ) as Array<{ run_id: string }>;

  if (candidates.length === 0) return [];

  const sweptRuns: string[] = [];
  const toWake: string[] = [];
  const toUnfreeze: Array<{
    runId: string;
    freezeEpoch: number;
    frozenAtIso: string | null;
    dedupKey: string;
    onlyHandoffClaims?: boolean;
  }> = [];

  await withProjectLifecycleLock(hooks.repoPath, async () => {
    await hooks.writeQueue.enqueue(() => {
      const tx = hooks.db.transaction(() => {
        const ts = new Date().toISOString();
        for (const { run_id: runId } of candidates) {
          const expiredQs = hooks.db
            .prepare(
              `select id from run_questions
               where run_id = ? and status = 'open' and expires_at is not null and expires_at <= ?`,
            )
            .all(runId, ts) as Array<{ id: string }>;
          if (expiredQs.length === 0) continue;

          for (const q of expiredQs) {
            hooks.db
              .prepare(
                `update run_questions set status = 'expired', updated_at = ?
                 where id = ? and status = 'open'`,
              )
              .run(ts, q.id);
            appendAuditEventTxn(hooks.db, {
              runId,
              type: 'orchestrator.question.expired',
              payload: { questionId: q.id },
            });
          }

          const wf = hooks.db
            .prepare(
              `select status, pause_reason, decision_version, freeze_epoch, queue_freeze_since_at,
                      mode, blueprint_status
               from workflow_instances where id = ?`,
            )
            .get(runId) as
            | {
                status: WorkflowStatus;
                pause_reason: WorkflowPauseReason | null;
                decision_version: number;
                freeze_epoch: number | null;
                queue_freeze_since_at: string | null;
                mode: string | null;
                blueprint_status: string | null;
              }
            | undefined;
          if (!wf || wf.status === 'cancelled' || wf.status === 'passed' || wf.status === 'failed') {
            sweptRuns.push(runId);
            continue;
          }
          const derived = hooks.deriveRunDecisionFactsInTx(runId);
          const canResume = derived.status === 'running';
          const remainingOpenQExp = Boolean(
            hooks.db
              .prepare(
                `select 1 from run_questions
                 where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
                 limit 1`,
              )
              .get(runId, ts),
          );
          const onlyUnfreezeHandoff =
            !canResume &&
            derived.status === 'paused' &&
            derived.pauseReason === 'awaiting_external' &&
            !remainingOpenQExp &&
            Boolean(wf.queue_freeze_since_at);
          hooks.db
            .prepare(
              `update workflow_instances
               set status = ?,
                   pause_reason = ?,
                   current_node_id = coalesce(?, current_node_id),
                   queue_freeze_since_at = case when ? = 1 then null else queue_freeze_since_at end,
                   decision_version = decision_version + 1,
                   recompute_requested_seq = coalesce(recompute_requested_seq, 0) + 1,
                   updated_at = ?
               where id = ?`,
            )
            .run(derived.status, derived.pauseReason, derived.focusNodeId, canResume ? 1 : 0, ts, runId);

          if ((canResume || onlyUnfreezeHandoff) && wf.queue_freeze_since_at) {
            const epoch = Number(wf.freeze_epoch ?? 0);
            const dedupKey = `orch_unfreeze_exp:${runId}:${expiredQs.map((x) => x.id).join(',')}`;
            toUnfreeze.push({
              runId,
              freezeEpoch: epoch,
              frozenAtIso: wf.queue_freeze_since_at,
              dedupKey,
              ...(onlyUnfreezeHandoff ? { onlyHandoffClaims: true } : {}),
            });
            enqueueOrchestratorOutboxInTx(hooks.db, {
              dedupKey,
              commandId: expiredQs[0]!.id,
              runId,
              actionKind: 'unfreeze_queued_jobs',
              payload: {
                expectedFreezeEpoch: epoch,
                frozenAtIso: wf.queue_freeze_since_at,
                ...(onlyUnfreezeHandoff ? { onlyHandoffClaims: true } : {}),
              },
              nowIso: ts,
            });
          }
          if (canResume && !hooks.isRunActiveInProcess(runId)) {
            toWake.push(runId);
          }
          sweptRuns.push(runId);
        }
      });
      tx.immediate();
    });

    if (hooks.placementHubBridge) {
      for (const item of toUnfreeze) {
        const expReblockCandidates = collectFreezeEpochReblockCandidates(
          hooks.db,
          item.runId,
          item.freezeEpoch,
        );
        await hooks.placementHubBridge.unfreezeQueuedJobsForRun({
          projectId: hooks.placementHubBridge.projectId,
          runId: item.runId,
          freezeEpoch: item.freezeEpoch,
          frozenAtIso: item.frozenAtIso,
          reblockCandidatesIso: expReblockCandidates,
          ...(item.onlyHandoffClaims ? { onlyHandoffClaims: true } : {}),
        });
        const doneTs = new Date().toISOString();
        await hooks.writeQueue.enqueue(() => {
          hooks.db
            .prepare(
              `update orchestrator_post_commit_outbox
               set completed_at = ?, updated_at = ?
               where dedup_key = ? and completed_at is null`,
            )
            .run(doneTs, doneTs, item.dedupKey);
        });
      }
    }
  });

  for (const runId of toWake) {
    hooks.wakeRunExecution(runId);
  }
  return sweptRuns;
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}
