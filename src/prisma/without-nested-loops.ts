import type { Tx } from './prisma.service.js';

/**
 * Runs `ask` with hash joins instead of nested loops, for a statement over many rows whose number PostgreSQL can only
 * guess: a long list of ids compared with statistics older than it, or several results made on the way. Without
 * statistics (right after a large import) it guesses one row and joins them row by row, which never ends for thousands of
 * people. Hash joins are as fast when the statistics are there. The setting holds for `ask` only: it is undone with the
 * savepoint, also when `ask` fails or runs out of time.
 *
 * `hashOnly`: no merge joins either, for many rows with the same key joined with a table of which only a few rows count.
 * For each of the many a merge join goes back and reads on to the next row that counts, which can be the end of the table
 * (without statistics: 50 people joined with the tree read it up to 350 times).
 */
export async function withoutNestedLoops<T>(tx: Tx, ask: () => Promise<T>, o: { hashOnly?: boolean } = {}): Promise<T> {
  await tx.$executeRaw`SAVEPOINT without_loops`;
  try {
    await tx.$executeRaw`SET LOCAL enable_nestloop = off`;
    if (o.hashOnly) await tx.$executeRaw`SET LOCAL enable_mergejoin = off`;
    // a nested loop that cannot be avoided gets a very high cost, for which PostgreSQL would compile the statement first
    await tx.$executeRaw`SET LOCAL jit = off`;
    return await ask();
  } finally {
    // a rollback, not only a release: that would keep the setting. A lost connection has nothing left to undo
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT without_loops`.catch(() => undefined);
    await tx.$executeRaw`RELEASE SAVEPOINT without_loops`.catch(() => undefined);
  }
}
