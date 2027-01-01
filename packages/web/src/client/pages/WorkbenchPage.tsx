import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useLocation, useNavigate, useParams } from 'react-router';
import type { z } from 'zod';
import { useAuth } from '../context/auth-context.js';
import {
  ApiClientError,
  getRpcProjectId,
  getRpcSessionToken,
  rpc,
  setRpcProjectId,
} from '../lib/rpc-client.js';
import { openSessionStream } from '../lib/session-stream.js';
import { callWithStepUp } from '../lib/step-up-rpc.js';
import {
  parseWorkbenchView,
  resolveWorkbenchDeepLink,
  orchestratorComposerMode,
  workbenchViewHref,
  type WorkbenchView,
} from '../lib/workbench-view.js';
import { CodeDiffView } from '../components/workbench/CodeDiffView.js';
import { OrchestratorSessionPanel } from '../components/workbench/OrchestratorSessionPanel.js';
import { NodesStatusView } from '../components/workbench/NodesStatusView.js';
import { DeliveryReviewView } from '../components/workbench/DeliveryReviewView.js';
import { ProjectSwitcher, type HubProjectItem } from '../components/workbench/HubPanels.js';
import {
  NeedsYouInboxModal,
  performPasskeyStepUp,
  type NeedsYouInboxItem,
} from '../components/workbench/AnywherePanels.js';
import { formatTraceLine } from '../components/workbench/trace-format.js';
import type {
  agentDiscoverySnapshotSchema,
  dynamicBlueprintNodeRpcSchema,
  linearWorkflowRecordSchema,
  roleRecordSchema,
  taskDetailViewSchema,
  taskListItemSchema,
  taskNodeViewSchema,
  workbenchPreferencesSchema,
} from '../../shared/workbench-contract.js';
import {
  AgentIcon,
  WbIcons,
  resolveNodeExecutionDisplay,
  roleColor,
} from '../components/workbench/AgentIcon.js';
import { InspectorDrawer } from '../components/workbench/InspectorDrawer.js';
import { MarkdownContent } from '../components/workbench/MarkdownContent.js';
import {
  computePreflightBlockers,
  isExecutableAgent,
} from '../components/workbench/preflight.js';
import {
  RightVerticalRail,
  TopDotLineRail,
  type RailStepItem,
} from '../components/workbench/ProgressRail.js';
import { SettingsView, type SettingsTab } from '../components/workbench/SettingsView.js';
import { WidthMenu, type ContentWidthPreset } from '../components/workbench/WidthMenu.js';

type AgentSnapshot = z.infer<typeof agentDiscoverySnapshotSchema>;
type RoleRecord = z.infer<typeof roleRecordSchema>;
type WorkflowRecord = z.infer<typeof linearWorkflowRecordSchema>;
type TaskListItem = z.infer<typeof taskListItemSchema>;
type TaskDetail = z.infer<typeof taskDetailViewSchema>;
type TaskNodeView = z.infer<typeof taskNodeViewSchema>;
type WorkbenchPrefs = z.infer<typeof workbenchPreferencesSchema>;
type BlueprintNode = z.infer<typeof dynamicBlueprintNodeRpcSchema> & { id: string };

export function ConsoleBudgetStrip({ budget }: { budget: TaskDetail['budget'] }) {
  if (!budget) return null;
  const { usage, limits, budgetStopActive } = budget;
  const amount = (used: number | string, max?: number, prefix = '') =>
    max == null ? `${prefix}${used}` : `${prefix}${used} / ${prefix}${max}`;
  const tokenLimit = limits?.maxTokens;
  return (
    <div className="wb-budget-strip" data-testid="console-budget-strip">
      <strong>{budgetStopActive ? '预算已熔断' : '预算'}</strong>
      <span>{amount(usage.tokens, tokenLimit)} tokens</span>
      <span>{amount(usage.costUsd.toFixed(4), limits?.maxCostUsd, '$')}</span>
      <span>尝试 {amount(usage.attempts, limits?.maxAttempts)}</span>
      <span>改派 {amount(usage.reassignments, limits?.maxReassignments)}</span>
      <span>并发 {amount(usage.activeFanout, limits?.maxParallelFanout)}</span>
      {!limits ? <span>未设上限</span> : null}
      {usage.unknownTokensCount || usage.unknownCostCount ? <span>部分用量未知</span> : null}
      {tokenLimit ? (
        <div className="wb-budget-track" aria-hidden="true">
          <div style={{ width: `${Math.min(100, 100 * usage.tokens / tokenLimit)}%` }} />
        </div>
      ) : null}
    </div>
  );
}

const DEFAULT_PREFS: WorkbenchPrefs = {
  defaultOrchestrator: 'orchestrator',
  compactThreshold: '75',
  autoArchiveLogs: true,
  theme: 'light',
  contentWidth: 'normal',
  railMode: 'top',
};

const STORAGE_THEME_KEY = 'tekon.workbench.theme';
const STORAGE_WIDTH_KEY = 'tekon.workbench.width';
const STORAGE_RAIL_KEY = 'tekon.workbench.rail';

function readInitialTheme(): 'light' | 'dark' {
  try {
    const v = localStorage.getItem(STORAGE_THEME_KEY);
    if (v === 'dark' || v === 'light') return v;
  } catch {
    // ignore storage errors
  }
  return 'light';
}

function readInitialWidth(): ContentWidthPreset {
  try {
    const v = localStorage.getItem(STORAGE_WIDTH_KEY);
    if (v === 'normal' || v === 'wide' || v === 'full') return v;
  } catch {
    // ignore
  }
  return 'normal';
}

function readInitialRail(): 'top' | 'right' {
  try {
    const v = localStorage.getItem(STORAGE_RAIL_KEY);
    if (v === 'top' || v === 'right') return v;
  } catch {
    // ignore
  }
  return 'top';
}

function mapNodeToRailState(
  node: TaskNodeView,
  task: TaskDetail,
): RailStepItem['state'] {
  if (
    task.status === 'paused' &&
    task.pauseReason === 'confirm_checkpoint' &&
    task.currentNodeId === node.id
  ) {
    return 'confirm';
  }
  if (
    task.status === 'paused' &&
    task.pauseReason === 'user_pause' &&
    task.currentNodeId === node.id
  ) {
    return 'paused';
  }
  if (node.status === 'passed') return 'passed';
  if (node.status === 'failed') return 'failed';
  if (node.status === 'cancelled' || node.status === 'interrupted') return 'cancelled';
  if (node.status === 'running') return 'running';
  return 'pending';
}

function statusDotClass(task: TaskListItem | TaskDetail): string {
  if (task.status === 'passed') return 'done';
  if (task.status === 'cancelled') return 'cancelled';
  if (task.status === 'failed' || task.blueprintStatus === 'failed') return 'failed';
  if (task.status === 'paused' && task.pauseReason === 'confirm_checkpoint') return 'confirm';
  if (task.status === 'paused' && task.pauseReason === 'blueprint_review') return 'confirm';
  if (task.status === 'paused') return 'paused';
  return 'running';
}

function statusLabel(task: TaskDetail): string {
  if (task.status === 'cancelled') return '已终止';
  if (task.status === 'passed') return '已完成';
  if (task.status === 'running' && task.blueprintStatus === 'planning') return '规划中';
  if (task.status === 'paused' && task.pauseReason === 'blueprint_review' && task.blueprintStatus === 'review') {
    return '待确认计划';
  }
  if (task.blueprintStatus === 'failed') return '规划失败';
  if (task.status === 'failed') return '失败';
  if (task.status === 'paused' && task.pauseReason === 'confirm_checkpoint') return '待确认';
  if (task.status === 'paused' && task.pauseReason === 'merge_conflict') return '待解决合并冲突';
  if (task.status === 'paused' && task.pauseReason === 'awaiting_worker_approval') return '待审批远端执行';
  if (task.status === 'paused' && task.pauseReason === 'worker_attention') return '远端需处理';
  if (task.status === 'paused' && task.pauseReason === 'budget_exceeded') return '预算熔断';
  if (task.status === 'paused') return '已暂停';
  return '运行中';
}

export interface BlueprintDraftState {
  runId: string;
  baseVersion: number;
  nodes: BlueprintNode[];
}

/**
 * R6-01: Pure blueprint draft reconciliation across `review -> planning -> review`:
 * - While NOT in `paused/blueprint_review/review`, clear any stale pre-replan draft.
 * - When entering `review`, initialize draft + `baseVersion` atomically from the new blueprint.
 * - While remaining in `review` for the same `runId`, preserve the user's in-progress edits.
 */
export function reconcileBlueprintDraft(
  prev: BlueprintDraftState | null,
  task: Pick<TaskDetail, 'runId' | 'status' | 'pauseReason' | 'blueprintStatus' | 'decisionVersion' | 'blueprint'>,
): BlueprintDraftState | null {
  const isReviewable =
    task.status === 'paused' &&
    task.pauseReason === 'blueprint_review' &&
    task.blueprintStatus === 'review' &&
    Boolean(task.blueprint?.nodes && task.blueprint.nodes.length > 0);
  if (!isReviewable) {
    return null;
  }
  if (prev && prev.runId === task.runId && prev.nodes.length > 0) {
    return prev;
  }
  return {
    runId: task.runId,
    baseVersion: task.decisionVersion,
    nodes: task.blueprint!.nodes.map((n) => ({ ...n })),
  };
}

export interface HandoffEvidenceFileDraft {
  title: string;
  filename: string;
  mimeType: string;
  base64: string;
  sizeBytes: number;
}

/**
 * R7-02: Reads handoff evidence files asynchronously while continuously checking that
 * (authContextGen, runId, handoffRequestId) still match the context that initiated the upload.
 * Returns null if the context changed mid-read so stale files can NEVER pollute another task/identity.
 */
export async function readHandoffEvidenceGuarded(
  files: ReadonlyArray<{ name: string; type?: string; size: number; arrayBuffer: () => Promise<ArrayBuffer> }>,
  isStillCurrent: () => boolean,
  onNotify: (msg: string) => void,
): Promise<HandoffEvidenceFileDraft[] | null> {
  const loaded: HandoffEvidenceFileDraft[] = [];
  for (const file of files) {
    if (!isStillCurrent()) return null;
    if (file.size > 10 * 1024 * 1024) {
      onNotify(`证据文件 ${file.name} 超过 Web 单文件 10MB 限制，大文件请使用 tekon handoff submit`);
      continue;
    }
    const buf = await file.arrayBuffer();
    if (!isStillCurrent()) return null;
    const bytes = new Uint8Array(buf);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i]!);
    }
    loaded.push({
      title: file.name,
      filename: file.name,
      mimeType: file.type || 'application/octet-stream',
      base64: btoa(binary),
      sizeBytes: file.size,
    });
  }
  return isStillCurrent() ? loaded : null;
}

