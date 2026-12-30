import { describe, expect, it } from 'vitest';
import { partsOf } from './reports.service.js';

describe('parts of a file', () => {
  const said = (from: string, to: string, weeks: number, weekStart: number) =>
    partsOf({ from, to }, weeks, weekStart).map((p) => `${p.from.slice(5)}..${p.to.slice(5)}`);

  it('are the weeks of the organization; only the first and the last can be shorter', () => {
    const january = ['2027-01-01', '2027-01-31'] as const;
    expect(said(...january, 1, 1)).toEqual([
      '01-01..01-03',
      '01-04..01-10',
      '01-11..01-17',
      '01-18..01-24',
      '01-25..01-31',
    ]);
    expect(said(...january, 1, 7)).toEqual([
      '01-01..01-02',
      '01-03..01-09',
      '01-10..01-16',
      '01-17..01-23',
      '01-24..01-30',
      '01-31..01-31',
    ]);
    expect(said(...january, 4, 1)).toEqual(['01-01..01-24', '01-25..01-31']);
    expect(said('2027-01-04', '2027-01-04', 4, 1)).toEqual(['01-04..01-04']);
  });
});
