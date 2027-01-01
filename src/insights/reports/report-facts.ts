import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE } from '../../hierarchy/hierarchy-sql.js';
import { B3B_COLUMNS } from '../facts/facts-sql.js';
import type { Days } from '../kpi/figure-period.js';
import { isDynMeasure, measureOf } from '../kpi/catalogue.js';
import { among, inDays } from './report-datasets.js';
import type { ReportRun } from './report-types.js';

const PLAIN = /^[a-z][a-z0-9_]*$/;
/** Name of a measure in `dailyFacts`; the key of a field of a form can be longer than a name in PostgreSQL. */
export const factColumn = (measures: readonly string[], m: string): string =>
  isDynMeasure(m) ? `x${measures.indexOf(m)}` : m;

/** Why the facts of this day are not there: gone or never filled, else still being filled (`FigureEngine.gap`, §2.6). */
const gapOf = (run: ReportRun, day: Prisma.Sql): Prisma.Sql => {
  if (!run.ready) return Prisma.sql`'BUILDING'::text`;
  const { created, complete, oldest } = run.c.since;
  return Prisma.sql`CASE WHEN ${day} < ${created}::date THEN NULL WHEN ${day} < ${oldest}::date THEN 'RETENTION'
    WHEN ${day} < ${complete}::date THEN 'BUILDING' END`;
};

/** First day from which on nobody misses a fact; NULL = no day is missing. Either of the two can be without a value. */
export const factsFrom = (run: ReportRun): Prisma.Sql =>
  Prisma.sql`GREATEST(${run.c.since.complete}::date, ${run.c.since.oldest}::date)`;

/**
 * Daily facts of a run, one row per person and day, for every report that reads them (`FROM ${dailyFacts(…)} f`). Of
 * exactly one closed week a measure that the closure froze has its frozen value and every other one the value of today,
 * as in every figure of that week (§2.7). Beside each measure stands `<name>__r`, the reason why it is not known on that
 * day (the value must not be shown then), and `__gap` is the reason that holds for the whole day. A frozen value also has
 * the one of today beside it, `<name>__l`. `org_path` and `territory_path` are the structure that the closed week keeps:
 * a frozen value counts for a node by them, and its value of today by the structure as corrected.
 */
export function dailyFacts(
  run: ReportRun,
  measures: readonly string[],
  o: { raw?: readonly string[]; live?: boolean; closed?: readonly Days[] } = {},
): Prisma.Sql {
  // the closed weeks of which frozen measures are read; without `closed` the run itself, when it is one
  const weeks = o.live ? [] : (o.closed ?? (run.edition === 'CLOSED' ? [run.days] : []));
  const whole = weeks.some((w) => w.from === run.days.from && w.to === run.days.to);
  const inWeeks = (day: Prisma.Sql) =>
    Prisma.join(
      weeks.map((w) => Prisma.sql`${day} BETWEEN ${w.from}::date AND ${w.to}::date`),
      ' OR ',
    );
  const frozen = (m: string) => weeks.length > 0 && measureOf(m)?.frozen === true;
  const both = measures.some(frozen);
  const cols = measures.flatMap((m, i) => {
    const dyn = isDynMeasure(m);
    if (!dyn && !PLAIN.test(m)) throw new Error(`bad measure: ${m}`);
    const a = frozen(m) ? 'k' : 'l';
    const t = Prisma.raw(a);
    const gap = frozen(m)
      ? Prisma.sql`NULL::text`
      : gapOf(run, both ? Prisma.sql`COALESCE(l.date, k.date)` : Prisma.sql`l.date`);
    const c = Prisma.raw(`${a}."${m}"`);
    // a day without a row in this edition had nothing of the measure; one whose source was deleted is not known
    const there = both ? Prisma.sql`${t}.user_id IS NOT NULL AND` : Prisma.empty;
    const [value, missing] = dyn
      ? [
          Prisma.sql`COALESCE((${t}.dyn ->> ${m})::numeric, 0)`,
          Prisma.sql`CASE WHEN ${there} NOT (${t}.dyn ? ${m}) THEN 'BUILDING' END`,
        ]
      : (B3B_COLUMNS as readonly string[]).includes(m)
        ? [Prisma.sql`COALESCE(${c}, 0)`, null]
        : [
            both ? Prisma.sql`CASE WHEN ${t}.user_id IS NULL THEN 0 ELSE ${c} END` : c,
            Prisma.sql`CASE WHEN ${there} ${c} IS NULL THEN 'RETENTION' END`,
          ];
    const as = dyn ? `x${i}` : m;
    if (frozen(m) && !whole) {
      // only some days are of a closed week: the others have their value of today
      const day = Prisma.sql`COALESCE(l.date, k.date)`;
      const pick = (x: string) =>
        dyn ? Prisma.sql`(${Prisma.raw(x)}.dyn ->> ${m})::numeric` : Prisma.raw(`${x}."${m}"`);
      const name = dyn ? `x${i}` : m;
      return [
        Prisma.sql`COALESCE(CASE WHEN ${inWeeks(day)} THEN ${pick('k')} ELSE ${pick('l')} END, 0) AS ${Prisma.raw(`"${name}"`)}`,
        Prisma.sql`CASE WHEN NOT (${inWeeks(day)}) THEN ${gapOf(run, day)} END AS ${Prisma.raw(`"${name}__r"`)}`,
        Prisma.sql`COALESCE(${pick('l')}, 0) AS ${Prisma.raw(`"${name}__l"`)}`,
      ];
    }
    const now = dyn ? Prisma.sql`(l.dyn ->> ${m})::numeric` : Prisma.raw(`l."${m}"`);
    return [
      Prisma.sql`${value} AS ${Prisma.raw(`"${as}"`)}`,
      Prisma.sql`${missing ? Prisma.sql`COALESCE(${gap}, ${missing})` : gap} AS ${Prisma.raw(`"${as}__r"`)}`,
      ...(frozen(m) ? [Prisma.sql`COALESCE(${now}, 0) AS ${Prisma.raw(`"${as}__l"`)}`] : []),
    ];
  });
  for (const r of o.raw ?? []) {
    if (!PLAIN.test(r)) throw new Error(`bad column: ${r}`);
    cols.push(Prisma.raw(`l."${r}"`));
  }
  const of = (edition: string) => Prisma.sql`t.edition = ${edition}
    AND t.date BETWEEN ${run.days.from}::date AND ${run.days.to}::date ${among(run, Prisma.sql`t.user_id`)}`;
  if (!both)
    return Prisma.sql`(SELECT l.user_id, l.date, l.org_node_id, l.territory_node_id,
             NULL::uuid[] AS org_path, NULL::uuid[] AS territory_path,
             ${gapOf(run, Prisma.sql`l.date`)} AS "__gap", ${Prisma.join(cols, ', ')}
        FROM (SELECT t.* FROM kpi_daily_facts t WHERE ${of('LIVE')}) l)`;
  return Prisma.sql`(SELECT COALESCE(l.user_id, k.user_id) AS user_id, COALESCE(l.date, k.date) AS date,
             COALESCE(l.org_node_id, k.org_node_id) AS org_node_id,
             COALESCE(l.territory_node_id, k.territory_node_id) AS territory_node_id, k.org_path, k.territory_path,
             ${gapOf(run, Prisma.sql`COALESCE(l.date, k.date)`)} AS "__gap", ${Prisma.join(cols, ', ')}
        FROM (SELECT t.* FROM kpi_daily_facts t WHERE ${of('LIVE')}) l
        FULL JOIN (SELECT t.* FROM kpi_daily_facts t WHERE ${of('CLOSED')}
                     ${whole ? Prisma.empty : Prisma.sql`AND (${inWeeks(Prisma.sql`t.date`)})`}) k ON k.user_id = l.user_id AND k.date = l.date)`;
}

