import { describe, expect, it } from 'vitest';
import {
  consentIssues,
  inHours,
  isTrackingDay,
  localParts,
  type OpenShift,
  policyHash,
  retentionCuts,
  trackPolicyOf,
  trackVerdict,
  uploadEveryMinutes,
} from './tracking-policy.js';

describe('tracking policy (§5)', () => {
  it('defaults, hash changes with the disclosed parts only', () => {
    const p = trackPolicyOf({});
    expect(p).toMatchObject({ mode: 'PERIODIC', periodicMinutes: 15, workWindowOnly: true, rawRetentionDays: 90 });
    const h = policyHash(p);
    expect(h).toMatch(/^[0-9a-f]{16}$/);
    expect(policyHash({ ...p, offlineAlertMinutes: 5 })).toBe(h);
    expect(policyHash({ ...p, periodicMinutes: 5 })).not.toBe(h);
    expect(trackPolicyOf({ gps: { mode: 'NOPE', trackingStart: '7am' } })).toMatchObject({
      mode: 'PERIODIC',
      trackingStart: '09:00',
    });
  });
  it('work window predicate: days, hours, overnight', () => {
    expect(isTrackingDay('WORK_DAYS', '2027-01-04', false)).toBe(true);
    expect(isTrackingDay('WORK_DAYS', '2027-01-04', true)).toBe(false);
    expect(isTrackingDay('MON_FRI', '2027-01-09', false)).toBe(false); // Saturday
    expect(isTrackingDay('MON_SAT', '2027-01-09', false)).toBe(true);
    expect(isTrackingDay('ALL_DAYS', '2027-01-10', true)).toBe(true);
    expect(inHours('08:59', '09:00', '19:00')).toBe(false);
    expect(inHours('19:00', '09:00', '19:00')).toBe(true);
    expect(inHours('23:30', '22:00', '06:00')).toBe(true);
    expect(inHours('12:00', '22:00', '06:00')).toBe(false);
  });
  it('upload cadence and local time', () => {
    const p = trackPolicyOf({});
    expect(uploadEveryMinutes({ ...p, mode: 'LIVE' })).toBe(1);
    expect(uploadEveryMinutes({ ...p, periodicMinutes: 30 })).toBe(15);
    expect(localParts(new Date('2027-01-04T04:00:00Z'), 'Asia/Kolkata')).toEqual({ day: '2027-01-04', hhmm: '09:30' });
  });
});

describe('consent staleness (§11.5)', () => {
  it('no current disclosure version → any version string is accepted, only the policy hash is compared', () => {
    expect(
      consentIssues(
        { disclosureVersion: null, policyHash: 'abc' },
        { disclosureVersion: '2026-12-v1', policyHash: 'abc' },
      ),
    ).toEqual([]);
    expect(
      consentIssues(
        { disclosureVersion: null, policyHash: 'abc' },
        { disclosureVersion: 'builtin-1', policyHash: 'old' },
      ),
    ).toEqual([{ path: 'policyHash', code: 'STALE_VERSION', params: { current: 'abc' } }]);
  });
  it('a current version must match', () => {
    expect(
      consentIssues({ disclosureVersion: 'v2', policyHash: 'abc' }, { disclosureVersion: 'v1', policyHash: 'abc' }),
    ).toEqual([{ path: 'disclosureVersion', code: 'STALE_VERSION', params: { current: 'v2' } }]);
  });
});

describe('retentionCuts at the end of a month (P11-C62 review)', () => {
  it('the last day of the shorter month, never days later; a leap year has 29 February', () => {
    const p = { rawRetentionDays: 30, summaryRetentionMonths: 13 };
    expect(['2027-03-29', '2027-03-30', '2027-03-31'].map((d) => retentionCuts(d, p).summaryFrom)).toEqual([
      '2026-02-28',
      '2026-02-28',
      '2026-02-28',
    ]);
    expect(['2029-03-29', '2029-03-30', '2029-03-31'].map((d) => retentionCuts(d, p).summaryFrom)).toEqual([
      '2028-02-29',
      '2028-02-29',
      '2028-02-29',
    ]);
    expect(retentionCuts('2027-03-31', p).rawFrom).toBe('2027-03-01');
    expect(retentionCuts('2026-12-29', { rawRetentionDays: 7, summaryRetentionMonths: 1 }).summaryFrom).toBe(
      '2026-11-29',
    );
  });
});

