import { createHash } from 'node:crypto';
import { z } from 'zod';

import type { GateType, Role } from '../types/domain.js';
import {
  normalizeExecutableTemplate,
  type WorkflowTemplate,
} from './template.js';
import {
  captureRepoCommands,
  commandBindingBehavior,
  materializeBoundGate,
  normalizeRepoCommands,
  type BoundRepoCommand,
  type CommandBindingBehavior,
} from './repo-command-binding.js';
import { gatesWithStableKeys } from './workflow-runtime.js';
import { runBudgetLimitsSchema } from './run-budget.js';
import {
  readTekonConfig,
  resolveDefaultAgent,
  FALLBACK_DEFAULT_AGENT,
} from '../config/tekon-config.js';

export interface RunPlanGate {
  nodeId: string;
  role: Role;
  type: GateType;
  requiresHumanApproval: boolean;
  timeoutMs?: number;
}

export interface RunPlanGatePreview extends RunPlanGate {
  gateIndex?: number;
  commandBinding?: {
    status: 'inline' | 'resolved' | 'not-applicable' | 'missing';
    source: 'template' | BoundRepoCommand['source']['kind'];
    commandRef?: BoundRepoCommand['commandRef'];
    behavior: CommandBindingBehavior;
    fingerprint?: string;
  };
}

/** 签名仅用于Web白名单投影，密钥及签名结果均不参与持久计划。 */
export interface RunPlanPreviewSigner {
  comparisonScope: string;
  sign(privateFacts: string): string;
}

export interface RunPlanPhaseSummary {
  id: string;
  name: string;
  nodeIds: string[];
}

export interface RunPlanV2 {
  digest: string;
  digestVersion: 2;
  mode: 'workflow' | 'goal';
  template: WorkflowTemplate;
  roleChain: Role[];
  gates: RunPlanGate[];
  requiresUnrestrictedNetwork: boolean;
  phases: RunPlanPhaseSummary[];
  agent: string;
  profile?: string;
  allowDirtyBase?: boolean;
  timeoutMs?: number;
  noProgressTimeoutMs?: number;
  progressHeartbeatMs?: number;
  templateId?: string;
  templateVersion?: number | string;
  budget?: Record<string, number>;
}

export interface RunPlanV3 extends Omit<RunPlanV2, 'digestVersion'> {
  digestVersion: 3;
  repoCommands: BoundRepoCommand[];
}

export type RunPlan = RunPlanV2 | RunPlanV3;

export interface RunPlanPreview {
  digest: string;
  digestVersion: 2 | 3;
  mode: 'workflow' | 'goal';
  roleChain: Role[];
  gates: RunPlanGatePreview[];
  comparisonScope?: string;
  requiresUnrestrictedNetwork: boolean;
  phases: RunPlanPhaseSummary[];
  agent: string;
  profile?: string;
  allowDirtyBase?: boolean;
  timeoutMs?: number;
  noProgressTimeoutMs?: number;
  progressHeartbeatMs?: number;
  templateId?: string;
  templateVersion?: number | string;
  budget?: Record<string, number>;
}

export interface RunPlanContext {
  agent?: string;
  mode?: 'workflow' | 'goal';
  profile?: string;
  allowDirtyBase?: boolean;
  timeoutMs?: number;
  noProgressTimeoutMs?: number;
  progressHeartbeatMs?: number;
  templateId?: string;
  templateVersion?: number | string;
  budget?: Record<string, number>;
}

/**
 * Standard canonical JSON: sorts object keys and strips undefined values,
 * but PRESERVES nested keys named "digest" (e.g. command.env.digest).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  const entries = keys.map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`,
  );
  return `{${entries.join(',')}}`;
}

/**
 * Legacy v1 canonical JSON: recursively filters out any key named "digest".
 * Frozen for backward-compatibility verification.
 */
export function canonicalJsonV1(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonV1(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => key !== 'digest' && obj[key] !== undefined)
    .sort();
  const entries = keys.map(
    (key) => `${JSON.stringify(key)}:${canonicalJsonV1(obj[key])}`,
  );
  return `{${entries.join(',')}}`;
}

