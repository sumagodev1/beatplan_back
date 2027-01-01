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
 *
 * `hashGroups`: rows are added up by hashing, for very many rows in few groups. Where PostgreSQL expects a handful of rows
 * it sorts them first, which for a year of days of everybody goes to the disk.
 */
export function withoutNestedLoops<T>(
  tx: Tx,
  ask: () => Promise<T>,
  o: { hashOnly?: boolean; hashGroups?: boolean } = {},
): Promise<T> {
  const ways = [
    'enable_nestloop',
    ...(o.hashOnly ? ['enable_mergejoin'] : []),
    ...(o.hashGroups ? ['enable_sort'] : []),
  ];
  return without(tx, ways, ask);
}

/**
 * Runs `ask` so that rows asked for in the order of an index are read by this index. ORDER BY alone does not say so:
 * where PostgreSQL expects one row, sorting costs nothing, and it takes any index and sorts what may be all rows of an
 * organization, again for each row outside. A sort that no index saves is still made.
 */
export function inIndexOrder<T>(tx: Tx, ask: () => Promise<T>): Promise<T> {
  return without(tx, ['enable_sort'], ask);
}

async function without<T>(tx: Tx, ways: string[], ask: () => Promise<T>): Promise<T> {
  await tx.$executeRaw`SAVEPOINT without_ways`;
  try {
    // jit: a way that cannot be avoided gets a very high cost, for which PostgreSQL would compile the statement first
    await tx.$executeRaw`SELECT set_config(way, 'off', true) FROM unnest(${[...ways, 'jit']}::text[]) AS way`;
    return await ask();
  } finally {
    // a rollback, not only a release: that would keep the setting. A lost connection has nothing left to undo
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT without_ways`.catch(() => undefined);
    await tx.$executeRaw`RELEASE SAVEPOINT without_ways`.catch(() => undefined);
  }
}
