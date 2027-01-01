import { z } from 'zod';
import { IsoDate, LanguageLabels, PageQuery, PlainText } from './common.js';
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
export const KpiLevel = z.enum(['GOOD', 'WARN', 'LOW']);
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
        /** In the person's language, as in the figures */
        label: z.string(),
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

// ───────────────────────────── Figures (§8.2a, B4a) ─────────────────────────────

const KpiCode = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, 'a KPI code');
/** Sums and values: numeric text of PostgreSQL with 2 decimals, never a binary number. */
export const Dec = z.string().regex(/^-?\d+\.\d{2}$/);
export const PERIOD_PRESETS = [
  'TODAY',
  'YESTERDAY',
  'THIS_WEEK',
  'LAST_WEEK',
  'THIS_MONTH',
  'LAST_MONTH',
  'LAST_7_DAYS',
  'LAST_30_DAYS',
] as const;
const PeriodPreset = z.enum(PERIOD_PRESETS);

/** A preset word, two days (both included), or a week or month of the planning calendar. */
export const FigurePeriod = z
  .union([
    z.object({ preset: PeriodPreset }).strict(),
    z.object({ from: IsoDate, to: IsoDate }).strict(),
    z.object({ periodId: z.uuid() }).strict(),
  ])
  .meta({ id: 'FigurePeriod' });
export const FigureSubject = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('ORG') }).strict(),
    z.object({ kind: z.literal('NODE'), id: z.uuid() }).strict(),
    z.object({ kind: z.literal('USER'), id: z.uuid() }).strict(),
    z.object({ kind: z.literal('ME') }).strict(),
  ])
  .meta({ id: 'FigureSubject' });
/** All of them must be true (AND); not with a person as subject. */
export const FigureFilters = z
  .object({
    nodeId: z.uuid().optional(),
    territoryNodeId: z.uuid().optional(),
    teamId: z.uuid().optional(),
    userId: z.uuid().optional(),
  })
  .strict()
  .meta({ id: 'FigureFilters' });

const unique = (codes: string[]) => new Set(codes).size === codes.length;
const Codes = (max: number) => z.array(KpiCode).min(1).max(max).refine(unique, 'a code can be asked for only once');
const FigureAsk = {
  /** Left out: the organization, my own node, or myself, whichever my scope opens; the answer names it */
  subject: FigureSubject.optional(),
  filters: FigureFilters.optional(),
  period: FigurePeriod,
  compare: z.literal('PREVIOUS').optional(),
  /** Needed for a KPI of kind TARGET, e.g. "SALES" (master list target_type) */
  targetType: z.string().min(1).max(64).optional(),
};
export const KpiValuesRequest = z
  .object({
    codes: Codes(30),
    ...FigureAsk,
    /** Asks for `trend`: DAY at most 92 days, WEEK and MONTH at most 366; at most 10 codes */
    bucket: z.enum(['DAY', 'WEEK', 'MONTH']).optional(),
  })
  .strict()
  .meta({ id: 'KpiValuesRequest' });
export const KpiBreakdownRequest = z
  .object({
    codes: Codes(10),
    ...FigureAsk,
    by: z.enum(['CHILD_NODES', 'PEOPLE', 'DAY']),
    /** Only the organization by CHILD_NODES: whose top nodes; ORG_REPORTING when left out */
    tree: z.enum(['ORG_REPORTING', 'TERRITORY']).optional(),
    /** Code or name of the row; not with DAY. A NUL character is 400, never a failing statement */
    q: PlainText.trim().min(1).max(80).optional(),
    /** VALUE needs `code`, one of `codes` */
    sort: z
      .object({ by: z.enum(['NAME', 'DATE', 'VALUE']), code: KpiCode.optional(), dir: z.enum(['ASC', 'DESC']) })
      .strict()
      .optional(),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(1).max(100).default(25),
  })
  .strict()
  .meta({ id: 'KpiBreakdownRequest' });

/**
 * SCOPE: a figure of distance or tracked time to which only people I can't see contributed; PARTIAL: a target whose
 * actual is without such people (`numerator` = the rest), so it has no percentage (§2.8b)
 */
