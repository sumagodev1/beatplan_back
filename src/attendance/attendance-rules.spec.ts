import { describe, expect, it } from 'vitest';
import {
  computeStatus,
  geofenceCheck,
  recordedTime,
  shiftWindow,
  type DayFacts,
  fieldWorkOpenedAt,
} from './attendance-rules.js';

const T = (hhmm: string, day = '2027-01-12') => new Date(`${day}T${hhmm}:00+05:30`);
const base: DayFacts = {
  nonWorking: null,
  checkInAt: null,
  checkOutAt: null,
  expectedStart: T('09:30'),
  expectedEnd: T('18:30'),
  graceMinutes: 15,
  breakMinutes: 0,
  halfDayMinHours: 4,
  fullDayMinHours: 8,
  workTypeKind: null,
  closed: false,
};

describe('computeStatus (§3.2)', () => {
  it.each([
    ['on time full day', { checkInAt: T('09:40'), checkOutAt: T('18:40') }, 'PRESENT', ['PRESENT'], 0, 540],
    ['late', { checkInAt: T('10:00'), checkOutAt: T('18:45') }, 'LATE', ['LATE'], 15, 525],
    ['early exit', { checkInAt: T('09:30'), checkOutAt: T('18:00') }, 'EARLY_EXIT', ['EARLY_EXIT'], 0, 510],
    ['half day', { checkInAt: T('09:30'), checkOutAt: T('15:30') }, 'HALF_DAY', ['HALF_DAY', 'EARLY_EXIT'], 0, 360],
    [
      'absent after short day',
      { checkInAt: T('09:30'), checkOutAt: T('11:00') },
      'ABSENT',
      ['ABSENT', 'EARLY_EXIT'],
      0,
      90,
    ],
    [
      'late + early',
      { checkInAt: T('11:00'), checkOutAt: T('17:00') },
      'HALF_DAY',
      ['HALF_DAY', 'LATE', 'EARLY_EXIT'],
      75,
      360,
    ],
  ])('%s', (_n, f, primary, kinds, late, worked) => {
    const s = computeStatus({ ...base, ...f });
    expect(s.primary).toBe(primary);
    expect(s.kinds).toEqual(kinds);
    expect(s.lateMinutes).toBe(late);
    expect(s.workedMinutes).toBe(worked);
  });
  it('breaks subtract from worked minutes', () => {
    const s = computeStatus({ ...base, checkInAt: T('09:30'), checkOutAt: T('18:30'), breakMinutes: 90 });
    expect(s.workedMinutes).toBe(450);
    expect(s.primary).toBe('HALF_DAY');
  });
  it('work type kind replaces PRESENT; 0 thresholds disable', () => {
    const s = computeStatus({
      ...base,
      checkInAt: T('09:30'),
      checkOutAt: T('12:00'),
      halfDayMinHours: 0,
      fullDayMinHours: 0,
      workTypeKind: 'ON_DUTY',
      expectedEnd: null,
    });
    expect(s).toMatchObject({ primary: 'ON_DUTY', kinds: ['ON_DUTY'] });
  });
  it('no check-in: non-working kind, ABSENT only when closed', () => {
    expect(computeStatus({ ...base, nonWorking: 'HOLIDAY' }).primary).toBe('HOLIDAY');
    expect(computeStatus(base).primary).toBeNull();
    expect(computeStatus({ ...base, closed: true }).primary).toBe('ABSENT');
  });
  it('overnight shift window ends the next day', () => {
    const w = shiftWindow('2027-01-12', '22:00', '06:00', 'Asia/Kolkata');
    expect(w.start.toISOString()).toBe('2027-01-12T16:30:00.000Z');
    expect(w.end.toISOString()).toBe('2027-01-13T00:30:00.000Z');
    const s = computeStatus({
      ...base,
      expectedStart: w.start,
      expectedEnd: w.end,
      checkInAt: T('22:05'),
      checkOutAt: T('06:10', '2027-01-13'),
    });
    expect(s.primary).toBe('PRESENT');
    expect(s.workedMinutes).toBe(485);
  });
  it('shift window is DST-correct outside IST (review M11)', () => {
    // New York spring-forward day: 09:00–18:00 EDT = 13:00–22:00 UTC (not 14:00 / 23:00)
    const ny = shiftWindow('2027-03-14', '09:00', '18:00', 'America/New_York');
    expect(ny.start.toISOString()).toBe('2027-03-14T13:00:00.000Z');
    expect(ny.end.toISOString()).toBe('2027-03-14T22:00:00.000Z');
    // London fall-back day: 09:00 GMT = 09:00 UTC (BST ended at 02:00)
    const ldn = shiftWindow('2027-10-31', '09:00', '17:30', 'Europe/London');
    expect(ldn.start.toISOString()).toBe('2027-10-31T09:00:00.000Z');
    // an overnight shift spanning the London spring-forward night is 7 h long, not 8
    const night = shiftWindow('2027-03-27', '22:00', '06:00', 'Europe/London');
    expect((night.end.getTime() - night.start.getTime()) / 3_600_000).toBe(7);
    // late minutes on the DST day: check-in 09:20 local, grace 15 → 5 late
    const st = computeStatus({
      ...base,
      expectedStart: ny.start,
      expectedEnd: ny.end,
      checkInAt: new Date('2027-03-14T13:20:00Z'),
      checkOutAt: null,
    });
    expect(st.lateMinutes).toBe(5);
  });
});

