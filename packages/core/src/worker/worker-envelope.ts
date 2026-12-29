import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { ensurePrivateDir, resolveHubDir } from '../hub/hub-db.js';

export interface HubWorkerSigningKeyPair {
  publicKeyPem: string;
  privateKeyPem: string;
  keyFingerprint: string;
  createdAt: string;
}

/**
 * P0-01: Complete security-critical fields bound under Hub's Ed25519 signature.
 * Workers MUST derive ALL policy & execution decisions EXCLUSIVELY from the verified
 * `WorkerJobEnvelope` and the hash-verified `payloadJson` (never unverified transport fields!).
 */
export interface WorkerJobEnvelope {
  version: 1;
  jobId: string;
  workerId: string;
  projectId: string;
  runId: string;
  nodeId: string;
  requestId: string | null;
  jobKind: 'node_exec' | 'handoff_claim';
  driver: string | null;
  targetOs: string | null;
  requiresCapabilities: string[];
  leaseId: string;
  attempt: number;
  requiresWrite: boolean;
  issuedAt: string;
  expiresAt: string;
  payloadSha256: string;
}

export interface VerifiedWorkerJobData {
  envelope: WorkerJobEnvelope;
  payload: Record<string, unknown>;
}

function resolveSigningKeyPath(userHome?: string): string {
  return join(resolveHubDir(userHome), 'worker-signing.json');
}

export function computePayloadSha256(payloadJson: string): string {
  return createHash('sha256').update(payloadJson, 'utf8').digest('hex');
}

/**
 * P1-15: Strictly verifies a secret file is NOT a symlink, IS a regular file,
 * is owned by the current UID (on POSIX), and has 0o600 permissions (no group/other bits).
 */
export function assertStrictPrivateFile(filePath: string, label: string): void {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`WORKER_KEY_INSECURE: ${label} 不能为符号链接或非普通文件 (${filePath})。`);
  }
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error(`WORKER_KEY_INSECURE: ${label} 文件所有者与当前进程不一致。`);
    }
    if ((st.mode & 0o077) !== 0) {
      try {
        chmodSync(filePath, 0o600);
      } catch {
        // Re-check below; fail closed if mode is still insecure!
      }
      const after = lstatSync(filePath);
      if ((after.mode & 0o077) !== 0) {
        throw new Error(
          `WORKER_KEY_PERMISSIONS_INSECURE: ${label} 权限过于宽松（需 0600），且无法自动修正，拒绝加载。`,
        );
      }
    }
  }
}

function readVerifiedSigningKeyFile(keyPath: string): HubWorkerSigningKeyPair {
  assertStrictPrivateFile(keyPath, 'Hub Worker Ed25519 签名密钥');
  const parsed = JSON.parse(readFileSync(keyPath, 'utf8')) as Partial<HubWorkerSigningKeyPair>;
  if (!parsed.publicKeyPem || !parsed.privateKeyPem || !parsed.keyFingerprint) {
    throw new Error('WORKER_KEY_CORRUPTED: Hub Worker 签名密钥文件损坏。');
  }
  return parsed as HubWorkerSigningKeyPair;
}

/**
 * P1-15: Generates or loads Hub's Ed25519 Worker Job signing keypair with:
 * - Multi-process race safety via atomic O_CREAT|O_EXCL (`wx`) creation (loser re-reads winner's key!)
 * - Strict symlink rejection & verified `0o600` POSIX permissions
 */
