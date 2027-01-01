import { z } from 'zod';

const agentStatusSchema = z.enum([
  'ready',
  'unauthenticated',
  'not_installed',
  'unsupported',
]);

export const discoveredAgentSchema = z.object({
  id: z.string(),
  name: z.string(),
  iconKey: z.string(),
  status: agentStatusSchema,
  executable: z.boolean().optional(),
  authKind: z.string().optional(),
  version: z.string().optional(),
  loginHint: z.string().optional(),
  installHint: z.string().optional(),
  unsupportedHint: z.string().optional(),
  models: z.array(z.string()),
  efforts: z.array(z.string()),
  modelEfforts: z.record(z.string(), z.array(z.string())).optional(),
  capabilities: z.array(z.string()).optional(),
  source: z.enum(['built-in', 'user-config']),
});

export const agentDiscoverySnapshotSchema = z.object({
  probedAt: z.string(),
  agents: z.array(discoveredAgentSchema),
});

export const workbenchPreferencesSchema = z.object({
  defaultOrchestrator: z.string(),
  compactThreshold: z.enum(['75', '85', 'manual']),
  autoArchiveLogs: z.boolean(),
  theme: z.enum(['light', 'dark']),
  contentWidth: z.enum(['normal', 'wide', 'full']),
  railMode: z.enum(['top', 'right']),
});

export const prefsGetOutputSchema = z.object({
  workspace: z.object({ name: z.string(), path: z.string() }),
  prefs: workbenchPreferencesSchema,
});

export const prefsUpdateInputSchema = workbenchPreferencesSchema.partial();

export const roleMcpRefSchema = z.object({
  id: z.string().min(1),
  required: z.boolean().default(false),
});

export const roleFallbackCandidateSchema = z.object({
  driver: z.string().min(1),
  model: z.string().min(1),
  effort: z.string().optional(),
});

export const fallbackPolicySchema = z.enum([
  'cross_provider',
  'same_provider',
  'pin',
  'ask',
]);

export const nodePlacementRpcSchema = z
  .object({
    mode: z.enum(['local', 'prefer', 'pin']),
    workerId: z.string().trim().min(1).max(128).optional(),
    targetOs: z.enum(['darwin', 'linux', 'win32']).optional(),
    preferredLabels: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
    queueTtlMs: z.number().int().positive().max(86_400_000).optional(),
    noProgressTimeoutMs: z.number().int().positive().max(86_400_000).optional(),
  })
  .strict();

export const orchestratorSoftPlacementRpcSchema = z
  .object({
    mode: z.literal('prefer'),
    workerId: z.string().trim().min(1).max(128).optional(),
    targetOs: z.enum(['darwin', 'linux', 'win32']).optional(),
    preferredLabels: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  })
  .strict();

export const roleRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  builtIn: z.boolean(),
  overridden: z.boolean(),
  source: z.enum(['built-in', 'user', 'project']).optional(),
  category: z.enum(['general', 'delivery']),
  driver: z.string(),
  model: z.string(),
  effort: z.string(),
  isolated: z.boolean(),
  executionTarget: z.enum(['local', 'external', 'human']).optional(),
  placement: nodePlacementRpcSchema.optional(),
  capabilities: z.array(z.string()).optional(),
  skills: z.array(z.string()).optional(),
  mcps: z.array(roleMcpRefSchema).optional(),
  fallbacks: z.array(roleFallbackCandidateSchema).optional(),
  fallbackPolicy: fallbackPolicySchema.optional(),
  fallbackOnAuthError: z.boolean().optional(),
  maxCostMultiplier: z.number().optional(),
  systemPrompt: z.string(),
});

export const linearWorkflowNodeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  workspace: z.enum(['worktree', 'in-place', 'none']).optional(),
  docKey: z.string().optional(),
  expectedDoc: z.string().optional(),
  overrideDriver: z.string().optional(),
  overrideModel: z.string().optional(),
  overrideEffort: z.string().optional(),
  overridePrompt: z.string().optional(),
  contextMode: z.enum(['auto', 'full', 'isolated', 'reuse']).optional(),
  confirmAfter: z.boolean().optional(),
  executionTarget: z.enum(['local', 'external', 'human']).optional(),
  placement: nodePlacementRpcSchema.optional(),
  requires: z.array(z.string()).optional(),
  dependsOn: z.array(z.string()).optional(),
  writeScope: z.array(z.string()).optional(),
  merge: z.boolean().optional(),
  fallbackPolicy: fallbackPolicySchema.optional(),
});

export const linearWorkflowRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  builtIn: z.boolean(),
  overridden: z.boolean(),
  category: z.enum(['general', 'delivery']),
  nodes: z.array(linearWorkflowNodeSchema),
});

export const taskListItemSchema = z.object({
  runId: z.string(),
  sessionId: z.string().nullable(),
  executor: z.enum(['workbench', 'legacy']),
  canControl: z.boolean(),
  title: z.string(),
  mode: z.enum(['static', 'dynamic']),
  templateName: z.string(),
  status: z.string(),
  pauseReason: z.string().nullable(),
  blueprintStatus: z.string().nullable(),
  uiCategory: z.enum(['running', 'attention', 'done']),
  progressLabel: z.string(),
  completedNodes: z.number(),
  totalNodes: z.number(),
  updatedAt: z.string(),
  createdAt: z.string(),
});

export const solidifiedDocSchema = z.object({
  id: z.string(),
  source: z.enum(['artifact', 'attachment']),
  runId: z.string(),
  nodeId: z.string().nullable(),
  docKey: z.string(),
  title: z.string(),
  version: z.number(),
  summary: z.string(),
  pinned: z.boolean(),
  archived: z.boolean(),
  sizeBytes: z.number(),
  createdAt: z.string(),
  versions: z.array(z.number()),
});

export const contextGeneralEntrySchema = z.object({
  id: z.string(),
  kind: z.enum([
    'goal',
    'handoff',
    'constraint',
    'rework_feedback',
    'compaction_summary',
    'followup',
    'human_answer',
  ]),
  nodeId: z.string().nullable(),
  content: z.string(),
  status: z.enum(['active', 'queued_next', 'compacted', 'superseded']),
  attemptGeneration: z.number().optional(),
  createdAt: z.string(),
});

export const contextArchiveEntrySchema = z.object({
  id: z.string(),
  nodeId: z.string().nullable(),
  kind: z.enum(['private_trace', 'doc_snapshot', 'compacted_history']),
  title: z.string(),
  summary: z.string(),
  filePath: z.string(),
  byteSize: z.number(),
  mounted: z.boolean(),
  createdAt: z.string(),
  content: z.string().optional(),
});

export const followUpTurnSchema = z.object({
  id: z.string(),
  runId: z.string(),
  roleId: z.string(),
  driver: z.string(),
  model: z.string().nullable(),
  userText: z.string(),
  assistantText: z.string(),
  createdAt: z.string(),
});

export const dynamicBlueprintNodeRpcSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  roleId: z.string().min(1),
  docKey: z.string().optional(),
  expectedDoc: z.string().optional(),
  reason: z.string().optional(),
  confirmAfter: z.boolean().optional(),
  overrideDriver: z.string().optional(),
  overrideModel: z.string().optional(),
  overrideEffort: z.string().optional(),
  contextMode: z.enum(['auto', 'full', 'isolated', 'reuse']).optional(),
  executionTarget: z.enum(['local', 'external', 'human']).optional(),
  placement: nodePlacementRpcSchema.optional(),
  requires: z.array(z.string()).optional(),
  dependsOn: z.array(z.string()).optional(),
  writeScope: z.array(z.string()).optional(),
  merge: z.boolean().optional(),
  fallbackPolicy: fallbackPolicySchema.optional(),
  recommendation: z
    .object({
      driver: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      reason: z.string().optional(),
    })
    .optional(),
});

export const artifactDescriptorRpcSchema = z.object({
  kind: z.enum(['inline', 'evidence', 'output_doc', 'git_bundle']),
  sha256: z.string(),
  sizeBytes: z.number(),
  location: z.union([
    z.object({ type: z.literal('inline') }),
    z.object({ type: z.literal('evidence_store'), relPath: z.string() }),
    z.object({ type: z.literal('hub_worker_artifact'), artifactId: z.string() }),
    z.object({ type: z.literal('git_ref'), ref: z.string(), commit: z.string() }),
  ]),
});

export const evidenceItemSchema = z.object({
  id: z.string(),
  runId: z.string(),
  nodeId: z.string().nullable(),
  externalTaskId: z.string().nullable(),
  kind: z.enum(['screenshot', 'recording', 'log', 'json', 'file']),
  title: z.string(),
  mimeType: z.string(),
  filePath: z.string(),
  sha256: z.string(),
  sizeBytes: z.number(),
  descriptor: artifactDescriptorRpcSchema.optional(),
  metadata: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
});

export const externalTaskSchema = z.object({
  id: z.string(),
  runId: z.string(),
  nodeId: z.string(),
  attemptId: z.string(),
  requestId: z.string(),
  status: z.enum([
    'offered',
    'submitted',
    'verified',
    'completed',
    'rejected',
    'expired',
    'cancelled',
  ]),
  targetAgent: z.string().nullable(),
  requiredCapabilities: z.array(z.string()),
  bundleDir: z.string(),
  inputDigest: z.string(),
  sourceCommit: z.string().nullable(),
  idempotencyKey: z.string().nullable(),
  executorIdentity: z.string().nullable(),
  summary: z.string().nullable(),
  result: z.record(z.string(), z.unknown()).nullable(),
  rejectionReason: z.string().nullable(),
  expiresAt: z.string(),
  createdAt: z.string(),
  submittedAt: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  updatedAt: z.string(),
});

