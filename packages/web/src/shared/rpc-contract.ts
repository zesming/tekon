import { z } from 'zod';
import {
  draftShapeSchema,
  sessionStatusSchema,
  eventVisibilitySchema,
} from '@tekon/core';
import { workbenchProcedureSpecs } from './workbench-contract.js';
export * from './workbench-contract.js';

// ---------------------------------------------------------------------------
// Shared sub-schemas (domain building blocks)
// ---------------------------------------------------------------------------

export const approvalImpactStatusSchema = z.enum([
  'available',
  'none',
  'unavailable',
]);

export const workReadinessSeveritySchema = z.enum(['required', 'recommended']);

export const reviewEvidenceLinkKindSchema = z.enum([
  'artifact',
  'gate-log',
  'audit-event',
  'pr-body',
  'pr-package',
  'diff',
]);

export const reviewGateRetryRecommendationSchema = z.enum([
  'after-fix',
  'after-approval',
  'not-recommended',
]);

export const reviewEvidenceGroupStatusSchema = z.enum([
  'failed',
  'warning',
  'info',
]);

export const reviewEvidenceGroupSeveritySchema = z.enum([
  'required',
  'recommended',
  'context',
]);

// ---------------------------------------------------------------------------
// Input schemas
// ---------------------------------------------------------------------------

export const tokenRunInputSchema = z.object({
  runId: z.string().min(1),
  token: z.string().min(1),
});

export const resumeInputSchema = tokenRunInputSchema.extend({
  confirmStopped: z.boolean().optional(),
  previousJobId: z.string().min(1).nullable().optional(),
  // PD-31：只重跑门禁、不重跑 agent。
  gatesOnly: z.boolean().optional(),
});

export const runRecoverySchema = z.object({
  runStatus: z.string().nullable(),
  cancelRecovery: z.object({
    needsControlRetry: z.boolean(),
    needsObservationRepair: z.boolean(),
    jobId: z.string().nullable(),
    exitStatus: z.enum(['confirmed', 'unconfirmed']),
  }).nullable(),
  resumeRecovery: z.object({
    previousJobId: z.string().nullable(),
    requiresConfirmation: z.boolean(),
  }).nullable(),
});

export const projectRunInputSchema = z
  .object({
    demandText: z.string(),
    token: z.string().min(1),
    requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/, 'REQUEST_ID_INVALID').optional(),
    // 4b: 'goal' runs the built-in single-node goal template (ignores template);
    // omitted/'workflow' keeps the governed delivery-workflow path.
    mode: z.enum(['workflow', 'goal']).optional(),
    // 4d: session profile. autonomous-delivery unlocks auto-prepare delivery
    // (never PR creation — governance red line). Omitted → human-web. review-only
    // is intentionally NOT accepted here: starting a run is itself a mutation, so
    // a run cannot create a read-only session; review-only enforcement is
    // deferred until a dedicated review-only entry point exists (design §1.2.3).
    profile: z.enum(['human-web', 'autonomous-delivery']).optional(),
    template: z.string().optional(),
    agent: z.string().min(1).optional(),
    allowDirtyBase: z.boolean().optional(),
    demandShapePath: z.string().optional(),
    timeoutMs: z.number().optional(),
    noProgressTimeoutMs: z.number().optional(),
    progressHeartbeatMs: z.number().optional(),
    acknowledgeUnrestrictedNetwork: z.boolean().optional(),
    planDigest: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.mode !== 'goal' &&
      (!data.planDigest || data.planDigest.trim() === '')
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'PLAN_DIGEST_REQUIRED: planDigest is required for workflow runs',
        path: ['planDigest'],
      });
    }
  });

export const projectAdmissionInputSchema = z.object({
  token: z.string().min(1),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/, 'REQUEST_ID_INVALID'),
});

export const projectAdmissionIntentInputSchema = z.object({
  token: z.string().min(1),
  // 身份查询不运行准入；真正 project.run 仍重新检查必需摘要和认证。
  run: z.object(projectRunInputSchema.shape).omit({ token: true, requestId: true }).optional(),
});

export const projectHealthInputSchema = z
  .object({
    token: z.string().optional(),
  })
  .optional();

export const projectProviderHealthInputSchema = z.object({
  token: z.string().min(1),
  provider: z.literal('dsh-headless'),
  refresh: z.boolean().optional(),
});

export const draftShapeInputSchema = z.object({
  demandText: z.string(),
  token: z.string().min(1),
});

export const draftShapeApproveInputSchema = z.object({
  shapePath: z.string().min(1),
  token: z.string().min(1),
  actor: z.string().optional(),
});

// 4f-2: plan flow. generatePlan freezes the draft's plan view (hasPlan=true);
// planApprove is a SEPARATE approval from demand approve. planApprove carries an
// actor (who approved the plan); generatePlan does not.
export const draftShapeGeneratePlanInputSchema = z.object({
  shapePath: z.string().min(1),
  token: z.string().min(1),
});

