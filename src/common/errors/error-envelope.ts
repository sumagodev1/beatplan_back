import { HttpException, HttpStatus } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { ZodError } from 'zod';
import { ERROR_HTTP, type ErrorCode } from '../../contracts/error-codes.js';
import type { ErrorEnvelope } from '../../contracts/common.js';
import {
  CommitOutcomeUnknownError,
  isDatabaseBusy,
  isExclusionViolation,
  isInvalidText,
  isSerializationFailure,
  isUniqueViolation,
} from '../prisma-errors.js';
import { AppError } from './app-error.js';

export type MappedError = { status: number; body: ErrorEnvelope; unexpected: boolean; retryAfterSeconds?: number };
/** Retry-After of a 503 for a busy database */
export const BUSY_RETRY_SECONDS = 2;

const STATUS_TO_CODE: Record<number, ErrorCode> = {
  400: 'VALIDATION_FAILED',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'VALIDATION_FAILED',
  415: 'VALIDATION_FAILED',
  422: 'VALIDATION_FAILED',
  429: 'RATE_LIMITED',
};

export function zodIssues(err: ZodError): { path: string; message: string }[] {
  return err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}

/** Pure mapping from any thrown value to the standard error envelope (unit-tested). */
export function toErrorEnvelope(
  exception: unknown,
  requestId: string,
  request: { saved?: boolean; repeatable?: boolean } = {},
): MappedError {
  const build = (code: ErrorCode, message: string, details?: unknown, status?: number, retryable?: boolean) => ({
    status: status ?? ERROR_HTTP[code].status,
    body: {
      success: false as const,
      error: {
        code,
        message,
        ...(details === undefined ? {} : { details }),
        retryable: retryable ?? ERROR_HTTP[code].retryable,
      },
      meta: { requestId },
    },
  });

  if (exception instanceof AppError) {
    return {
      ...build(exception.code, exception.message, exception.details, exception.status, exception.retryable),
      unexpected: false,
    };
  }
  if (exception instanceof ZodError) {
    return { ...build('VALIDATION_FAILED', 'Request validation failed', zodIssues(exception)), unexpected: false };
  }
  if (exception instanceof ThrottlerException) {
    return { ...build('RATE_LIMITED', 'Too many requests, slow down'), unexpected: false };
  }
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    if (status >= 500) {
      return { ...build('INTERNAL_ERROR', 'Unexpected server error', undefined, status), unexpected: true };
    }
    const code = STATUS_TO_CODE[status] ?? 'VALIDATION_FAILED';
    const message = status === (HttpStatus.NOT_FOUND as number) ? 'Route not found' : exception.message;
    return { ...build(code, message, undefined, status), unexpected: false };
  }
  // A unique constraint that the service did not pre-check (e.g. idx_users_active_mobile) is a duplicate, not a 500.
  if (isUniqueViolation(exception)) {
    return { ...build('DUPLICATE', 'A record with the same unique value already exists'), unexpected: false };
  }
  // An exclusion constraint (overlapping effective-dated rows, e.g. hierarchy assignments) is a conflict, not a 500.
  if (isExclusionViolation(exception)) {
    return {
      ...build('CONFLICT', 'The dates overlap an existing record', { reason: 'OVERLAPPING_ASSIGNMENT' }),
      unexpected: false,
    };
  }
  // A NUL character the database cannot store (P11-B197 review F2): the request is wrong, not the server. The message
  // and the details name no value. Not when a part of the request is saved already (P11-B207): a 400 would say that
  // nothing happened
  if (!request.saved && isInvalidText(exception)) {
    return {
      ...build('VALIDATION_FAILED', 'The request contains a character that cannot be stored', {
        reason: 'INVALID_CHARACTER',
      }),
      unexpected: false,
    };
  }
  // Part of the request is saved, or nobody knows (no answer to COMMIT). "Try again" would save twice, unless the
  // request carries an Idempotency-Key: then the second attempt is told what happened to the first. This comes before
  // the deadlock answer below, which says "retry" as well.
  const failed = isDatabaseBusy(exception) || isSerializationFailure(exception);
  if (exception instanceof CommitOutcomeUnknownError || (request.saved && failed)) {
    const again = !!request.repeatable;
    return {
      ...build(
        'INTERNAL_ERROR',
        'The connection was interrupted while saving. Please check whether your change was saved before you repeat it.',
        { reason: 'RESULT_UNKNOWN', ...(again ? { retryAfterSeconds: BUSY_RETRY_SECONDS } : {}) },
        503,
        again,
      ),
      unexpected: true,
      ...(again ? { retryAfterSeconds: BUSY_RETRY_SECONDS } : {}),
    };
  }
  // A concurrent transaction won (Serializable conflict / deadlock): the client may simply retry.
  if (isSerializationFailure(exception)) {
    return {
      ...build('CONFLICT', 'The request conflicted with a concurrent change. Please retry.', undefined, 409, true),
      unexpected: false,
    };
  }
  // The database has no free connection, lost one, or the transaction ran over its time: nothing was saved, try again.
  // Known code with status 503 and a reason, so clients released before it retry as after any server error.
  if (isDatabaseBusy(exception)) {
    return {
      ...build(
        'INTERNAL_ERROR',
        'The server is busy. Please try again in a moment.',
        { reason: 'SERVER_BUSY', retryAfterSeconds: BUSY_RETRY_SECONDS },
        503,
        true,
      ),
      unexpected: true,
      retryAfterSeconds: BUSY_RETRY_SECONDS,
    };
  }
  // Body-parser errors (malformed JSON, payload too large) carry a numeric status/type.
  if (typeof exception === 'object' && exception !== null && 'type' in exception && 'status' in exception) {
    const status = Number((exception as { status: unknown }).status);
    if (status >= 400 && status < 500) {
      return { ...build('VALIDATION_FAILED', 'Malformed request body', undefined, status), unexpected: false };
    }
  }
  return { ...build('INTERNAL_ERROR', 'Unexpected server error'), unexpected: true };
}