export const externalHandoffViewSchema = z.object({
  task: externalTaskSchema,
  copyablePrompt: z.string(),
  executionPrompt: z.string().optional(),
  bundleDir: z.string(),
  handoffToken: z.string().optional(),
  evidenceItems: z.array(evidenceItemSchema),
});

export const executionAttemptSchema = z.object({
  id: z.string(),
  runId: z.string(),
  nodeId: z.string().nullable(),
  kind: z.enum(['node', 'planning', 'followup', 'repair', 'external']),
  roleId: z.string(),
  attemptGeneration: z.number(),
  status: z.string(),
  driver: z.string().nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  promptPath: z.string().nullable(),
  promptSha256: z.string().nullable(),
  contextManifestPath: z.string().nullable(),
  contextManifestSha256: z.string().nullable(),
  sourceCommit: z.string().nullable(),
  inputTokens: z.number().nullable(),
  cachedInputTokens: z.number().nullable(),
  cacheWriteTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  totalInputTokens: z.number().nullable(),
  cacheReusePercent: z.number().nullable(),
  costUsd: z.number().nullable(),
  durationMs: z.number().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.string(),
  completedAt: z.string().nullable(),
});

export const providerInvocationSchema = z.object({
  id: z.string(),
  attemptId: z.string(),
  runId: z.string(),
  nodeId: z.string().nullable(),
  driver: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  resumeThreadId: z.string().nullable(),
  returnedThreadId: z.string().nullable(),
  resumeFallback: z.boolean(),
  exitCode: z.number().nullable(),
  timedOut: z.boolean(),
  cancelled: z.boolean(),
  stdoutPath: z.string().nullable(),
  stderrPath: z.string().nullable(),
  inputTokens: z.number().nullable(),
  cachedInputTokens: z.number().nullable(),
  cacheWriteTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  totalInputTokens: z.number().nullable(),
  cacheReusePercent: z.number().nullable(),
  costUsd: z.number().nullable(),
  durationMs: z.number().nullable(),
  createdAt: z.string(),
});

export const auditSummarySchema = z.union([
  z.object({
    valid: z.literal(true),
    eventCount: z.number(),
    coverageStatus: z.enum(['empty', 'present']),
    headHash: z.string().nullable(),
  }),
  z.object({
    valid: z.literal(false),
    brokenEventId: z.string(),
    eventCount: z.number(),
    coverageStatus: z.literal('present'),
  }),
]);

export const nodeExecutionTargetSchema = z.enum(['local', 'external', 'human']);

export const taskNodeViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
  status: z.string(),
  order: z.number(),
  driver: z.string(),
  model: z.string(),
  effort: z.string(),
  contextMode: z.enum(['auto', 'full', 'isolated', 'reuse']),
  executionTarget: nodeExecutionTargetSchema.default('local'),
  resolvedExecutionTarget: nodeExecutionTargetSchema.optional(),
  workspace: z.enum(['worktree', 'none']).optional(),
  requiresWrite: z.boolean().optional(),
  requiresCapabilities: z.array(z.string()).default([]),
  docKey: z.string().nullable(),
  expectedDoc: z.string().nullable(),
  confirmAfter: z.boolean(),
  attemptGeneration: z.number(),
  reworkCount: z.number(),
  durationMs: z.number().nullable(),
  tokenInput: z.number().nullable(),
  tokenCached: z.number().nullable(),
  tokenCacheWrite: z.number().nullable().optional(),
  tokenOutput: z.number().nullable(),
  cacheReusePercent: z.number().nullable(),
  costUsd: z.number().nullable().optional(),
  handoffBrief: z.string().nullable(),
  traceSummary: z.string().nullable(),
  traceLines: z.array(z.string()),
  errorMessage: z.string().nullable(),
  reuseAnchorOrder: z.number().nullable(),
  reuseMode: z.enum(['new', 'isolated', 'reuse', 'reset']),
  dependencies: z.array(z.string()).optional(),
  writeScope: z.array(z.string()).optional(),
  isMergeNode: z.boolean().optional(),
  branchName: z.string().nullable().optional(),
  commitSha: z.string().nullable().optional(),
  fallbackState: z.record(z.string(), z.unknown()).nullable().optional(),
  placement: nodePlacementRpcSchema.nullable().optional(),
  activeOwnerKind: z.string().nullable().optional(),
  activeWorkerJobId: z.string().nullable().optional(),
  activeWorkerAttempt: z.number().nullable().optional(),
  resolvedWorkerId: z.string().nullable().optional(),
  pauseReason: z.string().nullable().optional(),
  attentionMessage: z.string().nullable().optional(),
  lastDiagnosticCode: z.string().nullable().optional(),
  lastDiagnosticSource: z.string().nullable().optional(),
});