export const draftShapePlanApproveInputSchema = z.object({
  shapePath: z.string().min(1),
  token: z.string().min(1),
  actor: z.string().optional(),
});

export const projectCleanInputSchema = z.object({
  runId: z.string().min(1),
  token: z.string().min(1),
  confirm: z.literal('clean-terminal-runs'),
  dryRun: z.boolean().optional(),
});

export const deliveryCreatePrInputSchema = z.object({
  runId: z.string().min(1),
  token: z.string().min(1).optional(),
  approveHuman: z.literal(true),
  _hubAuthorized: z.boolean().optional(),
  _approvedBy: z.string().optional(),
});

export const decisionInputSchema = z.object({
  confirmStopped: z.boolean().optional(),
  previousJobId: z.string().min(1).nullable().optional(),
  runId: z.string().min(1),
  decisionId: z.string().min(1),
  actor: z.string().min(1),
  note: z.string().optional(),
  token: z.string().min(1),
});

export const projectDetailInputSchema = z.object({
  projectId: z.string().min(1),
});

export const runIdInputSchema = z.object({
  runId: z.string().min(1),
});

export const auditListInputSchema = z.object({
  runId: z.string().min(1),
  nodeId: z.string().optional(),
  gateId: z.string().optional(),
  role: z.string().optional(),
});

export const reviewGetInputSchema = z.object({
  runId: z.string().min(1),
  maxContentChars: z.number().optional(),
});

export const deliveryCiStatusInputSchema = z.object({
  runId: z.string().min(1),
  token: z.string().min(1),
  selector: z.string().optional(),
});

export const workflowPlanInputSchema = z.object({
  template: z.string().optional(),
  mode: z.enum(['workflow', 'goal']).optional(),
  agent: z.string().min(1).optional(),
  profile: z.enum(['human-web', 'autonomous-delivery']).optional(),
  allowDirtyBase: z.boolean().optional(),
  timeoutMs: z.number().optional(),
  noProgressTimeoutMs: z.number().optional(),
  progressHeartbeatMs: z.number().optional(),
});

export const progressListInputSchema = z.object({
  runId: z.string().min(1),
});

export const sessionEventsInputSchema = z.object({
  sessionId: z.string().min(1),
  sinceSeq: z.number().int().nonnegative().optional(),
  // Backward cursor for "load earlier history": when present, the server reads
  // raw rows with seq < beforeSeq (descending) and returns nextBeforeSeq.
  beforeSeq: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(1000).optional(),
});

// ---------------------------------------------------------------------------
// Output schemas — must match mappers.ts output shapes exactly
// ---------------------------------------------------------------------------

export const apiProjectSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    repoPath: z.string(),
    createdAt: z.string(),
  })
  .strict(); // strict: project metadata must not carry extra fields

