import { Injectable } from '@nestjs/common';
import { addDays, daysBetween, type IsoDay } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE, validOn } from '../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { withoutNestedLoops } from '../../prisma/without-nested-loops.js';
import { PERM } from '../../rbac/permission-keys.js';
import { FactsReader } from '../facts/facts-reader.js';
import { B3B_COLUMNS } from '../facts/facts-sql.js';
import { PeriodFactsService } from '../facts/period-facts.service.js';
import { isDynMeasure, measureOf } from './catalogue.js';
import { andAll } from './figure-math.js';

/**
 * Sums of the facts for the subject, filters, days and rows of one request (PHASE11_CONTRACT §2.8, B4a). All ranges of
 * a request that has the same subject are read together: the period, the period before, the points of a trend and the
 * closed copy are only different ranges of the same facts (one statement, a second one for figures with location data).
 * Structure on the day: a fact counts where the person was placed on that day (`hierarchy_closure_history`).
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
  /** The nodes of its conditions on a place, once they were read (`FigureReader.withAreas`) */
  areas?: Areas;
};
/**
 * The nodes of one condition on a place. `ever` = nodes that fulfil it on some day at all, null = every node that the tree
 * has (checked, see `withAreas`; an empty list is no node); `moved` = those of them that do not on every day of `from` to
 * `to`. `people`, when they were asked for: whose primary place fulfils it on exactly the days
 * of a span, and whose has to be looked up for each day (`byDay`). Everybody else has no such place on any day of `from`
 * to `to`.
 */
type Area = {
  from: IsoDay;
  to: IsoDay;
  ever: string[] | null;
  moved: string[];
  people?: { spans: Span[]; byDay: string[] };
};
type Span = { from: IsoDay; to: IsoDay; users: string[] };
export type Areas = ReadonlyMap<string, Area>;
export const areaKey = (treeKey: string, id: string): string => `${treeKey}|${id}`;
export const limitKey = (l: DepthLimit): string => `${l.treeKey}|${l.actorId}|${l.maxDepth}`;
/** The one person whose figures these are; null = more than one. */
export const personOf = (s: Scoped): string | null =>
  s.subject.kind === 'USER' ? s.subject.id : (s.filters.userId ?? null);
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
 * listed node with its whole subtree (targets); with `under` only on days on which the listed node itself lay in the
 * subtree of that node (rows of levels, P11-B164), so a node never shows another number than as a child of it.
 * `itself`: each row is answered like a question for that node alone, the kept months of its location data included.
 */
export type RowsOf =
  | { by: 'CHILD'; treeKey: string; under: string | null; ids: string[] }
  | { by: 'NODE'; treeKey: string; ids: string[]; under?: string | null; itself?: true }
  | { by: 'USER'; ids: string[] }
  | { by: 'DAY' };
/**
 * Rows by child whose place in the tree did not change on the days that were read: whether the row was a child is then
 * known, and not asked for every fact. Without statistics PostgreSQL expects one fact, and read the whole tree again for
 * each of 42 000 (RPT-16 of 2 100 people: 28 million rows).
 */
type Steady = { from: IsoDay; to: IsoDay; ids: string[] };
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

