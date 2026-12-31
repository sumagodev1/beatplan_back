import { describe, expect, it } from 'vitest';
import { expectedFrom, liveStatus, notTrackingReason } from './tracking-admin.service.js';

const p = { mode: 'PERIODIC' } as Parameters<typeof notTrackingReason>[0];
const base = { onLeave: false, checkIn: new Date(), checkOut: null, inWindow: true, consent: true };

describe('notTrackingReason (web ask, §11.12)', () => {
  it('null while live / stale; otherwise the first reason in order', () => {
    expect(notTrackingReason(p, 'LIVE', base)).toBeNull();
    expect(notTrackingReason(p, 'STALE', base)).toBeNull();
    expect(notTrackingReason({ ...p, mode: 'DISABLED' }, 'NOT_TRACKING', base)).toBe('TRACKING_DISABLED');
    expect(notTrackingReason(p, 'NOT_TRACKING', { ...base, onLeave: true, checkIn: null })).toBe('ON_LEAVE');
    expect(notTrackingReason(p, 'NOT_TRACKING', { ...base, checkIn: null })).toBe('NOT_CHECKED_IN');
    expect(notTrackingReason(p, 'NOT_TRACKING', { ...base, checkOut: new Date() })).toBe('CHECKED_OUT');
    expect(notTrackingReason(p, 'NOT_TRACKING', { ...base, inWindow: false })).toBe('OUTSIDE_WORK_WINDOW');
    expect(notTrackingReason(p, 'OFFLINE', { ...base, consent: false })).toBe('NO_CONSENT');
    expect(notTrackingReason(p, 'GPS_OFF', base)).toBe('GPS_OFF');
    expect(notTrackingReason(p, 'OFFLINE', base)).toBe('OFFLINE');
  });
});

describe('since when a position is missing (offline status and alert)', () => {
  const TZ = 'Asia/Kolkata';
  const ist = (s: string) => new Date(`${s}:00+05:30`);
  const hours = (trackingStart: string, trackingEnd: string, workWindowOnly = true) => ({
    fieldWorkStep: true,
    workWindowOnly,
    trackingStart,
    trackingEnd,
  });
  const at = (o: ReturnType<typeof hours>, checkIn: string, started: string | null, now: string) =>
    expectedFrom(o, ist(checkIn), started ? ist(started) : null, ist(now), TZ).toISOString();
  it('the later of check-in, start of field work and start of the hours', () => {
    const DAY = hours('09:00', '19:00');
    const D = '2026-12-29';
    expect(at(DAY, `${D}T10:00`, `${D}T12:00`, `${D}T12:01`)).toBe(ist(`${D}T12:00`).toISOString());
    expect(at({ ...DAY, fieldWorkStep: false }, `${D}T10:00`, `${D}T12:00`, `${D}T12:01`)).toBe(
      ist(`${D}T10:00`).toISOString(),
    );
    expect(at(DAY, `${D}T07:00`, null, `${D}T09:01`)).toBe(ist(`${D}T09:00`).toISOString());
    expect(at(hours('09:00', '19:00', false), `${D}T07:00`, null, `${D}T09:01`)).toBe(ist(`${D}T07:00`).toISOString());
  });
  it('hours over midnight: in the second half they began the evening before', () => {
    const NIGHT = hours('22:00', '06:00');
    expect(at(NIGHT, '2026-12-29T00:20', null, '2026-12-29T01:00')).toBe(ist('2026-12-29T00:20').toISOString());
    expect(at(NIGHT, '2026-12-28T21:00', null, '2026-12-29T01:00')).toBe(ist('2026-12-28T22:00').toISOString());
    expect(at(NIGHT, '2026-12-29T21:00', null, '2026-12-29T22:01')).toBe(ist('2026-12-29T22:00').toISOString());
  });
  it('live, stale, offline count from there; the last position of yesterday does not', () => {
    const pol = { mode: 'PERIODIC', periodicMinutes: 10, offlineAlertMinutes: 30 } as Parameters<typeof liveStatus>[0];
    const from = ist('2026-12-29T10:00');
    const status = (last: string | null, now: string) =>
      liveStatus(pol, true, true, last ? ist(last) : null, null, from, ist(now));
    expect(status('2026-12-28T18:00', '2026-12-29T10:01')).toBe('STALE');
    expect(status(null, '2026-12-29T10:30')).toBe('STALE');
    expect(status('2026-12-28T18:00', '2026-12-29T10:31')).toBe('OFFLINE');
    expect(status('2026-12-29T10:20', '2026-12-29T10:40')).toBe('LIVE');
    expect(status('2026-12-29T10:20', '2026-12-29T10:50')).toBe('STALE');
    expect(status('2026-12-29T10:20', '2026-12-29T10:51')).toBe('OFFLINE');
    expect(liveStatus(pol, true, true, null, null, null, ist('2026-12-29T23:00'))).toBe('STALE');
  });
});