export const apiWorkflowSchema = z
  .object({
    recovery: runRecoverySchema.optional(),
    executionBinding: z.enum(['frozen', 'legacy-unbound', 'invalid', 'unknown']).optional(),
    id: z.string(),
    projectId: z.string(),
    demandId: z.string(),
    // Human-readable request title + real provider for run lists / detail
    // (report §6.3/§6.4, P1.3/P1.4). Null when not resolvable (e.g. the
    // run/resume mutation return path, which maps from the domain object).
    demandTitle: z.string().nullable(),
    provider: z.string().nullable(),
    status: z.string(),
    currentNodeId: z.string().nullable(),
    admissionState: z.enum(['accepted', 'recovery-required']).optional(),
    filesState: z.enum(['pending', 'ready', 'recovery_required']).optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict(); // strict: workflow/run state must not carry unexpected fields

export const apiArtifactSchema = z
  .object({
    id: z.string(),
    runId: z.string(),
    nodeId: z.string(),
    type: z.string(),
    version: z.number(),
    path: z.string(),
    sha256: z.string(),
    sizeBytes: z.number(),
    summary: z.string().nullable(),
    createdAt: z.string(),
  })
  .strict(); // strict: artifacts must not expose internal build metadata

export const apiGateSchema = z
  .object({
    id: z.string(),
    runId: z.string(),
    nodeId: z.string(),
    gateType: z.string(),
    status: z.string(),
    outputPath: z.string().nullable(),
    durationMs: z.number(),
    retries: z.number(),
    fixAttemptId: z.string().nullable(),
    failureClassification: z.string().nullable(),
    createdAt: z.string(),
  })
  .strict(); // strict: gate records must not leak internal diagnostics

export const apiAuditEventSchema = z
  .object({
    id: z.string(),
    runId: z.string(),
    type: z.string(),
    payload: z.record(z.string(), z.unknown()),
    nodeId: z.string().nullable(),
    gateId: z.string().nullable(),
    role: z.string().nullable(),
    principalId: z.string().nullable().optional(),
    principalKind: z.string().nullable().optional(),
    prevHash: z.string().nullable(),
    hash: z.string(),
    createdAt: z.string(),
  })
  .strict(); // strict: audit events must not carry hidden metadata

// --- Nested types from @tekon/core used in HumanDecisionOutput ---

export const workReadinessCheckSchema = z.object({
  id: z.string(),
  severity: workReadinessSeveritySchema,
  passed: z.boolean(),
  // Optional for tolerance of older/hand-built payloads; the client falls back
  // to passed ? 'passed' : 'failed' when absent.
  state: z.enum(['passed', 'failed', 'not-started']).optional(),
  evidence: z.string(),
});

export const reviewEvidenceLinkSchema = z.object({
  kind: reviewEvidenceLinkKindSchema,
  label: z.string(),
  href: z.string(),
  summary: z.string(),
});

export const approvalSummaryCheckSchema = z.object({
  id: z.string(),
  passed: z.boolean(),
  evidence: z.string(),
});

export const approvalSummaryEvaluationSchema = z.object({
  ready: z.boolean(),
  score: z.number(),
  checks: z.array(approvalSummaryCheckSchema),
});

export const humanApprovalSummarySchema = z.object({
  decisionId: z.string(),
  decisionStatus: z.string(),
  runId: z.string(),
  nodeId: z.string(),
  nodeRole: z.string().nullable(),
  workflowStatus: z.string(),
  demandTitle: z.string(),
  gate: z
    .object({
      id: z.string(),
      type: z.string(),
      status: z.string(),
      failureClassification: z.string().nullable(),
    })
    .nullable(),
  riskLabel: z.string(),
  exactCommand: z.string(),
  requestContext: z.string(),
  impact: z.object({
    status: approvalImpactStatusSchema,
    files: z.array(z.string()),
    reason: z.string().nullable(),
  }),
  readinessFailed: z.array(workReadinessCheckSchema),
  evidenceLinks: z.array(reviewEvidenceLinkSchema),
  approveCommand: z.string(),
  rejectCommand: z.string(),
  webActionHint: z.string(),
  summaryText: z.string(),
});

export const apiHumanDecisionContextGateSchema = z.object({
  id: z.string(),
  type: z.string(),
  status: z.string(),
  nodeId: z.string(),
  outputPath: z.string().nullable(),
  failureClassification: z.string().nullable(),
});

export const apiHumanDecisionContextSchema = z.object({
  request: z.string(),
  exactCommand: z.string(),
  riskLabel: z.string(),
  nodeRole: z.string().nullable(),
  approvalSummary: humanApprovalSummarySchema.nullable(),
  approvalEvaluation: approvalSummaryEvaluationSchema.nullable(),
  gate: apiHumanDecisionContextGateSchema.nullable(),
});

export const apiHumanDecisionSchema = z
  .object({
    id: z.string(),
    runId: z.string(),
    nodeId: z.string(),
    gateResultId: z.string().nullable(),
    status: z.string(),
    actor: z.string().nullable(),
    note: z.string().nullable(),
    // PD-18：门禁请求上下文，与决策备注 note 分离（旧行为下二者共用一列）。
    requestNote: z.string().nullable(),
    createdAt: z.string(),
    decidedAt: z.string().nullable(),
    context: apiHumanDecisionContextSchema,
  })
  .strict(); // strict: decision records must not leak extra fields

// --- Audit verification ---

export const auditVerificationSchema = z.union([
  z.object({ valid: z.literal(true) }),
  z.object({ valid: z.literal(false), brokenEventId: z.string() }),
]);

// --- Review surface sub-schemas ---

export const textPreviewSchema = z.object({
  path: z.string(),
  exists: z.boolean(),
  content: z.string(),
  truncated: z.boolean(),
  sizeBytes: z.number(),
});

export const workReadinessEvaluationSchema = z.object({
  runId: z.string(),
  ready: z.boolean(),
  score: z.number(),
  checks: z.array(workReadinessCheckSchema),
});

export const prePullRequestReadinessCheckSchema = z.object({
  id: z.string(),
  passed: z.boolean(),
  evidence: z.string(),
});

export const prePullRequestReadinessSchema = z.object({
  runId: z.string(),
  ready: z.boolean(),
  checks: z.array(prePullRequestReadinessCheckSchema),
});

export const reviewArtifactSchema = z.object({
  id: z.string(),
  runId: z.string(),
  nodeId: z.string(),
  type: z.string(),
  version: z.number(),
  path: z.string(),
  sha256: z.string(),
  sizeBytes: z.number(),
  summary: z.string().optional(),
  createdAt: z.string(),
  content: textPreviewSchema,
});

export const reviewGateSchema = z.object({
  id: z.string(),
  runId: z.string(),
  nodeId: z.string(),
  gateType: z.string(),
  gateKey: z.string().nullable().optional(),
  status: z.string(),
  outputPath: z.string().nullable().optional(),
  durationMs: z.number(),
  retries: z.number(),
  fixAttemptId: z.string().nullable().optional(),
  failureClassification: z.string().nullable().optional(),
  createdAt: z.string(),
  output: textPreviewSchema.nullable(),
});

export const reviewGateFailureTriageSchema = z.object({
  gateId: z.string(),
  nodeId: z.string(),
  gateType: z.string(),
  status: z.string(),
  classification: z.string(),
  retry: reviewGateRetryRecommendationSchema,
  summary: z.string(),
  suggestedCommand: z.string(),
  logHref: z.string(),
});

export const reviewDiffSummarySchema = z.object({
  branch: z.string(),
  baseBranch: z.string(),
  available: z.boolean(),
  stat: z.string(),
  changedFiles: z.array(z.string()),
  reason: z.string().optional(),
});

export const reviewWorktreeLeaseSchema = z.object({
  id: z.string(),
  nodeId: z.string(),
  role: z.string(),
  worktreePath: z.string(),
  branchName: z.string(),
  createdAt: z.string(),
  releasedAt: z.string().nullable(),
});

export const reviewDeliverySurfaceSchema = z.object({
  status: z.string(),
  prUrl: z.string().nullable(),
  package: textPreviewSchema.nullable(),
  prBody: textPreviewSchema.nullable(),
  diff: reviewDiffSummarySchema,
  worktrees: z.array(reviewWorktreeLeaseSchema),
});

export const reviewEvidenceGroupSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: reviewEvidenceGroupStatusSchema,
  severity: reviewEvidenceGroupSeveritySchema,
  summary: z.string(),
  links: z.array(reviewEvidenceLinkSchema),
});

