import { AppError } from './errors/app-error.js';

/**
 * The calendar years a person may enter (Phase 11 first fixes: "0027" from a year still being typed, "20270"). The range
 * is configuration (DATE_MIN_YEAR / DATE_MAX_YEAR, defaults below) set once at boot; the contract's shared date and
 * date-time types, the import cell parser and the form answers check against it. Stored values are never re-checked:
 * an old value outside the range stays readable and may be sent back unchanged on an update.
 */
export type YearRange = { readonly minYear: number; readonly maxYear: number };

export const DEFAULT_YEAR_RANGE: YearRange = Object.freeze({ minYear: 1900, maxYear: 2199 });

let current: YearRange = DEFAULT_YEAR_RANGE;

export function setYearRange(r: YearRange): void {
  if (!Number.isInteger(r.minYear) || !Number.isInteger(r.maxYear) || r.minYear > r.maxYear)
    throw new Error(`Invalid year range ${r.minYear}..${r.maxYear}`);
  current = Object.freeze({ minYear: r.minYear, maxYear: r.maxYear });
}

export function yearRange(): YearRange {
  return current;
}

let suspended = 0;

/**
 * Runs a synchronous check of an ANSWER against the contract without the year rule: the range is an input rule, an
 * answer may carry a stored value from before it (the test harness's response check uses this).
 */
export function withoutYearRange<T>(fn: () => T): T {
  suspended++;
  try {
    return fn();
  } finally {
    suspended--;
  }
}

/** The year of a YYYY-MM-DD date or an ISO date-time (leading digits; a signed / 5-digit year is out of range). */
export function inYearRange(value: string): boolean {
  if (suspended) return true;
  const m = /^(\d{4})-/.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  return y >= current.minYear && y <= current.maxYear;
}

export function yearRangeMessage(): string {
  return `Expected a year from ${current.minYear} to ${current.maxYear}`;
}

/**
 * Update requests accept a stored date sent back unchanged (old data outside the range stays editable in its other
 * fields); a changed value must be in range. `stored` is the value as the record holds it (YYYY-MM-DD or an instant).
 */
export function assertChangedDatesInRange(
  fields: readonly { path: string; next: string | null | undefined; stored: string | Date | null | undefined }[],
): void {
  const details = fields
    .filter((f) => typeof f.next === 'string' && !inYearRange(f.next) && !sameValue(f.next, f.stored))
    .map((f) => ({ path: f.path, message: yearRangeMessage() }));
  if (details.length) throw new AppError('VALIDATION_FAILED', 'Request validation failed', details);
}

function sameValue(next: string, stored: string | Date | null | undefined): boolean {
  if (stored == null) return false;
  if (typeof stored === 'string') return stored === next || Date.parse(stored) === Date.parse(next);
  if (/^\d{4}-\d{2}-\d{2}$/.test(next)) return stored.toISOString().slice(0, 10) === next;
  return stored.getTime() === Date.parse(next);
}
