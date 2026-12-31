import { z } from 'zod';
import { IsoDate, PlainText } from './common.js';
import { ExportFile, PERIOD_PRESETS, ReportResult, ReportRunFilters } from './insights.js';

/** Phase 11 report builder (PHASE11_CONTRACT §5, module B8): datasets, the query, saved views and sharing. */

export const BUILDER_FIELD_TYPES = [
  'text',
  'number',
  'money',
  'date',
  'datetime',
  'time',
  'status',
  'master',
  'boolean',
  'percent',
  'duration',
  'km',
  /** a check-in distance, limited by §4.2d: the cell is `{ value, over? }` */
  'meters',
  'user',
  'node',
  'customer',
] as const;
export const FIELD_SENSITIVITIES = ['NONE', 'CONTACT', 'LOCATION', 'RESTRICTED'] as const;
export const BUILDER_OPERATORS = [
  'eq',
  'neq',
  'in',
  'notIn',
  'contains',
  'startsWith',
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'isEmpty',
  'isNotEmpty',
  'lastDays',
  'thisWeek',
  'thisMonth',
] as const;
export const AGGREGATE_FNS = ['COUNT', 'COUNT_DISTINCT', 'SUM', 'AVG', 'MIN', 'MAX'] as const;
export const GROUP_BUCKETS = ['DAY', 'WEEK', 'MONTH'] as const;
/** Limits of one query (§5.3) */
export const BUILDER_LIMITS = {
  columns: 40,
  filters: 20,
  groupBy: 3,
  aggregates: 10,
  rollups: 3,
  sort: 5,
  /** Groups of the finest level that one answer may hold */
  groups: 10_000,
  days: 366,
  /** Values of `/reports/datasets/:key/values` */
  values: 50,
  /** Saved views of one person */
  viewsPerPerson: 200,
} as const;

const FieldKey = PlainText.min(1).max(120);
const Label = PlainText.trim().min(1).max(120);
const CodedLabel = z.object({ code: z.string(), label: z.string() });

// ───────────────────────────── metadata (§5.2) ─────────────────────────────

export const BuilderField = z
  .object({
    key: z.string(),
    /** In the person's language, with the organization's terms */
    label: z.string(),
    type: z.enum(BUILDER_FIELD_TYPES),
    operators: z.array(z.enum(BUILDER_OPERATORS)),
    groupable: z.boolean(),
    /** Functions of `aggregates` that take this field */
    aggregates: z.array(z.enum(AGGREGATE_FNS)),
    aggregatable: z.boolean(),
    sortable: z.boolean(),
    sensitivity: z.enum(FIELD_SENSITIVITIES),
    /** The key this field needs besides those of the dataset; null = none */
    permission: z.string().nullable(),
    /** A date field that can be the field of the period */
    dateField: z.boolean(),
    /** status, master: the codes with their texts, in the order to show */
    values: z.array(CodedLabel).optional(),
    /** A custom field of the organization, or a field of a published form */
    custom: z.boolean(),
  })
  .meta({ id: 'BuilderField' });

export const BuilderRelation = z
  .object({
    key: z.string(),
    label: z.string(),
    /** The dataset of the related records; its key and scope are needed too */
    dataset: z.string(),
    fields: z.array(BuilderField),
  })
  .meta({ id: 'BuilderRelation' });

const BuilderDatasetHead = {
  key: z.string(),
  label: z.string(),
  /** CORE: a dataset of the platform; RECORD: the records of an entity of the organization */
  kind: z.enum(['CORE', 'RECORD']),
};
export const BuilderDatasetList = z
  .object({ datasets: z.array(z.object(BuilderDatasetHead)) })
  .meta({ id: 'BuilderDatasetList' });
