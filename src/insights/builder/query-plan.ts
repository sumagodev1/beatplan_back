import type { z } from 'zod';
import { AppError, type FieldIssue, invalid } from '../../common/errors/app-error.js';
import { BUILDER_LIMITS, type ReportQuery } from '../../contracts/builder.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Viewer } from '../kpi/catalogue.js';
import { figureDays, type FigureDays } from '../kpi/figure-period.js';
import { fieldOpen } from './catalogue.js';
import {
  type AggregateFn,
  aggregatesOf,
  type DatasetDef,
  type FieldDef,
  type FieldType,
  groupableOf,
  type RelationDef,
  isDate,
  isNumeric,
  type Operator,
  operatorsOf,
  sortableOf,
  type SourceContext,
} from './builder-types.js';
import type { BuilderTexts } from './builder-texts.js';

/**
 * The query plan of the builder (PHASE11_CONTRACT §5.3): checks a ReportQuery against the catalogue and makes its SQL.
 *
 * - A name in the SQL comes only from the catalogue or from here (`f0`, `g1`, `a2`): a field key of the request is only
 *   ever looked up. Every value is a parameter.
 * - Every column, filter, group, aggregate and sort is checked for the field's sensitivity: own query → 403
 *   FIELD_NOT_ALLOWED; a stored view (§5.4) leaves out its columns, groups, aggregates, rollups and sorts on such a
 *   field (`hidden`, each name once), a filter on one is refused.
 * - Scope is part of the SQL (`scope` of the caller); aggregates and subtotals count rows in scope only.
 */
export type Query = z.output<typeof ReportQuery>;
export type Mode = 'OWN' | 'STORED';
type Bucket = 'DAY' | 'WEEK' | 'MONTH';

/** A field as the SQL reads it: `alias` in the inner select; `day` for a date-time used by days. */
type Slot = { f: FieldDef; alias: string; day: boolean };
export type Output = {
  key: string;
  label: string;
  type: FieldType;
  kind: 'FIELD' | 'GROUP' | 'AGGREGATE' | 'ROLLUP';
  /** Name of the value in the answer's rows (made here) */
  alias: string;
  field?: FieldDef;
  fn?: AggregateFn;
  bucket?: Bucket;
};
/** A filter that names people, nodes or customers: their scope is checked before the answer (§5.4). */
export type IdFilter = { field: FieldDef; ids: string[]; path: string };
/**
 * `keyset`: rows after this `__key` in the order of `__key` (a large file, §6.2), not by offset; `owners`: each row also
 * names its owners (`__o<i>`, in the order of `Plan.ownerColumns`) so that a file can note whose records it holds.
 */
export type Page = { offset: number; limit: number; keyset?: { after: string | null }; owners?: boolean };
/** The owner columns of a dataset's rows: a person, a node of a tree, a customer (§6.6: whose records are in a file). */
export type OwnerColumn = { kind: 'user' } | { kind: 'node'; tree: string } | { kind: 'customer' };
export type Plan = {
  ds: DatasetDef;
  /** Every field the answer reads: their keys join the openings of the dataset (§5.1) */
  used: FieldDef[];
  /** Labels of what a stored view leaves out */
  hidden: string[];
  grouped: boolean;
  outputs: Output[];
  days: FigureDays | null;
  ids: IdFilter[];
  /** The location of people is read: the answer is logged (§5.2) */
  location: boolean;
  /** `related`: the scope of the related records of each rollup, in the order of `rollups` */
  sql: (scope: Prisma.Sql, page: Page, related?: readonly Prisma.Sql[]) => Prisma.Sql;
  /** §5.5: the related records each rollup reads; their keys, scope and ids are checked as the dataset's */
  rollups: RollupPlan[];
  /** The people whose rows the answer reads (of the dataset's person columns): the location log names them */
  people: (scope: Prisma.Sql) => Prisma.Sql;
  /** The owners a row can have, in the order of the `__o<i>` columns of `sql` with `owners` */
  ownerColumns: OwnerColumn[];
  /** Every owner (`k` = place in `ownerColumns`, `id`) of the rows in scope that pass the filters (a grouped file) */
  owners: (scope: Prisma.Sql, related?: readonly Prisma.Sql[]) => Prisma.Sql;
  /**
   * The owners (`k` = place in the rollup's `ownerColumns`, `id`) of the related records that rollup `i` (of `rollups`)
   * counts for the given rows (`parents` = their `__key`s), or for every row in scope that passes the filters (null)
   */
  rollupOwners: (
    i: number,
    scope: Prisma.Sql,
    related: readonly Prisma.Sql[],
    parents: readonly string[] | null,
  ) => Prisma.Sql;
  /** One row per row of a file (the groups, not their totals; aggregates alone: one), in no order (a count) */
  count: (scope: Prisma.Sql, related?: readonly Prisma.Sql[]) => Prisma.Sql;
  /** The distinct values of the first column (`v`) of the rows in scope that pass the filters */
  values: (scope: Prisma.Sql) => Prisma.Sql;
  chart: Query['chart'] | null;
};