const NoValue = z.enum(['NO_BASE', 'RETENTION', 'BUILDING', 'SCOPE', 'PARTIAL']);
const Days = z.object({ from: z.string(), to: z.string() });
export const KpiValue = z
  .object({
    code: z.string(),
    /** In the person's language */
    label: z.string(),
    unit: KpiUnit,
    /** Which way is better; of the figures about targets that of their target: an allowed maximum is DOWN, its gap UP */
    direction: KpiDirection,
    value: Dec.nullable(),
    /** Exactly when value is null */
    reason: NoValue.optional(),
    /** Only a score: the components that are not available yet, or no longer */
    missingComponents: z
      .array(z.object({ code: z.string(), label: z.string(), reason: z.enum(['BUILDING', 'RETENTION']) }))
      .optional(),
    /** The two sides of a percentage or a target (actual and target) */
    numerator: Dec.optional(),
    denominator: Dec.optional(),
    /** Only distance and tracked time: people I can't see are left out of value, previous or a point of the trend */
    hiddenPeople: z.literal(true).optional(),
    /** Only with thresholds and a value */
    level: KpiLevel.optional(),
    definitionVersion: z.number().int(),
    /** The formula changed after the first day of the period: the whole period uses this version */
    definitionChanged: z.object({ from: z.string(), version: z.number().int() }).optional(),
    // only with compare
    previous: Dec.nullable().optional(),
    /** Exactly when previous is null; WEB_ONLY: the phone leaves this comparison out, the web shows it */
    previousReason: z.enum([...NoValue.options, 'WEB_ONLY']).optional(),
    previousPeriod: Days.optional(),
    changePct: Dec.nullable().optional(),
    changePoints: Dec.nullable().optional(),
    // a closed week (§2.7)
    current: Dec.optional(),
    changedSinceClosure: z.literal(true).optional(),
    closedValueAvailable: z.literal(false).optional(),
    /** Only with bucket, oldest first; a point without a value has its reason */
    trend: z.array(Days.extend({ value: Dec.nullable(), reason: NoValue.optional() })).optional(),
  })
  .meta({ id: 'KpiValue' });
const FigureHead = {
  /** The subject that was used */
  subject: z.object({
    kind: z.enum(['ORG', 'NODE', 'USER', 'ME']),
    id: z.string().optional(),
    code: z.string().optional(),
    name: z.string().optional(),
  }),
  period: Days.extend({
    kind: z.enum(['DAY', 'WEEK', 'MONTH', 'RANGE']),
    preset: PeriodPreset.optional(),
    periodId: z.string().optional(),
    running: z.boolean(),
    closed: z.boolean(),
  }),
  currency: z.string(),
  generatedAt: z.string(),
  /** Older than generatedAt when changes are still waiting to be calculated */
  asOf: z.string(),
  /** Days before this one are still being calculated */
  building: z.object({ from: z.string() }).optional(),
  /** Days before `on` were calculated again with the rules of Phase 11 */
  restated: z.object({ on: z.string(), codes: z.array(z.string()) }).optional(),
};
const Omitted = z.array(
  z.object({ code: z.string(), reason: z.enum(['INACTIVE', 'NOT_DEFINED', 'MODULE', 'PERMISSION', 'SCOPE']) }),
);
export const KpiValues = z
  .object({
    ...FigureHead,
    items: z.array(KpiValue),
    omitted: Omitted,
    /** One of the values has it */
    hiddenPeople: z.literal(true).optional(),
  })
  .meta({ id: 'KpiValues' });
export const KpiBreakdown = z
  .object({
    ...FigureHead,
    omitted: Omitted,
    columns: z.array(z.object({ code: z.string(), label: z.string(), unit: KpiUnit, direction: KpiDirection })),
    rows: z.array(
      z.object({
        key: z.union([
          z.object({
            kind: z.enum(['NODE', 'USER']),
            id: z.string(),
            code: z.string(),
            name: z.string(),
            /** A person who is not active any more, or a node that was removed: it cannot be opened */
            inactive: z.literal(true).optional(),
          }),
          z.object({ kind: z.literal('DAY'), date: z.string() }),
        ]),
        values: z.array(KpiValue),
      }),
    ),
    /** Of all rows that match, not only of this page */
    totals: z.array(KpiValue),
    pagination: z.object({ page: z.number().int(), pageSize: z.number().int(), total: z.number().int() }),
    /** The node's figure contains work of people who are not in this list any more, or a value has hiddenPeople */
    hiddenPeople: z.literal(true).optional(),
  })
  .meta({ id: 'KpiBreakdown' });

/** POST /admin/kpi-definitions/preview — a definition that is not saved, for one subject and period. */
export const KpiPreviewRequest = z
  .object({
    /** The KPI that is being changed; left out for a new one */
    code: KpiCode.optional(),
    /** Needed for a new one */
    unit: KpiUnit.optional(),
    formula: KpiFormulaInput,
    direction: KpiDirection.default('NONE'),
    thresholds: KpiThresholds.nullish(),
    ...FigureAsk,
  })
  .strict()
  .meta({ id: 'KpiPreviewRequest' });

// ───────────────────────────── Filter options (§8.2b, B4a) ─────────────────────────────

