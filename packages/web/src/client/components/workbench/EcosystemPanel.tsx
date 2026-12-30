import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../../context/auth-context.js';
import { getRpcSessionToken, rpc } from '../../lib/rpc-client.js';
import type { HubProjectItem } from './HubPanels.js';

interface AcpSpecView {
  id: string;
  name: string;
  command: string;
  args: string[];
  description?: string;
}

interface AcpProbeView {
  available: boolean;
  command: string;
  args: string[];
  protocolVersion: number | null;
  agentName: string | null;
  agentVersion: string | null;
  capabilities: Record<string, unknown>;
  error?: string;
}

interface ContainerRuntimeProbeView {
  kind: string;
  available: boolean;
  version: string | null;
  reason?: string;
}

interface SandboxPreflightView {
  available: boolean;
  preferredRuntime: string | null;
  runtimes: ContainerRuntimeProbeView[];
  reason: string;
}

interface HubUserView {
  id: string;
  username: string;
  displayName: string;
  email: string | null;
  globalRole: 'owner' | 'admin' | 'maintainer' | 'operator' | 'viewer';
  status: 'active' | 'disabled';
  memberships: Array<{ projectId: string; role: string; updatedAt: string }>;
  createdAt: string;
}

interface ProjectMemoryView {
  id: string;
  category: 'architecture' | 'convention' | 'pitfall' | 'decision';
  title: string;
  content: string;
  tags: string[];
  pinned: boolean;
  updatedAt: string;
}

interface ModelRecItem {
  roleId: string;
  driver: string;
  model: string;
  sampleCount: number;
  passCount: number;
  passRate: number;
  smoothedPassRate: number;
  avgDurationMs: number;
  confidence: string;
  circuitOpen: boolean;
  reason: string;
}

interface EvalRecommendReportView {
  generatedAt: string;
  totalAttemptsAnalyzed: number;
  byRole: Record<string, ModelRecItem[]>;
}

interface RetentionPlanView {
  evaluatedAt: string;
  policy: { maxAgeDays: number; keepMinRuns: number };
  eligibleRuns: Array<{ runId: string; status: string; ageDays: number; estimatedBytes: number }>;
  protectedRuns: Array<{ runId: string; status: string; reason: string }>;
  estimatedReclaimBytes: number;
}

const ROLE_LABELS: Record<string, string> = {
  owner: '所有者',
  admin: '管理员',
  maintainer: '审批者',
  operator: '执行者',
  viewer: '只读',
};