export function computeRunPlanDigestV1(plan: unknown): string {
  const canonical = canonicalJsonV1(plan);
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Computes deterministic RunPlan sha256 digest: excludes ONLY the top-level
 * digest key, while preserving inner nested "digest" keys.
 */
export function computeRunPlanDigest(
  plan: Omit<RunPlan, 'digest'> | RunPlan | Record<string, unknown>,
): string {
  const { digest: _ignored, ...rest } = plan as Record<string, unknown>;
  const canonical = canonicalJson(rest);
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Pure whitelist projection from RunPlan to client-safe RunPlanPreview.
 * Excludes template definition and potential secret commands/args/env.
 */
export const toRunPlanPreview = projectRunPlanPreview;
export function projectRunPlanPreview(
  plan: RunPlan,
  signer?: RunPlanPreviewSigner,
): RunPlanPreview {
  const gates: RunPlanGatePreview[] =
    plan.digestVersion === 3
      ? plan.template.phases.flatMap((phase) =>
          phase.nodes.flatMap((node) =>
            gatesWithStableKeys(node.gates, node.id).map((gate, gateIndex) => {
              const binding =
                !gate.command && gate.commandRef
                  ? plan.repoCommands.find(
                      (entry) => entry.commandRef === gate.commandRef,
                    )
                  : undefined;
              const effective = materializeBoundGate(gate, plan.repoCommands);
              const privateFacts = canonicalJson({
                purpose: 'tekon.run-plan-gate.v1',
                nodeId: node.id,
                gateIndex,
                gate: effective,
                binding,
              });
              return {
                nodeId: node.id,
                role: node.role,
                type: gate.type,
                requiresHumanApproval: gate.requiresHumanApproval,
                ...(gate.timeoutMs !== undefined
                  ? { timeoutMs: gate.timeoutMs }
                  : {}),
                gateIndex,
                commandBinding: {
                  status: gate.command
                    ? ('inline' as const)
                    : (binding?.status ?? ('missing' as const)),
                  source: binding?.source.kind ?? ('template' as const),
                  ...(binding ? { commandRef: binding.commandRef } : {}),
                  behavior: commandBindingBehavior(effective),
                  ...(signer ? { fingerprint: signer.sign(privateFacts) } : {}),
                },
              };
            }),
          ),
        )
      : plan.gates.map((gate) => ({
          nodeId: gate.nodeId,
          role: gate.role,
          type: gate.type,
          requiresHumanApproval: gate.requiresHumanApproval,
          ...(gate.timeoutMs !== undefined
            ? { timeoutMs: gate.timeoutMs }
            : {}),
        }));
  return {
    digest: plan.digest,
    digestVersion: plan.digestVersion,
    mode: plan.mode,
    roleChain: [...plan.roleChain],
    gates,
    ...(plan.digestVersion === 3 && signer
      ? { comparisonScope: signer.comparisonScope }
      : {}),
    requiresUnrestrictedNetwork: plan.requiresUnrestrictedNetwork,
    phases: plan.phases.map((phase) => ({
      id: phase.id,
      name: phase.name,
      nodeIds: [...phase.nodeIds],
    })),
    agent: plan.agent,
    ...(plan.profile !== undefined ? { profile: plan.profile } : {}),
    ...(plan.allowDirtyBase !== undefined
      ? { allowDirtyBase: plan.allowDirtyBase }
      : {}),
    ...(plan.budget !== undefined ? { budget: plan.budget } : {}),
    ...(plan.timeoutMs !== undefined ? { timeoutMs: plan.timeoutMs } : {}),
    ...(plan.noProgressTimeoutMs !== undefined
      ? { noProgressTimeoutMs: plan.noProgressTimeoutMs }
      : {}),
    ...(plan.progressHeartbeatMs !== undefined
      ? { progressHeartbeatMs: plan.progressHeartbeatMs }
      : {}),
    ...(plan.templateId !== undefined ? { templateId: plan.templateId } : {}),
    ...(plan.templateVersion !== undefined
      ? { templateVersion: plan.templateVersion }
      : {}),
  };
}

export function agentRequiresUnrestrictedNetwork(
  agent: string | undefined,
): boolean {
  return agent === 'dsh-headless';
}

/**
 * Pure projection from a WorkflowTemplate and run context to a bound RunPlan v2.
 * - Deeply normalizes the template to freeze execution facts before any async operations.
 * - Sets digestVersion: 2 and mode.
 * - Extracts roleChain, gates, and phases summaries.
 * - An omitted agent is resolved from the repo-configured default by
 *   captureRunPlan (Web preview/admission); the inner fallback here only
 *   guards direct callers and uses the core FALLBACK_DEFAULT_AGENT.
 * - Includes execution configuration.
 * - Computes and attaches a deterministic digest over the full template and context.
 */
export function projectRunPlanV2(
  template: WorkflowTemplate,
  context: RunPlanContext = {},
): RunPlanV2 {
  const normalizedTemplate = normalizeExecutableTemplate(template);

  const roleChain: Role[] = [];
  const gates: RunPlanGate[] = [];
  const phases: RunPlanPhaseSummary[] = [];

  for (const phase of normalizedTemplate.phases) {
    const nodeIds: string[] = [];
    for (const node of phase.nodes) {
      nodeIds.push(node.id);
      roleChain.push(node.role);
      for (const gate of node.gates) {
        gates.push({
          nodeId: node.id,
          role: node.role,
          type: gate.type,
          requiresHumanApproval: gate.requiresHumanApproval,
          ...(gate.timeoutMs !== undefined
            ? { timeoutMs: gate.timeoutMs }
            : {}),
        });
      }
    }
    phases.push({
      id: phase.id,
      name: phase.name,
      nodeIds,
    });
  }

  // captureRunPlan resolves the repo-configured default before reaching this
  // point; the fallback only guards direct callers and no longer assumes codex.
  const agent = context.agent ?? FALLBACK_DEFAULT_AGENT;
  const mode = context.mode ?? 'workflow';
  const requiresUnrestrictedNetwork = agentRequiresUnrestrictedNetwork(agent);
  const templateId = context.templateId ?? normalizedTemplate.id;
  const templateVersion = context.templateVersion ?? normalizedTemplate.version;

  const planWithoutDigest: Omit<RunPlanV2, 'digest'> = {
    digestVersion: 2,
    mode,
    template: normalizedTemplate,
    roleChain,
    gates,
    requiresUnrestrictedNetwork,
    phases,
    agent,
    ...(context.profile !== undefined ? { profile: context.profile } : {}),
    ...(context.allowDirtyBase !== undefined
      ? { allowDirtyBase: context.allowDirtyBase }
      : {}),
    ...(context.budget !== undefined ? { budget: context.budget } : {}),
    ...(context.timeoutMs !== undefined
      ? { timeoutMs: context.timeoutMs }
      : {}),
    ...(context.noProgressTimeoutMs !== undefined
      ? { noProgressTimeoutMs: context.noProgressTimeoutMs }
      : {}),
    ...(context.progressHeartbeatMs !== undefined
      ? { progressHeartbeatMs: context.progressHeartbeatMs }
      : {}),
    ...(templateId !== undefined ? { templateId } : {}),
    ...(templateVersion !== undefined ? { templateVersion } : {}),
  };

  const digest = computeRunPlanDigest(planWithoutDigest);

  return {
    digest,
    ...planWithoutDigest,
  };
}

/** 冻结旧纯投影合同；新受理必须使用captureRunPlan/projectRunPlanV3。 */
export const projectRunPlan = projectRunPlanV2;

export function projectRunPlanV3(
  template: WorkflowTemplate,
  context: RunPlanContext,
  repoCommands: BoundRepoCommand[],
): RunPlanV3 {
  const base = projectRunPlanV2(template, context);
  const plan: RunPlanV3 = {
    ...base,
    digestVersion: 3,
    repoCommands: normalizeRepoCommands(base.template, repoCommands),
  };
  plan.digest = computeRunPlanDigest(plan);
  return plan;
}

export function captureRunPlan(
  repoPath: string,
  template: WorkflowTemplate,
  context: RunPlanContext = {},
): RunPlanV3 {
  // Resolve the configured default here (where repoPath is known) so a Web
  // preview that omits agent hashes the same agent as the Web admission path
  // (PD-24); both must produce one digest.
  const contextWithAgent = context.agent
    ? context
    : { ...context, agent: resolveDefaultAgent(readTekonConfig(repoPath)) };
  return projectRunPlanV3(
    template,
    contextWithAgent,
    captureRepoCommands(repoPath, template),
  );
}

export function computeLegacyV1RunPlanDigest(plan: unknown): string {
  return computeRunPlanDigestV1(plan);
}

const planContextSchema = z.object({
  agent: z.string().min(1),
  mode: z.enum(['workflow', 'goal']),
  profile: z.string().optional(),
  allowDirtyBase: z.boolean().optional(),
  budget: runBudgetLimitsSchema.optional(),
  timeoutMs: z.number().int().positive().optional(),
  noProgressTimeoutMs: z.number().int().positive().optional(),
  progressHeartbeatMs: z.number().int().positive().optional(),
  templateId: z.string().min(1).optional(),
  templateVersion: z
    .union([z.number().int().positive(), z.string().min(1)])
    .optional(),
});

/**
 * CD-24 兼容：`parallel` 是已删除的假能力字段，只曾出现在计划的 phase
 * 对象（template.phases 与顶层 phases 摘要）上。旧版本冻结的 v2/v3 快照
 * 仍携带该键。
 *
 * 投影对比前在两侧对称剔除 `parallel` 与 `digest`：parallel 是格式演进的
 * 遗留键；digest 不参与投影对比（它的真实性已由上一行
 * computeRunPlanDigest(candidate) 按冻结原字节独立认证，含 parallel 的旧
 * 快照其 digest 本就与新投影不同）。剔除只影响投影相等性，不降级完整性。
 */
function stripLegacyProjectionFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripLegacyProjectionFields);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => key !== 'parallel' && key !== 'digest')
        .map(([key, entry]) => [key, stripLegacyProjectionFields(entry)]),
    );
  }
  return value;
}

