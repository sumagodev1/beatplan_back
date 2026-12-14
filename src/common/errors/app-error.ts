import { ERROR_HTTP, type ErrorCode } from '../../contracts/error-codes.js';

/** The only error type business code throws. Mapped to the standard error envelope by the global filter. */
export class AppError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
    opts?: { status?: number; retryable?: boolean },
  ) {
    super(message);
    this.name = 'AppError';
    this.status = opts?.status ?? ERROR_HTTP[code].status;
    this.retryable = opts?.retryable ?? ERROR_HTTP[code].retryable;
  }
}
