import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { IsoDay } from '../../../common/dates.js';
import { distanceM, pointInGeometry } from '../../../geo/geo.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { TERRITORY_TREE } from '../../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../../prisma/prisma.service.js';
import { inIndexOrder } from '../../../prisma/without-nested-loops.js';
import { PERM } from '../../../rbac/permission-keys.js';
import {
  gapReasonsSql,
  gapStartSql,
  gapsSql,
  storedGapsSql,
  storedInterval,
  storedRuleSql,
} from '../../../tracking/gaps.js';
import { TrackingFacts } from '../../facts/sources/tracking-facts.js';
import { type KpiFormula, ownMeasures } from '../../kpi/catalogue.js';
import { FigureEngine } from '../../kpi/figure-engine.js';
import { formulaSql } from '../../kpi/formula-sql.js';
import { ReportAccess } from '../report-access.js';
import { among, ReportDatasets } from '../report-datasets.js';
import { dailyFacts, factColumn, locationSummaries, summaryGap, worstOf } from '../report-facts.js';
import { byPart, kpiParts, kpiTotal } from '../report-kpi.js';
import type { RawRow, ReportDataset, ReportRun } from '../report-types.js';

const COMPLIANCE = 'tracking_compliance_pct';
const keyOf = (user: string | null, day: IsoDay) => `${user}|${day}`;

// ───────────────────────────── RPT-06 ─────────────────────────────

type Fix = { user_id: string; day: string; last: boolean; lat: number; lng: number };

/** First and last position of these days, while the raw positions are kept. */
function fixes(run: ReportRun, tx: Tx, rows: readonly RawRow[]): Promise<Fix[]> {
  return tx.$queryRaw<Fix[]>`
    SELECT x.user_id::text, x.day::text, w.last, s.lat, s.lng
      FROM unnest(${rows.map((r) => r.userId)}::uuid[], ${rows.map((r) => r.day)}::date[],
                  ${rows.map((r) => r.values.first_at ?? null)}::timestamptz[],
                  ${rows.map((r) => r.values.last_at ?? null)}::timestamptz[]) AS x(user_id, day, first_at, last_at)
     CROSS JOIN LATERAL (VALUES (FALSE, x.first_at), (TRUE, x.last_at)) AS w(last, at)
     CROSS JOIN LATERAL (
       SELECT ls.lat, ls.lng FROM location_samples ls
        WHERE ls.user_id = x.user_id AND ls.recorded_on BETWEEN x.day - 1 AND x.day + 1 AND ls.recorded_at = w.at LIMIT 1) s`;
}

/**
 * Customers `c` in the square of `near` meters around each position. The sides are finished columns (OFFSET 0): under row
 * level security only so they go into the index, else every position is compared with every customer (see gapsSql). The
 * customers are a step of their own for each position, in the order of the index with `lat`, and the statement is to be run
 * with `inIndexOrder`: of an organization that the statistics do not know yet PostgreSQL expects one customer, for which
 * any index is as good, and would read all of them.
 */
export const nearSql = (
  list: readonly { lat: number; lng: number }[],
  near: number,
  visible: Prisma.Sql,
): Prisma.Sql => {
  const side = Prisma.sql`${near / 110_000}::float8`;
  return Prisma.sql`
      SELECT x.i::int, c.name, c.lat, c.lng
        FROM unnest(${list.map((f) => f.lat)}::float8[], ${list.map((f) => f.lng)}::float8[]) WITH ORDINALITY AS x(lat, lng, i)
       CROSS JOIN LATERAL (SELECT x.lat - ${side} AS south, x.lat + ${side} AS north,
                                  x.lng - ${side} / GREATEST(cos(radians(x.lat)), 0.01) AS west,
                                  x.lng + ${side} / GREATEST(cos(radians(x.lat)), 0.01) AS east OFFSET 0) o
       CROSS JOIN LATERAL (SELECT k.* FROM customers k
                            WHERE k.deleted_at IS NULL AND k.lat BETWEEN o.south AND o.north
                              AND k.lng BETWEEN o.west AND o.east
                            ORDER BY k.tenant_id, k.lat) c
       WHERE ${visible}
       ORDER BY x.i, c.name, c.id`;
};

/**
 * Names of the places: the nearest customer within `nearMeters` that the caller may open, else the smallest territory
 * around the position that they may open, else nothing. Coordinates never leave this function (§4.1).
 */
