import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  appendHubAuditEvent,
  assertArtifactDescriptorMatches,
  assertHandoffOfferEligibleInTx,
  assertRegisteredProjectRepoIdentity,
  assertWorkerJobRunningLease,
  assertWorkerWipUploadAuthorized,
  canAccessProject,
  cancelWorkerJobsForRun,
  checkCompletionUsagePricingMismatch,
  claimNextWorkerJob,
  collectFreezeEpochReblockCandidates,
  completeWorkerJob,
  consumeStepUpToken,
  createGitBundleForRef,
  createOwnerLocalPrincipal,
  describeArtifactBytes,
  enqueueWorkerBudgetSettlementInTx,
  executeOrchestratorQueryStatus,
  findHubWorkerByPrincipalId,
  flushOrchestratorPostCommitOutbox,
  getHubProject,
  getHubSettings,
  getProjectWorkspaceDbId,
  getWorkerJob,
  getWorkerJobStopStatus,
  handleWorkerJobStopAckLocked,
  hasScope,
  heartbeatWorker,
  inspectPrincipalToken,
  isGitRepoDir,
  isOwnerPrincipal,
  markWorkerJobDispatchAdmitted,
  markWorkerJobHandoffCommitPending,
  prevalidateHandoffSubmission,
  readToolsLock,
  readWorkerJobAttempt,
  recordWorkerArtifact,
  recordWorkerJobProgress,
  recordWorkerWipArtifact,
  redactSecrets,
  redeemPairingCode,
  redeemWorkerEnrollment,
  releaseRunBudgetReservation,
  releaseWorkerBudgetReservationChecked,
  renewWorkerJobLease,
  renewWorkerJobLeaseWithStopCheck,
  enqueueOrchestratorOutboxInTx,
  requeueUnstartedLeasedJobForQuestionInTx,
  sanitizeToolsLockForTransport,
  startWorkerJobLease,
  storeWorkerArtifactBytes,
  TEKON_CORE_VERSION,
  TekonDomainError,
  toPublicWorkerJobView,
  touchDeviceLastSeenByPrincipal,
  transitionInFlightJob,
  verifyWorkerJobArtifactRefs,
  verifyWorkerJobExecutionToken,
  withProjectLifecycleLock,
  type AgentDiscoveryRegistry,
  type ArtifactDescriptor,
  type DeviceSurface,
  type HubPrincipal,
  type ProviderAdapterResolver,
  type WorkerCapabilities,
  type WorkerPolicySummary,
} from '@tekon/core';
import {
  dispatchApiCall,
} from './api/root.js';
import type { RpcCallContext } from './api/context.js';
import { ApiError } from './api/errors.js';
import { webProjectScope } from './api/queries.js';
import { procedureSpecs, type ProcedureName } from '../shared/rpc-contract.js';
import { resolveProjectRoot } from './project-context.js';
import { handleSessionEventsSse, handleWorkspaceSummarySse } from './sse.js';
import {
  assertNoQueryStringToken,
  auditAnyOrchestratorCandidateDenial,
  authenticateRequestPrincipal,
  authorizePrincipalForProcedure,
  extractCredentialCandidates,
  extractHeaderToken,
  extractQueryTokenValues,
  isRequestPrincipalStillActive,
  ORCHESTRATOR_RPC_WHITELIST,
  recordAccessDenialAudit,
} from './hub-auth.js';
import {
  createHubManager,
  isHubLevelProcedure,
  type HubManager,
} from './hub-manager.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface CreateWebServerOptions {
  projectRoot?: string;
  env?: NodeJS.ProcessEnv;
  port?: number;
  host?: string;
  vite?: boolean;
  /** Override the static asset directory (defaults to ../../dist relative to this module). */
  distDir?: string;
  /** Optional workbench discovery/resolver injection (tests & E2E). */
  workbenchDiscovery?: AgentDiscoveryRegistry;
  workbenchResolver?: ProviderAdapterResolver;
  /** Optional isolated ~/.tekon home override for Hub DB (tests & E2E). */
  userHome?: string;
  /** Optional TLS certificate & key paths for HTTPS (e.g., Tailscale/LAN remote PWA). */
  tlsCertPath?: string;
  tlsKeyPath?: string;
  /** Explicitly trust a local TLS-terminating reverse proxy (e.g., Tailscale Serve / Caddy) when listening non-loopback without direct TLS. */
  trustProxy?: boolean;
  /** Optional public base URL used for pairing links & IM Web deep-links. */
  publicUrl?: string;
  /** Additional allowed Host header hostnames (e.g. Tailscale MagicDNS host). */
  allowedHosts?: string[];
  /** Optional hook invoked right before opening a project SQLite DB (deterministic TOCTOU testing). */
  onBeforeOpenProjectDb?: (dbPath: string) => void;
  /** Optional custom fetch injected for deterministic Web Push dispatch tests. */
  pushFetchFn?: typeof fetch;
  /** Optional hook invoked inside Hub budget notification delivery for deterministic testing. */
  onBudgetNotificationDelivered?: (info: {
    projectId: string;
    runId: string;
    sessionEventSeq: number | null;
  }) => Promise<void> | void;
}

export interface RunningWebServer {
  readonly url: string;
  readonly hub: HubManager;
  listen(): Promise<void>;
  close(): Promise<void>;
}

export async function createWebServer(
  options: CreateWebServerOptions,
): Promise<RunningWebServer> {
  const projectRoot = resolveProjectRoot(options);
  const host = options.host ?? '127.0.0.1';
  const useTls = Boolean(options.tlsCertPath && options.tlsKeyPath);
  const isLoopbackHost = isLoopbackHostname(stripBrackets(host));
  // MF-B2 & R3-09 & R4-06:
  // - Non-loopback listening ALWAYS requires direct TLS (--tls-cert + --tls-key).
  // - `trustProxy: true` is validated INDEPENDENTLY of TLS: strictly loopback-only AND requires a valid https:// publicUrl!
  if (!isLoopbackHost && !useTls) {
    throw new Error(
      `REMOTE_TLS_REQUIRED: 非回环监听地址 (${host}) 必须直接配置 TLS (--tls-cert 与 --tls-key)；若使用本机 HTTPS 反向代理，请将 Hub 绑定在 127.0.0.1 并配合 --trust-proxy 与 https:// --public-url 启动。`,
    );
  }
  if (options.trustProxy) {
    if (!isLoopbackHost) {
      throw new Error(
        `TRUST_PROXY_LOOPBACK_ONLY: --trust-proxy 仅允许与回环监听地址 (127.0.0.1/localhost/::1) 配合使用，当前监听地址 (${host}) 无效。`,
      );
    }
    let parsedPub: URL | null = null;
    try {
      parsedPub = options.publicUrl ? new URL(options.publicUrl.trim()) : null;
    } catch {
      parsedPub = null;
    }
    if (!parsedPub || parsedPub.protocol !== 'https:' || !parsedPub.hostname) {
      throw new Error(
        'TRUST_PROXY_HTTPS_REQUIRED: 启用 --trust-proxy 时必须提供合法的 https:// --public-url。',
      );
    }
  }
  const hub = await createHubManager({
    defaultProjectRoot: projectRoot,
    env: options.env,
    userHome: options.userHome,
    publicBaseUrl: options.publicUrl,
    pushFetchFn: options.pushFetchFn,
    onBudgetNotificationDelivered: options.onBudgetNotificationDelivered,
    onBeforeOpenProjectDb: options.onBeforeOpenProjectDb,
    workbenchDiscovery: options.workbenchDiscovery,
    workbenchResolver: options.workbenchResolver,
  });
  const vite = options.vite ? await createViteMiddleware() : null;
  const distDir = options.distDir ?? resolve(__dirname, '../../dist');
  const sessionPath = join(projectRoot, '.tekon', 'web-session.json');
  const expectedScheme: 'http:' | 'https:' =
    useTls || (options.trustProxy && options.publicUrl?.startsWith('https://'))
      ? 'https:'
      : 'http:';
  const allowedHostnames = new Set(['localhost', '127.0.0.1', '::1', stripBrackets(host)]);
  if (options.allowedHosts) {
    for (const h of options.allowedHosts) {
      const clean = stripBrackets(h.trim());
      if (clean) allowedHostnames.add(clean);
    }
  }
  if (options.publicUrl) {
    try {
      allowedHostnames.add(stripBrackets(new URL(options.publicUrl).hostname));
    } catch {
      // ignore invalid publicUrl
    }
  }
  const pairRateLimiter = createSlidingWindowLimiter(10, 60_000);
  const workerEnrollRateLimiter = createSlidingWindowLimiter(10, 60_000);
  const requestHandler = async (request: IncomingMessage, response: ServerResponse) => {
    setSecurityHeaders(response, vite !== null);

    // Only answer requests addressed to an explicitly allowed host name.
    if (!isAllowedHost(request.headers.host, allowedHostnames)) {
      writeJson(response, 403, {
        error: { code: 'FORBIDDEN', message: 'Host not allowed' },
      });
      return;
    }

    // M1b PWA static shell endpoints (no auth needed; zero secrets/API data)
    const rawPathname = request.url?.split('?')[0] ?? '/';
    if (request.method === 'GET' && rawPathname === '/manifest.webmanifest') {
      response.statusCode = 200;
      response.setHeader('content-type', 'application/manifest+json; charset=utf-8');
      response.setHeader('cache-control', 'no-cache');
      response.end(JSON.stringify(PWA_MANIFEST));
      return;
    }
    if (request.method === 'GET' && rawPathname === '/icon.svg') {
      response.statusCode = 200;
      response.setHeader('content-type', 'image/svg+xml; charset=utf-8');
      response.setHeader('cache-control', 'public, max-age=86400');
      response.end(TEKON_PWA_ICON_SVG);
      return;
    }
    if (request.method === 'GET' && rawPathname === '/sw.js') {
      response.statusCode = 200;
      response.setHeader('content-type', 'application/javascript; charset=utf-8');
      response.setHeader('cache-control', 'no-cache');
      response.setHeader('service-worker-allowed', '/');
      response.end(PWA_SERVICE_WORKER_JS);
      return;
    }

    // C-01: Reject any authentication token in URL query string on all API routes!
    if (request.url?.startsWith('/api/')) {
      try {
        assertNoQueryStringToken(request.url);
      } catch (err) {
        const queryTokens = extractQueryTokenValues(request.url);
        const headerTokens = extractCredentialCandidates(request).distinctTokens;
        await auditAnyOrchestratorCandidateDenial(hub.hubDb, [...queryTokens, ...headerTokens], {
          targetPath: rawPathname,
          httpMethod: request.method,
          reasonCode: 'QUERY_TOKEN_FORBIDDEN',
          userHome: hub.userHome,
        });
        writeJson(response, 400, {
          error: {
            code: 'BAD_REQUEST',
            message: err instanceof Error ? err.message : String(err),
          },
        });
        return;
      }
    }

    // Health check endpoint for Hub single-instance lock verification
    if (request.method === 'GET' && rawPathname === '/api/hub/ping') {
      const headerTokens = extractCredentialCandidates(request).distinctTokens;
      if (headerTokens.length > 0) {
        const check = await auditAnyOrchestratorCandidateDenial(hub.hubDb, headerTokens, {
          targetPath: '/api/hub/ping',
          httpMethod: request.method,
          reasonCode: 'ORCHESTRATOR_ENDPOINT_FORBIDDEN',
          userHome: hub.userHome,
        });
        if (check.foundOrchestrator) {
          const hasActive = check.inspections.some(
            (i) => i.state === 'active' && i.principal.kind === 'orchestrator',
          );
          writeJson(response, hasActive ? 403 : 401, {
            error: {
              code: hasActive ? 'FORBIDDEN' : 'UNAUTHORIZED',
              message: 'ORCHESTRATOR_ENDPOINT_FORBIDDEN: 主控主体禁止访问 /api/hub/ping。',
            },
          });
          return;
        }
      }
      writeJson(response, 200, {
        ok: true,
        version: TEKON_CORE_VERSION,
        pid: process.pid,
      });
      return;
    }

    // M1b: Zero-Trust single-use pairing code redemption (strictly rate-limited!)
    if (rawPathname === '/api/pair/redeem') {
      const headerTokens = extractCredentialCandidates(request).distinctTokens;
      if (headerTokens.length > 0) {
        const check = await auditAnyOrchestratorCandidateDenial(hub.hubDb, headerTokens, {
          targetPath: '/api/pair/redeem',
          httpMethod: request.method,
          reasonCode: 'ORCHESTRATOR_ENDPOINT_FORBIDDEN',
          userHome: hub.userHome,
        });
        if (check.foundOrchestrator) {
          const hasActive = check.inspections.some(
            (i) => i.state === 'active' && i.principal.kind === 'orchestrator',
          );
          writeJson(response, hasActive ? 403 : 401, {
            error: {
              code: hasActive ? 'FORBIDDEN' : 'UNAUTHORIZED',
              message: 'ORCHESTRATOR_ENDPOINT_FORBIDDEN: 主控主体禁止访问配对接口。',
            },
          });
          return;
        }
      }
      await handlePairRedeem({
        hub,
        request,
        response,
        rateLimiter: pairRateLimiter,
        expectedScheme,
      });
      return;
    }

    // M2: Cross-Device Outbound Worker Mesh Transport (`/api/worker/*`)
    if (rawPathname.startsWith('/api/worker/')) {
      await handleWorkerHttpRoute({
        hub,
        request,
        response,
        pathname: rawPathname,
        sessionPath,
        enrollRateLimiter: workerEnrollRateLimiter,
        expectedScheme,
      });
      return;
    }

    // SSE: GET /api/sessions/:sessionId/events (design §3.1).
    const sseSessionId = matchSessionEventsPath(request.url);
    if (sseSessionId !== null) {
      await handleSseRoute({
        hub,
        request,
        response,
        sessionPath,
        sessionId: sseSessionId,
        expectedScheme,
      });
      return;
    }

    const sseWorkspaceId = matchWorkspaceSummaryEventsPath(request.url);
    if (sseWorkspaceId !== null) {
      await handleWorkspaceSummarySseRoute({
        hub,
        request,
        response,
        sessionPath,
        workspaceId: sseWorkspaceId,
        expectedScheme,
      });
      return;
    }

    if (request.url?.startsWith('/api/rpc')) {
      await handleRpc({
        hub,
        request,
        response,
        sessionPath,
        expectedScheme,
        publicUrl: options.publicUrl,
        trustProxy: Boolean(options.trustProxy),
      });
      return;
    }

    if (vite) {
      vite.middlewares(request, response, () => {
        response.statusCode = 404;
        response.end('Not found');
      });
      return;
    }

    if (request.url?.startsWith('/assets/') && !vite) {
      let urlPath: string;
      try {
        urlPath = decodeURIComponent(request.url.slice(1));
      } catch {
        response.statusCode = 400;
        response.end('Bad request: malformed URL encoding');
        return;
      }

      // Reject path traversal attempts before normalization resolves them
      if (urlPath.includes('..')) {
        response.statusCode = 400;
        response.end('Bad request');
        return;
      }

      const normalizedPath = normalize(urlPath);

      // Reject absolute paths
      if (normalizedPath.startsWith('/')) {
        response.statusCode = 400;
        response.end('Bad request');
        return;
      }

      const assetPath = resolve(distDir, normalizedPath);

      // Verify resolved path is within distDir
      if (!assetPath.startsWith(distDir + '/') && assetPath !== distDir) {
        response.statusCode = 400;
        response.end('Bad request');
        return;
      }

      // Reject symlinks and verify real path stays within distDir
      let realDistDir: string;
      try {
        realDistDir = realpathSync(distDir);
      } catch {
        response.statusCode = 404;
        response.end('Not found');
        return;
      }

      try {
        const stat = lstatSync(assetPath);
        if (stat.isSymbolicLink()) {
          response.statusCode = 400;
          response.end('Bad request');
          return;
        }
        const realPath = realpathSync(assetPath);
        if (!realPath.startsWith(realDistDir + '/')) {
          response.statusCode = 400;
          response.end('Bad request');
          return;
        }
      } catch {
        // File doesn't exist — fall through to serveProductionHtml
      }

      if (existsSync(assetPath)) {
        const ext = assetPath.split('.').pop();
        const contentTypes: Record<string, string> = {
          js: 'application/javascript',
          css: 'text/css',
          html: 'text/html',
          svg: 'image/svg+xml',
        };
        response.setHeader(
          'content-type',
          contentTypes[ext || ''] || 'application/octet-stream',
        );
        response.setHeader(
          'cache-control',
          'public, max-age=31536000, immutable',
        );
        response.end(readFileSync(assetPath));
        return;
      }
    }

    if (!serveProductionHtml(response, distDir)) {
      response.statusCode = 404;
      response.setHeader('content-type', 'text/plain; charset=utf-8');
      response.end('Not found — build the frontend first (pnpm build)');
    }
  };

  const server: Server = useTls
    ? createHttpsServer(
        {
          cert: readFileSync(options.tlsCertPath!, 'utf8'),
          key: readFileSync(options.tlsKeyPath!, 'utf8'),
        },
        requestHandler,
      )
    : createServer(requestHandler);

  const scheme = useTls ? 'https' : 'http';
  const port = options.port ?? 3000;
  let url = `${scheme}://${host}:${port}`;

  return {
    get url() {
      return url;
    },
    hub,

    async listen() {
      await new Promise<void>((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const address = server.address();
          if (address && typeof address === 'object') {
            url = `${scheme}://${host}:${address.port}`;
          }
          hub.setServerOrigin(options.publicUrl?.trim() || url);
          resolveListen();
        });
      });
    },

    async close() {
      await hub.close();
      await vite?.close();
      await closeServer(server);
    },
  };
}

