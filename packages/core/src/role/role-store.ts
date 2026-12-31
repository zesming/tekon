import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';

import { stringify as stringifyYaml } from 'yaml';

import {
  resolveSafeTekonPath,
  writeFileAtomically,
} from '../artifact/store.js';
import type { DiscoveredAgent } from '../runtime/agent-discovery.js';
import {
  GENERAL_ROLE_IDS,
  nodePlacementSchema,
  roleSchema,
  type NodeExecutionTarget,
  type NodePlacement,
  type Role,
} from '../types/domain.js';
import {
  cleanupWorkflowOverridesForRole,
  findWorkflowsReferencingRole,
} from '../workflow/template-store.js';
import { listRoleIds, loadRole, type LoadedRole, type RoleSource } from './loader.js';
import type { FallbackPolicy, FallbackCandidate } from '../workflow/failover-executor.js';
import type { RoleMcpRef } from '../tools/mcp-registry.js';
import { ensurePrivateDir, resolveTekonHome } from '../hub/hub-db.js';
import {
  assertValidRolePrompt,
  materializeProjectRole,
} from './project-overrides.js';

export interface RoleRecord {
  id: Role;
  name: string;
  description: string;
  builtIn: boolean;
  overridden: boolean;
  source: RoleSource;
  overriddenSources: RoleSource[];
  category: 'general' | 'delivery';
  driver: string;
  model: string;
  effort: string;
  isolated: boolean;
  executionTarget?: NodeExecutionTarget;
  placement?: NodePlacement;
  capabilities?: string[];
  skills?: string[];
  mcps?: RoleMcpRef[];
  fallbacks?: FallbackCandidate[];
  fallbackPolicy?: FallbackPolicy;
  fallbackOnAuthError?: boolean;
  maxCostMultiplier?: number;
  systemPrompt: string;
}

export interface RoleStoreContext {
  repoPath: string;
  builtInRolesDir: string;
  builtInWorkflowsDir: string;
  userHome?: string;
}

export interface SaveRoleInput {
  id: Role;
  scope?: 'project' | 'global';
  name?: string;
  description?: string;
  driver?: string;
  model?: string;
  effort?: string;
  isolated?: boolean;
  executionTarget?: NodeExecutionTarget;
  placement?: NodePlacement;
  capabilities?: string[];
  skills?: string[];
  mcps?: RoleMcpRef[];
  fallbacks?: FallbackCandidate[];
  fallbackPolicy?: FallbackPolicy;
  fallbackOnAuthError?: boolean;
  maxCostMultiplier?: number;
  systemPrompt: string;
}

const GENERAL_ROLE_SET = new Set<string>(GENERAL_ROLE_IDS);

function toRoleRecord(
  loaded: LoadedRole,
  meta: { builtIn: boolean; overridden: boolean },
): RoleRecord {
  const category =
    loaded.agent.category ??
    (meta.builtIn && !GENERAL_ROLE_SET.has(loaded.role)
      ? 'delivery'
      : 'general');
  return {
    id: loaded.role,
    name: loaded.agent.name ?? loaded.role,
    description: loaded.agent.description ?? '',
    builtIn: meta.builtIn,
    overridden: meta.overridden,
    source: loaded.source,
    overriddenSources: loaded.overriddenSources,
    category,
    driver: loaded.agent.driver ?? '',
    model: loaded.agent.model ?? '',
    effort: loaded.agent.effort ?? '',
    isolated: Boolean(loaded.agent.isolated),
    ...(loaded.agent.executionTarget
      ? { executionTarget: loaded.agent.executionTarget }
      : {}),
    ...(loaded.agent.placement
      ? { placement: { ...loaded.agent.placement } }
      : {}),
    ...(loaded.agent.capabilities?.length
      ? { capabilities: [...loaded.agent.capabilities] }
      : {}),
    ...(loaded.agent.skills?.length
      ? { skills: [...loaded.agent.skills] }
      : {}),
    ...(loaded.agent.mcps?.length
      ? { mcps: loaded.agent.mcps.map((m) => ({ ...m })) }
      : {}),
    ...(loaded.agent.fallbacks?.length
      ? { fallbacks: loaded.agent.fallbacks.map((f) => ({ ...f })) }
      : {}),
    ...(loaded.agent.fallbackPolicy
      ? { fallbackPolicy: loaded.agent.fallbackPolicy }
      : {}),
    ...(loaded.agent.fallbackOnAuthError !== undefined
      ? { fallbackOnAuthError: loaded.agent.fallbackOnAuthError }
      : {}),
    ...(loaded.agent.maxCostMultiplier !== undefined
      ? { maxCostMultiplier: loaded.agent.maxCostMultiplier }
      : {}),
    systemPrompt: loaded.systemPrompt,
  };
}

