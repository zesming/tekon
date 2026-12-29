import type { TekonDatabase } from '../db/connection.js';
import { appendHubAuditEvent } from './hub-db.js';
import type { HubPrincipal } from './principal-store.js';

export interface HubSettings {
  idePreset: 'vscode' | 'cursor' | 'zed' | 'antigravity' | 'custom';
  terminalPreset: 'terminal' | 'iterm' | 'warp' | 'custom';
  customIdeCommand?: string;
  customIdeArgs?: string[];
  customTerminalCommand?: string;
  customTerminalArgs?: string[];
  sshHostAlias?: string;
  maxHubConcurrency: number;
  maxDriverConcurrency: number;
}

export const DEFAULT_HUB_SETTINGS: HubSettings = {
  idePreset: 'vscode',
  terminalPreset: 'terminal',
  maxHubConcurrency: 4,
  maxDriverConcurrency: 2,
};

const SETTINGS_KEY = 'hub.preferences';

export function getHubSettings(db: TekonDatabase): HubSettings {
  const row = db
    .prepare('select value_json from hub_settings where key = ?')
    .get(SETTINGS_KEY) as { value_json: string } | undefined;
  if (!row) return { ...DEFAULT_HUB_SETTINGS };
  try {
    const parsed = JSON.parse(row.value_json) as Partial<HubSettings>;
    return {
      ...DEFAULT_HUB_SETTINGS,
      ...parsed,
      maxHubConcurrency: Math.max(
        1,
        Math.min(16, Number(parsed.maxHubConcurrency ?? DEFAULT_HUB_SETTINGS.maxHubConcurrency)),
      ),
      maxDriverConcurrency: Math.max(
        1,
        Math.min(8, Number(parsed.maxDriverConcurrency ?? DEFAULT_HUB_SETTINGS.maxDriverConcurrency)),
      ),
    };
  } catch {
    return { ...DEFAULT_HUB_SETTINGS };
  }
}

export function updateHubSettings(
  db: TekonDatabase,
  patch: Partial<HubSettings>,
  actor?: HubPrincipal,
): HubSettings {
  const current = getHubSettings(db);
  const next: HubSettings = {
    ...current,
    ...patch,
    maxHubConcurrency: Math.max(
      1,
      Math.min(16, Number(patch.maxHubConcurrency ?? current.maxHubConcurrency)),
    ),
    maxDriverConcurrency: Math.max(
      1,
      Math.min(8, Number(patch.maxDriverConcurrency ?? current.maxDriverConcurrency)),
    ),
  };
  if (next.sshHostAlias !== undefined) {
    const trimmed = next.sshHostAlias.trim();
    if (trimmed && !/^[A-Za-z0-9._@-]{1,128}$/u.test(trimmed)) {
      throw new Error('HUB_SSH_ALIAS_INVALID: SSH 主机别名仅允许字母、数字、点、横线、下划线与 @。');
    }
    next.sshHostAlias = trimmed || undefined;
  }
  const now = new Date().toISOString();
  db.prepare(
    `insert into hub_settings (key, value_json, updated_at)
     values (?, ?, ?)
     on conflict(key) do update set value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(SETTINGS_KEY, JSON.stringify(next), now);

  appendHubAuditEvent(db, {
    type: 'hub.settings.updated',
    principalId: actor?.id,
    principalKind: actor?.kind,
    payload: {
      idePreset: next.idePreset,
      terminalPreset: next.terminalPreset,
      sshHostAlias: next.sshHostAlias ?? null,
      maxHubConcurrency: next.maxHubConcurrency,
      maxDriverConcurrency: next.maxDriverConcurrency,
    },
  });
  return next;
}
