import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import {
  withOrchestratorAuthLockSync,
  type TekonDatabase,
} from '../db/connection.js';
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
  const hasRegisteredFp = Boolean(rec.gitFingerprint && rec.gitFingerprint.trim());
  const { status: rawStatus } = evaluateProjectStatus(
    rec.repoPath,
    rec.gitFingerprint,
  );
  // NEVER backfill a missing git_fingerprint during ordinary refresh — trust can ONLY be
  // established by explicit addHubProject or rebindHubProjectPath!
  const status = hasRegisteredFp
    ? rawStatus
    : rawStatus === 'unavailable'
      ? 'unavailable'
      : 'repo_mismatch';
  const now = new Date().toISOString();
  db.prepare(
    `update hub_projects
     set status = ?, last_checked_at = ?, updated_at = ?
     where id = ?`,
  ).run(status, now, now, projectId);
  return {
    ...rec,
    status,
    gitFingerprint: rec.gitFingerprint,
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
  options: { userHome?: string } = {},
): HubProjectRecord {
  return withOrchestratorAuthLockSync(
    options.userHome,
    () => {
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
    const tx = db.transaction(() => {
      // Reject path rebind while any WIP pull commit for this project is actively holding `wip_pull_lock_id`!
      const hasJobsTable = db
        .prepare("select 1 from sqlite_master where type = 'table' and name = 'hub_worker_jobs'")
        .get();
      if (hasJobsTable) {
        const lockedWip = db
          .prepare(
            `select id from hub_worker_jobs where project_id = ? and wip_pull_lock_id is not null limit 1`,
          )
          .get(projectId) as { id: string } | undefined;
        if (lockedWip) {
          throw new Error(
            `PROJECT_REBIND_BLOCKED: 项目 '${projectId}' 正在执行 WIP 代码拉回提交 (${lockedWip.id})，请稍后再重新绑定路径。`,
          );
        }
      }
      db.prepare(
        `update hub_projects
         set repo_path = ?, git_fingerprint = ?, status = ?, last_checked_at = ?, updated_at = ?
         where id = ?`,
      ).run(realPath, fp, status, now, now, projectId);
    });
    tx.immediate();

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
  }, { hubDbPath: db.filenamePath });
}

export function removeHubProject(
  db: TekonDatabase,
  projectId: string,
  options: { hasActiveRuns?: boolean; actor?: ProjectAuditActor; userHome?: string } = {},
): void {
  withOrchestratorAuthLockSync(
    options.userHome,
    () => {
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
    },
    { hubDbPath: db.filenamePath },
  );
}

/**
 * Shared authoritative project identity & Git repository fingerprint gate.
 * Every Hub/CLI Git bundle read, writeback landing, crash recovery, WIP pull, and
 * cross-DB handoff reconcile MUST pass this check before touching the repository or project DB.
 */
export function assertRegisteredProjectRepoIdentity(
  db: TekonDatabase,
  projectId: string,
  options: { requireInitializedDb?: boolean } = {},
): {
  project: HubProjectRecord;
  repoPath: string;
  dbPath: string;
  fingerprint: string;
} {
  const proj = getHubProject(db, projectId);
  if (!proj) {
    throw new Error(`PROJECT_NOT_FOUND: 未找到已注册项目 '${projectId}'。`);
  }
  if (!proj.gitFingerprint || !proj.gitFingerprint.trim()) {
    throw new Error(
      `PROJECT_FINGERPRINT_MISSING: 项目 '${projectId}' 缺少已登记的 Git 仓库指纹，请先执行 rebind 重新建立可信绑定。`,
    );
  }
  const evalRes = evaluateProjectStatus(proj.repoPath, proj.gitFingerprint);
  if (evalRes.status === 'repo_mismatch') {
    throw new Error(
      `PROJECT_REPO_MISMATCH: 项目 '${projectId}' 路径下的 Git 仓库指纹与注册记录不匹配，拒绝访问。`,
    );
  }
  if (evalRes.status === 'unavailable' || !evalRes.fingerprint) {
    throw new Error(
      `PROJECT_UNAVAILABLE: 项目 '${projectId}' 路径不可用或不是有效 Git 仓库，拒绝访问。`,
    );
  }
  const dbPath = join(proj.repoPath, '.tekon', 'tekon.sqlite');
  if (options.requireInitializedDb && !existsSync(dbPath)) {
    throw new Error(
      `PROJECT_DB_MISSING: 项目 '${projectId}' 尚未初始化 .tekon/tekon.sqlite 数据库，拒绝自动建库绕过。`,
    );
  }
  return {
    project: proj,
    repoPath: proj.repoPath,
    dbPath,
    fingerprint: evalRes.fingerprint,
  };
}
