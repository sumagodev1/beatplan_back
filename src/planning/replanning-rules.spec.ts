import { describe, expect, it } from 'vitest';
import { rankSuggestions } from './replanning.service.js';

const s = (userName: string, basis: 'SAME_BEAT' | 'NEAREST' | 'CAPACITY', distanceKm: number | null, free: number) => ({
  userName,
  basis,
  distanceKm,
  free,
});

describe('absence replanning suggestions (PHASE8 §5.4)', () => {
  it('same beat first, then nearest, then capacity; top 3', () => {
    const r = rankSuggestions([
      s('Cap', 'CAPACITY', null, 9),
      s('Far', 'NEAREST', 12.5, 5),
      s('Beat', 'SAME_BEAT', 30, 1),
      s('Near', 'NEAREST', 2.1, 1),
    ]);
    expect(r.map((x) => x.userName)).toEqual(['Beat', 'Near', 'Far']);
  });

  it('ties: more free capacity, then name; does not mutate the input', () => {
    const input = [s('B', 'CAPACITY', null, 2), s('A', 'CAPACITY', null, 2), s('C', 'CAPACITY', null, 5)];
    expect(rankSuggestions(input, 5).map((x) => x.userName)).toEqual(['C', 'A', 'B']);
    expect(input.map((x) => x.userName)).toEqual(['B', 'A', 'C']);
  });
});
