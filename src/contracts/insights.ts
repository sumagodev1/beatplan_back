import { z } from 'zod';
import { IsoDate, LanguageLabels, PageQuery } from './common.js';
import { CustomersQuery } from './customers.js';

/** Phase 11 contracts (PHASE11_CONTRACT §8.2): KPI definitions and the measure catalogue. */

// ───────────────────────────── KPI definitions (§2.3) ─────────────────────────────

const Weights = z.record(
  z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}(?::[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/, 'a measure key or KPI code'),
  z.number(),
);
const KpiKind = z.enum(['SUM', 'RATIO', 'COMPOSITE', 'TARGET']);
export const KpiUnit = z.enum(['CURRENCY', 'COUNT', 'PERCENT', 'DURATION', 'DISTANCE']);
export const KpiDirection = z.enum(['UP', 'DOWN', 'NONE']);
export const KpiThresholds = z.object({ good: z.number(), warn: z.number() }).strict().meta({ id: 'KpiThresholds' });

/** Answer shape: SUM = numerator × scale; RATIO = scale × numerator ÷ denominator; COMPOSITE = Σ weight × component ÷ Σ weight */
export const KpiFormula = z
  .object({
    kind: KpiKind,
    /** measure → weight */
    numerator: Weights.optional(),
    denominator: Weights.optional(),
    /** COMPOSITE: KPI code → weight (0–100, sum 100) */
    components: Weights.optional(),
    scale: z.number(),
  })
  .meta({ id: 'KpiFormula' });

/**
 * Request shape. `scale` may be left out (100 for a percentage, else 1). Strict: `requires`, `modules` and
 * `frozenAtClosure` are set by the server, a request that sends them answers 400.
 */
export const KpiFormulaInput = z
  .object({
    kind: KpiKind,
    numerator: Weights.optional(),
    denominator: Weights.optional(),
    components: Weights.optional(),
    scale: z.number().optional(),
  })
  .strict()
  .meta({ id: 'KpiFormulaInput' });

const KpiLabels = z
  .object({
    en: z.string().trim().min(1).max(80),
    hi: z.string().trim().max(80).optional(),
    mr: z.string().trim().max(80).optional(),
  })
  .strict();
const Note = z.string().trim().min(1).max(500);

export const KpiDefinitionRow = z
  .object({
    id: z.string(),
    code: z.string(),
    labels: LanguageLabels,
    unit: z.string(),
    aggregation: z.string(),
    definition: z.record(z.string(), z.unknown()),
    active: z.boolean(),
    /** Version of the row: send it back with PATCH */
    version: z.number().int(),
    // Phase 11 — the last saved definition; it may start later (effectiveFrom)
    /** null = "Please define this figure again" */
    formula: KpiFormula.nullable(),
    needsDefinition: z.boolean(),
    /** Version of the last saved definition and of the one in force today (null = none) */
    definitionVersion: z.number().int().nullable(),
    versionInForce: z.number().int().nullable(),
    effectiveFrom: z.string().nullable(),
    direction: KpiDirection,
    thresholds: KpiThresholds.nullable(),
    sortOrder: z.number().int(),
    /** Active target types that use it: it cannot be switched off, and without a formula they have no actual */
    targetTypes: z.array(z.string()),
    /** One of the platform's KPIs: its structure is fixed, its weights are not */
    standard: z.boolean(),
    // derived by the server from the measure catalogue
    /** Measures used, with those of the components */
    measures: z.array(z.string()),
    requires: z.array(z.string()),
    modules: z.array(z.string()),
    frozenAtClosure: z.boolean(),
    /** Built on period measures (whole weeks and months) */
    period: z.boolean(),
  })
  .meta({ id: 'KpiDefinitionRow' });
export const KpiDefinitionList = z.array(KpiDefinitionRow).meta({ id: 'KpiDefinitionList' });

export const KpiDefinitionCreateRequest = z
  .object({
    code: z.string().regex(/^x_[a-z0-9][a-z0-9_]{0,57}$/, 'x_ and lower case letters, digits, _'),
    labels: KpiLabels,
    unit: KpiUnit,
    formula: KpiFormulaInput,
    direction: KpiDirection.default('NONE'),
    thresholds: KpiThresholds.nullish(),
    active: z.boolean().default(true),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    /** Today (default) or later */
    effectiveFrom: IsoDate.optional(),
    reason: Note.optional(),
  })
  .strict()
  .meta({ id: 'KpiDefinitionCreateRequest' });

export const KpiDefinitionUpdateRequest = z
  .object({
    /** Row version from the list (409 CONFLICT when somebody else saved) */
    version: z.number().int().min(1),
    labels: KpiLabels.optional(),
    active: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    formula: KpiFormulaInput.optional(),
    direction: KpiDirection.optional(),
    thresholds: KpiThresholds.nullable().optional(),
    /** First day of the new definition: today (default) or later */
    effectiveFrom: IsoDate.optional(),
    /** Calculate the past again: first day of a month, at most 13 months back; needs a reason */
    restateFrom: IsoDate.optional(),
    /** Drops saved changes that would start after this one (without it: 409 CONFLICT SCHEDULED_CHANGE) */
    replaceScheduled: z.boolean().optional(),
    reason: Note.optional(),
  })
  .strict()
  .meta({ id: 'KpiDefinitionUpdateRequest' });

export const KpiDefinitionVersion = z
  .object({
    version: z.number().int(),
    /** null = before Phase 11 (no formula) */
    effectiveFrom: z.string().nullable(),
    inForce: z.boolean(),
    formula: KpiFormula.nullable(),
    direction: KpiDirection,
    thresholds: KpiThresholds.nullable(),
    changeNote: z.string().nullable(),
    /** Written by a product release instead of a person */
    release: z.string().nullable(),
    actor: z.object({ id: z.string(), name: z.string() }).nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'KpiDefinitionVersion' });
