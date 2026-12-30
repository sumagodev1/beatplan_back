import { Injectable } from '@nestjs/common';
import { HIDDEN_WHY } from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { isSubtree, type ScopeGrant } from '../../rbac/scope.js';
import { andAll } from '../kpi/figure-math.js';
import { FigureReader, type Scoped } from '../kpi/figure-reader.js';
import { ReportAccess } from './report-access.js';
import type { ColumnDef, ColumnType, RawRow, ReportDataset, ReportRun } from './report-types.js';

export type Sort = { key: string; dir: 'ASC' | 'DESC' };
export type HiddenWhy = (typeof HIDDEN_WHY)[number];
export type Totals = {
  count: number;
  values: Record<string, string | null>;
  reasons: Record<string, string>;
  /** Somebody the caller may not see had a value in one of the columns with keys of their own */
  hidden: boolean;
  /** The only other person behind a total with location data (§2.8b "exactly one person") */
  behind: string[];
};
/** Where a batch ended: the values of the order columns, as text. */
export type ReportCursor = (string | null)[];
type OrderTerm = { sql: Prisma.Sql; dir: 'ASC' | 'DESC'; cast: string };

const NAME = /^[a-z][a-z0-9_]*$/;
/** Column of the rows; the key comes from a definition, never from a request, and is checked all the same. */
const at = (alias: string, key: string): Prisma.Sql => {
  if (!NAME.test(key)) throw new Error(`bad column: ${key}`);
  return Prisma.raw(`${alias}."${key}"`);
};
const NUMBERS: ReadonlySet<ColumnType> = new Set(['COUNT', 'NUMBER', 'MONEY', 'PERCENT', 'DISTANCE', 'DURATION']);
const CAST: Partial<Record<ColumnType, string>> = { DATE: 'date', DATETIME: 'timestamptz', BOOLEAN: 'boolean' };
const castOf = (t: ColumnType) => (NUMBERS.has(t) ? 'numeric' : (CAST[t] ?? 'text'));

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

  /** All rows of the run that the caller may see; alias-free, with `__name`, `__code`, `__inactive`. */
  async rows(tx: Tx, run: ReportRun, ds: ReportDataset, q: string | undefined): Promise<Prisma.Sql> {
    const s = await ds.source(run, tx);
    const today = run.c.today;
    const cols: Prisma.Sql[] = [];
    for (const key of ds.columns) {
      const c = run.def.columns.find((x) => x.key === key);
      const as = Prisma.raw(`"${key}"`);
      const gate = run.columnOpen.get(key);
      if (!c || !gate) {
        cols.push(Prisma.sql`${at('s', key)} AS ${as}`);
        continue;
      }
      // a column with keys of its own: its values are of the caller, and of the people open to them with those keys (§2.8b)
      const open = Prisma.sql`(s.user_id = ${run.c.auth.userId}::uuid OR ${this.access.person([gate], Prisma.sql`s.user_id`, today)})`;
      const some = NUMBERS.has(c.type) ? Prisma.sql`${at('s', key)} <> 0` : Prisma.sql`${at('s', key)} IS NOT NULL`;
      cols.push(
        Prisma.sql`CASE WHEN ${open} THEN ${at('s', key)} END AS ${as}`,
        Prisma.sql`(NOT ${open} AND ${some}) IS TRUE AS ${Prisma.raw(`"${key}__h"`)}`,
      );
    }
    for (const key of (typeof ds.extra === 'function' ? ds.extra(run) : ds.extra) ?? [])
      cols.push(Prisma.sql`s.${Prisma.raw(`"${key}"`)}`);
    for (const key of ds.reasons ?? []) cols.push(Prisma.sql`${at('s', `${key}__r`)} AS ${Prisma.raw(`"${key}__r"`)}`);
    const like = q ? `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
    return Prisma.sql`
      SELECT s.key, s.user_id, s.day, u.full_name AS "__name", u.employee_code AS "__code", u.status <> 'ACTIVE' AS "__inactive",
             ${Prisma.join(cols, ', ')}
        FROM (${s}) s JOIN users u ON u.id = s.user_id
       WHERE ${this.access.person(run.open, Prisma.sql`s.user_id`, today)} AND ${this.within(run, null)}
         ${run.includeInactive ? Prisma.empty : Prisma.sql`AND u.status = 'ACTIVE'`}
         ${like ? Prisma.sql`AND (u.full_name ILIKE ${like} OR u.employee_code ILIKE ${like})` : Prisma.empty}`;
  }

  /** "The row lies in the filters of the run", by the place of the person on the day of the row. */
  private within(run: ReportRun, limit: Scoped['limit']): Prisma.Sql {
    const scoped: Scoped = { subject: { kind: 'ORG' }, filters: run.filters, limit };
    return this.figures.within(scoped, run.c.today, {
      user: Prisma.sql`s.user_id`,
      org: placeOn('s', REPORTING_TREE),
      territory: placeOn('s', TERRITORY_TREE),
      day: Prisma.sql`s.day`,
    });
  }

  /** Is the structure of the past complete for the filters of this run? */
  structureReady(tx: Tx, run: ReportRun): Promise<boolean> {
    return this.figures.structureReady(tx, { subject: { kind: 'ORG' }, filters: run.filters, limit: null });
  }

  async totals(tx: Tx, run: ReportRun, ds: ReportDataset, rows: Prisma.Sql): Promise<Totals> {
    const wanted = run.columns.filter((c) => c.total && !c.kpi && ds.columns.includes(c.key));
    const me = run.c.auth.userId;
    const totals = ds.totals?.(run) ?? {};
    const parts: Prisma.Sql[] = [Prisma.sql`count(*)::int AS n`];
    wanted.forEach((c, i) => {
      const x = at('r', c.key);
      const as = (p: string) => Prisma.raw(`"${p}${i}"`);
      const own = totals[c.key];
      if (c.total === 'OWN' && !own) throw new Error(`Report dataset ${ds.key} has no total for ${c.key}`);
      parts.push(Prisma.sql`(${own ?? Prisma.sql`COALESCE(sum(${x}), 0)`})::text AS ${as('t')}`);
      if (ds.reasons?.includes(c.key)) {
        const r = at('r', `${c.key}__r`);
        parts.push(
          Prisma.sql`CASE WHEN bool_or(${r} = 'RETENTION') THEN 'RETENTION' WHEN bool_or(${r} = 'BUILDING') THEN 'BUILDING' END AS ${as('r')}`,
        );
      }
      if (run.columnOpen.has(c.key))
        parts.push(
          Prisma.sql`COALESCE(bool_or(${at('r', `${c.key}__h`)}), FALSE) AS ${as('h')}`,
          Prisma.sql`COALESCE(bool_or(${x} <> 0), FALSE) AS ${as('s')}`,
        );
      if (this.isLocation(run, c))
        parts.push(
          Prisma.sql`(array_agg(DISTINCT r.user_id::text) FILTER (WHERE ${x} <> 0 AND r.user_id <> ${me}::uuid))[1:2] AS ${as('p')}`,
        );
    });
    const [t] = await tx.$queryRaw<Record<string, unknown>[]>`SELECT ${Prisma.join(parts, ', ')} FROM (${rows}) r`;
    const out: Totals = { count: Number(t!.n), values: {}, reasons: {}, hidden: false, behind: [] };
    const behind = new Set<string>();
    const gap = ds.gap?.(run) ?? null;
    wanted.forEach((c, i) => {
      const hidden = t![`h${i}`] === true;
      out.hidden ||= hidden;
      const reason =
        (gap && ds.reasons?.includes(c.key) ? gap : null) ??
        (t![`r${i}`] as string | null | undefined) ??
        (hidden && t![`s${i}`] === false ? 'SCOPE' : t![`t${i}`] === null ? 'NO_BASE' : null);
      out.values[c.key] = reason ? null : (t![`t${i}`] as string);
      if (reason) out.reasons[c.key] = reason;
      const people = (t![`p${i}`] as string[] | null | undefined) ?? [];
      if (!reason && people.length === 1) behind.add(people[0]!);
    });
    out.behind = [...behind];
    return out;
  }

  /** Does the column hold location data of the person of the row? (§2.8b, by its keys and not by its name) */
  isLocation(run: ReportRun, c: ColumnDef): boolean {
    return [...run.def.viewKeys, ...(c.requires ?? [])].includes('gps.timeline.view') && NUMBERS.has(c.type);
  }

  /** The order asked for, then the order of the report, then name, day and key: no two rows are equal in it. */
  private order(run: ReportRun, sort: Sort): OrderTerm[] {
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
    terms.push({ sql: Prisma.sql`r.key`, dir: 'ASC', cast: 'text' });
    return terms;
  }

  /** `after` = where the batch before ended (an export); `offset` = a page of the screen. */
  async page(
    tx: Tx,
    run: ReportRun,
    ds: ReportDataset,
    rows: Prisma.Sql,
    o: { sort: Sort; limit: number; offset?: number; after?: ReportCursor | null },
  ): Promise<{ rows: RawRow[]; next: ReportCursor | null }> {
    const terms = this.order(run, o.sort);
    const list = await tx.$queryRaw<Record<string, unknown>[]>`
      SELECT r.*, r.user_id::text AS "__user", r.day::text AS "__day",
             ${Prisma.join(
               terms.map((t, i) => Prisma.sql`(${t.sql})::text AS ${Prisma.raw(`"__o${i}"`)}`),
               ', ',
             )}
        FROM (${rows}) r
       ${o.after ? Prisma.sql`WHERE ${this.behind(terms, o.after)}` : Prisma.empty}
       ORDER BY ${Prisma.join(
         terms.map((t) => Prisma.sql`${t.sql} ${Prisma.raw(t.dir)}`),
         ', ',
       )}
       LIMIT ${o.limit + 1} OFFSET ${o.offset ?? 0}`;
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
    return { key: String(r.key), userId: r.__user as string | null, day: r.__day as string, values: r, reasons };
  }

  /** Points of the chart: the sums of these columns per day or per code, of all rows. */
  async chart(
    tx: Tx,
    run: ReportRun,
    ds: ReportDataset,
    rows: Prisma.Sql,
  ): Promise<{ key: string; values: (string | null)[] }[]> {
    const chart = run.def.chart!;
    const by = chart.by === 'DAY' ? Prisma.sql`r.day::text` : Prisma.sql`${at('r', chart.by)}::text`;
    const sums = chart.series.map((k) => {
      if (k === 'count') return Prisma.sql`count(*)::text`;
      const x = Prisma.sql`sum(${at('r', k)})::text`;
      // with one value missing the sum is unknown, never smaller (§2.6)
      return ds.reasons?.includes(k) ? Prisma.sql`CASE WHEN count(${at('r', `${k}__r`)}) = 0 THEN ${x} END` : x;
    });
    const list = await tx.$queryRaw<{ key: string; values: (string | null)[] }[]>`
      SELECT ${by} AS key, ARRAY[${Prisma.join(sums, ', ')}] AS values FROM (${rows}) r
       WHERE ${by} IS NOT NULL GROUP BY 1 ORDER BY 1`;
    return list;
  }

  /**
   * Did somebody who is not in this list do work that these filters count, on a day in the caller's own part of the
   * structure: a person out of the caller's scope today, or one who left (P11-C4: their work stays in the figures)?
   * Only that it is so and which of the two (P11-C64), never who or how much (§2.8). Of somebody out of the caller's
   * scope it is not said that they left.
   */
  async hiddenPeople(tx: Tx, run: ReportRun, ds: ReportDataset): Promise<HiddenWhy[]> {
    if (run.includeInactive && this.access.all(run.open)) return [];
    const s = await ds.source(run, tx);
    const visible = this.access.person(run.open, Prisma.sql`s.user_id`, run.c.today);
    const why = new Set<HiddenWhy>();
    for (const v of run.open) {
      // somebody who sees only themself has no team whose work could be missing
      if (v.grants.some((g) => g.scope !== 'ORG' && !isSubtree(g.scope))) continue;
      const parts = v.grants.map((g) => this.within(run, g.scope === 'ORG' ? null : this.limit(run, g)));
      const some = (who: Prisma.Sql) => Prisma.sql`
        EXISTS (SELECT 1 FROM (${s}) s JOIN users u ON u.id = s.user_id WHERE ${andAll(parts)} AND ${who})`;
      const [x] = await tx.$queryRaw<{ left: boolean; unseen: boolean }[]>`
        SELECT ${run.includeInactive ? Prisma.sql`FALSE` : some(Prisma.sql`u.status <> 'ACTIVE' AND ${visible}`)} AS left,
               ${some(Prisma.sql`NOT ${visible}`)} AS unseen`;
      if (x?.left) why.add('LEFT');
      if (x?.unseen) why.add('NOT_VISIBLE');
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
        FROM (SELECT DISTINCT * FROM unnest(${rows.map((r) => r.userId)}::uuid[], ${rows.map((r) => r.day)}::date[]) AS t(user_id, day)) x`;
    return new Map(list.flatMap((r) => (r.name ? [[`${r.user_id}|${r.day}`, r.name] as const] : [])));
  }
}
