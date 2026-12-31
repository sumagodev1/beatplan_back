import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { FigureEngine } from '../../kpi/figure-engine.js';
import { among, inDays, ReportDatasets } from '../report-datasets.js';
import { dailyFacts, summaryGap } from '../report-facts.js';
import type { ReportDataset, ReportRun } from '../report-types.js';

const FACTS = {
  planned: 'planned_visits',
  done: 'completed_visits',
  unplanned: 'unplanned_visits',
  tasks: 'tasks_closed',
  distance: 'distance_km',
} as const;
const FROZEN: readonly string[] = ['planned', 'done', 'unplanned'];

/** Read for the rows of a page only, unless the statement needs them of every row (`ReportRun.needs`). */
const LATE = ['first_at', 'last_at', 'status', 'stops'] as const;
/**
 * The day `day` of the organization as two moments `d.t0` and `d.t1`. As a step of its own (OFFSET 0), because under row
 * level security only a comparison with a finished value goes into an index, not one that still calculates (see gapsSql).
 */
const dayOf = (
  day: Prisma.Sql,
  tz: string,
): Prisma.Sql => Prisma.sql`(SELECT (${day}::timestamp AT TIME ZONE ${tz}) AS t0,
  ((${day} + 1)::timestamp AT TIME ZONE ${tz}) AS t1 OFFSET 0) d`;
const inDay = (t: Prisma.Sql): Prisma.Sql => Prisma.sql`${t} >= d.t0 AND ${t} < d.t1`;

/** Joint visits, by the day of joining. `days` = condition on the moment, `who` = condition on the person. */
const joint = (
  tz: string,
  days: (t: Prisma.Sql) => Prisma.Sql,
  who: (user: Prisma.Sql) => Prisma.Sql,
): Prisma.Sql => Prisma.sql`
  SELECT p.user_id, (p.joined_at AT TIME ZONE ${tz})::date AS date, count(DISTINCT p.visit_id) AS n,
         min(p.joined_at) AS first_at, max(GREATEST(p.joined_at, p.left_at)) AS last_at
    FROM visit_participants p JOIN visits jv ON jv.id = p.visit_id AND jv.deleted_at IS NULL
   WHERE p.role = 'JOINT' AND ${days(Prisma.sql`p.joined_at`)} ${who(Prisma.sql`p.user_id`)}
   GROUP BY 1, 2`;
/** Forms, by the day they were filled in. */
const forms = (
  tz: string,
  days: (t: Prisma.Sql) => Prisma.Sql,
  who: (user: Prisma.Sql) => Prisma.Sql,
): Prisma.Sql => Prisma.sql`
  SELECT x.submitted_by AS user_id, (x.created_at AT TIME ZONE ${tz})::date AS date, count(*) AS n,
         min(x.created_at) AS first_at, max(x.created_at) AS last_at
    FROM (SELECT s0.submitted_by, COALESCE(s0.client_time, s0.created_at) AS created_at
            FROM form_submissions s0 WHERE TRUE ${who(Prisma.sql`s0.submitted_by`)}) x WHERE ${days(Prisma.sql`x.created_at`)}
   GROUP BY 1, 2`;
/** The first check-in and the last check-out of visits, by the day of the check-in. */
const checkIns = (
  tz: string,
  days: (t: Prisma.Sql) => Prisma.Sql,
  who: (user: Prisma.Sql) => Prisma.Sql,
): Prisma.Sql => Prisma.sql`
  SELECT v.user_id, (v.check_in_at AT TIME ZONE ${tz})::date AS date, min(v.check_in_at) AS first_at,
         max(GREATEST(v.check_in_at, v.check_out_at)) AS last_at
    FROM visits v WHERE v.deleted_at IS NULL AND ${days(Prisma.sql`v.check_in_at`)} ${who(Prisma.sql`v.user_id`)}
   GROUP BY 1, 2`;
const FIRST = Prisma.sql`LEAST(a.check_in_at, v.first_at, j.first_at, fs.first_at)`;
const LAST = Prisma.sql`GREATEST(a.check_in_at, a.check_out_at, v.last_at, j.last_at, fs.last_at)`;
/** Without a summary of the day: why its stops are not known. */
const noStops = (run: ReportRun): Prisma.Sql => Prisma.sql`COALESCE(f."distance_km__r",
  CASE WHEN f.distance_km > 0 THEN CASE WHEN f.date < ${run.c.today}::date THEN 'RETENTION' ELSE 'BUILDING' END END)`;

/**
 * RPT-05: one row per person and day with work, planned work or a record of the day. What a KPI counts comes from the
 * daily facts, so the totals are the tiles; joint visits, forms, stops and claims are read from their records.
 *
 * Attendance, visits and location summaries are as many rows as the days themselves (460 000 for three months of 5 000
 * people), so each of them is joined only when the statement needs a column of it (`LATE`): to order by it, or for the
 * total of the stops. Whether a day is a row says its fact; only where that says nothing are they asked, day by day.
 */
