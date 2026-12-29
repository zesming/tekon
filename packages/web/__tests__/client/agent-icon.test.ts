import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  resolveAgentIconKind,
  resolveNodeExecutionDisplay,
} from '../../src/client/components/workbench/AgentIcon.js';
import {
  RightVerticalRail,
  TopDotLineRail,
  type RailStepItem,
} from '../../src/client/components/workbench/ProgressRail.js';
import { computePreflightBlockers } from '../../src/client/components/workbench/preflight.js';

describe('resolveAgentIconKind', () => {
  it('maps known agent families to distinct brand icon kinds', () => {
    expect(resolveAgentIconKind('chatgpt')).toBe('chatgpt');
    expect(resolveAgentIconKind('openai-cli')).toBe('chatgpt');
    expect(resolveAgentIconKind('antigravity')).toBe('antigravity');
    expect(resolveAgentIconKind('gemini-cli')).toBe('antigravity');
    expect(resolveAgentIconKind('dsh-headless')).toBe('antigravity');
    expect(resolveAgentIconKind('codex')).toBe('codex');
    expect(resolveAgentIconKind('claude-code')).toBe('claude');
  });

  it('falls back to generic icon kind for custom or unknown agents', () => {
    expect(resolveAgentIconKind('my-custom-agent')).toBe('generic');
    expect(resolveAgentIconKind('external')).toBe('generic');
    expect(resolveAgentIconKind('human')).toBe('generic');
    expect(resolveAgentIconKind('')).toBe('generic');
    expect(resolveAgentIconKind(undefined)).toBe('generic');
  });
});