async function handleRpc(input: {
  hub: HubManager;
  request: IncomingMessage;
  response: ServerResponse;
  sessionPath: string;
  expectedScheme: 'http:' | 'https:';
  publicUrl?: string;
  trustProxy?: boolean;
}): Promise<void> {
  const rawSurfaceHeaderEarly =
    typeof input.request.headers['x-tekon-surface'] === 'string'
      ? input.request.headers['x-tekon-surface'].trim()
      : '';
  const requestSurfaceEarly: DeviceSurface =
    rawSurfaceHeaderEarly === 'pwa' || rawSurfaceHeaderEarly === 'cli'
      ? rawSurfaceHeaderEarly
      : 'web';

  if (input.request.method !== 'POST') {
    const hdrTokens = extractCredentialCandidates(input.request).distinctTokens;
    await auditAnyOrchestratorCandidateDenial(input.hub.hubDb, hdrTokens, {
      targetPath: '/api/rpc',
      httpMethod: input.request.method,
      reasonCode: 'METHOD_NOT_ALLOWED',
      surface: requestSurfaceEarly,
      userHome: input.hub.userHome,
    });
    writeJson(input.response, 405, {
      error: { code: 'BAD_REQUEST', message: 'Only POST is supported' },
    });
    return;
  }

  try {
    // MF-B8: Pre-auth check ONLY decides body size cap; NEVER reuse pre-auth principal after async readJson!
    let bodyLimit = MAX_BODY_SIZE;
    try {
      authenticateRequestPrincipal({
        request: input.request,
        hubDb: input.hub.hubDb,
        legacySessionPath: input.sessionPath,
        defaultProjectId: input.hub.defaultProjectId,
      });
      bodyLimit = MAX_AUTHENTICATED_BODY_SIZE;
    } catch {
      // Keep strict 1 MB cap for unauthenticated / invalid tokens
    }

    let rawBody: unknown;
    try {
      rawBody = await readJson(input.request, bodyLimit);
    } catch (parseErr) {
      const hdrTokens = extractCredentialCandidates(input.request).distinctTokens;
      await auditAnyOrchestratorCandidateDenial(input.hub.hubDb, hdrTokens, {
        targetPath: '/api/rpc',
        httpMethod: input.request.method,
        reasonCode: 'INVALID_JSON',
        surface: requestSurfaceEarly,
        userHome: input.hub.userHome,
      });
      throw parseErr;
    }

    // R3-07: Valid JSON literal `null`, primitives, or arrays MUST be rejected & audited BEFORE reading `body.input`!
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      const hdrTokens = extractCredentialCandidates(input.request).distinctTokens;
      await auditAnyOrchestratorCandidateDenial(input.hub.hubDb, hdrTokens, {
        targetPath: '/api/rpc',
        httpMethod: input.request.method,
        reasonCode: 'INVALID_JSON',
        surface: requestSurfaceEarly,
        userHome: input.hub.userHome,
      });
      throw new ApiError('BAD_REQUEST', 'RPC request body must be a JSON object');
    }
    const body = rawBody as { path?: unknown; input?: unknown; projectId?: unknown };

    const bodyInputObj =
      body.input && typeof body.input === 'object' && !Array.isArray(body.input)
        ? (body.input as Record<string, unknown>)
        : null;
    const safeAuditRunId =
      bodyInputObj && typeof bodyInputObj.runId === 'string' && bodyInputObj.runId.trim()
        ? bodyInputObj.runId.trim().slice(0, 128)
        : null;
    const safeAuditIdempKey =
      bodyInputObj &&
      typeof bodyInputObj.idempotencyKey === 'string' &&
      bodyInputObj.idempotencyKey.trim()
        ? bodyInputObj.idempotencyKey.trim().slice(0, 128)
        : null;

    if (typeof body.path !== 'string') {
      const allCand = extractCredentialCandidates(input.request, body.input);
      await auditAnyOrchestratorCandidateDenial(input.hub.hubDb, allCand.distinctTokens, {
        targetPath: '/api/rpc',
        httpMethod: input.request.method,
        runId: safeAuditRunId,
        idempotencyKey: safeAuditIdempKey,
        reasonCode: 'BAD_REQUEST',
        surface: requestSurfaceEarly,
        userHome: input.hub.userHome,
      });
      throw new ApiError('BAD_REQUEST', 'RPC path is required');
    }

    const headerProjectId =
      typeof input.request.headers['x-project-id'] === 'string'
        ? input.request.headers['x-project-id'].trim()
        : '';
    const bodyProjectId =
      typeof body.projectId === 'string' ? body.projectId.trim() : '';
    const inputProjectId =
      typeof bodyInputObj?.projectId === 'string' ? bodyInputObj.projectId.trim() : '';
    const isOrchestratorSessionRpc = body.path.startsWith('orchestratorSession.');
    const projectCandidates = isOrchestratorSessionRpc
      ? [bodyProjectId, headerProjectId, inputProjectId].filter(Boolean)
      : [];
    if (isOrchestratorSessionRpc && new Set(projectCandidates).size > 1) {
      await recordAccessDenialAudit(input.hub.hubDb, {
        targetPath: body.path,
        httpMethod: input.request.method,
        projectId: bodyProjectId || headerProjectId || inputProjectId,
        runId: safeAuditRunId,
        idempotencyKey: safeAuditIdempKey,
        reasonCode: 'PROJECT_CONTEXT_CONFLICT',
        surface: requestSurfaceEarly,
        userHome: input.hub.userHome,
      });
      throw new ApiError(
        'FORBIDDEN',
        'PROJECT_ACCESS_DENIED: RPC 外层、请求头和会话输入中的项目不一致。',
      );
    }
    const requestedProjectId =
      bodyProjectId ||
      headerProjectId ||
      (isOrchestratorSessionRpc ? inputProjectId : '') ||
      input.hub.defaultProjectId;

    // Origin (exact scheme + host) + Sec-Fetch-Site check for every procedure
    // Audit ALL 3 credential slots (Authorization, X-Session-Token, body.input.token) on ORIGIN_REJECTED!
    const spec = procedureSpecs[body.path as ProcedureName];
    try {
      assertRequestAllowed(input.request, input.expectedScheme);
    } catch (originErr) {
      const allCand = extractCredentialCandidates(input.request, body.input);
      await auditAnyOrchestratorCandidateDenial(input.hub.hubDb, allCand.distinctTokens, {
        targetPath: body.path,
        httpMethod: input.request.method,
        projectId: requestedProjectId,
        runId: safeAuditRunId,
        idempotencyKey: safeAuditIdempKey,
        reasonCode: 'ORIGIN_REJECTED',
        surface: requestSurfaceEarly,
        userHome: input.hub.userHome,
      });
      throw originErr;
    }

    // M4-G2: 3-slot credential conflict detection (Authorization, X-Session-Token, body.input.token)
    const credSlots = extractCredentialCandidates(input.request, body.input);
    if (credSlots.hasConflict) {
      let auditedAny = false;
      for (const tok of credSlots.distinctTokens) {
        const insp = inspectPrincipalToken(input.hub.hubDb, tok);
        if (insp.state !== 'unknown') {
          auditedAny = true;
          await recordAccessDenialAudit(input.hub.hubDb, {
            inspection: insp,
            targetPath: body.path,
            httpMethod: input.request.method,
            projectId: requestedProjectId,
            runId: safeAuditRunId,
            idempotencyKey: safeAuditIdempKey,
            reasonCode: 'CONFLICTING_AUTH_TOKENS',
            surface: requestSurfaceEarly,
            userHome: input.hub.userHome,
          });
        }
      }
      if (!auditedAny) {
        await recordAccessDenialAudit(input.hub.hubDb, {
          targetPath: body.path,
          httpMethod: input.request.method,
          projectId: requestedProjectId,
          runId: safeAuditRunId,
          idempotencyKey: safeAuditIdempKey,
          reasonCode: 'CONFLICTING_AUTH_TOKENS',
          surface: requestSurfaceEarly,
          userHome: input.hub.userHome,
        });
      }
      throw new ApiError(
        'UNAUTHORIZED',
        'CONFLICTING_AUTH_TOKENS: 请求同时携带多个不同的认证令牌槽位，已拒绝。',
      );
    }

    // MF-04 + MF-B2 (#3): Anonymous loopback whitelist MUST verify direct loopback socket AND NO reverse proxy / forwarded headers!
    const ANONYMOUS_LOOPBACK_WHITELIST = new Set<string>([
      'project.health',
      'workflow.list',
      'workflow.plan',
    ]);
    const hasProxyHeaders = Boolean(
      input.request.headers['x-forwarded-for'] ||
        input.request.headers.forwarded ||
        input.request.headers['x-real-ip'],
    );
    const isFromLoopback =
      !input.trustProxy &&
      !hasProxyHeaders &&
      isLoopbackRemoteAddress(input.request.socket?.remoteAddress);

    // MF-B8: Always authenticate FRESH AFTER readJson so tokens revoked mid-body are rejected immediately!
    const stepUpHeader =
      typeof input.request.headers['x-tekon-stepup-token'] === 'string'
        ? input.request.headers['x-tekon-stepup-token'].trim()
        : '';
    const requestSurface: DeviceSurface = requestSurfaceEarly;
    let hasValidStepUp = false;

    const tryConsumeStepUp = (
      p: ReturnType<typeof authenticateRequestPrincipal>,
      action: string,
      resourceId: string,
      projectId: string,
    ) => {
      if (
        stepUpHeader &&
        !isOwnerPrincipal(p) &&
        hasScope(p, 'approve') &&
        canAccessProject(p, projectId) &&
        resourceId
      ) {
        hasValidStepUp = consumeStepUpToken(input.hub.hubDb, {
          token: stepUpHeader,
          principalId: p.id,
          projectId,
          action,
          resourceId,
        });
      }
    };

    const rawHeaderToken = extractHeaderToken(input.request);
    const singleToken = credSlots.distinctTokens[0] ?? '';
    let principal: ReturnType<typeof authenticateRequestPrincipal> | null = null;
    if (rawHeaderToken) {
      const insp = inspectPrincipalToken(input.hub.hubDb, rawHeaderToken);
      if (insp.state === 'revoked' || insp.state === 'expired' || insp.state === 'user_disabled') {
        const reasonCode =
          insp.state === 'revoked'
            ? 'TOKEN_REVOKED'
            : insp.state === 'expired'
              ? 'TOKEN_EXPIRED'
              : 'USER_DISABLED';
        await recordAccessDenialAudit(input.hub.hubDb, {
          inspection: insp,
          targetPath: body.path,
          httpMethod: input.request.method,
          projectId: requestedProjectId,
          runId: safeAuditRunId,
          idempotencyKey: safeAuditIdempKey,
          reasonCode,
          surface: requestSurface,
          userHome: input.hub.userHome,
        });
        throw new ApiError('UNAUTHORIZED', `${reasonCode}: 认证令牌已失效或被吊销。`);
      }
      try {
        principal = authenticateRequestPrincipal({
          request: input.request,
          hubDb: input.hub.hubDb,
          legacySessionPath: input.sessionPath,
          defaultProjectId: input.hub.defaultProjectId,
        });
      } catch (authErr) {
        await recordAccessDenialAudit(input.hub.hubDb, {
          inspection: insp,
          targetPath: body.path,
          httpMethod: input.request.method,
          projectId: requestedProjectId,
          runId: safeAuditRunId,
          idempotencyKey: safeAuditIdempKey,
          reasonCode: 'INVALID_TOKEN',
          surface: requestSurface,
          userHome: input.hub.userHome,
        });
        throw authErr;
      }
    } else if (singleToken) {
      // Body-only token inspection before legacy token path so revoked/expired/orchestrator body tokens are ALWAYS audited!
      const insp = inspectPrincipalToken(input.hub.hubDb, singleToken);
      if (insp.state === 'revoked' || insp.state === 'expired' || insp.state === 'user_disabled') {
        const reasonCode =
          insp.state === 'revoked'
            ? 'TOKEN_REVOKED'
            : insp.state === 'expired'
              ? 'TOKEN_EXPIRED'
              : 'USER_DISABLED';
        await recordAccessDenialAudit(input.hub.hubDb, {
          inspection: insp,
          targetPath: body.path,
          httpMethod: input.request.method,
          projectId: requestedProjectId,
          runId: safeAuditRunId,
          idempotencyKey: safeAuditIdempKey,
          reasonCode,
          surface: requestSurface,
          userHome: input.hub.userHome,
        });
        throw new ApiError('UNAUTHORIZED', `${reasonCode}: 认证令牌已失效或被吊销。`);
      }
      if (insp.state === 'active' && insp.principal.kind === 'orchestrator') {
        await recordAccessDenialAudit(input.hub.hubDb, {
          inspection: insp,
          targetPath: body.path,
          httpMethod: input.request.method,
          projectId: requestedProjectId,
          runId: safeAuditRunId,
          idempotencyKey: safeAuditIdempKey,
          reasonCode: 'ORCHESTRATOR_BODY_TOKEN_FORBIDDEN',
          surface: requestSurface,
          userHome: input.hub.userHome,
        });
        throw new ApiError(
          'FORBIDDEN',
          'ORCHESTRATOR_BODY_TOKEN_FORBIDDEN: 主控主体禁止使用旧版 body.input.token 认证，请使用 Authorization Bearer 请求头。',
        );
      }
    }

    const extractResourceId = () => {
      const inpObj =
        body.input && typeof body.input === 'object'
          ? (body.input as Record<string, unknown>)
          : {};
      if (body.path === 'worker.approveCrossBoundary') {
        // Cross-boundary authorization operates on the Worker Job ID. Ignore any
        // caller-supplied runId so the WebAuthn grant cannot bind to a different object.
        return typeof inpObj.jobId === 'string' ? inpObj.jobId : '';
      }
      return typeof inpObj.runId === 'string'
        ? inpObj.runId
        : typeof inpObj.sessionId === 'string'
          ? inpObj.sessionId
          : '';
    };

    const consumeProcedureStepUp = (p: HubPrincipal) => {
      if (body.path === 'task.updateBudget' || body.path === 'worker.approveCrossBoundary') {
        tryConsumeStepUp(p, body.path, extractResourceId(), requestedProjectId);
      }
    };

    const resolveDualAuditProjectTarget = () => {
      const m = input.hub.getMountedProjectApi(requestedProjectId);
      return m ? { db: m.db, repoPath: m.projectRoot, writeQueue: m.writeQueue } : null;
    };

    const runAuthorizeWithDenialAudit = async (p: HubPrincipal) => {
      try {
        if (body.path === 'worker.approveCrossBoundary') {
          const jobId = extractResourceId();
          const job = jobId ? getWorkerJob(input.hub.hubDb, jobId) : null;
          if (job && job.projectId !== requestedProjectId) {
            throw new ApiError(
              'FORBIDDEN',
              'PROJECT_ACCESS_DENIED: Worker Job 所属项目与当前授权项目不一致。',
            );
          }
        }
        authorizePrincipalForProcedure({
          principal: p,
          path: body.path as string,
          projectId: requestedProjectId,
          rawInput: body.input,
          hasValidStepUp,
        });
      } catch (authzErr) {
        const msg = authzErr instanceof Error ? authzErr.message : String(authzErr);
        const reasonCode = msg.split(':')[0]?.trim() || 'FORBIDDEN';
        await recordAccessDenialAudit(input.hub.hubDb, {
          principal: p,
          targetPath: body.path as string,
          httpMethod: input.request.method,
          projectId: requestedProjectId,
          runId: safeAuditRunId,
          idempotencyKey: safeAuditIdempKey,
          reasonCode,
          surface: requestSurface,
          userHome: input.hub.userHome,
          projectAuditTarget: resolveDualAuditProjectTarget(),
        });
        throw authzErr;
      }
    };

    // M4-G2: Active `orchestrator` principal MUST pass strict whitelist & project-scope check BEFORE any other branch!
    if (principal?.kind === 'orchestrator') {
      await runAuthorizeWithDenialAudit(principal);
    } else if (spec && spec.auth === 'session') {
      principal =
        principal ??
        authenticateRequestPrincipal({
          request: input.request,
          hubDb: input.hub.hubDb,
          legacySessionPath: input.sessionPath,
          defaultProjectId: input.hub.defaultProjectId,
        });
      if (body.path === 'delivery.createPr') {
        tryConsumeStepUp(principal, 'delivery.createPr', extractResourceId(), requestedProjectId);
      } else if (body.path === 'device.createPasskeyRegChallenge') {
        tryConsumeStepUp(principal, 'device.registerPasskey', 'self', requestedProjectId);
      }
      consumeProcedureStepUp(principal);
      await runAuthorizeWithDenialAudit(principal);
    } else if (principal) {
      if (body.path === 'delivery.createPr') {
        tryConsumeStepUp(principal, 'delivery.createPr', extractResourceId(), requestedProjectId);
      }
      consumeProcedureStepUp(principal);
      await runAuthorizeWithDenialAudit(principal);
    } else if (spec && spec.auth === 'token') {
      // MF-04: Normalize legacy token-in-body into a verified Principal and run unified Hub authorization!
      if (requestedProjectId !== input.hub.defaultProjectId) {
        throw new ApiError(
          'UNAUTHORIZED',
          '跨项目访问旧版 RPC 必须携带有效的 Authorization Bearer 或 X-Session-Token 请求头。',
        );
      }
      const bodyToken =
        body.input &&
        typeof body.input === 'object' &&
        typeof (body.input as Record<string, unknown>).token === 'string'
          ? ((body.input as Record<string, unknown>).token as string).trim()
          : '';
      if (!bodyToken) {
        throw new ApiError('UNAUTHORIZED', '缺少有效的认证令牌。');
      }
      const synthReq = {
        headers: { 'x-session-token': bodyToken },
      } as unknown as IncomingMessage;
      principal = authenticateRequestPrincipal({
        request: synthReq,
        hubDb: input.hub.hubDb,
        legacySessionPath: input.sessionPath,
        defaultProjectId: input.hub.defaultProjectId,
      });
      if (body.path === 'delivery.createPr') {
        tryConsumeStepUp(principal, 'delivery.createPr', extractResourceId(), requestedProjectId);
      }
      await runAuthorizeWithDenialAudit(principal);
    } else if (spec && spec.auth === 'none') {
      // MF-04 + MF-B2: Deny non-whitelisted, cross-project, OR non-loopback anonymous reads!
      if (
        !isFromLoopback ||
        !ANONYMOUS_LOOPBACK_WHITELIST.has(body.path) ||
        requestedProjectId !== input.hub.defaultProjectId
      ) {
        throw new ApiError(
          'UNAUTHORIZED',
          '读取项目数据必须携带有效的认证令牌。',
        );
      }
    }

    // MF-B17: Update paired device last_seen_at by real device ID & capture deviceId for audit!
    let activeDeviceId: string | null = null;
    if (principal && principal.kind === 'issued-token') {
      try {
        activeDeviceId = touchDeviceLastSeenByPrincipal(input.hub.hubDb, principal.id);
      } catch {
        // non-fatal activity timestamp update
      }
    }

    const requestHost = input.request.headers.host || '127.0.0.1:3000';
    const derivedServerOrigin =
      input.publicUrl?.trim().replace(/\/+$/u, '') || `${input.expectedScheme}//${requestHost}`;

    // Route Hub-level procedures directly to HubManager
    if (isHubLevelProcedure(body.path)) {
      if (!spec) {
        throw new ApiError('NOT_FOUND', `Unknown API procedure: ${body.path}`);
      }
      const parsed = spec.input.safeParse(body.input);
      if (!parsed.success) {
        throw new ApiError(
          'BAD_REQUEST',
          `Invalid input for ${body.path}: ${parsed.error.message}`,
        );
      }
      if (!principal) {
        throw new ApiError('UNAUTHORIZED', 'Hub 操作需要有效的认证令牌。');
      }
      const result = await input.hub.dispatchHubProcedure({
        path: body.path,
        rawInput: parsed.data,
        principal,
        serverOrigin: derivedServerOrigin,
        projectId: requestedProjectId,
        hasValidStepUp,
        surface: requestSurface,
        deviceId: activeDeviceId,
      });
      writeJson(input.response, 200, { result: spec.output.parse(result) });
      return;
    }

    // M4-G2 (MF-11): Zero-mount read-only execution for `orchestrator.queryStatus` —
    // NEVER calls `getProjectApi()` / `mountProject()` so unmounted projects do NOT start runtimes or jobRunners!
    if (body.path === 'orchestrator.queryStatus' && principal?.kind === 'orchestrator') {
      const qSpec = procedureSpecs['orchestrator.queryStatus'];
      const qParsed = qSpec.input.safeParse(body.input);
      if (!qParsed.success) {
        await recordAccessDenialAudit(input.hub.hubDb, {
          principal,
          targetPath: body.path,
          httpMethod: input.request.method,
          projectId: requestedProjectId,
          runId: safeAuditRunId,
          idempotencyKey: safeAuditIdempKey,
          reasonCode: 'INVALID_INPUT',
          surface: requestSurface,
          userHome: input.hub.userHome,
          projectAuditTarget: resolveDualAuditProjectTarget(),
        });
        throw new ApiError(
          'BAD_REQUEST',
          `Invalid input for ${body.path}: ${qParsed.error.message}`,
        );
      }
      const mountedApi = input.hub.getMountedProjectApi(requestedProjectId);
      const qResult = await executeOrchestratorQueryStatus({
        hubDb: input.hub.hubDb,
        projectId: requestedProjectId,
        principal,
        surface: requestSurface,
        userHome: input.hub.userHome,
        systemActor: createOwnerLocalPrincipal(),
        mountedProject: mountedApi
          ? { db: mountedApi.db, repoPath: mountedApi.projectRoot, writeQueue: mountedApi.writeQueue }
          : null,
        runId: qParsed.data.runId,
        idempotencyKey: qParsed.data.idempotencyKey,
        expectedDecisionVersion: qParsed.data.expectedDecisionVersion,
      });
      writeJson(input.response, 200, { result: qSpec.output.parse(qResult) });
      return;
    }

    let projectApi: Awaited<ReturnType<typeof input.hub.getProjectApi>>;
    try {
      projectApi = await input.hub.getProjectApi(requestedProjectId);
    } catch (projErr) {
      // R3-07: Audit orchestrator denial when target project is unavailable, removed, or rebound before dispatch!
      if (principal?.kind === 'orchestrator') {
        const errMsg = projErr instanceof Error ? projErr.message : String(projErr);
        const reasonCode =
          errMsg.match(/^([A-Z0-9_]{3,64}):/u)?.[1] ?? 'PROJECT_UNAVAILABLE';
        await recordAccessDenialAudit(input.hub.hubDb, {
          principal,
          targetPath: body.path,
          httpMethod: input.request.method,
          projectId: requestedProjectId,
          runId: safeAuditRunId,
          idempotencyKey: safeAuditIdempKey,
          reasonCode,
          surface: requestSurface,
          userHome: input.hub.userHome,
          projectAuditTarget: null,
        });
      }
      throw projErr;
    }

    if (
      principal &&
      !isOwnerPrincipal(principal) &&
      body.path === 'task.confirmBlueprint'
    ) {
      const runId = extractResourceId();
      const latest = runId
        ? (projectApi.db
            .prepare('select version from blueprint_versions where run_id = ? order by version desc limit 1')
            .get(runId) as { version: number } | undefined)
        : undefined;
      const review = runId
        ? (projectApi.db
            .prepare(
              `select payload from audit_events
               where run_id = ? and type = 'orchestrator.blueprint.review_required'
               order by rowid desc limit 1`,
            )
            .get(runId) as { payload: string } | undefined)
        : undefined;
      let requiresOwner = false;
      if (review) {
        try {
          const payload = JSON.parse(review.payload) as {
            blueprintVersion?: number;
            violations?: unknown;
          };
          requiresOwner =
            !latest ||
            payload.blueprintVersion !== latest.version ||
            !Array.isArray(payload.violations) ||
            payload.violations.length > 0;
        } catch {
          requiresOwner = true;
        }
      }
      if (requiresOwner) {
        await recordAccessDenialAudit(input.hub.hubDb, {
          principal,
          targetPath: body.path,
          httpMethod: input.request.method,
          projectId: requestedProjectId,
          runId: safeAuditRunId,
          idempotencyKey: safeAuditIdempKey,
          reasonCode: 'RISK_EXPANDED_BLUEPRINT_OWNER_REQUIRED',
          surface: requestSurface,
          userHome: input.hub.userHome,
          projectAuditTarget: {
            db: projectApi.db,
            repoPath: projectApi.projectRoot,
            writeQueue: projectApi.writeQueue,
          },
        });
        throw new ApiError(
          'FORBIDDEN',
          'RISK_EXPANDED_BLUEPRINT_OWNER_REQUIRED: 风险扩大或评审版本不明确的蓝图仅允许 Owner 确认。',
        );
      }
    }

    // Strip internal server-only fields from untrusted client payloads before injecting trusted server context
    let rpcInput = body.input;
    if (rpcInput && typeof rpcInput === 'object' && !Array.isArray(rpcInput)) {
      const sanitized = { ...(rpcInput as Record<string, unknown>) };
      delete sanitized._hubAuthorized;
      delete sanitized._approvedBy;
      delete sanitized.writebackCommit;
      rpcInput = sanitized;
    }
    // MF-20: Inject server-authenticated principalId into Diff review mutations/reads
    if (
      principal &&
      (body.path === 'diff.listComments' ||
        body.path === 'diff.createComment' ||
        body.path === 'diff.updateComment' ||
        body.path === 'diff.deleteComment' ||
        body.path === 'diff.resolveComment' ||
        body.path === 'diff.submitReview') &&
      rpcInput &&
      typeof rpcInput === 'object'
    ) {
      rpcInput = {
        ...(rpcInput as Record<string, unknown>),
        principalId: principal.id,
      };
    }
    // MF-B7: Inject trusted server authorization into `delivery.createPr` so Owner & stepped-up paired devices work E2E
    if (
      principal &&
      body.path === 'delivery.createPr' &&
      rpcInput &&
      typeof rpcInput === 'object'
    ) {
      rpcInput = {
        ...(rpcInput as Record<string, unknown>),
        _hubAuthorized: true,
        _approvedBy: activeDeviceId ? `device:${activeDeviceId}` : principal.kind,
      };
    }
    if (
      principal &&
      (body.path === 'delivery.dryRun' || body.path === 'delivery.prepare') &&
      rpcInput &&
      typeof rpcInput === 'object'
    ) {
      rpcInput = {
        ...(rpcInput as Record<string, unknown>),
        _hubAuthorized: true,
      };
    }
    const callContext: RpcCallContext | undefined = principal
      ? {
          principal,
          projectId: requestedProjectId,
          surface: requestSurface,
          hubDb: input.hub.hubDb,
          userHome: input.hub.userHome,
          systemActor: createOwnerLocalPrincipal(),
        }
      : undefined;
    let result: unknown;
    try {
      result = await dispatchApiCall(projectApi, body.path, rpcInput, callContext);
    } catch (dispatchErr) {
      if (
        principal?.kind === 'orchestrator' &&
        dispatchErr instanceof ApiError &&
        dispatchErr.code === 'BAD_REQUEST' &&
        !dispatchErr.alreadyAudited
      ) {
        await recordAccessDenialAudit(input.hub.hubDb, {
          principal,
          targetPath: body.path,
          httpMethod: input.request.method,
          projectId: requestedProjectId,
          runId: safeAuditRunId,
          idempotencyKey: safeAuditIdempKey,
          reasonCode: 'INVALID_INPUT',
          surface: requestSurface,
          userHome: input.hub.userHome,
          projectAuditTarget: {
            db: projectApi.db,
            repoPath: projectApi.projectRoot,
            writeQueue: projectApi.writeQueue,
          },
        });
      }
      throw dispatchErr;
    }

    // Cascade Run cancellation from BOTH `task.cancel` and `project.cancel` to active remote Worker jobs
    // ONLY when the authoritative project DB confirms the Run is actually `cancelled`!
    if (body.path === 'task.cancel' || body.path === 'project.cancel') {
      const cancelRes =
        result && typeof result === 'object' ? (result as Record<string, unknown>) : null;
      const cancelRunId =
        (typeof cancelRes?.runId === 'string' && cancelRes.runId) || extractResourceId();
      if (cancelRunId) {
        const wfRow = projectApi.db
          .prepare('select status from workflow_instances where id = ?')
          .get(cancelRunId) as { status: string } | undefined;
        if (wfRow?.status === 'cancelled') {
          input.hub.onRunCancelled(requestedProjectId, cancelRunId, principal ?? undefined);
        }
      }
    }

    // MF-B17 (#12 + R3-11): Record device & surface attributed Hub audit event for ALL real project mutations.
    // For `task.create`, NEVER trust client-supplied runId/sessionId — strictly use server-returned runId!
    if (principal && isAuditedProjectMutation(body.path)) {
      try {
        const resObj =
          result && typeof result === 'object' ? (result as Record<string, unknown>) : null;
        const resTask =
          resObj?.task && typeof resObj.task === 'object'
            ? (resObj.task as Record<string, unknown>)
            : null;
        const returnedRunId =
          (typeof resTask?.runId === 'string' && resTask.runId) ||
          (typeof resObj?.runId === 'string' && resObj.runId) ||
          '';
        const auditedRunId =
          body.path === 'task.create'
            ? returnedRunId || null
            : returnedRunId || extractResourceId() || null;
        appendHubAuditEvent(input.hub.hubDb, {
          type: `hub.rpc.${body.path}`,
          principalId: principal.id,
          principalKind: principal.kind,
          projectId: requestedProjectId,
          deviceId: activeDeviceId,
          surface: requestSurface,
          payload: {
            path: body.path,
            runId: auditedRunId,
            stepUpVerified: hasValidStepUp,
          },
        });
      } catch {
        // non-fatal audit mirror
      }
    }

    writeJson(input.response, 200, { result });
  } catch (error) {
    let code: string;
    let status: number;
    if (error instanceof ApiError) {
      code = error.code;
      status =
        code === 'UNAUTHORIZED'
          ? 401
          : code === 'FORBIDDEN'
            ? 403
            : code === 'NOT_FOUND'
              ? 404
              : code === 'CONFLICT'
                ? 409
                : code === 'UNPROCESSABLE_ENTITY'
                  ? 422
                  : code === 'INTERNAL_ERROR'
                    ? 500
                    : 400;
    } else if (error instanceof TekonDomainError) {
      status = error.httpStatus;
      code =
        status === 401
          ? 'UNAUTHORIZED'
          : status === 403
            ? 'FORBIDDEN'
            : status === 404
              ? 'NOT_FOUND'
              : status === 409
                ? 'CONFLICT'
                : status === 422
                  ? 'UNPROCESSABLE_ENTITY'
                  : status >= 500
                    ? 'INTERNAL_ERROR'
                    : 'BAD_REQUEST';
    } else {
      code = 'BAD_REQUEST';
      status = 400;
    }
    writeJson(input.response, status, {
      error: {
        code,
        ...(error instanceof TekonDomainError ? { domainCode: error.code } : {}),
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
}

const MAX_BODY_SIZE = 1024 * 1024; // 1MB (unauthenticated / default)
const MAX_AUTHENTICATED_BODY_SIZE = 20 * 1024 * 1024; // 20MB (authenticated session binary evidence uploads)

/**
 * Match `GET /api/sessions/:sessionId/events` and return the decoded
 * sessionId, or null when the path/method does not match. The sessionId
 * segment must be a single non-empty path component (no slashes).
 */
function matchSessionEventsPath(rawUrl: string | undefined): string | null {
  if (!rawUrl) {
    return null;
  }
  const path = rawUrl.split('?')[0];
  const match = /^\/api\/sessions\/([^/]+)\/events$/.exec(path);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function attachSseLifecycleWatch(input: {
  hub: HubManager;
  principal: ReturnType<typeof authenticateRequestPrincipal>;
  projectId: string;
  sessionPath: string;
  rawToken: string;
  response: ServerResponse;
}): () => void {
  const initialFingerprint = input.hub.getProjectFingerprint(input.projectId);
  const unregister = input.hub.registerSseStream(input.principal.id, input.response);
  const revocationWatch = setInterval(() => {
    const principalOk = isRequestPrincipalStillActive(
      input.hub.hubDb,
      input.principal,
      input.sessionPath,
      input.rawToken,
    );
    const projectOk = input.hub.isProjectStillValid(input.projectId, initialFingerprint);
    if (!principalOk || !projectOk) {
      input.hub.closePrincipalStreams(input.principal.id);
    }
  }, 1000);
  if (typeof revocationWatch.unref === 'function') revocationWatch.unref();
  const cleanup = () => {
    clearInterval(revocationWatch);
    unregister();
  };
  input.response.once('close', cleanup);
  return cleanup;
}

async function handleSseRoute(input: {
  hub: HubManager;
  request: IncomingMessage;
  response: ServerResponse;
  sessionPath: string;
  sessionId: string;
  expectedScheme: 'http:' | 'https:';
}): Promise<void> {
  if (input.request.method !== 'GET') {
    writeJson(input.response, 405, {
      error: { code: 'BAD_REQUEST', message: 'Only GET is supported' },
    });
    return;
  }
  const requestedProjectId =
    (typeof input.request.headers['x-project-id'] === 'string' &&
      input.request.headers['x-project-id'].trim()) ||
    new URL(input.request.url ?? '', 'http://localhost').searchParams.get('projectId')?.trim() ||
    input.hub.defaultProjectId;

  const sseCreds = extractCredentialCandidates(input.request);
  if (sseCreds.hasConflict) {
    for (const tok of sseCreds.distinctTokens) {
      const insp = inspectPrincipalToken(input.hub.hubDb, tok);
      if (insp.state !== 'unknown') {
        await recordAccessDenialAudit(input.hub.hubDb, {
          inspection: insp,
          targetPath: `/api/sessions/${input.sessionId}/events`,
          httpMethod: input.request.method,
          projectId: requestedProjectId,
          reasonCode: 'CONFLICTING_AUTH_TOKENS',
          userHome: input.hub.userHome,
        });
      }
    }
    writeJson(input.response, 401, {
      error: { code: 'UNAUTHORIZED', message: 'CONFLICTING_AUTH_TOKENS: 请求头包含冲突的认证令牌。' },
    });
    return;
  }
  if (sseCreds.distinctTokens.length > 0) {
    const check = await auditAnyOrchestratorCandidateDenial(input.hub.hubDb, sseCreds.distinctTokens, {
      targetPath: `/api/sessions/${input.sessionId}/events`,
      httpMethod: input.request.method,
      projectId: requestedProjectId,
      reasonCode: 'ORCHESTRATOR_SSE_FORBIDDEN',
      userHome: input.hub.userHome,
    });
    if (check.foundOrchestrator) {
      const hasActive = check.inspections.some(
        (i) => i.state === 'active' && i.principal.kind === 'orchestrator',
      );
      writeJson(input.response, hasActive ? 403 : 401, {
        error: {
          code: hasActive ? 'FORBIDDEN' : 'UNAUTHORIZED',
          message: 'ORCHESTRATOR_SSE_FORBIDDEN: 主控主体禁止订阅控制面 SSE。',
        },
      });
      return;
    }
  }
  const rawToken = extractHeaderToken(input.request);
  let principal: ReturnType<typeof authenticateRequestPrincipal>;
  try {
    assertRequestAllowed(input.request, input.expectedScheme);
    principal = authenticateRequestPrincipal({
      request: input.request,
      hubDb: input.hub.hubDb,
      legacySessionPath: input.sessionPath,
      defaultProjectId: input.hub.defaultProjectId,
    });
    if (principal.kind === 'worker') {
      throw new ApiError('FORBIDDEN', 'WORKER_PRINCIPAL_SSE_FORBIDDEN: Worker 凭据不可订阅控制面 SSE。');
    }
    authorizePrincipalForProcedure({
      principal,
      path: 'session.events',
      projectId: requestedProjectId,
    });
  } catch (error) {
    const code = error instanceof ApiError ? error.code : 'BAD_REQUEST';
    const status = code === 'UNAUTHORIZED' ? 401 : code === 'FORBIDDEN' ? 403 : 400;
    writeJson(input.response, status, {
      error: {
        code,
        message: error instanceof Error ? error.message : String(error),
      },
    });
    return;
  }

  const cleanupWatch = attachSseLifecycleWatch({
    hub: input.hub,
    principal,
    projectId: requestedProjectId,
    sessionPath: input.sessionPath,
    rawToken,
    response: input.response,
  });

  try {
    const projectApi = await input.hub.getProjectApi(requestedProjectId);
    await handleSessionEventsSse({
      request: input.request,
      response: input.response,
      sessionId: input.sessionId,
      sessions: projectApi.sessions,
      bus: projectApi.bus,
      scope: projectApi[webProjectScope],
    });
  } catch (error) {
    cleanupWatch();
    if (!input.response.headersSent) {
      if (error instanceof ApiError && error.code === 'NOT_FOUND') {
        writeJson(input.response, 404, { error: { code: error.code, message: error.message } });
        return;
      }
      input.response.statusCode = 500;
    }
    if (!input.response.writableEnded) {
      input.response.end();
    }
  }
}


/**
 * Match `GET /api/workspaces/:workspaceId/summary/events` and return the decoded
 * workspaceId, or null when the path/method does not match.
 */
function matchWorkspaceSummaryEventsPath(rawUrl: string | undefined): string | null {
  if (!rawUrl) {
    return null;
  }
  const path = rawUrl.split("?")[0];
  const match = /^\/api\/workspaces\/([^/]+)\/summary\/events$/.exec(path);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

async function handleWorkspaceSummarySseRoute(input: {
  hub: HubManager;
  request: IncomingMessage;
  response: ServerResponse;
  sessionPath: string;
  workspaceId: string;
  expectedScheme: 'http:' | 'https:';
}): Promise<void> {
  if (input.request.method !== "GET") {
    writeJson(input.response, 405, {
      error: { code: "BAD_REQUEST", message: "Only GET is supported" },
    });
    return;
  }

  const requestedProjectId =
    (typeof input.request.headers['x-project-id'] === 'string' &&
      input.request.headers['x-project-id'].trim()) ||
    new URL(input.request.url ?? '', 'http://localhost').searchParams.get('projectId')?.trim() ||
    input.hub.defaultProjectId;

  const wsCreds = extractCredentialCandidates(input.request);
  if (wsCreds.hasConflict) {
    for (const tok of wsCreds.distinctTokens) {
      const insp = inspectPrincipalToken(input.hub.hubDb, tok);
      if (insp.state !== 'unknown') {
        await recordAccessDenialAudit(input.hub.hubDb, {
          inspection: insp,
          targetPath: `/api/workspaces/${input.workspaceId}/summary/events`,
          httpMethod: input.request.method,
          projectId: requestedProjectId,
          reasonCode: 'CONFLICTING_AUTH_TOKENS',
          userHome: input.hub.userHome,
        });
      }
    }
    writeJson(input.response, 401, {
      error: { code: 'UNAUTHORIZED', message: 'CONFLICTING_AUTH_TOKENS: 请求头包含冲突的认证令牌。' },
    });
    return;
  }
  if (wsCreds.distinctTokens.length > 0) {
    const check = await auditAnyOrchestratorCandidateDenial(input.hub.hubDb, wsCreds.distinctTokens, {
      targetPath: `/api/workspaces/${input.workspaceId}/summary/events`,
      httpMethod: input.request.method,
      projectId: requestedProjectId,
      reasonCode: 'ORCHESTRATOR_SSE_FORBIDDEN',
      userHome: input.hub.userHome,
    });
    if (check.foundOrchestrator) {
      const hasActive = check.inspections.some(
        (i) => i.state === 'active' && i.principal.kind === 'orchestrator',
      );
      writeJson(input.response, hasActive ? 403 : 401, {
        error: {
          code: hasActive ? 'FORBIDDEN' : 'UNAUTHORIZED',
          message: 'ORCHESTRATOR_SSE_FORBIDDEN: 主控主体禁止订阅工作区 SSE。',
        },
      });
      return;
    }
  }
  const rawToken = extractHeaderToken(input.request);
  let principal: ReturnType<typeof authenticateRequestPrincipal>;
  try {
    assertRequestAllowed(input.request, input.expectedScheme);
    principal = authenticateRequestPrincipal({
      request: input.request,
      hubDb: input.hub.hubDb,
      legacySessionPath: input.sessionPath,
      defaultProjectId: input.hub.defaultProjectId,
    });
    if (principal.kind === 'worker') {
      throw new ApiError('FORBIDDEN', 'WORKER_PRINCIPAL_SSE_FORBIDDEN: Worker 凭据不可订阅控制面 SSE。');
    }
    authorizePrincipalForProcedure({
      principal,
      path: 'session.list',
      projectId: requestedProjectId,
    });
  } catch (error) {
    const code = error instanceof ApiError ? error.code : "BAD_REQUEST";
    const status = code === "UNAUTHORIZED" ? 401 : code === "FORBIDDEN" ? 403 : 400;
    writeJson(input.response, status, {
      error: {
        code,
        message: error instanceof Error ? error.message : String(error),
      },
    });
    return;
  }

  const cleanupWatch = attachSseLifecycleWatch({
    hub: input.hub,
    principal,
    projectId: requestedProjectId,
    sessionPath: input.sessionPath,
    rawToken,
    response: input.response,
  });

  try {
    const projectApi = await input.hub.getProjectApi(requestedProjectId);
    await handleWorkspaceSummarySse({
      request: input.request,
      response: input.response,
      workspaceId: input.workspaceId,
      sessions: projectApi.sessions,
      bus: projectApi.bus,
      scope: projectApi[webProjectScope],
    });
  } catch (error) {
    cleanupWatch();
    if (!input.response.headersSent) {
      if (error instanceof ApiError && error.code === 'NOT_FOUND') {
        writeJson(input.response, 404, { error: { code: error.code, message: error.message } });
        return;
      }
      input.response.statusCode = 500;
    }
    if (!input.response.writableEnded) {
      input.response.end();
    }
  }
}

async function readJson(
  request: IncomingMessage,
  maxBytes = MAX_BODY_SIZE,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalSize = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalSize += buf.length;
    if (totalSize > maxBytes) {
      throw new ApiError('BAD_REQUEST', 'Request body too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw.length === 0 ? {} : JSON.parse(raw);
}

function writeJson(
  response: ServerResponse,
  status: number,
  value: unknown,
): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(value));
}

async function createViteMiddleware() {
  const { createServer: createViteServer } = await import('vite');
  return createViteServer({
    root: resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
    server: { hmr: false, middlewareMode: true },
    appType: 'spa',
    logLevel: 'error',
  });
}

function serveProductionHtml(response: ServerResponse, distDir: string): boolean {
  const indexPath = resolve(distDir, 'index.html');
  if (!existsSync(indexPath)) {
    return false;
  }
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.end(readFileSync(indexPath, 'utf8'));
  return true;
}

/** Vite dev middleware (hot reload, inline scripts) is opt-in for Tekon developers. */
export function webDevModeFromEnv(env: NodeJS.ProcessEnv): boolean {
  return env.TEKON_WEB_DEV === '1';
}

function setSecurityHeaders(response: ServerResponse, devMode: boolean): void {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  // Built assets need no inline scripts; only the Vite dev middleware does.
  const csp = devMode
    ? "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'"
    : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'";
  response.setHeader('Content-Security-Policy', csp);
}

function stripBrackets(hostname: string): string {
  return hostname.replace(/^\[(.*)\]$/u, '$1').toLowerCase();
}

function isAllowedHost(hostHeader: string | undefined, allowed: Set<string>): boolean {
  if (!hostHeader) {
    return false;
  }
  try {
    return allowed.has(stripBrackets(new URL(`http://${hostHeader}`).hostname));
  } catch {
    return false;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

const AUDITED_PROJECT_MUTATIONS = new Set<string>([
  'task.create',
  'task.pause',
  'task.resume',
  'task.cancel',
  'task.updateBudget',
  'task.approveCheckpoint',
  'task.confirmBlueprint',
  'task.updateBlueprint',
  'task.replanBlueprint',
  'task.saveAsTemplate',
  'task.resolveMergeConflict',
  'task.appendConstraint',
  'task.steer',
  'task.reworkFromNode',
  'task.retryNode',
  'task.followUp',
  'diff.submitReview',
  'delivery.createPr',
  'escape.open',
  'gate.approve',
  'gate.reject',
  'handoff.submit',
  'handoff.reject',
]);

function isAuditedProjectMutation(path: string): boolean {
  return AUDITED_PROJECT_MUTATIONS.has(path);
}

function assertOriginAllowed(
  request: IncomingMessage,
  expectedScheme: 'http:' | 'https:' = 'http:',
): void {
  const origin = request.headers.origin;
  if (!origin) {
    // Missing Origin is allowed (local CLI / test requests)
    return;
  }
  const host = request.headers.host;
  if (host) {
    try {
      const originUrl = new URL(origin);
      // MF-B2: Verify BOTH exact scheme AND host!
      if (originUrl.protocol === expectedScheme && originUrl.host === host) {
        return;
      }
    } catch {
      // Malformed origin — fall through to reject
    }
  }
  throw new ApiError('BAD_REQUEST', 'Origin not allowed');
}

function assertRequestAllowed(
  request: IncomingMessage,
  expectedScheme: 'http:' | 'https:' = 'http:',
): void {
  // Existing origin check (scheme + host)
  assertOriginAllowed(request, expectedScheme);

  // Sec-Fetch-Site check
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite === 'cross-site') {
    throw new ApiError('BAD_REQUEST', 'Cross-site requests are not allowed');
  }
  // Allow: same-origin, same-site, none (CLI/test requests)
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) {
    return;
  }

  server.closeIdleConnections?.();
  await new Promise<void>((resolveClose, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolveClose();
    });
    server.closeAllConnections?.();
  });
}

// ---------------------------------------------------------------------------
// M1b: PWA App Shell, Rate-Limited Pairing Redeem & Service Worker
// ---------------------------------------------------------------------------

interface SlidingWindowLimiter {
  allow(key: string): boolean;
}

function createSlidingWindowLimiter(
  maxRequests: number,
  windowMs: number,
): SlidingWindowLimiter {
  const buckets = new Map<string, number[]>();
  return {
    allow(key: string): boolean {
      const now = Date.now();
      const cutoff = now - windowMs;
      const arr = (buckets.get(key) ?? []).filter((ts) => ts > cutoff);
      if (arr.length >= maxRequests) {
        buckets.set(key, arr);
        return false;
      }
      arr.push(now);
      buckets.set(key, arr);
      if (buckets.size > 500) {
        for (const [k, v] of buckets.entries()) {
          if (v.every((ts) => ts <= cutoff)) buckets.delete(k);
        }
      }
      return true;
    },
  };
}

async function handlePairRedeem(input: {
  hub: HubManager;
  request: IncomingMessage;
  response: ServerResponse;
  rateLimiter: SlidingWindowLimiter;
  expectedScheme: 'http:' | 'https:';
}): Promise<void> {
  if (input.request.method !== 'POST') {
    writeJson(input.response, 405, {
      error: { code: 'BAD_REQUEST', message: 'Only POST is supported' },
    });
    return;
  }
  const clientIp = input.request.socket.remoteAddress ?? 'unknown';
  if (!input.rateLimiter.allow(clientIp)) {
    writeJson(input.response, 429, {
      error: {
        code: 'RATE_LIMITED',
        message: 'PAIRING_RATE_LIMITED: 配对兑换尝试过于频繁，请 1 分钟后重试。',
      },
    });
    return;
  }
  try {
    assertRequestAllowed(input.request, input.expectedScheme);
    const body = (await readJson(input.request, 16 * 1024)) as Record<string, unknown>;
    const code = typeof body.code === 'string' ? body.code : '';
    const deviceName =
      typeof body.deviceName === 'string' && body.deviceName.trim()
        ? body.deviceName.trim()
        : 'Paired Mobile/PWA';
    const platform =
      typeof body.platform === 'string' && body.platform.trim()
        ? body.platform.trim()
        : 'web';
    const rawSurface = typeof body.surface === 'string' ? body.surface.trim() : 'pwa';
    const surface: DeviceSurface =
      rawSurface === 'web' || rawSurface === 'pwa' || rawSurface === 'cli'
        ? rawSurface
        : 'pwa';
    const userAgent =
      typeof input.request.headers['user-agent'] === 'string'
        ? input.request.headers['user-agent']
        : undefined;

    const redeemed = redeemPairingCode(input.hub.hubDb, {
      code,
      deviceName,
      platform,
      surface,
      userAgent,
    });
    writeJson(input.response, 200, { result: redeemed });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isAuthErr =
      msg.includes('PAIRING_CODE_') || msg.includes('PAIRING_ISSUER_REVOKED');
    writeJson(input.response, isAuthErr ? 401 : 400, {
      error: {
        code: isAuthErr ? 'UNAUTHORIZED' : 'BAD_REQUEST',
        message: msg,
      },
    });
  }
}

const PWA_MANIFEST = {
  name: 'Tekon ADE Workbench',
  short_name: 'Tekon',
  description: 'Cross-Device × Cross-Agent Workflow Control Plane',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#0f172a',
  theme_color: '#0f172a',
  icons: [
    {
      src: '/icon.svg',
      sizes: 'any',
      type: 'image/svg+xml',
      purpose: 'any maskable',
    },
  ],
};

const TEKON_PWA_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" fill="none">
  <rect width="128" height="128" rx="28" fill="#0F172A"/>
  <path d="M28 40h72v14H71v44H57V54H28V40z" fill="#38BDF8"/>
  <circle cx="92" cy="86" r="12" fill="#34D399"/>
</svg>`;

/**
 * Tekon PWA Service Worker (M1b):
 * - Caches ONLY static shell assets (never /api/* responses or tokens!)
 * - SF-B2: On activate, cleans ONLY caches with `tekon-shell-` prefix (never foreign same-origin caches!)
 * - MF-B16: Displays ONLY status-enum-mapped notifications and strictly validates same-origin `/tasks/` or `/` paths!
 */
const PWA_SERVICE_WORKER_JS = `const SHELL_CACHE_PREFIX = 'tekon-shell-';
const SHELL_CACHE = 'tekon-shell-v1';
const SHELL_URLS = ['/', '/manifest.webmanifest', '/icon.svg'];
const PUSH_BODY_BY_TYPE = {
  needs_you: '有任务等待你确认或介入，点击查看详情。',
  task_completed: '任务已执行完成，点击查看结果。',
  task_failed: '任务执行异常，点击查看诊断信息。',
  failover: '已自动切换备用模型继续执行。',
};

function resolveSafeNotificationUrl(rawPath) {
  try {
    if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || rawPath.startsWith('//')) {
      return new URL('/', self.location.origin).href;
    }
    const parsed = new URL(rawPath, self.location.origin);
    if (parsed.origin !== self.location.origin) {
      return new URL('/', self.location.origin).href;
    }
    if (parsed.pathname !== '/' && !parsed.pathname.startsWith('/tasks/')) {
      return new URL('/', self.location.origin).href;
    }
    return parsed.href;
  } catch {
    return new URL('/', self.location.origin).href;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_URLS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((k) => k.startsWith(SHELL_CACHE_PREFIX) && k !== SHELL_CACHE)
          .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // NEVER cache /api/* responses or authenticated RPC/SSE streams!
  if (url.pathname.startsWith('/api/')) return;
  if (url.pathname.startsWith('/assets/') || SHELL_URLS.includes(url.pathname)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const net = fetch(req).then((resp) => {
          if (resp && resp.ok && resp.type === 'basic') {
            const clone = resp.clone();
            caches.open(SHELL_CACHE).then((c) => c.put(req, clone)).catch(() => {});
          }
          return resp;
        }).catch(() => cached);
        return cached || net;
      })
    );
  }
});