export function listRolesDetailed(
  ctx: RoleStoreContext,
  options: { includeDelivery?: boolean } = {},
): RoleRecord[] {
  const builtInIds = new Set(listRoleIds(ctx.builtInRolesDir));
  const userRolesDir = join(resolveTekonHome(ctx.userHome), 'roles');
  const userIds = new Set(
    listRoleIds(userRolesDir).filter((id) =>
      existsSync(join(userRolesDir, id, 'agent.yaml')),
    ),
  );
  const projectRolesDir = join(ctx.repoPath, '.tekon', 'roles');
  const projectIds = new Set(
    listRoleIds(projectRolesDir).filter((id) =>
      existsSync(join(projectRolesDir, id, 'agent.yaml')),
    ),
  );
  const allIds = new Set([...builtInIds, ...userIds, ...projectIds]);

  const records: RoleRecord[] = [];
  for (const id of allIds) {
    try {
      const loaded = loadRole({
        role: id,
        repoPath: ctx.repoPath,
        builtInRolesDir: ctx.builtInRolesDir,
        userHome: ctx.userHome,
      });
      const rec = toRoleRecord(loaded, {
        builtIn: builtInIds.has(id),
        overridden:
          (builtInIds.has(id) && (projectIds.has(id) || userIds.has(id))) ||
          (userIds.has(id) && projectIds.has(id)),
      });
      if (!options.includeDelivery && rec.category === 'delivery') {
        continue;
      }
      records.push(rec);
    } catch {
      // skip corrupted directory rather than breaking list
    }
  }

  const order: readonly string[] = GENERAL_ROLE_IDS;
  return records.sort((a, b) => {
    const ai = order.indexOf(a.id);
    const bi = order.indexOf(b.id);
    if (ai >= 0 && bi >= 0) return ai - bi;
    if (ai >= 0) return -1;
    if (bi >= 0) return 1;
    return a.id.localeCompare(b.id);
  });
}

