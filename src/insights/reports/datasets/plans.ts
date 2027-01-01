import { Injectable, type OnModuleInit } from '@nestjs/common';
import { addDays } from '../../../common/dates.js';
import { HANDED_OVER } from '../../../contracts/system-reason.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../../hierarchy/hierarchy-sql.js';
import { livePlanKeys } from '../../../planning/kpi-engine.js';
import { periodBounds } from '../../../planning/period-math.js';
import type { Tx } from '../../../prisma/prisma.service.js';
import {
  countedItemsCte,
  countedVisitsCte,
  countedVisitSql,
  countEach,
  doneCte,
  itemMeasures,
  statesSql,
} from '../../facts/counted-sql.js';
import { type KpiFormula, measureOf, ownMeasures } from '../../kpi/catalogue.js';
import { FigureEngine } from '../../kpi/figure-engine.js';
import type { Days } from '../../kpi/figure-period.js';
import { FiguresService, SETTLED_BY_CLOSURE } from '../../kpi/figures.service.js';
import { WHOLE_PERIOD } from '../../kpi/figure-reader.js';
import { formulaSql } from '../../kpi/formula-sql.js';
import { among, codesOf, inDays, isFew, ReportDatasets } from '../report-datasets.js';
import { dailyFacts, factColumn, lostSql } from '../report-facts.js';
import { byPart, type KpiPart, kpiTotal } from '../report-kpi.js';
import { placeOn } from '../report-reader.js';
import type { ReportDataset, ReportRun, SqlKpi } from '../report-types.js';
import { orElse } from '../../../prisma/or-else.js';

// ───────────────────────────── RPT-08 ─────────────────────────────

const ADHERENCE = 'visit_adherence_pct';
const FACTS = {
  planned: 'planned_visits',
  done: 'completed_planned_visits',
  missed: 'missed_visits',
  pending: 'pending_visits',
  carried: 'carry_forward_count',
  rescheduled: 'rescheduled_visits',
  reassigned: 'reassigned_visits',
} as const;
const KEYS = Object.keys(FACTS);
/** Measures that can be counted for one beat: those of the plan items, and the visits done for them */
const OF_BEAT = [...Object.keys(itemMeasures('')), FACTS.done];
const raw = (x: string) => Prisma.raw(x);
const byDay = (own: Readonly<Record<string, unknown>>) => [own.by].flat().includes('DAY');
type Bucket = Days & { closed: boolean; why: string | null; formula: KpiFormula | null };

/**
 * RPT-08: one row per person and week of the organization (cut at the ends of the period) or day, with the figures of the
 * days on which the person was in the node that is asked for, and the plan of the person for it.
 */