/**
 * CD-09 兼容：节点 `workspace` 字段引入前冻结的 v2/v3 快照，其
 * template.phases[].nodes[] 上没有该键。历史执行始终是 worktree 隔离，
 * 因此只对“缺失”补 'worktree' 默认值；显式声明的值原样保留——篡改
 * workspace 仍会在投影对比中失败，防篡改不降级。digest 认证仍在冻结原
 * 字节上进行，本函数只作用于投影相等性比较。
 */
function withLegacyNodeWorkspaceDefaults(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const root = value as Record<string, unknown>;
  const template = root.template;
  if (!template || typeof template !== 'object' || Array.isArray(template)) {
    return value;
  }
  const phases = (template as Record<string, unknown>).phases;
  if (!Array.isArray(phases)) return value;
  const cloned = structuredClone(root) as Record<string, unknown>;
  const clonedPhases = (cloned.template as Record<string, unknown>)
    .phases as unknown[];
  for (const phase of clonedPhases) {
    if (!phase || typeof phase !== 'object' || Array.isArray(phase)) continue;
    const nodes = (phase as Record<string, unknown>).nodes;
    if (!Array.isArray(nodes)) continue;
    for (const node of nodes) {
      if (node && typeof node === 'object' && !Array.isArray(node)) {
        const record = node as Record<string, unknown>;
        if (!Object.hasOwn(record, 'workspace')) {
          record.workspace = 'worktree';
        }
      }
    }
  }
  return cloned;
}

