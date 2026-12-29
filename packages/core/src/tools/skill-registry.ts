import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';

import { identifierSchema } from '../types/domain.js';
import { redactSecrets } from '../security/secrets.js';
import { ensurePrivateDir, resolveTekonHome } from '../hub/hub-db.js';
import { readToolsLock, writeToolsLock } from './tools-lock.js';

export interface GlobalSkillRecord {
  id: string;
  name: string;
  description: string;
  path: string;
  contentSha256: string;
  charCount: number;
  locked: boolean;
  drift: boolean;
  source?: string;
}

export interface InjectedSkillEntry {
  id: string;
  name: string;
  contentSha256: string;
  contentRedacted: string;
  charCount: number;
  truncated: boolean;
}

export const DEFAULT_SKILLS_CHAR_BUDGET = 24_000;

export function resolveSkillsRoot(userHome?: string): string {
  const tekonHome = resolveTekonHome(userHome);
  if (existsSync(tekonHome) && lstatSync(tekonHome).isSymbolicLink()) {
    throw new Error(`SKILL_SYMLINK_REJECTED: Tekon 主目录不允许为符号链接：${tekonHome}`);
  }
  const root = join(tekonHome, 'skills');
  if (existsSync(root) && lstatSync(root).isSymbolicLink()) {
    throw new Error(`SKILL_SYMLINK_REJECTED: Skill 受管根目录不允许为符号链接：${root}`);
  }
  return root;
}

function assertValidSkillId(id: string): string {
  const parsed = identifierSchema.safeParse(id);
  if (!parsed.success) {
    throw new Error(
      `SKILL_ID_INVALID: Skill ID '${id}' 必须为 kebab-case（小写字母开头，仅含小写字母、数字和连字符）。`,
    );
  }
  return parsed.data;
}

function parseSkillFrontmatter(raw: string, fallbackId: string): {
  name: string;
  description: string;
} {
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/u);
  if (!fmMatch) {
    const firstHeading = raw.match(/^#\s+(.+)$/mu)?.[1]?.trim();
    return { name: firstHeading || fallbackId, description: '' };
  }
  const block = fmMatch[1] ?? '';
  const name =
    block.match(/^name\s*:\s*["']?([^"'\r\n]+)["']?\s*$/mu)?.[1]?.trim() ||
    fallbackId;
  const description =
    block.match(/^description\s*:\s*["']?([^"'\r\n]+)["']?\s*$/mu)?.[1]?.trim() ||
    '';
  return { name, description };
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function assertNoSymlinksRecursive(dirPath: string): void {
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`SKILL_SYMLINK_REJECTED: Skill 目录不允许包含符号链接：${dirPath}`);
  }
  if (!stat.isDirectory()) return;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, entry.name);
    const est = lstatSync(full);
    if (est.isSymbolicLink()) {
      throw new Error(`SKILL_SYMLINK_REJECTED: Skill 目录不允许包含符号链接：${full}`);
    }
    if (est.isDirectory()) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      assertNoSymlinksRecursive(full);
    }
  }
}

function copySafeTextTree(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    const stat = lstatSync(srcPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`SKILL_SYMLINK_REJECTED: Skill 不允许包含符号链接：${srcPath}`);
    }
    if (stat.isDirectory()) {
      copySafeTextTree(srcPath, destPath);
    } else if (stat.isFile()) {
      const buf = readFileSync(srcPath);
      if (buf.byteLength > 2 * 1024 * 1024) {
        throw new Error(`SKILL_FILE_TOO_LARGE: 单个 Skill 文件不得超过 2 MiB：${srcPath}`);
      }
      writeFileSync(destPath, buf, { mode: 0o600 });
    }
  }
}