const adherence = (engine: FigureEngine, figures: FiguresService): ReportDataset => {
  /**
   * The source calculates the percentage itself where the figures service has none: for one beat, a day of a closed week,
   * and for some weeks of a person only (filter `state`), as the total is of the rows that are listed (§4.1)
   */
  const inSource = (x: { beatId: string | null; closed: boolean; own: Readonly<Record<string, unknown>> }) =>
    x.beatId !== null || (x.closed && byDay(x.own)) || [x.own.state ?? []].flat().length > 0;
  const own = (run: ReportRun) => inSource({ ...run, closed: run.edition === 'CLOSED' });

  async function buckets(run: ReportRun, tx: Tx): Promise<Bucket[]> {
    const kpi = own(run) ? run.c.kpis.find((k) => k.code === ADHERENCE) : undefined;
    const list: Days[] = [];
    for (let from = run.days.from; from <= run.days.to;) {
      const end = byDay(run.own) ? from : periodBounds('WEEK', from, run.c.weekStart).end;
      const to = end < run.days.to ? end : run.days.to;
      list.push({ from, to });
      from = addDays(to, 1);
    }
    const weeks = run.beatId || byDay(run.own) ? null : await figures.closedWeeks(tx, list);
    return list.map((d) => {
      const week = weeks?.get(`${d.from}|${d.to}`) ?? null;
      const closed = !run.beatId && (run.edition === 'CLOSED' || week?.copied === true);
      return {
        ...d,
        closed,
        // a closed week is complete until its copy is deleted, day by day, with the facts of its days
        why: run.beatId ? null : engine.gap(run.c.since, { ...d, edition: closed ? 'CLOSED' : 'LIVE' }, run.c.today),
        // of a day of a closed week the definition that the week was closed with (§2.7)
        formula: kpi
          ? kpiTotal(
              kpi,
              run.closed && !run.beatId ? run.days : d,
              run.c.today,
              run.beatId ? null : (run.closed ?? week),
            )
          : null,
      };
    });
  }
  const total = (run: ReportRun): KpiFormula | null => {
    const kpi = run.c.kpis.find((k) => k.code === ADHERENCE);
    return own(run) && kpi ? kpiTotal(kpi, run.days, run.c.today, run.beatId ? null : run.closed) : null;
  };
  /** Measures of a run: those of the columns, and those that the percentage needs besides */
  const measures = (run: ReportRun, list: readonly Pick<Bucket, 'formula'>[]) => [
    ...new Set([
      ...Object.values(FACTS),
      ...[...list.map((b) => b.formula), total(run)].flatMap((f) => (f ? ownMeasures(f) : [])),
    ]),
  ];
  /** Counted items and visits of one beat by person and day, with the columns of `dailyFacts` (§4.2b: the facts have no beat) */
  const ofBeat = async (run: ReportRun, tx: Tx, all: readonly string[]) => {
    const id = run.beatId!;
    const items = Object.fromEntries(
      Object.entries(itemMeasures(run.c.today)).filter(([m]) => all.includes(m)),
    ) as Record<string, Prisma.Sql>;
    const zero = (names: string[]) => names.map((m) => Prisma.sql`, 0 AS ${raw(`"${m}"`)}`);
    return Prisma.sql`(
      WITH ${countedItemsCte(
        await livePlanKeys(tx),
        Prisma.sql`plan_items i`,
        Prisma.sql`AND i.beat_id = ${id}::uuid AND i.item_type = 'VISIT' AND ${inDays(run, Prisma.sql`i.date`)} ${among(run, Prisma.sql`i.user_id`)}`,
      )},
      ${countedVisitsCte(
        Prisma.sql`visits v`,
        Prisma.sql`AND ${inDays(run, Prisma.sql`v.planned_date`)} ${among(run, Prisma.sql`v.user_id`)}
          AND EXISTS (SELECT 1 FROM plan_items bi WHERE bi.visit_id = v.id AND bi.deleted_at IS NULL AND bi.beat_id = ${id}::uuid)`,
      )}
      SELECT x.user_id, x.date, x.date AS day, ${Prisma.join(
        all.map((m) => Prisma.sql`sum(x.${raw(`"${m}"`)}) AS ${raw(`"${m}"`)}`),
        ', ',
      )}
        FROM (SELECT user_id, date, ${countEach(items)}, 0 AS ${raw(`"${FACTS.done}"`)} FROM ii GROUP BY user_id, date
              UNION ALL
              SELECT user_id, date ${Prisma.join(zero(Object.keys(items)), '')}, count(*)::int FROM vv GROUP BY user_id, date) x
       GROUP BY x.user_id, x.date)`;
  };

  return {
    key: 'plans.adherence',
    columns: ['until', 'state', ...KEYS, 'adherence'],
    reasons: [...KEYS, 'adherence'],
    frozen: KEYS,
    settled: KEYS.filter((k) => FACTS[k as keyof typeof FACTS] === SETTLED_BY_CLOSURE),
    closedRows: (run) => !run.beatId,
    extra: (run) => ['__until', '__at', ...measures(run, []).map((_, i) => `__t${i}`)],
    kpis: (x): Readonly<Record<string, SqlKpi>> =>
      inSource(x)
        ? {
            adherence: {
              code: ADHERENCE,
              ...(x.beatId ? { plain: (f) => ownMeasures(f).every((m) => OF_BEAT.includes(m)) } : {}),
            },
          }
        : {},
    filters: ['by', 'state'],
    figures: true,
    // two sets of a row per person and week are joined; both hold only the plans and facts of the period. Of one beat
    // there are few rows, whose plans are looked up by id
    hashed: (run) => !run.beatId,
    within: 'SOURCE',
    keptPaths: true,
    gap: (run) => (run.beatId ? null : engine.gap(run.c.since, run.days, run.c.today)),
    async source(run, tx) {
      const list = await buckets(run, tx);
      const all = measures(run, list);
      const state = codesOf(run, 'state');
      const closed = list.filter((b) => b.closed);
      const facts = run.beatId
        ? await ofBeat(run, tx, all)
        : dailyFacts(run, all, { closed: run.edition === 'CLOSED' ? [run.days] : closed });
      const f = (m: string) => `"${run.beatId ? m : factColumn(all, m)}"`;
      const place = {
        user: Prisma.sql`f.user_id`,
        org: run.beatId ? placeOn('f', REPORTING_TREE) : Prisma.sql`f.org_node_id`,
        territory: run.beatId ? placeOn('f', TERRITORY_TREE) : Prisma.sql`f.territory_node_id`,
        day: Prisma.sql`f.date`,
        ...(run.beatId ? { lookedUp: [REPORTING_TREE, TERRITORY_TREE] } : {}),
      };
      const live = run.inside!(place);
      // a frozen value belongs to the nodes it was closed with, the value of today beside it to those of today (§2.7)
      const paths = { org: Prisma.sql`f.org_path`, territory: Prisma.sql`f.territory_path` };
      const kept = !run.beatId && closed.length ? run.inside!({ ...place, paths }) : null;
      const counted = Prisma.sql`(SELECT f.*, f.date > ${run.c.today}::date AS "__ahead"
        ${kept ? Prisma.sql`, ${kept} AS "__kept", ${live} AS "__live"` : Prisma.empty} FROM ${facts} f)`;
      // days after today count only for what is planned (§2.2)
      const ahead = (m: string) => (run.days.to > run.c.today && !WHOLE_PERIOD.has(m) ? 'NOT f."__ahead"' : null);
      const only = (m: string, today = false) => {
        const when = [ahead(m), kept && `f."${measureOf(m)?.frozen && !today ? '__kept' : '__live'}"`].filter(Boolean);
        return when.length ? ` FILTER (WHERE ${when.join(' AND ')})` : '';
      };
      const planned = run.inside!({
        user: Prisma.sql`p.user_id`,
        org: placeOn('p', REPORTING_TREE),
        territory: placeOn('p', TERRITORY_TREE),
        day: Prisma.sql`p.day`,
        lookedUp: [REPORTING_TREE, TERRITORY_TREE],
      });
      // the value of today beside a frozen one; without a closed week it is the value itself
      const now = (k: string, m: string) =>
        run.beatId ? '' : `, sum(f."${kept ? `${m}__l` : m}")${only(m, true)} AS "${k}__l"`;
      // what the total of the percentage adds up: of a period that is no closed week the values of today (§2.7)
      const ofToday = (m: string) => {
        const beside = kept && run.edition !== 'CLOSED' && measureOf(m)?.frozen;
        return beside ? `sum(f."${factColumn(all, m)}__l")${only(m, true)}` : `sum(f.${f(m)})${only(m)}`;
      };
      const sums = [
        ...Object.entries(FACTS).map(([k, m]) => raw(`sum(f.${f(m)})${only(m)} AS "${k}"${now(k, m)}`)),
        ...all.map((m, i) => raw(`sum(f.${f(m)})${only(m)} AS "__m${i}", ${ofToday(m)} AS "__n${i}"`)),
      ];
      const parts: KpiPart[] = list
        .map((b) => ({ from: b.from, formula: b.formula }))
        .filter((p, i, a) => !i || a[i - 1]!.formula !== p.formula);
      const none = Prisma.sql`NULL::numeric`;
      const value = own(run)
        ? byPart(
            parts,
            Prisma.sql`x.day`,
            (k) => formulaSql(k, (m) => raw(`COALESCE(x."__m${all.indexOf(m)}", 0)`))?.value ?? none,
            none,
          )
        : none;
      const why = lostSql(run, Prisma.sql`x.user_id`, Prisma.sql`x.day`, Prisma.sql`x."__why"`);
      // plans pile up with the years: only those of these periods are read, by the index on the period
      const ofPeriod = Prisma.sql`pl.period_id = ANY(ARRAY(SELECT o.id FROM planning_periods o
        WHERE o.end_date >= ${run.days.from}::date AND o.start_date <= ${run.days.to}::date))`;
      const whole = Prisma.sql`pp.kind = 'WEEK' OR ${byDay(run.own)}::boolean`;
      return Prisma.sql`
        SELECT y.*, COALESCE(y."__lost", CASE WHEN y.adherence IS NULL THEN 'NO_BASE' END) AS "adherence__r",
               ${Prisma.join(
                 KEYS.map((k) => Prisma.sql`y."__lost" AS ${raw(`"${k}__r"`)}`),
                 ', ',
               )}
          FROM (
            SELECT x.user_id::text || '|' || x.day AS key, x.*, x.until AS "__until", s.status AS state,
                   ${value} AS adherence, ${why} AS "__lost"
              FROM (
                SELECT COALESCE(a.user_id, p.user_id) AS user_id, b.d0 AS day, b.d1 AS until, b.why AS "__why",
                       GREATEST(a."__at", p."__at") AS "__at", p.user_id IS NOT NULL AS "__planned",
                       ${Prisma.join(
                         [
                           ...KEYS.flatMap((k) => (run.beatId ? [k] : [k, `${k}__l`])).map((k) =>
                             raw(`COALESCE(a."${k}", 0) AS "${k}"`),
                           ),
                           ...all.map((_, i) => raw(`a."__m${i}", COALESCE(a."__n${i}", 0) AS "__t${i}"`)),
                         ],
                         ', ',
                       )}
                  FROM (SELECT f.user_id, b.d0, max(f.date) AS "__at", ${Prisma.join(sums, ', ')}
                          FROM ${counted} f JOIN ${bucketSql(list)} b ON f.date BETWEEN b.d0 AND b.d1
                         WHERE ${kept ? Prisma.sql`f."__kept" OR f."__live"` : live} GROUP BY f.user_id, b.d0) a
                  FULL JOIN (${
                    // a week with a plan is a row, also when nothing of it counts yet; for one beat only what is planned on it
                    run.beatId
                      ? Prisma.sql`SELECT NULL::uuid AS user_id, NULL::date AS d0, NULL::date AS "__at" WHERE FALSE`
                      : Prisma.sql`
                    SELECT p.user_id, p.d0, max(p.day) AS "__at" FROM (
                      SELECT DISTINCT pl.owner_user_id AS user_id, b.d0, g.day::date AS day
                        FROM plans pl JOIN planning_periods pp ON pp.id = pl.period_id
                        JOIN ${bucketSql(list)} b ON b.d0 <= pp.end_date AND b.d1 >= pp.start_date
                       CROSS JOIN LATERAL generate_series(GREATEST(b.d0, pp.start_date)::timestamp,
                                                          LEAST(b.d1, pp.end_date)::timestamp, interval '1 day') AS g(day)
                       WHERE pl.owner_user_id IS NOT NULL AND ${ofPeriod} AND ${livePlan} AND pl.kind = 'WEEK'
                         ${among(run, Prisma.sql`pl.owner_user_id`)}) p
                     WHERE ${planned} GROUP BY p.user_id, p.d0`
                  }) p ON p.user_id = a.user_id AND p.d0 = a.d0
                  JOIN ${bucketSql(list)} b ON b.d0 = COALESCE(a.d0, p.d0)) x
              LEFT JOIN (
                SELECT DISTINCT ON (pl.owner_user_id, b.d0) pl.owner_user_id AS user_id, b.d0, pl.status
                  FROM plans pl JOIN planning_periods pp ON pp.id = pl.period_id
                  JOIN ${bucketSql(list)} b ON pp.start_date <= b.d0 AND pp.end_date >= b.d0
                 WHERE ${ofPeriod} AND ${livePlan} AND (${whole}) AND pl.kind IN ('WEEK', 'DAY')
                       ${among(run, Prisma.sql`pl.owner_user_id`)}
                 -- the plan of the day before that of its week
                 ORDER BY pl.owner_user_id, b.d0, pl.kind = 'WEEK', pl.created_at DESC, pl.id) s
                ON s.user_id = x.user_id AND s.d0 = x.day
             WHERE (x."__planned" OR ${Prisma.join(
               KEYS.map((k) => raw(`x."${k}" <> 0`)),
               ' OR ',
             )} ${
               run.beatId
                 ? Prisma.empty
                 : Prisma.sql`OR ${Prisma.join(
                     KEYS.map((k) => raw(`x."${k}__l" <> 0`)),
                     ' OR ',
                   )}`
             })
               ${state ? Prisma.sql`AND s.status = ANY(${state}::text[])` : Prisma.empty}) y`;
    },
    totals(run, r) {
      const all = measures(run, []);
      const sql = formulaSql(total(run), (m) => r(`__t${all.indexOf(m)}`));
      return { adherence: { value: sql?.total ?? Prisma.sql`NULL::numeric` } };
    },
    daysOf: (_run, r) => ({ from: r.day, to: (r.values.__until as Date).toISOString().slice(0, 10) }),
  };
};

