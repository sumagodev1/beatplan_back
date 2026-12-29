import { addDays, type IsoDay } from '../common/dates.js';

/** Pure leave rules (PHASE9_CONTRACT §4): working days with halves, balance math, leave year, accrual, year end. */

export type Half = 'FIRST' | 'SECOND';
export type LeaveTypeRule = {
  code: string;
  accrualPerMonth: number;
  maxPerYear: number | null;
  carryForward: boolean;
  carryForwardMax: number | null;
  paid: boolean;
  halfDayAllowed: boolean;
  documentAfterDays: number | null;
  allowNegative: boolean | null;
};

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Master `leave_type` metadata → rule (missing keys = conservative defaults). */
export function leaveTypeRule(code: string, md: Record<string, unknown>): LeaveTypeRule {
  return {
    code,
    accrualPerMonth: Math.max(0, num(md.accrualPerMonth) ?? 0),
    maxPerYear: num(md.maxPerYear),
    carryForward: md.carryForward === true,
    carryForwardMax: num(md.carryForwardMax),
    paid: md.paid !== false,
    halfDayAllowed: md.halfDayAllowed !== false,
    documentAfterDays: num(md.documentAfterDays),
    allowNegative: typeof md.allowNegative === 'boolean' ? md.allowNegative : null,
  };
}

/** Rounds to half days (request amounts are whole or half days). */
export const half = (n: number) => Math.round(n * 2) / 2;
/** Ledger / balance amounts: two decimals (accruals may be 1.25 days a month). */
export const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Working days of a request: each working day counts 1; the first day counts 0.5 when the leave starts in the SECOND
 * half, the last day 0.5 when it ends in the FIRST half (on a one-day request either flag makes it a half day).
 * Non-working days (weekly off, holiday) are skipped and their half flags ignored.
 */
export function leaveDays(
  from: IsoDay,
  to: IsoDay,
  working: (d: IsoDay) => boolean,
  fromHalf: Half | null | undefined,
  toHalf: Half | null | undefined,
): { date: IsoDay; amount: number }[] {
  const out: { date: IsoDay; amount: number }[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (!working(d)) continue;
    let amount = 1;
    if (d === from && fromHalf === 'SECOND') amount = 0.5;
    if (d === to && toHalf === 'FIRST') amount = 0.5;
    out.push({ date: d, amount });
  }
  return out;
}

/**
 * Which halves of `date` a leave covers (one source for the attendance day and the overlap check): a whole day both;
 * the first day of a leave that starts in the SECOND half the afternoon; the last day of a leave that ends in the FIRST
 * half the morning (a day list amount of 0.5 without a matching flag counts as both, as before).
 */
export function leaveHalves(
  date: IsoDay,
  first: IsoDay,
  last: IsoDay,
  fromHalf: string | null | undefined,
  toHalf: string | null | undefined,
  amount: number,
): { morning: boolean; afternoon: boolean } {
  const afternoonOnly = date === first && fromHalf === 'SECOND';
  const morningOnly = date === last && toHalf === 'FIRST';
  return {
    morning: amount >= 1 || !afternoonOnly || morningOnly,
    afternoon: amount >= 1 || !morningOnly || afternoonOnly,
  };
}

/** Half flags that make no sense: a one-day leave from the afternoon to the morning. */
export const invalidHalves = (from: IsoDay, to: IsoDay, fromHalf?: Half | null, toHalf?: Half | null) =>
  from === to && fromHalf === 'SECOND' && toHalf === 'FIRST';

export type BalanceFigures = { opening: number; accrued: number; used: number; pending: number; adjusted: number };
export const availableOf = (b: BalanceFigures) => r2(b.opening + b.accrued + b.adjusted - b.used - b.pending);

/** Leave year of a day: the calendar year in which that leave year starts (yearStartMonth 4 → Apr–Mar). */
export function leaveYearOf(day: IsoDay, startMonth: number): number {
  const [y, m] = [Number(day.slice(0, 4)), Number(day.slice(5, 7))];
  return m >= startMonth ? y : y - 1;
}
export function leaveYearRange(year: number, startMonth: number): { from: IsoDay; to: IsoDay } {
  const mm = String(startMonth).padStart(2, '0');
  const from = `${year}-${mm}-01`;
  const next = startMonth === 1 ? `${year + 1}-01-01` : `${year + 1}-${mm}-01`;
  return { from, to: addDays(next, -1) };
}

/** Amount to accrue this month without passing maxPerYear (0 when nothing is left). */
export function accrualFor(rule: LeaveTypeRule, accruedThisYear: number): number {
  if (rule.accrualPerMonth <= 0) return 0;
  const cap = rule.maxPerYear ?? Infinity;
  return Math.max(0, Math.min(rule.accrualPerMonth, cap - accruedThisYear));
}

/** Which month of its leave year a day is in (1–12). */
export const monthOfLeaveYear = (day: IsoDay, startMonth: number) =>
  ((Number(day.slice(5, 7)) - startMonth + 12) % 12) + 1;

/** Accrual that is still to be posted for `months` months, as the monthly job will post it (up to maxPerYear). */
export function accrualAhead(rule: LeaveTypeRule, months: number, accruedThisYear: number): number {
  if (rule.accrualPerMonth <= 0 || months <= 0) return 0;
  return r2(Math.max(0, Math.min(r2(rule.accrualPerMonth) * months, (rule.maxPerYear ?? Infinity) - accruedThisYear)));
}

/** Year end: what moves to the next year and what lapses (negative balances are not carried). */
export function yearEnd(rule: LeaveTypeRule, available: number): { carry: number; lapse: number } {
  if (available <= 0) return { carry: 0, lapse: 0 };
  if (!rule.carryForward) return { carry: 0, lapse: available };
  const carry = Math.min(available, rule.carryForwardMax ?? Infinity);
  return { carry, lapse: r2(available - carry) };
}
