import type { IsoDay } from '../../common/dates.js';
import type { FilterKind, PERIOD_PRESETS, REPORT_COLUMN_TYPES } from '../../contracts/insights.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { PositionSql } from '../../rbac/position-access.js';
import type { Visible } from '../../rbac/scope.service.js';
import type { ClosedWeek, FigureContext } from '../kpi/figures.service.js';
import type { KpiFormula } from '../kpi/catalogue.js';
import type { Areas, Filters, Paths } from '../kpi/figure-reader.js';
import type { FigureAsk, FigurePage } from './report-figure-rows.js';
import type { PreparedRun } from './reports.service.js';

/** Shapes of the report frame (PHASE11_CONTRACT §4, B6a). What a report IS comes from `report_definitions`. */
/** Code of the rows without a value, where a definition has a text for them ("No outcome") */
export const NO_CODE = '-';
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
  /** `report.data.view` takes the place of `requires` too, in a report that it opens (`openWithDataView`); never for GPS or a phone */
  byDataView?: true;
  /** Entitlement module this column needs beside that of the report */
  module?: string;
  /** Further modules, from the definition of the KPI behind the column (`withKpis`); never part of a stored report */
  modules?: string[];
  /** The KPI behind it is switched off or cannot be shown per row (`withKpis`): closed to everybody */
  off?: boolean;
  /** The value is this KPI, calculated by FiguresService and by nothing else */
  kpi?: string;
  /** With `kpi`: one side of its value instead (a percentage: numerator = what counts, denominator = what it is of) */
  part?: 'numerator' | 'denominator';
  /** LABEL, LABELS: master list or states of a workflow of the organization with the texts, and codes with their own */
  list?: string;
  workflow?: string;
  /** Codes with texts that another module knows, by the name it registered them with (`ReportDatasets.registerTexts`) */
  texts?: string;
  values?: CodedLabels;
};
export type FilterDef = {
  key: string;
  labels: Labels;
  term?: string;
  kind: 'SELECT' | 'NUMBER' | 'BOOLEAN';
  /** SELECT: codes of a master list or of the states of a workflow of the organization, and fixed codes with their texts */
  list?: string;
  workflow?: string;
  texts?: string;
  values?: CodedLabels;
  /** SELECT: only one choice at a time */
  single?: true;
  /** NUMBER: whole numbers only */
  whole?: true;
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
/**
 * §4.2d: a METERS column is the distance as the viewer may see it. With "over" the value sent is the limit, so a sum, an
 * average or a KPI over it would give back what is left out (or mix limited and exact values): it is never added up,
 * neither as a total nor as a series of the chart, and it is no KPI. What breaks this, as column keys; a definition with
 * any is left out (`ReportDatasets.complete`), and the report builder refuses to save one.
 */
export function metersMisuse(def: Pick<ReportDef, 'columns' | 'chart' | 'detail'>): string[] {
  const all = [...def.columns, ...(def.detail?.columns ?? [])];
  const meters = new Set(all.filter((c) => c.type === 'METERS').map((c) => c.key));
  return [
    ...new Set([
      ...all.filter((c) => c.type === 'METERS' && (c.total !== undefined || c.kpi !== undefined)).map((c) => c.key),
      ...(def.chart?.series ?? []).filter((k) => meters.has(k)),
    ]),
  ];
}

/** The rows behind a row (`groupKey`): the same report with another dataset and other columns. */
export type DetailDef = Pick<ReportDef, 'dataset' | 'columns' | 'defaultColumns' | 'defaultSort'>;
/** A row of `report_definitions`. */
export type ReportDef = {
  code: string;
  labels: Labels;
  descriptions: Partial<Labels>;
  term: string | null;
  group: { key: string; labels: Labels };
  module: string;
  /** Modules of the view keys (the catalogue of keys): a report whose module is off opens for nobody, by no key (§4.1) */
  viewModules: string[];
  viewKeys: string[];
  /** Keys that a file needs besides `report.export.run`; the scope of each of them narrows the file */
  exportKeys: string[];
  dataset: string;
  columns: ColumnDef[];
  defaultColumns: string[];
  defaultSort: { key: string; dir: 'ASC' | 'DESC' };
  filters: FilterDef[];
  pickers: FilterKind[];
  tiles: string[];
  chart: ChartDef | null;
  detail: DetailDef | null;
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
  /** Common filters that no figure has: the rows of one customer, or of one beat */
  customerId: string | null;
  beatId: string | null;
  own: FilterValues;
  /** Key of the row whose rows are asked for (`DetailDef`) */
  group: string | null;
  includeInactive: boolean;
  /** The caller's openings of the report's rows: one of them is enough, each with all its keys */
  open: Visible[];
  /** The rows are for a file, which says no "still being prepared" (`ReportDataset.waits`) */
  file: boolean;
  /** Keys of the export, for a file only: rows that are figures are asked for with them as well (P11-C84) */
  fileKeys: readonly string[];
  /** Extra openings per column that needs keys of its own */
  columnOpen: ReadonlyMap<string, readonly Visible[]>;
  /**
   * §4.2d (B6d): the places of other people as this caller may see them, for METERS columns: exact, or limited. null =
   * the GPS module is not in effect: exact for everybody who may see the row.
   */
  positions: PositionSql | null;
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
  /**
   * Columns that the statement itself needs of every row, not only of those it shows: they order the rows, are added up,
   * or draw the chart (`orderedBy`, `addedUp`). A column of `lateColumns` that is not among them may be left out by `source`
   */
  needs: ReadonlySet<string>;
  /** Is the structure of the past complete for these filters? If not, no figure of a person and day is certain (§2.8a) */
  ready: boolean;
  /**
   * Set by the reader for a dataset with `within: 'SOURCE'`: "this fact counts", by the person, their places and the day
   * of the FACT. For rows that add up days, of which only some may lie in a node (§4.1).
   */
  inside?: (f: FactPlace) => Prisma.Sql;
};
/**
 * `paths`: the structure that a closed week keeps, for its frozen values; NULL on a day of no closed week (§2.7).
 * `lookedUp`: the trees whose place is `placeOn` for this person and day; what the run knows about people then answers it.
 */
export type FactPlace = Record<'user' | 'org' | 'territory' | 'day', Prisma.Sql> & {
  paths?: Paths;
  lookedUp?: readonly string[];
};
/** The KPI behind a column that `source` calculates; `plain`: only when the definition is one it can calculate */
export type SqlKpi = { code: string; plain?: (f: KpiFormula) => boolean };

/** A row as the reader gives it: raw values by column key. */
export type RawRow = {
  key: string;
  userId: string | null;
  /** The cell of a CUSTOMER column */
  customer: { id: string; code: string | null; name: string } | null;
  /** A shown figure of a closed week is another one today (§2.7) */
  changed: boolean;
  day: IsoDay;
  /** The day whose place of the person is shown, when it is not `day` (`__at` of the source) */
  placeDay?: IsoDay;
  values: Record<string, unknown>;
  reasons: Record<string, string>;
};

/** What decides whether the source calculates a KPI itself */
export type AskedKpis = { beatId: string | null; closed: boolean; own: Readonly<Record<string, unknown>> };
type SqlKpis = Readonly<Record<string, SqlKpi>>;
/** A further column of `source`; `of`: it says something about this column, so it is closed together with it */
export type Extra = string | { key: string; of: string };

/**
 * Where the rows of a report come from. `source` is one SELECT with `key` (text, unique in the report), `user_id`, `day`
 * (the day the row belongs to: it decides the place of the person) and one column per key in `columns`. It applies the
 * period and the own filters of the report, and NOTHING about who may see a row: that is the frame's, for every report.
 * Every table that is read for a period also gets `among`, so that a small team does not wait for the whole organization.
 */
export type ReportDataset = DatasetBase & (PeopleRows | RecordRows);
/**
 * PERSON: work of `user_id` on `day`. CUSTOMER: the customer in the column of that type; `user_id` is the person it was
 * assigned to, or null, and `__territory` the territory of the customer. Who may see a customer is decided by the
 * customer, not by the person. NODE: a node of the hierarchy, only for rows that are a breakdown of the figures
 * (`breakdown`).
 */
type PeopleRows = {
  subject?: 'PERSON' | 'CUSTOMER' | 'NODE';
  open?: undefined;
  search?: undefined;
  applies?: undefined;
};
/**
 * Rows that belong to no person of the hierarchy (the audit list): the frame checks nobody, so the dataset has to say
 * which rows `s` the caller may see; `source` delivers no `user_id`. Such a report can have no location data and no column with keys of its own: both
 * are decided by the person of a row.
 */
type RecordRows = {
  subject: 'RECORD';
  /** From `run.open`, which also holds the narrower scope of an export */
  open(run: ReportRun): Prisma.Sql;
  /**
   * Whose records these rows of a file are (§6.6), read after `late`: the people by whom `open` may have opened them, and
   * the customers that they name. A file is checked by them at the download; `open` must hold for a row whenever, for
   * every key of the opening by itself, one of its people is in the scope of that key.
   */
  subjects(rows: readonly RawRow[]): { userIds: string[]; customerIds: string[] };
  /** The scope that names a customer in a row now (null = none is named) */
  customers(run: ReportRun): Visible | null;
  /** Columns that are searched */
  search: readonly string[];
  /**
   * Common filters that `source` applies itself; a definition can offer no others, the frame applies none here. Never the
   * customer: that one is applied by the frame, to the column with the customer of a row.
   */
  applies?: readonly Exclude<FilterKind, 'CUSTOMER'>[];
  // these belong to the figures and days of a person, or to the frame's rule for customers: nobody would read them here
  gap?: undefined;
  missing?: undefined;
  after?: undefined;
  reasons?: undefined;
  presence?: undefined;
  frozen?: undefined;
  closedRows?: undefined;
  customer?: undefined;
};
type DatasetBase = {
  key: string;
  /**
   * The rows ARE the breakdown of the figures (RPT-14, 16, 17, §4.2c): people or child nodes of the chosen node, with the
   * KPI columns of the run, its filters and its order. No `source`: the frame asks `KpiBreakdownService`, so who is a
   * row, what it counts, the totals (the chosen node's own figures) and `hiddenPeople` are those of /kpis/breakdown, and
   * every figure keeps its own keys. `late` fills the other columns of a page.
   */
  breakdown?: {
    by: 'PEOPLE' | 'CHILD_NODES';
    tree: 'ORG_REPORTING' | 'TERRITORY';
    /** Own filter with level keys of the tree: the rows are all nodes of these levels below the chosen node instead */
    levels?: string;
    /** Own NUMBER filters → KPI: only rows whose value of that KPI is known and at least the number */
    atLeast?: Readonly<Record<string, string>>;
  };
  /**
   * The rows ARE another answer of the platform, a page at a time (RPT-23: the achievement route of each target, §4.2c).
   * No `source`: as for `breakdown`, the frame takes rows, totals and `hiddenPeople` from it, and the dataset applies who
   * may see a row (`run.open`, which for a file also holds the export keys) and writes the location log itself
   * (`FigureAsk`: not for a file).
   */
  pages?(tx: Tx, report: PreparedRun, o: FigureAsk): Promise<FigurePage>;
  /** With `pages`: the people open to the caller whose work is in the figures of the rows, for a file (§6.6) */
  behind?(tx: Tx, report: PreparedRun, o: { q?: string }): Promise<string[]>;
  /** With `pages`: the keys behind its values that are no keys of a column; a file is checked by each of them (§6.6) */
  keys?(tx: Tx, report: PreparedRun): Promise<string[]>;
  /**
   * The rows of the report are groups of the rows of this dataset: those are checked one by one, by their own person and
   * day, before they are counted. `sql` gives `key`, `day` and the columns from them (`FROM ${rows} w`).
   */
  groups?: { of: ReportDataset; sql: (run: ReportRun, rows: Prisma.Sql) => Prisma.Sql };
  /** Column (type CUSTOMER) with the customer of a row; `source` delivers the id. Name and code are also searched. */
  customer?: string;
  /** Columns that follow the order of the report, before the key of the row */
  then?: readonly string[];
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
  /**
   * Columns that are only made for the rows of a page or a batch, by `late`. One that is also in `columns` is delivered
   * by `source` too, with its reason, whenever the statement needs it (`ReportRun.needs`)
   */
  lateColumns?: readonly string[];
  /** Further columns of `source` that only `late` and `daysOf` read; they never reach an answer */
  extra?: readonly Extra[] | ((run: ReportRun) => readonly Extra[]);
  /** Columns that are a KPI written as SQL (`formulaSql`): column → KPI. Who may see them comes from `withKpis` */
  kpis?: SqlKpis | ((asked: AskedKpis) => SqlKpis);
  /** Own filters that ask for the value of a column: only for whoever may see that column */
  filterColumns?: Readonly<Record<string, string>>;
  /**
   * Own filters that read a column with keys of its own and are still open to everybody: for whom the column is closed
   * they choose by what is open (RPT-10 `state` → `visits`). What they chose still tells about the column, so a file keeps
   * its opening (§6.6).
   */
  filterUses?: Readonly<Record<string, string>>;
  /**
   * Columns of measures that the closure froze: a closed week has them although its live facts are not complete. `source`
   * then also delivers the value of today as `<key>__l` (§2.7)
   */
  frozen?: readonly string[];
  /** Of these: what the closure itself settles. A difference to today says nothing about a later change (§2.7) */
  settled?: readonly string[];
  /**
   * Single rows can be a closed week although the period is not: `<key>__l` is then always there, and the totals of the
   * period are those of today, as its figures are
   */
  closedRows?(run: ReportRun): boolean;
  /** 'SOURCE': the source applies `run.inside` to every fact itself */
  within?: 'SOURCE';
  /** Frozen values of a closed week count by the structure that the week keeps (`FactPlace.paths`, §2.7) */
  keptPaths?: true;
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
  /** Left out only with `groups` */
  source?(run: ReportRun, tx: Tx): Promise<Prisma.Sql> | Prisma.Sql;
  /** The rows are expensive (for this run) and have few columns that only some answers need: they are made once per answer */
  once?: true | ((run: ReportRun) => boolean);
  /**
   * Statements over many people use hash joins only (`isHashed`), unless this says no for the run. A hash join by the id
   * of a big table (visits, plan items) reads the whole table, of all organizations: such a table is looked up per row
   * (LATERAL … OFFSET 0), or not joined at all.
   */
  hashed?(run: ReportRun): boolean;
  /**
   * Text column of `source` for a row of which nobody can say whether it belongs to the report: BUILDING or RETENTION
   * (NULL = it does). `presence` must keep such a row out. The totals are then empty with this reason, and the answer is
   * `incomplete` for it
   */
  unsure?: string;
  /** Are rows of these days still being prepared (BUILDING)? Then no file can be made of them yet */
  waits?(run: ReportRun, tx: Tx): Promise<boolean>;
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