/** Plan `pl` was not taken back: any state but one of the category CANCELLED of its own version */
const livePlan = Prisma.sql`pl.deleted_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM (${statesSql('plan', 'CANCELLED')}) c WHERE c.version = pl.workflow_version AND c.code = pl.status)`;
const bucketSql = (list: readonly Bucket[]) => Prisma.sql`(SELECT * FROM unnest(${list.map((b) => b.from)}::date[],
  ${list.map((b) => b.to)}::date[], ${list.map((b) => b.why)}::text[]) AS x(d0, d1, why))`;

// ───────────────────────────── RPT-09 ─────────────────────────────

/** The live daily copy of the weekly item `i`, which carries the time, the place in the day and the visit */
const dayCopyOf = (columns: string) => Prisma.sql`(
  SELECT ${raw(columns)} FROM plan_items c WHERE c.source_item_id = i.id AND c.deleted_at IS NULL
   ORDER BY c.visit_id IS NULL, c.created_at DESC, c.id LIMIT 1)`;
export const dayCopySql = Prisma.sql`LEFT JOIN LATERAL ${dayCopyOf('c.*')} dc ON TRUE`;
/** The visit of item `i`, only while it belongs to the person of the item (after a hand-over it is somebody else's) */
export const visitOfItemSql = Prisma.sql`LEFT JOIN LATERAL (
  SELECT vi.* FROM visits vi WHERE vi.id = ${orElse('i.visit_id', 'dc.visit_id')} AND vi.user_id = i.user_id
     AND vi.deleted_at IS NULL OFFSET 0) v ON TRUE`;

