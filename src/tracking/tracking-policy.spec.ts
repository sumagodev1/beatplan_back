import { describe, expect, it } from 'vitest';
import {
  consentIssues,
  inHours,
  isTrackingDay,
  localParts,
  policyHash,
  retentionCuts,
  trackPolicyOf,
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
