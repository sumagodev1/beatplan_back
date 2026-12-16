import { WEEKDAY_CODES } from '../contracts/beats.js';

/** Stored ISO weekdays (1 = Mon … 7 = Sun) → wire codes MON … SUN, sorted, no repeats. */
export const weekdayCodes = (days: number[]) =>
  [...new Set(days)].sort((a, b) => a - b).map((d) => WEEKDAY_CODES[d - 1]!);
