import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { addDays, type IsoDay } from '../../common/dates.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { type FieldIssue, invalid } from '../../common/errors/app-error.js';
import type { KpiBreakdown, KpiBreakdownRequest } from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import { seesAll, type Visible } from '../../rbac/scope.service.js';
import { derive } from './catalogue.js';
import { textIn } from './definitions.js';
import { type FirstDay, measuresOf } from './figure-engine.js';
import { andAll, compareDec, judgeOf } from './figure-math.js';
import type { Days } from './figure-period.js';
import {
  childOn,
  FigureReader,
  type Range,
  rangeKey,
  type RowsOf,
  type Scoped,
  TOTAL,
  WHOLE_PERIOD,
} from './figure-reader.js';
import {
  type Evaluated,
  type FigureContext,
  type FigurePlan,
  FiguresService,
  type KpiValueView,
  type Planned,
  type FigureOptions,
  type ValueOptions,
} from './figures.service.js';

type Input = z.output<typeof KpiBreakdownRequest>;
type Answer = z.output<typeof KpiBreakdown>;
type Row = { id: string; code: string; name: string; inactive: boolean };
type RowKey = Answer['rows'][number]['key'];
/** The rows of an answer: how the facts are grouped, and what each row is called. */
type Rows = {
  of: RowsOf;
  /** All that match, in the default order */
  list: { id: string; name: string; key: RowKey }[];
  first?: FirstDay;
  options: ValueOptions;
};

/**
 * What only the standard reports ask of a breakdown (§4.2c), never the route: rows of hierarchy levels instead of the
 * children (RPT-16, 17), and rows with at least a value of one figure (RPT-14).
 */
export type BreakdownMore = {
  /** Every node of these levels (keys of `hierarchy_levels` of the tree) below the subject, in tree order */
  levels?: readonly string[];
  /** Only rows whose value of this figure (one of the codes) is known and at least `min`: the others are no rows at all */
  atLeast?: { code: string; min: number };
  /** Rows of a file, instead of a page of the request: those after the last one read before (P11-B192) */
  read?: { after: RowMark | null; limit: number };
  /** Nothing is written to the location log: the answer names the people instead (`located`) */
  silent?: true;
  /** The totals are the figures of the subject itself, also work that is in no row (RPT-16, 17 with a chosen node) */
  ownTotals?: boolean;
  /**
   * The openings of the report itself. When no figure is open to the caller they decide who is a row (§4.1: closed
   * figures are left out, not the rows); with a figure its own opening does.
   */
  open?: readonly Visible[];
};
/** Which people or nodes may be a row; `all`: everybody, removed nodes too */
type OpenRows = {
  all: boolean;
  user: (id: Prisma.Sql, today: IsoDay) => Prisma.Sql;
  node: (treeKey: string, id: Prisma.Sql, today: IsoDay) => Prisma.Sql;
};
/**
 * The last row that a file has read: its id, the value it was ordered by, and how many rows were read. The next rows
 * are found again by the place of this one in the order, so a row that came or went before it moves nothing.
 */
export type RowMark = { id: string; value: string | null; read: number };
/** The answer to a report: with `atLeast`, why rows may be missing (an empty value that might meet the minimum) */
export type InsideAnswer = Answer & {
  unsure?: 'BUILDING' | 'RETENTION';
  /** With `silent`: whose location data the answer shows, without the caller */
  located?: string[];
  /** With `read`: where the next rows begin; null = these were the last */
  next?: RowMark | null;
};

/** The number of the first row behind the marked one, and the mark of a row */
type Place = ((m: RowMark) => number) & { mark: (id: string, read: number) => RowMark };
/** `by`: the place by the order; without it that of the row itself. A marked row that is gone: by the number read. */
function placeIn(
  list: Rows['list'],
  by?: (m: RowMark) => number | null,
  valueOf: (id: string) => string | null = () => null,
): Place {
  const own = (m: RowMark) => {
    const at = list.findIndex((r) => r.id === m.id);
    return at < 0 ? null : at + 1;
  };
  return Object.assign((m: RowMark) => (by ?? own)(m) ?? Math.min(m.read, list.length), {
    mark: (id: string, read: number): RowMark => ({ id, value: valueOf(id), read }),
  });
}

const refuse = (path: string, code = 'NOT_ALLOWED', params?: Record<string, unknown>): never => {
  const issue: FieldIssue = { path, code, ...(params ? { params } : {}) };
  throw invalid('This cannot be combined', [issue]);
};

/** What a card of a dashboard needs on top of the request of the API. */
export type BreakdownOptions = FigureOptions & {
  /** The rules of a card: figures that need the caller as subject are not in it, a figure without days shows no trend */
  card?: true;
  /** View keys on top of those of the figures */
  also?: readonly string[];
  /** The tree of the first nodes when the answer is about the organization; ignored for any other subject */
  topTree?: 'ORG_REPORTING' | 'TERRITORY';
  /** Rows with a smaller base (denominator of the sorted percentage) are left out; their number is `belowBase` */
  minBase?: number;
  /** A ranking: the best or the last of the sorted figure first, whichever direction is the better one; replaces `dir` */
  best?: 'FIRST' | 'LAST';
  /** As for the values: coverage of many people is not calculated */
  storedOnly?: boolean;
};

