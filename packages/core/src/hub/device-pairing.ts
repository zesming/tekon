import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import type { TekonDatabase } from '../db/connection.js';
import { appendHubAuditEvent } from './hub-db.js';
import {
  ALL_PRINCIPAL_SCOPES,
  createOwnerLocalPrincipal,
  hasScope,
  isHubGlobalAdmin,
  issueScopedToken,
  MAX_ISSUED_TOKEN_TTL_DAYS,
  revokeHubPrincipal,
  type HubPrincipal,
  type PrincipalScope,
} from './principal-store.js';

export type DeviceSurface = 'web' | 'pwa' | 'cli' | 'im_lark' | 'im_generic' | 'relay';

export interface PairingSessionRecord {
  id: string;
  label: string;
  scopes: PrincipalScope[];
  projectIds: string[];
  tokenTtlDays: number;
  expiresAt: string;
  redeemedAt: string | null;
  redeemedDeviceId: string | null;
  createdByPrincipalId: string | null;
  createdAt: string;
}

export interface CreatedPairingResult {
  session: PairingSessionRecord;
  /** Returned ONCE at creation; only SHA-256 hash is stored in hub.sqlite. */
  pairingCode: string;
  /** Fragment deep-link (`<baseUrl>/#pair=<code>`) so code never hits URL query logs. */
  pairingUrl: string | null;
}

export interface HubDeviceRecord {
  id: string;
  principalId: string;
  name: string;
  platform: string;
  surface: DeviceSurface;
  userAgent: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  scopes: PrincipalScope[];
  projectIds: string[];
  expiresAt: string;
}

export const DEFAULT_PAIRING_CODE_TTL_SECONDS = 300;
export const MAX_PAIRING_CODE_TTL_SECONDS = 900;

function hashPairingCode(code: string): string {
  return createHash('sha256').update(code.trim(), 'utf8').digest('hex');
}

function timingSafeHexEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function mapPairingRow(row: Record<string, unknown>): PairingSessionRecord {
  return {
    id: String(row.id),
    label: String(row.label),
    scopes: JSON.parse(String(row.scopes_json ?? '[]')) as PrincipalScope[],
    projectIds: JSON.parse(String(row.project_ids_json ?? '[]')) as string[],
    tokenTtlDays: Number(row.token_ttl_days ?? 30),
    expiresAt: String(row.expires_at),
    redeemedAt: row.redeemed_at ? String(row.redeemed_at) : null,
    redeemedDeviceId: row.redeemed_device_id ? String(row.redeemed_device_id) : null,
    createdByPrincipalId: row.created_by_principal_id
      ? String(row.created_by_principal_id)
      : null,
    createdAt: String(row.created_at),
  };
}

function mapDeviceRow(row: Record<string, unknown>): HubDeviceRecord {
  return {
    id: String(row.id),
    principalId: String(row.principal_id),
    name: String(row.name),
    platform: String(row.platform),
    surface: String(row.surface) as DeviceSurface,
    userAgent: row.user_agent ? String(row.user_agent) : null,
    lastSeenAt: row.last_seen_at ? String(row.last_seen_at) : null,
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    createdAt: String(row.created_at),
    scopes: JSON.parse(String(row.scopes_json ?? '[]')) as PrincipalScope[],
    projectIds: JSON.parse(String(row.project_ids_json ?? '[]')) as string[],
    expiresAt: String(row.expires_at ?? ''),
  };
}

/**
 * Generates a short-lived, single-use pairing code (Red Line #2: Zero-Trust Device Pairing).
 * Enforces strict non-escalation against the issuing principal.
 */
