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

import type {
  AgentDiscoveryRegistry,
  ProviderAdapterResolver,
} from '@tekon/core';
import {
  createApiCaller,
  dispatchApiCall,
  type ApiCaller,
} from './api/root.js';
import { ApiError } from './api/errors.js';
import { assertSessionTokenFromFile } from './api/common.js';
import { webProjectScope } from './api/queries.js';
import { procedureSpecs, type ProcedureName } from '../shared/rpc-contract.js';
import { resolveProjectRoot } from './project-context.js';
import { handleSessionEventsSse, handleWorkspaceSummarySse } from './sse.js';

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
}

export interface RunningWebServer {
  readonly url: string;
  listen(): Promise<void>;
  close(): Promise<void>;
}

export async function createWebServer(
  options: CreateWebServerOptions,
): Promise<RunningWebServer> {
  const projectRoot = resolveProjectRoot(options);
  const api = await createApiCaller({
    projectRoot,
    env: options.env,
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

    // SSE: GET /api/sessions/:sessionId/events (design §3.1). Placed after
    // setSecurityHeaders and before /api/rpc. Reuses the RPC origin/Sec-Fetch
    // guard and the file-backed session token check; token/origin failures
    // return a JSON error WITHOUT opening the stream.
    const sseSessionId = matchSessionEventsPath(request.url);
    if (sseSessionId !== null) {
      await handleSseRoute({
        api,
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
        api,
        request,
        response,
        sessionPath,
        workspaceId: sseWorkspaceId,
      });
      return;
    }

    if (request.url?.startsWith('/api/rpc')) {
      await handleRpc({ api, request, response, sessionPath });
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
      await api.close();
      await vite?.close();
      await closeServer(server);
    },
  };
}

async function handleRpc(input: {
  api: ApiCaller;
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
    // MF-3: Unauthenticated requests stay strictly capped at 1 MB; authenticated local
    // session requests allow up to 20 MB so Web handoff.submit can upload screenshots/logs.
    const tokenHeader = input.request.headers['x-session-token'];
    let bodyLimit = MAX_BODY_SIZE;
    if (typeof tokenHeader === 'string' && tokenHeader.length > 0) {
      try {
        assertSessionTokenFromFile(input.sessionPath, tokenHeader);
        bodyLimit = MAX_AUTHENTICATED_BODY_SIZE;
      } catch {
        // Keep strict 1 MB cap for invalid tokens
      }
    }
    const body = (await readJson(input.request, bodyLimit)) as {
      path?: unknown;
      input?: unknown;
    };
    if (typeof body.path !== 'string') {
      throw new ApiError('BAD_REQUEST', 'RPC path is required');
    }

    // Origin + Sec-Fetch-Site check for every procedure, including token-free reads.
    const spec = procedureSpecs[body.path as ProcedureName];
    assertRequestAllowed(input.request);

    // Session token verification for read (session-auth) procedures
    if (spec && spec.auth === 'session') {
      const token = input.request.headers['x-session-token'];
      assertSessionTokenFromFile(input.sessionPath, typeof token === 'string' ? token : '');
    }

    const result = await dispatchApiCall(input.api, body.path, body.input);
    writeJson(input.response, 200, { result });
  } catch (error) {
    const code = error instanceof ApiError ? error.code : 'BAD_REQUEST';
    const status =
      code === 'UNAUTHORIZED'
        ? 401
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

async function handleSseRoute(input: {
  api: ApiCaller;
  request: IncomingMessage;
  response: ServerResponse;
  sessionPath: string;
  sessionId: string;
}): Promise<void> {
  // Only GET establishes a stream.
  if (input.request.method !== 'GET') {
    writeJson(input.response, 405, {
      error: { code: 'BAD_REQUEST', message: 'Only GET is supported' },
    });
    return;
  }
  // Auth BEFORE opening the stream (design §3.1 step 1): same origin/Sec-Fetch
  // guard as mutations, then the file-backed session token. Failures return a
  // JSON error and never switch to text/event-stream.
  try {
    assertRequestAllowed(input.request);
    const token = input.request.headers['x-session-token'];
    assertSessionTokenFromFile(
      input.sessionPath,
      typeof token === 'string' ? token : '',
    );
  } catch (error) {
    const code = error instanceof ApiError ? error.code : 'BAD_REQUEST';
    const status = code === 'UNAUTHORIZED' ? 401 : 400;
    writeJson(input.response, status, {
      error: {
        code,
        message: error instanceof Error ? error.message : String(error),
      },
    });
    return;
  }

  // Defense-in-depth (B1): handleSessionEventsSse cleans up and returns on
  // replay errors rather than throwing, but the createServer callback is async
  // and Node does not handle a rejected callback promise — a stray throw would
  // become an unhandled rejection and crash the server. Guard it here too.
  try {
    await handleSessionEventsSse({
      request: input.request,
      response: input.response,
      sessionId: input.sessionId,
      sessions: input.api.sessions,
      bus: input.api.bus,
      scope: input.api[webProjectScope],
    });
  } catch (error) {
    // Headers may already be sent (stream opened); just end the response. If
    // the failure happened before the stream opened (e.g. getSession threw on a
    // db error), surface a 500 rather than a misleading empty 200.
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
  api: ApiCaller;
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

  try {
    assertRequestAllowed(input.request);
    const token = input.request.headers["x-session-token"];
    assertSessionTokenFromFile(
      input.sessionPath,
      typeof token === "string" ? token : "",
    );
  } catch (error) {
    const code = error instanceof ApiError ? error.code : "BAD_REQUEST";
    const status = code === "UNAUTHORIZED" ? 401 : 400;
    writeJson(input.response, status, {
      error: {
        code,
        message: error instanceof Error ? error.message : String(error),
      },
    });
    return;
  }

  try {
    await handleWorkspaceSummarySse({
      request: input.request,
      response: input.response,
      workspaceId: input.workspaceId,
      sessions: input.api.sessions,
      bus: input.api.bus,
      scope: input.api[webProjectScope],
    });
  } catch (error) {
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
