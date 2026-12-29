import type { ServerResponse } from 'node:http';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import {
  addHubProject,
  addSkillFromDir,
  addTrustedMcpServer,
  canAccessProject,
  createOwnerLocalPrincipal,
  doctorMcpServers,
  getHubProject,
  getHubProjectByPath,
  getHubSettings,
  isGitRepoDir,
  issueScopedToken,
  listGlobalSkills,
  listHubPrincipals,
  listHubProjects,
  listTrustedMcpServers,
  migrateDatabase,
  ModelCircuitBreaker,
  openHubDatabase,
  openTekonDatabase,
  rebindHubProjectPath,
  refreshHubProjectStatus,
  removeGlobalSkill,
  removeHubProject,
  removeTrustedMcpServer,
  renameHubProject,
  revokeHubPrincipal,
  updateHubSettings,
  type AgentDiscoveryRegistry,
  type HubPrincipal,
  type HubProjectRecord,
  type HubSettings,
  type PrincipalScope,
  type ProviderAdapterResolver,
  type TekonDatabase,
} from '@tekon/core';

import { createApiCaller, type ApiCaller } from './api/root.js';
import { ApiError } from './api/errors.js';

export interface CreateHubManagerOptions {
  defaultProjectRoot: string;
  env?: NodeJS.ProcessEnv;
  userHome?: string;
  workbenchDiscovery?: AgentDiscoveryRegistry;
  workbenchResolver?: ProviderAdapterResolver;
}

export interface HubManager {
  readonly hubDb: TekonDatabase;
  readonly circuitBreaker: ModelCircuitBreaker;
  readonly defaultProjectId: string;
  readonly userHome?: string;
  getProjectApi(projectId?: string): Promise<ApiCaller>;
  getProjectFingerprint(projectId: string): string | null;
  isProjectStillValid(projectId: string, expectedFingerprint: string | null): boolean;
  registerSseStream(principalId: string, response: ServerResponse): () => void;
  closePrincipalStreams(principalId: string): void;
  dispatchHubProcedure(input: {
    path: string;
    rawInput: unknown;
    principal: HubPrincipal;
  }): Promise<unknown> | null;
  close(): Promise<void>;
}

const HUB_NAMESPACES = new Set(['hub', 'token', 'tool', 'failover']);

export function isHubLevelProcedure(path: string): boolean {
  const ns = path.split('.')[0] ?? '';
  return HUB_NAMESPACES.has(ns);
}

function mapHubError(err: unknown): never {
  if (err instanceof ApiError) throw err;
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.startsWith('PROJECT_NOT_FOUND') || msg.startsWith('PRINCIPAL_NOT_FOUND')) {
    throw new ApiError('NOT_FOUND', msg);
  }
  if (
    msg.startsWith('TOKEN_ESCALATION_DENIED') ||
    msg.startsWith('SCOPE_DENIED') ||
    msg.startsWith('OWNER_SESSION_REQUIRED') ||
    msg.startsWith('PROJECT_ACCESS_DENIED')
  ) {
    throw new ApiError('FORBIDDEN', msg);
  }
  if (msg.startsWith('PROJECT_EXISTS') || msg.startsWith('REPO_MISMATCH')) {
    throw new ApiError('CONFLICT', msg);
  }
  throw new ApiError('BAD_REQUEST', msg);
}

function toAuditActor(p: HubPrincipal): { principalId: string; principalKind: string } {
  return { principalId: p.id, principalKind: p.kind };
}