describe('recordedTime (clock skew, §3.2)', () => {
  const now = new Date('2027-01-12T12:00:00Z');
  const o = { now, toleranceMin: 10, offlineThresholdMs: 300_000, previous: null };
  it('online without deviceTime → server time', () => {
    expect(recordedTime({ ...o, clientTime: new Date('2027-01-12T11:59:00Z'), skewMs: null }).at).toEqual(now);
  });
  it('offline without deviceTime → client time, OFFLINE + NO_DEVICE_TIME (SEC9-L3)', () => {
    const r = recordedTime({ ...o, clientTime: new Date('2027-01-12T09:00:00Z'), skewMs: null });
    expect(r.at.toISOString()).toBe('2027-01-12T09:00:00.000Z');
    expect(r.flags).toEqual(['OFFLINE', 'NO_DEVICE_TIME']);
  });
  it('skew within tolerance corrects the client time', () => {
    const r = recordedTime({ ...o, clientTime: new Date('2027-01-12T09:05:00Z'), skewMs: 300_000 });
    expect(r.at.toISOString()).toBe('2027-01-12T09:00:00.000Z');
  });
  it('skew beyond tolerance → server time + CLOCK_SKEW', () => {
    expect(recordedTime({ ...o, clientTime: new Date('2027-01-12T09:00:00Z'), skewMs: 3_600_000 })).toEqual({
      at: now,
      flags: ['CLOCK_SKEW'],
    });
  });
  it('bounded to [previous, now]', () => {
    const r = recordedTime({
      ...o,
      previous: new Date('2027-01-12T10:00:00Z'),
      clientTime: new Date('2027-01-12T09:00:00Z'),
      skewMs: 0,
    });
    expect(r.at.toISOString()).toBe('2027-01-12T10:00:00.000Z');
    expect(recordedTime({ ...o, clientTime: new Date('2027-01-12T13:00:00Z'), skewMs: 0 }).at).toEqual(now);
  });
});

describe('geofenceCheck', () => {
  const a = {
    kind: 'OFFICE' as const,
    name: 'HQ',
    geofenceId: 'g',
    customerId: null,
    lat: 19.9975,
    lng: 73.7898,
    radiusM: 200,
  };
  it('inside / outside / no anchor / no fix', () => {
    expect(geofenceCheck({ lat: 19.998, lng: 73.79 }, [a], 'OFFICE').result).toBe('INSIDE');
    const out = geofenceCheck({ lat: 20.01, lng: 73.79 }, [a], 'OFFICE');
    expect(out.result).toBe('OUTSIDE');
    expect(out.distanceM).toBeGreaterThan(1000);
    expect(geofenceCheck({ lat: 1, lng: 1 }, [], 'OFFICE').result).toBe('NO_ANCHOR');
    expect(geofenceCheck(null, [a], 'OFFICE').result).toBe('NO_FIX');
  });
});

describe('fieldWorkOpenedAt (review M2)', () => {
  const at = (h: number) => new Date(Date.UTC(2027, 0, 10, h));
  const day = (o: Partial<Parameters<typeof fieldWorkOpenedAt>[0]> = {}) => ({
    date: new Date('2027-01-10T00:00:00Z'),
    checkInAt: at(9),
    checkOutAt: null,
    fieldWorkStartedAt: null,
    ...o,
  });
  it('without the step: check-in', () => {
    expect(fieldWorkOpenedAt(day(), false, '2027-01-10')).toEqual(at(9));
  });
  it('with the step: max(check-in, start); a corrected check-in later than the start wins', () => {
    expect(fieldWorkOpenedAt(day({ fieldWorkStartedAt: at(10) }), true, '2027-01-10')).toEqual(at(10));
    expect(fieldWorkOpenedAt(day({ fieldWorkStartedAt: at(8) }), true, '2027-01-10')).toEqual(at(9));
  });
  it('no start: today / an open day across midnight stays closed; past checked-out or corrected → check-in', () => {
    expect(fieldWorkOpenedAt(day(), true, '2027-01-10')).toBeNull();
    expect(fieldWorkOpenedAt(day(), true, '2027-01-11')).toBeNull();
    expect(fieldWorkOpenedAt(day({ checkOutAt: at(18) }), true, '2027-01-11')).toEqual(at(9));
    expect(fieldWorkOpenedAt(day({ source: 'CORRECTION' }), true, '2027-01-10')).toEqual(at(9));
    expect(fieldWorkOpenedAt(day({ flags: ['CORRECTED'] }), true, '2027-01-10')).toEqual(at(9));
    expect(fieldWorkOpenedAt(day({ checkInAt: null }), true, '2027-01-10')).toBeNull();
  });
});
