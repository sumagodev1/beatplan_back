import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { logger } from '../common/logging/logger.js';
import { markDatabaseError } from '../common/prisma-errors.js';

/** The session lock of the running work is gone: somebody else may hold it now, so nothing more may be written. */
export class SessionLockLostError extends Error {
  constructor(key: string, options?: ErrorOptions) {
    super(`The session lock "${key}" was lost`, options);
  }
}

type Held = {
  readonly key: string;
  readonly conn: pg.Client;
  readonly outer: Held | undefined;
  lost: Error | null;
  /** A write was refused because the lock was lost */
  refused: boolean;
  ended: boolean;
};
const als = new AsyncLocalStorage<Held>();

/** Every lock the running code works under (a lock may be taken while another one is held). */
function* held(): Generator<Held> {
  for (let l = als.getStore(); l; l = l.outer) if (!l.ended) yield l;
}

function refuse(l: Held): never {
  l.refused = true;
  throw new SessionLockLostError(l.key, { cause: l.lost });
}

/** Before a transaction is opened or the client is used: what is known already. */
export function assertSessionLock(): void {
  for (const l of held()) if (l.lost) refuse(l);
}

/**
 * Before a commit: asks the database, because a connection can also die without a word (network). The question and the
 * commit are two steps; what is left between them is one round trip instead of the length of the job.
 */
export async function confirmSessionLock(): Promise<void> {
  for (const l of held()) {
    if (!l.lost) await l.conn.query('SELECT 1').catch((e: unknown) => (l.lost ??= e as Error));
    if (l.lost) refuse(l);
  }
}

/** See PrismaService.withSessionLock. */
export async function runWithSessionLock<T>(
  o: { connectionString: string; timeoutMs: number; key: string },
  fn: () => Promise<T>,
): Promise<{ locked: true; value: T } | { locked: false }> {
  const conn = new pg.Client({
    connectionString: o.connectionString,
    connectionTimeoutMillis: o.timeoutMs,
    query_timeout: o.timeoutMs,
    keepAlive: true,
  });
  const lock: Held = { key: o.key, conn, outer: als.getStore(), lost: null, refused: false, ended: false };
  // Without a listener the 'error' of a connection the database closes (restart, failover, idle timeout) ends the
  // whole process. Registered before connect(), and never removed: end() can still report one.
  conn.on('error', (err) => {
    if (lock.ended || lock.lost) return;
    lock.lost = err;
    logger.error({ err, lock: o.key }, 'session lock lost: the database closed its connection');
  });
  try {
    await conn.connect().catch((e: unknown) => {
      throw markDatabaseError(e);
    });
    const r = await conn
      .query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [o.key])
      .catch((e: unknown) => {
        throw markDatabaseError(e);
      });
    if (!r.rows[0]?.ok) return { locked: false };
    const value = await als.run(lock, fn);
    // work that went on after a refusal (a step that failed on its own) is not the work of a whole run
    if (lock.refused) refuse(lock);
    return { locked: true, value };
  } finally {
    lock.ended = true;
    // given back before the connection closes: the next run must not find it still held
    if (!lock.lost) await conn.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
    await conn.end().catch(() => undefined);
  }
}