export function addSkillFromDir(
  sourceDir: string,
  options: { id?: string; userHome?: string } = {},
): GlobalSkillRecord {
  const absSrc = resolve(sourceDir);
  if (!existsSync(absSrc) || !lstatSync(absSrc).isDirectory()) {
    throw new Error(`SKILL_SOURCE_NOT_FOUND: 目录不存在：${absSrc}`);
  }
  const realSrc = realpathSync(absSrc);
  assertNoSymlinksRecursive(realSrc);
  const skillMd = join(realSrc, 'SKILL.md');
  if (!existsSync(skillMd) || !lstatSync(skillMd).isFile()) {
    throw new Error(`SKILL_MANIFEST_MISSING: 目录缺少 SKILL.md：${absSrc}`);
  }

  const rawContent = readFileSync(skillMd, 'utf8');
  const id = assertValidSkillId(options.id ?? basename(realSrc).toLowerCase().replace(/[^a-z0-9-]+/gu, '-'));
  const skillsRoot = resolveSkillsRoot(options.userHome);
  ensurePrivateDir(skillsRoot);
  const realSkillsRoot = realpathSync(skillsRoot);
  const destDir = join(realSkillsRoot, id);

  // MF-10: Reject overlapping source/target paths and swap atomically via temp staging
  // so an existing skill is never destroyed if copying fails or exceeds size limits!
  if (
    realSrc === destDir ||
    realSrc.startsWith(`${destDir}${sep}`) ||
    destDir.startsWith(`${realSrc}${sep}`)
  ) {
    throw new Error(`SKILL_PATH_OVERLAP: 源目录与目标 Skill 目录不可重叠：${realSrc}`);
  }

  const stagingDir = join(realSkillsRoot, `.tmp-install-${id}-${randomUUID().slice(0, 8)}`);
  const backupDir = join(realSkillsRoot, `.tmp-backup-${id}-${randomUUID().slice(0, 8)}`);
  try {
    copySafeTextTree(realSrc, stagingDir);
    if (existsSync(destDir)) {
      renameSync(destDir, backupDir);
    }
    renameSync(stagingDir, destDir);
    if (existsSync(backupDir)) {
      rmSync(backupDir, { recursive: true, force: true });
    }
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    if (!existsSync(destDir) && existsSync(backupDir)) {
      try {
        renameSync(backupDir, destDir);
      } catch {
        // best-effort restore
      }
    }
    throw err;
  }

  const digest = sha256Text(rawContent);
  const lock = readToolsLock(options.userHome);
  lock.skills[id] = {
    id,
    source: `local:${absSrc}`,
    contentSha256: digest,
    updatedAt: new Date().toISOString(),
  };
  writeToolsLock(lock, options.userHome);

  const meta = parseSkillFrontmatter(rawContent, id);
  return {
    id,
    name: meta.name,
    description: meta.description,
    path: join(destDir, 'SKILL.md'),
    contentSha256: digest,
    charCount: rawContent.length,
    locked: true,
    drift: false,
    source: lock.skills[id].source,
  };
}

export function listGlobalSkills(userHome?: string): GlobalSkillRecord[] {
  const root = resolveSkillsRoot(userHome);
  if (!existsSync(root)) return [];
  const lock = readToolsLock(userHome);
  const records: GlobalSkillRecord[] = [];

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!identifierSchema.safeParse(entry.name).success) continue;
    const skillDir = join(root, entry.name);
    const skillMd = join(skillDir, 'SKILL.md');
    if (!existsSync(skillMd)) continue;
    try {
      if (lstatSync(skillDir).isSymbolicLink() || lstatSync(skillMd).isSymbolicLink()) {
        continue;
      }
      const raw = readFileSync(skillMd, 'utf8');
      const digest = sha256Text(raw);
      const locked = lock.skills[entry.name];
      const meta = parseSkillFrontmatter(raw, entry.name);
      records.push({
        id: entry.name,
        name: meta.name,
        description: meta.description,
        path: skillMd,
        contentSha256: digest,
        charCount: raw.length,
        locked: Boolean(locked),
        drift: Boolean(locked && locked.contentSha256 !== digest),
        source: locked?.source,
      });
    } catch {
      // Skip unreadable entry
    }
  }
  return records.sort((a, b) => a.id.localeCompare(b.id));
}