export type FigureClock = {
  tenantId: string;
  today: IsoDay;
  timezone: string;
  /** The caller */
  actorId: string;
  /**
   * Coverage of many people that the job is about to store is not calculated here: BUILDING until then. One that is only
   * compared with is not calculated either (WEB_ONLY)
   */
  storedOnly?: boolean;
};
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
const inSubtree = (treeKey: string, ancestor: string, node: Prisma.Sql, day: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`EXISTS (SELECT 1 FROM hierarchy_closure_history h
     WHERE h.tree_key = ${treeKey} AND h.ancestor_id = ${ancestor}::uuid AND h.descendant_id = ${node}
       AND h.valid_from <= ${day} AND (h.valid_to IS NULL OR h.valid_to > ${day}))`;

/** The node itself and all nodes below it on `day`, read once for all statements of a request. */
export async function nodesBelow(tx: Tx, treeKey: string, ancestor: string, day: IsoDay): Promise<string[]> {
  const list = await tx.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT h.descendant_id::text AS id FROM hierarchy_closure_history h
     WHERE h.tree_key = ${treeKey} AND h.ancestor_id = ${ancestor}::uuid
       AND h.valid_from <= ${day}::date AND (h.valid_to IS NULL OR h.valid_to > ${day}::date)`;
  return list.map((x) => x.id);
}

/**
 * The same condition as `dated`, a look-up in the history of the structure, but with the nodes read beforehand and given
 * as parameters. A look-up joined to the facts hangs on the estimate: without statistics PostgreSQL expects one fact and
 * reads the whole list of the area again for each of them (window 3 of the speed runs: every report of one area ended in
 * a timeout), and with statistics it still reads the facts of the whole organization. With a list it knows, it goes
 * through the index of the facts for a small area and hashes the list for a large one. Right for every day: a node that
 * moved, and a day outside the days that were read, still ask `dated`.
 */
const inArea = (
  area: Area | undefined,
  node: Prisma.Sql,
  day: Prisma.Sql,
  dated: (node: Prisma.Sql) => Prisma.Sql,
): Prisma.Sql => {
  if (!area) return dated(node);
  const inside = (
    n: Prisma.Sql,
  ) => Prisma.sql`(${n} IS NOT NULL ${area.ever ? Prisma.sql`AND ${n} = ANY(${area.ever}::uuid[])` : Prisma.empty}
    AND ((${day} BETWEEN ${area.from}::date AND ${area.to}::date
          ${area.moved.length ? Prisma.sql`AND ${n} <> ALL(${area.moved}::uuid[])` : Prisma.empty}) OR ${dated(n)}))`;
  // a place that is itself looked up is looked up once, not for each part of the condition
  return COLUMN_OF.test(node.sql)
    ? inside(node)
    : Prisma.sql`(SELECT ${inside(Prisma.sql`pl.n`)} FROM (SELECT ${node} AS n OFFSET 0) pl)`;
};
const PLACE_TREES: readonly string[] = [REPORTING_TREE, TERRITORY_TREE];
const COLUMN_OF = /^[a-z_]+\.[a-z_]+$/;

/**
 * The condition `inside` on the primary place of `user` on `day`, where that place is looked up. The days on which it
 * holds are known beforehand (`people`), so only the people of rare spans, and a day outside the days that were read, are
 * looked up. Otherwise a report of a large area looks up one place for each of its 150 000 rows (5 000 people, 30 days).
 */
const byPeople = (area: Area | undefined, user: Prisma.Sql, day: Prisma.Sql, inside: Prisma.Sql): Prisma.Sql => {
  if (!area?.people) return inside;
  const { spans, byDay } = area.people;
  const read = Prisma.sql`${day} BETWEEN ${area.from}::date AND ${area.to}::date`;
  const known = spans.map(
    (x) =>
      Prisma.sql`WHEN ${day} BETWEEN ${x.from}::date AND ${x.to}::date AND ${user} = ANY(${x.users}::uuid[]) THEN TRUE`,
  );
  return Prisma.sql`(CASE ${known.length ? Prisma.join(known, ' ') : Prisma.empty}
    WHEN ${read} ${byDay.length ? Prisma.sql`AND ${user} <> ALL(${byDay}::uuid[])` : Prisma.empty} THEN FALSE
    ELSE ${inside} END)`;
};

/**
 * As many different spans of an area are told apart as the days that were read have, for people who joined one after the
 * other, and some more for whoever left or moved; the people of the rarer ones are looked up. Every fact is compared with
 * each span: telling apart all 225 spans of a month took twice as long as this, too few for a year more than 10 s.
 */
const MORE_SPANS = 30;
/** One entry for each span of a person in all three lists; `days` = number of days that were read. */
function peopleOf(users: string[], froms: IsoDay[], tos: IsoDay[], days: number): NonNullable<Area['people']> {
  const spans = new Map<string, Span>();
  users.forEach((u, i) => {
    const [from, to] = [froms[i]!, tos[i]!];
    const span = spans.get(`${from}|${to}`) ?? { from, to, users: [] };
    span.users.push(u);
    spans.set(`${from}|${to}`, span);
  });
  const all = [...spans.values()].sort((a, b) => b.users.length - a.users.length);
  const most = days + MORE_SPANS;
  return { spans: all.slice(0, most), byDay: [...new Set(all.slice(most).flatMap((x) => x.users))] };
}

/** The structure a CLOSED row keeps (§2.7): the path from the top node down to the placement, top first. */
export type Paths = { org: Prisma.Sql; territory: Prisma.Sql };
/** Paths of the facts `f` of an edition: only CLOSED rows hold them; LIVE rows go by the structure as corrected. */
const pathsOf = (edition: Edition): Paths | undefined =>
  edition === 'CLOSED' ? { org: Prisma.sql`f.org_path`, territory: Prisma.sql`f.territory_path` } : undefined;
/** "`ancestor` lies on the stored path" (§2.7): the node or one above the placement in the closed week (GIN index). */
const onPath = (ancestor: string, path: Prisma.Sql): Prisma.Sql => Prisma.sql`${path} @> ARRAY[${ancestor}::uuid]`;
/**
 * A CLOSED row goes by its stored path; one written before the paths existed (NULL with a placement) by the structure
 * history, as before (migration 20270221100000).
 */
const byPath = (path: Prisma.Sql, kept: Prisma.Sql, history: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`(CASE WHEN ${path} IS NOT NULL THEN ${kept} ELSE ${history} END)`;

/**
 * Every person's primary place in a tree on `day`, one row per person (`user_id`, `node_id`): the latest assignment, as
 * a lookup per person picks it (effective_from, then created_at). Read once for all people; looked up person by person,
 * PostgreSQL takes the GiST index of node_user_assignments (node before user) and reads about 115 pages each time
 * (B9 speed review, a24b0e4d3719ed4d7's plans).
 */
export const placedOn = (treeKey: string, day: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`SELECT DISTINCT ON (a.user_id) a.user_id, a.node_id FROM node_user_assignments a
     WHERE a.tree_key = ${treeKey} AND a.is_primary AND a.effective_from <= ${day}
       AND (a.effective_to IS NULL OR a.effective_to >= ${day})
     ORDER BY a.user_id, a.effective_from DESC, a.created_at DESC`;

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
 * `childOn` for the rows of a breakdown, which are read beforehand: only one that moved is looked up for each fact. When
 * none moved there is nothing to ask, as all days read are within those of `steady`; a condition with a sub-select would
 * keep PostgreSQL from adding up in parallel.
 */
const childOfRows = (
  rows: RowsOf & { by: 'CHILD' },
  steady: Steady | undefined,
  row: Prisma.Sql,
  day: Prisma.Sql,
): Prisma.Sql => {
  const dated = childOn(rows.treeKey, rows.under, row, day);
  if (!steady) return dated;
  if (steady.ids.length === rows.ids.length) return Prisma.sql`TRUE`;
  const read = Prisma.sql`${day} BETWEEN ${steady.from}::date AND ${steady.to}::date`;
  return Prisma.sql`(CASE WHEN ${read} AND ${row} = ANY(${steady.ids}::uuid[]) THEN TRUE ELSE ${dated} END)`;
};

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

/** How facts are added up, what of them, and the name of the sum. */
type Added = [how: 'sum' | 'max' | 'bool_or', value: Prisma.Sql, as: Prisma.Sql];
type Row = Record<string, string | number | boolean | null>;
const valuesOf = (ids: readonly string[], r: Row): Record<string, MeasureSum> =>
  Object.fromEntries(
    ids.map((id, n) => {
      const missing = r[`x${n}`] as string | null | undefined;
      return [id, { v: r[`m${n}`] as string | null, ...(missing ? { missing } : {}) }];
    }),
  );
/** More neighbouring pieces than this are told apart fact by fact; fewer are read one after the other, with fixed days. */
const FEW = 3;
/** From this many days in a piece on it pays to add up a person's facts first (see `pieces`). */
const DAYS_OF_ONE = 3;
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
   * The same scope with the nodes of its places, read once for all statements about `from` to `to`; without this the
   * answers are the same, only slower (see `inArea`). `people`: also who stands on them (see `byPeople`), for statements
   * that look places up.
   *
   * The list of the top node, or of a caller who stands on it, holds the whole tree (50 000 nodes are 2 MB in every
   * statement). It is left out where it says nothing: when each node of the tree is on it, and only in a transaction
   * that sees one state of the database, because a node made after the list was read would otherwise count as on it. Who
   * has no place still has none, and `moved` stays: this is never "no limit".
   */
  async withAreas(
    tx: Tx,
    s: Scoped,
    from: IsoDay,
    to: IsoDay,
    today: IsoDay,
    o: { people?: boolean } = {},
  ): Promise<Scoped> {
    const wanted = new Map<string, { treeKey: string; rows: Prisma.Sql }>();
    const below = (treeKey: string, id: string) =>
      wanted.set(areaKey(treeKey, id), {
        treeKey,
        rows: Prisma.sql`SELECT h.descendant_id AS id, h.valid_from, h.valid_to FROM hierarchy_closure_history h
          WHERE h.tree_key = ${treeKey} AND h.ancestor_id = ${id}::uuid`,
      });
    if (s.subject.kind === 'NODE') below(s.subject.treeKey, s.subject.id);
    if (s.filters.nodeId) below(REPORTING_TREE, s.filters.nodeId);
    if (s.filters.territoryNodeId) below(TERRITORY_TREE, s.filters.territoryNodeId);
    if (s.limit && s.subject.kind !== 'USER') {
      const l = s.limit;
      wanted.set(limitKey(l), {
        treeKey: l.treeKey,
        rows: Prisma.sql`SELECT h.descendant_id AS id, h.valid_from, h.valid_to FROM hierarchy_closure_history h
          WHERE h.tree_key = ${l.treeKey} AND h.depth <= ${l.maxDepth} AND h.ancestor_id = ANY(ARRAY(
            SELECT la.node_id FROM node_user_assignments la
             WHERE la.user_id = ${l.actorId}::uuid AND la.tree_key = ${l.treeKey} AND ${validOn('la', today)}))`,
      });
    }
    const areas = new Map<string, Area>(s.areas);
    for (const [key, { treeKey, rows }] of wanted) {
      const old = areas.get(key);
      if (old && old.from <= from && to <= old.to && (old.people || !o.people)) continue;
      // one row for each span of days without a break; a person has one primary place at a time, so the days of all of
      // them can be put together. An assignment that ends before it begins counts on no day
      const people = Prisma.sql`
        SELECT array_agg(b.user_id::text ORDER BY b.user_id, d) AS users,
               array_agg(lower(d)::text ORDER BY b.user_id, d) AS froms,
               array_agg((upper(d) - 1)::text ORDER BY b.user_id, d) AS tos
          FROM (SELECT pa.user_id,
                       range_agg(n.days * datemultirange(daterange(pa.effective_from, pa.effective_to, '[]'))) AS days
                  FROM node_user_assignments pa JOIN n ON n.id = pa.node_id
                 WHERE pa.tree_key = ${treeKey} AND pa.is_primary AND pa.effective_from <= ${to}::date
                   AND (pa.effective_to IS NULL OR pa.effective_to >= greatest(${from}::date, pa.effective_from))
                 GROUP BY pa.user_id) b CROSS JOIN LATERAL unnest(b.days) d`;
      // the places of facts and people are nodes of these two trees; asked with any other tree they lie in none of it
      const all = PLACE_TREES.includes(treeKey)
        ? Prisma.sql`current_setting('transaction_isolation') IN ('repeatable read', 'serializable')
            AND NOT EXISTS (SELECT 1 FROM hierarchy_nodes hn
                             WHERE hn.tree_key = ${treeKey} AND (hn.id IN (SELECT n.id FROM n)) IS NOT TRUE)`
        : Prisma.sql`FALSE`;
      type Ids = string[] | null;
      type Read = { all: boolean; ever: Ids; moved: Ids; users?: Ids; froms?: Ids; tos?: Ids };
      const days = Prisma.sql`, range_agg(daterange(x.valid_from, x.valid_to))
              * datemultirange(daterange(${from}::date, ${to}::date, '[]')) AS days`;
      const [r] = await tx.$queryRaw<Read[]>`
        WITH n AS MATERIALIZED (
          SELECT x.id, bool_or(x.valid_from <= ${from}::date AND (x.valid_to IS NULL OR x.valid_to > ${to}::date)) AS whole
                 ${o.people ? days : Prisma.empty}
            FROM (${rows}) x GROUP BY 1)
        SELECT w."all", CASE WHEN NOT w."all" THEN (SELECT array_agg(n.id::text) FROM n) END AS ever,
               (SELECT array_agg(n.id::text) FROM n WHERE NOT n.whole) AS moved ${o.people ? Prisma.sql`, p.*` : Prisma.empty}
          FROM (SELECT ${all} AS "all") w
          ${o.people ? Prisma.sql`CROSS JOIN (${people}) p` : Prisma.empty}`;
      areas.set(key, {
        ...{ from, to, ever: r?.all ? null : (r?.ever ?? []), moved: r?.moved ?? [] },
        ...(o.people
          ? { people: peopleOf(r?.users ?? [], r?.froms ?? [], r?.tos ?? [], daysBetween(from, to) + 1) }
          : {}),
      });
    }
    return areas.size ? { ...s, areas } : s;
  }

  /** The same for all days of these ranges. */
  private withAreasOf(tx: Tx, c: FigureClock, s: Scoped, ranges: readonly Range[]): Promise<Scoped> {
    const from = ranges.map((r) => r.from).reduce((a, b) => (a < b ? a : b));
    const to = ranges.map((r) => r.to).reduce((a, b) => (a > b ? a : b));
    return this.withAreas(tx, s, from, to, c.today);
  }

  /**
   * "This row belongs to the subject and its filters", for a row with a person, the two places and a day. The same rule
   * for daily facts (the day itself) and for coverage (its last day). `lookedUp`: the trees whose place is not one that the
   * row keeps, but the primary place of `user` on `day`, looked up.
   */
  within(
    s: Scoped,
    today: IsoDay,
    f: {
      user: Prisma.Sql;
      org: Prisma.Sql;
      territory: Prisma.Sql;
      day: Prisma.Sql;
      paths?: Paths;
      lookedUp?: readonly string[];
    },
  ) {
    const known = (area: Area | undefined, tree: string, inside: Prisma.Sql) =>
      f.lookedUp?.includes(tree) ? byPeople(area, f.user, f.day, inside) : inside;
    const place = (tree: string) => (tree === TERRITORY_TREE ? f.territory : f.org);
    const path = (tree: string) => (tree === TERRITORY_TREE ? f.paths!.territory : f.paths!.org);
    // a closed week goes by the structure it was closed with, never by one corrected backwards later (§2.7)
    const under = (tree: string, id: string) => {
      const area = s.areas?.get(areaKey(tree, id));
      const history = known(
        area,
        tree,
        inArea(area, place(tree), f.day, (n) => inSubtree(tree, id, n, f.day)),
      );
      return f.paths ? byPath(path(tree), onPath(id, path(tree)), history) : history;
    };
    const parts: Prisma.Sql[] = [];
    if (s.subject.kind === 'NODE') {
      const { treeKey, id } = s.subject;
      parts.push(under(treeKey, id));
    } else if (s.subject.kind === 'USER') parts.push(Prisma.sql`${f.user} = ${s.subject.id}::uuid`);
    if (s.filters.nodeId) parts.push(under(REPORTING_TREE, s.filters.nodeId));
    if (s.filters.territoryNodeId) parts.push(under(TERRITORY_TREE, s.filters.territoryNodeId));
    if (s.filters.teamId) parts.push(inTeam(s.filters.teamId, f.user, f.day));
    if (s.filters.userId) parts.push(Prisma.sql`${f.user} = ${s.filters.userId}::uuid`);
    if (s.limit && s.subject.kind !== 'USER') {
      const l = s.limit;
      const history = known(s.areas?.get(limitKey(l)), l.treeKey, this.inLimit(s, l, today, place(l.treeKey), f.day));
      if (f.paths) {
        // the caller's places of today, the depth counted along the stored path (§2.7, §2.8 v2.5)
        const p = path(l.treeKey);
        const kept = Prisma.sql`EXISTS (SELECT 1 FROM node_user_assignments la
           WHERE la.user_id = ${l.actorId}::uuid AND la.tree_key = ${l.treeKey} AND ${validOn('la', today)}
             AND la.node_id = ANY(${p}) AND cardinality(${p}) - array_position(${p}, la.node_id) <= ${l.maxDepth})`;
        // P11-C91: within the depth along the stored path OR by the structure history of the row's day, so a back-dated
        // correction counts as for a live row and a move of today changes nothing; which rows belong to the asked node
        // stays the stored path alone (above), and what may be opened stays today's rule
        parts.push(byPath(p, Prisma.sql`(${kept} OR ${history})`, history));
      } else parts.push(history);
    }
    return andAll(parts);
  }

  /**
   * The rule of `within` for a person with their primary places of `day` (`placedOn`), as a condition on the person
   * alone: for records that carry no place of their own (tasks, plans, beats). Each part is one set of people, read once
   * for the whole statement; never the place looked up again for every row (B9 speed review).
   * Keep the form `(user IN (SELECT …)) IS TRUE`: it stays a hashed subplan. Written as a JOIN or a plain IN, PostgreSQL
   * may turn it into a join, and with a wrong estimate (one row expected, 30 000 read — the day condition on a due time)
   * it compares every row with every person (150 million comparisons, 12 s). Do not "tidy" it into a join.
   */
  personWithin(s: Scoped, today: IsoDay, user: Prisma.Sql, day: Prisma.Sql = Prisma.sql`${today}::date`): Prisma.Sql {
    const among = (people: Prisma.Sql) => Prisma.sql`(${user} IN (${people})) IS TRUE`;
    const placedIn = (tree: string, inside: (node: Prisma.Sql) => Prisma.Sql) =>
      among(Prisma.sql`SELECT p.user_id FROM (${placedOn(tree, day)}) p WHERE ${inside(Prisma.sql`p.node_id`)}`);
    const below = (tree: string, id: string) => (n: Prisma.Sql) =>
      inArea(s.areas?.get(areaKey(tree, id)), n, day, (x) => inSubtree(tree, id, x, day));
    const parts: Prisma.Sql[] = [];
    if (s.subject.kind === 'NODE') {
      const { treeKey, id } = s.subject;
      parts.push(placedIn(treeKey, below(treeKey, id)));
    } else if (s.subject.kind === 'USER') parts.push(Prisma.sql`${user} = ${s.subject.id}::uuid`);
    const { nodeId, territoryNodeId, teamId, userId } = s.filters;
    if (nodeId) parts.push(placedIn(REPORTING_TREE, below(REPORTING_TREE, nodeId)));
    if (territoryNodeId) parts.push(placedIn(TERRITORY_TREE, below(TERRITORY_TREE, territoryNodeId)));
    if (teamId)
      parts.push(
        among(Prisma.sql`SELECT tm.user_id FROM team_memberships tm
          WHERE tm.team_id = ${teamId}::uuid AND tm.effective_from <= ${day}
            AND (tm.effective_to IS NULL OR tm.effective_to >= ${day})`),
      );
    if (userId) parts.push(Prisma.sql`${user} = ${userId}::uuid`);
    if (s.limit && s.subject.kind !== 'USER') {
      const l = s.limit;
      parts.push(placedIn(l.treeKey, (n) => this.inLimit(s, l, today, n, day)));
    }
    return andAll(parts);
  }

  /** `node` lies on `day` within the depth of the caller, counted from the places the caller has today. */
  private inLimit(s: Scoped, l: DepthLimit, today: IsoDay, node: Prisma.Sql, day: Prisma.Sql): Prisma.Sql {
    return inArea(
      s.areas?.get(limitKey(l)),
      node,
      day,
      (n) => Prisma.sql`EXISTS (SELECT 1 FROM node_user_assignments la JOIN hierarchy_closure_history lh
           ON lh.ancestor_id = la.node_id AND lh.tree_key = la.tree_key
         WHERE la.user_id = ${l.actorId}::uuid AND la.tree_key = ${l.treeKey} AND ${validOn('la', today)}
           AND lh.descendant_id = ${n} AND lh.depth <= ${l.maxDepth}
           AND lh.valid_from <= ${day} AND (lh.valid_to IS NULL OR lh.valid_to > ${day}))`,
    );
  }

  /** Alias `f` of kpi_daily_facts of `edition`. */
  dailyWithin(s: Scoped, today: IsoDay, edition: Edition): Prisma.Sql {
    return this.within(s, today, {
      user: Prisma.sql`f.user_id`,
      org: Prisma.sql`f.org_node_id`,
      territory: Prisma.sql`f.territory_node_id`,
      day: Prisma.sql`f.date`,
      paths: pathsOf(edition),
    });
  }

  /** Alias `f` of kpi_period_facts: the person's place on the last day, the CUSTOMER's territory (§2.4). */
  periodWithin(s: Scoped, today: IsoDay, last: IsoDay, edition: Edition): Prisma.Sql {
    return this.within(s, today, {
      user: Prisma.sql`f.user_id`,
      org: Prisma.sql`f.org_node_id`,
      territory: Prisma.sql`f.customer_territory_node_id`,
      day: Prisma.sql`${last}::date`,
      // the territory path of a CLOSED period row is the customer's (§2.7)
      paths: pathsOf(edition),
    });
  }

  /**
   * Location data of whole months that retention has emptied, from the sums it kept per reporting node (§2.6 v2.5). Only
   * for the nodes themselves: their months have no people, so the parts of a node, filters and a limited scope get nothing
   * from here. By node, one answer per range that is complete: a month without a row, or without this measure, leaves the
   * range out.
   */
  async keptMonths(tx: Tx, nodeIds: readonly string[], ranges: readonly Range[], measures: readonly string[]) {
    const cols = measures.map((m, i) => {
      const col = column(m); // checks the name
      return Prisma.sql`CASE WHEN count(${col}) = r.months THEN sum(${col})::text END AS ${name(`m${i}`)}`;
    });
    const list = await tx.$queryRaw<Row[]>`
      SELECT r.i, f.node_id::text AS k, ${Prisma.join(cols, ', ')}
        FROM (SELECT x.i::int AS i, x.a, x.b,
                     (SELECT count(*) FROM generate_series(x.a, x.b, interval '1 month')) AS months
                FROM unnest(${ranges.map((r) => r.from)}::date[], ${ranges.map((r) => r.to)}::date[])
                     WITH ORDINALITY x(a, b, i)) r
        JOIN kpi_node_months f ON f.tree_key = ${REPORTING_TREE} AND f.node_id = ANY(${[...nodeIds]}::uuid[])
             AND f.month BETWEEN r.a AND r.b
       GROUP BY r.i, r.months, f.node_id`;
    const out = new Map<string, Map<string, Record<string, MeasureSum>>>();
    for (const r of list) {
      const node = String(r.k);
      const mine = out.get(node) ?? new Map<string, Record<string, MeasureSum>>();
      out.set(node, mine.set(rangeKey(ranges[(r.i as number) - 1]!), valuesOf(measures, r)));
    }
    return out;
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
    if (ranges.length) s = await this.withAreasOf(tx, c, s, ranges);
    const day = measures.filter((m) => measureOf(m)?.grain === 'DAY');
    const period = measures.filter((m) => measureOf(m)?.grain === 'PERIOD');
    const steady = rows?.by === 'CHILD' && ranges.length ? await this.steady(tx, rows, ranges) : undefined;
    // rows of nodes join facts with the tree, and without statistics PostgreSQL would read all of it for each fact. The
    // facts of an area are found by its nodes (`withAreas`), so hash joins are right for a small one too. Not for one
    // person, whose few facts are looked up
    const byNode = (rows?.by === 'CHILD' || rows?.by === 'NODE') && !personOf(s);
    const joined = <T>(hashed: boolean, ask: () => Promise<T>) =>
      hashed ? withoutNestedLoops(tx, ask, { hashOnly: true }) : ask();
    if ((day.length || located.length) && ranges.length)
      await joined(byNode, () => this.daily(tx, c, s, ranges, day, rows, located, out, steady));
    if (period.length)
      for (const r of ranges) await joined(byNode, () => this.period(tx, c, s, r, period, rows, out, steady));
    return out;
  }

  /**
   * The sums of daily measures of each of these people over each range, as a relation for a statement that goes on with
   * them (the sum of many targets): `i` = number of the range, `u` = the person, and for measure number n the columns
   * `m<n>` (text; NULL = one of its days lost its source) and, of a measure of the organization, `x<n>` (newest day
   * without it). Whoever has no fact in a range has no row. Everybody asked for counts, also with location data: who may
   * be asked for is decided before.
   */
  personSums(c: FigureClock, ranges: Range[], measures: readonly string[], ids: string[]): Prisma.Sql {
    const cols = measures.map((m, i) => this.sumOf(m, i));
    const everybody: Scoped = { subject: { kind: 'ORG' }, filters: {}, limit: null };
    const inner = cols.flatMap((x) => x.inner);
    const { added, join } = this.pieces(c, everybody, ranges, { by: 'USER', ids }, inner, undefined);
    return Prisma.sql`SELECT r.i, a.k AS u, ${Prisma.join(
      cols.map((x, i) => x.outer(i)),
      ', ',
    )} FROM (${added}) a ${join} GROUP BY r.i, a.k`;
  }

  /** The rows that were a child of `under` (null = a top node) on every day of these ranges. */
  private async steady(tx: Tx, rows: RowsOf & { by: 'CHILD' }, ranges: readonly Range[]): Promise<Steady> {
    const from = ranges.map((r) => r.from).reduce((a, b) => (a < b ? a : b));
    const to = ranges.map((r) => r.to).reduce((a, b) => (a > b ? a : b));
    // one that ends or begins in between is asked day by day, like before
    const found = await tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT h.descendant_id::text AS id FROM hierarchy_closure_history h
       WHERE h.tree_key = ${rows.treeKey} AND h.descendant_id = ANY(${rows.ids}::uuid[]) AND ${
         rows.under
           ? Prisma.sql`h.ancestor_id = ${rows.under}::uuid AND h.depth = 1
               AND h.valid_from <= ${from}::date AND (h.valid_to IS NULL OR h.valid_to > ${to}::date)`
           : Prisma.sql`h.depth > 0 AND h.valid_from <= ${to}::date AND (h.valid_to IS NULL OR h.valid_to > ${from}::date)`
       }`;
    const ids = new Set(found.map((x) => x.id));
    return { from, to, ids: rows.ids.filter((id) => ids.has(id) === (rows.under !== null)) };
  }

  private put(out: Sums, r: Range, key: string, values: Record<string, MeasureSum>): void {
    const m = out.get(rangeKey(r))!;
    m.set(key, { ...m.get(key), ...values });
  }

  /**
   * Every fact is read once, however many ranges it belongs to: the days are cut into pieces that lie in the same ranges
   * (a year, its weeks and the year before share most of them), the facts are added up by piece, and the pieces by range.
   * Figures with location data are added up by person first (§2.8b): who counts is then asked once for a person, not once
   * for each of the days and measures.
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
    steady: Steady | undefined,
  ): Promise<void> {
    if (measures.length) {
      const cols = measures.map((m, i) => this.sumOf(m, i));
      const { added, join, by, head } = this.pieces(
        c,
        s,
        ranges,
        rows,
        cols.flatMap((x) => x.inner),
        steady,
      );
      const list = await tx.$queryRaw<Row[]>`
        SELECT ${head}, ${Prisma.join(
          cols.map((x, i) => x.outer(i)),
          ', ',
        )} FROM (${added}) a ${join} GROUP BY ${by}`;
      for (const r of list) this.put(out, ranges[r.i as number]!, r.whole ? TOTAL : String(r.k), valuesOf(measures, r));
    }
    if (!located.length) return;

    const past = Prisma.sql`f.date <= ${c.today}::date`;
    const wants = located.flatMap((g, i) => g.measures.map((m) => ({ g: i, m, id: locatedKey(g, m) })));
    const own = [...new Set(wants.map((w) => w.m))];
    const sums = new Map(own.map((m, i) => [m, this.sumOf(m, i)]));
    const inner: Added[] = [
      ...[...sums.values()].flatMap((x) => x.inner),
      ...located.map((g, i): Added => {
        const some = g.measures.map((m) => this.worked(m, past));
        return ['bool_or', Prisma.sql`(${Prisma.join(some, ' OR ')})`, name(`w${i}`)];
      }),
    ];
    const { added, join, by, head, byPerson } = this.pieces(c, s, ranges, rows, inner, steady, true);
    const n = (letter: string, i: number) => name(`${letter}${i}`);
    const people = Prisma.sql`SELECT x.*, x.u::text COLLATE "C" AS t, ${Prisma.join(
      located.map((g, i) => {
        const who = g.open ? Prisma.sql`(${g.open(Prisma.sql`x.u`)}) IS TRUE` : Prisma.sql`TRUE`;
        return Prisma.sql`${who} AS ${n('o', i)}`;
      }),
      ', ',
    )} FROM (${added}) x`;
    const rowsOf = Prisma.sql`SELECT p.n, p.k, ${Prisma.join(
      [
        ...wants.map((w, at) => sums.get(w.m)!.of(Prisma.sql`p.${n('o', w.g)}`, at)),
        ...located.map((_, i) => {
          const mine = Prisma.sql`p.${n('w', i)} AND p.${n('o', i)}`;
          const other = Prisma.sql`FILTER (WHERE ${mine} AND p.u <> ${c.actorId}::uuid)`;
          return Prisma.sql`bool_or(${mine}) AS ${n('s', i)}, min(p.t) ${other} AS ${n('a', i)},
            max(p.t) ${other} AS ${n('z', i)}`;
        }),
      ],
      ', ',
    )} FROM p GROUP BY 1, 2`;
    const outer = Prisma.join(
      [
        ...wants.map((w, at) => sums.get(w.m)!.outer(at)),
        ...located.map(
          (_, i) => Prisma.sql`COALESCE(bool_or(a.${n('s', i)}), FALSE) AS ${n('s', i)},
            min(a.${n('a', i)}) AS ${n('a', i)}, max(a.${n('z', i)}) AS ${n('z', i)}`,
        ),
      ],
      ', ',
    );
    // the mark of the people left out is made of all of them, so it is made apart: they are few or none, and a sorted
    // list next to the sums would sort everybody
    const closed = located.flatMap((g, i) => (g.open ? [i] : []));
    const left = (i: number) => Prisma.sql`(a.${n('w', i)} AND NOT a.${n('o', i)})`;
    const marks = closed.map(
      (i) => Prisma.sql`md5(string_agg(DISTINCT a.t, ',' ORDER BY a.t) FILTER (WHERE ${left(i)})) AS ${n('l', i)}`,
    );
    const v = Prisma.sql`SELECT ${head}, ${outer} FROM (${rowsOf}) a ${join} GROUP BY ${by}`;
    const list = await tx.$queryRaw<Row[]>`
      WITH p AS ${byPerson ? Prisma.sql`MATERIALIZED` : Prisma.sql`NOT MATERIALIZED`} (${people}) ${
        closed.length
          ? Prisma.sql`, m AS (SELECT ${head}, ${Prisma.join(marks, ', ')} FROM p a ${join}
              WHERE ${Prisma.join(closed.map(left), ' OR ')} GROUP BY ${by})
            SELECT v.*, ${Prisma.join(
              closed.map((i) => Prisma.sql`m.${n('l', i)}`),
              ', ',
            )} FROM (${v}) v LEFT JOIN m ON m.i = v.i AND m.whole = v.whole AND m.k IS NOT DISTINCT FROM v.k`
          : v
      }`;
    for (const r of list) {
      const values = valuesOf(
        wants.map((w) => w.id),
        r,
      );
      located.forEach((g, n) => {
        const [first, last, left] = [r[`a${n}`], r[`z${n}`], r[`l${n}`]] as (string | null | undefined)[];
        const people: People = { some: r[`s${n}`] === true };
        if (first && first === last) people.one = first;
        else if (first) people.several = true;
        if (left) people.left = left;
        values[g.id] = { v: '0', people };
      });
      this.put(out, ranges[r.i as number]!, r.whole ? TOTAL : String(r.k), values);
    }
  }

  /**
   * One measure number `i`: `inner` adds up facts, `of` the sums of the people that pass `who` as number `n`, `outer` the
   * sums of the pieces of a range.
   */
  private sumOf(
    m: string,
    i: number,
  ): { inner: Added[]; of: (who: Prisma.Sql, n: number) => Prisma.Sql; outer: (n: number) => Prisma.Sql } {
    // positions, not names: PostgreSQL cuts a name after 63 bytes and a `field:` key can be longer
    const [sum, gone, day] = ['v', 'g', 'd'].map((x) => (n: number) => name(`${x}${n}`)) as ((
      n: number,
    ) => Prisma.Sql)[];
    const when = WHOLE_PERIOD.has(m) ? Prisma.empty : Prisma.sql`FILTER (WHERE NOT r.ahead)`;
    const total = (n: number) => Prisma.sql`COALESCE(sum(a.${sum!(n)}) ${when}, 0)::text`;
    if (isDynMeasure(m))
      return {
        inner: [
          ['sum', Prisma.sql`(f.dyn ->> ${m})::numeric`, sum!(i)],
          ['max', Prisma.sql`CASE WHEN NOT (f.dyn ? ${m}) THEN f.date END`, day!(i)],
        ],
        of: (who, n) => Prisma.sql`sum(p.${sum!(i)}) FILTER (WHERE ${who}) AS ${sum!(n)},
          max(p.${day!(i)}) FILTER (WHERE ${who}) AS ${day!(n)}`,
        outer: (n) =>
          Prisma.sql`${total(n)} AS ${name(`m${n}`)}, (max(a.${day!(n)}) ${when})::text AS ${name(`x${n}`)}`,
      };
    // one day whose source retention deleted makes the sum null, never a partial sum (§2.6)
    const col = column(m);
    const deleted = (B3B_COLUMNS as readonly string[]).includes(m) ? Prisma.sql`FALSE` : Prisma.sql`${col} IS NULL`;
    return {
      inner: [
        ['sum', col, sum!(i)],
        ['bool_or', deleted, gone!(i)],
      ],
      of: (who, n) => Prisma.sql`sum(p.${sum!(i)}) FILTER (WHERE ${who}) AS ${sum!(n)},
        bool_or(p.${gone!(i)}) FILTER (WHERE ${who}) AS ${gone!(n)}`,
      outer: (n) =>
        Prisma.sql`CASE WHEN bool_or(a.${gone!(n)}) ${when} THEN NULL ELSE ${total(n)} END AS ${name(`m${n}`)}`,
    };
  }

  /**
   * `inner` over the facts of each piece and row, with `person` over each person in it (`u`). Where a person has only a
   * few facts in a piece, adding those up first costs more than it saves: then the rows are the facts (`byPerson` false).
   */
  private pieces(
    c: FigureClock,
    s: Scoped,
    ranges: Range[],
    rows: RowsOf | null,
    inner: readonly Added[],
    steady: Steady | undefined,
    person = false,
  ): { added: Prisma.Sql; join: Prisma.Sql; by: Prisma.Sql; head: Prisma.Sql; byPerson: boolean } {
    const { pieces, parts } = piecesOf(ranges, c.today);
    const days = pieces.reduce((sum, x) => sum + daysBetween(x.from, x.to) + 1, 0);
    const byPerson = person && rows?.by !== 'DAY' && days >= DAYS_OF_ONE * pieces.length;
    const facts = person && !byPerson;
    const cols = Prisma.join(
      [
        ...(person ? [Prisma.sql`f.user_id AS u`] : []),
        ...inner.map(([how, value, as]) =>
          facts ? Prisma.sql`${value} AS ${as}` : Prisma.sql`${Prisma.raw(how)}(${value}) AS ${as}`,
        ),
      ],
      ', ',
    );
    const group = facts ? Prisma.empty : person ? Prisma.sql`GROUP BY 1, 2, 3` : Prisma.sql`GROUP BY 1, 2`;
    const added = runsOf(pieces).map(({ n, starts, from, to, edition }) => {
      const { key, join, only } = this.rowKey(rows, edition, s.areas, steady);
      const piece = starts.length === 1 ? Prisma.empty : Prisma.sql`+ width_bucket(f.date, ${starts}::date[]) - 1`;
      return Prisma.sql`SELECT ${n}::int ${piece} AS n, ${key ?? Prisma.sql`NULL::text`} AS k, ${cols}
          FROM kpi_daily_facts f ${join}
         WHERE f.edition = ${edition} AND f.date BETWEEN ${from}::date AND ${to}::date
           AND ${this.dailyWithin(s, c.today, edition)} AND ${only} ${group}`;
    });
    const { key } = this.rowKey(rows, 'LIVE', s.areas, steady);
    return {
      byPerson,
      added: Prisma.join(added, ' UNION ALL '),
      join: Prisma.sql`JOIN unnest(${parts.map((x) => x.range)}::int[], ${parts.map((x) => x.piece)}::int[],
        ${parts.map((x) => pieces[x.piece]!.from > c.today)}::boolean[]) AS r(i, n, ahead) ON r.n = a.n`,
      head: Prisma.sql`r.i, a.k::text AS k, ${key ? Prisma.sql`GROUPING(a.k)::int` : Prisma.sql`1`} AS whole`,
      by: key ? Prisma.sql`GROUPING SETS ((r.i, a.k), (r.i))` : Prisma.sql`r.i, a.k`,
    };
  }

  private async period(
    tx: Tx,
    c: FigureClock,
    s: Scoped,
    r: Range,
    measures: string[],
    rows: RowsOf | null,
    out: Sums,
    steady: Steady | undefined,
  ): Promise<void> {
    if (rows?.by === 'DAY') throw new Error('a period measure cannot be split by day');
    if (r.from > c.today) return; // it has not begun: nothing is due yet
    const last = r.to < c.today ? r.to : c.today;
    const rel = await this.periodRows(tx, c, s, r, last);
    if (!rel) return;
    const cols = measures.map((m, i) => {
      return Prisma.sql`COALESCE(sum(${column(m)}), 0)::text AS ${name(`m${i}`)}`;
    });
    const { key, join, only } = this.rowKey(rows, r.edition, s.areas, steady, last);
    const list = await tx.$queryRaw<Record<string, string | number | null>[]>`
      SELECT ${key ? Prisma.sql`${key}::text` : Prisma.sql`NULL::text`} AS k,
             ${key ? Prisma.sql`GROUPING(${key})::int` : Prisma.sql`1`} AS whole, ${Prisma.join(cols, ', ')}
        FROM ${rel} f ${join}
       WHERE ${this.periodWithin(s, c.today, last, r.edition)} AND ${only}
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

  /** The next run of the job stores coverage of exactly these days (at most about 30 minutes, P11-K72). */
  storedNext(tx: Tx, c: FigureClock, r: Range): Promise<boolean> {
    return r.edition === 'LIVE' ? this.periods.storedNext(tx, r, c.today) : Promise.resolve(false);
  }

  /** Coverage rows of a range in one edition (alias `f`), or null when that edition has none. */
  private async periodRows(tx: Tx, c: FigureClock, s: Scoped, r: Range, last: IsoDay): Promise<Prisma.Sql | null> {
    const stored = await this.storedPeriod(tx, r, r.edition);
    if (stored)
      return Prisma.sql`(SELECT * FROM kpi_period_facts x WHERE x.period_id = ${stored}::uuid AND x.edition = ${r.edition})`;
    return r.edition === 'CLOSED' ? null : this.periods.rangeSql(tx, c.tenantId, r, last, personOf(s));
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
    s = await this.withAreasOf(tx, c, s, [r]);
    const day = measures.filter((m) => measureOf(m)?.grain === 'DAY');
    const period = measures.filter((m) => measureOf(m)?.grain === 'PERIOD');
    const parts: Prisma.Sql[] = [];
    if (day.length) {
      const past = Prisma.sql`f.date <= ${c.today}::date`;
      const some = day.map((m) => this.worked(m, past));
      parts.push(Prisma.sql`SELECT f.user_id FROM kpi_daily_facts f
        WHERE f.edition = ${r.edition} AND f.date BETWEEN ${r.from}::date AND ${r.to}::date
          AND ${this.dailyWithin(s, c.today, r.edition)} AND ${who} AND (${Prisma.join(some, ' OR ')})`);
    }
    const rel = period.length && r.from <= c.today ? await this.periodRows(tx, c, s, r, last) : null;
    if (rel) {
      const some = period.map((m) => Prisma.sql`${column(m)} <> 0`);
      parts.push(Prisma.sql`SELECT f.user_id FROM ${rel} f
        WHERE f.user_id IS NOT NULL AND ${this.periodWithin(s, c.today, last, r.edition)} AND ${who} AND (${Prisma.join(some, ' OR ')})`);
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

  /** `subjectStart` of many people, or of many nodes of one tree. */
  async startsOf(
    tx: Tx,
    of: { kind: 'USER' } | { kind: 'NODE'; treeKey: string },
    ids: readonly string[],
  ): Promise<Map<string, IsoDay>> {
    const rows =
      of.kind === 'USER'
        ? await withoutNestedLoops(
            tx,
            // `personStart` of many: the placements are read once, not again for each person
            () => tx.$queryRaw<{ id: string; d: IsoDay | null }[]>`
              SELECT u.id::text AS id, LEAST((u.created_at AT TIME ZONE t.timezone)::date, pa.d)::text AS d
                FROM users u JOIN tenants t ON t.id = u.tenant_id
                LEFT JOIN (SELECT user_id, min(effective_from) AS d FROM node_user_assignments
                            WHERE user_id = ANY(${[...ids]}::uuid[]) GROUP BY 1) pa ON pa.user_id = u.id
               WHERE u.id = ANY(${[...ids]}::uuid[])`,
          )
        : await tx.$queryRaw<{ id: string; d: IsoDay | null }[]>`
            SELECT h.descendant_id::text AS id, min(h.valid_from)::text AS d FROM hierarchy_closure_history h
             WHERE h.tree_key = ${of.treeKey} AND h.depth = 0 AND h.descendant_id = ANY(${[...ids]}::uuid[])
             GROUP BY 1`;
    return new Map(rows.flatMap((r) => (r.d ? [[r.id, r.d] as const] : [])));
  }

  /**
   * People who are `who` (over `f.user_id`) and have a fact in these days at a place that lies in the subtree of one of
   * the nodes: of a live fact by the structure of its day, of a closed one by its stored path.
   */
  async peopleBelow(
    tx: Tx,
    treeKey: string,
    nodeIds: readonly string[],
    d: { from: IsoDay; to: IsoDay },
    who: Prisma.Sql,
  ): Promise<string[]> {
    if (!nodeIds.length) return [];
    const place = treeKey === TERRITORY_TREE ? Prisma.sql`f.territory_node_id` : Prisma.sql`f.org_node_id`;
    const path = treeKey === TERRITORY_TREE ? Prisma.sql`f.territory_path` : Prisma.sql`f.org_path`;
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT f.user_id::text AS id FROM kpi_daily_facts f
       WHERE f.date BETWEEN ${d.from}::date AND ${d.to}::date AND ${who}
         AND CASE WHEN f.edition = 'CLOSED' AND ${path} IS NOT NULL THEN ${path} && ${[...nodeIds]}::uuid[]
                  ELSE EXISTS (SELECT 1 FROM hierarchy_closure_history h
                     WHERE h.tree_key = ${treeKey} AND h.descendant_id = ${place}
                       AND h.ancestor_id = ANY(${[...nodeIds]}::uuid[]) AND ${onDay('h', Prisma.sql`f.date`)}) END`;
    return rows.map((r) => r.id);
  }

  /** Group key of the rows, for a daily fact, or with `last` for coverage (the place on that day). */
  private rowKey(
    rows: RowsOf | null,
    edition: Edition,
    areas: Areas | undefined,
    steady: Steady | undefined,
    last?: IsoDay,
  ): { key: Prisma.Sql | null; join: Prisma.Sql; only: Prisma.Sql } {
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
    const row = Prisma.sql`rh.ancestor_id`;
    const top = rows.by === 'NODE' ? rows.under : null;
    const history = {
      join: Prisma.sql`SELECT h.ancestor_id, NULL::bigint AS pos FROM hierarchy_closure_history h
         WHERE h.tree_key = ${rows.treeKey} AND h.descendant_id = ${place} AND ${onDay('h', day)}`,
      only:
        rows.by === 'CHILD'
          ? childOfRows(rows, steady, row, day)
          : !top
            ? all
            : inArea(areas?.get(areaKey(rows.treeKey, top)), row, day, (n) => inSubtree(rows.treeKey, top, n, day)),
    };
    const paths = pathsOf(edition);
    if (!paths)
      return {
        key: Prisma.sql`rh.ancestor_id`,
        join: Prisma.sql`JOIN hierarchy_closure_history rh ON rh.tree_key = ${rows.treeKey} AND rh.descendant_id = ${place}
          AND rh.ancestor_id = ANY(${rows.ids}::uuid[]) AND ${onDay('rh', day)}`,
        only: history.only,
      };
    // a closed week: the row of a child is the element after the parent on the stored path (§2.7); a CLOSED row
    // without a path by the structure history
    const path = rows.treeKey === TERRITORY_TREE ? paths.territory : paths.org;
    const under = rows.by === 'CHILD' ? rows.under : null;
    const next = under ? Prisma.sql`array_position(${path}, ${under}::uuid) + 1` : Prisma.sql`1`;
    return {
      key: Prisma.sql`rh.ancestor_id`,
      join: Prisma.sql`JOIN LATERAL (
          SELECT x.ancestor_id, x.pos FROM unnest(${path}) WITH ORDINALITY AS x(ancestor_id, pos) WHERE ${path} IS NOT NULL
          UNION ALL ${history.join} AND ${path} IS NULL) rh ON rh.ancestor_id = ANY(${rows.ids}::uuid[])`,
      only:
        rows.by === 'CHILD'
          ? byPath(path, Prisma.sql`rh.pos = ${next}`, history.only)
          : !top
            ? all
            : byPath(path, Prisma.sql`rh.pos >= array_position(${path}, ${top}::uuid)`, history.only),
    };
  }
}
