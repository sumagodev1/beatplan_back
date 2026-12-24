import { Injectable } from '@nestjs/common';
import { attendanceEmployeeSql, AttendanceContext, type AttMasters } from '../../../attendance/attendance-context.js';
import type { StatusKind } from '../../../attendance/attendance-rules.js';
import type { IsoDay } from '../../../common/dates.js';
import { Prisma } from '../../../generated/prisma/client.js';
import type { Tx } from '../../../prisma/prisma.service.js';
import type { FactContext } from '../facts-sql.js';

/** Columns this module writes (B3c, PHASE11_CONTRACT §2.4). */
export const ATTENDANCE_COLUMNS = [
  'working_day',
  'attended_days',
  'half_days',
  'absent_days',
  'leave_days',
  'late_days',
  'early_exit_days',
  'late_minutes',
  'worked_minutes',
  'worked_off_days',
] as const;

type Row = {
  user_id: string;
  date: string;
  employee: boolean;
  active: boolean;
  check_in: boolean;
  source: string | null;
  status_code: string | null;
  status_codes: string[] | null;
  note: string | null;
  late_minutes: number | null;
  worked_minutes: number | null;
};
type Leave = { part: 'FULL' | 'MORNING' | 'AFTERNOON' } | null | undefined;
type Off = { kind: 'HOLIDAY' | 'WEEKLY_OFF' } | null | undefined;
export type AttendanceFact = Record<(typeof ATTENDANCE_COLUMNS)[number], number>;

const OFF_KINDS = new Set<StatusKind>(['ABSENT', 'LEAVE', 'WEEKLY_OFF', 'HOLIDAY']);

/**
 * The attendance figures of one person and day (§2.4), the same reading of a day as the register totals
 * (`AttendanceAdminService.totals`): a worked day is a check-in, a correction or a worked status; its primary status
 * decides attended / absent. Pure, so the rules have unit tests.
 */
export function attendanceFact(
  r: Pick<Row, 'employee' | 'active' | 'check_in' | 'source' | 'status_code' | 'status_codes' | 'note'> &
    Pick<Row, 'late_minutes' | 'worked_minutes'>,
  m: Pick<AttMasters, 'kindOfCode'>,
  off: Off,
  leave: Leave,
  isToday: boolean,
): AttendanceFact {
  const primary = r.status_code ? m.kindOfCode.get(r.status_code) : undefined;
  const kinds = new Set(
    [r.status_code, ...(r.status_codes ?? [])]
      .map((c) => (c ? m.kindOfCode.get(c) : undefined))
      .filter((k): k is StatusKind => !!k),
  );
  const worked = r.check_in || r.source === 'CORRECTION' || (!!primary && !OFF_KINDS.has(primary));
  const expected = r.employee && r.active && !off;
  const wouldAttend = worked && primary !== 'ABSENT';
  // today: expected only once the person is attended or the day has a final status
  const working = expected && (!isToday || wouldAttend || !!primary) ? 1 : 0;
  const attended = working && wouldAttend ? 1 : 0;
  const halfLeave = !!leave && leave.part !== 'FULL';
  const half = attended && (kinds.has('HALF_DAY') || halfLeave) ? 1 : 0;
  let absent = 0;
  let leaveDays = 0;
  if (!worked && primary === 'ABSENT') absent = 1;
  else if (worked && primary === 'ABSENT') absent = 1;
  else if (!worked && primary === 'LEAVE') {
    // an approved half-day leave without a check-in: half leave, half absent (GAPS point 8)
    const amount = (leave ? leave.part !== 'FULL' : r.note === 'HALF_DAY') ? 0.5 : 1;
    leaveDays = amount;
    if (amount < 1) absent = 0.5;
  }
  const workedOff = worked && (!!off || leave?.part === 'FULL') ? 1 : 0;
  return {
    working_day: working,
    attended_days: attended,
    half_days: half,
    absent_days: absent,
    leave_days: leaveDays,
    late_days: worked && kinds.has('LATE') ? 1 : 0,
    early_exit_days: worked && kinds.has('EARLY_EXIT') ? 1 : 0,
    late_minutes: r.late_minutes ?? 0,
    worked_minutes: r.worked_minutes ?? 0,
    worked_off_days: workedOff,
  };
}

