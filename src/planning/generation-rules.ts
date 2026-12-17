import { addDays, daysBetween, type IsoDay } from '../common/dates.js';
import { isoWeekday } from '../org-setup/org-setup.service.js';

/**
 * Pure rules of weekly generation (PHASE8_CONTRACT §2, unit-tested): visit frequency, recurrences, capacity order.
 */

/**
 * A customer with a visit every `everyN` days is due on `day` when it was last visited / planned at least
 * `everyN - floor(everyN / 7)` days before (one day of tolerance per week, so a weekly beat day stays weekly and a
 * fortnightly customer is skipped every other week).
 */
export function isDue(last: IsoDay | null, day: IsoDay, everyN: number): boolean {
  if (!last) return true;
  const gap = daysBetween(last, day);
  return gap >= Math.max(1, everyN - Math.floor(everyN / 7));
}

export type RecurrenceRule = {
  pattern: 'WEEKLY' | 'EVERY_N_WEEKS' | 'MONTHLY_DAY';
  weekday: number | null;
  intervalWeeks: number | null;
  dayOfMonth: number | null;
  startDate: IsoDay;
  endDate: IsoDay | null;
};

/** Days of [from, to] on which a recurrence falls. */
export function recurrenceDays(r: RecurrenceRule, from: IsoDay, to: IsoDay): IsoDay[] {
  const out: IsoDay[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (d < r.startDate || (r.endDate && d > r.endDate)) continue;
    if (r.pattern === 'MONTHLY_DAY') {
      const last = new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 0)).getUTCDate();
      if (Number(d.slice(8, 10)) === Math.min(r.dayOfMonth ?? 1, last)) out.push(d);
      continue;
    }
    if (isoWeekday(d) !== r.weekday) continue;
    if (r.pattern === 'EVERY_N_WEEKS') {
      const weeks = Math.floor(daysBetween(r.startDate, d) / 7);
      if (weeks % Math.max(1, r.intervalWeeks ?? 1) !== 0) continue;
    }
    out.push(d);
  }
  return out;
}

export type Candidate = {
  customerId: string;
  date: IsoDay;
  /** lower first: carry-forward / pending inputs, recurrences, beat sequence */
  rank: number;
  sequence: number;
  source: string;
  beatId: string | null;
  originItemId?: string | null;
  purpose?: string | null;
  priority?: string | null;
  timeFrom?: string | null;
  timeTo?: string | null;
};

export type Skip = {
  customerId: string;
  date: IsoDay;
  reason: 'CAPACITY' | 'DUPLICATE' | 'NON_WORKING' | 'NOT_DUE' | 'INACTIVE' | 'NOT_REACHABLE' | 'OUTSIDE_PERIOD';
};

/**
 * Places candidates day by day in rank / sequence order: skips non-working days, customers already planned that day
 * (unless duplicates are allowed) and everything beyond the day's capacity (existing items count).
 */
export function placeCandidates(
  candidates: readonly Candidate[],
  opts: {
    workingDays: ReadonlySet<IsoDay>;
    maxPerDay: number;
    allowDuplicates: boolean;
    existing: readonly { customerId: string; date: IsoDay }[];
  },
): { placed: Candidate[]; skipped: Skip[] } {
  const load = new Map<IsoDay, number>();
  const seen = new Set<string>();
  for (const e of opts.existing) {
    load.set(e.date, (load.get(e.date) ?? 0) + 1);
    seen.add(`${e.date}|${e.customerId}`);
  }
  const placed: Candidate[] = [];
  const skipped: Skip[] = [];
  const sorted = [...candidates].sort(
    (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || a.rank - b.rank || a.sequence - b.sequence,
  );
  for (const c of sorted) {
    const k = `${c.date}|${c.customerId}`;
    if (!opts.workingDays.has(c.date)) skipped.push({ customerId: c.customerId, date: c.date, reason: 'NON_WORKING' });
    else if (seen.has(k) && !opts.allowDuplicates)
      skipped.push({ customerId: c.customerId, date: c.date, reason: 'DUPLICATE' });
    else if ((load.get(c.date) ?? 0) >= opts.maxPerDay)
      skipped.push({ customerId: c.customerId, date: c.date, reason: 'CAPACITY' });
    else {
      placed.push(c);
      seen.add(k);
      load.set(c.date, (load.get(c.date) ?? 0) + 1);
    }
  }
  return { placed, skipped };
}
