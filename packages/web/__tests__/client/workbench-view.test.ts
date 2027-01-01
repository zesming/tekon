import { describe, expect, it } from 'vitest';
import {
  canReassignWorkerJob,
  isWorkerRoutePreviewMatch,
  isPendingCrossBoundaryApproval,
  orchestratorComposerMode,
  parseWorkbenchView,
  resolveWorkbenchDeepLink,
  workbenchViewHref,
} from '../../src/client/lib/workbench-view.js';

describe('Workbench view routing', () => {
  it('defaults to the console and rejects unknown views', () => {
    expect(parseWorkbenchView('')).toBe('console');
    expect(parseWorkbenchView('?view=unknown')).toBe('console');
  });

  it('keeps a requested nodes or delivery view when resolving task deep links', () => {
    expect(resolveWorkbenchDeepLink('?project=p1&task=run%2F2&view=delivery')).toEqual({
      projectId: 'p1',
      taskPath: '/tasks/run%2F2?view=delivery',
      view: 'delivery',
    });
    expect(resolveWorkbenchDeepLink('?task=run_3&view=nodes').taskPath).toBe(
      '/tasks/run_3?view=nodes',
    );
  });

  it('uses a clean task URL for console and preserves the current route on tab changes', () => {
    expect(resolveWorkbenchDeepLink('?task=run_4&view=console').taskPath).toBe(
      '/tasks/run_4',
    );
    expect(workbenchViewHref('/tasks/run_4', 'nodes')).toBe(
      '/tasks/run_4?view=nodes',
    );
    expect(workbenchViewHref('/', 'console')).toBe('/');
  });

  it('routes ordinary text after a passed run to a new task and recognizes explicit follow-up wording', () => {
    expect(orchestratorComposerMode('帮我再做一个独立目标')).toBe('auto');
    expect(orchestratorComposerMode('追问: 为什么这样设计')).toBe('follow_up');
    expect(orchestratorComposerMode('follow-up: explain the result')).toBe('follow_up');
  });

  it('accepts a reassignment preview only when the router selected the requested worker', () => {
    expect(isWorkerRoutePreviewMatch({ placement: 'worker', worker: { id: 'wk_a' } }, 'wk_a')).toBe(true);
    expect(isWorkerRoutePreviewMatch({ placement: 'worker', worker: { id: 'wk_b' } }, 'wk_a')).toBe(false);
    expect(isWorkerRoutePreviewMatch({ placement: 'blocked', worker: null }, 'wk_a')).toBe(false);
  });

  it('exposes cross-boundary approval only for queued jobs and keeps reassign to recoverable states', () => {
    expect(isPendingCrossBoundaryApproval('queued', false)).toBe(true);
    expect(isPendingCrossBoundaryApproval('queued', true)).toBe(false);
    expect(isPendingCrossBoundaryApproval('running', false)).toBe(false);
    expect(canReassignWorkerJob('interrupted')).toBe(true);
    expect(canReassignWorkerJob('needs_worker_attention')).toBe(true);
    expect(canReassignWorkerJob('failed')).toBe(false);
    expect(canReassignWorkerJob('queued')).toBe(false);
  });
});
