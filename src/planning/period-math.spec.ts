import { describe, expect, it } from 'vitest';
import {
  isoWeek,
  itemShapeIssues,
  loadIssues,
  periodBounds,
  periodLabel,
  timeLocked,
  weekStartOf,
} from './period-math.js';

describe('period math (PHASE8 §1)', () => {
  it('week start follows the organization setting', () => {
    // 2026-12-17 is a Thursday
    expect(weekStartOf('2026-12-17', 1)).toBe('2026-12-14');
    expect(weekStartOf('2026-12-17', 7)).toBe('2026-12-13');
    expect(weekStartOf('2026-12-14', 1)).toBe('2026-12-14');
    expect(weekStartOf('2026-12-13', 1)).toBe('2026-12-07');
  });

  it('bounds of month / week / day', () => {
    expect(periodBounds('MONTH', '2026-02-10', 1)).toEqual({ start: '2026-02-01', end: '2026-02-28' });
    expect(periodBounds('WEEK', '2026-12-31', 1)).toEqual({ start: '2026-12-28', end: '2027-01-03' });
    expect(periodBounds('DAY', '2026-12-17', 1)).toEqual({ start: '2026-12-17', end: '2026-12-17' });
  });

  it('labels use the ISO week', () => {
    expect(isoWeek('2026-12-28')).toEqual({ year: 2026, week: 53 });
    expect(isoWeek('2027-01-04')).toEqual({ year: 2027, week: 1 });
    expect(periodLabel('WEEK', '2026-12-14')).toBe('2026-W51');
    expect(periodLabel('MONTH', '2026-12-01')).toBe('2026-12');
  });

  it('daily plans lock at the lock time; ended periods are locked', () => {
    expect(timeLocked('DAY', '2026-12-17', '2026-12-17', '2026-12-17', '08:59', '09:00')).toBe(false);
    expect(timeLocked('DAY', '2026-12-17', '2026-12-17', '2026-12-17', '09:00', '09:00')).toBe(true);
    expect(timeLocked('DAY', '2026-12-18', '2026-12-18', '2026-12-17', '23:00', '09:00')).toBe(false);
    expect(timeLocked('WEEK', '2026-12-20', '2026-12-14', '2026-12-17', '23:00', '09:00')).toBe(false);
    expect(timeLocked('WEEK', '2026-12-13', '2026-12-07', '2026-12-17', '01:00', '09:00')).toBe(true);
  });

  it('item shape rules', () => {
    const issues = itemShapeIssues(
      [
        { itemType: 'VISIT', customerId: null, date: '2026-12-30' },
        { itemType: 'COMMITMENT', metricCode: 'VISIT' },
        { itemType: 'ACTIVITY', title: 'Campaign', date: '2026-12-15', timeFrom: '10:00', timeTo: '09:00' },
      ],
      { kind: 'WEEK', start: '2026-12-14', end: '2026-12-20' },
      (i) => `items.${i}`,
    );
    expect(issues.map((i) => `${i.path}:${i.code}`)).toEqual([
      'items.0.customerId:REQUIRED',
      'items.0.date:OUTSIDE_PERIOD',
      'items.1.value:REQUIRED',
      'items.2.timeTo:BEFORE_START',
    ]);
  });

  it('capacity per user-day and duplicate customers', () => {
    const v = (date: string, customerId: string) => ({ date, customerId, userId: 'u1' });
    const r = loadIssues([v('d1', 'a'), v('d1', 'b'), v('d1', 'a'), v('d2', 'a')], {
      maxPerDay: 2,
      allowDuplicates: false,
    });
    expect(r.capacity).toEqual([{ userId: 'u1', date: 'd1', planned: 3, max: 2 }]);
    expect(r.duplicates).toEqual([v('d1', 'a')]);
    expect(loadIssues([v('d1', 'a'), v('d1', 'a')], { maxPerDay: 5, allowDuplicates: true }).duplicates).toEqual([]);
  });

  it('against the load before an edit only what became worse is an issue (P11-C48)', () => {
    const v = (date: string, customerId: string) => ({ date, customerId, userId: 'u1' });
    const rules = { maxPerDay: 2, allowDuplicates: false };
    const before = [v('d1', 'a'), v('d1', 'a'), v('d1', 'b')]; // over the limit, a twice
    const none = { capacity: [], duplicates: [] };
    expect(loadIssues(before, rules, before)).toEqual(none);
    expect(loadIssues([...before, v('d2', 'a')], rules, before)).toEqual(none);
    expect(loadIssues([v('d1', 'a'), v('d1', 'a'), v('d1', 'c')], rules, before)).toEqual(none);
    const worse = loadIssues([...before, v('d1', 'a')], rules, before);
    expect(worse.capacity).toEqual([{ userId: 'u1', date: 'd1', planned: 4, max: 2 }]);
    expect(worse.duplicates).toEqual([v('d1', 'a')]);
    // the same number of visits, another customer twice
    expect(loadIssues([v('d1', 'a'), v('d1', 'b'), v('d1', 'b')], rules, before)).toEqual({
      capacity: [],
      duplicates: [v('d1', 'b')],
    });
  });
});