export const FILTER_FOR = ['KPI', 'DASHBOARD', 'REPORT', 'DATASET', 'CALENDAR', 'MAP'] as const;
export const FILTER_KINDS = ['NODE', 'TERRITORY_NODE', 'TEAM', 'EMPLOYEE', 'CUSTOMER', 'BEAT'] as const;
export type FilterKind = (typeof FILTER_KINDS)[number];
export const FilterOptionsQuery = z.object({
  /** The screen; one that is not built yet answers 400 */
  for: z.enum(FILTER_FOR),
  /** KPI: codes with commas (at most 30); DASHBOARD, REPORT, DATASET: its key; CALENDAR, MAP: none */
  key: z.string().min(1).max(2000).optional(),
  kind: z.enum(FILTER_KINDS),
  /** Only code and name are searched */
  q: PlainText.trim().min(1).max(80).optional(),
  /** Names for a choice (at most 50 ids with commas), instead of q and page */
  ids: z
    .string()
    .transform((s) => s.split(',').filter(Boolean))
    .pipe(z.array(z.uuid()).min(1).max(50))
    .optional(),
  /** People who are not active any more; only with the whole organization in scope */
  includeInactive: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});
export const FilterOptions = z
  .object({
    /** false: my scope can never open this kind, the screen leaves the filter out */
    available: z.boolean(),
    items: z.array(
      z.object({
        id: z.string(),
        code: z.string().nullable(),
        name: z.string(),
        /** Names above it, from the first one in my scope */
        path: z.string().optional(),
        inactive: z.literal(true).optional(),
      }),
    ),
    page: z.number().int(),
    hasMore: z.boolean(),
  })
  .meta({ id: 'FilterOptions' });

// ───────────────────────────── Standard reports (§4, §8.2, B6a) ─────────────────────────────

export const ReportCode = z.string().regex(/^RPT-[0-9]{2}$/, 'a report code, e.g. "RPT-01"');
/**
 * How to read a cell: TEXT string; NUMBER, MONEY, PERCENT, DISTANCE (km) a decimal string with two places; COUNT and
 * DURATION (minutes) a whole number as a string; DATE `YYYY-MM-DD`; DATETIME an instant; BOOLEAN; LABEL one coded value; LABELS several; PERSON; CUSTOMER;
 * NODE a node of the hierarchy with its level; SUBJECT the node or person a target is set for (RPT-23)
 */
export const REPORT_COLUMN_TYPES = [
  'TEXT',
  'COUNT',
  'NUMBER',
  'MONEY',
  'PERCENT',
  'DISTANCE',
  'DURATION',
  'DATE',
  'DATETIME',
  'BOOLEAN',
  'LABEL',
  'LABELS',
  'PERSON',
  'CUSTOMER',
  /**
   * §4.2d (B6d): a distance in metres that follows the viewer's right to exact places: exact, or rounded up to 100 m and
   * at most the organization's limit (then `over`). Cell `ReportMetersCell` or null.
   */
  'METERS',
  'NODE',
  'SUBJECT',
] as const;
const ReportColumnType = z.enum(REPORT_COLUMN_TYPES);
const CodedValue = z.object({ code: z.string(), label: z.string() });
/**
 * §4.2d (B6d): a cell of a METERS column. `value`: metres as text, as every number of a report. `over`: the real distance
 * is more than `value` (the organization's limit); sent only when true, for viewers without the right to exact places.
 */
export const ReportMetersCell = z
  .object({ value: z.string(), over: z.literal(true).optional() })
  .meta({ id: 'ReportMetersCell' });
export const ReportCell = z
  .union([
    z.string(),
    z.boolean(),
    z.null(),
    CodedValue,
    z.array(CodedValue),
    // NODE and SUBJECT before PERSON and CUSTOMER: an object of a union keeps only the keys of its first match
    /** NODE: a node that was removed is `inactive` and cannot be opened */
    z.object({
      id: z.string(),
      code: z.string(),
      name: z.string(),
      level: CodedValue,
      inactive: z.literal(true).optional(),
    }),
    /** SUBJECT of a target (RPT-23) */
    z.object({
      kind: z.enum(['NODE', 'USER']),
      id: z.string(),
      code: z.string().nullable(),
      name: z.string(),
      inactive: z.literal(true).optional(),
    }),
    z.object({
      id: z.string(),
      code: z.string().nullable(),
      name: z.string(),
      /** Name of the node of that day, when I may see the node */
      node: z.string().nullable(),
      inactive: z.literal(true).optional(),
    }),
    /** CUSTOMER */
    z.object({ id: z.string(), code: z.string().nullable(), name: z.string() }),
    /** METERS */
    ReportMetersCell,
  ])
  .meta({ id: 'ReportCell' });
