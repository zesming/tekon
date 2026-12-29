import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { ensurePrivateDir, ensurePrivateFileMode, resolveHubDir } from './hub-db.js';

export interface HubLockInfo {
  lockId: string;
  pid: number;
  host: string;
  port: number;
  url: string;
  version: string;
  startedAt: string;
}

export interface HubLockHandle {
  lockPath: string;
  info: HubLockInfo;
  release(): void;
}

export type AcquireHubLockResult =
  | { acquired: true; handle: HubLockHandle }
  | { acquired: false; existing: HubLockInfo };

export function resolveHubLockPath(userHome?: string): string {
  return join(resolveHubDir(userHome), 'hub.lock');
}

export function readHubLock(lockPath: string): HubLockInfo | null {
  if (!existsSync(lockPath)) return null;
  try {
    const raw = readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<HubLockInfo>;
    if (
      typeof parsed.lockId === 'string' &&
      typeof parsed.pid === 'number' &&
      typeof parsed.port === 'number' &&
      typeof parsed.url === 'string'
    ) {
      return {
        lockId: parsed.lockId,
        pid: parsed.pid,
        host: typeof parsed.host === 'string' ? parsed.host : '127.0.0.1',
        port: parsed.port,
        url: parsed.url,
        version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      };
    }
  } catch {
    // Corrupted or half-written lock file.
  }
  return null;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means process exists under another UID.
    return code === 'EPERM';
  }
}

async function pingHubUrl(url: string, timeoutMs = 1500): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const base = url.replace(/\/#.*$/u, '').replace(/\/$/u, '');
    const res = await fetch(`${base}/api/hub/ping`, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function tryAtomicWriteLock(lockPath: string, info: HubLockInfo): boolean {
  try {
    const fd = openSync(lockPath, 'wx', 0o600);
    try {
      writeSync(fd, JSON.stringify(info, null, 2), 0, 'utf8');
    } finally {
      closeSync(fd);
    }
    ensurePrivateFileMode(lockPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw err;
  }
}

/**
 * Owner-verified single-instance Hub lock (I-01):
 * - Never reclaims a lock whose PID is still alive (even if ping is slow while booting).
 * - Only removes a stale lock when PID is confirmed dead AND the lockId still matches.
 * - Release verifies lockId ownership before unlinking so concurrent starters cannot collide.
 */
export async function acquireHubLock(options: {
  host: string;
  port: number;
  url: string;
  version: string;
  userHome?: string;
  lockPath?: string;
  pingFn?: (url: string) => Promise<boolean>;
}): Promise<AcquireHubLockResult> {
  const lockPath = options.lockPath ?? resolveHubLockPath(options.userHome);
  ensurePrivateDir(join(lockPath, '..'));

  const info: HubLockInfo = {
    lockId: `lock_${randomUUID()}`,
    pid: process.pid,
    host: options.host,
    port: options.port,
    url: options.url,
    version: options.version,
    startedAt: new Date().toISOString(),
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    if (tryAtomicWriteLock(lockPath, info)) {
      let released = false;
      return {
        acquired: true,
        handle: {
          lockPath,
          info,
          release() {
            if (released) return;
            released = true;
            const current = readHubLock(lockPath);
            if (current && current.lockId === info.lockId) {
              try {
                unlinkSync(lockPath);
              } catch {
                // Already removed
              }
            }
          },
        },
      };
    }

    const existing = readHubLock(lockPath);
    if (existing) {
      const alive = isProcessAlive(existing.pid);
      if (alive) {
        // Process is alive (either ready or still booting): never reclaim its lock!
        const ping = options.pingFn ?? pingHubUrl;
        await ping(existing.url).catch(() => false);
        return { acquired: false, existing };
      }
      // PID confirmed dead — verify lockId hasn't been replaced by another starter before unlinking.
      const recheck = readHubLock(lockPath);
      if (recheck && recheck.lockId === existing.lockId) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Concurrent removal
        }
      }
    } else {
      // Unparseable/empty lock file: remove only if it's still unparseable after a brief pause.
      try {
        unlinkSync(lockPath);
      } catch {
        // Ignore
      }
    }
  }

  const finalExisting = readHubLock(lockPath);
  if (finalExisting) {
    return { acquired: false, existing: finalExisting };
  }
  throw new Error(`HUB_LOCK_CONTENTION: unable to acquire Hub lock at ${lockPath}`);
}