/** POST /kpis/breakdown (PHASE11_CONTRACT §2.8a, §8.2a): the figures of the parts of one subject. */
@Injectable()
export class KpiBreakdownService {
  constructor(
    private readonly figures: FiguresService,
    private readonly reader: FigureReader,
  ) {}

  async breakdown(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    input: Input,
    o: BreakdownOptions = {},
  ): Promise<Answer & { belowBase: number }> {
    this.combination(input);
    return this.figures.answer(
      auth,
      authz,
      modules,
      (tx, c) => {
        c.storedOnly = o.storedOnly;
        return this.make(tx, c, input, o);
      },
      (tx, plan) => this.work(tx, plan, input, {}, o),
      o,
    );
  }

  /**
   * The same answer inside a transaction and context that the caller already has (the standard reports RPT-14, 16 and
   * 17, §4.2c: their rows ARE this breakdown). The caller is a figure answer itself, so the facts are refreshed and the
   * state is that of its transaction. The context must be the report frame's (`ReportsService.prepare`): its `alsoKeys`
   * hold the further keys of a file, and `more` is never taken from a request (review of c47bf95).
   */
  async inside(tx: Tx, c: FigureContext, input: Input, more: BreakdownMore = {}): Promise<InsideAnswer> {
    this.combination(input);
    if (more.levels && input.by !== 'CHILD_NODES') refuse('levels');
    if (more.atLeast && !input.codes.includes(more.atLeast.code)) refuse('atLeast', 'NOT_IN_LIST', { list: 'codes' });
    return this.work(tx, await this.make(tx, c, input, {}, more), input, more);
  }

  /**
   * `report`: a report names the tree of its rows whatever the subject turns out to be. Without a chosen node the
   * subject of a caller who can't see the organization is their own node, and that is fine in the same tree.
   */
  private async make(
    tx: Tx,
    c: FigureContext,
    input: Input,
    o: BreakdownOptions,
    report?: BreakdownMore,
  ): Promise<FigurePlan> {
    const ownTree = !!report;
    const p = await this.figures.plan(tx, c, input, {
      ...(input.by === 'DAY' ? { noPeriods: 'by', byDay: 'by' } : {}),
      ...(o.card ? { card: 'PARTS' as const, also: o.also } : {}),
      ...(report?.open ? { rows: { open: report.open, tree: input.tree ?? null } } : {}),
    });
    const s = p.subject.subject;
    // a report of people for somebody who sees only themself: one row, their own (§2.8); one of nodes has none
    if (s.kind === 'USER' && input.by !== 'DAY' && !ownTree) refuse('by');
    const sameTree = ownTree && s.kind === 'NODE' && s.treeKey === input.tree;
    if (s.kind !== 'ORG' && input.tree && !sameTree && !(ownTree && s.kind === 'USER')) refuse('tree');
    return p;
  }

  private async work(
    tx: Tx,
    plan: FigurePlan,
    input: Input,
    more: BreakdownMore,
    o: BreakdownOptions = {},
  ): Promise<InsideAnswer & { belowBase: number }> {
    const f = this.figures;
    const tree = plan.subject.subject.kind === 'ORG' ? (input.tree ?? o.topTree) : undefined;
    let rows = await this.rows(tx, plan, { ...input, tree }, more);
    const e = await f.evaluate(tx, plan, rows.of, rows.first);
    const ids = rows.list.map((r) => r.id);
    let unsure: InsideAnswer['unsure'];
    if (more.atLeast) ({ rows, unsure } = await this.atLeast(tx, plan, e, rows, more.atLeast));
    const {
      list: order,
      belowBase,
      place,
    } = await this.order(
      plan,
      input,
      rows,
      (only) => f.values(tx, plan, e, ids, { ...rows.options, only, sorting: true }),
      o,
    );
    const { read } = more;
    const start = !read ? (input.page - 1) * input.pageSize : read.after ? place(read.after) : 0;
    const page = order.slice(start, start + (read ? read.limit : input.pageSize));
    // rows of levels can lie in each other: their sum is no figure, so the totals are the subject's own (as /kpis/values)
    const own = more.ownTotals || !!more.levels;
    const whole = own ? await f.evaluate(tx, plan, null) : e;
    const values = await f.values(tx, plan, e, [...page.map((r) => r.id), ...(own ? [] : [TOTAL])], rows.options);
    const totals = own ? (await f.values(tx, plan, whole, [TOTAL])).get(TOTAL)! : values.get(TOTAL)!;
    if (whole !== e) for (const id of whole.seen) e.seen.add(id);
    if (!more.silent) await f.logLocation(tx, plan, e);
    const hidden =
      [...values.values(), totals].some((list) => list.some((v) => v.hiddenPeople)) ||
      (input.by === 'PEOPLE' && (await this.hiddenPeople(tx, plan)));
    return {
      ...(await f.head(tx, plan, whole, totals)),
      omitted: plan.omitted,
      columns: plan.items.map((i, n) => ({
        code: i.kpi.code,
        label: textIn(i.kpi.labels, plan.c.language, i.kpi.code),
        unit: totals[n]!.unit,
        direction: judgeOf(i.version, i.type).direction,
      })),
      rows: page.map((r) => ({
        key: r.key,
        values: r.key.kind === 'DAY' ? this.dayRow(plan, r.id, values.get(r.id)!) : values.get(r.id)!,
      })),
      totals,
      pagination: { page: input.page, pageSize: input.pageSize, total: order.length },
      belowBase,
      ...(hidden ? { hiddenPeople: true as const } : {}),
      ...(unsure ? { unsure } : {}),
      ...(more.silent ? { located: [...e.seen].sort() } : {}),
      ...(read
        ? {
            next:
              start + page.length < order.length && page.length
                ? place.mark(page.at(-1)!.id, start + page.length)
                : null,
          }
        : {}),
    };
  }

