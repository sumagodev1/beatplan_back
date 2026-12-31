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
]);
/** Codes of the network, also used by Redis, the object store, …: a sign only on an error of the database connection. */
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE']);
const BUSY_KINDS = new Set(['TooManyConnections', 'DatabaseNotReachable', 'ConnectionClosed', 'SocketTimeout']);
const BUSY_TEXT =
  /Connection terminated|Client has encountered a connection error|timeout exceeded when trying to connect|too many (clients|connections)|Server has closed the connection/i;

/** Errors that came out of the database driver (markDatabaseErrors in prisma.service.ts, withSessionLock). */
const fromDatabase = new WeakSet<object>();
export function markDatabaseError<E>(e: E): E {
  if (typeof e === 'object' && e !== null) fromDatabase.add(e);
  return e;
}
const isDatabaseError = (e: object): boolean =>
  fromDatabase.has(e) || /^(PrismaClient|DriverAdapterError)/.test(String((e as { name?: unknown }).name));

type Coded = { code?: unknown; originalCode?: unknown; kind?: unknown };
/** Codes and kinds of an error, its cause and the driver's error inside it. */
function signsOf(e: object): { codes: string[]; kinds: string[]; text: string } {
  const x = e as Coded & {
    message?: unknown;
    cause?: Coded & { cause?: Coded };
    meta?: { driverAdapterError?: { cause?: Coded } };
  };
  const all = [x, x.cause, x.cause?.cause, x.meta?.driverAdapterError?.cause].filter(
    (c): c is Coded => typeof c === 'object' && c !== null,
  );
  const texts = (list: unknown[]) => list.filter((v): v is string => typeof v === 'string');
  return {
    codes: texts(all.flatMap((c) => [c.code, c.originalCode])),
    kinds: texts(all.map((c) => c.kind)),
    text: typeof x.message === 'string' ? x.message : '',
  };
}

const TX_OVER_TIME = /expired transaction|timeout for this transaction/i;

/** PostgreSQL ended a statement that ran longer than `statement_timeout` (not one that somebody cancelled). */
export function isStatementTimeout(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const { codes, text } = signsOf(e);
  const x = e as { meta?: { driverAdapterError?: { cause?: { originalMessage?: unknown } } } };
  const original = x.meta?.driverAdapterError?.cause?.originalMessage;
  return (
    codes.includes('57014') && /statement timeout/i.test(`${text} ${typeof original === 'string' ? original : ''}`)
  );
}

/**
 * The database could not serve the request right now (no free connection, connection lost, transaction over its time).
 * The same request may work a moment later. A transaction used after its end ("already closed … could not perform
 * operation") is a mistake in the code and stays an unexpected error; so do Redis, file storage and other services.
 */
export function isDatabaseBusy(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const { codes, kinds, text } = signsOf(e);
  if (codes.includes('P2028')) return /Unable to start a transaction/i.test(text) || TX_OVER_TIME.test(text);
  if (isStatementTimeout(e)) return true;
  return (
    codes.some((c) => BUSY_CODES.has(c)) ||
    kinds.some((k) => BUSY_KINDS.has(k)) ||
    BUSY_TEXT.test(text) ||
    (isDatabaseError(e) && codes.some((c) => NETWORK_CODES.has(c)))
  );
}

/** The transaction itself took too long. Its work would take as long again: not the same as a database that is busy. */
export function isOverTime(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const { codes, text } = signsOf(e);
  return (codes.includes('P2028') && TX_OVER_TIME.test(text)) || isStatementTimeout(e);
}

/**
 * An error of COMMIT after which the transaction is certainly not saved: PostgreSQL answered with an error of its own
 * (deferred constraint, serialization), or the time was over and it was rolled back. Any other error of COMMIT leaves
 * it open, because the answer never came.
 */
export function isRolledBack(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  if (isUniqueViolation(e) || isExclusionViolation(e) || isSerializationFailure(e) || isStatementTimeout(e))
    return true;
  const { codes, text } = signsOf(e);
  if (codes.includes('P2028')) return TX_OVER_TIME.test(text);
  return codes.some((c) => /^(2[0-9A-Z]|4[0-9]|P0)[0-9A-Z]{3}$/.test(c) || c === 'P2003' || c === 'P2004');
}

/** The connection was lost while a transaction was being committed: it may be saved or not. */
export class CommitOutcomeUnknownError extends Error {
  constructor(cause: unknown) {
    super(`No answer to COMMIT: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'CommitOutcomeUnknownError';
  }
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
 * The database cannot store a value as it was sent (SQLSTATE class 22: a NUL character, a number out of range), or the
 * value is nested too deep to be read. Sending the same again does not help.
 */
export function isUnstorableValue(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  if (e instanceof RangeError) return true;
  return signsOf(e).codes.some((c) => /^22[0-9A-Z]{3}$/.test(c) || c === 'P2000' || c === 'P2023');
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
  // the runner marks its rows in the same transaction, so running it again finds out whether it was saved
  if (e instanceof CommitOutcomeUnknownError) return isRetryableDbError(e.cause);
  if (isSerializationFailure(e) || isDatabaseBusy(e)) return true;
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

/**
 * Text that PostgreSQL cannot store (P11-B197 review F2): a NUL character in a string (SQLSTATE 22021, invalid byte
 * sequence) or in JSON (22P05, unsupported Unicode escape `\u0000`), also as a nested driver-adapter error or the
 * cause of another error. A request answers 400 for it; nothing of the value goes into the answer or the log.
 */
export function isInvalidText(e: unknown, depth = 0): boolean {
  if (typeof e !== 'object' || e === null || depth > 3) return false;
  const codes = ['22021', '22P05'];
  const code = (e as { code?: unknown }).code;
  if (typeof code === 'string' && codes.includes(code)) return true;
  const meta = (e as { meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } } }).meta;
  const adapterCode = meta?.driverAdapterError?.cause?.originalCode;
  if (
    (typeof meta?.code === 'string' && codes.includes(meta.code)) ||
    (typeof adapterCode === 'string' && codes.includes(adapterCode))
  )
    return true;
  const msg = (e as { message?: unknown }).message;
  if (
    typeof msg === 'string' &&
    (msg.includes('invalid byte sequence for encoding "UTF8": 0x00') ||
      msg.includes('unsupported Unicode escape sequence'))
  )
    return true;
  return isInvalidText((e as { cause?: unknown }).cause, depth + 1);
}

/**
 * The code of a database error for a log line (SQLSTATE, a Prisma code, else the error's name): never its message,
 * which can hold values of the statement (G3 of the P11-B202 review).
 */
export function dbErrorCode(e: unknown): string {
  if (typeof e !== 'object' || e === null) return 'UNKNOWN';
  const meta = (e as { meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } } }).meta;
  for (const c of [meta?.driverAdapterError?.cause?.originalCode, meta?.code, (e as { code?: unknown }).code])
    if (typeof c === 'string' && c) return c;
  return (e as { name?: unknown }).name === undefined ? 'UNKNOWN' : String((e as { name?: unknown }).name);
}