const ReportColumn = z.object({
  key: z.string(),
  /** In the person's language, with the organization's terms */
  label: z.string(),
  type: ReportColumnType,
  sortable: z.boolean(),
  /** Has a value in the line of totals */
  total: z.boolean(),
  /** What the column means, in the person's language */
  helpText: z.string().nullable(),
});
const ReportFilterField = z.object({
  /** Name of the field in `filters` of the run */
  key: z.string(),
  label: z.string(),
  /** SELECT: some of `options` (an array); NUMBER: a whole number from `min` to `max`; BOOLEAN: true or false */
  kind: z.enum(['SELECT', 'NUMBER', 'BOOLEAN']),
  options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
  /** SELECT: only one of `options` at a time */
  single: z.literal(true).optional(),
  min: z.number().int().optional(),
  max: z.number().int().optional(),
});
const ReportHead = {
  code: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  /** Heading of the list */
  group: z.object({ code: z.string(), label: z.string() }),
};
export const ReportList = z
  .object({
    /** In the order to show, only what I may open now */
    reports: z.array(z.object(ReportHead)),
    /** Shared and system views (B8) */
    views: z.array(z.object({ id: z.string(), name: z.string(), report: z.string().nullable() })),
  })
  .meta({ id: 'ReportList' });
/**
 * What a row is: work of a person, a customer, a group of either, a record that belongs to nobody (no such cell), or a
 * node of the hierarchy with its figures (RPT-16, 17) or a target (RPT-23)
 */
export const REPORT_SUBJECTS = ['PERSON', 'CUSTOMER', 'GROUP', 'RECORD', 'NODE'] as const;
export const ReportDefinition = z
  .object({
    ...ReportHead,
    subject: z.enum(REPORT_SUBJECTS),
    /** Only columns I may see; the others are in `hiddenFields` */
    columns: z.array(ReportColumn),
    defaultColumns: z.array(z.string()),
    /** Labels of the columns I may not see */
    hiddenFields: z.array(z.string()),
    /** The order without `sort` */
    defaultSort: z.object({ key: z.string(), dir: z.enum(['ASC', 'DESC']) }),
    defaultPeriod: PeriodPreset,
    /** Longest period of a run on the page, in days */
    maxDays: z.number().int(),
    /** Longest period of a file, in days: it can be longer than that of the page */
    fileMaxDays: z.number().int(),
    /** Common filters of this report; the choices come from /insights/filter-options?for=REPORT&key=<code> */
    pickers: z.array(z.enum(FILTER_KINDS)),
    /** May I ask for people who are not active any more? */
    includeInactive: z.boolean(),
    /**
     * Is the scope in which I may export this report narrower than the one in which I see it (P11-C84)? Then the file can
     * hold less than the screen, and the dialog says so. Absent: by my keys there is no file of this report
     */
    exportNarrower: z.boolean().optional(),
    filters: z.array(ReportFilterField),
    pageSizes: z.array(z.number().int()),
    /** The rows behind a row of this report: a run with `groupKey` = `key` of the row has these columns; null: none */
    detail: z
      .object({
        columns: z.array(ReportColumn),
        defaultColumns: z.array(z.string()),
        defaultSort: z.object({ key: z.string(), dir: z.enum(['ASC', 'DESC']) }),
        hiddenFields: z.array(z.string()),
      })
      .nullable(),
  })
  .meta({ id: 'ReportDefinition' });

const ReportFilterValue = z.union([
  z.boolean(),
  z.number().int(),
  z.string().max(64),
  z.array(z.string().max(64)).min(1).max(50),
]);
export const ReportRunFilters = z
  .object({
    /** Left out: the default period of the report */
    period: FigurePeriod.optional(),
    ...FigureFilters.shape,
    /** Only where `pickers` has CUSTOMER / BEAT */
    customerId: z.uuid().optional(),
    beatId: z.uuid().optional(),
    includeInactive: z.boolean().optional(),
  })
  /** The own filters of the report, by their `key`; an unknown one answers 400 */
  .catchall(ReportFilterValue)
  .meta({ id: 'ReportRunFilters' });
