import type { IsoDay } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import { livePlanKeys } from '../../planning/kpi-engine.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { visitInCategory } from '../../visits/visit-states.js';
import { countEach, countedItemsCte, countedVisitsCte, itemMeasures, visitMeasures } from './counted-sql.js';

/** Counts of the visits of one day; the first six are the KPIs of the same meaning (§2.4). */
export type DayVisits = {
  planned: number;
  done: number;
  plannedDone: number;
  unplannedDone: number;
  missed: number;
  productive: number;
  inProgress: number;
  open: number;
  /** Unplanned visits in any state, without the rejected ones */
  unplanned: number;
  /** Unplanned visits that were rejected: done or not, they are in no other count */
  rejected: number;
};
const KEYS = [
  ...(['planned', 'missed', 'done', 'plannedDone', 'unplannedDone', 'productive'] as const),
  ...(['inProgress', 'open', 'unplanned', 'rejected'] as const),
];
/**
 * Today's visits (P11-C78), one row per person: the cards, the monitoring of visits and the live team count here, with the
 * parts of the daily facts, so none of them can differ from the figure. Planned and missed come from the plan (a visit
 * moved to another day counts there), everything else from the visits.
 *
 * `visits` and `items` limit the rows: conditions on `v` (visits) and `i` (plan items) for the same people.
 */
export async function visitsOfDay(
  tx: Tx,
  date: IsoDay,
  today: IsoDay,
  only: { visits: Prisma.Sql; items: Prisma.Sql },
): Promise<Map<string, DayVisits>> {
  const { planned_visits, missed_visits } = itemMeasures(today);
  const rows = await tx.$queryRaw<({ user_id: string } & Record<keyof DayVisits, number | null>)[]>`
    WITH ${countedVisitsCte(Prisma.sql`visits v`, Prisma.sql`AND v.planned_date = ${date}::date AND ${only.visits}`)},
    ${countedItemsCte(
      await livePlanKeys(tx),
      Prisma.sql`plan_items i`,
      Prisma.sql`AND i.date = ${date}::date AND i.item_type = 'VISIT' AND ${only.items}`,
    )},
    st AS (
      SELECT v.user_id, ${visitInCategory(Prisma.sql`v`, 'IN_PROGRESS')} AS active,
             ${visitInCategory(Prisma.sql`v`, 'OPEN')} AS open, 'UNPLANNED_REJECTED' = ANY(v.flags) AS rejected,
             v.source = 'UNPLANNED' AS unplanned
        FROM visits v WHERE v.deleted_at IS NULL AND v.planned_date = ${date}::date AND ${only.visits}),
    n AS (
      SELECT user_id, ${countEach({ planned_visits, missed_visits })} FROM ii GROUP BY 1),
    d AS (
      SELECT user_id, ${countEach(visitMeasures)} FROM vv GROUP BY 1),
    o AS (
      SELECT user_id, count(*) FILTER (WHERE active AND NOT rejected)::int AS active,
             count(*) FILTER (WHERE open AND NOT rejected)::int AS open, count(*) FILTER (WHERE rejected)::int AS rejected,
             count(*) FILTER (WHERE unplanned AND NOT rejected)::int AS unplanned
        FROM st GROUP BY 1)
    SELECT user_id::text, n.planned_visits AS planned, n.missed_visits AS missed, d.completed_visits AS done,
           d.completed_planned_visits AS "plannedDone", d.unplanned_visits AS "unplannedDone",
           d.productive_visits AS productive, o.active AS "inProgress", o.open, o.unplanned, o.rejected
      FROM n FULL JOIN d USING (user_id) FULL JOIN o USING (user_id)`;
  return new Map(rows.map((r) => [r.user_id, sumOf([r])]));
}

/** The counts of these people on one day, by person; somebody without any visit is not in it. */
export function visitsOfPeople(
  tx: Tx,
  userIds: string[],
  date: IsoDay,
  today: IsoDay,
): Promise<Map<string, DayVisits>> {
  const of = (user: Prisma.Sql) => Prisma.sql`${user} = ANY(${userIds}::uuid[])`;
  return visitsOfDay(tx, date, today, { visits: of(Prisma.sql`v.user_id`), items: of(Prisma.sql`i.user_id`) });
}

/** Of `ids`, the visits whose planned work was moved and counts on its new day instead (`plannedOnceSql`). */
export async function movedVisitIds(tx: Tx, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await tx.$queryRaw<{ id: string }[]>`
    WITH ${countedItemsCte(
      await livePlanKeys(tx),
      Prisma.sql`visits v JOIN plan_items i ON i.visit_id = v.id`,
      Prisma.sql`AND v.id = ANY(${ids}::uuid[]) AND i.state <> 'CANCELLED'`,
    )}
    SELECT i.visit_id::text AS id FROM ii JOIN plan_items i ON i.id = ii.id GROUP BY 1 HAVING NOT bool_or(ii.once)`;
  return new Set(rows.map((r) => r.id));
}

/** The counts of these people together. */
export const sumOf = (rows: Iterable<Partial<Record<(typeof KEYS)[number], number | null>>>): DayVisits => {
  const list = [...rows];
  return Object.fromEntries(KEYS.map((k) => [k, list.reduce((a, r) => a + (r[k] ?? 0), 0)])) as DayVisits;
};