export const runQuestionViewSchema = z.object({
  id: z.string(),
  runId: z.string(),
  nodeId: z.string().nullable(),
  askedByPrincipalId: z.string(),
  askedByPrincipalKind: z.string(),
  questionText: z.string(),
  options: z.array(z.string()),
  status: z.enum(['open', 'answered', 'expired', 'cancelled']),
  expiresAt: z.string().nullable(),
  answerText: z.string().nullable(),
  selectedOption: z.string().nullable(),
  answeredByPrincipalId: z.string().nullable(),
  answeredByPrincipalKind: z.string().nullable(),
  answeredAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const persistedMergeStateSchema = z.object({
  mergeNodeId: z.string(),
  deliveryRef: z.string(),
  baseSha: z.string(),
  tempHeadSha: z.string(),
  worktreePath: z.string(),
  completedBranches: z.array(
    z.object({
      nodeId: z.string(),
      branchName: z.string(),
      commitSha: z.string(),
    }),
  ),
  conflictingBranch: z
    .object({
      nodeId: z.string(),
      branchName: z.string(),
      commitSha: z.string(),
    })
    .nullable(),
  remainingBranches: z.array(
    z.object({
      nodeId: z.string(),
      branchName: z.string(),
      commitSha: z.string(),
    }),
  ),
  conflictFiles: z.array(z.string()),
  decisionVersion: z.number(),
});

export const runBudgetLimitsRpcSchema = z
  .object({
    maxTokens: z.number().int().positive().optional(),
    maxCostUsd: z.number().positive().optional(),
    maxAttempts: z.number().int().positive().optional(),
    maxReassignments: z.number().int().positive().optional(),
    maxParallelFanout: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.maxTokens !== undefined ||
      v.maxCostUsd !== undefined ||
      v.maxAttempts !== undefined ||
      v.maxReassignments !== undefined ||
      v.maxParallelFanout !== undefined,
    { message: 'INVALID_BUDGET_LIMITS: 预算对象至少需设置一项上限，清空预算请显式传 null。' },
  );

export const runBudgetSnapshotRpcSchema = z.object({
  limits: runBudgetLimitsRpcSchema.nullable(),
  usage: z.object({
    tokens: z.number(),
    costUsd: z.number(),
    attempts: z.number(),
    reassignments: z.number(),
    activeFanout: z.number(),
    reservedTokens: z.number(),
    reservedCostUsd: z.number(),
    reservedAttempts: z.number(),
    reservedReassignments: z.number(),
    unknownTokensCount: z.number().optional(),
    unknownCostCount: z.number(),
  }),
  budgetFactVersion: z.number().int().min(0).optional(),
  acknowledgedUnknownTokensRowid: z.number().int().min(0).optional(),
  acknowledgedUnknownCostRowid: z.number().int().min(0).optional(),
  acknowledgedUnknownTokensMaxRowid: z.number().int().min(0).optional(),
  acknowledgedUnknownCostMaxRowid: z.number().int().min(0).optional(),
  unresolvedUnknownTokensMaxRowid: z.number().int().min(0).optional(),
  unresolvedUnknownCostMaxRowid: z.number().int().min(0).optional(),
  budgetStopActive: z.boolean().optional(),
  trip: z
    .object({
      dimension: z.string(),
      reason: z.string(),
      limit: z.number(),
      current: z.number(),
      projected: z.number(),
      trippedAt: z.string(),
    })
    .nullable(),
});

export const taskDetailViewSchema = z.object({
  runId: z.string(),
  sessionId: z.string().nullable(),
  executor: z.enum(['workbench', 'legacy']),
  canControl: z.boolean(),
  title: z.string(),
  prompt: z.string(),
  mode: z.enum(['static', 'dynamic']),
  templateId: z.string().nullable(),
  templateName: z.string(),
  status: z.string(),
  pauseReason: z.string().nullable(),
  decisionVersion: z.number().default(0),
  sourceCommit: z.string().nullable().optional(),
  initialBaseCommit: z.string().nullable().optional(),
  diffState: z
    .enum(['no_changes', 'ready', 'pending_remote_merge', 'mixed_partial'])
    .optional(),
  hasUnmergedRemoteBranches: z.boolean().optional(),
  mergeConflict: persistedMergeStateSchema.nullable().optional(),
  activeWorktreePath: z.string().nullable().optional(),
  blueprintStatus: z.string().nullable(),
  runAttentionMessage: z.string().nullable().optional(),
  blueprintOriginPrincipalId: z.string().nullable().optional(),
  blueprintOriginSource: z.string().nullable().optional(),
  blueprintEnvelopeViolations: z
    .array(
      z.object({
        code: z.string(),
        nodeId: z.string().optional(),
        message: z.string(),
      }),
    )
    .optional(),
  blueprint: z
    .object({
      summary: z.string().optional(),
      nodes: z.array(dynamicBlueprintNodeRpcSchema.extend({ id: z.string() })),
      error: z.string().optional(),
    })
    .nullable(),
  questions: z.array(runQuestionViewSchema).optional(),
  currentNodeId: z.string().nullable(),
  lastRoleId: z.string().nullable(),
  nodes: z.array(taskNodeViewSchema),
  documents: z.array(solidifiedDocSchema),
  queuedConstraints: z.array(contextGeneralEntrySchema),
  followUps: z.array(followUpTurnSchema),
  activeHandoff: externalHandoffViewSchema.nullable().optional(),
  evidenceItems: z.array(evidenceItemSchema).optional(),
  budget: runBudgetSnapshotRpcSchema.nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const nodeContextPackageSchema = z.object({
  runId: z.string(),
  nodeId: z.string(),
  nodeName: z.string(),
  roleId: z.string(),
  driver: z.string(),
  model: z.string(),
  effort: z.string(),
  contextMode: z.enum(['auto', 'full', 'isolated', 'reuse']),
  session: z.object({
    mode: z.enum(['new', 'isolated', 'reuse', 'reset']),
    anchorNodeId: z.string().optional(),
    anchorNodeOrder: z.number().optional(),
    providerThreadId: z.string().optional(),
    lastDeliveredAt: z.string().optional(),
    resumeDisabledReason: z.string().optional(),
    cacheReusePercent: z.number().optional(),
    windowPercent: z.number(),
    windowTokens: z.number(),
    windowLimit: z.number(),
  }),
  generalEntries: z.array(contextGeneralEntrySchema),
  queuedConstraints: z.array(contextGeneralEntrySchema),
  documents: z.array(
    z.object({
      id: z.string(),
      docKey: z.string(),
      title: z.string(),
      version: z.number(),
      sourceNodeId: z.string().nullable(),
      pinned: z.boolean(),
      summary: z.string(),
      delivery: z.enum(['full', 'index']),
      filePath: z.string().optional(),
      sha256: z.string().optional(),
      createdAt: z.string().optional(),
      content: z.string().optional(),
    }),
  ),
  isolatedArchives: z.array(contextArchiveEntrySchema),
  mountedArchives: z.array(contextArchiveEntrySchema),
});

const sessionKey = z.string().trim().min(1);
const sessionScope = {
  projectId: sessionKey.optional(),
  runId: sessionKey.optional(),
};
const sessionStatus = z.enum(['active', 'archived']);
const sessionView = z.object({
  id: sessionKey,
  projectId: sessionKey,
  ownerPrincipalId: sessionKey,
  activeRunId: z.string().nullable(),
  surface: z.string(),
  title: z.string(),
  status: sessionStatus,
  createdAt: z.string(),
  updatedAt: z.string(),
});
const turnView = z.object({
  id: sessionKey,
  sessionId: sessionKey,
  seq: z.number().int(),
  role: z.enum(['user', 'orchestrator', 'system']),
  surface: z.string(),
  actorPrincipalId: z.string().nullable(),
  linkedRunId: z.string().nullable(),
  intentKind: z.string().nullable(),
  content: z.string(),
  createdAt: z.string(),
  metadata: z.object({
    webDeepLink: z.string().optional(),
    deniedCode: z.string().optional(),
    targetView: z.string().optional(),
    questionId: z.string().optional(),
    errorCode: z.string().optional(),
  }),
});
const liveRunView = z.object({
  runId: z.string(),
  title: z.string(),
  status: z.string(),
  pauseReason: z.string().nullable(),
  decisionVersion: z.number(),
  currentNodeName: z.string().nullable(),
  completedNodes: z.number(),
  totalNodes: z.number(),
  blueprintStatus: z.string().nullable(),
  blueprintEnvelopeViolationsCount: z.number(),
  openQuestions: z.array(
    runQuestionViewSchema.pick({
      id: true,
      questionText: true,
      options: true,
      expiresAt: true,
    }),
  ),
  budgetSummary: z
    .object({
      usedTokens: z.number(),
      maxTokens: z.number().optional(),
      usedCostUsd: z.number(),
      maxCostUsd: z.number().optional(),
    })
    .optional(),
});
const sessionSnapshot = z.object({
  session: sessionView.nullable(),
  turns: z.array(turnView),
  totalTurns: z.number(),
  truncated: z.boolean(),
  liveContext: z.object({
    projectId: sessionKey,
    activeRun: liveRunView.nullable(),
    workers: z.object({
      online: z.number(),
      offline: z.number(),
      drained: z.number(),
      unauthenticated: z.number(),
    }),
  }),
});
export const sessionMessageInput = z
  .object({
    ...sessionScope,
    sessionId: sessionKey.optional(),
    text: z.string().trim().min(1).max(8192),
    templateId: sessionKey.optional(),
    mode: z.enum(['auto', 'new_task', 'follow_up']).optional(),
    replyToQuestionId: sessionKey.optional(),
    expectedDecisionVersion: z.number().int().nonnegative().optional(),
  })
  .strict();

export const workbenchProcedureSpecs = {
  'orchestratorSession.list': {
    auth: 'session' as const,
    input: z
      .object({
        ...sessionScope,
        status: sessionStatus.optional(),
        limit: z.number().int().min(1).max(50).optional(),
      })
      .strict(),
    output: z.object({ sessions: z.array(sessionView) }),
  },
  'orchestratorSession.get': {
    auth: 'session' as const,
    input: z
      .object({
        ...sessionScope,
        sessionId: sessionKey.optional(),
        turnLimit: z.number().int().min(1).max(200).optional(),
      })
      .strict(),
    output: sessionSnapshot,
  },
  'orchestratorSession.create': {
    auth: 'session' as const,
    input: z
      .object({
        ...sessionScope,
        title: z.string().trim().max(120).optional(),
        reuseActive: z.boolean().optional(),
      })
      .strict(),
    output: sessionSnapshot.extend({ session: sessionView }),
  },
  'orchestratorSession.attachRun': {
    auth: 'session' as const,
    input: z
      .object({ ...sessionScope, sessionId: sessionKey, runId: sessionKey })
      .strict(),
    output: sessionSnapshot.extend({ session: sessionView }),
  },
  'orchestratorSession.sendMessage': {
    auth: 'session' as const,
    input: sessionMessageInput,
    output: z.object({
      session: sessionView,
      userTurn: turnView,
      assistantTurn: turnView,
      intentKind: z.string(),
      deniedCode: z.string().optional(),
      webDeepLink: z.string().optional(),
      linkedTask: liveRunView.nullable(),
    }),
  },

  // ── Agents & Local Discovery (auth: 'session') ──
  'agent.list': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: agentDiscoverySnapshotSchema,
  },
  'agent.refresh': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: agentDiscoverySnapshotSchema,
  },

  // ── Preferences & Workspace Info ──
  'prefs.get': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: prefsGetOutputSchema,
  },
  'prefs.update': {
    auth: 'session' as const,
    input: prefsUpdateInputSchema,
    output: prefsGetOutputSchema,
  },

  // ── Roles CRUD & Override Cleanup ──
  'role.listDetailed': {
    auth: 'session' as const,
    input: z.object({ includeDelivery: z.boolean().optional() }).optional(),
    output: z.object({ roles: z.array(roleRecordSchema) }),
  },
  'role.save': {
    auth: 'session' as const,
    input: z.object({
      id: z.string().min(1),
      name: z.string().optional(),
      description: z.string().optional(),
      driver: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      isolated: z.boolean().optional(),
      executionTarget: z.enum(['local', 'external', 'human']).optional(),
      placement: nodePlacementRpcSchema.optional(),
      capabilities: z.array(z.string()).optional(),
      scope: z.enum(['global', 'project']).optional(),
      skills: z.array(z.string()).optional(),
      mcps: z.array(roleMcpRefSchema).optional(),
      fallbacks: z.array(roleFallbackCandidateSchema).optional(),
      fallbackPolicy: fallbackPolicySchema.optional(),
      fallbackOnAuthError: z.boolean().optional(),
      maxCostMultiplier: z.number().positive().optional(),
      systemPrompt: z.string().min(1),
    }),
    output: z.object({
      role: roleRecordSchema,
      cleanedWorkflows: z.array(z.string()),
    }),
  },
  'role.duplicate': {
    auth: 'session' as const,
    input: z.object({
      sourceId: z.string().min(1),
      newId: z.string().optional(),
      newName: z.string().optional(),
    }),
    output: z.object({ role: roleRecordSchema }),
  },
  'role.delete': {
    auth: 'session' as const,
    input: z.object({ id: z.string().min(1) }),
    output: z.object({ deleted: z.literal(true) }),
  },
  'role.resetBuiltIn': {
    auth: 'session' as const,
    input: z.object({ id: z.string().min(1) }),
    output: z.object({
      role: roleRecordSchema,
      cleanedWorkflows: z.array(z.string()),
    }),
  },

  // ── Workflows CRUD ──
  'workflow.listDetailed': {
    auth: 'session' as const,
    input: z.object({ includeDelivery: z.boolean().optional() }).optional(),
    output: z.object({ workflows: z.array(linearWorkflowRecordSchema) }),
  },
  'workflow.get': {
    auth: 'session' as const,
    input: z.object({ id: z.string().min(1) }),
    output: z.object({ workflow: linearWorkflowRecordSchema }),
  },
  'workflow.save': {
    auth: 'session' as const,
    input: z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      description: z.string().optional(),
      nodes: z.array(linearWorkflowNodeSchema).min(1),
    }),
    output: z.object({ workflow: linearWorkflowRecordSchema }),
  },
  'workflow.duplicate': {
    auth: 'session' as const,
    input: z.object({
      sourceId: z.string().min(1),
      newId: z.string().optional(),
      newName: z.string().optional(),
    }),
    output: z.object({ workflow: linearWorkflowRecordSchema }),
  },
  'workflow.delete': {
    auth: 'session' as const,
    input: z.object({ id: z.string().min(1) }),
    output: z.object({ deleted: z.literal(true) }),
  },
  'workflow.resetBuiltIn': {
    auth: 'session' as const,
    input: z.object({ id: z.string().min(1) }),
    output: z.object({ workflow: linearWorkflowRecordSchema }),
  },

  // ── Tasks & Orchestration ──
  'task.list': {
    auth: 'session' as const,
    input: z
      .object({
        filter: z.enum(['all', 'running', 'attention', 'done']).optional(),
        q: z.string().optional(),
      })
      .optional(),
    output: z.object({
      workspace: z.object({ name: z.string(), path: z.string() }),
      tasks: z.array(taskListItemSchema),
    }),
  },
  'task.get': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1) }),
    output: z.object({ task: taskDetailViewSchema }),
  },
  'task.create': {
    auth: 'session' as const,
    input: z.object({
      mode: z.enum(['static', 'dynamic']),
      templateId: z.string().optional(),
      prompt: z.string().min(1),
      attachments: z
        .array(z.object({ name: z.string().min(1), content: z.string() }))
        .optional(),
      budget: runBudgetLimitsRpcSchema.optional(),
    }),
    output: z.object({
      runId: z.string(),
      sessionId: z.string(),
      task: taskDetailViewSchema,
    }),
  },
  'task.updateBudget': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      budget: runBudgetLimitsRpcSchema.nullable(),
      expectedDecisionVersion: z.number().int().min(0),
      expectedBudgetFactVersion: z.number().int().min(0).optional(),
      acknowledgeUnknownTokens: z.boolean().optional(),
      acknowledgeUnknownCost: z.boolean().optional(),
    }),
    output: z.object({ task: taskDetailViewSchema }),
  },
  'task.pause': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1) }),
    output: z.object({ task: taskDetailViewSchema }),
  },
  'task.resume': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      expectedDecisionVersion: z.number().int().min(0).optional(),
      resumeMode: z
        .enum(['auto', 'user_pause', 'budget', 'attention', 'clear_user_pause'])
        .optional(),
      nodeId: z.string().min(1).optional(),
    }),
    output: z.object({
      task: taskDetailViewSchema,
      reprobeResult: z
        .object({
          resumedNodeIds: z.array(z.string()),
          stillBlockedNodes: z.array(
            z.object({ nodeId: z.string(), reason: z.string() }),
          ),
        })
        .optional(),
    }),
  },
  'task.cancel': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1) }),
    output: z.object({ task: taskDetailViewSchema }),
  },
  'task.appendConstraint': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1), text: z.string().min(1) }),
    output: z.object({ task: taskDetailViewSchema }),
  },
  'task.approveCheckpoint': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      expectedNodeId: z.string().optional(),
      expectedAttemptGeneration: z.number().int().positive().optional(),
      expectedDecisionVersion: z.number().int().nonnegative().optional(),
    }),
    output: z.object({ task: taskDetailViewSchema }),
  },
  'task.attempts': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1) }),
    output: z.object({ attempts: z.array(executionAttemptSchema) }),
  },
  'task.attemptDetail': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1), attemptId: z.string().min(1) }),
    output: z.object({
      attempt: executionAttemptSchema,
      invocations: z.array(providerInvocationSchema),
      promptRedacted: z.string().nullable(),
      contextManifest: z.record(z.string(), z.unknown()).nullable(),
    }),
  },
  'task.auditSummary': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1) }),
    output: auditSummarySchema,
  },
  'task.reworkFromNode': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      targetNodeId: z.string().min(1),
      note: z.string().min(1),
    }),
    output: z.object({ task: taskDetailViewSchema }),
  },
  'task.retryNode': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      nodeId: z.string().min(1),
      override: z
        .object({
          driver: z.string().optional(),
          model: z.string().optional(),
          effort: z.string().optional(),
        })
        .optional(),
    }),
    output: z.object({ task: taskDetailViewSchema }),
  },
  'task.followUp': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      roleId: z.string().optional(),
      prompt: z.string().min(1),
    }),
    output: z.object({ task: taskDetailViewSchema }),
  },
  'task.updateBlueprint': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      nodes: z.array(dynamicBlueprintNodeRpcSchema).min(1),
      expectedDecisionVersion: z.number().int().nonnegative().optional(),
    }),
    output: z.object({ task: taskDetailViewSchema }),
  },
  'task.replanBlueprint': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      instruction: z.string().optional(),
    }),
    output: z.object({ task: taskDetailViewSchema }),
  },
  'task.confirmBlueprint': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      expectedDecisionVersion: z.number().int().nonnegative().optional(),
    }),
    output: z.object({ task: taskDetailViewSchema }),
  },
  'task.saveAsTemplate': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      id: z.string().optional(),
      name: z.string().min(1),
      description: z.string().optional(),
      expectedDecisionVersion: z.number().int().nonnegative().optional(),
    }),
    output: z.object({ id: z.string(), name: z.string() }),
  },

  // ── Solidified Documents ──
  'doc.list': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1) }),
    output: z.object({ documents: z.array(solidifiedDocSchema) }),
  },
  'doc.get': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      docId: z.string().min(1),
      version: z.number().int().positive().optional(),
    }),
    output: z.object({
      document: solidifiedDocSchema,
      content: z.string(),
    }),
  },
  'doc.diff': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      docKey: z.string().min(1),
      fromVersion: z.number().int().positive(),
      toVersion: z.number().int().positive(),
    }),
    output: z.object({
      fromVersion: z.number(),
      toVersion: z.number(),
      addedCount: z.number(),
      removedCount: z.number(),
      lines: z.array(
        z.object({
          type: z.enum(['context', 'added', 'removed']),
          text: z.string(),
        }),
      ),
    }),
  },
  'doc.togglePin': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1), docId: z.string().min(1) }),
    output: z.object({ document: solidifiedDocSchema }),
  },
  'doc.promoteFromHandoff': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      nodeId: z.string().min(1),
      title: z.string().optional(),
    }),
    output: z.object({ document: solidifiedDocSchema }),
  },
  'doc.export': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1), docId: z.string().min(1) }),
    output: z.object({ filename: z.string(), content: z.string() }),
  },

  // ── Context Inspector, Compaction & Reversible Archive ──
  'context.inspectNode': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1), nodeId: z.string().min(1) }),
    output: z.object({ context: nodeContextPackageSchema }),
  },
  'context.setNodeReuseMode': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      roleId: z.string().min(1),
      reuseMode: z.enum(['reuse', 'reset']),
    }),
    output: z.object({ updated: z.literal(true) }),
  },
  'context.compact': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1) }),
    output: z.object({
      compactedCount: z.number(),
      archive: contextArchiveEntrySchema,
      windowPercent: z.number(),
    }),
  },
  'context.listArchives': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1) }),
    output: z.object({ archives: z.array(contextArchiveEntrySchema) }),
  },
  'context.getArchive': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1), archiveId: z.string().min(1) }),
    output: z.object({
      archive: contextArchiveEntrySchema,
      content: z.string(),
    }),
  },
  'context.toggleArchiveMount': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1), archiveId: z.string().min(1) }),
    output: z.object({ archive: contextArchiveEntrySchema }),
  },

  // ── P1-A: Cross-Agent External Task Handoff ──
  'handoff.get': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1) }),
    output: z.object({
      activeHandoff: externalHandoffViewSchema.nullable(),
      tasks: z.array(externalTaskSchema),
      evidenceItems: z.array(evidenceItemSchema),
    }),
  },
  'handoff.export': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      requestId: z.string().optional(),
    }),
    output: z.object({
      task: externalTaskSchema,
      bundleDir: z.string(),
      copyablePrompt: z.string(),
      requestJson: z.record(z.string(), z.unknown()),
      manifestJson: z.record(z.string(), z.unknown()),
    }),
  },
  'handoff.submit': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      requestId: z.string().min(1),
      handoffToken: z.string().min(1),
      summary: z.string().min(1),
      documentContent: z.string().optional(),
      executorIdentity: z.string().optional(),
      idempotencyKey: z.string().optional(),
      evidenceFiles: z
        .array(
          z.object({
            title: z.string().min(1),
            filename: z.string().optional(),
            mimeType: z.string().optional(),
            kind: z.enum(['screenshot', 'recording', 'log', 'json', 'file']).optional(),
            base64: z.string().min(1),
          }),
        )
        .optional(),
    }),
    output: z.object({ task: taskDetailViewSchema }),
  },
  'handoff.reject': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      requestId: z.string().optional(),
      reason: z.string().min(1),
    }),
    output: z.object({ task: taskDetailViewSchema }),
  },

  // ── M1a D1: Hub & Multi-Project & Scoped Tokens ──
  'hub.listProjects': {
    auth: 'session' as const,
    input: z.object({ refresh: z.boolean().optional() }).optional(),
    output: z.object({
      defaultProjectId: z.string(),
      projects: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          repoPath: z.string(),
          gitFingerprint: z.string().nullable(),
          status: z.enum(['available', 'unavailable', 'uninitialized', 'repo_mismatch']),
          lastCheckedAt: z.string(),
          createdAt: z.string(),
          updatedAt: z.string(),
        }),
      ),
    }),
  },
  'hub.addProject': {
    auth: 'session' as const,
    input: z.object({ repoPath: z.string().min(1), name: z.string().optional() }),
    output: z.object({ project: z.record(z.string(), z.unknown()) }),
  },
  'hub.renameProject': {
    auth: 'session' as const,
    input: z.object({ projectId: z.string().min(1), name: z.string().min(1) }),
    output: z.object({ project: z.record(z.string(), z.unknown()) }),
  },
  'hub.rebindProject': {
    auth: 'session' as const,
    input: z.object({ projectId: z.string().min(1), repoPath: z.string().min(1) }),
    output: z.object({ project: z.record(z.string(), z.unknown()) }),
  },
  'hub.removeProject': {
    auth: 'session' as const,
    input: z.object({ projectId: z.string().min(1) }),
    output: z.object({ removed: z.boolean() }),
  },
  'hub.getSettings': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({ settings: z.record(z.string(), z.unknown()) }),
  },
  'hub.updateSettings': {
    auth: 'session' as const,
    input: z
      .object({
        idePreset: z.enum(['vscode', 'cursor', 'zed', 'antigravity', 'custom']).optional(),
        terminalPreset: z.enum(['terminal', 'iterm', 'warp', 'custom']).optional(),
        customIdeCommand: z.string().max(256).optional(),
        customIdeArgs: z.array(z.string().max(256)).max(16).optional(),
        customTerminalCommand: z.string().max(256).optional(),
        customTerminalArgs: z.array(z.string().max(256)).max(16).optional(),
        sshHostAlias: z.string().max(128).regex(/^[A-Za-z0-9._@-]*$/u, 'INVALID_SSH_ALIAS').optional(),
        maxHubConcurrency: z.number().int().min(1).max(16).optional(),
        maxDriverConcurrency: z.number().int().min(1).max(8).optional(),
        larkProfile: z.string().max(64).nullable().optional(),
        larkAutoStart: z.boolean().optional(),
        autoOrchestratorEnabled: z.boolean().optional(),
        autoOrchestratorPrincipalId: z.string().max(128).nullable().optional(),
      })
      .strict(),
    output: z.object({ settings: z.record(z.string(), z.unknown()) }),
  },
  'token.list': {
    auth: 'session' as const,
    input: z.object({ includeRevoked: z.boolean().optional() }).optional(),
    output: z.object({ principals: z.array(z.record(z.string(), z.unknown())) }),
  },
  'token.create': {
    auth: 'session' as const,
    input: z.object({
      label: z.string().min(1),
      scopes: z.array(z.enum(['read', 'operate', 'approve', 'admin'])).min(1),
      projectIds: z.array(z.string().min(1)).min(1),
      ttlDays: z.number().int().positive().max(90).optional(),
    }),
    output: z.object({
      principal: z.record(z.string(), z.unknown()),
      plaintextToken: z.string(),
    }),
  },
  'token.revoke': {
    auth: 'session' as const,
    input: z.object({ principalId: z.string().min(1) }),
    output: z.object({ revoked: z.boolean() }),
  },

  // ── M1a D2: L1 Global Skills & Trusted MCP Registry ──
  'tool.listSkills': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({ skills: z.array(z.record(z.string(), z.unknown())) }),
  },
  'tool.addSkill': {
    auth: 'session' as const,
    input: z.object({ sourceDir: z.string().min(1), id: z.string().optional() }),
    output: z.object({ skill: z.record(z.string(), z.unknown()) }),
  },
  'tool.removeSkill': {
    auth: 'session' as const,
    input: z.object({ id: z.string().min(1) }),
    output: z.object({ removed: z.boolean() }),
  },
  'tool.listMcps': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({ servers: z.array(z.record(z.string(), z.unknown())) }),
  },
  'tool.addMcp': {
    auth: 'session' as const,
    input: z.object({
      id: z.string().min(1),
      name: z.string().optional(),
      command: z.string().min(1),
      args: z.array(z.string()).optional(),
      envNames: z.array(z.string()).optional(),
      readOnlySafe: z.boolean().optional(),
    }),
    output: z.object({ server: z.record(z.string(), z.unknown()) }),
  },
  'tool.removeMcp': {
    auth: 'session' as const,
    input: z.object({ id: z.string().min(1) }),
    output: z.object({ removed: z.boolean() }),
  },
  'tool.doctorMcps': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({ checks: z.array(z.record(z.string(), z.unknown())) }),
  },

  // ── M1a D3: Failover Circuit Breaker Inspection & Manual Reset ──
  'failover.listCircuitBreakers': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({ entries: z.array(z.record(z.string(), z.unknown())) }),
  },
  'failover.resetCircuitBreaker': {
    auth: 'session' as const,
    input: z.object({
      driver: z.string().optional(),
      model: z.string().optional(),
      all: z.boolean().optional(),
    }),
    output: z.object({ resetCount: z.number() }),
  },

  // ── M1a D4: Code Diff, Line-Level Review & Escape Hatch ──
  'diff.summary': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      scopeKind: z.enum(['run', 'node', 'live']).optional(),
      nodeId: z.string().optional(),
      ignoreWhitespace: z.boolean().optional(),
    }),
    output: z.object({
      scopeKind: z.enum(['run', 'node', 'live']),
      baseSha: z.string(),
      headSha: z.string(),
      initialBaseCommit: z.string().nullable().optional(),
      diffState: z
        .enum(['no_changes', 'ready', 'pending_remote_merge', 'mixed_partial'])
        .optional(),
      hasUnmergedRemoteBranches: z.boolean().optional(),
      liveDigest: z.string().optional(),
      files: z.array(
        z.object({
          path: z.string(),
          oldPath: z.string().optional(),
          status: z.enum(['A', 'M', 'D', 'R']),
          additions: z.number(),
          deletions: z.number(),
          isBinary: z.boolean(),
          isGenerated: z.boolean(),
          hasSecretWarning: z.boolean(),
        }),
      ),
      totalAdditions: z.number(),
      totalDeletions: z.number(),
    }),
  },
  'diff.file': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      filePath: z.string().min(1),
      scopeKind: z.enum(['run', 'node', 'live']).optional(),
      nodeId: z.string().optional(),
      contextLines: z.number().int().min(0).max(20).optional(),
      ignoreWhitespace: z.boolean().optional(),
      maxLines: z.number().int().positive().max(20000).optional(),
    }),
    output: z.record(z.string(), z.unknown()),
  },
  'diff.listComments': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      filePath: z.string().optional(),
      status: z.enum(['draft', 'open', 'resolved', 'migrated', 'outdated']).optional(),
      principalId: z.string().optional(),
    }),
    output: z.object({ comments: z.array(z.record(z.string(), z.unknown())) }),
  },
  'diff.createComment': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      scopeKind: z.enum(['run', 'node', 'live']),
      nodeId: z.string().nullable().optional(),
      baseSha: z.string().min(1),
      headSha: z.string().min(1),
      liveDigest: z.string().nullable().optional(),
      filePath: z.string().min(1),
      side: z.enum(['old', 'new']),
      startLine: z.number().int().positive(),
      endLine: z.number().int().positive(),
      snippet: z.string(),
      body: z.string().min(1),
      principalId: z.string().optional(),
    }),
    output: z.object({ comment: z.record(z.string(), z.unknown()) }),
  },
  'diff.updateComment': {
    auth: 'session' as const,
    input: z.object({
      commentId: z.string().min(1),
      body: z.string().min(1),
      principalId: z.string().optional(),
    }),
    output: z.object({ comment: z.record(z.string(), z.unknown()) }),
  },
  'diff.deleteComment': {
    auth: 'session' as const,
    input: z.object({
      commentId: z.string().min(1),
      principalId: z.string().optional(),
    }),
    output: z.object({ deleted: z.boolean() }),
  },
  'diff.resolveComment': {
    auth: 'session' as const,
    input: z.object({
      commentId: z.string().min(1),
      principalId: z.string().optional(),
    }),
    output: z.object({ comment: z.record(z.string(), z.unknown()) }),
  },
  'diff.listBatches': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1) }),
    output: z.object({ batches: z.array(z.record(z.string(), z.unknown())) }),
  },
  'diff.submitReview': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      targetNodeId: z.string().min(1),
      scopeKind: z.enum(['run', 'node', 'live']),
      baseSha: z.string().min(1),
      headSha: z.string().min(1),
      liveDigest: z.string().nullable().optional(),
      action: z.enum(['rework', 'record']),
      summaryNote: z.string().optional(),
      idempotencyKey: z.string().optional(),
      expectedDecisionVersion: z.number().int().nonnegative().optional(),
      commentIds: z.array(z.string()).optional(),
      principalId: z.string().optional(),
    }),
    output: z.object({
      batch: z.record(z.string(), z.unknown()),
      comments: z.array(z.record(z.string(), z.unknown())),
      replayed: z.boolean(),
      task: taskDetailViewSchema,
    }),
  },
  'escape.links': {
    auth: 'session' as const,
    input: z.object({ runId: z.string().min(1), nodeId: z.string().optional() }),
    output: z.record(z.string(), z.unknown()),
  },
  'escape.open': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      nodeId: z.string().optional(),
      target: z.enum(['ide', 'terminal']),
    }),
    output: z.object({
      command: z.string(),
      args: z.array(z.string()),
      worktreePath: z.string(),
    }),
  },

  // ── M1a D5: Fan-In Merge Conflict Resolution (MF-17: decisionVersion required for CAS) ──
  'task.resolveMergeConflict': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      expectedDecisionVersion: z.number().int().nonnegative(),
    }),
    output: z.object({ task: taskDetailViewSchema }),
  },

  // ── M1b: Cross-Surface Steer, Device Pairing, Passkey Step-Up, Web Push, Inbox & Feishu IM ──
  'task.steer': {
    auth: 'session' as const,
    input: z.object({
      runId: z.string().min(1),
      note: z.string().trim().min(1),
      nodeId: z.string().min(1).optional(),
    }),
    output: z.object({ task: taskDetailViewSchema }),
  },
  'device.createPairing': {
    auth: 'session' as const,
    input: z.object({
      label: z.string().min(1).max(80),
      scopes: z.array(z.enum(['read', 'operate', 'approve', 'admin'])).min(1).optional(),
      projectIds: z.array(z.string().min(1)).min(1).optional(),
      tokenTtlDays: z.number().int().min(1).max(90).optional(),
      codeTtlSeconds: z.number().int().min(30).max(900).optional(),
    }),
    output: z.object({
      session: z.record(z.string(), z.unknown()),
      pairingCode: z.string(),
      pairingUrl: z.string().nullable(),
    }),
  },
  'device.list': {
    auth: 'session' as const,
    input: z.object({ includeRevoked: z.boolean().optional() }).optional(),
    output: z.object({ devices: z.array(z.record(z.string(), z.unknown())) }),
  },
  'device.revoke': {
    auth: 'session' as const,
    input: z.object({ deviceId: z.string().min(1) }),
    output: z.object({ revoked: z.boolean() }),
  },
  'device.createPasskeyRegChallenge': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({ challenge: z.record(z.string(), z.unknown()) }),
  },
  'device.completePasskeyRegistration': {
    auth: 'session' as const,
    input: z.object({
      challengeId: z.string().min(1),
      credentialId: z.string().min(1).max(256),
      publicKeyPem: z.string().min(1).optional(),
      clientDataJsonBase64Url: z.string().min(1),
      authenticatorDataBase64Url: z.string().min(1),
      label: z.string().max(80).optional(),
    }),
    output: z.object({ credential: z.record(z.string(), z.unknown()) }),
  },
  'device.listPasskeys': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({ credentials: z.array(z.record(z.string(), z.unknown())) }),
  },
  'device.createStepUpChallenge': {
    auth: 'session' as const,
    input: z.object({
      projectId: z.string().min(1).optional(),
      action: z.string().min(1),
      resourceId: z.string().min(1),
    }),
    output: z.object({ challenge: z.record(z.string(), z.unknown()) }),
  },
  'device.verifyStepUp': {
    auth: 'session' as const,
    input: z.object({
      challengeId: z.string().min(1),
      credentialId: z.string().min(1),
      clientDataJsonBase64Url: z.string().min(1),
      authenticatorDataBase64Url: z.string().min(1),
      signatureBase64Url: z.string().min(1),
    }),
    output: z.object({ stepUpToken: z.string(), expiresAt: z.string() }),
  },
  'push.getVapidKey': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({ publicKeyBase64Url: z.string() }),
  },
  'push.subscribe': {
    auth: 'session' as const,
    input: z.object({
      endpoint: z.string().url(),
      p256dh: z.string().min(1),
      auth: z.string().min(1),
    }),
    output: z.object({ subscription: z.record(z.string(), z.unknown()) }),
  },
  'push.unsubscribe': {
    auth: 'session' as const,
    input: z.object({ endpoint: z.string().url() }),
    output: z.object({ removed: z.boolean() }),
  },
  'inbox.list': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({
      items: z.array(
        z.object({
          projectId: z.string(),
          projectName: z.string(),
          runId: z.string(),
          title: z.string(),
          status: z.string(),
          pauseReason: z.string(),
          currentNodeId: z.string().nullable(),
          currentNodeName: z.string().nullable(),
          decisionVersion: z.number(),
          updatedAt: z.string(),
        }),
      ),
      partialErrors: z.number().int().nonnegative().optional(),
    }),
  },
  'im.status': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({
      larkCli: z.record(z.string(), z.unknown()),
      larkGateway: z.object({
        running: z.boolean(),
        connected: z.boolean(),
        lastError: z.string().nullable(),
      }),
      config: z.object({
        profile: z.string().nullable(),
        autoStart: z.boolean(),
        effectiveProfile: z.string().nullable(),
        profileSource: z.enum(['env', 'settings', 'default']),
      }),
      availableProfiles: z.array(
        z.object({
          name: z.string(),
          appId: z.string().optional(),
          brand: z.string().optional(),
          active: z.boolean().optional(),
        }),
      ),
      bindingCount: z.number(),
    }),
  },
  'im.updateConfig': {
    auth: 'session' as const,
    input: z
      .object({
        profile: z.string().max(64).nullable().optional(),
        autoStart: z.boolean().optional(),
      })
      .strict(),
    output: z.object({
      config: z.object({
        profile: z.string().nullable(),
        autoStart: z.boolean(),
        effectiveProfile: z.string().nullable(),
        profileSource: z.enum(['env', 'settings', 'default']),
      }),
      larkCli: z.record(z.string(), z.unknown()),
      larkGateway: z.object({
        running: z.boolean(),
        connected: z.boolean(),
        lastError: z.string().nullable(),
      }),
      availableProfiles: z.array(
        z.object({
          name: z.string(),
          appId: z.string().optional(),
          brand: z.string().optional(),
          active: z.boolean().optional(),
        }),
      ),
      restarted: z.boolean(),
      restartError: z.string().nullable(),
    }),
  },
  'im.listBindings': {
    auth: 'session' as const,
    input: z.object({ channel: z.enum(['lark', 'telegram', 'slack', 'wecom']).optional(), includeRevoked: z.boolean().optional() }).optional(),
    output: z.object({ bindings: z.array(z.record(z.string(), z.unknown())) }),
  },
  'im.bind': {
    auth: 'session' as const,
    input: z.object({
      channel: z.enum(['lark', 'telegram', 'slack', 'wecom']),
      externalUserId: z.string().min(1).max(128),
      externalChatId: z.string().max(128).nullable().optional(),
      principalId: z.string().min(1),
      displayName: z.string().max(80).optional(),
    }),
    output: z.object({ binding: z.record(z.string(), z.unknown()) }),
  },
  'im.unbind': {
    auth: 'session' as const,
    input: z.object({ bindingId: z.string().min(1) }),
    output: z.object({ unbound: z.boolean() }),
  },
  'im.startLark': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({
      running: z.boolean(),
      connected: z.boolean(),
      lastError: z.string().nullable(),
    }),
  },
  'im.stopLark': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({ stopped: z.boolean() }),
  },
  'im.sendTest': {
    auth: 'session' as const,
    input: z.object({
      chatId: z.string().min(1),
      message: z.string().max(500).optional(),
    }),
    output: z.object({ messageId: z.string().optional(), sent: z.boolean() }),
  },

  // ── M2: Cross-Device Worker Mesh & L2 Tool Sync ──
  'worker.list': {
    auth: 'session' as const,
    input: z.object({ includeRevoked: z.boolean().optional() }).optional(),
    output: z.object({ workers: z.array(z.record(z.string(), z.unknown())) }),
  },
  'worker.createEnrollment': {
    auth: 'session' as const,
    input: z.object({
      label: z.string().min(1).max(80),
      projectIds: z.array(z.string().min(1)).min(1).optional(),
      trustZone: z.string().min(1).max(64).optional(),
      ttlMinutes: z.number().int().min(1).max(60).optional(),
    }),
    output: z.object({
      enrollment: z.record(z.string(), z.unknown()),
      enrollmentCode: z.string(),
      enrollCommand: z.string(),
    }),
  },
  'worker.drain': {
    auth: 'session' as const,
    input: z.object({ workerId: z.string().min(1) }),
    output: z.object({ worker: z.record(z.string(), z.unknown()) }),
  },
  'worker.resume': {
    auth: 'session' as const,
    input: z.object({ workerId: z.string().min(1) }),
    output: z.object({ worker: z.record(z.string(), z.unknown()) }),
  },
  'worker.revoke': {
    auth: 'session' as const,
    input: z.object({ workerId: z.string().min(1) }),
    output: z.object({ workerId: z.string(), interruptedJobs: z.number() }),
  },
  'worker.listJobs': {
    auth: 'session' as const,
    input: z
      .object({
        projectId: z.string().min(1).optional(),
        runId: z.string().min(1).optional(),
        status: z
          .enum([
            'queued',
            'leased',
            'running',
            'completed',
            'failed',
            'interrupted',
            'cancelled',
            'needs_worker_attention',
          ])
          .optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .optional(),
    output: z.object({ jobs: z.array(z.record(z.string(), z.unknown())) }),
  },
  'worker.enqueueJob': {
    auth: 'session' as const,
    input: z.object({
      projectId: z.string().min(1).optional(),
      runId: z.string().min(1),
      nodeId: z.string().min(1),
      requestId: z.string().min(1).optional(),
      jobKind: z.enum(['node_exec', 'handoff_claim']).default('node_exec'),
      targetWorkerId: z.string().trim().min(1).nullable().optional(),
      requiresCapabilities: z.array(z.string().min(1)).optional(),
      requiresWrite: z.boolean().optional(),
      targetOs: z.string().min(1).nullable().optional(),
      queueTtlMs: z.number().int().min(1_000).max(86_400_000).optional(),
      noProgressTimeoutMs: z.number().int().min(0).max(86_400_000).optional(),
      requiresProgress: z.boolean().optional(),
      payload: z.record(z.string(), z.unknown()).default({}),
    }),
    output: z.object({
      job: z.record(z.string(), z.unknown()),
      routeDecision: z.record(z.string(), z.unknown()),
    }),
  },
  'worker.cancelJob': {
    auth: 'session' as const,
    input: z.object({
      jobId: z.string().min(1),
    }),
    output: z.object({
      job: z.record(z.string(), z.unknown()),
    }),
  },
  'worker.jobProgress': {
    auth: 'session' as const,
    input: z.object({
      jobId: z.string().min(1),
      limit: z.number().int().min(1).max(200).optional(),
      sinceSeq: z.number().int().nonnegative().optional(),
    }),
    output: z.object({
      events: z.array(z.record(z.string(), z.unknown())),
    }),
  },
  'worker.pullWip': {
    auth: 'session' as const,
    input: z.object({
      jobId: z.string().min(1),
    }),
    output: z.object({
      jobId: z.string(),
      branch: z.string(),
      ref: z.string(),
      headCommit: z.string(),
      baseCommit: z.string(),
      artifactId: z.string(),
    }),
  },
  'worker.approveCrossBoundary': {
    auth: 'session' as const,
    input: z.object({
      jobId: z.string().trim().min(1),
      targetWorkerId: z.string().trim().min(1).optional(),
      trustZone: z.string().trim().min(1).max(64).optional(),
      expectedAttempt: z.number().int().positive().optional(),
      expectedNodeAttemptGeneration: z.number().int().positive().optional(),
    }),
    output: z.object({ job: z.record(z.string(), z.unknown()) }),
  },
  'worker.getAttemptSnapshot': {
    auth: 'session' as const,
    input: z.object({
      jobId: z.string().trim().min(1),
      attempt: z.number().int().positive(),
    }),
    output: z.object({
      snapshot: z.object({
        jobId: z.string(),
        projectId: z.string(),
        runId: z.string(),
        nodeId: z.string(),
        attempt: z.number().int().positive(),
        currentJobAttempt: z.number().int().positive(),
        attemptStatus: z.string(),
        leaseId: z.string().nullable(),
        workerId: z.string().nullable(),
        executed: z.number().nullable(),
        stopRequestedGeneration: z.number().nullable(),
        stopAckedGeneration: z.number().nullable(),
        stopExitVerified: z.boolean(),
        operatorExitAckedAt: z.string().nullable(),
        legacyMigrated: z.boolean(),
      }),
    }),
  },
  'worker.acknowledgeAttemptExit': {
    auth: 'session' as const,
    input: z.object({
      jobId: z.string().trim().min(1),
      attempt: z.number().int().positive(),
      reason: z.string().trim().min(1).max(500),
      expectedLeaseId: z.string().trim().min(1).nullable().optional(),
      expectedStatus: z.string().trim().min(1).optional(),
      expectedStopGeneration: z.number().int().nonnegative().nullable().optional(),
    }),
    output: z.object({
      acknowledged: z.literal(true),
      jobId: z.string(),
      attempt: z.number(),
    }),
  },
  'worker.acknowledgeLegacyAttempt': {
    auth: 'session' as const,
    input: z.object({
      jobId: z.string().trim().min(1),
      attempt: z.number().int().positive(),
      reason: z.string().trim().min(1).max(500),
      expectedLeaseId: z.string().trim().min(1).nullable().optional(),
      expectedStatus: z.string().trim().min(1).optional(),
    }),
    output: z.object({
      acknowledged: z.literal(true),
      jobId: z.string(),
      attempt: z.number(),
    }),
  },
  'worker.acknowledgeAccountingException': {
    auth: 'session' as const,
    input: z.object({
      idempotencyKey: z.string().trim().min(1),
      reason: z.string().trim().min(1).max(500),
      expectedExceptionReason: z.string().trim().min(1),
    }),
    output: z.object({
      acknowledged: z.literal(true),
      idempotencyKey: z.string(),
    }),
  },
  'worker.reconcileNotificationLink': {
    auth: 'session' as const,
    input: z.object({
      projectId: z.string().trim().min(1).optional(),
      runId: z.string().trim().min(1),
      idempotencyKey: z.string().trim().min(1),
      resolutionMode: z.enum(['restore_binding', 'confirm_no_notification']),
      notificationId: z.string().trim().min(1).nullable().optional(),
      expectedNotificationId: z.string().trim().min(1).nullable().optional(),
      expectedExceptionReason: z.string().nullable().optional(),
      expectedNotificationBlockReason: z.string().nullable().optional(),
      acknowledgeReplacedNotificationId: z.string().nullable().optional(),
      acknowledgeOriginalNotificationId: z.string().nullable().optional(),
      confirmMissingHubOutbox: z.boolean().optional(),
      reason: z.string().trim().min(1).max(500),
    }),
    output: z.object({
      reconciled: z.literal(true),
      resolutionMode: z.enum(['restore_binding', 'confirm_no_notification']),
    }),
  },
  'worker.resumeJob': {
    auth: 'session' as const,
    input: z.object({
      jobId: z.string().trim().min(1),
      targetWorkerId: z.string().trim().min(1).nullable().optional(),
    }),
    output: z.object({
      job: z.record(z.string(), z.unknown()),
      reconciled: z.boolean().optional(),
    }),
  },
  'worker.routePreview': {
    auth: 'session' as const,
    input: z.object({
      projectId: z.string().min(1).optional(),
      targetWorkerId: z.string().trim().min(1).optional(),
      requiresCapabilities: z.array(z.string().min(1)).optional(),
      targetOs: z.string().min(1).optional(),
      driver: z.string().min(1).optional(),
      preferredLabels: z.array(z.string().min(1)).optional(),
      requiredLabels: z.array(z.string().min(1)).optional(),
      requiresWrite: z.boolean().optional(),
      writebackRequired: z.boolean().optional(),
      noProgressTimeoutMs: z.number().int().min(0).max(86_400_000).optional(),
      requiresProgress: z.boolean().optional(),
    }),
    output: z.object({ decision: z.record(z.string(), z.unknown()) }),
  },
  'worker.sweepLeases': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({
      offlineWorkers: z.array(z.string()),
      interruptedJobIds: z.array(z.string()),
      expiredQueuedJobIds: z.array(z.string()).optional(),
      noProgressJobIds: z.array(z.string()).optional(),
    }),
  },
  'tool.listCli': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({ tools: z.array(z.record(z.string(), z.unknown())) }),
  },
  'tool.addCli': {
    auth: 'session' as const,
    input: z.object({
      id: z.string().min(1).max(64),
      binary: z.string().min(1).max(64),
      packageManager: z.enum(['brew', 'apt', 'winget', 'npm', 'cargo', 'manual']),
      packageName: z.string().min(1).max(128),
      versionConstraint: z.string().max(64).optional(),
      description: z.string().max(240).optional(),
    }),
    output: z.object({ tool: z.record(z.string(), z.unknown()) }),
  },
  'tool.removeCli': {
    auth: 'session' as const,
    input: z.object({ id: z.string().min(1).max(64) }),
    output: z.object({ removed: z.boolean() }),
  },
  'tool.syncPlan': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({ plan: z.record(z.string(), z.unknown()) }),
  },

  // ── M3: Open Ecosystem (ACP), Strong Container Sandbox, Multi-User RBAC, Project Memory, Eval Recommender, Export & Retention ──
  'acp.list': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({ specs: z.array(z.record(z.string(), z.unknown())) }),
  },
  'acp.probe': {
    auth: 'session' as const,
    input: z
      .object({
        specId: z.string().min(1).max(64).default('agy-acp'),
        timeoutMs: z.number().int().min(500).max(30_000).optional(),
      })
      .optional(),
    output: z.object({
      spec: z.record(z.string(), z.unknown()),
      probe: z.record(z.string(), z.unknown()),
    }),
  },
  'sandbox.preflight': {
    auth: 'session' as const,
    input: z.undefined().optional(),
    output: z.object({ preflight: z.record(z.string(), z.unknown()) }),
  },
  'user.list': {
    auth: 'session' as const,
    input: z.object({ includeDisabled: z.boolean().optional() }).optional(),
    output: z.object({ users: z.array(z.record(z.string(), z.unknown())) }),
  },
  'user.create': {
    auth: 'session' as const,
    input: z.object({
      username: z.string().min(2).max(48),
      displayName: z.string().min(1).max(80),
      email: z.string().max(120).optional(),
      globalRole: z.enum(['owner', 'admin', 'maintainer', 'operator', 'viewer']).default('operator'),
    }),
    output: z.object({ user: z.record(z.string(), z.unknown()) }),
  },
  'user.grantProjectRole': {
    auth: 'session' as const,
    input: z.object({
      userId: z.string().min(1),
      projectId: z.string().min(1),
      role: z.enum(['owner', 'admin', 'maintainer', 'operator', 'viewer']),
    }),
    output: z.object({ user: z.record(z.string(), z.unknown()) }),
  },
  'user.revokeProjectRole': {
    auth: 'session' as const,
    input: z.object({
      userId: z.string().min(1),
      projectId: z.string().min(1),
    }),
    output: z.object({ user: z.record(z.string(), z.unknown()) }),
  },
  'user.disable': {
    auth: 'session' as const,
    input: z.object({ userId: z.string().min(1) }),
    output: z.object({
      user: z.record(z.string(), z.unknown()),
      revokedPrincipals: z.number(),
    }),
  },
  'user.issueToken': {
    auth: 'session' as const,
    input: z.object({
      userId: z.string().min(1),
      projectIds: z.array(z.string().min(1)).min(1),
      label: z.string().max(100).optional(),
      ttlDays: z.number().int().min(1).max(90).optional(),
    }),
    output: z.object({
      principal: z.record(z.string(), z.unknown()),
      plaintextToken: z.string(),
      effectiveRole: z.enum(['owner', 'admin', 'maintainer', 'operator', 'viewer']),
    }),
  },
  'memory.list': {
    auth: 'session' as const,
    input: z
      .object({
        projectId: z.string().min(1).optional(),
        category: z.enum(['architecture', 'convention', 'pitfall', 'decision']).optional(),
        pinnedOnly: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .optional(),
    output: z.object({ entries: z.array(z.record(z.string(), z.unknown())) }),
  },
  'memory.add': {
    auth: 'session' as const,
    input: z.object({
      projectId: z.string().min(1).optional(),
      category: z.enum(['architecture', 'convention', 'pitfall', 'decision']),
      title: z.string().min(1).max(160),
      content: z.string().min(1).max(8192),
      tags: z.array(z.string().min(1).max(40)).max(20).optional(),
      sourceRunId: z.string().optional(),
      sourceNodeId: z.string().optional(),
      pinned: z.boolean().optional(),
    }),
    output: z.object({ entry: z.record(z.string(), z.unknown()) }),
  },
  'memory.togglePin': {
    auth: 'session' as const,
    input: z.object({
      projectId: z.string().min(1).optional(),
      id: z.string().min(1),
      pinned: z.boolean().optional(),
    }),
    output: z.object({ entry: z.record(z.string(), z.unknown()) }),
  },
  'memory.remove': {
    auth: 'session' as const,
    input: z.object({
      projectId: z.string().min(1).optional(),
      id: z.string().min(1),
    }),
    output: z.object({ removed: z.boolean() }),
  },
  'eval.recommendModels': {
    auth: 'session' as const,
    input: z
      .object({
        projectId: z.string().min(1).optional(),
        roleId: z.string().min(1).optional(),
        limitPerRole: z.number().int().min(1).max(10).optional(),
      })
      .optional(),
    output: z.object({ report: z.record(z.string(), z.unknown()) }),
  },
  'export.runBundle': {
    auth: 'session' as const,
    input: z.object({
      projectId: z.string().min(1).optional(),
      runId: z.string().min(1),
      outDir: z.string().min(1),
    }),
    output: z.object({ result: z.record(z.string(), z.unknown()) }),
  },
  'export.verifyBundle': {
    auth: 'session' as const,
    input: z.object({ bundleDir: z.string().min(1) }),
    output: z.object({ verification: z.record(z.string(), z.unknown()) }),
  },
  'retention.plan': {
    auth: 'session' as const,
    input: z
      .object({
        projectId: z.string().min(1).optional(),
        maxAgeDays: z.number().int().min(1).max(3650).optional(),
        keepMinRuns: z.number().int().min(1).max(1000).optional(),
      })
      .optional(),
    output: z.object({ plan: z.record(z.string(), z.unknown()) }),
  },
  'retention.apply': {
    auth: 'session' as const,
    input: z.object({
      projectId: z.string().min(1).optional(),
      maxAgeDays: z.number().int().min(1).max(3650).optional(),
      keepMinRuns: z.number().int().min(1).max(1000).optional(),
      apply: z.boolean().default(false),
    }),
    output: z.object({ result: z.record(z.string(), z.unknown()) }),
  },

  // M4-G2: Human answer to orchestrator question (Project RPC, human operate+ only)
  'task.answerQuestion': {
    auth: 'session' as const,
    input: z
      .object({
        runId: z.string().min(1),
        questionId: z.string().min(1),
        answerText: z.string().trim().min(1).max(4000),
        selectedOption: z.string().trim().min(1).max(200).optional(),
        expectedDecisionVersion: z.number().int().min(0).optional(),
      })
      .strict(),
    output: z.object({
      decisionVersion: z.number().int().min(0),
      status: z.string(),
      pauseReason: z.string().nullable(),
      resumed: z.boolean(),
      task: taskDetailViewSchema,
    }),
  },

  // M4-G2: Hub-level Owner administration for orchestrator principals & audit (`orchestratorAdmin.*`)
  'orchestratorAdmin.issueToken': {
    auth: 'session' as const,
    input: z
      .object({
        label: z.string().trim().min(1).max(120),
        projectIds: z.array(z.string().trim().min(1)).min(1).max(50),
        ttlDays: z.number().int().min(1).max(90).optional(),
      })
      .strict(),
    output: z.object({
      principal: z.record(z.string(), z.unknown()),
      token: z.string(),
    }),
  },
  'orchestratorAdmin.listTokens': {
    auth: 'session' as const,
    input: z
      .object({
        includeRevoked: z.boolean().optional(),
      })
      .strict()
      .optional(),
    output: z.object({
      principals: z.array(z.record(z.string(), z.unknown())),
    }),
  },
  'orchestratorAdmin.revokeToken': {
    auth: 'session' as const,
    input: z
      .object({
        principalId: z.string().trim().min(1),
      })
      .strict(),
    output: z.object({
      revoked: z.boolean(),
      principalId: z.string(),
    }),
  },
  'orchestratorAdmin.listAudit': {
    auth: 'session' as const,
    input: z
      .object({
        projectId: z.string().min(1).optional(),
        principalId: z.string().min(1).optional(),
        principalKind: z.string().min(1).optional(),
        type: z.string().min(1).optional(),
        targetPath: z.string().min(1).optional(),
        cursor: z
          .object({
            createdAt: z.string().min(1),
            id: z.string().min(1),
          })
          .strict()
          .optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict()
      .optional(),
    output: z.object({
      events: z.array(z.record(z.string(), z.unknown())),
      nextCursor: z
        .object({
          createdAt: z.string(),
          id: z.string(),
        })
        .nullable(),
    }),
  },
  'orchestratorAdmin.verifyAudit': {
    auth: 'session' as const,
    input: z.object({}).strict().optional(),
    output: z.object({
      valid: z.boolean(),
      eventCount: z.number().int().min(0),
      brokenEventId: z.string().optional(),
      headHash: z.string().nullable().optional(),
    }),
  },

  // M4-G2: Project-level typed orchestrator command interface (`orchestrator.*`, orchestrator principal ONLY)
  'orchestrator.queryStatus': {
    auth: 'session' as const,
    input: z
      .object({
        runId: z.string().min(1),
        idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
        expectedDecisionVersion: z.number().int().min(0).nullable(),
      })
      .strict(),
    output: z.object({
      commandId: z.string(),
      replayed: z.boolean(),
      projection: z.record(z.string(), z.unknown()),
    }),
  },
  'orchestrator.proposeBlueprint': {
    auth: 'session' as const,
    input: z
      .object({
        runId: z.string().min(1),
        idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
        expectedDecisionVersion: z.number().int().min(0),
        blueprint: z
          .object({
            summary: z.string().max(500).optional(),
            nodes: z.array(dynamicBlueprintNodeRpcSchema).min(1).max(12),
          })
          .strict(),
        note: z.string().max(1000).optional(),
      })
      .strict(),
    output: z.record(z.string(), z.unknown()),
  },
  'orchestrator.reviseBlueprint': {
    auth: 'session' as const,
    input: z
      .object({
        runId: z.string().min(1),
        idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
        expectedDecisionVersion: z.number().int().min(0),
        blueprint: z
          .object({
            summary: z.string().max(500).optional(),
            nodes: z.array(dynamicBlueprintNodeRpcSchema).min(1).max(12),
          })
          .strict(),
        note: z.string().max(1000).optional(),
      })
      .strict(),
    output: z.record(z.string(), z.unknown()),
  },
  'orchestrator.retryNode': {
    auth: 'session' as const,
    input: z
      .object({
        runId: z.string().min(1),
        nodeId: z.string().min(1),
        idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
        expectedDecisionVersion: z.number().int().min(0),
        expectedAttemptGeneration: z.number().int().min(1),
        preferPlacement: orchestratorSoftPlacementRpcSchema.optional(),
        reason: z.string().max(500).optional(),
      })
      .strict(),
    output: z.record(z.string(), z.unknown()),
  },
  'orchestrator.reassignNode': {
    auth: 'session' as const,
    input: z
      .object({
        runId: z.string().min(1),
        nodeId: z.string().min(1),
        idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
        expectedDecisionVersion: z.number().int().min(0),
        expectedAttemptGeneration: z.number().int().min(1),
        placement: orchestratorSoftPlacementRpcSchema,
        reason: z.string().max(500).optional(),
      })
      .strict(),
    output: z.record(z.string(), z.unknown()),
  },
  'orchestrator.pauseRun': {
    auth: 'session' as const,
    input: z
      .object({
        runId: z.string().min(1),
        idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
        expectedDecisionVersion: z.number().int().min(0),
        reason: z.string().max(500).optional(),
      })
      .strict(),
    output: z.record(z.string(), z.unknown()),
  },
  'orchestrator.cancelRun': {
    auth: 'session' as const,
    input: z
      .object({
        runId: z.string().min(1),
        idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
        expectedDecisionVersion: z.number().int().min(0),
        reason: z.string().max(500).optional(),
      })
      .strict(),
    output: z.record(z.string(), z.unknown()),
  },
  'orchestrator.askHuman': {
    auth: 'session' as const,
    input: z
      .object({
        runId: z.string().min(1),
        idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
        expectedDecisionVersion: z.number().int().min(0),
        questionText: z.string().trim().min(1).max(2000),
        options: z.array(z.string().trim().min(1).max(200)).max(10).optional(),
        nodeId: z.string().min(1).optional(),
        expiresInMs: z.number().int().min(60_000).max(604_800_000).optional(),
      })
      .strict(),
    output: z.record(z.string(), z.unknown()),
  },
} as const;