/** Start and end always come from the same item: the daily copy when it has a start, else the weekly item */
const plannedTime = Prisma.sql`NULLIF(CASE WHEN dc.time_from IS NOT NULL THEN concat_ws('–', dc.time_from, dc.time_to)
  ELSE concat_ws('–', i.time_from, i.time_to) END, '')`;

/** Read for the rows of a page only: looked up for each of 300,000 rows they cost seconds (`ReportRun.needs`). */
const OF_VISIT = ['planned_time', 'visit_state', 'check_in', 'check_out', 'minutes', 'outcome'] as const;
const ofVisit = Prisma.sql`v.status AS visit_state, v.check_in_at AS check_in, v.check_out_at AS check_out,
  v.duration_min AS minutes, v.outcome, v.id::text AS "__visit"`;

/** RPT-09: planned visits one by one, and beside them the visits that nobody planned. */
const planItems: ReportDataset = {
  key: 'plans.items',
  customer: 'customer',
  columns: [
    'kind',
    'beat',
    'customer',
    'counted',
    'planned_time',
    'item_state',
    'visit_state',
    'check_in',
    'check_out',
    'minutes',
    'planned_no',
    'outcome',
  ],
  lateColumns: [...OF_VISIT, 'actual_no', 'moved_to', 'moved_person'],
  extra: ['__item', '__visit'],
  then: ['planned_no'],
  filters: ['plan_state', 'item_state', 'counted'],
  figures: true,
  async source(run, tx) {
    const [plan, item] = [codesOf(run, 'plan_state'), codesOf(run, 'item_state')];
    const counted = run.own.counted as boolean | undefined;
    const { today } = run.c;
    // without a plan there is no state of one, no item and no beat to ask for
    const onlyPlanned = plan !== null || item !== null || run.beatId !== null;
    const all = OF_VISIT.some((k) => run.needs.has(k));
    const later = Prisma.sql`NULL::text AS visit_state, NULL::timestamptz AS check_in, NULL::timestamptz AS check_out,
      NULL::int AS minutes, NULL::text AS outcome`;
    const planned = Prisma.sql`
      SELECT 'i|' || i.id AS key, i.user_id, i.date AS day, 'PLANNED' AS kind, i.customer_id AS customer, i.beat_id,
             i.counted, ${all ? plannedTime : Prisma.sql`NULL::text`} AS planned_time, i.state AS item_state,
             COALESCE(${all ? Prisma.sql`dc.sequence` : dayCopyOf('c.sequence')}, i.sequence) AS planned_no,
             i.id AS "__item", ${all ? ofVisit : Prisma.sql`${later}, NULL::text AS "__visit"`}
        FROM (SELECT ii.*, ${itemMeasures(today).planned_visits} AS counted FROM ii) i
        ${plan ? Prisma.sql`JOIN plans pl ON pl.id = i.plan_id AND pl.status = ANY(${plan}::text[])` : Prisma.empty}
        ${all ? Prisma.sql`${dayCopySql} ${visitOfItemSql}` : Prisma.empty}
       WHERE TRUE ${item ? Prisma.sql`AND i.state = ANY(${item}::text[])` : Prisma.empty}
         ${run.beatId ? Prisma.sql`AND i.beat_id = ${run.beatId}::uuid` : Prisma.empty}`;
    const unplanned = Prisma.sql`
      SELECT 'v|' || v.id, v.user_id, v.planned_date, 'UNPLANNED', v.customer_id, NULL::uuid, COALESCE(${countedVisitSql}, FALSE), NULL,
             NULL, NULL::int, NULL::uuid, ${all ? ofVisit : Prisma.sql`${later}, v.id::text`}
        FROM visits v
       WHERE ${unplannedSql(run)}`;
    return Prisma.sql`
      WITH ${countedItemsCte(
        await livePlanKeys(tx),
        Prisma.sql`plan_items i`,
        Prisma.sql`AND i.item_type = 'VISIT' AND ${inDays(run, Prisma.sql`i.date`)} ${among(run, Prisma.sql`i.user_id`)}`,
        isFew(run),
      )},
      ${doneCte}
      SELECT x.key, x.user_id, x.day, x.kind, x.customer, b.name AS beat,
             x.counted, x.planned_time, x.item_state, x.planned_no, x.visit_state, x.check_in, x.check_out, x.minutes,
             x.outcome, x."__item"::text AS "__item", x."__visit"
        FROM (${planned} ${onlyPlanned ? Prisma.empty : Prisma.sql`UNION ALL ${unplanned}`}) x
        LEFT JOIN beats b ON b.id = x.beat_id
       WHERE TRUE ${counted === undefined ? Prisma.empty : Prisma.sql`AND x.counted = ${counted}`}`;
  },
  async late(run, tx, rows) {
    const items = rows.flatMap((r) => (r.values.__item as string | null) ?? []);
    const alone = rows.flatMap((r) => (r.values.__item ? [] : (r.values.__visit as string)));
    type OfVisit = Record<(typeof OF_VISIT)[number] | '__visit', unknown> & { key: string };
    const found = await tx.$queryRaw<OfVisit[]>`
      SELECT i.id::text AS key, ${plannedTime} AS planned_time, ${ofVisit}
        FROM plan_items i ${dayCopySql} ${visitOfItemSql} WHERE i.id = ANY(${items}::uuid[])
      UNION ALL SELECT v.id::text, NULL, ${ofVisit} FROM visits v WHERE v.id = ANY(${alone}::uuid[])`;
    const visitOf = new Map(found.map(({ key, ...x }) => [key, x]));
    for (const r of rows) Object.assign(r.values, visitOf.get((r.values.__item ?? r.values.__visit) as string));
    const visits = found.flatMap((x) => (x.check_in ? [x.__visit as string] : []));
    const tz = run.c.timezone;
    const day = (at: string) => Prisma.sql`(${raw(at)} AT TIME ZONE ${tz})::date`;
    // the place of the visit among all visits that the person began on that day, planned or not
    const nos = await tx.$queryRaw<{ id: string; n: number }[]>`
      SELECT v.id::text, (SELECT count(*) FROM visits w WHERE w.user_id = v.user_id AND w.deleted_at IS NULL
               AND w.check_in_at >= (${day('v.check_in_at')}::timestamp AT TIME ZONE ${tz})
               AND (w.check_in_at, w.id) <= (v.check_in_at, v.id))::int AS n
        FROM visits v WHERE v.id = ANY(${visits}::uuid[])`;
    // where the work is now: its latest later item, or the record that still waits for a plan
    const moves = await tx.$queryRaw<{ id: string; to: string; name: string | null }[]>`
      SELECT i.id::text, m.date::text AS "to", u.full_name AS name
        FROM plan_items i CROSS JOIN LATERAL (
          SELECT x.* FROM (
            SELECT f.date, f.user_id, f.created_at FROM plan_items f
             WHERE f.origin_item_id = ${orElse('i.origin_item_id', 'i.id')} AND f.id <> i.id AND f.deleted_at IS NULL
               AND f.source_item_id IS NULL AND f.source <> 'FOLLOW_UP' AND f.created_at >= i.created_at
            UNION ALL
            -- first by the item: without statistics PostgreSQL would read all waiting records of the organization per row
            SELECT r.new_date, r.new_user_id, r.created_at FROM (
              SELECT c.* FROM carry_forward_records c WHERE c.origin_item_id = ${orElse('i.origin_item_id', 'i.id')} OFFSET 0) r
             WHERE r.to_item_id IS NULL AND r.closed_at IS NULL
               AND r.decision <> 'FOLLOW_UP' AND r.created_at >= i.created_at) x
           ORDER BY x.created_at DESC LIMIT 1) m
        LEFT JOIN users u ON u.id = m.user_id
       WHERE i.id = ANY(${items}::uuid[])`;
    const noOf = new Map(nos.map((x) => [x.id, x.n]));
    const moveOf = new Map(moves.map((x) => [x.id, x]));
    for (const r of rows) {
      const m = moveOf.get(r.values.__item as string);
      r.values.actual_no = noOf.get(r.values.__visit as string) ?? null;
      r.values.moved_to = m?.to ?? null;
      r.values.moved_person = m?.name ?? null;
    }
  },
};

