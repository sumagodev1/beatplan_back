import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { availableOf, leaveYearOf } from '../../../leave/leave-rules.js';
import { LeaveService } from '../../../leave/leave.service.js';
import { among, ReportDatasets } from '../report-datasets.js';
import type { ReportDataset } from '../report-types.js';

/** RPT-04: one row per leave request that touches the period; it stands at its first day, with all its days. */
const leaveRequests = (leave: LeaveService): ReportDataset => ({
  key: 'leave.requests',
  columns: ['type', 'from', 'to', 'days', 'part', 'state', 'applied_on', 'decided_on'],
  lateColumns: ['decided_by', 'balance'],
  filters: ['type', 'state'],
  source(run) {
    const [type, state] = ['type', 'state'].map((k) => (run.own[k] as string[] | undefined) ?? null);
    return Prisma.sql`
      SELECT l.id::text AS key, l.user_id, l.from_date AS day, l.type_code AS type, l.from_date AS "from", l.to_date AS "to",
             l.days, CASE WHEN l.from_half IS NULL AND l.to_half IS NULL THEN 'FULL' ELSE 'HALF' END AS part,
             l.status AS state, l.created_at AS applied_on, l.decided_at AS decided_on, l.decided_by::text AS "__by"
        FROM leave_requests l
       WHERE l.from_date <= ${run.days.to}::date AND l.to_date >= ${run.days.from}::date
         ${among(run, Prisma.sql`l.user_id`)}
         ${type ? Prisma.sql`AND l.type_code = ANY(${type}::text[])` : Prisma.empty}
         ${state ? Prisma.sql`AND l.status = ANY(${state}::text[])` : Prisma.empty}`;
  },
  extra: ['__by'],
  async late(run, tx, rows) {
    const by = [...new Set(rows.flatMap((r) => (r.values.__by as string | null) ?? []))];
    const names = new Map(
      (await tx.user.findMany({ where: { id: { in: by } }, select: { id: true, name: true } })).map((u) => [
        u.id,
        u.name,
      ]),
    );
    const people = [...new Set(rows.flatMap((r) => r.userId ?? []))];
    const starts = new Map<string, number>();
    for (const id of people) starts.set(id, (await leave.policyOf(tx, run.c.auth.tenantId, id)).yearStartMonth);
    const balances = await tx.leaveBalance.findMany({ where: { userId: { in: people } } });
    const at = new Map(balances.map((b) => [`${b.userId}|${b.typeCode}|${b.year}`, b]));
    for (const r of rows) {
      r.values.decided_by = names.get((r.values.__by as string | null) ?? '') ?? null;
      const b = at.get(`${r.userId}|${r.values.type as string}|${leaveYearOf(r.day, starts.get(r.userId!)!)}`);
      r.values.balance = b
        ? availableOf({
            opening: Number(b.opening),
            accrued: Number(b.accrued),
            used: Number(b.used),
            pending: Number(b.pending),
            adjusted: Number(b.adjusted),
          })
        : null;
    }
  },
});

@Injectable()
export class LeaveReports implements OnModuleInit {
  constructor(
    private readonly datasets: ReportDatasets,
    private readonly leave: LeaveService,
  ) {}

  onModuleInit(): void {
    this.datasets.register(leaveRequests(this.leave));
  }
}
