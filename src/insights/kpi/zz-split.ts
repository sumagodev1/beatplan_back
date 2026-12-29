import { Injectable } from '@nestjs/common';
import { addDays, type IsoDay } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE, validOn } from '../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import { FactsReader } from '../facts/facts-reader.js';
import { B3B_COLUMNS } from '../facts/facts-sql.js';
import { PeriodFactsService } from '../facts/period-facts.service.js';
import { isDynMeasure, measureOf } from './catalogue.js';
import { andAll } from './figure-math.js';

/**
 * Sums of the facts for the subject, filters, days and rows of one request (PHASE11_CONTRACT §2.8, B4a). Everything of
 * a request that has the same subject is read in ONE statement: the period, the period before, the points of a trend and
 * the closed copy are only different ranges of it. Structure on the day: a fact counts where the person was placed on
 * that day (`hierarchy_closure_history`).
 */
export type Subject = { kind: 'ORG' } | { kind: 'NODE'; id: string; treeKey: string } | { kind: 'USER'; id: string };
export type Filters = { nodeId?: string; territoryNodeId?: string; teamId?: string; userId?: string };
export type Edition = 'LIVE' | 'CLOSED';
export type Range = { from: IsoDay; to: IsoDay; edition: Edition };
export const rangeKey = (r: Range): string => `${r.edition}|${r.from}|${r.to}`;
/** A subtree scope with a depth counts only placements within it, from the caller's own nodes (§2.8). */
export type DepthLimit = { treeKey: string; actorId: string; maxDepth: number };
export type Scoped = { subject: Subject; filters: Filters; limit: DepthLimit | null };
/**
 * The measures of one figure with location data (§2.8b): ALL of them count the same people, so distance ÷ visits has
 * both sides from the same rows. `open` = whose rows count; null = everybody's (ORG scope on gps.timeline.view). It is a
 * condition on the rows before they are added: no sum of any answer holds anybody else.
 */
export type Located = { id: string; measures: string[]; open: WhoCounts };
/** Decides whose location data an answer may count, for a person's id. Null = everybody's. */
export type WhoCounts = ((user: Prisma.Sql) => Prisma.Sql) | null;
/** Name of a measure as such a figure counts it. */
export const locatedKey = (g: Located, measure: string): string => `${g.id}#${measure}`;
/** Who is behind a located figure in one cell. */
export type People = {
  /** Somebody who counts, the caller included, had a value other than 0 */
  some: boolean;
  /** Exactly one person besides the caller had one */
  one?: string;
  /** More than one person besides the caller had one; neither this nor `one` = nobody else had */
  several?: true;
  /** Mark of the people left out who had one: equal marks = the same people */
  left?: string;
};
/** Who is behind several cells together. One without anybody changes nothing: the sum of A and of nobody is A's. */
export function together(cells: readonly (Omit<People, 'some'> | undefined)[]): Omit<People, 'some'> {
  const all = cells.flatMap((x) => (x ? [x] : []));
  const ones = new Set(all.flatMap((x) => (x.one ? [x.one] : [])));
  const [one] = ones;
  const several = ones.size > 1 || all.some((x) => x.several);
  const left = all.map((x) => x.left ?? '');
  return {
    ...(several ? { several } : one ? { one } : {}),
    ...(left.some(Boolean) ? { left: left.join(' ') } : {}),
  };
}

/**
 * Rows of a breakdown; the total is the sum of exactly these rows. CHILD: the node that stood directly below `under`
 * (null = a top node) on the day of the fact, on the way to its placement: every fact is in one row (§2.8a). NODE: every
 * listed node with its whole subtree (targets).
 */
export type RowsOf =
  | { by: 'CHILD'; treeKey: string; under: string | null; ids: string[] }
  | { by: 'NODE'; treeKey: string; ids: string[] }
  | { by: 'USER'; ids: string[] }
  | { by: 'DAY' };
/** First day of a row in a range; null = none. */
export type FirstDays = ReadonlyMap<string, IsoDay>;
/** Key of the sum over everything (the figure itself, or the total of the rows). */
export const TOTAL = '';

/**
 * Sum of a measure: null = one of its days lost its source (RETENTION); `missing` = newest day without the key.
 * `people` only under the id of a `Located`.
 */
export type MeasureSum = { v: string | null; missing?: IsoDay; people?: People };
export type Sums = Map<string, Map<string, Record<string, MeasureSum>>>;

