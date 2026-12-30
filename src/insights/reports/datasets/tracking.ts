import { Injectable, type OnModuleInit } from '@nestjs/common';
import { addDays, type IsoDay } from '../../../common/dates.js';
import { distanceM, pointInGeometry } from '../../../geo/geo.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { TERRITORY_TREE } from '../../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../../prisma/prisma.service.js';
import { PERM } from '../../../rbac/permission-keys.js';
import { gapLimitSql } from '../../../tracking/compliance.js';
import { TrackingFacts } from '../../facts/sources/tracking-facts.js';
import { ownMeasures } from '../../kpi/catalogue.js';
import { versionAtClosure } from '../../kpi/closed-weeks.js';
import { versionOn } from '../../kpi/definitions.js';
import { FigureEngine } from '../../kpi/figure-engine.js';
import { formulaSql } from '../../kpi/formula-sql.js';
import { ReportAccess } from '../report-access.js';
import { ReportDatasets } from '../report-datasets.js';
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
 * Names of the places: the nearest customer within `nearMeters` that the caller may open, else the smallest territory
 * around the position that they may open, else nothing. Coordinates never leave this function (§4.1).
 */
async function places(run: ReportRun, access: ReportAccess, tx: Tx, rows: RawRow[]): Promise<void> {
  const list = await fixes(run, tx, rows);
  const near = Number(run.def.settings.nearMeters ?? 0);
  const names = new Map<string, string>();
  const at = (f: Fix) => `${keyOf(f.user_id, f.day)}|${f.last}`;
  if (list.length && near > 0 && run.c.viewer.permissions.has(PERM.customerView)) {
    const v = access.figures.scope.visible(run.c.auth, [PERM.customerView], 'all');
    const found = await tx.$queryRaw<{ i: number; name: string; lat: number; lng: number }[]>`
      SELECT x.i::int, c.name, c.lat, c.lng
        FROM unnest(${list.map((f) => f.lat)}::float8[], ${list.map((f) => f.lng)}::float8[]) WITH ORDINALITY AS x(lat, lng, i)
        JOIN customers c ON c.deleted_at IS NULL
         AND c.lat BETWEEN x.lat - ${near / 110_000}::float8 AND x.lat + ${near / 110_000}::float8
         AND c.lng BETWEEN x.lng - ${near / 110_000}::float8 / GREATEST(cos(radians(x.lat)), 0.01)
                       AND x.lng + ${near / 110_000}::float8 / GREATEST(cos(radians(x.lat)), 0.01)
       WHERE ${access.figures.scope.customerSql(v, 'c')}
       ORDER BY x.i, c.name, c.id`;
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

/** One row per person and day with positions. The distance is that of the daily facts, as in every other figure. */
const movement = (engine: FigureEngine, access: ReportAccess): ReportDataset => ({
  key: 'tracking.movement',
  columns: ['first_at', 'last_at', 'distance', 'moving', 'idle', 'stops', 'mock', 'samples'],
  reasons: ['distance'],
  lateColumns: ['first_place', 'last_place'],
  filters: ['mock'],
  figures: true,
  gap: (run) => engine.gap(run.c.since, run.days, run.c.today),
  source: (run) => Prisma.sql`
    SELECT f.user_id::text || '|' || f.date AS key, f.user_id, f.date AS day, s.first_at, s.last_at, f.distance_km AS distance,
           CASE WHEN f.distance_km IS NULL THEN 'RETENTION' END AS "distance__r", s.moving_minutes AS moving,
           s.idle_minutes AS idle, jsonb_array_length(s.stops) AS stops, s.mock_count AS mock, s.samples
      FROM kpi_daily_facts f LEFT JOIN location_daily_summaries s ON s.user_id = f.user_id AND s.date = f.date
     WHERE f.edition = ${run.edition} AND f.date BETWEEN ${run.days.from}::date AND ${run.days.to}::date
       AND (s.samples > 0 OR f.distance_km > 0) ${run.own.mock === true ? Prisma.sql`AND s.mock_count > 0` : Prisma.empty}`,
  late: (run, tx, rows) => places(run, access, tx, rows),
});

// ───────────────────────────── RPT-07 ─────────────────────────────

/**
 * Gaps of these person-days, by the rule of the timeline: between check-in and check-out no position for longer than
 * `gapLimitSql`, with the interval that was stored for the day. `pairs` gives `user_id, day, sec`.
 */
const gapSql = (run: ReportRun, pairs: Prisma.Sql): Prisma.Sql => {
  const start = (d: string) => Prisma.sql`(${Prisma.raw(d)}::timestamp AT TIME ZONE ${run.c.timezone})`;
  return Prisma.sql`
    SELECT g.user_id, g.day, g.t0, g.t1,
           COALESCE((SELECT al.kind FROM tracking_alerts al
                      WHERE al.user_id = g.user_id AND al.kind IN ('OFFLINE', 'GPS_OFF') AND al.started_at <= g.t1
                        AND (al.ended_at IS NULL OR al.ended_at >= g.t0)
                      ORDER BY al.started_at, al.id LIMIT 1), 'NO_DATA') AS reason
      FROM (
        SELECT w.user_id, w.day, w.lim, m.t AS t1, lag(m.t) OVER (PARTITION BY w.user_id, w.day ORDER BY m.t) AS t0
          FROM (SELECT p.user_id, p.day, a.check_in_at AS s,
                       LEAST(COALESCE(a.check_out_at, ${run.c.now}::timestamptz), ${start('(p.day + 1)')}) AS e,
                       ${gapLimitSql(Prisma.sql`p.sec`)} AS lim
                  FROM (${pairs}) p JOIN attendance_days a ON a.user_id = p.user_id AND a.date = p.day
                   AND a.deleted_at IS NULL AND a.check_in_at IS NOT NULL) w
         CROSS JOIN LATERAL (
           SELECT w.s AS t UNION ALL SELECT w.e
           UNION ALL
           SELECT ls.recorded_at FROM location_samples ls
            WHERE ls.user_id = w.user_id AND ls.recorded_on BETWEEN w.day - 1 AND w.day + 1
              AND ls.recorded_at BETWEEN GREATEST(w.s, ${start('w.day')}) AND w.e) m
         WHERE w.e > w.s) g
     WHERE g.t1 - g.t0 > g.lim * interval '1 second'`;
};
const SEC = Prisma.sql`COALESCE((f.tracking_rule ->> 'intervalSec')::int, 0)`;

/** One row per person and day on which positions were expected. */
const compliance = (engine: FigureEngine, facts: TrackingFacts): ReportDataset => {
  const kpiOf = (run: ReportRun) => run.c.kpis.find((k) => k.code === COMPLIANCE && k.active);
  const totalFormula = (run: ReportRun) => {
    const k = kpiOf(run);
    const last = run.days.to < run.c.today ? run.days.to : run.c.today;
    if (!k) return null;
    return (
      (run.closed ? versionAtClosure(k.versions, last, run.closed.closedAt) : versionOn(k.versions, last))?.formula ??
      null
    );
  };
  /** The value of a day by the version in force on that day, as the figure of that day alone has it. */
  const daily = (run: ReportRun): Prisma.Sql => {
    const k = kpiOf(run);
    const parts: Prisma.Sql[] = [];
    let version: number | null = null;
    for (let d = run.days.from; k && d <= run.days.to && d <= run.c.today; d = addDays(d, 1)) {
      const v = versionOn(k.versions, d);
      if (!v || v.version === version) continue;
      version = v.version;
      const f = formulaSql(v.formula, 'f');
      // the newest part first: the first condition that holds decides
      parts.unshift(Prisma.sql`WHEN f.date >= ${d}::date THEN ${f?.value ?? Prisma.sql`NULL::numeric`}`);
    }
    return parts.length ? Prisma.sql`CASE ${Prisma.join(parts, ' ')} END` : Prisma.sql`NULL::numeric`;
  };
  const measures = (run: ReportRun) => {
    const f = totalFormula(run);
    return f && formulaSql(f, 'r') ? ownMeasures(f) : [];
  };
  return {
    key: 'tracking.compliance',
    columns: ['consent', 'expected', 'tracked', 'compliance', 'mock'],
    reasons: ['expected', 'tracked', 'compliance'],
    lateColumns: ['gaps', 'longest_gap', 'gap_reasons', 'gps_off'],
    extra: (run) => ['__sec', ...measures(run)],
    filters: ['below', 'reason'],
    figures: true,
    gap: (run) => engine.gap(run.c.since, run.days, run.c.today),
    async source(run, tx) {
      const { from, to } = run.days;
      const reason = (run.own.reason as string[] | undefined) ?? null;
      const { rawFrom } = await facts.cuts(tx, { tenantId: run.c.auth.tenantId, today: run.c.today });
      const base = Prisma.sql`f.edition = ${run.edition} AND f.date BETWEEN ${from}::date AND ${to}::date
        AND COALESCE(f.tracking_rule ->> 'mode', '') <> 'DISABLED'
        AND (f.expected_minutes > 0 OR (f.expected_minutes IS NULL AND f.attended_days > 0))`;
      const lost = (c: string) => Prisma.sql`CASE WHEN ${Prisma.raw(`f.${c}`)} IS NULL THEN 'RETENTION' END`;
      const rows = Prisma.sql`
        SELECT f.user_id::text || '|' || f.date AS key, f.user_id, f.date AS day,
               EXISTS (SELECT 1 FROM location_disclosure_acceptances la WHERE la.user_id = f.user_id
                        AND la.accepted_at < ((f.date + 1)::timestamp AT TIME ZONE ${run.c.timezone})) AS consent,
               f.expected_minutes AS expected, ${lost('expected_minutes')} AS "expected__r",
               f.tracked_minutes AS tracked, ${lost('tracked_minutes')} AS "tracked__r",
               ${daily(run)} AS compliance, COALESCE(${lost('expected_minutes')}, ${lost('tracked_minutes')}) AS "compliance__r",
               COALESCE(s.mock_count, 0) AS mock, ${SEC} AS "__sec"
               ${
                 measures(run).length
                   ? Prisma.sql`, ${Prisma.join(
                       measures(run).map((m) => Prisma.raw(`f."${m}"`)),
                       ', ',
                     )}`
                   : Prisma.empty
               }
          FROM kpi_daily_facts f LEFT JOIN location_daily_summaries s ON s.user_id = f.user_id AND s.date = f.date
         WHERE ${base}
           ${
             reason
               ? Prisma.sql`AND (f.user_id, f.date) IN (SELECT g.user_id, g.day FROM (${gapSql(
                   run,
                   Prisma.sql`SELECT f.user_id, f.date AS day, ${SEC} AS sec FROM kpi_daily_facts f
                               WHERE ${base} AND f.date >= ${rawFrom}::date`,
                 )}) g WHERE g.reason = ANY(${reason}::text[]))`
               : Prisma.empty
           }`;
      const below = run.own.below as number | undefined;
      return below === undefined
        ? rows
        : Prisma.sql`SELECT x.* FROM (${rows}) x WHERE x.compliance < ${String(below)}::numeric`;
    },
    totals: (run) => {
      const f = totalFormula(run);
      return { compliance: (f && formulaSql(f, 'r')?.total) || Prisma.sql`NULL::numeric` };
    },
    async late(run, tx, rows) {
      const { rawFrom } = await facts.cuts(tx, { tenantId: run.c.auth.tenantId, today: run.c.today });
      const pairs = Prisma.sql`SELECT * FROM unnest(${rows.map((r) => r.userId)}::uuid[], ${rows.map((r) => r.day)}::date[],
        ${rows.map((r) => Number(r.values.__sec))}::int[]) AS p(user_id, day, sec)`;
      const gaps = await tx.$queryRaw<
        { user_id: string; day: string; n: number; longest: number; reasons: string[] }[]
      >`
        SELECT g.user_id::text, g.day::text, count(*)::int AS n,
               round(extract(epoch FROM max(g.t1 - g.t0)) / 60)::int AS longest, array_agg(DISTINCT g.reason) AS reasons
          FROM (${gapSql(run, pairs)}) g GROUP BY 1, 2`;
      // time with the location switched off between check-in and check-out; alerts that overlap count once
      const off = await tx.$queryRaw<{ user_id: string; day: string; m: number }[]>`
        SELECT x.user_id::text, x.day::text, round(sum(extract(epoch FROM upper(x.r) - lower(x.r))) / 60)::int AS m
          FROM (SELECT p.user_id, p.day, unnest(range_agg(tstzrange(GREATEST(al.started_at, a.check_in_at),
                         LEAST(COALESCE(al.ended_at, ${run.c.now}::timestamptz), w.e)))) AS r
                  FROM (${pairs}) p JOIN attendance_days a ON a.user_id = p.user_id AND a.date = p.day
                   AND a.deleted_at IS NULL AND a.check_in_at IS NOT NULL
                 CROSS JOIN LATERAL (SELECT LEAST(COALESCE(a.check_out_at, ${run.c.now}::timestamptz),
                         ((p.day + 1)::timestamp AT TIME ZONE ${run.c.timezone})) AS e) w
                  JOIN tracking_alerts al ON al.user_id = p.user_id AND al.kind = 'GPS_OFF' AND al.started_at < w.e
                   AND (al.ended_at IS NULL OR al.ended_at > a.check_in_at)
                 WHERE w.e > a.check_in_at
                 GROUP BY p.user_id, p.day) x GROUP BY 1, 2`;
      const gapOf = new Map(gaps.map((g) => [keyOf(g.user_id, g.day), g]));
      const offOf = new Map(off.map((o) => [keyOf(o.user_id, o.day), o.m]));
      for (const r of rows) {
        const g = gapOf.get(keyOf(r.userId, r.day));
        // without the raw positions nobody can say where the gaps were
        const gone = r.day < rawFrom;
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
  constructor(
    private readonly datasets: ReportDatasets,
    private readonly engine: FigureEngine,
    private readonly access: ReportAccess,
    private readonly facts: TrackingFacts,
  ) {}

  onModuleInit(): void {
    this.datasets.register(movement(this.engine, this.access));
    this.datasets.register(compliance(this.engine, this.facts));
  }
}
