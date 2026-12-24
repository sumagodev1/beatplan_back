import { z } from 'zod';
import { IsoDate, LanguageLabels, StoredIsoDate } from './common.js';

/**
 * PHASE7_CONTRACT §1 / §11.1 — organization settings, calendars, shifts, weekly offs, holidays, employee calendars.
 * Every write carries `reason` (audited) and bumps config_version; versioned rows carry `version` (409 VERSION_CONFLICT).
 */
const Reason = z.string().trim().min(1).max(500);
const Code = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/, 'letters, digits, _ . -; up to 64 characters');
const Name = z.string().trim().min(1).max(120);
/** 24-hour time HH:MM */
export const TimeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:MM (24-hour)');
const Weekday = z.number().int().min(1).max(7);
const Version = z.number().int().min(1);

export const PlanningSettings = z
  .object({
    /** How many days ahead a plan may be made (Phase 8 enforces) */
    daysAhead: z.number().int().min(1).max(90),
    /** Plan lock time (organization timezone) */
    lockTime: TimeOfDay,
    /** Same-day change rule */
    sameDayChange: z.enum(['ALLOWED', 'APPROVAL', 'BLOCKED']),
  })
  .meta({ id: 'PlanningSettings' });

export const EmployeeIdSettings = z
  .object({
    /** Generate the employee code when it is left empty (create / import) */
    enabled: z.boolean(),
    /** Tokens as entity auto-numbering: {PREFIX} {YYYY} {YY} {MM} {DD} {SEQ:n} — {SEQ:n} required */
    pattern: z.string().trim().min(1).max(64),
    prefix: z.string().trim().max(16).nullable(),
    /** Counter reset (as entity auto-numbering) */
    reset: z.enum(['NEVER', 'YEARLY', 'MONTHLY']),
  })
  .meta({ id: 'EmployeeIdSettings' });

export const GeoSettings = z.object({ maxVertices: z.number().int().min(4).max(5000) }).meta({ id: 'GeoSettings' });

export const OrgSettings = z
  .object({
    /** Organization timezone (read-only here; changed on the organization profile) */
    timezone: z.string(),
    languages: z.array(z.enum(['en', 'hi', 'mr'])),
    defaultLanguage: z.enum(['en', 'hi', 'mr']),
    currency: z.string(),
    dateFormat: z.string(),
    timeFormat: z.string(),
    distanceUnit: z.enum(['KM', 'MI']),
    /** ISO weekday 1 = Monday … 7 = Sunday */
    weekStart: Weekday,
    workingDays: z.array(Weekday),
    privacyText: LanguageLabels,
    planning: PlanningSettings,
    employeeId: EmployeeIdSettings,
    /** Customer codes generated when left empty (create / mobile / import); same tokens */
    customerCode: EmployeeIdSettings,
    /** Review fix M15 (§11.8): beat codes generated when left empty (create / import); same tokens */
    beatCode: EmployeeIdSettings,
    geo: GeoSettings,
    version: z.number().int(),
    updatedAt: z.string().nullable(),
  })
  .meta({ id: 'OrgSettings' });
export type OrgSettings = z.infer<typeof OrgSettings>;

/** GET /admin/org-settings/display — formats every signed-in web user needs (§11.9). */
export const OrgDisplaySettings = OrgSettings.pick({
  timezone: true,
  dateFormat: true,
  timeFormat: true,
  currency: true,
  languages: true,
  distanceUnit: true,
  weekStart: true,
})
  .extend({ locale: z.enum(['en', 'hi', 'mr']) })
  .meta({ id: 'OrgDisplaySettings' });

export const DATE_FORMATS = ['DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD', 'DD-MM-YYYY', 'DD MMM YYYY'] as const;
export const TIME_FORMATS = ['HH:mm', 'hh:mm A'] as const;

export const OrgSettingsUpdateRequest = z
  .object({
    languages: z
      .array(z.enum(['en', 'hi', 'mr']))
      .min(1)
      .max(3)
      .optional(),
    defaultLanguage: z.enum(['en', 'hi', 'mr']).optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, 'ISO 4217 code')
      .optional(),
    dateFormat: z.enum(DATE_FORMATS).optional(),
    timeFormat: z.enum(TIME_FORMATS).optional(),
    distanceUnit: z.enum(['KM', 'MI']).optional(),
    weekStart: Weekday.optional(),
    workingDays: z.array(Weekday).min(1).max(7).optional(),
    privacyText: z
      .object({
        en: z.string().max(5000).optional(),
        hi: z.string().max(5000).optional(),
        mr: z.string().max(5000).optional(),
      })
      .optional(),
    planning: PlanningSettings.partial().optional(),
    employeeId: EmployeeIdSettings.partial().optional(),
    customerCode: EmployeeIdSettings.partial().optional(),
    beatCode: EmployeeIdSettings.partial().optional(),
    geo: GeoSettings.partial().optional(),
    version: Version,
    reason: Reason,
  })
  .strict()
  .meta({ id: 'OrgSettingsUpdateRequest' });