export function saveRoleConfig(
  ctx: RoleStoreContext,
  input: SaveRoleInput,
  options: { resolvedAgent?: DiscoveredAgent } = {},
): { role: RoleRecord; cleanedWorkflows: string[] } {
  const roleId = roleSchema.parse(input.id);
  assertValidRolePrompt(input.systemPrompt);
  const targetScope = input.scope ?? 'project';

  // Load effective role BEFORE materializing a new project override so global `placement` & config are preserved (closes C-MF-17!)
  let existing: LoadedRole | null = null;
  try {
    existing = loadRole({
      role: roleId,
      repoPath: ctx.repoPath,
      builtInRolesDir: ctx.builtInRolesDir,
      userHome: ctx.userHome,
    });
  } catch {
    existing = null;
  }
  if (targetScope === 'project') {
    // Ensure project override directory exists safely (copies built-in or scaffolds)
    materializeProjectRole({
      role: roleId,
      repoPath: ctx.repoPath,
      builtInRolesDir: ctx.builtInRolesDir,
    });
  }

  const effectiveSkills =
    input.skills !== undefined ? input.skills : existing?.agent.skills;
  const effectiveMcps =
    input.mcps !== undefined ? input.mcps : existing?.agent.mcps;
  const effectiveFallbacks =
    input.fallbacks !== undefined ? input.fallbacks : existing?.agent.fallbacks;
  const effectiveFallbackPolicy =
    input.fallbackPolicy !== undefined
      ? input.fallbackPolicy
      : existing?.agent.fallbackPolicy;
  const effectiveFallbackOnAuth =
    input.fallbackOnAuthError !== undefined
      ? input.fallbackOnAuthError
      : existing?.agent.fallbackOnAuthError;
  const effectiveMaxCost =
    input.maxCostMultiplier !== undefined
      ? input.maxCostMultiplier
      : existing?.agent.maxCostMultiplier;

  const agentYamlObj: Record<string, unknown> = {
    role: roleId,
    name: input.name?.trim() || existing?.agent.name || roleId,
    ...(input.description !== undefined
      ? input.description.trim()
        ? { description: input.description.trim() }
        : {}
      : existing?.agent.description
        ? { description: existing.agent.description }
        : {}),
    ...(input.driver?.trim() ? { driver: input.driver.trim() } : {}),
    ...(input.model?.trim() ? { model: input.model.trim() } : {}),
    ...(input.effort?.trim() ? { effort: input.effort.trim() } : {}),
    isolated: input.isolated ?? existing?.agent.isolated ?? false,
    ...(input.executionTarget ?? existing?.agent.executionTarget
      ? {
          executionTarget:
            input.executionTarget ?? existing?.agent.executionTarget,
        }
      : {}),
    ...(input.placement !== undefined
      ? { placement: nodePlacementSchema.parse(input.placement) }
      : existing?.agent.placement
        ? { placement: existing.agent.placement }
        : {}),
    ...(input.capabilities !== undefined
      ? input.capabilities.length > 0
        ? { capabilities: input.capabilities }
        : {}
      : existing?.agent.capabilities?.length
        ? { capabilities: existing.agent.capabilities }
        : {}),
    ...(effectiveSkills?.length ? { skills: effectiveSkills } : {}),
    ...(effectiveMcps?.length ? { mcps: effectiveMcps } : {}),
    ...(effectiveFallbacks?.length ? { fallbacks: effectiveFallbacks } : {}),
    ...(effectiveFallbackPolicy ? { fallbackPolicy: effectiveFallbackPolicy } : {}),
    ...(effectiveFallbackOnAuth !== undefined
      ? { fallbackOnAuthError: effectiveFallbackOnAuth }
      : {}),
    ...(effectiveMaxCost !== undefined ? { maxCostMultiplier: effectiveMaxCost } : {}),
    category: existing?.agent.category ?? 'general',
    injectMode: existing?.agent.injectMode ?? 'prepend',
    priority: existing?.agent.priority ?? 65,
    ...(existing?.agent.maxSkills !== undefined
      ? { maxSkills: existing.agent.maxSkills }
      : {}),
    ...(existing?.agent.knowledgeFiles.length
      ? { knowledgeFiles: existing.agent.knowledgeFiles }
      : {}),
  };

  let agentYamlPath: string;
  let systemMdPath: string;
  if (targetScope === 'global') {
    const globalDir = join(resolveTekonHome(ctx.userHome), 'roles', roleId);
    ensurePrivateDir(globalDir);
    agentYamlPath = join(globalDir, 'agent.yaml');
    systemMdPath = join(globalDir, 'system.md');
  } else {
    agentYamlPath = resolveSafeTekonPath(
      ctx.repoPath,
      `.tekon/roles/${roleId}/agent.yaml`,
    );
    systemMdPath = resolveSafeTekonPath(
      ctx.repoPath,
      `.tekon/roles/${roleId}/system.md`,
    );
  }

  writeFileAtomically(agentYamlPath, stringifyYaml(agentYamlObj));
  writeFileAtomically(systemMdPath, input.systemPrompt);

  const cleanedWorkflows = cleanupWorkflowOverridesForRole(
    {
      repoPath: ctx.repoPath,
      builtInWorkflowsDir: ctx.builtInWorkflowsDir,
    },
    roleId,
    options.resolvedAgent,
  );

  const reloaded = loadRole({
    role: roleId,
    repoPath: ctx.repoPath,
    builtInRolesDir: ctx.builtInRolesDir,
    userHome: ctx.userHome,
  });
  const builtIn = existsSync(join(ctx.builtInRolesDir, roleId, 'agent.yaml'));
  return {
    role: toRoleRecord(reloaded, { builtIn, overridden: builtIn }),
    cleanedWorkflows,
  };
}

