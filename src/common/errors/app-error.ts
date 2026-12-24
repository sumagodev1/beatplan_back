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

/** One VALIDATION_FAILED detail (PHASE6_CONTRACT §11.8): a stable `code` per `path`, optional `params`. */
export type FieldIssue = { path: string; code: string; params?: Record<string, unknown> };

/** 400 VALIDATION_FAILED with details = FieldIssue[] (the one details shape of Phase 6 endpoints). */
export function invalid(message: string, issues: FieldIssue[]): AppError {
  return new AppError('VALIDATION_FAILED', message, issues);
}

export const isNotFound = (e: unknown): boolean => e instanceof AppError && e.code === 'NOT_FOUND';