// NOTE: .strict() intentionally omitted — this is a large, multi-facet review
// surface with many nested arrays. Field drift here is low-risk (read-only UI
// data) and strict validation would be too brittle as sub-schemas evolve.
export const workReviewSurfaceSchema = z.object({
  recovery: runRecoverySchema.optional(),
  executionBinding: z.enum(['frozen', 'legacy-unbound', 'invalid', 'unknown']).optional(),
  admissionState: z.enum(['accepted', 'recovery-required']).optional(),
  filesState: z.enum(['pending', 'ready', 'recovery_required']).optional(),
  runId: z.string(),
  workflowStatus: z.string(),
  // Real provider recorded for the run (report §6.4/P1.4: Run Detail derived
  // the agent as a fixed "—"). Optional/nullable: older runs and the core
  // surface builder do not carry it; the web router enriches from the db.
  provider: z.string().nullable().optional(),
  demand: z.object({
    id: z.string(),
    title: z.string(),
    body: z.string(),
  }),
  readiness: workReadinessEvaluationSchema,
  prePullRequestReadiness: prePullRequestReadinessSchema,
  artifacts: z.array(reviewArtifactSchema),
  gates: z.array(reviewGateSchema),
  gateFailureTriage: z.array(reviewGateFailureTriageSchema),
  delivery: reviewDeliverySurfaceSchema,
  evidenceGroups: z.array(reviewEvidenceGroupSchema),
  nextCommands: z.array(z.string()),
});

// --- Role and Workflow list items ---

export const roleItemSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    source: z.enum(['built-in', 'project']),
    hasSystemPrompt: z.boolean(),
  })
  .strict(); // strict: must not leak systemPrompt or other internal fields

export const workflowItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string().optional(),
  builtin: z.boolean().optional(),
});

// ---------------------------------------------------------------------------
// Compound output schemas for each procedure
// ---------------------------------------------------------------------------

export const projectOverviewCountsSchema = z.object({
  artifacts: z.number(),
  gates: z.number(),
  audit: z.number(),
  pendingApprovals: z.number(),
  roles: z.number(),
  workflows: z.number(),
});

export const projectOverviewOutputSchema = z.object({
  project: apiProjectSchema,
  defaultAgent: z.string(),
  latestRun: apiWorkflowSchema.nullable(),
  counts: projectOverviewCountsSchema,
});

export const projectHealthOutputSchema = z.object({
  credential: z.enum(['not-configured', 'valid', 'invalid']),
  checkedAt: z.string(),
  detail: z.string().optional(),
  dshHeadless: z.enum(['available', 'unavailable']).optional(),
});

export const projectProviderHealthOutputSchema = z.object({
  provider: z.literal('dsh-headless'),
  status: z.enum(['available', 'unavailable']),
  checkedAt: z.string(),
  expiresAt: z.string(),
});

export const projectDetailOutputSchema = z.object({
  project: apiProjectSchema,
  runs: z.array(apiWorkflowSchema),
});

