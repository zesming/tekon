import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

import { resolveTekonHome } from '../hub/hub-db.js';

/**
 * Red Line #4: Worker local hard policy ceiling (`~/.tekon/worker.yaml`).
 * A Hub can NEVER escalate a Worker beyond its locally configured policy ceiling!
 */
export const workerPolicySchema = z
  .object({
    /** Project IDs this Worker is allowed to execute for (`['*']` allows all Hub projects; `[]` blocks all). */
    allowedProjectIds: z.array(z.string().min(1)).default(['*']),
    /** Local Agent executors permitted on this Worker (empty = deny all agent execution!). */
    allowedExecutors: z
      .array(z.string().min(1))
      .default(['claude-code', 'codex', 'agy']),
    /** Optional allowlist of declared tools/capabilities this Worker permits. `['*']` allows all detected tools. */
    allowedTools: z.array(z.string().min(1)).default(['*']),
    /**
     * P1-18: Local allowlist of authorized L2 CLI install specs (`"<id>:<binary>:<packageManager>:<packageName>"`, or `"*"`).
     * Empty by default so remote Hub manifests can NEVER silently swap a tool's package identity during `--apply`!
     */
    allowedInstallSpecs: z.array(z.string().min(1)).default([]),
    /** When true, Worker refuses ALL writable (`requiresWrite: true`) jobs regardless of Hub request. */
    readOnly: z.boolean().default(false),
    /** Maximum concurrent jobs accepted by this Worker. */
    maxConcurrency: z.number().int().min(1).max(16).default(2),
    /** Local sandbox enforcement level reported to Hub. */
    sandboxMode: z.enum(['host-process', 'read-only', 'container']).default('host-process'),
    /** M3 Strong Sandbox: OCI image used when `sandboxMode: 'container'` (required when container mode is enabled). */
    containerImage: z.string().min(1).max(256).optional(),
    /** M3 Strong Sandbox: Preferred container runtime (`docker` | `podman` | `container`). */
    containerRuntime: z.enum(['docker', 'podman', 'container']).optional(),
    /** M3 Strong Sandbox: When false (default), container runs with `--network=none`. */
    allowContainerNetwork: z.boolean().default(false),
    /** Explicit labels advertised to Hub router. */
    labels: z.array(z.string().min(1).max(48)).max(24).default([]),
  })
  .strict();

export type WorkerLocalPolicy = z.infer<typeof workerPolicySchema>;

export interface WorkerPolicySummary {
  readOnly: boolean;
  sandboxMode: 'host-process' | 'read-only' | 'container';
  maxConcurrency: number;
  allowedExecutors: string[];
  allowedProjectCount: number;
  allowsAllProjects: boolean;
}

export interface PersistedEnrollmentConstraints {
  readOnly: boolean;
  maxConcurrency: number;
}

export function resolveWorkerPolicyPath(userHome?: string): string {
  return join(resolveTekonHome(userHome), 'worker.yaml');
}

export function defaultWorkerLocalPolicy(overrides?: Partial<WorkerLocalPolicy>): WorkerLocalPolicy {
  return workerPolicySchema.parse(overrides ?? {});
}

export function loadWorkerLocalPolicy(options: {
  userHome?: string;
  configPath?: string;
  enforcedConstraints?: PersistedEnrollmentConstraints;
} = {}): WorkerLocalPolicy {
  const path = options.configPath ?? resolveWorkerPolicyPath(options.userHome);
  const base = existsSync(path)
    ? workerPolicySchema.parse(parseYaml(readFileSync(path, 'utf8')) ?? {})
    : defaultWorkerLocalPolicy();
  if (!options.enforcedConstraints) return base;
  // P1-07: Enrollment-time safety ceilings (e.g. `--read-only`) remain strictly enforced on restart!
  const effectiveReadOnly = base.readOnly || options.enforcedConstraints.readOnly;
  return {
    ...base,
    readOnly: effectiveReadOnly,
    // Keep container isolation orthogonal to readOnly workspace writability!
    sandboxMode:
      base.sandboxMode === 'container'
        ? 'container'
        : effectiveReadOnly
          ? 'read-only'
          : base.sandboxMode,
    maxConcurrency: Math.min(base.maxConcurrency, options.enforcedConstraints.maxConcurrency),
  };
}

