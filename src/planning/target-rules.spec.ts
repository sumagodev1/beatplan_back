import { describe, expect, it } from 'vitest';
import { achievementOf, cascadeIssues } from './target-rules.js';

describe('target cascade rules (PHASE8 §4)', () => {
  it('SUM: children ≤ parent, exact fit allowed, remaining in details', () => {
    expect(
      cascadeIssues('SUM', 'COUNT', 100, [
        { key: 'a', value: 60, ownAllocated: 0 },
        { key: 'b', value: 40, ownAllocated: 0 },
      ]),
    ).toEqual([]);
    expect(
      cascadeIssues('SUM', 'CURRENCY', 100.5, [
        { key: 'a', value: 60.25, ownAllocated: 0 },
        { key: 'b', value: 40.5, ownAllocated: 0 },
      ]),
    ).toEqual([{ code: 'EXCEEDS_PARENT', parentValue: 100.5, allocated: 100.75, remaining: -0.25 }]);
  });

  it('SUM: a child cannot drop below what it allocated further down; duplicates refused', () => {
    expect(
      cascadeIssues('SUM', 'COUNT', 100, [
        { key: 'a', value: 10, ownAllocated: 30 },
        { key: 'a', value: 5, ownAllocated: 0 },
      ]),
    ).toEqual([
      { code: 'BELOW_ALLOCATED', key: 'a', value: 10, allocated: 30 },
      { code: 'DUPLICATE', key: 'a' },
    ]);
  });

  it('AVG / PERCENT: no sum rule, each value ≤ 100', () => {
    expect(
      cascadeIssues('AVG', 'PERCENT', 80, [
        { key: 'a', value: 90, ownAllocated: 0 },
        { key: 'b', value: 85, ownAllocated: 0 },
      ]),
    ).toEqual([]);
    expect(cascadeIssues('AVG', 'PERCENT', 80, [{ key: 'a', value: 101, ownAllocated: 0 }])).toEqual([
      { code: 'OUT_OF_RANGE', key: 'a', value: 101, max: 100 },
    ]);
  });

  it('achievement: gap and % (no target → null; zero target → no %)', () => {
    expect(achievementOf(60, 2, 'UP')).toEqual({ gap: 58, achievementPct: 3.33 });
    expect(achievementOf(50, 75, 'UP')).toEqual({ gap: -25, achievementPct: 150 });
    expect(achievementOf(null, 5, 'UP')).toEqual({ gap: null, achievementPct: null });
    expect(achievementOf(0, 5, 'UP')).toEqual({ gap: -5, achievementPct: null });
    expect(achievementOf(10, null, 'UP')).toEqual({ gap: 10, achievementPct: 0 });
  });

  // P11-B210
  it.each([
    // more is better
    ['UP', 1669.61, 1669.6, 99.99],
    ['NONE', 1669.61, 1669.6, 99.99],
    ['UP', 1669.61, 1669.61, 100],
    ['UP', 1669.61, 1669.62, 100],
    ['UP', 10_000, 9_999, 99.99],
    ['UP', 10_000, 9_998, 99.98],
    ['UP', 1_000, 999.94, 99.99],
    ['UP', 300, 299, 99.67],
    // less is better: reached means not above the target
    ['DOWN', 1669.61, 1669.62, 100.01],
    ['DOWN', 1669.61, 1669.61, 100],
    ['DOWN', 1669.61, 1669.6, 100],
    ['DOWN', 300, 301, 100.33],
    ['DOWN', 300, 150, 50],
  ] as const)('a target that is not reached never shows 100: %s, %d, %d → %d', (direction, target, actual, pct) => {
    expect(achievementOf(target, actual, direction).achievementPct).toBe(pct);
  });
});
