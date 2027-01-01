import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../../context/auth-context.js';
import { getRpcSessionToken, rpc } from '../../lib/rpc-client.js';
import { callWithStepUp } from '../../lib/step-up-rpc.js';
import { workerJobProjectLabel } from '../../lib/workbench-view.js';
import type { HubProjectItem } from './HubPanels.js';

interface WorkerRecordView {
  id: string;
  name: string;
  os: string;
  arch: string;
  hostname: string;
  trustZone: string;
  status: 'online' | 'draining' | 'offline' | 'revoked';
  maxConcurrency: number;
  activeJobs: number;
  lastHeartbeatAt: string;
  capabilities: {
    executors: string[];
    tools: string[];
    capabilities: string[];
    hasGui: boolean;
    computerUse: boolean;
    labels: string[];
  };
  policySummary: {
    readOnly: boolean;
    sandboxMode: string;
  };
}

interface WorkerJobView {
  id: string;
  projectId: string;
  runId: string;
  nodeId: string;
  jobKind: string;
  targetWorkerId: string | null;
  assignedWorkerId: string | null;
  requiresCapabilities: string[];
  requiresWrite: boolean;
  crossBoundaryApproved: boolean;
  managedBy?: string;
  writebackAttemptGeneration?: number | null;
  status: string;
  attempt: number;
  errorMessage: string | null;
  updatedAt: string;
}

function osLabel(os: string): string {
  if (os === 'darwin') return 'macOS';
  if (os === 'win32') return 'Windows';
  if (os === 'linux') return 'Linux';
  return os;
}

function statusBadgeClass(status: string): string {
  if (status === 'online' || status === 'completed') return 'wb-badge wb-badge-ok';
  if (status === 'draining' || status === 'queued' || status === 'leased' || status === 'running') {
    return 'wb-badge-warn';
  }
  return 'wb-badge wb-badge-err';
}

