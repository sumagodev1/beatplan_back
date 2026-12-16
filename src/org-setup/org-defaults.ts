import type { Prisma } from '../generated/prisma/client.js';
import type { TemplateBundle } from '../contracts/tenants.js';

/**
 * Organization setup defaults (PHASE7_CONTRACT §1): settings, the default calendar with its shift and weekly offs.
 * Seed data (re-exported by prisma/seed-org.ts): copied into every new organization through the STANDARD template
 * bundle (`orgSetup`) and back-filled by migration 20261227100000 for existing organizations. Organizations change
 * everything on the settings screens; the service fills fields missing from a stored row from ORG_SETTINGS_DEFAULTS.
 */
type L3 = { en: string; hi: string; mr: string };
const L = (en: string, hi: string, mr: string): L3 => ({ en, hi, mr });

export const ORG_SETTINGS_DEFAULTS = {
  languages: ['en', 'hi', 'mr'],
  defaultLanguage: 'en',
  currency: 'INR',
  dateFormat: 'DD/MM/YYYY',
  timeFormat: 'HH:mm',
  distanceUnit: 'KM',
  weekStart: 1,
  workingDays: [1, 2, 3, 4, 5, 6],
  privacyText: {},
  planning: { daysAhead: 7, lockTime: '09:00', sameDayChange: 'APPROVAL' },
  employeeId: { enabled: true, pattern: '{PREFIX}-{SEQ:4}', prefix: 'EMP', reset: 'NEVER' },
  customerCode: { enabled: true, pattern: '{PREFIX}-{SEQ:5}', prefix: 'CUS', reset: 'NEVER' },
  beatCode: { enabled: true, pattern: '{PREFIX}-{SEQ:4}', prefix: 'BEAT', reset: 'NEVER' },
  geo: { maxVertices: 2000 },
} as const;

export const ORG_SETUP_DEFAULTS = {
  settings: ORG_SETTINGS_DEFAULTS,
  calendars: [
    {
      code: 'GENERAL',
      name: 'General calendar',
      labels: L('General calendar', 'सामान्य कैलेंडर', 'सामान्य दिनदर्शिका'),
      isDefault: true,
      shifts: [
        {
          code: 'GENERAL',
          name: 'General shift',
          labels: L('General shift', 'सामान्य शिफ्ट', 'सामान्य शिफ्ट'),
          startTime: '09:30',
          endTime: '18:30',
          graceMinutes: 15,
          breakMinutes: 60,
          isDefault: true,
        },
      ],
      // Sunday off every week
      weeklyOffs: [{ weekday: 7, weeks: [] as number[], halfDay: false }],
    },
  ],
};
export type OrgSetupBundle = typeof ORG_SETUP_DEFAULTS;

type OrgSetupInput = NonNullable<TemplateBundle['orgSetup']>;
/** Minimal client surface (a tenant transaction or the seed's owner client). */
type Db = Pick<Prisma.TransactionClient, 'orgSettings' | 'calendar' | 'shift' | 'weeklyOff' | 'defaultCalendarPeriod'>;

/** Creates the organization's settings row and calendars (new organization / seed). Idempotent per calendar code. */
export async function applyOrgSetup(db: Db, tenantId: string, input: OrgSetupInput | undefined): Promise<void> {
  // A template without `orgSetup` (older bundle) still gets the Sumago defaults: every organization has a calendar.
  const setup = input ?? ORG_SETUP_DEFAULTS;
  const s = { ...ORG_SETTINGS_DEFAULTS, ...(setup?.settings ?? {}) } as Record<string, unknown>;
  await db.orgSettings.upsert({
    where: { tenantId },
    update: {},
    create: {
      tenantId,
      languages: s.languages as string[],
      defaultLanguage: s.defaultLanguage as string,
      currency: s.currency as string,
      dateFormat: s.dateFormat as string,
      timeFormat: s.timeFormat as string,
      distanceUnit: s.distanceUnit as string,
      weekStart: s.weekStart as number,
      workingDays: s.workingDays as number[],
      privacyText: s.privacyText as Prisma.InputJsonValue,
      planning: s.planning as Prisma.InputJsonValue,
      employeeId: s.employeeId as Prisma.InputJsonValue,
      customerCode: s.customerCode as Prisma.InputJsonValue,
      beatCode: s.beatCode as Prisma.InputJsonValue,
      geo: s.geo as Prisma.InputJsonValue,
    },
  });
  for (const c of setup?.calendars ?? []) {
    const existing = await db.calendar.findFirst({ where: { tenantId, code: c.code, deletedAt: null } });
    if (existing) continue;
    const cal = await db.calendar.create({
      data: { tenantId, code: c.code, name: c.name, labels: c.labels ?? {}, isDefault: c.isDefault ?? false },
    });
    if (c.isDefault)
      await db.defaultCalendarPeriod.upsert({
        where: { tenantId_effectiveFrom: { tenantId, effectiveFrom: new Date('1900-01-01T00:00:00Z') } },
        update: {},
        create: { tenantId, calendarId: cal.id, effectiveFrom: new Date('1900-01-01T00:00:00Z') },
      });
    for (const sh of c.shifts ?? []) {
      await db.shift.create({
        data: {
          tenantId,
          calendarId: cal.id,
          code: sh.code,
          name: sh.name,
          labels: sh.labels ?? {},
          startTime: sh.startTime,
          endTime: sh.endTime,
          graceMinutes: sh.graceMinutes ?? 0,
          breakMinutes: sh.breakMinutes ?? 0,
          isDefault: sh.isDefault ?? false,
        },
      });
    }
    for (const w of c.weeklyOffs ?? []) {
      await db.weeklyOff.create({
        data: { tenantId, calendarId: cal.id, weekday: w.weekday, weeks: w.weeks ?? [], halfDay: w.halfDay ?? false },
      });
    }
  }
}
