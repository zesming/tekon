import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import type { RpcProcedureMap } from '../../../shared/rpc-contract.js';
import { callWithStepUp } from '../../lib/step-up-rpc.js';
import { getRpcProjectId, getRpcSessionToken, rpc } from '../../lib/rpc-client.js';
import { CodeDiffView } from './CodeDiffView.js';

type TaskDetail = RpcProcedureMap['task.get']['output']['task'];
type TaskItem = Pick<RpcProcedureMap['task.list']['output']['tasks'][number], 'runId' | 'title' | 'status'>;

function safePullRequestUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

export function DeliveryReviewView({
  projectId,
  routeRunId,
  initialTask,
  tasks,
  onNotify,
  onTaskMutated,
}: {
  projectId?: string;
  routeRunId?: string;
  initialTask?: TaskDetail | null;
  tasks: TaskItem[];
  onNotify: (message: string) => void;
  onTaskMutated: (runId: string) => Promise<void>;
}) {
  const navigate = useNavigate();
  const preferredRunId = routeRunId ?? initialTask?.runId ?? tasks.find((item) => item.status === 'passed')?.runId ?? tasks[0]?.runId ?? '';
  const [selectedRunId, setSelectedRunId] = useState(preferredRunId);
  const [task, setTask] = useState<TaskDetail | null>(null);
  const [dryRun, setDryRun] = useState<RpcProcedureMap['delivery.dryRun']['output'] | null>(null);
  const [audit, setAudit] = useState<RpcProcedureMap['task.auditSummary']['output'] | null>(null);
  const [loading, setLoading] = useState(Boolean(selectedRunId));
  const [busy, setBusy] = useState(false);
  const requestSeq = useRef(0);
  const authGen = useRef(0);

  const load = useCallback(async (targetRunId: string) => {
    const seq = ++requestSeq.current;
    const generation = authGen.current;
    setLoading(true);
    // A same-run refresh must keep the submitting Diff mounted through onClose.
    setTask((previous) => previous?.runId === targetRunId ? previous : null);
    setDryRun(null);
    setAudit(null);
    try {
      const [taskResult, dryRunResult, auditResult] = await Promise.all([
        rpc.call('task.get', { runId: targetRunId }),
        rpc.call('delivery.dryRun', { runId: targetRunId }),
        rpc.call('task.auditSummary', { runId: targetRunId }),
      ]);
      if (seq !== requestSeq.current || generation !== authGen.current) return;
      setTask(taskResult.task);
      setDryRun(dryRunResult);
      setAudit(auditResult);
    } catch (err) {
      if (seq !== requestSeq.current || generation !== authGen.current) return;
      onNotify(err instanceof Error ? err.message : '加载交付审阅失败');
    } finally {
      if (seq === requestSeq.current && generation === authGen.current) setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    authGen.current += 1;
    requestSeq.current += 1;
    setBusy(false);
    if (routeRunId && routeRunId !== selectedRunId) {
      setSelectedRunId(routeRunId);
      return;
    }
    const nextRunId = routeRunId ?? selectedRunId;
    if (nextRunId) void load(nextRunId);
    else setLoading(false);
    return () => {
      authGen.current += 1;
      requestSeq.current += 1;
    };
  }, [projectId, routeRunId, selectedRunId, load]);

  useEffect(() => {
    if (!selectedRunId) {
      const preferred = tasks.find((item) => item.status === 'passed')?.runId ?? tasks[0]?.runId;
      if (preferred) setSelectedRunId(preferred);
    }
  }, [selectedRunId, tasks]);

  function selectRun(nextRunId: string) {
    if (!nextRunId || nextRunId === selectedRunId) return;
    authGen.current += 1;
    navigate(`/tasks/${encodeURIComponent(nextRunId)}?view=delivery`);
  }

  async function prepare() {
    if (!selectedRunId || busy) return;
    const gen = authGen.current;
    setBusy(true);
    try {
      const result = await rpc.call('delivery.prepare', { runId: selectedRunId });
      if (gen !== authGen.current) return;
      onNotify(`已准备 PR 材料：${result.branch}`);
      await load(selectedRunId);
    } catch (err) {
      if (gen === authGen.current) onNotify(err instanceof Error ? err.message : '准备 PR 材料失败');
    } finally {
      if (gen === authGen.current) setBusy(false);
    }
  }

  async function createPr() {
    if (!selectedRunId || busy) return;
    const gen = authGen.current;
    const pinnedToken = getRpcSessionToken();
    const pinnedProjectId = getRpcProjectId() || projectId || 'proj_default';
    setBusy(true);
    try {
      const result = await callWithStepUp('delivery.createPr', {
        runId: selectedRunId,
        approveHuman: true,
      }, {
        action: 'delivery.createPr',
        resourceId: selectedRunId,
        projectId: pinnedProjectId,
        expectedToken: pinnedToken,
        isStale: () => gen !== authGen.current,
      });
      if (gen !== authGen.current) return;
      onNotify(result.prUrl ? `PR 已创建：${result.prUrl}` : `交付状态：${result.deliveryStatus}`);
      await load(selectedRunId);
    } catch (err) {
      if (gen === authGen.current) onNotify(err instanceof Error ? err.message : '创建 PR 失败');
    } finally {
      if (gen === authGen.current) setBusy(false);
    }
  }

  const currentTask = task?.runId === selectedRunId ? task : null;
  const taskOptions = currentTask && !tasks.some((item) => item.runId === currentTask.runId)
    ? [currentTask, ...tasks]
    : tasks;
  const existingPrUrl = safePullRequestUrl(dryRun?.prUrl);
  const hasExistingPr = Boolean(dryRun?.prUrl);

  return (
    <section id="workbench-view-delivery" className="wb-view-page wb-delivery-page" data-testid="workbench-view-delivery" aria-label="交付审阅">
      <div className="wb-view-heading">
        <div>
          <h1>交付审阅</h1>
          <p>检查变更、Gate 和审计结果，再由人工决定是否创建 PR。</p>
        </div>
        <label className="wb-delivery-run-picker">
          <span>任务</span>
          <select
            data-testid="delivery-run-selector"
            className="wb-select"
            aria-label="选择交付任务"
            value={selectedRunId}
            onChange={(event) => selectRun(event.target.value)}
          >
            {!selectedRunId ? <option value="">选择任务</option> : null}
            {taskOptions.map((item) => <option key={item.runId} value={item.runId}>{item.title}</option>)}
          </select>
        </label>
      </div>

      {!selectedRunId ? (
        <div className="wb-node-empty">当前项目还没有可审阅的任务。</div>
      ) : (
        <>
          <div className="wb-delivery-readiness" data-testid="delivery-readiness-panel" aria-live="polite">
            {loading ? <span>正在校验交付状态…</span> : null}
            {!loading && dryRun ? (
              <>
                <strong>{dryRun.readyForPrepare ? '可以准备 PR 材料' : '交付条件尚未满足'}</strong>
                <span>{dryRun.gates.passed}/{dryRun.gates.total} 个 Gate 已通过</span>
                <span>{dryRun.readinessChecks.filter((check) => check.passed).length}/{dryRun.readinessChecks.length} 项就绪检查通过</span>
                <span>审计链 {audit?.valid ? '有效' : audit ? '异常' : '待检查'}</span>
                {dryRun.branch ? <span>分支 {dryRun.branch}{dryRun.baseBranch ? ` → ${dryRun.baseBranch}` : ''}</span> : null}
                {hasExistingPr ? (
                  existingPrUrl
                    ? <a href={existingPrUrl} target="_blank" rel="noreferrer">查看已有 PR</a>
                    : <span>已有 PR，链接当前不可用</span>
                ) : null}
              </>
            ) : null}
            {!loading && !dryRun ? <span>无法读取交付状态，请刷新后重试。</span> : null}
          </div>

          {currentTask ? (
            <CodeDiffView
              key={`${projectId}:${selectedRunId}`}
              embedded
              runId={currentTask.runId}
              nodes={currentTask.nodes.map((node) => ({ id: node.id, name: node.name, role: node.role }))}
              decisionVersion={currentTask.decisionVersion}
              hasActiveWorktree={Boolean(currentTask.activeWorktreePath || currentTask.mergeConflict)}
              onClose={() => navigate(`/tasks/${encodeURIComponent(selectedRunId)}`)}
              onSubmitted={async () => {
                const generation = authGen.current;
                await onTaskMutated(selectedRunId);
                if (generation === authGen.current) await load(selectedRunId);
              }}
              onNotify={onNotify}
            />
          ) : (
            <div className="wb-card wb-delivery-loading">{loading ? '正在读取任务…' : '无法读取此任务。'}</div>
          )}

          <div className="wb-delivery-actions">
            <p>PR 创建需要你在此页面完成强认证。主控会话与飞书只提供跳转入口。</p>
            <div>
              <button type="button" className="wb-btn" disabled={busy || !dryRun?.readyForPrepare} onClick={() => void prepare()}>
                准备 PR 材料
              </button>
              {!hasExistingPr ? (
                <button
                  type="button"
                  className="wb-btn wb-btn-primary"
                  data-testid="delivery-create-pr-btn"
                  disabled={busy || !currentTask || currentTask.status !== 'passed' || !dryRun?.readyForPrepare}
                  onClick={() => void createPr()}
                >
                  {busy ? '处理中…' : '人工确认并创建 PR'}
                </button>
              ) : null}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
