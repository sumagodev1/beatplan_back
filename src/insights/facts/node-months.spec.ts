import { describe, expect, it } from 'vitest';
import { addDays, type IsoDay } from '../../common/dates.js';
import { type ClosureRow, nodeMonths, type PersonDay } from './node-months.js';

const first = '2026-01-01' as IsoDay;
const last = '2026-01-31' as IsoDay;
const rules = { people: 5, smallRest: 4 };
const days: IsoDay[] = [];
for (let d = first; d <= last; d = addDays(d, 1)) days.push(d);

const edge = (a: string, d: string, depth: number, from = '2025-01-01', to: string | null = null): ClosureRow => ({
  ancestor: a,
  descendant: d,
  depth,
  from: from,
  to: to,
});
const self = (n: string, from = '2025-01-01', to: string | null = null) => edge(n, n, 0, from, to);
const people = (
  prefix: string,
  n: number,
  node: string,
  f: (k: number) => { km: number | null; ex: number; tr: number },
) =>
  Array.from({ length: n }, (_x, k) =>
    days.map((d): PersonDay => ({
      user: `${prefix}${k}`,
      date: d,
      node,
      distance_km: f(k).km,
      expected_minutes: f(k).ex,
      tracked_minutes: f(k).tr,
    })),
  ).flat();

// §2.6 example: R with T and X, nobody directly on R. T: 8 people with all figures. X: 6 people with minutes, only 2 of
// them with a distance.
const tree = [self('R'), self('T'), self('X'), edge('R', 'T', 1), edge('R', 'X', 1)];
const T8 = people('t', 8, 'T', () => ({ km: 1, ex: 60, tr: 50 }));
const X6 = people('x', 6, 'X', (k) => ({ km: k < 2 ? 3 : 0, ex: 60, tr: 40 }));

