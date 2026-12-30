import { Prisma } from '../../generated/prisma/client.js';
import { B3B_COLUMNS } from '../facts/facts-sql.js';
import { isDynMeasure, measureOf } from '../kpi/catalogue.js';
import { among } from './report-datasets.js';
import type { ReportRun } from './report-types.js';

const PLAIN = /^[a-z][a-z0-9_]*$/;
/** Name of a measure in `dailyFacts`; the key of a field of a form can be longer than a name in PostgreSQL. */
export const factColumn = (measures: readonly string[], m: string): string =>
  isDynMeasure(m) ? `x${measures.indexOf(m)}` : m;

/** Why the facts of this day are not there: still being filled, or older than what was filled (§2.6). */
const gapOf = (run: ReportRun, day: Prisma.Sql): Prisma.Sql => {
  if (!run.ready) return Prisma.sql`'BUILDING'::text`;
  const { created, complete, oldest } = run.c.since;
  if (!complete) return Prisma.sql`NULL::text`;
  return Prisma.sql`CASE WHEN ${day} >= ${created}::date AND ${day} < ${complete}::date
    THEN CASE WHEN ${day} < ${oldest}::date THEN 'RETENTION' ELSE 'BUILDING' END END`;
};

/**
 * Daily facts of a run, one row per person and day, for every report that reads them (`FROM ${dailyFacts(…)} f`). Of
 * exactly one closed week a measure that the closure froze has its frozen value and every other one the value of today,
 * as in every figure of that week (§2.7). Beside each measure stands `<name>__r`, the reason why it is not known on that
 * day (the value must not be shown then), and `__gap` is the reason that holds for the whole day.
 */
export function dailyFacts(
  run: ReportRun,
  measures: readonly string[],
  o: { raw?: readonly string[]; live?: boolean } = {},
): Prisma.Sql {
  const frozen = (m: string) => run.edition === 'CLOSED' && !o.live && measureOf(m)?.frozen === true;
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
    return [
      Prisma.sql`${value} AS ${Prisma.raw(`"${as}"`)}`,
      Prisma.sql`${missing ? Prisma.sql`COALESCE(${gap}, ${missing})` : gap} AS ${Prisma.raw(`"${as}__r"`)}`,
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
             ${gapOf(run, Prisma.sql`l.date`)} AS "__gap", ${Prisma.join(cols, ', ')}
        FROM (SELECT t.* FROM kpi_daily_facts t WHERE ${of('LIVE')}) l)`;
  return Prisma.sql`(SELECT COALESCE(l.user_id, k.user_id) AS user_id, COALESCE(l.date, k.date) AS date,
             COALESCE(l.org_node_id, k.org_node_id) AS org_node_id,
             COALESCE(l.territory_node_id, k.territory_node_id) AS territory_node_id,
             ${gapOf(run, Prisma.sql`COALESCE(l.date, k.date)`)} AS "__gap", ${Prisma.join(cols, ', ')}
        FROM (SELECT t.* FROM kpi_daily_facts t WHERE ${of('LIVE')}) l
        FULL JOIN (SELECT t.* FROM kpi_daily_facts t WHERE ${of('CLOSED')}) k ON k.user_id = l.user_id AND k.date = l.date)`;
}

/**
 * Why a value of the daily location summary `s` is not known, for a fact `f` with `distance_km`: deleted together with
 * the positions, or not made yet (the summary of today comes at night, its distance is known before).
 */
export const summaryGap = (
  run: ReportRun,
): Prisma.Sql => Prisma.sql`CASE WHEN s.id IS NULL THEN COALESCE(f."distance_km__r",
  CASE WHEN f.distance_km > 0 THEN CASE WHEN f.date < ${run.c.today}::date THEN 'RETENTION' ELSE 'BUILDING' END END) END`;

/** The worst of several reasons in SQL: gone wins over still coming, as in the figures. */
export const worstOf = (reasons: readonly Prisma.Sql[]): Prisma.Sql =>
  reasons.length ? Prisma.sql`GREATEST(${Prisma.join([...reasons], ', ')})` : Prisma.sql`NULL::text`;
