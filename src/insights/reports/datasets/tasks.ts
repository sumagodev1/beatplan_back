import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { among, codesOf, ReportDatasets } from '../report-datasets.js';
import type { ReportDataset, ReportRun } from '../report-types.js';
import { dayIn, momentIn, stateCategory } from './records-sql.js';

/** Code of the own filter `state` of RPT-15 that is no state of the workflow: not closed and past its due time */
export const OVERDUE = 'OVERDUE';
/**
 * Ageing of a task that is not closed: NOT_DUE before its due time, else the group of the organization's master list
 * `ageing_bucket` (§1.4: `metadata.fromDays`, `toDays`, null = no upper end) that holds the days since its due day — a
 * task overdue since earlier today is 0 days late, in the group that begins at 0
 */
export const NOT_DUE = 'NOT_DUE';
export const AGEING_LIST = 'ageing_bucket';

/**
 * RPT-15 Task Completion (§4.2, §4.2c): one row per task whose due day (organization day of `due_at`) lies in the period;
 * the person is the assignee and the day the due day. Overdue = not closed (DONE / CANCELLED) and `due_at` passed.
 * `is_due` and `is_closed` follow the rule of `tasks_due` and `tasks_closed` of the facts (work-sql.ts), so a cancelled task
 * is a row but in neither number, and the Completion % of the totals is the figure's rule on these rows.
 */
const tasks = (): ReportDataset => ({
  key: 'tasks.list',
  customer: 'customer',
  columns: [
    'task',
    'category',
    'priority',
    'customer',
    'due',
    'state',
    'closed_on',
    'on_time',
    'days_late',
    'ageing',
    'is_due',
    'is_closed',
    'completion',
  ],
  lateColumns: ['given_by'],
  extra: ['__by'],
  filters: ['state', 'category', 'priority'],
  source(run: ReportRun) {
    const tz = run.c.timezone;
    const now = Prisma.sql`${run.c.now}::timestamptz`;
    const today = Prisma.sql`${run.c.today}::date`;
    const due = dayIn(tz, Prisma.sql`t.due_at`);
    const [state, category, priority] = ['state', 'category', 'priority'].map((k) => codesOf(run, k));
    // states of the task workflow (codes of the organization), and OVERDUE
    const codes = state?.filter((x) => x !== OVERDUE) ?? [];
    const overdue = Prisma.sql`(x.cat NOT IN ('DONE', 'CANCELLED') AND x.due_at <= ${now})`;
    const row = Prisma.sql`
      SELECT t.id, t.assignee_user_id, t.title, t.category_code, t.priority_code, t.customer_id, t.due_at, t.status,
             t.closed_at, t.assigned_by_user_id, ${due} AS due_day,
             ${stateCategory('task', Prisma.sql`t.workflow_version`, Prisma.sql`t.status`)} AS cat
        FROM tasks t
       WHERE t.deleted_at IS NULL AND ${momentIn(run, Prisma.sql`t.due_at`)}
         ${among(run, Prisma.sql`t.assignee_user_id`)}
         ${category ? Prisma.sql`AND t.category_code = ANY(${category}::text[])` : Prisma.empty}
         ${priority ? Prisma.sql`AND t.priority_code = ANY(${priority}::text[])` : Prisma.empty}`;
    // the rule of tasks_due (work-sql.ts): not cancelled, due day not after today; today only when closed or due_at has
    // passed (v2.3). A task due after today is a row but in neither number, also when it is closed already (§2.4)
    const isDue = Prisma.sql`(x.cat <> 'CANCELLED' AND x.due_day <= ${today}
      AND (x.due_day < ${today} OR x.cat = 'DONE' OR x.due_at <= ${now}))`;
    const late = Prisma.sql`GREATEST(0, ${today} - x.due_day)`;
    return Prisma.sql`
      SELECT x.id::text AS key, x.assignee_user_id AS user_id, x.due_day AS day, x.title AS task,
             x.category_code AS category, x.priority_code AS priority, x.customer_id AS customer,
             x.due_at AS due, x.status AS state,
             CASE WHEN x.cat = 'DONE' THEN x.closed_at END AS closed_on,
             CASE WHEN x.cat = 'DONE' THEN x.closed_at <= x.due_at WHEN ${overdue} THEN FALSE END AS on_time,
             CASE WHEN x.cat = 'DONE' THEN GREATEST(0, ${dayIn(tz, Prisma.sql`x.closed_at`)} - x.due_day)
                  WHEN x.cat = 'CANCELLED' THEN NULL ELSE ${late} END AS days_late,
             CASE WHEN x.cat IN ('DONE', 'CANCELLED') THEN NULL
                  WHEN NOT ${overdue} THEN ${NOT_DUE}
                  ELSE (SELECT v.code FROM master_values v JOIN master_lists l ON l.id = v.list_id
                         WHERE l.key = ${AGEING_LIST} AND v.deleted_at IS NULL AND v.active
                           AND (v.metadata ->> 'fromDays')::int <= ${late}
                           AND (v.metadata ->> 'toDays' IS NULL OR ${late} <= (v.metadata ->> 'toDays')::int)
                         ORDER BY v.sort_order, v.code LIMIT 1) END AS ageing,
             (${isDue})::int AS is_due, (${isDue} AND x.cat = 'DONE')::int AS is_closed,
             CASE WHEN ${isDue} THEN CASE WHEN x.cat = 'DONE' THEN 100 ELSE 0 END END AS completion,
             x.assigned_by_user_id::text AS "__by"
        FROM (${row}) x
       WHERE TRUE
         ${
           state
             ? Prisma.sql`AND (x.status = ANY(${codes}::text[]) ${state.includes(OVERDUE) ? Prisma.sql`OR ${overdue}` : Prisma.empty})`
             : Prisma.empty
         }`;
  },
  totals(_run, r) {
    // Completion % of the rows: closed ÷ due, from the summed parts (§4.1), never an average of rows
    return {
      completion: {
        value: Prisma.sql`CASE WHEN sum(${r('is_due')}) > 0 THEN round(100.0 * sum(${r('is_closed')}) / sum(${r('is_due')}), 2) END`,
      },
    };
  },
  async late(_run, tx, rows) {
    const by = [...new Set(rows.flatMap((r) => (r.values.__by as string | null) ?? []))];
    const names = new Map(
      (await tx.user.findMany({ where: { id: { in: by } }, select: { id: true, name: true } })).map((u) => [
        u.id,
        u.name,
      ]),
    );
    for (const r of rows) r.values.given_by = names.get((r.values.__by as string | null) ?? '') ?? null;
  },
});

@Injectable()
export class TaskReports implements OnModuleInit {
  constructor(private readonly datasets: ReportDatasets) {}

  onModuleInit(): void {
    this.datasets.register(tasks());
  }
}
