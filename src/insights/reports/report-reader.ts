import { Injectable } from '@nestjs/common';
import { HIDDEN_WHY } from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE, validOn } from '../../hierarchy/hierarchy-sql.js';
import type { IsoDay } from '../../common/dates.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { withoutNestedLoops } from '../../prisma/without-nested-loops.js';
import { PERM } from '../../rbac/permission-keys.js';
import { isSubtree, type ScopeGrant } from '../../rbac/scope.js';
import type { Visible } from '../../rbac/scope.service.js';
import { andAll } from '../kpi/figure-math.js';
import { areaKey, FigureReader, limitKey, type Scoped } from '../kpi/figure-reader.js';
import { CUSTOMERS_MODULE, ReportAccess } from './report-access.js';
import {
  type ChartDef,
  type ColumnDef,
  type ColumnType,
  type FactPlace,
  NO_CODE,
  type RawRow,
  type ReportDataset,
  type ReportDef,
  type ReportRun,
} from './report-types.js';

export type Sort = { key: string; dir: 'ASC' | 'DESC' };
export type HiddenWhy = (typeof HIDDEN_WHY)[number];
export type Totals = {
  count: number;
  values: Record<string, string | null>;
  reasons: Record<string, string>;
  /** Somebody the caller may not see had a value in one of the columns with keys of their own */
  hidden: boolean;
  /** A total of a closed week is another one today (§2.7) */
  changed: boolean;
  /** The only other person behind a total with location data (§2.8b "exactly one person") */
  behind: string[];
  /** Rows that may belong to the report, but nobody can say so (`ReportDataset.unsure`) */
  unsure: 'BUILDING' | 'RETENTION' | null;
};
/** What is gone wins over what is still coming. */
export const worse = (all: readonly (Totals['unsure'] | undefined)[]): Totals['unsure'] =>
  all.includes('RETENTION') ? 'RETENTION' : all.includes('BUILDING') ? 'BUILDING' : null;
/**
 * The totals of consecutive parts of a period as one. A sum with an unknown part is unknown, never smaller; what is closed
 * to the caller (`SCOPE`) is said only when nothing else was in it. `behind` can name one person more than the whole
 * period would: alone in one part, not alone in all of them. It decides about the log only.
 */
export function addTotals(parts: readonly (Totals & { people: string[] })[]): Totals & { people: string[] } {
  if (parts.length === 1) return parts[0]!;
  const out: Totals & { people: string[] } = {
    count: parts.reduce((n, p) => n + p.count, 0),
    values: {},
    reasons: {},
    hidden: parts.some((p) => p.hidden),
    changed: parts.some((p) => p.changed),
    behind: [...new Set(parts.flatMap((p) => p.behind))],
    people: [...new Set(parts.flatMap((p) => p.people))],
    unsure: worse(parts.map((p) => p.unsure)),
  };
  for (const key of new Set(parts.flatMap((p) => Object.keys(p.values)))) {
    const why = new Set(parts.flatMap((p) => p.reasons[key] ?? []));
    const sum = parts.reduce((n, p) => n.plus(p.values[key] ?? 0), new Prisma.Decimal(0));
    const reason = ['RETENTION', 'BUILDING'].find((r) => why.has(r)) ?? (sum.isZero() ? [...why][0] : undefined);
    out.values[key] = reason ? null : sum.toFixed();
    if (reason) out.reasons[key] = reason;
  }
  return out;
}

