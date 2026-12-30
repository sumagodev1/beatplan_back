import type { IsoDay } from '../../common/dates.js';
import type { FilterKind, PERIOD_PRESETS, REPORT_COLUMN_TYPES } from '../../contracts/insights.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { Visible } from '../../rbac/scope.service.js';
import type { ClosedWeek, FigureContext } from '../kpi/figures.service.js';
import type { Areas, Filters } from '../kpi/figure-reader.js';

/** Shapes of the report frame (PHASE11_CONTRACT §4, B6a). What a report IS comes from `report_definitions`. */
export type Labels = { en: string; hi?: string; mr?: string };
/** Fixed codes with their texts, in the order to show (a list: JSONB does not keep the order of keys) */
export type CodedLabels = { code: string; labels: Labels }[];
export type ColumnType = (typeof REPORT_COLUMN_TYPES)[number];
export type Preset = (typeof PERIOD_PRESETS)[number];

export type ColumnDef = {
  key: string;
  labels: Labels;
  /** What the column means, shown at its head */
  help?: Labels;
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
  /** Further modules, from the definition of the KPI behind the column (`withKpis`); never part of a stored report */
  modules?: string[];
  /** The KPI behind it is switched off or cannot be shown per row (`withKpis`): closed to everybody */
  off?: boolean;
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
  /** The same for a file, which is made in the background in parts of a few days */
  fileMaxDays: number;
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
  /**
   * Set by the reader when only a few people can have rows: nobody outside this list is needed. It makes the sources
   * fast and decides nothing: who may see a row is checked by the reader all the same.
   */
  only?: readonly string[] | null;
  /** The nodes below the asked places (`FigureReader.withAreas`) */
  areas?: Areas;
  /** Is the structure of the past complete for these filters? If not, no figure of a person and day is certain (§2.8a) */
  ready: boolean;
  /**
   * Set by the reader for a dataset with `within: 'SOURCE'`: "this fact counts", by the person, their places and the day
   * of the FACT. For rows that add up days, of which only some may lie in a node (§4.1).
   */
  inside?: (f: FactPlace) => Prisma.Sql;
};
export type FactPlace = Record<'user' | 'org' | 'territory' | 'day', Prisma.Sql>;

/** A row as the reader gives it: raw values by column key. */
export type RawRow = {
  key: string;
  userId: string | null;
  day: IsoDay;
  /** The day whose place of the person is shown, when it is not `day` (`__at` of the source) */
  placeDay?: IsoDay;
  values: Record<string, unknown>;
  reasons: Record<string, string>;
};

/** A further column of `source`; `of`: it says something about this column, so it is closed together with it */
export type Extra = string | { key: string; of: string };

/**
 * Where the rows of a report come from. `source` is one SELECT with `key` (text, unique in the report), `user_id`, `day`
 * (the day the row belongs to: it decides the place of the person) and one column per key in `columns`. It applies the
 * period and the own filters of the report, and NOTHING about who may see a row: that is the frame's, for every report.
 * Every table that is read for a period also gets `among`, so that a small team does not wait for the whole organization.
 */
export type ReportDataset = {
  key: string;
  /** Columns that `source` delivers */
  columns: readonly string[];
  /**
   * Of those, the ones that come with a reason column `<key>__r` (why a value is missing). A row that is not shown but
   * has such a reason makes the total unknown, never smaller (§2.6)
   */
  reasons?: readonly string[];
  /**
   * The rows of `source` are more than the report shows. `always`: a boolean column of `source`, true when values that
   * everybody with the report may see make the row; `also`: per column with keys of its own the boolean column that is
   * true when its value alone would make the row. Such a value counts only for whoever may see it.
   */
  presence?: { always: string; also: Readonly<Record<string, string>> };
  /** Columns that are only made for the rows of a page or a batch, by `late` */
  lateColumns?: readonly string[];
  /** Further columns of `source` that only `late` and `daysOf` read; they never reach an answer */
  extra?: readonly Extra[] | ((run: ReportRun) => readonly Extra[]);
  /** Columns that are a KPI written as SQL (`formulaSql`): column → code. Who may see them comes from `withKpis` */
  kpis?: Readonly<Record<string, string>>;
  /** Own filters that ask for the value of a column: only for whoever may see that column */
  filterColumns?: Readonly<Record<string, string>>;
  /** Columns of measures that the closure froze: a closed week has them although its live facts are not complete */
  frozen?: readonly string[];
  /** 'SOURCE': the source applies `run.inside` to every fact itself */
  within?: 'SOURCE';
  /** Condition on the value of a column as the caller sees it (a value that is closed to them matches nothing) */
  after?(run: ReportRun): { column: string; where: (value: Prisma.Sql) => Prisma.Sql } | null;
  /** Why the figures of the whole period are not complete: their totals are then empty with this reason (§2.6) */
  gap?(run: ReportRun): string | null;
  /**
   * With a gap: `user_id` and `day` of the rows that are missing because of it. Left out: rows are made from the figures
   * of single days, so with a gap they can always be missing
   */
  missing?(run: ReportRun): Prisma.Sql;
  /** Own filters it understands */
  filters: readonly string[];
  /** Rows that come from the daily facts: open changes are calculated first and `asOf` is that of the figures */
  figures?: boolean;
  source(run: ReportRun, tx: Tx): Promise<Prisma.Sql> | Prisma.Sql;
  /** The rows are expensive (for this run) and have few columns that only some answers need: they are made once per answer */
  once?: true | ((run: ReportRun) => boolean);
  /**
   * Text column of `source` for a row of which nobody can say whether it belongs to the report: BUILDING or RETENTION
   * (NULL = it does). `presence` must keep such a row out. The totals are then empty with this reason, and the answer is
   * `incomplete` for it
   */
  unsure?: string;
  /** Days that the KPI columns of a row cover; left out: its own day */
  daysOf?(run: ReportRun, row: RawRow): { from: IsoDay; to: IsoDay };
  /** Total of a column that is not a sum; `r(name)` is a column of `source`, empty in rows that are not shown */
  totals?(
    run: ReportRun,
    r: (name: string) => Prisma.Sql,
  ): Readonly<Record<string, { value: Prisma.Sql; /** column with the reason, if not its own */ reason?: string }>>;
  /** Fills `values` of `lateColumns` for these rows */
  late?(run: ReportRun, tx: Tx, rows: RawRow[]): Promise<void>;
};
