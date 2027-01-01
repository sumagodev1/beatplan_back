import { describe, expect, it } from 'vitest';
import { compareDec, judgeOf, levelOf } from './figure-math.js';
import { calculatedDays, figureDays, kindOf, previousDays, trendDays } from './figure-period.js';

const MONDAY = 1;
const today = '2027-01-13'; // a Wednesday

describe('periods of figures (§2.2, §8.2a)', () => {
  it('presets are days of the organization; a week begins on its own first day', () => {
    const days = (preset: string, weekStart = MONDAY) => {
      const { from, to, kind, running } = figureDays({ preset } as never, today, weekStart);
      return [from, to, kind, running];
    };
    expect(days('TODAY')).toEqual([today, today, 'DAY', true]);
    expect(days('YESTERDAY')).toEqual(['2027-01-12', '2027-01-12', 'DAY', false]);
    expect(days('THIS_WEEK')).toEqual(['2027-01-11', '2027-01-17', 'WEEK', true]);
    expect(days('LAST_WEEK')).toEqual(['2027-01-04', '2027-01-10', 'WEEK', false]);
    expect(days('THIS_MONTH')).toEqual(['2027-01-01', '2027-01-31', 'MONTH', true]);
    expect(days('LAST_MONTH')).toEqual(['2026-12-01', '2026-12-31', 'MONTH', false]);
    expect(days('LAST_7_DAYS')).toEqual(['2027-01-07', today, 'RANGE', true]);
    expect(days('LAST_30_DAYS')).toEqual(['2026-12-15', today, 'RANGE', true]);
  });

  it('two days that are exactly a week or a month are one', () => {
    expect(kindOf({ from: '2027-01-04', to: '2027-01-10' }, MONDAY)).toBe('WEEK');
    expect(kindOf({ from: '2027-01-05', to: '2027-01-11' }, MONDAY)).toBe('RANGE');
    expect(kindOf({ from: '2027-02-01', to: '2027-02-28' }, MONDAY)).toBe('MONTH');
    expect(kindOf({ from: '2028-02-01', to: '2028-02-28' }, MONDAY)).toBe('RANGE'); // a leap year has the 29th
  });

  it('refuses a wrong order and more than 366 days, not 366 themselves', () => {
    const code = (from: string, to: string) => {
      try {
        figureDays({ from, to }, today, MONDAY);
        return 'OK';
      } catch (e) {
        return (e as { details: { code: string }[] }).details[0]!.code;
      }
    };
    expect(code('2027-01-02', '2027-01-01')).toBe('WRONG_ORDER');
    expect(code('2026-01-01', '2027-01-01')).toBe('OK'); // 366 days
    expect(code('2025-12-31', '2027-01-01')).toBe('OUT_OF_RANGE');
  });

  it('a running week or month is compared with as many days, a month end never runs into the next month', () => {
    const week = figureDays({ preset: 'THIS_WEEK' } as never, today, MONDAY);
    expect(previousDays(week, today)).toEqual({
      part: { from: '2027-01-04', to: '2027-01-06' },
      whole: { from: '2027-01-04', to: '2027-01-10' },
    });
    const march = figureDays({ preset: 'THIS_MONTH' } as never, '2027-03-31', MONDAY);
    expect(previousDays(march, '2027-03-31').part).toEqual({ from: '2027-02-01', to: '2027-02-28' });
    const past = figureDays({ from: '2027-01-05', to: '2027-01-07' }, today, MONDAY);
    expect(previousDays(past, today).part).toEqual({ from: '2027-01-02', to: '2027-01-04' });
  });

  it('a trend is cut at the period, not at today, and has no point after today', () => {
    expect(trendDays({ from: '2027-01-06', to: '2027-01-31' }, 'WEEK', today, MONDAY)).toEqual([
      { from: '2027-01-06', to: '2027-01-10' },
      { from: '2027-01-11', to: '2027-01-17' },
    ]);
    expect(trendDays({ from: '2027-01-11', to: '2027-01-17' }, 'DAY', today, MONDAY)).toHaveLength(3);
  });
});

describe('comparisons of decimals', () => {
  it('without a binary fraction, also negative and beyond 2^53', () => {
    expect(compareDec('0.10', '0.1')).toBe(0);
    expect(compareDec('-1.50', '-1.49')).toBe(-1);
    expect(compareDec('9007199254740993.01', '9007199254740993.00')).toBe(1);
  });

  it('a level is reached at its limit; DOWN turns it round; NONE has none', () => {
    const t = { good: 80, warn: 60 };
    expect(['80.00', '79.99', '60.00', '59.99'].map((v) => levelOf(v, t, 'UP'))).toEqual([
      'GOOD',
      'WARN',
      'WARN',
      'LOW',
    ]);
    expect(['10.00', '10.01', '20.01'].map((v) => levelOf(v, { good: 10, warn: 20 }, 'DOWN'))).toEqual([
      'GOOD',
      'WARN',
      'LOW',
    ]);
    expect(levelOf('99.00', t, 'NONE')).toBeUndefined();
  });

  it('an achievement follows the direction of its target; an exceeded maximum is never good (P11-B210, P11-B220)', () => {
    const pct = { kind: 'TARGET' as const, numerator: { actual: 1 }, denominator: { target: 1 }, scale: 100 };
    const gap = { kind: 'TARGET' as const, numerator: { target: 1, actual: -1 }, scale: 1 };
    const up = (good: number, warn: number) => ({ formula: pct, direction: 'UP' as const, thresholds: { good, warn } });
    const down = { direction: 'DOWN' as const };
    const limits = (v: Parameters<typeof judgeOf>[0]) => {
      const j = judgeOf(v, down);
      return [j.direction, j.thresholds?.good, j.thresholds?.warn];
    };
    for (const type of [{ direction: 'UP' as const }, { direction: 'NONE' as const }, null])
      expect(judgeOf(up(80, 60), type)).toEqual({ direction: 'UP', thresholds: { good: 80, warn: 60 } });
    expect(limits(up(80, 60))).toEqual(['DOWN', 100, 140]);
    expect(limits(up(100, 90))).toEqual(['DOWN', 100, 110]);
    expect(limits(up(120, 110))).toEqual(['DOWN', 80, 90]);
    expect(limits({ ...up(80, 60), thresholds: null })).toEqual(['DOWN', undefined, undefined]);
    // limits that an organization typed for "lower is better" are taken as they are, but not above the maximum
    expect(limits({ formula: pct, ...down, thresholds: { good: 105, warn: 120 } })).toEqual(['DOWN', 100, 120]);
    expect(judgeOf({ formula: pct, direction: 'NONE', thresholds: null }, down).direction).toBe('NONE');
    // the gap is what is left of a maximum: 0 is kept, less is exceeded
    expect(limits({ formula: gap, ...down, thresholds: { good: 5, warn: 20 } })).toEqual(['UP', 0, -20]);
    // any other figure keeps its own direction
    const visits = {
      formula: { kind: 'SUM' as const, numerator: { completed_visits: 1 }, scale: 1 },
      thresholds: null,
    };
    expect(judgeOf({ ...visits, direction: 'UP' }, null).direction).toBe('UP');
  });
});

describe('the longest period with coverage that is calculated (P11-K71)', () => {
  it('counts the whole periods first, and names no length when they leave room for one step only', () => {
    expect([0, 1, 2].map((others) => calculatedDays('WEEK', others))).toEqual([21, 14, 7]);
    expect(calculatedDays('MONTH', 1)).toBe(56);
    expect([3, 4].map((others) => calculatedDays('MONTH', others))).toEqual([null, null]);
  });
});
