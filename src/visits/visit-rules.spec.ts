import { describe, expect, it } from 'vitest';
import {
  missingEvidence,
  purposeErrors,
  purposeRuleOf,
  radiusResult,
  recordedTime,
  visitPolicyOf,
} from './visit-rules.js';

describe('visit rules (§6.2)', () => {
  const LIMITS = { photoMin: { min: 0, max: 10 }, minDurationMin: { min: 0, max: 120 } };
  const now = new Date('2026-12-21T10:00:00Z');
  it('recorded time: skew corrected, CLOCK_SKEW beyond tolerance, OFFLINE without deviceTime, never future / before floor', () => {
    expect(recordedTime('2026-12-21T10:05:00Z', now, 10 * 60_000, 10, null, 300_000).at.toISOString()).toBe(
      '2026-12-21T09:55:00.000Z',
    );
    expect(recordedTime('2026-12-21T08:00:00Z', now, 60 * 60_000, 10, null, 300_000)).toMatchObject({
      at: now,
      flags: ['CLOCK_SKEW'],
    });
    expect(recordedTime('2026-12-21T09:58:00Z', now, null, 10, null, 300_000)).toMatchObject({ at: now, flags: [] });
    expect(recordedTime('2026-12-21T09:00:00Z', now, null, 10, null, 300_000).flags).toEqual([
      'OFFLINE',
      'NO_DEVICE_TIME',
    ]);
    expect(recordedTime('2026-12-21T11:00:00Z', now, 0, 10, null, 300_000).at).toEqual(now);
    const floor = new Date('2026-12-21T09:30:00Z');
    expect(recordedTime('2026-12-21T09:00:00Z', now, null, 10, floor, 300_000).at).toEqual(floor);
  });
  it('evidence per purpose overrides the policy; radius result', () => {
    const p = visitPolicyOf({ visit: { photoRequired: true, signatureRequired: false } });
    expect(
      missingEvidence(p, purposeRuleOf({}, LIMITS), { photos: 0, signature: false, form: false, outcomes: 1 }),
    ).toEqual({
      hard: [],
      soft: ['photo'],
    });
    const r = purposeRuleOf(
      {
        photoMin: 0,
        signatureRequired: true,
        formKey: 'f',
        formRequired: true,
        outcomeRequired: true,
      },
      LIMITS,
    );
    expect(missingEvidence(p, r, { photos: 0, signature: false, form: false, outcomes: 0 })).toEqual({
      hard: ['form', 'outcome'],
      soft: ['signature'],
    });
    expect(radiusResult(150, true, true, 200)).toBe('INSIDE');
    expect(radiusResult(250, true, true, 200)).toBe('OUTSIDE');
    expect(radiusResult(null, false, true, 200)).toBe('NO_CUSTOMER_LOCATION');
    expect(radiusResult(null, true, false, 200)).toBe('NO_FIX');
  });
  it('numbers of a purpose: refused when saved outside the limits, capped when they are there already (P11-C56)', () => {
    const wrong = (md: Record<string, unknown>) => purposeErrors(md, LIMITS).map((e) => e.path);
    for (const photoMin of [11, -1, 2.5, '3', Number.NaN]) expect(wrong({ photoMin })).toEqual(['metadata.photoMin']);
    for (const photoMin of [0, 10, null, undefined]) expect(wrong({ photoMin })).toEqual([]);
    expect(wrong({ minDurationMin: 121, photoMin: 11 })).toEqual(['metadata.photoMin', 'metadata.minDurationMin']);
    expect(purposeErrors({ photoMin: 11 }, LIMITS)).toEqual([
      { path: 'metadata.photoMin', code: 'RANGE', params: { min: 0, max: 10, integer: true } },
    ]);
    const old = (md: Record<string, unknown>) => {
      const r = purposeRuleOf(md, LIMITS);
      return [r.photoMin, r.minDurationMin];
    };
    expect(old({ photoMin: 12, minDurationMin: 500 })).toEqual([10, 120]);
    expect(old({ photoMin: 1.5, minDurationMin: -3 })).toEqual([2, 0]);
    expect(old({ photoMin: '12' })).toEqual([null, null]);
  });
  it('the offline threshold comes from configuration, OFFLINE also with a skew-corrected old time (review L5)', () => {
    expect(recordedTime('2026-12-21T09:58:00Z', now, null, 10, null, 60_000).flags).toEqual([
      'OFFLINE',
      'NO_DEVICE_TIME',
    ]);
    expect(recordedTime('2026-12-21T09:58:00Z', now, null, 10, null, 300_000).flags).toEqual([]);
    expect(recordedTime('2026-12-21T09:00:00Z', now, 0, 10, null, 300_000)).toMatchObject({
      at: new Date('2026-12-21T09:00:00Z'),
      flags: ['OFFLINE'],
    });
  });
  it('evidence / short duration actions default to BLOCK and are policy data (review M4)', () => {
    expect(visitPolicyOf({})).toMatchObject({ evidenceMissingAction: 'BLOCK', shortDurationAction: 'BLOCK' });
    expect(visitPolicyOf({ visit: { evidenceMissingAction: 'FLAG', shortDurationAction: 'FLAG' } })).toMatchObject({
      evidenceMissingAction: 'FLAG',
      shortDurationAction: 'FLAG',
    });
  });
});
