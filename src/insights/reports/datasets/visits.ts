import { distanceOverSql, limitedDistanceSql } from '../../../rbac/position-access.js';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { livePlanKeys } from '../../../planning/kpi-engine.js';
import {
  countedItemsCte,
  countedVisitsCte,
  countedVisitSql,
  doneCte,
  itemMeasures,
  visitFieldsCte,
  visitMeasures,
} from '../../facts/counted-sql.js';
import { isDynMeasure, type KpiFormula, ownMeasures } from '../../kpi/catalogue.js';
import { among, codesOf, inDays, isFew, ReportDatasets } from '../report-datasets.js';
import { byPart, type KpiPart, kpiParts } from '../report-kpi.js';
import { NO_CODE, type ReportDataset, type ReportRun, type SqlKpi } from '../report-types.js';
import { dayCopySql, shownReason, unplannedSql, visitOfItemSql } from './plans.js';

/**
 * RPT-11: the planned visits that count as missed, also those that were carried forward since; what was decided about
 * them comes from the last record that moved the work on.
 */
const missed: ReportDataset = {
  key: 'visits.missed',
  customer: 'customer',
  columns: ['customer', 'beat', 'reason', 'remark', 'decision', 'new_date', 'new_person', 'times'],
  filters: ['reason', 'decision'],
  figures: true,
  async source(run, tx) {
    const [reason, decision] = [codesOf(run, 'reason'), codesOf(run, 'decision')];
    const said = shownReason('e.reason_code', 'e.remark');
    return Prisma.sql`
      WITH ${countedItemsCte(
        await livePlanKeys(tx),
        Prisma.sql`plan_items i`,
        Prisma.sql`AND i.item_type = 'VISIT' AND ${inDays(run, Prisma.sql`i.date`)} ${among(run, Prisma.sql`i.user_id`)}
          ${run.beatId ? Prisma.sql`AND i.beat_id = ${run.beatId}::uuid` : Prisma.empty}`,
        isFew(run),
      )}
      SELECT x.* FROM (
        SELECT i.id::text AS key, i.user_id, i.date AS day, i.customer_id AS customer,
               b.name AS beat,
               CASE WHEN e.id IS NULL THEN v.missed_reason ELSE ${said.reason} END AS reason, ${said.remark} AS remark,
               COALESCE(r.decision, CASE WHEN e.pending_action IS NOT NULL THEN 'WAITING_APPROVAL'
                                         WHEN e.status = 'CLOSED' THEN 'CLOSED' ELSE 'OPEN' END) AS decision,
               r.new_date, (SELECT u.full_name FROM users u WHERE u.id = r.new_user_id) AS new_person,
               COALESCE(r.chain_count, 0) AS times
          FROM (SELECT ii.* FROM ii WHERE ${itemMeasures(run.c.today).missed_visits}) i
          LEFT JOIN beats b ON b.id = i.beat_id
          ${dayCopySql} ${visitOfItemSql}
          LEFT JOIN LATERAL (
            SELECT x.* FROM (SELECT o.* FROM exception_events o WHERE o.kind = 'MISSED' AND o.plan_item_id = i.id
                   UNION ALL SELECT w.* FROM exception_events w WHERE w.kind = 'MISSED' AND w.plan_item_id = i.source_item_id) x
             ORDER BY x.created_at DESC, x.id LIMIT 1) e ON TRUE
          -- the last decision about this item; one that was replaced leads to the one that holds
          LEFT JOIN LATERAL (
            WITH RECURSIVE ch AS (
              (SELECT c.*, 1 AS step FROM carry_forward_records c WHERE c.from_item_id = i.id AND c.decision <> 'FOLLOW_UP'
                ORDER BY c.created_at DESC, c.id LIMIT 1)
              UNION ALL
              SELECT n.*, ch.step + 1 FROM ch JOIN carry_forward_records n ON n.id = ch.superseded_by_id WHERE ch.step < 1000)
            SELECT ch.* FROM ch ORDER BY ch.step DESC LIMIT 1) r ON TRUE) x
       WHERE TRUE ${reason ? Prisma.sql`AND x.reason = ANY(${reason}::text[])` : Prisma.empty}
         ${decision ? Prisma.sql`AND x.decision = ANY(${decision}::text[])` : Prisma.empty}`;
  },
};

