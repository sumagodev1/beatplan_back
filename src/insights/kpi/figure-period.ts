import type { z } from 'zod';
import { addDays, addMonths, daysBetween, type IsoDay } from '../../common/dates.js';
import { type FieldIssue, invalid } from '../../common/errors/app-error.js';
import type { FigurePeriod } from '../../contracts/insights.js';
import { periodBounds } from '../../planning/period-math.js';

/**
 * Periods of figures (PHASE11_CONTRACT §2.2, §8.2a): pure functions over calendar days. "Today" is always a parameter,
 * and so is the first day of the week of the organization.
 */
export type Days = { from: IsoDay; to: IsoDay };
export type PeriodInput = z.output<typeof FigurePeriod>;
export type FigureDays = Days & {
  kind: 'DAY' | 'WEEK' | 'MONTH' | 'RANGE';
  preset?: Extract<PeriodInput, { preset: string }>['preset'];
  running: boolean;
};
export type BucketKind = 'DAY' | 'WEEK' | 'MONTH';

export const MAX_DAYS = 366;
export const MAX_TREND_DAYS: Record<BucketKind, number> = { DAY: 92, WEEK: MAX_DAYS, MONTH: MAX_DAYS };

/**
 * Coverage of weeks and months that are not stored is calculated from the visits, one after the other, within one
 * request: at most this many. Measured with 5 000 people on a busy machine: up to 2,5 s each, and a request is cut after
 * 15 s (P11-K71). A calendar quarter by month needs four: its three months and the whole.
 */
export const MAX_CALCULATED = 4;
/**
 * The longest period whose steps always fit: a period can begin and end within a step. Null = none: the whole periods
 * (`others`) leave room for no more than one step.
 */
export const calculatedDays = (bucket: 'WEEK' | 'MONTH', others: number): number | null => {
  const steps = MAX_CALCULATED - others - 1;
  return steps > 0 ? steps * (bucket === 'WEEK' ? 7 : 28) : null;
};

export const daysIn = (d: Days): number => daysBetween(d.from, d.to) + 1;

function presetDays(preset: NonNullable<FigureDays['preset']>, today: IsoDay, weekStart: number): Days {
  const whole = (kind: 'WEEK' | 'MONTH', day: IsoDay): Days => {
    const b = periodBounds(kind, day, weekStart);
    return { from: b.start, to: b.end };
  };
  switch (preset) {
    case 'TODAY':
      return { from: today, to: today };
    case 'YESTERDAY':
      return { from: addDays(today, -1), to: addDays(today, -1) };
    case 'THIS_WEEK':
      return whole('WEEK', today);
    case 'LAST_WEEK':
      return whole('WEEK', addDays(today, -7));
    case 'THIS_MONTH':
      return whole('MONTH', today);
    case 'LAST_MONTH':
      return whole('MONTH', addMonths(today, -1));
    case 'LAST_7_DAYS':
      return { from: addDays(today, -6), to: today };
    case 'LAST_30_DAYS':
      return { from: addDays(today, -29), to: today };
  }
}

/** WEEK or MONTH also for two days that are exactly one. */
export function kindOf(d: Days, weekStart: number): FigureDays['kind'] {
  if (d.from === d.to) return 'DAY';
  for (const kind of ['WEEK', 'MONTH'] as const) {
    const b = periodBounds(kind, d.from, weekStart);
    if (b.start === d.from && b.end === d.to) return kind;
  }
  return 'RANGE';
}

/** `stored`: the days of the planning period behind a `periodId` (looked up by the caller). */
export function figureDays(input: PeriodInput, today: IsoDay, weekStart: number, stored?: Days): FigureDays {
  const d: Days =
    'preset' in input
      ? presetDays(input.preset, today, weekStart)
      : 'from' in input
        ? { from: input.from, to: input.to }
        : stored!;
  const issue = (path: string, code: string, params?: Record<string, unknown>): FieldIssue => ({
    path,
    code,
    ...(params ? { params } : {}),
  });
  if (d.from > d.to) throw invalid('The period ends before it begins', [issue('period.to', 'WRONG_ORDER')]);
  if (daysIn(d) > MAX_DAYS || d.to > addDays(today, MAX_DAYS))
    throw invalid('The period is too long', [issue('period.to', 'OUT_OF_RANGE', { maxDays: MAX_DAYS })]);
  return {
    from: d.from,
    to: d.to,
    kind: kindOf(d, weekStart),
    ...('preset' in input ? { preset: input.preset } : {}),
    running: d.from <= today && today <= d.to,
  };
}

/**
 * The period before (§8.2a): `part` = as many days as have passed, `whole` = the complete week or month before. A
 * running week or month is compared with `part`, only figures that already cover the whole period with `whole`.
 */
export function previousDays(d: FigureDays, today: IsoDay): { part: Days; whole: Days } {
  if (d.kind === 'WEEK' || d.kind === 'MONTH') {
    const whole: Days =
      d.kind === 'WEEK'
        ? { from: addDays(d.from, -7), to: addDays(d.from, -1) }
        : { from: addMonths(d.from, -1), to: addDays(d.from, -1) };
    if (!d.running) return { part: whole, whole };
    return { part: { from: whole.from, to: d.kind === 'WEEK' ? addDays(today, -7) : addMonths(today, -1) }, whole };
  }
  const n = daysIn(d);
  const before = { from: addDays(d.from, -n), to: addDays(d.from, -1) };
  return { part: before, whole: before };
}

/**
 * Points of a trend: the first and last week or month are cut at the period. Today cuts none, so every point is equal to
 * a request for exactly its days; a point that begins after today is left out (§8.2a v2.5).
 */
export function trendDays(d: Days, bucket: BucketKind, today: IsoDay, weekStart: number): Days[] {
  const out: Days[] = [];
  for (let from = d.from; from <= d.to && from <= today;) {
    const { end } = periodBounds(bucket, from, weekStart);
    const to = end < d.to ? end : d.to;
    out.push({ from, to });
    from = addDays(to, 1);
  }
  return out;
}
