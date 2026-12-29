import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

/**
 * Optional Zero-Knowledge E2E Relay Envelope & App Shell Integrity (Red Line #1):
 * - ECDH P-256 key agreement + HKDF-SHA256 + AES-256-GCM authenticated encryption
 * - AAD binds `(sessionId, seq, appShellSri)` so a malicious relay cannot replay,
 *   reorder, or tamper with ciphertexts OR serve a modified PWA App Shell!
 */

export interface E2ERelayKeyPair {
  publicKeyBase64Url: string;
  privateKeyBase64Url: string;
}

export interface E2ERelayEnvelope {
  v: 1;
  sessionId: string;
  seq: number;
  ivBase64Url: string;
  tagBase64Url: string;
  ciphertextBase64Url: string;
  appShellSri: string;
}

export function generateE2ERelayKeyPair(): E2ERelayKeyPair {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKeyBase64Url: ecdh.getPublicKey().toString('base64url'),
    privateKeyBase64Url: ecdh.getPrivateKey().toString('base64url'),
  };
}

export function deriveE2ESessionKey(input: {
  localPrivateKeyBase64Url: string;
  remotePublicKeyBase64Url: string;
  sessionId: string;
}): Buffer {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(input.localPrivateKeyBase64Url, 'base64url'));
  const sharedSecret = ecdh.computeSecret(Buffer.from(input.remotePublicKeyBase64Url, 'base64url'));
  const derived = hkdfSync(
    'sha256',
    sharedSecret,
    Buffer.from(`tekon-e2e-relay-v1:${input.sessionId}`, 'utf8'),
    Buffer.from('aes-256-gcm-key', 'utf8'),
    32,
  );
  return Buffer.from(derived);
}

export function computeAppShellIntegrity(contents: string | Buffer): string {
  const digest = createHash('sha256').update(contents).digest('base64');
  return `sha256-${digest}`;
}

export function verifyAppShellIntegrity(
  contents: string | Buffer,
  expectedSri: string,
): boolean {
  return computeAppShellIntegrity(contents) === expectedSri;
}

export function encryptRelayEnvelope(input: {
  sessionKey: Buffer;
  sessionId: string;
  seq: number;
  appShellSri: string;
  plaintext: string;
}): E2ERelayEnvelope {
  if (input.sessionKey.length !== 32) {
    throw new Error('E2E_KEY_INVALID: sessionKey 必须为 32 字节 AES-256 密钥。');
  }
  const iv = randomBytes(12);
  const aad = Buffer.from(
    JSON.stringify({ v: 1, sessionId: input.sessionId, seq: input.seq, appShellSri: input.appShellSri }),
    'utf8',
  );
  const cipher = createCipheriv('aes-256-gcm', input.sessionKey, iv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(input.plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    sessionId: input.sessionId,
    seq: input.seq,
    ivBase64Url: iv.toString('base64url'),
    tagBase64Url: tag.toString('base64url'),
    ciphertextBase64Url: encrypted.toString('base64url'),
    appShellSri: input.appShellSri,
  };
}

export function decryptRelayEnvelope(input: {
  sessionKey: Buffer;
  envelope: E2ERelayEnvelope;
  expectedSessionId: string;
  expectedAppShellSri: string;
  lastAcceptedSeq: number;
}): string {
  const { envelope } = input;
  if (envelope.v !== 1) {
    throw new Error('E2E_VERSION_UNSUPPORTED: 不支持的 E2E 中继协议版本。');
  }
  if (envelope.sessionId !== input.expectedSessionId) {
    throw new Error('E2E_SESSION_MISMATCH: 中继信封会话 ID 不匹配。');
  }
  if (envelope.appShellSri !== input.expectedAppShellSri) {
    throw new Error('E2E_SHELL_INTEGRITY_MISMATCH: App Shell 完整性校验不匹配，拒绝解密。');
  }
  if (!Number.isInteger(envelope.seq) || envelope.seq <= input.lastAcceptedSeq) {
    throw new Error('E2E_REPLAY_DETECTED: 检测到重放或乱序信封序号。');
  }
  const aad = Buffer.from(
    JSON.stringify({
      v: 1,
      sessionId: envelope.sessionId,
      seq: envelope.seq,
      appShellSri: envelope.appShellSri,
    }),
    'utf8',
  );
  const decipher = createDecipheriv(
    'aes-256-gcm',
    input.sessionKey,
    Buffer.from(envelope.ivBase64Url, 'base64url'),
  );
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(envelope.tagBase64Url, 'base64url'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertextBase64Url, 'base64url')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}
