import { deviceClockAudit, deviceMoment } from './device-moment.js';

describe('moment on the phone clock', () => {
  const o = { now: new Date('2026-12-24T10:00:00Z'), toleranceMin: 10, notBefore: new Date('2026-12-20T00:00:00Z') };
  it.each([
    ['2026-12-22T09:30:00+05:30', '2026-12-22T04:00:00.000Z', null],
    ['2026-12-24T10:10:00Z', '2026-12-24T10:10:00.000Z', null],
    ['2026-12-24T10:10:01Z', null, 'FUTURE'],
    ['2026-12-19T23:50:00Z', '2026-12-19T23:50:00.000Z', null],
    ['2026-12-19T23:49:59Z', null, 'TOO_EARLY'],
    ['1970-01-01T00:00:00Z', null, 'TOO_EARLY'],
  ])('%s → %s %s', (sent, at, refused) => {
    const m = deviceMoment(sent, o);
    expect([m.at?.toISOString() ?? null, m.refused]).toEqual([at, refused]);
    expect(deviceClockAudit(m)).toEqual({ deviceClock: { sent, refused } });
  });
  it('nothing sent: nothing stored, nothing in the audit entry', () => {
    expect(deviceMoment(undefined, o)).toEqual({ sent: null, at: null, refused: null });
    expect(deviceClockAudit(deviceMoment(undefined, o))).toEqual({});
  });
});