export const runWrapperOutputSchema = z.object({
  run: apiWorkflowSchema,
  // S7b: run/resume enqueue a background job and return immediately; pause/
  // cancel resolve the active job. Optional so legacy shapes still validate.
  sessionId: z.string().optional(),
  jobId: z.string().optional(),
});

/** What the provider check found when a run started or resumed. */
export const providerPreflightOutputSchema = z.object({
  provider: z.enum(['claude-code', 'codex', 'agy']),
  auth: z.enum(['api-key', 'auth-token', 'oauth-token', 'subscription', 'stored-login', 'none', 'unknown']),
  passthroughEnv: z.array(z.string()),
  warnings: z.array(z.string()),
});

export const projectRunOutputSchema = runWrapperOutputSchema.extend({
  requestId: z.string(),
  replayed: z.boolean(),
  admissionState: z.enum(['accepted', 'recovery-required']),
  detail: z.string().optional(),
  preflight: providerPreflightOutputSchema.optional(),
});

export const projectResumeOutputSchema = runWrapperOutputSchema.extend({
  preflight: providerPreflightOutputSchema.optional(),
});

export const projectAdmissionOutputSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('not-found'), requestId: z.string() }),
  z.object({
    state: z.enum(['accepted', 'recovery-required']),
    requestId: z.string(),
    runId: z.string(),
    sessionId: z.string().optional(),
    jobId: z.string().optional(),
    filesState: z.enum(['pending', 'ready', 'recovery_required']),
    detail: z.string().optional(),
  }),
]);

export const projectAdmissionIntentOutputSchema = z.object({
  scope: z.string(),
  fingerprint: z.string().optional(),
  requestId: z.string().optional(),
});

export const projectCleanOutputSchema = z.object({
  runId: z.string(),
  dryRun: z.boolean(),
  /** Planned (dry run) or removed worktrees. */
  worktrees: z.number().int().nonnegative(),
  /** Planned (dry run) or deleted node branches. */
  branches: z.number().int().nonnegative(),
  /** Already gone before this clean. */
  missing: z.number().int().nonnegative(),
  /** Could not be cleaned; details are in the run's audit log. */
  failures: z.number().int().nonnegative(),
});

export const draftShapeOutputSchema = z.object({
  shape: draftShapeSchema,
  shapePath: z.string(),
  reviewPath: z.string(),
  runText: z.string(),
});

export const draftShapeDetailInputSchema = z.object({
  shapePath: z.string().min(1),
  token: z.string().min(1),
});

export const draftShapeDetailOutputSchema = z.object({
  shape: draftShapeSchema,
});

export const draftShapeApproveOutputSchema = z.object({
  shape: draftShapeSchema,
  shapePath: z.string(),
});

// 4f-2: plan flow. generatePlan freezes the plan view; planApprove is a
// SEPARATE approval from demand approve. project.run gates a run on plan
// approval only when hasPlan is set (old drafts exempt — backward compatible).
export const draftShapeGeneratePlanOutputSchema = z.object({
  shape: draftShapeSchema,
  shapePath: z.string(),
});

export const draftShapePlanApproveOutputSchema = z.object({
  shape: draftShapeSchema,
  shapePath: z.string(),
});

export const deliveryPrepareOutputSchema = z.object({
  runId: z.string(),
  branch: z.string(),
  baseBranch: z.string(),
  packagePath: z.string(),
  prBodyPath: z.string(),
  requiresHumanApproval: z.boolean(),
});

export const deliveryCreatePrOutputSchema = z.object({
  runId: z.string(),
  deliveryStatus: z.string(),
  requiresHumanApproval: z.boolean(),
  prUrl: z.string().nullable(),
  failureStage: z.string().nullable(),
  lastError: z.string().nullable(),
  branch: z.string().nullable(),
  baseBranch: z.string().nullable(),
});

export const artifactListOutputSchema = z.object({
  artifacts: z.array(apiArtifactSchema),
});

export const gateListOutputSchema = z.object({
  gates: z.array(apiGateSchema),
  pendingDecisions: z.array(apiHumanDecisionSchema),
});

// PD-22: pending decisions across every run in scope, each carrying its own
// runId and recovery so the global approval queue is no longer limited to the
// latest run.
export const gatePendingAllOutputSchema = z.object({
  pending: z.array(
    z.object({
      runId: z.string(),
      decision: apiHumanDecisionSchema,
      recovery: runRecoverySchema,
    }),
  ),
});