export const ReportRunRequest = z
  .object({
    filters: ReportRunFilters.default({}),
    /** Left out: the default columns */
    columns: z
      .array(z.string().max(64))
      .min(1)
      .max(60)
      .refine(unique, 'a column can be asked for only once')
      .optional(),
    sort: z
      .object({ key: z.string().max(64), dir: z.enum(['ASC', 'DESC']) })
      .strict()
      .optional(),
    /** Only names and codes are searched; a NUL character is 400, never a failing statement */
    q: PlainText.trim().min(1).max(80).optional(),
    /** `key` of a row: the answer has the rows behind it, with the columns of `detail` */
    groupKey: PlainText.min(1).max(80).optional(),
    page: z.number().int().min(1).max(100_000).default(1),
    pageSize: z.union([z.literal(25), z.literal(50), z.literal(100)]).default(25),
  })
  .strict()
  .meta({ id: 'ReportRunRequest' });
export const HIDDEN_WHY = ['LEFT', 'NOT_VISIBLE'] as const;
/**
 * Why a cell or a total is empty although the work may exist; an empty cell without a reason has simply nothing. For
 * figures and targets also: PARTIAL (only a part of the team is open to me, the actual beside it is that part),
 * NOT_OPEN (the target is open, the figures of its KPI are not), WHOLE_MONTHS (commitments are made for whole months)
 */
const NoCell = z.enum(['SCOPE', 'BUILDING', 'RETENTION', 'NO_BASE', 'PARTIAL', 'NOT_OPEN', 'WHOLE_MONTHS']);
const ReportCells = z.record(z.string(), ReportCell);
const ReportLine = {
  cells: ReportCells,
  reasons: z.record(z.string(), NoCell).optional(),
  /** Of a closed week: a figure shown here was changed after the week was closed */
  changedSinceClosure: z.literal(true).optional(),
};
export const ReportResult = z
  .object({
    code: z.string(),
    title: z.string(),
    /** With `groupKey` that of the rows behind the row */
    subject: z.enum(REPORT_SUBJECTS),
    period: Days,
    currency: z.string(),
    /** The columns of this answer, in the order asked for */
    columns: z.array(ReportColumn),
    rows: z.array(z.object({ key: z.string(), ...ReportLine })),
    /** Of all rows that match, not only of this page; only columns with `total` */
    totals: z.object(ReportLine),
    /** Figures of the same people and period, as POST /kpis/values gives them; none for the rows behind a row */
    tiles: z.array(KpiValue),
    /** Filters of this run that the figures above do not use: say so beside them */
    tilesIgnore: z.array(z.string()).min(1).optional(),
    chart: z
      .object({
        kind: z.enum(['BAR', 'LINE', 'SHARE']),
        /** The columns whose values the points have */
        series: z.array(z.object({ key: z.string(), label: z.string(), type: ReportColumnType })),
        /** One value per series, written as a cell of that type */
        points: z.array(z.object({ key: z.string(), label: z.string(), values: z.array(z.string().nullable()) })),
      })
      .nullable(),
    pagination: z.object({
      page: z.number().int(),
      pageSize: z.number().int(),
      total: z.number().int(),
    }),
    generatedAt: z.string(),
    /** Older than generatedAt when changes are still waiting to be calculated */
    asOf: z.string(),
    /** Work of somebody is missing in the list or in a value; never who or how much */
    hiddenPeople: z.literal(true).optional(),
    /**
     * Whose work is in the figures but not in the list (P11-C64): people I may see who are not active any more, people I
     * can't see here, or both. Not sent when only a value leaves somebody out (then `hiddenPeople` is on that value).
     */
    hiddenPeopleWhy: z.array(z.enum(HIDDEN_WHY)).min(1).optional(),
    /** Labels of columns I asked for (or default ones) that I may not see */
    hiddenFields: z.array(z.string()).optional(),
    /**
     * One closed week by a node: the structure was corrected after the closure, so the node holds other people here than
     * in the closed figures above, and the totals can differ from them (P11-C86)
     */
    structureChangedSinceClosure: z.literal(true).optional(),
    /**
     * Rows can be missing: some days of the period are still being calculated (BUILDING) or are older than what was
     * calculated (RETENTION)
     */
    incomplete: z.enum(['BUILDING', 'RETENTION']).optional(),
  })
  .meta({ id: 'ReportResult' });

/** PATCH /admin/reports/:code — null = back to the value of the platform. */
export const ReportSettingsRequest = z
  .object({
    /** 0 = never saved */
    version: z.number().int().min(0),
    hidden: z.boolean().optional(),
    defaultColumns: z
      .array(z.string().max(64))
      .min(1)
      .max(60)
      .refine(unique, 'a column can be named only once')
      .nullish(),
    defaultPeriod: PeriodPreset.nullish(),
  })
  .strict()
  .meta({ id: 'ReportSettingsRequest' });
