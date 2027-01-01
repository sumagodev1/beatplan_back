import {
  ALL_EXACT,
  fileMetaFor,
  hidePositions,
  limitGeofence,
  limitRecord,
  PositionAccess,
} from '../rbac/position-access.js';
import type { StatusKind } from './attendance-rules.js';
import { randomUUID } from 'node:crypto';
import { sumOf, visitsOfPeople } from '../insights/facts/day-visits.js';
import { Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, daysBetween, todayIn, type IsoDay } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { paged } from '../common/http/envelope.js';
import type { z } from 'zod';
import {
  AttendanceExportRequest,
  AttendanceRegisterQuery,
  MyAttendanceQuery,
  AttendanceTeamTodayQuery,
  TEAM_DAY_STATES,
} from '../contracts/attendance.js';
import { fileMeta, FilesService } from '../files/files.service.js';
import { csvCell } from '../common/export/csv.js';
import { Prisma, type AttendanceDay } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { scopeName, ScopeService, type Visible } from '../rbac/scope.service.js';
import { ATTENDANCE_MODULE, AttendanceContext, type AttMasters } from './attendance-context.js';
import { type AttendanceFact, attendanceFact, AttendanceFacts } from '../insights/facts/sources/attendance-facts.js';
import { AttendanceCorrectionsService } from './attendance-corrections.service.js';

type In<T extends z.ZodType> = z.output<T>;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
type TeamState = (typeof TEAM_DAY_STATES)[number];

/** Web reads of attendance (PHASE9_CONTRACT §3.5): register, team today, day detail, export. Scope = the employee. */
/** SEC9-L5: largest attendance export (day rows) and people per read */
export const EXPORT_MAX_ROWS = 200_000;
const EXPORT_CHUNK = 1000;

/**
 * Phase 11: the leave of a day that was NOT worked (no check-in, not marked by a correction) whose primary status is
 * LEAVE, in days — 0.5 for a half-day leave (the approved part as it stands; the row's HALF_DAY note when no approval is
 * found any more), else 1; null for any other day.
 */
export function leaveDayOf(
  d: AttendanceDay,
  m: AttMasters,
  leave: Map<string, { part: 'FULL' | 'MORNING' | 'AFTERNOON' }>,
): 1 | 0.5 | null {
  if (d.checkInAt || d.source === 'CORRECTION' || !d.statusCode) return null;
  if (m.kindOfCode.get(d.statusCode) !== 'LEAVE') return null;
  const part = leave.get(`${d.userId}|${dateToDay(d.date)}`)?.part;
  return (part ? part !== 'FULL' : d.note === 'HALF_DAY') ? 0.5 : 1;
}

/**
 * P11-B199: the absence of a day in days, as the register's totals count it (§2.9, P11-B94): a day whose primary status
 * is ABSENT counts its KPI reading (1, or 0.5 beside an approved half-day leave; nothing on a day that is no working day
 * of the person); a half-day leave that was not worked counts its other half (0.5). null for any other day.
 */
export function absentDayOf(
  d: AttendanceDay,
  m: AttMasters,
  leave: Map<string, { part: 'FULL' | 'MORNING' | 'AFTERNOON' }>,
  absentFacts: Map<string, AttendanceFact>,
): number | null {
  if (!d.statusCode) return null;
  if (m.kindOfCode.get(d.statusCode) === 'ABSENT') {
    const f = absentFacts.get(`${d.userId}|${dateToDay(d.date)}`);
    if (f && !f.working_day) return null;
    const n = f ? f.absent_days : 1;
    return n > 0 ? n : null;
  }
  const amount = leaveDayOf(d, m, leave);
  return amount !== null && amount < 1 ? 1 - amount : null;
}

/**
 * The leave of a day in the attendance file, as the register's totals count it: a day whose primary status is ABSENT
 * counts the approved leave of its KPI reading (a full-day leave closed ABSENT: 1 here and nothing in `absent_days`; a
 * half-day leave 0.5 in each), any other day `leaveDayOf`. Each day is in a column once, the sums of the file equal
 * `leaveDays` and `absentDays` of the register (review of P11-B199).
 */