/**
 * Why a sum over the days from `from` on is not known for this person, when `why` is the gap of these days (§2.6): who
 * came after the last day that is not filled misses none of them, and who came after the last day that is gone misses only
 * days that are still being filled.
 */
export const lostSql = (run: ReportRun, user: Prisma.Sql, from: Prisma.Sql, why: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`CASE WHEN ${why} IS NOT NULL THEN (
     SELECT CASE WHEN ${why} = 'RETENTION' AND NOT bool_or(pa.effective_from < ${run.c.since.oldest}::date) THEN 'BUILDING'
                 ELSE ${why} END
       FROM node_user_assignments pa
      WHERE pa.user_id = ${user} AND pa.tree_key = ${REPORTING_TREE} AND pa.is_primary
        AND pa.effective_from < ${factsFrom(run)}
        AND (pa.effective_to IS NULL OR pa.effective_to >= ${from})
     HAVING count(*) > 0) END`;

/**
 * Why a value of the daily location summary `s` is not known, for a fact `f` with `distance_km`: deleted together with
 * the positions, or not made yet (the summary of today comes at night, its distance is known before).
 */
export const summaryGap = (
  run: ReportRun,
): Prisma.Sql => Prisma.sql`CASE WHEN s.id IS NULL THEN COALESCE(f."distance_km__r",
  CASE WHEN f.distance_km > 0 THEN CASE WHEN f.date < ${run.c.today}::date THEN 'RETENTION' ELSE 'BUILDING' END END) END`;

/**
 * The location summaries of the run, for a join by person and day. Read once for the period (OFFSET 0) in a dataset with
 * `once`: joined row by row, PostgreSQL without statistics may take the index by day and read everybody for each row.
 */
export const locationSummaries = (run: ReportRun): Prisma.Sql => Prisma.sql`(
  SELECT sm.id, sm.user_id, sm.date, sm.first_at, sm.last_at, sm.samples, sm.stops, sm.moving_minutes, sm.idle_minutes,
         sm.mock_count
    FROM location_daily_summaries sm WHERE ${inDays(run, Prisma.sql`sm.date`)} ${among(run, Prisma.sql`sm.user_id`)}
  OFFSET 0)`;

/** The worst of several reasons in SQL: gone wins over still coming, as in the figures. */
export const worstOf = (reasons: readonly Prisma.Sql[]): Prisma.Sql =>
  reasons.length ? Prisma.sql`GREATEST(${Prisma.join([...reasons], ', ')})` : Prisma.sql`NULL::text`;
