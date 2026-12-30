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

export type AttendanceInputRow = {
  user_id: string;
  date: string;
  employee: boolean;
  /** the organization was suspended for the whole day (§2.4) */
  suspended: boolean;
  active: boolean;
  check_in: boolean;
  source: string | null;
  status_code: string | null;
  status_codes: string[] | null;
  note: string | null;
  late_minutes: number | null;
  worked_minutes: number | null;
};
export type Leave = { part: 'FULL' | 'MORNING' | 'AFTERNOON' } | null | undefined;
export type Off = { kind: 'HOLIDAY' | 'WEEKLY_OFF' } | null | undefined;
export type AttendanceFact = Record<(typeof ATTENDANCE_COLUMNS)[number], number>;

const OFF_KINDS = new Set<StatusKind>(['ABSENT', 'LEAVE', 'WEEKLY_OFF', 'HOLIDAY']);

/**
 * The attendance figures of one person and day (§2.4), the same reading of a day as the register totals
 * (`AttendanceAdminService.totals`): a worked day is a check-in, a correction or a worked status; its primary status
 * decides attended / absent. Pure, so the rules have unit tests.
 */
export function attendanceFact(
  r: Pick<AttendanceInputRow, 'employee' | 'active' | 'check_in' | 'source' | 'status_code' | 'status_codes' | 'note'> &
    Pick<AttendanceInputRow, 'late_minutes' | 'worked_minutes'> &
    Partial<Pick<AttendanceInputRow, 'suspended'>>,
  m: Pick<AttMasters, 'kindOfCode'>,
  off: Off,
  leave: Leave,
  when: 'PAST' | 'TODAY' | 'FUTURE',
): AttendanceFact {
  const zero = Object.fromEntries(ATTENDANCE_COLUMNS.map((k) => [k, 0])) as AttendanceFact;
  // days after today: 0, also when the register already has a row (approved leave) (v2.3)
  if (when === 'FUTURE') return zero;
  const primary = r.status_code ? m.kindOfCode.get(r.status_code) : undefined;
  const kinds = new Set(
    [r.status_code, ...(r.status_codes ?? [])]
      .map((c) => (c ? m.kindOfCode.get(c) : undefined))
      .filter((k): k is StatusKind => !!k),
  );
  const worked = r.check_in || r.source === 'CORRECTION' || (!!primary && !OFF_KINDS.has(primary));
  // expected: active on the day, joined, may mark attendance, not a full weekly off or a holiday, the organization not
  // suspended for the whole day; leave changes nothing
  const expected = r.employee && r.active && !off && !r.suspended;
  // today: a working day only once the row of the day has a status (v2.3)
  const working = expected && (when === 'PAST' || !!r.status_code) ? 1 : 0;
  const attended = working && worked && primary !== 'ABSENT' ? 1 : 0;
  const halfLeave = !!leave && leave.part !== 'FULL';
  const half = attended && (kinds.has('HALF_DAY') || halfLeave) ? 1 : 0;
  let absent = 0;
  let leaveDays = 0;
  if (working) {
    if (primary === 'ABSENT' && leave) {
      // closed ABSENT on a day of approved leave (decided 2026-12-29, P11-B3C1): the leave counts — a half day
      // 0.5 leave and 0.5 absent, also after a check-in with too few hours; a full day leave 1
      leaveDays = leave.part === 'FULL' ? 1 : 0.5;
      absent = 1 - leaveDays;
    } else if (primary === 'ABSENT') absent = 1;
    else if (!worked && leave) {
      // approved leave not worked: a full day is leave; a half day without check-in is half leave, half absent (GAPS 8)
      leaveDays = leave.part === 'FULL' ? 1 : 0.5;
      absent = leave.part === 'FULL' ? 0 : 0.5;
    } else if (!worked && primary === 'LEAVE') {
      leaveDays = r.note === 'HALF_DAY' ? 0.5 : 1;
      absent = r.note === 'HALF_DAY' ? 0.5 : 0;
    }
  }
  // worked on a weekly off or holiday (neither part of Attendance %), or on a day of full leave (both parts, v2.3)
  const workedOff = worked && primary !== 'ABSENT' && (!!off || leave?.part === 'FULL') ? 1 : 0;
  return {
    working_day: working,
    attended_days: attended,
    half_days: half,
    absent_days: absent,
    leave_days: leaveDays,
    late_days: attended && kinds.has('LATE') ? 1 : 0,
    early_exit_days: attended && kinds.has('EARLY_EXIT') ? 1 : 0,
    late_minutes: attended ? (r.late_minutes ?? 0) : 0,
    worked_minutes: worked ? (r.worked_minutes ?? 0) : 0,
    worked_off_days: workedOff,
  };
}

/**
 * What the facts and the register (§2.9 `totals()`) read of many (person, day) pairs: the person's state on the day
 * (employee, active, the organization suspended), the register row, and the calendar classification per day
 * (`AttendanceContext.classify`: weekly offs, holidays, approved leave). One reading for both (B4b).
 */