export function createPairingSession(
  db: TekonDatabase,
  input: {
    label: string;
    scopes?: PrincipalScope[];
    projectIds?: string[];
    tokenTtlDays?: number;
    codeTtlSeconds?: number;
    baseUrl?: string;
    issuer: HubPrincipal;
  },
): CreatedPairingResult {
  if (!hasScope(input.issuer, 'admin')) {
    throw new Error('SCOPE_DENIED: 创建设备配对码需要 admin 权限。');
  }
  const label = input.label.trim();
  if (!label || label.length > 80) {
    throw new Error('PAIRING_LABEL_INVALID: 设备标签须为 1–80 个字符。');
  }

  // MF-B3: Distinguish omitted (undefined) from explicit empty array — NEVER silently widen!
  if (input.scopes !== undefined && input.scopes.length === 0) {
    throw new Error('TOKEN_SCOPE_EMPTY: 显式传入的 scopes 不能为空。');
  }
  const scopes: PrincipalScope[] =
    input.scopes !== undefined
      ? [...new Set(input.scopes)]
      : ['read', 'operate', 'approve'];
  for (const s of scopes) {
    if (!ALL_PRINCIPAL_SCOPES.includes(s)) {
      throw new Error(`TOKEN_SCOPE_INVALID: 非法 scope '${s}'。`);
    }
    if (!hasScope(input.issuer, s)) {
      throw new Error(`TOKEN_ESCALATION_DENIED: 签发主体缺少 scope '${s}'，禁止权限放大。`);
    }
  }

  if (input.projectIds !== undefined) {
    const cleaned = [...new Set(input.projectIds.map((p) => p.trim()).filter(Boolean))];
    if (cleaned.length === 0) {
      throw new Error('TOKEN_PROJECT_EMPTY: 显式传入的项目列表不能为空。');
    }
  }
  const projectIds =
    input.projectIds !== undefined
      ? [...new Set(input.projectIds.map((p) => p.trim()).filter(Boolean))]
      : input.issuer.projectIds;
  if (projectIds.length === 0) {
    throw new Error('TOKEN_PROJECT_EMPTY: 至少需要指定一个项目 ID 或 "*"。');
  }
  const issuerHasAll = input.issuer.projectIds.includes('*');
  if (projectIds.includes('*') && !issuerHasAll) {
    throw new Error('TOKEN_ESCALATION_DENIED: 有限项目管理员禁止签发全局 "*" 配对码。');
  }
  if (!issuerHasAll) {
    for (const pid of projectIds) {
      if (!input.issuer.projectIds.includes(pid)) {
        throw new Error(`TOKEN_ESCALATION_DENIED: 无权授权项目 '${pid}'。`);
      }
    }
  }

  const tokenTtlDays = input.tokenTtlDays ?? 30;
  if (!Number.isFinite(tokenTtlDays) || tokenTtlDays <= 0 || tokenTtlDays > MAX_ISSUED_TOKEN_TTL_DAYS) {
    throw new Error(`TOKEN_TTL_INVALID: 设备令牌有效期须在 1–${MAX_ISSUED_TOKEN_TTL_DAYS} 天之间。`);
  }

  const codeTtlSeconds = input.codeTtlSeconds ?? DEFAULT_PAIRING_CODE_TTL_SECONDS;
  if (
    !Number.isFinite(codeTtlSeconds) ||
    codeTtlSeconds < 30 ||
    codeTtlSeconds > MAX_PAIRING_CODE_TTL_SECONDS
  ) {
    throw new Error(
      `PAIRING_TTL_INVALID: 配对码有效期须在 30–${MAX_PAIRING_CODE_TTL_SECONDS} 秒之间。`,
    );
  }

  const pairingCode = `pair_${randomBytes(16).toString('hex')}`;
  const codeHash = hashPairingCode(pairingCode);
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + codeTtlSeconds * 1000).toISOString();
  const id = `ps_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;

  db.prepare(
    `insert into hub_pairing_sessions
     (id, code_hash, label, scopes_json, project_ids_json, token_ttl_days, expires_at, redeemed_at, redeemed_device_id, created_by_principal_id, created_at)
     values (?, ?, ?, ?, ?, ?, ?, null, null, ?, ?)`,
  ).run(
    id,
    codeHash,
    label,
    JSON.stringify(scopes),
    JSON.stringify(projectIds.includes('*') ? ['*'] : projectIds),
    tokenTtlDays,
    expiresAt,
    input.issuer.id,
    createdAt,
  );

  appendHubAuditEvent(db, {
    type: 'hub.pairing.created',
    principalId: input.issuer.id,
    principalKind: input.issuer.kind,
    payload: {
      pairingSessionId: id,
      label,
      scopes,
      projectIds: projectIds.includes('*') ? ['*'] : projectIds,
      expiresAt,
    },
  });

  const cleanBase = input.baseUrl?.trim().replace(/\/+$/u, '') || null;
  const pairingUrl = cleanBase ? `${cleanBase}/#pair=${encodeURIComponent(pairingCode)}` : null;

  return {
    session: mapPairingRow(
      db.prepare('select * from hub_pairing_sessions where id = ?').get(id) as Record<string, unknown>,
    ),
    pairingCode,
    pairingUrl,
  };
}

/**
 * Atomically redeems a one-time pairing code (single-use CAS) for a scoped revocable
 * device token + HubDeviceRecord. NEVER mints owner-session!
 */