export function ensureHubWorkerSigningKeyPair(
  options: { userHome?: string } = {},
): HubWorkerSigningKeyPair {
  const dir = resolveHubDir(options.userHome);
  ensurePrivateDir(dir);
  const keyPath = resolveSigningKeyPath(options.userHome);

  if (existsSync(keyPath)) {
    return readVerifiedSigningKeyFile(keyPath);
  }

  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const keyFingerprint = createHash('sha256').update(publicKey, 'utf8').digest('hex').slice(0, 16);
  const kp: HubWorkerSigningKeyPair = {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    keyFingerprint,
    createdAt: new Date().toISOString(),
  };

  try {
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
    const fd = openSync(keyPath, flags, 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify(kp, null, 2)}\n`, 'utf8');
    } finally {
      closeSync(fd);
    }
    assertStrictPrivateFile(keyPath, 'Hub Worker Ed25519 签名密钥');
    return kp;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      // Another process won the atomic O_EXCL race — load its canonical key!
      return readVerifiedSigningKeyFile(keyPath);
    }
    throw err;
  }
}

function canonicalEnvelopeBytes(envelope: WorkerJobEnvelope): Buffer {
  // Deterministic positional tuple prevents JSON key-reordering malleability.
  const canonical = JSON.stringify([
    'tekon-worker-envelope-v1',
    envelope.version,
    envelope.jobId,
    envelope.workerId,
    envelope.projectId,
    envelope.runId,
    envelope.nodeId,
    envelope.requestId,
    envelope.jobKind,
    envelope.driver,
    envelope.targetOs,
    [...envelope.requiresCapabilities].sort(),
    envelope.leaseId,
    envelope.attempt,
    envelope.requiresWrite,
    envelope.issuedAt,
    envelope.expiresAt,
    envelope.payloadSha256,
  ]);
  return Buffer.from(canonical, 'utf8');
}

export function signWorkerJobEnvelope(
  envelope: WorkerJobEnvelope,
  privateKeyPem: string,
): string {
  const sig = sign(null, canonicalEnvelopeBytes(envelope), privateKeyPem);
  return sig.toString('base64url');
}

/**
 * Red Line #4 + P0-01: Verifies Hub's Ed25519 signature, payload SHA-256, target workerId,
 * expiry, and returns the cryptographically bound `{ envelope, payload }` parsed EXCLUSIVELY
 * from the verified `payloadJson`!
 */
export function verifyWorkerJobEnvelope(input: {
  envelope: WorkerJobEnvelope;
  signatureBase64Url: string;
  payloadJson: string;
  hubPublicKeyPem: string;
  expectedWorkerId: string;
  nowMs?: number;
}): VerifiedWorkerJobData {
  const { envelope, signatureBase64Url, payloadJson, hubPublicKeyPem, expectedWorkerId } = input;
  const nowMs = input.nowMs ?? Date.now();
  if (!envelope || envelope.version !== 1) {
    throw new Error('WORKER_ENVELOPE_UNSUPPORTED: 不支持的 Job 信封版本。');
  }
  if (typeof payloadJson !== 'string' || payloadJson.length === 0) {
    throw new Error('WORKER_ENVELOPE_PAYLOAD_INVALID: Job 原始载荷缺失。');
  }
  if (envelope.workerId !== expectedWorkerId) {
    throw new Error('WORKER_ENVELOPE_WRONG_TARGET: Job 信封签发目标与当前 Worker ID 不匹配。');
  }
  if (
    typeof envelope.jobId !== 'string' ||
    !envelope.jobId ||
    typeof envelope.projectId !== 'string' ||
    !envelope.projectId ||
    typeof envelope.leaseId !== 'string' ||
    !envelope.leaseId ||
    !Array.isArray(envelope.requiresCapabilities)
  ) {
    throw new Error('WORKER_ENVELOPE_MALFORMED: Job 信封缺少必需字段。');
  }
  const expiresMs = Date.parse(envelope.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    throw new Error('WORKER_ENVELOPE_EXPIRED: Job 信封已过期，拒绝执行。');
  }
  const actualHash = computePayloadSha256(payloadJson);
  if (actualHash !== envelope.payloadSha256) {
    throw new Error('WORKER_ENVELOPE_PAYLOAD_MISMATCH: Job 载荷摘要与签名信封不一致。');
  }
  let sigBuf: Buffer;
  try {
    sigBuf = Buffer.from(signatureBase64Url, 'base64url');
  } catch {
    throw new Error('WORKER_ENVELOPE_SIGNATURE_INVALID: Job 信封签名格式无效。');
  }
  const ok = verify(null, canonicalEnvelopeBytes(envelope), hubPublicKeyPem, sigBuf);
  if (!ok) {
    throw new Error('WORKER_ENVELOPE_SIGNATURE_INVALID: Hub Ed25519 签名校验失败，拒绝执行。');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    throw new Error('WORKER_ENVELOPE_PAYLOAD_INVALID: Job 原始载荷不是合法 JSON。');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('WORKER_ENVELOPE_PAYLOAD_INVALID: Job 原始载荷必须为 JSON 对象。');
  }
  return {
    envelope,
    payload: parsed as Record<string, unknown>,
  };
}
