import type { IsoDay } from '../../common/dates.js';
import type {
  AGGREGATE_FNS,
  BUILDER_FIELD_TYPES,
  BUILDER_OPERATORS,
  FIELD_SENSITIVITIES,
} from '../../contracts/builder.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { CodedLabels, Labels, Preset } from '../reports/report-types.js';

/**
 * Shapes of the report builder (PHASE11_CONTRACT §5, B8). A dataset is code: its source, its fields, who its rows belong
 * to. The catalogue is the only place where SQL names come from; a field key of a request is only ever looked up in it.
 */
export type FieldType = (typeof BUILDER_FIELD_TYPES)[number];
export type Sensitivity = (typeof FIELD_SENSITIVITIES)[number];
export type Operator = (typeof BUILDER_OPERATORS)[number];
export type AggregateFn = (typeof AGGREGATE_FNS)[number];

/** What a dataset's source and field expressions may use: the organization's clock, and the limit of §4.2d. */
export type SourceContext = {
  tenantId: string;
  today: IsoDay;
  timezone: string;
  weekStart: number;
  /**
   * §4.2d: how the check-in distance of a visit is limited for this caller; null while the GPS module is not in effect
   * (every distance exact). The one thing of the caller in here: who it is and whom it may follow (P11-C72).
   */
  distance: DistanceRule | null;
};
export type DistanceRule = {
  /** a full 100, 100 to 10,000 m */
  limitM: number;
  /** "the caller sees this person's positions": the person itself, or in scope with gps.timeline.view */
  exact: (user: Prisma.Sql) => Prisma.Sql;
};

export type FieldDef = {
  key: string;
  labels: Labels;
  /** Terminology key of the organization that stands in place of the label */
  term?: string;
  type: FieldType;
  /** The value, from the row `s` of the dataset's source. Written in code, never from a request */
  sql: (s: Prisma.Sql, ctx: SourceContext) => Prisma.Sql;
  /** Every field says it; a dataset without it fails the registry test (§5.2) */
  sensitivity: Sensitivity;
  /** Keys the field needs besides those of the dataset (LOCATION: gps.timeline.view; RESTRICTED: the field's own) */
  requires?: string[];
  /** Module the field needs besides that of the dataset */
  module?: string;
  /** master: key of the organization's master list */
  list?: string;
  /** status: key of the workflow whose states are the codes */
  workflow?: string;
  /** status, master: fixed codes with their texts (when there is no list or workflow) */
  values?: CodedLabels;
  /** node: the tree it belongs to (scope of a filter on it) */
  tree?: string;
  /**
   * Free text that tells about a person: a name, a phone number or an e-mail. In the filters of a shared view only the
   * owner reads it (§5.4)
   */
  personal?: boolean;
  /** number: whole values (days), shown without decimals */
  whole?: boolean;
  /**
   * number: the places it is shown with; the value itself is rounded to them, so a filter, a sort or a group never
   * tells more than the cell (a position: 6, about 10 cm)
   */
  decimals?: number;
  /** Defaults by type; a field can switch one off */
  groupable?: boolean;
  sortable?: boolean;
  aggregatable?: boolean;
  /** A date or date-time field that the period can be on */
  dateField?: boolean;
  /** A custom field of the organization or a field of a published form */
  custom?: boolean;
};

/**
 * Who a row belongs to: the scope of the dataset's keys is part of the SQL through it (§5.3). Each part is a column of
 * the source; `ANY`: one part in scope is enough (a plan of a person or of a node), `ALL`: every part must be (a carried
 * visit shows the person it came from and the one it went to). A row whose part is empty never passes that part.
 */
export type OwnerPart =
  /** a person, by the rule of the figures (FigureAccess) */
  | { person: string }
  /** a node of a tree, by the rule of the figures */
  | { node: string; tree: string }
  /** a customer: its assigned person and its territory node, by the rule of the customer list */
  | {
      customer: {
        assigned: string;
        territory: string;
        /** the customer's own id (whose records a file holds) */ id?: string;
      };
    };
export type Owner = { parts: OwnerPart[]; join: 'ANY' | 'ALL' };
export const personOwner = (column = '__user'): Owner => ({ parts: [{ person: column }], join: 'ANY' });

export type RelationDef = {
  key: string;
  labels: Labels;
  /** The dataset of the related records */
  dataset: string;
  /** Column of the related dataset's source that holds the key (`__key`) of this dataset's row */
  parent: string;
  /** Instead of `parent`: the value (as text) that holds it, written in code (an entity reference, a parameter key) */
  parentSql?: (s: Prisma.Sql) => Prisma.Sql;
};

