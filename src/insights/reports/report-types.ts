import type { IsoDay } from '../../common/dates.js';
import type { FilterKind, PERIOD_PRESETS, REPORT_COLUMN_TYPES } from '../../contracts/insights.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { Visible } from '../../rbac/scope.service.js';
import type { ClosedWeek, FigureContext } from '../kpi/figures.service.js';
import type { Filters } from '../kpi/figure-reader.js';

/** Shapes of the report frame (PHASE11_CONTRACT §4, B6a). What a report IS comes from `report_definitions`. */
export type Labels = { en: string; hi?: string; mr?: string };
/** Fixed codes with their texts, in the order to show (a list: JSONB does not keep the order of keys) */
export type CodedLabels = { code: string; labels: Labels }[];
export type ColumnType = (typeof REPORT_COLUMN_TYPES)[number];
export type Preset = (typeof PERIOD_PRESETS)[number];

export type ColumnDef = {
  key: string;
  labels: Labels;
  /** Terminology key of the organization that stands in place of the label */
  term?: string;
  type: ColumnType;
  sortable?: boolean;
  /** SUM: added up over all rows; OWN: the dataset or the KPI engine has the total */
  total?: 'SUM' | 'OWN';
  /** Keys this column needs beside those of the report, whatever key opened the report */
  requires?: string[];
  /** Entitlement module this column needs beside that of the report */
  module?: string;
  /** The value is this KPI, calculated by FiguresService and by nothing else */
  kpi?: string;
  /** LABEL, LABELS: master list of the organization with the texts, or the texts themselves */
  list?: string;
  values?: CodedLabels;
};
export type FilterDef = {
  key: string;
  labels: Labels;
  term?: string;
  kind: 'SELECT' | 'NUMBER' | 'BOOLEAN';
  /** SELECT: codes of a master list of the organization, or fixed codes with their texts */
  list?: string;
  values?: CodedLabels;
  min?: number;
  max?: number;
};
export type ChartDef = {
  kind: 'BAR' | 'LINE' | 'SHARE';
  /** Points: one per day (`DAY`), or one per code of this column */
  by: string;
  /** Columns that are added up per point; `count` = number of rows */
  series: string[];
};
/** A row of `report_definitions`. */
export type ReportDef = {
  code: string;
  labels: Labels;
  descriptions: Partial<Labels>;
  term: string | null;
  group: { key: string; labels: Labels };
  module: string;
  viewKeys: string[];
  dataset: string;
  columns: ColumnDef[];
  defaultColumns: string[];
  defaultSort: { key: string; dir: 'ASC' | 'DESC' };
  filters: FilterDef[];
  pickers: FilterKind[];
  tiles: string[];
  chart: ChartDef | null;
  defaultPeriod: Preset;
  maxDays: number;
  settings: Record<string, unknown>;
  openWithDataView: boolean;
};

export type FilterValues = Record<string, boolean | number | string[]>;
/** One run of a report, after every check: whoever has it may read the rows. */
export type ReportRun = {
  def: ReportDef;
  c: FigureContext;
  /** The period of the request */
  days: { from: IsoDay; to: IsoDay };
  /** The period is exactly this closed week: its frozen facts are read, as every figure of that week does (§2.7) */
  closed: ClosedWeek | null;
  /** Edition of the daily facts for the rows */
  edition: 'LIVE' | 'CLOSED';
  filters: Filters;
  own: FilterValues;
  includeInactive: boolean;
  /** The caller's openings of the report's rows: one of them is enough, each with all its keys */
  open: Visible[];
  /** Extra openings per column that needs keys of its own */
  columnOpen: ReadonlyMap<string, Visible>;
  /** Columns of the answer, in its order, only those the caller may see */
  columns: ColumnDef[];
  /** Codes of master lists → texts in the caller's language, in the order of the list */
  lists: ReadonlyMap<string, ReadonlyMap<string, string>>;
};

/** A row as the reader gives it: raw values by column key. */
export type RawRow = {
  key: string;
  userId: string | null;
  day: IsoDay;
  values: Record<string, unknown>;
  reasons: Record<string, string>;
};

/**
 * Where the rows of a report come from. `source` is one SELECT with `key` (text, unique in the report), `user_id`, `day`
 * (the day the row belongs to: it decides the place of the person) and one column per key in `columns`. It applies the
 * period and the own filters of the report, and NOTHING about who may see a row: that is the frame's, for every report.
 */
export type ReportDataset = {
  key: string;
  /** Columns that `source` delivers */
  columns: readonly string[];
  /** Of those, the ones that come with a reason column `<key>__r` (why a value is missing) */
  reasons?: readonly string[];
  /** Columns that are only made for the rows of a page or a batch, by `late` */
  lateColumns?: readonly string[];
  /** Further columns of `source` that only `late` and `daysOf` read; they never reach an answer */
  extra?: readonly string[] | ((run: ReportRun) => readonly string[]);
  /** Why the figures of the whole period are not complete: their totals are then empty with this reason (§2.6) */
  gap?(run: ReportRun): string | null;
  /** Own filters it understands */
  filters: readonly string[];
  /** Rows that come from the daily facts: open changes are calculated first and `asOf` is that of the figures */
  figures?: boolean;
  source(run: ReportRun, tx: Tx): Promise<Prisma.Sql> | Prisma.Sql;
  /** Days that the KPI columns of a row cover; left out: its own day */
  daysOf?(run: ReportRun, row: RawRow): { from: IsoDay; to: IsoDay };
  /** Total of a column that is not a sum; alias `r` has the columns of `source` */
  totals?(run: ReportRun): Readonly<Record<string, Prisma.Sql>>;
  /** Fills `values` of `lateColumns` for these rows */
  late?(run: ReportRun, tx: Tx, rows: RawRow[]): Promise<void>;
};
