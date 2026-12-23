/**
 * Attendance rules (PHASE9_CONTRACT §3.2) as pure functions: status computation, clock-skew correction, geofence
 * check, local shift times. Every number comes from policy / calendar data passed in by the service.
 */
import { addDays, dateToDay, localTimeIn, type IsoDay } from '../common/dates.js';
import { distanceM, pointInGeometry, type AreaGeometry } from '../geo/geo.js';

export const STATUS_KINDS = [
  'PRESENT',
  'ABSENT',
  'LATE',
  'EARLY_EXIT',
  'HALF_DAY',
  'LEAVE',
  'WEEKLY_OFF',
  'HOLIDAY',
  'ON_DUTY',
] as const;
export type StatusKind = (typeof STATUS_KINDS)[number];
export const isStatusKind = (k: unknown): k is StatusKind => STATUS_KINDS.includes(k as StatusKind);

export type DayFacts = {
  /** non-working kind of the day (calendar / approved leave), null = working day */
  nonWorking: 'HOLIDAY' | 'WEEKLY_OFF' | 'LEAVE' | null;
  checkInAt: Date | null;
  checkOutAt: Date | null;
  expectedStart: Date | null;
  expectedEnd: Date | null;
  graceMinutes: number;
  breakMinutes: number;
  halfDayMinHours: number;
  fullDayMinHours: number;
  /** status kind of a normal day of the work type (FIELD → ON_DUTY), null = PRESENT */
  workTypeKind: StatusKind | null;
  /** the day is over (day close): no check-in on a working day → ABSENT */
  closed: boolean;
};

export type DayStatus = {
  primary: StatusKind | null;
  kinds: StatusKind[];
  lateMinutes: number | null;
  earlyExitMinutes: number | null;
  workedMinutes: number | null;
};

const mins = (ms: number) => Math.floor(ms / 60_000);

/** Status of one employee day (server side only; the phone never computes it). */
export function computeStatus(f: DayFacts): DayStatus {
  if (!f.checkInAt) {
    if (f.nonWorking)
      return {
        primary: f.nonWorking,
        kinds: [f.nonWorking],
        lateMinutes: null,
        earlyExitMinutes: null,
        workedMinutes: null,
      };
    return f.closed
      ? { primary: 'ABSENT', kinds: ['ABSENT'], lateMinutes: null, earlyExitMinutes: null, workedMinutes: 0 }
      : { primary: null, kinds: [], lateMinutes: null, earlyExitMinutes: null, workedMinutes: null };
  }
  const kinds: StatusKind[] = [];
  let late: number | null = null;
  if (f.expectedStart) {
    late = Math.max(0, mins(f.checkInAt.getTime() - f.expectedStart.getTime()) - f.graceMinutes);
    if (late > 0) kinds.push('LATE');
  }
  let early: number | null = null;
  let worked: number | null = null;
  if (f.checkOutAt) {
    worked = Math.max(0, mins(f.checkOutAt.getTime() - f.checkInAt.getTime()) - f.breakMinutes);
    if (f.expectedEnd) {
      early = Math.max(0, mins(f.expectedEnd.getTime() - f.checkOutAt.getTime()) - f.graceMinutes);
      if (early > 0) kinds.push('EARLY_EXIT');
    }
    if (f.halfDayMinHours > 0 && worked < f.halfDayMinHours * 60) kinds.unshift('ABSENT');
    else if (f.fullDayMinHours > 0 && worked < f.fullDayMinHours * 60) kinds.unshift('HALF_DAY');
  }
  const base: StatusKind = f.workTypeKind ?? 'PRESENT';
  const primary = (['ABSENT', 'HALF_DAY', 'LATE', 'EARLY_EXIT'] as const).find((k) => kinds.includes(k)) ?? base;
  if (!kinds.includes(primary)) kinds.unshift(primary);
  return { primary, kinds, lateMinutes: late, earlyExitMinutes: early, workedMinutes: worked };
}

/**
 * Recorded time of a phone event (§3.2 offline / clock skew). With the batch's skew: clientTime − skew bounded to
 * [previous event, server now]; |skew| over the tolerance → server time + CLOCK_SKEW. Without it: server time for
 * online operations; client time (bounded) for late offline ones.
 */