const CATEGORY_LABELS: Record<string, string> = {
  architecture: '架构',
  convention: '规范',
  pitfall: '避坑',
  decision: '决策',
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Compact ACP agent section embedded inside Environment & Tools */
export function AcpAgentsSection({ onNotify }: { onNotify: (msg: string) => void }) {
  const { token } = useAuth();
  const authGenRef = useRef(0);
  const [specs, setSpecs] = useState<AcpSpecView[]>([]);
  const [probes, setProbes] = useState<Record<string, AcpProbeView>>({});
  const [probingId, setProbingId] = useState<string | null>(null);

  useEffect(() => {
    authGenRef.current += 1;
    const gen = authGenRef.current;
    const pinnedToken = getRpcSessionToken();
    setSpecs([]);
    setProbes({});
    void rpc
      .callWithOptions('acp.list', undefined, { token: pinnedToken })
      .then((res) => {
        if (gen === authGenRef.current) {
          setSpecs(res.specs as unknown as AcpSpecView[]);
        }
      })
      .catch(() => {});
  }, [token]);

  if (specs.length === 0) return null;

  async function handleProbe(specId: string) {
    setProbingId(specId);
    const gen = authGenRef.current;
    try {
      const res = await rpc.call('acp.probe', { specId, timeoutMs: 8_000 });
      if (gen !== authGenRef.current) return;
      const probe = res.probe as unknown as AcpProbeView;
      setProbes((prev) => ({ ...prev, [specId]: probe }));
      onNotify(
        probe.available
          ? `握手成功：${probe.agentName ?? specId} ${probe.agentVersion ?? ''}`
          : `探测失败：${probe.error ?? '不可用'}`,
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '探测失败');
    } finally {
      setProbingId(null);
    }
  }

  return (
    <div className="wb-section">
      <div className="wb-section-head">
        <span className="wb-section-title">ACP 服务端</span>
      </div>
      <div className="wb-flat-list">
        {specs.map((spec) => {
          const probe = probes[spec.id];
          return (
            <div key={spec.id} className="wb-flat-row">
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 13 }}>{spec.name}</strong>
                  <span className="wb-mono" style={{ color: 'var(--text-t)' }}>
                    {spec.command} {spec.args.join(' ')}
                  </span>
                  {probe ? (
                    <span
                      className={`wb-badge ${probe.available ? 'wb-badge-ok' : 'wb-badge-err'}`}
                      data-testid={`acp-probe-badge-${spec.id}`}
                    >
                      {probe.available ? `就绪 ${probe.agentVersion ?? ''}` : '不可用'}
                    </span>
                  ) : null}
                </div>
                {probe && !probe.available && probe.error ? (
                  <div style={{ fontSize: 11.5, color: 'var(--fail-t)', marginTop: 2 }}>{probe.error}</div>
                ) : null}
              </div>
              <button
                type="button"
                className="wb-btn wb-btn-xs"
                data-testid={`acp-probe-btn-${spec.id}`}
                disabled={probingId === spec.id}
                onClick={() => void handleProbe(spec.id)}
              >
                {probingId === spec.id ? '握手中…' : '探测'}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export type GovernanceSection = 'rbac' | 'memory' | 'diagnostics';

export function EcosystemSettingsPanel({
  projects,
  activeProjectId,
  section,
  onNotify,
}: {
  projects: HubProjectItem[];
  activeProjectId?: string;
  section: GovernanceSection;
  onNotify: (msg: string) => void;
}) {
  const { token } = useAuth();
  const authGenRef = useRef(0);
  const scopeGenRef = useRef(0);
  const loadSeqRef = useRef(0);

  const [selectedProjectId, setSelectedProjectId] = useState<string>(() =>
    activeProjectId && projects.some((p) => p.id === activeProjectId) ? activeProjectId : '',
  );
  const lastActivePropRef = useRef<string | undefined>(activeProjectId);

  useEffect(() => {
    if (activeProjectId !== lastActivePropRef.current) {
      lastActivePropRef.current = activeProjectId;
      if (activeProjectId && projects.some((p) => p.id === activeProjectId)) {
        setSelectedProjectId(activeProjectId);
      } else if (!activeProjectId) {
        setSelectedProjectId('');
      }
    }
  }, [activeProjectId, projects]);

  useEffect(() => {
    setSelectedProjectId((prev) => {
      if (prev && projects.some((p) => p.id === prev)) return prev;
      if (activeProjectId && projects.some((p) => p.id === activeProjectId)) return activeProjectId;
      return projects[0]?.id ?? '';
    });
  }, [projects, activeProjectId]);

  const targetProject = projects.find((p) => p.id === selectedProjectId) ?? null;
  const targetProjectId = targetProject?.id ?? '';

  const [sandboxPreflight, setSandboxPreflight] = useState<SandboxPreflightView | null>(null);
  const [users, setUsers] = useState<HubUserView[]>([]);
  const [newUsername, setNewUsername] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newGlobalRole, setNewGlobalRole] = useState<'operator' | 'viewer' | 'maintainer' | 'admin'>('operator');
  const [grantRoleByUser, setGrantRoleByUser] = useState<Record<string, string>>({});
  const [issuedUserToken, setIssuedUserToken] = useState<{
    username: string;
    effectiveRole: string;
    plaintextToken: string;
  } | null>(null);

  const [memories, setMemories] = useState<ProjectMemoryView[]>([]);
  const [memCategory, setMemCategory] = useState<'architecture' | 'convention' | 'pitfall' | 'decision'>('architecture');
  const [memTitle, setMemTitle] = useState('');
  const [memContent, setMemContent] = useState('');
  const [memPinned, setMemPinned] = useState(true);

  const [evalReport, setEvalReport] = useState<EvalRecommendReportView | null>(null);
  const [retentionPlan, setRetentionPlan] = useState<RetentionPlanView | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  const loadAll = useCallback(async () => {
    const authGen = authGenRef.current;
    const seq = ++loadSeqRef.current;
    const pinnedToken = getRpcSessionToken();
    const projArg = targetProjectId ? { projectId: targetProjectId } : {};
    const [sRes, uRes, mRes, eRes, rRes] = await Promise.allSettled([
      rpc.callWithOptions('sandbox.preflight', undefined, { token: pinnedToken }),
      rpc.callWithOptions('user.list', { includeDisabled: true }, { token: pinnedToken }),
      targetProjectId
        ? rpc.callWithOptions('memory.list', { ...projArg, limit: 100 }, { token: pinnedToken })
        : Promise.resolve({ entries: [] }),
      targetProjectId
        ? rpc.callWithOptions('eval.recommendModels', projArg, { token: pinnedToken })
        : Promise.resolve({ report: { generatedAt: '', totalAttemptsAnalyzed: 0, byRole: {} } }),
      targetProjectId
        ? rpc.callWithOptions('retention.plan', { ...projArg, maxAgeDays: 30, keepMinRuns: 10 }, { token: pinnedToken })
        : Promise.resolve({ plan: null }),
    ]);
    if (authGen !== authGenRef.current || seq !== loadSeqRef.current) return;
    setSandboxPreflight(sRes.status === 'fulfilled' ? (sRes.value.preflight as unknown as SandboxPreflightView) : null);
    setUsers(uRes.status === 'fulfilled' ? (uRes.value.users as unknown as HubUserView[]) : []);
    setMemories(mRes.status === 'fulfilled' ? (mRes.value.entries as unknown as ProjectMemoryView[]) : []);
    setEvalReport(eRes.status === 'fulfilled' ? (eRes.value.report as unknown as EvalRecommendReportView) : null);
    setRetentionPlan(rRes.status === 'fulfilled' ? ((rRes.value.plan as unknown as RetentionPlanView) ?? null) : null);
  }, [targetProjectId]);

  useEffect(() => {
    authGenRef.current += 1;
    scopeGenRef.current += 1;
    loadSeqRef.current += 1;
    setSandboxPreflight(null);
    setUsers([]);
    setNewUsername('');
    setNewDisplayName('');
    setGrantRoleByUser({});
    setIssuedUserToken(null);
    setMemories([]);
    setMemTitle('');
    setMemContent('');
    setEvalReport(null);
    setRetentionPlan(null);
    setBusyAction(false);
    void loadAll();
    return () => {
      authGenRef.current += 1;
      scopeGenRef.current += 1;
      loadSeqRef.current += 1;
    };
  }, [token, loadAll]);

  useEffect(() => {
    // Isolate project-scoped drafts & cancel stale in-flight project mutations when switching target project
    scopeGenRef.current += 1;
    setIssuedUserToken(null);
    setMemTitle('');
    setMemContent('');
    setBusyAction(false);
  }, [targetProjectId]);

  async function handleCreateUser() {
    if (!newUsername.trim() || !newDisplayName.trim()) {
      onNotify('请填写用户名和显示名称');
      return;
    }
    const authGen = authGenRef.current;
    const scopeGen = scopeGenRef.current;
    const pinnedToken = getRpcSessionToken();
    setBusyAction(true);
    try {
      const res = await rpc.callWithOptions(
        'user.create',
        {
          username: newUsername.trim(),
          displayName: newDisplayName.trim(),
          globalRole: newGlobalRole,
        },
        { token: pinnedToken },
      );
      if (authGen !== authGenRef.current || scopeGen !== scopeGenRef.current) return;
      const created = res.user as unknown as HubUserView;
      setNewUsername('');
      setNewDisplayName('');
      await loadAll();
      if (authGen !== authGenRef.current || scopeGen !== scopeGenRef.current) return;
      onNotify(`已添加「${created.displayName}」`);
    } catch (err) {
      if (authGen === authGenRef.current && scopeGen === scopeGenRef.current) {
        onNotify(err instanceof Error ? err.message : '添加成员失败');
      }
    } finally {
      if (authGen === authGenRef.current && scopeGen === scopeGenRef.current) {
        setBusyAction(false);
      }
    }
  }

  async function handleGrantProjectRole(userId: string) {
    if (!targetProjectId) return;
    const role = (grantRoleByUser[userId] || 'maintainer') as 'owner' | 'admin' | 'maintainer' | 'operator' | 'viewer';
    const authGen = authGenRef.current;
    const scopeGen = scopeGenRef.current;
    const pinnedToken = getRpcSessionToken();
    const pinnedProjectId = targetProjectId;
    setBusyAction(true);
    try {
      await rpc.callWithOptions(
        'user.grantProjectRole',
        { userId, projectId: pinnedProjectId, role },
        { token: pinnedToken },
      );
      if (authGen !== authGenRef.current || scopeGen !== scopeGenRef.current) return;
      await loadAll();
      if (authGen !== authGenRef.current || scopeGen !== scopeGenRef.current) return;
      onNotify('已更新项目角色');
    } catch (err) {
      if (authGen === authGenRef.current && scopeGen === scopeGenRef.current) {
        onNotify(err instanceof Error ? err.message : '更新失败');
      }
    } finally {
      if (authGen === authGenRef.current && scopeGen === scopeGenRef.current) {
        setBusyAction(false);
      }
    }
  }

  async function handleIssueUserToken(u: HubUserView) {
    const projectIds = targetProjectId ? [targetProjectId] : u.memberships.map((m) => m.projectId);
    if (projectIds.length === 0) return;
    const authGen = authGenRef.current;
    const scopeGen = scopeGenRef.current;
    const pinnedToken = getRpcSessionToken();
    setBusyAction(true);
    try {
      const res = await rpc.callWithOptions(
        'user.issueToken',
        { userId: u.id, projectIds, ttlDays: 30 },
        { token: pinnedToken },
      );
      if (authGen !== authGenRef.current || scopeGen !== scopeGenRef.current) return;
      setIssuedUserToken({
        username: u.username,
        effectiveRole: res.effectiveRole,
        plaintextToken: res.plaintextToken,
      });
      onNotify(`已为 ${u.username} 签发令牌`);
    } catch (err) {
      if (authGen === authGenRef.current && scopeGen === scopeGenRef.current) {
        onNotify(err instanceof Error ? err.message : '签发失败');
      }
    } finally {
      if (authGen === authGenRef.current && scopeGen === scopeGenRef.current) {
        setBusyAction(false);
      }
    }
  }

  async function handleDisableUser(u: HubUserView) {
    const authGen = authGenRef.current;
    const scopeGen = scopeGenRef.current;
    const pinnedToken = getRpcSessionToken();
    setBusyAction(true);
    try {
      const res = await rpc.callWithOptions('user.disable', { userId: u.id }, { token: pinnedToken });
      if (authGen !== authGenRef.current || scopeGen !== scopeGenRef.current) return;
      await loadAll();
      if (authGen !== authGenRef.current || scopeGen !== scopeGenRef.current) return;
      onNotify(`已禁用 ${u.username}（吊销 ${res.revokedPrincipals} 个令牌）`);
    } catch (err) {
      if (authGen === authGenRef.current && scopeGen === scopeGenRef.current) {
        onNotify(err instanceof Error ? err.message : '禁用失败');
      }
    } finally {
      if (authGen === authGenRef.current && scopeGen === scopeGenRef.current) {
        setBusyAction(false);
      }
    }
  }

  async function handleAddMemory() {
    if (!targetProjectId || !memTitle.trim() || !memContent.trim()) return;
    const authGen = authGenRef.current;
    const scopeGen = scopeGenRef.current;
    const pinnedToken = getRpcSessionToken();
    const pinnedProjectId = targetProjectId;
    setBusyAction(true);
    try {
      await rpc.callWithOptions(
        'memory.add',
        {
          projectId: pinnedProjectId,
          category: memCategory,
          title: memTitle.trim(),
          content: memContent.trim(),
          pinned: memPinned,
        },
        { token: pinnedToken },
      );
      if (authGen !== authGenRef.current || scopeGen !== scopeGenRef.current) return;
      setMemTitle('');
      setMemContent('');
      await loadAll();
      if (authGen !== authGenRef.current || scopeGen !== scopeGenRef.current) return;
      onNotify('已保存记忆');
    } catch (err) {
      if (authGen === authGenRef.current && scopeGen === scopeGenRef.current) {
        onNotify(err instanceof Error ? err.message : '保存失败');
      }
    } finally {
      if (authGen === authGenRef.current && scopeGen === scopeGenRef.current) {
        setBusyAction(false);
      }
    }
  }

  async function handleTogglePinMemory(id: string) {
    if (!targetProjectId) return;
    const authGen = authGenRef.current;
    const scopeGen = scopeGenRef.current;
    const pinnedToken = getRpcSessionToken();
    const pinnedProjectId = targetProjectId;
    setBusyAction(true);
    try {
      await rpc.callWithOptions(
        'memory.togglePin',
        { projectId: pinnedProjectId, id },
        { token: pinnedToken },
      );
      if (authGen !== authGenRef.current || scopeGen !== scopeGenRef.current) return;
      await loadAll();
    } catch (err) {
      if (authGen === authGenRef.current && scopeGen === scopeGenRef.current) {
        onNotify(err instanceof Error ? err.message : '更新失败');
      }
    } finally {
      if (authGen === authGenRef.current && scopeGen === scopeGenRef.current) {
        setBusyAction(false);
      }
    }
  }

  async function handleRemoveMemory(id: string) {
    if (!targetProjectId) return;
    const authGen = authGenRef.current;
    const scopeGen = scopeGenRef.current;
    const pinnedToken = getRpcSessionToken();
    const pinnedProjectId = targetProjectId;
    setBusyAction(true);
    try {
      await rpc.callWithOptions(
        'memory.remove',
        { projectId: pinnedProjectId, id },
        { token: pinnedToken },
      );
      if (authGen !== authGenRef.current || scopeGen !== scopeGenRef.current) return;
      await loadAll();
      if (authGen !== authGenRef.current || scopeGen !== scopeGenRef.current) return;
      onNotify('已删除');
    } catch (err) {
      if (authGen === authGenRef.current && scopeGen === scopeGenRef.current) {
        onNotify(err instanceof Error ? err.message : '删除失败');
      }
    } finally {
      if (authGen === authGenRef.current && scopeGen === scopeGenRef.current) {
        setBusyAction(false);
      }
    }
  }

  const projectSelector = projects.length > 1 ? (
    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }} data-testid="ecosystem-project-scope-bar">
      <select
        className="wb-select"
        style={{ width: 'auto', minWidth: 130 }}
        aria-label="选择治理目标项目"
        data-testid="ecosystem-project-select"
        value={targetProjectId}
        onChange={(e) => setSelectedProjectId(e.target.value)}
      >
        {projects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    </div>
  ) : null;

  return (
    <div className="wb-card" data-testid="ecosystem-panel">
      {section === 'rbac' ? (
        <div data-testid="rbac-team-card">
          <div className="wb-section-head">
            <span className="wb-section-title">团队成员 ({users.length})</span>
            {projectSelector}
          </div>

          <div className="wb-grid-3-act">
            <input
              className="wb-input"
              placeholder="用户名"
              aria-label="团队成员用户名"
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
            />
            <input
              className="wb-input"
              placeholder="显示名称"
              aria-label="团队成员显示名称"
              value={newDisplayName}
              onChange={(e) => setNewDisplayName(e.target.value)}
            />
            <select
              className="wb-select"
              aria-label="全局角色"
              value={newGlobalRole}
              onChange={(e) => setNewGlobalRole(e.target.value as typeof newGlobalRole)}
            >
              <option value="viewer">只读</option>
              <option value="operator">执行</option>
              <option value="maintainer">审批</option>
              <option value="admin">管理</option>
            </select>
            <button
              type="button"
              className="wb-btn wb-btn-xs wb-btn-primary"
              data-testid="rbac-create-user-btn"
              disabled={busyAction || !newUsername.trim() || !newDisplayName.trim()}
              onClick={() => void handleCreateUser()}
            >
              添加
            </button>
          </div>

          {issuedUserToken ? (
            <div className="wb-action-strip indigo" style={{ marginLeft: 0, marginBottom: 12 }} data-testid="rbac-issued-token-box">
              <div className="wb-as-row">
                <span className="wb-mono" style={{ fontSize: 11.5, wordBreak: 'break-all' }}>
                  {issuedUserToken.plaintextToken}
                </span>
                <button
                  type="button"
                  className="wb-btn wb-btn-xs"
                  onClick={() => {
                    void navigator.clipboard?.writeText(issuedUserToken.plaintextToken);
                    onNotify('已复制令牌');
                  }}
                >
                  复制
                </button>
              </div>
            </div>
          ) : null}

          {users.length === 0 ? (
            <div className="wb-empty-note">暂无成员</div>
          ) : (
            <div className="wb-flat-list">
              {users.map((u) => (
                <div key={u.id} className="wb-flat-row" data-testid={`rbac-user-row-${u.username}`}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 13 }}>{u.displayName}</strong>
                    <span className="wb-mono" style={{ color: 'var(--text-t)' }}>@{u.username}</span>
                    <span className="wb-badge wb-badge-ok">{ROLE_LABELS[u.globalRole] ?? u.globalRole}</span>
                    {u.status !== 'active' ? <span className="wb-badge wb-badge-err">已禁用</span> : null}
                  </div>
                  {u.status === 'active' ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <select
                        className="wb-select"
                        style={{ width: 92 }}
                        aria-label={`为 ${u.username} 选择项目角色`}
                        value={grantRoleByUser[u.id] ?? 'maintainer'}
                        onChange={(e) => setGrantRoleByUser((prev) => ({ ...prev, [u.id]: e.target.value }))}
                      >
                        <option value="viewer">只读</option>
                        <option value="operator">执行</option>
                        <option value="maintainer">审批</option>
                      </select>
                      <button
                        type="button"
                        className="wb-btn wb-btn-xs"
                        data-testid={`rbac-grant-btn-${u.username}`}
                        disabled={busyAction || !targetProjectId}
                        onClick={() => void handleGrantProjectRole(u.id)}
                      >
                        授权
                      </button>
                      <button
                        type="button"
                        className="wb-btn wb-btn-xs"
                        data-testid={`rbac-token-btn-${u.username}`}
                        disabled={busyAction || !targetProjectId}
                        onClick={() => void handleIssueUserToken(u)}
                      >
                        令牌
                      </button>
                      <button
                        type="button"
                        className="wb-btn wb-btn-xs wb-btn-danger"
                        data-testid={`rbac-disable-btn-${u.username}`}
                        disabled={busyAction}
                        onClick={() => void handleDisableUser(u)}
                      >
                        禁用
                      </button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : section === 'memory' ? (
        <div data-testid="project-memory-card">
          <div className="wb-section-head">
            <span className="wb-section-title">项目记忆 ({memories.length})</span>
            {projectSelector}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
            <div style={{ display: 'grid', gridTemplateColumns: '110px minmax(0, 1fr) auto', gap: 8, alignItems: 'center' }}>
              <select
                className="wb-select"
                aria-label="记忆分类"
                value={memCategory}
                onChange={(e) => setMemCategory(e.target.value as typeof memCategory)}
              >
                <option value="architecture">架构</option>
                <option value="convention">规范</option>
                <option value="pitfall">避坑</option>
                <option value="decision">决策</option>
              </select>
              <input
                className="wb-input"
                placeholder="标题"
                aria-label="项目记忆标题"
                value={memTitle}
                onChange={(e) => setMemTitle(e.target.value)}
              />
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--text-s)', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={memPinned}
                  onChange={(e) => setMemPinned(e.target.checked)}
                />
                置顶
              </label>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="wb-input"
                style={{ flex: 1 }}
                placeholder="规则或约束内容…"
                aria-label="项目记忆内容"
                value={memContent}
                onChange={(e) => setMemContent(e.target.value)}
              />
              <button
                type="button"
                className="wb-btn wb-btn-xs wb-btn-primary"
                data-testid="memory-add-btn"
                disabled={busyAction || !targetProjectId || !memTitle.trim() || !memContent.trim()}
                onClick={() => void handleAddMemory()}
              >
                保存
              </button>
            </div>
          </div>

          {memories.length === 0 ? (
            <div className="wb-empty-note">暂无项目记忆</div>
          ) : (
            <div className="wb-flat-list">
              {memories.map((m) => (
                <div key={m.id} className="wb-flat-row" data-testid={`memory-row-${m.id}`}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span className="wb-badge wb-badge-ok">{CATEGORY_LABELS[m.category] ?? m.category}</span>
                      {m.pinned ? <span className="wb-badge-warn">置顶</span> : null}
                      <strong style={{ fontSize: 13 }}>{m.title}</strong>
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-s)', marginTop: 2 }}>{m.content}</div>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="wb-btn wb-btn-xs"
                      disabled={busyAction}
                      onClick={() => void handleTogglePinMemory(m.id)}
                    >
                      {m.pinned ? '取消置顶' : '置顶'}
                    </button>
                    <button
                      type="button"
                      className="wb-btn wb-btn-xs wb-btn-danger"
                      disabled={busyAction}
                      onClick={() => void handleRemoveMemory(m.id)}
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div>
          <div className="wb-section" data-testid="sandbox-preflight-card">
            <div className="wb-section-head">
              <span className="wb-section-title">容器运行时</span>
              {sandboxPreflight ? (
                <span className={sandboxPreflight.available ? 'wb-badge wb-badge-ok' : 'wb-badge-warn'}>
                  {sandboxPreflight.available ? sandboxPreflight.preferredRuntime : '不可用'}
                </span>
              ) : null}
            </div>
            {sandboxPreflight ? (
              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12.5 }}>
                {sandboxPreflight.runtimes.map((rt) => (
                  <span key={rt.kind} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <span className={`wb-s-dot ${rt.available ? 'done' : 'cancelled'}`} />
                    <span className="wb-mono">{rt.kind}</span>
                    <span style={{ color: 'var(--text-t)' }}>{rt.available ? rt.version || '就绪' : '未安装'}</span>
                  </span>
                ))}
              </div>
            ) : (
              <div className="wb-empty-note">检测中…</div>
            )}
          </div>

          <div className="wb-section" data-testid="eval-recommender-card">
            <div className="wb-section-head">
              <span className="wb-section-title">模型表现统计</span>
              {projectSelector}
            </div>
            {evalReport && Object.keys(evalReport.byRole).length > 0 ? (
              <div className="wb-flat-list">
                {Object.entries(evalReport.byRole).map(([roleId, recs]) => (
                  <div key={roleId} className="wb-flat-row">
                    <strong style={{ fontSize: 13 }}>{roleId}</strong>
                    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 12, color: 'var(--text-s)' }}>
                      {recs.map((r) => (
                        <span key={`${r.driver}:${r.model}`} className="wb-mono">
                          {r.driver}/{r.model} {(r.passRate * 100).toFixed(0)}% ({r.passCount}/{r.sampleCount})
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="wb-empty-note">暂无统计样本（{evalReport?.totalAttemptsAnalyzed ?? 0} 次）</div>
            )}
          </div>

          <div className="wb-section" data-testid="retention-preview-card">
            <div className="wb-section-head">
              <span className="wb-section-title">数据留存</span>
            </div>
            {retentionPlan ? (
              <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', fontSize: 12.5, color: 'var(--text-s)' }}>
                <span>保留 {retentionPlan.policy.maxAgeDays} 天 / 最近 {retentionPlan.policy.keepMinRuns} 次</span>
                <span>可清理 {retentionPlan.eligibleRuns.length} 项（{formatBytes(retentionPlan.estimatedReclaimBytes)}）</span>
                <span>受保护 {retentionPlan.protectedRuns.length} 项</span>
              </div>
            ) : (
              <div className="wb-empty-note">计算中…</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