async function places(run: ReportRun, access: ReportAccess, tx: Tx, rows: RawRow[]): Promise<void> {
  const list = await fixes(run, tx, rows);
  const near = Number(run.def.settings.nearMeters ?? 0);
  const names = new Map<string, string>();
  const at = (f: Fix) => `${keyOf(f.user_id, f.day)}|${f.last}`;
  const { permissions, modules } = run.c.viewer;
  if (list.length && near > 0 && modules.has('customers') && permissions.has(PERM.customerView)) {
    const v = access.figures.scope.visible(run.c.auth, [PERM.customerView], 'all');
    const found = await inIndexOrder(tx, () =>
      tx.$queryRaw<{ i: number; name: string; lat: number; lng: number }[]>(
        nearSql(list, near, access.figures.scope.customerSql(v, 'c')),
      ),
    );
    const best = new Map<number, number>();
    for (const c of found) {
      const f = list[c.i - 1]!;
      const m = distanceM(f.lat, f.lng, c.lat, c.lng);
      if (m > near || m >= (best.get(c.i) ?? Infinity)) continue;
      best.set(c.i, m);
      names.set(at(f), c.name);
    }
  }
  const rest = list.filter((f) => !names.has(at(f)));
  if (rest.length) {
    const box = (k: 'lat' | 'lng', d: 1 | -1) => rest.reduce((a, f) => (d * f[k] > d * a ? f[k] : a), rest[0]![k]);
    const areas = await tx.$queryRaw<
      { name: string; geometry: Parameters<typeof pointInGeometry>[2]; a: number; b: number; c: number; d: number }[]
    >`SELECT n.name, b.geometry, b.min_lat AS a, b.max_lat AS b, b.min_lng AS c, b.max_lng AS d
        FROM territory_boundaries b JOIN hierarchy_nodes n ON n.id = b.node_id AND n.deleted_at IS NULL
       WHERE b.deleted_at IS NULL AND b.min_lat <= ${box('lat', 1)} AND b.max_lat >= ${box('lat', -1)}
         AND b.min_lng <= ${box('lng', 1)} AND b.max_lng >= ${box('lng', -1)}
         AND ${access.node(run.open, TERRITORY_TREE, Prisma.sql`n.id`, run.c.today)}
       ORDER BY b.area_km2, n.name, n.id`;
    for (const f of rest) {
      const hit = areas.find(
        (x) =>
          f.lat >= x.a && f.lat <= x.b && f.lng >= x.c && f.lng <= x.d && pointInGeometry(f.lat, f.lng, x.geometry),
      );
      if (hit) names.set(at(f), hit.name);
    }
  }
  for (const r of rows) {
    r.values.first_place = names.get(`${keyOf(r.userId, r.day)}|false`) ?? null;
    r.values.last_place = names.get(`${keyOf(r.userId, r.day)}|true`) ?? null;
  }
}

const SUMMARY = {
  first_at: 's.first_at',
  last_at: 's.last_at',
  moving: 's.moving_minutes',
  idle: 's.idle_minutes',
  stops: 'jsonb_array_length(s.stops)',
  mock: 's.mock_count',
  samples: 's.samples',
};

/** One row per person and day with positions. The distance is that of the daily facts, as in every other figure. */
const movement = (engine: FigureEngine, access: ReportAccess, facts: TrackingFacts): ReportDataset => ({
  key: 'tracking.movement',
  columns: [...Object.keys(SUMMARY), 'distance'],
  reasons: [...Object.keys(SUMMARY), 'distance'],
  // a day whose positions were deleted is no row, but nobody can add up the days any more
  presence: { always: '__shown', also: {} },
  lateColumns: ['first_place', 'last_place'],
  filters: ['mock'],
  figures: true,
  once: true,
  gap: (run) => engine.gap(run.c.since, run.days, run.c.today),
  source(run) {
    const why = summaryGap(run);
    const cols = Object.entries(SUMMARY).map(
      ([k, x]) => Prisma.sql`${Prisma.raw(`${x} AS "${k}"`)}, ${why} AS ${Prisma.raw(`"${k}__r"`)}`,
    );
    return Prisma.sql`
      SELECT f.user_id::text || '|' || f.date AS key, f.user_id, f.date AS day, f.distance_km AS distance,
             f."distance_km__r" AS "distance__r", ${Prisma.join(cols, ', ')},
             COALESCE(s.samples > 0 OR f.distance_km > 0, FALSE) AS "__shown"
        FROM ${dailyFacts(run, ['distance_km'])} f
        LEFT JOIN ${locationSummaries(run)} s ON s.user_id = f.user_id AND s.date = f.date
       ${run.own.mock === true ? Prisma.sql`WHERE s.mock_count > 0` : Prisma.empty}`;
  },
  async late(run, tx, rows) {
    await places(run, access, tx, rows);
    const { rawFrom } = await facts.cuts(tx, { tenantId: run.c.auth.tenantId, today: run.c.today });
    for (const r of rows)
      for (const k of ['first', 'last']) {
        // without the positions nobody can say where it was; without a name for the place the cell is just empty
        const why = r.reasons[`${k}_at`] ?? (r.day < rawFrom ? 'RETENTION' : null);
        if (why && !r.values[`${k}_place`]) r.reasons[`${k}_place`] = why;
      }
  },
});

