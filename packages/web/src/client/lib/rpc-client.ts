import type { ProcedureName, RpcProcedureMap } from '../../shared/rpc-contract.js';
import { clearStoredTokenIfMatches, detectClientSurface } from './session-bootstrap.js';

// ---------------------------------------------------------------------------
// Error class for API errors
// ---------------------------------------------------------------------------

export class ApiClientError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ApiClientError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Session token, active project & one-time step-up token management
// ---------------------------------------------------------------------------

let rpcSessionToken: string | null = null;
let rpcActiveProjectId: string | null = null;
let pendingStepUpToken: string | null = null;
const authInvalidatedListeners = new Set<(failedToken: string) => void>();

/** Subscribe to conditional 401 token invalidation events (R3-10). */
export function onRpcAuthInvalidated(listener: (failedToken: string) => void): () => void {
  authInvalidatedListeners.add(listener);
  return () => authInvalidatedListeners.delete(listener);
}

/**
 * Set the session token used for authenticated RPC calls.
 * Called by AuthProvider when the user enters/changes the token.
 */
export function setRpcSessionToken(token: string | null): void {
  rpcSessionToken = token;
}

export function getRpcSessionToken(): string | null {
  return rpcSessionToken;
}

export function setRpcProjectId(projectId: string | null): void {
  rpcActiveProjectId = projectId?.trim() || null;
}

export function getRpcProjectId(): string | null {
  return rpcActiveProjectId;
}

/** Attach a one-time Passkey step-up token to the next high-risk RPC call. */
export function setNextStepUpToken(token: string | null): void {
  pendingStepUpToken = token?.trim() || null;
}

// ---------------------------------------------------------------------------
// Server response shapes
// ---------------------------------------------------------------------------

interface RpcSuccessResponse<T> {
  result: T;
}

interface RpcErrorResponse {
  error: { code: string; message: string };
}

async function parseJsonResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiClientError(
      'PARSE_ERROR',
      `Failed to parse JSON response: ${text.slice(0, 200)}`,
    );
  }
}

export interface RpcCallOptions {
  /** Request-scoped projectId override (MF-B4: never mutates global rpcActiveProjectId!). */
  projectId?: string;
  /** Request-scoped session token pin (R6-05: prevents multi-step flows from switching identity mid-flight). */
  token?: string | null;
  /** Request-scoped one-time Passkey step-up token. */
  stepUpToken?: string;
}

async function executeRpcCall<P extends ProcedureName>(
  procedure: P,
  input: RpcProcedureMap[P]['input'] | undefined,
  options?: RpcCallOptions,
): Promise<RpcProcedureMap[P]['output']> {
  const sentToken = options?.token !== undefined ? options.token : rpcSessionToken;
  const effectiveProjectId = options?.projectId?.trim() || rpcActiveProjectId;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-tekon-surface': detectClientSurface(),
  };
  if (sentToken) {
    headers['x-session-token'] = sentToken;
  }
  if (effectiveProjectId) {
    headers['x-project-id'] = effectiveProjectId;
  }
  const effectiveStepUp =
    options?.stepUpToken?.trim() ||
    (pendingStepUpToken && procedure === 'delivery.createPr' ? pendingStepUpToken : null);
  if (effectiveStepUp) {
    headers['x-tekon-stepup-token'] = effectiveStepUp;
    if (!options?.stepUpToken) {
      pendingStepUpToken = null;
    }
  }

  const response = await fetch('/api/rpc', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      path: procedure,
      input,
      ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
    }),
  });

  if (!response.ok) {
    // R3-10: Conditionally invalidate ONLY if the failed token matches the exact sentToken!
    if (response.status === 401 && sentToken) {
      clearStoredTokenIfMatches(sentToken);
      if (rpcSessionToken === sentToken) {
        rpcSessionToken = null;
        for (const cb of authInvalidatedListeners) {
          try {
            cb(sentToken);
          } catch {
            // ignore
          }
        }
      }
    }
    const body = await parseJsonResponse<RpcErrorResponse>(response);
    const err = body.error ?? { code: 'UNKNOWN', message: 'Unknown error' };
    throw new ApiClientError(err.code, err.message);
  }

  const body = await parseJsonResponse<RpcSuccessResponse<RpcProcedureMap[P]['output']>>(response);
  return body.result;
}

export const rpc = {
  async call<P extends ProcedureName>(
    procedure: P,
    ...args: RpcProcedureMap[P]['input'] extends undefined
      ? []
      : [input: RpcProcedureMap[P]['input']]
  ): Promise<RpcProcedureMap[P]['output']> {
    return executeRpcCall(procedure, args[0]);
  },

  async callWithOptions<P extends ProcedureName>(
    procedure: P,
    input: RpcProcedureMap[P]['input'],
    options: RpcCallOptions,
  ): Promise<RpcProcedureMap[P]['output']> {
    return executeRpcCall(procedure, input, options);
  },
};