/** RPT-12: visits that nobody planned, in every state. */
const unplanned: ReportDataset = {
  key: 'visits.unplanned',
  customer: 'customer',
  columns: [
    'customer',
    'purpose',
    'state',
    'approval',
    'counted',
    'check_in',
    'minutes',
    'distance_m',
    'radius',
    'productive',
    'outcome',
  ],
  // §4.2d: the distance is more than the limit (a METERS cell's `over`)
  extra: [{ key: '__distance_m_over', of: 'distance_m' }],
  filters: ['purpose', 'approval', 'radius', 'counted'],
  figures: true,
  source(run) {
    const [purpose, approval, radius] = ['purpose', 'approval', 'radius'].map((k) => codesOf(run, k));
    // §4.2d: the distance as the caller may see it, so that the order never tells the real one
    const [d, result] = [Prisma.sql`v.check_in_distance_m`, Prisma.sql`v.radius_result`];
    const p = run.positions;
    const distance = p ? limitedDistanceSql(d, result, p.exact(Prisma.sql`v.user_id`), p.limitM) : d;
    const over = p ? distanceOverSql(d, result, p.exact(Prisma.sql`v.user_id`), p.limitM) : Prisma.sql`FALSE`;
    const counted = run.own.counted as boolean | undefined;
    return Prisma.sql`
      WITH ${doneCte}
      SELECT x.* FROM (
        SELECT v.id::text AS key, v.user_id, v.planned_date AS day, v.customer_id AS customer, v.purpose_code AS purpose,
               v.status AS state, COALESCE(${countedVisitSql}, FALSE) AS counted, v.check_in_at AS check_in, v.duration_min AS minutes,
               ${distance} AS distance_m, ${over} AS "__distance_m_over", v.radius_result AS radius, v.productive,
               v.outcome,
               CASE WHEN 'UNPLANNED_REJECTED' = ANY(v.flags) THEN 'REJECTED'
                    WHEN 'UNPLANNED_PENDING_APPROVAL' = ANY(v.flags) THEN 'PENDING'
                    WHEN v.unplanned_approval_request_id IS NOT NULL THEN 'APPROVED' ELSE 'NOT_NEEDED' END AS approval
          FROM visits v
         WHERE ${unplannedSql(run)}) x
       WHERE TRUE ${purpose ? Prisma.sql`AND x.purpose = ANY(${purpose}::text[])` : Prisma.empty}
         ${approval ? Prisma.sql`AND x.approval = ANY(${approval}::text[])` : Prisma.empty}
         ${radius ? Prisma.sql`AND x.radius = ANY(${radius}::text[])` : Prisma.empty}
         ${counted === undefined ? Prisma.empty : Prisma.sql`AND x.counted = ${counted}`}`;
  },
};

// ───────────────────────────── RPT-13 ─────────────────────────────

/** Key of the group of visits without an outcome */
const VISIT_MEASURES: Readonly<Record<string, Prisma.Sql>> = visitMeasures;
/** A definition whose value is a sum over visits: nothing else can be given to a single visit */
const ofVisits = (f: KpiFormula): boolean =>
  f.kind === 'SUM' && ownMeasures(f).every((m) => isDynMeasure(m) || m in VISIT_MEASURES);
const MONEY = {
  sales: { code: 'sales_value', plain: ofVisits },
  collection: { code: 'collection_value', plain: ofVisits },
} as const satisfies Record<string, SqlKpi>;
type Money = keyof typeof MONEY;
const MONEY_KEYS = Object.keys(MONEY) as Money[];
const isField = (m: string) => m.startsWith('field:');

