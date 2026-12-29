import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  TEKON_CORE_VERSION,
  type AgentDiscoveryRegistry,
  type ProviderAdapterResolver,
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
  const hub = await createHubManager({
    defaultProjectRoot: projectRoot,
    env: options.env,
    userHome: options.userHome,
    workbenchDiscovery: options.workbenchDiscovery,
    workbenchResolver: options.workbenchResolver,
  });
  const vite = options.vite ? await createViteMiddleware() : null;
  const distDir = options.distDir ?? resolve(__dirname, '../../dist');
  const sessionPath = join(projectRoot, '.tekon', 'web-session.json');
  const host = options.host ?? '127.0.0.1';
  const allowedHostnames = new Set(['localhost', '127.0.0.1', '::1', stripBrackets(host)]);
  const server = createServer(async (request, response) => {
    setSecurityHeaders(response, vite !== null);

    // Only answer requests addressed to a local host name.
    if (!isAllowedHost(request.headers.host, allowedHostnames)) {
      writeJson(response, 403, {
        error: { code: 'FORBIDDEN', message: 'Host not allowed' },
      });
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
    if (request.method === 'GET' && request.url?.split('?')[0] === '/api/hub/ping') {
      writeJson(response, 200, {
        ok: true,
        version: TEKON_CORE_VERSION,
        pid: process.pid,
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
      });
      return;
    }

    if (request.url?.startsWith('/api/rpc')) {
      await handleRpc({ hub, request, response, sessionPath });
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
  });

  const port = options.port ?? 3000;
  let url = `http://${host}:${port}`;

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
            url = `http://${host}:${address.port}`;
          }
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
}): Promise<void> {
  if (input.request.method !== 'POST') {
    writeJson(input.response, 405, {
      error: { code: 'BAD_REQUEST', message: 'Only POST is supported' },
    });
    return;
  }

  try {
    // MF-3: Unauthenticated requests stay strictly capped at 1 MB; authenticated
    // requests allow up to 20 MB so Web handoff.submit can upload screenshots/logs.
    let preAuthedPrincipal: ReturnType<typeof authenticateRequestPrincipal> | null = null;
    let bodyLimit = MAX_BODY_SIZE;
    try {
      preAuthedPrincipal = authenticateRequestPrincipal({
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

    // Origin + Sec-Fetch-Site check for every procedure, including token-free reads.
    const spec = procedureSpecs[body.path as ProcedureName];
    assertRequestAllowed(input.request);

    const headerProjectId =
      typeof input.request.headers['x-project-id'] === 'string'
        ? input.request.headers['x-project-id'].trim()
        : '';
    const requestedProjectId =
      (typeof body.projectId === 'string' && body.projectId.trim()) ||
      headerProjectId ||
      input.hub.defaultProjectId;

    // MF-04: Explicit minimal public-status whitelist for anonymous loopback default-project calls ONLY.
    // All project data endpoints (project.list/overview/detail, role.list/get, workbench/diff/hub/token/tool RPCs) require a valid Principal.
    const ANONYMOUS_LOOPBACK_WHITELIST = new Set<string>([
      'project.health',
      'workflow.list',
      'workflow.plan',
    ]);

    // Session/Bearer principal authentication & authorization (C-01 / MF-01..04)
    let principal = preAuthedPrincipal;
    if (spec && spec.auth === 'session') {
      principal =
        principal ??
        authenticateRequestPrincipal({
          request: input.request,
          hubDb: input.hub.hubDb,
          legacySessionPath: input.sessionPath,
          defaultProjectId: input.hub.defaultProjectId,
        });
      authorizePrincipalForProcedure({
        principal,
        path: body.path,
        projectId: requestedProjectId,
        rawInput: body.input,
      });
    } else if (principal) {
      authorizePrincipalForProcedure({
        principal,
        path: body.path,
        projectId: requestedProjectId,
        rawInput: body.input,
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
      authorizePrincipalForProcedure({
        principal,
        path: body.path,
        projectId: requestedProjectId,
        rawInput: body.input,
      });
    } else if (spec && spec.auth === 'none') {
      // MF-04: Deny any non-whitelisted anonymous read, any cross-project read, or non-loopback anonymous read!
      if (
        !ANONYMOUS_LOOPBACK_WHITELIST.has(body.path) ||
        requestedProjectId !== input.hub.defaultProjectId
      ) {
        throw new ApiError(
          'UNAUTHORIZED',
          '读取项目数据必须携带有效的认证令牌。',
        );
      }
    }

    // Route Hub-level procedures (hub.*, token.*, tool.*, failover.*) directly to HubManager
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
      });
      writeJson(input.response, 200, { result: spec.output.parse(result) });
      return;
    }

    const projectApi = await input.hub.getProjectApi(requestedProjectId);
    // MF-20: Inject server-authenticated principalId into Diff review mutations/reads (never trust client principalId!)
    let rpcInput = body.input;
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
    const result = await dispatchApiCall(projectApi, body.path, rpcInput);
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
  }, 5000);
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
    assertRequestAllowed(input.request);
    principal = authenticateRequestPrincipal({
      request: input.request,
      hubDb: input.hub.hubDb,
      legacySessionPath: input.sessionPath,
      defaultProjectId: input.hub.defaultProjectId,
    });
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
    assertRequestAllowed(input.request);
    principal = authenticateRequestPrincipal({
      request: input.request,
      hubDb: input.hub.hubDb,
      legacySessionPath: input.sessionPath,
      defaultProjectId: input.hub.defaultProjectId,
    });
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

function assertOriginAllowed(request: IncomingMessage): void {
  const origin = request.headers.origin;
  if (!origin) {
    // Missing Origin is allowed (local CLI / test requests)
    return;
  }
  const host = request.headers.host;
  if (host) {
    try {
      const originUrl = new URL(origin);
      if (originUrl.host === host) {
        return;
      }
    } catch {
      // Malformed origin — fall through to reject
    }
  }
  throw new ApiError('BAD_REQUEST', 'Origin not allowed');
}

function assertRequestAllowed(request: IncomingMessage): void {
  // Existing origin check
  assertOriginAllowed(request);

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