  /** How many rows `inside` would have: for the size of a file, without calculating what they show. */
  async count(tx: Tx, c: FigureContext, input: Input, more: BreakdownMore = {}): Promise<number> {
    this.combination(input);
    const plan = await this.make(tx, c, input, {}, more);
    const tree = plan.subject.subject.kind === 'ORG' ? input.tree : undefined;
    const rows = await this.rows(tx, plan, { ...input, tree }, more);
    if (!more.atLeast) return rows.list.length;
    const e = await this.figures.evaluate(tx, plan, rows.of, rows.first);
    return (await this.atLeast(tx, plan, e, rows, more.atLeast)).rows.list.length;
  }

  /**
   * People in scope today (`open`) whose work is in the figures of the subject (§6.6): a file of nodes names nobody, so
   * these people are noted beside its nodes. With an opening of the report, not of each figure: a person is in it or not.
   */
  async peopleBehind(
    tx: Tx,
    c: FigureContext,
    input: Input,
    open: (user: Prisma.Sql) => Prisma.Sql,
    more: BreakdownMore = {},
  ): Promise<string[]> {
    this.combination(input);
    const p = await this.make(tx, c, input, {}, more);
    for (const i of p.items) i.asks ??= this.figures.asksOf(p, i);
    const mine = Prisma.sql`f.user_id IN (SELECT u.id FROM users u WHERE ${open(Prisma.sql`u.id`)})`;
    const groups = new Map<string, FigurePlan['items']>();
    for (const i of p.items) {
      const key = JSON.stringify(i.opening.limit);
      groups.set(key, [...(groups.get(key) ?? []), i]);
    }
    const out = new Set<string>();
    for (const items of groups.values())
      for (const id of await this.working(tx, { ...p, items }, this.figures.scopedOf(p, items[0]!), mine)) out.add(id);
    return [...out];
  }

  /**
   * Only `hiddenPeople` of the PEOPLE breakdown of `input` (§2.8a): whether people out of scope today worked in the
   * subject's period, without calculating any figure or row. Stops at the first such person; false at once for figures
   * the caller sees for the whole organization. For callers that need the yes/no only (the calendar of a node, B9).
   */
  async hasHiddenPeople(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    input: Input,
    opts: FigureOptions = {},
  ): Promise<boolean> {
    const f = this.figures;
    const asked = { ...input, by: 'PEOPLE' as const, page: 1, pageSize: 1 };
    this.combination(asked);
    return f.answer(
      auth,
      authz,
      modules,
      (tx, c) => f.plan(tx, c, asked, {}),
      (tx, plan) => {
        // the asks of each figure, as evaluate() makes them (no figure is read or calculated here)
        for (const i of plan.items) i.asks ??= f.asksOf(plan, i);
        return this.hiddenPeople(tx, plan);
      },
      opts,
    );
  }

  private combination(input: Input): void {
    const { by, sort } = input;
    if (input.tree && by !== 'CHILD_NODES') refuse('tree');
    if (by === 'DAY' && input.q) refuse('q');
    if (!sort) return;
    if (sort.by === (by === 'DAY' ? 'NAME' : 'DATE')) refuse('sort.by');
    if (sort.by === 'VALUE') {
      if (!sort.code) refuse('sort.code', 'REQUIRED');
      else if (!input.codes.includes(sort.code)) refuse('sort.code', 'NOT_IN_LIST', { list: 'codes' });
    } else if (sort.code) refuse('sort.code');
  }

  // ───────────────────────────── rows ─────────────────────────────

  /** Days that count for this answer: up to today, and the whole period when one of its measures looks ahead. */
  private counted(p: FigurePlan, d: Days): Days | null {
    const ahead = p.items.some((i) => i.asks!.flatMap(measuresOf).some((m) => WHOLE_PERIOD.has(m)));
    const to = ahead || d.to < p.c.today ? d.to : p.c.today;
    return d.from > to ? null : { from: d.from, to };
  }

