import { addDays, addMonths, daysBetween, type IsoDay } from '../common/dates.js';
import { isoWeekday } from '../org-setup/org-setup.service.js';

/** Planning period granularity (technical, PHASE8_CONTRACT §1). */
export type PeriodKind = 'MONTH' | 'WEEK' | 'DAY';

/** First day of the week containing `day` for an organization whose week starts on ISO weekday `weekStart` (1 = Mon). */
export function weekStartOf(day: IsoDay, weekStart: number): IsoDay {
  const offset = (isoWeekday(day) - weekStart + 7) % 7;
  return addDays(day, -offset);
}

export function monthStartOf(day: IsoDay): IsoDay {
  return `${day.slice(0, 7)}-01`;
}

/** [start, end] of the period of `kind` containing `day`. */
export function periodBounds(kind: PeriodKind, day: IsoDay, weekStart: number): { start: IsoDay; end: IsoDay } {
  if (kind === 'DAY') return { start: day, end: day };
  if (kind === 'WEEK') {
    const start = weekStartOf(day, weekStart);
    return { start, end: addDays(start, 6) };
  }
  const start = monthStartOf(day);
  return { start, end: addDays(addMonths(start, 1), -1) };
}

/** ISO-8601 week number / year of a day. */
export function isoWeek(day: IsoDay): { year: number; week: number } {
  // Thursday of the ISO week decides the year
  const thursday = addDays(day, 4 - isoWeekday(day));
  const year = Number(thursday.slice(0, 4));
  const week = Math.floor(daysBetween(`${year}-01-01`, thursday) / 7) + 1;
  return { year, week };
}

/** Display key of a period: 2026-12, 2026-W51 (ISO week of its first day), 2026-12-17. */
export function periodLabel(kind: PeriodKind, start: IsoDay): string {
  if (kind === 'DAY') return start;
  if (kind === 'MONTH') return start.slice(0, 7);
  const w = isoWeek(start);
  return `${w.year}-W${String(w.week).padStart(2, '0')}`;
}

/**
 * Human title of a plan for approval inboxes (simulator B2 / B5): "<owner> · <period label>" (ISO week / month / day
 * code, locale-neutral); node plans without an owner start at the period label. Dates are not in the title: the
 * request snapshot carries `periodStart` / `periodEnd` / `periodLabel` so clients format them in the org locale.
 */
export function planDisplayTitle(ownerName: string | null, kind: PeriodKind, start: IsoDay): string {
  const period = periodLabel(kind, start);
  return ownerName ? `${ownerName} · ${period}` : period;
}