export const ReportSettings = z
  .object({
    code: z.string(),
    title: z.string(),
    hidden: z.boolean(),
    columns: z.array(z.object({ key: z.string(), label: z.string() })),
    defaultColumns: z.array(z.string()),
    defaultPeriod: PeriodPreset,
    /** Differs from the platform */
    changed: z.boolean(),
    version: z.number().int(),
  })
  .meta({ id: 'ReportSettings' });
export const ReportSettingsList = z.array(ReportSettings).meta({ id: 'ReportSettingsList' });

// ───────────────────────────── Exports as background jobs (§6, §13.B7b) ─────────────────────────────

const ExportFormat = z.enum(['CSV', 'XLSX', 'PDF']);
export const EXPORT_LISTS = ['CUSTOMERS'] as const;
/** A list of the screens as a source (§6.9). */
const ExportListRef = z.object({ list: z.enum(EXPORT_LISTS) }).strict();
/** A standard report as a source (§6.1, B7b): its code, as in GET /reports/:code. */
const ExportReportRef = z.object({ report: z.string().min(1).max(64) }).strict();
/** A saved view as a source (§6.1, B8): its id, as in GET /reports/views/:id. */
const ExportViewRef = z.object({ view: z.uuid() }).strict();
/**
 * A query of the builder as a source (§6.1, B8): the query of POST /reports/query (`ReportQuery`, checked by the route
 * as there; here only as it is answered).
 */
const ExportQueryRef = z.object({ query: z.looseObject({ dataset: z.string() }) }).strict();
/** What is exported: a list, a report, a saved view or a query of the builder. */
export const ExportSourceRef = z
  .union([ExportListRef, ExportReportRef, ExportViewRef, ExportQueryRef])
  .meta({ id: 'ExportSourceRef' });

/** The filters of GET /admin/customers, without page and sort: the file is in the order of the customer code. */
export const CustomerExportFilters = CustomersQuery.omit({ page: true, pageSize: true, sort: true })
  .strict()
  .meta({ id: 'CustomerExportFilters' });

export const ExportFile = {
  /** PDF: fewer rows than the others (`formats` of GET /reports/exports/options) */
  format: ExportFormat,
  /** Language of the headings; left out: the language of the person */
  locale: z.enum(['en', 'hi', 'mr']).optional(),
};
/** A list as a file (the customer list). */
export const ExportCreateRequest = z
  .object({
    source: ExportListRef,
    filters: CustomerExportFilters.default({}),
    ...ExportFile,
  })
  .strict()
  .meta({ id: 'ExportCreateRequest' });

/**
 * A report as a file (§6.1): the request of POST /reports/:code/run without page and page size. The period is fixed to
 * days when the job is made, so a preset such as "this month" does not move while the file waits or an attempt is
 * repeated; "Create it again" asks anew and takes the preset from that day.
 */
export const ExportReportRequest = z
  .object({
    source: ExportReportRef,
    ...ReportRunRequest.omit({ page: true, pageSize: true }).shape,
    ...ExportFile,
  })
  .strict()
  .meta({ id: 'ExportReportRequest' });

/**
 * A saved view as a file (§5.4, §6.1): the question of the view as it is now, with the rights, scope and language of the
 * person who asks (never those of its owner). A view of a standard report is a file of that report with the view's
 * columns, filters and order.
 */
export const ExportViewRequest = z
  .object({ source: ExportViewRef, ...ExportFile })
  .strict()
  .meta({ id: 'ExportViewRequest' });

/** Body of POST /reports/exports: a list or a report, told apart by `source`. */
export const ExportRequestBody = z.union([ExportCreateRequest, ExportReportRequest]).meta({ id: 'ExportRequestBody' });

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
    /**
     * QUEUED or RUNNING and going on by itself. DATABASE_BUSY: paused or repeating a step because the database is slow.
     * REPORT_BUILDING: the data of the report is still being prepared; the whole file is made again every few minutes,
     * and after EXPORT_REPORT_WAIT_HOURS (12) the job ends FAILED with reason REPORT_BUILDING (§13.B7b). A waiting job
     * holds no place of the person's or the organization's running exports, and can be cancelled.
     */
    waiting: z.enum(['DATABASE_BUSY', 'REPORT_BUILDING']).nullable(),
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
    /**
     * Lists whose file can hold fewer records than the screen shows, because the scope of the export keys is narrower
     * than that of the view key (P11-C84); left out when there is none. Decided by scopes, not by counting.
     */
    narrower: z.array(z.enum(EXPORT_LISTS)).optional(),
    formats: z.array(z.object({ format: ExportFormat, maxRows: z.number().int() })),
    /** Up to this many rows a screen uses its direct export */
    syncMaxRows: z.number().int(),
    maxWaiting: z.number().int(),
    keepDays: z.number().int(),
    /** Rows of this month of the organization, with waiting and running jobs; limit null = no limit */
    monthlyRows: z.object({ used: z.number().int(), limit: z.number().int().nullable() }),
  })
  .meta({ id: 'ExportOptions' });