export const decisionOutputSchema = z.object({
  resumeOutcome: z.string().optional(),
  resumeMessage: z.string().optional(),
  recovery: runRecoverySchema.optional(),
  // Soft preflight warnings (login state, passthrough env) for the resume an
  // approval triggers; hard failures are rejected before the decision records.
  preflight: providerPreflightOutputSchema.optional(),
  decision: apiHumanDecisionSchema,
  // S7d/M9: gate.approve resumes the run asynchronously via the job runner and
  // returns the bound session + enqueued job so the client can follow it. reject
  // stays synchronous (blocked) and omits both.
  sessionId: z.string().optional(),
  jobId: z.string().optional(),
});

export const auditListOutputSchema = z.object({
  verification: auditVerificationSchema,
  events: z.array(apiAuditEventSchema),
});

export const roleListOutputSchema = z.object({
  roles: z.array(roleItemSchema),
});

// PD-11：角色详情显式携带 prompt（列表 DTO 仍 strict 不泄密）。
export const roleGetInputSchema = z.object({
  id: z.string(),
});

export const roleGetOutputSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: z.enum(['built-in', 'project', 'user']),
  systemPrompt: z.string(),
  hasProjectOverride: z.boolean(),
  projectPath: z.string(),
});

export const roleUpdatePromptInputSchema = z.object({
  id: z.string(),
  systemPrompt: z.string(),
  token: z.string(),
});

export const roleUpdatePromptOutputSchema = z.object({
  id: z.string(),
  source: z.literal('project'),
  roleDir: z.string(),
});

export const runPlanGateSchema = z.object({
  gateIndex: z.number().int().nonnegative().optional(),
  commandBinding: z.object({
    status: z.enum(['inline', 'resolved', 'not-applicable', 'missing']),
    source: z.enum(['template', 'repo-profile', 'package-json-detection', 'empty-default']),
    commandRef: z.enum(['build', 'typecheck', 'lint', 'test', 'e2e', 'security']).optional(),
    behavior: z.enum(['execute-command', 'skip', 'missing-command', 'builtin-security', 'builtin-security-and-command', 'not-command-gate']),
    fingerprint: z.string().optional(),
  }).optional(),
  nodeId: z.string(),
  role: z.string(),
  type: z.string(),
  requiresHumanApproval: z.boolean(),
  timeoutMs: z.number().optional(),
});

export const runPlanPhaseSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  nodeIds: z.array(z.string()),
});

export const runPlanSchema = z.object({
  digestVersion: z.union([z.literal(2), z.literal(3)]),
  comparisonScope: z.string().optional(),
  mode: z.enum(['workflow', 'goal']),
  roleChain: z.array(z.string()),
  gates: z.array(runPlanGateSchema),
  requiresUnrestrictedNetwork: z.boolean(),
  phases: z.array(runPlanPhaseSummarySchema),
  digest: z.string(),
});

export const workflowListOutputSchema = z.object({
  workflows: z.array(workflowItemSchema),
});

// --- Delivery dry-run and CI status ---

export const deliveryDryRunOutputSchema = z.object({
  runId: z.string(),
  workflowStatus: z.string(),
  artifacts: z.number(),
  gates: z.object({
    total: z.number(),
    passed: z.number(),
  }),
  pendingHumanDecisions: z.number(),
  deliveryStatus: z.string(),
  branch: z.string().nullable(),
  baseBranch: z.string().nullable(),
  prUrl: z.string().nullable(),
  readyForPrepare: z.boolean(),
  // PD-21：与 core evaluatePrePullRequestReadiness 同源的逐项裁决结果，
  // 供 Web 在禁用 Prepare 时展示具体原因（check-labels 负责中文文案）。
  readinessChecks: z.array(
    z.object({
      id: z.string(),
      passed: z.boolean(),
      evidence: z.string(),
    }),
  ),
  dryRun: z.literal(true),
});

export const deliveryCiCheckSchema = z.object({
  name: z.string(),
  state: z.string().nullable(),
  bucket: z.string().nullable(),
  workflow: z.string().nullable().optional(),
  link: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
});

export const deliveryCiStatusOutputSchema = z.object({
  runId: z.string(),
  status: z.string(),
  checks: z.array(deliveryCiCheckSchema),
  prUrl: z.string().nullable().optional(),
  error: z.string().optional(),
});

// --- Progress list ---

// NOTE: .strict() intentionally omitted — 17 fields including activity metadata
// and risk assessment; high churn surface where strict would be too brittle.
export const progressFileSchema = z.object({
  nodeId: z.string().nullable(),
  status: z.string(),
  startedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  elapsedMs: z.number(),
  timeoutMs: z.number().nullable(),
  noProgressTimeoutMs: z.number(),
  timeoutReason: z.string().nullable(),
  // Activity metadata (NOT full content)
  lastOutputAt: z.string().nullable(),
  stdoutBytes: z.number(),
  stderrBytes: z.number(),
  lastOutputDirAt: z.string().nullable(),
  outputDirFileCount: z.number(),
  heartbeatCount: z.number(),
  // Risk assessment
  approachingTimeout: z.boolean(),
  secondsRemaining: z.number(),
  // Redacted command
  redactedCommand: z.string(),
});