/** Visit `v` of the period that no plan item points at, in any state (RPT-09, RPT-12) */
export const unplannedSql = (run: ReportRun): Prisma.Sql => Prisma.sql`v.deleted_at IS NULL
  AND ${
    // of few visits each is looked up: joined, PostgreSQL reads all plan items ever made. Of everybody's that is quicker
    isFew(run)
      ? Prisma.sql`(SELECT TRUE FROM plan_items vpi WHERE vpi.visit_id = v.id AND vpi.deleted_at IS NULL LIMIT 1) IS NULL`
      : Prisma.sql`NOT EXISTS (SELECT 1 FROM plan_items vpi WHERE vpi.visit_id = v.id AND vpi.deleted_at IS NULL)`
  }
  AND ${inDays(run, Prisma.sql`v.planned_date`)} ${among(run, Prisma.sql`v.user_id`)}`;

// ───────────────────────────── RPT-22 ─────────────────────────────

/** A stored reason and remark as they are shown: what a hand-over wrote is a personnel matter (P11-C65) */
export const shownReason = (code: string, remark: string) => ({
  reason: Prisma.sql`CASE WHEN ${raw(remark)} = ${HANDED_OVER} THEN ${HANDED_OVER} ELSE ${raw(code)} END`,
  remark: Prisma.sql`NULLIF(${raw(remark)}, ${HANDED_OVER})`,
});

