import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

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

export interface ToolsLockFile {
  version: 1;
  skills: Record<string, LockedSkillEntry>;
  mcps: Record<string, LockedMcpEntry>;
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
      updatedAt: new Date(0).toISOString(),
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<ToolsLockFile>;
    return {
      version: 1,
      skills: parsed.skills && typeof parsed.skills === 'object' ? parsed.skills : {},
      mcps: parsed.mcps && typeof parsed.mcps === 'object' ? parsed.mcps : {},
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return {
      version: 1,
      skills: {},
      mcps: {},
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
    updatedAt: new Date().toISOString(),
  };
  writeFileAtomically(lockPath, `${JSON.stringify(next, null, 2)}\n`);
  ensurePrivateFileMode(lockPath);
}
