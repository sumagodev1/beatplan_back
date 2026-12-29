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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Path parameter that must be a UUID (VALIDATION_FAILED otherwise). */
export function uuidParam(value: string, name = 'id'): string {
  if (!UUID_RE.test(value))
    throw new AppError('VALIDATION_FAILED', `${name} must be a UUID`, [{ path: name, message: 'invalid' }]);
  // one spelling, as PostgreSQL writes it: ids are also compared as text (event data, audit, sets in memory)
  return value.toLowerCase();
}