  /**
   * The rows whose value of one figure is known and at least `min` (RPT-14): read like the order, shown to nobody. A row
   * left out with an empty value (BUILDING, RETENTION) might meet the minimum: `unsure` says so, never silently.
   */
  private async atLeast(
    tx: Tx,
    p: FigurePlan,
    e: Evaluated,
    rows: Rows,
    o: NonNullable<BreakdownMore['atLeast']>,
  ): Promise<{ rows: Rows; unsure: InsideAnswer['unsure'] }> {
    if (!p.items.some((i) => i.kpi.code === o.code)) return { rows: { ...rows, list: [] }, unsure: undefined };
    const ids = rows.list.map((r) => r.id);
    const values = await this.figures.values(tx, p, e, ids, { ...rows.options, only: o.code, sorting: true });
    const min = String(o.min);
    const why = new Set<string>();
    const list = rows.list.filter((r) => {
      const v = values.get(r.id)?.[0];
      if (v && v.value === null && v.reason) why.add(v.reason);
      return v !== undefined && v.value !== null && compareDec(v.value, min) >= 0;
    });
    const unsure = why.has('RETENTION') ? 'RETENTION' : why.has('BUILDING') ? 'BUILDING' : undefined;
    return { rows: { ...rows, list }, unsure };
  }

