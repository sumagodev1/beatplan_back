import { describe, expect, it } from 'vitest';
import { notTrackingReason } from './tracking-admin.service.js';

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
