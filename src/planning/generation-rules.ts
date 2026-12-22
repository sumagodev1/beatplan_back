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
  /** carry_forward_records row this input comes from (linked to the generated item) */
  recordId?: string | null;
  /** Phase 10 (D-13): the plannable issue this input comes from (plan_items.origin_issue_id) */
  originIssueId?: string | null;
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
    /** first day work may be placed on (today when the week has begun); carried inputs roll to it */
    start?: IsoDay;
  },
): { placed: Candidate[]; skipped: Skip[]; warnings: GenerationWarning[]; waiting: Candidate[] } {
  const load = new Map<IsoDay, number>();
  const seen = new Set<string>();
  for (const e of opts.existing) {
    load.set(e.date, (load.get(e.date) ?? 0) + 1);
    seen.add(`${e.date}|${e.customerId}`);
  }
  const placed: Candidate[] = [];
  const skipped: Skip[] = [];
  const warnings: GenerationWarning[] = [];
  const waiting: Candidate[] = [];
  // carried-forward / pending work first, never skipped (review H1)
  const carried = candidates
    .filter((c) => c.rank === 0)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || a.sequence - b.sequence);
  const working = [...opts.workingDays].sort();
  for (const c of carried) {
    const r = placeCarried(c, {
      start: opts.start ?? working[0] ?? c.date,
      workingDays: working,
      maxPerDay: opts.maxPerDay,
      allowDuplicates: opts.allowDuplicates,
      load,
      seen,
    });
    if (!r) waiting.push(c);
    else {
      placed.push({ ...c, date: r.date });
      warnings.push(...r.warnings);
    }
  }
  const sorted = [...candidates.filter((c) => c.rank !== 0)].sort(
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
  return { placed, skipped, warnings, waiting };
}

export type GenerationWarning = {
  customerId: string;
  /** the day the work was placed on */
  date: IsoDay;
  /** day it was due (carried-forward / pending input) */
  fromDate: IsoDay;
  reason: 'MOVED' | 'OVER_CAPACITY' | 'DUPLICATE';
};

/**
 * Carried-forward / pending work (rank 0, review H1) is never skipped: it goes on its own day when that day is a working
 * day of the window (≥ `start`) with room and without the same customer; otherwise on the first later working day that
 * has room and no duplicate; otherwise on the first working day ≥ its date (over capacity / duplicate → warning).
 * Earlier dates roll to `start`. Returns null when no working day is left in the window (the input keeps waiting for
 * the next week — never lost). `load` / `seen` are updated.
 */
export function placeCarried(
  c: Candidate,
  opts: {
    start: IsoDay;
    workingDays: readonly IsoDay[];
    maxPerDay: number;
    allowDuplicates: boolean;
    load: Map<IsoDay, number>;
    seen: Set<string>;
  },
): { date: IsoDay; warnings: GenerationWarning[] } | null {
  const from = c.date < opts.start ? opts.start : c.date;
  const days = opts.workingDays.filter((d) => d >= from).sort();
  if (!days.length) return null;
  const fits = (d: IsoDay) =>
    (opts.load.get(d) ?? 0) < opts.maxPerDay && (opts.allowDuplicates || !opts.seen.has(`${d}|${c.customerId}`));
  const date = days.find(fits) ?? days[0]!;
  const warnings: GenerationWarning[] = [];
  if (date !== c.date) warnings.push({ customerId: c.customerId, date, fromDate: c.date, reason: 'MOVED' });
  if ((opts.load.get(date) ?? 0) >= opts.maxPerDay)
    warnings.push({ customerId: c.customerId, date, fromDate: c.date, reason: 'OVER_CAPACITY' });
  if (!opts.allowDuplicates && opts.seen.has(`${date}|${c.customerId}`))
    warnings.push({ customerId: c.customerId, date, fromDate: c.date, reason: 'DUPLICATE' });
  opts.load.set(date, (opts.load.get(date) ?? 0) + 1);
  opts.seen.add(`${date}|${c.customerId}`);
  return { date, warnings };
}