describe('monthly GPS sums per node (§2.6 v2.5, P11-C57)', () => {
  it('the example: T all three; X minutes, distance NULL (2 people); R minutes (rest 0), distance NULL', () => {
    expect(nodeMonths(first, last, [...T8, ...X6], tree, rules)).toEqual([
      {
        node: 'R',
        people: 14,
        distance_km: null,
        expected_minutes: 14 * 31 * 60,
        tracked_minutes: 31 * (8 * 50 + 6 * 40),
      },
      { node: 'T', people: 8, distance_km: 8 * 31, expected_minutes: 8 * 31 * 60, tracked_minutes: 8 * 31 * 50 },
      { node: 'X', people: 6, distance_km: null, expected_minutes: 6 * 31 * 60, tracked_minutes: 6 * 31 * 40 },
    ]);
  });

  it('Y moves on the 12th from R to T: no row for Y; its days until the 11th are in the rest of R, then of T', () => {
    const moved = [
      ...tree,
      self('Y'),
      edge('R', 'Y', 1, '2025-01-01', '2026-01-12'),
      edge('T', 'Y', 1, '2026-01-12'),
      edge('R', 'Y', 2, '2026-01-12'),
    ];
    const Y2 = people('y', 2, 'Y', () => ({ km: 1, ex: 60, tr: 30 }));
    const r = nodeMonths(first, last, [...T8, ...X6, ...Y2], moved, rules);
    // T: its 8 own people and Y's 2 from the 12th (20 days) are its rest (10 people): all three stored
    expect(r.find((x) => x.node === 'T')).toEqual({
      node: 'T',
      people: 10,
      distance_km: 8 * 31 + 2 * 20,
      expected_minutes: 8 * 31 * 60 + 2 * 20 * 60,
      tracked_minutes: 8 * 31 * 50 + 2 * 20 * 30,
    });
    // R: the rest of the minutes is Y's 2 people until the 11th → NULL; the distance's rest is X's 2 and Y's 2 → NULL:
    // nothing left, no row. Y: none (moved)
    expect(r.map((x) => x.node)).toEqual(['T', 'X']);
  });

  it('a change above a node; the rest over a level without a value', () => {
    // R → M → {A, B}; on the 5th a new level N is put between R and M: the path of M, A and B changes, so they did
    // not stand still (P11-C62: rows that only begin again with the same path would not be a change)
    const t = [
      self('R'),
      self('M'),
      self('A'),
      self('B'),
      self('N', '2026-01-05'),
      edge('M', 'A', 1),
      edge('M', 'B', 1),
      edge('R', 'M', 1, '2025-01-01', '2026-01-05'),
      edge('R', 'A', 2, '2025-01-01', '2026-01-05'),
      edge('R', 'B', 2, '2025-01-01', '2026-01-05'),
      edge('R', 'N', 1, '2026-01-05'),
      edge('N', 'M', 1, '2026-01-05'),
      edge('N', 'A', 2, '2026-01-05'),
      edge('N', 'B', 2, '2026-01-05'),
      edge('R', 'M', 2, '2026-01-05'),
      edge('R', 'A', 3, '2026-01-05'),
      edge('R', 'B', 3, '2026-01-05'),
    ];
    const a = people('a', 5, 'A', () => ({ km: 1, ex: 10, tr: 10 }));
    const b = people('b', 5, 'B', () => ({ km: 1, ex: 10, tr: 10 }));
    const m3 = people('m', 3, 'M', () => ({ km: 1, ex: 10, tr: 0 }));
    const r = nodeMonths(first, last, [...a, ...b, ...m3], t, rules);
    expect(r).toEqual([
      { node: 'R', people: 13, distance_km: 13 * 31, expected_minutes: 13 * 31 * 10, tracked_minutes: 10 * 31 * 10 },
    ]);
    // all standing still: A and B stored; M's rest is its own 3 people: distance and expected NULL, tracked stored (its
    // rest sums are 0); R: for the distance its rest is M's 3 people (A and B are still taken off over the level
    // without a value) → NULL; tracked: M has a value → rest 0 → stored
    const still = [
      self('R'),
      self('M'),
      self('A'),
      self('B'),
      edge('R', 'M', 1),
      edge('R', 'A', 2),
      edge('R', 'B', 2),
      edge('M', 'A', 1),
      edge('M', 'B', 1),
    ];
    const s = nodeMonths(first, last, [...a, ...b, ...m3], still, rules);
    const five = { people: 5, distance_km: 5 * 31, expected_minutes: 5 * 31 * 10, tracked_minutes: 5 * 31 * 10 };
    expect(s).toEqual([
      { node: 'A', ...five },
      { node: 'B', ...five },
      { node: 'M', people: 13, distance_km: null, expected_minutes: null, tracked_minutes: 10 * 31 * 10 },
      { node: 'R', people: 13, distance_km: null, expected_minutes: null, tracked_minutes: 10 * 31 * 10 },
    ]);
  });

  it('fewer than 5 people, a missing day, a NULL day and a node created in the month give no value', () => {
    const t = [self('R'), self('T'), edge('R', 'T', 1)];
    expect(
      nodeMonths(
        first,
        last,
        people('t', 4, 'T', () => ({ km: 1, ex: 1, tr: 1 })),
        t,
        rules,
      ),
    ).toEqual([]);
    const five = people('t', 5, 'T', () => ({ km: 1, ex: 1, tr: 1 }));
    expect(
      nodeMonths(
        first,
        last,
        five.filter((x) => x.date !== '2026-01-15'),
        t,
        rules,
      ),
    ).toEqual([]);
    const oneNull = five.map((x) => (x.user === 't0' && x.date === '2026-01-15' ? { ...x, distance_km: null } : x));
    expect(nodeMonths(first, last, oneNull, t, rules).map((x) => [x.node, x.distance_km, x.tracked_minutes])).toEqual([
      ['R', null, 155],
      ['T', null, 155],
    ]);
    const created = [self('R'), self('T', '2026-01-02'), edge('R', 'T', 1, '2026-01-02')];
    expect(nodeMonths(first, last, five, created, rules)).toEqual([]);
  });

  it('6 people in a parent, 5 of them in its only child: the parent shows no measure its one other person moves', () => {
    const t = [self('P'), self('C'), edge('P', 'C', 1)];
    const c5 = people('c', 5, 'C', () => ({ km: 2, ex: 60, tr: 50 }));
    // the sixth person directly on P: a distance and expected minutes, but 0 tracked minutes
    const p1 = people('p', 1, 'P', () => ({ km: 4, ex: 60, tr: 0 }));
    expect(nodeMonths(first, last, [...c5, ...p1], t, rules)).toEqual([
      { node: 'C', people: 5, distance_km: 5 * 31 * 2, expected_minutes: 5 * 31 * 60, tracked_minutes: 5 * 31 * 50 },
      // P − C would be the one person: distance and expected NULL; tracked: their rest sum is 0 → stored
      { node: 'P', people: 6, distance_km: null, expected_minutes: null, tracked_minutes: 5 * 31 * 50 },
    ]);
    // with tracked minutes too, nothing of P is left: no row
    const p1b = people('p', 1, 'P', () => ({ km: 4, ex: 60, tr: 10 }));
    expect(nodeMonths(first, last, [...c5, ...p1b], t, rules).map((x) => x.node)).toEqual(['C']);
  });
});