export const KpiDefinitionVersionList = z.array(KpiDefinitionVersion).meta({ id: 'KpiDefinitionVersionList' });

/** GET /admin/kpi-definitions/measures — what an own KPI can be built from. */
export const KpiMeasureCatalogue = z
  .object({
    measures: z.array(
      z.object({
        key: z.string(),
        labels: LanguageLabels,
        /** DAY and PERIOD measures cannot be mixed in one formula */
        grain: z.enum(['DAY', 'PERIOD']),
        type: z.enum(['COUNT', 'DAYS', 'MINUTES', 'KM', 'MONEY', 'VALUE']),
        requires: z.string(),
        module: z.string(),
        /** The module is on for this organization */
        available: z.boolean(),
        frozen: z.boolean(),
      }),
    ),
    /** `field:<key>` = numeric fields of the published visit forms, `outcome:<code>` = the visit outcomes */
    dynamic: z.array(z.object({ key: z.string(), labels: LanguageLabels, source: z.enum(['FIELD', 'OUTCOME']) })),
    limits: z.object({
      maxOwnKpis: z.number().int(),
      ownKpis: z.number().int(),
      maxParts: z.number().int(),
      weight: z.number(),
    }),
  })
  .meta({ id: 'KpiMeasureCatalogue' });

/** GET /kpis — the KPIs the caller may ask for (`own=true`: about themselves, no view key needed). */
export const KpiListQuery = z.object({
  own: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});
export const KpiList = z
  .object({
    items: z.array(
      z.object({
        code: z.string(),
        labels: LanguageLabels,
        unit: z.string(),
        direction: KpiDirection,
        thresholds: KpiThresholds.nullable(),
        version: z.number().int(),
        /** Has its own value for a closed week (§2.7) */
        frozenAtClosure: z.boolean(),
        /** Built on period measures (whole weeks and months): it cannot be split by day (§8.2a) */
        period: z.boolean(),
      }),
    ),
    omitted: z.array(z.object({ code: z.string(), reason: z.enum(['MODULE', 'PERMISSION']) })),
  })
  .meta({ id: 'KpiList' });

// ───────────────────────────── Exports as background jobs (§6, §13.B7b) ─────────────────────────────

const ExportFormat = z.enum(['CSV', 'XLSX', 'PDF']);
export const EXPORT_LISTS = ['CUSTOMERS'] as const;
/** What is exported. Reports, views and builder queries are added here when they are sources (§6.1). */
export const ExportSourceRef = z
  .object({ list: z.enum(EXPORT_LISTS) })
  .strict()
  .meta({ id: 'ExportSourceRef' });

/** The filters of GET /admin/customers, without page and sort: the file is in the order of the customer code. */
export const CustomerExportFilters = CustomersQuery.omit({ page: true, pageSize: true, sort: true })
  .strict()
  .meta({ id: 'CustomerExportFilters' });

export const ExportCreateRequest = z
  .object({
    source: ExportSourceRef,
    filters: CustomerExportFilters.default({}),
    /** PDF is known but not available: 400 NOT_AVAILABLE with the formats that are */
    format: ExportFormat,
    /** Language of the headings; left out: the language of the person */
    locale: z.enum(['en', 'hi', 'mr']).optional(),
  })
  .strict()
  .meta({ id: 'ExportCreateRequest' });

export const ExportListQuery = PageQuery;

export const ExportJob = z
  .object({
    id: z.uuid(),
    source: ExportSourceRef,
    filters: z.record(z.string(), z.unknown()),
    /** The filters to show, in the language of the job */
    info: z.array(z.object({ label: z.string(), value: z.string() })),
    title: z.string(),
    format: ExportFormat,
    locale: z.string(),
    status: z.enum(['QUEUED', 'RUNNING', 'READY', 'FAILED', 'CANCELLED', 'EXPIRED']),
    /** Why a job is FAILED, CANCELLED or EXPIRED (§13.B7b) */
    reason: z.string().nullable(),
    /** QUEUED or RUNNING, but paused or repeating a step because the database is slow; it goes on by itself */
    waiting: z.enum(['DATABASE_BUSY']).nullable(),
    /** Written so far; READY and EXPIRED: rows of the file */
    rows: z.number().int(),
    totalRows: z.number().int(),
    totalEstimated: z.boolean(),
    orderApplied: z.enum(['REQUESTED', 'DEFAULT']),
    sizeBytes: z.number().int().nullable(),
    fileName: z.string().nullable(),
    canRepeat: z.boolean(),
    createdAt: z.string(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    expiresAt: z.string().nullable(),
  })
  .meta({ id: 'ExportJob' });
export const ExportJobList = z.array(ExportJob).meta({ id: 'ExportJobList' });

export const ExportDownload = z
  .object({ url: z.string(), expiresAt: z.string(), fileName: z.string() })
  .meta({ id: 'ExportDownload' });

export const ExportOptions = z
  .object({
    /** false: exports are not in the plan (feature data_export) */
    available: z.boolean(),
    /** Lists the caller may export now */
    lists: z.array(z.enum(EXPORT_LISTS)),
    formats: z.array(z.object({ format: ExportFormat, maxRows: z.number().int() })),
    /** Up to this many rows a screen uses its direct export */
    syncMaxRows: z.number().int(),
    maxWaiting: z.number().int(),
    keepDays: z.number().int(),
    /** Rows of this month of the organization, with waiting and running jobs; limit null = no limit */
    monthlyRows: z.object({ used: z.number().int(), limit: z.number().int().nullable() }),
  })
  .meta({ id: 'ExportOptions' });
