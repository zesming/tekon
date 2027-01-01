import { describe, expect, it } from 'vitest';
import {
  getUnmatchedWorkerJobs,
  summarizeNodeJobs,
  workerJobProjectLabel,
} from '../../src/client/lib/workbench-view.js';

describe('workbench worker recovery view', () => {
  it('counts active, interrupted, and pending approval jobs by status', () => {
    expect(
      summarizeNodeJobs([
        { status: 'queued', crossBoundaryApproved: false },
        { status: 'queued', crossBoundaryApproved: true },
        { status: 'leased', crossBoundaryApproved: true },
        { status: 'running', crossBoundaryApproved: true },
        { status: 'interrupted', crossBoundaryApproved: true },
        { status: 'needs_worker_attention', crossBoundaryApproved: true },
        { status: 'completed', crossBoundaryApproved: true },
        { status: 'cancelled', crossBoundaryApproved: true },
      ]),
    ).toEqual({ active: 4, needsAttention: 2, pendingApproval: 1 });
  });

  it('keeps jobs whose target is absent or no longer visible outside worker rows', () => {
    const jobs = [
      { id: 'job_live', status: 'running', targetWorkerId: 'wk_live', assignedWorkerId: null },
      {
        id: 'job_revoked',
        status: 'interrupted',
        targetWorkerId: 'wk_revoked',
        assignedWorkerId: null,
      },
      { id: 'job_unassigned', status: 'queued', targetWorkerId: null, assignedWorkerId: null },
      { id: 'job_assigned', status: 'leased', targetWorkerId: null, assignedWorkerId: 'wk_live' },
      {
        id: 'job_completed',
        targetWorkerId: 'wk_revoked',
        assignedWorkerId: null,
        status: 'completed',
      },
      { id: 'job_failed', targetWorkerId: null, assignedWorkerId: null, status: 'failed' },
      { id: 'job_cancelled', targetWorkerId: null, assignedWorkerId: null, status: 'cancelled' },
    ];

    expect(getUnmatchedWorkerJobs(jobs, ['wk_live']).map((job) => job.id)).toEqual([
      'job_revoked',
      'job_unassigned',
    ]);
  });

  it('shows the job project name or its ID when the name is unavailable', () => {
    expect(
      workerJobProjectLabel('project_b', [
        { id: 'project_a', name: '项目 A' },
        { id: 'project_b', name: '项目 B' },
      ]),
    ).toBe('项目 B');
    expect(workerJobProjectLabel('project_c', [])).toBe('project_c');
  });
});
