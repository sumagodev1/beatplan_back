/**
 * Calendar-date helpers (YYYY-MM-DD, no time zone). Subscription periods, reminders and usage days are calendar dates
 * in the organization's time zone (S04-081); they are stored as PostgreSQL DATE (UTC midnight in JS).
 */
export type IsoDay = string;

const DAY_MS = 86_400_000;

/** Today's calendar date in a time zone. */
export function todayIn(timeZone: string, at: Date = new Date()): IsoDay {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/** IsoDay → Date at UTC midnight (the value Prisma writes to a DATE column). */
export function dayToDate(day: IsoDay): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

/** DATE column value (UTC midnight) → IsoDay. */
export function dateToDay(d: Date): IsoDay {
  return d.toISOString().slice(0, 10);
}

export function addDays(day: IsoDay, n: number): IsoDay {
  return dateToDay(new Date(dayToDate(day).getTime() + n * DAY_MS));
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: IsoDay, to: IsoDay): number {
  return Math.round((dayToDate(to).getTime() - dayToDate(from).getTime()) / DAY_MS);
}

/**
 * Adds calendar months, clamping to the last day of the target month (31 Jan + 1 month = 28/29 Feb).
 */
export function addMonths(day: IsoDay, months: number): IsoDay {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + months;
  const ty = Math.floor(total / 12);
  const tm = total % 12;
  const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return dateToDay(new Date(Date.UTC(ty, tm, Math.min(d, last))));
}

/** Months per billing cycle (technical: billing cycles are a closed set, C.1 #5). */
export const CYCLE_MONTHS = { MONTHLY: 1, QUARTERLY: 3, ANNUAL: 12 } as const;
export type Cycle = keyof typeof CYCLE_MONTHS;

/** Last day (inclusive) of a period that starts on `start` and lasts one billing cycle. */
export function periodEnd(start: IsoDay, cycle: Cycle): IsoDay {
  return addDays(addMonths(start, CYCLE_MONTHS[cycle]), -1);
}

function lastDayOfMonth(y: number, m1: number): number {
  return new Date(Date.UTC(y, m1, 0)).getUTCDate();
}

/** Adds calendar months keeping the anniversary day `anchor` (1–31), clamped to the target month's last day. */
export function addMonthsAnchored(day: IsoDay, months: number, anchor: number): IsoDay {
  const [y, m] = day.split('-').map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + months;
  const ty = Math.floor(total / 12);
  const tm = total % 12;
  return dateToDay(new Date(Date.UTC(ty, tm, Math.min(anchor, lastDayOfMonth(ty, tm + 1)))));
}

/**
 * Anniversary day of a subscription period [start, end] (F10 / F11 / C-M2): the day of month the next period starts
 * on. A period that ends just before a clamped month end (31 Jan → 28 Feb) keeps the original day (31), so monthly
 * renewals go 31 Jan → 28 Feb → 31 Mar → 30 Apr … instead of drifting to the 28th.
 */
export function anniversaryDay(start: IsoDay, end: IsoDay): number {
  const next = addDays(end, 1);
  const [y, m, d] = next.split('-').map(Number) as [number, number, number];
  return d === lastDayOfMonth(y, m) ? Math.max(d, Number(start.slice(8, 10))) : d;
}

/** Last day of the period that starts on `start` and keeps anniversary day `anchor`. */
export function periodEndAnchored(start: IsoDay, cycle: Cycle, anchor: number): IsoDay {
  return addDays(addMonthsAnchored(start, CYCLE_MONTHS[cycle], anchor), -1);
}

/**
 * Next billing period after [start, end] (renewal of an ACTIVE / TRIAL subscription): always starts on end + 1
 * (continuous service, grace days are not free) and keeps the anniversary day; rolls forward period by period until
 * the period contains `asOf` (a renewal that is processed late never leaves a gap).
 */
export function nextPeriod(start: IsoDay, end: IsoDay, cycle: Cycle, asOf: IsoDay): { start: IsoDay; end: IsoDay } {
  const anchor = anniversaryDay(start, end);
  let s = addDays(end, 1);
  let e = periodEndAnchored(s, cycle, anchor);
  for (let i = 0; e < asOf && i < 1200; i++) {
    s = addDays(e, 1);
    e = periodEndAnchored(s, cycle, anchor);
  }
  return { start: s, end: e };
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The instant local midnight starts `day` in `timeZone` (DST-safe to the minute). */
export function startOfDayIn(day: IsoDay, timeZone: string): Date {
  return localTimeIn(day, '00:00', timeZone);
}

const zoneFormats = new Map<string, Intl.DateTimeFormat>();
function zoneFormat(timeZone: string): Intl.DateTimeFormat {
  let f = zoneFormats.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    zoneFormats.set(timeZone, f);
  }
  return f;
}

/** Offset (ms, local − UTC) of `timeZone` at the instant `at`. */
function zoneOffset(at: number, timeZone: string): number {
  const p = zoneFormat(timeZone).formatToParts(new Date(at));
  const g = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0);
  return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - at;
}

/**
 * The instant of the local wall-clock time `hhmm` on `day` in `timeZone`, using the zone offset at that instant (two
 * passes, so DST days are right: 09:00 on a spring-forward day is 09:00 local, not 08:00 / 10:00). A time inside the
 * spring-forward gap (does not exist locally) resolves to an instant one hour away from it.
 */
export function localTimeIn(day: IsoDay, hhmm: string, timeZone: string): Date {
  const wall = dayToDate(day).getTime() + (Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))) * 60_000;
  const first = wall - zoneOffset(wall, timeZone);
  return new Date(wall - zoneOffset(first, timeZone));
}

/** Local calendar day and HH:MM of an instant in a time zone. */
export function localPartsIn(at: Date, timeZone: string): { day: IsoDay; hhmm: string } {
  const p = zoneFormat(timeZone).formatToParts(at);
  const g = (k: string) => p.find((x) => x.type === k)?.value ?? '00';
  return { day: `${g('year')}-${g('month')}-${g('day')}`, hhmm: `${g('hour')}:${g('minute')}` };
}
