import { describe, expect, it } from 'vitest';
import type { IsoDay } from '../common/dates.js';
import {
  accrualAhead,
  monthOfLeaveYear,
  accrualFor,
  availableOf,
  invalidHalves,
  leaveDays,
  leaveTypeRule,
  leaveYearOf,
  leaveYearRange,
  yearEnd,
} from './leave-rules.js';

const sunday = (d: IsoDay) => new Date(`${d}T00:00:00Z`).getUTCDay() === 0;

describe('leave rules (§4)', () => {
  it('working days skip weekly offs; halves on the first / last day', () => {
    // Fri 2027-01-08 .. Mon 2027-01-11 with Sunday off
    expect(leaveDays('2027-01-08', '2027-01-11', (d) => !sunday(d), null, null)).toEqual([
      { date: '2027-01-08', amount: 1 },
      { date: '2027-01-09', amount: 1 },
      { date: '2027-01-11', amount: 1 },
    ]);
    const h = leaveDays('2027-01-08', '2027-01-11', (d) => !sunday(d), 'SECOND', 'FIRST');
    expect(h.map((d) => d.amount)).toEqual([0.5, 1, 0.5]);
    expect(leaveDays('2027-01-08', '2027-01-08', () => true, null, 'FIRST')).toEqual([
      { date: '2027-01-08', amount: 0.5 },
    ]);
    expect(leaveDays('2027-01-10', '2027-01-10', (d) => !sunday(d), null, null)).toEqual([]);
    expect(invalidHalves('2027-01-08', '2027-01-08', 'SECOND', 'FIRST')).toBe(true);
    expect(invalidHalves('2027-01-08', '2027-01-09', 'SECOND', 'FIRST')).toBe(false);
  });
  it('balance, leave year, accrual cap, year end', () => {
    expect(availableOf({ opening: 2, accrued: 5, used: 3, pending: 1.5, adjusted: -0.5 })).toBe(2);
    expect(leaveYearOf('2027-03-31', 4)).toBe(2026);
    expect(leaveYearOf('2027-04-01', 4)).toBe(2027);
    expect(leaveYearRange(2026, 4)).toEqual({ from: '2026-04-01', to: '2027-03-31' });
    expect(leaveYearRange(2027, 1)).toEqual({ from: '2027-01-01', to: '2027-12-31' });
    const el = leaveTypeRule('EARNED', {
      accrualPerMonth: 1.25,
      maxPerYear: 15,
      carryForward: true,
      carryForwardMax: 10,
    });
    expect(accrualFor(el, 14.5)).toBe(0.5);
    expect(accrualFor(el, 15)).toBe(0);
    expect(yearEnd(el, 12)).toEqual({ carry: 10, lapse: 2 });
    expect(yearEnd(leaveTypeRule('CASUAL', { accrualPerMonth: 1 }), 3)).toEqual({ carry: 0, lapse: 3 });
    expect(yearEnd(el, -2)).toEqual({ carry: 0, lapse: 0 });
    expect(leaveTypeRule('X', {})).toMatchObject({
      halfDayAllowed: true,
      paid: true,
      allowNegative: null,
      maxPerYear: null,
    });
  });
  it('accrual ahead (P11-L1): months up to the leave, never past the maximum of the year', () => {
    const rule = leaveTypeRule('X', { accrualPerMonth: 1.25, maxPerYear: 12 });
    expect([monthOfLeaveYear('2027-01-01', 1), monthOfLeaveYear('2027-03-31', 4)]).toEqual([1, 12]);
    expect([0, 1, 3, 12].map((m) => accrualAhead(rule, m, 0))).toEqual([0, 1.25, 3.75, 12]);
    expect(accrualAhead(rule, 1, 11.5)).toBe(0.5);
    expect(accrualAhead(rule, 1, 12)).toBe(0);
    expect(accrualAhead(leaveTypeRule('X', {}), 12, 0)).toBe(0);
  });
});