describe('a shift counts as one day (P11-B182)', () => {
  const TZ = 'Asia/Kolkata';
  // 2026-12-26 is a Saturday, the 27th the weekly off
  const ist = (s: string) => Date.parse(`${s}:00+05:30`);
  const NIGHT = { workWindowOnly: true, trackingStart: '22:00', trackingEnd: '06:00' };
  const NONE = { ...NIGHT, workWindowOnly: false };
  const DAY = { workWindowOnly: true, trackingStart: '09:00', trackingEnd: '19:00' };
  const shift = (day: string, from: string, to: string | null, closesAt: string): OpenShift => ({
    day,
    from: ist(from),
    to: to ? ist(to) : Infinity,
    closesAt: ist(closesAt),
    checkIn: ist(from),
    checkInDay: from.slice(0, 10),
    expectedEnd: null,
  });
  const verdict = (p: typeof NIGHT, at: string, shifts: OpenShift[]) =>
    trackVerdict(p, { t: ist(at), ...localParts(new Date(ist(at)), TZ) }, shifts, (d) =>
      Promise.resolve(d !== '2026-12-27'),
    );
  const SAT = shift('2026-12-26', '2026-12-26T21:55', '2026-12-27T06:30', '2026-12-27T06:10');
  const SAT_OPEN = { ...SAT, to: Infinity };
  const SUN = shift('2026-12-27', '2026-12-27T21:55', null, '2026-12-28T06:10');
  /** the row is Saturday's, the check-in was made on Sunday */
  const LATE = (at: string, end: string | null): OpenShift => ({
    ...shift('2026-12-26', at, null, '2026-12-27T12:33'),
    expectedEnd: end === null ? null : ist(end),
  });
  it.each<[string, typeof NIGHT, string, OpenShift[], string | null, string]>([
    ['hours over midnight, evening', NIGHT, '2026-12-26T23:00', [SAT], null, '2026-12-26'],
    ['… after midnight, the day off', NIGHT, '2026-12-27T02:00', [SAT], null, '2026-12-26'],
    ['… after the hours', NIGHT, '2026-12-27T06:05', [SAT], 'NOT_TRACKING_DAY', '2026-12-27'],
    [
      '… checked out',
      NIGHT,
      '2026-12-27T02:00',
      [{ ...SAT, to: ist('2026-12-27T01:00') }],
      'NOT_TRACKING_DAY',
      '2026-12-27',
    ],
    ['… nobody checked in', NIGHT, '2026-12-27T02:00', [], 'NOT_TRACKING_DAY', '2026-12-27'],
    ['… nobody checked in, a working day', NIGHT, '2026-12-28T02:00', [], 'NOT_CHECKED_IN', '2026-12-28'],
    [
      '… checked in on the day off itself, after midnight',
      NIGHT,
      '2026-12-27T02:00',
      [shift('2026-12-27', '2026-12-27T01:00', null, '2026-12-27T22:00')],
      'NOT_TRACKING_DAY',
      '2026-12-27',
    ],
    [
      '… a day left open since Friday opens no second night',
      NIGHT,
      '2026-12-27T02:00',
      [shift('2026-12-25', '2026-12-25T21:55', null, '2026-12-26T06:10')],
      'NOT_TRACKING_DAY',
      '2026-12-27',
    ],
    ['the day off, evening', NIGHT, '2026-12-27T23:00', [SUN], 'NOT_TRACKING_DAY', '2026-12-27'],
    ['… after midnight, a working day', NIGHT, '2026-12-28T02:00', [SUN], 'OUTSIDE_HOURS', '2026-12-27'],
    [
      '… the next evening',
      NIGHT,
      '2026-12-28T22:30',
      [shift('2026-12-28', '2026-12-28T22:00', null, '2026-12-29T06:10')],
      null,
      '2026-12-28',
    ],
    ['no hours, after midnight, the day off', NONE, '2026-12-27T02:00', [SAT_OPEN], null, '2026-12-26'],
    [
      '… past the automatic closing, not closed yet',
      NONE,
      '2026-12-27T06:11',
      [SAT_OPEN],
      'NOT_TRACKING_DAY',
      '2026-12-27',
    ],
    [
      '… noon of the day off, check-out forgotten',
      NONE,
      '2026-12-27T12:00',
      [SAT_OPEN],
      'NOT_TRACKING_DAY',
      '2026-12-27',
    ],
    ['… the next working day, still open: as before', NONE, '2026-12-28T12:00', [SAT_OPEN], null, '2026-12-28'],
    ['… from the day off into a working day', NONE, '2026-12-28T02:00', [SUN], 'OUTSIDE_HOURS', '2026-12-27'],
    ['… and after its automatic closing: as before', NONE, '2026-12-28T06:11', [SUN], null, '2026-12-28'],
    [
      '… two days open, one of them counts',
      NONE,
      '2026-12-28T10:00',
      [SUN, shift('2026-12-28', '2026-12-28T09:00', null, '2026-12-28T22:00')],
      null,
      '2026-12-28',
    ],
    [
      'a check-in on the day off dated the day before, after the end of the shift',
      NIGHT,
      '2026-12-27T05:00',
      [LATE('2026-12-27T04:33', '2026-12-27T00:30')],
      'NOT_TRACKING_DAY',
      '2026-12-27',
    ],
    [
      '… without hours',
      NONE,
      '2026-12-27T05:00',
      [LATE('2026-12-27T04:33', '2026-12-27T00:30')],
      'NOT_TRACKING_DAY',
      '2026-12-27',
    ],
    [
      '… no expected end known',
      NONE,
      '2026-12-27T05:00',
      [LATE('2026-12-27T04:33', null)],
      'NOT_TRACKING_DAY',
      '2026-12-27',
    ],
    [
      'the late check-in of a shift that has not ended',
      NIGHT,
      '2026-12-27T02:00',
      [LATE('2026-12-27T00:20', '2026-12-27T06:00')],
      null,
      '2026-12-26',
    ],
    ['… without hours', NONE, '2026-12-27T02:00', [LATE('2026-12-27T00:20', '2026-12-27T06:00')], null, '2026-12-26'],
    [
      'hours inside one day, last night still open',
      DAY,
      '2026-12-27T10:00',
      [SAT_OPEN],
      'NOT_TRACKING_DAY',
      '2026-12-27',
    ],
    ['… before the hours', DAY, '2026-12-28T08:00', [], 'OUTSIDE_HOURS', '2026-12-28'],
    ['… inside, not checked in', DAY, '2026-12-28T10:00', [], 'NOT_CHECKED_IN', '2026-12-28'],
  ])('%s', async (_name, p, at, shifts, reason, date) => {
    expect(await verdict(p, at, shifts)).toMatchObject({
      reason,
      date,
      trackingDay: date !== '2026-12-27',
    });
  });
  it('two days off in a row: a check-in of the first one, dated the working day, opens neither', async () => {
    // Friday 25 is the working day; Saturday and Sunday are off, Monday works
    const off = new Set(['2026-12-26', '2026-12-27']);
    const at = (p: typeof NIGHT, when: string, s: OpenShift) =>
      trackVerdict(p, { t: ist(when), ...localParts(new Date(ist(when)), TZ) }, [s], (d) =>
        Promise.resolve(!off.has(d)),
      );
    const row = (from: string, closesAt: string) => ({
      ...shift('2026-12-25', from, null, closesAt),
      expectedEnd: ist('2026-12-26T06:00'),
    });
    const evening = row('2026-12-26T20:00', '2026-12-27T04:00');
    for (const p of [NONE, NIGHT])
      for (const t of ['2026-12-26T21:00', '2026-12-26T23:30', '2026-12-27T00:30', '2026-12-27T03:30'])
        expect((await at(p, t, evening)).reason).toBe('NOT_TRACKING_DAY');
    // the late check-in of the shift itself goes on to count, and one of Friday evening too
    for (const from of ['2026-12-26T00:20', '2026-12-25T21:50'])
      for (const p of [NONE, NIGHT])
        expect(await at(p, '2026-12-26T03:30', row(from, '2026-12-26T06:15'))).toMatchObject({
          reason: null,
          date: '2026-12-25',
        });
  });
  it('says when the attendance day it looked at closes, for the phone', async () => {
    const closes = async (at: string, shifts: OpenShift[]) => (await verdict(NONE, at, shifts)).closesAt;
    expect(await closes('2026-12-27T02:00', [SAT_OPEN])).toBe(SAT.closesAt);
    expect(await closes('2026-12-27T23:00', [SUN])).toBe(SUN.closesAt);
    expect(await closes('2026-12-28T23:00', [])).toBeNull();
  });
  it('without a shift that began before it, a day off takes nothing at any hour', async () => {
    for (const p of [NIGHT, NONE, DAY])
      for (let min = 0; min < 24 * 60; min += 7) {
        const at = new Date(ist('2026-12-27T00:00') + min * 60_000);
        const own = shift('2026-12-27', '2026-12-27T00:00', null, '2026-12-27T22:00');
        for (const shifts of [[], [own]])
          expect(
            (
              await trackVerdict(p, { t: at.getTime(), ...localParts(at, TZ) }, shifts, (d) =>
                Promise.resolve(d !== '2026-12-27'),
              )
            ).reason,
          ).not.toBeNull();
      }
  });
});