  private async rows(tx: Tx, p: FigurePlan, input: Input, { levels, open }: BreakdownMore): Promise<Rows> {
    for (const i of p.items) i.asks = this.figures.asksOf(p, i);
    if (input.by === 'DAY') {
      const list: Rows['list'] = [];
      for (let d = p.days.from; d <= p.days.to; d = addDays(d, 1))
        list.push({ id: d, name: d, key: { kind: 'DAY', date: d } });
      return {
        of: { by: 'DAY' },
        list,
        first: (key, r) => (key === TOTAL ? undefined : key >= r.from && key <= r.to ? key : null),
        options: { plain: true },
      };
    }
    // a row must be open for every figure of the answer; the depth is the smallest of all of them
    const visible = this.openTo(
      p.items.map((i) => i.opening.visible),
      open ?? [],
    );
    const limit = p.items
      .flatMap((i) => (i.opening.limit ? [i.opening.limit] : []))
      .reduce<Scoped['limit']>((a, b) => (a && a.maxDepth <= b.maxDepth ? a : b), null);
    const scoped: Scoped = { subject: p.subject.subject, filters: p.filters, limit };
    const like = input.q ? `%${input.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
    const s = p.subject.subject;
    const treeKey = s.kind === 'NODE' ? s.treeKey : (input.tree ?? REPORTING_TREE);
    const ranges = [p.days, ...p.items.flatMap((i) => (i.previous ? [i.previous.spot.days] : []))];
    const firsts = new Map<string, Map<string, IsoDay>>();
    const under = s.kind === 'NODE' ? s.id : null;
    const load = (d: Days, ids: string[] | null) =>
      input.by === 'PEOPLE'
        ? this.people(tx, p, scoped, d, visible, like, ids)
        : levels
          ? // without a chosen node: below the node the subject fell back to, and that node too (P11-B164)
            this.ofLevels(tx, p, treeKey, under, !input.subject, levels, d, visible, like, ids)
          : this.children(tx, p, treeKey, under, d, visible, like, ids);
    const none = s.kind === 'USER' && input.by !== 'PEOPLE';
    const found = !none && (p.items.length || open?.length) ? await load(p.days, null) : [];
    const ids = found.map((r) => r.id);
    for (const d of ranges) {
      const key = `${d.from}|${d.to}`;
      if (firsts.has(key)) continue;
      const list = d === p.days ? found : await load(d, ids);
      firsts.set(key, new Map(list.flatMap((r) => (r.first ? [[r.id, r.first] as const] : []))));
    }
    const first: FirstDay = (key, r) => {
      const m = firsts.get(`${r.from}|${r.to}`);
      if (!m) return undefined;
      if (key !== TOTAL) return m.get(key) ?? null;
      return [...m.values()].reduce<IsoDay | null>((a, b) => (a && a <= b ? a : b), null);
    };
    const kind = input.by === 'PEOPLE' ? ('USER' as const) : ('NODE' as const);
    return {
      of:
        kind === 'USER'
          ? { by: 'USER', ids }
          : levels
            ? { by: 'NODE', treeKey, ids, under }
            : { by: 'CHILD', treeKey, under, ids },
      list: found.map((r) => ({
        id: r.id,
        name: r.name,
        key: { kind, id: r.id, code: r.code, name: r.name, ...(r.inactive ? { inactive: true as const } : {}) },
      })),
      first,
      options: {
        list: true,
        targets: { kind, treeKey: kind === 'NODE' ? treeKey : null, ids },
        ...(kind === 'USER' ? { person: (key: string) => key || null } : {}),
      },
    };
  }

  /** Open for every one of the figures; without any figure for one of the report's own openings (none = nobody). */
  private openTo(figures: readonly Visible[], report: readonly Visible[]): OpenRows {
    const { scope } = this.figures.access;
    // most figures of a report are open in the same way: one condition for them, not the same one again for each
    const once = (all: readonly Visible[]) => [...new Map(all.map((v) => [JSON.stringify(v), v])).values()];
    [figures, report] = [once(figures), once(report)];
    const of = (one: (v: Visible) => Prisma.Sql) =>
      figures.length
        ? andAll(figures.map(one))
        : Prisma.sql`(${Prisma.join([Prisma.sql`FALSE`, ...report.map(one)], ' OR ')})`;
    return {
      all: figures.length ? figures.every((v) => seesAll(v)) : report.some((v) => seesAll(v)),
      user: (id, today) => of((v) => scope.figureUserSql(v, id, today)),
      node: (treeKey, id, today) => of((v) => scope.figureNodeSql(v, treeKey, id, today)),
    };
  }

  /**
   * People in scope today who had a place in the subject on a counted day, and with coverage those with a customer there.
   * Somebody who is not active any more only with work in the period (§2.8a); in a closed week the work it was closed with,
   * also for targets, or late work of such a person would move the total.
   */
  private async people(
    tx: Tx,
    p: FigurePlan,
    scoped: Scoped,
    d: Days,
    visible: OpenRows,
    like: string | null,
    ids: string[] | null,
  ): Promise<(Row & { first: IsoDay | null })[]> {
    const c = p.c;
    const days = this.counted(p, d);
    const first = days ? this.reader.firstPlaced(scoped, days, c.today) : Prisma.sql`NULL::date`;
    const open = visible.user(Prisma.sql`u.id`, c.today);
    const work = ids ? null : await this.working(tx, p, scoped, Prisma.sql`TRUE`, { closed: true });
    const rows = await tx.$queryRaw<(Row & { first: IsoDay | null })[]>`
      SELECT * FROM (
        SELECT u.id::text AS id, u.employee_code AS code, u.full_name AS name, u.status <> 'ACTIVE' AS inactive,
               (${first})::text AS first
          FROM users u
         WHERE ${ids ? Prisma.sql`u.id = ANY(${ids}::uuid[])` : open}
           ${p.filters.userId ? Prisma.sql`AND u.id = ${p.filters.userId}::uuid` : Prisma.empty}
           ${like ? Prisma.sql`AND (u.full_name ILIKE ${like} OR u.employee_code ILIKE ${like})` : Prisma.empty}
        OFFSET 0) x
       ${work && scoped.subject.kind !== 'USER' ? Prisma.sql`WHERE x.id = ANY(${work}::text[]) OR (x.first IS NOT NULL AND NOT x.inactive)` : Prisma.empty}
       ORDER BY x.name, x.id`;
    // coverage there without a place there: the days of the period are the person's own
    return ids ? rows : rows.map((r) => ({ ...r, first: r.first ?? d.from }));
  }

  /** Nodes directly below the subject on a counted day that are open today; removed ones only for the organization. */
  private async children(
    tx: Tx,
    p: FigurePlan,
    treeKey: string,
    under: string | null,
    d: Days,
    visible: OpenRows,
    like: string | null,
    ids: string[] | null,
  ): Promise<(Row & { first: IsoDay | null })[]> {
    const c = p.c;
    const days = this.counted(p, d);
    const { all } = visible;
    // `IS TRUE`: the open nodes are found once, not joined (see hiddenPeople)
    const open = Prisma.sql`(${visible.node(treeKey, Prisma.sql`n.id`, c.today)}) IS TRUE`;
    const from = days?.from ?? d.from;
    const to = days?.to ?? addDays(d.from, -1);
    // a closed week: also every child on the path the week was closed with, where the structure was corrected since (§2.7)
    const kept = ids ? [] : await this.closedChildren(tx, p, treeKey, under);
    // under a node: its rows of depth 1. At the top: the node existed and nothing was above it, which can only begin on
    // the first day, when the node begins, or when a row above it ends
    const first = under
      ? Prisma.sql`(SELECT min(GREATEST(h.valid_from, ${from}::date)) FROM hierarchy_closure_history h
           WHERE h.tree_key = ${treeKey} AND h.ancestor_id = ${under}::uuid AND h.descendant_id = n.id AND h.depth = 1
             AND GREATEST(h.valid_from, ${from}::date) <= LEAST(h.valid_to - 1, ${to}::date))`
      : Prisma.sql`(SELECT min(t.d) FROM (
             SELECT ${from}::date AS d
             UNION SELECT CASE WHEN h.depth = 0 THEN h.valid_from ELSE h.valid_to END FROM hierarchy_closure_history h
                    WHERE h.tree_key = ${treeKey} AND h.descendant_id = n.id) t
           WHERE t.d BETWEEN ${from}::date AND ${to}::date AND ${childOn(treeKey, null, Prisma.sql`n.id`, Prisma.sql`t.d`)}
             AND EXISTS (SELECT 1 FROM hierarchy_closure_history me WHERE me.tree_key = ${treeKey} AND me.depth = 0
                            AND me.descendant_id = n.id AND me.valid_from <= t.d AND (me.valid_to IS NULL OR me.valid_to > t.d)))`;
    // only nodes that can be a row, before their first day is looked up one by one: a tree has up to 50 000 nodes. At the
    // top: a node without a parent today, a removed one, or one that was put below another after the first day
    const candidates = under
      ? Prisma.sql`SELECT h.descendant_id FROM hierarchy_closure_history h
           WHERE h.tree_key = ${treeKey} AND h.ancestor_id = ${under}::uuid AND h.depth = 1`
      : Prisma.sql`SELECT t.id FROM hierarchy_nodes t
           WHERE t.tree_key = ${treeKey} AND (t.parent_id IS NULL OR t.deleted_at IS NOT NULL)
          UNION SELECT h.descendant_id FROM hierarchy_closure_history h
           WHERE h.tree_key = ${treeKey} AND h.depth = 1 AND h.valid_from > ${from}::date`;
    return tx.$queryRaw<(Row & { first: IsoDay | null })[]>`
      SELECT * FROM (
        SELECT n.id::text AS id, n.code, n.name, n.deleted_at IS NOT NULL AS inactive, (${first})::text AS first
          FROM hierarchy_nodes n
         WHERE n.tree_key = ${treeKey}
           AND ${ids ? Prisma.sql`n.id = ANY(${ids}::uuid[])` : Prisma.sql`(n.id IN (${candidates}) OR n.id = ANY(${kept}::uuid[])) AND ${open}`}
           ${all ? Prisma.empty : Prisma.sql`AND n.deleted_at IS NULL`}
           ${like ? Prisma.sql`AND (n.name ILIKE ${like} OR n.code ILIKE ${like})` : Prisma.empty}
        OFFSET 0) x
       ${ids ? Prisma.empty : Prisma.sql`WHERE x.first IS NOT NULL OR x.id = ANY(${kept}::text[])`}
       ORDER BY x.name, x.id`.then((list) =>
      list.map((r) => (r.first === null && kept.includes(r.id) ? { ...r, first: from } : r)),
    );
  }

  /**
   * Nodes of these levels of the tree below `under` (null = the whole tree) on a counted day, open today; removed ones
   * only for the organization. `self`: also `under` itself, when it is not a chosen node but the caller's own. The first
   * day is the first one that `rowKey` counts for the row (`under` of the rows, P11-B164). A closed week: also the nodes
   * behind `under` on the paths it was closed with. In tree order: by the names on the way from the top, then the id. A node of a level that
   * lies below another chosen node is a row of its own as well (nothing is added up).
   */
  private async ofLevels(
    tx: Tx,
    p: FigurePlan,
    treeKey: string,
    under: string | null,
    self: boolean,
    levels: readonly string[],
    d: Days,
    visible: OpenRows,
    like: string | null,
    ids: string[] | null,
  ): Promise<(Row & { first: IsoDay | null })[]> {
    const c = p.c;
    const days = this.counted(p, d);
    const { all } = visible;
    // `IS TRUE`: the open nodes are found once, not joined (see hiddenPeople)
    const open = Prisma.sql`(${visible.node(treeKey, Prisma.sql`n.id`, c.today)}) IS TRUE`;
    const from = days?.from ?? d.from;
    const to = days?.to ?? addDays(d.from, -1);
    const deep = self ? Prisma.sql`TRUE` : Prisma.sql`h.depth > 0`;
    // below `under` on a day of the period (depth 1 and more), or in the tree at all (its own row of depth 0)
    const first = Prisma.sql`(SELECT min(GREATEST(h.valid_from, ${from}::date)) FROM hierarchy_closure_history h
         WHERE h.tree_key = ${treeKey} AND h.descendant_id = n.id
           AND ${under ? Prisma.sql`h.ancestor_id = ${under}::uuid AND ${deep}` : Prisma.sql`h.ancestor_id = n.id AND h.depth = 0`}
           AND GREATEST(h.valid_from, ${from}::date) <= LEAST(h.valid_to - 1, ${to}::date))`;
    const candidates = under
      ? Prisma.sql`SELECT h.descendant_id FROM hierarchy_closure_history h
           WHERE h.tree_key = ${treeKey} AND h.ancestor_id = ${under}::uuid AND ${deep}`
      : Prisma.sql`SELECT t.id FROM hierarchy_nodes t WHERE t.tree_key = ${treeKey}`;
    const kept = ids ? [] : await this.closedBelow(tx, p, treeKey, under, self);
    const path = Prisma.sql`(SELECT array_agg(a.name ORDER BY cl.depth DESC) FROM hierarchy_closure cl
         JOIN hierarchy_nodes a ON a.id = cl.ancestor_id WHERE cl.tree_key = ${treeKey} AND cl.descendant_id = n.id)`;
    return tx.$queryRaw<(Row & { first: IsoDay | null })[]>`
      SELECT x.id, x.code, x.name, x.inactive, x.first FROM (
        SELECT n.id::text AS id, n.code, n.name, n.deleted_at IS NOT NULL AS inactive, (${first})::text AS first,
               COALESCE(${path}, ARRAY[n.name]) AS path
          FROM hierarchy_nodes n JOIN hierarchy_levels l ON l.id = n.level_id
         WHERE n.tree_key = ${treeKey} AND l.tree_key = ${treeKey} AND l.key = ANY(${[...levels]}::text[])
           AND ${ids ? Prisma.sql`n.id = ANY(${ids}::uuid[])` : Prisma.sql`(n.id IN (${candidates}) OR n.id = ANY(${kept}::uuid[])) AND ${open}`}
           ${all ? Prisma.empty : Prisma.sql`AND n.deleted_at IS NULL`}
           ${like ? Prisma.sql`AND (n.name ILIKE ${like} OR n.code ILIKE ${like})` : Prisma.empty}
        OFFSET 0) x
       ${ids ? Prisma.empty : Prisma.sql`WHERE x.first IS NOT NULL OR x.id = ANY(${kept}::text[])`}
       ORDER BY x.path, x.id`.then((list) =>
      list.map((r) => (r.first === null && kept.includes(r.id) ? { ...r, first: from } : r)),
    );
  }

  /** Children of `under` (null = top nodes) on the stored paths of the CLOSED rows that this answer reads (§2.7). */
  private closedChildren(tx: Tx, p: FigurePlan, treeKey: string, under: string | null): Promise<string[]> {
    return this.closedNodes(tx, p, treeKey, (path) =>
      under ? Prisma.sql`${path}[array_position(${path}, ${under}::uuid) + 1]` : Prisma.sql`${path}[1]`,
    );
  }

  /** The same for every node behind `under` on those paths (null = on them at all), with `self` also `under`. */
  private closedBelow(tx: Tx, p: FigurePlan, treeKey: string, under: string | null, self: boolean): Promise<string[]> {
    return this.closedNodes(tx, p, treeKey, (path) =>
      under
        ? Prisma.sql`unnest(CASE WHEN ${path} IS NOT NULL
            THEN ${path}[array_position(${path}, ${under}::uuid) + ${self ? 0 : 1}:] END)`
        : Prisma.sql`unnest(${path})`,
    );
  }

  private async closedNodes(
    tx: Tx,
    p: FigurePlan,
    treeKey: string,
    of: (path: Prisma.Sql) => Prisma.Sql,
  ): Promise<string[]> {
    const ranges = this.mainRanges(p)
      .map((x) => x.range)
      .filter((r) => r.edition === 'CLOSED');
    if (!ranges.length) return [];
    const parts = ranges.flatMap((r) => {
      const daily = treeKey === TERRITORY_TREE ? Prisma.sql`f.territory_path` : Prisma.sql`f.org_path`;
      return [
        Prisma.sql`SELECT ${of(daily)} AS id FROM kpi_daily_facts f
           WHERE f.edition = 'CLOSED' AND f.date BETWEEN ${r.from}::date AND ${r.to}::date`,
        Prisma.sql`SELECT ${of(daily)} AS id FROM kpi_period_facts f JOIN planning_periods pp ON pp.id = f.period_id
           WHERE f.edition = 'CLOSED' AND pp.start_date = ${r.from}::date AND pp.end_date = ${r.to}::date`,
      ];
    });
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT x.id::text AS id FROM (${Prisma.join(parts, ' UNION ALL ')}) x WHERE x.id IS NOT NULL`;
    return rows.map((r) => r.id);
  }

