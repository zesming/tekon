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
  assertWorkerJobRunningLease,
  canAccessProject,
  claimNextWorkerJob,
  completeWorkerJob,
  consumeStepUpToken,
  createGitBundleForRef,
  findHubWorkerByPrincipalId,
  getHubProject,
  hasScope,
  heartbeatWorker,
  isGitRepoDir,
  isOwnerPrincipal,
  markWorkerJobHandoffCommitPending,
  readToolsLock,
  recordWorkerArtifact,
  redeemPairingCode,
  redeemWorkerEnrollment,
  renewWorkerJobLease,
  sanitizeToolsLockForTransport,
  startWorkerJobLease,
  storeWorkerArtifactBytes,
  TEKON_CORE_VERSION,
  toPublicWorkerJobView,
  touchDeviceLastSeenByPrincipal,
  verifyWorkerJobArtifactRefs,
  type AgentDiscoveryRegistry,
  type DeviceSurface,
  type ProviderAdapterResolver,
  type WorkerCapabilities,
  type WorkerPolicySummary,
} from '@tekon/core';
import {
  dispatchApiCall,
} from './api/root.js';
import { ApiError } from './api/errors.js';
import { webProjectScope } from './api/queries.js';
import { procedureSpecs, type ProcedureName } from '../shared/rpc-contract.js';
import { resolveProjectRoot } from './project-context.js';
import { handleSessionEventsSse, handleWorkspaceSummarySse } from './sse.js';
import {
  assertNoQueryStringToken,
  authenticateRequestPrincipal,
  authorizePrincipalForProcedure,
  extractHeaderToken,
  isRequestPrincipalStillActive,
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
  /** Optional custom fetch injected for deterministic Web Push dispatch tests. */
  pushFetchFn?: typeof fetch;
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
      writeJson(response, 200, {
        ok: true,
        version: TEKON_CORE_VERSION,
        pid: process.pid,
      });
      return;
    }

    // M1b: Zero-Trust single-use pairing code redemption (strictly rate-limited!)
    if (rawPathname === '/api/pair/redeem') {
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
  if (input.request.method !== 'POST') {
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

    const body = (await readJson(input.request, bodyLimit)) as {
      path?: unknown;
      input?: unknown;
      projectId?: unknown;
    };
    if (typeof body.path !== 'string') {
      throw new ApiError('BAD_REQUEST', 'RPC path is required');
    }

    // Origin (exact scheme + host) + Sec-Fetch-Site check for every procedure
    const spec = procedureSpecs[body.path as ProcedureName];
    assertRequestAllowed(input.request, input.expectedScheme);

    const headerProjectId =
      typeof input.request.headers['x-project-id'] === 'string'
        ? input.request.headers['x-project-id'].trim()
        : '';
    const requestedProjectId =
      (typeof body.projectId === 'string' && body.projectId.trim()) ||
      headerProjectId ||
      input.hub.defaultProjectId;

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
    const rawSurfaceHeader =
      typeof input.request.headers['x-tekon-surface'] === 'string'
        ? input.request.headers['x-tekon-surface'].trim()
        : '';
    const requestSurface: DeviceSurface =
      rawSurfaceHeader === 'pwa' || rawSurfaceHeader === 'cli' ? rawSurfaceHeader : 'web';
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
    let principal: ReturnType<typeof authenticateRequestPrincipal> | null = null;
    if (rawHeaderToken) {
      principal = authenticateRequestPrincipal({
        request: input.request,
        hubDb: input.hub.hubDb,
        legacySessionPath: input.sessionPath,
        defaultProjectId: input.hub.defaultProjectId,
      });
    }

    const extractResourceId = () => {
      const inpObj =
        body.input && typeof body.input === 'object'
          ? (body.input as Record<string, unknown>)
          : {};
      return typeof inpObj.runId === 'string'
        ? inpObj.runId
        : typeof inpObj.sessionId === 'string'
          ? inpObj.sessionId
          : '';
    };

    if (spec && spec.auth === 'session') {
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
      authorizePrincipalForProcedure({
        principal,
        path: body.path,
        projectId: requestedProjectId,
        rawInput: body.input,
        hasValidStepUp,
      });
    } else if (principal) {
      if (body.path === 'delivery.createPr') {
        tryConsumeStepUp(principal, 'delivery.createPr', extractResourceId(), requestedProjectId);
      }
      authorizePrincipalForProcedure({
        principal,
        path: body.path,
        projectId: requestedProjectId,
        rawInput: body.input,
        hasValidStepUp,
      });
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
      authorizePrincipalForProcedure({
        principal,
        path: body.path,
        projectId: requestedProjectId,
        rawInput: body.input,
        hasValidStepUp,
      });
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
      });
      writeJson(input.response, 200, { result: spec.output.parse(result) });
      return;
    }

    const projectApi = await input.hub.getProjectApi(requestedProjectId);
    // Strip internal server-only fields from untrusted client payloads before injecting trusted server context
    let rpcInput = body.input;
    if (rpcInput && typeof rpcInput === 'object' && !Array.isArray(rpcInput)) {
      const sanitized = { ...(rpcInput as Record<string, unknown>) };
      delete sanitized._hubAuthorized;
      delete sanitized._approvedBy;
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
    const result = await dispatchApiCall(projectApi, body.path, rpcInput);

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
    const code = error instanceof ApiError ? error.code : 'BAD_REQUEST';
    const status =
      code === 'UNAUTHORIZED'
        ? 401
        : code === 'FORBIDDEN'
          ? 403
          : code === 'NOT_FOUND'
            ? 404
            : code === 'CONFLICT'
              ? 409
              : code === 'INTERNAL_ERROR'
                ? 500
                : 400;
    writeJson(input.response, status, {
      error: {
        code,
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
  try {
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

    if (request.method !== 'POST') {
      writeJson(response, 405, { error: { code: 'BAD_REQUEST', message: 'Only POST is supported' } });
      return;
    }

    // Preliminary check before reading large body
    resolveActiveBoundWorker();
    const maxBody = pathname === '/api/worker/job/artifact' ? 28 * 1024 * 1024 : 512 * 1024;
    const body = (await readJson(request, maxBody)) as Record<string, unknown>;
    // P1-12: Re-verify active non-revoked Worker identity AFTER readJson finishes!
    const { principal, boundWorker } = resolveActiveBoundWorker();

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
      writeJson(response, 200, { claimed });
      return;
    }

    if (pathname === '/api/worker/job/start') {
      const job = startWorkerJobLease(hub.hubDb, {
        jobId: String(body.jobId ?? ''),
        workerId: boundWorker.id,
        principalId: principal.id,
        leaseId: String(body.leaseId ?? ''),
      });
      writeJson(response, 200, {
        job: toPublicWorkerJobView(job),
        leaseExpiresAt: job.leaseExpiresAt,
      });
      return;
    }

    if (pathname === '/api/worker/job/renew') {
      const job = renewWorkerJobLease(hub.hubDb, {
        jobId: String(body.jobId ?? ''),
        workerId: boundWorker.id,
        principalId: principal.id,
        leaseId: String(body.leaseId ?? ''),
      });
      writeJson(response, 200, {
        job: toPublicWorkerJobView(job),
        leaseExpiresAt: job.leaseExpiresAt,
      });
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
      const proj = getHubProject(hub.hubDb, job.projectId);
      if (!proj?.repoPath || !isGitRepoDir(proj.repoPath)) {
        writeJson(response, 404, {
          error: { code: 'NOT_FOUND', message: '该项目未绑定可用的 Git 仓库，无法生成 Bundle。' },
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
          repoPath: proj.repoPath,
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

      if (body.status === 'completed') {
        // P1-03 + P1-10 + P1-11: Verify running lease, validate artifactIds for ALL job kinds
        // (both `node_exec` and `handoff_claim`!), and submit P1-A handoff BEFORE finalizing `completed`!
        const runningJob = assertWorkerJobRunningLease(hub.hubDb, {
          jobId,
          workerId: boundWorker.id,
          principalId: principal.id,
          leaseId,
        });
        if (!resultObj || typeof resultObj.summary !== 'string' || !resultObj.summary.trim()) {
          writeJson(response, 400, {
            error: { code: 'BAD_REQUEST', message: 'WORKER_RESULT_INVALID: completed 结果必须提供非空 summary。' },
          });
          return;
        }
        // Validate artifactIds ownership, size, SHA-256 & limits for BOTH `node_exec` AND `handoff_claim`!
        verifyWorkerJobArtifactRefs(hub.hubDb, runningJob, resultObj.artifactIds);

        if (runningJob.jobKind === 'handoff_claim') {
          // P1-10: Persist cross-DB commit intent (commitKey + pending state + redacted result) & extend lease
          // atomically BEFORE calling P1-A so crashes mid-commit reconcile cleanly!
          const { job: pendingJob, commitKey } = markWorkerJobHandoffCommitPending(hub.hubDb, {
            jobId,
            workerId: boundWorker.id,
            principalId: principal.id,
            leaseId,
            result: resultObj,
            leaseTtlMs: 30_000,
          });
          try {
            await hub.submitWorkerHandoffBeforeComplete(pendingJob, resultObj, commitKey);
            handoffCommitted = true;
          } catch (handoffErr) {
            // Check if P1-A actually committed (status === 'completed' + matching idempotencyKey)
            // before a post-commit error occurred — if so, reconcile to `completed`!
            const rec = await hub.reconcileWorkerJobHandoff(pendingJob);
            if (rec.outcome === 'committed') {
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
              status: 'failed',
              errorMessage: `P1-A 交接校验拒绝: ${reason}`,
            });
            writeJson(response, 422, {
              error: { code: 'HANDOFF_REJECTED', message: reason },
              job: toPublicWorkerJobView(failedJob),
            });
            return;
          }
        }
      } else if (resultObj?.artifactIds !== undefined) {
        // P1-11: Failed completions carrying `artifactIds` MUST also pass full ownership/integrity validation!
        const runningForFail = assertWorkerJobRunningLease(hub.hubDb, {
          jobId,
          workerId: boundWorker.id,
          principalId: principal.id,
          leaseId,
        });
        verifyWorkerJobArtifactRefs(hub.hubDb, runningForFail, resultObj.artifactIds);
      }

      const completed = completeWorkerJob(hub.hubDb, {
        jobId,
        workerId: boundWorker.id,
        principalId: principal.id,
        leaseId,
        status: body.status,
        result: resultObj,
        errorMessage: typeof body.errorMessage === 'string' ? body.errorMessage : undefined,
        allowHandoffCommitted: handoffCommitted,
      });
      writeJson(response, 200, { job: toPublicWorkerJobView(completed) });
      return;
    }

    writeJson(response, 404, { error: { code: 'NOT_FOUND', message: `Unknown worker route: ${pathname}` } });
  } catch (err) {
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
                : 400;
      writeJson(response, status, { error: { code: err.code, message: err.message } });
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    const status =
      msg.startsWith('WORKER_LEASE_LOST') ||
      msg.startsWith('WORKER_LEASE_ALREADY_STARTED') ||
      msg.startsWith('WORKER_ENROLL_USED')
        ? 409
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