self.addEventListener('push', (event) => {
  let title = 'Tekon 任务更新';
  let body = PUSH_BODY_BY_TYPE.needs_you;
  let urlPath = '/';
  let tag = 'tekon-alert';
  try {
    if (event.data) {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.type === 'string' && PUSH_BODY_BY_TYPE[parsed.type]) {
          body = PUSH_BODY_BY_TYPE[parsed.type];
        }
        if (typeof parsed.title === 'string' && parsed.title.startsWith('Tekon')) {
          title = parsed.title.slice(0, 80);
        }
        if (typeof parsed.urlPath === 'string') {
          urlPath = parsed.urlPath;
        }
        if (typeof parsed.tag === 'string' && /^tekon-[a-zA-Z0-9_-]{1,64}$/.test(parsed.tag)) {
          tag = parsed.tag;
        }
      }
    }
  } catch {
    // fallback to safe default payload
  }
  const safeHref = resolveSafeNotificationUrl(urlPath);
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/icon.svg',
      badge: '/icon.svg',
      tag,
      data: { urlHref: safeHref },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawHref = event.notification.data && typeof event.notification.data.urlHref === 'string'
    ? event.notification.data.urlHref
    : '/';
  const targetUrl = resolveSafeNotificationUrl(
    rawHref.startsWith(self.location.origin) ? rawHref.slice(self.location.origin.length) : rawHref
  );
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          client.navigate(targetUrl).catch(() => {});
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
`;

/**
 * M2: Outbound Worker HTTP Transport (`/api/worker/*`).
 * Workers initiate ALL outbound requests; zero inbound ports are opened on Workers.
 */
