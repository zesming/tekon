import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  createSign,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { join } from 'node:path';

import type { TekonDatabase } from '../db/connection.js';
import { redactSecrets } from '../security/secrets.js';
import { ensurePrivateDir, resolveHubDir } from './hub-db.js';
import {
  canAccessProject,
  isPrincipalActive,
  type HubPrincipal,
  type PrincipalScope,
} from './principal-store.js';

export interface VapidKeyPair {
  publicKeyBase64Url: string;
  privateKeyPem: string;
  subject: string;
  createdAt: string;
}

export interface PushSubscriptionRecord {
  id: string;
  deviceId: string | null;
  principalId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Red Line #6 (Data Minimization):
 * Push notifications carry ONLY safe project/status enum labels and same-origin deep-link path —
 * NEVER source code, raw user prompts, diffs, or secrets!
 */
export interface SanitizedPushPayload {
  type: 'needs_you' | 'task_completed' | 'task_failed' | 'failover';
  projectId: string;
  runId: string;
  title: string;
  status: string;
  urlPath: string;
  timestamp: string;
  /** Optional notification idempotency key (e.g. `budget_trip_<uuid>`) used for RFC 8030 Topic & tag deduplication. */
  idempotencyKey?: string;
}

const PUSH_STATUS_LABELS: Record<SanitizedPushPayload['type'], string> = {
  needs_you: '需要人工确认',
  task_completed: '任务已完成',
  task_failed: '任务执行失败',
  failover: '已自动切换备用模型',
};

const TEKON_TOKEN_PATTERN = /\b(?:tk|tkn|su|pair)_[A-Za-z0-9_-]{8,}\b/gu;

function stripTekonSecrets(input: string): string {
  return redactSecrets(input.replace(TEKON_TOKEN_PATTERN, '[REDACTED]')).content;
}

export function buildSanitizedPushPayload(input: {
  type: SanitizedPushPayload['type'];
  projectId: string;
  runId: string;
  projectName?: string;
  /** Optional safe label (never raw prompt!). Sanitized and bounded strictly. */
  rawTitle?: string;
  status: string;
  idempotencyKey?: string;
}): SanitizedPushPayload {
  const safeProj = input.projectName
    ? stripTekonSecrets(input.projectName.replace(/\s+/gu, ' ').trim()).slice(0, 32)
    : '';
  const statusLabel = PUSH_STATUS_LABELS[input.type] ?? '任务状态更新';
  // Red Line #6: Default to strict safe template title; never expose raw prompt or secrets!
  const safeTitle = safeProj ? `Tekon · ${safeProj} · ${statusLabel}` : `Tekon · ${statusLabel}`;
  const safeStatus = input.status.replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 32) || 'updated';
  const idempotencyKey = input.idempotencyKey?.trim() || undefined;
  return {
    type: input.type,
    projectId: input.projectId,
    runId: input.runId,
    title: safeTitle,
    status: safeStatus,
    urlPath: `/?project=${encodeURIComponent(input.projectId)}&task=${encodeURIComponent(input.runId)}`,
    timestamp: new Date().toISOString(),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

export function ensureVapidKeyPair(options: { userHome?: string; subject?: string } = {}): VapidKeyPair {
  const hubDir = resolveHubDir(options.userHome);
  ensurePrivateDir(hubDir);
  const vapidPath = join(hubDir, 'vapid.json');
  if (existsSync(vapidPath)) {
    try {
      // SF-B1: Always enforce 0o600 permissions even on pre-existing vapid.json!
      chmodSync(vapidPath, 0o600);
    } catch {
      // ignore on platforms without POSIX chmod
    }
    try {
      const parsed = JSON.parse(readFileSync(vapidPath, 'utf8')) as VapidKeyPair;
      if (parsed.publicKeyBase64Url && parsed.privateKeyPem) {
        return parsed;
      }
    } catch {
      // Regenerate below if corrupted
    }
  }

  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecdh = createECDH('prime256v1');
  const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string; y: string };
  ecdh.setPrivateKey(Buffer.from(jwk.d, 'base64url'));
  const rawUncompressedPub = ecdh.getPublicKey(); // 65 bytes (0x04 || X || Y)

  const record: VapidKeyPair = {
    publicKeyBase64Url: rawUncompressedPub.toString('base64url'),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    subject: options.subject ?? 'mailto:tekon-hub@localhost',
    createdAt: new Date().toISOString(),
  };
  writeFileSync(vapidPath, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(vapidPath, 0o600);
  } catch {
    // ignore
  }
  return record;
}

/**
 * R5-04: Canonical 128-bit IPv6 parser supporting compressed (`::`), expanded leading-zero
 * hextets, and embedded IPv4 dotted suffixes (`::ffff:127.0.0.1`). Returns null if invalid.
 */
function parseIpv6ToBigInt(raw: string): bigint | null {
  let s = raw.trim().toLowerCase();
  const zoneIdx = s.indexOf('%');
  if (zoneIdx !== -1) s = s.slice(0, zoneIdx);
  if (!s) return null;

  // Handle embedded IPv4 tail (e.g. `::ffff:192.0.2.128`)
  const lastColon = s.lastIndexOf(':');
  if (lastColon !== -1 && s.slice(lastColon + 1).includes('.')) {
    const v4Part = s.slice(lastColon + 1);
    if (isIP(v4Part) !== 4) return null;
    const octets = v4Part.split('.').map(Number);
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    s = `${s.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblParts = s.split('::');
  if (dblParts.length > 2) return null;
  let groups: string[];
  if (dblParts.length === 2) {
    const left = dblParts[0] ? dblParts[0].split(':') : [];
    const right = dblParts[1] ? dblParts[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = s.split(':');
    if (groups.length !== 8) return null;
  }

  let acc = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/u.test(g)) return null;
    acc = (acc << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return acc;
}

function ipv6InCidr(addr: bigint, prefixHex: string, prefixLen: number): boolean {
  const base = parseIpv6ToBigInt(prefixHex);
  if (base === null) return false;
  const shift = BigInt(128 - prefixLen);
  return (addr >> shift) === (base >> shift);
}

const RESTRICTED_IPV6_CIDRS: ReadonlyArray<readonly [string, number]> = [
  ['2001::', 23], // IANA IETF Protocol Assignments (RFC 2928, non-global default: Teredo, Benchmarking, ORCHID/v2, 2001:5::, 2001:1ff::, etc.)
  ['2001:db8::', 32], // Documentation (RFC 3849)
  ['2002::', 16], // 6to4 (RFC 3056)
  ['3fff::', 20], // Documentation (RFC 9637)
  ['5f00::', 16], // SRv6 SIDs (RFC 9602)
];

/**
 * R4-03 + R5-04 (OWASP SSRF / IANA Special-Purpose Registries):
 * Exhaustive canonical IPv4 & 128-bit CIDR IPv6 non-public/reserved address detector.
 */
export function isPrivateOrRestrictedIp(ip: string): boolean {
  const lower = ip.trim().toLowerCase();
  if (!lower) return true;
  const v4 = lower.startsWith('::ffff:') ? lower.slice(7) : lower;
  if (isIP(v4) === 4) {
    const parts = v4.split('.').map(Number);
    const [a = 0, b = 0, c = 0] = parts;
    if (a === 0 || a === 10 || a === 127) return true; // This network / RFC1918 / Loopback
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale (RFC 6598)
    if (a === 169 && b === 254) return true; // Link-local / cloud metadata (RFC 3927)
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
    if (a === 192 && b === 88 && c === 99) return true; // 6to4 Relay
    if (a === 192 && b === 168) return true; // RFC 1918
    if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking (RFC 2544)
    if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // Multicast & Reserved (224.0.0.0/4+)
    return false;
  }
  if (isIP(lower) === 6) {
    const v6 = parseIpv6ToBigInt(lower);
    if (v6 === null) return true;
    // Allow ONLY IANA Global Unicast 2000::/3, excluding all IANA non-global special-purpose CIDRs!
    if (!ipv6InCidr(v6, '2000::', 3)) return true;
    for (const [prefix, len] of RESTRICTED_IPV6_CIDRS) {
      if (ipv6InCidr(v6, prefix, len)) return true;
    }
    return false;
  }
  return true;
}

/**
 * R6-02: DNS resolution bounded by a strict end-to-end deadline.
 */
async function dnsLookupWithDeadline(
  hostname: string,
  timeoutMs: number,
  lookupFn: (
    host: string,
    opts: { all: true },
  ) => Promise<Array<{ address: string; family: number }>> = (h, opts) => dnsLookup(h, opts),
): Promise<Array<{ address: string; family: number }>> {
  const remaining = Math.max(1, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookupFn(hostname, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('PUSH_DNS_TIMEOUT: 推送域名解析超时。'));
        }, remaining);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * R4-03 + R5-03 + R6-02: Executes an HTTPS POST pinned directly to a pre-verified IP address.
 * - Uses `agent: false` so connections are NEVER reused from a pool that could bypass `lookup`.
 * - Handles BOTH `{ all: true }` (Node.js autoSelectFamily) and single-result `lookup` callbacks.
 * - Enforces an end-to-end deadline, blocks 3xx redirects, and destroys the response stream
 *   immediately upon receiving headers so slow/unbounded bodies cannot hold sockets open.
 */
export function httpsPostPinnedPublicIp(input: {
  url: URL;
  verifiedAddress: string;
  verifiedFamily: 4 | 6;
  headers: Record<string, string>;
  body: Buffer;
  timeoutMs?: number;
  /** Optional port/TLS override strictly for local loopback unit tests. */
  port?: number;
  rejectUnauthorized?: boolean;
}): Promise<{ status: number; ok: boolean }> {
  const timeoutMs = Math.max(1, input.timeoutMs ?? 10_000);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn();
    };
    const req = httpsRequest(
      {
        agent: false,
        hostname: input.url.hostname,
        port: input.port ?? 443,
        path: `${input.url.pathname}${input.url.search}`,
        method: 'POST',
        servername: input.url.hostname,
        ...(input.rejectUnauthorized !== undefined
          ? { rejectUnauthorized: input.rejectUnauthorized }
          : {}),
        headers: {
          ...input.headers,
          Connection: 'close',
          'Content-Length': String(input.body.length),
        },
        timeout: timeoutMs,
        lookup: (_hostname, options, callback) => {
          // R5-03 + R6-02: Support BOTH Node.js `all: true` (autoSelectFamily) AND single-result lookup contracts!
          if (options && typeof options === 'object' && options.all) {
            (
              callback as unknown as (
                err: NodeJS.ErrnoException | null,
                addresses: Array<{ address: string; family: number }>,
              ) => void
            )(null, [{ address: input.verifiedAddress, family: input.verifiedFamily }]);
          } else {
            callback(null, input.verifiedAddress, input.verifiedFamily);
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          finish(() =>
            reject(new Error('PUSH_REDIRECT_BLOCKED: 推送服务端返回重定向，已安全拒绝。')),
          );
          res.destroy();
          return;
        }
        finish(() => resolve({ status, ok: status >= 200 && status < 300 }));
        // R6-02: Destroy response stream immediately once status is read so slow/unbounded bodies cannot linger.
        res.destroy();
      },
    );
    const deadline = setTimeout(() => {
      req.destroy(new Error('PUSH_TIMEOUT: 推送请求总耗时超过截止时间。'));
    }, timeoutMs);
    if (typeof deadline.unref === 'function') deadline.unref();
    req.on('timeout', () => {
      req.destroy(new Error('PUSH_TIMEOUT: 推送请求超时。'));
    });
    req.on('error', (err) => finish(() => reject(err)));
    req.end(input.body);
  });
}

/**
 * R3-07 (OWASP SSRF Defense): Validates a Web Push endpoint URL:
 * - Strictly https://, standard port 443, no embedded credentials
 * - Rejects localhost, .local/.internal hostnames, and literal private/loopback/link-local IPs
 */
export function assertSafePushEndpointUrl(endpoint: string): URL {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(endpoint);
  } catch {
    throw new Error('PUSH_ENDPOINT_INVALID: Web Push endpoint 必须为合法 HTTPS URL。');
  }
  if (parsedUrl.protocol !== 'https:') {
    throw new Error('PUSH_ENDPOINT_INVALID: Web Push endpoint 必须使用 https:// 协议。');
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error('PUSH_ENDPOINT_INVALID: Web Push endpoint 禁止包含内嵌认证凭据。');
  }
  if (parsedUrl.port && parsedUrl.port !== '443') {
    throw new Error('PUSH_ENDPOINT_INVALID: Web Push endpoint 仅允许标准 443 端口。');
  }
  const hostname = parsedUrl.hostname.replace(/^\[(.*)\]$/u, '$1').toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.ts.net') ||
    !hostname.includes('.')
  ) {
    throw new Error('PUSH_ENDPOINT_SSRF_BLOCKED: 禁止将 Web Push 指向本机或内网域名。');
  }
  if (isIP(hostname) !== 0 && isPrivateOrRestrictedIp(hostname)) {
    throw new Error('PUSH_ENDPOINT_SSRF_BLOCKED: 禁止将 Web Push 指向环回、内网或保留 IP 地址。');
  }
  return parsedUrl;
}

export function registerPushSubscription(
  db: TekonDatabase,
  input: {
    principalId: string;
    deviceId?: string | null;
    endpoint: string;
    p256dh: string;
    auth: string;
  },
): PushSubscriptionRecord {
  const endpoint = input.endpoint.trim();
  assertSafePushEndpointUrl(endpoint);
  const p256dh = input.p256dh.trim();
  const auth = input.auth.trim();
  if (!p256dh || !auth) {
    throw new Error('PUSH_KEYS_INVALID: 缺少 p256dh 或 auth 推送加密参数。');
  }
  const now = new Date().toISOString();
  const existing = db
    .prepare('select * from hub_push_subscriptions where endpoint = ?')
    .get(endpoint) as Record<string, unknown> | undefined;

  if (existing) {
    // MF-B15: Forbid cross-principal hijacking/overwriting of an active principal's push endpoint!
    const existingPrincipalId = String(existing.principal_id);
    if (
      existingPrincipalId !== input.principalId &&
      isPrincipalActive(db, existingPrincipalId)
    ) {
      throw new Error(
        'PUSH_ENDPOINT_CONFLICT: 该 Web Push 订阅地址已归属其他活跃主体，禁止跨主体覆盖。',
      );
    }
    db.prepare(
      `update hub_push_subscriptions
       set device_id = ?, principal_id = ?, p256dh = ?, auth = ?, updated_at = ?
       where id = ?`,
    ).run(input.deviceId ?? null, input.principalId, p256dh, auth, now, String(existing.id));
    return {
      id: String(existing.id),
      deviceId: input.deviceId ?? null,
      principalId: input.principalId,
      endpoint,
      p256dh,
      auth,
      createdAt: String(existing.created_at),
      updatedAt: now,
    };
  }

  const id = `psub_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
  db.prepare(
    `insert into hub_push_subscriptions
     (id, device_id, principal_id, endpoint, p256dh, auth, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.deviceId ?? null, input.principalId, endpoint, p256dh, auth, now, now);

  return {
    id,
    deviceId: input.deviceId ?? null,
    principalId: input.principalId,
    endpoint,
    p256dh,
    auth,
    createdAt: now,
    updatedAt: now,
  };
}

export function unregisterPushSubscription(
  db: TekonDatabase,
  principalId: string,
  endpoint: string,
): boolean {
  const info = db
    .prepare('delete from hub_push_subscriptions where principal_id = ? and endpoint = ?')
    .run(principalId, endpoint.trim());
  return info.changes > 0;
}

export function listPushSubscriptions(
  db: TekonDatabase,
  principalId?: string,
): PushSubscriptionRecord[] {
  const rows = (
    principalId
      ? db
          .prepare('select * from hub_push_subscriptions where principal_id = ? order by updated_at desc')
          .all(principalId)
      : db.prepare('select * from hub_push_subscriptions order by updated_at desc').all()
  ) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    deviceId: r.device_id ? String(r.device_id) : null,
    principalId: String(r.principal_id),
    endpoint: String(r.endpoint),
    p256dh: String(r.p256dh),
    auth: String(r.auth),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  }));
}

/**
 * Signs an RFC 8292 VAPID ES256 JWT for the target push service origin.
 */
export function buildVapidAuthHeader(
  vapid: VapidKeyPair,
  endpoint: string,
  ttlSeconds = 3600,
): string {
  const aud = new URL(endpoint).origin;
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.min(ttlSeconds, 43_200));
  const headerB64 = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payloadB64 = Buffer.from(
    JSON.stringify({ aud, exp, sub: vapid.subject }),
  ).toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const signer = createSign('SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = signer.sign({ key: vapid.privateKeyPem, dsaEncoding: 'ieee-p1363' });
  const jwt = `${signingInput}.${sig.toString('base64url')}`;
  return `vapid t=${jwt}, k=${vapid.publicKeyBase64Url}`;
}

export interface DispatchPushResult {
  attempted: number;
  delivered: number;
  pruned: number;
  skippedUnauthorized: number;
  failed: number;
}

/**
 * MF-B15 (#11): Standard RFC 8291 §4 + RFC 8188 `aes128gcm` Web Push payload encryption.
 * Encrypts the sanitized JSON payload with the subscriber's P-256 `p256dh` public key and
 * 16-byte `auth` secret so push relays (Apple/Google/Mozilla) NEVER see plaintext payloads!
 */
export function encryptWebPushAes128Gcm(input: {
  plaintext: string | Buffer;
  subscriberP256dhBase64Url: string;
  subscriberAuthBase64Url: string;
  salt?: Buffer;
}): Buffer {
  const uaPub = Buffer.from(input.subscriberP256dhBase64Url, 'base64url');
  const authSecret = Buffer.from(input.subscriberAuthBase64Url, 'base64url');
  if (uaPub.length !== 65 || uaPub[0] !== 0x04) {
    throw new Error('PUSH_KEY_INVALID: p256dh 必须为 65 字节未压缩 P-256 公钥。');
  }
  if (authSecret.length < 16) {
    throw new Error('PUSH_AUTH_INVALID: auth 密钥长度不足 16 字节。');
  }

  const salt = input.salt ?? randomBytes(16);
  const asEcdh = createECDH('prime256v1');
  asEcdh.generateKeys();
  const asPub = asEcdh.getPublicKey(); // 65 bytes uncompressed
  const ecdhSecret = asEcdh.computeSecret(uaPub);

  // RFC 8291 §3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, L=32)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\x00', 'utf8'), uaPub, asPub]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));

  // RFC 8291 §3.4: CEK (16 bytes) & Nonce (12 bytes)
  const cek = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\x00', 'utf8'), 16),
  );
  const nonce = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\x00', 'utf8'), 12),
  );

  // Plaintext padded with RFC 8188 final-record delimiter 0x02
  const plainBuf = Buffer.isBuffer(input.plaintext)
    ? input.plaintext
    : Buffer.from(input.plaintext, 'utf8');
  const padded = Buffer.concat([plainBuf, Buffer.from([0x02])]);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);
  const tag = cipher.getAuthTag();

  // RFC 8188 §2.1 header: salt(16) || rs(4, BE uint32 = 4096) || idlen(1 = 65) || asPub(65)
  const rsBuf = Buffer.alloc(4);
  rsBuf.writeUInt32BE(4096, 0);
  const header = Buffer.concat([salt, rsBuf, Buffer.from([asPub.length]), asPub]);
  return Buffer.concat([header, encrypted, tag]);
}

/**
 * RFC 8291 `aes128gcm` subscriber-side decryptor (used for protocol verification tests).
 */
export function decryptWebPushAes128Gcm(input: {
  ciphertext: Buffer;
  subscriberPrivateKeyBase64Url: string;
  subscriberAuthBase64Url: string;
}): Buffer {
  const buf = input.ciphertext;
  if (buf.length < 86 + 17) throw new Error('PUSH_CIPHERTEXT_SHORT');
  const salt = buf.subarray(0, 16);
  const idLen = buf[20]!;
  const asPub = buf.subarray(21, 21 + idLen);
  const body = buf.subarray(21 + idLen);
  const enc = body.subarray(0, body.length - 16);
  const tag = body.subarray(body.length - 16);

  const uaEcdh = createECDH('prime256v1');
  uaEcdh.setPrivateKey(Buffer.from(input.subscriberPrivateKeyBase64Url, 'base64url'));
  const uaPub = uaEcdh.getPublicKey();
  const authSecret = Buffer.from(input.subscriberAuthBase64Url, 'base64url');
  const ecdhSecret = uaEcdh.computeSecret(asPub);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\x00', 'utf8'), uaPub, asPub]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\x00', 'utf8'), 16),
  );
  const nonce = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\x00', 'utf8'), 12),
  );

  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(enc), decipher.final()]);
  // Strip trailing 0x00 padding bytes and delimiter 0x02
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end -= 1;
  if (end < 0 || padded[end] !== 0x02) throw new Error('PUSH_DELIMITER_INVALID');
  return padded.subarray(0, end);
}

/**
 * MF-B15: Dispatches sanitized Red Line #6 push alerts encrypted with standard RFC 8291 `aes128gcm`:
 * - Re-verifies principal active status, device non-revocation, and project access before sending
 * - Signs RFC 8292 VAPID Authorization header
 * - Encrypts body with subscriber's `p256dh` + `auth` (`Content-Encoding: aes128gcm`)
 * - Automatically prunes 404/410 gone subscriptions from hub.sqlite
 */
export async function dispatchWebPushNotifications(
  db: TekonDatabase,
  input: {
    userHome?: string;
    payload: SanitizedPushPayload;
    fetchFn?: typeof fetch;
    lookupFn?: (
      host: string,
      opts: { all: true },
    ) => Promise<Array<{ address: string; family: number }>>;
    timeoutMs?: number;
  },
): Promise<DispatchPushResult> {
  const subs = listPushSubscriptions(db);
  const result: DispatchPushResult = {
    attempted: 0,
    delivered: 0,
    pruned: 0,
    skippedUnauthorized: 0,
    failed: 0,
  };
  if (subs.length === 0) return result;

  const vapid = ensureVapidKeyPair({ userHome: input.userHome });
  const doFetch = input.fetchFn ?? fetch;

  for (const sub of subs) {
    if (!isPrincipalActive(db, sub.principalId)) {
      result.skippedUnauthorized += 1;
      continue;
    }
    if (sub.deviceId) {
      const dev = db
        .prepare('select revoked_at from hub_devices where id = ?')
        .get(sub.deviceId) as { revoked_at: string | null } | undefined;
      if (!dev || dev.revoked_at) {
        result.skippedUnauthorized += 1;
        continue;
      }
    }
    const prnRow = db
      .prepare('select * from hub_principals where id = ?')
      .get(sub.principalId) as Record<string, unknown> | undefined;
    if (!prnRow) {
      result.skippedUnauthorized += 1;
      continue;
    }
    const principal: HubPrincipal = {
      id: String(prnRow.id),
      kind: String(prnRow.kind) as HubPrincipal['kind'],
      label: String(prnRow.label),
      scopes: JSON.parse(String(prnRow.scopes_json ?? '[]')) as PrincipalScope[],
      projectIds: JSON.parse(String(prnRow.project_ids_json ?? '[]')) as string[],
      expiresAt: String(prnRow.expires_at),
      revokedAt: prnRow.revoked_at ? String(prnRow.revoked_at) : null,
      lastUsedAt: prnRow.last_used_at ? String(prnRow.last_used_at) : null,
      createdByPrincipalId: prnRow.created_by_principal_id
        ? String(prnRow.created_by_principal_id)
        : null,
      createdAt: String(prnRow.created_at),
    };
    if (!canAccessProject(principal, input.payload.projectId)) {
      result.skippedUnauthorized += 1;
      continue;
    }

    result.attempted += 1;
    try {
      const targetUrl = assertSafePushEndpointUrl(sub.endpoint);
      const authHeader = buildVapidAuthHeader(vapid, sub.endpoint);
      // RFC 8030 Topic header: <= 32 URL-safe chars derived deterministically from idempotencyKey when provided
      const topicToken = input.payload.idempotencyKey
        ? `tekon-${createHash('sha256').update(input.payload.idempotencyKey).digest('base64url').slice(0, 26)}`
        : undefined;
      const plaintextJson = JSON.stringify({
        type: input.payload.type,
        title: input.payload.title,
        status: input.payload.status,
        urlPath: input.payload.urlPath,
        tag: topicToken ?? `tekon-${input.payload.runId}`,
      });
      const encryptedBody = encryptWebPushAes128Gcm({
        plaintext: plaintextJson,
        subscriberP256dhBase64Url: sub.p256dh,
        subscriberAuthBase64Url: sub.auth,
      });
      const reqHeaders: Record<string, string> = {
        Authorization: authHeader,
        TTL: '300',
        Urgency: input.payload.type === 'needs_you' ? 'high' : 'normal',
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        ...(topicToken ? { Topic: topicToken } : {}),
      };
      let resp: { status: number; ok: boolean };
      const totalTimeoutMs = Math.max(50, input.timeoutMs ?? 10_000);
      const deadlineAt = Date.now() + totalTimeoutMs;
      if (input.fetchFn) {
        resp = await doFetch(sub.endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(totalTimeoutMs),
          headers: reqHeaders,
          body: new Uint8Array(encryptedBody),
        });
      } else {
        // R4-03 + R6-02: Enforce a SINGLE end-to-end deadline starting BEFORE DNS resolution!
        const resolved = await dnsLookupWithDeadline(
          targetUrl.hostname,
          deadlineAt - Date.now(),
          input.lookupFn,
        );
        if (resolved.length === 0 || resolved.some((r) => isPrivateOrRestrictedIp(r.address))) {
          result.failed += 1;
          continue;
        }
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          throw new Error('PUSH_TIMEOUT: 推送请求在 DNS 解析后已超过总截止时间。');
        }
        const pinned = resolved[0]!;
        resp = await httpsPostPinnedPublicIp({
          url: targetUrl,
          verifiedAddress: pinned.address,
          verifiedFamily: pinned.family === 6 ? 6 : 4,
          headers: reqHeaders,
          body: encryptedBody,
          timeoutMs: remainingMs,
        });
      }
      if (resp.status === 404 || resp.status === 410) {
        db.prepare('delete from hub_push_subscriptions where id = ?').run(sub.id);
        result.pruned += 1;
      } else if (resp.ok) {
        result.delivered += 1;
      } else {
        result.failed += 1;
      }
    } catch {
      result.failed += 1;
    }
  }
  return result;
}