/** `index`: the place of the rollup in the query (`rollups.<index>`); `ownerColumns` as `Plan.ownerColumns` */
export type RollupPlan = {
  index: number;
  rel: RelationDef;
  ds: DatasetDef;
  used: FieldDef[];
  ids: IdFilter[];
  ownerColumns: OwnerColumn[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const NUMBER = /^-?\d{1,15}(\.\d{1,6})?$/;
const ID_TYPES: ReadonlySet<FieldType> = new Set(['user', 'node', 'customer']);
const NO_VALUE: ReadonlySet<Operator> = new Set(['isEmpty', 'isNotEmpty', 'thisWeek', 'thisMonth']);
const LISTS: ReadonlySet<Operator> = new Set(['in', 'notIn']);

const validDay = (v: string) => {
  if (!DAY.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};

/** Is `v` a value of the type? (Checked before it becomes a parameter, so a wrong one is a 400, not a database error.) */
function valueOf(type: FieldType, v: unknown): string | number | boolean | null {
  switch (type) {
    case 'text':
    case 'status':
    case 'master':
      return typeof v === 'string' && v.length <= 200 ? v : null;
    case 'boolean':
      return typeof v === 'boolean' ? v : null;
    case 'date':
    case 'datetime':
      return typeof v === 'string' && validDay(v) ? v : null;
    case 'time':
      return typeof v === 'string' && HHMM.test(v) ? v : null;
    case 'user':
    case 'node':
    case 'customer':
      return typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : null;
    default:
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      return typeof v === 'string' && NUMBER.test(v) ? v : null;
  }
}

/** The SQL type a value of a field is compared as. */
const castOf = (t: FieldType): Prisma.Sql => {
  if (isNumeric(t) || t === 'meters') return Prisma.raw('numeric');
  if (isDate(t)) return Prisma.raw('date');
  if (t === 'boolean') return Prisma.raw('boolean');
  if (ID_TYPES.has(t)) return Prisma.raw('uuid');
  return Prisma.raw('text');
};

/** The value of a slot in the outer statement; `day`: the organization's day of a date-time. */
const ref = (s: Slot, day = false): Prisma.Sql =>
  Prisma.raw(`b.${s.alias}${day && s.f.type === 'datetime' ? '_d' : ''}`);

type Issue = (path: string, code: string, params?: Record<string, unknown>) => void;

export function plan(
  ds: DatasetDef,
  q: Query,
  viewer: Viewer,
  ctx: SourceContext,
  texts: BuilderTexts,
  mode: Mode,
  opts: {
    extra?: readonly FieldDef[];
    noDefaultPeriod?: boolean;
    /** §5.5: the dataset of a relation, and whether the person may open it */
    related?: (key: string) => DatasetDef | undefined;
    relatedOpen?: (d: DatasetDef) => boolean;
  } = {},
): Plan {
  const byKey = new Map([...ds.fields, ...(opts.extra ?? [])].map((f) => [f.key, f]));
  const issues: FieldIssue[] = [];
  const issue: Issue = (path, code, params) => {
    issues.push({ path, code, ...(params ? { params } : {}) });
  };
  const hidden: string[] = [];
  /** References of a stored view that were left out (a column's field, `aggregate:<n>`, `rollup:<n>`): a sort or a chart
   * series on them goes with them (P11-B192) */
  const leftOut = new Set<string>();
  const label = (f: FieldDef) => texts.text(f.labels, f.term);
  // §5.4: "with the label (or 'a field')": a restricted field of the organization does not even say its name
  const refusedName = (f: FieldDef) => (f.sensitivity === 'RESTRICTED' ? 'a field' : label(f));
  const refuse = (f: FieldDef, path: string) =>
    new AppError('FORBIDDEN', 'You may not use this field', {
      reason: 'FIELD_NOT_ALLOWED',
      field: f.sensitivity === 'RESTRICTED' ? null : f.key,
      label: refusedName(f),
      path,
    });

  /**
   * The field of a reference: unknown → 400 UNKNOWN_FIELD; without its permission → 403, or (`leaveOut`, a column or an
   * aggregate of a stored view) null and the label in `hidden`.
   */
  const lookup = (name: string, path: string, leaveOut = false): FieldDef | null => {
    const f = byKey.get(name);
    if (!f) {
      issue(path, 'UNKNOWN_FIELD');
      return null;
    }
    if (fieldOpen(f, viewer)) return f;
    if (leaveOut && mode === 'STORED') {
      hidden.push(refusedName(f));
      return null;
    }
    throw refuse(f, path);
  };

  const slots = new Map<string, Slot>();
  const slot = (f: FieldDef, day = false): Slot => {
    const s = slots.get(f.key) ?? { f, alias: `f${slots.size}`, day: false };
    s.day ||= day && f.type === 'datetime';
    slots.set(f.key, s);
    return s;
  };

  // ── period ─────────────────────────────────────────────
  const dateKey = q.dateField ?? ds.dateFields[0];
  let dateSlot: Slot | null = null;
  let days: FigureDays | null = null;
  const period = q.period ?? (ds.defaultPeriod && !opts.noDefaultPeriod ? { preset: ds.defaultPeriod } : undefined);
  if (q.dateField || period) {
    const f = dateKey ? lookup(dateKey, 'dateField') : null;
    if (!dateKey) issue('dateField', 'NO_DATE_FIELD');
    else if (f && !(f.dateField && isDate(f.type))) issue('dateField', 'NOT_A_DATE_FIELD');
    else if (f) dateSlot = slot(f, true);
    if (period && dateSlot) days = figureDays(period, ctx.today, ctx.weekStart);
  }

  // ── what is shown ──────────────────────────────────────
  const grouped = q.groupBy.length > 0 || q.aggregates.length > 0;
  if (grouped && q.columns.length) issue('columns', 'COLUMNS_WITH_GROUPS');
  if (!grouped && !q.columns.length) issue('columns', 'NOTHING_TO_SHOW');

  const outputs: Output[] = [];
  const groups: Group[] = [];
  q.columns.forEach((c, i) => {
    const path = `columns.${i}.field`;
    const before = hidden.length;
    const f = lookup(c.field, path, true);
    if (!f) {
      if (hidden.length > before) leftOut.add(c.field);
      return;
    }
    if (outputs.some((o) => o.key === f.key)) return issue(path, 'DUPLICATE');
    const s = slot(f);
    outputs.push({ key: f.key, label: c.label ?? label(f), type: f.type, kind: 'FIELD', alias: s.alias, field: f });
  });
  q.groupBy.forEach((g, i) => {
    const path = `groupBy.${i}.field`;
    const before = hidden.length;
    // a stored view: a group of a field I may not open is left out, as in its detail (P11-B197)
    const f = lookup(g.field, path, true);
    if (!f) {
      if (hidden.length > before) leftOut.add(g.field);
      return;
    }
    if (!groupableOf(f)) return issue(path, 'NOT_GROUPABLE');
    if (g.bucket && !isDate(f.type)) return issue(`groupBy.${i}.bucket`, 'NOT_A_DATE_FIELD');
    if (groups.some((x) => x.s.f.key === f.key)) return issue(path, 'DUPLICATE');
    // a moment is grouped by its day at least
    const bucket: Bucket | undefined = g.bucket ?? (f.type === 'datetime' ? 'DAY' : undefined);
    const s = slot(f, isDate(f.type));
    const out: Output = {
      key: f.key,
      label: label(f),
      type: bucket ? 'date' : f.type,
      kind: 'GROUP',
      alias: `g${groups.length}`,
      field: f,
      ...(bucket ? { bucket } : {}),
    };
    groups.push({ s, ...(bucket ? { bucket } : {}), out });
    outputs.push(out);
  });
  const aggs: Agg[] = [];
  q.aggregates.forEach((a, i) => {
    const path = `aggregates.${i}`;
    if (!a.field) {
      if (a.fn !== 'COUNT') return issue(`${path}.field`, 'REQUIRED');
      const out: Output = {
        key: `aggregate:${i}`,
        label: a.label ?? texts.text({ en: 'Count', hi: 'गिनती', mr: 'संख्या' }),
        type: 'number',
        kind: 'AGGREGATE',
        alias: `a${i}`,
        fn: 'COUNT',
      };
      aggs.push({ s: null, fn: 'COUNT', out });
      outputs.push(out);
      return;
    }
    const before = hidden.length;
    const f = lookup(a.field, `${path}.field`, true);
    if (!f) {
      if (hidden.length > before) leftOut.add(`aggregate:${i}`);
      return;
    }
    // §5.3: AVG of a percentage is refused (and SUM: a sum of percentages means nothing)
    if (!aggregatesOf(f).includes(a.fn)) return issue(`${path}.fn`, 'AGGREGATE_NOT_ALLOWED', { fn: a.fn });
    const s = slot(f);
    const out: Output = {
      key: `aggregate:${i}`,
      label: a.label ?? `${label(f)} (${a.fn.toLowerCase().replace('_', ' ')})`,
      type: a.fn === 'COUNT' || a.fn === 'COUNT_DISTINCT' ? 'number' : f.type,
      kind: 'AGGREGATE',
      alias: `a${i}`,
      field: f,
      fn: a.fn,
    };
    aggs.push({ s, fn: a.fn, out });
    outputs.push(out);
  });

  // ── rollups (§5.5) ─────────────────────────────────────
  type Rollup = Omit<RollupPlan, 'ownerColumns'> & {
    alias: string;
    fn: AggregateFn;
    value: Slot | null;
    conds: Prisma.Sql[];
    slots: Slot[];
  };
  const rollups: Rollup[] = [];
  q.rollups.forEach((r, i) => {
    const path = `rollups.${i}`;
    const rel = ds.relations?.find((x) => x.key === r.relation);
    const rd = rel ? opts.related?.(rel.dataset) : undefined;
    if (!rel || !rd) return issue(`${path}.relation`, 'UNKNOWN_FIELD');
    const relLabel = texts.text(rel.labels);
    // related records need the person's keys and scope too: a column of a stored view is left out, else refused
    const closed = (name: string) => {
      if (mode === 'STORED') {
        hidden.push(name);
        leftOut.add(`rollup:${i}`);
      } else
        throw new AppError('FORBIDDEN', 'You may not use these records', {
          reason: 'FIELD_NOT_ALLOWED',
          field: name === 'a field' ? null : r.relation,
          label: name,
          path,
        });
    };
    // P11-B181: positions of other records are no figure of a rollup, for anybody: not a value, not a limit, not a count
    // of records that are location data (asking again with other limits would reveal them, and nothing is logged)
    if (rd.location) return issue(`${path}.relation`, 'AGGREGATE_NOT_ALLOWED', { fn: r.fn });
    if (!(opts.relatedOpen?.(rd) ?? false)) return closed(relLabel);
    if (r.fn === 'COUNT_DISTINCT') return issue(`${path}.fn`, 'AGGREGATE_NOT_ALLOWED', { fn: r.fn });
    const byRel = new Map(rd.fields.map((f) => [f.key, f]));
    const own = new Map<string, Slot>();
    const rslot = (f: FieldDef, day = false): Slot => {
      const x = own.get(f.key) ?? { f, alias: `f${own.size}`, day: false };
      x.day ||= day && f.type === 'datetime';
      own.set(f.key, x);
      return x;
    };
    let value: Slot | null = null;
    let f: FieldDef | undefined;
    if (r.field) {
      f = byRel.get(r.field);
      if (!f) return issue(`${path}.field`, 'UNKNOWN_FIELD');
      // P11-B181: a position over other records has no meaning as a sum or minimum, for anybody (and needs no log)
      if (f.sensitivity === 'LOCATION') return issue(`${path}.field`, 'AGGREGATE_NOT_ALLOWED', { fn: r.fn });
      if (!fieldOpen(f, viewer)) return closed(refusedName(f));
      if (!aggregatesOf(f).includes(r.fn)) return issue(`${path}.fn`, 'AGGREGATE_NOT_ALLOWED', { fn: r.fn });
      // §4.2d: no rollup of a limited distance over other records (its rows are not in the answer to be limited)
      if (f.type === 'meters' && r.fn !== 'COUNT') return issue(`${path}.fn`, 'AGGREGATE_NOT_ALLOWED', { fn: r.fn });
      value = rslot(f);
    } else if (r.fn !== 'COUNT') return issue(`${path}.field`, 'REQUIRED');
    const conds: Prisma.Sql[] = [];
    const rids: IdFilter[] = [];
    for (const [j, x] of (r.filters ?? []).entries()) {
      const fp = `${path}.filters.${j}`;
      const g = byRel.get(x.field);
      if (!g) {
        issue(`${fp}.field`, 'UNKNOWN_FIELD');
        continue;
      }
      // a limit on a position of other records reveals it by asking again (P11-B181)
      if (g.sensitivity === 'LOCATION') {
        issue(`${fp}.field`, 'AGGREGATE_NOT_ALLOWED', { fn: r.fn });
        continue;
      }
      // a limit on a value one may not see tells something about it: refused, also in a stored view
      if (!fieldOpen(g, viewer)) throw refuse(g, `${fp}.field`);
      if (!operatorsOf(g.type).includes(x.op)) {
        issue(`${fp}.op`, 'OPERATOR_NOT_ALLOWED', { op: x.op });
        continue;
      }
      const cond = filterSql(g, rslot(g, isDate(g.type)), x.op, x.value, `${fp}.value`, issue, ctx);
      if (!cond) continue;
      conds.push(cond.sql);
      if (cond.ids.length) rids.push({ field: g, ids: cond.ids, path: `${fp}.value` });
    }
    const alias = `r${i}`;
    const fnLabel = r.fn.toLowerCase();
    const out: Output = {
      key: `rollup:${i}`,
      label: r.label ?? (f ? `${relLabel}: ${label(f)} (${fnLabel})` : `${relLabel} (${fnLabel})`),
      type: r.fn === 'COUNT' ? 'number' : f!.type,
      kind: 'ROLLUP',
      alias,
      ...(f ? { field: f } : {}),
      fn: r.fn,
    };
    outputs.push(out);
    if (grouped) aggs.push({ s: null, fn: r.fn, out, rollup: alias });
    rollups.push({
      index: i,
      rel,
      ds: rd,
      used: [...own.values()].map((x) => x.f),
      ids: rids,
      alias,
      fn: r.fn,
      value,
      conds,
      slots: [...own.values()],
    });
  });

  // ── filters (AND) ──────────────────────────────────────
  const where: Prisma.Sql[] = [];
  const ids: IdFilter[] = [];
  q.filters.forEach((x, i) => {
    const path = `filters.${i}`;
    const f = lookup(x.field, `${path}.field`);
    if (!f) return;
    if (!operatorsOf(f.type).includes(x.op)) return issue(`${path}.op`, 'OPERATOR_NOT_ALLOWED', { op: x.op });
    const s = slot(f, isDate(f.type));
    const cond = filterSql(f, s, x.op, x.value, `${path}.value`, issue, ctx);
    if (!cond) return;
    where.push(cond.sql);
    if (cond.ids.length) ids.push({ field: f, ids: cond.ids, path: `${path}.value` });
  });

  // ── sort ───────────────────────────────────────────────
  const order: { out: Output; dir: 'ASC' | 'DESC' }[] = [];
  const sortSlots: { s: Slot; dir: 'ASC' | 'DESC' }[] = [];
  q.sort.forEach((x, i) => {
    const path = `sort.${i}.by`;
    // a stored view: the order by a part that was left out goes with it
    if (leftOut.has(x.by)) return;
    const out = outputs.find((o) => o.key === x.by);
    if (out) {
      if (out.field && (out.kind === 'FIELD' || out.kind === 'GROUP') && !sortableOf(out.field))
        return issue(path, 'NOT_SORTABLE');
      order.push({ out, dir: x.dir });
      return;
    }
    if (x.by.startsWith('aggregate:') || x.by.startsWith('rollup:')) return issue(path, 'UNKNOWN_FIELD');
    // a field that is not shown: only rows can be ordered by it, and only with its permission (a stored view: the order
    // goes and the field is named, as in its detail and copy)
    const before = hidden.length;
    const f = lookup(x.by, path, true);
    if (!f) {
      if (hidden.length > before) leftOut.add(x.by);
      return;
    }
    if (grouped) return issue(path, 'NOT_IN_GROUPS');
    if (!sortableOf(f)) return issue(path, 'NOT_SORTABLE');
    sortSlots.push({ s: slot(f), dir: x.dir });
  });

  // ── chart ──────────────────────────────────────────────
  // a stored view: a series of an aggregate that was left out goes with it, the chart with its last series or its group
  const ys = q.chart ? q.chart.y.filter((y) => !leftOut.has(y)) : [];
  const chart = q.chart && ys.length && !leftOut.has(q.chart.x) ? { ...q.chart, y: ys } : null;
  if (chart) {
    if (!groups.length) issue('chart', 'NEEDS_GROUPS');
    else {
      if (!groups.some((g) => g.out.key === chart.x)) issue('chart.x', 'UNKNOWN_FIELD');
      chart.y.forEach((y, i) => {
        const a = aggs.find((x) => x.out.key === y && x.out.kind === 'AGGREGATE');
        if (!a) issue(`chart.y.${i}`, 'UNKNOWN_FIELD');
        // §4.2d: no chart series of a limited distance (MIN / MAX of it); a count of rows is no distance
        else if (a.out.type === 'meters') issue(`chart.y.${i}`, 'AGGREGATE_NOT_ALLOWED', { fn: a.out.fn });
      });
    }
  }
  if (issues.length) throw invalid('The query cannot be run', issues);
  if (hidden.length && !outputs.some((o) => o.kind !== 'GROUP'))
    // nothing of the view is left to show: the person is told so, not given an empty table
    throw new AppError('FORBIDDEN', 'You may not see any column of this view', {
      reason: 'FIELD_NOT_ALLOWED',
      label: hidden[0],
    });

  const used = [...slots.values()].map((s) => s.f);
  const location = !!ds.location || used.some((f) => f.sensitivity === 'LOCATION');

  // ── SQL ────────────────────────────────────────────────
  const inner = (scope: Prisma.Sql, related?: readonly Prisma.Sql[]) => {
    const cols = slotColumns([...slots.values()], ctx);
    const joins = related ? rollups.map((r, i) => rollupJoin(r, related[i] ?? Prisma.sql`FALSE`, ctx)) : [];
    const rolled = related ? rollups.flatMap((r) => rollupColumns(r.alias, r.fn)) : [];
    const conds = [scope];
    if (days && dateSlot) {
      const v = dateSlot.f.sql(Prisma.sql`s`, ctx);
      const day = dateSlot.f.type === 'datetime' ? Prisma.sql`(${v} AT TIME ZONE ${ctx.timezone})::date` : v;
      conds.push(Prisma.sql`${day} BETWEEN ${days.from}::date AND ${days.to}::date`);
    }
    const people = persons.map((c, i) => Prisma.sql`s.${Prisma.raw(`"${c}"`)} AS ${Prisma.raw(`__p${i}`)}`);
    const owned = owners.map((c, i) => Prisma.sql`s.${Prisma.raw(`"${c}"`)} AS ${Prisma.raw(`__o${i}`)}`);
    return Prisma.sql`SELECT ${Prisma.join([Prisma.sql`s.__key AS __key`, ...cols, ...rolled, ...people, ...owned], ', ')}
        FROM (${ds.source(ctx)}) s ${joins.length ? Prisma.join(joins, ' ') : Prisma.empty} WHERE ${Prisma.join(conds, ' AND ')}`;
  };
  const persons = ds.owner.parts.flatMap((x) => ('person' in x ? [x.person] : []));
  for (const c of persons) if (!/^__[a-z0-9_]+$/.test(c)) throw new Error(`bad owner column: ${c}`);
  // whose records a row is: its people, nodes and customers (a customer part names its own id column, if it has one)
  const ownerParts = ownerPartsOf(ds);
  const owners = ownerParts.map(([c]) => c);
  const ownerOut = owners.map((_, i) => Prisma.raw(`b.__o${i}`));
  const filtered = where.length ? Prisma.sql`WHERE ${Prisma.join(where, ' AND ')}` : Prisma.empty;

  const sql = grouped
    ? (scope: Prisma.Sql, page: Page, related: readonly Prisma.Sql[] = []) =>
        groupedSql(inner(scope, related), filtered, groups, aggs, order, ctx, page)
    : (scope: Prisma.Sql, page: Page, related: readonly Prisma.Sql[] = []) => {
        const by = [
          ...order.map((o) => Prisma.sql`b.${Prisma.raw(o.out.alias)} ${Prisma.raw(o.dir)} NULLS LAST`),
          ...sortSlots.map((o) => Prisma.sql`b.${Prisma.raw(o.s.alias)} ${Prisma.raw(o.dir)} NULLS LAST`),
          ...(dateSlot && !order.length && !sortSlots.length
            ? [Prisma.sql`b.${Prisma.raw(dateSlot.alias)} DESC NULLS LAST`]
            : []),
          Prisma.sql`b.__key`,
        ];
        const shown = [
          ...outputs.map((o) => Prisma.sql`b.${Prisma.raw(o.alias)}`),
          ...(page.owners ? [Prisma.sql`b.__key`, ...ownerOut] : []),
        ];
        if (page.keyset) {
          // a large file (§6.2): by the key alone, from where the last batch ended; no count over all rows
          const after = page.keyset.after;
          const cond =
            after === null
              ? Prisma.empty
              : Prisma.sql`${filtered.sql ? Prisma.sql`AND` : Prisma.sql`WHERE`} b.__key > ${after}`;
          return Prisma.sql`SELECT ${Prisma.join(shown, ', ')}, NULL::int AS __level
              FROM (${inner(scope, related)}) b ${filtered} ${cond}
             ORDER BY b.__key
             LIMIT ${page.limit}`;
        }
        return Prisma.sql`SELECT ${Prisma.join(shown, ', ')}, count(*) OVER () AS __total, NULL::int AS __level
            FROM (${inner(scope, related)}) b ${filtered}
           ORDER BY ${Prisma.join(by, ', ')}
           LIMIT ${page.limit} OFFSET ${page.offset}`;
      };
  const ownersOf = (scope: Prisma.Sql, related: readonly Prisma.Sql[] = []) =>
    owners.length
      ? Prisma.sql`SELECT DISTINCT o.k, o.id::text AS id FROM (${inner(scope, related)}) b
          CROSS JOIN LATERAL (VALUES ${Prisma.join(
            ownerOut.map((c, i) => Prisma.sql`(${i}::int, ${c}::uuid)`),
            ', ',
          )}) o(k, id) ${filtered.sql ? Prisma.sql`${filtered} AND o.id IS NOT NULL` : Prisma.sql`WHERE o.id IS NOT NULL`}`
      : Prisma.sql`SELECT NULL::int AS k, NULL::text AS id WHERE FALSE`;

  const count = (scope: Prisma.Sql, related: readonly Prisma.Sql[] = []) =>
    grouped
      ? groupedCount(inner(scope, related), filtered, groups, ctx)
      : Prisma.sql`SELECT 1 FROM (${inner(scope, related)}) b ${filtered}`;
  const rollupOwners = (
    i: number,
    scope: Prisma.Sql,
    related: readonly Prisma.Sql[],
    parents: readonly string[] | null,
  ) => {
    const r = rollups[i]!;
    const parts = ownerPartsOf(r.ds);
    if (!parts.length) return Prisma.sql`SELECT NULL::int AS k, NULL::text AS id WHERE FALSE`;
    const parent = r.rel.parentSql ? r.rel.parentSql(Prisma.sql`s`) : Prisma.sql`s.${Prisma.raw(`"${r.rel.parent}"`)}`;
    const cols = [
      Prisma.sql`(${parent})::text AS __parent`,
      ...slotColumns(r.slots, ctx),
      ...parts.map(([c], j) => Prisma.sql`s.${Prisma.raw(`"${c}"`)} AS ${Prisma.raw(`__o${j}`)}`),
    ];
    const rows =
      parents === null
        ? Prisma.sql`b.__parent IN (SELECT b.__key::text FROM (${inner(scope, related)}) b ${filtered})`
        : Prisma.sql`b.__parent = ANY(${[...parents]}::text[])`;
    const conds = [...r.conds, rows, Prisma.sql`o.id IS NOT NULL`];
    return Prisma.sql`SELECT DISTINCT o.k, o.id::text AS id
        FROM (SELECT ${Prisma.join(cols, ', ')} FROM (${r.ds.source(ctx)}) s WHERE ${related[i] ?? Prisma.sql`FALSE`}) b
        CROSS JOIN LATERAL (VALUES ${Prisma.join(
          parts.map((_, j) => Prisma.sql`(${j}::int, ${Prisma.raw(`b.__o${j}`)}::uuid)`),
          ', ',
        )}) o(k, id)
       WHERE ${Prisma.join(conds, ' AND ')}`;
  };

  const people = (scope: Prisma.Sql) =>
    persons.length
      ? Prisma.sql`SELECT DISTINCT p::text AS id FROM (${inner(scope)}) b
          CROSS JOIN LATERAL unnest(ARRAY[${Prisma.join(
            persons.map((_, i) => Prisma.raw(`b.__p${i}`)),
            ', ',
          )}]::uuid[]) p ${filtered.sql ? Prisma.sql`${filtered} AND p IS NOT NULL` : Prisma.sql`WHERE p IS NOT NULL`}`
      : Prisma.sql`SELECT NULL::text AS id WHERE FALSE`;
  const first = outputs[0] ?? { alias: '__key' };
  const values = (scope: Prisma.Sql) =>
    Prisma.sql`SELECT DISTINCT b.${Prisma.raw(first.alias)} AS v FROM (${inner(scope)}) b
      ${filtered.sql ? Prisma.sql`${filtered} AND` : Prisma.sql`WHERE`} b.${Prisma.raw(first.alias)} IS NOT NULL`;

  return {
    ds,
    used,
    hidden: [...new Set(hidden)],
    grouped,
    outputs,
    days,
    ids,
    location,
    sql,
    rollups: rollups.map(({ index, rel, ds: d, used: u, ids: x }) => ({
      index,
      rel,
      ds: d,
      used: u,
      ids: x,
      ownerColumns: ownerPartsOf(d).map(([, k]) => k),
    })),
    people,
    ownerColumns: ownerParts.map(([, k]) => k),
    owners: ownersOf,
    rollupOwners,
    count,
    values,
    chart,
  };
}

/** Whose records a row of `ds` is: its people, nodes and customers (a customer part names its own id column, if any) */
function ownerPartsOf(ds: DatasetDef): [string, OwnerColumn][] {
  const parts = ds.owner.parts.flatMap((x): [string, OwnerColumn][] =>
    'person' in x
      ? [[x.person, { kind: 'user' }]]
      : 'node' in x
        ? [[x.node, { kind: 'node', tree: x.tree }]]
        : x.customer.id
          ? [[x.customer.id, { kind: 'customer' }]]
          : [],
  );
  for (const [c] of parts) if (!/^__[a-z0-9_]+$/.test(c)) throw new Error(`bad owner column: ${c}`);
  return parts;
}

type Group = { s: Slot; bucket?: Bucket; out: Output };
/** `rollup`: an aggregate of the per-row values of a rollup over the rows of a group */
type Agg = { s: Slot | null; fn: AggregateFn; out: Output; rollup?: string };

/** The columns of the slots, read from the source `s` (and the organization's day of a date-time) */
function slotColumns(slots: readonly Slot[], ctx: SourceContext): Prisma.Sql[] {
  const src = Prisma.sql`s`;
  return slots.flatMap((s) => {
    const value = s.f.sql(src, ctx);
    const one = Prisma.sql`${value} AS ${Prisma.raw(s.alias)}`;
    if (!s.day) return [one];
    return [one, Prisma.sql`(${value} AT TIME ZONE ${ctx.timezone})::date AS ${Prisma.raw(`${s.alias}_d`)}`];
  });
}

/**
 * §5.5: the related records of each row, one level deep, in the person's scope of their dataset and with the rollup's
 * filters, aggregated per parent row and joined to it (one hash join, not a query per row).
 */
function rollupJoin(
  r: {
    rel: RelationDef;
    ds: DatasetDef;
    alias: string;
    fn: AggregateFn;
    value: Slot | null;
    conds: Prisma.Sql[];
    slots: Slot[];
  },
  scope: Prisma.Sql,
  ctx: SourceContext,
): Prisma.Sql {
  if (!r.rel.parentSql && !/^__[a-z0-9_]+$/.test(r.rel.parent)) throw new Error(`bad parent column: ${r.rel.parent}`);
  const v = r.value ? ref(r.value) : null;
  const agg =
    r.fn === 'COUNT'
      ? Prisma.sql`count(${v ?? Prisma.raw('*')}) AS v`
      : r.fn === 'AVG'
        ? Prisma.sql`sum(${v!}) AS v, count(${v!}) AS c`
        : Prisma.sql`${Prisma.raw(r.fn.toLowerCase())}(${v!}) AS v`;
  const parent = r.rel.parentSql ? r.rel.parentSql(Prisma.sql`s`) : Prisma.sql`s.${Prisma.raw(`"${r.rel.parent}"`)}`;
  const cols = [Prisma.sql`(${parent})::text AS __parent`, ...slotColumns(r.slots, ctx)];
  const where = r.conds.length ? Prisma.sql`WHERE ${Prisma.join(r.conds, ' AND ')}` : Prisma.empty;
  const a = Prisma.raw(r.alias);
  return Prisma.sql`LEFT JOIN (
      SELECT b.__parent, ${agg}
        FROM (SELECT ${Prisma.join(cols, ', ')} FROM (${r.ds.source(ctx)}) s WHERE ${scope}) b
       ${where}
       GROUP BY b.__parent
    ) ${a} ON ${a}.__parent = s.__key`;
}

/** The value of a rollup on its row: a count or sum of no records is 0 (P11-B155) */
function rollupColumns(alias: string, fn: AggregateFn): Prisma.Sql[] {
  const a = Prisma.raw(alias);
  if (fn === 'AVG')
    return [
      Prisma.sql`${a}.v / NULLIF(${a}.c, 0) AS ${a}`,
      Prisma.sql`${a}.v AS ${Prisma.raw(`${alias}_s`)}`,
      Prisma.sql`COALESCE(${a}.c, 0) AS ${Prisma.raw(`${alias}_c`)}`,
    ];
  if (fn === 'COUNT' || fn === 'SUM') return [Prisma.sql`COALESCE(${a}.v, 0) AS ${a}`];
  return [Prisma.sql`${a}.v AS ${a}`];
}

/** The condition of one filter over the inner select `b`, or null (and an issue) for a wrong value. */
function filterSql(
  f: FieldDef,
  s: Slot,
  op: Operator,
  raw: unknown,
  path: string,
  issue: Issue,
  ctx: SourceContext,
): { sql: Prisma.Sql; ids: string[] } | null {
  const v = ref(s, true);
  const cast = castOf(f.type);
  const bad = (code = 'WRONG_VALUE') => {
    issue(path, code);
    return null;
  };
  if (NO_VALUE.has(op)) {
    if (raw !== undefined) return bad('NO_VALUE_EXPECTED');
    const empty = f.type === 'text' ? Prisma.sql`(${v} IS NULL OR ${v} = '')` : Prisma.sql`${v} IS NULL`;
    if (op === 'isEmpty') return { sql: empty, ids: [] };
    if (op === 'isNotEmpty') return { sql: Prisma.sql`NOT ${empty}`, ids: [] };
    const d = figureDays({ preset: op === 'thisWeek' ? 'THIS_WEEK' : 'THIS_MONTH' }, ctx.today, ctx.weekStart);
    return { sql: Prisma.sql`${v} BETWEEN ${d.from}::date AND ${d.to}::date`, ids: [] };
  }
  if (op === 'lastDays') {
    const n = typeof raw === 'number' ? raw : Number.NaN;
    if (!Number.isInteger(n) || n < 1 || n > BUILDER_LIMITS.days) return bad('OUT_OF_RANGE');
    // the last n days up to the organization's today, today included
    return { sql: Prisma.sql`${v} BETWEEN (${ctx.today}::date - ${n - 1}::int) AND ${ctx.today}::date`, ids: [] };
  }
  if (LISTS.has(op)) {
    if (!Array.isArray(raw) || !raw.length) return bad();
    const vals = raw.map((x) => valueOf(f.type, x));
    if (vals.some((x) => x === null)) return bad();
    const list = Prisma.sql`ARRAY[${Prisma.join(
      vals.map((x) => Prisma.sql`${x}::${cast}`),
      ', ',
    )}]`;
    const ids = ID_TYPES.has(f.type) ? [...new Set(vals as string[])] : [];
    return op === 'in'
      ? { sql: Prisma.sql`${v} = ANY(${list})`, ids }
      : { sql: Prisma.sql`(${v} IS NULL OR ${v} <> ALL(${list}))`, ids };
  }
  if (op === 'between') {
    if (!Array.isArray(raw) || raw.length !== 2) return bad();
    const [a, b] = raw.map((x) => valueOf(f.type, x));
    if (a === null || b === null || a === undefined || b === undefined) return bad();
    return { sql: Prisma.sql`${v} BETWEEN ${a}::${cast} AND ${b}::${cast}`, ids: [] };
  }
  if (Array.isArray(raw)) return bad();
  const x = valueOf(f.type, raw);
  if (x === null) return bad();
  const ids = ID_TYPES.has(f.type) ? [x as string] : [];
  switch (op) {
    case 'eq':
      return { sql: Prisma.sql`${v} = ${x}::${cast}`, ids };
    case 'neq':
      return { sql: Prisma.sql`${v} IS DISTINCT FROM ${x}::${cast}`, ids };
    case 'contains':
    case 'startsWith': {
      // the person's text is a value, its wildcards are plain characters
      const like = String(x).replace(/[\\%_]/g, (c) => `\\${c}`);
      const pattern = op === 'contains' ? `%${like}%` : `${like}%`;
      return { sql: Prisma.sql`${v} ILIKE ${pattern} ESCAPE '\\'`, ids: [] };
    }
    case 'gt':
      return { sql: Prisma.sql`${v} > ${x}::${cast}`, ids: [] };
    case 'gte':
      return { sql: Prisma.sql`${v} >= ${x}::${cast}`, ids: [] };
    case 'lt':
      return { sql: Prisma.sql`${v} < ${x}::${cast}`, ids: [] };
    case 'lte':
      return { sql: Prisma.sql`${v} <= ${x}::${cast}`, ids: [] };
    default:
      return bad('OPERATOR_NOT_ALLOWED');
  }
}

/** The value of a group in SQL: a date by its bucket (the week starts on the organization's day). */
function groupValue(g: Group, ctx: SourceContext): Prisma.Sql {
  const v = ref(g.s, true);
  switch (g.bucket) {
    case 'WEEK':
      return Prisma.sql`(${v} - ((EXTRACT(ISODOW FROM ${v})::int - ${ctx.weekStart}::int + 7) % 7))`;
    case 'MONTH':
      return Prisma.sql`date_trunc('month', ${v})::date`;
    default:
      return v;
  }
}

function aggregateSql(a: Agg): Prisma.Sql {
  if (a.rollup) {
    const r = (x = '') => Prisma.raw(`b.${a.rollup!}${x}`);
    if (a.fn === 'AVG') return Prisma.sql`sum(${r('_s')}) / NULLIF(sum(${r('_c')}), 0)`;
    if (a.fn === 'MIN') return Prisma.sql`min(${r()})`;
    if (a.fn === 'MAX') return Prisma.sql`max(${r()})`;
    return Prisma.sql`sum(${r()})`;
  }
  if (!a.s) return Prisma.sql`count(*)`;
  const v = ref(a.s);
  switch (a.fn) {
    case 'COUNT':
      return Prisma.sql`count(${v})`;
    case 'COUNT_DISTINCT':
      return Prisma.sql`count(DISTINCT ${v})`;
    case 'SUM':
      return Prisma.sql`sum(${v})`;
    case 'AVG':
      return Prisma.sql`avg(${v})`;
    case 'MIN':
      return Prisma.sql`min(${v})`;
    case 'MAX':
      return Prisma.sql`max(${v})`;
  }
}

/** The rows of a grouped file without their order: the groups of every level (not the totals); aggregates alone: one */
function groupedCount(inner: Prisma.Sql, filtered: Prisma.Sql, groups: Group[], ctx: SourceContext) {
  const n = groups.length;
  if (!n) return Prisma.sql`SELECT 1`;
  const values = groups.map((g) => Prisma.sql`${groupValue(g, ctx)} AS ${Prisma.raw(g.out.alias)}`);
  const cols = groups.map((g) => Prisma.sql`b.${Prisma.raw(g.out.alias)}`);
  return Prisma.sql`SELECT 1 FROM (SELECT b.*, ${Prisma.join(values, ', ')} FROM (${inner}) b ${filtered}) b
    GROUP BY ROLLUP (${Prisma.join(cols, ', ')})
    HAVING (${Prisma.join(
      cols.map((x) => Prisma.sql`(1 - GROUPING(${x}))`),
      ' + ',
    )}) > 0`;
}

/**
 * Groups with subtotals per level (§5.3): GROUP BY ROLLUP. `__level` = the number of group fields a row has (0 = the
 * totals). Rows are ordered level by level, the subtotal of a group before its members; a level is ordered by its own
 * value, or by an aggregate of its subtotal row when the sort says so. `__groups` = groups of the finest level, so that
 * more than the limit is refused instead of shown in part.
 */
function groupedSql(
  inner: Prisma.Sql,
  filtered: Prisma.Sql,
  groups: Group[],
  aggs: Agg[],
  order: { out: Output; dir: 'ASC' | 'DESC' }[],
  ctx: SourceContext,
  page: Page,
): Prisma.Sql {
  const n = groups.length;
  // the value of each group is a column of the rows first: GROUP BY and GROUPING() take columns, not output names
  const values = groups.map((g) => Prisma.sql`${groupValue(g, ctx)} AS ${Prisma.raw(g.out.alias)}`);
  const names = groups.map((g) => Prisma.raw(g.out.alias));
  const cols = names.map((x) => Prisma.sql`b.${x}`);
  const gCols = names.map((x) => Prisma.sql`b.${x} AS ${x}`);
  const aCols = aggs.map((a) => Prisma.sql`${aggregateSql(a)} AS ${Prisma.raw(a.out.alias)}`);
  const level = n
    ? Prisma.sql`(${Prisma.join(
        cols.map((x) => Prisma.sql`(1 - GROUPING(${x}))`),
        ' + ',
      )})`
    : Prisma.sql`0`;
  const groupBy = n ? Prisma.sql`GROUP BY ROLLUP (${Prisma.join(cols, ', ')})` : Prisma.empty;
  const rows = values.length
    ? Prisma.sql`(SELECT b.*, ${Prisma.join(values, ', ')} FROM (${inner}) b ${filtered})`
    : Prisma.sql`(SELECT b.* FROM (${inner}) b ${filtered})`;
  // the order of each level: its own value, or an aggregate of the subtotal row of that level
  const byAgg = order.find((o) => o.out.kind === 'AGGREGATE' || o.out.kind === 'ROLLUP');
  const keys = groups.flatMap((g, i) => {
    if (order.some((o) => o.out.key === g.out.key) || !byAgg) return [];
    const partition = Prisma.join(
      names.slice(0, i + 1).map((x) => Prisma.sql`x.${x}`),
      ', ',
    );
    return [
      Prisma.sql`max(CASE WHEN x.__level = ${i + 1}::int THEN x.${Prisma.raw(byAgg.out.alias)} END)
        OVER (PARTITION BY ${partition}) AS ${Prisma.raw(`__k${i}`)}`,
    ];
  });
  const orderBy = groups.flatMap((g, i) => {
    const own = order.find((o) => o.out.key === g.out.key);
    const parent = Prisma.sql`(y.__level > ${i}::int) ASC`;
    const value = Prisma.sql`y.${Prisma.raw(g.out.alias)} ${Prisma.raw(own?.dir ?? 'ASC')} NULLS LAST`;
    if (own || !byAgg) return [parent, value];
    return [parent, Prisma.sql`y.${Prisma.raw(`__k${i}`)} ${Prisma.raw(byAgg.dir)} NULLS LAST`, value];
  });
  return Prisma.sql`
    WITH x AS (
      SELECT ${Prisma.join([...gCols, ...aCols, Prisma.sql`${level} AS __level`], ', ')}
        FROM ${rows} b ${groupBy}
    ), y AS (
      SELECT x.*${keys.length ? Prisma.sql`, ${Prisma.join(keys, ', ')}` : Prisma.empty},
             count(*) FILTER (WHERE x.__level = ${n}::int) OVER () AS __groups
        FROM x
    )
    SELECT z.* FROM (
      SELECT y.*, count(*) FILTER (WHERE y.__level > 0) OVER () AS __total,
             row_number() OVER (ORDER BY (y.__level = 0) DESC${orderBy.length ? Prisma.sql`, ${Prisma.join(orderBy, ', ')}` : Prisma.empty}) AS __rn
        FROM y
    ) z
     -- the totals are row 1 and come with every page
     WHERE z.__rn = 1 OR z.__rn BETWEEN ${page.offset + 2}::int AND ${page.offset + page.limit + 1}::int
     ORDER BY z.__rn`;
}