/** RPT-22: decisions to move planned work, by the day of the decision and the person who had the work. */
const carryForward: ReportDataset = {
  key: 'plans.carry_forward',
  customer: 'customer',
  columns: [
    'decided_on',
    'from_date',
    'customer',
    'reason',
    'decision',
    'to_date',
    'to_person',
    'times',
    'remark',
    'decided_by',
    'result',
  ],
  filters: ['decision', 'reason', 'min_times'],
  source(run) {
    const { from, to } = run.days;
    const tz = run.c.timezone;
    const [decision, reason] = [codesOf(run, 'decision'), codesOf(run, 'reason')];
    const least = run.own.min_times as number | undefined;
    const said = shownReason('r.reason_code', 'r.remark');
    const names = run.def.settings.systemName as Partial<Record<string, string>> | undefined;
    const system = names?.[run.c.language] ?? names?.en ?? null;
    return Prisma.sql`
      SELECT x.* FROM (
        SELECT r.id::text AS key, r.original_user_id AS user_id, (r.created_at AT TIME ZONE ${tz})::date AS day,
               r.created_at AS decided_on, r.original_date AS from_date, r.customer_id AS customer, ${said.reason} AS reason,
               r.decision, r.new_date AS to_date, (SELECT u.full_name FROM users u WHERE u.id = r.new_user_id) AS to_person,
               r.chain_count AS times, ${said.remark} AS remark,
               CASE WHEN r.actor_user_id IS NULL THEN ${system}::text
                    ELSE (SELECT u.full_name FROM users u WHERE u.id = r.actor_user_id) END AS decided_by,
               CASE WHEN r.superseded_by_id IS NOT NULL THEN 'PASSED_ON'
                    WHEN r.to_item_id IS NOT NULL THEN (SELECT i.state FROM plan_items i WHERE i.id = r.to_item_id)
                    WHEN r.closed_at IS NOT NULL THEN 'CLOSED' ELSE 'WAITING' END AS result
          FROM carry_forward_records r
         WHERE r.decision IN ('RESCHEDULE', 'REASSIGN', 'CARRY_FORWARD')
           AND r.created_at >= (${from}::date::timestamp AT TIME ZONE ${tz})
           AND r.created_at < ((${to}::date + 1)::timestamp AT TIME ZONE ${tz})
           ${among(run, Prisma.sql`r.original_user_id`)}) x
       WHERE TRUE ${decision ? Prisma.sql`AND x.decision = ANY(${decision}::text[])` : Prisma.empty}
         ${reason ? Prisma.sql`AND x.reason = ANY(${reason}::text[])` : Prisma.empty}
         ${least === undefined ? Prisma.empty : Prisma.sql`AND x.times >= ${least}`}`;
  },
};

@Injectable()
export class PlanReports implements OnModuleInit {
  constructor(
    private readonly datasets: ReportDatasets,
    private readonly engine: FigureEngine,
    private readonly figures: FiguresService,
  ) {}

  onModuleInit(): void {
    for (const d of [adherence(this.engine, this.figures), planItems, carryForward]) this.datasets.register(d);
  }
}
