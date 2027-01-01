import {
  evaluateHumanApprovalSummary,
  readRunRecovery,
  classifyExecutionBinding,
  type TekonDatabase,
  type WorkflowInstance,
} from '@tekon/core';

import type {
  ArtifactOutput,
  AuditEventOutput,
  GateOutput,
  HumanDecisionOutput,
  ProjectOutput,
  WorkflowOutput,
} from './context.js';
import type {
  ArtifactRow,
  GateRow,
  HumanDecisionRow,
  NodeRow,
  ProjectRow,
  WorkflowRow,
} from './rows.js';
import { getGate, getNode, demandTitleById, runProviderName } from './queries.js';
import { redactObject } from './redaction.js';

export function mapProject(project: ProjectRow): ProjectOutput {
  return {
    id: project.id,
    name: project.name,
    repoPath: project.repo_path,
    createdAt: project.created_at,
  };
}

export function mapWorkflow(
  run: WorkflowRow,
  enrich?: { db: TekonDatabase },
): WorkflowOutput {
  const readiness = enrich ? admissionProjection(enrich.db, run.id) : {};
  return {
    ...readiness,
    ...(enrich ? recoveryProjection(enrich.db, run.id) : {}),
    id: run.id,
    projectId: run.project_id,
    demandId: run.demand_id,
    demandTitle: enrich ? demandTitleById(enrich.db, run.demand_id) : null,
    provider: enrich ? runProviderName(enrich.db, run.id) : null,
    status: run.status,
    currentNodeId: run.current_node_id,
    createdAt: run.created_at,
    updatedAt: run.updated_at,
  };
}

export function recoveryProjection(db: TekonDatabase, runId: string | null) {
  return { recovery: runId ? readRunRecovery(db, runId) : {
    runStatus: null, cancelRecovery: null, resumeRecovery: null,
  } };
}

export function admissionProjection(db: TekonDatabase, runId: string | null): Pick<WorkflowOutput, 'admissionState' | 'filesState' | 'executionBinding'> {
  if (!runId) return {};
  const admission = db.prepare('select files_state from run_admissions where run_id = ?').get(runId) as
    { files_state: 'pending' | 'ready' | 'recovery_required' } | undefined;
  const admissionState = admission ? (admission.files_state === 'ready' ? 'accepted' : 'recovery-required') : undefined;
  // 直接读取持久字段，不经可丢失非法值的领域解析；分类不替代执行完整性校验。
  const plan = db.prepare('select plan_snapshot, plan_digest, kind from workflow_instances where id = ?').get(runId) as
    { plan_snapshot: string | null; plan_digest: string | null; kind: 'workflow' | 'goal' } | undefined;
  return {
    executionBinding: plan ? classifyExecutionBinding({
      planSnapshot: plan.plan_snapshot, planDigest: plan.plan_digest,
      kind: plan.kind, hasAdmission: Boolean(admission),
    }) : 'unknown',
    ...(admissionState ? { admissionState } : {}),
    ...(admission ? { filesState: admission.files_state } : {}),
  };
}

