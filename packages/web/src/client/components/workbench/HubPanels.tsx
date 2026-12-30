import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../../context/auth-context.js';
import { rpc } from '../../lib/rpc-client.js';
import { WbIcons } from './AgentIcon.js';

export interface HubProjectItem {
  id: string;
  name: string;
  repoPath: string;
  status: 'available' | 'unavailable' | 'uninitialized' | 'repo_mismatch';
}

export function ProjectSwitcher({
  projects,
  activeProjectId,
  workspaceFallbackName,
  workspaceFallbackPath,
  onSelectProject,
  onProjectsChanged,
  onNotify,
}: {
  projects: HubProjectItem[];
  activeProjectId: string | null;
  workspaceFallbackName: string;
  workspaceFallbackPath: string;
  onSelectProject: (projectId: string) => void;
  onProjectsChanged: () => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newRepoPath, setNewRepoPath] = useState('');
  const [newRepoName, setNewRepoName] = useState('');
  const [busy, setBusy] = useState(false);

  const activeProj = projects.find((p) => p.id === activeProjectId) ?? projects[0];
  const label = activeProj?.name || workspaceFallbackName;
  const fullPath = activeProj?.repoPath || workspaceFallbackPath;

  async function handleAddProject() {
    if (!newRepoPath.trim() || busy) return;
    setBusy(true);
    try {
      const res = await rpc.call('hub.addProject', {
        repoPath: newRepoPath.trim(),
        name: newRepoName.trim() || undefined,
      });
      const added = res.project as { id?: string; name?: string };
      setNewRepoPath('');
      setNewRepoName('');
      setAdding(false);
      await onProjectsChanged();
      if (added.id) onSelectProject(added.id);
      onNotify(`已添加项目「${added.name ?? newRepoPath}」`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '添加项目失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ position: 'relative', minWidth: 0, flex: 1 }}>
      <button
        type="button"
        className="wb-ws-chip wb-ws-switcher-btn"
        onClick={() => setOpen((v) => !v)}
        title={`${label} (${fullPath})`}
        data-testid="project-switcher-btn"
      >
        {WbIcons.folder}
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {label}
        </span>
        <span style={{ fontSize: 10, opacity: 0.65, flexShrink: 0 }}>▾</span>
      </button>

      {open ? (
        <div className="wb-project-popover" data-testid="project-switcher-popover">
          <div className="wb-pp-head">
            <span>已注册项目 ({projects.length})</span>
            <button
              type="button"
              className="wb-btn wb-btn-xs"
              onClick={() => setAdding((v) => !v)}
            >
              + 添加仓库
            </button>
          </div>
          {adding ? (
            <div className="wb-pp-add">
              <input
                className="wb-input"
                placeholder="本地 Git 仓库绝对路径…"
                value={newRepoPath}
                onChange={(e) => setNewRepoPath(e.target.value)}
              />
              <input
                className="wb-input"
                placeholder="显示名称（可选）"
                value={newRepoName}
                onChange={(e) => setNewRepoName(e.target.value)}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                <button
                  type="button"
                  className="wb-btn wb-btn-xs"
                  onClick={() => setAdding(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="wb-btn wb-btn-xs wb-btn-primary"
                  disabled={!newRepoPath.trim() || busy}
                  onClick={() => void handleAddProject()}
                >
                  确认添加
                </button>
              </div>
            </div>
          ) : null}
          <div className="wb-pp-list">
            {projects.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`wb-pp-item ${p.id === activeProj?.id ? 'active' : ''}`}
                onClick={() => {
                  onSelectProject(p.id);
                  setOpen(false);
                }}
              >
                <span
                  className={`wb-s-dot ${
                    p.status === 'available'
                      ? 'done'
                      : p.status === 'uninitialized'
                        ? 'confirm'
                        : 'failed'
                  }`}
                />
                <div style={{ minWidth: 0, flex: 1, textAlign: 'left' }}>
                  <div style={{ fontSize: 12.5, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {p.name}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-t)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {p.repoPath}
                  </div>
                </div>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function CircuitBreakerBanner({ onNotify }: { onNotify: (msg: string) => void }) {
  const [entries, setEntries] = useState<
    Array<{ key: string; driver: string; model: string; reason: string; expiresAt: string }>
  >([]);

  const load = useCallback(async () => {
    try {
      const res = await rpc.call('failover.listCircuitBreakers');
      setEntries(res.entries as typeof entries);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (entries.length === 0) return null;

  return (
    <div className="wb-action-strip rose" style={{ marginBottom: 14 }} data-testid="circuit-breaker-banner">
      <div className="wb-as-row">
        <span className="wb-as-title">
          模型可用性熔断中（{entries.length} 项）：
          {entries.map((e) => `${e.driver}/${e.model} (${e.reason})`).join('、')}
        </span>
        <button
          type="button"
          className="wb-btn wb-btn-xs wb-btn-primary"
          onClick={async () => {
            await rpc.call('failover.resetCircuitBreaker', { all: true });
            await load();
            onNotify('已手动重置全部模型熔断状态');
          }}
        >
          全部解除熔断
        </button>
      </div>
    </div>
  );
}

export function ToolsSettingsPanel({ onNotify }: { onNotify: (msg: string) => void }) {
  const [skills, setSkills] = useState<Array<{ id: string; name: string; description: string; charCount: number; drift: boolean }>>([]);
  const [mcps, setMcps] = useState<Array<{ id: string; name: string; command: string; args: string[]; envNames: string[]; readOnlySafe: boolean; configSha256: string }>>([]);
  const [settings, setSettings] = useState<{
    idePreset?: 'vscode' | 'cursor' | 'zed' | 'antigravity' | 'custom';
    terminalPreset?: 'terminal' | 'iterm' | 'warp' | 'custom';
    sshHostAlias?: string;
    maxHubConcurrency?: number;
  }>({});
  const [skillDir, setSkillDir] = useState('');
  const [skillId, setSkillId] = useState('');
  const [mcpId, setMcpId] = useState('');
  const [mcpCmd, setMcpCmd] = useState('');
  const [mcpArgs, setMcpArgs] = useState('');
  const [mcpEnvs, setMcpEnvs] = useState('');
  const [mcpRoSafe, setMcpRoSafe] = useState(true);

  const reload = useCallback(async () => {
    try {
      const [sRes, mRes, cfgRes] = await Promise.all([
        rpc.call('tool.listSkills'),
        rpc.call('tool.listMcps'),
        rpc.call('hub.getSettings'),
      ]);
      setSkills(sRes.skills as typeof skills);
      setMcps(mRes.servers as typeof mcps);
      setSettings(cfgRes.settings as typeof settings);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '加载工具库失败');
    }
  }, [onNotify]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }} data-testid="tools-settings-panel">
      {/* L1 Global Skills */}
      <div className="wb-card">
        <strong style={{ fontSize: 13.5, display: 'block', marginBottom: 8 }}>
          L1 全局 Skill 库（~/.tekon/skills/）
        </strong>
        <div style={{ display: 'flex', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
          <input
            className="wb-input"
            style={{ flex: 2, minWidth: 200 }}
            placeholder="本地 Skill 目录路径（含 SKILL.md）"
            value={skillDir}
            onChange={(e) => setSkillDir(e.target.value)}
          />
          <input
            className="wb-input"
            style={{ flex: 1, minWidth: 120 }}
            placeholder="自定义 ID（可选）"
            value={skillId}
            onChange={(e) => setSkillId(e.target.value)}
          />
          <button
            type="button"
            className="wb-btn wb-btn-xs wb-btn-primary"
            disabled={!skillDir.trim()}
            onClick={async () => {
              try {
                await rpc.call('tool.addSkill', {
                  sourceDir: skillDir.trim(),
                  id: skillId.trim() || undefined,
                });
                setSkillDir('');
                setSkillId('');
                await reload();
                onNotify('已安装全局 Skill');
              } catch (err) {
                onNotify(err instanceof Error ? err.message : '安装失败');
              }
            }}
          >
            安装 Skill
          </button>
        </div>
        {skills.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-t)' }}>暂无已安装的全局 Skill。</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {skills.map((s) => (
              <div key={s.id} className="wb-step-row" style={{ marginBottom: 0 }}>
                <div className="wb-step-main">
                  <div>
                    <strong style={{ fontSize: 12.5 }}>{s.name}</strong>{' '}
                    <span className="wb-mono" style={{ fontSize: 11, color: 'var(--text-t)' }}>
                      {s.id} · {s.charCount} chars{s.drift ? ' · drift' : ''}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="wb-btn wb-btn-xs"
                    onClick={async () => {
                      await rpc.call('tool.removeSkill', { id: s.id });
                      await reload();
                      onNotify(`已卸载 Skill '${s.id}'`);
                    }}
                  >
                    卸载
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* L1 Trusted MCP Registry */}
      <div className="wb-card">
        <strong style={{ fontSize: 13.5, display: 'block', marginBottom: 8 }}>
          L1 受信任 MCP Server 注册表（仅项目角色可按 ID 引用）
        </strong>
        <div className="wb-f-grid2" style={{ marginBottom: 8 }}>
          <input
            className="wb-input"
            placeholder="MCP ID (kebab-case)"
            value={mcpId}
            onChange={(e) => setMcpId(e.target.value)}
          />
          <input
            className="wb-input"
            placeholder="命令 (如 npx / uvx / node)"
            value={mcpCmd}
            onChange={(e) => setMcpCmd(e.target.value)}
          />
          <input
            className="wb-input"
            placeholder="参数（空格分隔，如 -y @mcp/server）"
            value={mcpArgs}
            onChange={(e) => setMcpArgs(e.target.value)}
          />
          <input
            className="wb-input"
            placeholder="透传环境变量名（逗号分隔，仅变量名）"
            value={mcpEnvs}
            onChange={(e) => setMcpEnvs(e.target.value)}
          />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <input
              type="checkbox"
              checked={mcpRoSafe}
              onChange={(e) => setMcpRoSafe(e.target.checked)}
            />
            允许只读节点挂载（readOnlySafe）
          </label>
          <button
            type="button"
            className="wb-btn wb-btn-xs wb-btn-primary"
            disabled={!mcpId.trim() || !mcpCmd.trim()}
            onClick={async () => {
              try {
                await rpc.call('tool.addMcp', {
                  id: mcpId.trim(),
                  command: mcpCmd.trim(),
                  args: mcpArgs.trim() ? mcpArgs.trim().split(/\s+/u) : [],
                  envNames: mcpEnvs.trim()
                    ? mcpEnvs.split(',').map((s) => s.trim()).filter(Boolean)
                    : [],
                  readOnlySafe: mcpRoSafe,
                });
                setMcpId('');
                setMcpCmd('');
                setMcpArgs('');
                setMcpEnvs('');
                await reload();
                onNotify('已注册受信任 MCP Server');
              } catch (err) {
                onNotify(err instanceof Error ? err.message : '注册 MCP 失败');
              }
            }}
          >
            注册 MCP
          </button>
        </div>
        {mcps.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-t)' }}>暂无已注册的受信任 MCP Server。</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {mcps.map((m) => (
              <div key={m.id} className="wb-step-row" style={{ marginBottom: 0 }}>
                <div className="wb-step-main">
                  <div>
                    <strong style={{ fontSize: 12.5 }}>{m.id}</strong>{' '}
                    <span className="wb-tb-tag">{m.readOnlySafe ? '只读安全' : '含写权限'}</span>{' '}
                    <span className="wb-mono" style={{ fontSize: 11, color: 'var(--text-t)' }}>
                      {m.command} {m.args.join(' ')}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="wb-btn wb-btn-xs"
                    onClick={async () => {
                      await rpc.call('tool.removeMcp', { id: m.id });
                      await reload();
                      onNotify(`已移除 MCP '${m.id}'`);
                    }}
                  >
                    移除
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Escape Hatch & Hub Concurrency Settings */}
      <div className="wb-card">
        <strong style={{ fontSize: 13.5, display: 'block', marginBottom: 8 }}>
          逃生舱（IDE / 终端接管）与并发设置
        </strong>
        <div className="wb-f-grid2">
          <div>
            <label style={{ fontSize: 11.5, color: 'var(--text-s)', display: 'block', marginBottom: 4 }}>
              默认 IDE
            </label>
            <select
              className="wb-select"
              value={settings.idePreset ?? 'vscode'}
              onChange={(e) =>
                setSettings((s) => ({
                  ...s,
                  idePreset: e.target.value as 'vscode' | 'cursor' | 'zed' | 'antigravity' | 'custom',
                }))
              }
            >
              <option value="vscode">VS Code</option>
              <option value="cursor">Cursor</option>
              <option value="zed">Zed</option>
              <option value="antigravity">Antigravity</option>
            </select>
          </div>
          <div>
            <label style={{ fontSize: 11.5, color: 'var(--text-s)', display: 'block', marginBottom: 4 }}>
              默认终端
            </label>
            <select
              className="wb-select"
              value={settings.terminalPreset ?? 'terminal'}
              onChange={(e) =>
                setSettings((s) => ({
                  ...s,
                  terminalPreset: e.target.value as 'terminal' | 'iterm' | 'warp' | 'custom',
                }))
              }
            >
              <option value="terminal">macOS Terminal</option>
              <option value="iterm">iTerm2</option>
              <option value="warp">Warp</option>
            </select>
          </div>
          <div>
            <label style={{ fontSize: 11.5, color: 'var(--text-s)', display: 'block', marginBottom: 4 }}>
              远程 SSH Host Alias（可选，用于生成 vscode-remote 链接）
            </label>
            <input
              className="wb-input"
              placeholder="如 mac-studio-home"
              value={settings.sshHostAlias ?? ''}
              onChange={(e) => setSettings((s) => ({ ...s, sshHostAlias: e.target.value }))}
            />
          </div>
          <div>
            <label style={{ fontSize: 11.5, color: 'var(--text-s)', display: 'block', marginBottom: 4 }}>
              DAG 最大并行节点数
            </label>
            <input
              className="wb-input"
              type="number"
              min={1}
              max={8}
              value={settings.maxHubConcurrency ?? 4}
              onChange={(e) =>
                setSettings((s) => ({ ...s, maxHubConcurrency: Number(e.target.value) || 4 }))
              }
            />
          </div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 10 }}>
          <button
            type="button"
            className="wb-btn wb-btn-xs wb-btn-primary"
            onClick={async () => {
              try {
                // MF-02: Only submit escape-hatch & concurrency fields owned by this panel (NEVER touch larkProfile/larkAutoStart!)
                await rpc.call('hub.updateSettings', {
                  idePreset: settings.idePreset,
                  terminalPreset: settings.terminalPreset,
                  sshHostAlias: settings.sshHostAlias ?? '',
                  maxHubConcurrency: settings.maxHubConcurrency ?? 4,
                });
                onNotify('已保存逃生舱与并发设置');
              } catch (err) {
                onNotify(err instanceof Error ? err.message : '保存设置失败');
              }
            }}
          >
            保存设置
          </button>
        </div>
      </div>
    </div>
  );
}

export function TokensSettingsPanel({
  projects,
  onNotify,
}: {
  projects: HubProjectItem[];
  onNotify: (msg: string) => void;
}) {
  const [principals, setPrincipals] = useState<
    Array<{
      id: string;
      kind: string;
      label: string;
      scopes: string[];
      projectIds: string[];
      expiresAt: string;
      revokedAt: string | null;
    }>
  >([]);
  const { token } = useAuth();
  const tokSeqRef = useRef(0);
  const [label, setLabel] = useState('');
  const [scopes, setScopes] = useState<Array<'read' | 'operate' | 'approve' | 'admin'>>(['read', 'operate']);
  const [projectScope, setProjectScope] = useState<string>('*');
  const [ttlDays, setTtlDays] = useState(30);
  const [newToken, setNewToken] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const seq = ++tokSeqRef.current;
    try {
      const res = await rpc.call('token.list', { includeRevoked: false });
      if (seq !== tokSeqRef.current) return;
      setPrincipals(res.principals as typeof principals);
    } catch (err) {
      if (seq === tokSeqRef.current) {
        setPrincipals([]);
        onNotify(err instanceof Error ? err.message : '加载令牌列表失败');
      }
    }
  }, [onNotify]);

  useEffect(() => {
    // R3-08: Clear previous principal's issued plaintext token & list immediately on auth switch!
    tokSeqRef.current += 1;
    setNewToken(null);
    setPrincipals([]);
    void reload();
  }, [reload, token]);

  const toggleScope = (s: 'read' | 'operate' | 'approve' | 'admin') => {
    setScopes((prev) =>
      prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s],
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }} data-testid="tokens-settings-panel">
      <div className="wb-card">
        <strong style={{ fontSize: 13.5, display: 'block', marginBottom: 8 }}>
          签发分级可吊销访问令牌
        </strong>
        <div className="wb-f-grid2" style={{ marginBottom: 8 }}>
          <input
            className="wb-input"
            placeholder="令牌用途名称（如 手机端只读 / 审批设备）"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
          <select
            className="wb-select"
            value={projectScope}
            onChange={(e) => setProjectScope(e.target.value)}
          >
            <option value="*">全部 Hub 项目 (*)</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                仅限项目：{p.name}
              </option>
            ))}
          </select>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', gap: 10, fontSize: 12 }}>
            {(['read', 'operate', 'approve', 'admin'] as const).map((s) => (
              <label key={s} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <input
                  type="checkbox"
                  checked={scopes.includes(s)}
                  onChange={() => toggleScope(s)}
                />
                {s}
              </label>
            ))}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              className="wb-input"
              style={{ width: 72 }}
              type="number"
              min={1}
              max={90}
              value={ttlDays}
              onChange={(e) => setTtlDays(Number(e.target.value) || 30)}
              aria-label="有效期天数"
            />
            <span style={{ fontSize: 12, color: 'var(--text-t)' }}>天</span>
            <button
              type="button"
              className="wb-btn wb-btn-xs wb-btn-primary"
              disabled={!label.trim() || scopes.length === 0}
              onClick={async () => {
                const reqGen = tokSeqRef.current;
                try {
                  const res = await rpc.call('token.create', {
                    label: label.trim(),
                    scopes,
                    projectIds: [projectScope],
                    ttlDays,
                  });
                  if (reqGen !== tokSeqRef.current) return;
                  setNewToken(res.plaintextToken);
                  setLabel('');
                  await reload();
                  onNotify('已签发新令牌（明文仅显示一次）');
                } catch (err) {
                  if (reqGen === tokSeqRef.current) {
                    onNotify(err instanceof Error ? err.message : '签发令牌失败');
                  }
                }
              }}
            >
              签发令牌
            </button>
          </div>
        </div>

        {newToken ? (
          <div className="wb-action-strip" style={{ marginTop: 10 }} data-testid="issued-token-banner">
            <div className="wb-as-row">
              <span className="wb-mono" style={{ fontSize: 11.5, wordBreak: 'break-all' }}>
                {newToken}
              </span>
              <button
                type="button"
                className="wb-btn wb-btn-xs wb-btn-primary"
                onClick={() => {
                  void navigator.clipboard?.writeText(newToken);
                  onNotify('已复制新令牌');
                }}
              >
                复制
              </button>
            </div>
          </div>
        ) : null}
      </div>

      <div className="wb-card">
        <strong style={{ fontSize: 13.5, display: 'block', marginBottom: 8 }}>
          有效令牌主体 ({principals.length})
        </strong>
        {principals.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--text-t)' }}>暂无活跃令牌。</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {principals.map((p) => (
              <div key={p.id} className="wb-step-row" style={{ marginBottom: 0 }}>
                <div className="wb-step-main">
                  <div>
                    <strong style={{ fontSize: 12.5 }}>{p.label}</strong>{' '}
                    <span className="wb-tb-tag">{p.kind}</span>{' '}
                    <span className="wb-mono" style={{ fontSize: 11, color: 'var(--text-t)' }}>
                      [{p.scopes.join(', ')}] · projects={p.projectIds.join(',')} · 到期 {p.expiresAt.slice(0, 10)}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="wb-btn wb-btn-xs"
                    onClick={async () => {
                      try {
                        await rpc.call('token.revoke', { principalId: p.id });
                        await reload();
                        onNotify(`已吊销令牌「${p.label}」`);
                      } catch (err) {
                        onNotify(err instanceof Error ? err.message : '吊销失败');
                      }
                    }}
                  >
                    吊销
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