export const BuilderDataset = z
  .object({
    ...BuilderDatasetHead,
    fields: z.array(BuilderField),
    /** Fields the period may be on; the first is the default */
    dateFields: z.array(z.string()),
    defaultDateField: z.string().nullable(),
    /** Default period when a query has none; null: the dataset has no period by default */
    defaultPeriod: z.enum(PERIOD_PRESETS).nullable(),
    relations: z.array(BuilderRelation),
    /** `days_in_state` and `ageing_bucket` are fields of this dataset (§5.5) */
    ageing: z.boolean(),
  })
  .meta({ id: 'BuilderDataset' });

export const BuilderValuesQuery = z
  .object({ field: FieldKey, q: PlainText.trim().max(80).optional() })
  .strict()
  .meta({ id: 'BuilderValuesQuery' });
export const BuilderValues = z
  .object({
    /** At most 50, only of rows I may see */
    values: z.array(z.object({ value: z.string(), label: z.string() })),
  })
  .meta({ id: 'BuilderValues' });

// ───────────────────────────── the query (§5.3) ─────────────────────────────

const Scalar = z.union([PlainText.max(200), z.number().finite(), z.boolean()]);
export const BuilderFilterValue = z.union([
  Scalar,
  z.array(z.union([PlainText.max(200), z.number().finite()])).max(100),
]);
export const BuilderFilter = z
  .object({
    field: FieldKey,
    op: z.enum(BUILDER_OPERATORS),
    /** in, notIn: a list; between: two values; lastDays: a whole number; isEmpty, isNotEmpty, thisWeek, thisMonth: none */
    value: BuilderFilterValue.optional(),
  })
  .strict()
  .meta({ id: 'BuilderFilter' });
const BuilderPeriod = z.union([
  z.object({ preset: z.enum(PERIOD_PRESETS) }).strict(),
  z.object({ from: IsoDate, to: IsoDate }).strict(),
]);
export const ReportQuery = z
  .object({
    dataset: PlainText.min(1).max(120),
    /** Left out: the default period of the dataset (none for a dataset without one) */
    period: BuilderPeriod.optional(),
    /** Left out: the dataset's default date field */
    dateField: FieldKey.optional(),
    /** Without grouping only */
    columns: z
      .array(z.object({ field: FieldKey, label: Label.optional() }).strict())
      .max(BUILDER_LIMITS.columns)
      .default([]),
    /** All must match (AND) */
    filters: z.array(BuilderFilter).max(BUILDER_LIMITS.filters).default([]),
    groupBy: z
      .array(z.object({ field: FieldKey, bucket: z.enum(GROUP_BUCKETS).optional() }).strict())
      .max(BUILDER_LIMITS.groupBy)
      .default([]),
    aggregates: z
      .array(z.object({ fn: z.enum(AGGREGATE_FNS), field: FieldKey.optional(), label: Label.optional() }).strict())
      .max(BUILDER_LIMITS.aggregates)
      .default([]),
    /** §5.5: over the related records of each row or group, one level deep */
    rollups: z
      .array(
        z
          .object({
            relation: FieldKey,
            fn: z.enum(AGGREGATE_FNS),
            field: FieldKey.optional(),
            filters: z.array(BuilderFilter).max(5).optional(),
            label: Label.optional(),
          })
          .strict(),
      )
      .max(BUILDER_LIMITS.rollups)
      .default([]),
    /**
     * `by`: a field of `columns` or `groupBy`, or `aggregate:<n>` / `rollup:<n>` (place in its list, from 0). Grouped
     * answers are ordered level by level; a level without an entry here is ordered by its value
     */
    sort: z
      .array(z.object({ by: z.string().min(1).max(120), dir: z.enum(['ASC', 'DESC']) }).strict())
      .max(BUILDER_LIMITS.sort)
      .default([]),
    chart: z
      .object({
        kind: z.enum(['BAR', 'LINE', 'PIE']),
        x: z.string().min(1).max(120),
        y: z.array(z.string().min(1).max(120)).min(1).max(5),
      })
      .strict()
      .optional(),
  })
  .strict()
  .meta({ id: 'ReportQuery' });
