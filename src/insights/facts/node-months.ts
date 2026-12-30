import { addDays, type IsoDay } from '../../common/dates.js';

/**
 * Monthly GPS sums per reporting node without a person (PHASE11_CONTRACT §2.6 v2.5, P11-C57), as a pure calculation over
 * one organization month; `FactsRetention` loads the rows and writes the result into `kpi_node_months`.
 *
 * - Only nodes that stood still: the node existed on every day of the month and its whole path to the top was the same
 *   on every day (every closure row of the node as descendant that touches the month covers all of it). A node that was
 *   moved, created or removed, or has such a change above it, gets no row; its person-days count, day by day, to the
 *   rest of the nearest node above that has a value.
 * - A node needs at least {@link NodeMonthRules.people} people with figures in the month, and a figure row on every
 *   day of the month.
 * - Each measure alone, from the bottom up: a measure with a NULL on any person-day of the subtree has no value; the
 *   rest of a node = its person-days that lie in no node below with a value for this measure (also over a level
 *   without one); 1 to 4 people whose rest sum is not 0 → no value (the parent minus its children would show them).
 *   No row when all three measures have no value.
 */
export const GPS_MEASURES = ['distance_km', 'expected_minutes', 'tracked_minutes'] as const;
export type GpsMeasure = (typeof GPS_MEASURES)[number];

export type NodeMonthRules = {
  /** people with figures a node needs in the month */
  people: number;
  /** a rest of 1 … smallRest people hides the measure */
  smallRest: number;
};

export type PersonDay = {
  user: string;
  date: IsoDay;
  /** reporting node of the person on that day */
  node: string | null;
} & Record<GpsMeasure, number | null>;

/** A row of `hierarchy_closure_history`: valid from `from` (inclusive) to `to` (exclusive, null = open). */
export type ClosureRow = { ancestor: string; descendant: string; depth: number; from: IsoDay; to: IsoDay | null };

export type NodeMonth = { node: string; people: number } & Record<GpsMeasure, number | null>;

const touches = (r: ClosureRow, first: IsoDay, last: IsoDay) => r.from <= last && (r.to === null || r.to > first);
const validOn = (r: ClosureRow, d: IsoDay) => r.from <= d && (r.to === null || r.to > d);

export function nodeMonths(
  first: IsoDay,
  last: IsoDay,
  days: readonly PersonDay[],
  closure: readonly ClosureRow[],
  rules: NodeMonthRules,
): NodeMonth[] {
  const monthDays = daysOf(first, last);
  // closure rows by descendant (only those touching the month)
  const up = new Map<string, ClosureRow[]>();
  for (const r of closure) {
    if (!touches(r, first, last)) continue;
    const list = up.get(r.descendant) ?? [];
    list.push(r);
    up.set(r.descendant, list);
  }
  // a node stood still: on every day of the month it exists and its whole path to the top is the same, compared day
  // by day (P11-C62) — empty periods (valid_from = valid_to) are valid on no day, and two adjoining rows with the same
  // ancestor and depth (moved and moved back, a back-dated restructure over the whole month) give the same path
  const still = new Map<string, boolean>();
  const isStill = (n: string) => {
    let s = still.get(n);
    if (s === undefined) {
      const rows = up.get(n) ?? [];
      const pathOn = (d: IsoDay) =>
        rows
          .filter((r) => validOn(r, d))
          .map((r) => `${r.depth}:${r.ancestor}`)
          .sort()
          .join('|');
      const p0 = pathOn(first);
      s = p0.startsWith('0:') && monthDays.every((d) => pathOn(d) === p0);
      still.set(n, s);
    }
    return s;
  };
  // the chain of a person-day: its ancestors on that day from the bottom (depth 0) to the top
  const chainCache = new Map<string, string[]>();
  const chainOf = (node: string, d: IsoDay) => {
    const k = `${node}|${d}`;
    let c = chainCache.get(k);
    if (!c) {
      c = (up.get(node) ?? [])
        .filter((r) => validOn(r, d))
        .sort((a, b) => a.depth - b.depth)
        .map((r) => r.ancestor);
      chainCache.set(k, c);
    }
    return c;
  };
  const rows = days.filter((x) => x.node !== null).map((x) => ({ x, chain: chainOf(x.node!, x.date) }));
  // per node: its person-days (index into rows), its people, its days, its depth (chain position from the bottom)
  type Agg = { idx: number[]; people: Set<string>; dates: Set<IsoDay>; level: number };
  const agg = new Map<string, Agg>();
  rows.forEach((r, i) =>
    r.chain.forEach((n, pos) => {
      let a = agg.get(n);
      if (!a) agg.set(n, (a = { idx: [], people: new Set(), dates: new Set(), level: 0 }));
      a.idx.push(i);
      a.people.add(r.x.user);
      a.dates.add(r.x.date);
      a.level = Math.max(a.level, r.chain.length - pos);
    }),
  );
  const candidates = [...agg.entries()]
    .filter(([n, a]) => isStill(n) && a.people.size >= rules.people && monthDays.every((d) => a.dates.has(d)))
    // deepest first (the farther from the top, the earlier): children are decided before their parents
    .sort((p, q) => q[1].level - p[1].level || (p[0] < q[0] ? -1 : 1));
  const value = new Map<GpsMeasure, Map<string, number>>();
  for (const m of GPS_MEASURES) {
    const has = new Map<string, number>();
    for (const [n, a] of candidates) {
      if (a.idx.some((i) => rows[i]!.x[m] === null)) continue;
      const rest = new Map<string, number>();
      let sum = 0;
      for (const i of a.idx) {
        const { x, chain } = rows[i]!;
        const v = x[m]!;
        sum += v;
        // in a node below with a value for this measure on that day?
        const below = chain.slice(0, chain.indexOf(n));
        if (below.some((b) => has.has(b))) continue;
        rest.set(x.user, (rest.get(x.user) ?? 0) + v);
      }
      const small = [...rest.values()].filter((v) => v !== 0).length;
      if (small >= 1 && small <= rules.smallRest) continue;
      has.set(n, sum);
    }
    value.set(m, has);
  }
  const out: NodeMonth[] = [];
  for (const [n, a] of candidates) {
    const r = { node: n, people: a.people.size } as NodeMonth;
    for (const m of GPS_MEASURES) r[m] = value.get(m)!.get(n) ?? null;
    if (GPS_MEASURES.some((m) => r[m] !== null)) out.push(r);
  }
  return out.sort((p, q) => (p.node < q.node ? -1 : 1));
}

function daysOf(first: IsoDay, last: IsoDay): IsoDay[] {
  const out: IsoDay[] = [];
  for (let d = first; d <= last; d = addDays(d, 1)) out.push(d);
  return out;
}