async function handleWorkerHttpRoute(input: {
  hub: HubManager;
  request: IncomingMessage;
  response: ServerResponse;
  pathname: string;
  sessionPath: string;
  enrollRateLimiter: SlidingWindowLimiter;
  expectedScheme: 'http:' | 'https:';
}): Promise<void> {
  const { hub, request, response, pathname } = input;
  let lastWorkerReqBody: Record<string, unknown> | null = null;
  let lastBoundWorkerId: string | null = null;
  try {
    // M4-G2: Reject & audit ANY `orchestrator` credential (active/revoked/expired) BEFORE `/api/worker/enroll` or any worker route!
    const workerHdrTokens = extractCredentialCandidates(request).distinctTokens;
    if (workerHdrTokens.length > 0) {
      const check = await auditAnyOrchestratorCandidateDenial(hub.hubDb, workerHdrTokens, {
        targetPath: pathname,
        httpMethod: request.method,
        reasonCode: 'ORCHESTRATOR_WORKER_ENDPOINT_FORBIDDEN',
        userHome: hub.userHome,
      });
      if (check.foundOrchestrator) {
        const hasActive = check.inspections.some(
          (i) => i.state === 'active' && i.principal.kind === 'orchestrator',
        );
        writeJson(response, hasActive ? 403 : 401, {
          error: {
            code: hasActive ? 'FORBIDDEN' : 'UNAUTHORIZED',
            message: 'ORCHESTRATOR_WORKER_ENDPOINT_FORBIDDEN: 主控主体禁止访问 /api/worker/* 端点。',
          },
        });
        return;
      }
    }

    // 1. Single-use CAS Worker enrollment (rate-limited, no bearer token yet)
    if (pathname === '/api/worker/enroll') {
      if (request.method !== 'POST') {
        writeJson(response, 405, { error: { code: 'BAD_REQUEST', message: 'Only POST is supported' } });
        return;
      }
      const clientIp = request.socket.remoteAddress ?? 'unknown';
      if (!input.enrollRateLimiter.allow(clientIp)) {
        writeJson(response, 429, {
          error: {
            code: 'RATE_LIMITED',
            message: 'WORKER_ENROLL_RATE_LIMITED: Worker 注册尝试过于频繁，请 1 分钟后重试。',
          },
        });
        return;
      }
      assertRequestAllowed(request, input.expectedScheme);
      const body = (await readJson(request, 64 * 1024)) as Record<string, unknown>;
      const redeemed = redeemWorkerEnrollment(hub.hubDb, {
        code: typeof body.code === 'string' ? body.code : '',
        name: typeof body.name === 'string' ? body.name : undefined,
        os: typeof body.os === 'string' ? body.os : 'unknown',
        arch: typeof body.arch === 'string' ? body.arch : 'unknown',
        hostname: typeof body.hostname === 'string' ? body.hostname : 'worker',
        capabilities: (body.capabilities && typeof body.capabilities === 'object'
          ? body.capabilities
          : {
              executors: [],
              models: {},
              tools: [],
              capabilities: [],
              hasGui: false,
              computerUse: false,
              labels: [],
            }) as WorkerCapabilities,
        policySummary: (body.policySummary && typeof body.policySummary === 'object'
          ? body.policySummary
          : {
              readOnly: false,
              sandboxMode: 'host-process',
              maxConcurrency: 2,
              trustZone: 'local-trusted',
              allowedExecutors: [],
              allowedProjectCount: 1,
              allowsAllProjects: true,
            }) as WorkerPolicySummary,
        maxConcurrency: typeof body.maxConcurrency === 'number' ? body.maxConcurrency : 2,
        userHome: hub.userHome,
      });
      writeJson(response, 200, {
        worker: redeemed.worker,
        token: redeemed.token,
        hubSigningPublicKeyPem: redeemed.hubSigningPublicKeyPem,
        hubSigningKeyFingerprint: redeemed.hubSigningKeyFingerprint,
      });
      return;
    }

    // 2. All subsequent Worker endpoints require Origin/Fetch check + active Worker Principal!
    assertRequestAllowed(request, input.expectedScheme);

    const resolveActiveBoundWorker = () => {
      const principal = authenticateRequestPrincipal({
        request,
        hubDb: hub.hubDb,
        legacySessionPath: input.sessionPath,
        defaultProjectId: hub.defaultProjectId,
      });
      const rawTok = extractHeaderToken(request) ?? undefined;
      if (!isRequestPrincipalStillActive(hub.hubDb, principal, input.sessionPath, rawTok)) {
        throw new ApiError('UNAUTHORIZED', 'Worker 令牌已吊销或过期。');
      }
      if (principal.kind !== 'worker') {
        throw new ApiError('FORBIDDEN', '仅专用 Worker 凭据可访问 /api/worker/* 端点。');
      }
      const boundWorker = findHubWorkerByPrincipalId(hub.hubDb, principal.id);
      if (!boundWorker || boundWorker.revokedAt) {
        throw new ApiError('FORBIDDEN', '当前令牌未绑定有效 Worker 身份。');
      }
      return { principal, boundWorker };
    };

    // GET /api/worker/tools-lock — P1-20 strict transport whitelist (no local paths or unknown fields!)
    if (pathname === '/api/worker/tools-lock' && request.method === 'GET') {
      resolveActiveBoundWorker();
      writeJson(response, 200, {
        lock: sanitizeToolsLockForTransport(readToolsLock(hub.userHome)),
      });
      return;
    }

    // M4-G4: GET /api/worker/job/stop-status — legacy query support alongside POST (closes C-MF-07!)
    if (pathname === '/api/worker/job/stop-status' && request.method === 'GET') {
      const { boundWorker } = resolveActiveBoundWorker();
      const parsedUrl = new URL(request.url ?? '/api/worker/job/stop-status', 'http://localhost');
      const jobId = parsedUrl.searchParams.get('jobId')?.trim() ?? '';
      const leaseId = parsedUrl.searchParams.get('leaseId')?.trim() ?? '';
      const attemptRaw = parsedUrl.searchParams.get('attempt');
      const attempt =
        attemptRaw !== null && attemptRaw.trim() !== '' ? Number(attemptRaw) : undefined;
      const reqWorkerId = parsedUrl.searchParams.get('workerId')?.trim() || boundWorker.id;
      if (reqWorkerId !== boundWorker.id) {
        writeJson(response, 403, {
          error: { code: 'FORBIDDEN', message: 'FORBIDDEN: workerId 与当前认证身份不匹配。' },
        });
        return;
      }
      if (!jobId || !leaseId || (attempt !== undefined && (!Number.isInteger(attempt) || attempt < 1))) {
        writeJson(response, 400, {
          error: { code: 'BAD_REQUEST', message: 'INVALID_STOP_STATUS_QUERY: 缺少合法的 jobId/leaseId/attempt。' },
        });
        return;
      }
      const status = getWorkerJobStopStatus(hub.hubDb, {
        jobId,
        workerId: boundWorker.id,
        leaseId,
        ...(attempt !== undefined ? { attempt } : {}),
      });
      writeJson(response, 200, status);
      return;
    }

    if (request.method !== 'POST') {
      writeJson(response, 405, { error: { code: 'BAD_REQUEST', message: 'Only POST is supported' } });
      return;
    }

    // Preliminary check before reading large body
    resolveActiveBoundWorker();
    const maxBody =
      pathname === '/api/worker/job/artifact' || pathname === '/api/worker/job/wip'
        ? 28 * 1024 * 1024
        : 512 * 1024;
    const body = (await readJson(request, maxBody)) as Record<string, unknown>;
    lastWorkerReqBody = body;
    // P1-12: Re-verify active non-revoked Worker identity AFTER readJson finishes!
    const { principal, boundWorker } = resolveActiveBoundWorker();
    lastBoundWorkerId = boundWorker.id;

    const reqWorkerId =
      typeof body.workerId === 'string' && body.workerId.trim()
        ? body.workerId.trim()
        : boundWorker.id;
    if (reqWorkerId !== boundWorker.id) {
      writeJson(response, 403, {
        error: { code: 'FORBIDDEN', message: 'FORBIDDEN: 令牌身份与请求 workerId 不匹配。' },
      });
      return;
    }

    // M4-G4: POST /api/worker/job/stop-status — primary DTO endpoint with explicit attempt binding (C5-MF-11!)
    if (pathname === '/api/worker/job/stop-status') {
      const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : '';
      const leaseId = typeof body.leaseId === 'string' ? body.leaseId.trim() : '';
      const rawAttempt = body.attempt;
      const attempt =
        rawAttempt !== undefined && rawAttempt !== null
          ? typeof rawAttempt === 'number'
            ? rawAttempt
            : NaN
          : undefined;
      if (!jobId || !leaseId || (attempt !== undefined && (!Number.isInteger(attempt) || attempt < 1))) {
        writeJson(response, 400, {
          error: { code: 'BAD_REQUEST', message: 'INVALID_STOP_STATUS_QUERY: 缺少合法的 jobId/leaseId/attempt。' },
        });
        return;
      }
      const status = getWorkerJobStopStatus(hub.hubDb, {
        jobId,
        workerId: boundWorker.id,
        leaseId,
        ...(attempt !== undefined ? { attempt } : {}),
      });
      if (attempt === undefined && status.found && status.attempt !== null) {
        const attRow = readWorkerJobAttempt(hub.hubDb, jobId, status.attempt);
        const isLegacyLease =
          attRow !== null &&
          attRow.legacy_pre_upgrade_lease_id !== null &&
          attRow.legacy_pre_upgrade_lease_id === leaseId;
        if (!isLegacyLease) {
          writeJson(response, 400, {
            error: {
              code: 'BAD_REQUEST',
              message: 'INVALID_ATTEMPT: 新协议租约查询停止状态必须显式提交正整数 attempt。',
            },
          });
          return;
        }
      }
      writeJson(response, 200, status);
      return;
    }

    if (pathname === '/api/worker/heartbeat') {
      const worker = heartbeatWorker(hub.hubDb, {
        workerId: boundWorker.id,
        principalId: principal.id,
        capabilities:
          body.capabilities && typeof body.capabilities === 'object'
            ? (body.capabilities as WorkerCapabilities)
            : undefined,
        policySummary:
          body.policySummary && typeof body.policySummary === 'object'
            ? (body.policySummary as WorkerPolicySummary)
            : undefined,
        activeJobs: typeof body.activeJobs === 'number' ? body.activeJobs : undefined,
      });
      writeJson(response, 200, { worker });
      return;
    }

    if (pathname === '/api/worker/poll') {
      const claimed = claimNextWorkerJob(hub.hubDb, {
        workerId: boundWorker.id,
        principalId: principal.id,
        userHome: hub.userHome,
      });
      if (claimed) {
        const claimedJob = getWorkerJob(hub.hubDb, claimed.jobId);
        if (!claimedJob) {
          writeJson(response, 200, { claimed: null });
          return;
        }
        try {
          // Stamp durable reservation attempt marker ATOMICALLY across both tables before cross-DB project reservation (closes A-MF-09!)
          // Monotonic SQL: NEVER downgrade an already-confirmed reservation_state = 2 back to 1 on re-claim after question unfreeze (MF-10)!
          if (claimedJob.payload.standaloneManual !== true) {
            hub.hubDb
              .transaction(() => {
                const stampIso = new Date().toISOString();
                hub.hubDb
                  .prepare(
                    `update hub_worker_jobs
                     set budget_reservation_attempted = case when coalesce(budget_reservation_attempted, 0) < 1 then 1 else budget_reservation_attempted end,
                         updated_at = ?
                     where id = ? and attempt = ? and lease_id = ?`,
                  )
                  .run(stampIso, claimedJob.id, claimedJob.attempt, claimed.envelope.leaseId);
                hub.hubDb
                  .prepare(
                    `update hub_worker_job_attempts
                     set reservation_state = case when coalesce(reservation_state, 0) < 1 then 1 else reservation_state end,
                         updated_at = ?
                     where job_id = ? and attempt = ?`,
                  )
                  .run(stampIso, claimedJob.id, claimedJob.attempt);
              })
              .immediate();
          }
          // Confirm Run/Node are active & enforce Run-level budget fail-closed BEFORE dispatching!
          await hub.assertClaimAllowedByProjectAndBudget(claimedJob);
          // Mark reservation as CONFIRMED persisted in project DB (`2`) ATOMICALLY across both tables (closes A-MF-09!)
          if (claimedJob.payload.standaloneManual !== true) {
            hub.hubDb
              .transaction(() => {
                const confIso = new Date().toISOString();
                hub.hubDb
                  .prepare(
                    `update hub_worker_jobs set budget_reservation_attempted = 2, updated_at = ?
                     where id = ? and attempt = ? and lease_id = ?`,
                  )
                  .run(confIso, claimedJob.id, claimedJob.attempt, claimed.envelope.leaseId);
                hub.hubDb
                  .prepare(
                    `update hub_worker_job_attempts set reservation_state = 2, updated_at = ?
                     where job_id = ? and attempt = ?`,
                  )
                  .run(confIso, claimedJob.id, claimedJob.attempt);
              })
              .immediate();
          }
        } catch (budgetErr) {
          const msg = budgetErr instanceof Error ? budgetErr.message : String(budgetErr);
          // M4-G2 (MF-10 / R14-01): When Run is awaiting a human answer OR in a recoverable pause/freeze,
          // assertClaimAllowedByProjectAndBudget ALREADY atomically requeued & froze the unstarted leased job
          // inside the project lifecycle lock (preserving attempt, ownership, and reservations)!
          if (
            msg.startsWith('RUN_AWAITING_HUMAN_ANSWER') ||
            msg.startsWith('RUN_PAUSED_REQUEUED') ||
            msg.startsWith('REQUEUE_DELIVERY_DEFERRED')
          ) {
            writeJson(response, 200, { claimed: null });
            return;
          }
          // R18-02: Transient SQLite lock/busy errors MUST NOT mark an unstarted leased job as terminal
          // `needs_worker_attention / policy_denied`! Return 503 so durable requeue outbox / recovery handles it!
          if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked/iu.test(msg)) {
            writeJson(response, 503, { error: 'TRANSIENT_STORAGE_BUSY', message: msg });
            return;
          }
          // Admission threw BEFORE creating any project reservation (budget exceeded, cancelled, stale, etc.):
          // atomically clear `budget_reservation_attempted` + `reservation_state` so `transitionInFlightJob` does NOT enqueue a phantom release outbox!
          if (
            msg.startsWith('RUN_BUDGET_EXCEEDED') ||
            msg.startsWith('BUDGET_INVALID_IDENTITY') ||
            msg.startsWith('RUN_CANCELLED') ||
            msg.startsWith('RUN_PAUSED') ||
            msg.startsWith('RUN_QUARANTINED') ||
            msg.startsWith('RUN_TERMINAL') ||
            msg.startsWith('RUN_NOT_FOUND') ||
            msg.startsWith('RUN_EXECUTION_EPOCH_STALE') ||
            msg.startsWith('NODE_NOT_FOUND') ||
            msg.startsWith('NODE_TERMINAL') ||
            msg.startsWith('NODE_OWNERSHIP_CONFLICT') ||
            msg.startsWith('WRITEBACK_') ||
            msg.startsWith('HANDOFF_') ||
            msg.startsWith('RUN_BUDGET_CORRUPTED')
          ) {
            hub.hubDb
              .transaction(() => {
                const clrIso = new Date().toISOString();
                hub.hubDb
                  .prepare(
                    `update hub_worker_jobs set budget_reservation_attempted = 0, updated_at = ?
                     where id = ? and attempt = ? and lease_id = ?`,
                  )
                  .run(clrIso, claimedJob.id, claimedJob.attempt, claimed.envelope.leaseId);
                hub.hubDb
                  .prepare(
                    `update hub_worker_job_attempts set reservation_state = 0, updated_at = ?
                     where job_id = ? and attempt = ?`,
                  )
                  .run(clrIso, claimedJob.id, claimedJob.attempt);
              })
              .immediate();
          }
          const isCancelled = msg.startsWith('RUN_CANCELLED');
          const moved = transitionInFlightJob(hub.hubDb, {
            jobId: claimedJob.id,
            expectedAttempt: claimedJob.attempt,
            expectedLeaseId: claimed.envelope.leaseId,
            expectedWorkerId: boundWorker.id,
            to: isCancelled ? 'cancelled' : 'needs_worker_attention',
            attentionReason: isCancelled ? null : 'policy_denied',
            errorMessage: msg,
          });
          // Release unstarted manual_worker ownership whenever admission rejects the job before execution
          // (even if budget-trip cascade already transitioned the Hub job to 'cancelled'!).
          if (
            claimedJob.managedBy === 'manual' &&
            claimedJob.jobKind === 'node_exec' &&
            claimedJob.payload.standaloneManual !== true
          ) {
            try {
              const pApiRel = await hub.getInitializedProjectApi(claimedJob.projectId);
              pApiRel.db
                .prepare(
                  `update nodes set active_owner_kind = null, active_owner_id = null, updated_at = ?
                   where id = ? and run_id = ? and active_owner_kind = 'manual_worker' and active_owner_id = ?`,
                )
                .run(new Date().toISOString(), claimedJob.nodeId, claimedJob.runId, claimedJob.id);
            } catch {
              // non-fatal
            }
          }
          const isWritebackReject = msg.startsWith('WRITEBACK_');
          if (moved.transitioned) {
            appendHubAuditEvent(hub.hubDb, {
              type: isCancelled
                ? 'hub.worker.job_cancelled'
                : isWritebackReject
                  ? 'hub.worker.writeback_rejected'
                  : 'hub.worker.job_budget_blocked',
              principalId: principal.id,
              principalKind: 'worker',
              projectId: claimedJob.projectId,
              payload: {
                jobId: claimedJob.id,
                runId: claimedJob.runId,
                nodeId: claimedJob.nodeId,
                attempt: claimedJob.attempt,
                ...(isWritebackReject ? { stage: 'poll_admission' } : {}),
                reason: redactSecrets(msg).content.slice(0, 300),
              },
            });
          }
          writeJson(response, isWritebackReject ? 422 : 409, {
            error: { code: isWritebackReject ? 'UNPROCESSABLE_ENTITY' : 'CONFLICT', message: msg },
            claimed: null,
          });
          return;
        }
        // Atomically re-verify active unexpired lease & stamp `dispatch_admitted = 1` inside IMMEDIATE tx!
        const stillValid = markWorkerJobDispatchAdmitted(hub.hubDb, {
          jobId: claimedJob.id,
          attempt: claimedJob.attempt,
          leaseId: claimed.envelope.leaseId,
          workerId: boundWorker.id,
        });
        if (!stillValid) {
          // Release budget reservation WITH durable release proof in `run_budget_releases` so a concurrent
          // revocation's `release_reservation` outbox sees the exact matching proof and settles idempotently!
          const resId = `wres:${claimedJob.id}:a${claimedJob.attempt}:inv1`;
          const relKey = `worker_release:${claimedJob.id}:${claimedJob.attempt}:inv1`;
          try {
            const pApi = await hub.getProjectApi(claimedJob.projectId);
            releaseWorkerBudgetReservationChecked(pApi.db, {
              idempotencyKey: relKey,
              runId: claimedJob.runId,
              reservationId: resId,
              workerJobId: claimedJob.id,
              workerAttempt: claimedJob.attempt,
              invocationId: 'inv1',
            });
          } catch {
            if (claimedJob.payload.standaloneManual !== true) {
              const outboxTx = hub.hubDb.transaction(() => {
                enqueueWorkerBudgetSettlementInTx(hub.hubDb, {
                  idempotencyKey: relKey,
                  projectId: claimedJob.projectId,
                  runId: claimedJob.runId,
                  jobId: claimedJob.id,
                  attempt: claimedJob.attempt,
                  invocationId: 'inv1',
                  reservationId: resId,
                  source: 'release_reservation',
                  attemptUnits: 0,
                  usage: null,
                });
              });
              outboxTx.immediate();
            }
          }
          writeJson(response, 200, { claimed: null });
          return;
        }
      }
      writeJson(response, 200, { claimed });
      return;
    }

    if (pathname === '/api/worker/job/progress') {
      const progJobId = String(body.jobId ?? '');
      const progLeaseId = String(body.leaseId ?? '');
      // Check live Project budget_stop_active before accepting progress so delayed cascade still stops workers immediately (closes A-MF-15 / C-MF-06!)
      const preProgJob = getWorkerJob(hub.hubDb, progJobId);
      if (
        preProgJob &&
        preProgJob.status === 'running' &&
        preProgJob.assignedWorkerId === boundWorker.id &&
        preProgJob.leaseId === progLeaseId &&
        preProgJob.payload.standaloneManual !== true
      ) {
        try {
          const pApi = await hub.getInitializedProjectApi(preProgJob.projectId);
          const wfStop = pApi.db
            .prepare('select budget_stop_active, budget_stop_generation from workflow_instances where id = ?')
            .get(preProgJob.runId) as
            | { budget_stop_active: number | null; budget_stop_generation: number | null }
            | undefined;
          if (wfStop && Number(wfStop.budget_stop_active ?? 0) === 1 && Number(wfStop.budget_stop_generation ?? 0) >= 1) {
            const stopGen = Number(wfStop.budget_stop_generation);
            let liveWsId: string | undefined;
            try {
              liveWsId = getProjectWorkspaceDbId(pApi.db);
            } catch {
              liveWsId = undefined;
            }
            cancelWorkerJobsForRun(hub.hubDb, {
              projectId: preProgJob.projectId,
              runId: preProgJob.runId,
              actor: createOwnerLocalPrincipal(),
              reason: 'RUN_BUDGET_STOPPED: 项目预算已熔断，停止远端执行。',
              cancelSource: 'budget',
              stopGeneration: stopGen,
              workspaceDbId: liveWsId,
            });
            // ONLY return stopRequested/stopGeneration after confirming stop record is actually persisted on THIS attempt!
            const persistedStop = getWorkerJobStopStatus(hub.hubDb, {
              jobId: preProgJob.id,
              workerId: boundWorker.id,
              leaseId: progLeaseId,
              attempt: preProgJob.attempt,
            });
            if (persistedStop.stopRequested && persistedStop.stopGeneration !== null) {
              writeJson(response, 409, {
                error: {
                  code: 'CONFLICT',
                  message: 'WORKER_JOB_BUDGET_STOPPED: 关联 Run 已触发预算停止，请立即中止并上报 /stop-ack。',
                },
                cancelRequested: true,
                stopRequested: true,
                stopGeneration: persistedStop.stopGeneration,
              });
              return;
            }
          }
        } catch {
          // Non-fatal if project temporarily unavailable during progress heartbeat
        }
      }
      const eventsRaw = Array.isArray(body.events) ? body.events : [];
      const normalizedEvents = eventsRaw.map((e) => {
        const rec = e && typeof e === 'object' ? (e as Record<string, unknown>) : {};
        return {
          type:
            typeof rec.type === 'string'
              ? rec.type
              : typeof rec.eventType === 'string'
                ? rec.eventType
                : '',
          ts: typeof rec.ts === 'string' ? rec.ts : undefined,
          payload:
            rec.payload && typeof rec.payload === 'object' && !Array.isArray(rec.payload)
              ? (rec.payload as Record<string, unknown>)
              : undefined,
        };
      });
      try {
        const recorded = recordWorkerJobProgress(hub.hubDb, {
          jobId: progJobId,
          workerId: boundWorker.id,
          principalId: principal.id,
          leaseId: progLeaseId,
          events: normalizedEvents,
        });
        writeJson(response, 200, recorded);
        return;
      } catch (progErr) {
        const progMsg = progErr instanceof Error ? progErr.message : String(progErr);
        if (progMsg.startsWith('WORKER_JOB_CANCELLED')) {
          const stopSt = getWorkerJobStopStatus(hub.hubDb, {
            jobId: progJobId,
            workerId: boundWorker.id,
            leaseId: progLeaseId,
          });
          writeJson(response, 409, {
            error: { code: 'CONFLICT', message: progMsg },
            cancelRequested: true,
            ...(stopSt.stopRequested
              ? { stopRequested: true, stopGeneration: stopSt.stopGeneration }
              : {}),
          });
          return;
        }
        throw progErr;
      }
    }

    if (pathname === '/api/worker/job/wip') {
      const jobId = String(body.jobId ?? '');
      const leaseId = String(body.leaseId ?? '');
      const baseCommit = typeof body.baseCommit === 'string' ? body.baseCommit.trim() : '';
      const headCommit = typeof body.headCommit === 'string' ? body.headCommit.trim() : '';
      if (!/^[0-9a-f]{40}$/iu.test(baseCommit) || !/^[0-9a-f]{40}$/iu.test(headCommit)) {
        writeJson(response, 400, {
          error: {
            code: 'BAD_REQUEST',
            message: 'WORKER_WIP_INVALID: WIP 上传必须提供合法的 baseCommit 与 headCommit OID。',
          },
        });
        return;
      }
      // Authorize principal, lease, write permission, frozen baseCommit, AND project repo/generation BEFORE writing bytes to disk!
      let wipJob: ReturnType<typeof assertWorkerWipUploadAuthorized>;
      try {
        wipJob = assertWorkerWipUploadAuthorized(hub.hubDb, {
          jobId,
          workerId: boundWorker.id,
          principalId: principal.id,
          leaseId,
          baseCommit,
          headCommit,
        });
        if (wipJob.payload.standaloneManual !== true) {
          assertRegisteredProjectRepoIdentity(hub.hubDb, wipJob.projectId, {
            requireInitializedDb: true,
          });
          if (wipJob.writebackAttemptGeneration == null) {
            throw new Error(
              'WRITEBACK_STALE_GENERATION: 项目绑定任务缺少冻结节点代次，拒绝上传 WIP 快照。',
            );
          }
          const wipProjApi = await hub.getProjectApi(wipJob.projectId);
          const nodeRow = wipProjApi.db
            .prepare('select attempt_generation from nodes where id = ? and run_id = ?')
            .get(wipJob.nodeId, wipJob.runId) as { attempt_generation: number } | undefined;
          if (!nodeRow || Number(nodeRow.attempt_generation) !== wipJob.writebackAttemptGeneration) {
            throw new Error(
              `WRITEBACK_STALE_GENERATION: 项目节点 '${wipJob.nodeId}' 代次已变化，拒绝上传过期 WIP 快照。`,
            );
          }
        }
      } catch (wipAuthErr) {
        const msg = wipAuthErr instanceof Error ? wipAuthErr.message : String(wipAuthErr);
        if (msg.startsWith('WRITEBACK_')) {
          const auditJob = getWorkerJob(hub.hubDb, jobId);
          appendHubAuditEvent(hub.hubDb, {
            type: 'hub.worker.writeback_rejected',
            principalId: principal.id,
            principalKind: 'worker',
            projectId: auditJob?.projectId ?? null,
            surface: 'worker',
            payload: {
              jobId,
              runId: auditJob?.runId ?? null,
              nodeId: auditJob?.nodeId ?? null,
              attempt: auditJob?.attempt ?? null,
              stage: 'wip_upload',
              reason: redactSecrets(msg).content.slice(0, 300),
            },
          });
        }
        throw wipAuthErr;
      }
      const b64 = typeof body.base64 === 'string' ? body.base64 : '';
      const rawBuf = Buffer.from(b64, 'base64');
      const stored = storeWorkerArtifactBytes({
        userHome: hub.userHome,
        jobId,
        filename: String(body.filename ?? 'wip.bundle'),
        content: rawBuf,
      });
      try {
        const artifact = recordWorkerWipArtifact(hub.hubDb, {
          jobId,
          workerId: boundWorker.id,
          principalId: principal.id,
          leaseId,
          filename: stored.filename,
          sha256: stored.sha256,
          sizeBytes: stored.sizeBytes,
          storagePath: stored.storagePath,
          baseCommit,
          headCommit,
        });
        writeJson(response, 200, { artifact });
      } catch (wipErr) {
        try {
          unlinkSync(stored.storagePath);
        } catch {
          // ignore
        }
        throw wipErr;
      }
      return;
    }

    if (pathname === '/api/worker/job/start') {
      const startJobId = String(body.jobId ?? '');
      const startLeaseId = String(body.leaseId ?? '');
      // Re-verify authoritative Project state, active reservation, ownership, epoch & handoff offer BEFORE starting lease!
      // Strictly uses `getInitializedProjectApi` (allowAutoInit: false) inside lifecycle lock (closes A-MF-11 / C-MF-03!)
      const preStartJob = getWorkerJob(hub.hubDb, startJobId);
      let startedJob: ReturnType<typeof startWorkerJobLease> | null = null;
      if (
        preStartJob &&
        preStartJob.status === 'leased' &&
        preStartJob.assignedWorkerId === boundWorker.id &&
        preStartJob.leaseId === startLeaseId &&
        preStartJob.payload.standaloneManual !== true
      ) {
        try {
          const pApi = await hub.getInitializedProjectApi(preStartJob.projectId);
          // Execute Project admission checks AND Hub startWorkerJobLease CAS inside the SAME Layer 1 lifecycle lock!
          const outcome = await withProjectLifecycleLock(pApi.projectRoot, async () => {
            const liveWsId = getProjectWorkspaceDbId(pApi.db);
            if (preStartJob.ownerWorkspaceDbId && preStartJob.ownerWorkspaceDbId !== liveWsId) {
              return { denyReason: 'WORKSPACE_MISMATCH' as const };
            }
            // R20-03: Before evaluating Run state or calling `startWorkerJobLease` (which can expire
            // an unstarted lease on CAS miss!), drain any pending `freeze_queued_jobs`/`unfreeze_queued_jobs`
            // outbox rows for this Run inside Layer 1 lock! If a pending `requeueTarget` outbox recovers this
            // unstarted leased job back to `queued` (or fails to flush and remains pending), NEVER let
            // `startWorkerJobLease` convert it into `interrupted / lease_expired` + `release_reservation`!
            const hasPendingFreezeOutboxForRun = (): boolean =>
              Boolean(
                pApi.db
                  .prepare(
                    `select 1 from orchestrator_post_commit_outbox
                     where run_id = ?
                       and action_kind in ('freeze_queued_jobs', 'unfreeze_queued_jobs')
                       and completed_at is null
                     limit 1`,
                  )
                  .get(preStartJob.runId),
              );
            if (hasPendingFreezeOutboxForRun()) {
              try {
                for (;;) {
                  const flushed = flushOrchestratorPostCommitOutbox(pApi.db, hub.hubDb, {
                    projectId: preStartJob.projectId,
                    systemActor: createOwnerLocalPrincipal(),
                    actionKinds: ['freeze_queued_jobs', 'unfreeze_queued_jobs'],
                    limit: 100,
                  });
                  if (flushed.processed === 0 || flushed.completed === 0) break;
                }
              } catch {
                // fall through to pending check below (fail-closed)
              }
              const liveHubJobAfterFlush = getWorkerJob(hub.hubDb, preStartJob.id);
              if (
                !liveHubJobAfterFlush ||
                liveHubJobAfterFlush.attempt !== preStartJob.attempt ||
                liveHubJobAfterFlush.status !== 'leased' ||
                liveHubJobAfterFlush.leaseId !== startLeaseId
              ) {
                if (liveHubJobAfterFlush && liveHubJobAfterFlush.status === 'queued') {
                  return { denyReason: 'RUN_PAUSED_REQUEUED' as const };
                }
              }
              if (hasPendingFreezeOutboxForRun()) {
                return { denyReason: 'REQUEUE_OUTBOX_PENDING' as const };
              }
            }
            const wfRow = pApi.db
              .prepare(
                `select status, pause_reason, user_pause_active, budget_stop_active, quarantine_reason,
                        budget_json, freeze_epoch, queue_freeze_since_at,
                        coalesce(run_execution_epoch, 1) as run_execution_epoch
                 from workflow_instances where id = ?`,
              )
              .get(preStartJob.runId) as
              | {
                  status: string;
                  pause_reason: string | null;
                  user_pause_active: number | null;
                  budget_stop_active: number | null;
                  quarantine_reason: string | null;
                  budget_json: string | null;
                  freeze_epoch: number | null;
                  queue_freeze_since_at: string | null;
                  run_execution_epoch: number;
                }
              | undefined;
            if (!wfRow) return { denyReason: 'RUN_NOT_FOUND' as const };
            if (wfRow.status === 'cancelled') return { denyReason: 'RUN_CANCELLED' as const };
            if (wfRow.status === 'passed' || wfRow.status === 'failed') return { denyReason: 'RUN_TERMINAL' as const };
            if (wfRow.quarantine_reason !== null) return { denyReason: 'RUN_QUARANTINED' as const };
            if (wfRow.budget_stop_active === 1) return { denyReason: 'RUN_BUDGET_EXCEEDED' as const };
            // R15-01 / R16-01 / R17-01 / R19-03: Re-verify blocking facts AND establish authoritative Project
            // freeze cycle + durable requeue outbox inside ONE SINGLE committed Project IMMEDIATE transaction
            // BEFORE calling Hub `requeueUnstartedLeasedJobForQuestionInTx`! If a concurrent `approveCheckpoint`
            // already cleared the blocker before the TX acquired SQLite write lock, NEVER stamp a phantom freeze!
            const nowStartQIso = new Date().toISOString();
            const tryAnchorStartRequeueIfStillBlocked = (
              expectedReason: 'question' | 'recoverable_pause',
            ):
              | {
                  stillBlocked: true;
                  freezeEpoch: number;
                  frozenAtIso: string;
                  reblockAtIso: string;
                  outboxDedupKey: string;
                  hasActiveProjectReservation: boolean;
                }
              | { stillBlocked: false } => {
              return pApi.db
                .transaction(() => {
                  const fresh = pApi.db
                    .prepare(
                      `select status, pause_reason, user_pause_active, freeze_epoch, queue_freeze_since_at
                       from workflow_instances where id = ?`,
                    )
                    .get(preStartJob.runId) as
                    | {
                        status: string;
                        pause_reason: string | null;
                        user_pause_active: number | null;
                        freeze_epoch: number | null;
                        queue_freeze_since_at: string | null;
                      }
                    | undefined;
                  if (!fresh) return { stillBlocked: false as const };
                  const liveOpenQ = Boolean(
                    pApi.db
                      .prepare(
                        `select 1 from run_questions
                         where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
                         limit 1`,
                      )
                      .get(preStartJob.runId, nowStartQIso),
                  );
                  const liveSiblingCp = Boolean(
                    pApi.db
                      .prepare(
                        `select 1 from nodes
                         where run_id = ? and id != ? and status = 'paused' and pause_reason = 'confirm_checkpoint'
                         limit 1`,
                      )
                      .get(preStartJob.runId, preStartJob.nodeId),
                  );
                  const liveAllowHandoff =
                    !liveSiblingCp &&
                    preStartJob.jobKind === 'handoff_claim' &&
                    fresh.status === 'paused' &&
                    fresh.pause_reason === 'awaiting_external' &&
                    Number(fresh.user_pause_active ?? 0) !== 1;
                  const liveBlockedByQuestion =
                    liveOpenQ || fresh.pause_reason === 'awaiting_human_answer';
                  const liveBlockedByPause =
                    liveSiblingCp ||
                    (!liveAllowHandoff &&
                      (Number(fresh.user_pause_active ?? 0) === 1 ||
                        (preStartJob.managedBy === 'engine' && fresh.status !== 'running') ||
                        (fresh.status === 'paused' && Boolean(fresh.queue_freeze_since_at))));
                  const stillBlocked =
                    expectedReason === 'question'
                      ? liveBlockedByQuestion
                      : liveBlockedByPause || liveBlockedByQuestion;
                  if (!stillBlocked) {
                    return { stillBlocked: false as const };
                  }
                  const expectedResIdInTx = `wres:${preStartJob.id}:a${preStartJob.attempt}:inv1`;
                  const hasActiveProjectReservation = Boolean(
                    pApi.db
                      .prepare('select 1 from run_budget_reservations where id = ? and run_id = ? limit 1')
                      .get(expectedResIdInTx, preStartJob.runId),
                  );
                  let freezeEpoch: number;
                  let frozenAtIso: string;
                  if (fresh.queue_freeze_since_at && Number(fresh.freeze_epoch ?? 0) > 0) {
                    freezeEpoch = Number(fresh.freeze_epoch);
                    frozenAtIso = fresh.queue_freeze_since_at;
                  } else {
                    freezeEpoch = Math.max(1, Number(fresh.freeze_epoch ?? wfRow.freeze_epoch ?? 0) + 1);
                    frozenAtIso = fresh.queue_freeze_since_at ?? nowStartQIso;
                    pApi.db
                      .prepare(
                        `update workflow_instances
                         set freeze_epoch = ?,
                             queue_freeze_since_at = coalesce(queue_freeze_since_at, ?),
                             updated_at = ?
                         where id = ?`,
                      )
                      .run(freezeEpoch, frozenAtIso, nowStartQIso, preStartJob.runId);
                  }
                  const outboxDedupKey = `freeze:${preStartJob.runId}:start_requeue:${preStartJob.id}:a${preStartJob.attempt}:l${startLeaseId}:ep${freezeEpoch}`;
                  enqueueOrchestratorOutboxInTx(pApi.db, {
                    dedupKey: outboxDedupKey,
                    commandId: `start_requeue_${preStartJob.id}_a${preStartJob.attempt}`,
                    runId: preStartJob.runId,
                    actionKind: 'freeze_queued_jobs',
                    payload: {
                      freezeEpoch,
                      frozenAtIso,
                      reblockAtIso: nowStartQIso,
                      requeueTarget: {
                        jobId: preStartJob.id,
                        attempt: preStartJob.attempt,
                        leaseId: startLeaseId,
                        workerId: boundWorker.id,
                        hasActiveProjectReservation,
                      },
                    },
                    nowIso: nowStartQIso,
                  });
                  return {
                    stillBlocked: true as const,
                    freezeEpoch,
                    frozenAtIso,
                    reblockAtIso: nowStartQIso,
                    outboxDedupKey,
                    hasActiveProjectReservation,
                  };
                })
                .immediate();
            };
            const executeStartRequeueAndConfirm = (
              cycle: { freezeEpoch: number; frozenAtIso: string; reblockAtIso: string; outboxDedupKey: string },
              hasActiveProjectReservation: boolean,
            ): boolean => {
              let confirmed = false;
              try {
                const reblockCandidatesIso = collectFreezeEpochReblockCandidates(
                  pApi.db,
                  preStartJob.runId,
                  cycle.freezeEpoch,
                  cycle.reblockAtIso,
                );
                const reqRes = requeueUnstartedLeasedJobForQuestionInTx(hub.hubDb, {
                  jobId: preStartJob.id,
                  attempt: preStartJob.attempt,
                  leaseId: startLeaseId,
                  workerId: boundWorker.id,
                  freezeEpoch: cycle.freezeEpoch,
                  hasActiveProjectReservation,
                  frozenAtIso: cycle.frozenAtIso,
                  reblockAtIso: cycle.reblockAtIso,
                  reblockCandidatesIso,
                });
                if (reqRes.requeued) {
                  confirmed = true;
                } else {
                  const postJob = hub.hubDb
                    .prepare('select status, queue_ttl_remaining_ms from hub_worker_jobs where id = ? and attempt = ?')
                    .get(preStartJob.id, preStartJob.attempt) as
                    | { status: string; queue_ttl_remaining_ms: number | null }
                    | undefined;
                  confirmed = Boolean(
                    postJob && postJob.status === 'queued' && postJob.queue_ttl_remaining_ms !== null,
                  );
                }
              } catch (reqErr) {
                const errIso = new Date().toISOString();
                const errText = (reqErr instanceof Error ? reqErr.message : String(reqErr)).slice(0, 500);
                try {
                  pApi.db
                    .prepare(
                      `update orchestrator_post_commit_outbox
                       set attempts = attempts + 1, last_error = ?, updated_at = ?
                       where dedup_key = ? and completed_at is null`,
                    )
                    .run(errText, errIso, cycle.outboxDedupKey);
                } catch {
                  // ignore secondary update error
                }
                confirmed = false;
              }
              if (confirmed) {
                const doneIso = new Date().toISOString();
                pApi.db
                  .prepare(
                    `update orchestrator_post_commit_outbox
                     set completed_at = coalesce(completed_at, ?), attempts = attempts + 1, last_error = null, updated_at = ?
                     where dedup_key = ? and completed_at is null`,
                  )
                  .run(doneIso, doneIso, cycle.outboxDedupKey);
              }
              return confirmed;
            };
            // M4-G2 (MF-10 / R17-01 / R18-02 / R21-S3): Detect open unexpired human question inside the SAME project lifecycle lock
            // and atomically requeue & freeze the unstarted leased job BEFORE releasing the lock!
            const openQStart = pApi.db
              .prepare(
                `select id from run_questions
                 where run_id = ? and status = 'open' and (expires_at is null or expires_at > ?)
                 limit 1`,
              )
              .get(preStartJob.runId, nowStartQIso);
            if (openQStart || wfRow.pause_reason === 'awaiting_human_answer') {
              const cycleQ = tryAnchorStartRequeueIfStillBlocked('question');
              if (cycleQ.stillBlocked) {
                const reqConfirmed = executeStartRequeueAndConfirm(cycleQ, cycleQ.hasActiveProjectReservation);
                return {
                  denyReason: reqConfirmed
                    ? ('RUN_AWAITING_HUMAN_ANSWER' as const)
                    : ('REQUEUE_OUTBOX_PENDING' as const),
                };
              }
            }
            // R15-03 / R17-01 / R18-02 / R18-03 / R19-03 / R21-S3: Unify `/start` with `/poll` on recoverable pauses (including
            // sibling `confirm_checkpoint`, sibling `awaiting_external`, `user_pause_active`, or any active freeze
            // cycle for non-`handoff_claim` jobs): re-verify inside IMMEDIATE TX BEFORE anchoring freeze & requeuing!
            const hasSiblingConfirmCheckpointStart = Boolean(
              pApi.db
                .prepare(
                  `select 1 from nodes
                   where run_id = ? and id != ? and status = 'paused' and pause_reason = 'confirm_checkpoint'
                   limit 1`,
                )
                .get(preStartJob.runId, preStartJob.nodeId),
            );
            const allowHandoffClaimOnExternalStart =
              !hasSiblingConfirmCheckpointStart &&
              preStartJob.jobKind === 'handoff_claim' &&
              wfRow.status === 'paused' &&
              wfRow.pause_reason === 'awaiting_external' &&
              Number(wfRow.user_pause_active ?? 0) !== 1;
            const blockedByRecoverablePauseStart =
              hasSiblingConfirmCheckpointStart ||
              (!allowHandoffClaimOnExternalStart &&
                (wfRow.user_pause_active === 1 ||
                  (preStartJob.managedBy === 'engine' && wfRow.status !== 'running') ||
                  (wfRow.status === 'paused' && Boolean(wfRow.queue_freeze_since_at))));
            if (blockedByRecoverablePauseStart) {
              const cycleP = tryAnchorStartRequeueIfStillBlocked('recoverable_pause');
              if (cycleP.stillBlocked) {
                const reqConfirmed = executeStartRequeueAndConfirm(cycleP, cycleP.hasActiveProjectReservation);
                return {
                  denyReason: reqConfirmed
                    ? ('RUN_PAUSED_REQUEUED' as const)
                    : ('REQUEUE_OUTBOX_PENDING' as const),
                };
              }
            }
            if (
              preStartJob.managedBy === 'engine' &&
              preStartJob.expectedRunExecutionEpoch !== null &&
              Number(wfRow.run_execution_epoch) !== preStartJob.expectedRunExecutionEpoch
            ) {
              return { denyReason: 'RUN_EXECUTION_EPOCH_STALE' as const };
            }
            const nodeRow = pApi.db
              .prepare(
                `select id, status, attempt_generation, pending_writeback_job_id,
                        active_owner_kind, active_owner_id, active_worker_job_id, active_worker_attempt
                 from nodes where id = ? and run_id = ?`,
              )
              .get(preStartJob.nodeId, preStartJob.runId) as
              | {
                  id: string;
                  status: string;
                  attempt_generation: number;
                  pending_writeback_job_id: string | null;
                  active_owner_kind: string | null;
                  active_owner_id: string | null;
                  active_worker_job_id: string | null;
                  active_worker_attempt: number | null;
                }
              | undefined;
            if (!nodeRow) return { denyReason: 'NODE_NOT_FOUND' as const };
            if (nodeRow.status === 'passed' || nodeRow.status === 'skipped' || nodeRow.status === 'failed') {
              return { denyReason: 'NODE_TERMINAL' as const };
            }
            if (nodeRow.pending_writeback_job_id !== null) return { denyReason: 'WRITEBACK_LOCK_CONFLICT' as const };
            if (
              preStartJob.writebackAttemptGeneration != null &&
              Number(nodeRow.attempt_generation) !== preStartJob.writebackAttemptGeneration
            ) {
              return { denyReason: 'WRITEBACK_STALE_GENERATION' as const };
            }
            if (
              preStartJob.managedBy === 'engine' &&
              (nodeRow.active_owner_kind !== 'remote_engine' ||
                nodeRow.active_worker_job_id !== preStartJob.id ||
                nodeRow.active_worker_attempt !== preStartJob.attempt)
            ) {
              return { denyReason: 'NODE_OWNERSHIP_CONFLICT' as const };
            }
            if (
              preStartJob.managedBy === 'manual' &&
              preStartJob.jobKind === 'node_exec' &&
              !(nodeRow.active_owner_kind === 'manual_worker' && nodeRow.active_owner_id === preStartJob.id)
            ) {
              return { denyReason: 'NODE_OWNERSHIP_CONFLICT' as const };
            }
            // Enforce Run-level maxHubConcurrency & bidirectional merge/in-place exclusivity inside lifecycle lock! (MF-08)
            const maxConcStart = Math.max(1, getHubSettings(hub.hubDb).maxHubConcurrency ?? 1);
            const selfNodeExec = pApi.db
              .prepare('select workspace, is_merge_node from nodes where id = ? and run_id = ?')
              .get(preStartJob.nodeId, preStartJob.runId) as
              | { workspace: string | null; is_merge_node: number | null }
              | undefined;
            const otherActiveNodesStart = pApi.db
              .prepare(
                `select id, workspace, is_merge_node from nodes
                 where run_id = ? and id != ?
                   and (
                     status = 'running'
                     or active_owner_kind in ('local_engine', 'remote_engine', 'external_handoff', 'manual_worker')
                     or active_worker_job_id is not null
                   )`,
              )
              .all(preStartJob.runId, preStartJob.nodeId) as Array<{
              id: string;
              workspace: string | null;
              is_merge_node: number | null;
            }>;
            const selfIsExclStart =
              Number(selfNodeExec?.is_merge_node ?? 0) === 1 || selfNodeExec?.workspace === 'in-place';
            const otherHasExclStart = otherActiveNodesStart.some(
              (n) => Number(n.is_merge_node ?? 0) === 1 || n.workspace === 'in-place',
            );
            if ((selfIsExclStart && otherActiveNodesStart.length > 0) || otherHasExclStart) {
              return { denyReason: 'RUN_EXCLUSIVE_EXECUTION_CONFLICT' as const };
            }
            const activeOtherRemoteSlots = Number(
              (
                hub.hubDb
                  .prepare(
                    `select count(*) as cnt from hub_worker_jobs
                     where project_id = ? and run_id = ? and status in ('leased', 'running') and id != ?`,
                  )
                  .get(preStartJob.projectId, preStartJob.runId, preStartJob.id) as { cnt: number } | undefined
              )?.cnt ?? 0,
            );
            const occupiedOtherSlotsStart = Math.max(otherActiveNodesStart.length, activeOtherRemoteSlots);
            if (occupiedOtherSlotsStart >= maxConcStart) {
              return { denyReason: 'RUN_CONCURRENCY_LIMIT_REACHED' as const };
            }
            const runHasBudget = wfRow.budget_json !== null;
            const expectedResId = `wres:${preStartJob.id}:a${preStartJob.attempt}:inv1`;
            const resRow = pApi.db
              .prepare(
                `select id, kind, worker_job_id, worker_attempt, invocation_id
                 from run_budget_reservations
                 where id = ? and run_id = ?`,
              )
              .get(expectedResId, preStartJob.runId) as
              | {
                  id: string;
                  kind: string;
                  worker_job_id: string | null;
                  worker_attempt: number | null;
                  invocation_id: string | null;
                }
              | undefined;
            if (runHasBudget || preStartJob.budgetReservationState >= 1) {
              if (
                !resRow ||
                resRow.kind !== 'worker_job' ||
                resRow.worker_job_id !== preStartJob.id ||
                Number(resRow.worker_attempt) !== preStartJob.attempt ||
                resRow.invocation_id !== 'inv1'
              ) {
                return { denyReason: 'MISSING_BUDGET_RESERVATION' as const };
              }
            }
            if (preStartJob.jobKind === 'handoff_claim') {
              if (!preStartJob.requestId) return { denyReason: 'HANDOFF_JOB_INVALID' as const };
              try {
                assertHandoffOfferEligibleInTx(pApi.db, {
                  runId: preStartJob.runId,
                  nodeId: preStartJob.nodeId,
                  requestId: preStartJob.requestId,
                  attemptGeneration: preStartJob.writebackAttemptGeneration ?? Number(nodeRow.attempt_generation),
                  handoffToken: preStartJob.internalHandoffToken,
                  jobId: preStartJob.id,
                  nowIso: new Date().toISOString(),
                });
              } catch {
                return { denyReason: 'HANDOFF_OFFER_EXPIRED_OR_INVALID' as const };
              }
            }
            try {
              const started = startWorkerJobLease(hub.hubDb, {
                jobId: startJobId,
                workerId: boundWorker.id,
                principalId: principal.id,
                leaseId: startLeaseId,
                requireBudgetReservation: runHasBudget,
                shouldSkipUnstartedLeaseExpiry: () => hasPendingFreezeOutboxForRun(),
              });
              if (preStartJob.managedBy === 'engine') {
                // Transition Project node status pending -> running atomically inside lifecycle lock! (C5-MF-10)
                pApi.db
                  .prepare(
                    `update nodes set status = 'running', updated_at = ?
                     where id = ? and run_id = ? and active_owner_kind = 'remote_engine'
                       and active_worker_job_id = ? and active_worker_attempt = ? and status = 'pending'`,
                  )
                  .run(
                    new Date().toISOString(),
                    preStartJob.nodeId,
                    preStartJob.runId,
                    preStartJob.id,
                    preStartJob.attempt,
                  );
              }
              return { denyReason: null, started };
            } catch (startErr) {
              if (startErr instanceof TekonDomainError && startErr.code === 'WORKER_PROTOCOL_INCOMPATIBLE') {
                transitionInFlightJob(hub.hubDb, {
                  jobId: preStartJob.id,
                  expectedAttempt: preStartJob.attempt,
                  expectedLeaseId: startLeaseId,
                  expectedWorkerId: boundWorker.id,
                  to: 'needs_worker_attention',
                  attentionReason: 'policy_denied',
                  errorMessage: startErr.message,
                });
              }
              throw startErr;
            }
          });
          if (outcome.denyReason) {
            const denyReason = outcome.denyReason;
            if (denyReason === 'REQUEUE_OUTBOX_PENDING') {
              writeJson(response, 503, {
                error: {
                  code: denyReason,
                  message:
                    'REQUEUE_OUTBOX_PENDING: 任务存在尚未完成投递的冻结/退租出箱，已保留未启动租约等待补偿重试。',
                },
              });
              return;
            }
            if (denyReason === 'RUN_AWAITING_HUMAN_ANSWER' || denyReason === 'RUN_PAUSED_REQUEUED') {
              writeJson(response, 409, {
                error: {
                  code: denyReason,
                  message:
                    denyReason === 'RUN_AWAITING_HUMAN_ANSWER'
                      ? 'RUN_AWAITING_HUMAN_ANSWER: 任务存在未回答的人类提问，已安全回退排队并冻结等待恢复。'
                      : 'RUN_PAUSED_REQUEUED: 任务当前处于可恢复暂停冻结态，已安全回退排队并冻结等待恢复。',
                },
              });
              return;
            }
            const attentionReason =
              denyReason === 'RUN_CANCELLED'
                ? null
                : denyReason === 'RUN_BUDGET_EXCEEDED'
                  ? 'budget_exceeded'
                  : denyReason === 'RUN_QUARANTINED'
                    ? 'run_quarantined'
                    : denyReason === 'MISSING_BUDGET_RESERVATION'
                      ? 'missing_budget_reservation'
                      : 'policy_denied';
            transitionInFlightJob(hub.hubDb, {
              jobId: preStartJob.id,
              expectedAttempt: preStartJob.attempt,
              expectedLeaseId: startLeaseId,
              expectedWorkerId: boundWorker.id,
              to: denyReason === 'RUN_CANCELLED' ? 'cancelled' : 'needs_worker_attention',
              attentionReason,
              errorMessage: `${denyReason}: 启动前复核项目状态未通过，已中止启动并释放未启动租约。`,
            });
            if (preStartJob.managedBy === 'manual' && preStartJob.jobKind === 'node_exec') {
              try {
                await withProjectLifecycleLock(pApi.projectRoot, async () => {
                  pApi.db
                    .prepare(
                      `update nodes set active_owner_kind = null, active_owner_id = null, updated_at = ?
                       where id = ? and run_id = ? and active_owner_kind = 'manual_worker' and active_owner_id = ?`,
                    )
                    .run(new Date().toISOString(), preStartJob.nodeId, preStartJob.runId, preStartJob.id);
                });
              } catch {
                // non-fatal
              }
            }
            writeJson(response, 409, {
              error: { code: 'CONFLICT', message: `${denyReason}: 运行当前不允许启动远端执行。` },
              cancelRequested: denyReason === 'RUN_CANCELLED' || denyReason === 'RUN_BUDGET_EXCEEDED',
            });
            return;
          }
          startedJob = outcome.started ?? null;
        } catch (preErr) {
          if (preErr instanceof TekonDomainError) throw preErr;
          if (
            preErr instanceof Error &&
            (preErr.message.startsWith('WORKER_') || preErr.message.startsWith('FORBIDDEN:'))
          ) {
            throw preErr;
          }
          writeJson(response, 503, {
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: `PROJECT_STATE_UNAVAILABLE: 启动前无法核验项目状态 (${preErr instanceof Error ? preErr.message : String(preErr)})。`,
            },
          });
          return;
        }
      }
      let job: ReturnType<typeof startWorkerJobLease>;
      if (startedJob) {
        job = startedJob;
      } else {
        try {
          job = startWorkerJobLease(hub.hubDb, {
            jobId: startJobId,
            workerId: boundWorker.id,
            principalId: principal.id,
            leaseId: startLeaseId,
          });
        } catch (startErr) {
          if (startErr instanceof TekonDomainError && startErr.code === 'WORKER_PROTOCOL_INCOMPATIBLE') {
            const staleStandalone = getWorkerJob(hub.hubDb, startJobId);
            if (staleStandalone) {
              transitionInFlightJob(hub.hubDb, {
                jobId: startJobId,
                expectedAttempt: staleStandalone.attempt,
                expectedLeaseId: startLeaseId,
                expectedWorkerId: boundWorker.id,
                to: 'needs_worker_attention',
                attentionReason: 'policy_denied',
                errorMessage: startErr.message,
              });
            }
          }
          throw startErr;
        }
      }
      writeJson(response, 200, {
        job: toPublicWorkerJobView(job),
        leaseExpiresAt: job.leaseExpiresAt,
        executionToken: job.activeExecutionToken,
      });
      return;
    }

    if (pathname === '/api/worker/job/renew') {
      const renewJobId = String(body.jobId ?? '');
      const renewLeaseId = String(body.leaseId ?? '');
      // Check live Project budget_stop_active before renewing so delayed cascade stops workers immediately (closes A-MF-15 / C-MF-06!)
      const preRenewJob = getWorkerJob(hub.hubDb, renewJobId);
      if (
        preRenewJob &&
        preRenewJob.status === 'running' &&
        preRenewJob.assignedWorkerId === boundWorker.id &&
        preRenewJob.leaseId === renewLeaseId &&
        preRenewJob.payload.standaloneManual !== true
      ) {
        try {
          const pApi = await hub.getInitializedProjectApi(preRenewJob.projectId);
          const wfStop = pApi.db
            .prepare('select budget_stop_active, budget_stop_generation from workflow_instances where id = ?')
            .get(preRenewJob.runId) as
            | { budget_stop_active: number | null; budget_stop_generation: number | null }
            | undefined;
          if (wfStop && Number(wfStop.budget_stop_active ?? 0) === 1 && Number(wfStop.budget_stop_generation ?? 0) >= 1) {
            const stopGen = Number(wfStop.budget_stop_generation);
            let liveWsId: string | undefined;
            try {
              liveWsId = getProjectWorkspaceDbId(pApi.db);
            } catch {
              liveWsId = undefined;
            }
            cancelWorkerJobsForRun(hub.hubDb, {
              projectId: preRenewJob.projectId,
              runId: preRenewJob.runId,
              actor: createOwnerLocalPrincipal(),
              reason: 'RUN_BUDGET_STOPPED: 项目预算已熔断，停止远端执行。',
              cancelSource: 'budget',
              stopGeneration: stopGen,
              workspaceDbId: liveWsId,
            });
            const persistedStop = getWorkerJobStopStatus(hub.hubDb, {
              jobId: preRenewJob.id,
              workerId: boundWorker.id,
              leaseId: renewLeaseId,
              attempt: preRenewJob.attempt,
            });
            if (persistedStop.stopRequested && persistedStop.stopGeneration !== null) {
              writeJson(response, 409, {
                error: {
                  code: 'CONFLICT',
                  message: 'WORKER_JOB_BUDGET_STOPPED: 关联 Run 已触发预算停止，请立即中止并上报 /stop-ack。',
                },
                cancelRequested: true,
                stopRequested: true,
                stopGeneration: persistedStop.stopGeneration,
              });
              return;
            }
          }
        } catch {
          // Non-fatal if project temporarily unreachable; Hub-side check still runs below
        }
      }
      const renewed = renewWorkerJobLeaseWithStopCheck(hub.hubDb, {
        jobId: renewJobId,
        workerId: boundWorker.id,
        principalId: principal.id,
        leaseId: renewLeaseId,
      });
      if (renewed.stopRequested && renewed.job.status === 'cancelled') {
        writeJson(response, 409, {
          error: {
            code: 'CONFLICT',
            message: 'WORKER_JOB_CANCELLED: 关联 Run 已触发预算停止，请立即中止并上报 /stop-ack。',
          },
          cancelRequested: true,
          stopRequested: true,
          stopGeneration: renewed.stopGeneration,
        });
        return;
      }
      writeJson(response, 200, {
        job: toPublicWorkerJobView(renewed.job),
        leaseExpiresAt: renewed.job.leaseExpiresAt,
        stopRequested: renewed.stopRequested,
        stopGeneration: renewed.stopGeneration,
      });
      return;
    }

    if (pathname === '/api/worker/job/stop-ack') {
      const jobId = String(body.jobId ?? '');
      const leaseId = String(body.leaseId ?? '');
      const rawAttempt = body.attempt;
      const attempt =
        rawAttempt !== undefined && rawAttempt !== null
          ? typeof rawAttempt === 'number'
            ? rawAttempt
            : NaN
          : undefined;
      const stopGeneration = typeof body.stopGeneration === 'number' ? body.stopGeneration : NaN;
      // Strictly require boolean physicalExitVerified (NEVER coerce string "false" to true! Closes C-MF-07!)
      if (typeof body.physicalExitVerified !== 'boolean') {
        writeJson(response, 400, {
          error: {
            code: 'BAD_REQUEST',
            message: 'INVALID_PHYSICAL_EXIT_VERIFIED: physicalExitVerified 必须为布尔值。',
          },
        });
        return;
      }
      if (!Number.isInteger(stopGeneration) || stopGeneration < 1) {
        writeJson(response, 400, {
          error: { code: 'BAD_REQUEST', message: 'INVALID_STOP_GENERATION: stopGeneration 必须为正整数。' },
        });
        return;
      }
      if (attempt !== undefined && (!Number.isInteger(attempt) || attempt < 1)) {
        writeJson(response, 400, {
          error: { code: 'BAD_REQUEST', message: 'INVALID_ATTEMPT: attempt 必须为正整数。' },
        });
        return;
      }
      // Verify COMPLETE Hub stop identity (job + lease + stopGeneration + executionToken) BEFORE opening Project DB (closes C-MF-08!)
      const existingJob = getWorkerJob(hub.hubDb, jobId);
      if (!existingJob) {
        writeJson(response, 404, {
          error: { code: 'NOT_FOUND', message: `WORKER_JOB_NOT_FOUND: 找不到任务 '${jobId}'。` },
        });
        return;
      }
      const stopStatusPre = getWorkerJobStopStatus(hub.hubDb, {
        jobId,
        workerId: boundWorker.id,
        leaseId,
        ...(attempt !== undefined ? { attempt } : {}),
      });
      if (!stopStatusPre.found || stopStatusPre.attempt === null) {
        writeJson(response, 403, {
          error: { code: 'FORBIDDEN', message: 'WORKER_LEASE_MISMATCH: 任务租约不属于当前认证 Worker。' },
        });
        return;
      }
      const preAttemptRow = readWorkerJobAttempt(hub.hubDb, jobId, stopStatusPre.attempt);
      const isLegacyAckLease =
        preAttemptRow !== null &&
        preAttemptRow.legacy_pre_upgrade_lease_id !== null &&
        preAttemptRow.legacy_pre_upgrade_lease_id === leaseId;
      if (attempt === undefined && !isLegacyAckLease) {
        writeJson(response, 400, {
          error: {
            code: 'BAD_REQUEST',
            message: 'INVALID_ATTEMPT: 新协议租约提交 stop-ack 必须显式传入正整数 attempt。',
          },
        });
        return;
      }
      if (
        stopStatusPre.stopGeneration === null ||
        stopStatusPre.stopGeneration !== stopGeneration
      ) {
        writeJson(response, 409, {
          error: {
            code: 'CONFLICT',
            message: `STALE_STOP_GENERATION: 停止代次不匹配（期望 ${stopStatusPre.stopGeneration ?? 'null'}，收到 ${stopGeneration}）。`,
          },
        });
        return;
      }
      if (preAttemptRow && preAttemptRow.executed === 1) {
        verifyWorkerJobExecutionToken(hub.hubDb, {
          jobId,
          attempt: stopStatusPre.attempt,
          leaseId,
          executionToken:
            typeof body.executionToken === 'string' ? body.executionToken : null,
          required: true,
        });
      }
      const usageObj =
        body.usage && typeof body.usage === 'object' && !Array.isArray(body.usage)
          ? (body.usage as {
              inputTokens?: number | null;
              outputTokens?: number | null;
              cachedTokens?: number | null;
              cacheWriteTokens?: number | null;
              costUsd?: number | null;
              driver?: string | null;
              model?: string | null;
            })
          : undefined;
      let ackRes: ReturnType<typeof handleWorkerJobStopAckLocked>;
      if (existingJob.payload.standaloneManual !== true) {
        let pApi: Awaited<ReturnType<typeof hub.getInitializedProjectApi>>;
        try {
          pApi = await hub.getInitializedProjectApi(existingJob.projectId);
        } catch (projErr) {
          writeJson(response, 503, {
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: `PROJECT_UNAVAILABLE: 停止确认时无法连接已初始化项目库 (${projErr instanceof Error ? projErr.message : String(projErr)})，请重试。`,
            },
          });
          return;
        }
        // Run workspace verification + handleWorkerJobStopAckLocked atomically INSIDE Layer 1 lifecycle lock!
        ackRes = await withProjectLifecycleLock(pApi.projectRoot, async () => {
          const liveWsId = getProjectWorkspaceDbId(pApi.db);
          const expectedWsId = existingJob.ownerWorkspaceDbId ?? existingJob.workspaceDbId;
          if (!expectedWsId && !existingJob.legacyMigrated) {
            throw new TekonDomainError(
              'WORKSPACE_OWNERSHIP_MISSING',
              'WORKSPACE_OWNERSHIP_MISSING: 项目绑定任务缺失工作区归属身份，拒绝停止确认结算。',
              409,
            );
          }
          if (expectedWsId && liveWsId !== expectedWsId) {
            throw new TekonDomainError(
              'WORKSPACE_MISMATCH',
              `WORKSPACE_MISMATCH: 项目工作区身份不匹配（期望 ${expectedWsId}，当前 ${liveWsId}）。`,
              409,
            );
          }
          return handleWorkerJobStopAckLocked(hub.hubDb, pApi.db, {
            jobId,
            attempt: stopStatusPre.attempt!,
            workerId: boundWorker.id,
            leaseId,
            stopGeneration,
            executionToken:
              typeof body.executionToken === 'string' ? body.executionToken : null,
            physicalExitVerified: body.physicalExitVerified === true,
            usageUnverifiable: body.usageUnverifiable === true,
            usage: usageObj,
          });
        });
      } else {
        ackRes = handleWorkerJobStopAckLocked(hub.hubDb, null, {
          jobId,
          attempt: stopStatusPre.attempt,
          workerId: boundWorker.id,
          leaseId,
          stopGeneration,
          executionToken:
            typeof body.executionToken === 'string' ? body.executionToken : null,
          physicalExitVerified: body.physicalExitVerified,
          usageUnverifiable: body.usageUnverifiable === true,
          usage: usageObj,
        });
      }
      if (existingJob.managedBy === 'engine') {
        await hub.notifyRunWorkerJobEvent(existingJob.projectId, existingJob.runId);
      }
      writeJson(response, 200, ackRes);
      return;
    }

    // P0-06: Authenticated cross-device Git Bundle transfer bound to an active running Worker lease
    // AND Hub-authoritative `hasGitBundle === true` authorization!
    if (pathname === '/api/worker/job/bundle') {
      const jobId = String(body.jobId ?? '');
      const leaseId = String(body.leaseId ?? '');
      const job = assertWorkerJobRunningLease(hub.hubDb, {
        jobId,
        workerId: boundWorker.id,
        principalId: principal.id,
        leaseId,
      });
      if (job.payload.hasGitBundle !== true) {
        writeJson(response, 403, {
          error: { code: 'FORBIDDEN', message: 'FORBIDDEN: 当前任务未授权拉取项目 Git 代码快照。' },
        });
        return;
      }
      let verifiedRepoPath: string;
      try {
        verifiedRepoPath = assertRegisteredProjectRepoIdentity(hub.hubDb, job.projectId).repoPath;
      } catch (repoErr) {
        const msg = repoErr instanceof Error ? repoErr.message : String(repoErr);
        const status = msg.startsWith('PROJECT_NOT_FOUND') ? 404 : 409;
        writeJson(response, status, {
          error: { code: status === 404 ? 'NOT_FOUND' : 'CONFLICT', message: msg },
        });
        return;
      }
      const ref =
        typeof job.payload.sourceCommit === 'string' && job.payload.sourceCommit.trim()
          ? job.payload.sourceCommit.trim()
          : 'HEAD';
      const tmpDir = mkdtempSync(join(tmpdir(), 'tekon-hub-bundle-'));
      try {
        const outBundle = join(tmpDir, 'context.bundle');
        const created = createGitBundleForRef({
          repoPath: verifiedRepoPath,
          ref,
          outBundlePath: outBundle,
        });
        const bundleBytes = readFileSync(created.bundlePath);
        writeJson(response, 200, {
          bundle: {
            sha256: created.sha256,
            sizeBytes: created.sizeBytes,
            headCommit: created.headCommit,
            base64: bundleBytes.toString('base64'),
          },
        });
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
      return;
    }

    if (pathname === '/api/worker/job/artifact') {
      const jobId = String(body.jobId ?? '');
      const leaseId = String(body.leaseId ?? '');
      // Preliminary lease check BEFORE allocating disk space
      const job = assertWorkerJobRunningLease(hub.hubDb, {
        jobId,
        workerId: boundWorker.id,
        principalId: principal.id,
        leaseId,
      });
      const b64 = typeof body.base64 === 'string' ? body.base64 : '';
      const rawBuf = Buffer.from(b64, 'base64');
      const stored = storeWorkerArtifactBytes({
        userHome: hub.userHome,
        jobId: job.id,
        filename: String(body.filename ?? 'artifact.bin'),
        content: rawBuf,
      });
      const kind =
        body.kind === 'git_bundle' || body.kind === 'output_doc' ? body.kind : 'evidence';
      try {
        // P1-03 + P1-11: Atomically re-verify active running lease, enforce artifact budgets,
        // insert DB record, and append hash-chain audit event inside ONE IMMEDIATE transaction!
        const artifact = recordWorkerArtifact(hub.hubDb, {
          jobId: job.id,
          workerId: boundWorker.id,
          principalId: principal.id,
          leaseId,
          projectId: job.projectId,
          attempt: job.attempt,
          kind,
          filename: stored.filename,
          mimeType:
            typeof body.mimeType === 'string' && body.mimeType.trim()
              ? body.mimeType.trim().slice(0, 120)
              : 'application/octet-stream',
          sha256: stored.sha256,
          sizeBytes: stored.sizeBytes,
          storagePath: stored.storagePath,
        });
        writeJson(response, 200, { artifact });
      } catch (recordErr) {
        // Clean up unregistered orphan file on transactional lease/budget failure!
        try {
          unlinkSync(stored.storagePath);
        } catch {
          // ignore
        }
        throw recordErr;
      }
      return;
    }

    if (pathname === '/api/worker/job/complete') {
      // P1-10: Strict status enum validation (never coerce unknown strings to 'completed'!)
      if (body.status !== 'completed' && body.status !== 'failed') {
        writeJson(response, 400, {
          error: { code: 'BAD_REQUEST', message: "INVALID_JOB_STATUS: status 必须为 'completed' 或 'failed'。" },
        });
        return;
      }
      const jobId = String(body.jobId ?? '');
      const leaseId = String(body.leaseId ?? '');
      const resultObj =
        body.result && typeof body.result === 'object' && !Array.isArray(body.result)
          ? (body.result as Record<string, unknown>)
          : undefined;
      let handoffCommitted = false;

      const safeSettleBudget = async (
        targetJob: NonNullable<ReturnType<typeof getWorkerJob>>,
        status: 'completed' | 'failed',
      ) => {
        try {
          await hub.settleRemoteBudgetOnComplete(targetJob, resultObj, status);
        } catch (settleErr) {
          appendHubAuditEvent(hub.hubDb, {
            type: 'hub.worker.budget_settlement_failed',
            principalId: principal.id,
            principalKind: 'worker',
            projectId: targetJob.projectId,
            payload: {
              jobId: targetJob.id,
              runId: targetJob.runId,
              attempt: targetJob.attempt,
              status,
              error: settleErr instanceof Error ? settleErr.message : String(settleErr),
            },
          });
        }
      };

      if (body.status === 'completed') {
        // P1-03 + P1-10 + P1-11: Verify running lease, validate artifactIds for ALL job kinds
        // (both `node_exec` and `handoff_claim`!), and submit P1-A handoff BEFORE finalizing `completed`!
        const runningJob = assertWorkerJobRunningLease(hub.hubDb, {
          jobId,
          workerId: boundWorker.id,
          principalId: principal.id,
          leaseId,
        });
        // Verify executionToken FIRST (uniformly across ALL 4 job kinds) BEFORE usage/inline/artifact/writeback/handoff! (Closes A-MF-12 / C-MF-02!)
        verifyWorkerJobExecutionToken(hub.hubDb, {
          jobId: runningJob.id,
          attempt: runningJob.attempt,
          leaseId,
          executionToken:
            typeof body.executionToken === 'string' ? body.executionToken : undefined,
          required: true,
        });
        // Re-verify live Project budget stop BEFORE accepting /complete (unless already in non-interruptible writeback phase! A4-MF-09 / C4-MF-06)
        if (
          runningJob.payload.standaloneManual !== true &&
          runningJob.writebackCommitState === null
        ) {
          let budgetStopBlock: { stopGeneration: number } | null = null;
          try {
            const pApiComp = await hub.getProjectApi(runningJob.projectId);
            await withProjectLifecycleLock(pApiComp.projectRoot, async () => {
              const wfStop = pApiComp.db
                .prepare('select budget_stop_active, budget_stop_generation from workflow_instances where id = ?')
                .get(runningJob.runId) as
                | { budget_stop_active: number | null; budget_stop_generation: number | null }
                | undefined;
              if (wfStop && Number(wfStop.budget_stop_active ?? 0) === 1) {
                const stopGen = Math.max(1, Number(wfStop.budget_stop_generation ?? 1));
                const wsIdStop = getProjectWorkspaceDbId(pApiComp.db);
                cancelWorkerJobsForRun(hub.hubDb, {
                  projectId: runningJob.projectId,
                  runId: runningJob.runId,
                  workspaceDbId: wsIdStop,
                  actor: createOwnerLocalPrincipal(),
                  cancelSource: 'budget',
                  stopGeneration: stopGen,
                  reason: 'RUN_BUDGET_EXCEEDED: 完成提交前检测到项目预算停止生效，已中止完成。',
                });
                budgetStopBlock = { stopGeneration: stopGen };
              }
            });
          } catch (stopCheckErr) {
            if (stopCheckErr instanceof TekonDomainError) throw stopCheckErr;
            writeJson(response, 503, {
              error: {
                code: 'SERVICE_UNAVAILABLE',
                message: `PROJECT_STATE_UNAVAILABLE: 完成提交前无法核验项目预算停止状态 (${stopCheckErr instanceof Error ? stopCheckErr.message : String(stopCheckErr)})。`,
              },
            });
            return;
          }
          if (budgetStopBlock !== null) {
            const bsb = budgetStopBlock as { stopGeneration: number };
            writeJson(response, 409, {
              error: {
                code: 'WORKER_JOB_BUDGET_STOPPED',
                message: 'WORKER_JOB_BUDGET_STOPPED: Run 已触发预算熔断，拒绝提交完成结果，请上报 stop-ack。',
              },
              cancelRequested: true,
              stopRequested: true,
              stopGeneration: bsb.stopGeneration,
              stopReason: 'budget_exceeded',
            });
            return;
          }
        }
        if (!resultObj || typeof resultObj.summary !== 'string' || !resultObj.summary.trim()) {
          writeJson(response, 400, {
            error: { code: 'BAD_REQUEST', message: 'WORKER_RESULT_INVALID: completed 结果必须提供非空 summary。' },
          });
          return;
        }
        // Validate explicit completion usage pricing identity (format AND reservation match!) BEFORE Fact 1 / handoff / complete!
        if (resultObj.usage !== undefined) {
          const usageCheck = checkCompletionUsagePricingMismatch(runningJob, resultObj.usage);
          if (!usageCheck.ok) {
            writeJson(response, 422, {
              error: {
                code: 'UNPROCESSABLE_ENTITY',
                message: usageCheck.message,
              },
            });
            return;
          }
        }
        // If caller explicitly supplied `inlineDescriptor`, verify it strictly against final persisted `inline` UTF-8 bytes!
        if (resultObj.inlineDescriptor !== undefined) {
          if (
            resultObj.inlineDescriptor === null ||
            typeof resultObj.inlineDescriptor !== 'object' ||
            Array.isArray(resultObj.inlineDescriptor)
          ) {
            throw new Error('ARTIFACT_DESCRIPTOR_MISMATCH: inlineDescriptor 必须为合法对象，已拒收。');
          }
          // Strictly distinguish explicit empty `documentContent: ''` from omitted `documentContent: undefined`!
          const rawInlineText =
            typeof resultObj.documentContent === 'string'
              ? resultObj.documentContent
              : resultObj.summary;
          const redactedInlineText = redactSecrets(rawInlineText).content;
          const actualInlineDesc = describeArtifactBytes(
            'inline',
            Buffer.from(redactedInlineText, 'utf8'),
            { type: 'inline' },
          );
          assertArtifactDescriptorMatches(
            resultObj.inlineDescriptor as Partial<ArtifactDescriptor>,
            actualInlineDesc,
          );
        }
        // Validate artifactIds ownership, size, SHA-256 & limits for BOTH `node_exec` AND `handoff_claim`!
        verifyWorkerJobArtifactRefs(hub.hubDb, runningJob, resultObj.artifactIds);

        // Unified Layer B writeback landing for writable jobs (both node_exec & handoff_claim)
        // or reject forbidden writeback on read-only jobs!
        if (runningJob.writebackRequired || resultObj.writeback !== undefined) {
          const landedRes = await hub.landWorkerWritebackAndComplete({
            job: runningJob,
            workerId: boundWorker.id,
            principalId: principal.id,
            leaseId,
            executionToken:
              typeof body.executionToken === 'string' ? body.executionToken : undefined,
            result: resultObj,
          });
          await safeSettleBudget(landedRes.job, 'completed');
          if (landedRes.job.managedBy === 'engine') {
            await hub.notifyRunWorkerJobEvent(landedRes.job.projectId, landedRes.job.runId);
          }
          writeJson(response, 200, {
            job: toPublicWorkerJobView(landedRes.job),
            ...(landedRes.reconciled ? { reconciled: true } : {}),
          });
          return;
        }

        if (runningJob.jobKind === 'handoff_claim') {
          // Pre-validate summary, documentContent, and evidence sizes BEFORE persisting pending commit intent!
          const preEv = verifyWorkerJobArtifactRefs(hub.hubDb, runningJob, resultObj.artifactIds)
            .filter(({ record }) => record.kind !== 'git_bundle');
          prevalidateHandoffSubmission({
            summary: typeof resultObj.summary === 'string' ? resultObj.summary : '',
            documentContent:
              typeof resultObj.documentContent === 'string' ? resultObj.documentContent : undefined,
            evidenceBuffers: preEv.map(({ record, bytes }) => ({
              title: record.filename,
              filename: record.filename,
              buffer: bytes,
            })),
          });
          // Persist cross-DB commit intent (commitKey + pending state + exact prevalidated result) & extend lease!
          const { job: pendingJob, commitKey } = markWorkerJobHandoffCommitPending(hub.hubDb, {
            jobId,
            workerId: boundWorker.id,
            principalId: principal.id,
            leaseId,
            result: resultObj,
            leaseTtlMs: 30_000,
          });
          try {
            // Submit ONLY the exact frozen normalized payload from `pendingJob.handoffCommitResultJson`
            // (NEVER merge raw `resultObj`!) so initial submission and crash-recovery replay are 100% byte-identical!
            const frozenHandoffRes: Record<string, unknown> = pendingJob.handoffCommitResultJson
              ? (JSON.parse(pendingJob.handoffCommitResultJson) as Record<string, unknown>)
              : {};
            await hub.submitWorkerHandoffBeforeComplete(pendingJob, frozenHandoffRes, commitKey);
            handoffCommitted = true;
          } catch (handoffErr) {
            // Check if P1-A actually committed (status === 'completed' + matching idempotencyKey)
            // before a post-commit error occurred — if so, reconcile to `completed`!
            const rec = await hub.reconcileWorkerJobHandoff(pendingJob);
            if (rec.outcome === 'committed') {
              await safeSettleBudget(rec.job, 'completed');
              writeJson(response, 200, { job: toPublicWorkerJobView(rec.job), reconciled: true });
              return;
            }
            if (rec.outcome === 'unknown') {
              writeJson(response, 503, {
                error: { code: 'HANDOFF_RECONCILE_UNKNOWN', message: rec.reason },
              });
              return;
            }
            const reason = handoffErr instanceof Error ? handoffErr.message : String(handoffErr);
            const failedJob = completeWorkerJob(hub.hubDb, {
              jobId,
              workerId: boundWorker.id,
              principalId: principal.id,
              leaseId,
              executionToken:
                typeof body.executionToken === 'string' ? body.executionToken : undefined,
              status: 'failed',
              errorMessage: `P1-A 交接校验拒绝: ${reason}`,
              rejectPendingHandoffCommitKey: commitKey,
            });
            await safeSettleBudget(failedJob, 'failed');
            writeJson(response, 422, {
              error: { code: 'HANDOFF_REJECTED', message: reason },
              job: toPublicWorkerJobView(failedJob),
            });
            return;
          }
        }
      } else {
        // Also enforce live Project budget-stop check on failed completions! (C5-MF-04)
        const runningForFail = assertWorkerJobRunningLease(hub.hubDb, {
          jobId,
          workerId: boundWorker.id,
          principalId: principal.id,
          leaseId,
        });
        if (resultObj?.artifactIds !== undefined) {
          verifyWorkerJobExecutionToken(hub.hubDb, {
            jobId: runningForFail.id,
            attempt: runningForFail.attempt,
            leaseId,
            executionToken:
              typeof body.executionToken === 'string' ? body.executionToken : undefined,
            required: true,
          });
          verifyWorkerJobArtifactRefs(hub.hubDb, runningForFail, resultObj.artifactIds);
        }
        if (
          runningForFail.payload.standaloneManual !== true &&
          runningForFail.writebackCommitState === null
        ) {
          let failBudgetStop: { stopGeneration: number } | null = null;
          try {
            const pApiFail = await hub.getProjectApi(runningForFail.projectId);
            await withProjectLifecycleLock(pApiFail.projectRoot, async () => {
              const wfStop = pApiFail.db
                .prepare('select budget_stop_active, budget_stop_generation from workflow_instances where id = ?')
                .get(runningForFail.runId) as
                | { budget_stop_active: number | null; budget_stop_generation: number | null }
                | undefined;
              if (wfStop && Number(wfStop.budget_stop_active ?? 0) === 1) {
                const stopGen = Math.max(1, Number(wfStop.budget_stop_generation ?? 1));
                const wsIdStop = getProjectWorkspaceDbId(pApiFail.db);
                cancelWorkerJobsForRun(hub.hubDb, {
                  projectId: runningForFail.projectId,
                  runId: runningForFail.runId,
                  workspaceDbId: wsIdStop,
                  actor: createOwnerLocalPrincipal(),
                  cancelSource: 'budget',
                  stopGeneration: stopGen,
                  reason: 'RUN_BUDGET_EXCEEDED: 失败回报前检测到项目预算停止生效，已中止提交。',
                });
                failBudgetStop = { stopGeneration: stopGen };
              }
            });
          } catch (stopCheckErr) {
            if (stopCheckErr instanceof TekonDomainError) throw stopCheckErr;
            writeJson(response, 503, {
              error: {
                code: 'SERVICE_UNAVAILABLE',
                message: `PROJECT_STATE_UNAVAILABLE: 失败回报前无法核验项目预算停止状态 (${stopCheckErr instanceof Error ? stopCheckErr.message : String(stopCheckErr)})。`,
              },
            });
            return;
          }
          if (failBudgetStop !== null) {
            const fbs = failBudgetStop as { stopGeneration: number };
            writeJson(response, 409, {
              error: {
                code: 'WORKER_JOB_BUDGET_STOPPED',
                message: 'WORKER_JOB_BUDGET_STOPPED: Run 已触发预算熔断，请上报 stop-ack。',
              },
              cancelRequested: true,
              stopRequested: true,
              stopGeneration: fbs.stopGeneration,
              stopReason: 'budget_exceeded',
            });
            return;
          }
        }
      }

      // For normal non-writeback/non-handoff project-bound completions (both `completed` and `failed`),
      // perform live Project `budget_stop_active` verification AND `completeWorkerJob` inside the SAME
      // Layer 1 Project lifecycle lock so no concurrent budget-stop race window can slip through! (MF-12)
      const terminalStatus: 'completed' | 'failed' =
        body.status === 'completed' ? 'completed' : 'failed';
      const preCompJob = getWorkerJob(hub.hubDb, jobId);
      const shouldLockFinalComplete =
        preCompJob !== null &&
        preCompJob.payload.standaloneManual !== true &&
        preCompJob.writebackCommitState === null &&
        !handoffCommitted;

      let completed: ReturnType<typeof completeWorkerJob>;
      if (shouldLockFinalComplete) {
        let lockedStopBlock: { stopGeneration: number } | null = null;
        let lockedCompleted: ReturnType<typeof completeWorkerJob> | null = null;
        try {
          const pApiFinalComp = await hub.getProjectApi(preCompJob.projectId);
          await withProjectLifecycleLock(pApiFinalComp.projectRoot, async () => {
            const wfStop = pApiFinalComp.db
              .prepare('select budget_stop_active, budget_stop_generation from workflow_instances where id = ?')
              .get(preCompJob.runId) as
              | { budget_stop_active: number | null; budget_stop_generation: number | null }
              | undefined;
            if (wfStop && Number(wfStop.budget_stop_active ?? 0) === 1) {
              const stopGen = Math.max(1, Number(wfStop.budget_stop_generation ?? 1));
              const wsIdStop = getProjectWorkspaceDbId(pApiFinalComp.db);
              cancelWorkerJobsForRun(hub.hubDb, {
                projectId: preCompJob.projectId,
                runId: preCompJob.runId,
                workspaceDbId: wsIdStop,
                actor: createOwnerLocalPrincipal(),
                cancelSource: 'budget',
                stopGeneration: stopGen,
                reason: 'RUN_BUDGET_EXCEEDED: 终态提交锁内检测到项目预算停止生效，已中止提交。',
              });
              lockedStopBlock = { stopGeneration: stopGen };
              return;
            }
            lockedCompleted = completeWorkerJob(hub.hubDb, {
              jobId,
              workerId: boundWorker.id,
              principalId: principal.id,
              leaseId,
              executionToken:
                typeof body.executionToken === 'string' ? body.executionToken : undefined,
              status: terminalStatus,
              result: resultObj,
              errorMessage: typeof body.errorMessage === 'string' ? body.errorMessage : undefined,
              failureCode: typeof body.failureCode === 'string' ? body.failureCode : undefined,
              allowHandoffCommitted: handoffCommitted,
            });
          });
        } catch (finalCompErr) {
          if (finalCompErr instanceof TekonDomainError) throw finalCompErr;
          writeJson(response, 503, {
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: `PROJECT_STATE_UNAVAILABLE: 完成提交前无法核验项目预算停止状态 (${finalCompErr instanceof Error ? finalCompErr.message : String(finalCompErr)})。`,
            },
          });
          return;
        }
        if (lockedStopBlock !== null) {
          const lsb = lockedStopBlock as { stopGeneration: number };
          writeJson(response, 409, {
            error: {
              code: 'WORKER_JOB_BUDGET_STOPPED',
              message: 'WORKER_JOB_BUDGET_STOPPED: Run 已触发预算熔断，拒绝提交终态，请上报 stop-ack。',
            },
            cancelRequested: true,
            stopRequested: true,
            stopGeneration: lsb.stopGeneration,
            stopReason: 'budget_exceeded',
          });
          return;
        }
        completed = lockedCompleted!;
      } else {
        completed = completeWorkerJob(hub.hubDb, {
          jobId,
          workerId: boundWorker.id,
          principalId: principal.id,
          leaseId,
          executionToken:
            typeof body.executionToken === 'string' ? body.executionToken : undefined,
          status: terminalStatus,
          result: resultObj,
          errorMessage: typeof body.errorMessage === 'string' ? body.errorMessage : undefined,
          failureCode: typeof body.failureCode === 'string' ? body.failureCode : undefined,
          allowHandoffCommitted: handoffCommitted,
        });
      }
      await safeSettleBudget(completed, body.status);
      if (completed.managedBy === 'engine') {
        await hub.notifyRunWorkerJobEvent(completed.projectId, completed.runId);
      }
      writeJson(response, 200, { job: toPublicWorkerJobView(completed) });
      return;
    }

    writeJson(response, 404, { error: { code: 'NOT_FOUND', message: `Unknown worker route: ${pathname}` } });
  } catch (err) {
    if (err instanceof TekonDomainError) {
      writeJson(response, err.httpStatus, {
        error: {
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        },
      });
      return;
    }
    if (err instanceof ApiError) {
      const status =
        err.code === 'UNAUTHORIZED'
          ? 401
          : err.code === 'FORBIDDEN'
            ? 403
            : err.code === 'NOT_FOUND'
              ? 404
              : err.code === 'CONFLICT'
                ? 409
                : err.code === 'UNPROCESSABLE_ENTITY'
                  ? 422
                  : 400;
      writeJson(response, status, { error: { code: err.code, message: err.message } });
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('WORKER_JOB_CANCELLED')) {
      let stopExtra: Record<string, unknown> = {};
      try {
        const jid = typeof lastWorkerReqBody?.jobId === 'string' ? lastWorkerReqBody.jobId : '';
        const lid = typeof lastWorkerReqBody?.leaseId === 'string' ? lastWorkerReqBody.leaseId : '';
        if (jid && lid && lastBoundWorkerId) {
          const st = getWorkerJobStopStatus(hub.hubDb, {
            jobId: jid,
            workerId: lastBoundWorkerId,
            leaseId: lid,
          });
          if (st.stopRequested && st.stopGeneration !== null) {
            stopExtra = { stopRequested: true, stopGeneration: st.stopGeneration };
          }
        }
      } catch {
        // ignore
      }
      writeJson(response, 409, {
        error: { code: 'CONFLICT', message: msg },
        cancelRequested: true,
        ...stopExtra,
      });
      return;
    }
    if (msg.startsWith('EXECUTION_TOKEN_REQUIRED_OR_MISMATCH')) {
      writeJson(response, 403, {
        error: { code: 'FORBIDDEN', message: msg },
      });
      return;
    }
    const isUnprocessable =
      msg.startsWith('WRITEBACK_') ||
      msg.startsWith('BUDGET_INVALID_IDENTITY') ||
      msg.startsWith('BUDGET_RESERVATION_MISMATCH') ||
      msg.startsWith('HANDOFF_SECRET_DETECTED') ||
      msg.startsWith('EVIDENCE_TOO_LARGE') ||
      msg.startsWith('EVIDENCE_TOTAL_EXCEEDED') ||
      msg.startsWith('ARTIFACT_INTEGRITY_FAILED') ||
      msg.startsWith('ARTIFACT_DESCRIPTOR_MISMATCH');
    const isConflict =
      !isUnprocessable &&
      (msg.startsWith('WORKER_LEASE_LOST') ||
        msg.startsWith('WORKER_LEASE_ALREADY_STARTED') ||
        msg.startsWith('WORKER_ENROLL_USED') ||
        msg.startsWith('WORKER_JOB_COMMIT_PENDING') ||
        msg.startsWith('WORKER_PIN_BLOCKED') ||
        msg.startsWith('RUN_BUDGET_EXCEEDED') ||
        msg.startsWith('PROJECT_REPO_MISMATCH'));
    const status = isConflict
      ? 409
      : isUnprocessable
        ? 422
        : msg.startsWith('FORBIDDEN:')
          ? 403
          : msg.startsWith('WORKER_')
            ? 400
            : 500;
    writeJson(response, status, {
      error: {
        code:
          status === 409
            ? 'CONFLICT'
            : status === 422
              ? 'UNPROCESSABLE_ENTITY'
              : status === 403
                ? 'FORBIDDEN'
                : status === 400
                  ? 'BAD_REQUEST'
                  : 'INTERNAL_ERROR',
        message: msg,
      },
    });
  }
}