export type FigureClock = { tenantId: string; today: IsoDay; timezone: string; /** the caller */ actorId: string };
/** Measures that count the whole period, also the days after today (§2.2 "Running period"). */
export const WHOLE_PERIOD: ReadonlySet<string> = new Set(['planned_visits', 'planned_activities']);
/** Location data (§2.8b): the catalogue says it, never the name of a measure. */
export const isLocation = (measure: string): boolean => measureOf(measure)?.requires === PERM.gpsTimelineView;
const COLUMN = /^[a-z_]+$/;
/** Column of a measure in the facts `f`; the key comes from the catalogue, never from a request. */
const column = (m: string): Prisma.Sql => {
  if (!COLUMN.test(m)) throw new Error(`bad measure: ${m}`);
  return Prisma.sql`f.${Prisma.raw(m)}`;
};
const name = (s: string) => Prisma.raw(`"${s}"`);

/** "`node` lies in the subtree of `ancestor` on `day`" by the structure of that day. */
export const inSubtree = (treeKey: string, ancestor: string, node: Prisma.Sql, day: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`EXISTS (SELECT 1 FROM hierarchy_closure_history h
     WHERE h.tree_key = ${treeKey} AND h.ancestor_id = ${ancestor}::uuid AND h.descendant_id = ${node}
       AND h.valid_from <= ${day} AND (h.valid_to IS NULL OR h.valid_to > ${day}))`;

/** Row `a` of the closure history counts on `day`. */
const onDay = (a: string, day: Prisma.Sql) => {
  const t = Prisma.raw(a);
  return Prisma.sql`${t}.valid_from <= ${day} AND (${t}.valid_to IS NULL OR ${t}.valid_to > ${day})`;
};

const inTeam = (teamId: string, user: Prisma.Sql, day: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`EXISTS (SELECT 1 FROM team_memberships tm
     WHERE tm.team_id = ${teamId}::uuid AND tm.user_id = ${user}
       AND tm.effective_from <= ${day} AND (tm.effective_to IS NULL OR tm.effective_to >= ${day}))`;

/** "`node` stood directly below `under` on `day`"; `under` null = it was a top node of the tree. */
export const childOn = (treeKey: string, under: string | null, node: Prisma.Sql, day: Prisma.Sql): Prisma.Sql =>
  under
    ? Prisma.sql`EXISTS (SELECT 1 FROM hierarchy_closure_history ch WHERE ch.tree_key = ${treeKey}
         AND ch.ancestor_id = ${under}::uuid AND ch.descendant_id = ${node} AND ch.depth = 1 AND ${onDay('ch', day)})`
    : Prisma.sql`NOT EXISTS (SELECT 1 FROM hierarchy_closure_history ch WHERE ch.tree_key = ${treeKey}
         AND ch.descendant_id = ${node} AND ch.depth > 0 AND ${onDay('ch', day)})`;

/**
 * The days of all ranges in pieces that do not overlap: every day of a piece lies in the same ranges and on the same side
 * of today. `parts` = which pieces make up which range.
 */
export function piecesOf(
  ranges: readonly Range[],
  today: IsoDay,
): { pieces: Range[]; parts: { range: number; piece: number }[] } {
  const pieces: Range[] = [];
  const parts: { range: number; piece: number }[] = [];
  for (const edition of ['LIVE', 'CLOSED'] as const) {
    const mine = ranges.flatMap((r, i) => (r.edition === edition ? [{ r, i }] : []));
    const cuts = mine.flatMap(({ r }) => [r.from, addDays(r.to, 1)]);
    if (cuts.length) cuts.push(addDays(today, 1));
    const at = [...new Set(cuts)].sort();
    for (let n = 0; n + 1 < at.length; n++) {
      const [from, to] = [at[n]!, addDays(at[n + 1]!, -1)];
      const inside = mine.filter(({ r }) => r.from <= from && to <= r.to);
      if (!inside.length) continue;
      const piece = pieces.push({ from, to, edition }) - 1;
      for (const { i } of inside) parts.push({ range: i, piece });
    }
  }
  return { pieces, parts };
}

/** More pieces than this are told apart fact by fact, fewer are read one after the other with constant days. */
const FEW = 3;
type Run = { n: number; starts: IsoDay[]; from: IsoDay; to: IsoDay; edition: Edition };
/** Neighbouring pieces that are read together; `n` = number of the first one. */
function runsOf(pieces: readonly Range[]): Run[] {
  const out: Run[] = [];
  pieces.forEach((p, n) => {
    const last = out.at(-1);
    if (last?.edition === p.edition && addDays(last.to, 1) === p.from) {
      last.starts.push(p.from);
      last.to = p.to;
    } else out.push({ n, starts: [p.from], ...p });
  });
  // PostgreSQL knows how many facts lie between two fixed days, but not how many rows a calculated group has
  return out.flatMap((r) =>
    r.starts.length > FEW
      ? [r]
      : r.starts.map((from, i) => ({ ...r, n: r.n + i, starts: [from], from, to: pieces[r.n + i]!.to })),
  );
}

@Injectable()
export class FigureReader {
  constructor(
    private readonly facts: FactsReader,
    private readonly periods: PeriodFactsService,
  ) {}

  /** Is the structure history of every tree of the request complete? */
  async structureReady(tx: Tx, s: Scoped, rows: RowsOf | null = null): Promise<boolean> {
    const trees = new Set<string>();
    if (rows && 'treeKey' in rows) trees.add(rows.treeKey);
    if (s.subject.kind === 'NODE') trees.add(s.subject.treeKey);
    if (s.filters.nodeId) trees.add(REPORTING_TREE);
    if (s.filters.territoryNodeId) trees.add(TERRITORY_TREE);
    for (const t of trees) if (!(await this.facts.treeReady(tx, t))) return false;
    return true;
  }

  /**
   * "This row belongs to the subject and its filters", for a row with a person, the two places and a day. The same rule
   * for daily facts (the day itself) and for coverage (its last day).
   */
  within(s: Scoped, today: IsoDay, f: { user: Prisma.Sql; org: Prisma.Sql; territory: Prisma.Sql; day: Prisma.Sql }) {
    const place = (tree: string) => (tree === TERRITORY_TREE ? f.territory : f.org);
    const parts: Prisma.Sql[] = [];
    if (s.subject.kind === 'NODE') {
      const { treeKey, id } = s.subject;
      parts.push(inSubtree(treeKey, id, place(treeKey), f.day));
    } else if (s.subject.kind === 'USER') parts.push(Prisma.sql`${f.user} = ${s.subject.id}::uuid`);
    if (s.filters.nodeId) parts.push(inSubtree(REPORTING_TREE, s.filters.nodeId, f.org, f.day));
    if (s.filters.territoryNodeId) parts.push(inSubtree(TERRITORY_TREE, s.filters.territoryNodeId, f.territory, f.day));
    if (s.filters.teamId) parts.push(inTeam(s.filters.teamId, f.user, f.day));
    if (s.filters.userId) parts.push(Prisma.sql`${f.user} = ${s.filters.userId}::uuid`);
    if (s.limit && s.subject.kind !== 'USER') {
      const l = s.limit;
      parts.push(Prisma.sql`EXISTS (SELECT 1 FROM node_user_assignments la JOIN hierarchy_closure_history lh
           ON lh.ancestor_id = la.node_id AND lh.tree_key = la.tree_key
         WHERE la.user_id = ${l.actorId}::uuid AND la.tree_key = ${l.treeKey} AND ${validOn('la', today)}
           AND lh.descendant_id = ${place(l.treeKey)} AND lh.depth <= ${l.maxDepth}
           AND lh.valid_from <= ${f.day} AND (lh.valid_to IS NULL OR lh.valid_to > ${f.day}))`);
    }
    return andAll(parts);
  }

  /** Alias `f` of kpi_daily_facts. */
  dailyWithin(s: Scoped, today: IsoDay): Prisma.Sql {
    return this.within(s, today, {
      user: Prisma.sql`f.user_id`,
      org: Prisma.sql`f.org_node_id`,
      territory: Prisma.sql`f.territory_node_id`,
      day: Prisma.sql`f.date`,
    });
  }

  /** Alias `f` of kpi_period_facts: the person's place on the last day, the CUSTOMER's territory (§2.4). */
  periodWithin(s: Scoped, today: IsoDay, last: IsoDay): Prisma.Sql {
    return this.within(s, today, {
      user: Prisma.sql`f.user_id`,
      org: Prisma.sql`f.org_node_id`,
      territory: Prisma.sql`f.customer_territory_node_id`,
      day: Prisma.sql`${last}::date`,
    });
  }

  /** Every measure (daily and period) over every range, for the total and, with `rows`, for each row. */
  async sums(
    tx: Tx,
    c: FigureClock,
    s: Scoped,
    ranges: Range[],
    measures: string[],
    rows: RowsOf | null,
    located: readonly Located[] = [],
  ): Promise<Sums> {
    const out: Sums = new Map();
    for (const r of ranges) out.set(rangeKey(r), new Map());
    // what lies in a child of the subject on a day lies in the subject on that day: not asked twice for every fact
    if (
      rows?.by === 'CHILD' &&
      s.subject.kind === 'NODE' &&
      rows.under === s.subject.id &&
      rows.treeKey === s.subject.treeKey
    )
      s = { ...s, subject: { kind: 'ORG' } };
    const day = measures.filter((m) => measureOf(m)?.grain === 'DAY');
    const period = measures.filter((m) => measureOf(m)?.grain === 'PERIOD');
    if ((day.length || located.length) && ranges.length) await this.daily(tx, c, s, ranges, day, rows, located, out);
    if (period.length) for (const r of ranges) await this.period(tx, c, s, r, period, rows, out);
    return out;
  }

  private put(out: Sums, r: Range, key: string, values: Record<string, MeasureSum>): void {
    const m = out.get(rangeKey(r))!;
    m.set(key, { ...m.get(key), ...values });
  }

  /**
   * Every fact is read once, however many ranges it belongs to: the days are cut into pieces that lie in the same ranges
   * (a year, its weeks and the year before share most of them), the facts are added up by piece, and the pieces by range.
   * Figures with location data are read apart, once for each group of people who count (§2.8b): the condition is asked
   * once for a fact, not once for each of its measures.
   */
  private async daily(
    tx: Tx,
    c: FigureClock,
    s: Scoped,
    ranges: Range[],
    measures: string[],
    rows: RowsOf | null,
    located: readonly Located[],
    out: Sums,
  ): Promise<void> {
    const user = Prisma.sql`f.user_id`;
    const everybody = located.filter((g) => !g.open);
    const wants = (list: readonly Located[]) =>
      list.flatMap((g) => g.measures.map((m) => ({ id: locatedKey(g, m), m })));
    const all = [...measures.map((m) => ({ id: m, m })), ...wants(everybody)];
    if (all.length) await this.added(tx, c, s, ranges, all, rows, everybody, null, out);
    const groups = new Map<string, { open: Prisma.Sql; list: Located[] }>();
    for (const g of located) {
      if (!g.open) continue;
      const open = g.open(user);
      const key = `${open.sql}|${JSON.stringify(open.values)}`;
      const same = groups.get(key) ?? { open, list: [] };
      same.list.push(g);
      groups.set(key, same);
    }
    for (const { open, list } of groups.values()) {
      await this.added(tx, c, s, ranges, wants(list), rows, list, open, out);
      await this.leftOut(tx, c, s, ranges, rows, list, open, out);
    }
  }

  /** The sums of `wants` and who is behind `located`, over the facts that pass `who`. */
  private async added(
    tx: Tx,
    c: FigureClock,
    s: Scoped,
    ranges: Range[],
    wants: readonly { id: string; m: string }[],
    rows: RowsOf | null,
    located: readonly Located[],
    who: Prisma.Sql | null,
    out: Sums,
  ): Promise<void> {
    const user = Prisma.sql`f.user_id`;
    // positions, not names: PostgreSQL cuts a name after 63 bytes and a `field:` key can be longer
    const inner: Prisma.Sql[] = [];
    const cols = wants.map(({ m }, i) => {
      const [sum, gone, day] = [name(`m${i}`), name(`g${i}`), name(`x${i}`)];
      const when = WHOLE_PERIOD.has(m) ? Prisma.empty : Prisma.sql`FILTER (WHERE NOT r.ahead)`;
      const total = Prisma.sql`COALESCE(sum(a.${sum}) ${when}, 0)::text`;
      if (isDynMeasure(m)) {
        inner.push(Prisma.sql`sum((f.dyn ->> ${m})::numeric) AS ${sum},
          max(f.date) FILTER (WHERE NOT (f.dyn ? ${m})) AS ${day}`);
        return Prisma.sql`${total} AS ${sum}, (max(a.${day}) ${when})::text AS ${day}`;
      }
      const col = column(m);
      inner.push(Prisma.sql`sum(${col}) AS ${sum}`);
      if ((B3B_COLUMNS as readonly string[]).includes(m)) return Prisma.sql`${total} AS ${sum}`;
      // one day whose source retention deleted makes the sum null, never a partial sum (§2.6)
      inner.push(Prisma.sql`bool_or(${col} IS NULL) AS ${gone}`);
      return Prisma.sql`CASE WHEN bool_or(a.${gone}) ${when} THEN NULL ELSE ${total} END AS ${sum}`;
    });
    located.forEach((g, i) => {
      const [some, first, last] = [name(`s${i}`), name(`a${i}`), name(`z${i}`)];
      const mine = this.anyOf(g, c);
      const other = Prisma.sql`${mine} AND ${user} <> ${c.actorId}::uuid`;
      inner.push(Prisma.sql`bool_or(${mine}) AS ${some}, min(${user}::text) FILTER (WHERE ${other}) AS ${first},
        max(${user}::text) FILTER (WHERE ${other}) AS ${last}`);
      cols.push(Prisma.sql`COALESCE(bool_or(a.${some}), FALSE) AS ${some}, min(a.${first}) AS ${first},
        max(a.${last}) AS ${last}`);
    });
    const list = await this.byRange(tx, c, s, ranges, rows, Prisma.join(inner, ', '), Prisma.join(cols, ', '), who);
    for (const { range, key, r } of list) {
      const values: Record<string, MeasureSum> = {};
      wants.forEach(({ id }, n) => {
        const missing = r[`x${n}`] as string | null | undefined;
        values[id] = { v: r[`m${n}`] as string | null, ...(missing ? { missing } : {}) };
      });
      located.forEach((g, n) => {
        const [first, last] = [r[`a${n}`], r[`z${n}`]] as (string | null)[];
        const people: People = { some: r[`s${n}`] === true };
        if (first && first === last) people.one = first;
        else if (first) people.several = true;
        values[g.id] = { v: '0', people };
      });
      this.put(out, range, key, values);
    }
  }

  /**
   * The mark of the people left out is made of all of them, so they are read on their own: they are few or none, and a
   * sorted list inside the sums would sort every fact.
   */
  private async leftOut(
    tx: Tx,
    c: FigureClock,
    s: Scoped,
    ranges: Range[],
    rows: RowsOf | null,
    located: readonly Located[],
    open: Prisma.Sql,
    out: Sums,
  ): Promise<void> {
    const worked = located.map((g) => this.anyOf(g, c));
    const col = (i: number) => name(`l${i}`);
    const marks = worked.map(
      (_, i) => Prisma.sql`md5(string_agg(DISTINCT a.t, ',' ORDER BY a.t) FILTER (WHERE a.${col(i)})) AS ${col(i)}`,
    );
    const list = await this.byRange(
      tx,
      c,
      s,
      ranges,
      rows,
      Prisma.sql`f.user_id::text AS t, ${Prisma.join(
        worked.map((w, i) => Prisma.sql`bool_or(${w}) AS ${col(i)}`),
        ', ',
      )}`,
      Prisma.join(marks, ', '),
      Prisma.sql`NOT ${open} AND (${Prisma.join(worked, ' OR ')})`,
      true,
    );
    for (const { range, key, r } of list)
      located.forEach((g, i) => {
        const left = r[`l${i}`] as string | null;
        if (!left) return;
        const people = out.get(rangeKey(range))!.get(key)?.[g.id]?.people ?? { some: false };
        this.put(out, range, key, { [g.id]: { v: '0', people: { ...people, left } } });
      });
  }

  /** `inner` over the facts of each piece and row (and person), then `outer` over the pieces of each range. */
  private async byRange(
    tx: Tx,
    c: FigureClock,
    s: Scoped,
    ranges: Range[],
    rows: RowsOf | null,
    inner: Prisma.Sql,
    outer: Prisma.Sql,
    who: Prisma.Sql | null,
    /** The first column of `inner` is the person */
    person = false,
  ): Promise<{ range: Range; key: string; r: Record<string, string | number | boolean | null> }[]> {
    const { key, join, only } = this.rowKey(rows);
    const { pieces, parts } = piecesOf(ranges, c.today);
    const added = runsOf(pieces).map(({ n, starts, from, to, edition }) => {
      const piece = starts.length === 1 ? Prisma.empty : Prisma.sql`+ width_bucket(f.date, ${starts}::date[]) - 1`;
      return Prisma.sql`SELECT ${n}::int ${piece} AS n, ${key ?? Prisma.sql`NULL::text`} AS k, ${inner}
          FROM kpi_daily_facts f ${join}
         WHERE f.edition = ${edition} AND f.date BETWEEN ${from}::date AND ${to}::date
           AND ${this.dailyWithin(s, c.today)} AND ${only} ${who ? Prisma.sql`AND ${who}` : Prisma.empty}
         GROUP BY 1, 2 ${person ? Prisma.sql`, 3` : Prisma.empty}`;
    });
    const list = await tx.$queryRaw<Record<string, string | number | boolean | null>[]>`
      SELECT r.i, a.k::text AS k, ${key ? Prisma.sql`GROUPING(a.k)::int` : Prisma.sql`1`} AS whole, ${outer}
        FROM (${Prisma.join(added, ' UNION ALL ')}) a
        JOIN unnest(${parts.map((x) => x.range)}::int[], ${parts.map((x) => x.piece)}::int[],
                    ${parts.map((x) => pieces[x.piece]!.from > c.today)}::boolean[]) AS r(i, n, ahead) ON r.n = a.n
       GROUP BY ${key ? Prisma.sql`GROUPING SETS ((r.i, a.k), (r.i))` : Prisma.sql`r.i, a.k`}`;
    return list.map((r) => ({ range: ranges[r.i as number]!, key: r.whole ? TOTAL : String(r.k), r }));
  }

  /** A fact has a value of this figure. */
  private anyOf(g: Located, c: FigureClock): Prisma.Sql {
    const past = Prisma.sql`f.date <= ${c.today}::date`;
    return Prisma.sql`(${Prisma.join(
      g.measures.map((m) => this.worked(m, past)),
      ' OR ',
    )})`;
  }

  private async period(
    tx: Tx,
    c: FigureClock,
    s: Scoped,
    r: Range,
    measures: string[],
    rows: RowsOf | null,
    out: Sums,
  ): Promise<void> {
    if (rows?.by === 'DAY') throw new Error('a period measure cannot be split by day');
    if (r.from > c.today) return; // it has not begun: nothing is due yet
    const last = r.to < c.today ? r.to : c.today;
    const rel = await this.periodRows(tx, c, r, last);
    if (!rel) return;
    const cols = measures.map((m, i) => {
      return Prisma.sql`COALESCE(sum(${column(m)}), 0)::text AS ${name(`m${i}`)}`;
    });
    const { key, join, only } = this.rowKey(rows, last);
    const list = await tx.$queryRaw<Record<string, string | number | null>[]>`
      SELECT ${key ? Prisma.sql`${key}::text` : Prisma.sql`NULL::text`} AS k,
             ${key ? Prisma.sql`GROUPING(${key})::int` : Prisma.sql`1`} AS whole, ${Prisma.join(cols, ', ')}
        FROM ${rel} f ${join}
       WHERE ${this.periodWithin(s, c.today, last)} AND ${only}
       ${key ? Prisma.sql`GROUP BY GROUPING SETS ((${key}), ())` : Prisma.empty}`;
    for (const x of list)
      this.put(
        out,
        r,
        x.whole ? TOTAL : String(x.k),
        Object.fromEntries(measures.map((m, i) => [m, { v: x[`m${i}`] as string | null }])),
      );
  }

  /**
   * The planning period with exactly these days, when its coverage is stored in this edition: LIVE rows only after a
   * complete run (never because some row exists), CLOSED rows are written with the closure.
   */
  async storedPeriod(tx: Tx, d: { from: IsoDay; to: IsoDay }, edition: Edition): Promise<string | null> {
    const [p] = await tx.$queryRaw<{ id: string }[]>`
      SELECT pp.id::text FROM planning_periods pp
       WHERE pp.kind IN ('WEEK', 'MONTH') AND pp.start_date = ${d.from}::date AND pp.end_date = ${d.to}::date
         AND ${
           edition === 'LIVE'
             ? Prisma.sql`EXISTS (SELECT 1 FROM kpi_period_calculated k WHERE k.period_id = pp.id)`
             : Prisma.sql`EXISTS (SELECT 1 FROM kpi_period_facts f WHERE f.period_id = pp.id AND f.edition = ${edition})`
         } LIMIT 1`;
    return p?.id ?? null;
  }

  /** Coverage rows of a range in one edition (alias `f`), or null when that edition has none. */
  private async periodRows(tx: Tx, c: FigureClock, r: Range, last: IsoDay): Promise<Prisma.Sql | null> {
    const stored = await this.storedPeriod(tx, r, r.edition);
    if (stored)
      return Prisma.sql`(SELECT * FROM kpi_period_facts x WHERE x.period_id = ${stored}::uuid AND x.edition = ${r.edition})`;
    return r.edition === 'CLOSED' ? null : this.periods.rangeSql(tx, c.tenantId, r, last);
  }

  /** A daily fact `f` has a value other than 0 of this measure, on a day that counts for it. */
  private worked(m: string, past: Prisma.Sql): Prisma.Sql {
    if (isDynMeasure(m)) return Prisma.sql`(${past} AND (f.dyn ->> ${m})::numeric <> 0)`;
    return WHOLE_PERIOD.has(m) ? Prisma.sql`${column(m)} <> 0` : Prisma.sql`(${past} AND ${column(m)} <> 0)`;
  }

  /** People matching `who` (over `f.user_id`) with a measure other than 0 in the range, for this subject. */
  async workers(
    tx: Tx,
    c: FigureClock,
    s: Scoped,
    r: Range,
    measures: readonly string[],
    who: Prisma.Sql,
    limit?: number,
  ): Promise<string[]> {
    const last = r.to < c.today ? r.to : c.today;
    const day = measures.filter((m) => measureOf(m)?.grain === 'DAY');
    const period = measures.filter((m) => measureOf(m)?.grain === 'PERIOD');
    const parts: Prisma.Sql[] = [];
    if (day.length) {
      const past = Prisma.sql`f.date <= ${c.today}::date`;
      const some = day.map((m) => this.worked(m, past));
      parts.push(Prisma.sql`SELECT f.user_id FROM kpi_daily_facts f
        WHERE f.edition = ${r.edition} AND f.date BETWEEN ${r.from}::date AND ${r.to}::date
          AND ${this.dailyWithin(s, c.today)} AND ${who} AND (${Prisma.join(some, ' OR ')})`);
    }
    const rel = period.length && r.from <= c.today ? await this.periodRows(tx, c, r, last) : null;
    if (rel) {
      const some = period.map((m) => Prisma.sql`${column(m)} <> 0`);
      parts.push(Prisma.sql`SELECT f.user_id FROM ${rel} f
        WHERE f.user_id IS NOT NULL AND ${this.periodWithin(s, c.today, last)} AND ${who} AND (${Prisma.join(some, ' OR ')})`);
    }
    if (!parts.length) return [];
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT w.user_id::text AS id FROM (${Prisma.join(parts, ' UNION ALL ')}) w
       ${limit ? Prisma.sql`LIMIT ${limit}` : Prisma.empty}`;
    return rows.map((x) => x.id);
  }

  /**
   * First day of the range on which person `u` had a place in the subject and all filters at once, as a scalar SQL
   * expression (NULL = on none). Intervals are cut with each other, so a long range costs no more than a short one.
   */
  firstPlaced(s: Scoped, d: { from: IsoDay; to: IsoDay }, today: IsoDay): Prisma.Sql {
    const tables: Prisma.Sql[] = [];
    const starts: Prisma.Sql[] = [];
    const ends: Prisma.Sql[] = [];
    const placed = new Set<string>();
    /** the primary place in a tree, once per tree */
    const place = (tree: string) => {
      const a = tree === TERRITORY_TREE ? 'pt' : 'po';
      const t = Prisma.raw(a);
      if (!placed.has(tree)) {
        placed.add(tree);
        tables.push(Prisma.sql`(SELECT node_id, effective_from, effective_to FROM node_user_assignments
           WHERE user_id = u.id AND tree_key = ${tree} AND is_primary) ${t}`);
        starts.push(Prisma.sql`${t}.effective_from`);
        ends.push(Prisma.sql`${t}.effective_to`);
      }
      return Prisma.sql`${t}.node_id`;
    };
    let n = 0;
    const structure = (tree: string, cond: (h: Prisma.Sql) => Prisma.Sql) => {
      const h = Prisma.raw(`h${n++}`);
      const node = place(tree);
      tables.push(Prisma.sql`LATERAL (SELECT x.valid_from, x.valid_to - 1 AS last_day FROM hierarchy_closure_history x
         WHERE x.tree_key = ${tree} AND x.descendant_id = ${node} AND ${cond(Prisma.raw('x'))}) ${h}`);
      starts.push(Prisma.sql`${h}.valid_from`);
      ends.push(Prisma.sql`${h}.last_day`);
    };
    const below = (id: string) => (x: Prisma.Sql) => Prisma.sql`${x}.ancestor_id = ${id}::uuid`;
    if (s.subject.kind === 'NODE') structure(s.subject.treeKey, below(s.subject.id));
    if (s.filters.nodeId) structure(REPORTING_TREE, below(s.filters.nodeId));
    if (s.filters.territoryNodeId) structure(TERRITORY_TREE, below(s.filters.territoryNodeId));
    if (s.limit) {
      const l = s.limit;
      structure(
        l.treeKey,
        (x) => Prisma.sql`${x}.depth <= ${l.maxDepth} AND ${x}.ancestor_id IN (
          SELECT la.node_id FROM node_user_assignments la
           WHERE la.user_id = ${l.actorId}::uuid AND la.tree_key = ${l.treeKey} AND ${validOn('la', today)})`,
      );
    }
    if (s.filters.teamId) {
      tables.push(Prisma.sql`(SELECT effective_from, effective_to FROM team_memberships
         WHERE team_id = ${s.filters.teamId}::uuid AND user_id = u.id) tm`);
      starts.push(Prisma.sql`tm.effective_from`);
      ends.push(Prisma.sql`tm.effective_to`);
    }
    if (!tables.length) {
      // everybody: from the day the person exists, or from an earlier place
      const start = this.personStart();
      return Prisma.sql`(CASE WHEN ${start} <= ${d.to}::date THEN GREATEST(${d.from}::date, ${start}) END)`;
    }
    const lo = Prisma.sql`GREATEST(${d.from}::date, ${Prisma.join(starts, ', ')})`;
    // LEAST and GREATEST leave NULL out: an open end does not cut
    return Prisma.sql`(SELECT min(${lo}) FROM ${Prisma.join(tables, ' CROSS JOIN ')}
       WHERE ${lo} <= LEAST(${d.to}::date, ${Prisma.join(ends, ', ')}))`;
  }

  /** Day on which person `u` began to exist here: before it nothing happened. */
  private personStart(): Prisma.Sql {
    return Prisma.sql`LEAST((u.created_at AT TIME ZONE (SELECT timezone FROM tenants WHERE id = u.tenant_id))::date,
      (SELECT min(pa.effective_from) FROM node_user_assignments pa WHERE pa.user_id = u.id))`;
  }

  /** First day of the subject itself; null = no limit (the organization). */
  async subjectStart(tx: Tx, s: Subject): Promise<IsoDay | null> {
    if (s.kind === 'ORG') return null;
    const [r] =
      s.kind === 'USER'
        ? await tx.$queryRaw<{ d: IsoDay | null }[]>`
            SELECT (${this.personStart()})::text AS d FROM users u WHERE u.id = ${s.id}::uuid`
        : await tx.$queryRaw<{ d: IsoDay | null }[]>`
            SELECT min(valid_from)::text AS d FROM hierarchy_closure_history
             WHERE tree_key = ${s.treeKey} AND ancestor_id = ${s.id}::uuid AND descendant_id = ${s.id}::uuid`;
    return r?.d ?? null;
  }

  /** Group key of the rows, for a daily fact, or with `last` for coverage (the place on that day). */
  private rowKey(rows: RowsOf | null, last?: IsoDay): { key: Prisma.Sql | null; join: Prisma.Sql; only: Prisma.Sql } {
    const all = Prisma.sql`TRUE`;
    if (!rows) return { key: null, join: Prisma.empty, only: all };
    if (rows.by === 'DAY') return { key: Prisma.sql`f.date`, join: Prisma.empty, only: all };
    if (rows.by === 'USER')
      return {
        key: Prisma.sql`f.user_id`,
        join: Prisma.empty,
        only: Prisma.sql`f.user_id = ANY(${rows.ids}::uuid[])`,
      };
    const day = last ? Prisma.sql`${last}::date` : Prisma.sql`f.date`;
    const place =
      rows.treeKey === TERRITORY_TREE
        ? last
          ? Prisma.sql`f.customer_territory_node_id`
          : Prisma.sql`f.territory_node_id`
        : Prisma.sql`f.org_node_id`;
    return {
      key: Prisma.sql`rh.ancestor_id`,
      join: Prisma.sql`JOIN hierarchy_closure_history rh ON rh.tree_key = ${rows.treeKey} AND rh.descendant_id = ${place}
        AND rh.ancestor_id = ANY(${rows.ids}::uuid[]) AND ${onDay('rh', day)}`,
      only: rows.by === 'NODE' ? all : childOn(rows.treeKey, rows.under, Prisma.sql`rh.ancestor_id`, day),
    };
  }
}