export function summarizeWorkerPolicy(policy: WorkerLocalPolicy): WorkerPolicySummary {
  const effectiveReadOnly = policy.readOnly || policy.sandboxMode === 'read-only';
  return {
    readOnly: effectiveReadOnly,
    sandboxMode:
      policy.sandboxMode === 'container'
        ? 'container'
        : effectiveReadOnly
          ? 'read-only'
          : policy.sandboxMode,
    maxConcurrency: policy.maxConcurrency,
    allowedExecutors: [...policy.allowedExecutors],
    allowedProjectCount: policy.allowedProjectIds.length,
    allowsAllProjects: policy.allowedProjectIds.includes('*'),
  };
}

export interface WorkerJobPolicyCheckInput {
  projectId: string;
  jobKind: 'node_exec' | 'handoff_claim';
  requiresWrite: boolean;
  driver: string | null;
  requiresCapabilities: string[];
}

/**
 * Red Line #4 + P1-07: Fail-closed policy enforcement on the Worker side BEFORE executing any signed job.
 * - `allowedExecutors: []` denies ALL jobs (never bypassed when `driver` is omitted!)
 * - `node_exec` REQUIRES an explicit allowed `driver`
 * - `readOnly` denies ALL `requiresWrite: true` jobs
 */
export function assertJobAllowedByWorkerPolicy(
  policy: WorkerLocalPolicy,
  job: WorkerJobPolicyCheckInput,
): void {
  const effectiveReadOnly = policy.readOnly || policy.sandboxMode === 'read-only';
  if (effectiveReadOnly && job.requiresWrite) {
    throw new Error(
      'WORKER_POLICY_READ_ONLY: 本地 Worker 策略为只读模式，拒绝执行需要写入权限的远端任务。',
    );
  }
  if (policy.allowedProjectIds.length === 0) {
    throw new Error(
      'WORKER_POLICY_PROJECT_DENIED: 本地 Worker 未授权任何项目（allowedProjectIds 为空）。',
    );
  }
  if (
    !policy.allowedProjectIds.includes('*') &&
    !policy.allowedProjectIds.includes(job.projectId)
  ) {
    throw new Error(
      `WORKER_POLICY_PROJECT_DENIED: 本地 Worker 策略不允许执行项目 '${job.projectId}' 的任务。`,
    );
  }
  if (policy.allowedExecutors.length === 0) {
    throw new Error(
      'WORKER_POLICY_EXECUTOR_DENIED: 本地 Worker 未允许任何执行器（allowedExecutors 为空），拒绝执行任务。',
    );
  }
  if (job.jobKind === 'node_exec') {
    if (!job.driver) {
      throw new Error(
        'WORKER_POLICY_DRIVER_REQUIRED: node_exec 任务必须显式声明执行器 driver。',
      );
    }
    if (!policy.allowedExecutors.includes(job.driver)) {
      throw new Error(
        `WORKER_POLICY_EXECUTOR_DENIED: 本地 Worker 策略禁止调用执行器 '${job.driver}'。`,
      );
    }
  } else if (job.driver && !policy.allowedExecutors.includes(job.driver)) {
    throw new Error(
      `WORKER_POLICY_EXECUTOR_DENIED: 本地 Worker 策略禁止调用执行器 '${job.driver}'。`,
    );
  }
  if (
    job.requiresCapabilities.length > 0 &&
    !policy.allowedTools.includes('*')
  ) {
    for (const cap of job.requiresCapabilities) {
      if (!policy.allowedTools.includes(cap)) {
        throw new Error(
          `WORKER_POLICY_TOOL_DENIED: 本地 Worker 策略未授权能力/工具 '${cap}'。`,
        );
      }
    }
  }
}