/** Each counted visit with its main outcome, and what it brought in by the definition in force on its day. */
const outcomeVisits: ReportDataset = {
  key: 'visits.outcomes.detail',
  customer: 'customer',
  columns: ['customer', 'outcome', 'productive', 'minutes', ...MONEY_KEYS, 'follow_up_on'],
  extra: ['__followed'],
  kpis: MONEY,
  filters: ['outcome', 'productive', 'follow_up', 'class'],
  figures: true,
  source(run) {
    const [outcome, cls] = [codesOf(run, 'outcome'), codesOf(run, 'class')];
    const flag = (key: string) => run.own[key] as boolean | undefined;
    const parts = Object.fromEntries(
      MONEY_KEYS.map((k) => {
        const kpi = run.c.kpis.find((x) => x.code === MONEY[k].code && x.active);
        const all = kpi ? kpiParts(kpi, run.days, run.c.today) : [];
        // a column that is left out has no value here either
        return [k, all.every((p) => !p.formula || ofVisits(p.formula)) ? all : []];
      }),
    ) as Record<Money, KpiPart[]>;
    const fields = [
      ...new Set(
        Object.values(parts).flatMap((list) =>
          list.flatMap((p) => (p.formula ? ownMeasures(p.formula).filter(isField) : [])),
        ),
      ),
    ].map((m) => m.slice('field:'.length));
    const measure = (m: string): Prisma.Sql => {
      if (isField(m)) return Prisma.raw(`COALESCE(vf.f${fields.indexOf(m.slice('field:'.length))}, 0)`);
      if (isDynMeasure(m)) return Prisma.sql`(x.outcome IS NOT DISTINCT FROM ${m.slice('outcome:'.length)})::int`;
      return Prisma.sql`(${VISIT_MEASURES[m]!})::int`;
    };
    // not rounded here: the sum over the visits is the figure
    const value = (f: KpiFormula) =>
      Prisma.sql`${String(f.scale)}::numeric * (${Prisma.join(
        Object.entries(f.numerator ?? {}).map(([m, w]) => Prisma.sql`${String(w)}::numeric * ${measure(m)}`),
        ' + ',
      )})`;
    const money = MONEY_KEYS.map(
      (k) =>
        Prisma.sql`${byPart(parts[k], Prisma.sql`x.date`, value, Prisma.sql`NULL::numeric`)} AS ${Prisma.raw(`"${k}"`)}`,
    );
    return Prisma.sql`
      WITH ${countedVisitsCte(
        Prisma.sql`visits v`,
        Prisma.sql`AND ${inDays(run, Prisma.sql`v.planned_date`)} ${among(run, Prisma.sql`v.user_id`)}
          ${run.customerId ? Prisma.sql`AND v.customer_id = ${run.customerId}::uuid` : Prisma.empty}
          ${run.group === null ? Prisma.empty : Prisma.sql`AND COALESCE(v.outcome, ${NO_CODE}) = ${run.group}`}`,
      )}
      ${fields.length ? Prisma.sql`, ${visitFieldsCte(fields)}` : Prisma.empty}
      SELECT y.* FROM (
        SELECT x.id::text AS key, x.user_id, x.date AS day, x.customer_id AS customer, COALESCE(x.outcome, ${NO_CODE}) AS outcome,
               x.productive, x.duration_min AS minutes, ${Prisma.join(money, ', ')}, fu.on_day AS follow_up_on,
               fu.found IS NOT NULL AS "__followed"
          FROM vv x
          ${
            fields.length
              ? Prisma.sql`LEFT JOIN (SELECT fv.visit_id, ${Prisma.join(
                  fields.map((f, i) => Prisma.sql`sum(fv.x) FILTER (WHERE fv.f = ${f}) AS ${Prisma.raw(`f${i}`)}`),
                  ', ',
                )} FROM fv GROUP BY fv.visit_id) vf ON vf.visit_id = x.id`
              : Prisma.empty
          }
          LEFT JOIN LATERAL (
            SELECT TRUE AS found, CASE WHEN ev.data ->> 'date' ~ '^\\d{4}-\\d{2}-\\d{2}$' THEN (ev.data ->> 'date')::date END AS on_day
              FROM visit_events ev WHERE ev.visit_id = x.id AND ev.kind = 'FOLLOW_UP_CREATED'
             ORDER BY ev.at DESC, ev.id LIMIT 1) fu ON TRUE
         WHERE TRUE ${
           cls
             ? Prisma.sql`AND EXISTS (SELECT 1 FROM customers c WHERE c.id = x.customer_id AND c.customer_class = ANY(${cls}::text[]))`
             : Prisma.empty
         }) y
       WHERE TRUE ${outcome ? Prisma.sql`AND y.outcome = ANY(${outcome}::text[])` : Prisma.empty}
         ${flag('productive') === undefined ? Prisma.empty : Prisma.sql`AND y.productive = ${flag('productive')}`}
         ${flag('follow_up') === undefined ? Prisma.empty : Prisma.sql`AND y."__followed" = ${flag('follow_up')}`}`;
  },
};

/** RPT-13: these visits by outcome. */
const outcomes: ReportDataset = {
  key: 'visits.outcomes',
  columns: ['outcome', 'visits', 'share', 'productive', 'unproductive', 'follow_ups', ...MONEY_KEYS, 'average'],
  kpis: MONEY,
  filters: outcomeVisits.filters,
  figures: true,
  groups: {
    of: outcomeVisits,
    sql: (run: ReportRun, rows) => Prisma.sql`
      SELECT g.*, 100.0 * g.visits / sum(g.visits) OVER () AS share, g."__minutes"::numeric / NULLIF(g."__timed", 0) AS average,
             CASE WHEN g."__timed" = 0 THEN 'NO_BASE' END AS "average__r"
        FROM (
          SELECT w.outcome AS key, ${run.days.from}::date AS day, w.outcome, count(*) AS visits,
                 count(*) FILTER (WHERE w.productive) AS productive, count(*) FILTER (WHERE NOT w.productive) AS unproductive,
                 count(*) FILTER (WHERE w."__followed") AS follow_ups, sum(w.sales) AS sales,
                 sum(w.collection) AS collection, sum(w.minutes) AS "__minutes", count(w.minutes) AS "__timed"
            FROM (${rows}) w GROUP BY w.outcome) g`,
  },
  totals: (_run, r) => ({
    share: { value: Prisma.sql`CASE WHEN count(*) > 0 THEN 100 END` },
    average: { value: Prisma.sql`sum(${r('__minutes')})::numeric / NULLIF(sum(${r('__timed')}), 0)` },
  }),
};

@Injectable()
export class VisitReports implements OnModuleInit {
  constructor(private readonly datasets: ReportDatasets) {}

  onModuleInit(): void {
    for (const d of [missed, unplanned, outcomeVisits, outcomes]) this.datasets.register(d);
  }
}
