import {
  createHash,
  createPublicKey,
  createVerify,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';

import type { TekonDatabase } from '../db/connection.js';
import { appendHubAuditEvent } from './hub-db.js';
import {
  canAccessProject,
  hasScope,
  isOwnerPrincipal,
  type HubPrincipal,
} from './principal-store.js';
import type { DeviceSurface } from './device-pairing.js';

export type ActionRiskTier = 'low' | 'medium' | 'high';

const HIGH_RISK_ACTIONS = new Set<string>([
  'delivery.createPr',
  'delivery.push',
  'delivery.merge',
  'delivery.deploy',
  'worker.approveCrossBoundary',
  'task.updateBudget',
  'escape.open',
  'hub.addProject',
  'hub.removeProject',
  'hub.rebindProject',
  'hub.updateSettings',
  'tool.addSkill',
  'tool.removeSkill',
  'tool.addMcp',
  'tool.removeMcp',
  'device.revoke',
  'im.bind',
  'im.unbind',
  'permission_escalation',
  'unrestricted_network',
  'danger_full_access',
]);

const MEDIUM_RISK_ACTIONS = new Set<string>([
  'task.approveCheckpoint',
  'task.confirmBlueprint',
  'task.resolveMergeConflict',
  'task.rework',
  'task.create',
  'task.followUp',
  'gate.approve',
  'gate.reject',
  'diff.submitReview',
]);

export function classifyActionRisk(action: string): ActionRiskTier {
  if (HIGH_RISK_ACTIONS.has(action)) return 'high';
  if (MEDIUM_RISK_ACTIONS.has(action)) return 'medium';
  return 'low';
}

export interface RiskGateDecision {
  allowed: boolean;
  tier: ActionRiskTier;
  code?: 'IM_HIGH_RISK_FORBIDDEN' | 'STEP_UP_REQUIRED';
  message?: string;
}

/**
 * Enforces Blueprint Red Line #5 (Risk-Tiered Approval):
 * - Low risk (pause/cancel/steer/read): allowed from ANY authenticated surface.
 * - Medium risk (normal checkpoints/blueprints/rework): allowed from Web/PWA and bound IM.
 * - High risk (createPr/push/merge/escape/admin):
 *   * HARD-DENIED in IM (`im_lark` / `im_generic`) — must deep-link to Web/PWA!
 *   * On non-owner paired devices, requires verified Passkey/WebAuthn step-up assertion + CAS!
 */
export function evaluateRiskGate(input: {
  action: string;
  surface: DeviceSurface;
  principal: HubPrincipal;
  hasValidStepUp?: boolean;
}): RiskGateDecision {
  const tier = classifyActionRisk(input.action);
  if (tier !== 'high') {
    return { allowed: true, tier };
  }
  if (input.surface === 'im_lark' || input.surface === 'im_generic') {
    return {
      allowed: false,
      tier,
      code: 'IM_HIGH_RISK_FORBIDDEN',
      message: `IM_HIGH_RISK_FORBIDDEN: 高危操作 '${input.action}' 禁止在 IM 渠道直接批准，请打开已强认证的 Web / PWA 控制面完成确认。`,
    };
  }
  if (!isOwnerPrincipal(input.principal) && !input.hasValidStepUp) {
    return {
      allowed: false,
      tier,
      code: 'STEP_UP_REQUIRED',
      message: `STEP_UP_REQUIRED: 高危操作 '${input.action}' 需要本机 Owner 会话或通过 Passkey / 生物识别二次强认证。`,
    };
  }
  return { allowed: true, tier };
}

// ---------------------------------------------------------------------------
// Passkey / WebAuthn Registration Ceremony & Step-Up Authentication (MF-B1 & MF-B6)
// Pure Node `node:crypto` P-256 verification per W3C WebAuthn Level 3
// ---------------------------------------------------------------------------

export interface WebAuthnCredentialRecord {
  id: string;
  principalId: string;
  deviceId: string | null;
  credentialId: string;
  publicKeyPem: string;
  counter: number;
  rpId: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface PasskeyRegistrationChallengeRecord {
  id: string;
  principalId: string;
  deviceId: string | null;
  challenge: string;
  rpId: string;
  expectedOrigin: string;
  expiresAt: string;
}

export interface StepUpChallengeRecord {
  id: string;
  principalId: string;
  projectId: string;
  challenge: string;
  rpId: string;
  expectedOrigin: string;
  action: string;
  resourceId: string;
  expiresAt: string;
}

function hashStepUpToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function timingSafeHexEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function assertValidEcP256SpkiPem(pem: string): void {
  if (!pem.includes('BEGIN PUBLIC KEY') || !pem.includes('END PUBLIC KEY')) {
    throw new Error('WEBAUTHN_KEY_INVALID: publicKeyPem 须为有效 SPKI PEM 公钥。');
  }
  let keyObj: ReturnType<typeof createPublicKey>;
  try {
    keyObj = createPublicKey(pem);
  } catch {
    throw new Error('WEBAUTHN_KEY_INVALID: 无法解析 SPKI 公钥。');
  }
  if (keyObj.asymmetricKeyType !== 'ec') {
    throw new Error('WEBAUTHN_KEY_INVALID: Passkey 公钥必须为 EC (P-256) 密钥。');
  }
  const details = keyObj.asymmetricKeyDetails;
  if (details?.namedCurve !== 'prime256v1' && details?.namedCurve !== 'P-256') {
    throw new Error('WEBAUTHN_KEY_INVALID: Passkey 公钥曲线必须为 prime256v1 (P-256)。');
  }
}

/**
 * Minimal deterministic CBOR decoder for WebAuthn COSE EC2 P-256 public key maps (RFC 8949 / RFC 9052).
 */
function decodeCborValue(buf: Buffer, offset: number): { value: unknown; nextOffset: number } {
  if (offset >= buf.length) throw new Error('WEBAUTHN_CBOR_EOF');
  const initial = buf[offset++]!;
  const major = initial >> 5;
  const info = initial & 0x1f;

  const readLen = (): number => {
    if (info < 24) return info;
    if (info === 24) {
      if (offset + 1 > buf.length) throw new Error('WEBAUTHN_CBOR_EOF');
      return buf[offset++]!;
    }
    if (info === 25) {
      if (offset + 2 > buf.length) throw new Error('WEBAUTHN_CBOR_EOF');
      const v = buf.readUInt16BE(offset);
      offset += 2;
      return v;
    }
    if (info === 26) {
      if (offset + 4 > buf.length) throw new Error('WEBAUTHN_CBOR_EOF');
      const v = buf.readUInt32BE(offset);
      offset += 4;
      return v;
    }
    throw new Error('WEBAUTHN_CBOR_UNSUPPORTED_LEN');
  };

  if (major === 0) return { value: readLen(), nextOffset: offset };
  if (major === 1) return { value: -1 - readLen(), nextOffset: offset };
  if (major === 2) {
    const len = readLen();
    if (offset + len > buf.length) throw new Error('WEBAUTHN_CBOR_EOF');
    const slice = buf.subarray(offset, offset + len);
    return { value: Buffer.from(slice), nextOffset: offset + len };
  }
  if (major === 3) {
    const len = readLen();
    if (offset + len > buf.length) throw new Error('WEBAUTHN_CBOR_EOF');
    const str = buf.subarray(offset, offset + len).toString('utf8');
    return { value: str, nextOffset: offset + len };
  }
  if (major === 5) {
    const count = readLen();
    const map = new Map<number | string, unknown>();
    for (let i = 0; i < count; i++) {
      const k = decodeCborValue(buf, offset);
      offset = k.nextOffset;
      const v = decodeCborValue(buf, offset);
      offset = v.nextOffset;
      map.set(k.value as number | string, v.value);
    }
    return { value: map, nextOffset: offset };
  }
  throw new Error(`WEBAUTHN_CBOR_UNSUPPORTED_MAJOR_${major}`);
}

/**
 * MF-B1 (W3C WebAuthn Level 3 §7.1): Extracts & verifies attested credential data
 * (`AT` flag 0x40, 16-byte AAGUID, credentialIdLen, raw credentialId, COSE EC2 P-256 public key)
 * directly from `authenticatorData` — NEVER blindly trusts client-supplied credentialId/publicKeyPem!
 */
export function extractAttestedCredentialFromAuthData(authData: Buffer): {
  credentialIdBase64Url: string;
  publicKeyPem: string;
  initialCounter: number;
} {
  if (authData.length < 55) {
    throw new Error('WEBAUTHN_ATTESTED_DATA_MISSING: authenticatorData 缺少完整的 attestedCredentialData。');
  }
  const flags = authData[32]!;
  const hasAttestedData = (flags & 0x40) !== 0;
  if (!hasAttestedData) {
    throw new Error('WEBAUTHN_AT_FLAG_REQUIRED: Passkey 注册响应必须设置 AT (0x40) 标志位。');
  }
  const initialCounter = authData.readUInt32BE(33);
  const credIdLen = authData.readUInt16BE(53);
  if (credIdLen === 0 || credIdLen > 1023 || 55 + credIdLen >= authData.length) {
    throw new Error('WEBAUTHN_CREDID_INVALID: attestedCredentialData 凭据 ID 长度无效。');
  }
  const rawCredId = authData.subarray(55, 55 + credIdLen);
  const credentialIdBase64Url = rawCredId.toString('base64url');
  const coseSlice = authData.subarray(55 + credIdLen);

  let decoded: { value: unknown; nextOffset: number };
  try {
    decoded = decodeCborValue(coseSlice, 0);
  } catch (err) {
    throw new Error(
      `WEBAUTHN_COSE_INVALID: 解析 COSE 公钥失败 (${err instanceof Error ? err.message : String(err)})。`,
    );
  }
  if (!(decoded.value instanceof Map)) {
    throw new Error('WEBAUTHN_COSE_INVALID: COSE 公钥必须为 CBOR Map。');
  }
  const cose = decoded.value as Map<number | string, unknown>;
  const kty = cose.get(1); // 2 = EC2
  const alg = cose.get(3); // -7 = ES256
  const crv = cose.get(-1); // 1 = P-256
  const xBuf = cose.get(-2);
  const yBuf = cose.get(-3);
  if (
    kty !== 2 ||
    alg !== -7 ||
    crv !== 1 ||
    !Buffer.isBuffer(xBuf) ||
    !Buffer.isBuffer(yBuf) ||
    xBuf.length !== 32 ||
    yBuf.length !== 32
  ) {
    throw new Error('WEBAUTHN_COSE_KEY_UNSUPPORTED: 仅支持 COSE EC2 ES256 P-256 公钥。');
  }
  const keyObj = createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: xBuf.toString('base64url'),
      y: yBuf.toString('base64url'),
    },
    format: 'jwk',
  });
  const publicKeyPem = keyObj.export({ type: 'spki', format: 'pem' }).toString();
  assertValidEcP256SpkiPem(publicKeyPem);
  return { credentialIdBase64Url, publicKeyPem, initialCounter };
}