export const BuilderQueryRequest = z
  .object({
    query: ReportQuery,
    page: z.number().int().min(1).max(100_000).default(1),
    pageSize: z.union([z.literal(25), z.literal(50), z.literal(100)]).default(50),
  })
  .strict()
  .meta({ id: 'BuilderQueryRequest' });

/** A distance of §4.2d: `over` when the real one is more than the shown limit */
export const BuilderMeters = z
  .object({ value: z.string(), over: z.literal(true).optional() })
  .meta({ id: 'BuilderMeters' });
export const BuilderCell = z
  .union([z.string(), z.boolean(), z.null(), CodedLabel, z.object({ id: z.string(), name: z.string() }), BuilderMeters])
  .meta({ id: 'BuilderCell' });
export const BuilderColumn = z.object({
  key: z.string(),
  label: z.string(),
  /** The type of the value: an aggregate COUNT is a number */
  type: z.enum(BUILDER_FIELD_TYPES),
  kind: z.enum(['FIELD', 'GROUP', 'AGGREGATE', 'ROLLUP']),
});
export const ReportQueryResult = z
  .object({
    columns: z.array(BuilderColumn),
    /**
     * Rows of the page. In a grouped answer `level` is the number of group fields the row has (the last level are the
     * groups themselves; fewer = a subtotal of the levels before)
     */
    rows: z.array(z.object({ cells: z.record(z.string(), BuilderCell), level: z.number().int().optional() })),
    /** Rows (or rows of groups and subtotals) of the whole answer */
    total: z.number().int(),
    page: z.number().int(),
    pageSize: z.number().int(),
    /** Grouped: the aggregates over all rows */
    totals: z.record(z.string(), BuilderCell).nullable(),
    /** Labels of fields left out because I may not see them (a stored view only; else the query is refused) */
    hiddenFields: z.array(z.string()),
    /** My scope is smaller than the whole organization: "Shows what you may see" */
    limited: z.boolean(),
    /**
     * A filter of a stored view names a person, node or customer outside my access: no rows, and the note "This view is
     * limited to something outside your access"
     */
    restricted: z.boolean(),
    period: z.object({ from: z.string(), to: z.string() }).nullable(),
    chart: z
      .object({
        /**
         * The series in the order of `y` of each point: `key` = the key of the aggregate's column in THIS answer (a run of
         * a stored view keeps the places of its aggregates, `aggregate:<n>` of the saved query, also when some are left out
         * for the reader; a series on a left-out total is absent, never moved to another one), with its label
         */
        series: z.array(z.object({ key: z.string(), label: z.string() })),
        points: z.array(z.object({ x: BuilderCell, y: z.array(z.string().nullable()) })),
      })
      .nullable(),
  })
  .meta({ id: 'ReportQueryResult' });

// ───────────────────────────── saved views (§5.4) ─────────────────────────────

const ViewName = PlainText.trim().min(1).max(120);
/** STANDARD: a standard report with its columns and filters, as its run request without paging */
export const StandardViewQuery = z
  .object({
    columns: z.array(z.string().max(64)).max(60).optional(),
    filters: ReportRunFilters.default({}),
    sort: z
      .object({ key: z.string().max(64), dir: z.enum(['ASC', 'DESC']) })
      .strict()
      .optional(),
  })
  .strict();
export const SavedViewWrite = z
  .discriminatedUnion('source', [
    z.object({ source: z.literal('BUILDER'), name: ViewName, query: ReportQuery }).strict(),
    z
      .object({ source: z.literal('STANDARD'), name: ViewName, report: PlainText.max(32), query: StandardViewQuery })
      .strict(),
  ])
  .meta({ id: 'SavedViewWrite' });
export const SavedViewShare = z
  .object({
    visibility: z.enum(['PRIVATE', 'SHARED']),
    /** SHARED with none: everybody who may open reports */
    roleIds: z.array(z.uuid()).max(100).default([]),
  })
  .strict();
