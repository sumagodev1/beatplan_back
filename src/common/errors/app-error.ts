import type { UnauthenticatedReason } from '../../contracts/auth.js';
import { ERROR_HTTP, type ErrorCode } from '../../contracts/error-codes.js';

/** The only error type business code throws. Mapped to the standard error envelope by the global filter. */
export class AppError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly details?: unknown;

  constructor(
    readonly code: ErrorCode,
    message: string,
    details?: unknown,
    opts?: { status?: number; retryable?: boolean },
  ) {
    super(message);
    // Contract C4: every 401 UNAUTHENTICATED carries details.reason; anything not more specific is TOKEN_INVALID.
    this.details = code === 'UNAUTHENTICATED' && details === undefined ? { reason: 'TOKEN_INVALID' } : details;
    this.name = 'AppError';
    this.status = opts?.status ?? ERROR_HTTP[code].status;
    this.retryable = opts?.retryable ?? ERROR_HTTP[code].retryable;
  }
}

/** 401 UNAUTHENTICATED with the contract's `details.reason` (C4). */
export function unauthenticated(reason: UnauthenticatedReason, message: string): AppError {
  return new AppError('UNAUTHENTICATED', message, { reason });
}
