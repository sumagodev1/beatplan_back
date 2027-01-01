import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ApprovalsService } from '../../../approvals/approvals.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { among, codesOf, ReportDatasets } from '../report-datasets.js';
import type { ReportDataset, ReportRun } from '../report-types.js';
import { dayIn, momentIn } from './records-sql.js';

/**
 * RPT-18 Approvals Turnaround (§4.2, §4.2c): one row per approval request submitted in the period (organization day of
 * `created_at`); the person is the requester, so the frame's scope rule is the scope on the requester. Its hours go by
 * the day of submission, so they are not the figure `approval_turnaround` (decision day): the report has no tile.
 * An open request: hours until now, no result, its current approvers.
 * Over SLA: a step was decided after its due time, or a step that is still waiting has passed it.
 */
const approvalRequests = (): ReportDataset => ({
  key: 'approvals.requests',
  columns: ['type', 'title', 'submitted', 'decided', 'result', 'steps', 'hours', 'hours_per_step', 'over_sla'],
  lateColumns: ['approver'],
  extra: ['__open'],
  filters: ['type', 'result', 'over_sla'],
  source(run: ReportRun) {
    const now = Prisma.sql`${run.c.now}::timestamptz`;
    const day = dayIn(run.c.timezone, Prisma.sql`r.created_at`);
    const [type, result] = ['type', 'result'].map((k) => codesOf(run, k));
    const over = typeof run.own.over_sla === 'boolean' ? run.own.over_sla : null;
    const late = Prisma.sql`EXISTS (SELECT 1 FROM approval_steps st WHERE st.request_id = r.id AND st.due_at IS NOT NULL
      AND (st.decided_at > st.due_at OR (st.decided_at IS NULL AND st.status = 'PENDING' AND st.due_at < ${now})))`;
    // hours of the steps that were decided, as a mean: a step that waits has no length yet
    const perStep = Prisma.sql`(SELECT round(avg(extract(epoch FROM (st.decided_at - st.started_at))) / 3600, 2)
      FROM approval_steps st WHERE st.request_id = r.id AND st.decided_at IS NOT NULL AND st.started_at IS NOT NULL)`;
    const sla = over === null ? null : over ? late : Prisma.sql`NOT ${late}`;
    return Prisma.sql`
      SELECT r.id::text AS key, r.requester_user_id AS user_id, ${day} AS day, r.entity_key AS type, r.title,
             r.created_at AS submitted, r.decided_at AS decided,
             CASE WHEN r.status <> 'PENDING' THEN r.status::text END AS result, r.step_count AS steps,
             round(extract(epoch FROM (COALESCE(r.decided_at, ${now}) - r.created_at)) / 3600, 2) AS hours,
             ${perStep} AS hours_per_step, ${late} AS over_sla, r.status = 'PENDING' AS "__open"
        FROM approval_requests r
       WHERE ${momentIn(run, Prisma.sql`r.created_at`)}
         ${among(run, Prisma.sql`r.requester_user_id`)}
         ${type ? Prisma.sql`AND r.entity_key = ANY(${type}::text[])` : Prisma.empty}
         ${result ? Prisma.sql`AND r.status::text = ANY(${result}::text[])` : Prisma.empty}
         ${sla ? Prisma.sql`AND ${sla}` : Prisma.empty}`;
  },
  async late(_run, tx, rows) {
    // who decides an open request now: the approvers of its current step who have not answered yet
    const open = rows.filter((r) => r.values.__open === true).map((r) => r.key);
    const now = open.length
      ? await tx.$queryRaw<{ id: string; names: string[] }[]>`
          SELECT r.id::text, array_agg(DISTINCT u.full_name ORDER BY u.full_name) AS names
            FROM approval_requests r
            JOIN approval_steps st ON st.request_id = r.id AND st.step_index = r.current_step
            JOIN approval_step_approvers a ON a.step_id = st.id AND a.status = 'PENDING'
            JOIN users u ON u.id = a.user_id
           WHERE r.id = ANY(${open}::uuid[])
           GROUP BY r.id`
      : [];
    const names = new Map(now.map((x) => [x.id, x.names.join(', ')]));
    for (const r of rows) r.values.approver = names.get(r.key) ?? null;
  },
});

@Injectable()
export class ApprovalReports implements OnModuleInit {
  constructor(
    private readonly datasets: ReportDatasets,
    private readonly approvals: ApprovalsService,
  ) {}

  onModuleInit(): void {
    this.datasets.register(approvalRequests());
    this.datasets.registerTexts('approval_types', (tx) => this.approvals.typeLabels(tx));
  }
}
