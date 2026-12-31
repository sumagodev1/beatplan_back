import { createHash } from 'node:crypto';
import { addDays, addMonths, localPartsIn, type IsoDay } from '../common/dates.js';
import { TRACKING_MODES } from '../contracts/tracking.js';

export type TrackingMode = (typeof TRACKING_MODES)[number];
/** Effective `gps.*` policy of one employee (PHASE9_CONTRACT §5). */
export type TrackPolicy = {
  mode: TrackingMode;
  periodicMinutes: number;
  liveSeconds: number;
  accuracyThresholdM: number;
  trackingDays: string;
  trackingStart: string;
  trackingEnd: string;
  workWindowOnly: boolean;
  mockLocationAction: 'BLOCK' | 'FLAG';
  offlineAlertMinutes: number;
  maxSpeedKmh: number;
  stopRadiusM: number;
  stopMinMinutes: number;
  rawRetentionDays: number;
  summaryRetentionMonths: number;
  /** Phase 10 (§7.4): attendance.startFieldWorkStep — the work window opens at FIELD_WORK_STARTED, not at check-in */
  fieldWorkStep: boolean;
};

const n = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const b = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
const t = (v: unknown, d: string) => (typeof v === 'string' && /^\d{2}:\d{2}$/.test(v) ? v : d);
const s = <T extends string>(v: unknown, opts: readonly T[], d: T): T => (opts.includes(v as T) ? (v as T) : d);

export function trackPolicyOf(effective: Record<string, unknown>): TrackPolicy {
  const g = (effective.gps ?? {}) as Record<string, unknown>;
  const a = (effective.attendance ?? {}) as Record<string, unknown>;
  return {
    fieldWorkStep: b(a.startFieldWorkStep, false),
    mode: s(g.mode, TRACKING_MODES, 'PERIODIC'),
    periodicMinutes: n(g.periodicMinutes, 15),
    liveSeconds: n(g.liveSeconds, 60),
    accuracyThresholdM: n(g.accuracyThresholdM, 50),
    trackingDays: typeof g.trackingDays === 'string' ? g.trackingDays : 'WORK_DAYS',
    trackingStart: t(g.trackingStart, '09:00'),
    trackingEnd: t(g.trackingEnd, '19:00'),
    workWindowOnly: b(g.workWindowOnly, true),
    mockLocationAction: s(g.mockLocationAction, ['BLOCK', 'FLAG'] as const, 'FLAG'),
    offlineAlertMinutes: n(g.offlineAlertMinutes, 30),
    maxSpeedKmh: n(g.maxSpeedKmh, 150),
    stopRadiusM: n(g.stopRadiusM, 100),
    stopMinMinutes: n(g.stopMinMinutes, 5),
    rawRetentionDays: n(g.rawRetentionDays, 90),
    summaryRetentionMonths: n(g.summaryRetentionMonths, 13),
  };
}

/**
 * Policy hash for consent (A2.5): the parts of the tracking policy the employee is told about. A change of any of them
 * requires a new acceptance. 16 hex chars of SHA-256 over a fixed key order.
 */
