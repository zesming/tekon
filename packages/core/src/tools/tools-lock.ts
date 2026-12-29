import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import semver from 'semver';

import { writeFileAtomically } from '../artifact/store.js';
import { ensurePrivateDir, ensurePrivateFileMode, resolveTekonHome } from '../hub/hub-db.js';

export interface LockedSkillEntry {
  id: string;
  source: string;
  contentSha256: string;
  updatedAt: string;
}

export interface LockedMcpEntry {
  id: string;
  configSha256: string;
  trustedAt: string;
}

export type CliToolPackageManager = 'brew' | 'apt' | 'winget' | 'npm' | 'cargo' | 'manual';

export interface LockedCliToolEntry {
  id: string;
  binary: string;
  packageManager: CliToolPackageManager;
  packageName: string;
  versionConstraint?: string;
  description?: string;
  updatedAt: string;
}

export interface ToolsLockFile {
  version: 1;
  skills: Record<string, LockedSkillEntry>;
  mcps: Record<string, LockedMcpEntry>;
  cliTools: Record<string, LockedCliToolEntry>;
  updatedAt: string;
}

export function resolveToolsDir(userHome?: string): string {
  return join(resolveTekonHome(userHome), 'tools');
}

export function resolveToolsLockPath(userHome?: string): string {
  return join(resolveToolsDir(userHome), 'tools.lock.json');
}