const activityDays = (engine: FigureEngine): ReportDataset => ({
  key: 'activity.days',
  columns: [
    'first_at',
    'last_at',
    'status',
    'planned',
    'done',
    'unplanned',
    'joint',
    'tasks',
    'forms',
    'distance',
    'stops',
    'expenses',
    'no_visits',
  ],
  lateColumns: LATE,
  extra: [{ key: '__no_stops', of: 'stops' }],
  reasons: [...Object.keys(FACTS), 'stops'],
  frozen: FROZEN,
  presence: {
    always: '__shown',
    also: { tasks: '__tasks', expenses: '__expenses', distance: '__located', stops: '__located' },
  },
  filters: ['no_visits'],
  figures: true,
  once: true,
  gap: (run) => engine.gap(run.c.since, run.days, run.c.today),
  source(run) {
    const { from, to } = run.days;
    const tz = run.c.timezone;
    // moments of the period, in the organization's days
    const inside = (t: Prisma.Sql) => Prisma.sql`${t} >= (${from}::date::timestamp AT TIME ZONE ${tz})
      AND ${t} < ((${to}::date + 1)::timestamp AT TIME ZONE ${tz})`;
    const mine = (user: Prisma.Sql) => among(run, user);
    const facts = Object.entries(FACTS).map(([k, m]) => {
      const now = run.edition === 'CLOSED' && FROZEN.includes(k) ? `, f."${m}__l" AS "${k}__l"` : '';
      return Prisma.raw(`f."${m}" AS "${k}", f."${m}__r" AS "${k}__r"${now}`);
    });
    const needs = (...keys: (typeof LATE)[number][]) => keys.some((k) => run.needs.has(k));
    const times = needs('first_at', 'last_at');
    const [attendance, visits, summaries] = [times || needs('status'), times, needs('stops')];
    // one look for one person and day; a LIMIT, because PostgreSQL would read a plain EXISTS as a list of the whole table
    const some = (rows: Prisma.Sql) => Prisma.sql`COALESCE((SELECT TRUE FROM ${rows} LIMIT 1), FALSE)`;
    const told = Prisma.sql`(f.working_day > 0 OR f.planned_visits > 0 OR f.completed_visits > 0 OR f.unplanned_visits > 0
              OR j.n > 0 OR fs.n > 0) IS TRUE`;
    const row = Prisma.sql`
      SELECT f.user_id::text || '|' || f.date AS key, f.user_id, f.date AS day, ${Prisma.join(facts, ', ')},
             ${times ? FIRST : Prisma.sql`NULL::timestamptz`} AS first_at, ${times ? LAST : Prisma.sql`NULL::timestamptz`} AS last_at,
             ${attendance ? Prisma.sql`a.status_code` : Prisma.sql`NULL::text`} AS status,
             COALESCE(j.n, 0) AS joint, COALESCE(fs.n, 0) AS forms,
             ${summaries ? Prisma.sql`CASE WHEN ${summaryGap(run)} IS NULL THEN COALESCE(s.stops, 0) END` : Prisma.sql`NULL::int`} AS stops,
             ${summaries ? summaryGap(run) : Prisma.sql`NULL::text`} AS "stops__r", ${noStops(run)} AS "__no_stops",
             COALESCE(ex.amount, 0) AS expenses,
             COALESCE(f.attended_days > 0 AND f.completed_visits = 0 AND j.n IS NULL, FALSE) AS no_visits,
             (${told} OR ${some(Prisma.sql`attendance_days ad WHERE ad.user_id = f.user_id AND ad.date = f.date AND ad.deleted_at IS NULL`)}
              OR ${some(Prisma.sql`${dayOf(Prisma.sql`f.date`, tz)} JOIN visits vd ON vd.user_id = f.user_id AND ${inDay(Prisma.sql`vd.check_in_at`)}
                AND vd.deleted_at IS NULL AND vd.check_in_at IS NOT NULL`)}) AS "__shown",
             COALESCE(f.tasks_closed > 0, FALSE) AS "__tasks", COALESCE(ex.amount <> 0, FALSE) AS "__expenses",
             -- of a day that is a row anyway nobody asks whether its positions alone would make it one
             ((f.distance_km > 0) IS TRUE OR (NOT ${told}
               AND ${some(Prisma.sql`location_daily_summaries sd WHERE sd.user_id = f.user_id AND sd.date = f.date`)})) AS "__located"
        FROM ${dailyFacts(run, [...Object.values(FACTS), 'attended_days', 'working_day'])} f
        -- OFFSET 0: read once for the period, not once per row of the facts
        ${
          attendance
            ? Prisma.sql`LEFT JOIN (SELECT a.user_id, a.date, a.check_in_at, a.check_out_at, a.status_code FROM attendance_days a
                    WHERE a.deleted_at IS NULL AND ${inDays(run, Prisma.sql`a.date`)} ${mine(Prisma.sql`a.user_id`)}
                   OFFSET 0) a ON a.user_id = f.user_id AND a.date = f.date`
            : Prisma.empty
        }
        ${
          summaries
            ? Prisma.sql`LEFT JOIN (SELECT s.id, s.user_id, s.date, jsonb_array_length(s.stops) AS stops FROM location_daily_summaries s
                    WHERE ${inDays(run, Prisma.sql`s.date`)} ${mine(Prisma.sql`s.user_id`)}
                   OFFSET 0) s ON s.user_id = f.user_id AND s.date = f.date`
            : Prisma.empty
        }
        ${visits ? Prisma.sql`LEFT JOIN (${checkIns(tz, inside, mine)}) v ON v.user_id = f.user_id AND v.date = f.date` : Prisma.empty}
        LEFT JOIN (${joint(tz, inside, mine)}) j ON j.user_id = f.user_id AND j.date = f.date
        LEFT JOIN (${forms(tz, inside, mine)}) fs ON fs.user_id = f.user_id AND fs.date = f.date
        LEFT JOIN (SELECT cl.user_id, i.date, sum(i.amount) AS amount
                     FROM expense_claims cl JOIN expense_items i ON i.claim_id = cl.id
                    WHERE cl.deleted_at IS NULL AND cl.submitted_at IS NOT NULL AND i.date BETWEEN ${from}::date AND ${to}::date
                      ${among(run, Prisma.sql`cl.user_id`)}
                      AND NOT EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') st
                                       WHERE wd.key = 'expense_claim' AND wd.version = cl.workflow_version
                                         AND st ->> 'code' = cl.status AND st ->> 'category' = 'CANCELLED')
                    GROUP BY 1, 2) ex ON ex.user_id = f.user_id AND ex.date = f.date`;
    return Prisma.sql`SELECT x.* FROM (${row}) x ${run.own.no_visits === true ? Prisma.sql`WHERE x.no_visits` : Prisma.empty}`;
  },
  async late(run, tx, rows) {
    const tz = run.c.timezone;
    const pairs = Prisma.sql`unnest(${rows.map((r) => r.userId)}::uuid[], ${rows.map((r) => r.day)}::date[]) AS q(user_id, day)`;
    const who = (user: Prisma.Sql) => Prisma.sql`AND ${user} = q.user_id`;
    type Late = { user_id: string; day: string; first_at: Date | null; last_at: Date | null; status: string | null } & {
      made: boolean;
      stops: number | null;
    };
    const list = await tx.$queryRaw<Late[]>`
      SELECT q.user_id::text, q.day::text, ${FIRST} AS first_at, ${LAST} AS last_at, a.status_code AS status,
             s.id IS NOT NULL AS made, jsonb_array_length(s.stops) AS stops
        FROM ${pairs} CROSS JOIN LATERAL ${dayOf(Prisma.sql`q.day`, tz)}
        -- looked up for each of these rows: joined, PostgreSQL without statistics reads all days of attendance (0.5 s)
        LEFT JOIN LATERAL (SELECT ad.check_in_at, ad.check_out_at, ad.status_code FROM attendance_days ad
                            WHERE ad.user_id = q.user_id AND ad.date = q.day AND ad.deleted_at IS NULL OFFSET 0) a ON TRUE
        LEFT JOIN LATERAL (SELECT sd.id, sd.stops FROM location_daily_summaries sd
                            WHERE sd.user_id = q.user_id AND sd.date = q.day OFFSET 0) s ON TRUE
        LEFT JOIN LATERAL (${checkIns(tz, inDay, who)}) v ON TRUE
        LEFT JOIN LATERAL (${joint(tz, inDay, who)}) j ON TRUE
        LEFT JOIN LATERAL (${forms(tz, inDay, who)}) fs ON TRUE`;
    const of = new Map(list.map((x) => [`${x.user_id}|${x.day}`, x]));
    for (const r of rows) {
      const x = of.get(`${r.userId}|${r.day}`)!;
      Object.assign(r.values, { first_at: x.first_at, last_at: x.last_at, status: x.status });
      if (r.reasons.stops === 'SCOPE') continue;
      const why = x.made ? null : (r.values.__no_stops as string | null);
      r.values.stops = why ? null : (x.stops ?? 0);
      if (why) r.reasons.stops = why;
    }
  },
});

@Injectable()
export class ActivityReports implements OnModuleInit {
  constructor(
    private readonly datasets: ReportDatasets,
    private readonly engine: FigureEngine,
  ) {}

  onModuleInit(): void {
    this.datasets.register(activityDays(this.engine));
  }
}
