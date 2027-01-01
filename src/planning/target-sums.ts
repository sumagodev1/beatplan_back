import type { IsoDay } from '../common/dates.js';
import { Prisma } from '../generated/prisma/client.js';
import { isDynMeasure, type KpiFormula, measureOf, ownMeasures } from '../insights/kpi/catalogue.js';
import type { Ask, FigureEngine, FirstDay } from '../insights/kpi/figure-engine.js';
import { leafSql } from '../insights/kpi/figure-math.js';
import { type Range, rangeKey } from '../insights/kpi/figure-reader.js';
import type { FigureContext } from '../insights/kpi/figures.service.js';
import type { Tx } from '../prisma/prisma.service.js';
import { withoutNestedLoops } from '../prisma/without-nested-loops.js';
import { targetValuesOfPeriodsSql } from './target-workflow.js';

/** People with the same ways in to the figures of one type in one period: what is calculated for each of them. */
export type SumPart = {
  periodId: string;
  type: string;
  /** Number of the group of people (`SumPerson.groups`) */
  group: number;
  /** The figures of the type are not open to the caller (NOT_OPEN); the planned side can be */
  shut: boolean;
  /** null = there is no figure to ask for; a frozen one is still shown */
  actual: Ask | null;
  /** The actual comes from location data */
  located: boolean;
  planned: { live: Ask; /** the copy of a closed week */ closed: Ask | null } | null;
  /** The KPI whose frozen values are those of this type; `alone`: its frozen target too (`TargetType.alone`) */
  frozen: { kpiKey: string; alone: boolean } | null;
};
export type SumPerson = {
  id: string;
  groups: readonly number[];
  /** first day there is anything of them */ start: IsoDay | null;
};
/** The targets of one type in one period, of all these people together. */
export type TargetSum = {
  count: number;
  target: number;
  planned: number | null;
  reasons: ('RETENTION' | 'BUILDING' | 'NOT_OPEN')[];
  /** Whoever has an actual; null = nobody */
  known: { target: number; actual: number } | null;
  /** The only person whose location data is behind the actual: the only one with more than 0, or the only one at all */
  alone: string | null;
};
export const sumKey = (periodId: string, type: string): string => `${periodId}|${type}`;

/** Can the figure be added up inside the statement? Not a score, and no coverage: its rows are weeks and months. */
export const addable = (a: Ask): boolean =>
  a.formula.kind !== 'COMPOSITE' && ownMeasures(a.formula).every((m) => measureOf(m)?.grain === 'DAY');

/**
 * The sum of many people's targets, added up by the database (P11-B224): for each person, type and period exactly what
 * `TargetFigures.many` finds (the frozen side first, the reasons of the engine, 2 decimals for each person before anything
 * is added), but only the sums come back. Everybody here is open to the caller with the keys of the part, so their
 * location data counts (§2.8b) and nobody is hidden.
 */