/** Every day of [from, to] (inclusive). */
export function eachDay(from: IsoDay, to: IsoDay): IsoDay[] {
  const out: IsoDay[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Minutes since midnight of an HH:MM time. */
export const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Current wall-clock HH:MM in a time zone. */
export function nowHhMm(timeZone: string, at: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
    at,
  );
}

/**
 * Daily plans lock at the organization's planning lock time on their day (org settings `planning.lockTime`), and every
 * past day is locked. Weekly / monthly plans lock once their period has ended.
 */
export function timeLocked(
  kind: PeriodKind,
  periodEnd: IsoDay,
  periodStart: IsoDay,
  today: IsoDay,
  nowTime: string,
  lockTime: string,
): boolean {
  if (periodEnd < today) return true;
  if (kind !== 'DAY') return false;
  return periodStart === today && minutesOf(nowTime) >= minutesOf(lockTime);
}

export type ItemCheckInput = {
  id?: string;
  itemType: 'VISIT' | 'COMMITMENT' | 'ACTIVITY';
  customerId?: string | null;
  date?: IsoDay | null;
  endDate?: IsoDay | null;
  timeFrom?: string | null;
  timeTo?: string | null;
  metricCode?: string | null;
  value?: number | null;
  title?: string | null;
};

export type ItemIssue = { path: string; code: string; params?: Record<string, unknown> };

/**
 * Shape rules of plan items against their plan (pure): a VISIT has a customer and a day inside the period; a
 * COMMITMENT (monthly plans) has a target type + value; an ACTIVITY has a title; time windows run forward.
 */
export function itemShapeIssues(
  items: readonly ItemCheckInput[],
  plan: { kind: PeriodKind; start: IsoDay; end: IsoDay },
  pathOf: (i: number) => string,
): ItemIssue[] {
  const out: ItemIssue[] = [];
  items.forEach((it, i) => {
    const p = pathOf(i);
    if (it.itemType === 'VISIT') {
      if (!it.customerId) out.push({ path: `${p}.customerId`, code: 'REQUIRED' });
      if (!it.date) out.push({ path: `${p}.date`, code: 'REQUIRED' });
    }
    if (it.itemType === 'COMMITMENT') {
      if (!it.metricCode) out.push({ path: `${p}.metricCode`, code: 'REQUIRED' });
      if (it.value == null) out.push({ path: `${p}.value`, code: 'REQUIRED' });
    }
    if (it.itemType === 'ACTIVITY' && !it.title) out.push({ path: `${p}.title`, code: 'REQUIRED' });
    if (it.date && (it.date < plan.start || it.date > plan.end))
      out.push({ path: `${p}.date`, code: 'OUTSIDE_PERIOD', params: { start: plan.start, end: plan.end } });
    if (it.endDate && (it.endDate < (it.date ?? plan.start) || it.endDate > plan.end))
      out.push({ path: `${p}.endDate`, code: 'OUTSIDE_PERIOD', params: { start: plan.start, end: plan.end } });
    if (it.timeFrom && it.timeTo && minutesOf(it.timeTo) <= minutesOf(it.timeFrom))
      out.push({ path: `${p}.timeTo`, code: 'BEFORE_START' });
  });
  return out;
}

export type DayLoad = { date: IsoDay; customerId: string; userId: string | null };

/**
 * Capacity + duplicate rules over the full resulting set of VISIT items of a plan (pure): per (user, day) at most
 * `maxPerDay` visits; one customer at most once a day per user unless `allowDuplicates`. With `before` (the set before
 * an edit) only what the edit made worse is an issue: a day over the limit that did not grow, or a duplicate that was
 * there already (work handed over is never refused, so a plan may hold both), does not block other edits.
 */
export function loadIssues(
  visits: readonly DayLoad[],
  rules: { maxPerDay: number; allowDuplicates: boolean },
  before: readonly DayLoad[] = [],
): { capacity: { userId: string | null; date: IsoDay; planned: number; max: number }[]; duplicates: DayLoad[] } {
  const dayKey = (v: DayLoad) => `${v.userId ?? ''}|${v.date}`;
  const visitKey = (v: DayLoad) => `${dayKey(v)}|${v.customerId}`;
  const count = (list: readonly DayLoad[], key: (v: DayLoad) => string) => {
    const m = new Map<string, number>();
    for (const v of list) m.set(key(v), (m.get(key(v)) ?? 0) + 1);
    return m;
  };
  // the first visit of a customer on a day is none, nor are those that were there already
  const had = count(before, visitKey);
  const seen = new Map<string, number>();
  const duplicates = visits.filter((v) => {
    const n = (seen.get(visitKey(v)) ?? 0) + 1;
    seen.set(visitKey(v), n);
    return n > Math.max(had.get(visitKey(v)) ?? 0, 1);
  });
  const hadPerDay = count(before, dayKey);
  const capacity = [...count(visits, dayKey).entries()]
    .filter(([k, n]) => n > rules.maxPerDay && n > (hadPerDay.get(k) ?? 0))
    .map(([k, n]) => {
      const [u, d] = k.split('|') as [string, string];
      return { userId: u || null, date: d, planned: n, max: rules.maxPerDay };
    });
  return { capacity, duplicates: rules.allowDuplicates ? [] : duplicates };
}
