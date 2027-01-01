export type WorkbenchView = 'console' | 'nodes' | 'delivery';
export type OrchestratorSessionMode = 'auto' | 'follow_up';

/** Query statuses independently so terminal history cannot displace recovery work. */
export const NODE_JOB_QUERY_STATUSES = [
  'queued',
  'leased',
  'running',
  'interrupted',
  'needs_worker_attention',
] as const;

export function summarizeNodeJobs(
  jobs: readonly { status: string; crossBoundaryApproved: boolean }[],
): { active: number; needsAttention: number; pendingApproval: number } {
  return jobs.reduce(
    (summary, job) => {
      if (job.status === 'queued' || job.status === 'leased' || job.status === 'running') {
        summary.active += 1;
      }
      if (job.status === 'interrupted' || job.status === 'needs_worker_attention') {
        summary.needsAttention += 1;
      }
      if (isPendingCrossBoundaryApproval(job.status, job.crossBoundaryApproved)) {
        summary.pendingApproval += 1;
      }
      return summary;
    },
    { active: 0, needsAttention: 0, pendingApproval: 0 },
  );
}

export function getUnmatchedWorkerJobs<T extends {
  targetWorkerId: string | null;
  assignedWorkerId: string | null;
  status: string;
}>(jobs: readonly T[], visibleWorkerIds: readonly string[]): T[] {
  const visible = new Set(visibleWorkerIds);
  return jobs.filter((job) =>
    NODE_JOB_QUERY_STATUSES.some((status) => status === job.status) &&
    ![job.targetWorkerId, job.assignedWorkerId].some((id) => id !== null && visible.has(id)),
  );
}

export function workerJobProjectLabel(
  projectId: string,
  projects: readonly { id: string; name: string }[],
): string {
  return projects.find((project) => project.id === projectId)?.name || projectId || '未知项目';
}

export function orchestratorComposerMode(text: string): OrchestratorSessionMode {
  return /^(?:追问:|继续问:|follow-up:)\s*/iu.test(text.trim()) ? 'follow_up' : 'auto';
}

export function isWorkerRoutePreviewMatch(
  decision: { placement?: unknown; worker?: { id?: unknown } | null },
  requestedWorkerId: string,
): boolean {
  return decision.placement === 'worker' && decision.worker?.id === requestedWorkerId;
}

export function isPendingCrossBoundaryApproval(status: string, approved: boolean): boolean {
  return status === 'queued' && !approved;
}

export function canReassignWorkerJob(status: string): boolean {
  return status === 'interrupted' || status === 'needs_worker_attention';
}

export function parseWorkbenchView(search: string): WorkbenchView {
  const value = new URLSearchParams(search).get('view');
  return value === 'nodes' || value === 'delivery' ? value : 'console';
}

/** Resolve push/IM links into a task route while keeping the requested view. */
export function resolveWorkbenchDeepLink(search: string): {
  projectId: string | null;
  taskPath: string | null;
  view: WorkbenchView;
} {
  const params = new URLSearchParams(search);
  const projectId = params.get('project')?.trim() || null;
  const taskId = params.get('task')?.trim() || null;
  const view = parseWorkbenchView(search);
  if (!taskId) return { projectId, taskPath: null, view };
  const query = view === 'console' ? '' : `?view=${view}`;
  return {
    projectId,
    taskPath: `/tasks/${encodeURIComponent(taskId)}${query}`,
    view,
  };
}

export function workbenchViewHref(pathname: string, view: WorkbenchView): string {
  return view === 'console' ? pathname : `${pathname}?view=${view}`;
}