export async function createHubManager(
  options: CreateHubManagerOptions,
): Promise<HubManager> {
  const defaultRoot = resolve(options.defaultProjectRoot);
  // Prevent unit/integration tests from polluting the real user's ~/.tekon/hub/hub.sqlite!
  const isTestEnv =
    process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
  const userHome =
    options.userHome ??
    options.env?.TEKON_HOME_OVERRIDE ??
    (isTestEnv ? join(defaultRoot, '.tekon', '.hub-test-home') : undefined);
  const hubDb = openHubDatabase({ userHome });
  const circuitBreaker = new ModelCircuitBreaker();
  const projectApis = new Map<string, ApiCaller>();
  const pendingMounts = new Map<string, Promise<ApiCaller>>();
  const projectRootsById = new Map<string, string>();
  const activeSseByPrincipal = new Map<string, Set<ServerResponse>>();
  let defaultProjectId = 'proj_default';

  // Ensure default project is registered in Hub DB if it's a valid git repo
  if (isGitRepoDir(defaultRoot)) {
    const existing = getHubProjectByPath(hubDb, defaultRoot);
    if (existing) {
      defaultProjectId = existing.id;
    } else {
      const added = addHubProject(
        hubDb,
        { repoPath: defaultRoot, name: basename(defaultRoot) || 'Default Project' },
        toAuditActor(createOwnerLocalPrincipal()),
      );
      defaultProjectId = added.id;
    }
  }
  projectRootsById.set(defaultProjectId, defaultRoot);

  async function mountProject(projectId: string, repoPath: string): Promise<ApiCaller> {
    const existing = projectApis.get(projectId);
    if (existing) return existing;
    const inflight = pendingMounts.get(projectId);
    if (inflight) return inflight;

    const task = (async () => {
      // Auto-initialize `.tekon/tekon.sqlite` when switching to a registered but uninitialized repo
      const dbPath = join(repoPath, '.tekon', 'tekon.sqlite');
      if (!existsSync(dbPath)) {
        mkdirSync(join(repoPath, '.tekon'), { recursive: true });
        const initDb = openTekonDatabase({ filename: dbPath });
        try {
          migrateDatabase(initDb);
        } finally {
          initDb.close();
        }
      }

      const caller = await createApiCaller({
        projectRoot: repoPath,
        env: options.env,
        workbenchDiscovery: options.workbenchDiscovery,
        workbenchResolver: options.workbenchResolver,
        circuitBreaker,
        getHubSettings: () => getHubSettings(hubDb),
        userHome,
      });
      projectApis.set(projectId, caller);
      return caller;
    })();

    pendingMounts.set(projectId, task);
    try {
      return await task;
    } finally {
      pendingMounts.delete(projectId);
    }
  }

  // Eagerly mount the default project so startup errors surface immediately
  await mountProject(defaultProjectId, defaultRoot);

  function closePrincipalStreams(principalId: string): void {
    const streams = activeSseByPrincipal.get(principalId);
    if (!streams) return;
    for (const res of streams) {
      try {
        if (!res.writableEnded) {
          res.write('event: auth/revoked\ndata: {"reason":"principal_revoked"}\n\n');
          res.end();
        }
      } catch {
        // ignore closed socket
      }
    }
    activeSseByPrincipal.delete(principalId);
  }

  return {
    hubDb,
    circuitBreaker,
    defaultProjectId,
    userHome,

    async getProjectApi(projectId?: string): Promise<ApiCaller> {
      const targetId = projectId?.trim() || defaultProjectId;
      const evictCached = async () => {
        const stale = projectApis.get(targetId);
        if (stale) {
          projectApis.delete(targetId);
          await stale.close().catch(() => {});
        }
        projectRootsById.delete(targetId);
      };

      // MF-06: Always re-verify registered Hub project identity & git fingerprint before serving!
      const rec = getHubProject(hubDb, targetId);
      if (rec) {
        const refreshed = refreshHubProjectStatus(hubDb, targetId);
        if (refreshed.status === 'repo_mismatch') {
          await evictCached();
          throw new ApiError(
            'CONFLICT',
            `REPO_MISMATCH: 项目 '${refreshed.name}' 对应目录的 Git 仓库指纹已变化，请先执行 rebind 确认。`,
          );
        }
        if (refreshed.status === 'unavailable' || !existsSync(refreshed.repoPath)) {
          await evictCached();
          throw new ApiError(
            'CONFLICT',
            `PROJECT_UNAVAILABLE: 项目目录不可达：${refreshed.repoPath}`,
          );
        }
        const prevRoot = projectRootsById.get(refreshed.id);
        if (prevRoot && prevRoot !== refreshed.repoPath) {
          await evictCached();
        }
        projectRootsById.set(refreshed.id, refreshed.repoPath);
        return mountProject(refreshed.id, refreshed.repoPath);
      }

      // Non-git fallback default project (unit test tmp dir without `.git`)
      if (targetId === defaultProjectId && defaultProjectId === 'proj_default') {
        const fallbackRoot = projectRootsById.get(targetId);
        if (fallbackRoot && existsSync(fallbackRoot)) {
          return mountProject(targetId, fallbackRoot);
        }
      }

      await evictCached();
      throw new ApiError('NOT_FOUND', `PROJECT_NOT_FOUND: 未找到项目 '${targetId}'。`);
    },

    getProjectFingerprint(projectId: string): string | null {
      const rec = getHubProject(hubDb, projectId);
      return rec?.gitFingerprint ?? null;
    },

    isProjectStillValid(projectId: string, expectedFingerprint: string | null): boolean {
      if (projectId === defaultProjectId && defaultProjectId === 'proj_default') {
        return existsSync(defaultRoot);
      }
      const rec = getHubProject(hubDb, projectId);
      if (!rec) return false;
      try {
        const refreshed = refreshHubProjectStatus(hubDb, projectId);
        if (refreshed.status === 'repo_mismatch' || refreshed.status === 'unavailable') {
          return false;
        }
        if (expectedFingerprint && refreshed.gitFingerprint !== expectedFingerprint) {
          return false;
        }
        return true;
      } catch {
        return false;
      }
    },

    registerSseStream(principalId: string, response: ServerResponse): () => void {
      let set = activeSseByPrincipal.get(principalId);
      if (!set) {
        set = new Set();
        activeSseByPrincipal.set(principalId, set);
      }
      set.add(response);
      return () => {
        const s = activeSseByPrincipal.get(principalId);
        if (!s) return;
        s.delete(response);
        if (s.size === 0) activeSseByPrincipal.delete(principalId);
      };
    },

    closePrincipalStreams,

    dispatchHubProcedure({ path, rawInput, principal }) {
      if (!isHubLevelProcedure(path)) return null;
      return (async () => {
        try {
          const inp = (rawInput ?? {}) as Record<string, unknown>;
          switch (path) {
            case 'hub.listProjects': {
              const projects: HubProjectRecord[] = listHubProjects(hubDb, {
                allowedProjectIds: principal.projectIds,
                refresh: Boolean(inp.refresh),
              });
              // MF-03: Only include non-git fallback default project if principal can access it!
              const hasDefault = projects.some((p) => p.id === defaultProjectId);
              const canSeeDefault =
                defaultProjectId === 'proj_default' &&
                canAccessProject(principal, defaultProjectId);
              const allProjects =
                hasDefault || !canSeeDefault
                  ? projects
                  : [
                      {
                        id: defaultProjectId,
                        name: basename(defaultRoot) || 'Default Project',
                        repoPath: defaultRoot,
                        gitFingerprint: null,
                        status: 'available' as const,
                        lastCheckedAt: new Date().toISOString(),
                        createdAt: new Date().toISOString(),
                        updatedAt: new Date().toISOString(),
                      },
                      ...projects,
                    ];
              const visibleDefault = allProjects.some((p) => p.id === defaultProjectId)
                ? defaultProjectId
                : (allProjects[0]?.id ?? '');
              return { defaultProjectId: visibleDefault, projects: allProjects };
            }
            case 'hub.addProject': {
              const project = addHubProject(
                hubDb,
                {
                  repoPath: String(inp.repoPath ?? ''),
                  name: typeof inp.name === 'string' ? inp.name : undefined,
                },
                toAuditActor(principal),
              );
              projectRootsById.set(project.id, project.repoPath);
              return { project };
            }
            case 'hub.renameProject': {
              const targetPid = String(inp.projectId ?? '');
              // MF-03: Enforce project scope before renaming!
              if (!canAccessProject(principal, targetPid)) {
                throw new ApiError(
                  'FORBIDDEN',
                  `PROJECT_ACCESS_DENIED: 当前令牌无权修改项目 '${targetPid}'。`,
                );
              }
              const project = renameHubProject(
                hubDb,
                targetPid,
                String(inp.name ?? ''),
                toAuditActor(principal),
              );
              return { project };
            }
            case 'hub.rebindProject': {
              const project = rebindHubProjectPath(
                hubDb,
                String(inp.projectId ?? ''),
                String(inp.repoPath ?? ''),
                toAuditActor(principal),
              );
              projectRootsById.set(project.id, project.repoPath);
              const prevApi = projectApis.get(project.id);
              if (prevApi) {
                projectApis.delete(project.id);
                await prevApi.close();
              }
              return { project };
            }
            case 'hub.removeProject': {
              const pid = String(inp.projectId ?? '');
              removeHubProject(hubDb, pid, {
                actor: toAuditActor(principal),
              });
              const prevApi = projectApis.get(pid);
              if (prevApi) {
                projectApis.delete(pid);
                await prevApi.close();
              }
              projectRootsById.delete(pid);
              return { removed: true };
            }
            case 'hub.getSettings': {
              return { settings: getHubSettings(hubDb) };
            }
            case 'hub.updateSettings': {
              const settings = updateHubSettings(
                hubDb,
                inp as Partial<HubSettings>,
                principal,
              );
              return { settings };
            }
            case 'token.list': {
              return {
                principals: listHubPrincipals(hubDb, {
                  viewer: principal,
                  includeRevoked: Boolean(inp.includeRevoked),
                }),
              };
            }
            case 'token.create': {
              const issued = issueScopedToken(hubDb, {
                label: String(inp.label ?? ''),
                scopes: Array.isArray(inp.scopes)
                  ? (inp.scopes as PrincipalScope[])
                  : ['read'],
                projectIds: Array.isArray(inp.projectIds)
                  ? (inp.projectIds as string[])
                  : [defaultProjectId],
                ttlDays: typeof inp.ttlDays === 'number' ? inp.ttlDays : 30,
                issuer: principal,
              });
              return issued;
            }
            case 'token.revoke': {
              const targetId = String(inp.principalId ?? '');
              revokeHubPrincipal(hubDb, targetId, principal);
              closePrincipalStreams(targetId);
              return { revoked: true };
            }
            case 'tool.listSkills': {
              return { skills: listGlobalSkills(userHome) };
            }
            case 'tool.addSkill': {
              const skill = addSkillFromDir(String(inp.sourceDir ?? ''), {
                id: typeof inp.id === 'string' ? inp.id : undefined,
                userHome,
              });
              return { skill };
            }
            case 'tool.removeSkill': {
              return {
                removed: removeGlobalSkill(String(inp.id ?? ''), userHome),
              };
            }
            case 'tool.listMcps': {
              return { servers: listTrustedMcpServers(userHome) };
            }
            case 'tool.addMcp': {
              const server = addTrustedMcpServer(
                {
                  id: String(inp.id ?? ''),
                  name: typeof inp.name === 'string' ? inp.name : undefined,
                  command: String(inp.command ?? ''),
                  args: Array.isArray(inp.args) ? (inp.args as string[]) : [],
                  envNames: Array.isArray(inp.envNames)
                    ? (inp.envNames as string[])
                    : [],
                  readOnlySafe: Boolean(inp.readOnlySafe),
                },
                userHome,
              );
              return { server };
            }
            case 'tool.removeMcp': {
              return {
                removed: removeTrustedMcpServer(String(inp.id ?? ''), userHome),
              };
            }
            case 'tool.doctorMcps': {
              return { checks: doctorMcpServers(userHome) };
            }
            case 'failover.listCircuitBreakers': {
              return { entries: circuitBreaker.listOpen() };
            }
            case 'failover.resetCircuitBreaker': {
              if (inp.all) {
                return { resetCount: circuitBreaker.resetAll() };
              }
              const ok = circuitBreaker.reset(
                String(inp.driver ?? ''),
                String(inp.model ?? ''),
              );
              return { resetCount: ok ? 1 : 0 };
            }
            default:
              throw new ApiError('NOT_FOUND', `Unknown Hub procedure: ${path}`);
          }
        } catch (err) {
          mapHubError(err);
        }
      })();
    },

    async close(): Promise<void> {
      for (const principalId of [...activeSseByPrincipal.keys()]) {
        closePrincipalStreams(principalId);
      }
      await Promise.allSettled([...projectApis.values()].map((a) => a.close()));
      projectApis.clear();
      hubDb.markClosed();
      hubDb.close();
    },
  };
}
