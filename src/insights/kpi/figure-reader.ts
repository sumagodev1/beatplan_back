import { Injectable } from '@nestjs/common';
import type { IsoDay } from '../../common/dates.js';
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
export type Scoped = {
  subject: Subject;
  filters: Filters;
  limit: DepthLimit | null;
  /** Whose location data counts: a predicate over a person's id. Null = everybody's (organization scope, §2.8b). */
  located: ((user: Prisma.Sql) => Prisma.Sql) | null;
};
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
 * Sum of a measure: null = one of its days lost its source (RETENTION); `missing` = newest day without the key. `who`:
 * first and last person with a value other than 0, only for location data (§2.8b): the same id twice = one person;
 * `left` = there was more, of people whose location data the caller may not see.
 */
export type MeasureSum = { v: string | null; missing?: IsoDay; who?: [string, string]; left?: true };
export type Sums = Map<string, Map<string, Record<string, MeasureSum>>>;

export type FigureClock = { tenantId: string; today: IsoDay; timezone: string };
/** Measures that count the whole period, also the days after today (§2.2 "Running period"). */
export const WHOLE_PERIOD: ReadonlySet<string> = new Set(['planned_visits', 'planned_activities']);
/** Location data (§2.8b): the catalogue says it, never the name of a measure. */
export const isLocation = (measure: string): boolean => measureOf(measure)?.requires === PERM.gpsTimelineView;
const COLUMN = /^[a-z_]+$/;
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
  ): Promise<Sums> {
    const out: Sums = new Map();
    for (const r of ranges) out.set(rangeKey(r), new Map());
    const day = measures.filter((m) => measureOf(m)?.grain === 'DAY');
    const period = measures.filter((m) => measureOf(m)?.grain === 'PERIOD');
    if (day.length && ranges.length) await this.daily(tx, c, s, ranges, day, rows, out);
    if (period.length) for (const r of ranges) await this.period(tx, c, s, r, period, rows, out);
    return out;
  }

  private put(out: Sums, r: Range, key: string, values: Record<string, MeasureSum>): void {
    const m = out.get(rangeKey(r))!;
    m.set(key, { ...m.get(key), ...values });
  }

  private async daily(
    tx: Tx,
    c: FigureClock,
    s: Scoped,
    ranges: Range[],
    measures: string[],
    rows: RowsOf | null,
    out: Sums,
  ): Promise<void> {
    const past = Prisma.sql`f.date <= ${c.today}::date`;
    const cols = measures.map((m, i) => {
      const as = name(`m${i}`);
      // positions, not names: PostgreSQL cuts a name after 63 bytes and a `field:` key can be longer
      if (isDynMeasure(m))
        return Prisma.sql`COALESCE(sum((f.dyn ->> ${m})::numeric) FILTER (WHERE ${past}), 0)::text AS ${as},
          max(f.date) FILTER (WHERE ${past} AND NOT (f.dyn ? ${m}))::text AS ${name(`x${i}`)}`;
      if (!COLUMN.test(m)) throw new Error(`bad measure: ${m}`);
      const col = Prisma.sql`f.${Prisma.raw(m)}`;
      const days = WHOLE_PERIOD.has(m) ? Prisma.sql`TRUE` : past;
      // distance and tracked time of others are not part of any sum, so no figure can show them (§2.8b)
      const open = isLocation(m) && s.located ? s.located(Prisma.sql`f.user_id`) : null;
      const when = open ? Prisma.sql`(${days} AND ${open})` : days;
      if ((B3B_COLUMNS as readonly string[]).includes(m))
        return Prisma.sql`COALESCE(sum(${col}) FILTER (WHERE ${when}), 0)::text AS ${as}`;
      // one day whose source retention deleted makes the sum null, never a partial sum (§2.6)
      const sum = Prisma.sql`CASE WHEN count(${col}) FILTER (WHERE ${when}) < count(*) FILTER (WHERE ${when}) THEN NULL
                             ELSE COALESCE(sum(${col}) FILTER (WHERE ${when}), 0)::text END AS ${as}`;
      if (!isLocation(m)) return sum;
      return Prisma.sql`${sum}, min(f.user_id::text) FILTER (WHERE ${when} AND ${col} <> 0) AS ${name(`a${i}`)},
                                max(f.user_id::text) FILTER (WHERE ${when} AND ${col} <> 0) AS ${name(`z${i}`)},
        ${open ? Prisma.sql`COALESCE(bool_or(${days} AND ${col} <> 0 AND NOT ${open}), FALSE)` : Prisma.sql`FALSE`} AS ${name(`l${i}`)}`;
    });
    const { key, join, only } = this.rowKey(rows);
    const min = ranges.map((r) => r.from).reduce((a, b) => (a < b ? a : b));
    const max = ranges.map((r) => r.to).reduce((a, b) => (a > b ? a : b));
    const list = await tx.$queryRaw<Record<string, string | number | boolean | null>[]>`
      SELECT b.i::int AS i, ${key ? Prisma.sql`${key}::text` : Prisma.sql`NULL::text`} AS k,
             ${key ? Prisma.sql`GROUPING(${key})::int` : Prisma.sql`1`} AS whole, ${Prisma.join(cols, ', ')}
        FROM unnest(${ranges.map((_, i) => i)}::int[], ${ranges.map((r) => r.from)}::date[],
                    ${ranges.map((r) => r.to)}::date[], ${ranges.map((r) => r.edition)}::text[]) AS b(i, d0, d1, ed)
        JOIN kpi_daily_facts f ON f.edition = b.ed AND f.date BETWEEN b.d0 AND b.d1 ${join}
       WHERE f.date BETWEEN ${min}::date AND ${max}::date AND ${this.dailyWithin(s, c.today)} AND ${only}
       GROUP BY ${key ? Prisma.sql`GROUPING SETS ((b.i, ${key}), (b.i))` : Prisma.sql`b.i`}`;
    for (const r of list) {
      const values: Record<string, MeasureSum> = {};
      measures.forEach((m, n) => {
        const missing = r[`x${n}`] as string | null | undefined;
        const first = r[`a${n}`] as string | null | undefined;
        values[m] = {
          v: r[`m${n}`] as string | null,
          ...(missing ? { missing } : {}),
          ...(r[`l${n}`] === true ? { left: true as const } : {}),
          ...(first ? { who: [first, r[`z${n}`] as string] as [string, string] } : {}),
        };
      });
      this.put(out, ranges[r.i as number]!, r.whole ? TOTAL : String(r.k), values);
    }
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
      if (!COLUMN.test(m)) throw new Error(`bad measure: ${m}`);
      return Prisma.sql`COALESCE(sum(f.${Prisma.raw(m)}), 0)::text AS ${name(`m${i}`)}`;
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
      const some = day.map((m) => {
        if (isDynMeasure(m)) return Prisma.sql`(f.date <= ${c.today}::date AND (f.dyn ->> ${m})::numeric <> 0)`;
        if (!COLUMN.test(m)) throw new Error(`bad measure: ${m}`);
        const worked = Prisma.sql`f.${Prisma.raw(m)} <> 0`;
        return WHOLE_PERIOD.has(m) ? worked : Prisma.sql`(f.date <= ${c.today}::date AND ${worked})`;
      });
      parts.push(Prisma.sql`SELECT f.user_id FROM kpi_daily_facts f
        WHERE f.edition = ${r.edition} AND f.date BETWEEN ${r.from}::date AND ${r.to}::date
          AND ${this.dailyWithin(s, c.today)} AND ${who} AND (${Prisma.join(some, ' OR ')})`);
    }
    const rel = period.length && r.from <= c.today ? await this.periodRows(tx, c, r, last) : null;
    if (rel) {
      const some = period.map((m) => {
        if (!COLUMN.test(m)) throw new Error(`bad measure: ${m}`);
        return Prisma.sql`f.${Prisma.raw(m)} <> 0`;
      });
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
