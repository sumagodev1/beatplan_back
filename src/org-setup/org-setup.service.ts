import { assertChangedDatesInRange } from '../common/date-range.js';
import { readBranding } from '../tenants/branding.js';
import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, daysBetween, todayIn, type IsoDay } from '../common/dates.js';
import { AppError, invalid, type FieldIssue } from '../common/errors/app-error.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type {
  BootstrapOrgSetup,
  CalendarCreateRequest,
  CalendarDaysQuery,
  CalendarUpdateRequest,
  EmployeeCalendarPutRequest,
  HolidayCreateRequest,
  HolidaysQuery,
  HolidayUpdateRequest,
  OrgSettings,
  OrgProfileUpdateRequest,
  OrgSettingsUpdateRequest,
  ShiftCreateRequest,
  ShiftUpdateRequest,
  VersionedReasonBody,
  WeeklyOffsPutRequest,
} from '../contracts/org-setup.js';
import { autoNumberIssues } from '../entities/auto-number.js';
import type { FormSchema } from '../form-engine/index.js';
import type { Calendar, Holiday, Prisma, Shift } from '../generated/prisma/client.js';
import { TERRITORY_TREE } from '../hierarchy/hierarchy-sql.js';
import { MastersService } from '../masters/masters.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';
import { ORG_SETTINGS_DEFAULTS } from './org-defaults.js';
import { CODE_COUNTERS, peekSequenceCode } from './code-sequence.js';

type In<T extends z.ZodType> = z.output<T>;

const conflict = (what: string, current: number) =>
  new AppError('CONFLICT', `The ${what} was changed by someone else. Reload and try again.`, {
    reason: 'VERSION_CONFLICT',
    currentVersion: current,
  });
const notFound = (what: string) => new AppError('NOT_FOUND', `${what} not found`);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** ISO weekday (1 = Monday … 7 = Sunday) of a YYYY-MM-DD day. */
export function isoWeekday(day: IsoDay): number {
  const d = dayToDate(day).getUTCDay();
  return d === 0 ? 7 : d;
}
/** Week of the month (1–5) of a day: days 1–7 → 1, 8–14 → 2, … */
export function weekOfMonth(day: IsoDay): number {
  return Math.floor((Number(day.slice(8, 10)) - 1) / 7) + 1;
}
/** Shift length in minutes (an end before the start crosses midnight). */
export function shiftMinutes(start: string, end: string): number {
  const m = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const d = m(end) - m(start);
  return d > 0 ? d : d + 24 * 60;
}

type WeeklyOffRow = {
  weekday: number;
  weeks: number[];
  halfDay: boolean;
  /** Review M13: the rule's validity (absent = always) */
  effectiveFrom?: Date | null;
  effectiveTo?: Date | null;
};
const inForce = (o: WeeklyOffRow, day: IsoDay) =>
  (!o.effectiveFrom || dateToDay(o.effectiveFrom) <= day) && (!o.effectiveTo || dateToDay(o.effectiveTo) >= day);
/** FULL / HALF weekly off of `day` under `offs` (the rules in force that day), or null (working weekday). */
export function weeklyOffOn(offs: readonly WeeklyOffRow[], day: IsoDay): 'FULL' | 'HALF' | null {
  const wd = isoWeekday(day);
  const w = offs.find(
    (o) => o.weekday === wd && inForce(o, day) && (!o.weeks.length || o.weeks.includes(weekOfMonth(day))),
  );
  return w ? (w.halfDay ? 'HALF' : 'FULL') : null;
}

