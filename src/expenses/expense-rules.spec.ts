import { describe, expect, it } from 'vitest';
import { resolvePolicy, suggestedAmount, violationsOf, type PolicyLike } from './expense-rules.js';

const pol = (o: Partial<PolicyLike>): PolicyLike => ({
  id: o.code ?? 'p',
  code: 'p',
  typeCode: 'TA_DA',
  appliesTo: {},
  period: 'PER_DAY',
  capAmount: 500,
  ratePerKm: 4,
  receiptRequiredAbove: null,
  distanceTolerancePct: 10,
  effectiveFrom: '2026-01-01',
  effectiveTo: null,
  active: true,
  ...o,
});

describe('expense policy resolution (§8, C.2 #37)', () => {
  const list = [
    pol({ code: 'all', capAmount: 300 }),
    pol({ code: 'roleA', appliesTo: { roleIds: ['A'] }, capAmount: 400 }),
    pol({ code: 'roleB', appliesTo: { roleIds: ['B'] }, capAmount: 450 }),
    pol({ code: 'g1', appliesTo: { gradeCodes: ['G1'] }, capAmount: 600 }),
    pol({ code: 'aG1', appliesTo: { roleIds: ['A'], gradeCodes: ['G1'] }, capAmount: 800 }),
    pol({ code: 'old', capAmount: 9999, effectiveTo: '2026-06-30', appliesTo: { gradeCodes: ['G9'] } }),
  ];
  const on = (roleIds: string[], gradeCode: string | null, day = '2026-12-21') =>
    resolvePolicy(list, 'TA_DA', day, { roleIds, gradeCode })?.code;
  it('role + grade > grade > role > everyone; several roles → highest cap; effective dates', () => {
    expect(on(['A'], 'G1')).toBe('aG1');
    expect(on(['B'], 'G1')).toBe('g1');
    expect(on(['A', 'B'], null)).toBe('roleB');
    expect(on([], null)).toBe('all');
    expect(on([], 'G9')).toBe('all');
    expect(on([], 'G9', '2026-05-01')).toBe('old');
    expect(resolvePolicy(list, 'FUEL', '2026-12-21', { roleIds: [], gradeCode: null })).toBeNull();
  });
});

describe('expense violations (§8)', () => {
  const base = {
    periodFrom: '2026-12-01',
    periodTo: '2026-12-31',
    today: '2026-12-21',
    submitWithinDays: 30,
    typeOf: (t: string) => ({ distanceBased: t === 'TA_DA', receiptRequired: t === 'LODGING' }),
  };
  const item = (o: Partial<Parameters<typeof violationsOf>[0][number]>) => ({
    id: 'i',
    typeCode: 'TA_DA',
    date: '2026-12-20',
    amount: 100,
    distanceKm: null,
    autoDistanceKm: null,
    receipts: 0,
    duplicateReceipt: false,
    ...o,
  });
  it('daily cap counts other claims; per-item cap; distance tolerance; receipts; dates; missing policy', () => {
    const daily = pol({ period: 'PER_DAY', capAmount: 500 });
    const v = violationsOf(
      [
        item({ id: 'a', amount: 300 }),
        item({ id: 'b', amount: 150, distanceKm: 60, autoDistanceKm: 50 }),
        item({ id: 'c', typeCode: 'LODGING', amount: 2000, date: '2026-12-25' }),
        item({ id: 'd', typeCode: 'MISC', date: '2026-10-01', duplicateReceipt: true, receipts: 1 }),
      ],
      {
        ...base,
        policyOf: (t) =>
          t === 'TA_DA'
            ? daily
            : t === 'LODGING'
              ? pol({ typeCode: 'LODGING', period: 'PER_ITEM', capAmount: 1500 })
              : null,
        other: () => 100,
      },
    );
    expect(v.get('a')!.map((x) => x.code)).toEqual(['OVER_CAP']);
    expect(v.get('a')![0]!.params).toMatchObject({ cap: 500, excess: 50, total: 550 });
    expect(
      v
        .get('b')!
        .map((x) => x.code)
        .sort(),
    ).toEqual(['DISTANCE_MISMATCH', 'OVER_CAP']);
    expect(
      v
        .get('c')!
        .map((x) => x.code)
        .sort(),
    ).toEqual(['FUTURE_DATE', 'NO_RECEIPT', 'OVER_CAP']);
    expect(
      v
        .get('d')!
        .map((x) => x.code)
        .sort(),
    ).toEqual(['DUPLICATE_RECEIPT', 'LATE_SUBMISSION', 'OUTSIDE_CLAIM_PERIOD', 'POLICY_MISSING']);
    // inside the tolerance (50 km + 10 %)
    const ok = violationsOf([item({ distanceKm: 55, autoDistanceKm: 50 })], {
      ...base,
      policyOf: () => daily,
      other: () => 0,
    });
    expect(ok.get('i')).toEqual([]);
    expect(suggestedAmount(42.5, 4)).toBe(170);
    expect(suggestedAmount(null, 4)).toBeNull();
  });
});
