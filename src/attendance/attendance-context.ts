import { applyFlagChange, flagChange } from '../common/flag-set.js';
import { Injectable } from '@nestjs/common';
import { Prisma, type AttendanceDay } from '../generated/prisma/client.js';
import { addDays, dateToDay, dayToDate, type IsoDay } from '../common/dates.js';
import { weeklyOffOn } from '../org-setup/org-setup.service.js';
import { PolicyService } from '../policy/policy.service.js';
import type { Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { leaveHalves } from '../leave/leave-rules.js';
import { computeStatus, isStatusKind, localInstant, shiftWindow, type StatusKind } from './attendance-rules.js';
import { defaultCalendarSql } from '../org-setup/default-calendar-sql.js';

type Labels = Record<string, string>;
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const lab = (v: unknown): Labels => obj(v) as Labels;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export const ATTENDANCE_MODULE = 'attendance';

/**
 * SQL predicate "the user is an attendance employee" (holds the attendance-mark permission through a live role) —
 * shared by day close, no-check-in replanning and leave accrual (review L8: the key comes from PERM).
 */
export const attendanceEmployeeSql = (userId: Prisma.Sql) => Prisma.sql`EXISTS (
  SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
   WHERE ur.user_id = ${userId} AND r.deleted_at IS NULL AND ${PERM.attendanceMark} = ANY(r.permission_keys))`;

/**
 * SQL condition "user row `u` was ACTIVE on `day` and had begun by then" (PHASE11_CONTRACT §2.4) — one rule for the
 * register (day close) and the KPI facts. Status on the day: the latest history row on or before it, an exit counts
 * from the day after (it is dated on the last working day); before the first row its from_status; without rows the
 * status of now. First day: the later of joining date and creation day, in the organization's time zone.
 */
export const activeOnSql = (u: Prisma.Sql, day: Prisma.Sql, tz: string): Prisma.Sql => Prisma.sql`(
  COALESCE((SELECT pr.joining_date FROM employee_profiles pr WHERE pr.user_id = ${u}.id), ${day}) <= ${day}
  AND (${u}.created_at AT TIME ZONE ${tz})::date <= ${day}
  AND COALESCE(
        (SELECT h.to_status FROM employee_status_history h
          WHERE h.user_id = ${u}.id
            AND (h.effective_on < ${day} OR (h.effective_on = ${day} AND h.to_status <> 'EXITED'))
          ORDER BY h.effective_on DESC, h.created_at DESC LIMIT 1),
        (SELECT h.from_status FROM employee_status_history h
          WHERE h.user_id = ${u}.id
            AND (h.effective_on > ${day} OR (h.effective_on = ${day} AND h.to_status = 'EXITED'))
          ORDER BY h.effective_on, h.created_at LIMIT 1),
        ${u}.status::text) = 'ACTIVE')`;

/** Effective attendance / GPS policy of one employee (policy data; Organization → Role → Employee). */
export type AttPolicy = {
  selfieRequired: boolean;
  selfieMissingAction: 'FLAG' | 'BLOCK';
  geofenceRequired: boolean;
  geofenceAnchor: 'OFFICE' | 'FIRST_CUSTOMER';
  geofenceRadiusM: number;
  outsideGeofenceAction: 'FLAG' | 'BLOCK';
  offlineAllowed: boolean;
  autoCheckoutTime: string;
  lateGraceMin: number;
  halfDayMinHours: number;
  fullDayMinHours: number;
  correctionWindowDays: number;
  trackBreaks: boolean;
  /** Phase 10 (§7.4): the day needs "Start field work" after check-in before visits / tracking */
  startFieldWorkStep: boolean;
  clockSkewToleranceMin: number;
  mockLocationAction: 'FLAG' | 'BLOCK';
  accuracyThresholdM: number;
  trackingStart: string;
  trackingEnd: string;
  /** HH:MM after which a working employee with planned visits and no check-in triggers replanning; null = off */
  noCheckInCutoff: string | null;
};

/** Parses the attendance / GPS sections of an effective policy document (defaults for missing values). */
export function attPolicy(effective: unknown): AttPolicy {
  const e = effective as Record<string, Record<string, unknown>>;
  const a = e.attendance ?? {};
  const g = e.gps ?? {};
  const n = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  const b = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
  const s = <T extends string>(v: unknown, opts: readonly T[], d: T): T => (opts.includes(v as T) ? (v as T) : d);
  const t = (v: unknown, d: string) => (typeof v === 'string' && /^\d{2}:\d{2}$/.test(v) ? v : d);
  return {
    selfieRequired: b(a.selfieRequired, true),
    selfieMissingAction: s(a.selfieMissingAction, ['FLAG', 'BLOCK'], 'FLAG'),
    geofenceRequired: b(a.geofenceRequired, true),
    geofenceAnchor: s(a.geofenceAnchor, ['OFFICE', 'FIRST_CUSTOMER'], 'FIRST_CUSTOMER'),
    geofenceRadiusM: n(a.geofenceRadiusM, 300),
    outsideGeofenceAction: s(a.outsideGeofenceAction, ['FLAG', 'BLOCK'], 'FLAG'),
    offlineAllowed: b(a.offlineAllowed, false),
    autoCheckoutTime: t(a.autoCheckoutTime, '22:00'),
    lateGraceMin: n(a.lateGraceMin, 15),
    halfDayMinHours: n(a.halfDayMinHours, 4),
    fullDayMinHours: n(a.fullDayMinHours, 8),
    correctionWindowDays: n(a.correctionWindowDays, 7),
    trackBreaks: b(a.trackBreaks, false),
    startFieldWorkStep: b(a.startFieldWorkStep, false),
    clockSkewToleranceMin: n(a.clockSkewToleranceMin, 10),
    mockLocationAction: s(g.mockLocationAction, ['FLAG', 'BLOCK'], 'FLAG'),
    accuracyThresholdM: n(g.accuracyThresholdM, 50),
    trackingStart: t(g.trackingStart, '09:00'),
    trackingEnd: t(g.trackingEnd, '19:00'),
    noCheckInCutoff: a.noCheckInCutoff === '' || a.noCheckInCutoff === null ? null : t(a.noCheckInCutoff, '11:00'),
  };
}

/**
 * Instant of the automatic check-out of an open day (review L11): the policy clock time on the day; a shift that ends
 * after it closes at its end + grace; a check-in after the clock time closes after a full day (policy hours).
 * `capped` = not the plain policy time (flag AUTO_CHECKOUT_CAPPED). Tracking uses it too: a shift takes positions after
 * midnight at most until then.
 */
export function autoCheckoutAt(
  row: Pick<AttendanceDay, 'date' | 'checkInAt' | 'expectedEnd'>,
  policy: Pick<AttPolicy, 'autoCheckoutTime' | 'lateGraceMin' | 'fullDayMinHours'>,
  tz: string,
): { at: Date; capped: boolean } {
  const at = localInstant(dateToDay(row.date), policy.autoCheckoutTime, tz);
  if (row.expectedEnd && row.expectedEnd > at && row.expectedEnd > row.checkInAt!)
    return { at: new Date(row.expectedEnd.getTime() + policy.lateGraceMin * 60_000), capped: true };
  if (at <= row.checkInAt!)
    return {
      at: new Date(row.checkInAt!.getTime() + Math.max(1, policy.fullDayMinHours) * 3_600_000),
      capped: true,
    };
  return { at, capped: false };
}

export type AttMasters = {
  codeOfKind: Map<StatusKind, string>;
  kindOfCode: Map<string, StatusKind>;
  statusLabels: Map<string, Labels>;
  workTypes: Map<
    string,
    { statusKind: StatusKind | null; geofenceAnchor: 'OFFICE' | 'FIRST_CUSTOMER' | null; labels: Labels }
  >;
};

export type DayClass = {
  nonWorking: { kind: 'HOLIDAY' | 'WEEKLY_OFF'; label: string | null } | null;
  calendarId: string | null;
  nodeId: string | null;
  shift: { id: string; code: string; start: string; end: string; graceMinutes: number } | null;
  /**
   * Phase 10 H1 (P10-BF87): approved leave on the day — FULL, or the half on leave (MORNING = toHalf FIRST on its last
   * day, AFTERNOON = fromHalf SECOND on its first day). Used for the status of a day worked anyway.
   */
  leave?: { part: 'FULL' | 'MORNING' | 'AFTERNOON'; typeCode: string } | null;
};

/** Shared reads of the attendance module: policy, masters, calendar classification, status recompute, record view. */
@Injectable()
export class AttendanceContext {
  constructor(private readonly policy: PolicyService) {}

  async tz(tx: Tx, tenantId: string): Promise<string> {
    return (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } })).timezone;
  }

  async policyOf(tx: Tx, tenantId: string, userId: string): Promise<AttPolicy> {
    const { effective } = await this.policy.effectiveFor(tx, tenantId, userId);
    return attPolicy(effective);
  }

  /** Effective attendance policies of many employees (field jobs; review M3 / M14). */
  async policiesOf(tx: Tx, tenantId: string, userIds: readonly string[]): Promise<Map<string, AttPolicy>> {
    const all = await this.policy.effectiveForMany(tx, tenantId, userIds);
    const parsed = new Map<unknown, AttPolicy>();
    const out = new Map<string, AttPolicy>();
    for (const [id, r] of all) {
      let p = parsed.get(r);
      if (!p) parsed.set(r, (p = attPolicy(r.effective)));
      out.set(id, p);
    }
    return out;
  }
  async masters(tx: Tx): Promise<AttMasters> {
    const rows = await tx.$queryRaw<
      { list: string; code: string; labels: unknown; metadata: unknown; active: boolean }[]
    >`
      SELECT l.key AS list, v.code, v.labels, v.metadata, v.active
        FROM master_values v JOIN master_lists l ON l.id = v.list_id
       WHERE l.key IN ('attendance_status', 'work_type') AND l.deleted_at IS NULL AND v.deleted_at IS NULL
       ORDER BY v.sort_order, v.code`;
    const m: AttMasters = {
      codeOfKind: new Map(),
      kindOfCode: new Map(),
      statusLabels: new Map(),
      workTypes: new Map(),
    };
    for (const r of rows) {
      const md = obj(r.metadata);
      if (r.list === 'attendance_status') {
        m.statusLabels.set(r.code, lab(r.labels));
        if (isStatusKind(md.kind)) {
          m.kindOfCode.set(r.code, md.kind);
          if (r.active && !m.codeOfKind.has(md.kind)) m.codeOfKind.set(md.kind, r.code);
        }
      } else if (r.active) {
        m.workTypes.set(r.code, {
          statusKind: isStatusKind(md.statusKind) ? md.statusKind : null,
          geofenceAnchor:
            md.geofenceAnchor === 'OFFICE' || md.geofenceAnchor === 'FIRST_CUSTOMER' ? md.geofenceAnchor : null,
          labels: lab(r.labels),
        });
      }
    }
    return m;
  }

  /**
   * Calendar classification of `day` for many employees at once (day close of 10 000 people): employee calendar
   * override (else the default in force), weekly off, non-optional holidays of the calendar / organization applying
   * at the employee's territory node or an ancestor, and the calendar's default shift.
   */
  async classify(tx: Tx, day: IsoDay, userIds: readonly string[]): Promise<Map<string, DayClass>> {
    const out = new Map<string, DayClass>();
    if (!userIds.length) return out;
    const d = dayToDate(day);
    const [def] = await tx.$queryRaw<
      { id: string | null }[]
    >`SELECT ${defaultCalendarSql(Prisma.sql`${d}::date`)}::text AS id`;
    const fallback = def?.id ?? null;
    const people = await tx.$queryRaw<{ user_id: string; calendar_id: string | null; node_id: string | null }[]>`
      SELECT u.id::text AS user_id,
             (SELECT ec.calendar_id::text FROM employee_calendars ec JOIN calendars c ON c.id = ec.calendar_id AND c.deleted_at IS NULL
               WHERE ec.user_id = u.id AND ec.effective_from <= ${d}::date AND (ec.effective_to IS NULL OR ec.effective_to >= ${d}::date)
               ORDER BY ec.effective_from DESC LIMIT 1) AS calendar_id,
             (SELECT a.node_id::text FROM node_user_assignments a
               WHERE a.user_id = u.id AND a.tree_key = 'TERRITORY' AND a.is_primary
                 AND a.effective_from <= ${d}::date AND (a.effective_to IS NULL OR a.effective_to >= ${d}::date)
               LIMIT 1) AS node_id
        FROM users u WHERE u.id = ANY(${[...userIds]}::uuid[])`;
    const calIds = [...new Set([fallback, ...people.map((p) => p.calendar_id)].filter((x): x is string => !!x))];
    const leaveParts = await this.leaveParts(tx, userIds, day, day);
    const [offs, shifts, hols] = await Promise.all([
      tx.weeklyOff.findMany({ where: { calendarId: { in: calIds } } }),
      tx.shift.findMany({
        where: { calendarId: { in: calIds }, active: true, deletedAt: null },
        orderBy: [{ isDefault: 'desc' }, { startTime: 'asc' }],
      }),
      tx.holiday.findMany({ where: { deletedAt: null, date: d, optional: false } }),
    ]);
    const nodeHol = hols.filter((h) => h.territoryNodeId).map((h) => h.territoryNodeId!);
    const userNodes = [...new Set(people.map((p) => p.node_id).filter((x): x is string => !!x))];
    const under = new Set<string>();
    if (nodeHol.length && userNodes.length) {
      const rows = await tx.$queryRaw<{ a: string; d: string }[]>`
        SELECT ancestor_id::text AS a, descendant_id::text AS d FROM hierarchy_closure
         WHERE ancestor_id = ANY(${nodeHol}::uuid[]) AND descendant_id = ANY(${userNodes}::uuid[])`;
      for (const r of rows) under.add(`${r.a}|${r.d}`);
    }
    for (const p of people) {
      const cal = p.calendar_id ?? fallback;
      const off = cal
        ? weeklyOffOn(
            offs.filter((o) => o.calendarId === cal),
            day,
          )
        : null;
      const hol = hols.find(
        (h) =>
          (!h.calendarId || h.calendarId === cal) &&
          (!h.territoryNodeId || (p.node_id && under.has(`${h.territoryNodeId}|${p.node_id}`))),
      );
      const sh = shifts.find((s) => s.calendarId === cal);
      out.set(p.user_id, {
        nonWorking: hol
          ? { kind: 'HOLIDAY', label: hol.name }
          : off === 'FULL'
            ? { kind: 'WEEKLY_OFF', label: null }
            : null,
        calendarId: cal,
        nodeId: p.node_id,
        shift: sh
          ? { id: sh.id, code: sh.code, start: sh.startTime, end: sh.endTime, graceMinutes: sh.graceMinutes }
          : null,
        leave: leaveParts.get(`${p.user_id}|${day}`) ?? null,
      });
    }
    return out;
  }

  /**
   * Approved leave per (user, day) in [from, to], key `${userId}|${day}`. Only the days a request CHARGES count (its
   * day list: a weekly off or holiday inside the period that the request does not charge is not leave — review H1
   * #8). Every approved request of a day counts: the morning off and the afternoon off are OR'd across requests (a
   * FIRST-half and a SECOND-half request make a FULL day); typeCode = the earliest request's (created_at, id).
   * A half day (amount < 1) is the morning (toHalf FIRST on its last day) or the afternoon (fromHalf SECOND on its
   * first day). A request without a day list (an empty one: rows written without it) counts every day of its range.
   */
  async leaveParts(
    tx: Tx,
    userIds: readonly string[],
    from: IsoDay,
    to: IsoDay,
  ): Promise<Map<string, { part: 'FULL' | 'MORNING' | 'AFTERNOON'; typeCode: string }>> {
    const out = new Map<string, { part: 'FULL' | 'MORNING' | 'AFTERNOON'; typeCode: string }>();
    if (!userIds.length) return out;
    const rows = await tx.$queryRaw<
      {
        user_id: string;
        from_date: Date;
        to_date: Date;
        from_half: string | null;
        to_half: string | null;
        type_code: string;
        day_list: unknown;
      }[]
    >`
      SELECT r.user_id::text, r.from_date, r.to_date, r.from_half, r.to_half, r.type_code, r.day_list
        FROM leave_requests r
       WHERE r.user_id = ANY(${[...userIds]}::uuid[]) AND r.status = 'APPROVED'
         AND r.from_date <= ${to}::date AND r.to_date >= ${from}::date
       ORDER BY r.created_at, r.id`;
    const acc = new Map<string, { morning: boolean; afternoon: boolean; typeCode: string }>();
    for (const r of rows) {
      const first = dateToDay(r.from_date);
      const last = dateToDay(r.to_date);
      const charged = Array.isArray(r.day_list)
        ? (r.day_list as unknown[])
            .map((x) => (x && typeof x === 'object' ? (x as { date?: unknown; amount?: unknown }) : {}))
            .filter(
              (x): x is { date: IsoDay; amount: number } => typeof x.date === 'string' && typeof x.amount === 'number',
            )
            .filter((x) => x.amount > 0)
        : null;
      const days: { date: IsoDay; amount: number }[] = charged ?? [];
      // no day list (rows written without one): every day of the range
      if (!charged?.length)
        for (let d = first; d <= last; d = addDays(d, 1))
          days.push({
            date: d,
            amount: (d === first && r.from_half === 'SECOND') || (d === last && r.to_half === 'FIRST') ? 0.5 : 1,
          });
      for (const { date, amount } of days) {
        if (date < from || date > to) continue;
        const { morning, afternoon } = leaveHalves(date, first, last, r.from_half, r.to_half, amount);
        const k = `${r.user_id}|${date}`;
        const a = acc.get(k) ?? { morning: false, afternoon: false, typeCode: r.type_code };
        a.morning ||= morning;
        a.afternoon ||= afternoon;
        acc.set(k, a);
      }
    }
    for (const [k, a] of acc)
      out.set(k, {
        part: a.morning && a.afternoon ? 'FULL' : a.morning ? 'MORNING' : 'AFTERNOON',
        typeCode: a.typeCode,
      });
    return out;
  }

  /**
   * Serializes every write of one person's attendance day (check-in, leave approve / cancel) — review H1 #4. A
   * transaction lock: the second writer waits, then reads the committed row and decides again.
   */
  async lockDay(tx: Tx, userId: string, day: IsoDay): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`attendance-day:${userId}:${day}`}, 0))`;
  }

  /** {@link lockDay} for many people of one day (day close), in a fixed order so two chunks never wait on each other. */
  async lockDays(tx: Tx, userIds: readonly string[], day: IsoDay): Promise<void> {
    if (!userIds.length) return;
    const keys = [...userIds].sort().map((u) => `attendance-day:${u}:${day}`);
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(k, 0)) FROM (SELECT unnest(${keys}::text[]) AS k ORDER BY 1) s`;
  }

  /**
   * The person's live row of the day under a row lock (review re-check S5): taken after {@link lockDay}, it also waits
   * for writers that do not take the day lock (auto check-out, evidence hooks), so a guarded write after it cannot miss.
   */
  async liveDay(tx: Tx, userId: string, day: IsoDay): Promise<AttendanceDay | null> {
    const [r] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text FROM attendance_days
       WHERE user_id = ${userId}::uuid AND date = ${day}::date AND deleted_at IS NULL
       FOR UPDATE`;
    return r ? tx.attendanceDay.findUnique({ where: { id: r.id } }) : null;
  }

  /** Expected work window: the shift, else the policy tracking hours (organization working hours). */
  window(day: IsoDay, cls: DayClass | undefined, tz: string, p: AttPolicy) {
    return cls?.shift
      ? shiftWindow(day, cls.shift.start, cls.shift.end, tz)
      : shiftWindow(day, p.trackingStart, p.trackingEnd, tz);
  }

  /**
   * Computed status fields of a day row (pure; set-based jobs write them in bulk). `null` = a correction that marked
   * the day present without times keeps its status.
   */
  statusFields(
    row: Pick<
      AttendanceDay,
      'date' | 'source' | 'checkInAt' | 'checkOutAt' | 'breakMinutes' | 'workTypeCode' | 'flags' | 'statusCode'
    >,
    o: {
      tz: string;
      policy: AttPolicy;
      masters: AttMasters;
      cls: DayClass | undefined;
      closed: boolean;
      extraFlags?: string[];
    },
  ) {
    // a correction that marked the day present without times keeps its status
    if (row.source === 'CORRECTION' && !row.checkInAt && row.statusCode) return null;
    const day = dateToDay(row.date);
    const win = this.window(day, o.cls, o.tz, o.policy);
    const wt = row.workTypeCode ? o.masters.workTypes.get(row.workTypeCode) : undefined;
    const nonWorking = row.source === 'LEAVE' ? 'LEAVE' : (o.cls?.nonWorking?.kind ?? null);
    // Phase 10 H1 (P10-BF87): a day worked although it is (partly) off. Half-day leave: the expected window is the
    // working half and the hour thresholds are halved; full-day leave, weekly off, holiday: no expected window (no late /
    // early exit, no half-day / absent by hours). The off kind is kept as a second status code.
    let expected: { start: Date | null; end: Date | null } = { start: win.start, end: win.end };
    let half = 1;
    let offKind: StatusKind | null = null;
    if (row.checkInAt) {
      const leave = o.cls?.leave ?? null;
      if (leave && leave.part !== 'FULL') {
        const mid = new Date((win.start.getTime() + win.end.getTime()) / 2);
        expected = leave.part === 'MORNING' ? { start: mid, end: win.end } : { start: win.start, end: mid };
        half = 0.5;
        offKind = 'LEAVE';
      } else if (leave || o.cls?.nonWorking) {
        expected = { start: null, end: null };
        half = 0;
        offKind = leave ? 'LEAVE' : o.cls!.nonWorking!.kind;
      }
    }
    const st = computeStatus({
      nonWorking,
      checkInAt: row.checkInAt,
      checkOutAt: row.checkOutAt,
      expectedStart: expected.start,
      expectedEnd: expected.end,
      // review L1: an explicit shift grace of 0 is honoured
      graceMinutes: o.cls?.shift?.graceMinutes ?? o.policy.lateGraceMin,
      breakMinutes: row.breakMinutes,
      halfDayMinHours: o.policy.halfDayMinHours * half,
      fullDayMinHours: o.policy.fullDayMinHours * half,
      workTypeKind: wt?.statusKind ?? null,
      closed: o.closed,
    });
    const kinds = offKind && !st.kinds.includes(offKind) ? [...st.kinds, offKind] : st.kinds;
    const code = (k: StatusKind) => o.masters.codeOfKind.get(k) ?? k;
    return {
      statusCode: st.primary ? code(st.primary) : null,
      statusCodes: kinds.map(code),
      lateMinutes: st.lateMinutes,
      earlyExitMinutes: st.earlyExitMinutes,
      workedMinutes: st.workedMinutes,
      expectedStart: expected.start ?? win.start,
      expectedEnd: expected.end ?? win.end,
      shiftId: o.cls?.shift?.id ?? null,
      flags: [...new Set([...row.flags, ...(o.extraFlags ?? [])])],
    };
  }

  /** Recomputes the status of a day row (and writes it when it changed). Returns the updated row. */
  async recompute(
    tx: Tx,
    row: AttendanceDay,
    o: {
      tz: string;
      policy: AttPolicy;
      masters: AttMasters;
      cls: DayClass | undefined;
      closed: boolean;
      now?: Date;
      extraFlags?: string[];
      bump?: boolean;
    },
  ): Promise<AttendanceDay> {
    const data = this.statusFields(row, o);
    if (!data) return row;
    const same =
      row.statusCode === data.statusCode &&
      row.statusCodes.join(',') === data.statusCodes.join(',') &&
      row.lateMinutes === data.lateMinutes &&
      row.earlyExitMinutes === data.earlyExitMinutes &&
      row.workedMinutes === data.workedMinutes &&
      row.flags.join(',') === data.flags.join(',') &&
      row.expectedStart?.getTime() === data.expectedStart.getTime() &&
      row.shiftId === data.shiftId;
    if (same && !o.bump) return row;
    // P10-BF65: flags as a change of the list read (`row.flags`), applied to the current list after the update locked it
    const { flags, ...rest } = data;
    const out = await tx.attendanceDay.update({
      where: { id: row.id },
      data: { ...rest, ...(o.bump || !same ? { version: { increment: 1 }, updatedAt: o.now ?? new Date() } : {}) },
    });
    const now = await applyFlagChange(tx, 'attendance_days', row.id, flagChange(row.flags, flags));
    return now ? { ...out, flags: now } : out;
  }

  /** Client / web view of a day (AttendanceRecord + owner / deletedAt for the sync engine). */
  view(a: AttendanceDay, m: AttMasters | null, shiftCode: string | null = null) {
    return {
      id: a.id,
      date: dateToDay(a.date),
      checkInAt: iso(a.checkInAt),
      checkInLat: a.checkInLat,
      checkInLng: a.checkInLng,
      checkOutAt: iso(a.checkOutAt),
      checkOutLat: a.checkOutLat,
      checkOutLng: a.checkOutLng,
      version: a.version,
      statusCode: a.statusCode,
      statusCodes: a.statusCodes,
      statusLabels: a.statusCode ? (m?.statusLabels.get(a.statusCode) ?? null) : null,
      workTypeCode: a.workTypeCode,
      shiftCode,
      expectedStart: iso(a.expectedStart),
      expectedEnd: iso(a.expectedEnd),
      lateMinutes: a.lateMinutes,
      earlyExitMinutes: a.earlyExitMinutes,
      workedMinutes: a.workedMinutes,
      breakMinutes: a.breakMinutes,
      onBreakSince: iso(a.onBreakSince),
      fieldWorkStartedAt: iso(a.fieldWorkStartedAt),
      checkInAccuracyM: a.checkInAccuracyM,
      checkOutAccuracyM: a.checkOutAccuracyM,
      checkInGeofence: (a.checkInGeofence as Record<string, unknown> | null) ?? null,
      checkOutGeofence: (a.checkOutGeofence as Record<string, unknown> | null) ?? null,
      selfieFileId: a.selfieFileId,
      flags: a.flags,
      autoCheckedOut: a.autoCheckedOut,
      clientCheckInAt: iso(a.clientCheckInAt),
      clientCheckOutAt: iso(a.clientCheckOutAt),
      source: a.source,
      leaveTypeCode: a.leaveTypeCode,
      userId: a.userId,
      deletedAt: iso(a.deletedAt),
    };
  }

  /** Many append-only events in one statement (set-based jobs). */
  async events(
    tx: Tx,
    list: readonly {
      tenantId: string;
      day: Pick<AttendanceDay, 'id' | 'userId' | 'date'>;
      kind: string;
      at: Date;
      source: string;
      data?: Record<string, unknown>;
    }[],
  ): Promise<void> {
    if (!list.length) return;
    await tx.attendanceEvent.createMany({
      data: list.map((e) => ({
        tenantId: e.tenantId,
        dayId: e.day.id,
        userId: e.day.userId,
        date: e.day.date,
        kind: e.kind,
        at: e.at,
        source: e.source,
        actorUserId: null,
        geofence: Prisma.DbNull,
        data: (e.data ?? {}) as Prisma.InputJsonValue,
      })),
    });
  }

  /** Append-only event. */
  async event(
    tx: Tx,
    e: {
      tenantId: string;
      day: AttendanceDay;
      kind: string;
      at: Date;
      clientAt?: Date | null;
      lat?: number | null;
      lng?: number | null;
      accuracyM?: number | null;
      geofence?: unknown;
      source: string;
      actorUserId: string | null;
      operationId?: string | null;
      data?: Record<string, unknown>;
    },
  ): Promise<void> {
    await tx.attendanceEvent.create({
      data: {
        tenantId: e.tenantId,
        dayId: e.day.id,
        userId: e.day.userId,
        date: e.day.date,
        kind: e.kind,
        at: e.at,
        clientAt: e.clientAt ?? null,
        lat: e.lat ?? null,
        lng: e.lng ?? null,
        accuracyM: e.accuracyM ?? null,
        geofence: e.geofence ?? Prisma.DbNull,
        source: e.source,
        actorUserId: e.actorUserId,
        operationId: e.operationId ?? null,
        data: (e.data ?? {}) as Prisma.InputJsonValue,
      },
    });
  }

  /** Days of a month (YYYY-MM). */
  monthDays(month: string): IsoDay[] {
    const out: IsoDay[] = [];
    for (let d = `${month}-01`; d.startsWith(month); d = addDays(d, 1)) out.push(d);
    return out;
  }
}
