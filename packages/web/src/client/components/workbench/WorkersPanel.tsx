import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../../context/auth-context.js';
import { getRpcSessionToken, rpc } from '../../lib/rpc-client.js';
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
  status: string;
  attempt: number;
  errorMessage: string | null;
  updatedAt: string;
}

interface LockedCliToolView {
  id: string;
  binary: string;
  packageManager: string;
  packageName: string;
  description?: string;
}

interface SyncPlanView {
  inSync: boolean;
  missingSkills: string[];
  outdatedSkills: string[];
  missingMcps: string[];
  outdatedMcps: string[];
  missingCliTools: Array<{ id: string; binary: string; installCommand: string[] }>;
  installedCliTools: Array<{ id: string; binary: string; version: string | null }>;
}

function osBadge(os: string): string {
  if (os === 'darwin') return 'macOS';
  if (os === 'win32') return 'Windows';
  if (os === 'linux') return 'Linux';
  return os;
}

function statusBadgeClass(status: string): string {
  if (status === 'online' || status === 'completed') return 'wb-badge-ok';
  if (status === 'draining' || status === 'queued' || status === 'leased' || status === 'running') {
    return 'wb-badge-warn';
  }
  return 'wb-badge-err';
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
  const [cliTools, setCliTools] = useState<LockedCliToolView[]>([]);
  const [syncPlan, setSyncPlan] = useState<SyncPlanView | null>(null);

  // Enrollment generator state
  const [enrollLabel, setEnrollLabel] = useState('Mac mini Worker');
  const [enrollProjectId, setEnrollProjectId] = useState('*');
  const [enrollTtlMinutes, setEnrollTtlMinutes] = useState(10);
  const [createdEnrollment, setCreatedEnrollment] = useState<{
    enrollmentCode: string;
    enrollCommand: string;
    expiresAt: string;
  } | null>(null);
  const [creatingEnroll, setCreatingEnroll] = useState(false);

  // L2 CLI tool form
  const [newToolId, setNewToolId] = useState('');
  const [newToolBin, setNewToolBin] = useState('');
  const [newToolPm, setNewToolPm] = useState<'brew' | 'apt' | 'winget' | 'npm' | 'cargo' | 'manual'>('brew');
  const [newToolPkg, setNewToolPkg] = useState('');
  const [busyAction, setBusyAction] = useState(false);

  const loadAll = useCallback(async () => {
    const authGen = authGenRef.current;
    const seq = ++loadSeqRef.current;
    const pinnedToken = getRpcSessionToken();
    const [wRes, jRes, tRes, sRes] = await Promise.allSettled([
      rpc.callWithOptions('worker.list', { includeRevoked: false }, { token: pinnedToken }),
      rpc.callWithOptions('worker.listJobs', { limit: 30 }, { token: pinnedToken }),
      rpc.callWithOptions('tool.listCli', undefined, { token: pinnedToken }),
      rpc.callWithOptions('tool.syncPlan', undefined, { token: pinnedToken }),
    ]);
    if (authGen !== authGenRef.current || seq !== loadSeqRef.current) return;
    setWorkers(
      wRes.status === 'fulfilled' ? (wRes.value.workers as unknown as WorkerRecordView[]) : [],
    );
    setJobs(
      jRes.status === 'fulfilled' ? (jRes.value.jobs as unknown as WorkerJobView[]) : [],
    );
    setCliTools(
      tRes.status === 'fulfilled' ? (tRes.value.tools as unknown as LockedCliToolView[]) : [],
    );
    setSyncPlan(
      sRes.status === 'fulfilled' ? (sRes.value.plan as unknown as SyncPlanView) : null,
    );
  }, []);

  useEffect(() => {
    authGenRef.current += 1;
    loadSeqRef.current += 1;
    setWorkers([]);
    setJobs([]);
    setCliTools([]);
    setSyncPlan(null);
    setEnrollLabel('Mac mini Worker');
    setEnrollProjectId('*');
    setEnrollTtlMinutes(10);
    setCreatedEnrollment(null);
    setCreatingEnroll(false);
    setNewToolId('');
    setNewToolBin('');
    setNewToolPkg('');
    setBusyAction(false);
    void loadAll();
    return () => {
      authGenRef.current += 1;
      loadSeqRef.current += 1;
    };
  }, [loadAll, token]);

  async function handleCreateEnrollment() {
    if (!enrollLabel.trim()) {
      onNotify('请填写执行节点名称');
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
      onNotify('一次性 Worker 接入码已生成（单次有效）');
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '生成 Worker 接入码失败');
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
        onNotify('已切换为排空模式（不再派发新任务）');
      } else if (action === 'resume') {
        await rpc.callWithOptions('worker.resume', { workerId }, { token: pinnedToken });
        if (authGen !== authGenRef.current) return;
        onNotify('已恢复该 Worker 接单');
      } else {
        const r = await rpc.callWithOptions('worker.revoke', { workerId }, { token: pinnedToken });
        if (authGen !== authGenRef.current) return;
        onNotify(`已吊销 Worker，${r.interruptedJobs} 个在途任务已转入 interrupted`);
      }
      await loadAll();
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '操作 Worker 失败');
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
      onNotify('已显式恢复中断任务，重新入队等待 Worker 认领');
      await loadAll();
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '恢复任务失败');
      }
    } finally {
      if (authGen === authGenRef.current) setBusyAction(false);
    }
  }

  async function handleApproveCrossBoundary(jobId: string) {
    const authGen = authGenRef.current;
    const pinnedToken = getRpcSessionToken();
    setBusyAction(true);
    try {
      await rpc.callWithOptions('worker.approveCrossBoundary', { jobId }, { token: pinnedToken });
      if (authGen !== authGenRef.current) return;
      onNotify('已批准该任务跨信任边界派发');
      await loadAll();
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '批准失败');
      }
    } finally {
      if (authGen === authGenRef.current) setBusyAction(false);
    }
  }

  async function handleAddCliTool() {
    if (!newToolId.trim()) {
      onNotify('请填写工具 ID（如 xcrun / adb / rg）');
      return;
    }
    const authGen = authGenRef.current;
    const pinnedToken = getRpcSessionToken();
    setBusyAction(true);
    try {
      await rpc.callWithOptions(
        'tool.addCli',
        {
          id: newToolId.trim(),
          binary: newToolBin.trim() || newToolId.trim(),
          packageManager: newToolPm,
          packageName: newToolPkg.trim() || newToolId.trim(),
        },
        { token: pinnedToken },
      );
      if (authGen !== authGenRef.current) return;
      setNewToolId('');
      setNewToolBin('');
      setNewToolPkg('');
      onNotify('已登记 L2 CLI 工具至 tools.lock.json');
      await loadAll();
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '登记工具失败');
      }
    } finally {
      if (authGen === authGenRef.current) setBusyAction(false);
    }
  }

  async function handleRemoveCliTool(id: string) {
    const authGen = authGenRef.current;
    const pinnedToken = getRpcSessionToken();
    try {
      await rpc.callWithOptions('tool.removeCli', { id }, { token: pinnedToken });
      if (authGen !== authGenRef.current) return;
      onNotify(`已移除工具 ${id}`);
      await loadAll();
    } catch (err) {
      if (authGen === authGenRef.current) {
        onNotify(err instanceof Error ? err.message : '移除工具失败');
      }
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }} data-testid="workers-settings-panel">
      {/* ── 1. Worker Enrollment Generator ── */}
      <div className="wb-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <strong style={{ fontSize: 13.5 }}>跨 OS 执行节点接入（tekon worker）</strong>
          <span className="wb-tb-tag">纯出站 · Ed25519 签名信封 · 本地策略硬上限</span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 10 }}>
          <div className="wb-f-grp">
            <label>节点名称</label>
            <input
              className="wb-input"
              value={enrollLabel}
              onChange={(e) => setEnrollLabel(e.target.value)}
              placeholder="例如：Mac mini iOS / Win Test Rig"
            />
          </div>
          <div className="wb-f-grp">
            <label>授权项目范围</label>
            <select
              className="wb-select"
              value={enrollProjectId}
              onChange={(e) => setEnrollProjectId(e.target.value)}
            >
              <option value="*">全部已注册项目 (*)</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.id})
                </option>
              ))}
            </select>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            有效期(分钟)
            <input
              type="number"
              min={1}
              max={60}
              className="wb-input"
              style={{ width: 64 }}
              value={enrollTtlMinutes}
              onChange={(e) => setEnrollTtlMinutes(Number(e.target.value) || 10)}
            />
          </label>
          <button
            type="button"
            className="wb-btn wb-btn-xs wb-btn-primary"
            disabled={creatingEnroll}
            onClick={() => void handleCreateEnrollment()}
            data-testid="create-worker-enroll-btn"
          >
            {creatingEnroll ? '生成中…' : '生成一次性 Worker 接入码'}
          </button>
          <button
            type="button"
            className="wb-btn wb-btn-xs"
            onClick={() => void loadAll()}
          >
            刷新节点状态
          </button>
        </div>
        {createdEnrollment ? (
          <div className="wb-pair-result" data-testid="worker-enroll-result" style={{ marginTop: 10 }}>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              在目标设备（macOS / Linux / Windows）执行以下命令完成出站注册：
            </div>
            <div className="wb-mono" style={{ fontSize: 11.5, wordBreak: 'break-all' }}>
              {createdEnrollment.enrollCommand}
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
              <button
                type="button"
                className="wb-btn wb-btn-xs"
                onClick={() => {
                  void navigator.clipboard?.writeText(createdEnrollment.enrollCommand);
                  onNotify('已复制 Worker 注册命令');
                }}
              >
                复制注册命令
              </button>
              <span style={{ fontSize: 11, color: 'var(--text-t)', alignSelf: 'center' }}>
                过期时间：{new Date(createdEnrollment.expiresAt).toLocaleTimeString()}
              </span>
            </div>
          </div>
        ) : null}
      </div>

      {/* ── 2. Registered Workers Fleet ── */}
      <div className="wb-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <strong style={{ fontSize: 13.5 }}>已接入执行节点 ({workers.length})</strong>
          <span style={{ fontSize: 11.5, color: 'var(--text-t)' }}>心跳超时自动转 offline，活跃任务安全转 interrupted</span>
        </div>
        {workers.length === 0 ? (
          <div className="wb-empty-note">暂无已接入的跨设备执行节点。</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {workers.map((w) => (
              <div
                key={w.id}
                className="wb-inbox-item"
                data-testid={`worker-row-${w.id}`}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong>{w.name}</strong>
                    <span className={statusBadgeClass(w.status)}>{w.status}</span>
                    <span className="wb-tb-tag">{osBadge(w.os)} / {w.arch}</span>
                    <span className="wb-tb-tag">负载 {w.activeJobs}/{w.maxConcurrency}</span>
                    {w.policySummary.readOnly ? (
                      <span className="wb-tb-tag">只读策略上限</span>
                    ) : null}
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
                        恢复接单
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="wb-btn wb-btn-xs danger"
                      disabled={busyAction}
                      onClick={() => void handleWorkerControl('revoke', w.id)}
                    >
                      吊销
                    </button>
                  </div>
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-s)', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <span className="wb-mono">{w.id}</span>
                  <span>信任域：{w.trustZone}</span>
                  <span>执行器：{w.capabilities.executors.join(', ') || '-'}</span>
                  <span>工具/标签：{[...w.capabilities.tools, ...w.capabilities.labels].slice(0, 10).join(', ') || '-'}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── 3. Distributed Worker Jobs Queue ── */}
      <div className="wb-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <strong style={{ fontSize: 13.5 }}>远端任务队列与断点恢复 ({jobs.length})</strong>
          <span style={{ fontSize: 11.5, color: 'var(--text-t)' }}>断网/吊销任务永不静默重跑，需人工显式恢复</span>
        </div>
        {jobs.length === 0 ? (
          <div className="wb-empty-note">暂无远端派发任务记录。</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {jobs.map((j) => (
              <div key={j.id} className="wb-inbox-item" data-testid={`worker-job-${j.id}`}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className="wb-mono" style={{ fontSize: 11.5 }}>{j.id}</span>
                    <span className={statusBadgeClass(j.status)}>{j.status}</span>
                    <span className="wb-tb-tag">{j.jobKind}</span>
                    <span style={{ fontSize: 12 }}>Run {j.runId} · {j.nodeId} (attempt #{j.attempt})</span>
                    {!j.crossBoundaryApproved ? (
                      <span className="wb-badge-warn">待跨边界审批</span>
                    ) : null}
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {j.status === 'queued' && !j.crossBoundaryApproved ? (
                      <button
                        type="button"
                        className="wb-btn wb-btn-xs wb-btn-primary"
                        disabled={busyAction}
                        onClick={() => void handleApproveCrossBoundary(j.id)}
                      >
                        批准跨边界执行
                      </button>
                    ) : null}
                    {j.status === 'interrupted' ? (
                      <button
                        type="button"
                        className="wb-btn wb-btn-xs wb-btn-primary"
                        disabled={busyAction}
                        onClick={() => void handleResumeJob(j.id)}
                      >
                        显式恢复任务
                      </button>
                    ) : null}
                  </div>
                </div>
                {j.errorMessage ? (
                  <div style={{ fontSize: 11.5, color: 'var(--fail-t)' }}>{j.errorMessage}</div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── 4. L2 CLI Tools Lock & Cross-Device Sync ── */}
      <div className="wb-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <strong style={{ fontSize: 13.5 }}>L2 系统 CLI 工具锁与跨设备对齐（tools.lock.json）</strong>
          <span className={syncPlan?.inSync ? 'wb-badge-ok' : 'wb-badge-warn'}>
            {syncPlan ? (syncPlan.inSync ? '本机已对齐' : `缺失 ${syncPlan.missingCliTools.length} 项`) : '检查中'}
          </span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr auto', gap: 6, marginBottom: 10 }}>
          <input
            className="wb-input"
            placeholder="ID (如 ripgrep)"
            value={newToolId}
            onChange={(e) => setNewToolId(e.target.value)}
          />
          <input
            className="wb-input"
            placeholder="命令名 (如 rg)"
            value={newToolBin}
            onChange={(e) => setNewToolBin(e.target.value)}
          />
          <select
            className="wb-select"
            value={newToolPm}
            onChange={(e) => setNewToolPm(e.target.value as typeof newToolPm)}
          >
            <option value="brew">brew</option>
            <option value="apt">apt</option>
            <option value="winget">winget</option>
            <option value="npm">npm</option>
            <option value="cargo">cargo</option>
            <option value="manual">manual</option>
          </select>
          <input
            className="wb-input"
            placeholder="包名 (如 ripgrep)"
            value={newToolPkg}
            onChange={(e) => setNewToolPkg(e.target.value)}
          />
          <button
            type="button"
            className="wb-btn wb-btn-xs wb-btn-primary"
            disabled={busyAction}
            onClick={() => void handleAddCliTool()}
          >
            登记
          </button>
        </div>
        {cliTools.length === 0 ? (
          <div className="wb-empty-note">尚未登记 L2 CLI 工具（在远端 Worker 执行 `tekon tool sync` 可自动比对并委托系统包管理器安装）。</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {cliTools.map((t) => (
              <div
                key={t.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '6px 10px',
                  border: '1px solid var(--line)',
                  borderRadius: 8,
                  fontSize: 12,
                }}
              >
                <div>
                  <strong>{t.id}</strong>{' '}
                  <span className="wb-mono">bin={t.binary}</span>{' '}
                  <span className="wb-tb-tag">{t.packageManager}:{t.packageName}</span>
                </div>
                <button
                  type="button"
                  className="wb-btn wb-btn-xs danger"
                  onClick={() => void handleRemoveCliTool(t.id)}
                >
                  移除
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