// ───────────────────────────── calendar and map (§7, B9) ─────────────────────────────

export const CALENDAR_LAYERS = [
  'planned_visits',
  'completed_visits',
  'pending_visits',
  'tasks',
  'leave',
  'attendance',
] as const;
export const CalendarLayer = z.enum(CALENDAR_LAYERS);
/** A comma list of layers; empty or left out = all of them */
const LayerList = <T extends readonly [string, ...string[]]>(all: T) =>
  z
    .string()
    .max(500)
    .optional()
    .transform((s, ctx) => {
      const list = [
        ...new Set(
          (s ?? '')
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean),
        ),
      ];
      const bad = list.filter((x) => !(all as readonly string[]).includes(x));
      if (bad.length) {
        ctx.addIssue({ code: 'custom', message: 'Unknown layer', params: { code: 'NOT_IN_LIST', values: bad } });
        return z.NEVER;
      }
      const out: T[number][] = list.length ? all.filter((x: T[number]) => list.includes(x)) : [...all];
      return out;
    });
const Flag = z.enum(['1', 'true']).optional();

export const CalendarQuery = z
  .object({
    from: IsoDate,
    to: IsoDate,
    userId: z.uuid().optional(),
    nodeId: z.uuid().optional(),
    /** One's own calendar (also when nothing is named) */
    mine: Flag,
    layers: LayerList(CALENDAR_LAYERS),
  })
  .strict();