// ───────────────────────────── Calendars ─────────────────────────────

export const Shift = z
  .object({
    id: z.uuid(),
    calendarId: z.uuid(),
    code: z.string(),
    name: z.string(),
    labels: LanguageLabels,
    startTime: TimeOfDay,
    /** An end before the start crosses midnight */
    endTime: TimeOfDay,
    graceMinutes: z.number().int(),
    breakMinutes: z.number().int(),
    isDefault: z.boolean(),
    active: z.boolean(),
    version: z.number().int(),
  })
  .meta({ id: 'Shift' });

export const WeeklyOff = z
  .object({
    weekday: Weekday,
    /** Weeks of the month (1–5); empty = every week. [2, 4] = 2nd and 4th (alternate-week pattern) */
    weeks: z.array(z.number().int().min(1).max(5)),
    halfDay: z.boolean(),
  })
  .meta({ id: 'WeeklyOff' });

export const Calendar = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    labels: LanguageLabels,
    isDefault: z.boolean(),
    active: z.boolean(),
    version: z.number().int(),
    shifts: z.array(Shift),
    weeklyOffs: z.array(WeeklyOff),
    /** Employees whose calendar override (valid today) is this calendar */
    employeeOverrides: z.number().int(),
    updatedAt: z.string(),
  })
  .meta({ id: 'Calendar' });

export const CalendarList = z.array(Calendar).meta({ id: 'CalendarList' });

export const CalendarCreateRequest = z
  .object({
    code: Code,
    name: Name,
    labels: LanguageLabels.optional(),
    /** Make this the organization's default calendar (the previous default is cleared) */
    isDefault: z.boolean().optional(),
    weeklyOffs: z.array(WeeklyOff).max(7).optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'CalendarCreateRequest' });

export const CalendarUpdateRequest = z
  .object({
    name: Name.optional(),
    labels: LanguageLabels.optional(),
    isDefault: z.literal(true).optional(),
    active: z.boolean().optional(),
    version: Version,
    reason: Reason,
  })
  .strict()
  .meta({ id: 'CalendarUpdateRequest' });

export const WeeklyOffsPutRequest = z
  .object({
    items: z
      .array(WeeklyOff)
      .max(7)
      .refine((a) => new Set(a.map((w) => w.weekday)).size === a.length, 'one row per weekday'),
    /**
     * Review fix M13 (§11.8): the day the new set applies from (default today; never in the past). Earlier days keep
     * the set that was in force then.
     */
    effectiveFrom: IsoDate.optional(),
    /** Calendar version */
    version: Version,
    reason: Reason,
  })
  .strict()
  .meta({ id: 'WeeklyOffsPutRequest' });

const ShiftFields = {
  name: Name,
  labels: LanguageLabels.optional(),
  startTime: TimeOfDay,
  endTime: TimeOfDay,
  graceMinutes: z.number().int().min(0).max(240).optional(),
  breakMinutes: z.number().int().min(0).max(480).optional(),
  isDefault: z.boolean().optional(),
};

export const ShiftCreateRequest = z
  .object({ code: Code, ...ShiftFields, reason: Reason })
  .strict()
  .refine((s) => s.startTime !== s.endTime, { path: ['endTime'], message: 'must differ from startTime' })
  .meta({ id: 'ShiftCreateRequest' });

export const ShiftUpdateRequest = z
  .object({
    name: Name.optional(),
    labels: LanguageLabels.optional(),
    startTime: TimeOfDay.optional(),
    endTime: TimeOfDay.optional(),
    graceMinutes: z.number().int().min(0).max(240).optional(),
    breakMinutes: z.number().int().min(0).max(480).optional(),
    isDefault: z.literal(true).optional(),
    active: z.boolean().optional(),
    version: Version,
    reason: Reason,
  })
  .strict()
  .meta({ id: 'ShiftUpdateRequest' });

export const VersionedReasonBody = z
  .object({ version: Version, reason: Reason })
  .strict()
  .meta({ id: 'VersionedReasonBody' });

// ───────────────────────────── Holidays ─────────────────────────────