/**
 * MF-B1: Starts a trusted WebAuthn registration ceremony with server-pinned `rpId` & `expectedOrigin`.
 * Trust policy:
 * - Owner sessions may always start Passkey registration.
 * - Paired devices (`deviceId` non-null) may register their FIRST Passkey right after Zero-Trust pairing.
 * - Adding additional Passkeys on a non-owner principal that already has a Passkey requires `hasValidStepUp: true`.
 * - Non-owner principals without a paired device require `approve` scope AND `hasValidStepUp` or Owner confirmation.
 */
export function createPasskeyRegistrationChallenge(
  db: TekonDatabase,
  input: {
    principal: HubPrincipal;
    deviceId?: string | null;
    rpId: string;
    expectedOrigin: string;
    hasValidStepUp?: boolean;
    ttlSeconds?: number;
  },
): PasskeyRegistrationChallengeRecord {
  const rpId = input.rpId.trim().toLowerCase();
  const expectedOrigin = input.expectedOrigin.trim();
  if (!rpId || rpId.includes('/') || rpId.includes(':')) {
    throw new Error('WEBAUTHN_RPID_INVALID: 服务端 RP ID 无效。');
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(expectedOrigin);
  } catch {
    throw new Error('WEBAUTHN_ORIGIN_INVALID: 服务端 expectedOrigin 无效。');
  }
  if (parsedOrigin.hostname.toLowerCase() !== rpId && !parsedOrigin.hostname.toLowerCase().endsWith(`.${rpId}`)) {
    throw new Error('WEBAUTHN_ORIGIN_MISMATCH: expectedOrigin 与 rpId 不匹配。');
  }

  if (!isOwnerPrincipal(input.principal)) {
    if (!hasScope(input.principal, 'approve')) {
      throw new Error('SCOPE_DENIED: 绑定强认证 Passkey 至少需要 approve 权限。');
    }
    const existingCount = (
      db
        .prepare('select count(*) as cnt from hub_webauthn_credentials where principal_id = ?')
        .get(input.principal.id) as { cnt: number }
    ).cnt;
    if (!input.deviceId) {
      throw new Error(
        'PASSKEY_TRUST_REQUIRED: 仅本机 Owner 会话或已完成零信任配对的设备允许绑定 Passkey。',
      );
    }
    if (existingCount > 0 && !input.hasValidStepUp) {
      throw new Error(
        'STEP_UP_REQUIRED: 追加注册新的 Passkey 需先通过已有 Passkey 二次强认证。',
      );
    }
  }

  const id = `prc_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
  const challenge = randomBytes(32).toString('base64url');
  const now = Date.now();
  const ttl = Math.max(60, Math.min(input.ttlSeconds ?? 180, 300));
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttl * 1000).toISOString();

  db.prepare(
    `insert into hub_passkey_reg_challenges
     (id, principal_id, device_id, challenge, rp_id, expected_origin, stepup_verified, expires_at, consumed_at, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, null, ?)`,
  ).run(
    id,
    input.principal.id,
    input.deviceId ?? null,
    challenge,
    rpId,
    expectedOrigin,
    input.hasValidStepUp ? 1 : 0,
    expiresAt,
    createdAt,
  );

  return {
    id,
    principalId: input.principal.id,
    deviceId: input.deviceId ?? null,
    challenge,
    rpId,
    expectedOrigin,
    expiresAt,
  };
}

/**
 * MF-B1: Verifies a WebAuthn `webauthn.create` registration ceremony response against
 * the server-issued single-use registration challenge and server-pinned RP ID / Origin.
 */
export function completePasskeyRegistration(
  db: TekonDatabase,
  input: {
    principal: HubPrincipal;
    deviceId?: string | null;
    challengeId: string;
    credentialId: string;
    publicKeyPem?: string;
    clientDataJsonBase64Url: string;
    authenticatorDataBase64Url: string;
    label?: string;
  },
): WebAuthnCredentialRecord {
  const claimedCredId = input.credentialId.trim();
  if (!claimedCredId || claimedCredId.length > 256) {
    throw new Error('WEBAUTHN_CREDENTIAL_INVALID: credentialId 无效。');
  }

  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    const chRow = db
      .prepare('select * from hub_passkey_reg_challenges where id = ? and principal_id = ?')
      .get(input.challengeId, input.principal.id) as Record<string, unknown> | undefined;
    if (!chRow || chRow.consumed_at || Date.now() >= Date.parse(String(chRow.expires_at))) {
      throw new Error('WEBAUTHN_REG_CHALLENGE_INVALID: Passkey 注册挑战无效、已使用或已过期。');
    }

    // MF-B1 (#2): Re-verify first-passkey trust gate atomically inside IMMEDIATE transaction!
    if (!isOwnerPrincipal(input.principal)) {
      const existingCount = (
        db
          .prepare('select count(*) as cnt from hub_webauthn_credentials where principal_id = ?')
          .get(input.principal.id) as { cnt: number }
      ).cnt;
      if (existingCount > 0 && Number(chRow.stepup_verified ?? 0) !== 1) {
        throw new Error(
          'STEP_UP_REQUIRED: 已存在已绑定 Passkey，追加注册必须通过二次强认证挑战。',
        );
      }
    }

    const clientDataBuf = Buffer.from(input.clientDataJsonBase64Url, 'base64url');
    let clientData: { type?: string; challenge?: string; origin?: string };
    try {
      clientData = JSON.parse(clientDataBuf.toString('utf8')) as {
        type?: string;
        challenge?: string;
        origin?: string;
      };
    } catch {
      throw new Error('WEBAUTHN_CLIENT_DATA_INVALID: clientDataJSON 解析失败。');
    }
    if (clientData.type !== 'webauthn.create') {
      throw new Error('WEBAUTHN_TYPE_INVALID: 注册响应 clientData.type 必须为 webauthn.create。');
    }
    if (clientData.challenge !== String(chRow.challenge)) {
      throw new Error('WEBAUTHN_CHALLENGE_MISMATCH: 注册挑战不匹配。');
    }
    if (clientData.origin !== String(chRow.expected_origin)) {
      throw new Error('WEBAUTHN_ORIGIN_MISMATCH: 注册响应 origin 与服务端可信 Origin 不匹配。');
    }

    // Verify authenticatorData: 32-byte rpIdHash + flags (UP+UV+AT) + signCount + attestedCredentialData!
    const authData = Buffer.from(input.authenticatorDataBase64Url, 'base64url');
    if (authData.length < 55) {
      throw new Error('WEBAUTHN_AUTHDATA_INVALID: authenticatorData 长度不足，缺少 attestedCredentialData。');
    }
    const rpId = String(chRow.rp_id).toLowerCase();
    const expectedRpHash = createHash('sha256').update(rpId, 'utf8').digest();
    if (!timingSafeEqual(authData.subarray(0, 32), expectedRpHash)) {
      throw new Error('WEBAUTHN_RPHASH_MISMATCH: 注册响应 rpIdHash 校验失败。');
    }
    const flags = authData[32]!;
    const userPresent = (flags & 0x01) !== 0;
    const userVerified = (flags & 0x04) !== 0;
    if (!userPresent || !userVerified) {
      throw new Error('WEBAUTHN_UV_REQUIRED: Passkey 注册必须完成用户核验（UP+UV）。');
    }

    // MF-B1 (#1): Derive credentialId & SPKI PEM strictly from verified attestedCredentialData!
    const attested = extractAttestedCredentialFromAuthData(authData);
    if (attested.credentialIdBase64Url !== claimedCredId) {
      throw new Error(
        'WEBAUTHN_CREDID_MISMATCH: 提交的 credentialId 与 attestedCredentialData 中的凭据 ID 不一致。',
      );
    }
    if (input.publicKeyPem?.trim()) {
      const normalizedClaimed = createPublicKey(input.publicKeyPem.trim())
        .export({ type: 'spki', format: 'der' });
      const normalizedAttested = createPublicKey(attested.publicKeyPem)
        .export({ type: 'spki', format: 'der' });
      if (!timingSafeEqual(normalizedClaimed, normalizedAttested)) {
        throw new Error(
          'WEBAUTHN_KEY_MISMATCH: 提交的公钥与 attestedCredentialData COSE 公钥不一致。',
        );
      }
    }

    const consume = db
      .prepare(
        'update hub_passkey_reg_challenges set consumed_at = ? where id = ? and consumed_at is null',
      )
      .run(nowIso, input.challengeId);
    if (consume.changes !== 1) {
      throw new Error('WEBAUTHN_REG_CHALLENGE_INVALID: Passkey 注册挑战已被并发使用。');
    }

    const id = `wa_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
    const label = input.label?.trim().slice(0, 80) || 'Passkey';
    db.prepare(
      `insert into hub_webauthn_credentials
       (id, principal_id, device_id, credential_id, public_key_pem, counter, rp_id, label, created_at, last_used_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, null)`,
    ).run(
      id,
      input.principal.id,
      input.deviceId ?? (chRow.device_id ? String(chRow.device_id) : null),
      attested.credentialIdBase64Url,
      attested.publicKeyPem,
      attested.initialCounter,
      rpId,
      label,
      nowIso,
    );

    appendHubAuditEvent(db, {
      type: 'hub.passkey.registered',
      principalId: input.principal.id,
      principalKind: input.principal.kind,
      deviceId: input.deviceId ?? null,
      surface: 'pwa',
      payload: { credentialRecordId: id, rpId, label },
    });

    return {
      id,
      principalId: input.principal.id,
      deviceId: input.deviceId ?? null,
      credentialId: attested.credentialIdBase64Url,
      publicKeyPem: attested.publicKeyPem,
      counter: attested.initialCounter,
      rpId,
      label,
      createdAt: nowIso,
      lastUsedAt: null,
    };
  });

  return tx.immediate();
}