describe('resolveNodeExecutionDisplay', () => {
  it('unifies declared and dynamically routed external/human execution labels without leaking local defaults', () => {
    const declaredExternal = resolveNodeExecutionDisplay({
      role: 'reviewer',
      driver: 'claude-code',
      model: 'opus',
      effort: 'default',
      executionTarget: 'external',
    });
    expect(declaredExternal.target).toBe('external');
    expect(declaredExternal.iconAgentId).toBe('external');
    expect(declaredExternal.roleAndTargetLabel).toBe('reviewer · 外部交接');
    expect(declaredExternal.roleAndShortLabel).toBe('reviewer · 外部交接');
    expect(declaredExternal.attemptLabel).toBe('外部交接');

    const declaredHuman = resolveNodeExecutionDisplay({
      role: 'approver',
      driver: 'claude-code',
      model: 'opus',
      effort: 'default',
      executionTarget: 'human',
    });
    expect(declaredHuman.target).toBe('human');
    expect(declaredHuman.iconAgentId).toBe('human');
    expect(declaredHuman.roleAndTargetLabel).toBe('approver · 人工执行');
    expect(declaredHuman.attemptLabel).toBe('人工执行');

    // Dynamically routed external handoff while node.executionTarget is still 'local'
    const dynamicHandoff = resolveNodeExecutionDisplay({
      role: 'qa',
      driver: 'claude-code',
      model: 'opus',
      effort: 'default',
      executionTarget: 'local',
      isActiveHandoffNode: true,
      activeHandoffTargetAgent: 'chatgpt-desktop',
    });
    expect(dynamicHandoff.target).toBe('external');
    expect(dynamicHandoff.iconAgentId).toBe('external');
    expect(dynamicHandoff.roleAndTargetLabel).toBe('qa · 外部交接');

    // Dynamically routed external node after handoff completed with external evidence
    const withEvidence = resolveNodeExecutionDisplay({
      role: 'qa',
      driver: 'claude-code',
      model: 'opus',
      effort: 'default',
      executionTarget: 'local',
      hasExternalEvidence: true,
    });
    expect(withEvidence.target).toBe('external');
    expect(withEvidence.roleAndTargetLabel).toBe('qa · 外部交接');

    // Dynamically routed external attempt recorded in retrospective history
    const withAttempt = resolveNodeExecutionDisplay({
      role: 'qa',
      driver: 'claude-code',
      model: 'opus',
      effort: 'default',
      executionTarget: 'local',
      hasExternalAttempt: true,
      externalAttemptDriver: 'external',
    });
    expect(withAttempt.target).toBe('external');
    expect(withAttempt.roleAndTargetLabel).toBe('qa · 外部交接');

    // Dynamically routed external handoff completed WITHOUT attachments (no activeHandoff, no evidence)
    // relies on backend-projected `resolvedExecutionTarget`
    const completedWithoutAttachments = resolveNodeExecutionDisplay({
      role: 'qa',
      driver: 'claude-code',
      model: 'opus',
      effort: 'default',
      executionTarget: 'local',
      resolvedExecutionTarget: 'external',
      isActiveHandoffNode: false,
      hasExternalEvidence: false,
    });
    expect(completedWithoutAttachments.target).toBe('external');
    expect(completedWithoutAttachments.iconAgentId).toBe('external');
    expect(completedWithoutAttachments.roleAndTargetLabel).toBe('qa · 外部交接');
    expect(completedWithoutAttachments.roleAndShortLabel).toBe('qa · 外部交接');

    // Backend-projected `resolvedExecutionTarget: 'human'` overrides declared `local`
    const completedHumanWithoutAttachments = resolveNodeExecutionDisplay({
      role: 'approver',
      driver: 'claude-code',
      model: 'opus',
      effort: 'default',
      executionTarget: 'local',
      resolvedExecutionTarget: 'human',
    });
    expect(completedHumanWithoutAttachments.target).toBe('human');
    expect(completedHumanWithoutAttachments.iconAgentId).toBe('human');
    expect(completedHumanWithoutAttachments.roleAndTargetLabel).toBe('approver · 人工执行');

    // Explicit resolvedExecutionTarget: 'local' is authoritative and must NOT be overridden by stale external attempt/evidence
    const reworkedLocal = resolveNodeExecutionDisplay({
      role: 'coder',
      driver: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      resolvedExecutionTarget: 'local',
      executionTarget: 'local',
      hasExternalAttempt: true,
      externalAttemptDriver: 'external',
      hasExternalEvidence: true,
    });
    expect(reworkedLocal.target).toBe('local');
    expect(reworkedLocal.iconAgentId).toBe('codex');
    expect(reworkedLocal.roleAndTargetLabel).toBe('coder · codex/gpt-5.4/high');

    // Regular local node keeps full driver/model/effort
    const localNode = resolveNodeExecutionDisplay({
      role: 'coder',
      driver: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      executionTarget: 'local',
    });
    expect(localNode.target).toBe('local');
    expect(localNode.iconAgentId).toBe('codex');
    expect(localNode.roleAndTargetLabel).toBe('coder · codex/gpt-5.4/high');
    expect(localNode.roleAndShortLabel).toBe('coder · gpt-5.4/high');
    expect(localNode.attemptLabel).toBe('codex / gpt-5.4');
  });

  it('renders external and human labels consistently in TopDotLineRail and RightVerticalRail', () => {
    const steps: RailStepItem[] = [
      {
        id: 'n1',
        name: '本地开发',
        role: 'coder',
        driver: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
        executionTarget: 'local',
        state: 'passed',
      },
      {
        id: 'n2',
        name: '外部验证',
        role: 'qa',
        driver: 'claude-code',
        model: 'opus',
        effort: 'default',
        executionTarget: 'local',
        resolvedExecutionTarget: 'external',
        state: 'passed',
      },
      {
        id: 'n3',
        name: '人工验收',
        role: 'reviewer',
        driver: 'claude-code',
        model: 'opus',
        effort: 'default',
        executionTarget: 'human',
        state: 'pending',
      },
    ];

    const noop = () => {};
    const topHtml = renderToStaticMarkup(
      TopDotLineRail({
        steps,
        expanded: true,
        narrow: false,
        onToggleExpand: noop,
        onSwitchToRight: noop,
        onSelectNode: noop,
        onInspectNode: noop,
      }),
    );
    expect(topHtml).toContain('qa · 外部交接');
    expect(topHtml).toContain('reviewer · 人工执行');
    expect(topHtml).toContain('coder · codex/gpt-5.4/high');
    expect(topHtml).not.toContain('claude-code/opus/default');

    const rightHtml = renderToStaticMarkup(
      RightVerticalRail({
        steps,
        slim: false,
        onToggleSlim: noop,
        onSwitchToTop: noop,
        onSelectNode: noop,
        onInspectNode: noop,
      }),
    );
    expect(rightHtml).toContain('qa · 外部交接');
    expect(rightHtml).toContain('reviewer · 人工执行');
    expect(rightHtml).toContain('coder · gpt-5.4/high');
    expect(rightHtml).not.toContain('claude-code/opus/default');
    expect(rightHtml).not.toContain('opus/default');
  });
});