/** Where a batch ended: the values of the order columns, as text. */
export type ReportCursor = (string | null)[];
type OrderTerm = { sql: Prisma.Sql; dir: 'ASC' | 'DESC'; cast: string };
/** A point of the chart; `behind`: up to two other people whose movement is in it */
export type ChartPoint = { key: string; values: (string | null)[]; behind: string[] | null };
/** What is searched for, as a pattern of LIKE */
const pattern = (q: string | undefined): string | null => (q ? `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null);
/** Are the rows of this run made once per answer? */
const isOnce = (ds: ReportDataset, run: ReportRun): boolean =>
  typeof ds.once === 'function' ? ds.once(run) : !!ds.once;
/**
 * Hash joins only? Without statistics PostgreSQL thinks that the rows of many people are few, and joins them one by one,
 * which never ends. Not for one person or one customer: the join with them has no condition left, only a nested loop can
 * do it, and beside the cost of a forbidden one PostgreSQL no longer tells a good index from a bad one.
 */
const isHashed = (ds: ReportDataset, run: ReportRun): boolean =>
  isOnce(ds, run) ||
  (!run.filters.userId && !run.customerId && ds.subject !== 'CUSTOMER' && (ds.hashed?.(run) ?? true));
/** The rows of a run as SQL, and whether the statements over them use hash joins only (`ReportDataset.hashed`) */
export type ReportRows = { sql: Prisma.Sql; hashed: boolean };
const orderBy = (terms: readonly OrderTerm[]): Prisma.Sql =>
  Prisma.join(
    terms.map((t) => Prisma.sql`${t.sql} ${Prisma.raw(t.dir)}`),
    ', ',
  );

/** Columns that order the rows; they are needed of every row, whatever is shown. */
export const orderedBy = (def: ReportDef, ds: ReportDataset, sort: Sort): string[] => [
  sort.key,
  def.defaultSort.key,
  ...(ds.then ?? []),
];
/** Columns that are added up from the rows, for the totals. */
export const addedUp = (columns: readonly ColumnDef[]): string[] => columns.filter((c) => c.total).map((c) => c.key);

/** Up to so many people the sources are asked for these people only (`ReportRun.only`) */
const FEW = 2_000;
const NAME = /^[a-z][a-z0-9_]*$/;
/** Column of the rows; the key comes from a definition, never from a request, and is checked all the same. */
const at = (alias: string, key: string): Prisma.Sql => {
  if (!NAME.test(key)) throw new Error(`bad column: ${key}`);
  return Prisma.raw(`${alias}."${key}"`);
};
/** The same for the further columns of a source (`Extra`), whose names begin with `__`. */
const extra = (alias: string, key: string): Prisma.Sql => {
  if (!/^__[a-z0-9_]+$/.test(key)) throw new Error(`bad column: ${key}`);
  return Prisma.raw(`${alias}."${key}"`);
};
/** Reasons that make a sum unknown; NO_BASE of one day does not */
const UNKNOWN = Prisma.sql`('RETENTION', 'BUILDING')`;
const NUMBERS: ReadonlySet<ColumnType> = new Set([
  'COUNT',
  'NUMBER',
  'MONEY',
  'PERCENT',
  'DISTANCE',
  'DURATION',
  'METERS',
]);
const CAST: Partial<Record<ColumnType, string>> = { DATE: 'date', DATETIME: 'timestamptz', BOOLEAN: 'boolean' };
const castOf = (t: ColumnType) => (NUMBERS.has(t) ? 'numeric' : (CAST[t] ?? 'text'));

/**
 * The columns that an answer tells about: those it shows, those that order its rows and those that chose them (own
 * filters by the value of a column, `filterColumns`). `filterUses` and `presence.also` are not in it: they choose only by
 * what is open to the caller, which a file must keep all the same (`openingsOfColumns`).
 */
export function usedColumnsOf(run: ReportRun, ds: ReportDataset, sort: Sort): ColumnDef[] {
  const by = Object.keys(run.own).flatMap((k) => ds.filterColumns?.[k] ?? []);
  const keys = new Set([sort.key, run.def.defaultSort.key, ...by]);
  return [...run.columns, ...run.def.columns.filter((c) => keys.has(c.key) && !run.columns.includes(c))];
}

/** Primary place of a person on a day (§2.8), for a row with `user_id` and `day`. */
export const placeOn = (alias: string, tree: string): Prisma.Sql => {
  const r = Prisma.raw(alias);
  return Prisma.sql`(SELECT pa.node_id FROM node_user_assignments pa
     WHERE pa.user_id = ${r}.user_id AND pa.tree_key = ${tree} AND pa.is_primary AND pa.effective_from <= ${r}.day
       AND (pa.effective_to IS NULL OR pa.effective_to >= ${r}.day) ORDER BY pa.effective_from DESC, pa.created_at DESC LIMIT 1)`;
};

/**
 * Reads the rows of a report (PHASE11_CONTRACT §4.1): the dataset says what the rows are, this class decides whose rows
 * they are, their order, the totals, and what is left out. A page and a batch of an export are the same query, so a file
 * can never hold another row, column or order than the screen.
 */
@Injectable()
export class ReportReader {
  constructor(
    private readonly access: ReportAccess,
    private readonly figures: FigureReader,
  ) {}

  /**
   * All rows of the run that the caller may see; alias-free, with `__name`, `__code`, `__inactive`. `__row` is false for a
   * day that is no row of the report but has a value nobody can know any more or yet: it makes the total unknown (§4.2a).
   */
  async rows(tx: Tx, run: ReportRun, ds: ReportDataset, q: string | undefined): Promise<ReportRows> {
    if (ds.groups) {
      const { sql, hashed } = await this.rows(tx, run, ds.groups.of, q);
      const single = this.shown(sql);
      const groups = Prisma.sql`
        SELECT g.*, NULL::uuid AS user_id, g.key AS "__name", NULL::text AS "__code", FALSE AS "__inactive", TRUE AS "__row"
          FROM (${ds.groups.sql(run, single)}) g`;
      return { sql: groups, hashed: hashed || isOnce(ds, run) };
    }
    if (ds.subject === 'RECORD') return { sql: await this.records(tx, run, ds, q), hashed: isOnce(ds, run) };
    const today = run.c.today;
    const like = pattern(q);
    const byCustomer = ds.subject === 'CUSTOMER';
    const customer = this.customerColumn(run, ds);
    const finds = (...texts: Prisma.Sql[]) =>
      like
        ? Prisma.sql`(${Prisma.join(
            texts.map((x) => Prisma.sql`${x} ILIKE ${like}`),
            ' OR ',
          )})`
        : Prisma.sql`TRUE`;
    const person = [Prisma.sql`u.full_name`, Prisma.sql`u.employee_code`];
    const who = [
      ...(this.access.all(run.open) ? [] : [this.access.person(run.open, Prisma.sql`u.id`, today)]),
      ...(run.includeInactive ? [] : [Prisma.sql`u.status = 'ACTIVE'`]),
      // a customer can be what is searched for
      ...(like && !customer ? [finds(...person)] : []),
    ];
    const only = byCustomer ? null : await this.few(tx, run, ds, who, []);
    const s = await this.source(tx, { ...run, only, inside: (f) => this.placed(run, null, f) }, ds);
    const opens = (gate: readonly Visible[]) => (byCustomer ? this.access.customer(gate, 'cu') : this.gate(run, gate));
    /** what belongs to a column is closed together with it */
    const closable = (key: string, x: Prisma.Sql) => {
      const gate = run.columnOpen.get(key);
      return gate ? Prisma.sql`CASE WHEN ${opens(gate)} THEN ${x} END` : x;
    };
    // the customer of a row, with its name and code
    const cols: Prisma.Sql[] = customer
      ? [Prisma.sql`cu.id::text AS "__customer_id"`, Prisma.sql`cu.code AS "__customer_code"`]
      : [];
    for (const key of ds.columns) {
      if (key === ds.customer) {
        cols.push(Prisma.sql`${customer ? Prisma.sql`cu.name` : Prisma.sql`NULL::text`} AS ${Prisma.raw(`"${key}"`)}`);
        continue;
      }
      const c = run.def.columns.find((x) => x.key === key);
      const as = Prisma.raw(`"${key}"`);
      const gate = run.columnOpen.get(key);
      if (!c || !gate) {
        cols.push(Prisma.sql`${at('s', key)} AS ${as}`);
        continue;
      }
      // a column with keys of its own: its values are of the caller, and of the people open to them with those keys (§2.8b)
      const open = opens(gate);
      cols.push(
        Prisma.sql`CASE WHEN ${open} THEN ${at('s', key)} END AS ${as}`,
        // always said, also when there is nothing behind it: otherwise the reason would tell that there is something
        // IS NOT TRUE: of a customer that nobody is assigned to, the scope answers neither yes nor no
        Prisma.sql`(${open}) IS NOT TRUE AS ${Prisma.raw(`"${key}__h"`)}`,
      );
    }
    for (const x of (typeof ds.extra === 'function' ? ds.extra(run) : ds.extra) ?? []) {
      const { key, of } = typeof x === 'string' ? { key: x, of: '' } : x;
      cols.push(Prisma.sql`${closable(of, extra('s', key))} AS ${Prisma.raw(`"${key}"`)}`);
    }
    const why = (ds.reasons ?? []).map((key) => ({ key, sql: closable(key, at('s', `${key}__r`)) }));
    for (const { key, sql } of why) cols.push(Prisma.sql`${sql} AS ${Prisma.raw(`"${key}__r"`)}`);
    if (this.hasToday(run, ds))
      for (const key of ds.frozen ?? [])
        cols.push(Prisma.sql`${closable(key, at('s', `${key}__l`))} AS ${Prisma.raw(`"${key}__l"`)}`);
    const present = this.present(run, ds);
    const unknown = why.map(({ sql }) => Prisma.sql`${sql} IN ${UNKNOWN}`);
    if (ds.unsure) {
      cols.push(Prisma.sql`${extra('s', ds.unsure)} AS "__unsure"`);
      unknown.push(Prisma.sql`${extra('s', ds.unsure)} IS NOT NULL`);
    }
    const kept = ds.presence && unknown.length ? Prisma.sql`(${Prisma.join([present, ...unknown], ' OR ')})` : present;
    const texts = customer ? [Prisma.sql`cu.name`, Prisma.sql`cu.code`] : [];
    // the rows of customers are open by the customer, whoever it was assigned to (§4.2b)
    const rows = byCustomer
      ? Prisma.sql`
      SELECT s.key, s.user_id, s.day, cu.name AS "__name", cu.code AS "__code", FALSE AS "__inactive", TRUE AS "__row",
             ${Prisma.join(cols, ', ')}
        FROM (${s}) s JOIN customers cu ON cu.id = ${at('s', customer!)}
       WHERE ${this.access.customer(run.open, 'cu')} AND ${this.within(run, ds, null)} AND ${finds(...texts)}`
      : Prisma.sql`
      SELECT s.key, s.user_id, s.day, u.full_name AS "__name", u.employee_code AS "__code", u.status <> 'ACTIVE' AS "__inactive",
             ${present} AS "__row", ${Prisma.join(cols, ', ')}
        FROM (${s}) s JOIN users u ON u.id = s.user_id
             ${customer ? Prisma.sql`LEFT JOIN customers cu ON cu.id = ${at('s', customer)}` : Prisma.empty}
       WHERE ${this.access.person(run.open, Prisma.sql`s.user_id`, today)} AND ${this.within(run, ds, null)}
         AND ${kept} AND ${finds(...person, ...texts)}
         ${run.includeInactive ? Prisma.empty : Prisma.sql`AND u.status = 'ACTIVE'`}`;
    const after = ds.after?.(run);
    return {
      sql: after ? Prisma.sql`SELECT z.* FROM (${rows}) z WHERE ${after.where(at('z', after.column))}` : rows,
      hashed: isHashed(ds, run),
    };
  }

  /** Rows that belong to no person: the dataset itself says which of them are open to the caller. */
  private async records(
    tx: Tx,
    run: ReportRun,
    ds: Extract<ReportDataset, { subject: 'RECORD' }>,
    q: string | undefined,
  ): Promise<Prisma.Sql> {
    const like = pattern(q);
    const found = [Prisma.sql`FALSE`, ...ds.search.map((key) => Prisma.sql`${at('s', key)} ILIKE ${like}`)];
    return Prisma.sql`
      SELECT s.*, NULL::uuid AS user_id, NULL::text AS "__name", NULL::text AS "__code", FALSE AS "__inactive", TRUE AS "__row"
        FROM (${await this.source(tx, run, ds)}) s
       WHERE ${ds.open(run)} ${like ? Prisma.sql`AND (${Prisma.join(found, ' OR ')})` : Prisma.empty}`;
  }

  /**
   * The source of the rows, of the asked customer only. Those are few, and made once: inside the statement around them
   * PostgreSQL without statistics would begin with the people and make them again for each.
   */
  private async source(tx: Tx, run: ReportRun, ds: ReportDataset): Promise<Prisma.Sql> {
    const s = await ds.source!(run, tx);
    if (!run.customerId) return s;
    const key = ds.customer;
    if (!key) throw new Error(`Report dataset ${ds.key} has no customer`);
    return Prisma.sql`
      WITH own AS MATERIALIZED (SELECT o.* FROM (${s}) o WHERE ${at('o', key)} = ${run.customerId}::uuid)
      SELECT own.* FROM own`;
  }

  /** The column with the customer of a row, when the organization has customers at all. */
  private customerColumn(run: ReportRun, ds: ReportDataset): string | null {
    return ds.customer && run.c.viewer.modules.has(CUSTOMERS_MODULE) ? ds.customer : null;
  }

  /** Frozen columns come with their value of today beside them. */
  private hasToday(run: ReportRun, ds: ReportDataset): boolean {
    return run.edition === 'CLOSED' || ds.closedRows?.(run) === true;
  }

  /** Does another value of today beside the frozen one mean that something changed after the closure? */
  private compared(ds: ReportDataset, key: string): boolean {
    return ds.frozen?.includes(key) === true && !ds.settled?.includes(key);
  }

  /** The rows of the report itself, without the days that only make a total unknown. */
  shown(rows: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`SELECT w.* FROM (${rows}) w WHERE w."__row"`;
  }

  /** Why figures of the period are missing, or whole rows: some of its days are not calculated. */
  gap(run: ReportRun, ds: ReportDataset): 'BUILDING' | 'RETENTION' | null {
    if (!ds.gap) return null;
    return run.ready ? (ds.gap(run) as 'BUILDING' | 'RETENTION' | null) : 'BUILDING';
  }

  /** The same, only when rows can really be missing: a figure that is not known says so in its own cell. */
  async incomplete(
    tx: Tx,
    run: ReportRun,
    ds: ReportDataset,
    q: string | undefined,
  ): Promise<'BUILDING' | 'RETENTION' | null> {
    const gap = this.gap(run, ds);
    if (!gap || !run.ready || !ds.missing) return gap;
    const s = ds.missing({ ...run, inside: (f) => this.placed(run, null, f) });
    const [x] = await this.hashed(
      tx,
      isOnce(ds, run),
      () => tx.$queryRaw<{ some: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM (${s}) s JOIN users u ON u.id = s.user_id
                      WHERE ${this.access.person(run.open, Prisma.sql`s.user_id`, run.c.today)}
                        AND ${andAll(this.wanted(run, q))}) AS some`,
    );
    return x?.some ? gap : null;
  }

  /** The people `u` that the run asks for, by their state and their name. */
  private wanted(run: ReportRun, q: string | undefined): Prisma.Sql[] {
    const like = pattern(q);
    return [
      ...(run.includeInactive ? [] : [Prisma.sql`u.status = 'ACTIVE'`]),
      ...(like ? [Prisma.sql`(u.full_name ILIKE ${like} OR u.employee_code ILIKE ${like})`] : []),
    ];
  }

  /** The columns that an answer tells about: those it shows, those that order its rows and those that chose them. */
  usedColumns(run: ReportRun, ds: ReportDataset, sort: Sort): ColumnDef[] {
    return usedColumnsOf(run, ds, sort);
  }

  /** Those of these people whose values in a column with keys of its own are open to the caller. */
  async openTo(tx: Tx, run: ReportRun, key: string, ids: readonly string[]): Promise<ReadonlySet<string>> {
    const gate = run.columnOpen.get(key);
    if (!gate || !ids.length) return new Set(ids);
    const list = await tx.$queryRaw<{ id: string }[]>`
      SELECT s.user_id::text AS id FROM unnest(${ids}::uuid[]) AS s(user_id) WHERE ${this.gate(run, gate)}`;
    return new Set(list.map((x) => x.id));
  }

  /** The row `s` is of the caller, or of a person open to them with the keys of the column. */
  private gate(run: ReportRun, gate: readonly Visible[]): Prisma.Sql {
    return Prisma.sql`(s.user_id = ${run.c.auth.userId}::uuid OR ${this.access.person(gate, Prisma.sql`s.user_id`, run.c.today)})`;
  }

  /** "Something that the caller may see makes this row": work of others that is closed to them must not show as a row. */
  private present(run: ReportRun, ds: ReportDataset): Prisma.Sql {
    if (!ds.presence) return Prisma.sql`TRUE`;
    const also = Object.entries(ds.presence.also).flatMap(([key, flag]) => {
      const gate = run.columnOpen.get(key);
      return gate ? [Prisma.sql`(s.${Prisma.raw(`"${flag}"`)} AND ${this.gate(run, gate)})`] : [];
    });
    return Prisma.sql`(${Prisma.join([Prisma.raw(`s."${ds.presence.always}"`), ...also], ' OR ')})`;
  }

  /**
   * The people who can have a row at all, when they are few; null = many. Wider than `within` on purpose (a place at any
   * time until the end of the period, whatever the structure was on that day), so nobody with a row is ever missing.
   */
  private async few(
    tx: Tx,
    run: ReportRun,
    ds: ReportDataset,
    who: readonly Prisma.Sql[],
    limits: readonly NonNullable<Scoped['limit']>[],
  ): Promise<string[] | null> {
    const { nodeId, territoryNodeId, teamId, userId } = run.filters;
    const until = Prisma.sql`${run.days.to}::date`;
    // a closed week may keep somebody below a node that a correction of the structure took them away from
    const kept = (tree: string, nodes: Prisma.Sql) =>
      ds.keptPaths && !run.beatId
        ? Prisma.sql`OR u.id IN (SELECT kf.user_id FROM kpi_daily_facts kf
            WHERE kf.edition = 'CLOSED' AND kf.date BETWEEN ${run.days.from}::date AND ${until}
              AND ${tree === TERRITORY_TREE ? Prisma.sql`kf.territory_path` : Prisma.sql`kf.org_path`} && ${nodes})`
        : Prisma.empty;
    // by the nodes that were read beforehand: joined to the history of the structure, PostgreSQL without statistics reads
    // the whole area again for each person. Without a list nothing is narrowed, which is slower and never wrong
    const placed = (key: string, tree: string, nodes: Prisma.Sql) => {
      const area = run.areas?.get(key);
      return area
        ? Prisma.sql`(u.id IN (
      SELECT pa.user_id FROM node_user_assignments pa
       WHERE pa.tree_key = ${tree} AND pa.is_primary AND pa.effective_from <= ${until}
         ${area.ever ? Prisma.sql`AND pa.node_id = ANY(${area.ever}::uuid[])` : Prisma.empty}) ${kept(tree, nodes)})`
        : Prisma.sql`TRUE`;
    };
    const under = (tree: string, id: string) => placed(areaKey(tree, id), tree, Prisma.sql`ARRAY[${id}::uuid]`);
    const all = [
      ...who,
      ...(nodeId ? [under(REPORTING_TREE, nodeId)] : []),
      ...(territoryNodeId ? [under(TERRITORY_TREE, territoryNodeId)] : []),
      ...(teamId
        ? [Prisma.sql`u.id IN (SELECT tm.user_id FROM team_memberships tm WHERE tm.team_id = ${teamId}::uuid)`]
        : []),
      ...(userId ? [Prisma.sql`u.id = ${userId}::uuid`] : []),
      ...limits.map((l) => {
        const mine = Prisma.sql`SELECT la.node_id FROM node_user_assignments la
             WHERE la.user_id = ${l.actorId}::uuid AND la.tree_key = ${l.treeKey} AND ${validOn('la', run.c.today)}`;
        return placed(limitKey(l), l.treeKey, Prisma.sql`ARRAY(${mine})`);
      }),
    ];
    // without statistics PostgreSQL would compare every person with every place of the area
    const list = await this.hashed(
      tx,
      true,
      () => tx.$queryRaw<{ id: string }[]>`
      SELECT u.id::text FROM users u WHERE ${andAll(all)} LIMIT ${FEW + 1}`,
    );
    return list.length > FEW ? null : list.map((u) => u.id);
  }

  /**
   * "The row lies in the filters of the run", by the place of the person on the day of the row. A row that was made of
   * several days has asked this for each of them already (`inside`).
   */
  private within(run: ReportRun, ds: ReportDataset, limit: Scoped['limit']): Prisma.Sql {
    if (ds.within === 'SOURCE') return Prisma.sql`TRUE`;
    return this.placed(run, limit, {
      user: Prisma.sql`s.user_id`,
      org: placeOn('s', REPORTING_TREE),
      // coverage goes by the territory of the customer, as its figure does (P11-C32)
      territory: ds.subject === 'CUSTOMER' ? Prisma.sql`s."__territory"` : placeOn('s', TERRITORY_TREE),
      day: Prisma.sql`s.day`,
      lookedUp: ds.subject === 'CUSTOMER' ? [REPORTING_TREE] : [REPORTING_TREE, TERRITORY_TREE],
    });
  }

  private placed(run: ReportRun, limit: Scoped['limit'], f: FactPlace): Prisma.Sql {
    return this.figures.within(
      { subject: { kind: 'ORG' }, filters: run.filters, limit, areas: run.areas },
      run.c.today,
      f,
    );
  }

  /** The nodes of the places that the run asks for, and of a limit in depth, with their people: read once for all its statements. */
  async areas(
    tx: Tx,
    run: Pick<ReportRun, 'filters' | 'days' | 'areas'>,
    today: IsoDay,
    limit: Scoped['limit'] = null,
  ) {
    const s: Scoped = { subject: { kind: 'ORG' }, filters: run.filters, limit, areas: run.areas };
    const read = () => this.figures.withAreas(tx, s, run.days.from, run.days.to, today, { people: true });
    // joins people and nodes, both of a size that PostgreSQL may not know
    return (await this.hashed(tx, true, read)).areas;
  }

  /**
   * Does the node of the run hold other work of its closed week than when the week was closed (P11-C86)? Asked for
   * rows with frozen and live values together: a row lies where the corrected structure has it, with all its values.
   * Only work within the depth that the caller sees counts: a correction further down must not show (P11-C91, P11-K70).
   */
  async structureChanged(tx: Tx, run: ReportRun, ds: ReportDataset): Promise<boolean> {
    if (run.edition !== 'CLOSED' || ds.keptPaths || !(run.filters.nodeId || run.filters.territoryNodeId)) return false;
    if (!run.columns.some((c) => ds.frozen?.includes(c.key))) return false;
    // an opening for the caller alone has no node whose people could have changed (as `hiddenPeople`)
    const open = run.open.filter((v) => v.grants.every((g) => g.scope === 'ORG' || isSubtree(g.scope)));
    if (!open.length) return false;
    const mine = (at: FactPlace) =>
      Prisma.sql`(${Prisma.join(
        open.map((v) =>
          andAll(v.grants.map((g) => this.placed(run, g.scope === 'ORG' ? null : this.limit(run, g), at))),
        ),
        ' OR ',
      )})`;
    const f = { user: Prisma.sql`f.user_id`, day: Prisma.sql`f.day` };
    const kept = mine({
      ...f,
      org: Prisma.sql`f.org_node_id`,
      territory: Prisma.sql`f.territory_node_id`,
      paths: { org: Prisma.sql`f.org_path`, territory: Prisma.sql`f.territory_path` },
    });
    // the place of a row, as `within` asks it
    const now = mine({
      ...f,
      org: placeOn('f', REPORTING_TREE),
      territory: placeOn('f', TERRITORY_TREE),
      lookedUp: [REPORTING_TREE, TERRITORY_TREE],
    });
    const [x] = await tx.$queryRaw<{ some: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM (
        SELECT t.user_id, t.date AS day, t.org_node_id, t.territory_node_id, t.org_path, t.territory_path
          FROM kpi_daily_facts t
         WHERE t.edition = 'CLOSED' AND t.date BETWEEN ${run.days.from}::date AND ${run.days.to}::date) f
         WHERE (${kept}) <> (${now})) AS some`;
    return x!.some;
  }

  /** Is the structure of the past complete for the filters of this run? */
  structureReady(tx: Tx, run: Pick<ReportRun, 'filters'>): Promise<boolean> {
    return this.figures.structureReady(tx, { subject: { kind: 'ORG' }, filters: run.filters, limit: null });
  }

  /**
   * With hash joins: a dataset with `once` joins several results that PostgreSQL makes on the way, and the
   * rows of many people are joined with these people (`ReportRows.hashed`).
   */
  hashed<T>(tx: Tx, once: boolean, ask: () => Promise<T>): Promise<T> {
    return once ? withoutNestedLoops(tx, ask) : ask();
  }

  /**
   * Everything that an answer needs of the rows: totals, one page and the chart. For a dataset with `once` in one
   * statement: PostgreSQL makes the rows once, with all their columns, and reads them three times. Otherwise each of the
   * three makes only the columns that it needs, which is less work when the rows are cheap.
   */
  async read(
    tx: Tx,
    run: ReportRun,
    ds: ReportDataset,
    rows: ReportRows,
    o: { sort: Sort; limit: number; offset: number; chart: ChartDef | null; people: boolean },
  ): Promise<{ totals: Totals; rows: RawRow[]; points: ChartPoint[]; people: string[] }> {
    const terms = this.order(run, ds, o.sort);
    // groups are few rows made of many: they are not made again for the totals, the chart and the page
    const once = isOnce(ds, run) || !!ds.groups;
    const from = once ? Prisma.raw('kept') : Prisma.sql`(${rows.sql})`;
    const totals = Prisma.sql`(SELECT row_to_json(t) FROM (${this.totalsSql(run, ds, from)}) t) AS "__totals"`;
    const points = o.chart
      ? Prisma.sql`(SELECT json_agg(c ORDER BY c.key) FROM (${this.chartSql(run, ds, o.chart, from)}) c) AS "__points"`
      : Prisma.sql`NULL::json AS "__points"`;
    const people = o.people
      ? Prisma.sql`(SELECT array_agg(DISTINCT r.user_id::text) FROM ${from} r WHERE r."__row" AND r.user_id IS NOT NULL) AS "__people"`
      : Prisma.sql`NULL::text[] AS "__people"`;
    type Head = { __totals: Record<string, unknown>; __points: ChartPoint[] | null; __people: string[] | null };
    type Rows = Record<string, unknown>[];
    let head: Head;
    let list: Rows;
    if (once) {
      // the first row of the answer is the head, the others are the page
      const [first, ...rest] = await this.hashed(
        tx,
        rows.hashed,
        () => tx.$queryRaw<Rows>`
        WITH kept AS MATERIALIZED (SELECT x.*, row_number() OVER () AS "__i" FROM (${rows.sql}) x)
        SELECT h.*, r.* FROM (SELECT TRUE AS "__head", ${totals}, ${points}, ${people}) h
          FULL JOIN (${this.pageSql(terms, this.numbered(terms, o), { limit: o.limit })}) r ON FALSE
         ORDER BY h."__head", ${orderBy(terms)}`,
      );
      [head, list] = [first as Head, rest];
    } else {
      const ask = <T>(sql: Prisma.Sql) => this.hashed(tx, rows.hashed, () => tx.$queryRaw<T[]>`${sql}`);
      [head] = (await ask<Head>(Prisma.sql`SELECT ${totals}`)) as [Head];
      if (o.chart || o.people) head = { ...head, ...(await ask<Head>(Prisma.sql`SELECT ${points}, ${people}`))[0] };
      list = o.offset < Number(head.__totals.n) ? await ask<Record<string, unknown>>(this.pageSql(terms, from, o)) : [];
    }
    return {
      totals: this.totalsOf(run, ds, head.__totals),
      rows: list.map((r) => this.raw(run, ds, r)),
      points: head.__points ?? [],
      people: head.__people ?? [],
    };
  }

  /** The totals alone, and who has a row, for a file: the same as in `read`, without a page. */
  async totals(tx: Tx, run: ReportRun, ds: ReportDataset, rows: ReportRows): Promise<Totals & { people: string[] }> {
    const people = Prisma.sql`array_agg(DISTINCT r.user_id::text) FILTER (WHERE r."__row" AND r.user_id IS NOT NULL) AS "__people"`;
    const sql = this.totalsSql(run, ds, Prisma.sql`(${rows.sql})`, [people]);
    const [t] = await this.hashed(tx, rows.hashed, () => tx.$queryRaw<Record<string, unknown>[]>`${sql}`);
    return { ...this.totalsOf(run, ds, t!), people: (t!.__people as string[] | null) ?? [] };
  }

  /** The columns with a total that are added up from the rows. */
  private summed(run: ReportRun, ds: ReportDataset): ColumnDef[] {
    // never a METERS column (§4.2d, `metersMisuse`): a definition with one is not loaded; this holds all the same
    return run.columns.filter((c) => c.total && !c.kpi && c.type !== 'METERS' && ds.columns.includes(c.key));
  }

  private totalsSql(run: ReportRun, ds: ReportDataset, from: Prisma.Sql, more: Prisma.Sql[] = []): Prisma.Sql {
    const me = run.c.auth.userId;
    // a day that is no row counts with its reasons only
    const inRow = (x: Prisma.Sql) => (ds.presence ? Prisma.sql`CASE WHEN r."__row" THEN ${x} END` : x);
    const named = (key: string) => (key.startsWith('__') ? extra('r', key) : at('r', key));
    const totals = ds.totals?.(run, (key) => inRow(named(key))) ?? {};
    const parts: Prisma.Sql[] = [Prisma.sql`(count(*) FILTER (WHERE r."__row"))::int AS n`, ...more];
    // RETENTION comes after BUILDING: what is gone wins over what is still coming
    if (ds.unsure) parts.push(Prisma.sql`max(r."__unsure") AS u`);
    // of a period that is no closed week the total is that of today, also when a row of it is one (§2.7)
    const today = (key: string) => run.edition !== 'CLOSED' && this.hasToday(run, ds) && ds.frozen?.includes(key);
    this.summed(run, ds).forEach((c, i) => {
      const x = inRow(at('r', today(c.key) ? `${c.key}__l` : c.key));
      const as = (p: string) => Prisma.raw(`"${p}${i}"`);
      const own = totals[c.key];
      if (c.total === 'OWN' && !own) throw new Error(`Report dataset ${ds.key} has no total for ${c.key}`);
      parts.push(Prisma.sql`(${own?.value ?? Prisma.sql`COALESCE(sum(${x}), 0)`})::text AS ${as('t')}`);
      if (ds.reasons?.includes(c.key)) {
        const r = named(own?.reason ?? `${c.key}__r`);
        parts.push(
          Prisma.sql`CASE WHEN bool_or(${r} = 'RETENTION') THEN 'RETENTION' WHEN bool_or(${r} = 'BUILDING') THEN 'BUILDING' END AS ${as('r')}`,
        );
      }
      if (run.edition === 'CLOSED' && this.compared(ds, c.key))
        parts.push(
          Prisma.sql`COALESCE(sum(${x}), 0) <> COALESCE(sum(${inRow(at('r', `${c.key}__l`))}), 0) AS ${as('c')}`,
        );
      if (run.columnOpen.has(c.key))
        parts.push(
          Prisma.sql`COALESCE(bool_or(${inRow(at('r', `${c.key}__h`))}), FALSE) AS ${as('h')}`,
          Prisma.sql`COALESCE(bool_or(${x} <> 0), FALSE) AS ${as('s')}`,
        );
      if (this.isLocationSum(run, c.key))
        parts.push(
          Prisma.sql`(array_agg(DISTINCT r.user_id::text) FILTER (WHERE ${x} <> 0 AND r.user_id <> ${me}::uuid))[1:2] AS ${as('p')}`,
        );
    });
    return Prisma.sql`SELECT ${Prisma.join(parts, ', ')} FROM ${from} r`;
  }

  private totalsOf(run: ReportRun, ds: ReportDataset, t: Record<string, unknown>): Totals {
    const unsure = (t.u as Totals['unsure'] | undefined) ?? null;
    const out: Totals = {
      count: Number(t.n),
      values: {},
      reasons: {},
      hidden: false,
      changed: false,
      behind: [],
      unsure,
    };
    const behind = new Set<string>();
    const gap = this.gap(run, ds);
    // what the closure froze is complete, whatever is still being filled today, until its first days are deleted
    const { kept, created } = run.c.since;
    const whole = !kept || (run.days.from > created ? run.days.from : created) >= kept;
    const frozen = (key: string) => run.edition === 'CLOSED' && whole && ds.frozen?.includes(key) === true;
    this.summed(run, ds).forEach((c, i) => {
      const hidden = t[`h${i}`] === true;
      out.hidden ||= hidden;
      const reason =
        // a value of a missing row is in no sum, whatever column it belongs to: never a 0 for what is not known
        (gap && !frozen(c.key) ? gap : null) ??
        unsure ??
        (t[`r${i}`] as string | null | undefined) ??
        (hidden && t[`s${i}`] === false ? 'SCOPE' : t[`t${i}`] === null ? 'NO_BASE' : null);
      out.values[c.key] = reason ? null : (t[`t${i}`] as string);
      if (reason) out.reasons[c.key] = reason;
      else out.changed ||= t[`c${i}`] === true;
      const people = (t[`p${i}`] as string[] | null | undefined) ?? [];
      if (!reason && people.length === 1) behind.add(people[0]!);
    });
    out.behind = [...behind];
    return out;
  }

  /**
   * Does the column say something about where the person of the row was? (§2.8b, by its keys and not by its name or
   * type: a place, a time, a gap or the mere row of a report on positions as much as a distance)
   */
  isLocation(run: ReportRun, c: ColumnDef): boolean {
    return [...run.def.viewKeys, ...(c.requires ?? [])].includes(PERM.gpsTimelineView);
  }

  /** A sum over people tells of one person only when nobody else is behind it; only numbers are summed. */
  private isLocationSum(run: ReportRun, key: string): boolean {
    const c = run.def.columns.find((x) => x.key === key);
    return !!c && NUMBERS.has(c.type) && this.isLocation(run, c);
  }

  /** The order asked for, then the order of the report, then name, day and key: no two rows are equal in it. */
  private order(run: ReportRun, ds: ReportDataset, sort: Sort): OrderTerm[] {
    const terms: OrderTerm[] = [];
    const used = new Set<string>();
    const add = (key: string, dir: Sort['dir']) => {
      if (used.has(key)) return;
      used.add(key);
      if (key === 'person') return void terms.push({ sql: Prisma.sql`r."__name"`, dir, cast: 'text' });
      if (key === 'day') return void terms.push({ sql: Prisma.sql`r.day`, dir, cast: 'date' });
      const c = run.def.columns.find((x) => x.key === key)!;
      let x = at('r', key);
      let cast = castOf(c.type);
      if (c.type === 'LABEL') {
        // by the text the person reads, not by the code behind it
        const texts = [...(run.lists.get(c.key) ?? [])].sort((a, b) => a[1].localeCompare(b[1], run.c.language));
        x = Prisma.sql`array_position(${texts.map(([code]) => code)}::text[], ${x}::text)`;
        cast = 'int';
      }
      // rows without a value come last in both directions
      terms.push({ sql: Prisma.sql`(${x} IS NULL)`, dir: 'ASC', cast: 'boolean' }, { sql: x, dir, cast });
    };
    add(sort.key, sort.dir);
    add(run.def.defaultSort.key, run.def.defaultSort.dir);
    add('person', 'ASC');
    add('day', 'ASC');
    for (const key of ds.then ?? []) add(key, 'ASC');
    terms.push({ sql: Prisma.sql`r.key`, dir: 'ASC', cast: 'text' });
    return terms;
  }

  /** The rows of one page of `kept`: only the order columns are sorted, not the whole rows. */
  private numbered(terms: readonly OrderTerm[], o: { limit: number; offset: number }): Prisma.Sql {
    return Prisma.sql`(SELECT k.* FROM kept k WHERE k."__i" IN (
      SELECT r."__i" FROM kept r WHERE r."__row" ORDER BY ${orderBy(terms)} LIMIT ${o.limit} OFFSET ${o.offset}))`;
  }

  private pageSql(
    terms: readonly OrderTerm[],
    from: Prisma.Sql,
    o: { limit: number; offset?: number; after?: ReportCursor | null },
  ): Prisma.Sql {
    return Prisma.sql`
      SELECT r.*, r.user_id::text AS "__user", r.day::text AS "__day",
             ${Prisma.join(
               terms.map((t, i) => Prisma.sql`(${t.sql})::text AS ${Prisma.raw(`"__o${i}"`)}`),
               ', ',
             )}
        FROM ${from} r
       WHERE r."__row" ${o.after ? Prisma.sql`AND ${this.behind(terms, o.after)}` : Prisma.empty}
       ORDER BY ${orderBy(terms)}
       LIMIT ${o.limit} OFFSET ${o.offset ?? 0}`;
  }

  /** Everybody with a row. */
  async people(tx: Tx, rows: ReportRows): Promise<string[]> {
    const list = await this.hashed(
      tx,
      rows.hashed,
      () => tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT r.user_id::text AS id FROM (${rows.sql}) r WHERE r."__row" AND r.user_id IS NOT NULL`,
    );
    return list.map((r) => r.id);
  }

  /** The next rows of an export; `after` = where the batch before ended. */
  async page(
    tx: Tx,
    run: ReportRun,
    ds: ReportDataset,
    rows: ReportRows,
    o: { sort: Sort; limit: number; after: ReportCursor | null },
  ): Promise<{ rows: RawRow[]; next: ReportCursor | null }> {
    const terms = this.order(run, ds, o.sort);
    const sql = this.pageSql(terms, Prisma.sql`(${rows.sql})`, { limit: o.limit + 1, after: o.after });
    const list = await this.hashed(tx, rows.hashed, () => tx.$queryRaw<Record<string, unknown>[]>`${sql}`);
    const shown = list.slice(0, o.limit);
    const last = list.length > o.limit ? shown[shown.length - 1]! : null;
    return {
      rows: shown.map((r) => this.raw(run, ds, r)),
      next: last && terms.map((_, i) => (last[`__o${i}`] as string | null) ?? null),
    };
  }

  /** "After this row" in the order of `terms`, whatever their directions. */
  private behind(terms: readonly OrderTerm[], after: ReportCursor): Prisma.Sql {
    const value = (i: number) => Prisma.sql`${after[i]}::text::${Prisma.raw(terms[i]!.cast)}`;
    const steps = terms.map((t, i) =>
      andAll([
        ...terms.slice(0, i).map((x, k) => Prisma.sql`${x.sql} IS NOT DISTINCT FROM ${value(k)}`),
        Prisma.sql`${t.sql} ${Prisma.raw(t.dir === 'ASC' ? '>' : '<')} ${value(i)}`,
      ]),
    );
    return Prisma.sql`(${Prisma.join(
      steps.map((s) => Prisma.sql`(${s})`),
      ' OR ',
    )})`;
  }

  private raw(run: ReportRun, ds: ReportDataset, r: Record<string, unknown>): RawRow {
    const reasons: Record<string, string> = {};
    for (const key of ds.columns) {
      const why = r[`${key}__r`];
      if (typeof why === 'string') reasons[key] = why;
      else if (r[`${key}__h`] === true) reasons[key] = 'SCOPE';
      if (reasons[key]) r[key] = null;
    }
    const text = (key: string) => String(r[key]);
    const differs = (key: string) => r[key] !== null && text(key) !== text(`${key}__l`);
    const changed = this.hasToday(run, ds) && run.columns.some((c) => this.compared(ds, c.key) && differs(c.key));
    const id = r.__customer_id as string | null | undefined;
    const name = r[ds.customer ?? ''] as string;
    const place = r.__at instanceof Date ? { placeDay: r.__at.toISOString().slice(0, 10) } : {};
    return {
      key: String(r.key),
      userId: r.__user as string | null,
      customer: id ? { id, code: r.__customer_code as string | null, name } : null,
      changed,
      day: r.__day as string,
      ...place,
      values: r,
      reasons,
    };
  }

  /** Points of the chart: the sums of these columns per day or per code, of all rows. */
  private chartSql(run: ReportRun, ds: ReportDataset, chart: ChartDef, from: Prisma.Sql): Prisma.Sql {
    const me = run.c.auth.userId;
    const located = chart.series.filter((k) => this.isLocationSum(run, k));
    const col = (key: string) =>
      ds.presence ? Prisma.sql`CASE WHEN r."__row" THEN ${at('r', key)} END` : at('r', key);
    // the other people behind a point: two are enough to know that it is not one person
    const behind = located.length
      ? Prisma.sql`(array_agg(DISTINCT r.user_id::text) FILTER (WHERE r.user_id <> ${me}::uuid AND (${Prisma.join(
          located.map((k) => Prisma.sql`${col(k)} <> 0`),
          ' OR ',
        )})))[1:2]`
      : Prisma.sql`NULL::text[]`;
    // rows without a code are a point of their own when the column has a text for them, so the points add up to the list
    const none = run.lists.get(chart.by)?.has(NO_CODE) ? NO_CODE : null;
    const by =
      chart.by === 'DAY'
        ? Prisma.sql`r.day::text`
        : Prisma.sql`COALESCE(${col(chart.by)}::text, CASE WHEN r."__row" THEN ${none}::text END)`;
    const sums = chart.series.map((k) => {
      if (k === 'count') return Prisma.sql`(count(*) FILTER (WHERE r."__row"))::text`;
      // §4.2d: never added up (`metersMisuse`)
      if (run.def.columns.find((c) => c.key === k)?.type === 'METERS') return Prisma.sql`NULL::text`;
      const x = Prisma.sql`sum(${col(k)})::text`;
      // with one value missing the sum is unknown, never smaller (§2.6)
      return ds.reasons?.includes(k)
        ? Prisma.sql`CASE WHEN count(*) FILTER (WHERE ${at('r', `${k}__r`)} IN ${UNKNOWN}) = 0 THEN ${x} END`
        : x;
    });
    return Prisma.sql`
      SELECT ${by} AS key, ARRAY[${Prisma.join(sums, ', ')}] AS values, ${behind} AS behind FROM ${from} r
       WHERE ${by} IS NOT NULL GROUP BY 1`;
  }

  /**
   * Did somebody who is not in this list do work that these filters count, on a day in the caller's own part of the
   * structure: a person out of the caller's scope today, or one who left (P11-C4: their work stays in the figures)?
   * Only that it is so and which of the two (P11-C64), never who or how much (§2.8). Of somebody out of the caller's
   * scope it is not said that they left. A report on positions does not say NOT_VISIBLE: the figures above it leave these
   * people out as well (§2.8b), and each of them says so itself.
   */
  async hiddenPeople(tx: Tx, run: ReportRun, ds: ReportDataset): Promise<HiddenWhy[]> {
    if (ds.groups) return this.hiddenPeople(tx, run, ds.groups.of);
    if (ds.subject === 'RECORD') return [];
    if (run.includeInactive && this.access.all(run.open)) return [];
    const visible = (user: Prisma.Sql) => this.access.person(run.open, user, run.c.today);
    const why = new Set<HiddenWhy>();
    // asked is only whether there is a row: nothing is ordered or added up
    const limited = ds.after?.(run);
    run = { ...run, needs: new Set(limited ? [limited.column] : []) };
    for (const v of run.open) {
      // somebody who sees only themself has no team whose work could be missing
      if (v.grants.some((g) => g.scope !== 'ORG' && !isSubtree(g.scope))) continue;
      const limits = v.grants.flatMap((g) => (g.scope === 'ORG' ? [] : [this.limit(run, g)]));
      const each = v.grants.map((g) => (g.scope === 'ORG' ? null : this.limit(run, g)));
      for (const l of limits) run = { ...run, areas: await this.areas(tx, run, run.c.today, l) };
      const parts = each.map((l) => this.within(run, ds, l));
      const after = ds.after?.(run);
      if (after) {
        const gate = run.columnOpen.get(after.column);
        const x = at('s', after.column);
        parts.push(after.where(gate ? Prisma.sql`CASE WHEN ${this.gate(run, gate)} THEN ${x} END` : x));
      }
      if (ds.subject === 'CUSTOMER') {
        // customers of my part whose person or territory is not open to me today; nobody "left" here
        if (this.access.all(run.open)) continue;
        const s = await this.source(tx, run, ds);
        const [x] = await this.hashed(
          tx,
          isOnce(ds, run),
          () => tx.$queryRaw<{ some: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM (${s}) s JOIN customers cu ON cu.id = ${at('s', this.customerColumn(run, ds)!)}
                          WHERE ${andAll(parts)} AND (${this.access.customer(run.open, 'cu')}) IS NOT TRUE) AS some`,
        );
        if (x?.some) why.add('NOT_VISIBLE');
        continue;
      }
      const id = Prisma.sql`u.id`;
      const kinds: [HiddenWhy, Prisma.Sql][] = run.def.viewKeys.includes(PERM.gpsTimelineView)
        ? []
        : [['NOT_VISIBLE', Prisma.sql`NOT ${visible(id)}`]];
      if (!run.includeInactive) kinds.push(['LEFT', Prisma.sql`u.status <> 'ACTIVE' AND ${visible(id)}`]);
      for (const [k, who] of kinds) {
        if (why.has(k)) continue;
        // usually nobody: then no row has to be read
        const only = await this.few(tx, run, ds, [who], limits);
        if (only?.length === 0) continue;
        const s = await this.source(
          tx,
          { ...run, only, inside: (f) => andAll(each.map((l) => this.placed(run, l, f))) },
          ds,
        );
        const [x] = await this.hashed(
          tx,
          isOnce(ds, run),
          () => tx.$queryRaw<{ some: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM (${s}) s JOIN users u ON u.id = s.user_id WHERE ${andAll(parts)} AND ${this.present(run, ds)}
                            AND ${who}) AS some`,
        );
        if (x?.some) why.add(k);
      }
    }
    return HIDDEN_WHY.filter((w) => why.has(w));
  }

  private limit(run: ReportRun, g: ScopeGrant): NonNullable<Scoped['limit']> {
    const treeKey = this.access.figures.scope.treeOf(g.scope);
    return { treeKey, actorId: run.c.auth.userId, maxDepth: g.maxDepth ?? 1000 };
  }

  /** Names of the nodes of the day, for the rows that are shown: only a node the caller may open is named. */
  async nodes(tx: Tx, run: ReportRun, rows: readonly RawRow[]): Promise<Map<string, string>> {
    if (!rows.length) return new Map();
    const today = run.c.today;
    const name = (tree: string) => Prisma.sql`(SELECT n.name FROM hierarchy_nodes n WHERE n.id = ${placeOn('x', tree)}
       AND ${this.access.node(run.open, tree, Prisma.sql`n.id`, today)})`;
    const list = await tx.$queryRaw<{ user_id: string; day: string; name: string | null }[]>`
      SELECT x.user_id::text, x.day::text, COALESCE(${name(REPORTING_TREE)}, ${name(TERRITORY_TREE)}) AS name
        FROM (SELECT DISTINCT * FROM unnest(${rows.map((r) => r.userId)}::uuid[], ${rows.map((r) => r.placeDay ?? r.day)}::date[]) AS t(user_id, day)) x`;
    return new Map(list.flatMap((r) => (r.name ? [[`${r.user_id}|${r.day}`, r.name] as const] : [])));
  }
}