export const progressListOutputSchema = z.object({
  runId: z.string(),
  progressFiles: z.array(progressFileSchema),
});

export const sessionActionKindSchema = z.enum([
  'approval',
  'input',
  'failed',
]);

export type SessionActionKind = z.infer<typeof sessionActionKindSchema>;

// Phase 3 3a / Phase 4 P1-04: session read-path. A session entry mirrors the
// core Session metadata plus the run_id column, lastActivityAt, and derived
// needsAction / actionKind projection fields.
// Reuses core's sessionStatusSchema to avoid a drifting duplicate enum.
export const apiSessionSchema = z.object({
  recovery: runRecoverySchema.optional(),
  runStatus: z.string().nullable().optional(),
  executionBinding: z.enum(['frozen', 'legacy-unbound', 'invalid', 'unknown']).optional(),
  admissionState: z.enum(['accepted', 'recovery-required']).optional(),
  filesState: z.enum(['pending', 'ready', 'recovery_required']).optional(),
  id: z.string(),
  workspaceId: z.string(),
  title: z.string().nullable(),
  profile: z.string(),
  status: sessionStatusSchema,
  runId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastActivityAt: z.string(),
  needsAction: z.boolean(),
  actionKind: sessionActionKindSchema.nullable(),
  acknowledgedAt: z.string().nullable().optional(),
});

// session.list takes no client input: the server resolves the current
// workspace from projectRoot and returns its id (M2 — the client has no
// workspaceId to supply).
export const sessionListOutputSchema = z.object({
  workspaceId: z.string(),
  sessions: z.array(apiSessionSchema),
});

export const sessionGetInputSchema = z.object({
  sessionId: z.string().min(1),
});

export const sessionGetOutputSchema = z.object({
  session: apiSessionSchema,
});

export const sessionAcknowledgeInputSchema = z.object({
  sessionId: z.string().min(1),
});

export const sessionAcknowledgeOutputSchema = z.object({
  acknowledgedAt: z.string().nullable(),
});

export const sessionPresentedEventSchema = z.object({
  seq: z.number(),
  type: z.string(),
  timestamp: z.string(),
  payload: z.record(z.string(), z.unknown()),
  visibility: eventVisibilitySchema,
  modelVisible: z.boolean(),
  correlationId: z.string().nullable(),
});

export const sessionEventsOutputSchema = z.object({
  events: z.array(sessionPresentedEventSchema),
  hasMore: z.boolean(),
  latestSeq: z.number(),
  // Backward-cursor continuation: the smallest raw seq the server examined
  // (next request uses beforeSeq = this value). Null only for a backward
  // request when no older raw rows remain — the client's sole "reached the
  // start" signal. Absent for forward (sinceSeq) requests.
  nextBeforeSeq: z.number().int().nonnegative().nullable().optional(),
});

// ---------------------------------------------------------------------------
// Procedure specs — the single source of truth for every RPC endpoint
// ---------------------------------------------------------------------------