  // ───────────────────────────── work of people ─────────────────────────────

  /**
   * What each figure counts for the subject: the closed copy where the answer shows it, else today's facts. A target has
   * closed values of its own, so its actual is asked live; with `closed` from the copy of the week, where there is one.
   */
  private mainRanges(p: FigurePlan, closed = false): { range: Range; measures: Set<string> }[] {
    const out = new Map<string, { range: Range; measures: Set<string> }>();
    for (const i of p.items) {
      const main = i.asks!.filter((a) => a.id.startsWith(`${i.kpi.code}|main|`));
      const a = main.find((x) => x.range.edition === 'CLOSED') ?? main[0];
      if (!a) continue;
      const d = derive(a.formula, a.formulas);
      const copied = closed && !!i.type && !!i.main.closed?.copied && d.frozenAtClosure && !d.period;
      const range: Range = copied ? { ...a.range, edition: 'CLOSED' } : a.range;
      const k = rangeKey(range);
      const g = out.get(k) ?? { range, measures: new Set<string>() };
      for (const m of measuresOf(a)) g.measures.add(m);
      out.set(k, g);
    }
    return [...out.values()];
  }

  private async working(
    tx: Tx,
    p: FigurePlan,
    s: Scoped,
    who: Prisma.Sql,
    o: { limit?: number; closed?: true } = {},
  ): Promise<string[]> {
    const out = new Set<string>();
    for (const { range, measures } of this.mainRanges(p, o.closed))
      for (const id of await this.reader.workers(tx, p.c, s, range, [...measures], who, o.limit)) out.add(id);
    return [...out];
  }