export function listPasskeyCredentials(
  db: TekonDatabase,
  principalId: string,
): WebAuthnCredentialRecord[] {
  const rows = db
    .prepare('select * from hub_webauthn_credentials where principal_id = ? order by created_at desc')
    .all(principalId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    principalId: String(r.principal_id),
    deviceId: r.device_id ? String(r.device_id) : null,
    credentialId: String(r.credential_id),
    publicKeyPem: String(r.public_key_pem),
    counter: Number(r.counter ?? 0),
    rpId: String(r.rp_id),
    label: String(r.label),
    createdAt: String(r.created_at),
    lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
  }));
}

/**
 * MF-B1 & MF-B6: Creates a server-pinned step-up challenge bound strictly to
 * `(principalId, projectId, action, resourceId, rpId, expectedOrigin)` after verifying
 * the principal actually has permission for the target project & action.
 */
export function createStepUpChallenge(
  db: TekonDatabase,
  input: {
    principal: HubPrincipal;
    projectId: string;
    rpId: string;
    expectedOrigin: string;
    action: string;
    resourceId: string;
    ttlSeconds?: number;
  },
): StepUpChallengeRecord {
  const projectId = input.projectId.trim();
  const resourceId = input.resourceId.trim();
  if (!projectId || !resourceId) {
    throw new Error('STEP_UP_SCOPE_INVALID: 强认证挑战必须明确绑定 projectId 和 resourceId。');
  }
  if (!canAccessProject(input.principal, projectId)) {
    throw new Error(`PROJECT_ACCESS_DENIED: 当前令牌无权访问项目 '${projectId}'。`);
  }
  if (input.action === 'delivery.createPr' && !hasScope(input.principal, 'approve')) {
    throw new Error('SCOPE_DENIED: 发起创建 PR 强认证需要 approve 权限。');
  }

  const id = `suc_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
  const challenge = randomBytes(32).toString('base64url');
  const now = Date.now();
  const ttl = Math.max(30, Math.min(input.ttlSeconds ?? 120, 300));
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttl * 1000).toISOString();
  const rpId = input.rpId.trim().toLowerCase();
  const expectedOrigin = input.expectedOrigin.trim();

  db.prepare(
    `insert into hub_stepup_challenges
     (id, principal_id, challenge, rp_id, expected_origin, project_id, action, resource_id, expires_at, consumed_at, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?)`,
  ).run(
    id,
    input.principal.id,
    challenge,
    rpId,
    expectedOrigin,
    projectId,
    input.action,
    resourceId,
    expiresAt,
    createdAt,
  );

  return {
    id,
    principalId: input.principal.id,
    projectId,
    challenge,
    rpId,
    expectedOrigin,
    action: input.action,
    resourceId,
    expiresAt,
  };
}

/**
 * Verifies a WebAuthn assertion against a stored P-256 Passkey credential:
 * - Single-use challenge consumption (CAS)
 * - Server-pinned `rpId` & `expectedOrigin` stored on the challenge (NEVER client-supplied!)
 * - Exact rpIdHash (SHA-256 of RP ID)
 * - Authenticator flags: User Present (0x01) AND User Verified (0x04)
 * - ECDSA SHA-256 signature over `authenticatorData || sha256(clientDataJSON)`
 * - Strict monotonic signCount check per W3C WebAuthn step 22:
 *   only `(oldCounter === 0 && newCounter === 0)` is allowed as counterless;
 *   if `oldCounter > 0` and `newCounter <= oldCounter` (including `0`), REJECT!
 * Issues a single-use, `(principalId, projectId, action, resourceId)`-scoped 120s stepUpToken.
 */
export function verifyStepUpAssertion(
  db: TekonDatabase,
  input: {
    principal: HubPrincipal;
    deviceId?: string | null;
    challengeId: string;
    credentialId: string;
    clientDataJsonBase64Url: string;
    authenticatorDataBase64Url: string;
    signatureBase64Url: string;
  },
): { stepUpToken: string; expiresAt: string } {
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    const chRow = db
      .prepare('select * from hub_stepup_challenges where id = ? and principal_id = ?')
      .get(input.challengeId, input.principal.id) as Record<string, unknown> | undefined;
    if (!chRow || chRow.consumed_at || Date.now() >= Date.parse(String(chRow.expires_at))) {
      throw new Error('STEP_UP_CHALLENGE_INVALID: 强认证挑战无效、已使用或已过期。');
    }

    const credRow = db
      .prepare('select * from hub_webauthn_credentials where credential_id = ? and principal_id = ?')
      .get(input.credentialId, input.principal.id) as Record<string, unknown> | undefined;
    if (!credRow) {
      throw new Error('STEP_UP_CREDENTIAL_NOT_FOUND: 未找到匹配的 Passkey 凭据。');
    }
    if (String(credRow.rp_id).toLowerCase() !== String(chRow.rp_id).toLowerCase()) {
      throw new Error('STEP_UP_RPID_MISMATCH: Passkey RP ID 与当前挑战不匹配。');
    }

    // Parse & verify clientDataJSON against server-pinned challenge & expectedOrigin
    const clientDataBuf = Buffer.from(input.clientDataJsonBase64Url, 'base64url');
    let clientData: { type?: string; challenge?: string; origin?: string };
    try {
      clientData = JSON.parse(clientDataBuf.toString('utf8')) as {
        type?: string;
        challenge?: string;
        origin?: string;
      };
    } catch {
      throw new Error('STEP_UP_CLIENT_DATA_INVALID: clientDataJSON 解析失败。');
    }
    if (clientData.type !== 'webauthn.get') {
      throw new Error('STEP_UP_TYPE_INVALID: clientData.type 必须为 webauthn.get。');
    }
    if (clientData.challenge !== String(chRow.challenge)) {
      throw new Error('STEP_UP_CHALLENGE_MISMATCH: clientData.challenge 不匹配。');
    }
    const pinnedOrigin = String(chRow.expected_origin ?? '');
    if (!pinnedOrigin || clientData.origin !== pinnedOrigin) {
      throw new Error('STEP_UP_ORIGIN_MISMATCH: clientData.origin 与服务端可信 Origin 不匹配。');
    }

    // Verify authenticatorData: 32-byte rpIdHash + 1-byte flags + 4-byte signCount
    const authData = Buffer.from(input.authenticatorDataBase64Url, 'base64url');
    if (authData.length < 37) {
      throw new Error('STEP_UP_AUTHDATA_INVALID: authenticatorData 长度不足。');
    }
    const expectedRpHash = createHash('sha256').update(String(chRow.rp_id), 'utf8').digest();
    if (!timingSafeEqual(authData.subarray(0, 32), expectedRpHash)) {
      throw new Error('STEP_UP_RPHASH_MISMATCH: authenticatorData rpIdHash 校验失败。');
    }
    const flags = authData[32]!;
    const userPresent = (flags & 0x01) !== 0;
    const userVerified = (flags & 0x04) !== 0;
    if (!userPresent || !userVerified) {
      throw new Error('STEP_UP_UV_REQUIRED: 必须完成设备生物识别/PIN 用户核验（UP+UV）。');
    }
    const newCounter = authData.readUInt32BE(33);
    const oldCounter = Number(credRow.counter ?? 0);
    // MF-B6: Only allow (oldCounter === 0 && newCounter === 0) as counterless; reject ANY rollback including positive -> 0!
    if ((oldCounter > 0 || newCounter > 0) && newCounter <= oldCounter) {
      throw new Error('STEP_UP_COUNTER_REPLAY: 检测到 Passkey 计数器回退，疑似重放或克隆攻击。');
    }

    // Verify cryptographic signature over `authenticatorData || sha256(clientDataJSON)`
    const clientDataHash = createHash('sha256').update(clientDataBuf).digest();
    const signedPayload = Buffer.concat([authData, clientDataHash]);
    const sigBuf = Buffer.from(input.signatureBase64Url, 'base64url');
    const verifier = createVerify('SHA256');
    verifier.update(signedPayload);
    verifier.end();
    if (!verifier.verify(String(credRow.public_key_pem), sigBuf)) {
      throw new Error('STEP_UP_SIGNATURE_INVALID: Passkey 签名验证失败。');
    }

    // Atomically consume challenge & update counter
    const consume = db
      .prepare(
        'update hub_stepup_challenges set consumed_at = ? where id = ? and consumed_at is null',
      )
      .run(nowIso, input.challengeId);
    if (consume.changes !== 1) {
      throw new Error('STEP_UP_CHALLENGE_INVALID: 强认证挑战已被并发使用。');
    }
    db.prepare(
      'update hub_webauthn_credentials set counter = ?, last_used_at = ? where id = ?',
    ).run(Math.max(oldCounter, newCounter), nowIso, String(credRow.id));

    const stepUpToken = `su_${randomBytes(24).toString('hex')}`;
    const grantId = `sug_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
    const grantExpires = new Date(Date.now() + 120_000).toISOString();
    const projectId = String(chRow.project_id ?? '');
    db.prepare(
      `insert into hub_stepup_grants
       (id, token_sha256, principal_id, device_id, project_id, action, resource_id, expires_at, consumed_at, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, null, ?)`,
    ).run(
      grantId,
      hashStepUpToken(stepUpToken),
      input.principal.id,
      input.deviceId ?? null,
      projectId,
      String(chRow.action),
      String(chRow.resource_id),
      grantExpires,
      nowIso,
    );

    appendHubAuditEvent(db, {
      type: 'hub.stepup.verified',
      principalId: input.principal.id,
      principalKind: input.principal.kind,
      projectId: projectId || null,
      deviceId: input.deviceId ?? null,
      surface: 'pwa',
      payload: {
        action: String(chRow.action),
        projectId,
        resourceId: String(chRow.resource_id),
        credentialId: input.credentialId,
      },
    });

    return { stepUpToken, expiresAt: grantExpires };
  });

  return tx.immediate();
}

