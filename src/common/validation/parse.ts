import type { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { zodIssues } from '../errors/error-envelope.js';

/** Validates untrusted input with a contract schema; throws VALIDATION_FAILED with field details. */
export function parseOrThrow<S extends z.ZodType>(
  schema: S,
  input: unknown,
  message = 'Request validation failed',
): z.output<S> {
  const r = schema.safeParse(input);
  if (!r.success) throw new AppError('VALIDATION_FAILED', message, zodIssues(r.error));
  return r.data;
}
