import { sumOfTargets } from './target-cards.js';

type Item = Parameters<typeof sumOfTargets>[0][number];
const type = { code: 'X', labels: { en: 'X' }, unit: 'COUNT', aggregation: 'SUM', kpiKey: 'x' };
const item = (target: number, actual: number | null, more: Partial<Item> = {}): Item => ({
  ...{ typeCode: 'X', type, target, planned: null, actual, gap: null, achievementPct: null },
  ...more,
});
const shown = (i: Item) => [i.target, i.actual, i.gap, i.achievementPct, i.reason];

describe('targets of several people or nodes added up', () => {
  it('percentage and gap come from the sums, never 100 while something is missing (P11-B210)', () => {
    expect(shown(sumOfTargets([item(10, 8), item(20, 22)], 'UP'))).toEqual([30, 30, 0, 100, undefined]);
    expect(shown(sumOfTargets([item(50_000, 50_000), item(50_000, 49_999)], 'UP'))).toEqual([
      ...[100_000, 99_999, 1, 99.99, undefined],
    ]);
    // lower is better: one above the limit is above 100
    expect(shown(sumOfTargets([item(50_000, 50_000), item(50_000, 50_001)], 'DOWN'))).toEqual([
      ...[100_000, 100_001, -1, 100.01, undefined],
    ]);
  });

  it('percentages cannot be added', () => {
    const avg = { ...type, aggregation: 'AVG' };
    expect(shown(sumOfTargets([item(80, 70, { type: avg }), item(90, 95, { type: avg })], 'UP'))).toEqual([
      ...[null, null, null, null, 'NO_BASE'],
    ]);
  });

  it('a part without a value makes the sum unknown, and the reason is said', () => {
    for (const reason of ['RETENTION', 'BUILDING', 'NOT_OPEN', 'SCOPE'] as const)
      expect(shown(sumOfTargets([item(10, 8), item(20, null, { reason })], 'UP'))).toEqual([
        ...[30, null, null, null, reason],
      ]);
    const two = [item(10, null, { reason: 'NOT_OPEN' }), item(20, null, { reason: 'BUILDING' })];
    expect(sumOfTargets(two, 'UP').reason).toBe('BUILDING');
  });

  it('a part that is not complete: no percentage and no gap, and hidden people are said', () => {
    const r = sumOfTargets([item(10, 8), item(20, 5, { reason: 'PARTIAL', hiddenPeople: true })], 'UP');
    expect([...shown(r), r.hiddenPeople]).toEqual([30, 13, null, null, 'PARTIAL', true]);
  });

  it('planned: only what is known is added, and one that cannot be split leaves it empty', () => {
    expect(sumOfTargets([item(10, 8, { planned: 4 }), item(20, 5)], 'UP').planned).toBe(4);
    const r = sumOfTargets([item(10, 8, { planned: 4 }), item(20, 5, { plannedReason: 'NO_BASE' })], 'UP');
    expect([r.planned, r.plannedReason]).toEqual([null, 'NO_BASE']);
  });
});
