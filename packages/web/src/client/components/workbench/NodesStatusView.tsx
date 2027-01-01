import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { getRpcSessionToken, rpc } from '../../lib/rpc-client.js';
import { callWithStepUp } from '../../lib/step-up-rpc.js';
import {
  canReassignWorkerJob,
  getUnmatchedWorkerJobs,
  isPendingCrossBoundaryApproval,
  isWorkerRoutePreviewMatch,
  NODE_JOB_QUERY_STATUSES,
  summarizeNodeJobs,
} from '../../lib/workbench-view.js';

interface WorkerView {
  id: string;
  name: string;
  os: string;
  arch: string;
  trustZone: string;
  status: string;
  maxConcurrency: number;
  activeJobs: number;
  capabilities: {
    executors?: string[];
    capabilities?: string[];
    tools?: string[];
    labels?: string[];
    executorAuth?: Record<string, string>;
    hasGui?: boolean;
    computerUse?: boolean;
  };
  policySummary?: { readOnly?: boolean; sandboxMode?: string };
}

interface JobView {
  id: string;
  projectId: string;
  runId: string;
  nodeId: string;
  targetWorkerId: string | null;
  assignedWorkerId: string | null;
  requiresCapabilities: string[];
  requiresWrite: boolean;
  driver?: string | null;
  targetOs?: string | null;
  requiredLabels?: string[];
  writebackRequired?: boolean;
  noProgressTimeoutMs?: number;
  requiresProgress?: boolean;
  crossBoundaryApproved: boolean;
  managedBy?: string;
  writebackAttemptGeneration?: number | null;
  attempt: number;
  status: string;
  errorMessage: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringOr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function numberOr(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function normalizeWorker(value: unknown): WorkerView | null {
  const row = asRecord(value);
  if (!row || typeof row.id !== 'string') return null;
  const rawCapabilities = asRecord(row.capabilities) ?? {};
  const executorAuthRecord = asRecord(rawCapabilities.executorAuth);
  const executorAuth = executorAuthRecord
    ? Object.fromEntries(Object.entries(executorAuthRecord).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    : undefined;
  const rawPolicy = asRecord(row.policySummary);
  return {
    id: row.id,
    name: stringOr(row.name, row.id),
    os: stringOr(row.os),
    arch: stringOr(row.arch),
    trustZone: stringOr(row.trustZone, 'unknown'),
    status: stringOr(row.status, 'unknown'),
    maxConcurrency: numberOr(row.maxConcurrency),
    activeJobs: numberOr(row.activeJobs),
    capabilities: {
      executors: stringArray(rawCapabilities.executors),
      capabilities: stringArray(rawCapabilities.capabilities),
      tools: stringArray(rawCapabilities.tools),
      labels: stringArray(rawCapabilities.labels),
      ...(executorAuth ? { executorAuth } : {}),
      hasGui: rawCapabilities.hasGui === true,
      computerUse: rawCapabilities.computerUse === true,
    },
    ...(rawPolicy ? {
      policySummary: {
        readOnly: rawPolicy.readOnly === true,
        sandboxMode: stringOr(rawPolicy.sandboxMode),
      },
    } : {}),
  };
}

function normalizeJob(value: unknown): JobView | null {
  const row = asRecord(value);
  if (!row || typeof row.id !== 'string' || typeof row.runId !== 'string' || typeof row.nodeId !== 'string') return null;
  return {
    id: row.id,
    projectId: stringOr(row.projectId),
    runId: row.runId,
    nodeId: row.nodeId,
    targetWorkerId: typeof row.targetWorkerId === 'string' ? row.targetWorkerId : null,
    assignedWorkerId: typeof row.assignedWorkerId === 'string' ? row.assignedWorkerId : null,
    requiresCapabilities: stringArray(row.requiresCapabilities),
    requiresWrite: row.requiresWrite === true,
    driver: typeof row.driver === 'string' ? row.driver : null,
    targetOs: typeof row.targetOs === 'string' ? row.targetOs : null,
    requiredLabels: stringArray(row.requiredLabels),
    writebackRequired: row.writebackRequired === true,
    noProgressTimeoutMs: numberOr(row.noProgressTimeoutMs),
    requiresProgress: row.requiresProgress === true,
    crossBoundaryApproved: row.crossBoundaryApproved === true,
    managedBy: typeof row.managedBy === 'string' ? row.managedBy : undefined,
    writebackAttemptGeneration: typeof row.writebackAttemptGeneration === 'number' ? row.writebackAttemptGeneration : null,
    attempt: numberOr(row.attempt),
    status: stringOr(row.status, 'unknown'),
    errorMessage: typeof row.errorMessage === 'string' ? row.errorMessage : null,
  };
}

function osName(value: string): string {
  if (value === 'darwin') return 'macOS';
  if (value === 'win32') return 'Windows';
  if (value === 'linux') return 'Linux';
  return value || '未知系统';
}

function safeProgressLine(event: Record<string, unknown>): string {
  const payload = event.payload && typeof event.payload === 'object'
    ? event.payload as Record<string, unknown>
    : event;
  const raw = [payload.message, payload.line, payload.summary, payload.text]
    .find((value) => typeof value === 'string');
  if (typeof raw === 'string') {
    return raw
      .replace(/(bearer\s+)[a-z0-9._~+\/-]+/giu, '$1[已隐藏]')
      .replace(/((?:api[_-]?key|token|secret)\s*[:=]\s*)[^\s,;]+/giu, '$1[已隐藏]')
      .slice(0, 500);
  }
  return typeof event.eventType === 'string' ? event.eventType.slice(0, 120) : '进度已更新';
}

export function NodesStatusView({
  projectId,
  localAgents = [],
  activeTaskCount = 0,
  onNotify,
  onOpenSettings,
  onChanged,
}: {
  projectId?: string;
  localAgents?: Array<{ id: string; name: string; status: string }>;
  activeTaskCount?: number;
  onNotify: (message: string) => void;
  onOpenSettings: () => void;
  onChanged?: () => void;
}) {
  const navigate = useNavigate();
  const [workers, setWorkers] = useState<WorkerView[]>([]);
  const [jobs, setJobs] = useState<JobView[]>([]);
  const [expandedWorkerId, setExpandedWorkerId] = useState<string | null>(null);
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const [progressByJob, setProgressByJob] = useState<Record<string, string[]>>({});
  const [targetByJob, setTargetByJob] = useState<Record<string, string>>({});
  const [approvalZoneByJob, setApprovalZoneByJob] = useState<Record<string, string>>({});
  const [routeByJob, setRouteByJob] = useState<Record<string, {
    targetWorkerId: string;
    allowed: boolean;
    summary: string;
    crossBoundaryApprovalRequired: boolean;
  }>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const loadSeq = useRef(0);
  const authGen = useRef(0);
  const previewSeq = useRef<Record<string, number>>({});

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const generation = authGen.current;
    setLoading(true);
    // Keep recent logs and WIP, without letting terminal history crowd out active jobs.
    const [workerResult, ...jobResults] = await Promise.allSettled([
      rpc.call('worker.list', { includeRevoked: false }),
      rpc.call('worker.listJobs', { projectId, limit: 100 }),
      ...NODE_JOB_QUERY_STATUSES.map((status) =>
        rpc.call('worker.listJobs', { projectId, status, limit: 200 }),
      ),
    ] as const);
    if (seq !== loadSeq.current || generation !== authGen.current) return;
    const records = workerResult.status === 'fulfilled' ? workerResult.value.workers : [];
    setWorkers(records.map(normalizeWorker).filter((worker): worker is WorkerView => worker !== null));
    const jobsById = new Map<string, JobView>();
    for (const result of jobResults) {
      if (result.status !== 'fulfilled') continue;
      for (const rawJob of result.value.jobs) {
        const job = normalizeJob(rawJob);
        if (job) jobsById.set(job.id, job);
      }
    }
    setJobs([...jobsById.values()]);
    if (workerResult.status === 'rejected' || jobResults.some((result) => result.status === 'rejected')) {
      onNotify('部分节点或任务未能加载，请刷新后重试。');
    }
    setLoading(false);
  }, [onNotify, projectId]);

  useEffect(() => {
    authGen.current += 1;
    loadSeq.current += 1;
    setWorkers([]);
    setJobs([]);
    setExpandedWorkerId(null);
    setExpandedJobId(null);
    setProgressByJob({});
    setTargetByJob({});
    setApprovalZoneByJob({});
    setRouteByJob({});
    previewSeq.current = {};
    void load();
    return () => {
      authGen.current += 1;
      loadSeq.current += 1;
    };
  }, [load]);

  async function refreshAfterChange() {
    await load();
    onChanged?.();
  }

  async function controlWorker(action: 'drain' | 'resume' | 'revoke', workerId: string) {
    setBusy(true);
    try {
      if (action === 'drain') {
        await rpc.call('worker.drain', { workerId });
        onNotify('已暂停节点接单');
      } else if (action === 'resume') {
        await rpc.call('worker.resume', { workerId });
        onNotify('已恢复节点接单');
      } else {
        const result = await rpc.call('worker.revoke', { workerId });
        onNotify(`已吊销节点，停止 ${result.interruptedJobs} 项任务`);
      }
      await refreshAfterChange();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '节点操作失败');
    } finally {
      setBusy(false);
    }
  }

