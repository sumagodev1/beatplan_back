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

const BUSY_CODES = new Set([
  'P1001', // not reachable
  'P1002',
  'P1008',
  'P1017', // server closed the connection
  'P2024', // no free connection in the pool
  'P2037', // too many connections
  '53300', // too many connections (PostgreSQL)
  '57P01', // the server is shutting down
  '57P02',
  '57P03', // the server is starting
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
]);
const BUSY_KINDS = new Set(['TooManyConnections', 'DatabaseNotReachable', 'ConnectionClosed', 'SocketTimeout']);

/**
 * The database could not serve the request right now (no free connection, connection lost, transaction over its time):
 * nothing was saved and the same request may work a moment later. A transaction used after its end ("already closed …
 * could not perform operation") is a mistake in the code and stays an unexpected error.
 */
export function isDatabaseBusy(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const x = e as {
    code?: unknown;
    message?: unknown;
    cause?: { kind?: unknown; code?: unknown; originalCode?: unknown };
    meta?: { driverAdapterError?: { cause?: { kind?: unknown; code?: unknown; originalCode?: unknown } } };
  };
  const msg = typeof x.message === 'string' ? x.message : '';
  if (x.code === 'P2028')
    return /Unable to start a transaction|expired transaction|timeout for this transaction/i.test(msg);
  if (typeof x.code === 'string' && BUSY_CODES.has(x.code)) return true;
  for (const c of [x.cause, x.meta?.driverAdapterError?.cause]) {
    if (!c || typeof c !== 'object') continue;
    if (typeof c.kind === 'string' && BUSY_KINDS.has(c.kind)) return true;
    if ([c.code, c.originalCode].some((k) => typeof k === 'string' && BUSY_CODES.has(k))) return true;
  }
  return /Connection terminated|timeout exceeded when trying to connect|too many (clients|connections)/i.test(msg);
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

/**
 * Exclusion-constraint violation (PostgreSQL SQLSTATE 23P01, e.g. two overlapping primary assignments of one person
 * that a concurrent write slipped past the service checks), also surfaced as a nested driver-adapter error.
 */
export function isExclusionViolation(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const code = (e as { code?: unknown }).code;
  if (code === '23P01') return true;
  const meta = (e as { meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } } }).meta;
  if (meta?.code === '23P01' || meta?.driverAdapterError?.cause?.originalCode === '23P01') return true;
  const msg = (e as { message?: unknown }).message;
  return typeof msg === 'string' && msg.includes('conflicting key value violates exclusion constraint');
}

/**
 * A failure worth retrying a background job for (import runner, review M9): serialization failure / deadlock, a
 * transaction that timed out or was closed under it, a pool timeout or a dropped connection.
 */
export function isRetryableDbError(e: unknown): boolean {
  if (isSerializationFailure(e)) return true;
  if (typeof e !== 'object' || e === null) return false;
  const code = (e as { code?: unknown }).code;
  if (
    typeof code === 'string' &&
    [
      'P1001',
      'P1002',
      'P1008',
      'P1017',
      'P2024',
      'P2028',
      'ECONNRESET',
      'ECONNREFUSED',
      '57P01',
      '08006',
      '08003',
    ].includes(code)
  )
    return true;
  const msg = (e as { message?: unknown }).message;
  return (
    typeof msg === 'string' &&
    /Transaction (already closed|API error)|timed out fetching a new connection|Connection terminated|ECONNRESET|Server has closed the connection/i.test(
      msg,
    )
  );
}