export function readToolsLock(userHome?: string): ToolsLockFile {
  const lockPath = resolveToolsLockPath(userHome);
  if (!existsSync(lockPath)) {
    return {
      version: 1,
      skills: {},
      mcps: {},
      cliTools: {},
      updatedAt: new Date(0).toISOString(),
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<ToolsLockFile>;
    return {
      version: 1,
      skills: parsed.skills && typeof parsed.skills === 'object' ? parsed.skills : {},
      mcps: parsed.mcps && typeof parsed.mcps === 'object' ? parsed.mcps : {},
      cliTools: parsed.cliTools && typeof parsed.cliTools === 'object' ? parsed.cliTools : {},
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return {
      version: 1,
      skills: {},
      mcps: {},
      cliTools: {},
      updatedAt: new Date().toISOString(),
    };
  }
}

export function writeToolsLock(lock: ToolsLockFile, userHome?: string): void {
  const dir = resolveToolsDir(userHome);
  ensurePrivateDir(dir);
  const lockPath = resolveToolsLockPath(userHome);
  const next: ToolsLockFile = {
    version: 1,
    skills: lock.skills,
    mcps: lock.mcps,
    cliTools: lock.cliTools ?? {},
    updatedAt: new Date().toISOString(),
  };
  writeFileAtomically(lockPath, `${JSON.stringify(next, null, 2)}\n`);
  ensurePrivateFileMode(lockPath);
}

/**
 * P1-20: Strict cross-device transport projection of `tools.lock.json`.
 * Strips ALL unknown fields, local absolute skill source paths, free-form descriptions,
 * and any credential values — only immutable declarations, digests, and version constraints leave the Hub!
 */
export interface TransportToolsLockFile {
  version: 1;
  skills: Record<string, { id: string; contentSha256: string; updatedAt: string }>;
  mcps: Record<string, { id: string; configSha256: string; trustedAt: string }>;
  cliTools: Record<
    string,
    {
      id: string;
      binary: string;
      packageManager: CliToolPackageManager;
      packageName: string;
      versionConstraint?: string;
      updatedAt: string;
    }
  >;
  updatedAt: string;
}

const VALID_PMS = new Set<CliToolPackageManager>(['brew', 'apt', 'winget', 'npm', 'cargo', 'manual']);
const TRANSPORT_SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/u;
const TRANSPORT_SAFE_BIN_RE = /^[a-zA-Z0-9._-]{1,64}$/u;
const TRANSPORT_SHA256_RE = /^[a-f0-9]{64}$/iu;

/**
 * P1-19 + P1-20: Single Source of Truth SemVer range validator shared by transport sanitization
 * and sync constraint evaluation (powered by official `node-semver` `validRange`).
 * Checks raw length (<=64) & raw newlines BEFORE trimming, rejects empty `||` branches (which
 * node-semver would turn into wildcard `*`), and rejects all invalid SemVer strings!
 */
export function isValidVersionConstraint(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (raw.length === 0 || raw.length > 64 || /[\r\n]/u.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const branches = trimmed.split('||');
  if (branches.some((b) => b.trim().length === 0)) return false;
  return semver.validRange(trimmed) !== null;
}
const TRANSPORT_PM_SPEC_PATTERNS: Record<CliToolPackageManager, RegExp> = {
  brew: /^[a-z0-9][a-z0-9._+-]{0,63}$/u,
  apt: /^[a-z0-9][a-z0-9.+-]{0,63}$/u,
  winget: /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}\.[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u,
  npm: /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,63}$/u,
  cargo: /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u,
  manual: /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u,
};

function sanitizeIsoTimestamp(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function isSafeTransportIdentifier(v: unknown): v is string {
  return typeof v === 'string' && TRANSPORT_SAFE_ID_RE.test(v) && !v.includes('..') && !v.startsWith('-');
}

export function sanitizeToolsLockForTransport(raw: unknown): TransportToolsLockFile {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const outSkills: TransportToolsLockFile['skills'] = {};
  if (src.skills && typeof src.skills === 'object') {
    for (const [k, v] of Object.entries(src.skills as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue;
      const item = v as Record<string, unknown>;
      if (
        isSafeTransportIdentifier(k) &&
        isSafeTransportIdentifier(item.id) &&
        item.id === k &&
        typeof item.contentSha256 === 'string' &&
        TRANSPORT_SHA256_RE.test(item.contentSha256)
      ) {
        outSkills[k] = {
          id: item.id,
          contentSha256: item.contentSha256.toLowerCase(),
          updatedAt: sanitizeIsoTimestamp(item.updatedAt),
        };
      }
    }
  }
  const outMcps: TransportToolsLockFile['mcps'] = {};
  if (src.mcps && typeof src.mcps === 'object') {
    for (const [k, v] of Object.entries(src.mcps as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue;
      const item = v as Record<string, unknown>;
      if (
        isSafeTransportIdentifier(k) &&
        isSafeTransportIdentifier(item.id) &&
        item.id === k &&
        typeof item.configSha256 === 'string' &&
        TRANSPORT_SHA256_RE.test(item.configSha256)
      ) {
        outMcps[k] = {
          id: item.id,
          configSha256: item.configSha256.toLowerCase(),
          trustedAt: sanitizeIsoTimestamp(item.trustedAt),
        };
      }
    }
  }
  const outCliTools: TransportToolsLockFile['cliTools'] = {};
  if (src.cliTools && typeof src.cliTools === 'object') {
    for (const [k, v] of Object.entries(src.cliTools as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue;
      const item = v as Record<string, unknown>;
      if (
        !isSafeTransportIdentifier(k) ||
        !isSafeTransportIdentifier(item.id) ||
        item.id !== k ||
        typeof item.binary !== 'string' ||
        !TRANSPORT_SAFE_BIN_RE.test(item.binary) ||
        item.binary.includes('..') ||
        item.binary.startsWith('-') ||
        typeof item.packageManager !== 'string' ||
        !VALID_PMS.has(item.packageManager as CliToolPackageManager) ||
        typeof item.packageName !== 'string'
      ) {
        continue;
      }
      const pm = item.packageManager as CliToolPackageManager;
      const pmRe = TRANSPORT_PM_SPEC_PATTERNS[pm];
      if (
        !pmRe.test(item.packageName) ||
        item.packageName.includes('..') ||
        item.packageName.startsWith('-') ||
        item.packageName.startsWith('.')
      ) {
        continue;
      }
      // P1-20: If `versionConstraint` is present (not undefined), strictly validate BOTH type & SemVer range
      // via `isValidVersionConstraint` (node-semver); reject entire entry on any malformed value!
      let versionConstraint: string | undefined;
      if ('versionConstraint' in item && item.versionConstraint !== undefined) {
        if (!isValidVersionConstraint(item.versionConstraint)) {
          continue;
        }
        versionConstraint = item.versionConstraint.trim();
      }
      outCliTools[k] = {
        id: item.id,
        binary: item.binary,
        packageManager: pm,
        packageName: item.packageName,
        ...(versionConstraint ? { versionConstraint } : {}),
        updatedAt: sanitizeIsoTimestamp(item.updatedAt),
      };
    }
  }
  return {
    version: 1,
    skills: outSkills,
    mcps: outMcps,
    cliTools: outCliTools,
    updatedAt: sanitizeIsoTimestamp(src.updatedAt) || new Date(0).toISOString(),
  };
}