export function getGlobalSkillContent(
  skillId: string,
  userHome?: string,
): { record: GlobalSkillRecord; content: string } | null {
  const safeId = assertValidSkillId(skillId);
  const root = resolveSkillsRoot(userHome);
  const skillDir = join(root, safeId);
  const skillMd = join(skillDir, 'SKILL.md');
  if (!existsSync(skillMd)) return null;
  if (lstatSync(skillDir).isSymbolicLink() || lstatSync(skillMd).isSymbolicLink()) {
    throw new Error(`SKILL_SYMLINK_REJECTED: 全局 Skill '${safeId}' 不允许使用符号链接。`);
  }
  const content = readFileSync(skillMd, 'utf8');
  const digest = sha256Text(content);
  const lock = readToolsLock(userHome);
  const locked = lock.skills[safeId];
  const meta = parseSkillFrontmatter(content, safeId);
  return {
    record: {
      id: safeId,
      name: meta.name,
      description: meta.description,
      path: skillMd,
      contentSha256: digest,
      charCount: content.length,
      locked: Boolean(locked),
      drift: Boolean(locked && locked.contentSha256 !== digest),
      source: locked?.source,
    },
    content,
  };
}

export function removeGlobalSkill(skillId: string, userHome?: string): boolean {
  const safeId = assertValidSkillId(skillId);
  const root = resolveSkillsRoot(userHome);
  if (!existsSync(root)) return false;
  const realRoot = realpathSync(root);
  const skillDir = join(realRoot, safeId);
  const existed = existsSync(skillDir);
  if (existed) {
    if (lstatSync(skillDir).isSymbolicLink()) {
      throw new Error(`SKILL_SYMLINK_REJECTED: 拒绝删除符号链接 Skill 目录：${skillDir}`);
    }
    const realSkillDir = realpathSync(skillDir);
    if (!realSkillDir.startsWith(`${realRoot}${sep}`)) {
      throw new Error(`SKILL_PATH_OUT_OF_BOUNDS: Skill 真实路径超出受管根目录：${realSkillDir}`);
    }
    rmSync(realSkillDir, { recursive: true, force: true });
  }
  const lock = readToolsLock(userHome);
  if (lock.skills[safeId]) {
    delete lock.skills[safeId];
    writeToolsLock(lock, userHome);
  }
  return existed;
}

/**
 * Resolves and freezes ordered Skills for a role into redacted, budget-bounded
 * inline blocks for stable-prefix injection (D2 / I-03).
 */
export function resolveAndFreezeRoleSkills(
  skillIds: string[],
  options: { userHome?: string; maxChars?: number } = {},
): { skills: InjectedSkillEntry[]; missing: string[] } {
  const budget = Math.max(1000, options.maxChars ?? DEFAULT_SKILLS_CHAR_BUDGET);
  const dedup = [...new Set(skillIds.map((s) => s.trim()).filter(Boolean))];
  const skills: InjectedSkillEntry[] = [];
  const missing: string[] = [];
  let remaining = budget;

  for (const id of dedup) {
    const loaded = getGlobalSkillContent(id, options.userHome);
    if (!loaded) {
      missing.push(id);
      continue;
    }
    const redacted = redactSecrets(loaded.content).content.trim();
    if (remaining <= 0) {
      skills.push({
        id,
        name: loaded.record.name,
        contentSha256: loaded.record.contentSha256,
        contentRedacted: '[Skill 已截断：超出总字符预算]',
        charCount: 0,
        truncated: true,
      });
      continue;
    }
    if (redacted.length > remaining) {
      const slice = `${redacted.slice(0, Math.max(0, remaining - 32)).trimEnd()}\n\n[Skill 已截断]`;
      skills.push({
        id,
        name: loaded.record.name,
        contentSha256: loaded.record.contentSha256,
        contentRedacted: slice,
        charCount: slice.length,
        truncated: true,
      });
      remaining = 0;
    } else {
      skills.push({
        id,
        name: loaded.record.name,
        contentSha256: loaded.record.contentSha256,
        contentRedacted: redacted,
        charCount: redacted.length,
        truncated: false,
      });
      remaining -= redacted.length;
    }
  }

  return { skills, missing };
}
