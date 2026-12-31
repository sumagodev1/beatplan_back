import type { IsoDay } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import { countedItemSql, plannedOnceSql } from '../../planning/kpi-engine.js';
import { missedExceptionSql, missedItemSql, pendingItemSql } from '../../planning/plan-item-states.js';
import { visitPlannedSql } from '../../visits/visit-counts.js';

/**
 * Which plan items and visits a figure counts (PHASE11_CONTRACT §2.4, §4.2a). The daily facts add them up, the reports
 * show them one by one: both ask here, so a list and the figure above it can not differ in the rule.
 *
 * `from` names the rows: `p JOIN visits v ON …` for (person, day) pairs, `visits v` with a `where` for a period.
 */
const NONE = Prisma.empty;

/** States of a visit that count as done, by the category in the workflow version of the visit. */
const doneStates = Prisma.sql`
  SELECT wd.version, s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
   WHERE wd.key = 'visit' AND s ->> 'category' = 'DONE'`;

/**
 * Two parts of a WITH list, `done` and `vv`: visits (alias `v`) with their planned date as day, category DONE, never a
 * rejected unplanned visit.
 */
export const countedVisitsCte = (from: Prisma.Sql, where: Prisma.Sql = NONE): Prisma.Sql => Prisma.sql`
  done AS (${doneStates}),
  vv AS (
    SELECT v.id, v.user_id, v.planned_date AS date, v.outcome, v.productive, v.customer_id, v.duration_min,
           ${visitPlannedSql(Prisma.sql`v`)} AS planned
      FROM ${from}
     WHERE v.deleted_at IS NULL AND NOT ('UNPLANNED_REJECTED' = ANY(v.flags))
       AND EXISTS (SELECT 1 FROM done WHERE done.version = v.workflow_version AND done.code = v.status) ${where})`;

/**
 * One part of a WITH list, `ii`: items (alias `i`) of plans in force (alias `pl`), weekly items and those of own daily
 * plans. `once` = this item is the one that counts for its visit (countedItemSql / plannedOnceSql, as the week closure).
 */
export const countedItemsCte = (
  liveKeys: readonly string[],
  from: Prisma.Sql,
  where: Prisma.Sql = NONE,
): Prisma.Sql => Prisma.sql`
  ii AS (
    SELECT i.id, i.user_id, i.date, i.item_type, i.state, i.plan_id, i.customer_id, i.beat_id, i.visit_id, i.sequence,
           i.time_from, i.time_to,
           ${plannedOnceSql(Prisma.sql`i`, Prisma.sql`pl`, [...liveKeys])} AS once,
           ${missedExceptionSql(Prisma.sql`i`)} AS missed_ex,
           EXISTS (SELECT 1 FROM carry_forward_records cf
                    WHERE cf.from_item_id = i.id AND cf.decision = 'CARRY_FORWARD') AS carried
      FROM ${from}
      JOIN plans pl ON pl.id = i.plan_id AND pl.deleted_at IS NULL AND ${countedItemSql(Prisma.sql`i`, Prisma.sql`pl`)}
           AND (pl.workflow_version || ':' || pl.status) = ANY(${liveKeys}::text[])
     WHERE i.deleted_at IS NULL ${where})`;

/**
 * Two parts of a WITH list after `vv`: `ls`, the latest submission of each form of a visit, and `fv`, the numbers in
 * these fields (`f`, `x`) per visit. A field left empty in the latest one is no value (review R3); the same field in two
 * different forms of one visit is there twice and both are added (§2.4 v2.2).
 */
export const visitFieldsCte = (fields: readonly string[]): Prisma.Sql => Prisma.sql`
  ls AS (
    SELECT DISTINCT ON (fs.record_id, fs.form_key) vv.id AS visit_id, vv.user_id, vv.date, fs.data
      FROM vv JOIN form_submissions fs ON fs.record_id = vv.id AND fs.entity_key = 'visit'
     ORDER BY fs.record_id, fs.form_key, fs.created_at DESC, fs.id DESC),
  fv AS (
    SELECT ls.visit_id, ls.user_id, ls.date, fk.f,
           CASE WHEN (ls.data ->> fk.f) ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (ls.data ->> fk.f)::numeric END AS x
      FROM ls CROSS JOIN unnest(${[...fields]}::text[]) AS fk(f)
     WHERE ls.data ? fk.f)`;

/** Measures that count rows of `ii`: which of them are in it. */
export function itemMeasures(today: IsoDay) {
  const visit = Prisma.sql`item_type = 'VISIT'`;
  const once = Prisma.sql`${visit} AND once`;
  const [state, date] = [Prisma.sql`state`, Prisma.sql`date`];
  return {
    planned_visits: once,
    /** today counts only what is settled already */
    planned_to_date: Prisma.sql`${once} AND (date < ${today}::date
      OR (date = ${today}::date AND state NOT IN ('PLANNED', 'PENDING')))`,
    missed_visits: Prisma.sql`${once} AND ${missedItemSql(state, Prisma.sql`missed_ex`)}`,
    pending_visits: Prisma.sql`${once} AND ${pendingItemSql(state, date, today)}`,
    carry_forward_count: Prisma.sql`${visit} AND state NOT IN ('EXECUTED', 'CANCELLED') AND carried`,
    rescheduled_visits: Prisma.sql`${visit} AND state = 'RESCHEDULED'`,
    reassigned_visits: Prisma.sql`${visit} AND state = 'REASSIGNED'`,
    planned_activities: Prisma.sql`item_type = 'ACTIVITY' AND state <> 'CANCELLED'`,
    activities_done: Prisma.sql`item_type = 'ACTIVITY' AND state = 'EXECUTED'`,
  };
}

/** Measures that count rows of `vv`: which of them are in it. */
export const visitMeasures = {
  completed_visits: Prisma.sql`TRUE`,
  completed_planned_visits: Prisma.sql`planned`,
  unplanned_visits: Prisma.sql`NOT planned`,
  productive_visits: Prisma.sql`productive`,
};

/** `count(*) FILTER (…) AS measure` for each of these measures. */
export const countEach = (measures: Record<string, Prisma.Sql>): Prisma.Sql =>
  Prisma.join(
    Object.entries(measures).map(
      ([m, is]) => Prisma.sql`count(*) FILTER (WHERE ${is})::int AS ${Prisma.raw(`"${m}"`)}`,
    ),
    ', ',
  );
