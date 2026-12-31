import { describe, expect, it } from 'vitest';
import { elapsedPct, fallsBehind } from './shortfall.js';

const week = (offs: Record<string, { kind: string; half: boolean; optional: boolean }[]>) =>
  new Map(Object.entries(offs));
const sunday = { '2027-01-10': [{ kind: 'WEEKLY_OFF', half: false, optional: false }] };

describe('target shortfall (PHASE11_CONTRACT §8.6)', () => {
  it('the example of the contract: 60 % of the days over, 39 % achieved is sent, 40 % is not', () => {
    const p = { points: 20, fromElapsed: 50 };
    expect(fallsBehind(39, 60, p)).toBe(true);
    expect(fallsBehind(40, 60, p)).toBe(false);
    // before half of the period nothing, however far behind
    expect(fallsBehind(0, 49.9, p)).toBe(false);
    expect(fallsBehind(29.9, 50, p)).toBe(true);
  });

  it('elapsed: finished working days only, today not; holidays and full weekly offs are none, a half weekly off half', () => {
    // Mon 4 .. Sun 10, Sunday off: on Friday Mon–Thu are over, 4 of 6
    expect(elapsedPct(week(sunday), '2027-01-04', '2027-01-10', '2027-01-08')).toBeCloseTo(66.667, 2);
    // a holiday on Tuesday: 3 of 5
    const hol = week({ ...sunday, '2027-01-05': [{ kind: 'HOLIDAY', half: false, optional: false }] });
    expect(elapsedPct(hol, '2027-01-04', '2027-01-10', '2027-01-08')).toBe(60);
    // an optional holiday is a working day
    const opt = week({ ...sunday, '2027-01-05': [{ kind: 'HOLIDAY', half: false, optional: true }] });
    expect(elapsedPct(opt, '2027-01-04', '2027-01-10', '2027-01-08')).toBeCloseTo(66.667, 2);
    // Saturday a half weekly off: on Sunday 5.5 of 5.5; on Friday 4 of 5.5
    const half = week({ ...sunday, '2027-01-09': [{ kind: 'WEEKLY_OFF', half: true, optional: false }] });
    expect(elapsedPct(half, '2027-01-04', '2027-01-10', '2027-01-08')).toBeCloseTo((4 * 100) / 5.5, 5);
    // on the first day, or when only days off are over: no share yet, no notice
    expect(elapsedPct(week(sunday), '2027-01-04', '2027-01-10', '2027-01-04')).toBeNull();
    const monOff = week({ ...sunday, '2027-01-04': [{ kind: 'HOLIDAY', half: false, optional: false }] });
    expect(elapsedPct(monOff, '2027-01-04', '2027-01-10', '2027-01-05')).toBeNull();
    // a period without any working day
    const all = Object.fromEntries(
      ['04', '05', '06', '07', '08', '09', '10'].map((d) => [
        `2027-01-${d}`,
        [{ kind: 'HOLIDAY', half: false, optional: false }],
      ]),
    );
    expect(elapsedPct(week(all), '2027-01-04', '2027-01-10', '2027-01-08')).toBeNull();
  });
});