export const SavedViewCreate = z
  .object({ view: SavedViewWrite, share: SavedViewShare.optional() })
  .strict()
  .meta({ id: 'SavedViewCreate' });
export const SavedViewUpdate = z
  .object({
    version: z.number().int().min(1),
    name: ViewName.optional(),
    query: z.unknown().optional(),
    share: SavedViewShare.optional(),
  })
  .strict()
  .meta({ id: 'SavedViewUpdate' });
export const SavedViewCopy = z.object({ name: ViewName.optional() }).strict().meta({ id: 'SavedViewCopy' });
export const SavedViewRun = z
  .object({
    page: z.number().int().min(1).max(100_000).default(1),
    pageSize: z.union([z.literal(25), z.literal(50), z.literal(100)]).default(50),
  })
  .strict()
  .meta({ id: 'SavedViewRun' });

/** A value of a filter of a view that I may not read: outside my access, or free text of another owner */
const Withheld = z.union([z.object({ restricted: z.literal(true) }), z.object({ hidden: z.literal(true) })]);
export const SavedView = z
  .object({
    id: z.string(),
    name: z.string(),
    source: z.enum(['STANDARD', 'BUILDER']),
    report: z.string().nullable(),
    /**
     * The query with the values I may not read replaced by `{ restricted: true }` or `{ hidden: true }`. Only
     * `GET /reports/views/:id` gives it; in a list it is null.
     */
    query: z.unknown(),
    withheld: z.boolean(),
    owner: z.object({ id: z.string().nullable(), name: z.string() }),
    mine: z.boolean(),
    visibility: z.enum(['PRIVATE', 'SHARED']),
    roleIds: z.array(z.string()),
    system: z.boolean(),
    /** May I change or delete it */
    canEdit: z.boolean(),
    canShare: z.boolean(),
    version: z.number().int(),
    updatedAt: z.string(),
  })
  .meta({ id: 'SavedView' });
export const SavedViewList = z.object({ views: z.array(SavedView) }).meta({ id: 'SavedViewList' });
/**
 * The roles a view may be shared with (P11-B201): active roles of the organization, id and name only, for the share
 * dialog of a holder of report.view.share who may not read the roles (role.record.view), e.g. the Business Head.
 */
export const SavedViewShareRoles = z
  .object({ roles: z.array(z.object({ id: z.string(), name: z.string() })) })
  .meta({ id: 'SavedViewShareRoles' });
export const SavedViewCopied = z
  .object({
    view: SavedView,
    /** Filter values of the original that the copy is made without (outside my access, or free text of the owner) */
    dropped: z.array(z.string()),
  })
  .meta({ id: 'SavedViewCopied' });
export { Withheld as SavedViewWithheld };
/** A run of a saved view: a builder view answers as the preview, a standard one as its report */
export const SavedViewResult = z
  .object({
    view: z.object({
      id: z.string(),
      name: z.string(),
      source: z.enum(['STANDARD', 'BUILDER']),
      report: z.string().nullable(),
    }),
    builder: ReportQueryResult.nullable(),
    report: ReportResult.nullable(),
    /** A filter of the view names a person, node or customer outside my access: no rows, "This view is limited to something outside your access" */
    restricted: z.boolean(),
  })
  .meta({ id: 'SavedViewResult' });
export const SavedViewDeleted = z.object({ id: z.string(), deleted: z.literal(true) }).meta({ id: 'SavedViewDeleted' });

/**
 * A query of the builder as a file (§6.1): the query of POST /reports/query, without page. Its period is fixed to days
 * when the job is made, so that a preset does not move while the file waits; "Create it again" asks anew.
 */
export const ExportQueryRequest = z
  .object({ source: z.object({ query: ReportQuery }).strict(), ...ExportFile })
  .strict()
  .meta({ id: 'ExportQueryRequest' });
