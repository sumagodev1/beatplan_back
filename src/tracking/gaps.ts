import type { IsoDay } from '../common/dates.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { gapLimitSql } from './compliance.js';

/**
 * The gaps of these person-days, by the rule of the timeline: between check-in and check-out (else `now`), inside the
 * day, no position for longer than `gapLimitSql`, with the interval that was stored for the day. `pairs` gives
 * `user_id, day, sec`; the answer is `user_id, day, t0, t1`. The one rule for the stored gaps (`tracking_gaps`) and for
 * the days that are calculated when they are asked for (P11-C89).
 *
 * The bounds of a day are finished columns of `w` (OFFSET 0 keeps it a step of its own): under row level security only a
 * plain comparison may go into the index of the positions. Written as `recorded_on >= w.day - 1` the day is checked after
 * reading, and every person's whole month is read for one day (5 000 people: 300 000 pages and 21 s, now under 60 000
 * and 1 to 3 s).
 */
export function gapsSql(c: { timezone: string; now: Date }, pairs: Prisma.Sql): Prisma.Sql {
  const start = (d: string) => Prisma.sql`(${Prisma.raw(d)}::timestamp AT TIME ZONE ${c.timezone})`;
  return Prisma.sql`
    SELECT g.user_id, g.day, g.t0, g.t1
      FROM (
        SELECT w.user_id, w.day, w.lim, m.t AS t1, lag(m.t) OVER (PARTITION BY w.user_id, w.day ORDER BY m.t) AS t0
          FROM (SELECT p.user_id, p.day, a.check_in_at AS s,
                       LEAST(COALESCE(a.check_out_at, ${c.now}::timestamptz), ${start('(p.day + 1)')}) AS e,
                       ${gapLimitSql(Prisma.sql`p.sec`)} AS lim,
                       p.day - 1 AS d0, p.day + 1 AS d1, GREATEST(a.check_in_at, ${start('p.day')}) AS s0
                  FROM (${pairs}) p JOIN attendance_days a ON a.user_id = p.user_id AND a.date = p.day
                   AND a.deleted_at IS NULL AND a.check_in_at IS NOT NULL OFFSET 0) w
         CROSS JOIN LATERAL (
           SELECT w.s AS t UNION ALL SELECT w.e
           UNION ALL
           SELECT ls.recorded_at FROM location_samples ls
            WHERE ls.user_id = w.user_id AND ls.recorded_on BETWEEN w.d0 AND w.d1
              AND ls.recorded_at BETWEEN w.s0 AND w.e) m
         WHERE w.e > w.s) g
     WHERE g.t1 - g.t0 > g.lim * interval '1 second'`;
}

/** Interval that was in force on the day of the fact `f`, in seconds: a later change of the policy alters no past day. */
export const storedInterval = (f: string): Prisma.Sql =>
  Prisma.sql`COALESCE((${Prisma.raw(f)}.tracking_rule ->> 'intervalSec')::int, 0)`;

/** The stored gaps of the facts `f` (rows with `user_id, date, tracking_gaps`) in the form of `gapsSql`. */
export const storedGapsSql = (facts: Prisma.Sql): Prisma.Sql => Prisma.sql`
    SELECT f.user_id, f.date AS day, timestamptz 'epoch' + (g.x ->> 0)::bigint * interval '1 millisecond' AS t0,
           timestamptz 'epoch' + (g.x ->> 1)::bigint * interval '1 millisecond' AS t1
      FROM ${facts} f
     CROSS JOIN LATERAL jsonb_array_elements(
       CASE WHEN jsonb_typeof(f.tracking_gaps) = 'array' THEN f.tracking_gaps ELSE '[]'::jsonb END) AS g(x)`;

/**
 * Why there were no positions: the first alert that lies in the gap, else NO_DATA. Never stored: an alert can be opened or
 * closed later. `gaps` = `user_id, day, t0, t1` of the days from … to.
 */
export function gapReasonsSql(
  c: { timezone: string },
  days: { from: IsoDay; to: IsoDay },
  gaps: Prisma.Sql,
): Prisma.Sql {
  const at = (d: Prisma.Sql) => Prisma.sql`((${d})::timestamp AT TIME ZONE ${c.timezone})`;
  return Prisma.sql`
    SELECT DISTINCT ON (g.user_id, g.day, g.t0) g.user_id, g.day, g.t0, g.t1, COALESCE(al.kind, 'NO_DATA') AS reason
      FROM (${gaps}) g
      LEFT JOIN (SELECT a.id, a.user_id, a.kind, a.started_at, a.ended_at FROM tracking_alerts a
                  WHERE a.kind IN ('OFFLINE', 'GPS_OFF') AND a.started_at <= ${at(Prisma.sql`${days.to}::date + 1`)}
                    AND (a.ended_at IS NULL OR a.ended_at >= ${at(Prisma.sql`${days.from}::date`)})) al
             ON al.user_id = g.user_id AND al.started_at <= g.t1 AND (al.ended_at IS NULL OR al.ended_at >= g.t0)
     ORDER BY g.user_id, g.day, g.t0, al.started_at, al.id`;
}

/**
 * Stores the gaps of these days with their facts. Only of past days: those of today grow until it ends, so today stays
 * NULL and is calculated when it is asked for. The caller holds the facts' locks of these people and leaves out days
 * that have lost positions.
 */
export function storeGaps(
  tx: Tx,
  c: { tenantId: string; timezone: string; today: IsoDay; now: Date },
  userIds: readonly string[],
  days: readonly IsoDay[],
): Promise<number> {
  const of = Prisma.sql`SELECT f.user_id, f.date AS day, ${storedInterval('f')} AS sec
      FROM unnest(${userIds}::uuid[], ${days}::date[]) AS x(user_id, date)
      JOIN kpi_daily_facts f ON f.user_id = x.user_id AND f.date = x.date AND f.edition = 'LIVE'
     WHERE f.tenant_id = ${c.tenantId}::uuid AND f.date < ${c.today}::date AND f.expected_minutes > 0`;
  return tx.$executeRaw`
    UPDATE kpi_daily_facts f
       SET tracking_gaps = CASE WHEN x.date < ${c.today}::date THEN COALESCE(g.list, '[]'::jsonb) END
      FROM unnest(${userIds}::uuid[], ${days}::date[]) AS x(user_id, date)
      LEFT JOIN (SELECT n.user_id, n.day, jsonb_agg(jsonb_build_array((extract(epoch FROM n.t0) * 1000)::bigint,
                                                      (extract(epoch FROM n.t1) * 1000)::bigint) ORDER BY n.t0) AS list
                   FROM (${gapsSql(c, of)}) n GROUP BY n.user_id, n.day) g ON g.user_id = x.user_id AND g.day = x.date
     WHERE f.tenant_id = ${c.tenantId}::uuid AND f.user_id = x.user_id AND f.date = x.date AND f.edition = 'LIVE'`;
}
