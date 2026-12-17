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
    expect(achievementOf(60, 2)).toEqual({ gap: 58, achievementPct: 3.33 });
    expect(achievementOf(50, 75)).toEqual({ gap: -25, achievementPct: 150 });
    expect(achievementOf(null, 5)).toEqual({ gap: null, achievementPct: null });
    expect(achievementOf(0, 5)).toEqual({ gap: -5, achievementPct: null });
    expect(achievementOf(10, null)).toEqual({ gap: 10, achievementPct: 0 });
  });
});
