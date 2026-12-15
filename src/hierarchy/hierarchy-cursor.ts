import { AppError } from '../common/errors/app-error.js';

/**
 * Opaque keyset cursor of the traversal answers (`depth`, `name`, `id` of the last row): base64url JSON. Never trusted
 * beyond its shape — the values are bound parameters of the next page's keyset predicate.
 */
export type TraversalCursor = { depth: number; name: string; id: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeCursor(c: TraversalCursor): string {
  return Buffer.from(JSON.stringify([c.depth, c.name, c.id])).toString('base64url');
}

export function decodeCursor(raw: string | undefined): TraversalCursor | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (
      Array.isArray(v) &&
      v.length === 3 &&
      Number.isInteger(v[0]) &&
      typeof v[1] === 'string' &&
      typeof v[2] === 'string' &&
      UUID.test(v[2])
    ) {
      return { depth: v[0] as number, name: v[1], id: v[2] };
    }
  } catch {
    // fall through
  }
  throw new AppError('VALIDATION_FAILED', 'Invalid cursor', [{ path: 'cursor', message: 'invalid' }]);
}