/** Organization settings + calendars / shifts / weekly offs / holidays + employee calendars (PHASE7_CONTRACT §1). */
@Injectable()
export class OrgSetupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: TenantConfigService,
    private readonly masters: MastersService,
    private readonly scope: ScopeService,
  ) {}

  // ───────────────────────────── settings ─────────────────────────────

  /** Settings of the organization (stored row merged over the Sumago defaults). */
  async settingsOf(tx: Tx, tenantId: string): Promise<OrgSettings> {
    const [row, tenant] = await Promise.all([
      tx.orgSettings.findUnique({ where: { tenantId } }),
      tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } }),
    ]);
    const d = ORG_SETTINGS_DEFAULTS;
    return {
      timezone: tenant.timezone,
      languages: (row?.languages ?? d.languages) as OrgSettings['languages'],
      defaultLanguage: (row?.defaultLanguage ?? d.defaultLanguage) as OrgSettings['defaultLanguage'],
      currency: row?.currency ?? d.currency,
      dateFormat: row?.dateFormat ?? d.dateFormat,
      timeFormat: row?.timeFormat ?? d.timeFormat,
      distanceUnit: (row?.distanceUnit ?? d.distanceUnit) as OrgSettings['distanceUnit'],
      weekStart: row?.weekStart ?? d.weekStart,
      workingDays: row?.workingDays ?? [...d.workingDays],
      privacyText: obj(row?.privacyText),
      planning: { ...d.planning, ...obj(row?.planning) },
      employeeId: { ...d.employeeId, ...obj(row?.employeeId) },
      customerCode: { ...d.customerCode, ...obj(row?.customerCode) },
      beatCode: { ...d.beatCode, ...obj(row?.beatCode) },
      geo: { ...d.geo, ...obj(row?.geo) },
      version: row?.version ?? 0,
      updatedAt: row?.updatedAt.toISOString() ?? null,
    };
  }

  // ───────────────────────────── organization profile ─────────────────────────────

  private async profileOf(tx: Tx, tenantId: string) {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const s = await this.settingsOf(tx, tenantId);
    return {
      orgCode: t.code,
      name: t.name,
      legalName: t.legalName,
      industry: t.industry,
      country: t.country,
      timezone: t.timezone,
      address: t.address,
      contactName: t.contactName,
      contactEmail: t.contactEmail,
      contactPhone: t.contactPhone,
      taxId: t.taxId,
      website: t.website,
      defaultLanguage: s.defaultLanguage as string,
      branding: readBranding(t.branding),
      status: t.status as string,
      version: t.profileVersion,
    };
  }

  getProfile(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, (tx) => this.profileOf(tx, auth.tenantId));
  }

  /** PATCH /admin/org-profile: tenant-editable profile fields (versioned, audited, bumps config_version). */
  updateProfile(auth: AuthContext, input: In<typeof OrgProfileUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${auth.tenantId}::uuid FOR UPDATE`;
      const before = await this.profileOf(tx, auth.tenantId);
      if (before.version !== input.version) throw conflict('profile', before.version);
      const pick = <K extends keyof typeof input>(k: K) => (input[k] !== undefined ? { [k]: input[k] } : {});
      await tx.tenant.update({
        where: { id: auth.tenantId },
        data: {
          ...pick('name'),
          ...pick('legalName'),
          ...pick('address'),
          ...pick('contactName'),
          ...pick('contactEmail'),
          ...pick('contactPhone'),
          ...pick('taxId'),
          ...pick('website'),
          profileVersion: { increment: 1 },
        },
      });
      const after = await this.profileOf(tx, auth.tenantId);
      await this.changed(tx, auth, 'org.profile_updated', 'tenant', auth.tenantId, before, after, input.reason);
      return after;
    });
  }

  /** Display formats only (any signed-in user; §11.9). `locale` = the organization default language. */
  async displaySettings(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const s = await this.settingsOf(tx, auth.tenantId);
      return {
        timezone: s.timezone,
        dateFormat: s.dateFormat,
        timeFormat: s.timeFormat,
        currency: s.currency,
        locale: s.defaultLanguage,
        languages: s.languages,
        distanceUnit: s.distanceUnit,
        weekStart: s.weekStart,
      };
    });
  }

  async getSettings(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, (tx) => this.settingsOf(tx, auth.tenantId));
  }

  /** Next employee / customer / beat codes from the saved patterns (nothing consumed; P7-S7 settings preview). */
  async nextCodes(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const s = await this.settingsOf(tx, auth.tenantId);
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { timezone: true } });
      const today = todayIn(t.timezone);
      return {
        employeeCode: await peekSequenceCode(tx, CODE_COUNTERS.employee, s.employeeId, today),
        customerCode: await peekSequenceCode(tx, CODE_COUNTERS.customer, s.customerCode, today),
        beatCode: await peekSequenceCode(tx, CODE_COUNTERS.beat, s.beatCode, today),
      };
    });
  }

  async updateSettings(auth: AuthContext, input: In<typeof OrgSettingsUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const before = await this.settingsOf(tx, auth.tenantId);
      if (before.version !== 0 && before.version !== input.version) throw conflict('settings', before.version);
      const next = {
        languages: input.languages ?? before.languages,
        defaultLanguage: input.defaultLanguage ?? before.defaultLanguage,
        currency: input.currency ?? before.currency,
        dateFormat: input.dateFormat ?? before.dateFormat,
        timeFormat: input.timeFormat ?? before.timeFormat,
        distanceUnit: input.distanceUnit ?? before.distanceUnit,
        weekStart: input.weekStart ?? before.weekStart,
        workingDays: input.workingDays ? [...new Set(input.workingDays)].sort() : before.workingDays,
        privacyText: { ...before.privacyText, ...(input.privacyText ?? {}) },
        planning: { ...before.planning, ...(input.planning ?? {}) },
        employeeId: { ...before.employeeId, ...(input.employeeId ?? {}) },
        customerCode: { ...before.customerCode, ...(input.customerCode ?? {}) },
        beatCode: { ...before.beatCode, ...(input.beatCode ?? {}) },
        geo: { ...before.geo, ...(input.geo ?? {}) },
      };
      const issues: FieldIssue[] = [];
      if (!next.languages.includes(next.defaultLanguage))
        issues.push({ path: 'defaultLanguage', code: 'NOT_IN_LANGUAGES' });
      for (const key of ['employeeId', 'customerCode', 'beatCode'] as const) {
        const e = next[key];
        for (const i of autoNumberIssues({ fields: [{ key: 'code', type: 'text' }] } as unknown as FormSchema, {
          field: 'code',
          pattern: e.pattern,
          prefix: e.prefix ?? undefined,
          reset: e.reset,
        }))
          issues.push({ ...i, path: i.path.replace('autoNumber', key) });
      }
      if (issues.length) throw invalid('Invalid settings', issues);
      const data = {
        ...next,
        privacyText: next.privacyText as Prisma.InputJsonValue,
        planning: next.planning as Prisma.InputJsonValue,
        employeeId: next.employeeId as Prisma.InputJsonValue,
        customerCode: next.customerCode as Prisma.InputJsonValue,
        beatCode: next.beatCode as Prisma.InputJsonValue,
        geo: next.geo as Prisma.InputJsonValue,
        updatedBy: auth.userId,
        updatedAt: new Date(),
      };
      await tx.orgSettings.upsert({
        where: { tenantId: auth.tenantId },
        create: { tenantId: auth.tenantId, ...data },
        update: { ...data, version: { increment: 1 } },
      });
      const after = await this.settingsOf(tx, auth.tenantId);
      await this.changed(tx, auth, 'org.settings_updated', 'org_settings', null, before, after, input.reason);
      return after;
    });
  }

  // ───────────────────────────── calendars ─────────────────────────────

  private async calendarView(tx: Tx, c: Calendar, today: IsoDay) {
    const [shifts, offs, overrides] = await Promise.all([
      tx.shift.findMany({
        where: { calendarId: c.id, deletedAt: null },
        orderBy: [{ startTime: 'asc' }, { code: 'asc' }],
      }),
      // the set in force today (past and future sets are history, review M13)
      tx.weeklyOff.findMany({
        where: {
          calendarId: c.id,
          effectiveFrom: { lte: dayToDate(today) },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(today) } }],
        },
        orderBy: { weekday: 'asc' },
      }),
      tx.employeeCalendar.count({
        where: {
          calendarId: c.id,
          effectiveFrom: { lte: dayToDate(today) },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(today) } }],
        },
      }),
    ]);
    return {
      id: c.id,
      code: c.code,
      name: c.name,
      labels: obj(c.labels),
      isDefault: c.isDefault,
      active: c.active,
      version: c.version,
      shifts: shifts.map(shiftView),
      weeklyOffs: offs.map((o) => ({ weekday: o.weekday, weeks: o.weeks, halfDay: o.halfDay })),
      employeeOverrides: overrides,
      updatedAt: c.updatedAt.toISOString(),
    };
  }

  private async today(tx: Tx, tenantId: string): Promise<IsoDay> {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    return todayIn(t.timezone);
  }

  private async requireCalendar(tx: Tx, id: string): Promise<Calendar> {
    const c = await tx.calendar.findFirst({ where: { id, deletedAt: null } });
    if (!c) throw notFound('Calendar');
    return c;
  }

  async calendars(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const today = await this.today(tx, auth.tenantId);
      const rows = await tx.calendar.findMany({
        where: { deletedAt: null },
        orderBy: [{ isDefault: 'desc' }, { code: 'asc' }],
      });
      const out = [];
      for (const c of rows) out.push(await this.calendarView(tx, c, today));
      return out;
    });
  }

  async calendar(auth: AuthContext, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) =>
      this.calendarView(tx, await this.requireCalendar(tx, id), await this.today(tx, auth.tenantId)),
    );
  }

  async createCalendar(auth: AuthContext, input: In<typeof CalendarCreateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      if (await tx.calendar.findFirst({ where: { code: input.code, deletedAt: null } }))
        throw new AppError('DUPLICATE', 'A calendar with this code exists', { field: 'code' });
      const hasDefault = await tx.calendar.count({ where: { isDefault: true, deletedAt: null } });
      const makeDefault = input.isDefault === true || hasDefault === 0;
      if (makeDefault) await this.clearDefault(tx);
      const today0 = await this.today(tx, auth.tenantId);
      let c: Calendar;
      try {
        c = await tx.calendar.create({
          data: {
            tenantId: auth.tenantId,
            code: input.code,
            name: input.name,
            labels: input.labels ?? {},
            isDefault: makeDefault,
            createdBy: auth.userId,
          },
        });
      } catch (e) {
        if (isUniqueViolation(e))
          throw new AppError('DUPLICATE', 'A calendar with this code exists', { field: 'code' });
        throw e;
      }
      if (makeDefault) await this.defaultFrom(tx, auth, c.id, hasDefault === 0 ? '1900-01-01' : today0);
      for (const w of input.weeklyOffs ?? [])
        await tx.weeklyOff.create({
          data: { tenantId: auth.tenantId, calendarId: c.id, weekday: w.weekday, weeks: w.weeks, halfDay: w.halfDay },
        });
      const view = await this.calendarView(tx, c, today0);
      await this.changed(tx, auth, 'calendar.created', 'calendar', c.id, null, view, input.reason);
      return view;
    });
  }

  /** Records that `calendarId` is the default from `day` on (review M13: past days keep the previous default). */
  private async defaultFrom(tx: Tx, auth: AuthContext, calendarId: string, day: IsoDay) {
    await tx.$executeRaw`
      INSERT INTO default_calendar_periods (id, tenant_id, calendar_id, effective_from, created_by)
      VALUES (gen_random_uuid(), ${auth.tenantId}::uuid, ${calendarId}::uuid, ${day}::date, ${auth.userId}::uuid)
      ON CONFLICT (tenant_id, effective_from) DO UPDATE SET calendar_id = EXCLUDED.calendar_id,
             created_by = EXCLUDED.created_by, created_at = now()`;
  }

  private async clearDefault(tx: Tx) {
    await tx.calendar.updateMany({
      where: { isDefault: true, deletedAt: null },
      data: { isDefault: false, version: { increment: 1 }, updatedAt: new Date() },
    });
  }

  async updateCalendar(auth: AuthContext, id: string, input: In<typeof CalendarUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.requireCalendar(tx, id);
      if (c.version !== input.version) throw conflict('calendar', c.version);
      if (input.active === false && (c.isDefault || input.isDefault))
        throw new AppError('CONFLICT', 'The default calendar cannot be deactivated', { reason: 'DEFAULT_CALENDAR' });
      const today = await this.today(tx, auth.tenantId);
      if (input.isDefault && !c.isDefault) {
        await this.clearDefault(tx);
        await this.defaultFrom(tx, auth, id, today);
      }
      const before = await this.calendarView(tx, c, today);
      const u = await tx.calendar.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.labels !== undefined ? { labels: input.labels } : {}),
          ...(input.isDefault ? { isDefault: true, active: true } : {}),
          ...(input.active !== undefined ? { active: input.active } : {}),
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      const after = await this.calendarView(tx, u, today);
      await this.changed(tx, auth, 'calendar.updated', 'calendar', id, before, after, input.reason);
      return after;
    });
  }

  async deleteCalendar(auth: AuthContext, id: string, input: In<typeof VersionedReasonBody>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.requireCalendar(tx, id);
      if (c.version !== input.version) throw conflict('calendar', c.version);
      if (c.isDefault)
        throw new AppError('CONFLICT', 'The default calendar cannot be deleted', { reason: 'DEFAULT_CALENDAR' });
      const today = await this.today(tx, auth.tenantId);
      const inUse = await tx.employeeCalendar.count({
        where: { calendarId: id, OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(today) } }] },
      });
      if (inUse)
        throw new AppError('CONFLICT', 'Employees use this calendar (today or later)', {
          reason: 'CALENDAR_IN_USE',
          employees: inUse,
        });
      const now = new Date();
      await tx.calendar.update({ where: { id }, data: { deletedAt: now, updatedAt: now, version: { increment: 1 } } });
      await tx.shift.updateMany({
        where: { calendarId: id, deletedAt: null },
        data: { deletedAt: now, updatedAt: now },
      });
      await this.changed(
        tx,
        auth,
        'calendar.deleted',
        'calendar',
        id,
        { code: c.code, name: c.name },
        null,
        input.reason,
      );
      return { id, deleted: true };
    });
  }

  async putWeeklyOffs(auth: AuthContext, id: string, input: In<typeof WeeklyOffsPutRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.requireCalendar(tx, id);
      if (c.version !== input.version) throw conflict('calendar', c.version);
      const today = await this.today(tx, auth.tenantId);
      const before = await this.calendarView(tx, c, today);
      // Review M13: the new set applies from `effectiveFrom` (default today, never in the past); the rules in force
      // before it end the day before, so past days keep their answer. Sets starting on / after that day are replaced.
      const from = input.effectiveFrom ?? today;
      if (from < today)
        throw invalid('Weekly offs cannot change in the past', [{ path: 'effectiveFrom', code: 'IN_PAST' }]);
      await tx.weeklyOff.deleteMany({ where: { calendarId: id, effectiveFrom: { gte: dayToDate(from) } } });
      await tx.weeklyOff.updateMany({
        where: { calendarId: id, OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(from) } }] },
        data: { effectiveTo: dayToDate(addDays(from, -1)) },
      });
      for (const w of input.items)
        await tx.weeklyOff.create({
          data: {
            tenantId: auth.tenantId,
            calendarId: id,
            weekday: w.weekday,
            weeks: [...new Set(w.weeks)].sort(),
            halfDay: w.halfDay,
            effectiveFrom: dayToDate(from),
          },
        });
      const u = await tx.calendar.update({
        where: { id },
        data: { version: { increment: 1 }, updatedAt: new Date() },
      });
      const after = await this.calendarView(tx, u, today);
      await this.changed(
        tx,
        auth,
        'calendar.weekly_offs_updated',
        'calendar',
        id,
        before.weeklyOffs,
        after.weeklyOffs,
        input.reason,
      );
      return after;
    });
  }

  // ───────────────────────────── shifts ─────────────────────────────

  private async requireShift(tx: Tx, calendarId: string, id: string): Promise<Shift> {
    const s = await tx.shift.findFirst({ where: { id, calendarId, deletedAt: null } });
    if (!s) throw notFound('Shift');
    return s;
  }

  private async touchCalendar(tx: Tx, id: string) {
    await tx.calendar.update({ where: { id }, data: { updatedAt: new Date() } });
  }

  async createShift(auth: AuthContext, calendarId: string, input: In<typeof ShiftCreateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.requireCalendar(tx, calendarId);
      if (await tx.shift.findFirst({ where: { calendarId, code: input.code, deletedAt: null } }))
        throw new AppError('DUPLICATE', 'A shift with this code exists in the calendar', { field: 'code' });
      this.checkBreak(input.startTime, input.endTime, input.breakMinutes ?? 0);
      const first = (await tx.shift.count({ where: { calendarId, deletedAt: null } })) === 0;
      const makeDefault = input.isDefault === true || first;
      if (makeDefault)
        await tx.shift.updateMany({ where: { calendarId, isDefault: true }, data: { isDefault: false } });
      const s = await tx.shift.create({
        data: {
          tenantId: auth.tenantId,
          calendarId,
          code: input.code,
          name: input.name,
          labels: input.labels ?? {},
          startTime: input.startTime,
          endTime: input.endTime,
          graceMinutes: input.graceMinutes ?? 0,
          breakMinutes: input.breakMinutes ?? 0,
          isDefault: makeDefault,
        },
      });
      await this.touchCalendar(tx, calendarId);
      await this.changed(tx, auth, 'shift.created', 'shift', s.id, null, shiftView(s), input.reason);
      return shiftView(s);
    });
  }

  private checkBreak(start: string, end: string, breakMinutes: number) {
    if (breakMinutes >= shiftMinutes(start, end))
      throw invalid('The break is longer than the shift', [
        { path: 'breakMinutes', code: 'TOO_LONG', params: { max: shiftMinutes(start, end) - 1 } },
      ]);
  }

  async updateShift(auth: AuthContext, calendarId: string, id: string, input: In<typeof ShiftUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const s = await this.requireShift(tx, calendarId, id);
      if (s.version !== input.version) throw conflict('shift', s.version);
      if (input.active === false && s.isDefault)
        throw new AppError('CONFLICT', 'The default shift cannot be deactivated', { reason: 'DEFAULT_SHIFT' });
      const start = input.startTime ?? s.startTime;
      const end = input.endTime ?? s.endTime;
      if (start === end) throw invalid('Invalid shift', [{ path: 'endTime', code: 'SAME_AS_START' }]);
      this.checkBreak(start, end, input.breakMinutes ?? s.breakMinutes);
      if (input.isDefault && !s.isDefault)
        await tx.shift.updateMany({ where: { calendarId, isDefault: true }, data: { isDefault: false } });
      const u = await tx.shift.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.labels !== undefined ? { labels: input.labels } : {}),
          startTime: start,
          endTime: end,
          ...(input.graceMinutes !== undefined ? { graceMinutes: input.graceMinutes } : {}),
          ...(input.breakMinutes !== undefined ? { breakMinutes: input.breakMinutes } : {}),
          ...(input.isDefault ? { isDefault: true, active: true } : {}),
          ...(input.active !== undefined ? { active: input.active } : {}),
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      await this.touchCalendar(tx, calendarId);
      await this.changed(tx, auth, 'shift.updated', 'shift', id, shiftView(s), shiftView(u), input.reason);
      return shiftView(u);
    });
  }

  async deleteShift(auth: AuthContext, calendarId: string, id: string, input: In<typeof VersionedReasonBody>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const s = await this.requireShift(tx, calendarId, id);
      if (s.version !== input.version) throw conflict('shift', s.version);
      if (s.isDefault)
        throw new AppError('CONFLICT', 'The default shift cannot be deleted; make another shift the default first', {
          reason: 'DEFAULT_SHIFT',
        });
      const now = new Date();
      await tx.shift.update({ where: { id }, data: { deletedAt: now, updatedAt: now, version: { increment: 1 } } });
      await this.touchCalendar(tx, calendarId);
      await this.changed(tx, auth, 'shift.deleted', 'shift', id, shiftView(s), null, input.reason);
      return { id, deleted: true };
    });
  }

  // ───────────────────────────── holidays ─────────────────────────────

  private async holidayViews(tx: Tx, rows: Holiday[]) {
    const nodeIds = [...new Set(rows.map((r) => r.territoryNodeId).filter((x): x is string => !!x))];
    const nodes = nodeIds.length
      ? await tx.hierarchyNode.findMany({ where: { id: { in: nodeIds } }, select: { id: true, name: true } })
      : [];
    const names = new Map(nodes.map((n) => [n.id, n.name]));
    return rows.map((h) => ({
      ...holidayView(h),
      territoryNodeName: h.territoryNodeId ? (names.get(h.territoryNodeId) ?? null) : null,
    }));
  }

  async holidays(auth: AuthContext, q: In<typeof HolidaysQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const today = await this.today(tx, auth.tenantId);
      const from = q.from ?? `${today.slice(0, 4)}-01-01`;
      const to = q.to ?? `${today.slice(0, 4)}-12-31`;
      if (daysBetween(from, to) > 3 * 366 || to < from)
        throw invalid('Invalid range', [{ path: 'to', code: 'RANGE', params: { maxDays: 3 * 366 } }]);
      const rows = await tx.holiday.findMany({
        where: {
          deletedAt: null,
          date: { gte: dayToDate(from), lte: dayToDate(to) },
          ...(q.calendarId ? { OR: [{ calendarId: q.calendarId }, { calendarId: null }] } : {}),
          ...(q.territoryNodeId ? { territoryNodeId: q.territoryNodeId } : {}),
          ...(q.typeCode ? { typeCode: q.typeCode } : {}),
        },
        orderBy: [{ date: 'asc' }, { name: 'asc' }],
        take: 2000,
      });
      return this.holidayViews(tx, rows);
    });
  }

  /** Validation shared by the API and the holiday import: master type, calendar, territory node. */
  async holidayIssues(
    tx: Tx,
    h: { typeCode?: string; calendarId?: string | null; territoryNodeId?: string | null },
    types?: Set<string>,
  ): Promise<FieldIssue[]> {
    const issues: FieldIssue[] = [];
    if (h.typeCode !== undefined) {
      const allowed = types ?? new Set((await this.masters.activeCodes(tx, 'holiday_type')) ?? []);
      if (!allowed.has(h.typeCode))
        issues.push({ path: 'typeCode', code: 'NOT_IN_LIST', params: { list: 'holiday_type' } });
    }
    if (h.calendarId && !(await tx.calendar.findFirst({ where: { id: h.calendarId, deletedAt: null } })))
      issues.push({ path: 'calendarId', code: 'NOT_FOUND' });
    if (
      h.territoryNodeId &&
      !(await tx.hierarchyNode.findFirst({
        where: { id: h.territoryNodeId, treeKey: TERRITORY_TREE, deletedAt: null },
      }))
    )
      issues.push({ path: 'territoryNodeId', code: 'NOT_FOUND' });
    return issues;
  }

  private async sameDayClash(
    tx: Tx,
    h: { date: string; name: string; calendarId: string | null; territoryNodeId: string | null },
    exceptId?: string,
  ) {
    const clash = await tx.holiday.findFirst({
      where: {
        deletedAt: null,
        date: dayToDate(h.date),
        calendarId: h.calendarId,
        territoryNodeId: h.territoryNodeId,
        name: { equals: h.name, mode: 'insensitive' },
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { id: true },
    });
    if (clash)
      throw new AppError('DUPLICATE', 'This holiday already exists on that date', {
        field: 'date',
        existingId: clash.id,
      });
  }

  async createHoliday(auth: AuthContext, input: In<typeof HolidayCreateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const issues = await this.holidayIssues(tx, input);
      if (issues.length) throw invalid('Invalid holiday', issues);
      const key = {
        date: input.date,
        name: input.name,
        calendarId: input.calendarId ?? null,
        territoryNodeId: input.territoryNodeId ?? null,
      };
      await this.sameDayClash(tx, key);
      const h = await tx.holiday.create({
        data: {
          tenantId: auth.tenantId,
          date: dayToDate(input.date),
          name: input.name,
          labels: input.labels ?? {},
          typeCode: input.typeCode,
          optional: input.optional ?? false,
          calendarId: key.calendarId,
          territoryNodeId: key.territoryNodeId,
          createdBy: auth.userId,
        },
      });
      const [view] = await this.holidayViews(tx, [h]);
      await this.changed(tx, auth, 'holiday.created', 'holiday', h.id, null, view, input.reason);
      return view!;
    });
  }

  async updateHoliday(auth: AuthContext, id: string, input: In<typeof HolidayUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const h = await tx.holiday.findFirst({ where: { id, deletedAt: null } });
      if (!h) throw notFound('Holiday');
      if (h.version !== input.version) throw conflict('holiday', h.version);
      // an old date outside the year range may come back unchanged; a changed one must be in range
      assertChangedDatesInRange([{ path: 'date', next: input.date, stored: h.date }]);
      const issues = await this.holidayIssues(tx, input);
      if (issues.length) throw invalid('Invalid holiday', issues);
      const next = {
        date: input.date ?? dateToDay(h.date),
        name: input.name ?? h.name,
        calendarId: input.calendarId === undefined ? h.calendarId : input.calendarId,
        territoryNodeId: input.territoryNodeId === undefined ? h.territoryNodeId : input.territoryNodeId,
      };
      await this.sameDayClash(tx, next, id);
      const u = await tx.holiday.update({
        where: { id },
        data: {
          date: dayToDate(next.date),
          name: next.name,
          calendarId: next.calendarId,
          territoryNodeId: next.territoryNodeId,
          ...(input.labels !== undefined ? { labels: input.labels } : {}),
          ...(input.typeCode !== undefined ? { typeCode: input.typeCode } : {}),
          ...(input.optional !== undefined ? { optional: input.optional } : {}),
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      const [before, after] = await this.holidayViews(tx, [h, u]);
      await this.changed(tx, auth, 'holiday.updated', 'holiday', id, before, after, input.reason);
      return after!;
    });
  }

  async deleteHoliday(auth: AuthContext, id: string, input: In<typeof VersionedReasonBody>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const h = await tx.holiday.findFirst({ where: { id, deletedAt: null } });
      if (!h) throw notFound('Holiday');
      if (h.version !== input.version) throw conflict('holiday', h.version);
      const now = new Date();
      await tx.holiday.update({ where: { id }, data: { deletedAt: now, updatedAt: now, version: { increment: 1 } } });
      await this.changed(tx, auth, 'holiday.deleted', 'holiday', id, holidayView(h), null, input.reason);
      return { id, deleted: true };
    });
  }

  // ───────────────────────────── working-day resolution ─────────────────────────────

  /** Territory nodes whose holidays apply at `nodeId` (the node and its ancestors). */
  private async ancestorsOf(tx: Tx, nodeId: string | null): Promise<string[]> {
    if (!nodeId) return [];
    const rows = await tx.hierarchyClosure.findMany({ where: { descendantId: nodeId }, select: { ancestorId: true } });
    return rows.map((r) => r.ancestorId);
  }

  /** Holidays of a calendar between two days, applying at a territory node (null node = organization-wide only). */
  async holidaysFor(tx: Tx, calendarId: string | null, from: IsoDay, to: IsoDay, nodeId: string | null) {
    const nodes = await this.ancestorsOf(tx, nodeId);
    return tx.holiday.findMany({
      where: {
        deletedAt: null,
        date: { gte: dayToDate(from), lte: dayToDate(to) },
        OR: [{ calendarId: null }, ...(calendarId ? [{ calendarId }] : [])],
        AND: [{ OR: [{ territoryNodeId: null }, ...(nodes.length ? [{ territoryNodeId: { in: nodes } }] : [])] }],
      },
      orderBy: [{ date: 'asc' }, { name: 'asc' }],
    });
  }

  async days(auth: AuthContext, calendarId: string, q: In<typeof CalendarDaysQuery>) {
    if (q.to < q.from || daysBetween(q.from, q.to) > 366)
      throw invalid('Invalid range', [{ path: 'to', code: 'RANGE', params: { maxDays: 366 } }]);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.requireCalendar(tx, calendarId);
      const offs = await tx.weeklyOff.findMany({ where: { calendarId } });
      const hol = await this.holidaysFor(tx, calendarId, q.from, q.to, q.territoryNodeId ?? null);
      const byDay = new Map<string, Holiday[]>();
      for (const h of hol) {
        const d = dateToDay(h.date);
        const l = byDay.get(d);
        if (l) l.push(h);
        else byDay.set(d, [h]);
      }
      const out = [];
      for (let d = q.from; d <= q.to; d = addDays(d, 1)) {
        const off = weeklyOffOn(offs, d);
        const hs = byDay.get(d) ?? [];
        out.push({
          date: d,
          weekday: isoWeekday(d),
          // An optional holiday is a working day unless the employee takes it (leave rules, Phase 10).
          working: off !== 'FULL' && !hs.some((h) => !h.optional),
          weeklyOff: off,
          holidays: hs.map((h) => ({
            id: h.id,
            name: h.name,
            labels: obj(h.labels),
            typeCode: h.typeCode,
            optional: h.optional,
          })),
        });
      }
      return out;
    });
  }

  // ───────────────────────────── employee calendars ─────────────────────────────

  /** Calendar of `userId` on `day`: the override valid that day, else the organization default. */
  async calendarFor(
    tx: Tx,
    userId: string,
    day: IsoDay,
  ): Promise<{ calendar: Calendar; source: 'OVERRIDE' | 'DEFAULT' } | null> {
    const o = await tx.employeeCalendar.findFirst({
      where: {
        userId,
        effectiveFrom: { lte: dayToDate(day) },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(day) } }],
      },
      orderBy: { effectiveFrom: 'desc' },
    });
    if (o) {
      const c = await tx.calendar.findFirst({ where: { id: o.calendarId, deletedAt: null } });
      if (c) return { calendar: c, source: 'OVERRIDE' };
    }
    // Review M13: the default in force on `day` (history), else the current default
    const [p] = await tx.$queryRaw<{ calendar_id: string }[]>`
      SELECT p.calendar_id::text FROM default_calendar_periods p JOIN calendars c ON c.id = p.calendar_id
       WHERE p.effective_from <= ${day}::date AND c.deleted_at IS NULL
       ORDER BY p.effective_from DESC LIMIT 1`;
    const d = p
      ? await tx.calendar.findFirst({ where: { id: p.calendar_id, deletedAt: null } })
      : await tx.calendar.findFirst({ where: { isDefault: true, deletedAt: null } });
    return d ? { calendar: d, source: 'DEFAULT' } : null;
  }

  private async assertUser(tx: Tx, auth: AuthContext, userId: string, keys: readonly string[]) {
    const u = await tx.user.findFirst({ where: { id: userId }, select: { id: true } });
    if (!u) throw notFound('Employee');
    await this.scope.assertVisible(tx, this.scope.visible(auth, keys, 'any'), userId, 'Employee');
  }

  private async employeeCalendarView(tx: Tx, userId: string, today: IsoDay) {
    const rows = await tx.employeeCalendar.findMany({ where: { userId }, orderBy: { effectiveFrom: 'desc' } });
    const cals = rows.length
      ? await tx.calendar.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.calendarId))] } } })
      : [];
    const byId = new Map(cals.map((c) => [c.id, c]));
    const cur = await this.calendarFor(tx, userId, today);
    return {
      userId,
      current: cur
        ? { calendarId: cur.calendar.id, code: cur.calendar.code, name: cur.calendar.name, source: cur.source }
        : null,
      history: rows.map((r) => ({
        id: r.id,
        calendarId: r.calendarId,
        calendarCode: byId.get(r.calendarId)?.code ?? '',
        calendarName: byId.get(r.calendarId)?.name ?? '',
        effectiveFrom: dateToDay(r.effectiveFrom),
        effectiveTo: r.effectiveTo ? dateToDay(r.effectiveTo) : null,
      })),
    };
  }

  async employeeCalendar(auth: AuthContext, userId: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.assertUser(tx, auth, userId, [PERM.employeeView, PERM.calendarView, PERM.calendarManage]);
      return this.employeeCalendarView(tx, userId, await this.today(tx, auth.tenantId));
    });
  }

  /**
   * Effective-dated override: rows starting on / after `effectiveFrom` are replaced, the row in force the day before
   * is closed the day before. `calendarId: null` = back to the default calendar from that day. Past days are history:
   * effectiveFrom must be today or later.
   */
  async putEmployeeCalendar(auth: AuthContext, userId: string, input: In<typeof EmployeeCalendarPutRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.assertUser(tx, auth, userId, [PERM.calendarManage]);
      const today = await this.today(tx, auth.tenantId);
      if (input.effectiveFrom < today)
        throw invalid('Past days cannot be changed', [{ path: 'effectiveFrom', code: 'IN_PAST', params: { today } }]);
      if (input.calendarId) {
        const c = await tx.calendar.findFirst({ where: { id: input.calendarId, deletedAt: null, active: true } });
        if (!c) throw invalid('Unknown calendar', [{ path: 'calendarId', code: 'NOT_FOUND' }]);
      }
      return this.setEmployeeCalendarIn(tx, auth, userId, input.calendarId, input.effectiveFrom, input.reason, today);
    });
  }

  /** In-transaction form (employee create / import / transfer). */
  async setEmployeeCalendarIn(
    tx: Tx,
    auth: AuthContext,
    userId: string,
    calendarId: string | null,
    from: IsoDay,
    reason: string,
    today?: IsoDay,
  ) {
    const day = today ?? (await this.today(tx, auth.tenantId));
    const before = await this.employeeCalendarView(tx, userId, day);
    await tx.employeeCalendar.deleteMany({ where: { userId, effectiveFrom: { gte: dayToDate(from) } } });
    await tx.employeeCalendar.updateMany({
      where: { userId, OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(from) } }] },
      data: { effectiveTo: dayToDate(addDays(from, -1)) },
    });
    if (calendarId)
      await tx.employeeCalendar.create({
        data: { tenantId: auth.tenantId, userId, calendarId, effectiveFrom: dayToDate(from), createdBy: auth.userId },
      });
    const after = await this.employeeCalendarView(tx, userId, day);
    await this.changed(tx, auth, 'employee.calendar_changed', 'user', userId, before.history, after.history, reason);
    return after;
  }

  // ───────────────────────────── mobile bootstrap ─────────────────────────────

  /** Offline organization setup of a user (PHASE7_CONTRACT §1): settings, the calendar today, holidays ±1 year. */
  async bootstrapFor(tx: Tx, tenantId: string, userId: string, today: IsoDay): Promise<BootstrapOrgSetup> {
    const s = await this.settingsOf(tx, tenantId);
    const cur = await this.calendarFor(tx, userId, today);
    const node = await tx.nodeUserAssignment.findFirst({
      where: {
        userId,
        treeKey: TERRITORY_TREE,
        isPrimary: true,
        effectiveFrom: { lte: dayToDate(today) },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(today) } }],
      },
      select: { nodeId: true },
    });
    const view = cur ? await this.calendarView(tx, cur.calendar, today) : null;
    const hol = await this.holidaysFor(
      tx,
      cur?.calendar.id ?? null,
      addDays(today, -366),
      addDays(today, 366),
      node?.nodeId ?? null,
    );
    return {
      orgSettings: {
        timezone: s.timezone,
        languages: s.languages,
        defaultLanguage: s.defaultLanguage,
        currency: s.currency,
        dateFormat: s.dateFormat,
        timeFormat: s.timeFormat,
        distanceUnit: s.distanceUnit,
        weekStart: s.weekStart,
        workingDays: s.workingDays,
        privacyText: s.privacyText,
      },
      calendar: view
        ? {
            id: view.id,
            code: view.code,
            name: view.name,
            labels: view.labels,
            shifts: view.shifts.filter((x) => x.active),
            weeklyOffs: view.weeklyOffs,
            holidays: hol.map((h) => ({
              id: h.id,
              date: dateToDay(h.date),
              name: h.name,
              labels: obj(h.labels),
              typeCode: h.typeCode,
              optional: h.optional,
            })),
          }
        : null,
    };
  }

  // ───────────────────────────── helpers ─────────────────────────────

  async changed(
    tx: Tx,
    auth: AuthContext,
    action: string,
    entity: string,
    entityId: string | null,
    before: unknown,
    after: unknown,
    reason: string,
  ) {
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action,
      entity,
      entityId,
      before,
      after,
      reason,
    });
    await this.config.bump(tx, auth.tenantId, {
      changeType: action,
      reason,
      actor: { type: 'TENANT_USER', id: auth.userId },
    });
  }
}

export function shiftView(s: Shift) {
  return {
    id: s.id,
    calendarId: s.calendarId,
    code: s.code,
    name: s.name,
    labels: obj(s.labels),
    startTime: s.startTime,
    endTime: s.endTime,
    graceMinutes: s.graceMinutes,
    breakMinutes: s.breakMinutes,
    isDefault: s.isDefault,
    active: s.active,
    version: s.version,
  };
}

export function holidayView(h: Holiday) {
  return {
    id: h.id,
    calendarId: h.calendarId,
    territoryNodeId: h.territoryNodeId,
    territoryNodeName: null as string | null,
    date: dateToDay(h.date),
    name: h.name,
    labels: obj(h.labels),
    typeCode: h.typeCode,
    optional: h.optional,
    version: h.version,
  };
}
