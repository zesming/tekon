import type { ServerResponse } from 'node:http';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import {
  addHubProject,
  addSkillFromDir,
  addTrustedMcpServer,
  appendHubAuditEvent,
  bindImAccount,
  buildSanitizedPushPayload,
  canAccessProject,
  completePasskeyRegistration,
  createImCommandRouter,
  createOwnerLocalPrincipal,
  createPairingSession,
  createPasskeyRegistrationChallenge,
  createStepUpChallenge,
  dispatchWebPushNotifications,
  doctorMcpServers,
  ensureVapidKeyPair,
  findDeviceByPrincipalId,
  getHubProject,
  getHubProjectByPath,
  getHubSettings,
  isGitRepoDir,
  isPrincipalActive,
  issueScopedToken,
  LarkCliImAdapter,
  listGlobalSkills,
  listHubDevices,
  listHubPrincipals,
  listHubProjects,
  listImBindings,
  listImTaskRoutes,
  listPasskeyCredentials,
  listTrustedMcpServers,
  migrateDatabase,
  ModelCircuitBreaker,
  openHubDatabase,
  openTekonDatabase,
  probeLarkCliStatus,
  rebindHubProjectPath,
  refreshHubProjectStatus,
  registerPushSubscription,
  removeGlobalSkill,
  removeHubProject,
  removeTrustedMcpServer,
  renameHubProject,
  revokeHubDevice,
  revokeHubPrincipal,
  unbindImAccount,
  unregisterPushSubscription,
  updateHubSettings,
  verifyStepUpAssertion,
  type AgentDiscoveryRegistry,
  type HubPrincipal,
  type HubProjectRecord,
  type HubSettings,
  type ImChannelKind,
  type ImCommandExecutor,
  type ImStatusCardPayload,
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
  publicBaseUrl?: string;
  /** Optional custom fetch injected for deterministic Web Push dispatch tests. */
  pushFetchFn?: typeof fetch;
  workbenchDiscovery?: AgentDiscoveryRegistry;
  workbenchResolver?: ProviderAdapterResolver;
}

export interface HubManager {
  readonly hubDb: TekonDatabase;
  readonly circuitBreaker: ModelCircuitBreaker;
  readonly defaultProjectId: string;
  readonly userHome?: string;
  setServerOrigin(origin: string): void;
  getProjectApi(projectId?: string): Promise<ApiCaller>;
  getProjectFingerprint(projectId: string): string | null;
  isProjectStillValid(projectId: string, expectedFingerprint: string | null): boolean;
  registerSseStream(principalId: string, response: ServerResponse): () => void;
  closePrincipalStreams(principalId: string): void;
  dispatchHubProcedure(input: {
    path: string;
    rawInput: unknown;
    principal: HubPrincipal;
    /** Server-derived trusted origin (NEVER client-supplied!) used for WebAuthn RP ID / Origin & pairing links. */
    serverOrigin?: string;
    /** Active project ID from request context (for step-up project binding). */
    projectId?: string;
    hasValidStepUp?: boolean;
  }): Promise<unknown> | null;
  close(): Promise<void>;
}

const HUB_NAMESPACES = new Set([
  'hub',
  'token',
  'tool',
  'failover',
  'device',
  'push',
  'inbox',
  'im',
]);

export function isHubLevelProcedure(path: string): boolean {
  const ns = path.split('.')[0] ?? '';
  return HUB_NAMESPACES.has(ns);
}

