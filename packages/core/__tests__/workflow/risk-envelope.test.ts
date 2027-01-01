import { describe, expect, it } from 'vitest';

import {
  evaluateBlueprintRiskEnvelope,
  isWriteScopePatternCovered,
  protectedNodeViolations,
  type EnvelopeNodeSpec,
  type PersistedNodeProtectionInfo,
} from '../../src/workflow/risk-envelope.js';

function makeNode(overrides: Partial<EnvelopeNodeSpec> & { id: string }): EnvelopeNodeSpec {
  return {
    roleId: 'coder',
    workspace: 'worktree',
    driver: 'codex',
    dependsOn: [],
    ...overrides,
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
      {
        id: 'run1_n1',
        blueprintNodeId: 'n1',
        status: 'passed',
        pauseReason: null,
        active: false,
      },
      {
        id: 'run1_n2',
        blueprintNodeId: 'n2',
        status: 'failed',
        pauseReason: null,
        active: false,
      },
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
      makeNode({
        id: 'n1',
        roleId: 'architect',
        workspace: 'none',
        driver: 'codex',
      }),
    ];
    const escalatedFromRo = [
      makeNode({
        id: 'n1',
        roleId: 'coder',
        workspace: 'worktree',
        driver: 'codex',
      }),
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
      makeNode({
        id: 'n2',
        workspace: 'worktree',
        driver: 'codex',
        dependsOn: ['n1'],
      }),
    ];
    const escalatedWorktreeToInPlace = [
      makeNode({ id: 'n1', workspace: 'in-place', driver: 'codex' }),
      makeNode({
        id: 'n2',
        workspace: 'in-place',
        driver: 'codex',
        dependsOn: ['n1'],
      }),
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
      makeNode({
        id: 'n2',
        workspace: 'none',
        driver: 'codex',
        dependsOn: ['n1'],
      }),
    ];
    const mutatedProtected = [
      makeNode({
        id: 'n1',
        workspace: 'none',
        driver: 'codex',
        roleId: 'reviewer',
      }),
      makeNode({
        id: 'n2',
        workspace: 'none',
        driver: 'codex',
        dependsOn: ['n1'],
      }),
    ];
    const rProtected = evaluateBlueprintRiskEnvelope({
      runId: 'r1',
      baselineNodes: baseline,
      candidateNodes: mutatedProtected,
      persistedNodes: [
        {
          id: 'r1_n1',
          blueprintNodeId: 'n1',
          status: 'paused',
          pauseReason: 'confirm_checkpoint',
          active: false,
        },
      ],
    });
    expect(rProtected.monotonic).toBe(false);
    expect(rProtected.violations.some((v) => v.code === 'COMPLETED_NODE_MUTATED')).toBe(true);

    const wideCandidate = [
      makeNode({ id: 'n1', workspace: 'none', driver: 'codex' }),
      makeNode({
        id: 'n2',
        workspace: 'none',
        driver: 'codex',
        dependsOn: ['n1'],
      }),
      makeNode({
        id: 'n3',
        workspace: 'none',
        driver: 'codex',
        dependsOn: ['n1'],
      }),
      makeNode({
        id: 'n4',
        workspace: 'none',
        driver: 'codex',
        dependsOn: ['n1'],
      }),
    ];
    const rBudget = evaluateBlueprintRiskEnvelope({
      runId: 'r1',
      baselineNodes: baseline,
      candidateNodes: wideCandidate,
      persistedNodes: [
        {
          id: 'r1_n1',
          blueprintNodeId: 'n1',
          status: 'passed',
          pauseReason: null,
          active: false,
        },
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

  it('uses the current persisted spec to protect nodes introduced by earlier automatic revisions', () => {
    const confirmed = [makeNode({ id: 'n1', workspace: 'none' })];
    const persistedN2 = makeNode({
      id: 'n2',
      roleId: 'coder',
      workspace: 'worktree',
      writeScope: ['packages/core/src/**'],
      dependsOn: ['n1'],
    });

    const res = evaluateBlueprintRiskEnvelope({
      runId: 'run-chain',
      baselineNodes: confirmed,
      candidateNodes: [confirmed[0]!, makeNode({ ...persistedN2, writeScope: ['packages/core/**'] })],
      persistedNodes: [
        {
          id: 'run-chain_n2',
          blueprintNodeId: 'n2',
          status: 'running',
          pauseReason: null,
          active: true,
          persistedSpec: persistedN2,
        },
      ],
    });

    expect(res.violations).toContainEqual(
      expect.objectContaining({ code: 'COMPLETED_NODE_MUTATED', nodeId: 'n2' }),
    );
  });

  it('requires a verifiable protected definition and exposes the same check for manual confirmation', () => {
    const persisted = [
      {
        id: 'run-chain_n2',
        blueprintNodeId: 'n2',
        status: 'passed',
        pauseReason: null,
        active: false,
      },
    ];
    const candidate = [makeNode({ id: 'n2', workspace: 'none' })];

    expect(protectedNodeViolations(persisted, candidate)).toContainEqual(
      expect.objectContaining({ code: 'COMPLETED_NODE_MUTATED', nodeId: 'n2' }),
    );
    expect(
      protectedNodeViolations(persisted, candidate, [makeNode({ id: 'n2', workspace: 'none' })]),
    ).toEqual([]);
  });

  it('protects the model, effort, capabilities, and merge behavior of active nodes', () => {
    const persistedSpec = makeNode({
      id: 'n1',
      model: 'model-a',
      effort: 'high',
      requires: ['shell', 'code_edit'],
      merge: true,
    });
    const persisted = [
      {
        id: 'run-protected_n1',
        blueprintNodeId: 'n1',
        status: 'running',
        pauseReason: null,
        active: true,
        persistedSpec,
      },
    ];
    const mutations: Array<Partial<EnvelopeNodeSpec>> = [
      { model: 'model-b' },
      { effort: 'low' },
      { requires: ['code_edit'] },
      { merge: false },
      { contextMode: 'reuse' },
      { docKey: 'changed' },
      { expectedDoc: 'Changed' },
    ];

    for (const mutation of mutations) {
      expect(
        protectedNodeViolations(persisted, [makeNode({ ...persistedSpec, ...mutation })]),
      ).toContainEqual(
        expect.objectContaining({
          code: 'COMPLETED_NODE_MUTATED',
          nodeId: 'n1',
        }),
      );
    }
  });

  it('requires new writable IDs to follow every pending confirmation, including indirect gates', () => {
    const a = makeNode({ id: 'a', workspace: 'none', confirmAfter: true });
    const b = makeNode({ id: 'b', workspace: 'none', confirmAfter: true, dependsOn: ['a'] });
    const original = makeNode({ id: 'write', dependsOn: ['b'] });
    const check = (next: EnvelopeNodeSpec) =>
      evaluateBlueprintRiskEnvelope({
        runId: 'gate',
        baselineNodes: [a, b, original],
        candidateNodes: [a, b, next],
        persistedNodes: [],
      });
    const renamed = { ...original, id: 'replacement' };
    expect(check(renamed).monotonic).toBe(true);
    expect(check({ ...renamed, dependsOn: ['a'] }).violations).toEqual([
      expect.objectContaining({ code: 'GATE_DOWNGRADED', nodeId: 'b' }),
    ]);
    expect(check({ ...renamed, dependsOn: [], workspace: 'none' }).monotonic).toBe(true);
  });

  it('keeps or narrows the approved automatic fallback drivers', () => {
    const node = makeNode({ id: 'n1', fallbackDrivers: ['claude-code'] });
    const check = (fallbackDrivers: string[]) =>
      evaluateBlueprintRiskEnvelope({
        runId: 'fallback',
        baselineNodes: [node],
        candidateNodes: [{ ...node, fallbackDrivers }],
        persistedNodes: [],
      });
    expect(check(['claude-code']).monotonic).toBe(true);
    expect(check([]).monotonic).toBe(true);
    expect(check(['agy']).violations).toContainEqual(
      expect.objectContaining({ code: 'EXECUTOR_ADDED' }),
    );
  });

  it('keeps a pending confirm gate and its existing downstream dependencies intact', () => {
    const baseline = [
      makeNode({ id: 'n1', workspace: 'none', confirmAfter: true }),
      makeNode({ id: 'n2', workspace: 'none', dependsOn: ['n1'] }),
    ];
    const candidate = [
      makeNode({ id: 'n1', workspace: 'none', confirmAfter: true }),
      makeNode({ id: 'n2', workspace: 'none' }),
    ];

    const res = evaluateBlueprintRiskEnvelope({
      runId: 'gate-run',
      baselineNodes: baseline,
      candidateNodes: candidate,
      persistedNodes: [
        {
          id: 'gate-run_n1',
          blueprintNodeId: 'n1',
          status: 'pending',
          pauseReason: null,
          active: false,
        },
        {
          id: 'gate-run_n2',
          blueprintNodeId: 'n2',
          status: 'pending',
          pauseReason: null,
          active: false,
        },
      ],
    });

    expect(res.violations).toContainEqual(
      expect.objectContaining({ code: 'GATE_DOWNGRADED', nodeId: 'n1' }),
    );
  });

  it('rejects removing or disabling an unpassed confirm gate', () => {
    const baseline = [
      makeNode({ id: 'n1', workspace: 'none', confirmAfter: true }),
      makeNode({ id: 'n2', workspace: 'none', dependsOn: ['n1'] }),
    ];
    for (const candidate of [
      [makeNode({ id: 'n1', workspace: 'none' }), baseline[1]!],
      [baseline[1]!],
    ]) {
      const res = evaluateBlueprintRiskEnvelope({
        runId: 'gate-run',
        baselineNodes: baseline,
        candidateNodes: candidate,
        persistedNodes: [
          {
            id: 'gate-run_n1',
            blueprintNodeId: 'n1',
            status: 'pending',
            pauseReason: null,
            active: false,
          },
          {
            id: 'gate-run_n2',
            blueprintNodeId: 'n2',
            status: 'pending',
            pauseReason: null,
            active: false,
          },
        ],
      });
      expect(res.violations.some((violation) => violation.code === 'GATE_DOWNGRADED')).toBe(true);
    }
  });

  it('rejects releasing pin, execution target, or failover constraints', () => {
    const baseline = [
      makeNode({
        id: 'pinned',
        placement: { mode: 'pin', workerId: 'wrk_a', targetOs: 'linux' },
        driver: 'codex',
      }),
      makeNode({
        id: 'handoff',
        executionTarget: 'external',
        workspace: 'none',
      }),
      makeNode({ id: 'failover', fallbackPolicy: 'ask', workspace: 'none' }),
    ];
    const candidate = [
      makeNode({
        id: 'pinned',
        placement: { mode: 'prefer', workerId: 'wrk_a', targetOs: 'linux' },
      }),
      makeNode({ id: 'handoff', executionTarget: 'local', workspace: 'none' }),
      makeNode({
        id: 'failover',
        fallbackPolicy: 'cross_provider',
        workspace: 'none',
      }),
    ];
    const res = evaluateBlueprintRiskEnvelope({
      runId: 'path-run',
      baselineNodes: baseline,
      candidateNodes: candidate,
      persistedNodes: [],
      resolveWorkerTrustZone: () => 'corp',
    });

    expect(res.violations.filter((v) => v.code === 'EXECUTION_CONSTRAINT_DOWNGRADED')).toHaveLength(3);
  });

  it('uses the trust zone captured in the confirmed baseline when a worker changes zones', () => {
    const baseline = [
      makeNode({
        id: 'n1',
        placement: { mode: 'prefer', workerId: 'wrk_a' },
        workerTrustZone: 'corp-lan',
      }),
    ];
    const res = evaluateBlueprintRiskEnvelope({
      runId: 'trust-run',
      baselineNodes: baseline,
      candidateNodes: [baseline[0]!],
      persistedNodes: [],
      resolveWorkerTrustZone: () => 'untrusted-cloud',
    });

    expect(res.violations).toContainEqual(
      expect.objectContaining({ code: 'TRUST_ZONE_ADDED', nodeId: 'n1' }),
    );
  });

  it('requires explicit local placement after renaming work in an all-local plan', () => {
    const gate = makeNode({ id: 'gate', placement: { mode: 'local' }, confirmAfter: true });
    const work = makeNode({ id: 'work', placement: { mode: 'local' }, dependsOn: ['gate'] });
    const check = (placement: EnvelopeNodeSpec['placement']) =>
      evaluateBlueprintRiskEnvelope({
        runId: 'local-rename',
        baselineNodes: [gate, work],
        candidateNodes: [gate, { ...work, id: 'replacement', placement }],
        persistedNodes: [],
      });
    expect(check({ mode: 'local' }).monotonic).toBe(true);
    for (const result of [check(undefined), check({ mode: 'prefer' })]) {
      expect(result.violations).toEqual([
        expect.objectContaining({ code: 'TRUST_ZONE_ADDED', nodeId: 'replacement' }),
      ]);
    }
  });

  it.each([undefined, { mode: 'prefer' as const, workerId: 'wrk_a' }])(
    'preserves explicit local placement when revised to %j',
    (placement) => {
      const baseline = [
        makeNode({
          id: 'remote',
          placement: { mode: 'prefer', workerId: 'wrk_a' },
        }),
        makeNode({ id: 'local', placement: { mode: 'local' } }),
      ];
      const candidate = [
        baseline[0]!,
        makeNode({
          id: 'local',
          placement,
        }),
      ];
      const res = evaluateBlueprintRiskEnvelope({
        runId: 'local-run',
        baselineNodes: baseline,
        candidateNodes: candidate,
        persistedNodes: [],
        resolveWorkerTrustZone: () => 'corp-lan',
      });

      expect(res.violations).toContainEqual(
        expect.objectContaining({
          code: 'EXECUTION_CONSTRAINT_DOWNGRADED',
          nodeId: 'local',
        }),
      );
    },
  );
});