function WorkbenchViewSwitch({
  active,
  onSelect,
}: {
  active: WorkbenchView;
  onSelect: (view: WorkbenchView) => void;
}) {
  const tabs: Array<[WorkbenchView, string]> = [
    ['console', '主控台'],
    ['nodes', '节点状态'],
    ['delivery', '交付审阅'],
  ];
  return (
    <div className="wb-view-switch" role="tablist" aria-label="工作台视图" data-testid="workbench-view-switch">
      {tabs.map(([view, label]) => (
        <button
          key={view}
          type="button"
          role="tab"
          aria-selected={active === view}
          aria-controls={`workbench-view-${view}`}
          data-testid={`workbench-tab-${view}`}
          className={active === view ? 'active' : ''}
          onClick={() => onSelect(view)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export function WorkbenchPage() {
  const { runId: routeRunId, tab: routeSettingsTab } = useParams<{
    runId?: string;
    tab?: string;
  }>();
  const location = useLocation();
  const navigate = useNavigate();
  const { token } = useAuth();
  const workbenchView = useMemo(() => parseWorkbenchView(location.search), [location.search]);
  const selectWorkbenchView = useCallback((view: WorkbenchView) => {
    const base = routeRunId ? `/tasks/${encodeURIComponent(routeRunId)}` : '/';
    navigate(workbenchViewHref(base, view));
  }, [navigate, routeRunId]);

  const isSettingsRoute = location.pathname.startsWith('/settings');
  const settingsTab: SettingsTab =
    routeSettingsTab === 'roles'
      ? 'roles'
      : routeSettingsTab === 'agents' || routeSettingsTab === 'tools'
        ? 'agents'
        : routeSettingsTab === 'anywhere' || routeSettingsTab === 'tokens'
          ? 'anywhere'
          : routeSettingsTab === 'workers' || routeSettingsTab === 'ecosystem'
            ? 'workers'
            : 'workflows';
  const settingsInitialSubTab =
    routeSettingsTab === 'tools'
      ? 'tools'
      : routeSettingsTab === 'tokens'
        ? 'tokens'
        : routeSettingsTab === 'ecosystem'
          ? 'rbac'
          : undefined;

  // ── Viewport & Preferences ──
  const [isNarrow, setIsNarrow] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 900 : false,
  );
  const [prefs, setPrefs] = useState<WorkbenchPrefs>(() => ({
    ...DEFAULT_PREFS,
    theme: readInitialTheme(),
    contentWidth: readInitialWidth(),
    railMode: readInitialRail(),
  }));
  const [workspace, setWorkspace] = useState<{ name: string; path: string }>({
    name: 'workspace',
    path: '',
  });
  const [contextEpoch, setContextEpoch] = useState(0);
  const [hubProjects, setHubProjects] = useState<HubProjectItem[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() => {
    try {
      const saved = localStorage.getItem('tekon.workbench.projectId');
      if (saved) {
        setRpcProjectId(saved);
        return saved;
      }
    } catch {
      // ignore
    }
    return null;
  });
  const [diffOpen, setDiffOpen] = useState(false);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [inboxItems, setInboxItems] = useState<NeedsYouInboxItem[]>([]);
  const [inboxPartialErrors, setInboxPartialErrors] = useState(0);
  const [inboxLoading, setInboxLoading] = useState(false);
  const inboxReqSeqRef = useRef(0);
  const [sessionRefreshKey, setSessionRefreshKey] = useState(0);

  // ── Catalog & Tasks ──
  const [agentsSnapshot, setAgentsSnapshot] = useState<AgentSnapshot | null>(null);
  const [roles, setRoles] = useState<RoleRecord[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowRecord[]>([]);
  const [tasks, setTasks] = useState<TaskListItem[]>([]);
  const [taskFilter, setTaskFilter] = useState<'all' | 'running' | 'attention' | 'done'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeTask, setActiveTask] = useState<TaskDetail | null>(null);
  const [loadingTask, setLoadingTask] = useState(false);
  const [taskLoadError, setTaskLoadError] = useState<string | null>(null);
  const [liveTraceByNode, setLiveTraceByNode] = useState<Record<string, string[]>>({});
  const routeRunIdRef = useRef<string | null>(routeRunId ?? null);
  routeRunIdRef.current = routeRunId ?? null;
  const activeTaskRef = useRef<TaskDetail | null>(activeTask);
  activeTaskRef.current = activeTask;
  const activeHandoffRequestIdRef = useRef<string | null>(null);
  // R3-08 + R6-04: Monotonic identity/project generation guards covering ALL async reads & mutations!
  const authContextGenRef = useRef(0);
  const authTokenGenRef = useRef(0);
  const catalogReqSeqRef = useRef(0);
  const projectsReqSeqRef = useRef(0);
  const prefsReqSeqRef = useRef(0);
  const agentRefreshSeqRef = useRef(0);

  // Only expose detail & actions when loaded task strictly matches current route runId
  const currentTask =
    routeRunId && activeTask && activeTask.runId === routeRunId
      ? activeTask
      : null;
  const activeHandoffRequestId = currentTask?.activeHandoff?.task.requestId ?? null;
  activeHandoffRequestIdRef.current = activeHandoffRequestId;

  // ── UI Overlays & Drawers ──
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<'docs' | 'ctx' | null>(null);
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [selectedCtxNodeId, setSelectedCtxNodeId] = useState<string | null>(null);
  const [topRailExpanded, setTopRailExpanded] = useState(false);
  const [rightRailSlim, setRightRailSlim] = useState(false);
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── New Task Hero Composer State ──
  const [heroPrompt, setHeroPrompt] = useState('');
  const [heroSelection, setHeroSelection] = useState<string>('deep-research');
  const [heroAttachments, setHeroAttachments] = useState<
    Array<{ name: string; content: string; sizeBytes: number }>
  >([]);
  const [creatingTask, setCreatingTask] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // ── In-Task Composer / Rework / Retry / Blueprint Draft State ──
  const [composerText, setComposerText] = useState('');
  const [composerError, setComposerError] = useState<string | null>(null);
  const [followUpRoleId, setFollowUpRoleId] = useState<string>('');
  const [sendingComposer, setSendingComposer] = useState(false);
  const [reworkOpenNodeId, setReworkOpenNodeId] = useState<string | null>(null);
  const [reworkTargetId, setReworkTargetId] = useState<string>('');
  const [reworkNote, setReworkNote] = useState('');
  const [retryOverrides, setRetryOverrides] = useState<
    Record<string, { driver: string; model: string; effort: string }>
  >({});
  // R6-01: Unified blueprint draft state binding (runId, baseVersion, nodes) together!
  const [bpDraftState, setBpDraftState] = useState<BlueprintDraftState | null>(null);
  const bpDraft =
    bpDraftState && currentTask && bpDraftState.runId === currentTask.runId
      ? bpDraftState.nodes
      : null;
  const setBpDraft = useCallback(
    (updater: (prev: BlueprintNode[] | null) => BlueprintNode[] | null) => {
      setBpDraftState((prev) => {
        const runId = prev?.runId ?? activeTaskRef.current?.runId;
        if (!runId) return null;
        const nextNodes = updater(prev && prev.runId === runId ? prev.nodes : null);
        if (!nextNodes) return null;
        return {
          runId,
          baseVersion:
            prev && prev.runId === runId
              ? prev.baseVersion
              : (activeTaskRef.current?.decisionVersion ?? 0),
          nodes: nextNodes,
        };
      });
    },
    [],
  );
  const [bpReplanHint, setBpReplanHint] = useState('');
  const [questionDrafts, setQuestionDrafts] = useState<
    Record<string, { text: string; option?: string; manualEdited?: boolean }>
  >({});
  const [bpSaveName, setBpSaveName] = useState('');
  const [bpSaveOpen, setBpSaveOpen] = useState(false);
  const [busyControl, setBusyControl] = useState(false);
  const [budgetAckUnknownTokens, setBudgetAckUnknownTokens] = useState(false);
  const [budgetAckUnknownCost, setBudgetAckUnknownCost] = useState(false);
  const [budgetFanoutInput, setBudgetFanoutInput] = useState<string>('');
  const budgetResetRunId = activeTask?.runId ?? null;
  const budgetResetFactVer = activeTask?.budget?.budgetFactVersion ?? 0;
  useEffect(() => {
    // Reset explicit unknown-consumption acknowledgments whenever Run or budgetFactVersion changes! (MF-09)
    setBudgetAckUnknownTokens(false);
    setBudgetAckUnknownCost(false);
    setBudgetFanoutInput('');
  }, [budgetResetRunId, budgetResetFactVer]);

  // ── P1-A External Handoff Form State ──
  const [handoffSummary, setHandoffSummary] = useState('');
  const [handoffDocBody, setHandoffDocBody] = useState('');
  const [handoffExecutor, setHandoffExecutor] = useState('chatgpt-desktop');
  const [handoffRejectReason, setHandoffRejectReason] = useState('');
  const [handoffRejectOpen, setHandoffRejectOpen] = useState(false);
  const [handoffEvidenceFiles, setHandoffEvidenceFiles] = useState<
    Array<{ title: string; filename: string; mimeType: string; base64: string; sizeBytes: number }>
  >([]);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 3200);
  }, []);

  // Apply theme to documentElement
  useEffect(() => {
    document.documentElement.dataset.theme = prefs.theme;
    try {
      localStorage.setItem(STORAGE_THEME_KEY, prefs.theme);
      localStorage.setItem(STORAGE_WIDTH_KEY, prefs.contentWidth);
      localStorage.setItem(STORAGE_RAIL_KEY, prefs.railMode);
    } catch {
      // ignore
    }
  }, [prefs.theme, prefs.contentWidth, prefs.railMode]);

  // Listen to viewport resize for <= 900px responsive rules
  useEffect(() => {
    let prevNarrow = window.innerWidth <= 900;
    const onResize = () => {
      const narrow = window.innerWidth <= 900;
      setIsNarrow(narrow);
      if (narrow !== prevNarrow) {
        setSidebarOpen(false);
        prevNarrow = narrow;
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Esc key hierarchical close
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (cancelConfirmOpen) {
        setCancelConfirmOpen(false);
        return;
      }
      if (drawerTab !== null) {
        setDrawerTab(null);
        return;
      }
      if (sidebarOpen) {
        setSidebarOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cancelConfirmOpen, drawerTab, sidebarOpen]);

  // ── Data Loaders ──
  const loadCatalog = useCallback(async () => {
    const gen = authContextGenRef.current;
    const seq = ++catalogReqSeqRef.current;
    try {
      const [prefRes, agentRes, roleRes, wfRes] = await Promise.all([
        rpc.call('prefs.get'),
        rpc.call('agent.list'),
        rpc.call('role.listDetailed', {}),
        rpc.call('workflow.listDetailed', {}),
      ]);
      // R6-04: Drop stale catalog responses after project/identity switch!
      if (gen !== authContextGenRef.current || seq !== catalogReqSeqRef.current) return;
      setWorkspace(prefRes.workspace);
      setPrefs(prefRes.prefs);
      setAgentsSnapshot(agentRes);
      setRoles(roleRes.roles);
      setWorkflows(wfRes.workflows);
      setHeroSelection((prev) => {
        if (prev === '__dynamic__') return prev;
        if (wfRes.workflows.some((w) => w.id === prev)) return prev;
        return wfRes.workflows[0]?.id ?? '__dynamic__';
      });
    } catch (err) {
      if (gen === authContextGenRef.current && seq === catalogReqSeqRef.current) {
        notify(err instanceof Error ? err.message : '加载配置失败');
      }
    }
  }, [notify]);

  const taskListReqSeqRef = useRef(0);
  const refreshTaskList = useCallback(async () => {
    const seq = ++taskListReqSeqRef.current;
    try {
      const res = await rpc.call('task.list', {
        filter: taskFilter,
        q: searchQuery.trim() || undefined,
      });
      if (seq !== taskListReqSeqRef.current) return;
      setWorkspace(res.workspace);
      setTasks(res.tasks);
    } catch {
      if (seq === taskListReqSeqRef.current) {
        setTasks([]);
      }
    }
  }, [taskFilter, searchQuery]);

  const activeTaskReqSeqRef = useRef(0);
  const refreshActiveTask = useCallback(async (runId: string) => {
    const seq = ++activeTaskReqSeqRef.current;
    try {
      const res = await rpc.call('task.get', { runId });
      if (seq !== activeTaskReqSeqRef.current || routeRunIdRef.current !== runId) {
        return;
      }
      setTaskLoadError(null);
      setLoadingTask(false);
      setActiveTask(res.task);
      setFollowUpRoleId((prev) => prev || res.task.lastRoleId || res.task.nodes[res.task.nodes.length - 1]?.role || '');
      // R6-01: Clear stale draft during `planning` and atomically hydrate new blueprint upon entering `review`!
      setBpDraftState((prev) => reconcileBlueprintDraft(prev, res.task));
    } catch (err) {
      if (seq === activeTaskReqSeqRef.current && routeRunIdRef.current === runId) {
        const msg = err instanceof Error ? err.message : '加载任务详情失败';
        setLoadingTask(false);
        setActiveTask((prev) => (prev?.runId === runId ? prev : null));
        setTaskLoadError(msg);
        notify(msg);
      }
    }
  }, [notify]);

  const refreshTaskListRef = useRef(refreshTaskList);
  refreshTaskListRef.current = refreshTaskList;
  const refreshActiveTaskRef = useRef(refreshActiveTask);
  refreshActiveTaskRef.current = refreshActiveTask;

  function refreshAfterWorkerChange() {
    void refreshTaskListRef.current();
    if (routeRunIdRef.current) void refreshActiveTaskRef.current(routeRunIdRef.current);
  }

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const loadHubProjects = useCallback(async () => {
    const tokenGen = authTokenGenRef.current;
    const seq = ++projectsReqSeqRef.current;
    try {
      const res = await rpc.call('hub.listProjects', { refresh: false });
      // R6-04: Drop stale project lists from an older identity before touching global rpcProjectId!
      if (tokenGen !== authTokenGenRef.current || seq !== projectsReqSeqRef.current) return;
      setHubProjects(res.projects);
      setActiveProjectId((prev) => {
        const next =
          prev && res.projects.some((p) => p.id === prev)
            ? prev
            : res.defaultProjectId;
        setRpcProjectId(next);
        return next;
      });
    } catch {
      // Single-repo fallback if hub.listProjects unavailable
    }
  }, []);

  const handleSelectProject = useCallback(
    (projectId: string) => {
      setActiveProjectId(projectId);
      setRpcProjectId(projectId);
      try {
        localStorage.setItem('tekon.workbench.projectId', projectId);
      } catch {
        // ignore
      }
      setActiveTask(null);
      setDiffOpen(false);
      navigate('/');
    },
    [navigate],
  );

  const refreshInbox = useCallback(async () => {
    const seq = ++inboxReqSeqRef.current;
    setInboxLoading(true);
    try {
      const res = await rpc.call('inbox.list');
      if (seq !== inboxReqSeqRef.current) return;
      setInboxItems(res.items);
      setInboxPartialErrors(res.partialErrors ?? 0);
    } catch {
      if (seq === inboxReqSeqRef.current) {
        setInboxItems([]);
        setInboxPartialErrors(1);
      }
    } finally {
      if (seq === inboxReqSeqRef.current) {
        setInboxLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    // SF-B7 + R6-04: Advance token generation & clear previous principal's inbox/projects immediately on token change
    authTokenGenRef.current += 1;
    projectsReqSeqRef.current += 1;
    setHubProjects([]);
    setInboxItems([]);
    setInboxPartialErrors(0);
    void loadHubProjects();
    void refreshInbox();
    // SF-B9: Surface any pairing failure message captured during startup
    try {
      const pairErr = sessionStorage.getItem('tekon.pairError');
      if (pairErr) {
        sessionStorage.removeItem('tekon.pairError');
        notify(pairErr);
      }
    } catch {
      // ignore
    }
    return () => {
      authTokenGenRef.current += 1;
    };
  }, [loadHubProjects, refreshInbox, token, notify]);

  // Support IM and Web Push links while keeping the selected workbench view.
  useEffect(() => {
    const deepLink = resolveWorkbenchDeepLink(location.search);
    const deepProject = deepLink.projectId;
    if (!deepProject && !deepLink.taskPath) return;
    if (deepProject && deepProject !== activeProjectId) {
      setActiveProjectId(deepProject);
      setRpcProjectId(deepProject);
      try {
        localStorage.setItem('tekon.workbench.projectId', deepProject);
      } catch {
        // ignore
      }
    }
    if (deepLink.taskPath && location.pathname !== deepLink.taskPath.split('?')[0]) {
      navigate(deepLink.taskPath, { replace: true });
    }
  }, [location.search, location.pathname, activeProjectId, navigate]);

  // R4-05 + R6-04 + R7-01 + R7-02: Dedicated identity/project effect — FIRST invalidate old context
  // & clear ALL previous catalog / sensitive draft / handoff evidence state, THEN trigger fresh loadCatalog()!
  useEffect(() => {
    authContextGenRef.current += 1;
    catalogReqSeqRef.current += 1;
    prefsReqSeqRef.current += 1;
    agentRefreshSeqRef.current += 1;
    setBusyControl(false);
    setSendingComposer(false);
    setCreatingTask(false);
    setContextEpoch((n) => n + 1);
    setWorkspace({ name: 'workspace', path: '' });
    setAgentsSnapshot(null);
    setRoles([]);
    setWorkflows([]);
    setTasks([]);
    setActiveTask(null);
    setHeroPrompt('');
    setHeroAttachments([]);
    setComposerText('');
    setComposerError(null);
    setReworkOpenNodeId(null);
    setReworkNote('');
    setBpDraftState(null);
    setBpReplanHint('');
    setBpSaveName('');
    setBpSaveOpen(false);
    setHandoffSummary('');
    setHandoffDocBody('');
    setHandoffExecutor('chatgpt-desktop');
    setHandoffEvidenceFiles([]);
    setHandoffRejectReason('');
    setHandoffRejectOpen(false);
    // R7-01: Fire loadCatalog() strictly AFTER incrementing authContextGenRef so initial & switched loads succeed!
    void loadCatalog();
    return () => {
      authContextGenRef.current += 1;
    };
  }, [loadCatalog, token, activeProjectId]);

  useEffect(() => {
    taskListReqSeqRef.current += 1;
    void refreshTaskList();
  }, [refreshTaskList, token, activeProjectId]);

  // R7-02: Clear handoff draft & evidence attachments whenever active handoff request changes
  useEffect(() => {
    setHandoffSummary('');
    setHandoffDocBody('');
    setHandoffExecutor('chatgpt-desktop');
    setHandoffEvidenceFiles([]);
    setHandoffRejectReason('');
    setHandoffRejectOpen(false);
  }, [activeHandoffRequestId]);

  useEffect(() => {
    activeTaskReqSeqRef.current += 1;
    setCancelConfirmOpen(false);
    setReworkOpenNodeId(null);
    setReworkNote('');
    setLiveTraceByNode({});
    setBpDraftState(null);
    setBpSaveOpen(false);
    setBpReplanHint('');
    setBpSaveName('');
    setHandoffSummary('');
    setHandoffDocBody('');
    setHandoffExecutor('chatgpt-desktop');
    setHandoffEvidenceFiles([]);
    setHandoffRejectReason('');
    setHandoffRejectOpen(false);
    setFollowUpRoleId('');
    setComposerText('');
    setComposerError(null);
    setSelectedDocId(null);
    setSelectedCtxNodeId(null);
    setRetryOverrides({});
    setTaskLoadError(null);
    if (!routeRunId) {
      setLoadingTask(false);
      setActiveTask(null);
      setDrawerTab(null);
      return;
    }
    setActiveTask(null);
    setLoadingTask(true);
    void refreshActiveTask(routeRunId);
  }, [routeRunId, refreshActiveTask, token, activeProjectId]);

  // Keep retry override defaults synchronized with failed nodes
  useEffect(() => {
    if (!currentTask) return;
    setRetryOverrides((prev) => {
      const next = { ...prev };
      for (const n of currentTask.nodes) {
        if (n.status === 'failed' && !next[n.id]) {
          next[n.id] = {
            driver: n.driver,
            model: n.model,
            effort: n.effort,
          };
        }
      }
      return next;
    });
  }, [currentTask]);

  // Live SSE + safety polling strictly while task is actively running/pending
  const isTaskActive =
    Boolean(currentTask) &&
    (currentTask!.status === 'running' || currentTask!.status === 'pending');

  useEffect(() => {
    if (!currentTask?.runId || !currentTask.sessionId || !isTaskActive) return;
    const runId = currentTask.runId;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (routeRunIdRef.current === runId) {
          void refreshActiveTaskRef.current(runId);
        }
        void refreshTaskListRef.current();
      }, 120);
    };

    const stream = openSessionStream({
      sessionId: currentTask.sessionId,
      token,
      onEvent(ev) {
        if (routeRunIdRef.current !== runId) return;
        const payload = (ev as unknown as { payload?: Record<string, unknown> }).payload;
        if (ev.type === 'node/progress' && payload) {
          const nodeId = typeof payload.nodeId === 'string' ? payload.nodeId : '';
          const text =
            typeof payload.line === 'string'
              ? payload.line
              : typeof payload.text === 'string'
                ? payload.text
                : '';
          if (nodeId && text) {
            setLiveTraceByNode((prev) => {
              const cur = prev[nodeId] ?? [];
              if (cur[cur.length - 1] === text) return prev;
              return { ...prev, [nodeId]: [...cur.slice(-39), text] };
            });
          }
          return;
        }
        if (
          ev.type.startsWith('node/') ||
          ev.type.startsWith('workflow/') ||
          ev.type.startsWith('artifact/') ||
          ev.type.startsWith('doc/') ||
          ev.type.startsWith('checkpoint/') ||
          ev.type.startsWith('blueprint/') ||
          ev.type.startsWith('context/') ||
          ev.type.startsWith('followup/')
        ) {
          scheduleRefresh();
        }
      },
      onTruncated() {
        scheduleRefresh();
      },
      onStateChange() {
        // non-blocking
      },
    });
    const timer = setInterval(() => {
      if (routeRunIdRef.current === runId) {
        void refreshActiveTaskRef.current(runId);
      }
      void refreshTaskListRef.current();
    }, 1500);
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      stream.close();
      clearInterval(timer);
    };
  }, [currentTask?.runId, currentTask?.sessionId, isTaskActive, token]);

  // ── Preference Mutators ──
  const handleUpdatePrefs = useCallback(
    async (patch: Partial<WorkbenchPrefs>) => {
      const gen = authContextGenRef.current;
      const seq = ++prefsReqSeqRef.current;
      // Optimistically update local state so form drafts & width/theme switch instantly
      setPrefs((prev) => ({ ...prev, ...patch }));
      try {
        const res = await rpc.call('prefs.update', patch);
        if (gen !== authContextGenRef.current || seq !== prefsReqSeqRef.current) return;
        setPrefs(res.prefs);
      } catch (err) {
        if (gen === authContextGenRef.current && seq === prefsReqSeqRef.current) {
          notify(err instanceof Error ? err.message : '保存偏好失败');
        }
      }
    },
    [notify],
  );

  const handleRefreshAgents = useCallback(async () => {
    const gen = authContextGenRef.current;
    const seq = ++agentRefreshSeqRef.current;
    const res = await rpc.call('agent.refresh');
    if (gen !== authContextGenRef.current || seq !== agentRefreshSeqRef.current) return;
    setAgentsSnapshot(res);
  }, []);

  // ── Narrow Drawer Mutual Exclusion Helpers ──
  function toggleSidebar() {
    setSidebarOpen((prev) => {
      const next = !prev;
      if (next && isNarrow) setDrawerTab(null);
      return next;
    });
  }

  function openInspector(tab: 'docs' | 'ctx', opts?: { docId?: string; nodeId?: string }) {
    if (opts?.docId) setSelectedDocId(opts.docId);
    if (opts?.nodeId) setSelectedCtxNodeId(opts.nodeId);
    if (isNarrow) setSidebarOpen(false);
    setDrawerTab((prev) => (prev === tab && !opts?.docId && !opts?.nodeId ? null : tab));
  }

  // ── Preflight Check for Hero Composer ──
  const agentMap = useMemo(
    () => new Map((agentsSnapshot?.agents ?? []).map((a) => [a.id, a])),
    [agentsSnapshot],
  );
  const roleMap = useMemo(() => new Map(roles.map((r) => [r.id, r])), [roles]);

  const preflightBlockers = useMemo(
    () =>
      computePreflightBlockers({
        agentsSnapshot,
        heroSelection,
        workflows,
        defaultOrchestrator: prefs.defaultOrchestrator,
        roles,
      }),
    [agentsSnapshot, heroSelection, workflows, prefs.defaultOrchestrator, roles],
  );

  // ── Hero Attachment Upload ──
  async function handleFileSelect(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;
    // R6-04: Capture identity/project generation before async `file.text()` reads!
    const gen = authContextGenRef.current;
    const loaded: Array<{ name: string; content: string; sizeBytes: number }> = [];
    for (const file of files) {
      if (loaded.length >= 5) {
        notify('最多支持上传 5 个参考附件');
        break;
      }
      if (file.size > 256 * 1024) {
        notify(`附件 ${file.name} 超过 256KB 限制`);
        continue;
      }
      const content = await file.text();
      if (gen !== authContextGenRef.current) return;
      loaded.push({ name: file.name, content, sizeBytes: file.size });
    }
    if (gen !== authContextGenRef.current || loaded.length === 0) return;
    setHeroAttachments((prev) => {
      const merged = [...prev, ...loaded];
      if (merged.length > 5) {
        notify('最多支持上传 5 个参考附件');
        return merged.slice(0, 5);
      }
      return merged;
    });
  }

  // ── Create Task ──
  async function handleCreateTask() {
    const prompt = heroPrompt.trim();
    if (!prompt || creatingTask) return;
    if (preflightBlockers.length > 0) {
      notify(
        `前置检查未通过：${preflightBlockers
          .map((b) => (b.reason ? `${b.roleId}（${b.reason}）` : b.driver))
          .join(', ')}`,
      );
      return;
    }
    const gen = authContextGenRef.current;
    setCreatingTask(true);
    try {
      const mode = heroSelection === '__dynamic__' ? 'dynamic' : 'static';
      const res = await rpc.call('task.create', {
        mode,
        templateId: mode === 'static' ? heroSelection : undefined,
        prompt,
        attachments: heroAttachments.map((a) => ({ name: a.name, content: a.content })),
      });
      if (gen !== authContextGenRef.current) return;
      setHeroPrompt('');
      setHeroAttachments([]);
      setActiveTask(res.task);
      await refreshTaskList();
      // R5-05: Re-check identity/project generation AFTER refreshTaskList before navigating!
      if (gen !== authContextGenRef.current) return;
      navigate(`/tasks/${res.runId}`);
    } catch (err) {
      if (gen === authContextGenRef.current) {
        notify(err instanceof Error ? err.message : '发起任务失败');
      }
    } finally {
      if (gen === authContextGenRef.current) setCreatingTask(false);
    }
  }

  function handleHeroKeyDown(e: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleCreateTask();
    }
  }

  // ── Task Controls (strictly bound to currentTask + auth/project generation R3-08) ──
  async function handlePause() {
    if (!currentTask || busyControl) return;
    const targetRunId = currentTask.runId;
    const gen = authContextGenRef.current;
    setBusyControl(true);
    try {
      const res = await rpc.call('task.pause', { runId: targetRunId });
      if (gen !== authContextGenRef.current) return;
      if (routeRunIdRef.current === targetRunId) setActiveTask(res.task);
      await refreshTaskList();
      notify('已暂停任务');
    } catch (err) {
      if (gen === authContextGenRef.current) notify(err instanceof Error ? err.message : '暂停失败');
    } finally {
      if (gen === authContextGenRef.current) setBusyControl(false);
    }
  }

  async function handleResume() {
    if (!currentTask || busyControl) return;
    const targetRunId = currentTask.runId;
    const gen = authContextGenRef.current;
    setBusyControl(true);
    try {
      const resumeMode =
        currentTask.pauseReason === 'budget_exceeded'
          ? ('budget' as const)
          : currentTask.pauseReason === 'user_pause'
            ? ('user_pause' as const)
            : ('auto' as const);
      const res = await rpc.call('task.resume', {
        runId: targetRunId,
        expectedDecisionVersion: currentTask.decisionVersion,
        resumeMode,
      });
      if (gen !== authContextGenRef.current) return;
      if (routeRunIdRef.current === targetRunId) setActiveTask(res.task);
      await refreshTaskList();
      notify('已恢复任务执行');
    } catch (err) {
      if (gen === authContextGenRef.current) notify(err instanceof Error ? err.message : '恢复失败');
    } finally {
      if (gen === authContextGenRef.current) setBusyControl(false);
    }
  }

  async function handleConfirmCancel() {
    if (!currentTask || busyControl) return;
    const targetRunId = currentTask.runId;
    const gen = authContextGenRef.current;
    setBusyControl(true);
    try {
      const res = await rpc.call('task.cancel', { runId: targetRunId });
      if (gen !== authContextGenRef.current) return;
      if (routeRunIdRef.current === targetRunId) {
        setActiveTask(res.task);
        setCancelConfirmOpen(false);
      }
      await refreshTaskList();
      notify('任务已终止');
    } catch (err) {
      if (gen === authContextGenRef.current) notify(err instanceof Error ? err.message : '终止失败');
    } finally {
      if (gen === authContextGenRef.current) setBusyControl(false);
    }
  }

  async function handleApproveCheckpoint() {
    if (!currentTask || busyControl) return;
    const targetRunId = currentTask.runId;
    const gen = authContextGenRef.current;
    setBusyControl(true);
    try {
      const res = await rpc.call('task.approveCheckpoint', {
        runId: targetRunId,
        expectedDecisionVersion: currentTask.decisionVersion,
        expectedNodeId: currentTask.currentNodeId ?? undefined,
      });
      if (gen !== authContextGenRef.current) return;
      if (routeRunIdRef.current === targetRunId) {
        setActiveTask(res.task);
        setReworkOpenNodeId(null);
      }
      await refreshTaskList();
      notify('已确认，继续下一节点');
    } catch (err) {
      if (gen === authContextGenRef.current) notify(err instanceof Error ? err.message : '确认失败');
    } finally {
      if (gen === authContextGenRef.current) setBusyControl(false);
    }
  }

  async function handleHandoffEvidenceSelect(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;
    // R7-02: Bind async evidence reads strictly to (authContextGen, runId, handoffRequestId)!
    const gen = authContextGenRef.current;
    const targetRunId = routeRunIdRef.current;
    const targetRequestId = activeHandoffRequestIdRef.current;
    const isStillCurrent = () =>
      gen === authContextGenRef.current &&
      routeRunIdRef.current === targetRunId &&
      activeHandoffRequestIdRef.current === targetRequestId;
    const loaded = await readHandoffEvidenceGuarded(files, isStillCurrent, notify);
    if (!loaded || loaded.length === 0 || !isStillCurrent()) {
      return;
    }
    setHandoffEvidenceFiles((prev) => {
      const next = [...prev];
      let totalBytes = next.reduce((sum, f) => sum + f.sizeBytes, 0);
      for (const item of loaded) {
        if (totalBytes + item.sizeBytes > 12 * 1024 * 1024) {
          notify('Web 单次证据总大小上限为 12MB，更大文件请使用 tekon handoff submit');
          break;
        }
        totalBytes += item.sizeBytes;
        next.push(item);
      }
      return next;
    });
  }

  async function handleSubmitHandoff() {
    if (!currentTask?.activeHandoff || !handoffSummary.trim() || busyControl) return;
    const targetRunId = currentTask.runId;
    const offer = currentTask.activeHandoff;
    if (!offer.handoffToken) {
      notify('当前任务缺少本地交接令牌，请使用 CLI 回传');
      return;
    }
    const gen = authContextGenRef.current;
    setBusyControl(true);
    try {
      const res = await rpc.call('handoff.submit', {
        runId: targetRunId,
        requestId: offer.task.requestId,
        handoffToken: offer.handoffToken,
        summary: handoffSummary.trim(),
        documentContent: handoffDocBody.trim() || undefined,
        executorIdentity: handoffExecutor.trim() || 'chatgpt-desktop',
        evidenceFiles: handoffEvidenceFiles.map((f) => ({
          title: f.title,
          filename: f.filename,
          mimeType: f.mimeType,
          base64: f.base64,
        })),
      });
      if (gen !== authContextGenRef.current) return;
      if (routeRunIdRef.current === targetRunId) {
        setActiveTask(res.task);
        setHandoffSummary('');
        setHandoffDocBody('');
        setHandoffEvidenceFiles([]);
        setHandoffRejectOpen(false);
      }
      await refreshTaskList();
      notify('外部交接结果已校验并入库，继续执行');
    } catch (err) {
      if (gen === authContextGenRef.current) notify(err instanceof Error ? err.message : '回传失败');
    } finally {
      if (gen === authContextGenRef.current) setBusyControl(false);
    }
  }

  async function handleRejectHandoff() {
    if (!currentTask?.activeHandoff || !handoffRejectReason.trim() || busyControl) return;
    const targetRunId = currentTask.runId;
    const gen = authContextGenRef.current;
    setBusyControl(true);
    try {
      const res = await rpc.call('handoff.reject', {
        runId: targetRunId,
        requestId: currentTask.activeHandoff.task.requestId,
        reason: handoffRejectReason.trim(),
      });
      if (gen !== authContextGenRef.current) return;
      if (routeRunIdRef.current === targetRunId) {
        setActiveTask(res.task);
        setHandoffRejectReason('');
        setHandoffRejectOpen(false);
      }
      await refreshTaskList();
      notify('已驳回外部交接任务');
    } catch (err) {
      if (gen === authContextGenRef.current) notify(err instanceof Error ? err.message : '驳回失败');
    } finally {
      if (gen === authContextGenRef.current) setBusyControl(false);
    }
  }

  async function handleReworkSubmit() {
    if (!currentTask || !reworkTargetId || !reworkNote.trim() || busyControl) return;
    const targetRunId = currentTask.runId;
    const gen = authContextGenRef.current;
    setBusyControl(true);
    try {
      const res = await rpc.call('task.reworkFromNode', {
        runId: targetRunId,
        targetNodeId: reworkTargetId,
        note: reworkNote.trim(),
      });
      if (gen !== authContextGenRef.current) return;
      if (routeRunIdRef.current === targetRunId) {
        setActiveTask(res.task);
        setReworkOpenNodeId(null);
        setReworkNote('');
      }
      await refreshTaskList();
      notify('已提交返工并重跑目标节点');
    } catch (err) {
      if (gen === authContextGenRef.current) notify(err instanceof Error ? err.message : '返工失败');
    } finally {
      if (gen === authContextGenRef.current) setBusyControl(false);
    }
  }

  async function handleRetryNode(nodeId: string) {
    if (!currentTask || busyControl) return;
    const targetRunId = currentTask.runId;
    const gen = authContextGenRef.current;
    setBusyControl(true);
    try {
      const ov = retryOverrides[nodeId];
      const res = await rpc.call('task.retryNode', {
        runId: targetRunId,
        nodeId,
        override: ov,
      });
      if (gen !== authContextGenRef.current) return;
      if (routeRunIdRef.current === targetRunId) setActiveTask(res.task);
      await refreshTaskList();
      notify('已重跑失败节点');
    } catch (err) {
      if (gen === authContextGenRef.current) notify(err instanceof Error ? err.message : '重试失败');
    } finally {
      if (gen === authContextGenRef.current) setBusyControl(false);
    }
  }

  async function handlePromoteHandoff(nodeId: string) {
    if (!currentTask || busyControl) return;
    const targetRunId = currentTask.runId;
    const gen = authContextGenRef.current;
    setBusyControl(true);
    try {
      const res = await rpc.call('doc.promoteFromHandoff', {
        runId: targetRunId,
        nodeId,
      });
      if (gen !== authContextGenRef.current) return;
      if (routeRunIdRef.current === targetRunId) {
        await refreshActiveTask(targetRunId);
        openInspector('docs', { docId: res.document.id });
      }
      notify(`已将节点结论提升为固化文档「${res.document.title}」`);
    } catch (err) {
      if (gen === authContextGenRef.current) notify(err instanceof Error ? err.message : '固化失败');
    } finally {
      if (gen === authContextGenRef.current) setBusyControl(false);
    }
  }

  async function handleTaskComposerSend() {
    if (!currentTask || !composerText.trim() || sendingComposer) return;
    const targetRunId = currentTask.runId;
    const isFollowUp = currentTask.status === 'passed';
    const textToSend = composerText.trim();
    const explicitFollowUp = /^(?:追问:|继续问:|follow-up:)\s*/iu.test(textToSend);
    const gen = authContextGenRef.current;
    setSendingComposer(true);
    setComposerError(null);
    try {
      if (isFollowUp && explicitFollowUp && followUpRoleId) {
        const res = await rpc.call('task.followUp', {
          runId: targetRunId,
          roleId: followUpRoleId,
          prompt: textToSend.replace(/^(?:追问:|继续问:|follow-up:)\s*/iu, ''),
        });
        if (gen !== authContextGenRef.current) return;
        if (routeRunIdRef.current === targetRunId) {
          setActiveTask(res.task);
          setComposerText('');
        }
      } else {
        const res = await rpc.call('orchestratorSession.sendMessage', {
          projectId: activeProjectId ?? undefined,
          runId: targetRunId,
          text: textToSend,
          mode: orchestratorComposerMode(textToSend),
          expectedDecisionVersion: currentTask.decisionVersion,
        });
        if (gen !== authContextGenRef.current) return;
        setSessionRefreshKey((value) => value + 1);
        const linkedRunId = res.linkedTask?.runId ?? res.session.activeRunId;
        if (linkedRunId && linkedRunId !== targetRunId) {
          setComposerText('');
          navigate(`/tasks/${encodeURIComponent(linkedRunId)}`);
          await refreshTaskList();
          return;
        }
        if (routeRunIdRef.current === targetRunId) {
          if (res.linkedTask) {
            await refreshActiveTask(res.linkedTask.runId);
          } else {
            await refreshActiveTask(targetRunId);
          }
          setComposerText('');
        }
        await refreshTaskList();
      }
    } catch (err) {
      if (gen === authContextGenRef.current) {
        const msg = err instanceof Error ? err.message : '发送失败';
        if (routeRunIdRef.current === targetRunId) {
          setComposerError(msg);
        }
        notify(msg);
      }
    } finally {
      if (gen === authContextGenRef.current) setSendingComposer(false);
    }
  }

  // ── Dynamic Blueprint Actions (R3-02 + R4-01 + R6-01: strict reviewed base-version CAS on edit & confirm!) ──
  async function handleConfirmBlueprint() {
    if (!currentTask || !bpDraft || !bpDraftState || bpDraftState.runId !== currentTask.runId || busyControl) return;
    const targetRunId = currentTask.runId;
    const reviewedVersion = bpDraftState.baseVersion;
    const nodesSnapshot = bpDraftState.nodes;
    const gen = authContextGenRef.current;
    setBusyControl(true);
    try {
      const saved = await rpc.call('task.updateBlueprint', {
        runId: targetRunId,
        nodes: nodesSnapshot,
        expectedDecisionVersion: reviewedVersion,
      });
      if (gen !== authContextGenRef.current) return;
      if (routeRunIdRef.current === targetRunId) {
        setBpDraftState({
          runId: targetRunId,
          baseVersion: saved.task.decisionVersion,
          nodes: nodesSnapshot,
        });
      }
      const res = await rpc.call('task.confirmBlueprint', {
        runId: targetRunId,
        expectedDecisionVersion: saved.task.decisionVersion,
      });
      if (gen !== authContextGenRef.current) return;
      if (routeRunIdRef.current === targetRunId) {
        setActiveTask(res.task);
        setBpDraftState(null);
      }
      await refreshTaskList();
      notify('已确认计划，开始执行');
    } catch (err) {
      if (gen === authContextGenRef.current) {
        notify(err instanceof Error ? err.message : '确认计划失败');
      }
    } finally {
      if (gen === authContextGenRef.current) setBusyControl(false);
    }
  }

  async function handleReplanBlueprint() {
    if (!currentTask || busyControl) return;
    const targetRunId = currentTask.runId;
    const gen = authContextGenRef.current;
    setBusyControl(true);
    try {
      const res = await rpc.call('task.replanBlueprint', {
        runId: targetRunId,
        instruction: bpReplanHint.trim() || undefined,
      });
      if (gen !== authContextGenRef.current) return;
      if (routeRunIdRef.current === targetRunId) {
        setActiveTask(res.task);
        // R6-01: Clear old blueprint draft immediately on replan; only hydrate when the NEW blueprint reaches `review`!
        setBpDraftState(reconcileBlueprintDraft(null, res.task));
        setBpReplanHint('');
      }
      notify('已重新生成计划');
    } catch (err) {
      if (gen === authContextGenRef.current) {
        notify(err instanceof Error ? err.message : '重新规划失败');
      }
    } finally {
      if (gen === authContextGenRef.current) setBusyControl(false);
    }
  }

  async function handleSaveBlueprintAsTemplate() {
    if (!currentTask || !bpSaveName.trim() || busyControl) return;
    const targetRunId = currentTask.runId;
    const reviewedVersion =
      bpDraftState && bpDraftState.runId === targetRunId
        ? bpDraftState.baseVersion
        : currentTask.decisionVersion;
    const nodesSnapshot =
      bpDraftState && bpDraftState.runId === targetRunId ? bpDraftState.nodes : null;
    const gen = authContextGenRef.current;
    setBusyControl(true);
    try {
      let versionToSave = reviewedVersion;
      if (
        nodesSnapshot &&
        nodesSnapshot.length > 0 &&
        currentTask.status === 'paused' &&
        currentTask.pauseReason === 'blueprint_review'
      ) {
        const saved = await rpc.call('task.updateBlueprint', {
          runId: targetRunId,
          nodes: nodesSnapshot,
          expectedDecisionVersion: reviewedVersion,
        });
        if (gen !== authContextGenRef.current) return;
        versionToSave = saved.task.decisionVersion;
        if (routeRunIdRef.current === targetRunId) {
          setBpDraftState({
            runId: targetRunId,
            baseVersion: saved.task.decisionVersion,
            nodes: nodesSnapshot,
          });
          setActiveTask(saved.task);
        }
      }
      // R5-02: Bind saveAsTemplate strictly to the verified reviewed decisionVersion!
      const res = await rpc.call('task.saveAsTemplate', {
        runId: targetRunId,
        name: bpSaveName.trim(),
        expectedDecisionVersion: versionToSave,
      });
      if (gen !== authContextGenRef.current) return;
      if (routeRunIdRef.current === targetRunId) {
        setBpSaveOpen(false);
        setBpSaveName('');
      }
      await loadCatalog();
      notify(`已另存为模板「${res.name}」`);
    } catch (err) {
      if (gen === authContextGenRef.current) {
        notify(err instanceof Error ? err.message : '另存为模板失败');
      }
    } finally {
      if (gen === authContextGenRef.current) setBusyControl(false);
    }
  }

  async function handleFallbackStaticFromFailedPlan(templateId: string) {
    if (!currentTask || busyControl) return;
    const gen = authContextGenRef.current;
    setBusyControl(true);
    try {
      const res = await rpc.call('task.create', {
        mode: 'static',
        templateId,
        prompt: currentTask.prompt,
      });
      if (gen !== authContextGenRef.current) return;
      setActiveTask(res.task);
      await refreshTaskList();
      // R5-05: Re-check identity/project generation AFTER refreshTaskList before navigating!
      if (gen !== authContextGenRef.current) return;
      navigate(`/tasks/${res.runId}`);
      notify('已切换为静态模板重新启动任务');
    } catch (err) {
      if (gen === authContextGenRef.current) {
        notify(err instanceof Error ? err.message : '切换失败');
      }
    } finally {
      if (gen === authContextGenRef.current) setBusyControl(false);
    }
  }

  // ── Derived View Data ──
  const attentionCount = tasks.filter((t) => t.uiCategory === 'attention').length;
  const effectiveRailMode = isNarrow ? 'top' : prefs.railMode;

  const railSteps: RailStepItem[] = useMemo(() => {
    if (!currentTask) return [];
    const activeHandoff = currentTask.activeHandoff ?? null;
    const evidenceItems = currentTask.evidenceItems ?? [];
    return currentTask.nodes.map((n) => {
      const isActiveHandoffNode = activeHandoff?.task.nodeId === n.id;
      const hasExternalEvidence = evidenceItems.some((e) => e.nodeId === n.id);
      const display = resolveNodeExecutionDisplay({
        role: n.role,
        driver: n.driver,
        model: n.model,
        effort: n.effort,
        resolvedExecutionTarget: n.resolvedExecutionTarget,
        executionTarget: n.executionTarget,
        isActiveHandoffNode,
        activeHandoffTargetAgent: isActiveHandoffNode
          ? activeHandoff?.task.targetAgent
          : null,
        hasExternalEvidence,
      });
      return {
        id: n.id,
        name: n.name,
        role: n.role,
        driver: n.driver,
        model: n.model,
        effort: n.effort,
        executionTarget: display.target,
        resolvedExecutionTarget: n.resolvedExecutionTarget,
        state: mapNodeToRailState(n, currentTask),
        durationSec: n.durationMs ? `${(n.durationMs / 1000).toFixed(1)}s` : undefined,
        reuseAnchorOrder: n.reuseAnchorOrder,
      };
    });
  }, [currentTask]);

  function scrollToNode(nodeId: string) {
    const el = document.getElementById(`wb-node-${nodeId}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  const showBackdrop = isNarrow && (sidebarOpen || drawerTab !== null);

  return (
    <div
      className="wb-app"
      data-width={prefs.contentWidth}
      data-theme={prefs.theme}
    >
      {/* Narrow backdrop */}
      <div
        className={`wb-backdrop ${showBackdrop ? 'open' : ''}`}
        onClick={() => {
          setSidebarOpen(false);
          setDrawerTab(null);
        }}
      />

      {/* ── Left Sidebar ── */}
      <aside className={`wb-sidebar ${sidebarOpen ? 'open' : ''}`} aria-label="任务导航">
        <div className="wb-sb-head">
          <div className="wb-brand">
            <span className="wb-brand-mark" aria-hidden="true">T</span>
            <span className="wb-brand-name">Tekon</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              className="wb-sb-icon-btn wb-inbox-trigger"
              data-testid="inbox-open-btn"
              onClick={() => {
                setSidebarOpen(false);
                void refreshInbox();
                setInboxOpen(true);
              }}
              title="待我处理（跨项目收件箱）"
              aria-label="待我处理"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              </svg>
              {inboxItems.length > 0 ? (
                <span className="wb-inbox-badge" data-testid="inbox-badge-count">
                  {inboxItems.length}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              className="wb-sb-icon-btn"
              onClick={() => {
                setSidebarOpen(false);
                navigate('/');
              }}
              title="新建任务"
              aria-label="新建任务"
            >
              {WbIcons.plus}
            </button>
          </div>
        </div>

        <div className="wb-sb-controls">
          <div className="wb-sb-search">
            {WbIcons.search}
            <input
              type="search"
              placeholder="搜索…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="搜索任务"
            />
          </div>
          <div className="wb-sb-tabs" role="tablist" aria-label="任务状态筛选">
            {(
              [
                ['all', '全部'],
                ['running', '进行中'],
                ['attention', '待处理'],
                ['done', '已完成'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={taskFilter === key}
                className={`wb-sb-tab ${taskFilter === key ? 'active' : ''}`}
                onClick={() => setTaskFilter(key)}
              >
                {label}
                {key === 'attention' && attentionCount > 0 ? (
                  <span className="wb-dot-warn-xs" aria-hidden="true" />
                ) : null}
              </button>
            ))}
          </div>
        </div>

        <div className="wb-task-list" data-testid="task-list">
          {tasks.length === 0 ? (
            <div className="wb-sb-empty">暂无任务</div>
          ) : (
            tasks.map((t) => (
              <button
                key={t.runId}
                type="button"
                className={`wb-task-item ${!isSettingsRoute && routeRunId === t.runId ? 'active' : ''}`}
                onClick={() => {
                  setSidebarOpen(false);
                  navigate(`/tasks/${t.runId}`);
                }}
              >
                <div className="wb-ti-row1">
                  <span className={`wb-s-dot ${statusDotClass(t)}`} aria-hidden="true" />
                  <span className="wb-ti-title">{t.title}</span>
                </div>
                <div className="wb-ti-row2">
                  <span>{t.templateName}</span>
                  <span className="wb-mono">{t.progressLabel}</span>
                </div>
              </button>
            ))
          )}
        </div>

        <div className="wb-sb-foot">
          <ProjectSwitcher
            projects={hubProjects}
            activeProjectId={activeProjectId}
            workspaceFallbackName={workspace.name}
            workspaceFallbackPath={workspace.path}
            onSelectProject={handleSelectProject}
            onProjectsChanged={loadHubProjects}
            onNotify={notify}
          />
          <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
            <button
              type="button"
              className="wb-icon-btn wb-icon-btn-sm"
              onClick={() =>
                void handleUpdatePrefs({
                  theme: prefs.theme === 'dark' ? 'light' : 'dark',
                })
              }
              title={prefs.theme === 'dark' ? '切换浅色模式' : '切换深色模式'}
              aria-label={prefs.theme === 'dark' ? '切换浅色模式' : '切换深色模式'}
            >
              {prefs.theme === 'dark' ? WbIcons.sun : WbIcons.moon}
            </button>
            <button
              type="button"
              className={`wb-sb-settings-btn ${isSettingsRoute ? 'active' : ''}`}
              onClick={() => {
                setSidebarOpen(false);
                navigate('/settings/workflows');
              }}
            >
              {WbIcons.settings}
              <span>设置</span>
            </button>
          </div>
        </div>
      </aside>

      {/* ── Main Column ── */}
      <main className="wb-main" key={contextEpoch}>
        {isSettingsRoute ? (
          /* ── Settings Mode ── */
          <>
            <header className="wb-topbar">
              <div className="wb-tb-left">
                <button
                  type="button"
                  className="wb-icon-btn wb-menu-btn"
                  onClick={toggleSidebar}
                  aria-label="打开任务列表"
                >
                  {WbIcons.menu}
                </button>
                <button
                  type="button"
                  className="wb-icon-btn wb-icon-btn-sm"
                  onClick={() => navigate(currentTask ? `/tasks/${currentTask.runId}` : '/')}
                  title="返回工作台"
                  aria-label="返回工作台"
                >
                  {WbIcons.back}
                </button>
                <span className="wb-tb-title">设置</span>
              </div>
              <div className="wb-tb-right">
                <WidthMenu
                  value={prefs.contentWidth}
                  onChange={(next) => void handleUpdatePrefs({ contentWidth: next })}
                />
              </div>
            </header>

            <SettingsView
              tab={settingsTab}
              initialSubTab={settingsInitialSubTab}
              onTabChange={(nextTab) => navigate(`/settings/${nextTab}`)}
              agentsSnapshot={agentsSnapshot}
              roles={roles}
              workflows={workflows}
              projects={hubProjects}
              activeProjectId={activeProjectId ?? undefined}
              prefs={prefs}
              onRefreshAgents={handleRefreshAgents}
              onReloadCatalog={loadCatalog}
              onUpdatePrefs={handleUpdatePrefs}
              onNotify={notify}
            />
          </>
        ) : !routeRunId ? (
          /* ── New Task / Empty Hero Mode ── */
          <>
            <header className="wb-topbar wb-topbar--views">
              <div className="wb-tb-left">
                <button
                  type="button"
                  className="wb-icon-btn wb-menu-btn"
                  onClick={toggleSidebar}
                  aria-label="打开任务列表"
                >
                  {WbIcons.menu}
                </button>
                <span className="wb-tb-title">新任务</span>
              </div>
              <WorkbenchViewSwitch active={workbenchView} onSelect={selectWorkbenchView} />
              <div className="wb-tb-right" />
            </header>

            {workbenchView === 'nodes' ? (
              <NodesStatusView
                projectId={activeProjectId ?? undefined}
                localAgents={agentsSnapshot?.agents.map((agent) => ({ id: agent.id, name: agent.name, status: agent.status })) ?? []}
                activeTaskCount={tasks.filter((task) => ['pending', 'running', 'paused'].includes(task.status)).length}
                onNotify={notify}
                onChanged={refreshAfterWorkerChange}
                onOpenSettings={() => navigate('/settings/workers')}
              />
            ) : workbenchView === 'delivery' ? (
              <DeliveryReviewView
                key={activeProjectId}
                projectId={activeProjectId ?? undefined}
                tasks={tasks}
                onNotify={notify}
                onTaskMutated={async (targetRunId) => {
                  await refreshActiveTask(targetRunId);
                  await refreshTaskList();
                }}
              />
            ) : (
              <div id="workbench-view-console" className="wb-console-view wb-console-home" data-testid="workbench-view-console">
                <div className="wb-hero" data-testid="new-task-hero">
              <h1>新建任务</h1>

              <div className="wb-hero-composer">
                {preflightBlockers.length > 0 ? (
                  <div className="wb-action-strip" style={{ margin: '0 0 12px 0' }} data-testid="preflight-blocker">
                    <div className="wb-as-row">
                      <span className="wb-as-title">
                        {preflightBlockers
                          .map((b) =>
                            b.reason
                              ? `${b.roleId}: ${b.reason}`
                              : `${b.driver} ${
                                  b.status === 'unauthenticated'
                                    ? '未登录'
                                    : b.status === 'unsupported'
                                      ? '未注册'
                                      : '未安装'
                                }`,
                          )
                          .join(' · ')}
                      </span>
                      <div className="wb-as-btns">
                        <button
                          type="button"
                          className="wb-btn wb-btn-xs"
                          onClick={() => navigate('/settings/roles')}
                        >
                          切换角色 Agent
                        </button>
                        <button
                          type="button"
                          className="wb-btn wb-btn-xs"
                          onClick={() => navigate('/settings/agents')}
                        >
                          查看本机 Agent
                        </button>
                      </div>
                    </div>
                  </div>
                ) : null}

                <div className="wb-composer">
                  <textarea
                    placeholder="描述目标或需求…"
                    value={heroPrompt}
                    onChange={(e) => setHeroPrompt(e.target.value)}
                    onKeyDown={handleHeroKeyDown}
                    rows={3}
                    aria-label="任务描述"
                  />

                  {heroAttachments.length > 0 ? (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                      {heroAttachments.map((att, idx) => (
                        <span key={`${att.name}-${idx}`} className="wb-tb-tag" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          {att.name}
                          <button
                            type="button"
                            style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'inherit', fontSize: 11 }}
                            onClick={() =>
                              setHeroAttachments((prev) => prev.filter((_, i) => i !== idx))
                            }
                            aria-label={`移除附件 ${att.name}`}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}

                  <div className="wb-composer-foot">
                    <div className="wb-composer-left">
                      <select
                        className="wb-ghost-select"
                        value={heroSelection}
                        onChange={(e) => setHeroSelection(e.target.value)}
                        aria-label="选择工作流模板"
                      >
                        <option value="__dynamic__">✦ 动态编排</option>
                        {workflows.map((wf) => (
                          <option key={wf.id} value={wf.id}>
                            {wf.name}（{wf.nodes.length} 步）
                          </option>
                        ))}
                      </select>
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        style={{ display: 'none' }}
                        onChange={(e) => void handleFileSelect(e)}
                      />
                      <button
                        type="button"
                        className="wb-icon-btn wb-icon-btn-sm"
                        onClick={() => fileInputRef.current?.click()}
                        title="添加附件"
                        aria-label="添加参考附件"
                      >
                        {WbIcons.clip}
                      </button>
                    </div>
                    <button
                      type="button"
                      className="wb-send-btn"
                      disabled={
                        !heroPrompt.trim() ||
                        creatingTask ||
                        preflightBlockers.length > 0
                      }
                      onClick={() => void handleCreateTask()}
                      title="启动任务"
                      aria-label="启动任务"
                    >
                      {WbIcons.send}
                    </button>
                  </div>
                </div>
              </div>

              {/* Clean borderless flow preview for selected static template */}
              {heroSelection !== '__dynamic__' ? (() => {
                const selectedWf = workflows.find((w) => w.id === heroSelection);
                if (!selectedWf || selectedWf.nodes.length === 0) return null;
                return (
                  <div className="wb-hero-preview" data-testid="hero-template-preview">
                    {selectedWf.nodes.map((n, i) => (
                      <span key={n.id} className="wb-hp-step">
                        <span>{n.name}</span>
                        {i < selectedWf.nodes.length - 1 ? (
                          <span className="wb-hp-arrow">→</span>
                        ) : null}
                      </span>
                    ))}
                  </div>
                );
              })() : null}
                </div>
                <OrchestratorSessionPanel
                  projectId={activeProjectId ?? undefined}
                  onTaskChanged={refreshTaskList}
                />
              </div>
            )}
          </>
        ) : !currentTask ? (
          /* ── Task Loading / Load Error State (never shows stale previous task!) ── */
          <>
            <header className="wb-topbar wb-topbar--views">
              <div className="wb-tb-left">
                <button
                  type="button"
                  className="wb-icon-btn wb-menu-btn"
                  onClick={toggleSidebar}
                  aria-label="打开任务列表"
                >
                  {WbIcons.menu}
                </button>
                <span className="wb-tb-title">
                  {loadingTask || !taskLoadError ? '加载任务中…' : '无法加载任务'}
                </span>
              </div>
              <WorkbenchViewSwitch active={workbenchView} onSelect={selectWorkbenchView} />
              <div className="wb-tb-right">
                <WidthMenu
                  value={prefs.contentWidth}
                  onChange={(next) => void handleUpdatePrefs({ contentWidth: next })}
                />
              </div>
            </header>
            <div className="wb-hero" data-testid={taskLoadError ? 'task-load-error' : 'task-loading'}>
              {loadingTask || !taskLoadError ? (
                <div style={{ color: 'var(--text-s)', fontSize: 13 }}>正在加载任务详情…</div>
              ) : (
                <div className="wb-card" style={{ maxWidth: 460, width: '100%' }}>
                  <strong style={{ color: 'var(--fail-t)', display: 'block', marginBottom: 6 }}>
                    加载任务详情失败
                  </strong>
                  <div style={{ fontSize: 12.5, color: 'var(--text-s)', marginBottom: 12 }}>
                    {taskLoadError || '任务不存在或暂时无法读取'}
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="wb-btn wb-btn-xs wb-btn-primary"
                      onClick={() => {
                        setLoadingTask(true);
                        setTaskLoadError(null);
                        void refreshActiveTask(routeRunId);
                      }}
                    >
                      重试加载
                    </button>
                    <button
                      type="button"
                      className="wb-btn wb-btn-xs"
                      onClick={() => navigate('/')}
                    >
                      返回新任务
                    </button>
                  </div>
                </div>
              )}
            </div>
          </>
        ) : workbenchView === 'nodes' ? (
          <>
            <header className="wb-topbar wb-topbar--views">
              <div className="wb-tb-left">
                <button type="button" className="wb-icon-btn wb-menu-btn" onClick={toggleSidebar} aria-label="打开任务列表">
                  {WbIcons.menu}
                </button>
                <span className="wb-tb-title" title={currentTask.title}>{currentTask.title}</span>
              </div>
              <WorkbenchViewSwitch active={workbenchView} onSelect={selectWorkbenchView} />
              <div className="wb-tb-right">
                <WidthMenu value={prefs.contentWidth} onChange={(next) => void handleUpdatePrefs({ contentWidth: next })} />
              </div>
            </header>
            <NodesStatusView
              projectId={activeProjectId ?? undefined}
              localAgents={agentsSnapshot?.agents.map((agent) => ({ id: agent.id, name: agent.name, status: agent.status })) ?? []}
              activeTaskCount={tasks.filter((task) => ['pending', 'running', 'paused'].includes(task.status)).length}
              onNotify={notify}
              onChanged={refreshAfterWorkerChange}
              onOpenSettings={() => navigate('/settings/workers')}
            />
          </>
        ) : workbenchView === 'delivery' ? (
          <>
            <header className="wb-topbar wb-topbar--views">
              <div className="wb-tb-left">
                <button type="button" className="wb-icon-btn wb-menu-btn" onClick={toggleSidebar} aria-label="打开任务列表">
                  {WbIcons.menu}
                </button>
                <span className="wb-tb-title" title={currentTask.title}>{currentTask.title}</span>
              </div>
              <WorkbenchViewSwitch active={workbenchView} onSelect={selectWorkbenchView} />
              <div className="wb-tb-right">
                <WidthMenu value={prefs.contentWidth} onChange={(next) => void handleUpdatePrefs({ contentWidth: next })} />
              </div>
            </header>
            <DeliveryReviewView
              key={`${activeProjectId}:${currentTask.runId}`}
              projectId={activeProjectId ?? undefined}
              routeRunId={currentTask.runId}
              initialTask={currentTask}
              tasks={tasks}
              onNotify={notify}
              onTaskMutated={async (targetRunId) => {
                await refreshActiveTask(targetRunId);
                await refreshTaskList();
              }}
            />
          </>
        ) : (
          /* ── Task Detail Mode ── */
          <>
            <div id="workbench-view-console" className="wb-console-view" data-testid="workbench-view-console">
            <header className="wb-topbar wb-topbar--task">
              <div className="wb-tb-left">
                <button
                  type="button"
                  className="wb-icon-btn wb-menu-btn"
                  onClick={toggleSidebar}
                  aria-label="打开任务列表"
                >
                  {WbIcons.menu}
                </button>
                <span className="wb-tb-title" title={currentTask.title}>
                  {currentTask.title}
                </span>
                <span className="wb-tb-tag">{currentTask.templateName}</span>
                {currentTask.executor === 'legacy' ? (
                  <span className="wb-tb-tag" title="由旧版 CLI 或会话执行器创建的任务">
                    旧版任务
                  </span>
                ) : null}
                <span className="wb-tb-status">
                  <span className={`wb-s-dot ${statusDotClass(currentTask)}`} aria-hidden="true" />
                  {statusLabel(currentTask)}
                </span>
              </div>

              <WorkbenchViewSwitch active={workbenchView} onSelect={selectWorkbenchView} />
              <div className="wb-tb-right wb-task-subbar">
                <WidthMenu
                  value={prefs.contentWidth}
                  onChange={(next) => void handleUpdatePrefs({ contentWidth: next })}
                />
                {currentTask.status === 'running' && currentTask.canControl ? (
                  <button
                    type="button"
                    className="wb-icon-btn"
                    disabled={busyControl}
                    onClick={() => void handlePause()}
                    title="暂停任务"
                    aria-label="暂停任务"
                  >
                    {WbIcons.pause}
                  </button>
                ) : null}
                {currentTask.executor === 'workbench' &&
                currentTask.status === 'paused' &&
                currentTask.pauseReason === 'user_pause' ? (
                  <button
                    type="button"
                    className="wb-icon-btn active"
                    disabled={busyControl}
                    onClick={() => void handleResume()}
                    title="继续执行"
                    aria-label="继续执行"
                  >
                    {WbIcons.play}
                  </button>
                ) : null}
                {(currentTask.status === 'running' || currentTask.status === 'paused') &&
                currentTask.canControl ? (
                  <button
                    type="button"
                    className="wb-icon-btn danger"
                    disabled={busyControl}
                    onClick={() => setCancelConfirmOpen((v) => !v)}
                    title="终止任务"
                    aria-label="终止任务"
                  >
                    {WbIcons.stop}
                  </button>
                ) : null}
                {(currentTask.sourceCommit || currentTask.activeWorktreePath) ? (
                  <button
                    type="button"
                    className="wb-btn wb-btn-xs"
                    onClick={() => setDiffOpen(true)}
                    title="查看代码 Diff 与行级审阅"
                    data-testid="open-diff-btn"
                  >
                    代码 Diff
                  </button>
                ) : null}
                {(currentTask.sourceCommit || currentTask.status === 'passed') ? (
                  <button
                    type="button"
                    className="wb-btn wb-btn-xs"
                    data-testid="create-pr-stepup-btn"
                    title="创建交付 PR（远程设备将触发 Passkey 二次强认证）"
                    onClick={async () => {
                      // R6-05: Pin token, projectId & auth generation across Passkey step-up and PR retry!
                      const gen = authContextGenRef.current;
                      const pinnedToken = getRpcSessionToken();
                      const pinnedProjectId =
                        getRpcProjectId() || activeProjectId || 'proj_default';
                      const targetRunId = currentTask.runId;
                      try {
                        let res: { prUrl?: string | null; deliveryStatus?: string };
                        try {
                          res = await rpc.callWithOptions(
                            'delivery.createPr',
                            { runId: targetRunId, approveHuman: true },
                            { token: pinnedToken, projectId: pinnedProjectId },
                          );
                        } catch (err) {
                          if (gen !== authContextGenRef.current) return;
                          if (
                            err instanceof ApiClientError &&
                            err.message.includes('STEP_UP_REQUIRED')
                          ) {
                            notify('请完成 Passkey / 生物识别二次强认证以确认创建 PR…');
                            const stepUpToken = await performPasskeyStepUp({
                              projectId: pinnedProjectId,
                              action: 'delivery.createPr',
                              resourceId: targetRunId,
                              expectedToken: pinnedToken,
                              isStale: () => gen !== authContextGenRef.current,
                            });
                            if (
                              gen !== authContextGenRef.current ||
                              getRpcSessionToken() !== pinnedToken
                            ) {
                              return;
                            }
                            res = await rpc.callWithOptions(
                              'delivery.createPr',
                              { runId: targetRunId, approveHuman: true },
                              {
                                token: pinnedToken,
                                projectId: pinnedProjectId,
                                stepUpToken,
                              },
                            );
                          } else {
                            throw err;
                          }
                        }
                        if (gen !== authContextGenRef.current) return;
                        notify(res.prUrl ? `PR 已创建：${res.prUrl}` : `交付状态：${res.deliveryStatus ?? '已提交'}`);
                      } catch (err) {
                        if (gen === authContextGenRef.current) {
                          notify(err instanceof Error ? err.message : '创建 PR 失败');
                        }
                      }
                    }}
                  >
                    创建 PR
                  </button>
                ) : null}
                {(currentTask.activeWorktreePath || currentTask.mergeConflict) ? (
                  <button
                    type="button"
                    className="wb-btn wb-btn-xs"
                    onClick={async () => {
                      try {
                        const res = await rpc.call('escape.open', {
                          runId: currentTask.runId,
                          target: 'ide',
                        });
                        notify(`已在 IDE 打开：${res.worktreePath}`);
                      } catch (err) {
                        notify(err instanceof Error ? err.message : '打开 IDE 失败');
                      }
                    }}
                    title="在本地 IDE 中直接打开 Worktree（逃生舱）"
                    data-testid="open-escape-ide-btn"
                  >
                    IDE 打开
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`wb-icon-btn ${drawerTab === 'docs' ? 'active' : ''}`}
                  onClick={() => openInspector('docs')}
                  title="固化文档"
                  aria-label="打开固化文档抽屉"
                >
                  {WbIcons.doc}
                  {currentTask.documents.length > 0 ? (
                    <span className="wb-icon-count">{currentTask.documents.length}</span>
                  ) : null}
                </button>
                <button
                  type="button"
                  className={`wb-icon-btn ${drawerTab === 'ctx' ? 'active' : ''}`}
                  onClick={() =>
                    openInspector('ctx', {
                      nodeId:
                        currentTask.currentNodeId ?? currentTask.nodes[0]?.id,
                    })
                  }
                  title="上下文检查器"
                  aria-label="打开上下文检查器"
                >
                  {WbIcons.ctx}
                </button>
              </div>
            </header>

            <ConsoleBudgetStrip budget={currentTask.budget} />

            {cancelConfirmOpen ? (
              <div
                className="wb-action-strip rose"
                style={{ margin: '8px 18px', flexShrink: 0 }}
                data-testid="cancel-confirm-bar"
              >
                <div className="wb-as-row">
                  <span className="wb-as-title">
                    确认终止当前任务？终止后任务不可恢复，已产出文档仍会保留。
                  </span>
                  <div className="wb-as-btns">
                    <button
                      type="button"
                      className="wb-btn wb-btn-xs"
                      onClick={() => setCancelConfirmOpen(false)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="wb-btn wb-btn-xs wb-btn-danger-solid"
                      disabled={busyControl}
                      onClick={() => void handleConfirmCancel()}
                    >
                      确认终止
                    </button>
                  </div>
                </div>
              </div>
            ) : null}

            {/* Top Dot-Line Rail (Default or <=900px) */}
            {railSteps.length > 0 && effectiveRailMode === 'top' ? (
              <TopDotLineRail
                steps={railSteps}
                expanded={topRailExpanded}
                narrow={isNarrow}
                onToggleExpand={() => setTopRailExpanded((v) => !v)}
                onSwitchToRight={() => void handleUpdatePrefs({ railMode: 'right' })}
                onSelectNode={scrollToNode}
                onInspectNode={(nodeId) => openInspector('ctx', { nodeId })}
              />
            ) : null}

            <div className="wb-split">
              <div className="wb-conv-col">
                <div className="wb-timeline" data-testid="task-timeline">
                  <div className="wb-tl-inner">
                    {/* User goal bubble */}
                    <div className="wb-user-bubble">{currentTask.prompt}</div>

                    {/* M4-G2 / M4-G3: Persistent Blueprint Orchestrator Attribution & Risk Envelope Banner */}
                    {currentTask.executor === 'workbench' &&
                    currentTask.mode === 'dynamic' &&
                    (currentTask.blueprintOriginSource === 'orchestrator_propose' ||
                      currentTask.blueprintOriginSource === 'orchestrator_revise' ||
                      currentTask.blueprintOriginSource === 'orchestrator_auto_revise') ? (
                      <div
                        style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8 }}
                        data-testid="blueprint-orchestrator-origin-summary"
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span
                            className="wb-pill"
                            data-testid="blueprint-orchestrator-origin-badge"
                            style={{ fontSize: 11, background: 'var(--indigo-bg, rgba(99,102,241,0.12))', color: 'var(--indigo-t, #6366f1)' }}
                          >
                            {currentTask.blueprintOriginSource === 'orchestrator_auto_revise'
                              ? '单调修订 · 已自动应用'
                              : currentTask.blueprintOriginSource === 'orchestrator_revise'
                                ? '主控修订蓝图'
                                : '主控提议蓝图'}
                            {currentTask.blueprintOriginPrincipalId
                              ? ` · ${currentTask.blueprintOriginPrincipalId}`
                              : ''}
                          </span>
                          {currentTask.blueprintStatus === 'locked' ? (
                            <span style={{ fontSize: 11.5, color: 'var(--text-t)' }}>已确认锁定</span>
                          ) : null}
                        </div>
                        {currentTask.blueprintStatus === 'review' &&
                        (currentTask.blueprintEnvelopeViolations?.length ?? 0) > 0 ? (
                          <div
                            className="wb-card"
                            data-testid="blueprint-envelope-violations-banner"
                            style={{
                              padding: '8px 12px',
                              borderColor: 'var(--amber-b, #f59e0b)',
                              background: 'var(--amber-bg, rgba(245,158,11,0.08))',
                            }}
                          >
                            <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 4 }}>
                              风险包络扩大 · 需人工确认（{currentTask.blueprintEnvelopeViolations!.length} 项）
                            </div>
                            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: 'var(--text-s)' }}>
                              {currentTask.blueprintEnvelopeViolations!.map((v, idx) => (
                                <li key={`${v.code}-${v.nodeId ?? idx}`}>
                                  <span className="wb-mono">[{v.code}]</span> {v.message}
                                </li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {/* M4-G2: Open Orchestrator Questions awaiting human answer */}
                    {currentTask.executor === 'workbench' &&
                    (currentTask.questions?.filter((q) => q.status === 'open').length ?? 0) > 0 ? (
                      <div className="wb-card" data-testid="orchestrator-questions-card" style={{ marginBottom: 10 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                          <strong style={{ fontSize: 13.5 }}>主控提问 · 待人工答复</strong>
                          {currentTask.pauseReason &&
                          currentTask.pauseReason !== 'awaiting_human_answer' ? (
                            <span style={{ fontSize: 11.5, color: 'var(--text-t)' }}>
                              答复后将保留当前更高优先级阻塞（{currentTask.pauseReason}），不会自动解除审批/暂停
                            </span>
                          ) : null}
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          {currentTask.questions!
                            .filter((q) => q.status === 'open')
                            .map((q) => {
                              const draft = questionDrafts[q.id] ?? { text: '' };
                              return (
                                <div
                                  key={q.id}
                                  data-testid={`orch-question-${q.id}`}
                                  style={{
                                    padding: '10px 12px',
                                    borderRadius: 8,
                                    border: '1px solid var(--border-s)',
                                    background: 'var(--bg-subtle, rgba(127,127,127,0.04))',
                                  }}
                                >
                                  <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 6 }}>
                                    {q.questionText}
                                  </div>
                                  <div style={{ fontSize: 11.5, color: 'var(--text-t)', marginBottom: 8 }}>
                                    发起主体：<span className="wb-mono">{q.askedByPrincipalKind}:{q.askedByPrincipalId}</span>
                                    {q.expiresAt ? ` · 截止 ${q.expiresAt.slice(0, 19).replace('T', ' ')}` : ''}
                                  </div>
                                  {q.options.length > 0 ? (
                                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                                      {q.options.map((opt) => (
                                        <button
                                          key={opt}
                                          type="button"
                                          className={`wb-btn wb-btn-xs ${draft.option === opt ? 'wb-btn-primary' : ''}`}
                                          onClick={() =>
                                            setQuestionDrafts((prev) => {
                                              const cur = prev[q.id];
                                              const nextText = cur?.manualEdited && cur.text.trim() ? cur.text : opt;
                                              return {
                                                ...prev,
                                                [q.id]: {
                                                  text: nextText,
                                                  option: opt,
                                                  manualEdited: Boolean(cur?.manualEdited && cur.text.trim()),
                                                },
                                              };
                                            })
                                          }
                                        >
                                          {opt}
                                        </button>
                                      ))}
                                    </div>
                                  ) : null}
                                  <div style={{ display: 'flex', gap: 8 }}>
                                    <input
                                      className="wb-input"
                                      style={{ flex: 1 }}
                                      placeholder="输入答复内容…"
                                      value={draft.text}
                                      onChange={(e) =>
                                        setQuestionDrafts((prev) => ({
                                          ...prev,
                                          [q.id]: {
                                            ...prev[q.id],
                                            text: e.target.value,
                                            manualEdited: e.target.value.trim().length > 0,
                                          },
                                        }))
                                      }
                                    />
                                    <button
                                      type="button"
                                      className="wb-btn wb-btn-xs wb-btn-primary"
                                      disabled={busyControl || !draft.text.trim()}
                                      onClick={async () => {
                                        if (!currentTask || busyControl) return;
                                        setBusyControl(true);
                                        try {
                                          const res = await rpc.call('task.answerQuestion', {
                                            runId: currentTask.runId,
                                            questionId: q.id,
                                            answerText: draft.text.trim(),
                                            ...(draft.option ? { selectedOption: draft.option } : {}),
                                            expectedDecisionVersion: currentTask.decisionVersion,
                                          });
                                          setActiveTask(res.task);
                                          setQuestionDrafts((prev) => {
                                            const next = { ...prev };
                                            delete next[q.id];
                                            return next;
                                          });
                                          await refreshTaskList();
                                          notify(
                                            res.resumed
                                              ? '已提交答复，任务继续执行'
                                              : '已提交答复（其他阻塞条件保持不变）',
                                          );
                                        } catch (err) {
                                          notify(err instanceof Error ? err.message : '提交答复失败');
                                        } finally {
                                          setBusyControl(false);
                                        }
                                      }}
                                    >
                                      提交答复
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                        </div>
                      </div>
                    ) : null}

                    {/* Dynamic Blueprint Planning / Confirmation / Failure Card (never shown after cancel/pass) */}
                    {currentTask.executor === 'workbench' &&
                    currentTask.mode === 'dynamic' &&
                    currentTask.status !== 'cancelled' &&
                    currentTask.status !== 'passed' &&
                    currentTask.blueprintStatus &&
                    currentTask.blueprintStatus !== 'locked' &&
                    (currentTask.blueprintStatus !== 'review' ||
                      (currentTask.status === 'paused' &&
                        currentTask.pauseReason === 'blueprint_review')) ? (
                      <div className="wb-card" data-testid="blueprint-card" style={{ marginBottom: 10 }}>
                        {currentTask.blueprintStatus === 'planning' ? (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text-s)' }}>
                            <span
                              className={`wb-s-dot ${currentTask.status === 'running' ? 'running' : 'paused'}`}
                            />
                            <span>
                              {currentTask.status === 'running'
                                ? '编排者正在分析需求并生成执行计划…'
                                : '动态规划已暂停，点击顶部继续以恢复规划'}
                            </span>
                          </div>
                        ) : currentTask.blueprintStatus === 'failed' ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                            <strong style={{ color: 'var(--fail-t)' }}>动态规划失败</strong>
                            <div style={{ fontSize: 12.5, color: 'var(--text-s)' }}>
                              {currentTask.blueprint?.error || '未能生成有效的执行计划'}
                            </div>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="wb-btn wb-btn-xs wb-btn-primary"
                                disabled={busyControl}
                                onClick={() => void handleReplanBlueprint()}
                              >
                                重试规划
                              </button>
                              {workflows.slice(0, 2).map((wf) => (
                                <button
                                  key={wf.id}
                                  type="button"
                                  className="wb-btn wb-btn-xs"
                                  disabled={busyControl}
                                  onClick={() => void handleFallbackStaticFromFailedPlan(wf.id)}
                                >
                                  改用「{wf.name}」
                                </button>
                              ))}
                            </div>
                          </div>
                        ) : (
                          /* awaiting_confirm */
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                              <div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                  <strong style={{ fontSize: 13.5 }}>动态编排计划（确认后执行）</strong>
                                </div>
                                {currentTask.blueprint?.summary ? (
                                  <div style={{ fontSize: 12, color: 'var(--text-t)' }}>
                                    {currentTask.blueprint.summary}
                                  </div>
                                ) : null}
                              </div>
                              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                <button
                                  type="button"
                                  className="wb-btn wb-btn-xs"
                                  onClick={() =>
                                    setBpDraft((prev) => [
                                      ...(prev ?? []),
                                      {
                                        id: `bp-${Date.now().toString(36).slice(-4)}`,
                                        name: `步骤 ${(prev?.length ?? 0) + 1}`,
                                        roleId: roles[0]?.id ?? 'explorer',
                                        expectedDoc: `doc-${(prev?.length ?? 0) + 1}.md`,
                                        confirmAfter: false,
                                      },
                                    ])
                                  }
                                >
                                  {WbIcons.plus} 添加步骤
                                </button>
                                <button
                                  type="button"
                                  className="wb-btn wb-btn-xs"
                                  onClick={() => setBpSaveOpen((v) => !v)}
                                >
                                  另存为模板
                                </button>
                                <button
                                  type="button"
                                  className="wb-btn wb-btn-xs wb-btn-primary"
                                  disabled={busyControl || !bpDraft || bpDraft.length === 0}
                                  onClick={() => void handleConfirmBlueprint()}
                                >
                                  {WbIcons.check} 确认开始执行
                                </button>
                              </div>
                            </div>

                            {bpSaveOpen ? (
                              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                                <input
                                  className="wb-input"
                                  placeholder="输入新模板名称"
                                  value={bpSaveName}
                                  onChange={(e) => setBpSaveName(e.target.value)}
                                />
                                <button
                                  type="button"
                                  className="wb-btn wb-btn-xs wb-btn-primary"
                                  disabled={!bpSaveName.trim() || busyControl}
                                  onClick={() => void handleSaveBlueprintAsTemplate()}
                                >
                                  保存
                                </button>
                              </div>
                            ) : null}

                            {(bpDraft ?? []).map((step, idx) => {
                              const r = roleMap.get(step.roleId);
                              const readyAgentId =
                                agentsSnapshot?.agents.find((a) => isExecutableAgent(a))?.id ||
                                agentsSnapshot?.agents[0]?.id ||
                                'claude-code';
                              const stepExecTarget =
                                step.executionTarget ?? r?.executionTarget ?? 'local';
                              const stepDisplay = resolveNodeExecutionDisplay({
                                role: step.roleId,
                                driver: r?.driver || readyAgentId,
                                executionTarget: stepExecTarget,
                              });
                              return (
                                <div key={step.id} className="wb-step-row" style={{ marginBottom: 0 }}>
                                  <div className="wb-step-main">
                                    <div className="wb-step-left" style={{ flex: 1 }}>
                                      <span className="wb-step-idx">{idx + 1}</span>
                                      <input
                                        className="wb-input"
                                        style={{ maxWidth: 160 }}
                                        value={step.name}
                                        onChange={(e) =>
                                          setBpDraft((prev) =>
                                            (prev ?? []).map((item, i) =>
                                              i === idx ? { ...item, name: e.target.value } : item,
                                            ),
                                          )
                                        }
                                      />
                                      <div className="wb-select-with-icon" style={{ minWidth: 130 }}>
                                        <AgentIcon agentId={stepDisplay.iconAgentId} size="sm" />
                                        <select
                                          className="wb-select"
                                          value={step.roleId}
                                          onChange={(e) =>
                                            setBpDraft((prev) =>
                                              (prev ?? []).map((item, i) =>
                                                i === idx ? { ...item, roleId: e.target.value } : item,
                                              ),
                                            )
                                          }
                                        >
                                          {roles.map((ro) => (
                                            <option key={ro.id} value={ro.id}>
                                              {ro.name} ({ro.id})
                                            </option>
                                          ))}
                                        </select>
                                      </div>
                                    </div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                      {step.recommendation?.driver || step.recommendation?.model ? (
                                        <button
                                          type="button"
                                          className="wb-tb-tag"
                                          style={{ cursor: 'pointer', border: '1px solid var(--accent-line)', color: 'var(--accent-h)' }}
                                          title={step.recommendation.reason || '采用编排器推荐的模型配置'}
                                          onClick={() => {
                                            setBpDraft((prev) =>
                                              (prev ?? []).map((item, i) =>
                                                i === idx
                                                  ? {
                                                      ...item,
                                                      overrideDriver: item.recommendation?.driver,
                                                      overrideModel: item.recommendation?.model,
                                                      overrideEffort: item.recommendation?.effort,
                                                    }
                                                  : item,
                                              ),
                                            );
                                            notify(`已采用推荐：${step.recommendation?.driver ?? ''}/${step.recommendation?.model ?? ''}`);
                                          }}
                                        >
                                          ✦ 推荐 {step.recommendation.driver}/{step.recommendation.model}
                                        </button>
                                      ) : null}
                                      <label style={{ fontSize: 11.5, color: 'var(--text-s)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                        <input
                                          type="checkbox"
                                          checked={Boolean(step.confirmAfter)}
                                          onChange={(e) =>
                                            setBpDraft((prev) =>
                                              (prev ?? []).map((item, i) =>
                                                i === idx ? { ...item, confirmAfter: e.target.checked } : item,
                                              ),
                                            )
                                          }
                                        />
                                        确认点
                                      </label>
                                      <button
                                        type="button"
                                        className="wb-icon-btn wb-icon-btn-sm danger"
                                        disabled={(bpDraft?.length ?? 0) <= 1}
                                        onClick={() =>
                                          setBpDraft((prev) =>
                                            (prev ?? []).filter((_, i) => i !== idx),
                                          )
                                        }
                                        aria-label="删除步骤"
                                      >
                                        {WbIcons.trash}
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              );
                            })}

                            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                              <input
                                className="wb-input"
                                placeholder="补充调整意见以重新规划（可选）"
                                value={bpReplanHint}
                                onChange={(e) => setBpReplanHint(e.target.value)}
                              />
                              <button
                                type="button"
                                className="wb-btn wb-btn-xs"
                                disabled={busyControl}
                                onClick={() => void handleReplanBlueprint()}
                              >
                                重新规划
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    ) : null}

                    {/* M4-G4: Cross-Boundary Remote Worker Approval Card */}
                    {currentTask.status === 'paused' &&
                    currentTask.pauseReason === 'awaiting_worker_approval' ? (
                      <div className="wb-action-strip amber" style={{ marginBottom: 12 }} data-testid="worker-approval-card">
                        {currentTask.nodes
                          .filter(
                            (n) =>
                              Boolean(n.activeWorkerJobId) &&
                              n.pauseReason === 'awaiting_worker_approval' &&
                              Boolean(n.activeWorkerAttempt) &&
                              Boolean(n.resolvedWorkerId || n.placement?.workerId),
                          )
                          .map((n) => (
                            <div key={n.id} className="wb-as-row" style={{ marginBottom: 4 }}>
                              <div>
                                <strong className="wb-as-title">
                                  等待跨边界远端执行审批：{n.name}
                                </strong>
                                <div style={{ fontSize: 12, color: 'var(--text-s)', marginTop: 2 }}>
                                  目标节点：{n.resolvedWorkerId || n.placement?.workerId || '远端 Worker'} ·
                                  Job <span className="wb-mono">{n.activeWorkerJobId}</span>
                                </div>
                              </div>
                              <div className="wb-as-btns">
                                <button
                                  type="button"
                                  className="wb-btn wb-btn-xs wb-btn-primary"
                                  data-testid={`approve-worker-btn-${n.id}`}
                                  disabled={busyControl}
                                  onClick={async () => {
                                    const targetRunId = currentTask.runId;
                                    const gen = authContextGenRef.current;
                                    const pinnedToken = getRpcSessionToken();
                                    const pinnedProjectId = getRpcProjectId() || activeProjectId || 'proj_default';
                                    setBusyControl(true);
                                    try {
                                      await callWithStepUp('worker.approveCrossBoundary', {
                                        jobId: n.activeWorkerJobId!,
                                        ...(n.resolvedWorkerId || n.placement?.workerId
                                          ? { targetWorkerId: n.resolvedWorkerId || n.placement?.workerId }
                                          : {}),
                                        ...(n.activeWorkerAttempt ? { expectedAttempt: n.activeWorkerAttempt } : {}),
                                        expectedNodeAttemptGeneration: n.attemptGeneration,
                                      }, {
                                        action: 'worker.approveCrossBoundary',
                                        resourceId: n.activeWorkerJobId!,
                                        projectId: pinnedProjectId,
                                        expectedToken: pinnedToken,
                                        isStale: () => gen !== authContextGenRef.current,
                                      });
                                      if (gen !== authContextGenRef.current) return;
                                      const refreshed = await rpc.call('task.get', { runId: targetRunId });
                                      if (gen !== authContextGenRef.current) return;
                                      if (routeRunIdRef.current === targetRunId) setActiveTask(refreshed.task);
                                      await refreshTaskList();
                                      notify('已批准远端执行，工作流将继续运行');
                                    } catch (err) {
                                      if (gen === authContextGenRef.current) {
                                        notify(err instanceof Error ? err.message : '审批失败');
                                      }
                                    } finally {
                                      if (gen === authContextGenRef.current) setBusyControl(false);
                                    }
                                  }}
                                >
                                  批准远端执行
                                </button>
                              </div>
                            </div>
                          ))}
                      </div>
                    ) : null}

                    {/* M4-G4 / R8-06: Budget Exceeded Recovery Card (supports both paused/budget_exceeded AND failed + budgetStopActive) */}
                    {((currentTask.status === 'paused' && currentTask.pauseReason === 'budget_exceeded') ||
                      (currentTask.status === 'failed' && currentTask.budget?.budgetStopActive)) &&
                    currentTask.budget ? (
                      <div className="wb-action-strip amber" style={{ marginBottom: 12 }} data-testid="budget-exceeded-card">
                        <div className="wb-as-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
                          <div>
                            <strong className="wb-as-title">
                              {currentTask.status === 'failed'
                                ? '失败任务存在未解除的预算熔断停机'
                                : '预算上限触发停机'}
                            </strong>
                            <div style={{ fontSize: 12, color: 'var(--text-s)', marginTop: 2 }}>
                              {currentTask.budget.trip?.reason
                                ? `触发原因：${currentTask.budget.trip.reason}（维度 ${currentTask.budget.trip.dimension}） · `
                                : ''}
                              当前已用：{currentTask.budget.usage.tokens} tokens / $
                              {currentTask.budget.usage.costUsd.toFixed(4)} / {currentTask.budget.usage.attempts} 次尝试
                              {currentTask.status === 'failed'
                                ? ' · 解除熔断后任务将保持失败态，请随后点击重试失败节点。'
                                : ''}
                            </div>
                          </div>
                          {((currentTask.budget?.usage?.unknownTokensCount ?? 0) > 0 ||
                            (currentTask.budget?.usage?.unknownCostCount ?? 0) > 0 ||
                            currentTask.budget?.limits?.maxParallelFanout !== undefined) && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8, fontSize: 12 }}>
                              {(currentTask.budget?.usage?.unknownTokensCount ?? 0) > 0 && (
                                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                                  <input
                                    type="checkbox"
                                    data-testid="budget-ack-unknown-tokens-checkbox"
                                    checked={budgetAckUnknownTokens}
                                    onChange={(e) => setBudgetAckUnknownTokens(e.target.checked)}
                                  />
                                  <span>
                                    我已确认历史存在 {currentTask.budget?.usage?.unknownTokensCount} 条未知 Token 消耗记录
                                  </span>
                                </label>
                              )}
                              {(currentTask.budget?.usage?.unknownCostCount ?? 0) > 0 && (
                                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                                  <input
                                    type="checkbox"
                                    data-testid="budget-ack-unknown-cost-checkbox"
                                    checked={budgetAckUnknownCost}
                                    onChange={(e) => setBudgetAckUnknownCost(e.target.checked)}
                                  />
                                  <span>
                                    我已确认历史存在 {currentTask.budget?.usage?.unknownCostCount} 条未知费用消耗记录
                                  </span>
                                </label>
                              )}
                              {currentTask.budget?.limits?.maxParallelFanout !== undefined && (
                                <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                  <span>调整最大并行扇出（maxParallelFanout）：</span>
                                  <input
                                    type="number"
                                    min={1}
                                    data-testid="budget-max-fanout-input"
                                    value={
                                      budgetFanoutInput ||
                                      String(Math.max(currentTask.budget.limits.maxParallelFanout + 2, 2))
                                    }
                                    onChange={(e) => setBudgetFanoutInput(e.target.value)}
                                    style={{ width: 72, padding: '2px 6px' }}
                                  />
                                </label>
                              )}
                            </div>
                          )}
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                            <button
                              type="button"
                              className="wb-btn wb-btn-xs wb-btn-primary"
                              data-testid="budget-raise-and-resume-btn"
                              disabled={
                                busyControl ||
                                ((currentTask.budget?.usage?.unknownTokensCount ?? 0) > 0 && !budgetAckUnknownTokens) ||
                                ((currentTask.budget?.usage?.unknownCostCount ?? 0) > 0 && !budgetAckUnknownCost)
                              }
                              onClick={async () => {
                                const targetRunId = currentTask.runId;
                                const gen = authContextGenRef.current;
                                const curLim = currentTask.budget?.limits ?? {};
                                const curUsage = currentTask.budget?.usage;
                                const parsedFanout = Number(budgetFanoutInput);
                                const nextFanout =
                                  curLim.maxParallelFanout !== undefined
                                    ? Number.isInteger(parsedFanout) && parsedFanout >= 1
                                      ? parsedFanout
                                      : Math.max(curLim.maxParallelFanout + 2, (curUsage?.activeFanout ?? 0) + 2)
                                    : undefined;
                                const nextBudget = {
                                  ...(curLim.maxTokens !== undefined
                                    ? { maxTokens: Math.max(curLim.maxTokens * 2, (curUsage?.tokens ?? 0) + 10_000) }
                                    : {}),
                                  ...(curLim.maxCostUsd !== undefined
                                    ? { maxCostUsd: Number(Math.max(curLim.maxCostUsd * 2, (curUsage?.costUsd ?? 0) + 5).toFixed(4)) }
                                    : {}),
                                  ...(curLim.maxAttempts !== undefined
                                    ? { maxAttempts: Math.max(curLim.maxAttempts + 4, (curUsage?.attempts ?? 0) + 4) }
                                    : {}),
                                  ...(curLim.maxReassignments !== undefined
                                    ? { maxReassignments: Math.max(curLim.maxReassignments + 2, (curUsage?.reassignments ?? 0) + 2) }
                                    : {}),
                                  ...(nextFanout !== undefined
                                    ? { maxParallelFanout: nextFanout }
                                    : {}),
                                };
                                setBusyControl(true);
                                try {
                                  const pinnedToken = getRpcSessionToken();
                                  const pinnedProjectId = getRpcProjectId() || activeProjectId || 'proj_default';
                                  const updRes = await callWithStepUp('task.updateBudget', {
                                    runId: targetRunId,
                                    budget: Object.keys(nextBudget).length > 0 ? nextBudget : null,
                                    expectedDecisionVersion: currentTask.decisionVersion,
                                    expectedBudgetFactVersion: currentTask.budget?.budgetFactVersion ?? 0,
                                    acknowledgeUnknownTokens: budgetAckUnknownTokens,
                                    acknowledgeUnknownCost: budgetAckUnknownCost,
                                  }, {
                                    action: 'task.updateBudget',
                                    resourceId: targetRunId,
                                    projectId: pinnedProjectId,
                                    expectedToken: pinnedToken,
                                    isStale: () => gen !== authContextGenRef.current,
                                  });
                                  if (gen !== authContextGenRef.current) return;
                                  const resRes = await rpc.call('task.resume', {
                                    runId: targetRunId,
                                    expectedDecisionVersion: updRes.task.decisionVersion,
                                    resumeMode: 'budget',
                                  });
                                  if (gen !== authContextGenRef.current) return;
                                  if (routeRunIdRef.current === targetRunId) setActiveTask(resRes.task);
                                  setBudgetAckUnknownTokens(false);
                                  setBudgetAckUnknownCost(false);
                                  setBudgetFanoutInput('');
                                  await refreshTaskList();
                                  notify(
                                    resRes.task.status === 'failed'
                                      ? '已调高预算并解除预算熔断，请重试失败节点继续执行'
                                      : '已调高预算并恢复运行',
                                  );
                                } catch (err) {
                                  if (gen === authContextGenRef.current) {
                                    notify(err instanceof Error ? err.message : '预算恢复失败');
                                  }
                                } finally {
                                  if (gen === authContextGenRef.current) setBusyControl(false);
                                }
                              }}
                            >
                              {currentTask.status === 'failed' ? '调高预算并解除熔断' : '调高预算并恢复运行'}
                            </button>
                            <button
                              type="button"
                              className="wb-btn wb-btn-xs"
                              data-testid="budget-clear-and-resume-btn"
                              disabled={
                                busyControl ||
                                ((currentTask.budget?.usage?.unknownTokensCount ?? 0) > 0 && !budgetAckUnknownTokens) ||
                                ((currentTask.budget?.usage?.unknownCostCount ?? 0) > 0 && !budgetAckUnknownCost)
                              }
                              onClick={async () => {
                                const targetRunId = currentTask.runId;
                                const gen = authContextGenRef.current;
                                setBusyControl(true);
                                try {
                                  const pinnedToken = getRpcSessionToken();
                                  const pinnedProjectId = getRpcProjectId() || activeProjectId || 'proj_default';
                                  const updRes = await callWithStepUp('task.updateBudget', {
                                    runId: targetRunId,
                                    budget: null,
                                    expectedDecisionVersion: currentTask.decisionVersion,
                                    expectedBudgetFactVersion: currentTask.budget?.budgetFactVersion ?? 0,
                                    acknowledgeUnknownTokens: budgetAckUnknownTokens,
                                    acknowledgeUnknownCost: budgetAckUnknownCost,
                                  }, {
                                    action: 'task.updateBudget',
                                    resourceId: targetRunId,
                                    projectId: pinnedProjectId,
                                    expectedToken: pinnedToken,
                                    isStale: () => gen !== authContextGenRef.current,
                                  });
                                  if (gen !== authContextGenRef.current) return;
                                  const resRes = await rpc.call('task.resume', {
                                    runId: targetRunId,
                                    expectedDecisionVersion: updRes.task.decisionVersion,
                                    resumeMode: 'budget',
                                  });
                                  if (gen !== authContextGenRef.current) return;
                                  if (routeRunIdRef.current === targetRunId) setActiveTask(resRes.task);
                                  setBudgetAckUnknownTokens(false);
                                  setBudgetAckUnknownCost(false);
                                  setBudgetFanoutInput('');
                                  await refreshTaskList();
                                  notify(
                                    resRes.task.status === 'failed'
                                      ? '已解除预算限制与熔断标记，请重试失败节点继续执行'
                                      : '已解除预算限制并恢复运行',
                                  );
                                } catch (err) {
                                  if (gen === authContextGenRef.current) {
                                    notify(err instanceof Error ? err.message : '解除预算失败');
                                  }
                                } finally {
                                  if (gen === authContextGenRef.current) setBusyControl(false);
                                }
                              }}
                            >
                              {currentTask.status === 'failed' ? '解除预算限制并解除熔断' : '解除预算限制并恢复'}
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : null}

                    {/* M4-G4: Remote Placement Blocked / Worker Attention Card */}
                    {currentTask.status === 'paused' &&
                    currentTask.pauseReason === 'worker_attention' ? (
                      <div className="wb-action-strip rose" style={{ marginBottom: 12 }} data-testid="worker-attention-card">
                        <div className="wb-as-row">
                          <div>
                            <strong className="wb-as-title">远端执行位置需要处理</strong>
                            <div style={{ fontSize: 12, color: 'var(--text-s)', marginTop: 2 }}>
                              {[
                                ...(currentTask.runAttentionMessage ? [currentTask.runAttentionMessage] : []),
                                ...currentTask.nodes
                                  .filter((n) => n.attentionMessage)
                                  .map((n) => `${n.name}: ${n.attentionMessage}`),
                              ].join('；') || '请检查目标 Worker 在线状态或执行结果后重试。'}
                            </div>
                          </div>
                          {currentTask.nodes.some((n) =>
                            n.attentionMessage?.startsWith('PLACEMENT_BLOCKED:'),
                          ) || Boolean(currentTask.runAttentionMessage) ? (
                            <div className="wb-as-btns">
                              <button
                                type="button"
                                className="wb-btn wb-btn-xs wb-btn-primary"
                                data-testid="reprobe-placement-btn"
                                disabled={busyControl}
                                onClick={async () => {
                                  const targetRunId = currentTask.runId;
                                  const gen = authContextGenRef.current;
                                  setBusyControl(true);
                                  try {
                                    const res = await rpc.call('task.resume', {
                                      runId: targetRunId,
                                      expectedDecisionVersion: currentTask.decisionVersion,
                                      resumeMode: 'attention',
                                    });
                                    if (gen !== authContextGenRef.current) return;
                                    if (routeRunIdRef.current === targetRunId) setActiveTask(res.task);
                                    await refreshTaskList();
                                    notify('已重新探测远端执行节点');
                                  } catch (err) {
                                    if (gen === authContextGenRef.current) {
                                      notify(err instanceof Error ? err.message : '重新探测失败');
                                    }
                                  } finally {
                                    if (gen === authContextGenRef.current) setBusyControl(false);
                                  }
                                }}
                              >
                                重新探测并继续
                              </button>
                            </div>
                          ) : null}
                        </div>
                      </div>
                    ) : null}

                    {/* M1a D5: Fan-In Merge Conflict Resolution Card */}
                    {currentTask.pauseReason === 'merge_conflict' && currentTask.mergeConflict ? (
                      <div className="wb-action-strip rose" style={{ marginBottom: 12 }} data-testid="merge-conflict-card">
                        <div className="wb-as-row">
                          <strong className="wb-as-title">
                            并行分支汇聚冲突：{currentTask.mergeConflict.conflictingBranch?.branchName ?? '未知分支'}
                          </strong>
                          <div className="wb-as-btns">
                            <button
                              type="button"
                              className="wb-btn wb-btn-xs"
                              onClick={async () => {
                                try {
                                  const res = await rpc.call('escape.open', {
                                    runId: currentTask.runId,
                                    target: 'ide',
                                  });
                                  notify(`已在 IDE 打开冲突合并 Worktree：${res.worktreePath}`);
                                } catch (err) {
                                  notify(err instanceof Error ? err.message : '打开 IDE 失败');
                                }
                              }}
                            >
                              在 IDE 解决冲突
                            </button>
                            <button
                              type="button"
                              className="wb-btn wb-btn-xs wb-btn-primary"
                              disabled={busyControl}
                              onClick={async () => {
                                const targetRunId = currentTask.runId;
                                const gen = authContextGenRef.current;
                                setBusyControl(true);
                                try {
                                  const res = await rpc.call('task.resolveMergeConflict', {
                                    runId: targetRunId,
                                    expectedDecisionVersion: currentTask.decisionVersion,
                                  });
                                  if (gen !== authContextGenRef.current) return;
                                  if (routeRunIdRef.current === targetRunId) setActiveTask(res.task);
                                  notify('冲突已解决，继续汇聚执行');
                                } catch (err) {
                                  if (gen === authContextGenRef.current) {
                                    notify(err instanceof Error ? err.message : '继续合并失败');
                                  }
                                } finally {
                                  if (gen === authContextGenRef.current) setBusyControl(false);
                                }
                              }}
                            >
                              我已解决冲突，继续合并
                            </button>
                          </div>
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--text-s)', marginTop: 4 }}>
                          冲突文件：{currentTask.mergeConflict.conflictFiles.join(', ') || '请检查工作区'} ·
                          路径：<span className="wb-mono">{currentTask.mergeConflict.worktreePath}</span>
                        </div>
                      </div>
                    ) : null}

                    {/* Execution Node Timeline */}
                    {currentTask.nodes.map((node, idx) => {
                      const railState = mapNodeToRailState(node, currentTask);
                      const nodeDocs = currentTask.documents.filter(
                        (d) => d.nodeId === node.id,
                      );
                      const mergedTrace = [
                        ...node.traceLines,
                        ...(liveTraceByNode[node.id] ?? []).filter(
                          (l) => !node.traceLines.includes(l),
                        ),
                      ];
                      const isAwaitingConfirm =
                        currentTask.executor === 'workbench' &&
                        currentTask.status === 'paused' &&
                        currentTask.pauseReason === 'confirm_checkpoint' &&
                        currentTask.currentNodeId === node.id;
                      const isActiveHandoffNode =
                        currentTask.activeHandoff?.task.nodeId === node.id;
                      const isAwaitingExternal =
                        currentTask.executor === 'workbench' &&
                        currentTask.status === 'paused' &&
                        currentTask.pauseReason === 'awaiting_external' &&
                        (isActiveHandoffNode ||
                          (!currentTask.activeHandoff &&
                            currentTask.currentNodeId === node.id));
                      const nodeEvidence = (currentTask.evidenceItems ?? []).filter(
                        (e) => e.nodeId === node.id,
                      );
                      const execDisplay = resolveNodeExecutionDisplay({
                        role: node.role,
                        driver: node.driver,
                        model: node.model,
                        effort: node.effort,
                        resolvedExecutionTarget: node.resolvedExecutionTarget,
                        executionTarget: node.executionTarget,
                        isActiveHandoffNode,
                        activeHandoffTargetAgent: isActiveHandoffNode
                          ? currentTask.activeHandoff?.task.targetAgent
                          : null,
                        hasExternalEvidence: nodeEvidence.length > 0,
                      });
                      const retryOv = retryOverrides[node.id] ?? {
                        driver: node.driver,
                        model: node.model,
                        effort: node.effort,
                      };
                      const retryAgent = agentMap.get(retryOv.driver);
                      const retryModels = retryAgent?.models.length
                        ? retryAgent.models
                        : [retryOv.model];
                      const retryEfforts =
                        retryAgent?.modelEfforts?.[retryOv.model] ??
                        retryAgent?.efforts ??
                        [retryOv.effort];

                      return (
                        <article
                          key={node.id}
                          id={`wb-node-${node.id}`}
                          className={`wb-node-block ${railState === 'pending' ? 'pending' : ''}`}
                          data-testid={`node-block-${node.id}`}
                        >
                          <div className="wb-nb-head">
                            <div className="wb-nb-left">
                              <span
                                className="wb-role-dot"
                                style={{ background: roleColor(node.role) }}
                                aria-hidden="true"
                              />
                              <span className="wb-nb-title">
                                {idx + 1}. {node.name}
                              </span>
                              <span className="wb-ag-chip wb-nb-model">
                                <AgentIcon agentId={execDisplay.iconAgentId} size="sm" />
                                <span>{execDisplay.roleAndTargetLabel}</span>
                              </span>
                              {node.reuseAnchorOrder ? (
                                <span className="wb-tb-tag" title="复用同角色历史会话">
                                  ↻ 续接 #{node.reuseAnchorOrder}
                                </span>
                              ) : null}
                              {node.placement && node.placement.mode !== 'local' ? (
                                <span
                                  className="wb-tb-tag"
                                  data-testid={`placement-badge-${node.id}`}
                                  title={`执行位置：${node.placement.mode}${node.resolvedWorkerId ? ` (${node.resolvedWorkerId})` : ''}`}
                                >
                                  {node.placement.mode === 'pin' ? '📌 远端固定' : '↗ 优先远端'}
                                  {node.resolvedWorkerId
                                    ? ` · ${node.resolvedWorkerId.slice(0, 12)}`
                                    : node.placement.workerId
                                      ? ` · ${node.placement.workerId.slice(0, 12)}`
                                      : ''}
                                </span>
                              ) : null}
                              {node.isMergeNode ? (
                                <span className="wb-tb-tag" title="并行分支汇聚节点">
                                  ⑂ 汇聚节点
                                </span>
                              ) : null}
                              {node.writeScope && node.writeScope.length > 0 ? (
                                <span className="wb-tb-tag wb-mono" title={`限定写域：${node.writeScope.join(', ')}`}>
                                  写域: {node.writeScope[0]}{node.writeScope.length > 1 ? ` +${node.writeScope.length - 1}` : ''}
                                </span>
                              ) : null}
                              {Array.isArray((node.fallbackState as { history?: unknown[] } | null)?.history) &&
                              ((node.fallbackState as { history: Array<{ event?: string }> }).history.some((h) => h.event === 'switched')) ? (
                                <span
                                  className="wb-tb-tag"
                                  style={{ background: 'var(--pend-bg)', color: 'var(--pend-t)' }}
                                  title={JSON.stringify((node.fallbackState as { history: unknown[] }).history)}
                                  data-testid={`failover-badge-${node.id}`}
                                >
                                  ⇄ 自动容灾切换
                                </span>
                              ) : null}
                            </div>

                            <div className="wb-nb-right">
                              {node.durationMs ? (
                                <span className="wb-mono" style={{ color: 'var(--text-t)' }}>
                                  {(node.durationMs / 1000).toFixed(1)}s
                                </span>
                              ) : null}
                              {node.cacheReusePercent !== null ? (
                                <span className="wb-mono" style={{ color: 'var(--accent-h)' }}>
                                  缓存 {node.cacheReusePercent}%
                                </span>
                              ) : null}
                              {node.costUsd !== null && node.costUsd !== undefined ? (
                                <span className="wb-mono" style={{ color: 'var(--text-t)' }}>
                                  ${node.costUsd.toFixed(4)}
                                </span>
                              ) : null}
                              <button
                                type="button"
                                className="wb-icon-btn wb-icon-btn-sm"
                                onClick={() => openInspector('ctx', { nodeId: node.id })}
                                title="检查本节点输入上下文"
                                aria-label={`检查节点 ${node.name} 上下文`}
                              >
                                {WbIcons.ctx}
                              </button>
                            </div>
                          </div>

                          {/* Collapsible inline trace */}
                          {(mergedTrace.length > 0 || node.traceSummary || railState === 'running') ? (
                            <details
                              className="wb-trace-inline"
                              open={railState === 'running'}
                            >
                              <summary>
                                <span>
                                  {railState === 'running'
                                    ? '思考与执行流（进行中）'
                                    : node.traceSummary || `执行记录（${mergedTrace.length} 行）`}
                                </span>
                              </summary>
                              <div className="wb-trace-lines">
                                {mergedTrace.length === 0 ? (
                                  <div>等待 Agent 输出…</div>
                                ) : (
                                  mergedTrace.map((line, i) => {
                                    const fmt = formatTraceLine(line);
                                    if (!fmt.text) return null;
                                    return (
                                      <div
                                        key={i}
                                        className={`wb-trace-row tr-${fmt.kind}`}
                                      >
                                        {fmt.text}
                                      </div>
                                    );
                                  })
                                )}
                              </div>
                            </details>
                          ) : null}

                          {/* Main conclusion body */}
                          <div className="wb-nb-body">
                            {node.handoffBrief ? (
                              <MarkdownContent content={node.handoffBrief} />
                            ) : isAwaitingExternal ? (
                              execDisplay.target === 'human'
                                ? '等待人工执行回传'
                                : '等待外部执行端回传'
                            ) : railState === 'running' ? (
                              execDisplay.target === 'human'
                                ? '正在准备人工执行任务…'
                                : execDisplay.target === 'external'
                                  ? '正在准备外部交接任务…'
                                  : '正在执行中…'
                            ) : railState === 'paused' ? (
                              '已暂停，等待继续执行'
                            ) : railState === 'pending' ? (
                              '等待上游节点完成'
                            ) : railState === 'failed' ? (
                              <span style={{ color: 'var(--text-s)' }}>
                                节点执行未完成，请查看下方错误详情或切换模型重试。
                              </span>
                            ) : railState === 'cancelled' ? (
                              '已终止'
                            ) : (
                              '已完成'
                            )}
                          </div>

                          {/* Document chips + promote handoff option */}
                          {(nodeDocs.length > 0 || (node.status === 'passed' && node.handoffBrief)) ? (
                            <div className="wb-doc-chips">
                              {nodeDocs.map((doc) => (
                                <button
                                  key={doc.id}
                                  type="button"
                                  className="wb-doc-chip"
                                  onClick={() => openInspector('docs', { docId: doc.id })}
                                >
                                  {WbIcons.doc}
                                  <span>{doc.title}</span>
                                  <span className="wb-doc-ver">v{doc.version}</span>
                                </button>
                              ))}
                              {currentTask.executor === 'workbench' &&
                              node.status === 'passed' &&
                              nodeDocs.length === 0 &&
                              node.handoffBrief ? (
                                <button
                                  type="button"
                                  className="wb-btn wb-btn-xs wb-btn-ghost"
                                  disabled={busyControl}
                                  onClick={() => void handlePromoteHandoff(node.id)}
                                >
                                  + 固化为文档
                                </button>
                              ) : null}
                            </div>
                          ) : null}

                          {/* Binary Evidence badges (P1-A) */}
                          {nodeEvidence.length > 0 ? (
                            <div className="wb-doc-chips" style={{ marginTop: 4 }}>
                              {nodeEvidence.map((ev) => (
                                <span key={ev.id} className="wb-tb-tag" title={ev.filePath}>
                                  📎 {ev.title} ({ev.kind} · {Math.max(1, Math.round(ev.sizeBytes / 1024))}KB)
                                </span>
                              ))}
                            </div>
                          ) : null}

                          {/* External Capability Handoff Action Card (P1-A) */}
                          {isAwaitingExternal && currentTask.activeHandoff ? (
                            <div className="wb-action-strip" data-testid="external-handoff-card">
                              <div className="wb-as-row">
                                <span className="wb-as-title">
                                  跨 Agent 能力交接 · 等待外部执行（{currentTask.activeHandoff.task.targetAgent || 'external'}）
                                </span>
                                <div className="wb-as-btns">
                                  <button
                                    type="button"
                                    className="wb-btn wb-btn-xs"
                                    onClick={() => {
                                      void navigator.clipboard
                                        ?.writeText(currentTask.activeHandoff!.copyablePrompt)
                                        .then(() => notify('已复制任务交接包（可直接粘贴到 ChatGPT Desktop）'))
                                        .catch(() => notify('复制失败，请展开下方正文手动复制'));
                                    }}
                                  >
                                    复制交接包
                                  </button>
                                  <button
                                    type="button"
                                    className="wb-btn wb-btn-xs"
                                    onClick={() => setHandoffRejectOpen((v) => !v)}
                                  >
                                    驳回
                                  </button>
                                </div>
                              </div>

                              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 11.5, color: 'var(--text-s)' }}>
                                <span className="wb-tb-tag">Request: {currentTask.activeHandoff.task.requestId}</span>
                                {currentTask.activeHandoff.task.requiredCapabilities.map((cap) => (
                                  <span key={cap} className="wb-tb-tag">能力: {cap}</span>
                                ))}
                                {currentTask.activeHandoff.task.sourceCommit ? (
                                  <span className="wb-tb-tag">Commit: {currentTask.activeHandoff.task.sourceCommit.slice(0, 8)}</span>
                                ) : null}
                              </div>

                              <details className="wb-trace-inline">
                                <summary>查看交接任务包正文 (task.md)</summary>
                                <div className="wb-md-doc-surface" style={{ maxHeight: 240 }}>
                                  <MarkdownContent
                                    content={currentTask.activeHandoff.copyablePrompt}
                                    compact
                                  />
                                </div>
                              </details>

                              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                <div className="wb-f-grid2">
                                  <input
                                    className="wb-input"
                                    placeholder="执行端标识（如 chatgpt-desktop）"
                                    value={handoffExecutor}
                                    onChange={(e) => setHandoffExecutor(e.target.value)}
                                    aria-label="外部执行端标识"
                                  />
                                  <label className="wb-btn wb-btn-xs" style={{ justifyContent: 'center', cursor: 'pointer' }}>
                                    + 上传截图/日志证据 ({handoffEvidenceFiles.length})
                                    <input
                                      type="file"
                                      multiple
                                      style={{ display: 'none' }}
                                      onChange={(e) => void handleHandoffEvidenceSelect(e)}
                                    />
                                  </label>
                                </div>
                                <input
                                  className="wb-input"
                                  placeholder="填写外部执行结论摘要（必填）…"
                                  value={handoffSummary}
                                  onChange={(e) => setHandoffSummary(e.target.value)}
                                  aria-label="外部执行结论摘要"
                                />
                                <textarea
                                  className="wb-input"
                                  rows={3}
                                  placeholder="可选：粘贴完整 Markdown 报告作为固化文档…"
                                  value={handoffDocBody}
                                  onChange={(e) => setHandoffDocBody(e.target.value)}
                                  aria-label="外部执行完整报告"
                                />
                                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                                  <button
                                    type="button"
                                    className="wb-btn wb-btn-xs wb-btn-primary"
                                    disabled={!handoffSummary.trim() || busyControl}
                                    onClick={() => void handleSubmitHandoff()}
                                  >
                                    {WbIcons.check} 校验并回传继续
                                  </button>
                                </div>
                              </div>

                              {handoffRejectOpen ? (
                                <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                                  <input
                                    className="wb-input"
                                    placeholder="填写驳回原因…"
                                    value={handoffRejectReason}
                                    onChange={(e) => setHandoffRejectReason(e.target.value)}
                                    aria-label="交接驳回原因"
                                  />
                                  <button
                                    type="button"
                                    className="wb-btn wb-btn-xs"
                                    disabled={!handoffRejectReason.trim() || busyControl}
                                    onClick={() => void handleRejectHandoff()}
                                  >
                                    确认驳回
                                  </button>
                                </div>
                              ) : null}
                            </div>
                          ) : null}

                          {/* Human Confirmation & Targeted Rework Action Strip */}
                          {isAwaitingConfirm ? (
                            <div className="wb-action-strip" data-testid="confirm-action-strip">
                              <div className="wb-as-row">
                                <span className="wb-as-title">
                                  节点已完成，请确认是否继续下一节点
                                </span>
                                <div className="wb-as-btns">
                                  <button
                                    type="button"
                                    className="wb-btn wb-btn-xs"
                                    onClick={() => {
                                      setReworkOpenNodeId((prev) =>
                                        prev === node.id ? null : node.id,
                                      );
                                      setReworkTargetId(node.id);
                                    }}
                                  >
                                    要求返工
                                  </button>
                                  <button
                                    type="button"
                                    className="wb-btn wb-btn-xs wb-btn-primary"
                                    disabled={busyControl}
                                    onClick={() => void handleApproveCheckpoint()}
                                  >
                                    {WbIcons.check} 确认继续
                                  </button>
                                </div>
                              </div>

                              {reworkOpenNodeId === node.id ? (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                  <div className="wb-f-grid2">
                                    <select
                                      className="wb-select"
                                      value={reworkTargetId}
                                      onChange={(e) => setReworkTargetId(e.target.value)}
                                      aria-label="选择返工起始节点"
                                    >
                                      {currentTask.nodes
                                        .slice(0, idx + 1)
                                        .map((n, j) => (
                                          <option key={n.id} value={n.id}>
                                            回退到 #{j + 1} {n.name}
                                          </option>
                                        ))}
                                    </select>
                                    <input
                                      className="wb-input"
                                      placeholder="输入返工修改意见…"
                                      value={reworkNote}
                                      onChange={(e) => setReworkNote(e.target.value)}
                                      aria-label="返工修改意见"
                                    />
                                  </div>
                                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                                    <button
                                      type="button"
                                      className="wb-btn wb-btn-xs"
                                      onClick={() => setReworkOpenNodeId(null)}
                                    >
                                      取消
                                    </button>
                                    <button
                                      type="button"
                                      className="wb-btn wb-btn-xs wb-btn-primary"
                                      disabled={!reworkNote.trim() || busyControl}
                                      onClick={() => void handleReworkSubmit()}
                                    >
                                      提交返工
                                    </button>
                                  </div>
                                </div>
                              ) : null}
                            </div>
                          ) : null}

                          {/* Failed Node Single-Step Retry Strip */}
                          {currentTask.executor === 'workbench' && node.status === 'failed' ? (
                            <div className="wb-action-strip rose" data-testid="retry-action-strip">
                              <div className="wb-as-row">
                                <span className="wb-as-title">
                                  节点失败：{node.errorMessage || '执行异常'}
                                </span>
                                <button
                                  type="button"
                                  className="wb-btn wb-btn-xs wb-btn-primary"
                                  disabled={busyControl}
                                  onClick={() => void handleRetryNode(node.id)}
                                >
                                  仅重试此节点
                                </button>
                              </div>
                              <div className="wb-adv-grid" style={{ borderTop: 'none', paddingTop: 0 }}>
                                <div className="wb-f-grp" style={{ marginBottom: 0 }}>
                                  <label style={{ fontSize: 11, color: 'var(--text-t)' }}>Agent</label>
                                  <div className="wb-select-with-icon">
                                    <AgentIcon agentId={retryOv.driver} size="sm" />
                                    <select
                                      className="wb-select"
                                      aria-label="重试 Agent"
                                      value={retryOv.driver}
                                      onChange={(e) => {
                                        const nextDrv = e.target.value;
                                        const ag = agentMap.get(nextDrv);
                                        const nextModel = ag?.models[0] ?? 'default';
                                        const nextEff = ag?.efforts[0] ?? 'high';
                                        setRetryOverrides((prev) => ({
                                          ...prev,
                                          [node.id]: {
                                            driver: nextDrv,
                                            model: nextModel,
                                            effort: nextEff,
                                          },
                                        }));
                                      }}
                                    >
                                      {(agentsSnapshot?.agents ?? []).map((a) => (
                                        <option
                                          key={a.id}
                                          value={a.id}
                                          disabled={a.status === 'unsupported' && retryOv.driver !== a.id}
                                        >
                                          {a.name}
                                          {a.status === 'unsupported' ? '（未注册驱动）' : ''}
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                </div>
                                <div className="wb-f-grp" style={{ marginBottom: 0 }}>
                                  <label style={{ fontSize: 11, color: 'var(--text-t)' }}>模型</label>
                                  <select
                                    className="wb-select"
                                    aria-label="重试模型"
                                    value={retryOv.model}
                                    onChange={(e) =>
                                      setRetryOverrides((prev) => ({
                                        ...prev,
                                        [node.id]: { ...retryOv, model: e.target.value },
                                      }))
                                    }
                                  >
                                    {retryModels.map((m) => (
                                      <option key={m} value={m}>
                                        {m}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                                <div className="wb-f-grp" style={{ marginBottom: 0 }}>
                                  <label style={{ fontSize: 11, color: 'var(--text-t)' }}>思考等级 (Effort)</label>
                                  <select
                                    className="wb-select"
                                    aria-label="重试 Effort"
                                    value={retryOv.effort}
                                    onChange={(e) =>
                                      setRetryOverrides((prev) => ({
                                        ...prev,
                                        [node.id]: { ...retryOv, effort: e.target.value },
                                      }))
                                    }
                                  >
                                    {retryEfforts.map((ef) => (
                                      <option key={ef} value={ef}>
                                        {ef}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                              </div>
                            </div>
                          ) : null}
                        </article>
                      );
                    })}

                    {/* Queued constraints notice */}
                    {currentTask.queuedConstraints.length > 0 ? (
                      <div className="wb-action-strip indigo" style={{ marginLeft: 0 }}>
                        <div className="wb-as-title">
                          待注入约束（{currentTask.queuedConstraints.length} 条，将在下一节点自动注入）
                        </div>
                        {currentTask.queuedConstraints.map((c) => (
                          <div key={c.id} style={{ fontSize: 12, color: 'var(--text-s)' }}>
                            • {c.content}
                          </div>
                        ))}
                      </div>
                    ) : null}

                    {/* Post-completion Follow-up Turns */}
                    {currentTask.followUps.map((turn) => (
                      <div key={turn.id} style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
                        <div className="wb-user-bubble" style={{ marginBottom: 2 }}>
                          {turn.userText}
                        </div>
                        <div className="wb-node-block" style={{ borderBottom: 'none' }}>
                          <div className="wb-nb-head">
                            <div className="wb-nb-left">
                              <span className="wb-role-dot" style={{ background: roleColor(turn.roleId) }} />
                              <span className="wb-nb-title">追问回复 · {turn.roleId}</span>
                              <span className="wb-ag-chip wb-nb-model">
                                <AgentIcon agentId={turn.driver} size="sm" />
                                <span>
                                  {turn.driver}/{turn.model ?? 'default'}
                                </span>
                              </span>
                            </div>
                          </div>
                          <div className="wb-nb-body">{turn.assistantText}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <OrchestratorSessionPanel
                  projectId={activeProjectId ?? undefined}
                  runId={currentTask.runId}
                  refreshKey={sessionRefreshKey}
                  showComposer={
                    currentTask.executor !== 'workbench' ||
                    !['running', 'paused', 'passed'].includes(currentTask.status) ||
                    currentTask.blueprintStatus === 'review' ||
                    currentTask.blueprintStatus === 'planning'
                  }
                  onTaskChanged={async () => {
                    await refreshActiveTask(currentTask.runId);
                    await refreshTaskList();
                  }}
                />

                {/* Bottom Contextual Composer */}
                {currentTask.executor === 'workbench' &&
                (currentTask.status === 'running' ||
                  currentTask.status === 'paused' ||
                  currentTask.status === 'passed') &&
                currentTask.blueprintStatus !== 'review' &&
                currentTask.blueprintStatus !== 'planning' ? (
                  <div className="wb-composer-wrap">
                    {composerError ? (
                      <div
                        className="wb-action-strip rose"
                        style={{ margin: '0 0 8px 0' }}
                        data-testid="composer-error"
                      >
                        <div className="wb-as-row">
                          <span className="wb-as-title">{composerError}</span>
                          <button
                            type="button"
                            className="wb-btn wb-btn-xs"
                            onClick={() => setComposerError(null)}
                          >
                            关闭
                          </button>
                        </div>
                      </div>
                    ) : null}
                    <div className="wb-composer">
                      <textarea
                        placeholder={currentTask.status === 'passed'
                          ? '描述下一个目标；以“追问:”开头可继续当前任务…'
                          : '补充约束、答复提问或询问任务状态…'}
                        value={composerText}
                        onChange={(e) => {
                          setComposerText(e.target.value);
                          if (composerError) setComposerError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing) return;
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            void handleTaskComposerSend();
                          }
                        }}
                        rows={2}
                        aria-label={currentTask.status === 'passed' ? '继续追问' : '补充约束'}
                        data-testid="orchestrator-session-input"
                      />
                      <div className="wb-composer-foot">
                        <div className="wb-composer-left">
                          {currentTask.status === 'passed' ? (
                            <select
                              className="wb-ghost-select"
                              value={followUpRoleId}
                              onChange={(e) => setFollowUpRoleId(e.target.value)}
                              aria-label="选择追问角色"
                            >
                              {roles.map((r) => (
                                <option key={r.id} value={r.id}>
                                  {r.name}
                                </option>
                              ))}
                            </select>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          className="wb-send-btn"
                          disabled={!composerText.trim() || sendingComposer}
                          onClick={() => void handleTaskComposerSend()}
                          aria-label="发送"
                          data-testid="orchestrator-session-send-btn"
                        >
                          {WbIcons.send}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Right Vertical Progress Rail (Mode B, > 900px) */}
              {railSteps.length > 0 && effectiveRailMode === 'right' ? (
                <RightVerticalRail
                  steps={railSteps}
                  slim={rightRailSlim}
                  onToggleSlim={() => setRightRailSlim((v) => !v)}
                  onSwitchToTop={() => void handleUpdatePrefs({ railMode: 'top' })}
                  onSelectNode={scrollToNode}
                  onInspectNode={(nodeId) => openInspector('ctx', { nodeId })}
                />
              ) : null}
            </div>
            </div>
          </>
        )}
      </main>

      {/* ── Right Inspector Drawer (Docs / Context) ── */}
      {!isSettingsRoute && currentTask && drawerTab !== null ? (
        <InspectorDrawer
          runId={currentTask.runId}
          tab={drawerTab}
          readOnly={currentTask.executor !== 'workbench'}
          nodes={currentTask.nodes}
          documents={currentTask.documents}
          activeHandoff={currentTask.activeHandoff ?? null}
          evidenceItems={currentTask.evidenceItems ?? []}
          selectedDocId={selectedDocId}
          selectedNodeId={selectedCtxNodeId}
          onTabChange={(t) => setDrawerTab(t)}
          onSelectDoc={(id) => setSelectedDocId(id)}
          onSelectNode={(id) => setSelectedCtxNodeId(id)}
          onClose={() => setDrawerTab(null)}
          onTaskMutated={async () => {
            if (routeRunIdRef.current === currentTask.runId) {
              await refreshActiveTask(currentTask.runId);
            }
            await refreshTaskList();
          }}
          onNotify={notify}
        />
      ) : null}

      {/* Code Diff & Line-Level Review Modal (M1a D4) */}
      {diffOpen && currentTask ? (
        <CodeDiffView
          key={`${activeProjectId}:${currentTask.runId}`}
          runId={currentTask.runId}
          nodes={currentTask.nodes.map((n) => ({ id: n.id, name: n.name, role: n.role }))}
          decisionVersion={currentTask.decisionVersion}
          hasActiveWorktree={Boolean(currentTask.activeWorktreePath || currentTask.mergeConflict)}
          onClose={() => setDiffOpen(false)}
          onSubmitted={async () => {
            await refreshActiveTask(currentTask.runId);
            await refreshTaskList();
          }}
          onNotify={notify}
        />
      ) : null}

      {/* Needs-You Unified Cross-Project Inbox Modal (M1b) */}
      {inboxOpen ? (
        <NeedsYouInboxModal
          items={inboxItems}
          partialErrors={inboxPartialErrors}
          loading={inboxLoading}
          onRefresh={refreshInbox}
          onOpenTask={(projectId, runId) => {
            if (projectId && projectId !== activeProjectId) {
              setActiveProjectId(projectId);
              setRpcProjectId(projectId);
              try {
                localStorage.setItem('tekon.workbench.projectId', projectId);
              } catch {
                // ignore
              }
            }
            navigate(`/tasks/${encodeURIComponent(runId)}`);
          }}
          onClose={() => setInboxOpen(false)}
          onNotify={notify}
        />
      ) : null}

      {/* Mobile PWA Bottom Navigation Bar (<= 768px) */}
      <nav className="wb-mobile-nav" aria-label="移动端快捷导航" data-testid="mobile-pwa-nav">
        <button
          type="button"
          className={`wb-mnav-item ${!isSettingsRoute && !inboxOpen && sidebarOpen ? 'active' : ''}`}
          onClick={() => {
            setInboxOpen(false);
            toggleSidebar();
          }}
        >
          <span>任务</span>
        </button>
        <button
          type="button"
          className={`wb-mnav-item ${inboxOpen ? 'active' : ''}`}
          onClick={() => {
            setSidebarOpen(false);
            void refreshInbox();
            setInboxOpen(true);
          }}
        >
          <span>待办{inboxItems.length > 0 ? ` (${inboxItems.length})` : ''}</span>
        </button>
        <button
          type="button"
          className={`wb-mnav-item ${!isSettingsRoute && !routeRunId && !inboxOpen ? 'active' : ''}`}
          onClick={() => {
            setSidebarOpen(false);
            setInboxOpen(false);
            navigate('/');
          }}
        >
          <span>新任务</span>
        </button>
        <button
          type="button"
          className={`wb-mnav-item ${isSettingsRoute ? 'active' : ''}`}
          onClick={() => {
            setSidebarOpen(false);
            setInboxOpen(false);
            navigate('/settings/workflows');
          }}
        >
          <span>设置</span>
        </button>
      </nav>

      {/* Toast */}
      {toast ? (
        <div className="wb-toast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
    </div>
  );
}