// ───────────────────────────── RPT-07 ─────────────────────────────

/** Technical limit, not organization policy. */
export const LIVE_GAPS = {
  /**
   * Person-days without stored gaps (today, and the past until the step `gaps` has filled it) whose positions one report
   * reads for its filter by reason. More of them would end in REPORT_TIMEOUT: the past days beyond it, the oldest ones,
   * are "still being prepared" (BUILDING)
   */
  max: 10_000,
};

const reasonsOf = (run: ReportRun) => (run.own.reason as string[] | undefined) ?? null;

type LiveGaps = {
  /** From this day on they were calculated; null = no day */
  since: IsoDay | null;
  users: string[];
  days: IsoDay[];
};

/** The person-days `t` of the run whose gaps are not stored although their positions are there. */
const dueGaps = (run: ReportRun, rawFrom: IsoDay) => Prisma.sql`FROM kpi_daily_facts t
    WHERE t.edition = 'LIVE' AND t.tracking_gaps IS NULL AND t.expected_minutes > 0 AND t.date >= ${rawFrom}::date
      AND t.date BETWEEN ${run.days.from}::date AND ${run.days.to}::date ${among(run, Prisma.sql`t.user_id`)}`;

/**
 * The filter by reason for the days without stored gaps: which of them have a gap with one of these reasons. The newest
 * whole days first, as many as `max` allows. Today always: its gaps are stored when it is over, so "still being prepared"
 * would be said all day. If that takes too long, the answer is REPORT_TIMEOUT with the advice to narrow the filters.
 */
async function liveGaps(run: ReportRun, tx: Tx, rawFrom: IsoDay, reasons: string[], max: number): Promise<LiveGaps> {
  const due = dueGaps(run, rawFrom);
  const count = await tx.$queryRaw<{ day: string; n: number }[]>`
    SELECT t.date::text AS day, count(*)::int AS n ${due} GROUP BY 1 ORDER BY 1 DESC`;
  let since: IsoDay | null = null;
  let sum = 0;
  for (const { day, n } of count) {
    sum += n;
    if (sum > max && day < run.c.today) break;
    since = day;
  }
  if (!since) return { since, users: [], days: [] };
  const pairs = Prisma.sql`SELECT t.user_id, t.date AS day, ${storedRuleSql('t')} ${due} AND t.date >= ${since}::date`;
  const hits = await tx.$queryRaw<{ user_id: string; day: string }[]>`
    SELECT DISTINCT g.user_id::text, g.day::text FROM (${gapReasonsSql(run.c, run.days, gapsSql(run.c, pairs))}) g
     WHERE g.reason = ANY(${reasons}::text[])`;
  return { since, users: hits.map((h) => h.user_id), days: hits.map((h) => h.day) };
}

