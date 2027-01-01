import type { TekonDatabase } from '../db/connection.js';
import { assertSafeLarkProfile } from '../im/lark-adapter.js';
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
  larkProfile?: string;
  /** Non-persisted read diagnostic when stored `larkProfile` is corrupted/invalid (fail-closed!). */
  larkProfileError?: string;
  larkAutoStart: boolean;
  /** M4-G3: Enable Hub in-process event-driven orchestrator wakeup for transient failover / deterministic escalation. */
  autoOrchestratorEnabled?: boolean;
  /** M4-G3: Explicitly Owner-bound active `orchestrator` principal ID used by event-driven wakeup (revoking stops auto actions). */
  autoOrchestratorPrincipalId?: string | null;
}

export const DEFAULT_HUB_SETTINGS: HubSettings = {
  idePreset: 'vscode',
  terminalPreset: 'terminal',
  maxHubConcurrency: 4,
  maxDriverConcurrency: 2,
  larkAutoStart: false,
  autoOrchestratorEnabled: false,
  autoOrchestratorPrincipalId: null,
};

const SETTINGS_KEY = 'hub.preferences';

function safeClampedInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' && typeof val !== 'string') return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

function readRawHubSettingsRow(db: TekonDatabase): {
  exists: boolean;
  corruptedRow: boolean;
  parsed: Record<string, unknown> | null;
} {
  const row = db
    .prepare('select value_json from hub_settings where key = ?')
    .get(SETTINGS_KEY) as { value_json: string } | undefined;
  if (!row) {
    return { exists: false, corruptedRow: false, parsed: null };
  }
  try {
    const raw: unknown = JSON.parse(row.value_json);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { exists: true, corruptedRow: true, parsed: null };
    }
    return { exists: true, corruptedRow: false, parsed: raw as Record<string, unknown> };
  } catch {
    return { exists: true, corruptedRow: true, parsed: null };
  }
}