export function recordedTime(o: {
  clientTime: Date;
  now: Date;
  skewMs: number | null;
  toleranceMin: number;
  offlineThresholdMs: number;
  previous: Date | null;
}): { at: Date; flags: string[] } {
  const flags: string[] = [];
  const clamp = (t: number) => new Date(Math.min(o.now.getTime(), Math.max(o.previous?.getTime() ?? -Infinity, t)));
  if (o.skewMs !== null) {
    if (Math.abs(o.skewMs) > o.toleranceMin * 60_000) return { at: o.now, flags: ['CLOCK_SKEW'] };
    const at = clamp(o.clientTime.getTime() - o.skewMs);
    if (o.now.getTime() - at.getTime() > o.offlineThresholdMs) flags.push('OFFLINE');
    return { at, flags };
  }
  if (o.now.getTime() - o.clientTime.getTime() <= o.offlineThresholdMs) return { at: o.now, flags };
  // SEC9-L3: no deviceTime → the backdated time cannot be checked against the phone clock: reviewable flag
  return { at: clamp(o.clientTime.getTime()), flags: ['OFFLINE', 'NO_DEVICE_TIME'] };
}

export type GeofenceAnchor = {
  kind: 'OFFICE' | 'FIRST_CUSTOMER';
  name: string;
  geofenceId: string | null;
  customerId: string | null;
  lat: number;
  lng: number;
  radiusM: number;
  geometry?: AreaGeometry | null;
};
export type GeofenceResult = {
  result: 'INSIDE' | 'OUTSIDE' | 'NO_ANCHOR' | 'NO_FIX' | 'SKIPPED';
  anchor: 'OFFICE' | 'FIRST_CUSTOMER' | null;
  geofenceId: string | null;
  customerId: string | null;
  distanceM: number | null;
  radiusM: number | null;
};

/** Inside any anchor (circle radius or polygon) → INSIDE; else OUTSIDE with the nearest anchor. */
export function geofenceCheck(
  point: { lat: number; lng: number } | null,
  anchors: readonly GeofenceAnchor[],
  anchorKind: 'OFFICE' | 'FIRST_CUSTOMER',
): GeofenceResult {
  const none = { anchor: anchorKind, geofenceId: null, customerId: null, distanceM: null, radiusM: null };
  if (!anchors.length) return { result: 'NO_ANCHOR', ...none };
  if (!point) return { result: 'NO_FIX', ...none };
  let best: { a: GeofenceAnchor; d: number; inside: boolean } | null = null;
  for (const a of anchors) {
    const d = Math.round(distanceM(point.lat, point.lng, a.lat, a.lng));
    const inside = a.geometry ? pointInGeometry(point.lat, point.lng, a.geometry) : d <= a.radiusM;
    if (!best || (inside && !best.inside) || (inside === best.inside && d < best.d)) best = { a, d, inside };
  }
  const b = best!;
  return {
    result: b.inside ? 'INSIDE' : 'OUTSIDE',
    anchor: anchorKind,
    geofenceId: b.a.geofenceId,
    customerId: b.a.customerId,
    distanceM: b.d,
    radiusM: b.a.radiusM,
  };
}

const hm = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/**
 * Expected start / end instants of a shift on `day` in the organization's time zone (overnight end → next day). Each
 * wall-clock time is converted with the zone offset at that instant (DST-correct).
 */
export function shiftWindow(day: IsoDay, start: string, end: string, tz: string): { start: Date; end: Date } {
  const endDay = hm(end) <= hm(start) ? addDays(day, 1) : day;
  return { start: localTimeIn(day, start, tz), end: localTimeIn(endDay, end, tz) };
}

/** Whether a shift ends on the next calendar day (end ≤ start). */
export const isOvernight = (start: string, end: string) => hm(end) <= hm(start);

/** The instant of a local clock time on `day` (organization time zone, DST-correct). */
export function localInstant(day: IsoDay, hhmm: string, tz: string): Date {
  return localTimeIn(day, hhmm, tz);
}

/** A day an approved correction created or changed (no start-field-work step can ever be recorded for it). */
export const correctedDay = (d: { source?: string | null; flags?: readonly string[] | null }) =>
  d.source === 'CORRECTION' || !!d.flags?.includes('CORRECTED');

/**
 * Review M2: when a day's field-work window opens. Without the start-field-work step: at check-in. With it: at
 * max(check-in, start) — a corrected check-in can be later than the start. Without a start: a day still open (also
 * one that crossed midnight) stays closed until the person taps Start field work; a past day already checked out or a
 * corrected day falls back to its check-in, because the step can no longer be recorded for it (the policy may also
 * have been switched on after that day).
 */
export function fieldWorkOpenedAt(
  d: {
    date: Date;
    checkInAt: Date | null;
    checkOutAt?: Date | null;
    fieldWorkStartedAt: Date | null;
    source?: string | null;
    flags?: readonly string[] | null;
  },
  step: boolean,
  today: IsoDay,
): Date | null {
  if (!d.checkInAt) return null;
  if (!step) return d.checkInAt;
  if (d.fieldWorkStartedAt) return d.fieldWorkStartedAt > d.checkInAt ? d.fieldWorkStartedAt : d.checkInAt;
  return (dateToDay(d.date) < today && !!d.checkOutAt) || correctedDay(d) ? d.checkInAt : null;
}