export type DatasetDef = {
  key: string;
  labels: Labels;
  term?: string;
  kind: 'CORE' | 'RECORD';
  /** null: a dataset of the core that needs no module (employees) */
  module: string | null;
  /** The view keys of the dataset; every row must be in the scope of each (§5.1) */
  viewKeys: string[];
  owner: Owner;
  /**
   * One SELECT with `__key` (text, unique), the owner's columns and whatever the fields read. Live rows of the
   * organization only (RLS holds all the same)
   */
  source(ctx: SourceContext): Prisma.Sql;
  fields: FieldDef[];
  /** Fields the period can be on, the first is the default */
  dateFields: string[];
  defaultPeriod: Preset | null;
  /** Records with a workflow: `days_in_state` and `ageing_bucket` (§5.5); `__id` and `__created` of the source */
  workflow?: { entityKey: string };
  /** Every row is location data (GPS days, geofence events): every field is LOCATION, every answer is logged */
  location?: boolean;
  relations?: RelationDef[];
  /** Custom fields of this target (`custom_field_schemas`) are fields of the dataset; `__custom` of the source */
  customTarget?: string;
  /**
   * Places among those custom fields (§4.2d, P11-B179, P11-B192). `PERSON`: the records are a person's (visits, expense
   * claims): a `geo` field and any field named like a position (`lat`, `checkInLat`, `long` …, `isPlaceKey`) is
   * LOCATION, decided by the row's person. `NONE`: such fields are not offered (tasks: their places are decided by the
   * creator, else the assignee, which the scope of the builder cannot follow yet; GAPS). Left out: places of things or of
   * the record (customers, employees, plans, entity records): geo fields LOCATION, other names as their type.
   */
  customPlaces?: 'PERSON' | 'NONE';
  /**
   * Keys a file of these rows needs besides `report.export.run` (§6.1: customers `customer.record.export`, expense claims
   * `exp.claim.export`); their scope cuts the rows of the file as the view keys do (P11-C84)
   */
  exportKeys?: string[];
};

const NAME = /^[a-z_][a-z0-9_]*$/;
/** A column of the source; the name is written in code and checked all the same. */
export const col =
  (name: string) =>
  (s: Prisma.Sql): Prisma.Sql => {
    if (!NAME.test(name)) throw new Error(`bad builder column: ${name}`);
    return Prisma.sql`${s}.${Prisma.raw(`"${name}"`)}`;
  };

export const NUMERIC: ReadonlySet<FieldType> = new Set(['number', 'money', 'percent', 'duration', 'km']);
/** meters: a distance limited by §4.2d, never added up or averaged, for nobody */
const ORDERED: ReadonlySet<FieldType> = new Set([...NUMERIC, 'meters', 'date', 'datetime', 'time']);
const CODED: ReadonlySet<FieldType> = new Set(['status', 'master', 'user', 'node', 'customer']);
export const isNumeric = (t: FieldType) => NUMERIC.has(t);
export const isDate = (t: FieldType) => t === 'date' || t === 'datetime';

/** The operators of a type (§5.3). */
export function operatorsOf(t: FieldType): Operator[] {
  const empty: Operator[] = ['isEmpty', 'isNotEmpty'];
  if (t === 'text') return ['eq', 'neq', 'in', 'notIn', 'contains', 'startsWith', ...empty];
  if (t === 'boolean') return ['eq', ...empty];
  if (CODED.has(t)) return ['eq', 'neq', 'in', 'notIn', ...empty];
  if (isDate(t))
    return ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between', ...empty, 'lastDays', 'thisWeek', 'thisMonth'];
  return ['eq', 'neq', 'in', 'notIn', 'gt', 'gte', 'lt', 'lte', 'between', ...empty];
}

/** The aggregate functions that take a field of this type; AVG and SUM of a percentage never (§5.3). */
export function aggregatesOf(f: Pick<FieldDef, 'type' | 'aggregatable' | 'groupable'>): AggregateFn[] {
  if (f.aggregatable === false) return [];
  const fns: AggregateFn[] = ['COUNT'];
  if (groupableOf(f)) fns.push('COUNT_DISTINCT');
  if (isNumeric(f.type) && f.type !== 'percent') fns.push('SUM', 'AVG');
  if (ORDERED.has(f.type)) fns.push('MIN', 'MAX');
  return fns;
}

export const groupableOf = (f: Pick<FieldDef, 'type' | 'groupable'>): boolean =>
  f.groupable ??
  (f.type !== 'number' && f.type !== 'money' && f.type !== 'km' && f.type !== 'duration' && f.type !== 'meters');
export const sortableOf = (f: Pick<FieldDef, 'sortable'>): boolean => f.sortable ?? true;
export const aggregatableOf = (f: Pick<FieldDef, 'type' | 'aggregatable' | 'groupable'>): boolean =>
  aggregatesOf(f).some((fn) => fn !== 'COUNT');