/**
 * Attendance facts of many (person, day) pairs (B3c): one read of people and days, the calendar classification per
 * day (`AttendanceContext.classify`, weekly offs, holidays, approved leave), then one UPDATE of the LIVE rows.
 */
@Injectable()
export class AttendanceFacts {
  constructor(private readonly ctx: AttendanceContext) {}

  async write(tx: Tx, c: FactContext, userIds: string[], days: IsoDay[]): Promise<void> {
    if (!userIds.length) return;
    const rows = await tx.$queryRaw<Row[]>`
      WITH p AS (
        SELECT DISTINCT x.user_id, x.date FROM unnest(${userIds}::uuid[], ${days}::date[]) AS x(user_id, date))
      SELECT p.user_id::text, p.date::text, ${attendanceEmployeeSql(Prisma.sql`p.user_id`)} AS employee,
             (COALESCE(pr.joining_date, p.date) <= p.date AND (
                CASE COALESCE(sh.to_status, nx.from_status, u.status::text)
                  WHEN 'ACTIVE' THEN true
                  WHEN 'EXITED' THEN sh.effective_on = p.date
                  ELSE false END)) AS active,
             (a.check_in_at IS NOT NULL) AS check_in, a.source, a.status_code, a.status_codes, a.note,
             a.late_minutes, a.worked_minutes
        FROM p JOIN users u ON u.id = p.user_id
        LEFT JOIN employee_profiles pr ON pr.user_id = p.user_id
        LEFT JOIN LATERAL (SELECT h.to_status, h.effective_on FROM employee_status_history h
                            WHERE h.user_id = p.user_id AND h.effective_on <= p.date
                            ORDER BY h.effective_on DESC, h.created_at DESC LIMIT 1) sh ON true
        LEFT JOIN LATERAL (SELECT h.from_status FROM employee_status_history h
                            WHERE h.user_id = p.user_id AND h.effective_on > p.date
                            ORDER BY h.effective_on, h.created_at LIMIT 1) nx ON true
        LEFT JOIN attendance_days a ON a.user_id = p.user_id AND a.date = p.date AND a.deleted_at IS NULL`;
    const masters = await this.ctx.masters(tx);
    const byDay = new Map<string, string[]>();
    for (const r of rows) byDay.set(r.date, [...(byDay.get(r.date) ?? []), r.user_id]);
    const cls = new Map<string, { off: Off; leave: Leave }>();
    for (const [day, ids] of byDay) {
      const m = await this.ctx.classify(tx, day, ids);
      for (const [u, d] of m) cls.set(`${u}|${day}`, { off: d.nonWorking, leave: d.leave });
    }
    const out: Record<string, (string | number)[]> = { user: [], date: [] };
    for (const k of ATTENDANCE_COLUMNS) out[k] = [];
    for (const r of rows) {
      const x = cls.get(`${r.user_id}|${r.date}`);
      const f = attendanceFact(r, masters, x?.off, x?.leave, r.date === c.today);
      out.user!.push(r.user_id);
      out.date!.push(r.date);
      for (const k of ATTENDANCE_COLUMNS) out[k]!.push(f[k]);
    }
    await tx.$executeRaw`
      UPDATE kpi_daily_facts f
         SET working_day = x.wd, attended_days = x.ad, half_days = x.hd, absent_days = x.ab, leave_days = x.lv,
             late_days = x.ld, early_exit_days = x.ee, late_minutes = x.lm, worked_minutes = x.wm,
             worked_off_days = x.wo
        FROM unnest(${out.user}::uuid[], ${out.date}::date[], ${out.working_day}::numeric[],
                    ${out.attended_days}::numeric[], ${out.half_days}::numeric[], ${out.absent_days}::numeric[],
                    ${out.leave_days}::numeric[], ${out.late_days}::numeric[], ${out.early_exit_days}::numeric[],
                    ${out.late_minutes}::int[], ${out.worked_minutes}::int[], ${out.worked_off_days}::numeric[])
             AS x(user_id, date, wd, ad, hd, ab, lv, ld, ee, lm, wm, wo)
       WHERE f.tenant_id = ${c.tenantId}::uuid AND f.user_id = x.user_id AND f.date = x.date AND f.edition = 'LIVE'`;
  }
}