/**
 * MF-B6: Atomically consumes a single-use stepUpToken bound strictly to
 * `(principalId, projectId, action, resourceId)` AND re-checks principal active status inside the transaction!
 */
export function consumeStepUpToken(
  db: TekonDatabase,
  input: {
    token: string;
    principalId: string;
    projectId: string;
    action: string;
    resourceId: string;
  },
): boolean {
  if (!input.token || input.token.length < 16) return false;
  const digest = hashStepUpToken(input.token);
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    const prn = db
      .prepare('select revoked_at, expires_at from hub_principals where id = ?')
      .get(input.principalId) as { revoked_at: string | null; expires_at: string } | undefined;
    if (!prn || prn.revoked_at || Date.now() >= Date.parse(prn.expires_at)) {
      return false;
    }
    const row = db
      .prepare('select * from hub_stepup_grants where token_sha256 = ?')
      .get(digest) as Record<string, unknown> | undefined;
    if (!row || !timingSafeHexEquals(String(row.token_sha256), digest)) return false;
    if (row.consumed_at) return false;
    if (Date.now() >= Date.parse(String(row.expires_at))) return false;
    if (
      String(row.principal_id) !== input.principalId ||
      String(row.project_id) !== input.projectId ||
      String(row.action) !== input.action ||
      String(row.resource_id) !== input.resourceId
    ) {
      return false;
    }
    const upd = db
      .prepare(
        'update hub_stepup_grants set consumed_at = ? where id = ? and consumed_at is null',
      )
      .run(nowIso, String(row.id));
    return upd.changes === 1;
  });
  return tx.immediate();
}
