import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import type { TekonDatabase } from '../db/connection.js';
import { appendHubAuditEvent } from './hub-db.js';

export type HubProjectStatus =
  | 'available'
  | 'unavailable'
  | 'uninitialized'
  | 'repo_mismatch';

export interface HubProjectRecord {
  id: string;
  name: string;
  repoPath: string;
  gitFingerprint: string | null;
  status: HubProjectStatus;
  lastCheckedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectAuditActor {
  principalId?: string | null;
  principalKind?: string | null;
}

/**
 * Computes a stable identity fingerprint for a Git repository so that if a
 * different repository replaces the directory at the same filesystem path,
 * Tekon detects the substitution instead of silently carrying over old tokens
 * or project identity (I-01).
 */
export function computeGitRepoFingerprint(repoPath: string): string | null {
  try {
    const gitCommonDir = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: repoPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
    ).trim();
    if (!gitCommonDir) return null;
    let rootCommit = '';
    try {
      const roots = execFileSync(
        'git',
        ['rev-list', '--max-parents=0', 'HEAD'],
        { cwd: repoPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
      ).trim();
      rootCommit = roots.split(/\r?\n/u)[0] ?? '';
    } catch {
      // Unborn repo (no commits yet)
    }
    return createHash('sha256')
      .update(`${realpathSync(gitCommonDir)}::${rootCommit}`)
      .digest('hex');
  } catch {
    return null;
  }
}

export function isGitRepoDir(dirPath: string): boolean {
  try {
    const out = execFileSync(
      'git',
      ['rev-parse', '--is-inside-work-tree'],
      { cwd: dirPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
    ).trim();
    return out === 'true';
  } catch {
    return false;
  }
}

function mapProjectRow(row: Record<string, unknown>): HubProjectRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    repoPath: String(row.repo_path),
    gitFingerprint: row.git_fingerprint ? String(row.git_fingerprint) : null,
    status: String(row.status) as HubProjectStatus,
    lastCheckedAt: String(row.last_checked_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function evaluateProjectStatus(
  repoPath: string,
  expectedFingerprint: string | null,
): { status: HubProjectStatus; fingerprint: string | null } {
  if (!existsSync(repoPath)) {
    return { status: 'unavailable', fingerprint: null };
  }
  let real: string;
  try {
    real = realpathSync(repoPath);
  } catch {
    return { status: 'unavailable', fingerprint: null };
  }
  if (real !== repoPath) {
    return { status: 'unavailable', fingerprint: null };
  }
  const fp = computeGitRepoFingerprint(real);
  if (!fp) {
    return { status: 'unavailable', fingerprint: null };
  }
  if (expectedFingerprint && fp !== expectedFingerprint) {
    return { status: 'repo_mismatch', fingerprint: fp };
  }
  const dbExists = existsSync(join(real, '.tekon', 'tekon.sqlite'));
  return {
    status: dbExists ? 'available' : 'uninitialized',
    fingerprint: fp,
  };
}

export function addHubProject(
  db: TekonDatabase,
  input: { repoPath: string; name?: string },
  actor?: ProjectAuditActor,
): HubProjectRecord {
  const abs = resolve(input.repoPath);
  if (!existsSync(abs)) {
    throw new Error(`PROJECT_PATH_NOT_FOUND: 路径不存在：${abs}`);
  }
  const realPath = realpathSync(abs);
  if (!isGitRepoDir(realPath)) {
    throw new Error(`PROJECT_NOT_GIT: 目标目录不是 Git 仓库：${realPath}`);
  }

  const existing = db
    .prepare('select * from hub_projects where repo_path = ?')
    .get(realPath) as Record<string, unknown> | undefined;
  if (existing) {
    return refreshHubProjectStatus(db, String(existing.id));
  }

  const now = new Date().toISOString();
  const id = `prj_${randomUUID().replace(/-/gu, '').slice(0, 12)}`;
  const name = (input.name?.trim() || basename(realPath)).slice(0, 120);
  const fingerprint = computeGitRepoFingerprint(realPath);
  const { status } = evaluateProjectStatus(realPath, fingerprint);

  db.prepare(
    `insert into hub_projects
     (id, name, repo_path, git_fingerprint, status, last_checked_at, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, name, realPath, fingerprint, status, now, now, now);

  appendHubAuditEvent(db, {
    type: 'hub.project.added',
    principalId: actor?.principalId,
    principalKind: actor?.principalKind,
    projectId: id,
    payload: { name, repoPath: realPath, status },
  });

  return mapProjectRow(
    db.prepare('select * from hub_projects where id = ?').get(id) as Record<string, unknown>,
  );
}

export function listHubProjects(
  db: TekonDatabase,
  options: { refresh?: boolean; allowedProjectIds?: string[] } = {},
): HubProjectRecord[] {
  const rows = db
    .prepare('select * from hub_projects order by updated_at desc, name asc')
    .all() as Array<Record<string, unknown>>;

  let projects = rows.map(mapProjectRow);
  if (options.allowedProjectIds && !options.allowedProjectIds.includes('*')) {
    const allowed = new Set(options.allowedProjectIds);
    projects = projects.filter((p) => allowed.has(p.id));
  }
  if (options.refresh) {
    return projects.map((p) => refreshHubProjectStatus(db, p.id));
  }
  return projects;
}

export function getHubProject(
  db: TekonDatabase,
  projectId: string,
): HubProjectRecord | null {
  const row = db
    .prepare('select * from hub_projects where id = ?')
    .get(projectId) as Record<string, unknown> | undefined;
  return row ? mapProjectRow(row) : null;
}

export function getHubProjectByPath(
  db: TekonDatabase,
  repoPath: string,
): HubProjectRecord | null {
  const abs = resolve(repoPath);
  const candidate = existsSync(abs) ? realpathSync(abs) : abs;
  const row = db
    .prepare('select * from hub_projects where repo_path = ?')
    .get(candidate) as Record<string, unknown> | undefined;
  return row ? mapProjectRow(row) : null;
}

export function refreshHubProjectStatus(
  db: TekonDatabase,
  projectId: string,
): HubProjectRecord {
  const rec = getHubProject(db, projectId);
  if (!rec) {
    throw new Error(`PROJECT_NOT_FOUND: 未找到项目 ${projectId}`);
  }
  const { status, fingerprint } = evaluateProjectStatus(
    rec.repoPath,
    rec.gitFingerprint,
  );
  const now = new Date().toISOString();
  const nextFp = rec.gitFingerprint ?? fingerprint;
  db.prepare(
    `update hub_projects
     set status = ?, git_fingerprint = ?, last_checked_at = ?, updated_at = ?
     where id = ?`,
  ).run(status, nextFp, now, now, projectId);
  return {
    ...rec,
    status,
    gitFingerprint: nextFp,
    lastCheckedAt: now,
    updatedAt: now,
  };
}

export function renameHubProject(
  db: TekonDatabase,
  projectId: string,
  name: string,
  actor?: ProjectAuditActor,
): HubProjectRecord {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 120) {
    throw new Error('PROJECT_NAME_INVALID: 项目名称须为 1–120 个字符。');
  }
  const rec = getHubProject(db, projectId);
  if (!rec) {
    throw new Error(`PROJECT_NOT_FOUND: 未找到项目 ${projectId}`);
  }
  const now = new Date().toISOString();
  db.prepare('update hub_projects set name = ?, updated_at = ? where id = ?').run(
    trimmed,
    now,
    projectId,
  );
  appendHubAuditEvent(db, {
    type: 'hub.project.renamed',
    principalId: actor?.principalId,
    principalKind: actor?.principalKind,
    projectId,
    payload: { previousName: rec.name, name: trimmed },
  });
  return { ...rec, name: trimmed, updatedAt: now };
}

export function rebindHubProjectPath(
  db: TekonDatabase,
  projectId: string,
  newPath: string,
  actor?: ProjectAuditActor,
): HubProjectRecord {
  const rec = getHubProject(db, projectId);
  if (!rec) {
    throw new Error(`PROJECT_NOT_FOUND: 未找到项目 ${projectId}`);
  }
  const abs = resolve(newPath);
  if (!existsSync(abs)) {
    throw new Error(`PROJECT_PATH_NOT_FOUND: 路径不存在：${abs}`);
  }
  const realPath = realpathSync(abs);
  if (!isGitRepoDir(realPath)) {
    throw new Error(`PROJECT_NOT_GIT: 目标目录不是 Git 仓库：${realPath}`);
  }
  const fp = computeGitRepoFingerprint(realPath);
  const { status } = evaluateProjectStatus(realPath, fp);
  const now = new Date().toISOString();
  db.prepare(
    `update hub_projects
     set repo_path = ?, git_fingerprint = ?, status = ?, last_checked_at = ?, updated_at = ?
     where id = ?`,
  ).run(realPath, fp, status, now, now, projectId);

  appendHubAuditEvent(db, {
    type: 'hub.project.rebound',
    principalId: actor?.principalId,
    principalKind: actor?.principalKind,
    projectId,
    payload: { previousPath: rec.repoPath, repoPath: realPath, status },
  });

  return {
    ...rec,
    repoPath: realPath,
    gitFingerprint: fp,
    status,
    lastCheckedAt: now,
    updatedAt: now,
  };
}

export function removeHubProject(
  db: TekonDatabase,
  projectId: string,
  options: { hasActiveRuns?: boolean; actor?: ProjectAuditActor } = {},
): void {
  const rec = getHubProject(db, projectId);
  if (!rec) {
    throw new Error(`PROJECT_NOT_FOUND: 未找到项目 ${projectId}`);
  }
  if (options.hasActiveRuns) {
    throw new Error(
      `PROJECT_HAS_ACTIVE_RUNS: 项目 ${rec.name} 存在活跃运行，请先暂停或取消后再移出注册表。`,
    );
  }
  db.prepare('delete from hub_projects where id = ?').run(projectId);
  appendHubAuditEvent(db, {
    type: 'hub.project.removed',
    principalId: options.actor?.principalId,
    principalKind: options.actor?.principalKind,
    projectId,
    payload: { name: rec.name, repoPath: rec.repoPath },
  });
}