export function WorkersSettingsPanel({
  projects,
  onNotify,
}: {
  projects: HubProjectItem[];
  onNotify: (msg: string) => void;
}) {
  const { token } = useAuth();
  const authGenRef = useRef(0);
  const loadSeqRef = useRef(0);

  const [workers, setWorkers] = useState<WorkerRecordView[]>([]);
  const [jobs, setJobs] = useState<WorkerJobView[]>([]);
  const [approvalTrustZoneByJob, setApprovalTrustZoneByJob] = useState<Record<string, string>>({});
  const [enrollLabel, setEnrollLabel] = useState('Mac mini Worker');
  const [enrollProjectId, setEnrollProjectId] = useState('*');
  const [enrollTtlMinutes, setEnrollTtlMinutes] = useState(10);
  const [createdEnrollment, setCreatedEnrollment] = useState<{
    enrollmentCode: string;
    enrollCommand: string;
    expiresAt: string;
  } | null>(null);
  const [creatingEnroll, setCreatingEnroll] = useState(false);
  const [busyAction, setBusyAction] = useState(false);

  const loadAll = useCallback(async () => {
    const authGen = authGenRef.current;
    const seq = ++loadSeqRef.current;
    const pinnedToken = getRpcSessionToken();
    const [wRes, jRes] = await Promise.allSettled([
      rpc.callWithOptions('worker.list', { includeRevoked: false }, { token: pinnedToken }),
      rpc.callWithOptions('worker.listJobs', { limit: 30 }, { token: pinnedToken }),
    ]);
    if (authGen !== authGenRef.current || seq !== loadSeqRef.current) return;
    setWorkers(
      wRes.status === 'fulfilled' ? (wRes.value.workers as unknown as WorkerRecordView[]) : [],
    );
    setJobs(
      jRes.status === 'fulfilled' ? (jRes.value.jobs as unknown as WorkerJobView[]) : [],
    );
  }, []);

  useEffect(() => {
    authGenRef.current += 1;
    loadSeqRef.current += 1;
    setWorkers([]);
    setJobs([]);
    setApprovalTrustZoneByJob({});
    setEnrollLabel('Mac mini Worker');
    setEnrollProjectId('*');
    setEnrollTtlMinutes(10);
    setCreatedEnrollment(null);
    setCreatingEnroll(false);
    setBusyAction(false);
    void loadAll();
    return () => {
      authGenRef.current += 1;
      loadSeqRef.current += 1;
    };
  }, [loadAll, token]);

  async function handleCreateEnrollment() {
    if (!enrollLabel.trim()) {
      onNotify('请填写节点名称');
      return;
    }
    const authGen = authGenRef.current;
    const pinnedToken = getRpcSessionToken();
    setCreatingEnroll(true);
    try {
      const res = await rpc.callWithOptions(
        'worker.createEnrollment',
        {
          label: enrollLabel.trim(),
          projectIds: [enrollProjectId],
          ttlMinutes: enrollTtlMinutes,
        },
        { token: pinnedToken },
      );
      if (authGen !== authGenRef.current) return;
      setCreatedEnrollment({
        enrollmentCode: res.enrollmentCode,
        enrollCommand: res.enrollCommand,
        expiresAt: String(res.enrollment.expiresAt ?? ''),
      });
      onNotify('接入命令已生成');
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '生成接入码失败');
      }
    } finally {
      if (authGen === authGenRef.current) setCreatingEnroll(false);
    }
  }

  async function handleWorkerControl(action: 'drain' | 'resume' | 'revoke', workerId: string) {
    const authGen = authGenRef.current;
    const pinnedToken = getRpcSessionToken();
    setBusyAction(true);
    try {
      if (action === 'drain') {
        await rpc.callWithOptions('worker.drain', { workerId }, { token: pinnedToken });
        if (authGen !== authGenRef.current) return;
        onNotify('已暂停接单');
      } else if (action === 'resume') {
        await rpc.callWithOptions('worker.resume', { workerId }, { token: pinnedToken });
        if (authGen !== authGenRef.current) return;
        onNotify('已恢复接单');
      } else {
        const r = await rpc.callWithOptions('worker.revoke', { workerId }, { token: pinnedToken });
        if (authGen !== authGenRef.current) return;
        onNotify(`已吊销节点（中断 ${r.interruptedJobs} 项任务）`);
      }
      await loadAll();
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '操作失败');
      }
    } finally {
      if (authGen === authGenRef.current) setBusyAction(false);
    }
  }

  async function handleResumeJob(jobId: string) {
    const authGen = authGenRef.current;
    const pinnedToken = getRpcSessionToken();
    setBusyAction(true);
    try {
      await rpc.callWithOptions('worker.resumeJob', { jobId }, { token: pinnedToken });
      if (authGen !== authGenRef.current) return;
      onNotify('已重新入队');
      await loadAll();
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '恢复失败');
      }
    } finally {
      if (authGen === authGenRef.current) setBusyAction(false);
    }
  }

  async function handleApproveCrossBoundary(job: WorkerJobView) {
    const authGen = authGenRef.current;
    const pinnedToken = getRpcSessionToken();
    const trustZone = approvalTrustZoneByJob[job.id];
    if (!job.targetWorkerId && !job.assignedWorkerId && !trustZone) {
      onNotify('请选择明确的目标节点或信任域');
      return;
    }
    setBusyAction(true);
    try {
      await callWithStepUp(
        'worker.approveCrossBoundary',
        {
          jobId: job.id,
          ...(job.targetWorkerId ? { targetWorkerId: job.targetWorkerId } : {}),
          ...(!job.targetWorkerId && job.assignedWorkerId ? { targetWorkerId: job.assignedWorkerId } : {}),
          ...(!job.targetWorkerId && !job.assignedWorkerId && trustZone ? { trustZone } : {}),
          ...(job.managedBy === 'engine'
            ? {
                expectedAttempt: job.attempt,
                ...(job.writebackAttemptGeneration != null
                  ? { expectedNodeAttemptGeneration: job.writebackAttemptGeneration }
                  : {}),
              }
            : {}),
        },
        {
          action: 'worker.approveCrossBoundary',
          projectId: job.projectId,
          resourceId: job.id,
          expectedToken: pinnedToken,
          isStale: () => authGen !== authGenRef.current,
        },
      );
      if (authGen !== authGenRef.current) return;
      onNotify('已批准跨边界执行');
      await loadAll();
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '批准失败');
      }
    } finally {
      if (authGen === authGenRef.current) setBusyAction(false);
    }
  }

  return (
    <div className="wb-card" data-testid="workers-settings-panel">
      {/* 1. Enroll New Worker */}
      <div className="wb-section">
        <div className="wb-section-head">
          <span className="wb-section-title">接入节点</span>
          <button type="button" className="wb-btn wb-btn-xs" onClick={() => void loadAll()}>
            刷新
          </button>
        </div>
        <div className="wb-f-grid2">
          <div className="wb-f-grp">
            <label htmlFor="wk-name">名称</label>
            <input
              id="wk-name"
              className="wb-input"
              value={enrollLabel}
              onChange={(e) => setEnrollLabel(e.target.value)}
              placeholder="如：Mac mini / Linux 编译机"
            />
          </div>
          <div className="wb-f-grp">
            <label htmlFor="wk-proj">项目范围</label>
            <select
              id="wk-proj"
              className="wb-select"
              value={enrollProjectId}
              onChange={(e) => setEnrollProjectId(e.target.value)}
            >
              <option value="*">全部项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <label style={{ fontSize: 12, color: 'var(--text-s)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span>有效时长</span>
            <input
              type="number"
              min={1}
              max={60}
              className="wb-input"
              style={{ width: 64 }}
              value={enrollTtlMinutes}
              onChange={(e) => setEnrollTtlMinutes(Number(e.target.value) || 10)}
              aria-label="有效分钟"
            />
            <span>分钟</span>
          </label>
          <button
            type="button"
            className="wb-btn wb-btn-xs wb-btn-primary"
            disabled={creatingEnroll}
            onClick={() => void handleCreateEnrollment()}
            data-testid="create-worker-enroll-btn"
          >
            {creatingEnroll ? '生成中…' : '生成接入命令'}
          </button>
        </div>

        {createdEnrollment ? (
          <div className="wb-pair-result" data-testid="worker-enroll-result" style={{ marginTop: 10, marginBottom: 0 }}>
            <div className="wb-mono" style={{ fontSize: 11.5, wordBreak: 'break-all' }}>
              {createdEnrollment.enrollCommand}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
              <button
                type="button"
                className="wb-btn wb-btn-xs"
                onClick={() => {
                  void navigator.clipboard?.writeText(createdEnrollment.enrollCommand);
                  onNotify('已复制命令');
                }}
              >
                复制命令
              </button>
              <span className="wb-mono" style={{ color: 'var(--text-t)' }}>
                有效至 {new Date(createdEnrollment.expiresAt).toLocaleTimeString()}
              </span>
            </div>
          </div>
        ) : null}
      </div>

      {/* 2. Connected Workers */}
      <div className="wb-section">
        <div className="wb-section-head">
          <span className="wb-section-title">已接入 ({workers.length})</span>
        </div>
        {workers.length === 0 ? (
          <div className="wb-empty-note">暂无执行节点</div>
        ) : (
          <div className="wb-flat-list">
            {workers.map((w) => (
              <div key={w.id} className="wb-flat-row-col" data-testid={`worker-row-${w.id}`}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 13 }}>{w.name}</strong>
                    <span className={statusBadgeClass(w.status)}>{w.status}</span>
                    <span style={{ fontSize: 12, color: 'var(--text-t)' }}>
                      {osLabel(w.os)}/{w.arch} · 负载 {w.activeJobs}/{w.maxConcurrency}
                      {w.policySummary.readOnly ? ' · 只读' : ''}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {w.status === 'online' ? (
                      <button
                        type="button"
                        className="wb-btn wb-btn-xs"
                        disabled={busyAction}
                        onClick={() => void handleWorkerControl('drain', w.id)}
                      >
                        排空
                      </button>
                    ) : w.status === 'draining' ? (
                      <button
                        type="button"
                        className="wb-btn wb-btn-xs"
                        disabled={busyAction}
                        onClick={() => void handleWorkerControl('resume', w.id)}
                      >
                        恢复
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="wb-btn wb-btn-xs wb-btn-danger"
                      disabled={busyAction}
                      onClick={() => void handleWorkerControl('revoke', w.id)}
                    >
                      吊销
                    </button>
                  </div>
                </div>
                <div className="wb-mono" style={{ color: 'var(--text-t)' }}>
                  {w.trustZone} · {w.capabilities.executors.join(', ') || '—'}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 3. Remote Jobs (only expand list when non-empty, crisp single note when empty) */}
      <div className="wb-section">
        <div className="wb-section-head">
          <span className="wb-section-title">远端任务 ({jobs.length})</span>
        </div>
        {jobs.length === 0 ? (
          <div className="wb-empty-note">暂无远端任务</div>
        ) : (
          <div className="wb-flat-list">
            {jobs.map((j) => (
              <div key={j.id} className="wb-flat-row-col" data-testid={`worker-job-${j.id}`}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span className="wb-mono">{j.runId}</span>
                    <span style={{ fontSize: 12.5 }}>{j.nodeId}</span>
                    <span style={{ fontSize: 12, color: 'var(--text-t)' }}>项目 {workerJobProjectLabel(j.projectId, projects)}</span>
                    <span className={statusBadgeClass(j.status)}>{j.status}</span>
                    {!j.crossBoundaryApproved ? (
                      <span className="wb-badge-warn">待审批</span>
                    ) : null}
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {j.status === 'queued' && !j.crossBoundaryApproved ? (
                      <>
                        {!j.targetWorkerId && !j.assignedWorkerId ? (
                          <select
                            className="wb-select"
                            aria-label={`选择 ${j.id} 的批准信任域`}
                            value={approvalTrustZoneByJob[j.id] ?? ''}
                            onChange={(event) => setApprovalTrustZoneByJob((current) => ({ ...current, [j.id]: event.target.value }))}
                          >
                            <option value="">选择目标信任域</option>
                            {[...new Set(workers.filter((worker) => worker.status === 'online').map((worker) => worker.trustZone))].map((trustZone) => (
                              <option key={trustZone} value={trustZone}>{trustZone}</option>
                            ))}
                          </select>
                        ) : null}
                        <button
                          type="button"
                          className="wb-btn wb-btn-xs wb-btn-primary"
                          disabled={busyAction || (!j.targetWorkerId && !j.assignedWorkerId && !approvalTrustZoneByJob[j.id])}
                          onClick={() => void handleApproveCrossBoundary(j)}
                        >
                          Passkey 确认执行
                        </button>
                      </>
                    ) : null}
                    {j.status === 'interrupted' ? (
                      <button
                        type="button"
                        className="wb-btn wb-btn-xs wb-btn-primary"
                        disabled={busyAction}
                        onClick={() => void handleResumeJob(j.id)}
                      >
                        恢复任务
                      </button>
                    ) : null}
                  </div>
                </div>
                {j.errorMessage ? (
                  <div style={{ fontSize: 12, color: 'var(--fail-t)' }}>{j.errorMessage}</div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
