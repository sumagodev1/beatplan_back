import { Prisma } from '../generated/prisma/client.js';

/**
 * When a planned visit counts as pending or missed (§2.4): one definition for the facts (facts-sql.ts), the calendar's
 * items and the map's layers, so the three never disagree. Arguments are SQL expressions of the plan item.
 */

/** A MISSED exception was raised on the item, or on the item it was carried forward from. */
export function missedExceptionSql(item: Prisma.Sql): Prisma.Sql {
  // two plain lookups: for a list of two PostgreSQL without statistics reads all exceptions of the organization per item
  const of = (id: string) => Prisma.sql`EXISTS (SELECT 1 FROM exception_events e
                    WHERE e.plan_item_id = ${item}.${Prisma.raw(id)} AND e.kind = 'MISSED')`;
  return Prisma.sql`(${of('id')} OR ${of('source_item_id')})`;
}

/** Pending: waiting (PENDING), or still PLANNED on a day before today. */
export function pendingItemSql(state: Prisma.Sql, date: Prisma.Sql, today: string): Prisma.Sql {
  return Prisma.sql`(${state} = 'PENDING' OR (${state} = 'PLANNED' AND ${date} < ${today}::date))`;
}

/** Missed: not executed or cancelled, and MISSED itself or with a MISSED exception (`missedEx`). */
export function missedItemSql(state: Prisma.Sql, missedEx: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(${state} NOT IN ('EXECUTED', 'CANCELLED') AND (${state} = 'MISSED' OR ${missedEx}))`;
}

/** The pending_visits layer of the calendar and the map: pending or missed. */
export function pendingOrMissedSql(
  state: Prisma.Sql,
  date: Prisma.Sql,
  missedEx: Prisma.Sql,
  today: string,
): Prisma.Sql {
  return Prisma.sql`(${pendingItemSql(state, date, today)} OR ${missedItemSql(state, missedEx)})`;
}