export async function readAttendanceDays(
  tx: Tx,
  ctx: AttendanceContext,
  c: Pick<FactContext, 'tenantId' | 'today' | 'timezone'>,
  userIds: string[],
  days: IsoDay[],
): Promise<{ rows: AttendanceInputRow[]; masters: AttMasters; cls: Map<string, { off: Off; leave: Leave }> }> {
  const rows = await tx.$queryRaw<AttendanceInputRow[]>`
    WITH p AS (
      SELECT DISTINCT x.user_id, x.date FROM unnest(${userIds}::uuid[], ${days}::date[]) AS x(user_id, date)),
    -- a past day on which the organization was SUSPENDED from its start to its end, in organization time (§2.4,
    -- decided 2026-12-29): the status at the start of the day (latest history row before it; before the first row
    -- its from_status; without rows the status of now) and no change during the day
    sd AS (
      SELECT d.date FROM (SELECT DISTINCT p.date FROM p WHERE p.date < ${c.today}::date) d
       CROSS JOIN LATERAL (SELECT (d.date::timestamp AT TIME ZONE ${c.timezone}) AS s,
                                  ((d.date + 1)::timestamp AT TIME ZONE ${c.timezone}) AS e) w
       WHERE COALESCE(
               (SELECT h.to_status::text FROM tenant_status_history h
                 WHERE h.tenant_id = ${c.tenantId}::uuid AND h.created_at <= w.s
                 ORDER BY h.created_at DESC LIMIT 1),
               (SELECT h.from_status::text FROM tenant_status_history h
                 WHERE h.tenant_id = ${c.tenantId}::uuid AND h.created_at > w.s
                 ORDER BY h.created_at LIMIT 1),
               (SELECT t.status::text FROM tenants t WHERE t.id = ${c.tenantId}::uuid)) = 'SUSPENDED'
         AND NOT EXISTS (SELECT 1 FROM tenant_status_history h
                          WHERE h.tenant_id = ${c.tenantId}::uuid AND h.created_at > w.s AND h.created_at < w.e
                            AND h.to_status::text <> 'SUSPENDED'))
    SELECT p.user_id::text, p.date::text, ${attendanceEmployeeSql(Prisma.sql`p.user_id`)} AS employee,
           (p.date IN (SELECT sd.date FROM sd)) AS suspended,
           -- status on D (v2.3): the latest history row on or before D; an EXITED row counts from the day after
           -- (it is dated on the last working day); before the first row its from_status; without rows today's
           -- the first day is the later of joining date and creation day, both in organization time (P11-B3C1)
           (COALESCE(pr.joining_date, p.date) <= p.date
            AND (u.created_at AT TIME ZONE ${c.timezone})::date <= p.date
            AND COALESCE(sh.to_status, nx.from_status, u.status::text) = 'ACTIVE') AS active,
           (a.check_in_at IS NOT NULL) AS check_in, a.source, a.status_code, a.status_codes, a.note,
           a.late_minutes, a.worked_minutes
      FROM p JOIN users u ON u.id = p.user_id
      LEFT JOIN employee_profiles pr ON pr.user_id = p.user_id
      LEFT JOIN LATERAL (SELECT h.to_status FROM employee_status_history h
                          WHERE h.user_id = p.user_id
                            AND (h.effective_on < p.date OR (h.effective_on = p.date AND h.to_status <> 'EXITED'))
                          ORDER BY h.effective_on DESC, h.created_at DESC LIMIT 1) sh ON true
      LEFT JOIN LATERAL (SELECT h.from_status FROM employee_status_history h
                          WHERE h.user_id = p.user_id
                            AND (h.effective_on > p.date OR (h.effective_on = p.date AND h.to_status = 'EXITED'))
                          ORDER BY h.effective_on, h.created_at LIMIT 1) nx ON true
      LEFT JOIN attendance_days a ON a.user_id = p.user_id AND a.date = p.date AND a.deleted_at IS NULL`;
  const masters = await ctx.masters(tx);
  const byDay = new Map<string, string[]>();
  for (const r of rows) byDay.set(r.date, [...(byDay.get(r.date) ?? []), r.user_id]);
  const cls = new Map<string, { off: Off; leave: Leave }>();
  for (const [day, ids] of byDay) {
    const m = await ctx.classify(tx, day, ids);
    for (const [u, d] of m) cls.set(`${u}|${day}`, { off: d.nonWorking, leave: d.leave });
  }
  return { rows, masters, cls };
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
    const { rows, masters, cls } = await readAttendanceDays(tx, this.ctx, c, userIds, days);
    const out: Record<string, (string | number)[]> = { user: [], date: [] };
    for (const k of ATTENDANCE_COLUMNS) out[k] = [];
    for (const r of rows) {
      const x = cls.get(`${r.user_id}|${r.date}`);
      const when = r.date < c.today ? 'PAST' : r.date === c.today ? 'TODAY' : 'FUTURE';
      const f = attendanceFact(r, masters, x?.off, x?.leave, when);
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
