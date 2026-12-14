/** Prisma error helpers (unique violation = P2002, also surfaced as raw 23505 through driver adapters). */
export function isUniqueViolation(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const code = (e as { code?: unknown }).code;
  if (code === 'P2002' || code === '23505') return true;
  const msg = (e as { message?: unknown }).message;
  return typeof msg === 'string' && msg.includes('Unique constraint failed');
}

/**
 * Serialization failure / deadlock of a concurrent transaction (Prisma P2034, PostgreSQL SQLSTATE 40001 / 40P01, also
 * surfaced as a nested driver-adapter error). Safe to retry the whole transaction.
 */
export function isSerializationFailure(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const code = (e as { code?: unknown }).code;
  if (code === 'P2034' || code === '40001' || code === '40P01') return true;
  const meta = (e as { meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } } }).meta;
  const adapterCode = meta?.driverAdapterError?.cause?.originalCode;
  if (meta?.code === '40001' || adapterCode === '40001' || adapterCode === '40P01') return true;
  const msg = (e as { message?: unknown }).message;
  return (
    typeof msg === 'string' &&
    (msg.includes('could not serialize access') || msg.includes('write conflict or a deadlock'))
  );
}

/** Runs `fn` again (once by default) when it fails with a serialization failure; any other error propagates. */
export async function retryOnSerializationFailure<T>(fn: () => Promise<T>, retries = 1): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= retries || !isSerializationFailure(e)) throw e;
    }
  }
}