  /**
   * Work of people who are not in scope today, on days that count for this subject; it does not depend on `q` or page.
   * Figures with the same scope are asked together, and who is not in scope is found once, not again for every fact:
   * `IS TRUE` keeps the list a list. As a join it was read again for every fact when the tables had no statistics (88
   * million people read for a manager of 2,100).
   */
  private async hiddenPeople(tx: Tx, p: FigurePlan): Promise<boolean> {
    const groups = new Map<string, FigurePlan['items']>();
    for (const i of p.items) {
      if (seesAll(i.opening.visible)) continue;
      const key = JSON.stringify(i.opening);
      groups.set(key, [...(groups.get(key) ?? []), i]);
    }
    for (const items of groups.values()) {
      const [one] = items;
      const open = this.figures.access.scope.figureUserSql(one!.opening.visible, Prisma.sql`u.id`, p.c.today);
      const others = Prisma.sql`(f.user_id IN (SELECT u.id FROM users u WHERE NOT ${open})) IS TRUE`;
      if ((await this.working(tx, { ...p, items }, this.figures.scopedOf(p, one!), others, { limit: 1 })).length)
        return true;
    }
    return false;
  }

  // ───────────────────────────── order and days ─────────────────────────────

  /** By value as sent: rows without a value last in both directions, equal ones by name (§8.2a). */
  private async order(
    p: FigurePlan,
    input: Input,
    rows: Rows,
    valuesOf: (code: string) => Promise<Map<string, KpiValueView[]>>,
    o: Pick<BreakdownOptions, 'minBase' | 'best'>,
  ): Promise<{ list: Rows['list']; belowBase: number; place: Place }> {
    const { sort } = input;
    const minBase = o.minBase ?? 0;
    let down = sort?.dir === 'DESC';
    const asIs = (list: Rows['list']) => ({ list, belowBase: 0, place: placeIn(list) });
    if (!sort || sort.by !== 'VALUE') return asIs(down ? [...rows.list].reverse() : rows.list);
    const item = p.items.find((i) => i.kpi.code === sort.code);
    if (!item) return asIs(rows.list); // not shown to this person: its order would tell something about it
    if (o.best) down = (o.best === 'FIRST') === (judgeOf(item.version, item.type).direction !== 'DOWN');
    const values = await valuesOf(item.kpi.code);
    const of = (id: string) => {
      const v = values.get(id)![0]!;
      return this.after(p, rows, id) && !this.looksAhead(item) ? null : v.value;
    };
    // only a percentage has a base; a sum is what it is
    const base = (id: string) => values.get(id)![0]!.denominator;
    const small = (id: string) => minBase > 0 && base(id) !== undefined && compareDec(base(id)!, String(minBase)) < 0;
    type Known = { n: number; v: string | null };
    const before = (a: Known, b: Known) => {
      if (a.v === null || b.v === null) return a.v === b.v ? a.n - b.n : a.v === null ? 1 : -1;
      return (down ? -1 : 1) * compareDec(a.v, b.v) || a.n - b.n;
    };
    const known = rows.list
      .map((r, n) => ({ r, n, v: of(r.id) }))
      .filter((x) => !small(x.r.id))
      .sort(before);
    const list = known.map((x) => x.r);
    // the last row read may have another value by now: the rows go on behind the place it had
    const places = new Map(rows.list.map((r, n) => [r.id, n]));
    const place = placeIn(
      list,
      (m) => {
        const n = places.get(m.id);
        if (n === undefined) return null;
        const at = known.findIndex((x) => before(x, { n, v: m.value }) > 0);
        return at < 0 ? known.length : at;
      },
      of,
    );
    return { list, belowBase: rows.list.length - list.length, place };
  }

  private after(p: FigurePlan, rows: Rows, id: string): boolean {
    return rows.of.by === 'DAY' && id > p.c.today;
  }

  private looksAhead(i: Planned): boolean {
    return i.asks!.flatMap(measuresOf).every((m) => WHOLE_PERIOD.has(m));
  }

  /** A day that is still to come has only planned work: 0 would look like a bad day (§2.8a). */
  private dayRow(p: FigurePlan, day: IsoDay, values: KpiValueView[]): KpiValueView[] {
    if (day <= p.c.today) return values;
    return values.map((v, n) => {
      if (this.looksAhead(p.items[n]!)) return v;
      const { code, label, unit, direction, definitionVersion } = v;
      return { code, label, unit, direction, value: null, reason: 'NO_BASE', definitionVersion };
    });
  }
}