export function getHubSettings(db: TekonDatabase): HubSettings {
  const rawState = readRawHubSettingsRow(db);
  if (!rawState.exists) return { ...DEFAULT_HUB_SETTINGS };
  if (rawState.corruptedRow || !rawState.parsed) {
    // MF-R2-01: Distingush corrupted row from missing row — NEVER silently downgrade to default bot!
    return {
      ...DEFAULT_HUB_SETTINGS,
      larkProfileError:
        'LARK_INVALID_PROFILE: 持久化配置 hub.preferences 已损坏，已禁止自动降级至默认飞书机器人，请显式修复配置。',
    };
  }
  const parsed = rawState.parsed;
  let safeLarkProfile: string | undefined;
  let larkProfileError: string | undefined;
  // MF-R5-01: Distinguish absent key from explicit `larkProfile: null` (or non-string) — persisted `null` is corrupted!
  if (Object.prototype.hasOwnProperty.call(parsed, 'larkProfile') && parsed.larkProfile !== undefined) {
    if (typeof parsed.larkProfile !== 'string') {
      larkProfileError = 'LARK_INVALID_PROFILE: 持久化配置中的 larkProfile 类型非法。';
    } else {
      try {
        safeLarkProfile = assertSafeLarkProfile(parsed.larkProfile);
      } catch (err) {
        larkProfileError = err instanceof Error ? err.message : String(err);
      }
    }
  }
  // MF-R3-01: Any malformed numeric/boolean field in persisted JSON marks the settings row corrupted (fail-closed!)
  const hasCorruptField =
    (parsed.maxHubConcurrency !== undefined &&
      (typeof parsed.maxHubConcurrency !== 'number' || !Number.isFinite(parsed.maxHubConcurrency))) ||
    (parsed.maxDriverConcurrency !== undefined &&
      (typeof parsed.maxDriverConcurrency !== 'number' || !Number.isFinite(parsed.maxDriverConcurrency))) ||
    (parsed.larkAutoStart !== undefined && typeof parsed.larkAutoStart !== 'boolean');
  if (!larkProfileError && hasCorruptField) {
    larkProfileError =
      'LARK_INVALID_PROFILE: 持久化配置 hub.preferences 字段格式损坏，已禁止自动连接飞书机器人，请由管理员显式修复配置。';
  }
  const idePreset =
    parsed.idePreset === 'vscode' ||
    parsed.idePreset === 'cursor' ||
    parsed.idePreset === 'zed' ||
    parsed.idePreset === 'antigravity' ||
    parsed.idePreset === 'custom'
      ? parsed.idePreset
      : DEFAULT_HUB_SETTINGS.idePreset;
  const terminalPreset =
    parsed.terminalPreset === 'terminal' ||
    parsed.terminalPreset === 'iterm' ||
    parsed.terminalPreset === 'warp' ||
    parsed.terminalPreset === 'custom'
      ? parsed.terminalPreset
      : DEFAULT_HUB_SETTINGS.terminalPreset;
  // MF-04 + MF-R2-01 + MF-R3-01: Strict boolean & safe number parsing; corrupted row NEVER enables autoStart!
  return {
    idePreset,
    terminalPreset,
    ...(typeof parsed.customIdeCommand === 'string' ? { customIdeCommand: parsed.customIdeCommand } : {}),
    ...(Array.isArray(parsed.customIdeArgs) && parsed.customIdeArgs.every((a) => typeof a === 'string')
      ? { customIdeArgs: parsed.customIdeArgs }
      : {}),
    ...(typeof parsed.customTerminalCommand === 'string'
      ? { customTerminalCommand: parsed.customTerminalCommand }
      : {}),
    ...(Array.isArray(parsed.customTerminalArgs) &&
    parsed.customTerminalArgs.every((a) => typeof a === 'string')
      ? { customTerminalArgs: parsed.customTerminalArgs }
      : {}),
    ...(typeof parsed.sshHostAlias === 'string' && parsed.sshHostAlias.trim()
      ? { sshHostAlias: parsed.sshHostAlias.trim() }
      : {}),
    larkProfile: hasCorruptField ? undefined : safeLarkProfile,
    ...(larkProfileError ? { larkProfileError } : {}),
    larkAutoStart: !larkProfileError && parsed.larkAutoStart === true,
    autoOrchestratorEnabled: !larkProfileError && parsed.autoOrchestratorEnabled === true,
    autoOrchestratorPrincipalId:
      !larkProfileError &&
      typeof parsed.autoOrchestratorPrincipalId === 'string' &&
      parsed.autoOrchestratorPrincipalId.trim().length > 0
        ? parsed.autoOrchestratorPrincipalId.trim()
        : null,
    maxHubConcurrency: safeClampedInt(
      parsed.maxHubConcurrency,
      DEFAULT_HUB_SETTINGS.maxHubConcurrency,
      1,
      16,
    ),
    maxDriverConcurrency: safeClampedInt(
      parsed.maxDriverConcurrency,
      DEFAULT_HUB_SETTINGS.maxDriverConcurrency,
      1,
      8,
    ),
  };
}

function runInWriteTransaction<T>(db: TekonDatabase, fn: () => T): T {
  const tx = db.transaction(fn);
  return tx.immediate();
}