/** 从已确认内容重新投影，验证版本、完整模板及所有派生展示字段。 */
export function validateRunPlanV2(
  value: unknown,
  errorCode = 'PLAN_DIGEST_MISMATCH',
): RunPlanV2 {
  const reject = (path: string): never => {
    throw new Error(`${errorCode}: ${path}`);
  };
  if (!value || typeof value !== 'object' || Array.isArray(value))
    reject('plan');
  const candidate = value as Record<string, unknown>;
  if (candidate.digestVersion !== 2) reject('digestVersion');
  const context = planContextSchema.safeParse(candidate);
  if (!context.success) reject('context');
  let projected: RunPlanV2;
  try {
    projected = projectRunPlanV2(
      candidate.template as WorkflowTemplate,
      context.data,
    );
  } catch {
    return reject('template');
  }
  if (candidate.digest !== computeRunPlanDigest(candidate)) reject('digest');
  if (
    canonicalJson(
      stripLegacyProjectionFields(withLegacyNodeWorkspaceDefaults(candidate)),
    ) !== canonicalJson(stripLegacyProjectionFields(projected))
  )
    reject('projection');
  // 返回经冻结原字节认证的 digest（candidate.digest 已在上一行通过哈希
  // 认证），而不是重投影产生的新 digest。这样下游对 workflow.planDigest 的
  // 复核与 classifyExecutionBinding 才能匹配升级前冻结的计划身份；投影的
  // 结构正确性已由上面的 projection 对比保证。
  return { ...projected, digest: candidate.digest as string };
}