export function fileLeaveDayOf(
  d: AttendanceDay,
  m: AttMasters,
  leave: Map<string, { part: 'FULL' | 'MORNING' | 'AFTERNOON' }>,
  absentFacts: Map<string, AttendanceFact>,
): number | null {
  if (d.statusCode && m.kindOfCode.get(d.statusCode) === 'ABSENT') {
    const f = absentFacts.get(`${d.userId}|${dateToDay(d.date)}`);
    return f && f.working_day && f.leave_days > 0 ? f.leave_days : null;
  }
  return leaveDayOf(d, m, leave);
}

/** The half of an approved half-day leave (§2.9 `leavePart`); null = none or a full day. */
function halfPart(part: 'FULL' | 'MORNING' | 'AFTERNOON' | undefined): 'MORNING' | 'AFTERNOON' | null {
  return part === 'MORNING' || part === 'AFTERNOON' ? part : null;
}
const halfOf = (leave: Map<string, { part: 'FULL' | 'MORNING' | 'AFTERNOON' }>, userId: string, day: IsoDay) =>
  halfPart(leave.get(`${userId}|${day}`)?.part);

@Injectable()
export class AttendanceAdminService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly ctx: AttendanceContext,
    private readonly scope: ScopeService,
    private readonly corrections: AttendanceCorrectionsService,
    @Optional() private readonly files?: FilesService,
    @Optional() private readonly positions?: PositionAccess,
  ) {}

  /** Visible people (scope of att.record.view) filtered by node / team / user / text, paged by name. */
  private async people(
    tx: Tx,
    v: Visible,
    q: { userId?: string; nodeId?: string; teamId?: string; q?: string },
    day: IsoDay,
    page: number,
    pageSize: number,
  ) {
    const where = Prisma.sql`WHERE ${this.scope.sql(v, Prisma.sql`u.id`)} AND u.status = 'ACTIVE'
      AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                   WHERE ur.user_id = u.id AND r.deleted_at IS NULL AND 'att.record.mark' = ANY(r.permission_keys))
      ${q.userId ? Prisma.sql`AND u.id = ${q.userId}::uuid` : Prisma.empty}
      ${q.q ? Prisma.sql`AND (u.full_name ILIKE ${`%${q.q}%`} OR u.employee_code ILIKE ${`%${q.q}%`})` : Prisma.empty}
      ${
        q.nodeId
          ? Prisma.sql`AND EXISTS (SELECT 1 FROM node_user_assignments a JOIN hierarchy_closure c ON c.descendant_id = a.node_id
                 WHERE a.user_id = u.id AND c.ancestor_id = ${q.nodeId}::uuid
                   AND a.effective_from <= ${day}::date AND (a.effective_to IS NULL OR a.effective_to >= ${day}::date))`
          : Prisma.empty
      }
      ${
        q.teamId
          ? Prisma.sql`AND (u.id = ${q.teamId}::uuid OR u.id IN (${this.scope.subtree(q.teamId)}))`
          : Prisma.empty
      }`;
    const [{ n }] = (await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM users u ${where}`) as [
      { n: bigint },
    ];
    const rows = await tx.$queryRaw<{ id: string; name: string; code: string | null; node: string | null }[]>`
      SELECT u.id::text, u.full_name AS name, u.employee_code AS code,
             (SELECT hn.name FROM node_user_assignments a JOIN hierarchy_nodes hn ON hn.id = a.node_id
               WHERE a.user_id = u.id AND a.is_primary AND a.tree_key = 'TERRITORY'
                 AND a.effective_from <= ${day}::date AND (a.effective_to IS NULL OR a.effective_to >= ${day}::date)
               LIMIT 1) AS node
        FROM users u ${where}
       ORDER BY u.full_name, u.id LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
    return { total: Number(n), rows };
  }

  async register(auth: AuthContext, q: In<typeof AttendanceRegisterQuery>) {
    if (q.to < q.from || daysBetween(q.from, q.to) > 30)
      throw invalid('Invalid range', [{ path: 'to', code: 'RANGE', params: { maxDays: 31 } }]);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, PERM.attendanceView);
      const { total, rows } = await this.people(tx, v, q, q.to, q.page, q.pageSize);
      const ids = rows.map((r) => r.id);
      const days = ids.length
        ? await tx.attendanceDay.findMany({
            where: { userId: { in: ids }, deletedAt: null, date: { gte: dayToDate(q.from), lte: dayToDate(q.to) } },
          })
        : [];
      const pend = ids.length
        ? await tx.attendanceCorrection.findMany({
            where: { userId: { in: ids }, status: 'PENDING', date: { gte: dayToDate(q.from), lte: dayToDate(q.to) } },
            select: { userId: true, date: true },
          })
        : [];
      const pending = new Set(pend.map((p) => `${p.userId}|${dateToDay(p.date)}`));
      const masters = await this.ctx.masters(tx);
      const leave = await this.ctx.leaveParts(tx, ids, q.from, q.to);
      const absent = await this.absentDays(tx, auth.tenantId, days, masters);
      const byUser = new Map<string, AttendanceDay[]>();
      for (const d of days) byUser.set(d.userId, [...(byUser.get(d.userId) ?? []), d]);
      const out = [];
      for (const r of rows) {
        let list = (byUser.get(r.id) ?? []).sort((a, b) => a.date.getTime() - b.date.getTime());
        if (q.statusCode)
          list = list.filter((d) => d.statusCodes.includes(q.statusCode!) || d.statusCode === q.statusCode);
        if (q.flag) list = list.filter((d) => d.flags.includes(q.flag!));
        const totals = this.totals(byUser.get(r.id) ?? [], masters, leave, absent);
        out.push({
          userId: r.id,
          userName: r.name,
          employeeCode: r.code,
          nodeName: r.node,
          days: list.map((d) => ({
            date: dateToDay(d.date),
            dayId: d.id,
            statusCode: d.statusCode,
            statusCodes: d.statusCodes,
            checkInAt: iso(d.checkInAt),
            checkOutAt: iso(d.checkOutAt),
            workedMinutes: d.workedMinutes,
            lateMinutes: d.lateMinutes,
            flags: d.flags,
            correctionPending: pending.has(`${r.id}|${dateToDay(d.date)}`),
            leaveTypeCode: d.leaveTypeCode,
            fieldWorkStartedAt: iso(d.fieldWorkStartedAt),
            leavePart: halfOf(leave, r.id, dateToDay(d.date)),
          })),
          totals,
        });
      }
      return paged(out, q.page, q.pageSize, total);
    });
  }

  /**
   * Totals of a range (register, my attendance) — review H1 #2. Every day with a final status is counted once in
   * exactly one of attended / absent / leave / weeklyOff / holiday (attended + absent + leave + weeklyOff + holiday =
   * days with a status; a day still without a status is in none):
   * - a worked day (check-in, or marked present by a correction) is `attended` unless its primary status is ABSENT
   *   (closed under the half-day minimum) — late, early exit, half day, on duty and worked off days included;
   * - a day without work counts its primary status (absent / leave / weekly off / holiday) — a worked day never adds
   *   to leave / weeklyOff / holiday: those are `halfDayLeave` (worked with an approved half-day leave) and
   *   `workedOnOffDay` (worked although full-day leave, weekly off or holiday).
   * present / late / earlyExit / halfDay / onDuty count the status kinds of the days as before (a day can be late and
   * early exit); `present` alone is NOT the number of days attended (a late day is not PRESENT).
   * Phase 11 (additive): `leaveDays` = the `leave` days in days (a half-day leave without a check-in = 0.5) and
   * `halfDayLeaveNotWorked` = how many of the `leave` days were such halves.
   * Phase 11 B4b (§2.9, the reading of the KPI facts, `attendanceFact`): a day whose primary status is ABSENT counts
   * only in `absent`, also when it was worked (never in present / late / early exit / half day / on duty); in days
   * (`absentDays`) it is 1, or with approved leave its share (a half day 0.5 absent and 0.5 in `leaveDays`); an ABSENT
   * row on a day that is no working day of the person is in no total. A half-day leave without a check-in is 0.5 in
   * `leaveDays` and 0.5 in `absentDays`.
   */
  private totals(
    days: AttendanceDay[],
    m: AttMasters,
    leave: Map<string, { part: 'FULL' | 'MORNING' | 'AFTERNOON' }>,
    absentFacts: Map<string, AttendanceFact>,
  ) {
    const t = {
      present: 0,
      absent: 0,
      late: 0,
      earlyExit: 0,
      halfDay: 0,
      leave: 0,
      weeklyOff: 0,
      holiday: 0,
      onDuty: 0,
      workedMinutes: 0,
      attended: 0,
      halfDayLeave: 0,
      workedOnOffDay: 0,
      leaveDays: 0,
      halfDayLeaveNotWorked: 0,
      absentDays: 0,
    };
    const work = {
      PRESENT: 'present',
      LATE: 'late',
      EARLY_EXIT: 'earlyExit',
      HALF_DAY: 'halfDay',
      ON_DUTY: 'onDuty',
    } as const;
    const off = { ABSENT: 'absent', LEAVE: 'leave', WEEKLY_OFF: 'weeklyOff', HOLIDAY: 'holiday' } as const;
    for (const d of days) {
      t.workedMinutes += d.workedMinutes ?? 0;
      const primary = d.statusCode ? m.kindOfCode.get(d.statusCode) : undefined;
      if (!primary) continue;
      const key = `${d.userId}|${dateToDay(d.date)}`;
      const kinds = new Set(
        [d.statusCode!, ...d.statusCodes].map((c) => m.kindOfCode.get(c)).filter((k): k is StatusKind => !!k),
      );
      const worked = !!d.checkInAt || d.source === 'CORRECTION' || !(primary in off);
      const part = leave.get(key)?.part;
      if (primary === 'ABSENT') {
        const f = absentFacts.get(key);
        // no working day of the person (weekly off, holiday, before the first or after the last day): in no total
        if (f && !f.working_day) continue;
        t.absent++;
        t.absentDays += f ? f.absent_days : 1;
        t.leaveDays += f ? f.leave_days : 0;
        // a worked day closed ABSENT is absent only: never late, early exit, half day … (§2.9)
        if (worked && kinds.has('LEAVE') && part && part !== 'FULL') t.halfDayLeave++;
        else if (worked && (kinds.has('LEAVE') || kinds.has('WEEKLY_OFF') || kinds.has('HOLIDAY'))) t.workedOnOffDay++;
        continue;
      }
      for (const k of kinds) if (k in work) t[work[k as keyof typeof work]]++;
      if (!worked) {
        t[off[primary as keyof typeof off]]++;
        const amount = leaveDayOf(d, m, leave);
        if (amount !== null) {
          t.leaveDays += amount;
          if (amount < 1) {
            t.halfDayLeaveNotWorked++;
            // the other half was not worked: absent (§2.9, GAPS 8)
            t.absentDays += 1 - amount;
          }
        }
        continue;
      }
      t.attended++;
      if (kinds.has('LEAVE') && part && part !== 'FULL') t.halfDayLeave++;
      else if (kinds.has('LEAVE') || kinds.has('WEEKLY_OFF') || kinds.has('HOLIDAY')) t.workedOnOffDay++;
    }
    return t;
  }

  /**
   * The KPI reading (§2.4, `attendanceFact`) of the days whose primary status is ABSENT, key `${userId}|${day}`: is it
   * a working day of the person, and how much of it is absence and approved leave (B4b, §2.9). Only these days need
   * it; the calendar is read once per date.
   */
  private async absentDays(tx: Tx, tenantId: string, days: AttendanceDay[], m: AttMasters) {
    const out = new Map<string, AttendanceFact>();
    const absent = days.filter((d) => d.statusCode && m.kindOfCode.get(d.statusCode) === 'ABSENT');
    if (!absent.length) return out;
    const timezone = await this.ctx.tz(tx, tenantId);
    const today = todayIn(timezone);
    // the reading of the KPI facts itself (it needs the attendance context only)
    const { rows, masters, cls } = await new AttendanceFacts(this.ctx).read(
      tx,
      { tenantId, today, timezone },
      absent.map((d) => d.userId),
      absent.map((d) => dateToDay(d.date)),
    );
    for (const r of rows) {
      const x = cls.get(`${r.user_id}|${r.date}`);
      const when = r.date < today ? 'PAST' : r.date === today ? 'TODAY' : 'FUTURE';
      out.set(`${r.user_id}|${r.date}`, attendanceFact(r, masters, x?.off, x?.leave, when));
    }
    return out;
  }

  async teamToday(auth: AuthContext, q: In<typeof AttendanceTeamTodayQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const tz = await this.ctx.tz(tx, auth.tenantId);
      const date = todayIn(tz);
      const v = this.scope.visible(auth, PERM.attendanceView);
      const all = await this.people(tx, v, q, date, 1, 100_000);
      const ids = all.rows.map((r) => r.id);
      const rows = ids.length
        ? await tx.attendanceDay.findMany({ where: { userId: { in: ids }, date: dayToDate(date), deletedAt: null } })
        : [];
      const by = new Map(rows.map((r) => [r.userId, r]));
      const cls = await this.ctx.classify(tx, date, ids);
      const masters = await this.ctx.masters(tx);
      const state = (uid: string): TeamState => {
        const d = by.get(uid);
        if (d?.source === 'LEAVE') return 'ON_LEAVE';
        if (d?.checkInAt && !d.checkOutAt) return d.onBreakSince ? 'ON_BREAK' : 'CHECKED_IN';
        if (d?.checkOutAt) return 'CHECKED_OUT';
        if (d && d.statusCode && masters.kindOfCode.get(d.statusCode) === 'ABSENT') return 'ABSENT';
        if (cls.get(uid)?.nonWorking) return 'OFF_DAY';
        return 'NOT_STARTED';
      };
      const people = all.rows.map((r) => {
        const d = by.get(r.id);
        return {
          userId: r.id,
          userName: r.name,
          state: state(r.id),
          checkInAt: iso(d?.checkInAt),
          lateMinutes: d?.lateMinutes ?? null,
          flags: d?.flags ?? [],
          workTypeCode: d?.workTypeCode ?? null,
        };
      });
      const c = (s: TeamState) => people.filter((p) => p.state === s).length;
      const counts = {
        checkedIn: c('CHECKED_IN') + c('ON_BREAK') + c('CHECKED_OUT'),
        notCheckedIn: c('NOT_STARTED'),
        onBreak: c('ON_BREAK'),
        checkedOut: c('CHECKED_OUT'),
        onLeave: c('ON_LEAVE'),
        offDay: c('OFF_DAY'),
        late: people.filter((p) => (p.lateMinutes ?? 0) > 0).length,
        absent: c('ABSENT'),
      };
      const filtered = q.state ? people.filter((p) => p.state === q.state) : people;
      return {
        date,
        counts,
        people: filtered.slice((q.page - 1) * q.pageSize, q.page * q.pageSize),
        total: filtered.length,
        page: q.page,
        pageSize: q.pageSize,
      };
    });
  }

  /**
   * Own days on the web (review M7, §11.12): every date of the range (≤ 31 days) with the register day fields, the
   * calendar class and the resolved shift / expected window — no `att.record.view` needed, own data only.
   */
  async myDays(auth: AuthContext, q: In<typeof MyAttendanceQuery>) {
    if (q.to < q.from || daysBetween(q.from, q.to) > 30)
      throw invalid('Invalid range', [{ path: 'to', code: 'RANGE', params: { maxDays: 31 } }]);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const [tz, policy, masters, rows, pend] = await Promise.all([
        this.ctx.tz(tx, auth.tenantId),
        this.ctx.policyOf(tx, auth.tenantId, auth.userId),
        this.ctx.masters(tx),
        tx.attendanceDay.findMany({
          where: { userId: auth.userId, deletedAt: null, date: { gte: dayToDate(q.from), lte: dayToDate(q.to) } },
        }),
        tx.attendanceCorrection.findMany({
          where: { userId: auth.userId, status: 'PENDING', date: { gte: dayToDate(q.from), lte: dayToDate(q.to) } },
          select: { date: true },
        }),
      ]);
      const by = new Map(rows.map((r) => [dateToDay(r.date), r]));
      const pending = new Set(pend.map((p) => dateToDay(p.date)));
      const days = [];
      for (let date = q.from; date <= q.to; date = addDays(date, 1)) {
        const cls = (await this.ctx.classify(tx, date, [auth.userId])).get(auth.userId);
        const win = this.ctx.window(date, cls, tz, policy);
        const d = by.get(date);
        days.push({
          date,
          dayId: d?.id ?? null,
          statusCode: d?.statusCode ?? null,
          statusCodes: d?.statusCodes ?? [],
          checkInAt: iso(d?.checkInAt),
          checkOutAt: iso(d?.checkOutAt),
          workedMinutes: d?.workedMinutes ?? null,
          lateMinutes: d?.lateMinutes ?? null,
          flags: d?.flags ?? [],
          correctionPending: pending.has(date),
          leaveTypeCode: d?.leaveTypeCode ?? null,
          leavePart: halfPart(cls?.leave?.part),
          nonWorking: cls?.nonWorking ?? null,
          shift: cls?.shift
            ? {
                code: cls.shift.code,
                start: cls.shift.start,
                end: cls.shift.end,
                graceMinutes: cls.shift.graceMinutes,
              }
            : null,
          expectedStart: win.start.toISOString(),
          expectedEnd: win.end.toISOString(),
        });
      }
      const leave = await this.ctx.leaveParts(tx, [auth.userId], q.from, q.to);
      const absent = await this.absentDays(tx, auth.tenantId, rows, masters);
      return { userId: auth.userId, from: q.from, to: q.to, days, totals: this.totals(rows, masters, leave, absent) };
    });
  }

  /** One attendance day (web): in my `att.record.view` scope, or (`own`) my own day only. */
  async dayDetail(auth: AuthContext, id: string, own = false) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const d = await tx.attendanceDay.findUnique({ where: { id } });
      const ok =
        !!d &&
        !d.deletedAt &&
        (own
          ? d.userId === auth.userId
          : await this.scope.isVisible(tx, this.scope.visible(auth, PERM.attendanceView), d.userId));
      if (!d || !ok) throw new AppError('NOT_FOUND', 'Attendance day not found');
      const masters = await this.ctx.masters(tx);
      const day = dateToDay(d.date);
      const [events, corrections, user] = await Promise.all([
        tx.attendanceEvent.findMany({
          where: { userId: d.userId, date: d.date },
          orderBy: [{ at: 'asc' }, { serverAt: 'asc' }],
        }),
        this.corrections.ofDay(tx, d.userId, day),
        tx.user.findUniqueOrThrow({ where: { id: d.userId }, select: { name: true } }),
      ]);
      // the day as the figures and the monitoring of visits count it (P11-C78)
      const today = todayIn(await this.ctx.tz(tx, auth.tenantId));
      const counts = sumOf((await visitsOfPeople(tx, [d.userId], day, today)).values());
      const stored = d.selfieFileId && this.files ? await this.selfie(tx, d.selfieFileId) : null;
      // §4.2d: the positions of the day as this caller may see them (exact for the person and with gps.timeline.view)
      const pos = this.positions ? await this.positions.view(tx, auth, [d.userId]) : ALL_EXACT;
      const shown = pos.exact(d.userId);
      const selfieOf = stored ? fileMetaFor(stored, pos) : null;
      const selfie = selfieOf?.meta ?? null;
      // location of the day is personal data: every read is logged (C.2 #41)
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'attendance.day_viewed',
        entity: 'attendance',
        entityId: d.id,
        metadata: { userId: d.userId, date: day },
      });
      const { userId: _u, deletedAt: _x, ...view } = this.ctx.view(d, masters);
      const rec: typeof view & { positionsHidden?: true } = limitRecord(view, d.userId, pos, 'attendance');
      let hidden = !!rec.positionsHidden || !!selfieOf?.hidden;
      const rows = events.map((e) => {
        const row = {
          id: e.id,
          kind: e.kind,
          at: e.at.toISOString(),
          serverAt: e.serverAt.toISOString(),
          clientAt: iso(e.clientAt),
          lat: e.lat,
          lng: e.lng,
          accuracyM: e.accuracyM,
          geofence: (e.geofence as Record<string, unknown> | null) ?? null,
          source: e.source,
          actorUserId: e.actorUserId,
          data: (e.data as Record<string, unknown>) ?? {},
        };
        if (shown) return row;
        const data = hidePositions(row.data);
        hidden ||= e.lat !== null || e.lng !== null || data.hidden;
        return {
          ...row,
          lat: null,
          lng: null,
          accuracyM: null,
          geofence: limitGeofence(row.geofence, pos.limitM) as Record<string, unknown> | null,
          data: data.value,
        };
      });
      return {
        day: rec,
        userId: d.userId,
        userName: user.name,
        events: rows,
        corrections,
        selfie,
        ...(hidden ? { positionsHidden: true as const } : {}),
        visits: {
          planned: counts.planned,
          completed: counts.done,
          plannedDone: counts.plannedDone,
          unplannedDone: counts.unplannedDone,
        },
      };
    });
  }

  private async selfie(tx: Tx, id: string) {
    const row = await tx.fileMetadata.findUnique({ where: { id } });
    return row && !row.deletedAt ? fileMeta(row) : null;
  }

  onModuleInit(): void {
    this.files?.parents.exports.set('attendance', {
      module: ATTENDANCE_MODULE,
      permission: PERM.attendanceView,
      // a file from before the upgrade has no list of its people: nobody can say that they are all still open
      covers: async (tx, v, jobId) => {
        const [r] = await tx.$queryRaw<{ open: boolean }[]>`
          SELECT NOT EXISTS (SELECT 1 FROM unnest(s.user_ids) AS p(id)
                              WHERE (${this.scope.sql(v, Prisma.sql`p.id`)}) IS NOT TRUE) AS open
            FROM export_job_subjects s WHERE s.job_id = ${jobId}::uuid`;
        return r?.open === true;
      },
    });
  }

  /** Payroll / attendance export (CSV, stored as a file of purpose EXPORT; download through the files API). */
  async exportCsv(auth: AuthContext, input: In<typeof AttendanceExportRequest>) {
    if (input.to < input.from || daysBetween(input.from, input.to) > 61)
      throw invalid('Invalid range', [{ path: 'to', code: 'RANGE', params: { maxDays: 62 } }]);
    if (!this.files) throw new AppError('INTERNAL_ERROR', 'Files are not available');
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const v = this.scope.visible(auth, PERM.attendanceView);
        const { rows } = await this.people(tx, v, { nodeId: input.nodeId }, input.to, 1, 100_000);
        const ids = rows.map((r) => r.id);
        const range = { gte: dayToDate(input.from), lte: dayToDate(input.to) };
        // SEC9-L5: bounded — above EXPORT_MAX_ROWS day rows the caller narrows the range / node (an async export job
        // with streamed output is a GAPS row); the days are read per chunk of people, not in one query
        const total = ids.length
          ? Number(
              (
                await tx.$queryRaw<{ n: bigint }[]>`
                  SELECT count(*) AS n FROM attendance_days
                   WHERE user_id = ANY(${ids}::uuid[]) AND deleted_at IS NULL
                     AND date BETWEEN ${input.from}::date AND ${input.to}::date`
              )[0]!.n,
            )
          : 0;
        if (total > EXPORT_MAX_ROWS)
          throw invalid('Too many rows: narrow the dates or choose a team', [
            { path: 'nodeId', code: 'TOO_MANY_ROWS', params: { max: EXPORT_MAX_ROWS, rows: total } },
          ]);
        const by = new Map<string, AttendanceDay[]>();
        for (let i = 0; i < ids.length; i += EXPORT_CHUNK) {
          const days = await tx.attendanceDay.findMany({
            where: { userId: { in: ids.slice(i, i + EXPORT_CHUNK) }, deletedAt: null, date: range },
            orderBy: [{ date: 'asc' }],
          });
          for (const d of days) {
            const list = by.get(d.userId);
            if (list) list.push(d);
            else by.set(d.userId, [d]);
          }
        }
        const esc = csvCell;
        const lines = [
          [
            'employee_code',
            'name',
            'territory',
            'date',
            'status',
            'statuses',
            'check_in',
            'check_out',
            'worked_minutes',
            'late_minutes',
            'flags',
            // Phase 11 (last column, additive): the day's leave in days when it was not worked — 1 or 0.5; an ABSENT
            // day its approved leave as the register counts it
            'leave_days',
            // P11-B199 (last column, additive): the day's absence in days, as the register's totals — 1 or 0.5
            'absent_days',
          ].join(','),
        ];
        const masters = await this.ctx.masters(tx);
        const leave = await this.ctx.leaveParts(tx, ids, input.from, input.to);
        // the KPI reading of the ABSENT days (working day? half-day leave beside it?), per chunk of people
        const absentFacts = new Map<string, AttendanceFact>();
        for (let i = 0; i < ids.length; i += EXPORT_CHUNK) {
          const chunk = ids.slice(i, i + EXPORT_CHUNK).flatMap((id) => by.get(id) ?? []);
          for (const [k, v] of await this.absentDays(tx, auth.tenantId, chunk, masters)) absentFacts.set(k, v);
        }
        for (const r of rows)
          for (const d of by.get(r.id) ?? [])
            lines.push(
              [
                r.code,
                r.name,
                r.node,
                dateToDay(d.date),
                d.statusCode,
                d.statusCodes.join('|'),
                iso(d.checkInAt),
                iso(d.checkOutAt),
                d.workedMinutes,
                d.lateMinutes,
                d.flags.join('|'),
                fileLeaveDayOf(d, masters, leave, absentFacts),
                absentDayOf(d, masters, leave, absentFacts),
              ]
                .map(esc)
                .join(','),
            );
        const id = randomUUID();
        const fileName = `attendance_${input.from}_${input.to}.csv`;
        const job = await tx.exportJob.create({
          data: {
            id,
            tenantId: auth.tenantId,
            kind: 'attendance',
            filters: { from: input.from, to: input.to, nodeId: input.nodeId ?? null, profile: input.profile ?? null },
            status: 'DONE',
            rowCount: lines.length - 1,
            fileName,
            createdBy: auth.userId,
            finishedAt: new Date(),
          },
        });
        // whose days are in the file: asked again at every download (P11-B215)
        const userIds = [...by.keys()];
        await tx.exportJobSubject.create({
          data: { jobId: id, tenantId: auth.tenantId, userIds, openBits: userIds.map(() => 1) },
        });
        const f = await this.files!.storeSystemFile(tx, auth.tenantId, auth.userId, {
          purpose: 'EXPORT',
          parent: { type: 'export_job', id },
          fileName,
          mime: 'text/csv',
          body: Buffer.from(lines.join('\n'), 'utf8'),
        });
        await this.audit.record(tx, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'attendance.exported',
          entity: 'export_job',
          entityId: id,
          after: { from: input.from, to: input.to, rows: job.rowCount, scope: scopeName(v) },
        });
        return {
          id,
          kind: job.kind,
          status: job.status,
          rowCount: job.rowCount,
          fileId: f.id,
          fileName,
          createdAt: job.createdAt.toISOString(),
          finishedAt: iso(job.finishedAt),
        };
      },
      { timeoutMs: 120_000 },
    );
  }

  /** Days of [from, to] as a list (helper for tests / exports). */
  static range(from: IsoDay, to: IsoDay): IsoDay[] {
    const out: IsoDay[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
    return out;
  }
}