export const Holiday = z
  .object({
    id: z.uuid(),
    /** null = every calendar */
    calendarId: z.uuid().nullable(),
    /** null = every territory; else the node and its subtree */
    territoryNodeId: z.uuid().nullable(),
    territoryNodeName: z.string().nullable(),
    date: IsoDate,
    name: z.string(),
    labels: LanguageLabels,
    /** master `holiday_type` */
    typeCode: z.string(),
    optional: z.boolean(),
    version: z.number().int(),
  })
  .meta({ id: 'Holiday' });

export const HolidayList = z.array(Holiday).meta({ id: 'HolidayList' });

export const HolidaysQuery = z.object({
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  calendarId: z.uuid().optional(),
  territoryNodeId: z.uuid().optional(),
  typeCode: z.string().max(64).optional(),
});

export const HolidayCreateRequest = z
  .object({
    date: IsoDate,
    name: Name,
    labels: LanguageLabels.optional(),
    typeCode: z.string().trim().min(1).max(64),
    optional: z.boolean().optional(),
    calendarId: z.uuid().nullish(),
    territoryNodeId: z.uuid().nullish(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'HolidayCreateRequest' });

export const HolidayUpdateRequest = z
  .object({
    // an old date outside the year range may be sent back unchanged (the service checks a changed one)
    date: StoredIsoDate.optional(),
    name: Name.optional(),
    labels: LanguageLabels.optional(),
    typeCode: z.string().trim().min(1).max(64).optional(),
    optional: z.boolean().optional(),
    calendarId: z.uuid().nullish(),
    territoryNodeId: z.uuid().nullish(),
    version: Version,
    reason: Reason,
  })
  .strict()
  .meta({ id: 'HolidayUpdateRequest' });

/** One day of a calendar (working-day resolution shared with attendance / plans). */
export const CalendarDay = z
  .object({
    date: IsoDate,
    /** ISO weekday 1–7 */
    weekday: Weekday,
    working: z.boolean(),
    weeklyOff: z.enum(['FULL', 'HALF']).nullable(),
    holidays: z.array(Holiday.pick({ id: true, name: true, labels: true, typeCode: true, optional: true })),
  })
  .meta({ id: 'CalendarDay' });

export const CalendarDaysQuery = z.object({
  from: IsoDate,
  to: IsoDate,
  territoryNodeId: z.uuid().optional(),
});
export const CalendarDayList = z.array(CalendarDay).meta({ id: 'CalendarDayList' });

// ───────────────────────────── Employee calendar (effective-dated override) ─────────────────────────────

export const EmployeeCalendarRow = z
  .object({
    id: z.uuid(),
    calendarId: z.uuid(),
    calendarCode: z.string(),
    calendarName: z.string(),
    effectiveFrom: IsoDate,
    effectiveTo: IsoDate.nullable(),
  })
  .meta({ id: 'EmployeeCalendarRow' });

export const EmployeeCalendarView = z
  .object({
    userId: z.uuid(),
    /** Calendar in force today: the override valid today, else the organization's default calendar */
    current: z
      .object({ calendarId: z.uuid(), code: z.string(), name: z.string(), source: z.enum(['OVERRIDE', 'DEFAULT']) })
      .nullable(),
    history: z.array(EmployeeCalendarRow),
  })
  .meta({ id: 'EmployeeCalendarView' });

export const EmployeeCalendarPutRequest = z
  .object({
    /** null = back to the organization's default calendar from effectiveFrom */
    calendarId: z.uuid().nullable(),
    effectiveFrom: IsoDate,
    reason: Reason,
  })
  .strict()
  .meta({ id: 'EmployeeCalendarPutRequest' });

// ───────────────────────────── Mobile bootstrap: offline organization setup ─────────────────────────────

/** bootstrap.orgSettings — the settings the phone needs offline */
export const BootstrapOrgSettings = OrgSettings.pick({
  timezone: true,
  languages: true,
  defaultLanguage: true,
  currency: true,
  dateFormat: true,
  timeFormat: true,
  distanceUnit: true,
  weekStart: true,
  workingDays: true,
  privacyText: true,
}).meta({ id: 'BootstrapOrgSettings' });

/** bootstrap.calendar — the employee's calendar today (override or default) with holidays for today ± 1 year */
export const BootstrapCalendar = Calendar.pick({
  id: true,
  code: true,
  name: true,
  labels: true,
  shifts: true,
  weeklyOffs: true,
})
  .extend({
    /** Organization-wide holidays + this calendar's, territory-filtered for the user (node and its ancestors) */
    holidays: z.array(Holiday.pick({ id: true, date: true, name: true, labels: true, typeCode: true, optional: true })),
  })
  .meta({ id: 'BootstrapCalendar' });

export type BootstrapOrgSetup = {
  orgSettings: z.infer<typeof BootstrapOrgSettings>;
  calendar: z.infer<typeof BootstrapCalendar> | null;
};

// ───────────────────────────── Shared import framework (I.3) ─────────────────────────────

export const IMPORT_KINDS = ['EMPLOYEE', 'CUSTOMER', 'HOLIDAY', 'BEAT'] as const;
export const ImportKind = z.enum(IMPORT_KINDS).meta({ id: 'ImportKind' });
export type ImportKind = z.infer<typeof ImportKind>;

export const IMPORT_STATUSES = [
  'QUEUED',
  'VALIDATING',
  'PREVIEW_READY',
  'IMPORTING',
  'DONE',
  'FAILED',
  'CANCELLED',
] as const;
export const ImportRowStatus = z
  .enum(['PENDING', 'VALID', 'INVALID', 'CREATED', 'UPDATED', 'UNCHANGED', 'FAILED'])
  .meta({ id: 'ImportRowStatus' });

export const ImportColumn = z
  .object({
    key: z.string(),
    required: z.boolean(),
    labels: LanguageLabels,
    /** Format hint, e.g. "YYYY-MM-DD", "master:department", "yes/no", "number" */
    format: z.string().nullable(),
    example: z.string(),
  })
  .meta({ id: 'ImportColumn' });

export const ImportTemplate = z
  .object({
    kind: ImportKind,
    /** Template version; uploaded files are checked against the columns of this version */
    version: z.number().int(),
    columns: z.array(ImportColumn),
    /** Natural key used for idempotent re-import (update, not duplicate) */
    keyColumn: z.string(),
    maxRows: z.number().int(),
    permission: z.string(),
  })
  .meta({ id: 'ImportTemplate' });
export const ImportTemplateList = z.array(ImportTemplate).meta({ id: 'ImportTemplateList' });

export const ImportJob = z
  .object({
    id: z.uuid(),
    kind: ImportKind,
    templateVersion: z.number().int(),
    fileName: z.string(),
    /** sha256 of the uploaded file */
    fileHash: z.string(),
    format: z.enum(['CSV', 'XLSX']),
    mode: z.enum(['PREVIEW', 'COMMIT']),
    status: z.enum(IMPORT_STATUSES),
    partial: z.boolean(),
    totalRows: z.number().int(),
    validRows: z.number().int(),
    invalidRows: z.number().int(),
    createdCount: z.number().int(),
    updatedCount: z.number().int(),
    unchangedCount: z.number().int(),
    failedCount: z.number().int(),
    /** Rows processed in the current stage (validation or import) — progress bar */
    processedRows: z.number().int(),
    error: z.string().nullable(),
    /** The uploader (unchanged by a commit) */
    createdBy: z.object({ id: z.uuid(), name: z.string() }),
    /** Review fix L7 (§11.8): who committed a previewed job (acts for the import pass); null = the uploader */
    committedBy: z.object({ id: z.uuid(), name: z.string() }).nullable(),
    createdAt: z.string(),
    startedAt: z.string().nullable(),
    validatedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
  })
  .meta({ id: 'ImportJob' });
export const ImportJobList = z.array(ImportJob).meta({ id: 'ImportJobList' });

export const ImportRowError = z
  .object({ column: z.string().nullable(), code: z.string(), message: z.string() })
  .meta({ id: 'ImportRowError' });

export const ImportRow = z
  .object({
    rowNo: z.number().int(),
    status: ImportRowStatus,
    data: z.record(z.string(), z.string()),
    errors: z.array(ImportRowError),
    rowKey: z.string().nullable(),
    entityId: z.uuid().nullable(),
  })
  .meta({ id: 'ImportRow' });
export const ImportRowList = z.array(ImportRow).meta({ id: 'ImportRowList' });

export const ImportUploadQuery = z.object({
  mode: z.enum(['PREVIEW', 'COMMIT']).default('PREVIEW'),
  partial: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  fileName: z.string().trim().min(1).max(200),
});

export const ImportCommitRequest = z
  .object({ partial: z.boolean().optional() })
  .strict()
  .meta({ id: 'ImportCommitRequest' });

export const ImportJobsQuery = z.object({
  kind: ImportKind.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const ImportRowsQuery = z.object({
  status: ImportRowStatus.optional(),
  /** Row number to continue after (cursor) */
  cursor: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

// ───────────────────────────── organization profile (I.2, tenant side) ─────────────────────────────

export const OrgProfile = z
  .object({
    orgCode: z.string(),
    /** Display name */
    name: z.string(),
    legalName: z.string().nullable(),
    /** Set from the tenant template; read-only here */
    industry: z.string().nullable(),
    country: z.string(),
    /** Read-only (Super Admin) */
    timezone: z.string(),
    address: z.string().nullable(),
    contactName: z.string().nullable(),
    contactEmail: z.string().nullable(),
    contactPhone: z.string().nullable(),
    /** GSTIN / tax ID */
    taxId: z.string().nullable(),
    website: z.string().nullable(),
    /** From org settings (edit via PATCH /admin/org-settings) */
    defaultLanguage: z.string(),
    /** Branding is owned by the Super Admin (Phase 3); read-only here */
    branding: z.object({
      primaryColor: z.string(),
      secondaryColor: z.string().nullable(),
      logoUrl: z.string().nullable(),
      appName: z.string().nullable(),
    }),
    status: z.string(),
    version: z.number().int(),
  })
  .meta({ id: 'OrgProfile' });

const OptText = (max: number) => z.string().trim().min(1).max(max).nullable().optional();
export const OrgProfileUpdateRequest = z
  .object({
    name: z.string().trim().min(2).max(200).optional(),
    legalName: OptText(200),
    address: OptText(500),
    contactName: OptText(120),
    contactEmail: z.email().max(254).nullable().optional(),
    contactPhone: z
      .string()
      .regex(/^\+?[0-9 -]{8,20}$/)
      .nullable()
      .optional(),
    /** Indian GSTIN (15 characters) or another tax ID (letters / digits / - /, 4–30) */
    taxId: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9/-]{4,30}$/)
      .nullable()
      .optional(),
    /** Security L4 (§11.8): http(s) only — javascript:, data:, file: … are refused */
    website: z
      .url({ protocol: /^https?$/, hostname: z.regexes.domain })
      .max(300)
      .nullable()
      .optional(),
    version: z.number().int().min(1),
    reason: z.string().trim().min(1).max(500),
  })
  .strict()
  .meta({ id: 'OrgProfileUpdateRequest' });

// ───────────────────────────── module settings (I.2, OA-25, P7-B2) ─────────────────────────────

/** One module of the catalogue as the organization sees it. */
export const OrgModule = z
  .object({
    key: z.string(),
    labels: z.record(z.string(), z.string()),
    category: z.string(),
    /** The subscription (plan + add-ons + Super Admin overrides) includes the module */
    inSubscription: z.boolean(),
    /** The organization's own switch (true when never switched) */
    orgEnabled: z.boolean(),
    /** In effect = subscription active AND inSubscription AND orgEnabled */
    enabled: z.boolean(),
    /** Version of the organization's switch row (0 = never switched); send it back on PATCH */
    version: z.number().int(),
    reason: z.string().nullable(),
    updatedAt: z.string().nullable(),
    updatedBy: z.object({ id: z.uuid(), name: z.string() }).nullable(),
    /**
     * Module-specific settings = the organization-level policy fields of the module's policy sections
     * (feature_catalogue.policy_sections, data): definitions + the organization's effective values `{section: {field}}`.
     */
    settings: z.object({
      sections: z.array(z.string()),
      fields: z.array(
        z.object({
          path: z.string(),
          section: z.string(),
          kind: z.string(),
          options: z.array(z.string()),
          min: z.number().nullable(),
          max: z.number().nullable(),
          integer: z.boolean(),
          unit: z.string().nullable(),
          default: z.unknown(),
          labels: z.record(z.string(), z.string()),
        }),
      ),
      values: z.record(z.string(), z.record(z.string(), z.unknown())),
    }),
  })
  .meta({ id: 'OrgModule' });

export const OrgModules = z
  .object({
    subscriptionActive: z.boolean(),
    /** tenants.policy_version — send it back as `policyVersion` when PATCH carries `settings` */
    policyVersion: z.number().int(),
    modules: z.array(OrgModule),
  })
  .meta({ id: 'OrgModules' });

export const OrgModuleUpdateRequest = z
  .object({
    /** Switch the module on / off (only a module the subscription includes; data is never deleted) */
    enabled: z.boolean().optional(),
    /** Partial organization policy of the module's sections `{section: {field: value}}` (needs org.policy.manage) */
    settings: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    /** The module row version from GET (0 = never switched) */
    version: z.number().int().min(0),
    /** Required with `settings`: policyVersion from GET */
    policyVersion: z.number().int().min(0).optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'OrgModuleUpdateRequest' });

/** Preview of the next generated codes from the saved patterns (null = generation switched off). P7-S7 */
export const OrgNextCodes = z
  .object({
    employeeCode: z.string().nullable(),
    customerCode: z.string().nullable(),
    beatCode: z.string().nullable(),
  })
  .meta({ id: 'OrgNextCodes' });