export const procedureSpecs = {
  'project.list': {
    auth: 'session' as const,
    input: z.undefined(),
    output: z.array(apiProjectSchema),
  },
  'project.overview': {
    auth: 'session' as const,
    input: z.undefined(),
    output: projectOverviewOutputSchema,
  },
  'project.health': {
    auth: 'none' as const,
    input: projectHealthInputSchema,
    output: projectHealthOutputSchema,
  },
  'project.providerHealth': {
    auth: 'token' as const,
    input: projectProviderHealthInputSchema,
    output: projectProviderHealthOutputSchema,
  },
  'project.detail': {
    auth: 'session' as const,
    input: projectDetailInputSchema,
    output: projectDetailOutputSchema,
  },
  'project.pause': {
    auth: 'token' as const,
    input: tokenRunInputSchema,
    output: runWrapperOutputSchema,
  },
  'project.run': {
    auth: 'token' as const,
    input: projectRunInputSchema,
    output: projectRunOutputSchema,
  },
  'project.admission': {
    auth: 'token' as const,
    input: projectAdmissionInputSchema,
    output: projectAdmissionOutputSchema,
  },
  'project.admissionIntent': {
    auth: 'token' as const,
    input: projectAdmissionIntentInputSchema,
    output: projectAdmissionIntentOutputSchema,
  },
  'project.resume': {
    auth: 'token' as const,
    input: resumeInputSchema,
    output: projectResumeOutputSchema,
  },
  'project.cancel': {
    auth: 'token' as const,
    input: tokenRunInputSchema,
    output: runWrapperOutputSchema,
  },
  'project.clean': {
    auth: 'token' as const,
    input: projectCleanInputSchema,
    output: projectCleanOutputSchema,
  },

  'draftShape.shape': {
    auth: 'token' as const,
    input: draftShapeInputSchema,
    output: draftShapeOutputSchema,
  },
  'draftShape.detail': {
    auth: 'token' as const,
    input: draftShapeDetailInputSchema,
    output: draftShapeDetailOutputSchema,
  },
  'draftShape.approve': {
    auth: 'token' as const,
    input: draftShapeApproveInputSchema,
    output: draftShapeApproveOutputSchema,
  },
  // 4f-2: plan flow. generatePlan freezes the plan view; planApprove is a
  // SEPARATE approval from demand approve. project.run gates a run on plan
  // approval only when hasPlan is set (old drafts exempt — backward compatible).
  'draftShape.generatePlan': {
    auth: 'token' as const,
    input: draftShapeGeneratePlanInputSchema,
    output: draftShapeGeneratePlanOutputSchema,
  },
  'draftShape.planApprove': {
    auth: 'token' as const,
    input: draftShapePlanApproveInputSchema,
    output: draftShapePlanApproveOutputSchema,
  },

  'delivery.prepare': {
    auth: 'token' as const,
    input: z.object({
      runId: z.string().min(1),
      token: z.string().min(1).optional(),
      _hubAuthorized: z.boolean().optional(),
    }),
    output: deliveryPrepareOutputSchema,
  },
  'delivery.createPr': {
    auth: 'token' as const,
    input: deliveryCreatePrInputSchema,
    output: deliveryCreatePrOutputSchema,
  },
  'delivery.dryRun': {
    auth: 'token' as const,
    input: z.object({
      runId: z.string().min(1),
      token: z.string().min(1).optional(),
      _hubAuthorized: z.boolean().optional(),
    }),
    output: deliveryDryRunOutputSchema,
  },
  'delivery.ciStatus': {
    auth: 'token' as const,
    input: deliveryCiStatusInputSchema,
    output: deliveryCiStatusOutputSchema,
  },

  'artifact.list': {
    auth: 'session' as const,
    input: runIdInputSchema,
    output: artifactListOutputSchema,
  },

  'gate.list': {
    auth: 'session' as const,
    input: runIdInputSchema,
    output: gateListOutputSchema,
  },
  'gate.pendingAll': {
    auth: 'session' as const,
    input: z.undefined(),
    output: gatePendingAllOutputSchema,
  },
  'gate.approve': {
    auth: 'token' as const,
    input: decisionInputSchema,
    output: decisionOutputSchema,
  },
  'gate.reject': {
    auth: 'token' as const,
    input: decisionInputSchema,
    output: decisionOutputSchema,
  },

  'audit.list': {
    auth: 'session' as const,
    input: auditListInputSchema,
    output: auditListOutputSchema,
  },

  'review.get': {
    auth: 'session' as const,
    input: reviewGetInputSchema,
    output: workReviewSurfaceSchema,
  },

  'role.list': {
    auth: 'session' as const,
    input: z.undefined(),
    output: roleListOutputSchema,
  },
  'role.get': {
    auth: 'session' as const,
    input: roleGetInputSchema,
    output: roleGetOutputSchema,
  },
  'role.updatePrompt': {
    auth: 'token' as const,
    input: roleUpdatePromptInputSchema,
    output: roleUpdatePromptOutputSchema,
  },

  'workflow.list': {
    auth: 'none' as const,
    input: z.undefined(),
    output: workflowListOutputSchema,
  },
  'workflow.plan': {
    auth: 'none' as const,
    input: workflowPlanInputSchema,
    output: runPlanSchema,
  },

  'progress.list': {
    auth: 'session' as const,
    input: progressListInputSchema,
    output: progressListOutputSchema,
  },

  // Phase 3 3a: session read-path. Both are auth:'session' (require the
  // x-session-token header) — the client's rpc-client must send it (M1 fix).
  'session.list': {
    auth: 'session' as const,
    input: z.undefined(),
    output: sessionListOutputSchema,
  },
  'session.get': {
    auth: 'session' as const,
    input: sessionGetInputSchema,
    output: sessionGetOutputSchema,
  },
  'session.acknowledge': {
    auth: 'session' as const,
    input: sessionAcknowledgeInputSchema,
    output: sessionAcknowledgeOutputSchema,
  },
  'session.events': {
    auth: 'session' as const,
    input: sessionEventsInputSchema,
    output: sessionEventsOutputSchema,
  },

  ...workbenchProcedureSpecs,
} as const;

// ---------------------------------------------------------------------------
// Derived type utilities
// ---------------------------------------------------------------------------

export type ProcedureName = keyof typeof procedureSpecs;

export type RpcProcedureMap = {
  [P in ProcedureName]: {
    input: z.input<(typeof procedureSpecs)[P]['input']>;
    output: z.output<(typeof procedureSpecs)[P]['output']>;
  };
};