  async function inspectProgress(job: JobView) {
    setExpandedJobId((current) => current === job.id ? null : job.id);
    if (progressByJob[job.id]) return;
    try {
      const result = await rpc.call('worker.jobProgress', { jobId: job.id, limit: 40 });
      setProgressByJob((current) => ({
        ...current,
        [job.id]: result.events.map((event) => safeProgressLine(event as Record<string, unknown>)),
      }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '读取节点进度失败');
    }
  }

  async function previewReassignment(job: JobView, workerId: string) {
    const seq = (previewSeq.current[job.id] ?? 0) + 1;
    const generation = authGen.current;
    previewSeq.current[job.id] = seq;
    setTargetByJob((current) => ({ ...current, [job.id]: workerId }));
    setRouteByJob((current) => {
      const next = { ...current };
      delete next[job.id];
      return next;
    });
    if (!workerId) {
      return;
    }
    try {
      const preview = await rpc.call('worker.routePreview', {
        projectId: job.projectId || projectId,
        targetWorkerId: workerId,
        requiresCapabilities: job.requiresCapabilities,
        ...(job.driver ? { driver: job.driver } : {}),
        ...(job.targetOs ? { targetOs: job.targetOs } : {}),
        requiresWrite: job.requiresWrite,
        requiredLabels: job.requiredLabels,
        writebackRequired: job.writebackRequired,
        noProgressTimeoutMs: job.noProgressTimeoutMs,
        requiresProgress: (job.noProgressTimeoutMs ?? 0) > 0,
      });
      if (previewSeq.current[job.id] !== seq || generation !== authGen.current) return;
      const decision = preview.decision as {
        placement?: unknown;
        worker?: { id?: unknown; name?: unknown } | null;
        crossBoundaryApprovalRequired?: unknown;
        reason?: unknown;
        message?: unknown;
      };
      const routedWorker = decision.worker;
      const accepted = isWorkerRoutePreviewMatch(decision, workerId);
      setRouteByJob((current) => ({
        ...current,
        [job.id]: {
          targetWorkerId: workerId,
          allowed: accepted,
          crossBoundaryApprovalRequired: decision.crossBoundaryApprovalRequired === true,
          summary: accepted
            ? `可改派至 ${typeof routedWorker?.name === 'string' ? routedWorker.name : workerId}${decision.crossBoundaryApprovalRequired === true ? '，此路由还需跨边界审批' : ''}`
            : String(decision.reason ?? decision.message ?? '此节点不满足任务能力要求'),
        },
      }));
    } catch (err) {
      if (previewSeq.current[job.id] !== seq || generation !== authGen.current) return;
      setRouteByJob((current) => ({
        ...current,
        [job.id]: {
          targetWorkerId: workerId,
          allowed: false,
          crossBoundaryApprovalRequired: false,
          summary: err instanceof Error ? err.message : '无法计算节点路由',
        },
      }));
    }
  }

  async function resumeJob(job: JobView) {
    const targetWorkerId = targetByJob[job.id] || undefined;
    const routePreview = routeByJob[job.id];
    if (targetWorkerId && !(routePreview?.targetWorkerId === targetWorkerId && routePreview.allowed)) return;
    setBusy(true);
    try {
      await rpc.call('worker.resumeJob', { jobId: job.id, targetWorkerId });
      onNotify(targetWorkerId ? '任务已改派并重新入队' : '任务已重新入队');
      await refreshAfterChange();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '恢复任务失败');
    } finally {
      setBusy(false);
    }
  }

