import { describe, expect, it } from 'vitest';

import {
  evaluateBlueprintRiskEnvelope,
  isWriteScopePatternCovered,
  type EnvelopeNodeSpec,
  type PersistedNodeProtectionInfo,
} from '../../src/workflow/risk-envelope.js';

function makeNode(overrides: Partial<EnvelopeNodeSpec> & { id: string }): EnvelopeNodeSpec {
  return {
    id: overrides.id,
    roleId: overrides.roleId ?? 'coder',
    workspace: overrides.workspace ?? 'worktree',
    driver: overrides.driver ?? 'codex',
    writeScope: overrides.writeScope,
    placement: overrides.placement,
    dependsOn: overrides.dependsOn ?? [],
    merge: overrides.merge ?? false,
  };
}

describe('M4-G3 risk-envelope monotonic validator', () => {
  it('verifies static writeScope subset containment fail-closed', () => {
    expect(isWriteScopePatternCovered('packages/core/src/a.ts', ['packages/core'])).toBe(true);
    expect(isWriteScopePatternCovered('packages/core/src/a.ts', ['packages/core/**'])).toBe(true);
    expect(isWriteScopePatternCovered('packages/core/src/*.ts', ['packages/core/src/**'])).toBe(true);
    expect(isWriteScopePatternCovered('packages/core/src/a.ts', ['packages/core/src/a.ts'])).toBe(true);

    // Must fail closed on sibling/parent/wildcard-prefix escapes
    expect(isWriteScopePatternCovered('packages/web/src/a.ts', ['packages/core'])).toBe(false);
    expect(isWriteScopePatternCovered('packages/core-extra/a.ts', ['packages/core'])).toBe(false);
    expect(isWriteScopePatternCovered('packages/core/a.ts', ['packages/*/src/**'])).toBe(false);
    expect(isWriteScopePatternCovered('packages/**', ['packages/core/**'])).toBe(false);
  });

  it('approves monotonic revision when writeScope shrinks, drivers/trustZones match, and passed nodes stay intact', () => {
    const baseline: EnvelopeNodeSpec[] = [
      makeNode({
        id: 'n1',
        roleId: 'architect',
        workspace: 'none',
        driver: 'codex',
      }),
      makeNode({
        id: 'n2',
        roleId: 'coder',
        workspace: 'worktree',
        driver: 'codex',
        writeScope: ['packages/core/**'],
        dependsOn: ['n1'],
      }),
    ];

    const candidate: EnvelopeNodeSpec[] = [
      makeNode({
        id: 'n1',
        roleId: 'architect',
        workspace: 'none',
        driver: 'codex',
      }),
      makeNode({
        id: 'n2',
        roleId: 'coder',
        workspace: 'worktree',
        driver: 'codex',
        writeScope: ['packages/core/src/workflow/**'],
        dependsOn: ['n1'],
      }),
      makeNode({
        id: 'n3',
        roleId: 'reviewer',
        workspace: 'none',
        driver: 'codex',
        dependsOn: ['n2'],
      }),
    ];

    const persisted: PersistedNodeProtectionInfo[] = [
      { id: 'run1_n1', blueprintNodeId: 'n1', status: 'passed', pauseReason: null, active: false },
      { id: 'run1_n2', blueprintNodeId: 'n2', status: 'failed', pauseReason: null, active: false },
    ];

    const res = evaluateBlueprintRiskEnvelope({
      runId: 'run1',
      baselineNodes: baseline,
      candidateNodes: candidate,
      persistedNodes: persisted,
      remainingBudget: {
        stopped: false,
        remainingAttempts: 5,
        maxFanOut: 2,
      },
    });

    expect(res.monotonic).toBe(true);
    expect(res.violations).toEqual([]);
  });

  it('rejects writeScope expansion and removal of writeScope constraints', () => {
    const baseline = [
      makeNode({
        id: 'n1',
        workspace: 'worktree',
        driver: 'codex',
        writeScope: ['packages/core/src/**'],
      }),
    ];
    const expanded = [
      makeNode({
        id: 'n1',
        workspace: 'worktree',
        driver: 'codex',
        writeScope: ['packages/web/src/**'],
      }),
    ];
    const unrestricted = [
      makeNode({
        id: 'n1',
        workspace: 'worktree',
        driver: 'codex',
        writeScope: undefined,
      }),
    ];

    const r1 = evaluateBlueprintRiskEnvelope({
      runId: 'r1',
      baselineNodes: baseline,
      candidateNodes: expanded,
      persistedNodes: [],
    });
    expect(r1.monotonic).toBe(false);
    expect(r1.violations.some((v) => v.code === 'WRITE_SCOPE_EXPANDED')).toBe(true);

    const r2 = evaluateBlueprintRiskEnvelope({
      runId: 'r1',
      baselineNodes: baseline,
      candidateNodes: unrestricted,
      persistedNodes: [],
    });
    expect(r2.monotonic).toBe(false);
    expect(r2.violations.some((v) => v.code === 'WRITE_SCOPE_EXPANDED')).toBe(true);
  });

  it('rejects write permission escalation (read-only -> writable, and worktree -> in-place even when another node is in-place)', () => {
    const readOnlyBaseline = [
      makeNode({ id: 'n1', roleId: 'architect', workspace: 'none', driver: 'codex' }),
    ];
    const escalatedFromRo = [
      makeNode({ id: 'n1', roleId: 'coder', workspace: 'worktree', driver: 'codex' }),
    ];
    const r1 = evaluateBlueprintRiskEnvelope({
      runId: 'r1',
      baselineNodes: readOnlyBaseline,
      candidateNodes: escalatedFromRo,
      persistedNodes: [],
    });
    expect(r1.monotonic).toBe(false);
    expect(r1.violations.some((v) => v.code === 'WRITE_PERMISSION_ESCALATED')).toBe(true);

    const mixedBaseline = [
      makeNode({ id: 'n1', workspace: 'in-place', driver: 'codex' }),
      makeNode({ id: 'n2', workspace: 'worktree', driver: 'codex', dependsOn: ['n1'] }),
    ];
    const escalatedWorktreeToInPlace = [
      makeNode({ id: 'n1', workspace: 'in-place', driver: 'codex' }),
      makeNode({ id: 'n2', workspace: 'in-place', driver: 'codex', dependsOn: ['n1'] }),
    ];
    const r2 = evaluateBlueprintRiskEnvelope({
      runId: 'r1',
      baselineNodes: mixedBaseline,
      candidateNodes: escalatedWorktreeToInPlace,
      persistedNodes: [],
    });
    expect(r2.monotonic).toBe(false);
    expect(r2.violations.some((v) => v.code === 'WRITE_PERMISSION_ESCALATED')).toBe(true);
  });

  it('rejects newly introduced executors and expanded trust zones (including specific worker -> open prefer)', () => {
    const baseline = [
      makeNode({
        id: 'n1',
        workspace: 'worktree',
        driver: 'codex',
        placement: { mode: 'prefer', workerId: 'wrk_a' },
      }),
    ];
    const newDriver = [
      makeNode({
        id: 'n1',
        workspace: 'worktree',
        driver: 'claude-code',
        placement: { mode: 'prefer', workerId: 'wrk_a' },
      }),
    ];
    const widenedPrefer = [
      makeNode({
        id: 'n1',
        workspace: 'worktree',
        driver: 'codex',
        placement: { mode: 'prefer' }, // omits workerId -> could route to another trustZone!
      }),
    ];
    const differentZone = [
      makeNode({
        id: 'n1',
        workspace: 'worktree',
        driver: 'codex',
        placement: { mode: 'prefer', workerId: 'wrk_b' },
      }),
    ];
    const trustMap = new Map<string, string>([
      ['wrk_a', 'corp-lan'],
      ['wrk_b', 'untrusted-cloud'],
    ]);

    const rDriver = evaluateBlueprintRiskEnvelope({
      runId: 'r1',
      baselineNodes: baseline,
      candidateNodes: newDriver,
      persistedNodes: [],
      resolveWorkerTrustZone: (id) => trustMap.get(id) ?? null,
    });
    expect(rDriver.monotonic).toBe(false);
    expect(rDriver.violations.some((v) => v.code === 'EXECUTOR_ADDED')).toBe(true);

    const rOpenPrefer = evaluateBlueprintRiskEnvelope({
      runId: 'r1',
      baselineNodes: baseline,
      candidateNodes: widenedPrefer,
      persistedNodes: [],
      resolveWorkerTrustZone: (id) => trustMap.get(id) ?? null,
    });
    expect(rOpenPrefer.monotonic).toBe(false);
    expect(rOpenPrefer.violations.some((v) => v.code === 'TRUST_ZONE_ADDED')).toBe(true);

    const rDiffZone = evaluateBlueprintRiskEnvelope({
      runId: 'r1',
      baselineNodes: baseline,
      candidateNodes: differentZone,
      persistedNodes: [],
      resolveWorkerTrustZone: (id) => trustMap.get(id) ?? null,
    });
    expect(rDiffZone.monotonic).toBe(false);
    expect(rDiffZone.violations.some((v) => v.code === 'TRUST_ZONE_ADDED')).toBe(true);
  });

  it('rejects mutating passed/running/confirm_checkpoint nodes and rejects exceeding remaining budget or fan-out', () => {
    const baseline = [
      makeNode({ id: 'n1', workspace: 'none', driver: 'codex' }),
      makeNode({ id: 'n2', workspace: 'none', driver: 'codex', dependsOn: ['n1'] }),
    ];
    const mutatedProtected = [
      makeNode({ id: 'n1', workspace: 'none', driver: 'codex', roleId: 'reviewer' }),
      makeNode({ id: 'n2', workspace: 'none', driver: 'codex', dependsOn: ['n1'] }),
    ];
    const rProtected = evaluateBlueprintRiskEnvelope({
      runId: 'r1',
      baselineNodes: baseline,
      candidateNodes: mutatedProtected,
      persistedNodes: [
        { id: 'r1_n1', blueprintNodeId: 'n1', status: 'paused', pauseReason: 'confirm_checkpoint', active: false },
      ],
    });
    expect(rProtected.monotonic).toBe(false);
    expect(rProtected.violations.some((v) => v.code === 'COMPLETED_NODE_MUTATED')).toBe(true);

    const wideCandidate = [
      makeNode({ id: 'n1', workspace: 'none', driver: 'codex' }),
      makeNode({ id: 'n2', workspace: 'none', driver: 'codex', dependsOn: ['n1'] }),
      makeNode({ id: 'n3', workspace: 'none', driver: 'codex', dependsOn: ['n1'] }),
      makeNode({ id: 'n4', workspace: 'none', driver: 'codex', dependsOn: ['n1'] }),
    ];
    const rBudget = evaluateBlueprintRiskEnvelope({
      runId: 'r1',
      baselineNodes: baseline,
      candidateNodes: wideCandidate,
      persistedNodes: [
        { id: 'r1_n1', blueprintNodeId: 'n1', status: 'passed', pauseReason: null, active: false },
      ],
      remainingBudget: {
        stopped: false,
        remainingAttempts: 2,
        maxFanOut: 2,
      },
    });
    expect(rBudget.monotonic).toBe(false);
    expect(rBudget.violations.some((v) => v.code === 'BUDGET_EXCEEDED')).toBe(true);
  });
});