export function policyHash(p: TrackPolicy): string {
  const parts = [
    p.mode,
    p.periodicMinutes,
    p.liveSeconds,
    p.trackingDays,
    p.trackingStart,
    p.trackingEnd,
    p.workWindowOnly,
    p.mockLocationAction,
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

/** ISO weekday 1 (Mon) … 7 (Sun). */
export const isoDow = (day: IsoDay) => new Date(`${day}T00:00:00Z`).getUTCDay() || 7;

/** Is `day` a tracking day? WORK_DAYS follows the employee's calendar (weekly offs, holidays). */
export function isTrackingDay(trackingDays: string, day: IsoDay, nonWorking: boolean): boolean {
  const d = isoDow(day);
  switch (trackingDays) {
    case 'ALL_DAYS':
      return true;
    case 'MON_FRI':
      return d <= 5;
    case 'MON_SAT':
      return d <= 6;
    default:
      return !nonWorking;
  }
}

/** HH:MM inside [start, end] (an overnight window when start > end). */
export function inHours(hhmm: string, start: string, end: string): boolean {
  return start <= end ? hhmm >= start && hhmm <= end : hhmm >= start || hhmm <= end;
}

/** An attendance day that is or was open at a moment: its date, its interval and when it closes by itself at the latest. */
export type OpenShift = {
  from: number;
  to: number;
  day: IsoDay;
  closesAt: number;
  checkIn: number;
  /** the date on which the check-in itself was made: a night shift can be checked in after midnight for the day before */
  checkInDay: IsoDay;
  expectedEnd: number | null;
};
export type TrackMoment = { t: number; day: IsoDay; hhmm: string };
/**
 * `reason` null = it counts. `date` = the date that decided, `trackingDay` = whether that date is a tracking day,
 * `closesAt` = when the attendance day that was looked at closes by itself (null: none is open at that moment).
 */
export type TrackVerdict = {
  reason: 'NOT_TRACKING_DAY' | 'OUTSIDE_HOURS' | 'NOT_CHECKED_IN' | null;
  date: IsoDay;
  trackingDay: boolean;
  closesAt: number | null;
};

/**
 * Does a position of this moment count, and which date decided it (P11-B182)? The one rule for the uploads and for what
 * the phone is told. A shift counts as one day:
 *  - tracking hours over midnight: the date on which the hours began decides, also after midnight;
 *  - no hours: the date of the open attendance day, until that day closes by itself; afterwards the calendar date;
 *  - hours inside one day: the calendar date.
 * A calendar date that is itself no tracking day takes positions only of a shift that began before it and is still open
 * (never past its automatic closing): a check-in on the day off itself opens nothing, unless it is the late check-in of
 * a shift that has not ended yet. The date of the row alone proves nothing (a check-in may be dated the day before), so
 * the check-in is compared with that date, not with the date of the position: two days off can follow each other.
 *
 * NOT_TRACKING_DAY always speaks of the calendar date: phones up to build 10 hold it for the whole of that date. A
 * shift of a day off that runs into a tracking day is therefore OUTSIDE_HOURS with `trackingDay` false.
 */
export async function trackVerdict(
  p: Pick<TrackPolicy, 'workWindowOnly' | 'trackingStart' | 'trackingEnd'>,
  at: TrackMoment,
  shifts: readonly OpenShift[],
  isDay: (day: IsoDay) => Promise<boolean>,
): Promise<TrackVerdict> {
  const { t, day, hhmm } = at;
  const inside = !p.workWindowOnly || inHours(hhmm, p.trackingStart, p.trackingEnd);
  // hours over midnight, in their second half: they began the evening before
  const second = p.workWindowOnly && inside && p.trackingStart > p.trackingEnd && hhmm < p.trackingStart;
  const off = async (date: IsoDay, closesAt: number | null = null): Promise<TrackVerdict> => ({
    reason: date !== day && (await isDay(day)) ? 'OUTSIDE_HOURS' : 'NOT_TRACKING_DAY',
    date,
    trackingDay: false,
    closesAt,
  });
  const judge = async (s: OpenShift): Promise<TrackVerdict> => {
    const before = s.checkInDay === s.day || (s.expectedEnd !== null && s.checkIn <= s.expectedEnd);
    const open = s.day < day && before && t <= s.closesAt;
    const date = second ? addDays(day, -1) : !p.workWindowOnly && open ? s.day : day;
    if (!(await isDay(date))) return off(date, s.closesAt);
    if (date === day || (open && s.day <= date) || (await isDay(day)))
      return { reason: null, date, trackingDay: true, closesAt: s.closesAt };
    return off(day, s.closesAt);
  };
  let last: TrackVerdict | null = null;
  if (inside)
    for (const s of shifts) {
      if (s.from > t || s.to < t) continue;
      last = await judge(s);
      if (!last.reason) return last;
    }
  if (last) return last;
  return (await isDay(day))
    ? { reason: inside ? 'NOT_CHECKED_IN' : 'OUTSIDE_HOURS', date: day, trackingDay: true, closesAt: null }
    : off(day);
}

/** Triggers CHECKIN_ONLY accepts. */
export const CHECKIN_ONLY_TRIGGERS = new Set(['CHECK_IN', 'CHECK_OUT', 'VISIT']);

/** How often the phone uploads its buffered samples. */
export function uploadEveryMinutes(p: TrackPolicy): number {
  if (p.mode === 'LIVE') return 1;
  if (p.mode === 'CHECKIN_ONLY' || p.mode === 'DISABLED') return 15;
  return Math.max(1, Math.min(15, p.periodicMinutes));
}

/** Seconds between expected samples (for LIVE / STALE status). */
export const expectedIntervalSec = (p: TrackPolicy) =>
  p.mode === 'LIVE' ? p.liveSeconds : p.mode === 'PERIODIC' || p.mode === 'GEOFENCE' ? p.periodicMinutes * 60 : 3600;

/** Local HH:MM and day of an instant in a time zone. */
export const localParts = localPartsIn;

/**
 * Stale-consent check (§5.1 / §11.5). The disclosure version is compared only when the platform has a current version;
 * with none (null = "any version") the phone may send the version it showed (any non-empty string) and only the
 * policy hash must match.
 */
export function consentIssues(
  state: { disclosureVersion: string | null; policyHash: string },
  input: { disclosureVersion: string; policyHash: string },
): { path: string; code: 'STALE_VERSION'; params: { current: string } }[] {
  const issues: { path: string; code: 'STALE_VERSION'; params: { current: string } }[] = [];
  if (state.disclosureVersion !== null && input.disclosureVersion !== state.disclosureVersion)
    issues.push({ path: 'disclosureVersion', code: 'STALE_VERSION', params: { current: state.disclosureVersion } });
  if (input.policyHash !== state.policyHash)
    issues.push({ path: 'policyHash', code: 'STALE_VERSION', params: { current: state.policyHash } });
  return issues;
}

export type RetentionCuts = { rawFrom: IsoDay; summaryFrom: IsoDay };
/**
 * What the retention job keeps on `day` (§5.3), the one place for both cuts: raw positions of the days from `rawFrom`
 * (it deletes the days before `day - gps.rawRetentionDays`), daily summaries from `summaryFrom`. The KPI facts use the
 * same cuts (PHASE11_CONTRACT §2.6), so a day is never treated as deleted while its positions are still there.
 */
export function retentionCuts(
  day: IsoDay,
  p: Pick<TrackPolicy, 'rawRetentionDays' | 'summaryRetentionMonths'>,
): RetentionCuts {
  // at the end of a month the last day of a shorter one (31 March − 13 months = 28 February), as PostgreSQL's
  // date − interval: never days later (P11-C62 review)
  return { rawFrom: addDays(day, -p.rawRetentionDays), summaryFrom: addMonths(day, -p.summaryRetentionMonths) };
}
