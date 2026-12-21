import { describe, expect, it } from 'vitest';
import { missingEvidence, purposeRuleOf, radiusResult, recordedTime, visitPolicyOf } from './visit-rules.js';

describe('visit rules (§6.2)', () => {
  const now = new Date('2026-12-21T10:00:00Z');
  it('recorded time: skew corrected, CLOCK_SKEW beyond tolerance, OFFLINE without deviceTime, never future / before floor', () => {
    expect(recordedTime('2026-12-21T10:05:00Z', now, 10 * 60_000, 10, null).at.toISOString()).toBe(
      '2026-12-21T09:55:00.000Z',
    );
    expect(recordedTime('2026-12-21T08:00:00Z', now, 60 * 60_000, 10, null)).toMatchObject({
      at: now,
      flags: ['CLOCK_SKEW'],
    });
    expect(recordedTime('2026-12-21T09:58:00Z', now, null, 10, null)).toMatchObject({ at: now, flags: [] });
    expect(recordedTime('2026-12-21T09:00:00Z', now, null, 10, null).flags).toEqual(['OFFLINE']);
    expect(recordedTime('2026-12-21T11:00:00Z', now, 0, 10, null).at).toEqual(now);
    const floor = new Date('2026-12-21T09:30:00Z');
    expect(recordedTime('2026-12-21T09:00:00Z', now, null, 10, floor).at).toEqual(floor);
  });
  it('evidence per purpose overrides the policy; radius result', () => {
    const p = visitPolicyOf({ visit: { photoRequired: true, signatureRequired: false } });
    expect(missingEvidence(p, purposeRuleOf({}), { photos: 0, signature: false, form: false, outcomes: 1 })).toEqual({
      hard: [],
      soft: ['photo'],
    });
    const r = purposeRuleOf({
      photoMin: 0,
      signatureRequired: true,
      formKey: 'f',
      formRequired: true,
      outcomeRequired: true,
    });
    expect(missingEvidence(p, r, { photos: 0, signature: false, form: false, outcomes: 0 })).toEqual({
      hard: ['form', 'outcome'],
      soft: ['signature'],
    });
    expect(radiusResult(150, true, true, 200)).toBe('INSIDE');
    expect(radiusResult(250, true, true, 200)).toBe('OUTSIDE');
    expect(radiusResult(null, false, true, 200)).toBe('NO_CUSTOMER_LOCATION');
    expect(radiusResult(null, true, false, 200)).toBe('NO_FIX');
  });
});
