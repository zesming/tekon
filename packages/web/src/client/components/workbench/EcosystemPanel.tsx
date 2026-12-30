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
  owner: 'Owner',
  admin: 'Admin',
  maintainer: 'Maintainer',
  operator: 'Operator',
  viewer: 'Viewer',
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

export function EcosystemSettingsPanel({
  projects,
  activeProjectId,
  onNotify,
}: {
  projects: HubProjectItem[];
  activeProjectId?: string;
  onNotify: (msg: string) => void;
}) {
  const { token } = useAuth();
  const authGenRef = useRef(0);
  const loadSeqRef = useRef(0);

  // MF-9 + R2-7: Sync from external `activeProjectId` ONLY when `activeProjectId` changes;
  // preserve valid manual A -> B user selection independently!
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
      return '';
    });
  }, [projects, activeProjectId]);

  const targetProject = projects.find((p) => p.id === selectedProjectId) ?? null;
  const targetProjectId = targetProject?.id ?? '';

  const [acpSpecs, setAcpSpecs] = useState<AcpSpecView[]>([]);
  const [acpProbes, setAcpProbes] = useState<Record<string, AcpProbeView>>({});
  const [probingAcpId, setProbingAcpId] = useState<string | null>(null);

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
    const [aRes, sRes, uRes, mRes, eRes, rRes] = await Promise.allSettled([
      rpc.callWithOptions('acp.list', undefined, { token: pinnedToken }),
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
    if (aRes.status === 'fulfilled') {
      setAcpSpecs(aRes.value.specs as unknown as AcpSpecView[]);
    }
    if (sRes.status === 'fulfilled') {
      setSandboxPreflight(sRes.value.preflight as unknown as SandboxPreflightView);
    }
    if (uRes.status === 'fulfilled') {
      setUsers(uRes.value.users as unknown as HubUserView[]);
    } else {
      setUsers([]);
    }
    if (mRes.status === 'fulfilled') {
      setMemories(mRes.value.entries as unknown as ProjectMemoryView[]);
    } else {
      setMemories([]);
    }
    if (eRes.status === 'fulfilled') {
      setEvalReport(eRes.value.report as unknown as EvalRecommendReportView);
    } else {
      setEvalReport(null);
    }
    if (rRes.status === 'fulfilled') {
      setRetentionPlan((rRes.value.plan as unknown as RetentionPlanView) ?? null);
    } else {
      setRetentionPlan(null);
    }
  }, [targetProjectId]);

  useEffect(() => {
    authGenRef.current += 1;
    setAcpSpecs([]);
    setAcpProbes({});
    setSandboxPreflight(null);
    setUsers([]);
    setIssuedUserToken(null);
    setMemories([]);
    setEvalReport(null);
    setRetentionPlan(null);
    void loadAll();
  }, [token, loadAll]);

  async function handleProbeAcp(specId: string) {
    setProbingAcpId(specId);
    const authGen = authGenRef.current;
    try {
      const res = await rpc.call('acp.probe', { specId, timeoutMs: 8_000 });
      if (authGen !== authGenRef.current) return;
      const probe = res.probe as unknown as AcpProbeView;
      setAcpProbes((prev) => ({ ...prev, [specId]: probe }));
      if (probe.available) {
        onNotify(`ACP 握手成功：${probe.agentName ?? specId} ${probe.agentVersion ?? ''}`);
      } else {
        onNotify(`ACP 探测失败：${probe.error ?? '不可用'}`);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'ACP 探测失败');
    } finally {
      setProbingAcpId(null);
    }
  }

  async function handleCreateUser() {
    if (!newUsername.trim() || !newDisplayName.trim()) {
      onNotify('请填写用户名与显示名称');
      return;
    }
    setBusyAction(true);
    try {
      const res = await rpc.call('user.create', {
        username: newUsername.trim(),
        displayName: newDisplayName.trim(),
        globalRole: newGlobalRole,
      });
      const created = res.user as unknown as HubUserView;
      setNewUsername('');
      setNewDisplayName('');
      await loadAll();
      onNotify(`已创建成员「${created.displayName}」(${created.globalRole})`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '创建成员失败');
    } finally {
      setBusyAction(false);
    }
  }

  async function handleGrantProjectRole(userId: string) {
    if (!targetProjectId) {
      onNotify('请先在顶部选择目标项目后再授予项目角色');
      return;
    }
    const role = (grantRoleByUser[userId] || 'maintainer') as
      | 'owner'
      | 'admin'
      | 'maintainer'
      | 'operator'
      | 'viewer';
    setBusyAction(true);
    try {
      await rpc.call('user.grantProjectRole', {
        userId,
        projectId: targetProjectId,
        role,
      });
      await loadAll();
      onNotify(`已为项目「${targetProject?.name ?? targetProjectId}」授予角色 ${role}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '授予项目角色失败');
    } finally {
      setBusyAction(false);
    }
  }

  async function handleIssueUserToken(u: HubUserView) {
    const projectIds = targetProjectId
      ? [targetProjectId]
      : u.memberships.length > 0
        ? u.memberships.map((m) => m.projectId)
        : [];
    if (projectIds.length === 0) {
      onNotify('请先选择目标项目后再签发成员令牌');
      return;
    }
    setBusyAction(true);
    try {
      const res = await rpc.call('user.issueToken', {
        userId: u.id,
        projectIds,
        ttlDays: 30,
      });
      setIssuedUserToken({
        username: u.username,
        effectiveRole: res.effectiveRole,
        plaintextToken: res.plaintextToken,
      });
      onNotify(
        `已为 ${u.username} 签发项目 [${projectIds.join(', ')}] 令牌 (${res.effectiveRole})`,
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '签发成员令牌失败');
    } finally {
      setBusyAction(false);
    }
  }

  async function handleDisableUser(u: HubUserView) {
    setBusyAction(true);
    try {
      const res = await rpc.call('user.disable', { userId: u.id });
      await loadAll();
      onNotify(`已禁用 ${u.username}，联动吊销 ${res.revokedPrincipals} 个令牌`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '禁用成员失败');
    } finally {
      setBusyAction(false);
    }
  }

  async function handleAddMemory() {
    if (!targetProjectId) {
      onNotify('请先选择目标项目');
      return;
    }
    if (!memTitle.trim() || !memContent.trim()) {
      onNotify('请填写记忆标题与内容');
      return;
    }
    setBusyAction(true);
    try {
      await rpc.call('memory.add', {
        projectId: targetProjectId,
        category: memCategory,
        title: memTitle.trim(),
        content: memContent.trim(),
        pinned: memPinned,
      });
      setMemTitle('');
      setMemContent('');
      await loadAll();
      onNotify('已保存跨任务项目记忆');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '保存项目记忆失败');
    } finally {
      setBusyAction(false);
    }
  }

  async function handleTogglePinMemory(id: string) {
    if (!targetProjectId) return;
    setBusyAction(true);
    try {
      await rpc.call('memory.togglePin', { projectId: targetProjectId, id });
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '更新置顶失败');
    } finally {
      setBusyAction(false);
    }
  }

  async function handleRemoveMemory(id: string) {
    if (!targetProjectId) return;
    setBusyAction(true);
    try {
      await rpc.call('memory.remove', { projectId: targetProjectId, id });
      await loadAll();
      onNotify('已移除项目记忆条目');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '移除项目记忆失败');
    } finally {
      setBusyAction(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }} data-testid="ecosystem-panel">
      {/* 0. Explicit Target Project Scope Selector (MF-9) */}
      <div
        className="wb-card"
        data-testid="ecosystem-project-scope-bar"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 12.5, fontWeight: 600 }}>当前治理目标项目</span>
          <select
            className="wb-select"
            aria-label="选择治理目标项目"
            data-testid="ecosystem-project-select"
            value={targetProjectId}
            onChange={(e) => setSelectedProjectId(e.target.value)}
          >
            {!targetProjectId ? (
              <option value="">
                {projects.length === 0 ? '（无可用项目）' : '（请选择目标项目）'}
              </option>
            ) : null}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.id})
              </option>
            ))}
          </select>
        </div>
        <span style={{ fontSize: 11.5, color: 'var(--text-t)' }}>
          {targetProject
            ? `项目角色授予、令牌范围、记忆与留存均严格作用于「${targetProject.name}」`
            : '未选择有效项目，项目级变更已禁用'}
        </span>
      </div>
      {/* 1. Open Agent Ecosystem (ACP JSON-RPC 2.0) */}
      <div className="wb-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <span style={{ fontSize: 13.5, fontWeight: 600 }}>开放 Agent 生态（ACP JSON-RPC 2.0）</span>
          <span style={{ fontSize: 11.5, color: 'var(--text-t)' }}>仅读取 ~/.tekon/agents.yaml 受信声明</span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {acpSpecs.map((spec) => {
            const probe = acpProbes[spec.id];
            return (
              <div
                key={spec.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--border-s)',
                  background: 'var(--bg-subtle)',
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <strong style={{ fontSize: 12.5 }}>{spec.name}</strong>
                    <span className="wb-mono" style={{ fontSize: 11, color: 'var(--text-t)' }}>
                      {spec.command} {spec.args.join(' ')}
                    </span>
                    {probe ? (
                      <span
                        className={`wb-badge ${probe.available ? 'wb-badge-ok' : 'wb-badge-err'}`}
                        data-testid={`acp-probe-badge-${spec.id}`}
                      >
                        {probe.available
                          ? `就绪 · ${probe.agentName ?? spec.id} ${probe.agentVersion ?? ''} (v${probe.protocolVersion ?? 1})`
                          : `不可用`}
                      </span>
                    ) : null}
                  </div>
                  {spec.description ? (
                    <span style={{ fontSize: 11.5, color: 'var(--text-t)' }}>{spec.description}</span>
                  ) : null}
                  {probe && !probe.available && probe.error ? (
                    <span style={{ fontSize: 11, color: 'var(--danger)' }}>{probe.error}</span>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="wb-btn wb-btn-xs wb-btn-primary"
                  data-testid={`acp-probe-btn-${spec.id}`}
                  disabled={probingAcpId === spec.id}
                  onClick={() => void handleProbeAcp(spec.id)}
                >
                  {probingAcpId === spec.id ? '握手中…' : '探测握手'}
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* 2. Strong Container Sandbox Preflight */}
      <div className="wb-card" data-testid="sandbox-preflight-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <span style={{ fontSize: 13.5, fontWeight: 600 }}>强容器沙箱预检（Worker 隔离）</span>
          {sandboxPreflight ? (
            <span className={`wb-badge ${sandboxPreflight.available ? 'wb-badge-ok' : 'wb-badge-warn'}`}>
              {sandboxPreflight.available
                ? `可用 (${sandboxPreflight.preferredRuntime})`
                : '宿主机未安装容器运行时（Fail-Closed）'}
            </span>
          ) : null}
        </div>
        {sandboxPreflight ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {sandboxPreflight.runtimes.map((rt) => (
                <div
                  key={rt.kind}
                  style={{
                    padding: '6px 10px',
                    borderRadius: 6,
                    border: '1px solid var(--border-s)',
                    fontSize: 12,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <span className="wb-mono">{rt.kind}</span>
                  <span className={`wb-badge ${rt.available ? 'wb-badge-ok' : 'wb-badge-err'}`}>
                    {rt.available ? rt.version || '可用' : '未安装'}
                  </span>
                </div>
              ))}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-t)' }}>{sandboxPreflight.reason}</div>
          </div>
        ) : (
          <div style={{ fontSize: 12, color: 'var(--text-t)' }}>正在检测本机容器运行时…</div>
        )}
      </div>

      {/* 3. Multi-User Team RBAC */}
      <div className="wb-card" data-testid="rbac-team-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <span style={{ fontSize: 13.5, fontWeight: 600 }}>团队成员与 RBAC 权限</span>
          <span style={{ fontSize: 11.5, color: 'var(--text-t)' }}>
            共 {users.length} 名成员 · 角色派生最小权限令牌
          </span>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
          <input
            className="wb-input"
            style={{ width: 140 }}
            placeholder="用户名（如 alice）"
            aria-label="团队成员用户名"
            value={newUsername}
            onChange={(e) => setNewUsername(e.target.value)}
          />
          <input
            className="wb-input"
            style={{ width: 160 }}
            placeholder="显示名称（如 Alice）"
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
            <option value="viewer">viewer（只读）</option>
            <option value="operator">operator（执行）</option>
            <option value="maintainer">maintainer（审批）</option>
            <option value="admin">admin（管理）</option>
          </select>
          <button
            type="button"
            className="wb-btn wb-btn-xs wb-btn-primary"
            data-testid="rbac-create-user-btn"
            disabled={busyAction}
            onClick={() => void handleCreateUser()}
          >
            添加成员
          </button>
        </div>

        {issuedUserToken ? (
          <div
            data-testid="rbac-issued-token-box"
            style={{
              padding: '8px 10px',
              borderRadius: 8,
              border: '1px solid var(--accent)',
              background: 'var(--bg-subtle)',
              marginBottom: 10,
              fontSize: 12,
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: 4 }}>
              已为 {issuedUserToken.username} 签发一次性令牌（生效角色：{issuedUserToken.effectiveRole}）
            </div>
            <code className="wb-mono" style={{ wordBreak: 'break-all', fontSize: 11.5 }}>
              {issuedUserToken.plaintextToken}
            </code>
          </div>
        ) : null}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {users.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-t)' }}>暂无团队成员，可添加协作成员并按项目授予最小角色。</div>
          ) : (
            users.map((u) => (
              <div
                key={u.id}
                data-testid={`rbac-user-row-${u.username}`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--border-s)',
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 12.5 }}>{u.displayName}</strong>
                  <span className="wb-mono" style={{ fontSize: 11.5, color: 'var(--text-t)' }}>
                    @{u.username}
                  </span>
                  <span className="wb-badge wb-badge-ok">{ROLE_LABELS[u.globalRole] ?? u.globalRole}</span>
                  <span className={`wb-badge ${u.status === 'active' ? 'wb-badge-ok' : 'wb-badge-err'}`}>
                    {u.status === 'active' ? '活跃' : '已禁用'}
                  </span>
                  {u.memberships.map((m) => (
                    <span key={m.projectId} className="wb-badge wb-badge-warn">
                      {m.projectId}: {m.role}
                    </span>
                  ))}
                </div>
                {u.status === 'active' ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <select
                      className="wb-select"
                      aria-label={`为 ${u.username} 选择项目角色`}
                      value={grantRoleByUser[u.id] ?? 'maintainer'}
                      onChange={(e) =>
                        setGrantRoleByUser((prev) => ({ ...prev, [u.id]: e.target.value }))
                      }
                    >
                      <option value="viewer">viewer</option>
                      <option value="operator">operator</option>
                      <option value="maintainer">maintainer</option>
                    </select>
                    <button
                      type="button"
                      className="wb-btn wb-btn-xs"
                      data-testid={`rbac-grant-btn-${u.username}`}
                      disabled={busyAction || !targetProjectId}
                      onClick={() => void handleGrantProjectRole(u.id)}
                    >
                      授项目角色
                    </button>
                    <button
                      type="button"
                      className="wb-btn wb-btn-xs wb-btn-primary"
                      data-testid={`rbac-token-btn-${u.username}`}
                      disabled={busyAction || !targetProjectId}
                      onClick={() => void handleIssueUserToken(u)}
                    >
                      签发令牌
                    </button>
                    <button
                      type="button"
                      className="wb-btn wb-btn-xs"
                      data-testid={`rbac-disable-btn-${u.username}`}
                      disabled={busyAction}
                      onClick={() => void handleDisableUser(u)}
                    >
                      禁用
                    </button>
                  </div>
                ) : null}
              </div>
            ))
          )}
        </div>
      </div>

      {/* 4. Cross-Run Project Memory */}
      <div className="wb-card" data-testid="project-memory-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <span style={{ fontSize: 13.5, fontWeight: 600 }}>跨任务项目记忆（Project Memory）</span>
          <span style={{ fontSize: 11.5, color: 'var(--text-t)' }}>
            共 {memories.length} 条 · 自动脱敏拦截凭据并按相关性注入新任务
          </span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 10 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <select
              className="wb-select"
              aria-label="记忆分类"
              value={memCategory}
              onChange={(e) => setMemCategory(e.target.value as typeof memCategory)}
            >
              <option value="architecture">架构 (architecture)</option>
              <option value="convention">规范 (convention)</option>
              <option value="pitfall">避坑 (pitfall)</option>
              <option value="decision">决策 (decision)</option>
            </select>
            <input
              className="wb-input"
              style={{ flex: 1, minWidth: 180 }}
              placeholder="记忆标题（如：SQLite 写操作必须走 WriteQueue）"
              aria-label="项目记忆标题"
              value={memTitle}
              onChange={(e) => setMemTitle(e.target.value)}
            />
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={memPinned}
                onChange={(e) => setMemPinned(e.target.checked)}
              />
              置顶注入
            </label>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="wb-input"
              style={{ flex: 1 }}
              placeholder="具体规则或避坑细节（自动扫描敏感凭据，上限 8 KiB）"
              aria-label="项目记忆内容"
              value={memContent}
              onChange={(e) => setMemContent(e.target.value)}
            />
            <button
              type="button"
              className="wb-btn wb-btn-xs wb-btn-primary"
              data-testid="memory-add-btn"
              disabled={busyAction || !targetProjectId}
              onClick={() => void handleAddMemory()}
            >
              保存记忆
            </button>
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {memories.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-t)' }}>暂无项目记忆条目。</div>
          ) : (
            memories.map((m) => (
              <div
                key={m.id}
                data-testid={`memory-row-${m.id}`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--border-s)',
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className="wb-badge wb-badge-ok">{CATEGORY_LABELS[m.category] ?? m.category}</span>
                    {m.pinned ? <span className="wb-badge wb-badge-warn">置顶</span> : null}
                    <strong style={{ fontSize: 12.5 }}>{m.title}</strong>
                  </div>
                  <span style={{ fontSize: 12, color: 'var(--text-s)' }}>{m.content}</span>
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
                    className="wb-btn wb-btn-xs"
                    disabled={busyAction}
                    onClick={() => void handleRemoveMemory(m.id)}
                  >
                    删除
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      {/* 5. Eval Model Recommender & Lifecycle Retention Preview */}
      <div className="wb-f-grid2">
        <div className="wb-card" data-testid="eval-recommender-card">
          <div style={{ fontSize: 13.5, fontWeight: 600, marginBottom: 8 }}>Eval 模型推荐</div>
          {evalReport && Object.keys(evalReport.byRole).length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {Object.entries(evalReport.byRole).map(([roleId, recs]) => (
                <div key={roleId} style={{ fontSize: 12 }}>
                  <div style={{ fontWeight: 600, marginBottom: 2 }}>{roleId}</div>
                  {recs.map((r) => (
                    <div key={`${r.driver}:${r.model}`} style={{ color: 'var(--text-s)', fontSize: 11.5 }}>
                      {r.driver}/{r.model} · 通过率 {(r.passRate * 100).toFixed(0)}% ({r.passCount}/{r.sampleCount})
                      {r.circuitOpen ? ' · [熔断]' : ''}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : (
            <div style={{ fontSize: 12, color: 'var(--text-t)' }}>
              当前项目已分析 {evalReport?.totalAttemptsAnalyzed ?? 0} 次执行记录，运行更多任务后将自动给出各角色最优模型推荐。
            </div>
          )}
        </div>

        <div className="wb-card" data-testid="retention-preview-card">
          <div style={{ fontSize: 13.5, fontWeight: 600, marginBottom: 8 }}>生命周期留存预览（Dry-Run）</div>
          {retentionPlan ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-s)' }}>
              <div>
                策略：超过 <strong>{retentionPlan.policy.maxAgeDays}</strong> 天且保留最近{' '}
                <strong>{retentionPlan.policy.keepMinRuns}</strong> 次终态任务
              </div>
              <div>
                可清理任务：<strong>{retentionPlan.eligibleRuns.length}</strong> 个（预计释放{' '}
                {formatBytes(retentionPlan.estimatedReclaimBytes)}）
              </div>
              <div>
                受硬保护任务：<strong>{retentionPlan.protectedRuns.length}</strong> 个（活跃/未释放 worktree/人工改动/审计链永久保留）
              </div>
            </div>
          ) : (
            <div style={{ fontSize: 12, color: 'var(--text-t)' }}>正在计算留存计划…</div>
          )}
        </div>
      </div>
    </div>
  );
}