describe('a node that stood still by its path, not by its history rows (P11-C62)', () => {
  const T8x = people('t', 8, 'T', () => ({ km: 1, ex: 60, tr: 50 }));
  const tRow = {
    node: 'T',
    people: 8,
    distance_km: 8 * 31,
    expected_minutes: 8 * 31 * 60,
    tracked_minutes: 8 * 31 * 50,
  };
  const only = (closure: ClosureRow[]) => nodeMonths(first, last, T8x, closure, rules).filter((r) => r.node === 'T');

  it('moved and moved back on the same day: an empty period and two adjoining equal rows — T still has its row', () => {
    const closure = [
      self('R'),
      self('S'),
      self('T'),
      // T below R until the 10th, below S for an empty period on the 10th, below R again from the 10th
      edge('R', 'T', 1, '2025-01-01', '2026-01-10'),
      edge('S', 'T', 1, '2026-01-10', '2026-01-10'),
      edge('R', 'T', 1, '2026-01-10', null),
    ];
    expect(only(closure)).toEqual([tRow]);
  });

  it('a back-dated restructure over the whole month: rows cut and begun again with the same path — T has its row', () => {
    const closure = [
      self('R'),
      self('T', '2025-01-01', '2025-12-01'),
      self('T', '2025-12-01', null),
      edge('R', 'T', 1, '2025-01-01', '2025-12-01'),
      // the restructure's empty period, then the same parent again
      edge('R', 'T', 1, '2025-12-01', '2025-12-01'),
      edge('R', 'T', 1, '2025-12-01', null),
    ];
    expect(only(closure)).toEqual([tRow]);
  });

  it('a node below such a node stands still too; a real move in the month still gives no row', () => {
    const below = people('u', 6, 'U', () => ({ km: 2, ex: 60, tr: 40 }));
    const closure = [
      self('R'),
      self('S'),
      self('T'),
      self('U'),
      edge('R', 'T', 1, '2025-01-01', '2026-01-10'),
      edge('S', 'T', 1, '2026-01-10', '2026-01-10'),
      edge('R', 'T', 1, '2026-01-10', null),
      edge('T', 'U', 1),
      edge('R', 'U', 2, '2025-01-01', '2026-01-10'),
      edge('S', 'U', 2, '2026-01-10', '2026-01-10'),
      edge('R', 'U', 2, '2026-01-10', null),
    ];
    expect(nodeMonths(first, last, below, closure, rules).map((r) => r.node)).toContain('U');
    const moved = closure.map((r) =>
      r.ancestor === 'S'
        ? { ...r, to: '2026-01-15' }
        : r.ancestor === 'R' && r.from === '2026-01-10'
          ? { ...r, from: '2026-01-15' }
          : r,
    );
    expect(nodeMonths(first, last, below, moved, rules).map((r) => r.node)).not.toContain('U');
  });
});