function mapHubError(err: unknown): never {
  if (err instanceof ApiError) throw err;
  const msg = err instanceof Error ? err.message : String(err);
  if (
    msg.startsWith('PROJECT_NOT_FOUND') ||
    msg.startsWith('PRINCIPAL_NOT_FOUND') ||
    msg.startsWith('DEVICE_NOT_FOUND') ||
    msg.startsWith('IM_BINDING_NOT_FOUND') ||
    msg.startsWith('STEP_UP_CREDENTIAL_NOT_FOUND')
  ) {
    throw new ApiError('NOT_FOUND', msg);
  }
  if (
    msg.startsWith('TOKEN_ESCALATION_DENIED') ||
    msg.startsWith('SCOPE_DENIED') ||
    msg.startsWith('OWNER_SESSION_REQUIRED') ||
    msg.startsWith('HUB_OWNER_REQUIRED') ||
    msg.startsWith('PROJECT_ACCESS_DENIED') ||
    msg.startsWith('IM_OWNER_BINDING_FORBIDDEN') ||
    msg.startsWith('IM_HIGH_RISK_FORBIDDEN') ||
    msg.startsWith('STEP_UP_')
  ) {
    throw new ApiError('FORBIDDEN', msg);
  }
  if (
    msg.startsWith('PROJECT_EXISTS') ||
    msg.startsWith('REPO_MISMATCH') ||
    msg.startsWith('PUSH_ENDPOINT_CONFLICT')
  ) {
    throw new ApiError('CONFLICT', msg);
  }
  if (msg.startsWith('PASSKEY_TRUST_REQUIRED')) {
    throw new ApiError('FORBIDDEN', msg);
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
  const larkAdapter = new LarkCliImAdapter();
  const busUnsubs: Array<() => void> = [];
  const lastNotifiedState = new Map<string, string>();
  let defaultProjectId = 'proj_default';
  const publicBaseUrl = options.publicBaseUrl?.trim().replace(/\/+$/u, '') || '';
  let runtimeServerOrigin = '';

  const resolveTrustedOrigin = (serverOrigin?: string): { origin: string; rpId: string } => {
    const raw =
      publicBaseUrl ||
      serverOrigin?.trim().replace(/\/+$/u, '') ||
      runtimeServerOrigin ||
      'http://127.0.0.1:3000';
    try {
      const u = new URL(raw);
      return { origin: u.origin, rpId: u.hostname.toLowerCase() };
    } catch {
      return { origin: 'http://127.0.0.1:3000', rpId: '127.0.0.1' };
    }
  };

  type ImTaskDetailLike = {
    runId: string;
    title: string;
    status: string;
    pauseReason?: string | null;
    currentNodeId?: string | null;
    prompt: string;
    decisionVersion?: number;
    blueprint?: {
      summary?: string;
      nodes?: Array<{
        id?: string;
        name: string;
        roleId: string;
        overrideDriver?: string;
        overrideModel?: string;
      }>;
    } | null;
    nodes: Array<{ id: string; name: string; status?: string; summary?: string | null }>;
  };

  // MF-B5 + Bonus: Construct IM cards using ONLY safe structured state & blueprint plan steps — NEVER raw user prompt!
  const buildSafeImCard = (
    projectId: string,
    projectName: string,
    detail: ImTaskDetailLike,
    baseUrl?: string,
  ): ImStatusCardPayload => {
    const curNode = detail.nodes.find((n) => n.id === detail.currentNodeId);
    const doneCount = detail.nodes.filter((n) => n.status === 'passed').length;
    const pauseNote =
      detail.pauseReason === 'confirm_checkpoint'
        ? '等待人工批准常规确认点'
        : detail.pauseReason === 'blueprint_review'
          ? '动态工作流计划已生成，等待确认后开始执行'
          : detail.pauseReason === 'merge_conflict'
            ? '存在分支合并冲突，请前往 Web 端处理'
            : detail.pauseReason === 'awaiting_external'
              ? '等待外部代理完成并回传交接结果'
              : detail.pauseReason === 'user_pause'
                ? '已由人工暂停'
                : '';
    const bpSteps =
      detail.pauseReason === 'blueprint_review' && detail.blueprint?.nodes?.length
        ? [
            `**待确认执行步骤（共 ${detail.blueprint.nodes.length} 步）**：`,
            ...detail.blueprint.nodes.slice(0, 8).map((bn, idx) => {
              const target = bn.overrideDriver
                ? `${bn.overrideDriver}${bn.overrideModel ? `/${bn.overrideModel}` : ''}`
                : '角色默认 Agent';
              return `${idx + 1}. ${bn.name}（角色：\`${bn.roleId}\` · ${target}）`;
            }),
            ...(detail.blueprint.nodes.length > 8
              ? [`… 其余 ${detail.blueprint.nodes.length - 8} 步请在 Web 端查看完整计划`]
              : []),
          ]
        : [];
    const summaryLines = [
      `进度：${doneCount}/${detail.nodes.length} 节点已完成`,
      ...(curNode ? [`当前节点：${curNode.name}`] : []),
      ...(pauseNote ? [`说明：${pauseNote}`] : []),
      ...bpSteps,
    ];
    const origin = resolveTrustedOrigin(baseUrl).origin;
    const isHighRiskPause = detail.pauseReason === 'merge_conflict';
    return {
      projectId,
      projectName,
      runId: detail.runId,
      title: `任务 ${detail.runId.slice(-8)} · ${detail.status}`,
      status: detail.status,
      pauseReason: detail.pauseReason,
      currentNodeName: curNode?.name ?? null,
      summaryMarkdown: summaryLines.join('\n'),
      webDeepLink: `${origin}/?project=${encodeURIComponent(projectId)}&task=${encodeURIComponent(detail.runId)}`,
      decisionVersion: detail.decisionVersion ?? 0,
      allowApproveCheckpoint:
        !isHighRiskPause &&
        detail.status === 'paused' &&
        detail.pauseReason === 'confirm_checkpoint',
      allowConfirmBlueprint:
        !isHighRiskPause &&
        detail.status === 'paused' &&
        detail.pauseReason === 'blueprint_review',
      allowPause: detail.status === 'running',
      allowResume: detail.status === 'paused' && detail.pauseReason === 'user_pause',
      requiresStrongWebAction: isHighRiskPause,
    };
  };

  async function notifyTaskLifecycle(projectId: string, projectName: string, runId: string, eventType: string) {
    try {
      const api = projectApis.get(projectId);
      if (!api) return;
      const detailRes = (await api.task.get({ runId })) as { task: ImTaskDetailLike };
      const detail = detailRes.task;

      // 1) MF-B14/B15 (#10): Match real runtime states emitted via checkpoint/waiting, blueprint/updated, handoff/offered, workflow/status!
      let pushType: 'needs_you' | 'task_completed' | 'task_failed' | null = null;
      if (
        eventType === 'checkpoint/waiting' ||
        eventType === 'handoff/offered' ||
        (detail.status === 'paused' &&
          (detail.pauseReason === 'confirm_checkpoint' ||
            detail.pauseReason === 'blueprint_review' ||
            detail.pauseReason === 'merge_conflict' ||
            detail.pauseReason === 'awaiting_external'))
      ) {
        pushType = 'needs_you';
      } else if (detail.status === 'passed') {
        pushType = 'task_completed';
      } else if (detail.status === 'failed') {
        pushType = 'task_failed';
      }
      if (!pushType) return;

      // Deduplicate repeated notifications for the same (projectId, runId, status, pauseReason, decisionVersion)
      const stateKey = `${projectId}:${runId}`;
      const stateSig = `${pushType}:${detail.status}:${detail.pauseReason ?? ''}:${detail.decisionVersion ?? 0}`;
      if (lastNotifiedState.get(stateKey) === stateSig) {
        return;
      }
      lastNotifiedState.set(stateKey, stateSig);
      if (lastNotifiedState.size > 500) {
        const firstKey = lastNotifiedState.keys().next().value;
        if (firstKey) lastNotifiedState.delete(firstKey);
      }

      const pushPayload = buildSanitizedPushPayload({
        type: pushType,
        projectId,
        runId,
        projectName,
        status: detail.pauseReason || detail.status,
      });
      await dispatchWebPushNotifications(hubDb, {
        userHome,
        payload: pushPayload,
        fetchFn: options.pushFetchFn,
      });

      // 2) MF-B14: Push blueprint-ready / checkpoint / completion cards back to persisted IM task routes
      if (larkAdapter.status().running) {
        const routes = listImTaskRoutes(hubDb, projectId, runId);
        if (routes.length > 0) {
          const card = buildSafeImCard(projectId, projectName, detail, runtimeServerOrigin || undefined);
          for (const route of routes) {
            if (route.channel !== 'lark') continue;
            const bRow = hubDb
              .prepare(
                'select principal_id, enabled, revoked_at from hub_im_bindings where id = ?',
              )
              .get(route.bindingId) as
              | { principal_id: string; enabled: number; revoked_at: string | null }
              | undefined;
            if (!bRow || !bRow.enabled || bRow.revoked_at) continue;
            if (!isPrincipalActive(hubDb, bRow.principal_id)) continue;
            const pRow = hubDb
              .prepare('select project_ids_json from hub_principals where id = ?')
              .get(bRow.principal_id) as { project_ids_json: string } | undefined;
            if (!pRow) continue;
            const pIds = JSON.parse(pRow.project_ids_json) as string[];
            if (!pIds.includes('*') && !pIds.includes(projectId)) continue;
            await larkAdapter.sendStatusCard(route.chatId, card).catch(() => {});
          }
        }
      }
    } catch {
      // non-fatal notification fan-out
    }
  }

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
      const projName = getHubProject(hubDb, projectId)?.name ?? (basename(repoPath) || 'Project');
      if (typeof caller.bus?.subscribeAll === 'function') {
        const unsub = caller.bus.subscribeAll((ev) => {
          // MF-B14/B15 (#10 + R3-04): Subscribe to ALL real terminal/pause events emitted by WorkbenchRuntime!
          if (
            ev.type === 'checkpoint/waiting' ||
            ev.type === 'blueprint/updated' ||
            ev.type === 'handoff/offered' ||
            ev.type === 'workflow/status' ||
            ev.type === 'node/status'
          ) {
            const payload = ev.payload as { runId?: unknown } | undefined;
            const runId = typeof payload?.runId === 'string' ? payload.runId : '';
            if (runId) {
              void notifyTaskLifecycle(projectId, projName, runId, ev.type);
            }
          }
        });
        busUnsubs.push(unsub);
      }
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

  async function resolveProjectApi(projectId?: string): Promise<ApiCaller> {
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
  }

  return {
    hubDb,
    circuitBreaker,
    defaultProjectId,
    userHome,

    setServerOrigin(origin: string) {
      runtimeServerOrigin = origin.trim().replace(/\/+$/u, '');
    },

    getProjectApi: resolveProjectApi,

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

    dispatchHubProcedure({ path, rawInput, principal, serverOrigin, projectId: reqProjectId, hasValidStepUp }) {
      if (!isHubLevelProcedure(path)) return null;
      return (async () => {
        try {
          const inp = (rawInput ?? {}) as Record<string, unknown>;
          const trustedOrigin = resolveTrustedOrigin(serverOrigin);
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

            // ── M1b: Device Pairing, Passkey Step-Up, Web Push, Needs-You Inbox & Feishu IM ──
            case 'device.createPairing': {
              // SF-B10: Always use server-configured trusted origin (never untrusted client baseUrl!)
              return createPairingSession(hubDb, {
                label: String(inp.label ?? ''),
                scopes: Array.isArray(inp.scopes)
                  ? (inp.scopes as PrincipalScope[])
                  : undefined,
                projectIds: Array.isArray(inp.projectIds)
                  ? (inp.projectIds as string[])
                  : [defaultProjectId],
                tokenTtlDays: typeof inp.tokenTtlDays === 'number' ? inp.tokenTtlDays : 30,
                codeTtlSeconds:
                  typeof inp.codeTtlSeconds === 'number' ? inp.codeTtlSeconds : 300,
                baseUrl: trustedOrigin.origin,
                issuer: principal,
              });
            }
            case 'device.list': {
              // MF-B9: Filter devices strictly by viewer principal's project scope!
              return {
                devices: listHubDevices(hubDb, {
                  viewer: principal,
                  includeRevoked: Boolean(inp.includeRevoked),
                }),
              };
            }
            case 'device.revoke': {
              const revokedDev = revokeHubDevice(hubDb, String(inp.deviceId ?? ''), principal);
              closePrincipalStreams(revokedDev.principalId);
              return { revoked: true };
            }
            case 'device.createPasskeyRegChallenge': {
              // MF-B1: Server-pinned rpId & expectedOrigin; enforces trust ceremony gate!
              const dev = findDeviceByPrincipalId(hubDb, principal.id);
              const challenge = createPasskeyRegistrationChallenge(hubDb, {
                principal,
                deviceId: dev?.id ?? null,
                rpId: trustedOrigin.rpId,
                expectedOrigin: trustedOrigin.origin,
                hasValidStepUp: Boolean(hasValidStepUp),
              });
              return { challenge };
            }
            case 'device.completePasskeyRegistration': {
              const dev = findDeviceByPrincipalId(hubDb, principal.id);
              const credential = completePasskeyRegistration(hubDb, {
                principal,
                deviceId: dev?.id ?? null,
                challengeId: String(inp.challengeId ?? ''),
                credentialId: String(inp.credentialId ?? ''),
                publicKeyPem: typeof inp.publicKeyPem === 'string' ? inp.publicKeyPem : undefined,
                clientDataJsonBase64Url: String(inp.clientDataJsonBase64Url ?? ''),
                authenticatorDataBase64Url: String(inp.authenticatorDataBase64Url ?? ''),
                label: typeof inp.label === 'string' ? inp.label : undefined,
              });
              return { credential };
            }
            case 'device.listPasskeys': {
              return { credentials: listPasskeyCredentials(hubDb, principal.id) };
            }
            case 'device.createStepUpChallenge': {
              // MF-B1 & MF-B6: Server pins rpId, expectedOrigin & target projectId!
              const targetProjectId =
                (typeof inp.projectId === 'string' && inp.projectId.trim()) ||
                reqProjectId ||
                defaultProjectId;
              const challenge = createStepUpChallenge(hubDb, {
                principal,
                projectId: targetProjectId,
                rpId: trustedOrigin.rpId,
                expectedOrigin: trustedOrigin.origin,
                action: String(inp.action ?? ''),
                resourceId: String(inp.resourceId ?? ''),
              });
              return { challenge };
            }
            case 'device.verifyStepUp': {
              const dev = findDeviceByPrincipalId(hubDb, principal.id);
              return verifyStepUpAssertion(hubDb, {
                principal,
                deviceId: dev?.id ?? null,
                challengeId: String(inp.challengeId ?? ''),
                credentialId: String(inp.credentialId ?? ''),
                clientDataJsonBase64Url: String(inp.clientDataJsonBase64Url ?? ''),
                authenticatorDataBase64Url: String(inp.authenticatorDataBase64Url ?? ''),
                signatureBase64Url: String(inp.signatureBase64Url ?? ''),
              });
            }
            case 'push.getVapidKey': {
              const vapid = ensureVapidKeyPair({ userHome });
              return { publicKeyBase64Url: vapid.publicKeyBase64Url };
            }
            case 'push.subscribe': {
              const dev = findDeviceByPrincipalId(hubDb, principal.id);
              const subscription = registerPushSubscription(hubDb, {
                principalId: principal.id,
                deviceId: dev?.id ?? null,
                endpoint: String(inp.endpoint ?? ''),
                p256dh: String(inp.p256dh ?? ''),
                auth: String(inp.auth ?? ''),
              });
              return { subscription };
            }
            case 'push.unsubscribe': {
              return {
                removed: unregisterPushSubscription(
                  hubDb,
                  principal.id,
                  String(inp.endpoint ?? ''),
                ),
              };
            }
            case 'inbox.list': {
              const accessibleProjects = listHubProjects(hubDb).filter((p) =>
                canAccessProject(principal, p.id),
              );
              const projectList =
                accessibleProjects.length > 0
                  ? accessibleProjects
                  : canAccessProject(principal, defaultProjectId)
                    ? [
                        {
                          id: defaultProjectId,
                          name: basename(defaultRoot) || 'Default Project',
                          repoPath: defaultRoot,
                        },
                      ]
                    : [];
              const items: Array<{
                projectId: string;
                projectName: string;
                runId: string;
                title: string;
                status: string;
                pauseReason: string;
                currentNodeId: string | null;
                currentNodeName: string | null;
                decisionVersion: number;
                updatedAt: string;
              }> = [];
              let partialErrors = 0;
              const NEEDS_YOU_REASONS = new Set([
                'confirm_checkpoint',
                'awaiting_external',
                'merge_conflict',
                'blueprint_review',
              ]);
              for (const proj of projectList) {
                let api: ApiCaller;
                let listed: {
                  tasks: Array<{ runId: string; status: string; pauseReason?: string | null }>;
                };
                try {
                  api = await resolveProjectApi(proj.id);
                  listed = (await api.task.list({})) as {
                    tasks: Array<{ runId: string; status: string; pauseReason?: string | null }>;
                  };
                } catch {
                  partialErrors += 1;
                  continue;
                }
                // SF-B6: Isolate per-task errors so one corrupted task never aborts the rest of the project!
                for (const t of listed.tasks) {
                  if (t.status === 'paused' && t.pauseReason && NEEDS_YOU_REASONS.has(t.pauseReason)) {
                    try {
                      const detail = (await api.task.get({ runId: t.runId })) as {
                        task: {
                          runId: string;
                          title: string;
                          status: string;
                          pauseReason?: string | null;
                          currentNodeId?: string | null;
                          decisionVersion?: number;
                          updatedAt: string;
                          nodes: Array<{ id: string; name: string }>;
                        };
                      };
                      const curNode = detail.task.nodes.find((n) => n.id === detail.task.currentNodeId);
                      items.push({
                        projectId: proj.id,
                        projectName: proj.name,
                        runId: detail.task.runId,
                        title: detail.task.title,
                        status: detail.task.status,
                        pauseReason: detail.task.pauseReason ?? t.pauseReason,
                        currentNodeId: detail.task.currentNodeId ?? null,
                        currentNodeName: curNode?.name ?? null,
                        decisionVersion: detail.task.decisionVersion ?? 0,
                        updatedAt: detail.task.updatedAt,
                      });
                    } catch {
                      partialErrors += 1;
                    }
                  }
                }
              }
              items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
              return { items, partialErrors };
            }
            case 'im.status': {
              const larkCli = await probeLarkCliStatus();
              const bindings = listImBindings(hubDb);
              return {
                larkCli: larkCli as unknown as Record<string, unknown>,
                larkGateway: larkAdapter.status(),
                bindingCount: bindings.length,
              };
            }
            case 'im.listBindings': {
              return {
                bindings: listImBindings(hubDb, {
                  actor: principal,
                  channel: typeof inp.channel === 'string' ? (inp.channel as ImChannelKind) : undefined,
                  includeRevoked: Boolean(inp.includeRevoked),
                }),
              };
            }
            case 'im.bind': {
              const binding = bindImAccount(hubDb, {
                channel: String(inp.channel ?? 'lark') as ImChannelKind,
                externalUserId: String(inp.externalUserId ?? ''),
                externalChatId:
                  typeof inp.externalChatId === 'string' ? inp.externalChatId : null,
                principalId: String(inp.principalId ?? ''),
                displayName: typeof inp.displayName === 'string' ? inp.displayName : undefined,
                actor: principal,
              });
              return { binding };
            }
            case 'im.unbind': {
              unbindImAccount(hubDb, String(inp.bindingId ?? ''), principal);
              return { unbound: true };
            }
            case 'im.startLark': {
              const findProjectForRun = async (
                imPrincipal: HubPrincipal,
                runId?: string,
                explicitProjectId?: string,
              ): Promise<{ projectId: string; projectName: string; api: ApiCaller } | null> => {
                const candidates = listHubProjects(hubDb).filter((p) =>
                  canAccessProject(imPrincipal, p.id),
                );
                const fallbackList =
                  candidates.length > 0
                    ? candidates
                    : canAccessProject(imPrincipal, defaultProjectId)
                      ? [{ id: defaultProjectId, name: basename(defaultRoot) || 'Default Project' }]
                      : [];
                // MF-B12: When explicitProjectId is given (e.g. from interactive card), strictly target ONLY that project!
                if (explicitProjectId) {
                  if (!canAccessProject(imPrincipal, explicitProjectId)) {
                    throw new Error(`PROJECT_ACCESS_DENIED: 当前绑定令牌无权访问项目 '${explicitProjectId}'。`);
                  }
                  const match = fallbackList.find((p) => p.id === explicitProjectId);
                  if (!match) return null;
                  const api = await resolveProjectApi(match.id);
                  if (runId) await api.task.get({ runId });
                  return { projectId: match.id, projectName: match.name, api };
                }
                if (!runId) {
                  // MF-B12: Refuse ambiguous multi-project start without --project <id>!
                  if (fallbackList.length > 1) {
                    const listStr = fallbackList.map((p) => `${p.name} (${p.id})`).join('、');
                    throw new Error(
                      `PROJECT_AMBIGUOUS: 当前绑定令牌可访问多个项目，请使用 \`/run --project <id> <需求>\` 明确指定目标项目：${listStr}`,
                    );
                  }
                  if (fallbackList[0]) {
                    return {
                      projectId: fallbackList[0].id,
                      projectName: fallbackList[0].name,
                      api: await resolveProjectApi(fallbackList[0].id),
                    };
                  }
                  return null;
                }
                for (const p of fallbackList) {
                  try {
                    const api = await resolveProjectApi(p.id);
                    await api.task.get({ runId });
                    return { projectId: p.id, projectName: p.name, api };
                  } catch {
                    // continue
                  }
                }
                return null;
              };
              const imExecutor: ImCommandExecutor = {
                async listTasks(imPrincipal) {
                  const projs = listHubProjects(hubDb).filter((p) =>
                    canAccessProject(imPrincipal, p.id),
                  );
                  const out: Array<{ runId: string; status: string; projectId: string; projectName: string; currentNodeName?: string | null }> = [];
                  for (const p of projs) {
                    try {
                      const api = await resolveProjectApi(p.id);
                      const r = (await api.task.list({})) as {
                        tasks: Array<{ runId: string; status: string }>;
                      };
                      for (const t of r.tasks) {
                        out.push({
                          runId: t.runId,
                          status: t.status,
                          projectId: p.id,
                          projectName: p.name,
                        });
                      }
                    } catch {
                      // ignore
                    }
                  }
                  return out;
                },
                async getStatusCard(imPrincipal, runId, explicitProjectId) {
                  const found = await findProjectForRun(imPrincipal, runId, explicitProjectId);
                  if (!found) return null;
                  if (runId) {
                    const d = (await found.api.task.get({ runId })) as { task: ImTaskDetailLike };
                    return buildSafeImCard(found.projectId, found.projectName, d.task, serverOrigin);
                  }
                  const listed = (await found.api.task.list({})) as { tasks: Array<{ runId: string }> };
                  const latest = listed.tasks[0];
                  if (!latest) return null;
                  const d = (await found.api.task.get({ runId: latest.runId })) as { task: ImTaskDetailLike };
                  return buildSafeImCard(found.projectId, found.projectName, d.task, serverOrigin);
                },
                async startTask(imPrincipal, req) {
                  const found = await findProjectForRun(imPrincipal, undefined, req.projectId);
                  if (!found) throw new Error('NO_ACCESSIBLE_PROJECT: 当前绑定令牌无可访问项目。');
                  const created = (await found.api.task.create({
                    mode: req.templateId ? 'static' : 'dynamic',
                    templateId: req.templateId,
                    prompt: req.prompt,
                  })) as { task: ImTaskDetailLike };
                  return buildSafeImCard(found.projectId, found.projectName, created.task, serverOrigin);
                },
                async pauseTask(imPrincipal, runId, _binding, explicitProjectId) {
                  const found = await findProjectForRun(imPrincipal, runId, explicitProjectId);
                  if (!found) throw new Error(`TASK_NOT_FOUND: 未找到任务 ${runId}`);
                  const res = (await found.api.task.pause({ runId })) as { task: ImTaskDetailLike };
                  return buildSafeImCard(found.projectId, found.projectName, res.task, serverOrigin);
                },
                async resumeTask(imPrincipal, runId, _binding, explicitProjectId) {
                  const found = await findProjectForRun(imPrincipal, runId, explicitProjectId);
                  if (!found) throw new Error(`TASK_NOT_FOUND: 未找到任务 ${runId}`);
                  const res = (await found.api.task.resume({ runId })) as { task: ImTaskDetailLike };
                  return buildSafeImCard(found.projectId, found.projectName, res.task, serverOrigin);
                },
                async approveCheckpoint(imPrincipal, runId, decisionVersion, _binding, explicitProjectId) {
                  const found = await findProjectForRun(imPrincipal, runId, explicitProjectId);
                  if (!found) throw new Error(`TASK_NOT_FOUND: 未找到任务 ${runId}`);
                  const res = (await found.api.task.approveCheckpoint({
                    runId,
                    expectedDecisionVersion: decisionVersion,
                  })) as { task: ImTaskDetailLike };
                  return buildSafeImCard(found.projectId, found.projectName, res.task, serverOrigin);
                },
                async confirmBlueprint(imPrincipal, runId, decisionVersion, _binding, explicitProjectId) {
                  const found = await findProjectForRun(imPrincipal, runId, explicitProjectId);
                  if (!found) throw new Error(`TASK_NOT_FOUND: 未找到任务 ${runId}`);
                  // MF-B12/B14 (#8): Atomic SQLite decision_version CAS inside confirmBlueprint!
                  const res = (await found.api.task.confirmBlueprint({
                    runId,
                    expectedDecisionVersion: decisionVersion,
                  })) as { task: ImTaskDetailLike };
                  return buildSafeImCard(found.projectId, found.projectName, res.task, serverOrigin);
                },
                async steerTask(imPrincipal, runId, note, _binding, explicitProjectId) {
                  const found = await findProjectForRun(imPrincipal, runId, explicitProjectId);
                  if (!found) throw new Error(`TASK_NOT_FOUND: 未找到任务 ${runId}`);
                  const res = (await found.api.task.steer({ runId, note })) as { task: ImTaskDetailLike };
                  return buildSafeImCard(found.projectId, found.projectName, res.task, serverOrigin);
                },
                buildWebDeepLink(runId, projectId) {
                  const params = new URLSearchParams();
                  if (projectId) params.set('project', projectId);
                  if (runId) params.set('task', runId);
                  const qs = params.toString();
                  return `${trustedOrigin.origin}/${qs ? `?${qs}` : ''}`;
                },
              };
              const imRouter = createImCommandRouter({ hubDb, executor: imExecutor });
              await larkAdapter.start({
                onMessage: (m) => imRouter.handleMessage(m),
                onCardAction: (e) => imRouter.handleCardAction(e),
              });
              appendHubAuditEvent(hubDb, {
                type: 'hub.im.gateway_started',
                principalId: principal.id,
                principalKind: principal.kind,
                surface: 'im_lark',
              });
              return larkAdapter.status();
            }
            case 'im.stopLark': {
              await larkAdapter.stop();
              appendHubAuditEvent(hubDb, {
                type: 'hub.im.gateway_stopped',
                principalId: principal.id,
                principalKind: principal.kind,
                surface: 'im_lark',
              });
              return { stopped: true };
            }
            case 'im.sendTest': {
              const chatId = String(inp.chatId ?? '');
              const msg =
                typeof inp.message === 'string' && inp.message.trim()
                  ? inp.message.trim()
                  : 'Tekon M1b 飞书出站网关连通性测试成功。';
              const sent = await larkAdapter.sendStatusCard(chatId, {
                projectId: defaultProjectId,
                projectName: basename(defaultRoot) || 'Tekon Hub',
                runId: 'test_ping',
                title: 'Tekon IM 连通性测试',
                status: 'passed',
                summaryMarkdown: msg,
                webDeepLink: trustedOrigin.origin,
                requiresStrongWebAction: true,
              });
              return { messageId: sent.messageId, sent: true };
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
      for (const unsub of busUnsubs.splice(0)) {
        try {
          unsub();
        } catch {
          // ignore
        }
      }
      await larkAdapter.stop().catch(() => {});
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