export function validateRunPlanV3(
  value: unknown,
  errorCode = 'PLAN_DIGEST_MISMATCH',
): RunPlanV3 {
  const reject = (path: string): never => {
    throw new Error(`${errorCode}: ${path}`);
  };
  if (!value || typeof value !== 'object' || Array.isArray(value))
    reject('plan');
  const candidate = value as Record<string, unknown>;
  if (candidate.digestVersion !== 3) reject('digestVersion');
  const context = planContextSchema.safeParse(candidate);
  if (!context.success) return reject('context');
  let projected: RunPlanV3;
  try {
    projected = projectRunPlanV3(
      candidate.template as WorkflowTemplate,
      context.data,
      candidate.repoCommands as BoundRepoCommand[],
    );
  } catch {
    return reject('repoCommands');
  }
  if (candidate.digest !== computeRunPlanDigest(candidate)) reject('digest');
  if (
    canonicalJson(
      stripLegacyProjectionFields(withLegacyNodeWorkspaceDefaults(candidate)),
    ) !== canonicalJson(stripLegacyProjectionFields(projected))
  )
    reject('projection');
  // 同 validateRunPlanV2：回传经冻结原字节认证的 digest，保持计划身份。
  return { ...projected, digest: candidate.digest as string };
}

export type ExecutionBinding =
  | 'frozen'
  | 'legacy-unbound'
  | 'unknown'
  | 'invalid';

/** 观察快照自洽性，不替代执行前的节点和审计链校验，也不读取当前仓库。 */
export function classifyExecutionBinding(input: {
  planSnapshot?: string | null;
  planDigest?: string | null;
  kind?: 'workflow' | 'goal';
  hasAdmission: boolean;
}): ExecutionBinding {
  const { planSnapshot, planDigest, hasAdmission } = input;
  if (planSnapshot == null && planDigest == null)
    return hasAdmission ? 'invalid' : 'legacy-unbound';
  if (!planSnapshot || !planDigest) return 'invalid';
  try {
    const parsed: unknown = JSON.parse(planSnapshot);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return 'invalid';
    const raw = parsed as Record<string, unknown>;
    if (!Object.hasOwn(raw, 'digestVersion')) {
      if (hasAdmission) return 'invalid';
      const digest = computeLegacyV1RunPlanDigest(raw);
      return planDigest === digest &&
        (!Object.hasOwn(raw, 'digest') || raw.digest === digest)
        ? 'legacy-unbound'
        : 'invalid';
    }
    if (raw.digestVersion !== 2 && raw.digestVersion !== 3) {
      return typeof raw.digestVersion === 'number' &&
        Number.isInteger(raw.digestVersion) &&
        raw.digestVersion > 0
        ? 'unknown'
        : 'invalid';
    }
    const plan =
      raw.digestVersion === 3 ? validateRunPlanV3(raw) : validateRunPlanV2(raw);
    if (planDigest !== plan.digest || (input.kind ?? 'workflow') !== plan.mode)
      return 'invalid';
    return plan.digestVersion === 3 ? 'frozen' : 'legacy-unbound';
  } catch {
    return 'invalid';
  }
}