export function updateHubSettings(
  db: TekonDatabase,
  patch: Partial<HubSettings>,
  actor?: HubPrincipal,
): HubSettings {
  // MF-R2-03: Wrap read -> validate -> merge -> write -> audit inside a single BEGIN IMMEDIATE write transaction
  // so concurrent CLI (`tekon im config`) and Web Hub updates NEVER lose fields or drift from the audit log!
  return runInWriteTransaction(db, () => {
    const rawState = readRawHubSettingsRow(db);
    const current = getHubSettings(db);
    const isCorruptedRecord = rawState.corruptedRow || Boolean(current.larkProfileError);
    // MF-R3-03 + MF-R4-01: Any corrupted settings row (unparseable OR malformed field) rejects ALL non-repair
    // writes and requires an Owner principal for explicit repair (`larkProfile` in patch)!
    if (isCorruptedRecord) {
      if (!('larkProfile' in patch)) {
        throw new Error(
          'HUB_SETTINGS_CORRUPTED: 持久化配置 hub.preferences 已损坏，请先由管理员通过飞书配置显式修复或重置后再修改其他设置。',
        );
      }
      const isOwner = actor?.kind === 'owner-local' || actor?.kind === 'owner-session';
      if (!isOwner) {
        throw new Error(
          'OWNER_SESSION_REQUIRED: 仅管理员 Owner 身份允许修复损坏的持久化飞书配置。',
        );
      }
    }
    if (
      'larkAutoStart' in patch &&
      patch.larkAutoStart !== undefined &&
      typeof patch.larkAutoStart !== 'boolean'
    ) {
      throw new Error('LARK_INVALID_CONFIG: larkAutoStart 必须为布尔值。');
    }
    if (
      'autoOrchestratorEnabled' in patch &&
      patch.autoOrchestratorEnabled !== undefined &&
      typeof patch.autoOrchestratorEnabled !== 'boolean'
    ) {
      throw new Error('HUB_SETTINGS_INVALID: autoOrchestratorEnabled 必须为布尔值。');
    }
    let nextAutoOrchPrincipalId = current.autoOrchestratorPrincipalId ?? null;
    if ('autoOrchestratorPrincipalId' in patch) {
      if (patch.autoOrchestratorPrincipalId === null || patch.autoOrchestratorPrincipalId === undefined) {
        nextAutoOrchPrincipalId = null;
      } else if (typeof patch.autoOrchestratorPrincipalId !== 'string') {
        throw new Error('HUB_SETTINGS_INVALID: autoOrchestratorPrincipalId 必须为字符串或 null。');
      } else {
        const trimmed = patch.autoOrchestratorPrincipalId.trim();
        nextAutoOrchPrincipalId = trimmed.length > 0 ? trimmed : null;
      }
    }
    let nextLarkProfile = current.larkProfile;
    let preserveCorruptError = current.larkProfileError;
    if ('larkProfile' in patch) {
      if (patch.larkProfile === undefined) {
        nextLarkProfile = undefined;
        preserveCorruptError = undefined;
      } else if (typeof patch.larkProfile !== 'string') {
        throw new Error('LARK_INVALID_PROFILE: larkProfile 必须为字符串或空。');
      } else {
        nextLarkProfile = assertSafeLarkProfile(patch.larkProfile);
        preserveCorruptError = undefined;
      }
    }
    const { larkProfileError: _dropErr, ...cleanCurrent } = current;
    const { larkProfileError: _dropPatchErr, ...cleanPatch } = patch;
    const next: HubSettings = {
      ...cleanCurrent,
      ...cleanPatch,
      larkProfile: nextLarkProfile,
      larkAutoStart:
        patch.larkAutoStart !== undefined ? patch.larkAutoStart : current.larkAutoStart,
      autoOrchestratorEnabled:
        patch.autoOrchestratorEnabled !== undefined
          ? patch.autoOrchestratorEnabled
          : Boolean(current.autoOrchestratorEnabled),
      autoOrchestratorPrincipalId: nextAutoOrchPrincipalId,
      maxHubConcurrency: safeClampedInt(
        patch.maxHubConcurrency ?? current.maxHubConcurrency,
        current.maxHubConcurrency,
        1,
        16,
      ),
      maxDriverConcurrency: safeClampedInt(
        patch.maxDriverConcurrency ?? current.maxDriverConcurrency,
        current.maxDriverConcurrency,
        1,
        8,
      ),
    };
    if (next.sshHostAlias !== undefined) {
      const trimmed = next.sshHostAlias.trim();
      if (trimmed && !/^[A-Za-z0-9._@-]{1,128}$/u.test(trimmed)) {
        throw new Error('HUB_SSH_ALIAS_INVALID: SSH 主机别名仅允许字母、数字、点、横线、下划线与 @。');
      }
      next.sshHostAlias = trimmed || undefined;
    }
    const toStore: Record<string, unknown> = { ...next };
    delete toStore.larkProfileError;
    if (preserveCorruptError && !('larkProfile' in patch) && rawState.parsed && 'larkProfile' in rawState.parsed) {
      toStore.larkProfile = rawState.parsed.larkProfile;
    }

    const now = new Date().toISOString();
    db.prepare(
      `insert into hub_settings (key, value_json, updated_at)
       values (?, ?, ?)
       on conflict(key) do update set value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(SETTINGS_KEY, JSON.stringify(toStore), now);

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
        larkProfile: next.larkProfile ?? null,
        larkAutoStart: next.larkAutoStart,
        autoOrchestratorEnabled: Boolean(next.autoOrchestratorEnabled),
        autoOrchestratorPrincipalId: next.autoOrchestratorPrincipalId ?? null,
      },
    });
    return preserveCorruptError ? { ...next, larkProfileError: preserveCorruptError } : next;
  });
}
