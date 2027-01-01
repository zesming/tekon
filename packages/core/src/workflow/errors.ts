import type { WorkflowStatus } from '../types/domain.js';

/**
 * Thrown when an operation targets a workflow run that is already in a
 * terminal status (passed/failed/cancelled). Carries a stable `code` so
 * CLI/web callers can map it to clean user-facing errors.
 */
export class WorkflowTerminalError extends Error {
  readonly code = 'WORKFLOW_TERMINAL' as const;

  constructor(
    readonly runId: string,
    readonly status: WorkflowStatus,
  ) {
    super(`cannot operate on run in terminal status: ${status}`);
    this.name = 'WorkflowTerminalError';
  }
}

export function isWorkflowTerminalError(
  error: unknown,
): error is WorkflowTerminalError {
  return error instanceof WorkflowTerminalError;
}

/**
 * Structured domain error carrying a machine-readable `code`, HTTP status, and
 * optional structured `details` payload for Web/CLI/Core callers.
 */
export class TekonDomainError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;
  readonly alreadyAudited?: boolean;

  constructor(
    code: string,
    message: string,
    httpStatus = 409,
    details?: Record<string, unknown>,
    options?: { alreadyAudited?: boolean },
  ) {
    super(message);
    this.name = 'TekonDomainError';
    this.code = code;
    this.httpStatus = httpStatus;
    if (details !== undefined) {
      this.details = details;
    }
    if (options?.alreadyAudited) {
      this.alreadyAudited = true;
    }
  }
}

export function isTekonDomainError(error: unknown): error is TekonDomainError {
  return error instanceof TekonDomainError;
}
