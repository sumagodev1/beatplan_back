import { Prisma } from '../generated/prisma/client.js';

const COLUMN = /^[a-z_]\w*\.[a-z_]\w*$/;

/**
 * `COALESCE(a, b)` of two columns, for a condition on a column of a table: `i.id = ${orElse('e.item_id', 'w.item_id')}`.
 *
 * PostgreSQL may use such a condition with an index only when it cannot reveal a value before the policy of the table was
 * checked. It accepts CASE for that, but not COALESCE: on a table with row-level security, `i.id = COALESCE(…)` reads all
 * rows of the organization, and once per row of the other side inside a subquery.
 *
 * Only columns: `a` stands in the statement twice, which would run a subquery or a function twice.
 */
export function orElse(a: string, b: string): Prisma.Sql {
  for (const x of [a, b]) if (!COLUMN.test(x)) throw new Error(`not a column: ${x}`);
  return Prisma.raw(`(CASE WHEN ${a} IS NULL THEN ${b} ELSE ${a} END)`);
}
