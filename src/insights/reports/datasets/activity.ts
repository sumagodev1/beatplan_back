import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { FigureEngine } from '../../kpi/figure-engine.js';
import { among, inDays, ReportDatasets } from '../report-datasets.js';
import { dailyFacts, summaryGap } from '../report-facts.js';
import type { ReportDataset } from '../report-types.js';

const FACTS = {
  planned: 'planned_visits',
  done: 'completed_visits',
  unplanned: 'unplanned_visits',
  tasks: 'tasks_closed',
  distance: 'distance_km',
} as const;
const FROZEN: readonly string[] = ['planned', 'done', 'unplanned'];

/**
 * RPT-05: one row per person and day with work, planned work or a record of the day. What a KPI counts comes from the
 * daily facts, so the totals are the tiles; joint visits, forms, stops and claims are read from their records.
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
    const local = (t: Prisma.Sql) => Prisma.sql`(${t} AT TIME ZONE ${tz})::date`;
    const inside = (t: Prisma.Sql) => Prisma.sql`${t} >= (${from}::date::timestamp AT TIME ZONE ${tz})
      AND ${t} < ((${to}::date + 1)::timestamp AT TIME ZONE ${tz})`;
    const facts = Object.entries(FACTS).map(([k, m]) => {
      const now = run.edition === 'CLOSED' && FROZEN.includes(k) ? `, f."${m}__l" AS "${k}__l"` : '';
      return Prisma.raw(`f."${m}" AS "${k}", f."${m}__r" AS "${k}__r"${now}`);
    });
    const row = Prisma.sql`
      SELECT f.user_id::text || '|' || f.date AS key, f.user_id, f.date AS day, ${Prisma.join(facts, ', ')},
             LEAST(a.check_in_at, v.first_at, j.first_at, fs.first_at) AS first_at,
             GREATEST(a.check_in_at, a.check_out_at, v.last_at, j.last_at, fs.last_at) AS last_at,
             a.status_code AS status, COALESCE(j.n, 0) AS joint, COALESCE(fs.n, 0) AS forms,
             CASE WHEN ${summaryGap(run)} IS NULL THEN COALESCE(s.stops, 0) END AS stops,
             ${summaryGap(run)} AS "stops__r", COALESCE(ex.amount, 0) AS expenses,
             COALESCE(f.attended_days > 0 AND f.completed_visits = 0 AND j.n IS NULL, FALSE) AS no_visits,
             COALESCE(a.id IS NOT NULL OR v.first_at IS NOT NULL OR j.n > 0 OR fs.n > 0 OR f.working_day > 0
              OR f.planned_visits > 0 OR f.completed_visits > 0 OR f.unplanned_visits > 0, FALSE) AS "__shown",
             COALESCE(f.tasks_closed > 0, FALSE) AS "__tasks", COALESCE(ex.amount <> 0, FALSE) AS "__expenses",
             COALESCE(s.id IS NOT NULL OR f.distance_km > 0, FALSE) AS "__located"
        FROM ${dailyFacts(run, [...Object.values(FACTS), 'attended_days', 'working_day'])} f
        -- OFFSET 0: read once for the period, not once per row of the facts
        LEFT JOIN (SELECT a.id, a.user_id, a.date, a.check_in_at, a.check_out_at, a.status_code FROM attendance_days a
                    WHERE a.deleted_at IS NULL AND ${inDays(run, Prisma.sql`a.date`)} ${among(run, Prisma.sql`a.user_id`)}
                   OFFSET 0) a ON a.user_id = f.user_id AND a.date = f.date
        LEFT JOIN (SELECT s.id, s.user_id, s.date, jsonb_array_length(s.stops) AS stops FROM location_daily_summaries s
                    WHERE ${inDays(run, Prisma.sql`s.date`)} ${among(run, Prisma.sql`s.user_id`)}
                   OFFSET 0) s ON s.user_id = f.user_id AND s.date = f.date
        LEFT JOIN (SELECT v.user_id, ${local(Prisma.sql`v.check_in_at`)} AS date, min(v.check_in_at) AS first_at,
                          max(GREATEST(v.check_in_at, v.check_out_at)) AS last_at
                     FROM visits v WHERE v.deleted_at IS NULL AND ${inside(Prisma.sql`v.check_in_at`)}
                      ${among(run, Prisma.sql`v.user_id`)}
                    GROUP BY 1, 2) v ON v.user_id = f.user_id AND v.date = f.date
        LEFT JOIN (SELECT p.user_id, ${local(Prisma.sql`p.joined_at`)} AS date, count(DISTINCT p.visit_id) AS n,
                          min(p.joined_at) AS first_at, max(GREATEST(p.joined_at, p.left_at)) AS last_at
                     FROM visit_participants p JOIN visits jv ON jv.id = p.visit_id AND jv.deleted_at IS NULL
                    WHERE p.role = 'JOINT' AND ${inside(Prisma.sql`p.joined_at`)}
                      ${among(run, Prisma.sql`p.user_id`)}
                    GROUP BY 1, 2) j ON j.user_id = f.user_id AND j.date = f.date
        LEFT JOIN (SELECT x.submitted_by AS user_id, ${local(Prisma.sql`x.created_at`)} AS date, count(*) AS n,
                          min(x.created_at) AS first_at, max(x.created_at) AS last_at
                     FROM (SELECT s0.submitted_by, COALESCE(s0.client_time, s0.created_at) AS created_at
                             FROM form_submissions s0 WHERE TRUE ${among(run, Prisma.sql`s0.submitted_by`)}) x WHERE ${inside(Prisma.sql`x.created_at`)}
                    GROUP BY 1, 2) fs ON fs.user_id = f.user_id AND fs.date = f.date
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