export function redeemPairingCode(
  db: TekonDatabase,
  input: {
    code: string;
    deviceName: string;
    platform?: string;
    surface?: DeviceSurface;
    userAgent?: string;
  },
): {
  device: HubDeviceRecord;
  principal: HubPrincipal;
  plaintextToken: string;
} {
  const rawCode = input.code.trim();
  if (!rawCode || rawCode.length < 16) {
    throw new Error('PAIRING_CODE_INVALID: 配对码无效或已过期。');
  }
  const deviceName = input.deviceName.trim().slice(0, 80) || 'Paired Device';
  const platform = (input.platform?.trim() || 'unknown').slice(0, 40);
  const surface: DeviceSurface = input.surface ?? 'pwa';
  const userAgent = input.userAgent?.trim().slice(0, 240) ?? null;

  const digest = hashPairingCode(rawCode);
  const nowIso = new Date().toISOString();

  const tx = db.transaction(() => {
    const row = db
      .prepare('select * from hub_pairing_sessions where code_hash = ?')
      .get(digest) as Record<string, unknown> | undefined;
    if (!row || !timingSafeHexEquals(String(row.code_hash), digest)) {
      throw new Error('PAIRING_CODE_INVALID: 配对码无效或已过期。');
    }
    const session = mapPairingRow(row);
    if (session.redeemedAt) {
      throw new Error('PAIRING_CODE_USED: 该配对码已被使用，请重新生成。');
    }
    if (Date.now() >= Date.parse(session.expiresAt)) {
      throw new Error('PAIRING_CODE_EXPIRED: 该配对码已过期，请重新生成。');
    }

    // Reconstruct the creator principal to enforce non-escalation at redemption time too
    let issuer: HubPrincipal = createOwnerLocalPrincipal();
    if (session.createdByPrincipalId && session.createdByPrincipalId !== 'prn_owner_local') {
      const creatorRow = db
        .prepare('select * from hub_principals where id = ?')
        .get(session.createdByPrincipalId) as Record<string, unknown> | undefined;
      if (!creatorRow || creatorRow.revoked_at || Date.now() >= Date.parse(String(creatorRow.expires_at))) {
        throw new Error('PAIRING_ISSUER_REVOKED: 签发该配对码的主体已吊销或过期，配对已拒绝。');
      }
      issuer = {
        id: String(creatorRow.id),
        kind: String(creatorRow.kind) as HubPrincipal['kind'],
        label: String(creatorRow.label),
        scopes: JSON.parse(String(creatorRow.scopes_json ?? '[]')) as PrincipalScope[],
        projectIds: JSON.parse(String(creatorRow.project_ids_json ?? '[]')) as string[],
        expiresAt: String(creatorRow.expires_at),
        revokedAt: null,
        lastUsedAt: creatorRow.last_used_at ? String(creatorRow.last_used_at) : null,
        createdByPrincipalId: creatorRow.created_by_principal_id
          ? String(creatorRow.created_by_principal_id)
          : null,
        createdAt: String(creatorRow.created_at),
      };
    }

    const deviceId = `dev_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
    // Atomic single-use CAS claim!
    const claimInfo = db
      .prepare(
        `update hub_pairing_sessions
         set redeemed_at = ?, redeemed_device_id = ?
         where id = ? and redeemed_at is null and expires_at > ?`,
      )
      .run(nowIso, deviceId, session.id, nowIso);
    if (claimInfo.changes !== 1) {
      throw new Error('PAIRING_CODE_USED: 该配对码已被并发使用或已过期。');
    }

    const issued = issueScopedToken(db, {
      label: `${session.label} · ${deviceName}`.slice(0, 100),
      scopes: session.scopes,
      projectIds: session.projectIds,
      ttlDays: session.tokenTtlDays,
      issuer,
    });

    db.prepare(
      `insert into hub_devices
       (id, principal_id, name, platform, surface, user_agent, last_seen_at, revoked_at, created_at)
       values (?, ?, ?, ?, ?, ?, ?, null, ?)`,
    ).run(deviceId, issued.principal.id, deviceName, platform, surface, userAgent, nowIso, nowIso);

    appendHubAuditEvent(db, {
      type: 'hub.device.paired',
      principalId: issued.principal.id,
      principalKind: issued.principal.kind,
      deviceId,
      surface,
      payload: {
        pairingSessionId: session.id,
        deviceName,
        platform,
        scopes: issued.principal.scopes,
        projectIds: issued.principal.projectIds,
      },
    });

    const deviceRow = db
      .prepare(
        `select d.*, p.scopes_json, p.project_ids_json, p.expires_at
         from hub_devices d
         join hub_principals p on p.id = d.principal_id
         where d.id = ?`,
      )
      .get(deviceId) as Record<string, unknown>;

    return {
      device: mapDeviceRow(deviceRow),
      principal: issued.principal,
      plaintextToken: issued.plaintextToken,
    };
  });

  return tx.immediate();
}

export function listHubDevices(
  db: TekonDatabase,
  options: { includeRevoked?: boolean; viewer?: HubPrincipal } = {},
): HubDeviceRecord[] {
  const rows = db
    .prepare(
      `select d.*, p.scopes_json, p.project_ids_json, p.expires_at, p.revoked_at as principal_revoked_at
       from hub_devices d
       join hub_principals p on p.id = d.principal_id
       order by d.created_at desc`,
    )
    .all() as Array<Record<string, unknown>>;

  let mapped = rows.map((row) => {
    const dev = mapDeviceRow(row);
    if (!dev.revokedAt && row.principal_revoked_at) {
      dev.revokedAt = String(row.principal_revoked_at);
    }
    return dev;
  });

  // MF-B9: Filter devices strictly by viewer's project scope subset (matching listHubPrincipals)
  if (options.viewer && !isHubGlobalAdmin(options.viewer)) {
    const viewerProjects = new Set(options.viewer.projectIds);
    const viewerHasAll = viewerProjects.has('*');
    if (!viewerHasAll) {
      mapped = mapped.filter(
        (d) =>
          !d.projectIds.includes('*') &&
          d.projectIds.length > 0 &&
          d.projectIds.every((pid) => viewerProjects.has(pid)),
      );
    }
  }

  return options.includeRevoked ? mapped : mapped.filter((d) => !d.revokedAt);
}

export function findDeviceByPrincipalId(
  db: TekonDatabase,
  principalId: string,
): HubDeviceRecord | null {
  const row = db
    .prepare(
      `select d.*, p.scopes_json, p.project_ids_json, p.expires_at
       from hub_devices d
       join hub_principals p on p.id = d.principal_id
       where d.principal_id = ? and d.revoked_at is null
       limit 1`,
    )
    .get(principalId) as Record<string, unknown> | undefined;
  return row ? mapDeviceRow(row) : null;
}

export function touchDeviceLastSeen(db: TekonDatabase, deviceId: string): void {
  db.prepare('update hub_devices set last_seen_at = ? where id = ?').run(
    new Date().toISOString(),
    deviceId,
  );
}

/**
 * MF-B17: Looks up the active device for a principal and updates `last_seen_at` by real device ID.
 * Returns the matched deviceId (or null for non-device principals).
 */
export function touchDeviceLastSeenByPrincipal(
  db: TekonDatabase,
  principalId: string,
): string | null {
  const dev = findDeviceByPrincipalId(db, principalId);
  if (!dev) return null;
  touchDeviceLastSeen(db, dev.id);
  return dev.id;
}

export function revokeHubDevice(
  db: TekonDatabase,
  deviceId: string,
  actor: HubPrincipal,
): HubDeviceRecord {
  if (!hasScope(actor, 'admin')) {
    throw new Error('SCOPE_DENIED: 吊销已配对设备需要 admin 权限。');
  }
  const row = db
    .prepare(
      `select d.*, p.scopes_json, p.project_ids_json, p.expires_at
       from hub_devices d
       join hub_principals p on p.id = d.principal_id
       where d.id = ?`,
    )
    .get(deviceId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error(`DEVICE_NOT_FOUND: 未找到设备 ${deviceId}`);
  }
  const device = mapDeviceRow(row);
  const now = new Date().toISOString();

  db.transaction(() => {
    revokeHubPrincipal(db, device.principalId, actor);
    db.prepare('update hub_devices set revoked_at = ? where id = ?').run(now, deviceId);
    db.prepare('delete from hub_push_subscriptions where device_id = ?').run(deviceId);
    appendHubAuditEvent(db, {
      type: 'hub.device.revoked',
      principalId: actor.id,
      principalKind: actor.kind,
      deviceId,
      surface: device.surface,
      payload: {
        revokedDeviceId: deviceId,
        revokedPrincipalId: device.principalId,
        deviceName: device.name,
      },
    });
  })();

  return { ...device, revokedAt: now };
}