  async function approveCrossBoundary(job: JobView) {
    const targetWorkerId = job.targetWorkerId || job.assignedWorkerId || undefined;
    const trustZone = approvalZoneByJob[job.id];
    if (!targetWorkerId && !trustZone) {
      onNotify('请选择明确的目标节点或信任域');
      return;
    }
    const pinnedToken = getRpcSessionToken();
    const generation = authGen.current;
    setBusy(true);
    try {
      await callWithStepUp('worker.approveCrossBoundary', {
        jobId: job.id,
        ...(targetWorkerId ? { targetWorkerId } : {}),
        ...(!targetWorkerId && trustZone ? { trustZone } : {}),
        ...(job.managedBy === 'engine'
          ? {
              expectedAttempt: job.attempt,
              ...(job.writebackAttemptGeneration != null
                ? { expectedNodeAttemptGeneration: job.writebackAttemptGeneration }
                : {}),
            }
          : {}),
      }, {
        action: 'worker.approveCrossBoundary',
        projectId: job.projectId,
        resourceId: job.id,
        expectedToken: pinnedToken,
        isStale: () => generation !== authGen.current,
      });
      if (generation !== authGen.current) return;
      onNotify('已批准该节点执行');
      await refreshAfterChange();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '审批失败');
    } finally {
      setBusy(false);
    }
  }

  async function pullWip(job: JobView) {
    setBusy(true);
    try {
      const result = await rpc.call('worker.pullWip', { jobId: job.id });
      onNotify(`已拉回 ${result.branch} · ${result.headCommit.slice(0, 10)}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '拉回半成品分支失败');
    } finally {
      setBusy(false);
    }
  }

  function renderJob(job: JobView, requiresNewTarget = false) {
    const originalWorkerId = job.targetWorkerId || job.assignedWorkerId;
    const approvalTargetUnavailable = requiresNewTarget && originalWorkerId;
    return (
      <div className="wb-node-job" key={job.id}>
        <div className="wb-node-job-head">
          <div>
            <strong>{job.nodeId}</strong>
            <span className="wb-node-job-meta">{job.status} · {job.id}</span>
            {requiresNewTarget ? (
              <span className="wb-node-job-meta">
                {originalWorkerId ? `原节点 ${originalWorkerId} 当前不可用` : '尚未指定目标节点'}
              </span>
            ) : null}
          </div>
          <button className="wb-orch-run-link" type="button" onClick={() => navigate(`/tasks/${encodeURIComponent(job.runId)}`)}>打开任务</button>
        </div>
        {job.status === 'queued' && approvalTargetUnavailable ? (
          <span className="wb-node-warning">绑定节点不可用，请取消任务后重新派发。</span>
        ) : isPendingCrossBoundaryApproval(job.status, job.crossBoundaryApproved) ? (
          <div className="wb-node-approval">
            {!originalWorkerId ? (
              <label>
                确认目标信任域
                <select
                  className="wb-select"
                  aria-label={`选择 ${job.id} 的批准信任域`}
                  value={approvalZoneByJob[job.id] ?? ''}
                  onChange={(event) => setApprovalZoneByJob((current) => ({ ...current, [job.id]: event.target.value }))}
                >
                  <option value="">选择信任域</option>
                  {[...new Set(workers.filter((candidate) => candidate.status === 'online').map((candidate) => candidate.trustZone))].map((trustZone) => (
                    <option key={trustZone} value={trustZone}>{trustZone}</option>
                  ))}
                </select>
              </label>
            ) : null}
            <button
              className="wb-btn wb-btn-xs wb-btn-primary"
              type="button"
              disabled={busy || (!originalWorkerId && !approvalZoneByJob[job.id])}
              onClick={() => void approveCrossBoundary(job)}
            >
              Passkey 确认跨边界执行
            </button>
          </div>
        ) : null}
        {canReassignWorkerJob(job.status) ? (
          <div className="wb-node-reassign">
            <label>
              改派到
              <select
                className="wb-select"
                aria-label={`选择 ${job.id} 的目标节点`}
                value={targetByJob[job.id] ?? ''}
                onChange={(event) => void previewReassignment(job, event.target.value)}
              >
                <option value="">{requiresNewTarget ? '选择节点' : '沿用原路由'}</option>
                {workers.filter((candidate) => candidate.status === 'online').map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
                ))}
              </select>
            </label>
            {routeByJob[job.id] ? <span className="wb-node-route-result">{routeByJob[job.id].summary}</span> : null}
            <button
              className="wb-btn wb-btn-xs"
              type="button"
              disabled={busy || (requiresNewTarget && !targetByJob[job.id]) || Boolean(targetByJob[job.id] && !(routeByJob[job.id]?.targetWorkerId === targetByJob[job.id] && routeByJob[job.id]?.allowed))}
              onClick={() => void resumeJob(job)}
            >
              {targetByJob[job.id] ? '确认改派并恢复' : requiresNewTarget ? '选择目标后恢复' : '恢复任务'}
            </button>
          </div>
        ) : null}
        {['queued', 'leased', 'running'].includes(job.status) ? (
          <button className="wb-btn wb-btn-xs wb-btn-danger" type="button" disabled={busy} onClick={async () => {
            setBusy(true);
            try {
              await rpc.call('worker.cancelJob', { jobId: job.id });
              onNotify('已取消远端任务');
              await refreshAfterChange();
            } catch (err) {
              onNotify(err instanceof Error ? err.message : '取消远端任务失败');
            } finally {
              setBusy(false);
            }
          }}>取消任务</button>
        ) : null}
        {job.requiresWrite && ['failed', 'interrupted', 'needs_worker_attention'].includes(job.status) ? (
          <button className="wb-btn wb-btn-xs" type="button" disabled={busy} onClick={() => void pullWip(job)}>拉回半成品分支</button>
        ) : null}
        <button className="wb-btn wb-btn-xs" type="button" aria-expanded={expandedJobId === job.id} onClick={() => void inspectProgress(job)}>
          {expandedJobId === job.id ? '收起进度' : '查看进度日志'}
        </button>
        {expandedJobId === job.id ? (
          <pre className="wb-node-progress">{(progressByJob[job.id] ?? ['正在读取…']).join('\n')}</pre>
        ) : null}
      </div>
    );
  }

  const onlineCount = workers.filter((worker) => worker.status === 'online').length;
  const jobSummary = summarizeNodeJobs(jobs);
  const unmatchedJobs = getUnmatchedWorkerJobs(jobs, workers.map((worker) => worker.id));

  return (
    <section id="workbench-view-nodes" className="wb-view-page" data-testid="workbench-view-nodes" aria-label="执行节点状态">
      <div className="wb-view-heading">
        <div>
          <h1>执行节点状态</h1>
          <p>查看本机与远端执行设备，按需处理异常任务。</p>
        </div>
        <button type="button" className="wb-btn wb-btn-xs" onClick={onOpenSettings}>接入节点</button>
      </div>

      <div className="wb-node-overview">
        <div className="wb-node-local-mark" aria-hidden="true">T</div>
        <div className="wb-node-overview-copy">
          <strong>本机控制中心</strong>
          <span>{localAgents.filter((agent) => agent.status === 'ready').length}/{localAgents.length} 项执行器就绪 · {activeTaskCount} 项活跃任务</span>
        </div>
        <span className="wb-node-state online">在线</span>
      </div>

      <div className="wb-node-summary" aria-label="节点概览">
        <span>{onlineCount} 个远端在线</span>
        <span>{jobSummary.active} 项活跃任务</span>
        {jobSummary.needsAttention > 0 ? <span className="attention">{jobSummary.needsAttention} 项需处理</span> : null}
        {jobSummary.pendingApproval > 0 ? <span className="attention">{jobSummary.pendingApproval} 项待审批</span> : null}
      </div>

      <div className="wb-node-list">
        {loading ? <div className="wb-empty-note">正在读取节点状态…</div> : null}
        {!loading && workers.length === 0 && unmatchedJobs.length === 0 ? (
          <div className="wb-node-empty">还没有接入远端节点。可在节点设置中生成接入命令。</div>
        ) : null}
        {workers.map((worker) => {
          const expanded = expandedWorkerId === worker.id;
          const workerJobs = jobs.filter((job) => job.assignedWorkerId === worker.id || job.targetWorkerId === worker.id);
          const unauthenticated = Object.values(worker.capabilities.executorAuth ?? {}).includes('unauthenticated');
          return (
            <article className="wb-node-row" key={worker.id} data-testid={`node-row-${worker.id}`}>
              <div className="wb-node-row-main">
                <div className="wb-node-name-block">
                  <strong>{worker.name}</strong>
                  <span className={`wb-node-state ${worker.status === 'online' ? 'online' : 'muted'}`}>{worker.status}</span>
                </div>
                <div className="wb-node-facts">
                  <span>{osName(worker.os)} / {worker.arch}</span>
                  <span>负载 {worker.activeJobs}/{worker.maxConcurrency}</span>
                  <span>{worker.policySummary?.readOnly ? '只读' : '可写'} · {worker.policySummary?.sandboxMode ?? '受限执行'}</span>
                  <span>{[...(worker.capabilities.executors ?? []), ...(worker.capabilities.capabilities ?? []), ...(worker.capabilities.tools ?? [])].join('、') || '未声明能力'}</span>
                </div>
                {unauthenticated ? <div className="wb-node-warning">有执行器尚未登录</div> : null}
                <div className="wb-node-row-actions">
                  {worker.status === 'online' ? (
                    <button className="wb-btn wb-btn-xs" type="button" disabled={busy} onClick={() => void controlWorker('drain', worker.id)}>排空</button>
                  ) : worker.status === 'draining' ? (
                    <button className="wb-btn wb-btn-xs" type="button" disabled={busy} onClick={() => void controlWorker('resume', worker.id)}>恢复接单</button>
                  ) : null}
                  <button className="wb-btn wb-btn-xs wb-btn-danger" type="button" disabled={busy} onClick={() => void controlWorker('revoke', worker.id)}>吊销</button>
                  <button
                    className="wb-btn wb-btn-xs"
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => setExpandedWorkerId(expanded ? null : worker.id)}
                  >
                    {expanded ? '收起' : '查看任务'}
                  </button>
                </div>
              </div>
              {expanded ? (
                <div className="wb-node-detail" data-testid="node-escape-panel">
                  <div className="wb-node-capabilities">能力 {[...(worker.capabilities.executors ?? []), ...(worker.capabilities.capabilities ?? []), ...(worker.capabilities.tools ?? [])].join('、') || '—'} · 标签 {worker.capabilities.labels?.join('、') || '—'} · 信任域 {worker.trustZone}</div>
                  {workerJobs.length === 0 ? <div className="wb-empty-note">此节点当前没有关联任务。</div> : null}
                  {workerJobs.map((job) => renderJob(job))}
                </div>
              ) : null}
            </article>
          );
        })}
        {!loading && unmatchedJobs.length > 0 ? (
          <article className="wb-node-row" data-testid="node-unmatched-jobs">
            <div className="wb-node-row-main">
              <div className="wb-node-name-block">
                <strong>未归属任务</strong>
                <span className="wb-node-state muted">{unmatchedJobs.length} 项</span>
              </div>
              <div className="wb-node-detail">
                {unmatchedJobs.map((job) => renderJob(job, true))}
              </div>
            </div>
          </article>
        ) : null}
      </div>
    </section>
  );
}
