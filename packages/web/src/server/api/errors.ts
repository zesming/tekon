export type ApiErrorCode =
  | 'NOT_FOUND'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'BAD_REQUEST'
  | 'CONFLICT'
  | 'UNPROCESSABLE_ENTITY'
  | 'INTERNAL_ERROR';

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly alreadyAudited?: boolean;

  constructor(code: ApiErrorCode, message: string, options?: { alreadyAudited?: boolean }) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    if (options?.alreadyAudited) {
      this.alreadyAudited = true;
    }
  }
}
