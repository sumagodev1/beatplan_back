import { Injectable } from '@nestjs/common';
import { attendanceEmployeeSql, AttendanceContext, type AttMasters } from '../../../attendance/attendance-context.js';
import type { StatusKind } from '../../../attendance/attendance-rules.js';
import type { IsoDay } from '../../../common/dates.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { weeklyOffOn } from '../../../org-setup/org-setup.service.js';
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
    Pick<Row, 'late_minutes' | 'worked_minutes'> &
    Partial<Pick<Row, 'suspended'>>,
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
 * Attendance facts of many (person, day) pairs (B3c): one read of people and days, the calendar classification of all
 * pairs at once ({@link AttendanceFacts.classifyMany}: weekly offs, holidays, approved leave), then one UPDATE of the
 * LIVE rows.
 */
@Injectable()
export class AttendanceFacts {
  constructor(private readonly ctx: AttendanceContext) {}

  async write(tx: Tx, c: FactContext, userIds: string[], days: IsoDay[]): Promise<void> {
    if (!userIds.length) return;
    const rows = await tx.$queryRaw<Row[]>`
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
    const masters = await this.ctx.masters(tx);
    const cls = await this.classifyMany(
      tx,
      rows.map((r) => r.user_id),
      rows.map((r) => r.date),
    );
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

  /**
   * The calendar classification of many (person, day) pairs at once (code review C7): the same reading of a day as
   * `AttendanceContext.classify` (the person's calendar on the day, else the default calendar of the day, else the
   * default one; full weekly off; a holiday of the calendar or of every calendar, of the person's primary territory
   * node or above it; approved leave), but a fixed number of statements whatever the number of days — `classify` asks
   * six per day, so a calendar change over 400 days for 5,000 people took hours of runs. An integration test compares
   * both on many pairs (phase11-kpi-b3d). Key `${userId}|${day}`.
   */
  async classifyMany(
    tx: Tx,
    userIds: readonly string[],
    days: readonly IsoDay[],
  ): Promise<Map<string, { off: Off; leave: Leave }>> {
    const out = new Map<string, { off: Off; leave: Leave }>();
    if (!userIds.length) return out;
    const people = await tx.$queryRaw<
      { user_id: string; date: string; calendar_id: string | null; node_id: string | null; def: string | null }[]
    >`
      WITH p AS (SELECT DISTINCT x.user_id, x.date FROM unnest(${[...userIds]}::uuid[], ${[...days]}::date[]) AS x(user_id, date))
      SELECT u.id::text AS user_id, p.date::text AS date,
             (SELECT ec.calendar_id::text FROM employee_calendars ec JOIN calendars c ON c.id = ec.calendar_id AND c.deleted_at IS NULL
               WHERE ec.user_id = u.id AND ec.effective_from <= p.date AND (ec.effective_to IS NULL OR ec.effective_to >= p.date)
               ORDER BY ec.effective_from DESC LIMIT 1) AS calendar_id,
             (SELECT a.node_id::text FROM node_user_assignments a
               WHERE a.user_id = u.id AND a.tree_key = 'TERRITORY' AND a.is_primary
                 AND a.effective_from <= p.date AND (a.effective_to IS NULL OR a.effective_to >= p.date)
               LIMIT 1) AS node_id,
             (SELECT c.id::text FROM default_calendar_periods dp JOIN calendars c ON c.id = dp.calendar_id
               WHERE dp.effective_from <= p.date AND c.deleted_at IS NULL ORDER BY dp.effective_from DESC LIMIT 1) AS def
        FROM p JOIN users u ON u.id = p.user_id`;
    if (!people.length) return out;
    const fallback = people.some((p) => !p.def)
      ? ((await tx.calendar.findFirst({ where: { isDefault: true, deletedAt: null }, select: { id: true } }))?.id ??
        null)
      : null;
    const calOf = (p: (typeof people)[number]) => p.calendar_id ?? p.def ?? fallback;
    const calIds = [...new Set(people.map(calOf).filter((x): x is string => !!x))];
    const dates = [...new Set(people.map((p) => p.date))].sort();
    const [offs, hols, leave] = await Promise.all([
      tx.weeklyOff.findMany({ where: { calendarId: { in: calIds } } }),
      tx.holiday.findMany({
        where: { deletedAt: null, date: { in: dates.map((d) => new Date(`${d}T00:00:00Z`)) }, optional: false },
      }),
      this.ctx.leaveParts(tx, [...new Set(people.map((p) => p.user_id))], dates[0]!, dates[dates.length - 1]!),
    ]);
    const nodeHol = [...new Set(hols.filter((h) => h.territoryNodeId).map((h) => h.territoryNodeId!))];
    const userNodes = [...new Set(people.map((p) => p.node_id).filter((x): x is string => !!x))];
    const under = new Set<string>();
    if (nodeHol.length && userNodes.length) {
      const rows = await tx.$queryRaw<{ a: string; d: string }[]>`
        SELECT ancestor_id::text AS a, descendant_id::text AS d FROM hierarchy_closure
         WHERE ancestor_id = ANY(${nodeHol}::uuid[]) AND descendant_id = ANY(${userNodes}::uuid[])`;
      for (const r of rows) under.add(`${r.a}|${r.d}`);
    }
    const holsOn = new Map<string, typeof hols>();
    for (const h of hols) {
      const d = h.date.toISOString().slice(0, 10);
      holsOn.set(d, [...(holsOn.get(d) ?? []), h]);
    }
    const offsOf = new Map<string, typeof offs>();
    for (const o of offs) offsOf.set(o.calendarId, [...(offsOf.get(o.calendarId) ?? []), o]);
    for (const p of people) {
      const cal = calOf(p);
      const off = cal ? weeklyOffOn(offsOf.get(cal) ?? [], p.date) : null;
      const hol = (holsOn.get(p.date) ?? []).find(
        (h) =>
          (!h.calendarId || h.calendarId === cal) &&
          (!h.territoryNodeId || (p.node_id && under.has(`${h.territoryNodeId}|${p.node_id}`))),
      );
      out.set(`${p.user_id}|${p.date}`, {
        off: hol ? { kind: 'HOLIDAY' } : off === 'FULL' ? { kind: 'WEEKLY_OFF' } : null,
        leave: leave.get(`${p.user_id}|${p.date}`) ?? null,
      });
    }
    return out;
  }
}
