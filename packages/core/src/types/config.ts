import { z } from 'zod';

import {
  commandInvocationSchema,
  gateConfigSchema,
  roleSchema,
} from './domain.js';
import { CODEX_PROFILE_NAME, passthroughEnvSchema } from '../config/tekon-config.js';

const unsafeToolNames = new Set(['rm', 'sudo', 'su', 'chmod', 'chown']);
const shellMetaPattern = /[;&|`$<>]/u;

export const DEFAULT_REAL_PROVIDER_TIMEOUT_MS = 60 * 60 * 1000;
export const DEFAULT_COMMAND_PROGRESS_HEARTBEAT_MS = 60 * 1000;
export const DEFAULT_COMMAND_NO_PROGRESS_TIMEOUT_MS = 15 * 60 * 1000;

function assertSafeCommand(command: { tool: string; args?: string[] }) {
  if (unsafeToolNames.has(command.tool)) {
    return false;
  }

  if (shellMetaPattern.test(command.tool)) {
    return false;
  }

  return !(command.args ?? []).some((arg) => shellMetaPattern.test(arg));
}

export const toolPolicySchema = z.object({
  allow: z.array(z.string()).default([]),
  deny: z.array(z.string()).default([]),
});
export type ToolPolicy = z.infer<typeof toolPolicySchema>;

export const permissionProfileSchema = z
  .object({
    sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']),
    approval: z.enum(['never', 'on-request', 'on-failure']),
    filesystemScope: z.array(z.string().min(1)).min(1),
    network: z.enum(['disabled', 'restricted', 'enabled']).default('disabled'),
    tools: toolPolicySchema.default({ allow: [], deny: [] }),
  })
  .superRefine((profile, ctx) => {
    if (
      profile.sandbox === 'danger-full-access' &&
      profile.approval === 'never'
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'danger-full-access requires an approval boundary',
        path: ['approval'],
      });
    }

    if (profile.filesystemScope.includes('/')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'filesystem scope must not be the filesystem root',
        path: ['filesystemScope'],
      });
    }

    if (profile.tools.allow.includes('*') && profile.tools.deny.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'wildcard tools require explicit deny rules',
        path: ['tools', 'deny'],
      });
    }
  });
export type PermissionProfile = z.infer<typeof permissionProfileSchema>;

export const commandPolicySchema = z
  .object({
    allow: z.array(commandInvocationSchema).default([]),
    deny: z.array(commandInvocationSchema).default([]),
    requiresHumanApproval: z.array(commandInvocationSchema).default([]),
    cwdScope: z.array(z.string().min(1)).min(1),
    network: z.enum(['disabled', 'restricted', 'enabled']).default('disabled'),
  })
  .superRefine((policy, ctx) => {
    for (const [listName, list] of [
      ['allow', policy.allow] as const,
      ['deny', policy.deny] as const,
      ['requiresHumanApproval', policy.requiresHumanApproval] as const,
    ]) {
      for (const [index, command] of list.entries()) {
        if (!assertSafeCommand(command)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              'command policy cannot contain shell metacharacters or unsafe tool defaults',
            path: [listName, index],
          });
        }
      }
    }
  });
export type CommandPolicy = z.infer<typeof commandPolicySchema>;

export const agentAdapterConfigSchema = z.object({
  provider: z.enum(['mock', 'claude-code', 'codex', 'agy', 'acp', 'dsh-headless', 'custom']),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).default([]),
  profile: z
    .string()
    .regex(CODEX_PROFILE_NAME, 'agent profile must be a safe profile name')
    .optional(),
  promptMode: z.enum(['stdin', 'arg-append', 'file']).default('stdin'),
  outputFormat: z.enum(['text', 'json', 'stream-json']).default('text'),
  permissionProfile: permissionProfileSchema,
  /**
   * Explicit, informed acknowledgment that this provider's network egress
   * CANNOT be proven restricted (phase 5b). The dsh headless sandbox governs
   * file effects only — network stays unrestricted in every mode, and there is
   * no dsh flag/env/config to disable it (design §18.1). The capability guard
   * (assertAgentProviderCapabilities) refuses `network: 'enabled'` for every
   * provider EXCEPT a dsh-headless config that carries this acknowledgment set
   * to true. This keeps the global guard fail-closed for codex/claude and for
   * any misconfigured dsh, while letting a maintainer opt a single provider
   * into unrestricted network with eyes open. Never persisted as a substitute
   * for a truthful `network` value — the profile still honestly declares
   * `enabled`.
   */
  acknowledgeUnrestrictedNetwork: z.boolean().optional(),
  /**
   * Extra variable names (never values) the provider receives, from the repo
   * config `providers.<name>.passthroughEnv`. Values are read from the Tekon
   * process environment at execution time; gate commands never see them.
   */
  passthroughEnv: passthroughEnvSchema.optional(),
  /**
   * Optional private artifact storage roots (outside the Git workspace, e.g. Worker `<workDir>/storage`)
   * permitted exclusively for Tekon run artifact output directories (`<root>/.tekon/runs/<runId>/<nodeId>`),
   * without widening the provider's workspace `filesystemScope`.
   */
  artifactOutputRoots: z.array(z.string().min(1)).optional(),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .default(DEFAULT_REAL_PROVIDER_TIMEOUT_MS),
  progressHeartbeatMs: z
    .number()
    .int()
    .positive()
    .default(DEFAULT_COMMAND_PROGRESS_HEARTBEAT_MS),
  noProgressTimeoutMs: z
    .number()
    .int()
    .positive()
    .default(DEFAULT_COMMAND_NO_PROGRESS_TIMEOUT_MS),
});
export type AgentAdapterConfig = z.infer<typeof agentAdapterConfigSchema>;

export const worktreeLeaseSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  role: roleSchema,
  repoPath: z.string().min(1),
  worktreePath: z.string().min(1),
  branchName: z.string().min(1),
  baseHead: z.string().min(1).nullable().optional(),
  createdAt: z.string().datetime(),
  releasedAt: z.string().datetime().nullable().optional(),
});
export type WorktreeLease = z.infer<typeof worktreeLeaseSchema>;

export const runContextSchema = z.object({
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  projectId: z.string().min(1),
  repoPath: z.string().min(1),
  dataDir: z.string().min(1),
});
export type RunContext = z.infer<typeof runContextSchema>;

export const workflowTemplateSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  nodes: z
    .array(
      z.object({
        id: z.string().min(1),
        role: roleSchema,
        gates: z.array(gateConfigSchema).default([]),
        dependsOn: z.array(z.string()).default([]),
      }),
    )
    .min(1),
});
export type WorkflowTemplate = z.infer<typeof workflowTemplateSchema>;

export const dynamicWorkflowSpecSchema = z.object({
  goal: z.string().min(1),
  requiredRoles: z.array(roleSchema).min(1),
  gates: z.array(gateConfigSchema).default([]),
});
export type DynamicWorkflowSpec = z.infer<typeof dynamicWorkflowSpecSchema>;

export const constraintRuleEntrySchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  appliesTo: z.array(roleSchema).optional(),
});
export type ConstraintRuleEntry = z.infer<typeof constraintRuleEntrySchema>;

export const constraintRulesSchema = z.object({
  hard: z.array(constraintRuleEntrySchema).default([]),
  conditional: z.array(constraintRuleEntrySchema).default([]),
  soft: z.array(constraintRuleEntrySchema).default([]),
});
export type ConstraintRules = z.infer<typeof constraintRulesSchema>;