/** One row per person and day on which positions were expected. */
const compliance = (engine: FigureEngine, facts: TrackingFacts, limits: { liveGaps: number }): ReportDataset => {
  const kpiOf = (run: ReportRun) => run.c.kpis.find((k) => k.code === COMPLIANCE);
  const isOff = (run: ReportRun) => !run.def.columns.some((c) => c.key === 'compliance' && !c.off);
  /** The definition of each part of the period, that of the total, and the measures of all of them */
  const formulas = (run: ReportRun) => {
    const k = isOff(run) ? undefined : kpiOf(run);
    const parts = k ? kpiParts(k, run.days, run.c.today) : [];
    const total = k ? kpiTotal(k, run.days, run.c.today, run.closed) : null;
    const sums = total ? ownMeasures(total) : [];
    const all = [...parts.flatMap((p) => (p.formula ? ownMeasures(p.formula) : [])), ...sums];
    return {
      parts,
      total,
      sums,
      all: [...new Set([...all, 'expected_minutes', 'tracked_minutes', 'distance_km', 'attended_days'])],
    };
  };
  const base = Prisma.sql`COALESCE(f.tracking_rule ->> 'mode', '') <> 'DISABLED'
    AND (f.expected_minutes > 0 OR (f."expected_minutes__r" IS NOT NULL AND f.attended_days > 0))`;
  /** Where the gaps of a day come from. Of a closed week too the row of today says it: the closure does not freeze them. */
  const state = (rawFrom: IsoDay) => Prisma.sql`CASE WHEN jsonb_typeof(f.tracking_gaps) = 'array' THEN 'STORED'
    WHEN f.tracking_gaps IS NOT NULL OR f.date < ${rawFrom}::date OR f."expected_minutes__r" = 'RETENTION' THEN 'GONE'
    ELSE 'LIVE' END`;
  // an answer asks for its rows several times: the positions are read once per transaction
  const memo = new WeakMap<object, Map<string, Promise<LiveGaps>>>();
  const live = (run: ReportRun, tx: Tx, rawFrom: IsoDay, reasons: string[]) => {
    const of = memo.get(tx) ?? new Map<string, Promise<LiveGaps>>();
    memo.set(tx, of);
    const key = JSON.stringify([run.days, reasons, run.only ?? null, run.c.now]);
    const found = of.get(key) ?? liveGaps(run, tx, rawFrom, reasons, limits.liveGaps);
    of.set(key, found);
    return found;
  };
  return {
    key: 'tracking.compliance',
    columns: ['consent', 'expected', 'tracked', 'compliance', 'mock'],
    reasons: ['expected', 'tracked', 'compliance', 'mock'],
    lateColumns: ['gaps', 'longest_gap', 'gap_reasons', 'gps_off'],
    extra: (run) => [
      '__sec',
      '__nb',
      '__fw',
      '__gaps',
      { key: '__why', of: 'compliance' },
      ...formulas(run).sums.map((_, i) => ({ key: `__t${i}`, of: 'compliance' })),
    ],
    kpis: { compliance: { code: COMPLIANCE } },
    filterColumns: { below: 'compliance' },
    filters: ['below', 'reason'],
    // asked for a reason, a day whose gaps nobody knows (any more or yet) may be a row or not
    presence: { always: '__shown', also: {} },
    unsure: '__open',
    once: true,
    // a file takes only stored gaps, and those of today: the step `gaps` is filling the others
    async waits(run, tx) {
      if (!reasonsOf(run)) return false;
      const { rawFrom } = await facts.cuts(tx, { tenantId: run.c.auth.tenantId, today: run.c.today });
      const [x] = await tx.$queryRaw<{ waits: boolean }[]>`
        SELECT EXISTS (SELECT 1 ${dueGaps(run, rawFrom)} AND t.date < ${run.c.today}::date) AS waits`;
      return x!.waits;
    },
    figures: true,
    gap: (run) => engine.gap(run.c.since, run.days, run.c.today),
    async source(run, tx) {
      const reasons = reasonsOf(run);
      const { rawFrom, summaryFrom } = await facts.cuts(tx, { tenantId: run.c.auth.tenantId, today: run.c.today });
      const { parts, sums, all } = formulas(run);
      const daily = dailyFacts(run, all, { raw: ['tracking_rule', 'tracking_gaps'] });
      const f = (m: string) => Prisma.raw(`f."${factColumn(all, m)}"`);
      const why = (m: string) => Prisma.raw(`f."${factColumn(all, m)}__r"`);
      // the version in force on the day decides, as the figure of that day alone has it
      const byDay = (of: (x: KpiFormula) => Prisma.Sql, none: Prisma.Sql) =>
        byPart(parts, Prisma.sql`f.date`, of, none);
      const value = byDay((x) => formulaSql(x, f)?.value ?? Prisma.sql`NULL::numeric`, Prisma.sql`NULL::numeric`);
      const lost = byDay((x) => worstOf(ownMeasures(x).map(why)), Prisma.sql`NULL::text`);
      const asked = reasons && (await live(run, tx, rawFrom, reasons));
      const hits =
        asked &&
        Prisma.sql`LEFT JOIN (
          SELECT DISTINCT g.user_id, g.day
            FROM (${gapReasonsSql(
              run.c,
              run.days,
              storedGapsSql(Prisma.sql`(SELECT t.user_id, t.date, t.tracking_gaps FROM kpi_daily_facts t
                WHERE t.edition = 'LIVE' AND t.date BETWEEN ${run.days.from}::date AND ${run.days.to}::date
                  ${among(run, Prisma.sql`t.user_id`)})`),
            )}) g WHERE g.reason = ANY(${reasons}::text[])
          UNION SELECT * FROM unnest(${asked.users}::uuid[], ${asked.days}::date[])) hit
          ON hit.user_id = f.user_id AND hit.day = f.date`;
      const open = asked
        ? Prisma.sql`CASE ${state(rawFrom)} WHEN 'GONE' THEN 'RETENTION' WHEN 'LIVE' THEN COALESCE(f."expected_minutes__r",
            CASE WHEN f.date >= ${asked.since}::date THEN NULL ELSE 'BUILDING' END) END`
        : Prisma.sql`NULL::text`;
      const totals = sums.map((m, i) => Prisma.sql`, ${f(m)} AS ${Prisma.raw(`"__t${i}"`)}`);
      return Prisma.sql`
        SELECT x.*, x."__open" IS NULL AS "__shown", COALESCE(x."__lost", CASE WHEN x.compliance IS NULL THEN 'NO_BASE' END) AS "compliance__r"
          FROM (
            SELECT f.user_id::text || '|' || f.date AS key, f.user_id, f.date AS day,
                   EXISTS (SELECT 1 FROM location_disclosure_acceptances la WHERE la.user_id = f.user_id
                            AND la.accepted_at < ((f.date + 1)::timestamp AT TIME ZONE ${run.c.timezone})) AS consent,
                   f.expected_minutes AS expected, f."expected_minutes__r" AS "expected__r",
                   f.tracked_minutes AS tracked, f."tracked_minutes__r" AS "tracked__r",
                   ${value} AS compliance, ${lost} AS "__lost", ${worstOf(sums.map(why))} AS "__why",
                   COALESCE(s.mock_count, 0) AS mock,
                   CASE WHEN s.id IS NULL THEN COALESCE(f."distance_km__r",
                     CASE WHEN f.date < ${summaryFrom}::date THEN 'RETENTION' END) END AS "mock__r",
                   ${storedInterval('f')} AS "__sec", f.tracking_rule ->> 'notBefore' AS "__nb",
                   COALESCE((f.tracking_rule ->> 'fieldWorkStep')::boolean, FALSE) AS "__fw",
                   ${state(rawFrom)} AS "__gaps", ${open} AS "__open"
                   ${totals.length ? Prisma.join(totals, '') : Prisma.empty}
              FROM ${daily} f LEFT JOIN ${locationSummaries(run)} s ON s.user_id = f.user_id AND s.date = f.date
              ${hits ?? Prisma.empty}
             WHERE ${base} ${hits ? Prisma.sql`AND (hit.user_id IS NOT NULL OR ${open} IS NOT NULL)` : Prisma.empty}) x`;
    },
    after(run) {
      const below = run.own.below as number | undefined;
      if (below === undefined) return null;
      return { column: 'compliance', where: (x) => Prisma.sql`${x} < ${String(below)}::numeric` };
    },
    totals(run, r) {
      const { total, sums } = formulas(run);
      const sql = formulaSql(total, (m) => r(`__t${sums.indexOf(m)}`));
      return { compliance: { value: sql?.total ?? Prisma.sql`NULL::numeric`, reason: '__why' } };
    },
    async late(run, tx, rows) {
      // the rule of the day as the stored gaps had it (`storedRuleSql`): the interval, `notBefore`, the step
      const pairsOf = (list: readonly RawRow[]) => Prisma.sql`SELECT * FROM unnest(${list.map((r) => r.userId)}::uuid[],
        ${list.map((r) => r.day)}::date[], ${list.map((r) => Number(r.values.__sec))}::int[],
        ${list.map((r) => (typeof r.values.__nb === 'string' ? r.values.__nb : null))}::text[],
        ${list.map((r) => r.values.__fw === true)}::boolean[]) AS p(user_id, day, sec, nb, fw)`;
      const from = (x: string) => rows.filter((r) => r.values.__gaps === x);
      const pairs = pairsOf(rows);
      const gaps = await tx.$queryRaw<
        { user_id: string; day: string; n: number; longest: number; reasons: string[] }[]
      >`
        SELECT g.user_id::text, g.day::text, count(*)::int AS n,
               round(extract(epoch FROM max(g.t1 - g.t0)) / 60)::int AS longest, array_agg(DISTINCT g.reason) AS reasons
          FROM (${gapReasonsSql(
            run.c,
            run.days,
            Prisma.sql`${storedGapsSql(Prisma.sql`(SELECT t.user_id, t.date, t.tracking_gaps
                FROM (${pairsOf(from('STORED'))}) p
                JOIN kpi_daily_facts t ON t.user_id = p.user_id AND t.date = p.day AND t.edition = 'LIVE')`)}
              UNION ALL ${gapsSql(run.c, pairsOf(from('LIVE')))}`,
          )}) g GROUP BY 1, 2`;
      // time with the location switched off in the same window as the gaps (from its opening, `gapStartSql`, to
      // check-out); alerts that overlap count once
      const off = await tx.$queryRaw<{ user_id: string; day: string; m: number }[]>`
        SELECT x.user_id::text, x.day::text, round(sum(extract(epoch FROM upper(x.r) - lower(x.r))) / 60)::int AS m
          FROM (SELECT p.user_id, p.day, unnest(range_agg(tstzrange(GREATEST(al.started_at, w.s),
                         LEAST(COALESCE(al.ended_at, ${run.c.now}::timestamptz), w.e)))) AS r
                  FROM (${pairs}) p JOIN attendance_days a ON a.user_id = p.user_id AND a.date = p.day
                   AND a.deleted_at IS NULL AND a.check_in_at IS NOT NULL
                 CROSS JOIN LATERAL (SELECT ${gapStartSql(run.c, 'p', 'a')} AS s,
                         LEAST(COALESCE(a.check_out_at, ${run.c.now}::timestamptz),
                         ((p.day + 1)::timestamp AT TIME ZONE ${run.c.timezone})) AS e) w
                  JOIN tracking_alerts al ON al.user_id = p.user_id AND al.kind = 'GPS_OFF' AND al.started_at < w.e
                   -- an old upload could end an alert before it began: such a range does not exist
                   AND COALESCE(al.ended_at, ${run.c.now}::timestamptz) > GREATEST(al.started_at, w.s)
                 WHERE w.e > w.s
                 GROUP BY p.user_id, p.day) x GROUP BY 1, 2`;
      const gapOf = new Map(gaps.map((g) => [keyOf(g.user_id, g.day), g]));
      const offOf = new Map(off.map((o) => [keyOf(o.user_id, o.day), o.m]));
      for (const r of rows) {
        const g = gapOf.get(keyOf(r.userId, r.day));
        // without the raw positions nobody can say where the gaps were, unless they were stored in time
        const gone = r.values.__gaps === 'GONE';
        r.values.gaps = gone ? null : (g?.n ?? 0);
        r.values.longest_gap = gone ? null : (g?.longest ?? 0);
        r.values.gap_reasons = gone ? [] : (g?.reasons ?? []);
        if (gone) for (const k of ['gaps', 'longest_gap', 'gap_reasons']) r.reasons[k] = 'RETENTION';
        r.values.gps_off = offOf.get(keyOf(r.userId, r.day)) ?? 0;
      }
    },
  };
};

@Injectable()
export class TrackingReports implements OnModuleInit {
  /** a test may narrow it */
  readonly limits = { liveGaps: LIVE_GAPS.max };

  constructor(
    private readonly datasets: ReportDatasets,
    private readonly engine: FigureEngine,
    private readonly access: ReportAccess,
    private readonly facts: TrackingFacts,
  ) {}

  onModuleInit(): void {
    this.datasets.register(movement(this.engine, this.access, this.facts));
    this.datasets.register(compliance(this.engine, this.facts, this.limits));
  }
}
