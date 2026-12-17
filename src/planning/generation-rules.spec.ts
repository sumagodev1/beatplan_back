import { describe, expect, it } from 'vitest';
import { isDue, placeCandidates, recurrenceDays, type Candidate } from './generation-rules.js';
import { inPolygon } from './plan-builder.service.js';

const c = (customerId: string, date: string, rank = 2, sequence = 1): Candidate => ({
  customerId,
  date,
  rank,
  sequence,
  source: 'GENERATED',
  beatId: null,
});

describe('generation rules (PHASE8 §2)', () => {
  it('isDue: never visited, weekly with one day of tolerance, fortnightly skips a week, monthly', () => {
    expect(isDue(null, '2027-01-04', 7)).toBe(true);
    expect(isDue('2026-12-28', '2027-01-04', 7)).toBe(true);
    expect(isDue('2026-12-29', '2027-01-04', 7)).toBe(true); // 6 days: one day of tolerance
    expect(isDue('2027-01-01', '2027-01-04', 7)).toBe(false);
    expect(isDue('2026-12-28', '2027-01-04', 14)).toBe(false);
    expect(isDue('2026-12-21', '2027-01-04', 14)).toBe(true);
    expect(isDue('2026-12-10', '2027-01-04', 30)).toBe(false);
    expect(isDue('2026-12-01', '2027-01-04', 30)).toBe(true);
    expect(isDue('2027-01-03', '2027-01-04', 1)).toBe(true);
  });

  it('recurrenceDays: weekly, every N weeks from the start, monthly day clamped to the month end, window', () => {
    const base = { weekday: 3, intervalWeeks: null, dayOfMonth: null, startDate: '2027-01-01', endDate: null };
    expect(recurrenceDays({ ...base, pattern: 'WEEKLY' }, '2027-01-04', '2027-01-17')).toEqual([
      '2027-01-06',
      '2027-01-13',
    ]);
    expect(
      recurrenceDays(
        { ...base, pattern: 'EVERY_N_WEEKS', intervalWeeks: 2, startDate: '2027-01-06' },
        '2027-01-04',
        '2027-01-31',
      ),
    ).toEqual(['2027-01-06', '2027-01-20']);
    expect(
      recurrenceDays({ ...base, pattern: 'MONTHLY_DAY', weekday: null, dayOfMonth: 31 }, '2027-02-01', '2027-03-31'),
    ).toEqual(['2027-02-28', '2027-03-31']);
    expect(recurrenceDays({ ...base, pattern: 'WEEKLY', endDate: '2027-01-10' }, '2027-01-04', '2027-01-17')).toEqual([
      '2027-01-06',
    ]);
    expect(recurrenceDays({ ...base, pattern: 'WEEKLY', startDate: '2027-01-07' }, '2027-01-04', '2027-01-10')).toEqual(
      [],
    );
  });

  it('placeCandidates: rank then sequence, capacity counts existing items, duplicates, non-working days', () => {
    const r = placeCandidates(
      [c('a', 'D1', 2, 2), c('b', 'D1', 2, 1), c('x', 'D1', 1, 9), c('a', 'D1', 1, 1), c('d', 'D2'), c('e', 'OFF')],
      {
        workingDays: new Set(['D1', 'D2']),
        maxPerDay: 3,
        allowDuplicates: false,
        existing: [{ customerId: 'z', date: 'D1' }],
      },
    );
    expect(r.placed.map((p) => `${p.date}:${p.customerId}`)).toEqual(['D1:a', 'D1:x', 'D2:d']);
    expect(r.skipped).toEqual([
      { customerId: 'b', date: 'D1', reason: 'CAPACITY' },
      { customerId: 'a', date: 'D1', reason: 'DUPLICATE' },
      { customerId: 'e', date: 'OFF', reason: 'NON_WORKING' },
    ]);
    const dup = placeCandidates([c('a', 'D1'), c('a', 'D1')], {
      workingDays: new Set(['D1']),
      maxPerDay: 5,
      allowDuplicates: true,
      existing: [{ customerId: 'a', date: 'D1' }],
    });
    expect(dup.placed).toHaveLength(2);
  });

  it('inPolygon (map lasso)', () => {
    const sq: [number, number][] = [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
    ];
    expect(inPolygon(1, 1, sq)).toBe(true);
    expect(inPolygon(3, 1, sq)).toBe(false);
    const l: [number, number][] = [
      [0, 0],
      [4, 0],
      [4, 1],
      [1, 1],
      [1, 4],
      [0, 4],
    ];
    expect(inPolygon(3, 3, l)).toBe(false);
    expect(inPolygon(0.5, 3, l)).toBe(true);
  });
});