describe('computePreflightBlockers', () => {
  const unreadySnapshot = {
    probedAt: '2026-12-29T00:00:00.000Z',
    agents: [
      {
        id: 'claude-code',
        name: 'Claude Code',
        iconKey: 'claude',
        status: 'unauthenticated' as const,
        loginHint: 'claude auth login',
        models: ['opus'],
        efforts: ['default'],
        source: 'built-in' as const,
      },
      {
        id: 'codex',
        name: 'Codex',
        iconKey: 'codex',
        status: 'ready' as const,
        models: ['gpt-5.4'],
        efforts: ['high'],
        source: 'built-in' as const,
      },
    ],
  };

  const roles = [
    {
      id: 'coder',
      name: 'Coder',
      description: '',
      builtIn: true,
      overridden: false,
      category: 'general' as const,
      driver: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      isolated: false,
      systemPrompt: 'code',
    },
    {
      id: 'qa',
      name: 'QA',
      description: '',
      builtIn: false,
      overridden: false,
      category: 'general' as const,
      driver: 'claude-code',
      model: 'opus',
      effort: 'default',
      isolated: false,
      systemPrompt: 'qa',
    },
    {
      id: 'ext-role',
      name: 'External Role',
      description: '',
      builtIn: false,
      overridden: false,
      category: 'general' as const,
      driver: 'claude-code',
      model: 'opus',
      effort: 'default',
      isolated: false,
      executionTarget: 'external' as const,
      systemPrompt: 'ext',
    },
  ];

  it('exempts node-level and role-level external/human nodes from local driver preflight blocking', () => {
    const workflows = [
      {
        id: 'wf-external-node',
        name: 'External Node WF',
        description: '',
        builtIn: false,
        overridden: false,
        category: 'general' as const,
        nodes: [
          { id: 'n1', name: '开发', role: 'coder' },
          { id: 'n2', name: '外部手测', role: 'qa', executionTarget: 'external' as const },
          { id: 'n3', name: '人工审批', role: 'qa', executionTarget: 'human' as const },
          { id: 'n4', name: '角色级外部', role: 'ext-role' },
        ],
      },
      {
        id: 'wf-local-override',
        name: 'Local Override WF',
        description: '',
        builtIn: false,
        overridden: false,
        category: 'general' as const,
        nodes: [
          { id: 'n1', name: '强制本地', role: 'ext-role', executionTarget: 'local' as const },
        ],
      },
      {
        id: 'wf-mixed-same-role',
        name: 'Mixed Same Role WF',
        description: '',
        builtIn: false,
        overridden: false,
        category: 'general' as const,
        nodes: [
          { id: 'n1', name: '外部节点', role: 'qa', executionTarget: 'external' as const },
          { id: 'n2', name: '本地节点', role: 'qa', executionTarget: 'local' as const },
        ],
      },
    ];

    // All external/human nodes exempt -> 0 blockers
    expect(
      computePreflightBlockers({
        agentsSnapshot: unreadySnapshot,
        heroSelection: 'wf-external-node',
        workflows,
        defaultOrchestrator: 'coder',
        roles,
      }),
    ).toEqual([]);

    // Explicit node-level local overrides role-level external -> blocked
    const localOverrideBlockers = computePreflightBlockers({
      agentsSnapshot: unreadySnapshot,
      heroSelection: 'wf-local-override',
      workflows,
      defaultOrchestrator: 'coder',
      roles,
    });
    expect(localOverrideBlockers).toHaveLength(1);
    expect(localOverrideBlockers[0]?.roleId).toBe('ext-role');
    expect(localOverrideBlockers[0]?.driver).toBe('claude-code');

    // Same role used in external + local nodes -> local node still blocked
    const mixedBlockers = computePreflightBlockers({
      agentsSnapshot: unreadySnapshot,
      heroSelection: 'wf-mixed-same-role',
      workflows,
      defaultOrchestrator: 'coder',
      roles,
    });
    expect(mixedBlockers).toHaveLength(1);
    expect(mixedBlockers[0]?.roleId).toBe('qa');
  });

  it('does NOT exempt external/human orchestrator roles in __dynamic__ mode even if a local agent is ready', () => {
    const extRoleWithReadyDriver = {
      id: 'ext-orch-ready-driver',
      name: 'External Orch',
      description: '',
      builtIn: false,
      overridden: false,
      category: 'general' as const,
      driver: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      isolated: false,
      executionTarget: 'external' as const,
      systemPrompt: 'plan',
    };
    const humanOrchRole = {
      ...extRoleWithReadyDriver,
      id: 'human-orch',
      executionTarget: 'human' as const,
    };

    // Dynamic orchestration with external role (unready local driver) -> blocked
    const extUnreadyBlockers = computePreflightBlockers({
      agentsSnapshot: unreadySnapshot,
      heroSelection: '__dynamic__',
      workflows: [],
      defaultOrchestrator: 'ext-role',
      roles: [...roles, extRoleWithReadyDriver, humanOrchRole],
    });
    expect(extUnreadyBlockers).toHaveLength(1);
    expect(extUnreadyBlockers[0]?.roleId).toBe('ext-role');
    expect(extUnreadyBlockers[0]?.reason).toContain('动态编排必须绑定本机可执行 Agent');

    // Dynamic orchestration with external role (even with ready local driver) -> blocked
    const extReadyDriverBlockers = computePreflightBlockers({
      agentsSnapshot: unreadySnapshot,
      heroSelection: '__dynamic__',
      workflows: [],
      defaultOrchestrator: 'ext-orch-ready-driver',
      roles: [...roles, extRoleWithReadyDriver, humanOrchRole],
    });
    expect(extReadyDriverBlockers).toHaveLength(1);
    expect(extReadyDriverBlockers[0]?.roleId).toBe('ext-orch-ready-driver');
    expect(extReadyDriverBlockers[0]?.reason).toContain('动态编排必须绑定本机可执行 Agent');

    // Dynamic orchestration with human role -> blocked
    const humanBlockers = computePreflightBlockers({
      agentsSnapshot: unreadySnapshot,
      heroSelection: '__dynamic__',
      workflows: [],
      defaultOrchestrator: 'human-orch',
      roles: [...roles, extRoleWithReadyDriver, humanOrchRole],
    });
    expect(humanBlockers).toHaveLength(1);
    expect(humanBlockers[0]?.roleId).toBe('human-orch');
    expect(humanBlockers[0]?.reason).toContain('动态编排必须绑定本机可执行 Agent');

    // Dynamic orchestration with local ready orchestrator -> passes
    expect(
      computePreflightBlockers({
        agentsSnapshot: unreadySnapshot,
        heroSelection: '__dynamic__',
        workflows: [],
        defaultOrchestrator: 'coder',
        roles: [...roles, extRoleWithReadyDriver, humanOrchRole],
      }),
    ).toEqual([]);
  });
});