export const CalendarDayQuery = z
  .object({
    date: IsoDate,
    nodeId: z.uuid(),
    layer: CalendarLayer,
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();

const LayerOmitted = <T extends z.ZodTypeAny>(layer: T) =>
  z.array(z.object({ layer, reason: z.enum(['PERMISSION', 'MODULE', 'SCOPE']) }));
/** A count of the day: a §2.4 measure through the KPI figures, as a decimal without trailing zeros ("3", "0.5") */
const Count = z.string().regex(/^-?\d+(\.\d+)?$/);
const NoCount = z.enum(['NO_BASE', 'BUILDING', 'RETENTION']);
const CalendarLink = z.object({
  kind: z.enum(['VISIT', 'PLAN_ITEM', 'TASK', 'LEAVE', 'ATTENDANCE']),
  id: z.string(),
  date: z.string(),
});
export const CalendarItem = z
  .object({
    id: z.string(),
    title: z.string(),
    /** ISO time when the item has one (check-in, completion, due time) */
    time: z.string().nullable(),
    /** Code of the state (plan item state, workflow state, attendance status, leave status) */
    state: z.string(),
    /** The state in the person's language, when the organization names it */
    stateLabel: z.string().optional(),
    link: CalendarLink,
  })
  .meta({ id: 'CalendarItem' });
const CountParts = {
  count: Count.nullable(),
  /** Exactly when count is null */
  reason: NoCount.optional(),
  /** planned_visits: of these, moved on (carried forward) */
  movedOn: Count.optional(),
  /** pending_visits: of these, missed */
  missed: Count.optional(),
};
export const CalendarCell = z
  .object({
    layer: CalendarLayer,
    ...CountParts,
    /** One person only: at most 50 per day and layer */
    items: z.array(CalendarItem).optional(),
    /** Items of this day and layer beyond those 50 */
    more: z.number().int().optional(),
  })
  .meta({ id: 'CalendarCell' });
export const CalendarDayOff = z.object({
  kind: z.enum(['WEEKLY_OFF', 'HOLIDAY']),
  name: z.string().nullable(),
  half: z.boolean(),
  optional: z.boolean(),
});
export const CalendarAnswer = z
  .object({
    subject: z.object({
      kind: z.enum(['ME', 'USER', 'NODE']),
      id: z.string(),
      code: z.string().nullable(),
      name: z.string(),
    }),
    from: z.string(),
    to: z.string(),
    today: z.string(),
    /** 1 = Monday … 7 = Sunday: the organization's first day of the week */
    weekStart: z.number().int(),
    /**
     * Whose holidays and weekly offs `off` shows: the person's own calendar, or for a node the organization's default
     * calendar with the holidays that are not tied to a territory. `mixed`: somebody in the node has another calendar
     * or a territory holiday in these days, so `off` is not true for everybody.
     */
    calendarBasis: z.enum(['PERSON', 'ORG_DEFAULT']),
    mixed: z.boolean(),
    layers: z.array(CalendarLayer),
    omitted: LayerOmitted(CalendarLayer),
    asOf: z.string(),
    /** A node: work of people who are not in the caller's scope today is in the counts (§2.8) */
    hiddenPeople: z.literal(true).optional(),
    days: z.array(z.object({ date: z.string(), off: z.array(CalendarDayOff), cells: z.array(CalendarCell) })),
  })
  .meta({ id: 'CalendarAnswer' });
export const CalendarDayPeople = z
  .object({
    date: z.string(),
    layer: CalendarLayer,
    node: z.object({ id: z.string(), code: z.string().nullable(), name: z.string() }),
    rows: z.array(
      z.object({
        user: z.object({
          id: z.string(),
          code: z.string().nullable(),
          name: z.string(),
          inactive: z.literal(true).optional(),
        }),
        ...CountParts,
      }),
    ),
    /** Of all rows, not only this page; can be less than the node's cell (§2.8a) */
    total: z.object(CountParts),
    pagination: z.object({ page: z.number().int(), pageSize: z.number().int(), total: z.number().int() }),
    hiddenPeople: z.literal(true).optional(),
  })
  .meta({ id: 'CalendarDayPeople' });

export const MAP_LAYERS = [
  'customers',
  'visits_planned',
  'visits_completed',
  'visits_pending',
  'territories',
  'beats',
  'geofences',
] as const;
export const MapLayer = z.enum(MAP_LAYERS);
export const MapQuery = z
  .object({
    layers: LayerList(MAP_LAYERS),
    /** minLng,minLat,maxLng,maxLat */
    bbox: z
      .string()
      .regex(/^-?\d+(\.\d+)?(,-?\d+(\.\d+)?){3}$/)
      .optional(),
    /** The visit layers; today when left out */
    date: IsoDate.optional(),
    nodeId: z.uuid().optional(),
    userId: z.uuid().optional(),
  })
  .strict();
const MapLink = z.object({
  kind: z.enum(['CUSTOMER', 'VISIT', 'PLAN_ITEM', 'TERRITORY', 'BEAT', 'GEOFENCE']),
  id: z.string(),
});
export const MapPoint = z
  .object({
    id: z.string(),
    lat: z.number(),
    lng: z.number(),
    title: z.string(),
    state: z.string().optional(),
    stateLabel: z.string().optional(),
    /** Completed visits: CHECK_IN where the check-in position may be shown, else CUSTOMER (also without any check-in position) */
    at: z.enum(['CHECK_IN', 'CUSTOMER']).optional(),
    link: MapLink,
  })
  .meta({ id: 'MapPoint' });
export const MapShape = z
  .object({
    id: z.string(),
    title: z.string(),
    link: MapLink,
    kind: z.enum(['POLYGON', 'CIRCLE']),
    /** GeoJSON Polygon or MultiPolygon, [lng, lat] */
    geometry: z.unknown().optional(),
    center: z.object({ lat: z.number(), lng: z.number() }).optional(),
    radiusM: z.number().optional(),
  })
  .meta({ id: 'MapShape' });
export const MapAnswer = z
  .object({
    date: z.string(),
    bbox: z.object({ minLat: z.number(), minLng: z.number(), maxLat: z.number(), maxLng: z.number() }).nullable(),
    omitted: LayerOmitted(MapLayer),
    layers: z.array(
      z.object({
        layer: MapLayer,
        /** Objects of the layer in scope and in the box */
        total: z.number().int(),
        /** At most 2 000; above that `clusters` instead */
        points: z.array(MapPoint).optional(),
        clusters: z.array(z.object({ lat: z.number(), lng: z.number(), count: z.number().int() })).optional(),
        shapes: z.array(MapShape).optional(),
        /** Beats: their customers in the beat's order */
        paths: z
          .array(
            z.object({
              id: z.string(),
              title: z.string(),
              link: MapLink,
              stops: z.array(z.object({ id: z.string(), lat: z.number(), lng: z.number(), title: z.string() })),
            }),
          )
          .optional(),
        /**
         * Territories, geofences, beats: more than 2 000 in the box, only the first 2 000 (by name) are sent and `total`
         * is the true number — "zoom in to see everything"
         */
        truncated: z.literal(true).optional(),
        /**
         * Beats: the caller may not see customers (key or module), so no beat has stops; they are listed without a
         * position for that reason, not because their customers have none
         */
        stopsHidden: z.literal(true).optional(),
        /** For the list beside the map: objects of the layer without a position (at most 200 named) */
        withoutPosition: z.object({
          count: z.number().int(),
          items: z.array(z.object({ id: z.string(), title: z.string(), state: z.string().optional(), link: MapLink })),
        }),
      }),
    ),
  })
  .meta({ id: 'MapAnswer' });
