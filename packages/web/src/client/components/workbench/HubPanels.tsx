import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../../context/auth-context.js';
import { getRpcSessionToken, rpc } from '../../lib/rpc-client.js';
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
  const { token } = useAuth();
  const authGenRef = useRef(0);
  const loadSeqRef = useRef(0);
  const [subTab, setSubTab] = useState<'skills' | 'mcps' | 'cli'>('skills');
  const [skills, setSkills] = useState<Array<{ id: string; name: string; description: string; charCount: number; drift: boolean }>>([]);
  const [mcps, setMcps] = useState<Array<{ id: string; name: string; command: string; args: string[]; envNames: string[]; readOnlySafe: boolean; configSha256: string }>>([]);
  const [cliTools, setCliTools] = useState<Array<{ id: string; binary: string; packageManager: string; packageName: string }>>([]);
  const [syncInSync, setSyncInSync] = useState<boolean | null>(null);
  const [missingCliCount, setMissingCliCount] = useState(0);
  const [busyAction, setBusyAction] = useState(false);

  const [skillDir, setSkillDir] = useState('');
  const [skillId, setSkillId] = useState('');
  const [mcpId, setMcpId] = useState('');
  const [mcpCmd, setMcpCmd] = useState('');
  const [mcpArgs, setMcpArgs] = useState('');
  const [mcpEnvs, setMcpEnvs] = useState('');
  const [mcpRoSafe, setMcpRoSafe] = useState(true);
  const [newToolId, setNewToolId] = useState('');
  const [newToolBin, setNewToolBin] = useState('');
  const [newToolPm, setNewToolPm] = useState<'brew' | 'apt' | 'winget' | 'npm' | 'cargo' | 'manual'>('brew');
  const [newToolPkg, setNewToolPkg] = useState('');

  const reload = useCallback(async () => {
    const authGen = authGenRef.current;
    const seq = ++loadSeqRef.current;
    const pinnedToken = getRpcSessionToken();
    const [sRes, mRes, cRes, pRes] = await Promise.allSettled([
      rpc.callWithOptions('tool.listSkills', undefined, { token: pinnedToken }),
      rpc.callWithOptions('tool.listMcps', undefined, { token: pinnedToken }),
      rpc.callWithOptions('tool.listCli', undefined, { token: pinnedToken }),
      rpc.callWithOptions('tool.syncPlan', undefined, { token: pinnedToken }),
    ]);
    if (authGen !== authGenRef.current || seq !== loadSeqRef.current) return;
    setSkills(sRes.status === 'fulfilled' ? (sRes.value.skills as typeof skills) : []);
    setMcps(mRes.status === 'fulfilled' ? (mRes.value.servers as typeof mcps) : []);
    setCliTools(cRes.status === 'fulfilled' ? (cRes.value.tools as typeof cliTools) : []);
    if (pRes.status === 'fulfilled') {
      const plan = pRes.value.plan as { inSync?: boolean; missingCliTools?: unknown[] };
      setSyncInSync(Boolean(plan.inSync));
      setMissingCliCount(Array.isArray(plan.missingCliTools) ? plan.missingCliTools.length : 0);
    } else {
      setSyncInSync(null);
      setMissingCliCount(0);
    }
  }, []);

  useEffect(() => {
    authGenRef.current += 1;
    loadSeqRef.current += 1;
    setSkills([]);
    setMcps([]);
    setCliTools([]);
    setSyncInSync(null);
    setMissingCliCount(0);
    setBusyAction(false);
    void reload();
    return () => {
      authGenRef.current += 1;
      loadSeqRef.current += 1;
    };
  }, [reload, token]);

  return (
    <div data-testid="tools-settings-panel">
      <div className="wb-seg" role="tablist" aria-label="工具分类">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'skills'}
          className={`wb-seg-btn ${subTab === 'skills' ? 'active' : ''}`}
          onClick={() => setSubTab('skills')}
        >
          Skills ({skills.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'mcps'}
          className={`wb-seg-btn ${subTab === 'mcps' ? 'active' : ''}`}
          onClick={() => setSubTab('mcps')}
        >
          MCP ({mcps.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'cli'}
          className={`wb-seg-btn ${subTab === 'cli' ? 'active' : ''}`}
          onClick={() => setSubTab('cli')}
        >
          CLI 工具 ({cliTools.length})
        </button>
      </div>

      {subTab === 'skills' ? (
        <div className="wb-card">
          <div className="wb-inline-bar">
            <input
              className="wb-input"
              style={{ flex: 2, minWidth: 200 }}
              placeholder="Skill 目录路径（含 SKILL.md）"
              aria-label="Skill 目录路径"
              value={skillDir}
              onChange={(e) => setSkillDir(e.target.value)}
            />
            <input
              className="wb-input"
              style={{ flex: 1, minWidth: 120 }}
              placeholder="名称（可选）"
              aria-label="Skill ID"
              value={skillId}
              onChange={(e) => setSkillId(e.target.value)}
            />
            <button
              type="button"
              className="wb-btn wb-btn-xs wb-btn-primary"
              disabled={busyAction || !skillDir.trim()}
              onClick={async () => {
                const authGen = authGenRef.current;
                const pinnedToken = getRpcSessionToken();
                setBusyAction(true);
                try {
                  await rpc.callWithOptions(
                    'tool.addSkill',
                    {
                      sourceDir: skillDir.trim(),
                      id: skillId.trim() || undefined,
                    },
                    { token: pinnedToken },
                  );
                  if (authGen !== authGenRef.current) return;
                  setSkillDir('');
                  setSkillId('');
                  await reload();
                  if (authGen !== authGenRef.current) return;
                  onNotify('已安装 Skill');
                } catch (err) {
                  if (authGen === authGenRef.current) {
                    onNotify(err instanceof Error ? err.message : '安装失败');
                  }
                } finally {
                  if (authGen === authGenRef.current) setBusyAction(false);
                }
              }}
            >
              安装
            </button>
          </div>
          {skills.length === 0 ? (
            <div className="wb-empty-note">暂无 Skill</div>
          ) : (
            <div className="wb-flat-list">
              {skills.map((s) => (
                <div key={s.id} className="wb-flat-row">
                  <div>
                    <strong style={{ fontSize: 13 }}>{s.name}</strong>{' '}
                    <span className="wb-mono" style={{ color: 'var(--text-t)' }}>
                      {s.id} · {s.charCount} 字符{s.drift ? ' · 已变更' : ''}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="wb-btn wb-btn-xs"
                    disabled={busyAction}
                    onClick={async () => {
                      const authGen = authGenRef.current;
                      const pinnedToken = getRpcSessionToken();
                      setBusyAction(true);
                      try {
                        await rpc.callWithOptions('tool.removeSkill', { id: s.id }, { token: pinnedToken });
                        if (authGen !== authGenRef.current) return;
                        await reload();
                        if (authGen !== authGenRef.current) return;
                        onNotify(`已卸载 ${s.id}`);
                      } catch (err) {
                        if (authGen === authGenRef.current) {
                          onNotify(err instanceof Error ? err.message : '卸载失败');
                        }
                      } finally {
                        if (authGen === authGenRef.current) setBusyAction(false);
                      }
                    }}
                  >
                    卸载
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : subTab === 'mcps' ? (
        <div className="wb-card">
          <div className="wb-f-grid2" style={{ marginBottom: 10 }}>
            <input
              className="wb-input"
              placeholder="ID（如 github-mcp）"
              aria-label="MCP ID"
              value={mcpId}
              onChange={(e) => setMcpId(e.target.value)}
            />
            <input
              className="wb-input"
              placeholder="启动命令（如 npx / uvx）"
              aria-label="MCP 启动命令"
              value={mcpCmd}
              onChange={(e) => setMcpCmd(e.target.value)}
            />
            <input
              className="wb-input"
              placeholder="参数（空格分隔）"
              aria-label="MCP 参数"
              value={mcpArgs}
              onChange={(e) => setMcpArgs(e.target.value)}
            />
            <input
              className="wb-input"
              placeholder="环境变量名（逗号分隔）"
              aria-label="MCP 环境变量"
              value={mcpEnvs}
              onChange={(e) => setMcpEnvs(e.target.value)}
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
            <label style={{ fontSize: 12, color: 'var(--text-s)', display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={mcpRoSafe}
                onChange={(e) => setMcpRoSafe(e.target.checked)}
              />
              允许只读节点使用
            </label>
            <button
              type="button"
              className="wb-btn wb-btn-xs wb-btn-primary"
              disabled={busyAction || !mcpId.trim() || !mcpCmd.trim()}
              onClick={async () => {
                const authGen = authGenRef.current;
                const pinnedToken = getRpcSessionToken();
                setBusyAction(true);
                try {
                  await rpc.callWithOptions(
                    'tool.addMcp',
                    {
                      id: mcpId.trim(),
                      command: mcpCmd.trim(),
                      args: mcpArgs.trim() ? mcpArgs.trim().split(/\s+/u) : [],
                      envNames: mcpEnvs.trim()
                        ? mcpEnvs.split(',').map((s) => s.trim()).filter(Boolean)
                        : [],
                      readOnlySafe: mcpRoSafe,
                    },
                    { token: pinnedToken },
                  );
                  if (authGen !== authGenRef.current) return;
                  setMcpId('');
                  setMcpCmd('');
                  setMcpArgs('');
                  setMcpEnvs('');
                  await reload();
                  if (authGen !== authGenRef.current) return;
                  onNotify('已添加 MCP');
                } catch (err) {
                  if (authGen === authGenRef.current) {
                    onNotify(err instanceof Error ? err.message : '添加失败');
                  }
                } finally {
                  if (authGen === authGenRef.current) setBusyAction(false);
                }
              }}
            >
              添加
            </button>
          </div>
          {mcps.length === 0 ? (
            <div className="wb-empty-note">暂无 MCP</div>
          ) : (
            <div className="wb-flat-list">
              {mcps.map((m) => (
                <div key={m.id} className="wb-flat-row">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 13 }}>{m.id}</strong>
                    <span className="wb-mono" style={{ color: 'var(--text-t)' }}>
                      {m.command} {m.args.join(' ')}
                    </span>
                    <span style={{ fontSize: 11.5, color: 'var(--text-t)' }}>
                      {m.readOnlySafe ? '只读' : '读写'}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="wb-btn wb-btn-xs"
                    disabled={busyAction}
                    onClick={async () => {
                      const authGen = authGenRef.current;
                      const pinnedToken = getRpcSessionToken();
                      setBusyAction(true);
                      try {
                        await rpc.callWithOptions('tool.removeMcp', { id: m.id }, { token: pinnedToken });
                        if (authGen !== authGenRef.current) return;
                        await reload();
                        if (authGen !== authGenRef.current) return;
                        onNotify(`已移除 ${m.id}`);
                      } catch (err) {
                        if (authGen === authGenRef.current) {
                          onNotify(err instanceof Error ? err.message : '移除失败');
                        }
                      } finally {
                        if (authGen === authGenRef.current) setBusyAction(false);
                      }
                    }}
                  >
                    移除
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="wb-card">
          <div className="wb-section-head">
            <span className="wb-section-title">跨设备 CLI 工具</span>
            {syncInSync !== null ? (
              <span className={syncInSync ? 'wb-badge wb-badge-ok' : 'wb-badge-warn'}>
                {syncInSync ? '本机已对齐' : `缺 ${missingCliCount} 项`}
              </span>
            ) : null}
          </div>
          <div className="wb-grid-4-act">
            <input
              className="wb-input"
              placeholder="ID（如 ripgrep）"
              aria-label="CLI 工具 ID"
              value={newToolId}
              onChange={(e) => setNewToolId(e.target.value)}
            />
            <input
              className="wb-input"
              placeholder="命令名（如 rg）"
              aria-label="CLI 命令名"
              value={newToolBin}
              onChange={(e) => setNewToolBin(e.target.value)}
            />
            <select
              className="wb-select"
              aria-label="包管理器"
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
              placeholder="包名"
              aria-label="CLI 包名"
              value={newToolPkg}
              onChange={(e) => setNewToolPkg(e.target.value)}
            />
            <button
              type="button"
              className="wb-btn wb-btn-xs wb-btn-primary"
              disabled={busyAction || !newToolId.trim()}
              onClick={async () => {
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
                  await reload();
                  if (authGen !== authGenRef.current) return;
                  onNotify('已添加 CLI 工具');
                } catch (err) {
                  if (authGen === authGenRef.current) {
                    onNotify(err instanceof Error ? err.message : '添加失败');
                  }
                } finally {
                  if (authGen === authGenRef.current) setBusyAction(false);
                }
              }}
            >
              添加
            </button>
          </div>
          {cliTools.length === 0 ? (
            <div className="wb-empty-note">暂无 CLI 工具</div>
          ) : (
            <div className="wb-flat-list">
              {cliTools.map((t) => (
                <div key={t.id} className="wb-flat-row">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <strong style={{ fontSize: 13 }}>{t.id}</strong>
                    <span className="wb-mono" style={{ color: 'var(--text-t)' }}>
                      {t.binary} · {t.packageManager}:{t.packageName}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="wb-btn wb-btn-xs wb-btn-danger"
                    disabled={busyAction}
                    onClick={async () => {
                      const authGen = authGenRef.current;
                      const pinnedToken = getRpcSessionToken();
                      setBusyAction(true);
                      try {
                        await rpc.callWithOptions('tool.removeCli', { id: t.id }, { token: pinnedToken });
                        if (authGen !== authGenRef.current) return;
                        await reload();
                        if (authGen !== authGenRef.current) return;
                        onNotify(`已移除 ${t.id}`);
                      } catch (err) {
                        if (authGen === authGenRef.current) {
                          onNotify(err instanceof Error ? err.message : '移除失败');
                        }
                      } finally {
                        if (authGen === authGenRef.current) setBusyAction(false);
                      }
                    }}
                  >
                    移除
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function WorkspaceRuntimeSettings({ onNotify }: { onNotify: (msg: string) => void }) {
  const [settings, setSettings] = useState<{
    idePreset?: 'vscode' | 'cursor' | 'zed' | 'antigravity' | 'custom';
    terminalPreset?: 'terminal' | 'iterm' | 'warp' | 'custom';
    sshHostAlias?: string;
    maxHubConcurrency?: number;
  }>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void rpc
      .call('hub.getSettings')
      .then((res) => setSettings(res.settings as typeof settings))
      .catch(() => {});
  }, []);

  return (
    <div className="wb-section">
      <div className="wb-section-head">
        <span className="wb-section-title">本地打开与并发</span>
        <button
          type="button"
          className="wb-btn wb-btn-xs wb-btn-primary"
          disabled={saving}
          onClick={async () => {
            setSaving(true);
            try {
              // MF-02: Only submit escape-hatch & concurrency fields owned by this panel
              await rpc.call('hub.updateSettings', {
                idePreset: settings.idePreset,
                terminalPreset: settings.terminalPreset,
                sshHostAlias: settings.sshHostAlias ?? '',
                maxHubConcurrency: settings.maxHubConcurrency ?? 4,
              });
              onNotify('已保存');
            } catch (err) {
              onNotify(err instanceof Error ? err.message : '保存失败');
            } finally {
              setSaving(false);
            }
          }}
        >
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
      <div className="wb-f-grid2">
        <div className="wb-f-grp">
          <label htmlFor="pref-ide">默认 IDE</label>
          <select
            id="pref-ide"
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
        <div className="wb-f-grp">
          <label htmlFor="pref-terminal">默认终端</label>
          <select
            id="pref-terminal"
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
        <div className="wb-f-grp" style={{ marginBottom: 0 }}>
          <label htmlFor="pref-ssh">SSH 别名</label>
          <input
            id="pref-ssh"
            className="wb-input"
            placeholder="可选，如 mac-studio"
            value={settings.sshHostAlias ?? ''}
            onChange={(e) => setSettings((s) => ({ ...s, sshHostAlias: e.target.value }))}
          />
        </div>
        <div className="wb-f-grp" style={{ marginBottom: 0 }}>
          <label htmlFor="pref-concurrency">最大并行数</label>
          <input
            id="pref-concurrency"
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
    </div>
  );
}

const SCOPE_LABELS: Record<'read' | 'operate' | 'approve' | 'admin', string> = {
  read: '只读',
  operate: '执行',
  approve: '审批',
  admin: '管理',
};

export function TokensSettingsPanel({
  projects,
  onChanged,
  onNotify,
}: {
  projects: HubProjectItem[];
  onChanged?: () => Promise<void> | void;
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
  // M4-G2: Orchestrator principal management (Hub Owner only, explicit project binding, no '*')
  const [orchPrincipals, setOrchPrincipals] = useState<
    Array<{
      id: string;
      kind: string;
      label: string;
      projectIds: string[];
      expiresAt: string;
      revokedAt: string | null;
    }>
  >([]);
  const [orchLabel, setOrchLabel] = useState('');
  const [orchProjectId, setOrchProjectId] = useState<string>(projects[0]?.id ?? '');
  const [orchTtlDays, setOrchTtlDays] = useState(7);
  const [newOrchToken, setNewOrchToken] = useState<string | null>(null);
  const [autoOrchEnabled, setAutoOrchEnabled] = useState(false);
  const [autoOrchPrincipalId, setAutoOrchPrincipalId] = useState<string>('');
  const [savingAutoOrch, setSavingAutoOrch] = useState(false);

  useEffect(() => {
    if (!orchProjectId && projects[0]?.id) {
      setOrchProjectId(projects[0].id);
    }
  }, [orchProjectId, projects]);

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
    try {
      const orchRes = await rpc.call('orchestratorAdmin.listTokens', { includeRevoked: false });
      if (seq !== tokSeqRef.current) return;
      setOrchPrincipals(orchRes.principals as typeof orchPrincipals);
    } catch {
      if (seq === tokSeqRef.current) {
        setOrchPrincipals([]);
      }
    }
    try {
      const sRes = await rpc.call('hub.getSettings');
      if (seq !== tokSeqRef.current) return;
      const st = sRes.settings as {
        autoOrchestratorEnabled?: boolean;
        autoOrchestratorPrincipalId?: string | null;
      };
      setAutoOrchEnabled(Boolean(st.autoOrchestratorEnabled));
      setAutoOrchPrincipalId(
        typeof st.autoOrchestratorPrincipalId === 'string' ? st.autoOrchestratorPrincipalId : '',
      );
    } catch {
      // ignore if viewer lacks admin settings access
    }
  }, [onNotify]);

  useEffect(() => {
    // R3-08: Clear previous principal's issued plaintext token & list immediately on auth switch!
    tokSeqRef.current += 1;
    setNewToken(null);
    setNewOrchToken(null);
    setPrincipals([]);
    setOrchPrincipals([]);
    void reload();
  }, [reload, token]);

  const toggleScope = (s: 'read' | 'operate' | 'approve' | 'admin') => {
    setScopes((prev) =>
      prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s],
    );
  };

  return (
    <div className="wb-card" data-testid="tokens-settings-panel">
      <div className="wb-section">
        <div className="wb-section-head">
          <span className="wb-section-title">新建令牌</span>
        </div>
        <div className="wb-f-grid2">
          <div className="wb-f-grp">
            <label htmlFor="tok-label">名称</label>
            <input
              id="tok-label"
              className="wb-input"
              placeholder="如：手机只读 / 飞书审批"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </div>
          <div className="wb-f-grp">
            <label htmlFor="tok-project">项目范围</label>
            <select
              id="tok-project"
              className="wb-select"
              value={projectScope}
              onChange={(e) => setProjectScope(e.target.value)}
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
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', gap: 12, fontSize: 12.5 }}>
            {(['read', 'operate', 'approve', 'admin'] as const).map((s) => (
              <label key={s} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={scopes.includes(s)}
                  onChange={() => toggleScope(s)}
                />
                {SCOPE_LABELS[s]}
              </label>
            ))}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--text-s)' }}>
              <span>有效期</span>
              <input
                className="wb-input"
                style={{ width: 64 }}
                type="number"
                min={1}
                max={90}
                value={ttlDays}
                onChange={(e) => setTtlDays(Number(e.target.value) || 30)}
                aria-label="有效期天数"
              />
              <span>天</span>
            </label>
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
                  await onChanged?.();
                  onNotify('已签发令牌（仅显示一次）');
                } catch (err) {
                  if (reqGen === tokSeqRef.current) {
                    onNotify(err instanceof Error ? err.message : '签发令牌失败');
                  }
                }
              }}
            >
              签发
            </button>
          </div>
        </div>

        {newToken ? (
          <div className="wb-action-strip indigo" style={{ marginLeft: 0, marginTop: 10 }} data-testid="issued-token-banner">
            <div className="wb-as-row">
              <span className="wb-mono" style={{ fontSize: 11.5, wordBreak: 'break-all' }}>
                {newToken}
              </span>
              <button
                type="button"
                className="wb-btn wb-btn-xs"
                onClick={() => {
                  void navigator.clipboard?.writeText(newToken);
                  onNotify('已复制令牌');
                }}
              >
                复制
              </button>
            </div>
          </div>
        ) : null}
      </div>

      <div className="wb-section">
        <div className="wb-section-head">
          <span className="wb-section-title">有效令牌 ({principals.length})</span>
        </div>
        {principals.length === 0 ? (
          <div className="wb-empty-note">暂无令牌</div>
        ) : (
          <div className="wb-flat-list">
            {principals.map((p) => (
              <div key={p.id} className="wb-flat-row">
                <div>
                  <strong style={{ fontSize: 13 }}>{p.label}</strong>
                  <div style={{ fontSize: 11.5, color: 'var(--text-t)', marginTop: 2 }}>
                    {p.scopes.map((sc) => SCOPE_LABELS[sc as keyof typeof SCOPE_LABELS] ?? sc).join(' / ')}
                    {' · '}
                    {p.projectIds.includes('*') ? '全部项目' : `${p.projectIds.length} 个项目`}
                    {' · '}
                    <span className="wb-mono">至 {p.expiresAt.slice(0, 10)}</span>
                  </div>
                </div>
                <button
                  type="button"
                  className="wb-btn wb-btn-xs wb-btn-danger"
                  onClick={async () => {
                    try {
                      await rpc.call('token.revoke', { principalId: p.id });
                      await reload();
                      await onChanged?.();
                      onNotify(`已吊销「${p.label}」`);
                    } catch (err) {
                      onNotify(err instanceof Error ? err.message : '吊销失败');
                    }
                  }}
                >
                  吊销
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* M4-G2: Restricted Orchestrator Principal Management (Hub Owner only) */}
      <div className="wb-section" data-testid="orchestrator-tokens-section" style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--border-s)' }}>
        <div className="wb-section-head">
          <span className="wb-section-title">主控主体令牌（orchestrator）</span>
        </div>
        <div style={{ fontSize: 12, color: 'var(--text-s)', marginBottom: 10 }}>
          权限边界：仅允许调用 8 条受限 <code>orchestrator.*</code> 命令，禁止审批、确认蓝图、创建 PR 或访问未绑定项目，且不支持 <code>*</code> 全部项目授权。
        </div>
        <div className="wb-f-grid2">
          <div className="wb-f-grp">
            <label htmlFor="orch-tok-label">主控名称</label>
            <input
              id="orch-tok-label"
              className="wb-input"
              placeholder="如：主控 Agent (Neon)"
              value={orchLabel}
              onChange={(e) => setOrchLabel(e.target.value)}
            />
          </div>
          <div className="wb-f-grp">
            <label htmlFor="orch-tok-project">绑定项目（单选，禁止 *）</label>
            <select
              id="orch-tok-project"
              className="wb-select"
              value={orchProjectId}
              onChange={(e) => setOrchProjectId(e.target.value)}
            >
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--text-s)' }}>
            <span>有效期</span>
            <input
              className="wb-input"
              style={{ width: 64 }}
              type="number"
              min={1}
              max={90}
              value={orchTtlDays}
              onChange={(e) => setOrchTtlDays(Number(e.target.value) || 7)}
              aria-label="主控令牌有效期天数"
            />
            <span>天</span>
          </label>
          <button
            type="button"
            className="wb-btn wb-btn-xs wb-btn-primary"
            data-testid="issue-orchestrator-token-btn"
            disabled={!orchLabel.trim() || !orchProjectId}
            onClick={async () => {
              const reqGen = tokSeqRef.current;
              try {
                const res = await rpc.call('orchestratorAdmin.issueToken', {
                  label: orchLabel.trim(),
                  projectIds: [orchProjectId],
                  ttlDays: orchTtlDays,
                });
                if (reqGen !== tokSeqRef.current) return;
                setNewOrchToken(res.token);
                setOrchLabel('');
                await reload();
                await onChanged?.();
                onNotify('已签发主控主体令牌（仅显示一次）');
              } catch (err) {
                if (reqGen === tokSeqRef.current) {
                  onNotify(err instanceof Error ? err.message : '签发主控令牌失败');
                }
              }
            }}
          >
            签发主控令牌
          </button>
        </div>

        {newOrchToken ? (
          <div className="wb-action-strip indigo" style={{ marginLeft: 0, marginTop: 10 }} data-testid="issued-orchestrator-token-banner">
            <div className="wb-as-row">
              <span className="wb-mono" style={{ fontSize: 11.5, wordBreak: 'break-all' }}>
                {newOrchToken}
              </span>
              <button
                type="button"
                className="wb-btn wb-btn-xs"
                onClick={() => {
                  void navigator.clipboard?.writeText(newOrchToken);
                  onNotify('已复制主控令牌');
                }}
              >
                复制
              </button>
            </div>
          </div>
        ) : null}

        <div style={{ marginTop: 10 }}>
          <div className="wb-section-head">
            <span className="wb-section-title">有效主控令牌 ({orchPrincipals.length})</span>
          </div>
          {orchPrincipals.length === 0 ? (
            <div className="wb-empty-note">暂无主控主体令牌</div>
          ) : (
            <div className="wb-flat-list">
              {orchPrincipals.map((op) => (
                <div key={op.id} className="wb-flat-row" data-testid={`orch-token-row-${op.id}`}>
                  <div>
                    <strong style={{ fontSize: 13 }}>{op.label}</strong>
                    <div style={{ fontSize: 11.5, color: 'var(--text-t)', marginTop: 2 }}>
                      <span className="wb-mono">{op.id}</span>
                      {' · '}
                      绑定 {op.projectIds.length} 个项目
                      {' · '}
                      <span className="wb-mono">至 {op.expiresAt.slice(0, 10)}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="wb-btn wb-btn-xs wb-btn-danger"
                    onClick={async () => {
                      try {
                        await rpc.call('orchestratorAdmin.revokeToken', { principalId: op.id });
                        await reload();
                        await onChanged?.();
                        onNotify(`已吊销主控令牌「${op.label}」`);
                      } catch (err) {
                        onNotify(err instanceof Error ? err.message : '吊销主控令牌失败');
                      }
                    }}
                  >
                    吊销
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* M4-G3: Event-driven Auto-Orchestrator explicit binding & toggle */}
        <div
          data-testid="auto-orchestrator-config"
          style={{
            marginTop: 12,
            padding: '10px 12px',
            borderRadius: 8,
            border: '1px solid var(--border-s)',
            background: 'var(--bg-subtle, rgba(127,127,127,0.04))',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div>
              <strong style={{ fontSize: 12.5 }}>事件驱动自动主控重规划（M4-G3）</strong>
              <div style={{ fontSize: 11.5, color: 'var(--text-t)', marginTop: 2 }}>
                仅使用下方显式绑定的主控主体响应失败事件：瞬时故障自动改派/重试，确定性故障转人工提问；吊销主体后立即停用。
              </div>
            </div>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, cursor: 'pointer' }}>
              <input
                type="checkbox"
                data-testid="auto-orchestrator-toggle"
                checked={autoOrchEnabled}
                disabled={savingAutoOrch}
                onChange={async (e) => {
                  const nextEnabled = e.target.checked;
                  if (nextEnabled && !autoOrchPrincipalId) {
                    onNotify('请先签发并选择一个有效的主控主体令牌');
                    return;
                  }
                  setSavingAutoOrch(true);
                  try {
                    const res = await rpc.call('hub.updateSettings', {
                      autoOrchestratorEnabled: nextEnabled,
                      autoOrchestratorPrincipalId: autoOrchPrincipalId || null,
                    });
                    const st = res.settings as {
                      autoOrchestratorEnabled?: boolean;
                      autoOrchestratorPrincipalId?: string | null;
                    };
                    setAutoOrchEnabled(Boolean(st.autoOrchestratorEnabled));
                    setAutoOrchPrincipalId(st.autoOrchestratorPrincipalId ?? '');
                    onNotify(nextEnabled ? '已开启事件驱动自动主控重规划' : '已关闭事件驱动自动主控重规划');
                  } catch (err) {
                    onNotify(err instanceof Error ? err.message : '更新自动重规划配置失败');
                  } finally {
                    setSavingAutoOrch(false);
                  }
                }}
              />
              <span>{autoOrchEnabled ? '已开启' : '已关闭'}</span>
            </label>
          </div>
          {orchPrincipals.length > 0 ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, color: 'var(--text-s)' }}>绑定主体：</span>
              <select
                data-testid="auto-orchestrator-principal-select"
                value={autoOrchPrincipalId}
                disabled={savingAutoOrch}
                onChange={async (e) => {
                  const pid = e.target.value;
                  if (autoOrchEnabled) {
                    setSavingAutoOrch(true);
                    try {
                      await rpc.call('hub.updateSettings', {
                        autoOrchestratorEnabled: true,
                        autoOrchestratorPrincipalId: pid,
                      });
                      setAutoOrchPrincipalId(pid);
                      onNotify(`已切换自动主控主体至 ${pid}`);
                    } catch (err) {
                      onNotify(err instanceof Error ? err.message : '切换自动主控主体失败');
                    } finally {
                      setSavingAutoOrch(false);
                    }
                  } else {
                    setAutoOrchPrincipalId(pid);
                  }
                }}
                style={{ fontSize: 12, padding: '4px 8px', borderRadius: 6 }}
              >
                <option disabled={autoOrchEnabled} value="">-- 选择主控主体 --</option>
                {orchPrincipals.map((op) => (
                  <option key={op.id} value={op.id}>
                    {op.label} ({op.id})
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {autoOrchEnabled &&
          (!autoOrchPrincipalId || !orchPrincipals.some((op) => op.id === autoOrchPrincipalId)) ? (
            <div
              data-testid="auto-orchestrator-invalid-principal-hint"
              style={{ fontSize: 11.5, color: 'var(--text-t)', marginTop: 7 }}
            >
              当前绑定主体已失效，自动重规划已停用。
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