export async function addUpTargets(
  tx: Tx,
  engine: FigureEngine,
  c: FigureContext,
  parts: readonly SumPart[],
  people: readonly SumPerson[],
): Promise<Map<string, TargetSum>> {
  const out = new Map<string, TargetSum>();
  if (!parts.length || !people.length) return out;
  const ids = people.map((p) => p.id);
  const ranges: Range[] = [];
  const measures: string[] = [];
  const formulas: KpiFormula[] = [];
  /** Number of a value in its list; it is added when it is new */
  const at = <T>(list: T[], x: T, key: (v: T) => string) => {
    const i = list.findIndex((y) => key(y) === key(x));
    return i >= 0 ? i : list.push(x) - 1;
  };
  const cellOf = (a: Ask | null) => {
    if (!a) return { range: null, formula: null };
    for (const m of ownMeasures(a.formula)) at(measures, m, String);
    return { range: at(ranges, a.range, rangeKey), formula: at(formulas, a.formula, (f) => JSON.stringify(f)) };
  };
  const cells = parts.map((p) => ({
    actual: cellOf(p.actual),
    planned: cellOf(p.planned?.live ?? null),
    closed: cellOf(p.planned?.closed ?? null),
  }));
  const gaps = gapsOf(engine, c, ranges, people);
  const periods = [...new Set(parts.map((p) => p.periodId))];
  const types = [...new Set(parts.map((p) => p.type))];
  const copied = parts.some((p) => p.planned?.closed);

  const sum = (alias: string, m: string) => Prisma.raw(`${alias}.m${measures.indexOf(m)}`);
  const each = (of: (f: KpiFormula) => Prisma.Sql, which: Prisma.Sql, none: Prisma.Sql) =>
    formulas.length
      ? Prisma.sql`CASE ${which} ${Prisma.join(
          formulas.map((f, i) => Prisma.sql`WHEN ${Prisma.raw(String(i))} THEN ${of(f)}`),
          ' ',
        )} END`
      : none;
  /** Value and reason of a cell, as the engine says them (`FigureEngine.missing`): a day that is gone wins over one to come */
  const cell = (alias: string, gap: string, formula: string) => {
    const [s, g] = [Prisma.raw(alias), Prisma.raw(gap)];
    const reason = (f: KpiFormula) => {
      const gone = ownMeasures(f).map((m) => Prisma.sql`${sum(alias, m)} IS NULL`);
      const late = ownMeasures(f)
        .filter(isDynMeasure)
        .map((m) => Prisma.sql`${s}.${Prisma.raw(`x${measures.indexOf(m)}`)} IS NOT NULL`);
      return Prisma.sql`CASE
        WHEN ${g}.r = 'RETENTION' OR (${s}.u IS NOT NULL AND (${Prisma.join([...gone, Prisma.sql`FALSE`], ' OR ')})) THEN 'RETENTION'
        WHEN ${g}.r = 'BUILDING' OR ${Prisma.join([...late, Prisma.sql`FALSE`], ' OR ')} THEN 'BUILDING' END`;
    };
    const value = (f: KpiFormula) => leafSql(f, (m) => Prisma.sql`COALESCE(${sum(alias, m)}::numeric, 0)`);
    const which = Prisma.raw(formula);
    return Prisma.sql`(SELECT ${each(reason, which, Prisma.sql`NULL::text`)} AS r, ${each(value, which, Prisma.sql`NULL::numeric`)} AS v)`;
  };
  const numbers = (key: 'actual' | 'planned' | 'closed', what: 'range' | 'formula') => cells.map((x) => x[key][what]);
  const member = people.flatMap((p) => p.groups.map((g) => ({ id: p.id, g, start: p.start })));
  // targets of types and periods that have no part would be dropped by the join below: not read at all
  const which = Prisma.sql`t.type_code = ANY(${types}::text[])`;
  const sums = measures.length
    ? engine.reader.personSums(c, ranges, measures, ids)
    : Prisma.sql`SELECT NULL::int AS i, NULL::uuid AS u WHERE FALSE`;

  type Line = {
    period: string;
    type: string;
    n: number;
    target: string;
    planned: string | null;
    gone: boolean;
    late: boolean;
    shut: boolean;
    known: number;
    known_target: string | null;
    actual: string | null;
    some: number;
    one: string | null;
    zeros: number;
    zero: string | null;
  };
  const rows = await withoutNestedLoops(
    tx,
    () => tx.$queryRaw<Line[]>`
    WITH who AS MATERIALIZED (
      SELECT * FROM unnest(${member.map((x) => x.id)}::uuid[], ${member.map((x) => x.g)}::int[],
                           ${member.map((x) => x.start ?? '')}::text[]) AS w(u, g, d)),
    part AS MATERIALIZED (
      SELECT * FROM unnest(${parts.map((p) => p.periodId)}::uuid[], ${parts.map((p) => p.type)}::text[],
                           ${parts.map((p) => p.group)}::int[], ${parts.map((p) => p.shut)}::boolean[],
                           ${parts.map((p) => p.frozen?.kpiKey ?? null)}::text[], ${parts.map((p) => p.frozen?.alone ?? false)}::boolean[],
                           ${numbers('actual', 'range')}::int[], ${numbers('actual', 'formula')}::int[],
                           ${numbers('planned', 'range')}::int[], ${numbers('planned', 'formula')}::int[],
                           ${numbers('closed', 'range')}::int[], ${numbers('closed', 'formula')}::int[])
             AS p(period_id, type_code, g, shut, kpi, alone, ar, af, pr, pf, cr, cf)),
    target AS MATERIALIZED (${targetValuesOfPeriodsSql(ids, periods, which)}),
    sums AS MATERIALIZED (${sums}),
    gap AS MATERIALIZED (
      SELECT * FROM unnest(${gaps.map((x) => x.range)}::int[], ${gaps.map((x) => x.start)}::text[],
                           ${gaps.map((x) => x.reason)}::text[]) AS g(i, d, r)),
    kept AS MATERIALIZED (
      SELECT k.period_id, k.subject_id, k.kpi_code, k.target_value, k.actual_value FROM kpi_snapshots k
       WHERE k.period_id = ANY(${periods}::uuid[]) AND k.subject_kind = 'USER' AND k.frozen
         AND k.subject_id = ANY(${ids}::uuid[])),
    -- who was counted by the closure (FiguresService.madeAfterClosure): nobody else has a closed value
    counted AS MATERIALIZED (${
      copied
        ? Prisma.sql`SELECT DISTINCT pp.id AS period_id, f.user_id FROM kpi_daily_facts f
            JOIN planning_periods pp ON f.date BETWEEN pp.start_date AND pp.end_date
           WHERE pp.id = ANY(${periods}::uuid[]) AND f.edition = 'CLOSED' AND f.user_id = ANY(${ids}::uuid[])
             AND f.date BETWEEN (SELECT min(x.start_date) FROM planning_periods x WHERE x.id = ANY(${periods}::uuid[]))
                            AND (SELECT max(x.end_date) FROM planning_periods x WHERE x.id = ANY(${periods}::uuid[]))
             AND (f.org_node_id IS NOT NULL OR f.territory_node_id IS NOT NULL)`
        : Prisma.sql`SELECT NULL::uuid AS period_id, NULL::uuid AS user_id WHERE FALSE`
    }),
    line AS (
      SELECT t.period_id, t.type_code, t.id, p.shut,
             round(COALESCE(CASE WHEN p.alone THEN k.target_value END, t.v), 2) AS target, t.v AS own,
             CASE WHEN p.shut THEN NULL WHEN k.subject_id IS NOT NULL THEN round(k.actual_value, 2)
                  WHEN a.r IS NULL THEN a.v END AS actual,
             CASE WHEN p.shut THEN 'NOT_OPEN' ELSE a.r END AS reason,
             CASE WHEN p.cr IS NOT NULL AND n.user_id IS NOT NULL AND c.r IS NULL THEN c.v
                  WHEN l.r IS NULL THEN l.v END AS planned
        FROM target t
        JOIN who w ON w.u = t.id
        JOIN part p ON p.period_id = t.period_id AND p.type_code = t.type_code AND p.g = w.g
        LEFT JOIN kept k ON k.period_id = t.period_id AND k.subject_id = t.id AND k.kpi_code = p.kpi
        LEFT JOIN counted n ON n.period_id = t.period_id AND n.user_id = t.id
        LEFT JOIN sums sa ON sa.i = p.ar AND sa.u = t.id LEFT JOIN gap ga ON ga.i = p.ar AND ga.d = w.d
        LEFT JOIN sums sl ON sl.i = p.pr AND sl.u = t.id LEFT JOIN gap gl ON gl.i = p.pr AND gl.d = w.d
        LEFT JOIN sums sc ON sc.i = p.cr AND sc.u = t.id LEFT JOIN gap gc ON gc.i = p.cr AND gc.d = w.d
       CROSS JOIN LATERAL ${cell('sa', 'ga', 'p.af')} a
       CROSS JOIN LATERAL ${cell('sl', 'gl', 'p.pf')} l
       CROSS JOIN LATERAL ${cell('sc', 'gc', 'p.cf')} c)
    SELECT x.period_id::text AS period, x.type_code AS type, count(*)::int AS n,
           sum(CASE WHEN x.actual IS NULL THEN x.own ELSE x.target END)::text AS target, sum(x.planned)::text AS planned,
           COALESCE(bool_or(x.reason = 'RETENTION') FILTER (WHERE x.actual IS NULL), FALSE) AS gone,
           COALESCE(bool_or(x.reason = 'BUILDING') FILTER (WHERE x.actual IS NULL), FALSE) AS late,
           bool_or(x.shut) AS shut, count(x.actual)::int AS known,
           (sum(x.target) FILTER (WHERE x.actual IS NOT NULL))::text AS known_target, sum(x.actual)::text AS actual,
           (count(*) FILTER (WHERE x.actual <> 0))::int AS some, min(x.id::text) FILTER (WHERE x.actual <> 0) AS one,
           (count(*) FILTER (WHERE x.actual = 0))::int AS zeros, min(x.id::text) FILTER (WHERE x.actual = 0) AS zero
      FROM line x GROUP BY 1, 2`,
    { hashOnly: true, hashGroups: true },
  );
  const located = new Set(parts.flatMap((p) => (p.located ? [sumKey(p.periodId, p.type)] : [])));
  for (const r of rows) {
    const only = r.some ? (r.some === 1 ? r.one : null) : r.zeros === 1 ? r.zero : null;
    out.set(sumKey(r.period, r.type), {
      count: r.n,
      target: Number(r.target),
      planned: r.planned === null ? null : Number(r.planned),
      reasons: [
        ...(r.gone ? (['RETENTION'] as const) : []),
        ...(r.late ? (['BUILDING'] as const) : []),
        ...(r.shut ? (['NOT_OPEN'] as const) : []),
      ],
      known: r.known ? { target: Number(r.known_target), actual: Number(r.actual) } : null,
      alone: located.has(sumKey(r.period, r.type)) ? only : null,
    });
  }
  return out;
}

/** Ranges with days that are not there, by the day on which a person began: the rule of the engine for a row (§2.8a). */
function gapsOf(engine: FigureEngine, c: FigureContext, ranges: readonly Range[], people: readonly SumPerson[]) {
  const starts = [...new Set(people.map((p) => p.start))];
  return ranges.flatMap((r, range) => {
    if (!engine.gap(c.since, r, c.today)) return [];
    return starts.flatMap((start) => {
      const from = firstDayOf(start, r);
      const reason = from && engine.gap(c.since, { ...r, from }, c.today);
      return reason ? [{ range, start: start ?? '', reason }] : [];
    });
  });
}

/** First day in the range of somebody who began on `start`; null = they began after it. */
export const firstDayOf = (start: IsoDay | null | undefined, r: Range): ReturnType<FirstDay> & (IsoDay | null) =>
  start && start > r.from ? (start > r.to ? null : start) : r.from;
