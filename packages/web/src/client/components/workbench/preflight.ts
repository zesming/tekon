import type { z } from 'zod';
import type {
  agentDiscoverySnapshotSchema,
  discoveredAgentSchema,
  linearWorkflowRecordSchema,
  roleRecordSchema,
} from '../../../shared/workbench-contract.js';

type AgentSnapshot = z.infer<typeof agentDiscoverySnapshotSchema>;
type DiscoveredAgent = z.infer<typeof discoveredAgentSchema>;
type RoleRecord = z.infer<typeof roleRecordSchema>;
type WorkflowRecord = z.infer<typeof linearWorkflowRecordSchema>;

export interface PreflightBlocker {
  roleId: string;
  driver: string;
  status: DiscoveredAgent['status'];
  reason?: string;
  hint?: string;
}

export function isExecutableAgent(agent: DiscoveredAgent | undefined): boolean {
  return Boolean(agent && agent.status === 'ready' && agent.executable !== false);
}

/**
 * Computes preflight blockers for the New Task hero composer.
 * Aligned with backend `workbench-runtime.ts`:
 * - Static workflow nodes explicitly declared as `external` or `human`
 *   (at node level or via their bound role) are exempt from local driver checks.
 * - Dynamic orchestration (`__dynamic__`) runs planning locally via the
 *   orchestrator role and therefore NEVER exempts `external`/`human` roles.
 */
export function computePreflightBlockers(params: {
  agentsSnapshot: AgentSnapshot | null;
  heroSelection: string;
  workflows: WorkflowRecord[];
  defaultOrchestrator: string;
  roles: RoleRecord[];
}): PreflightBlocker[] {
  const { agentsSnapshot, heroSelection, workflows, defaultOrchestrator, roles } = params;
  if (!agentsSnapshot) return [];

  const agentMap = new Map(agentsSnapshot.agents.map((a) => [a.id, a]));
  const roleMap = new Map(roles.map((r) => [r.id, r]));
  const readyAgent = agentsSnapshot.agents.find((a) => isExecutableAgent(a));
  const isDynamic = heroSelection === '__dynamic__';

  const targetsToCheck: Array<{
    roleId: string;
    nodeExecutionTarget?: 'local' | 'external' | 'human';
    nodePlacementMode?: 'local' | 'prefer' | 'pin';
    nodeOverrideDriver?: string;
  }> = [];

  if (isDynamic) {
    targetsToCheck.push({ roleId: defaultOrchestrator || 'orchestrator' });
  } else {
    const wf = workflows.find((w) => w.id === heroSelection);
    if (wf) {
      for (const n of wf.nodes) {
        targetsToCheck.push({
          roleId: n.role,
          nodeExecutionTarget: n.executionTarget,
          nodePlacementMode: n.placement?.mode,
          nodeOverrideDriver: n.overrideDriver,
        });
      }
    }
  }

  const blockers: PreflightBlocker[] = [];
  const seenRoleDriver = new Set<string>();

  for (const item of targetsToCheck) {
    const role = roleMap.get(item.roleId);
    if (!role) continue;

    const effectiveTarget =
      item.nodeExecutionTarget ?? role.executionTarget ?? 'local';
    if (effectiveTarget === 'external' || effectiveTarget === 'human') {
      if (isDynamic) {
        blockers.push({
          roleId: item.roleId,
          driver: effectiveTarget,
          status: 'unsupported',
          reason: '动态编排必须绑定本机可执行 Agent（不支持外部交接/人工执行角色）',
          hint: '请在设置中将默认编排角色切换为本机可执行 Agent',
        });
      }
      continue;
    }

    const effectivePlacementMode =
      item.nodePlacementMode ?? role.placement?.mode;
    if (!isDynamic && (effectivePlacementMode === 'pin' || effectivePlacementMode === 'prefer')) {
      continue;
    }

    const effectiveDriver =
      item.nodeOverrideDriver?.trim() ||
      role.driver.trim() ||
      readyAgent?.id ||
      agentsSnapshot.agents[0]?.id ||
      'claude-code';
    const dedupeKey = `${item.roleId}:${effectiveDriver}`;
    if (seenRoleDriver.has(dedupeKey)) continue;
    seenRoleDriver.add(dedupeKey);

    const ag = agentMap.get(effectiveDriver);
    if (!isExecutableAgent(ag)) {
      blockers.push({
        roleId: item.roleId,
        driver: effectiveDriver,
        status: ag?.status ?? 'not_installed',
        hint:
          ag?.status === 'unauthenticated'
            ? ag.loginHint
            : ag?.status === 'unsupported'
              ? ag.unsupportedHint
              : ag?.installHint,
      });
    }
  }

  return blockers;
}
