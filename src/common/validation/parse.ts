import { Injectable, type ArgumentMetadata, type PipeTransform } from '@nestjs/common';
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

/**
 * A code or key in the path (a report code, a dataset key): PostgreSQL text can't hold a NUL character, so one is
 * refused with 400 `VALIDATION_FAILED` here instead of failing in the database (P11-B192).
 */
export function plainParam(value: string, name = 'code'): string {
  if (value.includes('\u0000'))
    throw new AppError('VALIDATION_FAILED', `${name} must not contain a NUL character`, [
      { path: name, message: 'invalid' },
    ]);
  return value;
}

/** `plainParam` as a pipe: `@Param('code', PlainParam) code: string` */
@Injectable()
export class PlainParam implements PipeTransform<string, string> {
  transform(value: string, meta: ArgumentMetadata): string {
    return plainParam(value, meta.data ?? 'param');
  }
}
