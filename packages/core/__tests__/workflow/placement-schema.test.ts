import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ENGINE_WORKER_QUEUE_TTL_MS,
  normalizePlacementLabels,
  validateNodePlacement,
  workflowPauseReasonSchema,
} from '../../src/types/domain.js';
import {
  assertPausedReasonTransition,
  assertWorkflowNodeTransition,
  canTransitionWorkflowNode,
} from '../../src/workflow/state-machine.js';
import {
  normalizeExecutableTemplate,
  parseWorkflowTemplate,
} from '../../src/workflow/template.js';

describe('M4-G4 Slice 1: placement schema, validation & guarded state machine', () => {
  it('validates pin constraints strictly and rejects empty preferredLabels or remote in-place', () => {
    expect(DEFAULT_ENGINE_WORKER_QUEUE_TTL_MS).toBe(600_000);
    expect(normalizePlacementLabels(['  GPU ', 'gpu', 'Linux-Arm64', ''])).toEqual([
      'gpu',
      'linux-arm64',
    ]);

    expect(() =>
      validateNodePlacement({ mode: 'pin', preferredLabels: [] }),
    ).toThrow(/INVALID_NODE_PLACEMENT/);

    expect(() =>
      validateNodePlacement({ mode: 'pin', workerId: 'wkr_1' }, { workspace: 'in-place' }),
    ).toThrow(/WORKER_INPLACE_FORBIDDEN/);

    expect(() =>
      validateNodePlacement({ mode: 'prefer' }, { workspace: 'in-place' }),
    ).toThrow(/WORKER_INPLACE_FORBIDDEN/);

    expect(
      validateNodePlacement(
        { mode: 'local' },
        { workspace: 'in-place' },
      ),
    ).toEqual({ mode: 'local' });

    expect(
      validateNodePlacement(
        { mode: 'pin', preferredLabels: ['  CUDA '] },
        { workspace: 'worktree' },
      ),
    ).toEqual({ mode: 'pin', preferredLabels: ['cuda'] });

    // pin with node.requires satisfied without workerId/targetOs/preferredLabels
    expect(
      validateNodePlacement(
        { mode: 'pin' },
        { workspace: 'none', requires: ['docker'] },
      ),
    ).toEqual({ mode: 'pin' });
  });

  it('preserves template canonical shape when placement is omitted and parses explicit placement', () => {
    const withoutPlacement = parseWorkflowTemplate({
      id: 't-no-placement',
      nodes: [{ id: 'n1', role: 'coder' }],
    });
    expect('placement' in withoutPlacement.phases[0]!.nodes[0]!).toBe(false);

    const withLocal = parseWorkflowTemplate({
      id: 't-explicit-local',
      nodes: [{ id: 'n1', role: 'coder', placement: { mode: 'local' } }],
    });
    expect(withLocal.phases[0]!.nodes[0]!.placement).toEqual({ mode: 'local' });

    const withPin = parseWorkflowTemplate({
      id: 't-pin',
      nodes: [
        {
          id: 'n1',
          role: 'coder',
          workspace: 'worktree',
          placement: { mode: 'pin', targetOs: 'linux', preferredLabels: ['DBC'] },
        },
      ],
    });
    expect(withPin.phases[0]!.nodes[0]!.placement).toEqual({
      mode: 'pin',
      targetOs: 'linux',
      preferredLabels: ['dbc'],
    });
    expect(normalizeExecutableTemplate(withPin).phases[0]!.nodes[0]!.placement).toEqual({
      mode: 'pin',
      targetOs: 'linux',
      preferredLabels: ['dbc'],
    });
  });

  it('guards new M4-G4 node transitions and paused reason transitions while keeping bare transitions strict', () => {
    expect(workflowPauseReasonSchema.safeParse('awaiting_worker_approval').success).toBe(true);
    expect(workflowPauseReasonSchema.safeParse('worker_attention').success).toBe(true);
    expect(workflowPauseReasonSchema.safeParse('awaiting_serial_promotion').success).toBe(true);

    // Bare transitions stay strict
    expect(canTransitionWorkflowNode('paused', 'passed')).toBe(false);
    expect(canTransitionWorkflowNode('passed', 'pending')).toBe(false);
    expect(canTransitionWorkflowNode('failed', 'pending')).toBe(false);

    // Guarded transitions succeed with exact transitionReason
    expect(canTransitionWorkflowNode('paused', 'passed', 'approve_checkpoint')).toBe(true);
    expect(canTransitionWorkflowNode('paused', 'passed', 'serial_promotion_finalize')).toBe(true);
    expect(canTransitionWorkflowNode('paused', 'pending', 'engine_reassign_queued')).toBe(true);
    expect(canTransitionWorkflowNode('paused', 'pending', 'worker_approval_granted')).toBe(true);
    expect(canTransitionWorkflowNode('passed', 'pending', 'rework_pollution_reset')).toBe(true);
    expect(() =>
      assertWorkflowNodeTransition('pending', 'blocked', 'placement_blocked'),
    ).not.toThrow();

    // Paused reason transitions enforce confirm_checkpoint protection & legacy flag
    expect(() =>
      assertPausedReasonTransition('awaiting_external', 'confirm_checkpoint', 'handoff_complete_confirm'),
    ).not.toThrow();
    expect(() =>
      assertPausedReasonTransition('confirm_checkpoint', 'worker_attention', 'escalate_worker_attention'),
    ).toThrow(/ILLEGAL_PAUSED_REASON_TRANSITION/);
    expect(() =>
      assertPausedReasonTransition(null, 'awaiting_external', 'legacy_v12_pause_reason_backfill', {
        legacyPauseReasonUnclassified: false,
      }),
    ).toThrow(/ILLEGAL_PAUSED_REASON_TRANSITION/);
    expect(() =>
      assertPausedReasonTransition(null, 'awaiting_external', 'legacy_v12_pause_reason_backfill', {
        legacyPauseReasonUnclassified: true,
      }),
    ).not.toThrow();
  });
});