export function mapWorkflowFromDomain(run: WorkflowInstance): WorkflowOutput {
  return {
    id: run.id,
    projectId: run.projectId,
    demandId: run.demandId,
    // The domain result of a start/resume/cancel mutation does not carry the
    // demand title or provider; the client refetches list/detail for those.
    demandTitle: null,
    provider: null,
    status: run.status,
    currentNodeId: run.currentNodeId ?? null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

export function mapArtifact(artifact: ArtifactRow): ArtifactOutput {
  return redactObject({
    id: artifact.id,
    runId: artifact.run_id,
    nodeId: artifact.node_id,
    type: artifact.type,
    version: artifact.version,
    path: artifact.path,
    sha256: artifact.sha256,
    sizeBytes: artifact.size_bytes,
    summary: artifact.summary,
    createdAt: artifact.created_at,
  }) as ArtifactOutput;
}

export function mapGate(gate: GateRow): GateOutput {
  return {
    id: gate.id,
    runId: gate.run_id,
    nodeId: gate.node_id,
    gateType: gate.gate_type,
    status: gate.status,
    outputPath: gate.output_path,
    durationMs: gate.duration_ms,
    retries: gate.retries,
    fixAttemptId: gate.fix_attempt_id,
    failureClassification: gate.failure_classification,
    createdAt: gate.created_at,
  };
}

export function mapAuditEvent(
  event: {
    id: string;
    runId: string;
    type: string;
    payload: Record<string, unknown>;
    principalId?: string | null;
    principalKind?: string | null;
    prevHash?: string | null;
    hash: string;
    createdAt: string;
  },
  nodeById: Map<string, NodeRow>,
): AuditEventOutput {
  const nodeId = stringValue(event.payload.nodeId);
  const gateId =
    stringValue(event.payload.gateResultId) ??
    stringValue(event.payload.gateId);
  const role =
    stringValue(event.payload.role) ??
    (nodeId ? (nodeById.get(nodeId)?.role ?? null) : null);
  return redactObject({
    id: event.id,
    runId: event.runId,
    type: event.type,
    payload: event.payload,
    nodeId,
    gateId,
    role,
    principalId: event.principalId ?? null,
    principalKind: event.principalKind ?? null,
    prevHash: event.prevHash ?? null,
    hash: event.hash,
    createdAt: event.createdAt,
  }) as AuditEventOutput;
}

export function matchesAuditFilters(
  event: AuditEventOutput,
  filters: { nodeId?: string; gateId?: string; role?: string },
): boolean {
  if (filters.nodeId && event.nodeId !== filters.nodeId) {
    return false;
  }
  if (filters.gateId && event.gateId !== filters.gateId) {
    return false;
  }
  if (filters.role && event.role !== filters.role) {
    return false;
  }
  return true;
}

export function mapHumanDecision(
  db: TekonDatabase,
  decision: HumanDecisionRow,
  approvalSummary: Awaited<
    ReturnType<typeof import('@tekon/core').createHumanApprovalSummary>
  > | null = null,
): HumanDecisionOutput {
  const gate = getGate(db, decision.gate_result_id);
  const node = getNode(db, decision.node_id);
  // PD-18：请求上下文与决策备注分离；旧行无 request_note 时回落 note。
  const requestNote = decision.request_note ?? decision.note;
  return redactObject({
    id: decision.id,
    runId: decision.run_id,
    nodeId: decision.node_id,
    gateResultId: decision.gate_result_id,
    status: decision.status,
    actor: decision.actor,
    note: decision.note,
    // 与 context.request 及 core 审批摘要同一回落：旧行无 request_note 时
    // 顶层 requestNote 也回落到 note，避免同一记录两处投影不一致。
    requestNote: requestNote ?? null,
    createdAt: decision.created_at,
    decidedAt: decision.decided_at,
    context: {
      request: requestNote ?? 'No request context recorded.',
      exactCommand: extractExactCommand(requestNote),
      riskLabel: deriveRiskLabel(requestNote, gate),
      nodeRole: node?.role ?? null,
      approvalSummary,
      approvalEvaluation: approvalSummary
        ? evaluateHumanApprovalSummary(approvalSummary)
        : null,
      gate: gate
        ? {
            id: gate.id,
            type: gate.gate_type,
            status: gate.status,
            nodeId: gate.node_id,
            outputPath: gate.output_path,
            failureClassification: gate.failure_classification,
          }
        : null,
    },
  }) as HumanDecisionOutput;
}

export function mapHumanDecisionRow(
  db: TekonDatabase,
  decision: {
    id: string;
    runId: string;
    nodeId: string;
    gateResultId?: string | null;
    status: string;
    actor?: string | null;
    note?: string | null;
    createdAt: string;
    decidedAt?: string | null;
  },
): HumanDecisionOutput {
  return mapHumanDecision(db, {
    id: decision.id,
    run_id: decision.runId,
    node_id: decision.nodeId,
    gate_result_id: decision.gateResultId ?? null,
    status: decision.status,
    actor: decision.actor ?? null,
    note: decision.note ?? null,
    created_at: decision.createdAt,
    decided_at: decision.decidedAt ?? null,
  });
}

function extractExactCommand(note?: string | null): string {
  if (!note) {
    return 'not recorded';
  }
  const commandLine = /(?:exactCommand|command):\s*([^\n]+)/iu.exec(note);
  if (commandLine?.[1]) {
    return commandLine[1].trim();
  }
  const approvalLine = /Command requires approval:\s*([^\n]+)/iu.exec(note);
  if (approvalLine?.[1]) {
    return approvalLine[1].trim();
  }
  return 'not recorded';
}

function deriveRiskLabel(note: string | null, gate: GateRow | null): string {
  const riskLine = /risk:\s*([a-z-]+)/iu.exec(note ?? '');
  if (riskLine?.[1]) {
    return riskLine[1].toLowerCase();
  }
  if (gate?.gate_type === 'human') {
    return 'human-control';
  }
  if (gate?.failure_classification) {
    return gate.failure_classification;
  }
  return 'normal';
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}