export function duplicateRoleConfig(
  ctx: RoleStoreContext,
  sourceId: Role,
  newId?: string,
  newName?: string,
): RoleRecord {
  const loaded = loadRole({
    role: roleSchema.parse(sourceId),
    repoPath: ctx.repoPath,
    builtInRolesDir: ctx.builtInRolesDir,
    userHome: ctx.userHome,
  });
  const targetId = roleSchema.parse(
    newId ?? `${loaded.role}-copy-${Date.now().toString(36).slice(-4)}`,
  );
  const { role } = saveRoleConfig(ctx, {
    id: targetId,
    name: newName?.trim() || `${loaded.agent.name ?? loaded.role} 副本`,
    description: loaded.agent.description,
    driver: loaded.agent.driver,
    model: loaded.agent.model,
    effort: loaded.agent.effort,
    isolated: loaded.agent.isolated,
    executionTarget: loaded.agent.executionTarget,
    placement: loaded.agent.placement,
    capabilities: loaded.agent.capabilities,
    systemPrompt: loaded.systemPrompt,
  });
  return role;
}

export function deleteCustomRole(
  ctx: RoleStoreContext,
  roleId: Role,
  options: { defaultOrchestrator?: string } = {},
): void {
  const safeId = roleSchema.parse(roleId);
  if (existsSync(join(ctx.builtInRolesDir, safeId, 'agent.yaml'))) {
    throw new Error(
      `ROLE_BUILTIN_PROTECTED: 内置角色 '${safeId}' 不可删除，请使用恢复默认功能。`,
    );
  }
  if (options.defaultOrchestrator === safeId) {
    throw new Error(
      `ROLE_IN_USE: 角色 '${safeId}' 正被设为默认编排者，请先在设置中更换默认编排者。`,
    );
  }
  const refs = findWorkflowsReferencingRole(
    {
      repoPath: ctx.repoPath,
      builtInWorkflowsDir: ctx.builtInWorkflowsDir,
    },
    safeId,
  );
  if (refs.length > 0) {
    throw new Error(
      `ROLE_IN_USE: 角色 '${safeId}' 正被模板「${refs.map((r) => r.name).join('、')}」引用，请先在模板中替换后再删除。`,
    );
  }

  const targetDir = resolveSafeTekonPath(ctx.repoPath, `.tekon/roles/${safeId}`);
  if (existsSync(targetDir)) {
    if (lstatSync(targetDir).isSymbolicLink()) {
      throw new Error(`ROLE_PATH_UNSAFE: 拒绝删除符号链接目录 ${safeId}`);
    }
    const rolesRootReal = realpathSync(join(ctx.repoPath, '.tekon', 'roles'));
    const targetReal = realpathSync(targetDir);
    if (!targetReal.startsWith(`${rolesRootReal}/`)) {
      throw new Error(`ROLE_PATH_UNSAFE: 目标目录越界 ${safeId}`);
    }
    rmSync(targetDir, { recursive: true, force: true });
  }
}

export function resetBuiltInRole(
  ctx: RoleStoreContext,
  roleId: Role,
  options: { resolvedAgent?: DiscoveredAgent } = {},
): { role: RoleRecord; cleanedWorkflows: string[] } {
  const safeId = roleSchema.parse(roleId);
  if (!existsSync(join(ctx.builtInRolesDir, safeId, 'agent.yaml'))) {
    throw new Error(`ROLE_NOT_BUILTIN: '${safeId}' 不是内置角色，无法恢复默认。`);
  }
  const targetDir = resolveSafeTekonPath(ctx.repoPath, `.tekon/roles/${safeId}`);
  if (existsSync(targetDir)) {
    mkdirSync(join(ctx.repoPath, '.tekon', 'roles'), { recursive: true });
    rmSync(targetDir, { recursive: true, force: true });
  }
  const cleanedWorkflows = cleanupWorkflowOverridesForRole(
    {
      repoPath: ctx.repoPath,
      builtInWorkflowsDir: ctx.builtInWorkflowsDir,
    },
    safeId,
    options.resolvedAgent,
  );
  const loaded = loadRole({
    role: safeId,
    repoPath: ctx.repoPath,
    builtInRolesDir: ctx.builtInRolesDir,
    userHome: ctx.userHome,
  });
  return {
    role: toRoleRecord(loaded, { builtIn: true, overridden: false }),
    cleanedWorkflows,
  };
}
