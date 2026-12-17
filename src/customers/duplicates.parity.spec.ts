/**
 * Phase 7 test-engineer: duplicate detection parity (server = app, PHASE7_CONTRACT §11.5 / §11.8.1). The mobile
 * offline pre-check (beatplan_mobileapp src/core/customers/duplicates.ts) runs the SAME vector table in
 * src/__tests__/duplicatesParity.test.ts; a rule changed on one side only fails one of the two suites.
 */
import { DEFAULT_DUPLICATE_RULES, duplicateRules, findDuplicates, nameSimilarity } from './duplicates.js';

// ── Shared vectors: keep IDENTICAL in beatplan_back/src/customers/duplicates.parity.spec.ts and
// beatplan_mobileapp/src/__tests__/duplicatesParity.test.ts (server = app, PHASE7_CONTRACT §11.5). ──
const N = (lat: number, m: number) => lat + ((m / 6_371_000) * 180) / Math.PI;
const ROWS = [
  {
    id: 'r1',
    name: 'Shree Ganesh Traders',
    code: 'CUS-00001',
    phone: '+91 98220 11111',
    taxId: '27AAAPL1234C1ZV',
    lat: 19.95,
    lng: 73.75,
    locationAccuracyM: 10,
  },
  {
    id: 'r2',
    name: 'Mahalaxmi General Stores',
    code: 'cus-00002',
    phone: '022-2400 1234',
    taxId: null,
    lat: N(19.95, 150),
    lng: 73.75,
    locationAccuracyM: null,
  },
  {
    id: 'r3',
    name: 'Om Sai Kirana',
    code: null,
    phone: '12345',
    taxId: 'ab-12/cd',
    lat: 19.96,
    lng: 73.76,
    locationAccuracyM: 2000,
  },
  {
    id: 'r4',
    name: 'गणेश ट्रेडर्स',
    code: ' CUS-00004 ',
    phone: null,
    taxId: null,
    lat: N(19.95, 199.99),
    lng: 73.75,
    locationAccuracyM: 5,
  },
  {
    id: 'r5',
    name: 'Shree Ganesh Traders',
    code: 'CUS-00005',
    phone: null,
    taxId: null,
    lat: N(19.95, 200.01),
    lng: 73.75,
    locationAccuracyM: 5,
  },
  {
    id: 'r6',
    name: 'No Location Mart',
    code: 'CUS-00006',
    phone: '9822011111',
    taxId: null,
    lat: null,
    lng: null,
    locationAccuracyM: null,
  },
];
type Rules = { radiusM: number; nameThreshold: number; fuzzyName: boolean };
type Expected = [string, string[], number, number | null][];
const CASES: { name: string; probe: Record<string, unknown>; rules?: Rules; expected: Expected }[] = [
  {
    name: 'phone in another format matches two rows (last 10 digits)',
    probe: { name: 'X', phone: '09822011111' },
    expected: [
      ['r1', ['phone'], 1, null],
      ['r6', ['phone'], 1, null],
    ],
  },
  { name: 'short phone (< 6 digits) never matches', probe: { name: 'X', phone: '12345' }, expected: [] },
  {
    name: 'tax ID ignores case and punctuation',
    probe: { name: 'X', taxId: '27aaapl1234c1zv' },
    expected: [['r1', ['taxId'], 1, null]],
  },
  { name: 'tax ID with separators', probe: { name: 'X', taxId: 'AB12CD' }, expected: [['r3', ['taxId'], 1, null]] },
  {
    name: 'code trimmed + upper case',
    probe: { name: 'X', code: '  cus-00002' },
    expected: [['r2', ['code'], 1, null]],
  },
  {
    name: 'code with surrounding spaces in the row',
    probe: { name: 'X', code: 'CUS-00004' },
    expected: [['r4', ['code'], 1, null]],
  },
  {
    name: 'fuzzy name inside the radius; identical name at 200.01 m ignored',
    probe: { name: 'Shree Ganesh Trader', lat: 19.95, lng: 73.75 },
    expected: [['r1', ['name'], 0.97, 0]],
  },
  {
    name: 'fuzzy name 0.84 ≥ 0.8 at 150 m',
    probe: { name: 'Mahalakshmi General Store', lat: 19.95, lng: 73.75 },
    expected: [['r2', ['name'], 0.84, 150]],
  },
  {
    name: 'threshold 0.9 drops the 0.84 match',
    probe: { name: 'Mahalakshmi General Store', lat: 19.95, lng: 73.75 },
    rules: { radiusM: 200, nameThreshold: 0.9, fuzzyName: true },
    expected: [],
  },
  {
    name: 'fuzzy off: only exact keys',
    probe: { name: 'Shree Ganesh Traders', phone: '9822011111', lat: 19.95, lng: 73.75 },
    rules: { radiusM: 200, nameThreshold: 0.8, fuzzyName: false },
    expected: [
      ['r1', ['phone'], 1, 0],
      ['r6', ['phone'], 1, null],
    ],
  },
  {
    name: 'coarse row (2000 m accuracy) never feeds the name rule',
    probe: { name: 'Om Sai Kirana', lat: 19.96, lng: 73.76 },
    expected: [],
  },
  {
    name: 'coarse probe never feeds the name rule; exact still matches',
    probe: { name: 'Shree Ganesh Traders', phone: '9822011111', lat: 19.95, lng: 73.75, locationAccuracyM: 500 },
    expected: [
      ['r1', ['phone'], 1, 0],
      ['r6', ['phone'], 1, null],
    ],
  },
  {
    name: 'Devanagari name at 199.99 m (inclusive edge)',
    probe: { name: 'गणेश ट्रेडर', lat: 19.95, lng: 73.75 },
    expected: [['r4', ['name'], 0.9, 200]],
  },
  {
    name: 'exact + name on one row',
    probe: { name: 'Shree Ganesh Traders', code: 'cus-00001', lat: 19.95, lng: 73.75 },
    expected: [['r1', ['code', 'name'], 1, 0]],
  },
  {
    name: 'the probe itself (same id) is skipped',
    probe: { id: 'r1', name: 'Shree Ganesh Traders', phone: '9822011111', lat: 19.95, lng: 73.75 },
    expected: [['r6', ['phone'], 1, null]],
  },
  {
    name: 'wider radius 250 m picks the 200.01 m row, sorted by distance',
    probe: { name: 'Shree Ganesh Traders', lat: 19.95, lng: 73.75 },
    rules: { radiusM: 250, nameThreshold: 0.8, fuzzyName: true },
    expected: [
      ['r1', ['name'], 1, 0],
      ['r5', ['name'], 1, 200],
    ],
  },
];
const NAME_PAIRS: [string, string, number][] = [
  ['Shree Ganesh Traders', 'Shree Ganesh Trader', 0.9697],
  ['Mahalaxmi General Stores', 'Mahalakshmi General Store', 0.8372],
  ['Om Sai Kirana', 'Om Sai Kirana Stores', 0.7692],
  ['ABC', 'ABD', 0.5],
  ['गणेश ट्रेडर्स', 'गणेश ट्रेडर', 0.9],
  ['a b', 'ab', 1],
  ['A', 'B', 0],
  ['', 'x', 0],
];
const POLICIES: [Record<string, unknown>, Rules][] = [
  [{}, { radiusM: 200, nameThreshold: 0.8, fuzzyName: true }],
  [
    { duplicateRadiusM: 150, duplicateNameThreshold: 0.9, fuzzyNameMatch: false },
    { radiusM: 150, nameThreshold: 0.9, fuzzyName: false },
  ],
  [
    { duplicateRadiusM: 0, duplicateNameThreshold: 0.05 },
    { radiusM: 200, nameThreshold: 0.8, fuzzyName: true },
  ],
  [
    { duplicateRadiusM: 5001, duplicateNameThreshold: 1.2, fuzzyNameMatch: 'no' },
    { radiusM: 200, nameThreshold: 0.8, fuzzyName: true },
  ],
  [
    { duplicateRadiusM: '200', duplicateNameThreshold: null },
    { radiusM: 200, nameThreshold: 0.8, fuzzyName: true },
  ],
];
// ── end of shared vectors ──

describe('duplicate detection parity vectors (server side)', () => {
  it.each(CASES)('$name', ({ probe, rules, expected }) => {
    const got = findDuplicates(probe as never, ROWS as never, rules ?? DEFAULT_DUPLICATE_RULES).map(
      (c) => [c.id, c.matchedOn, c.score, c.distanceM] as const,
    );
    expect(got).toEqual(expected);
  });
  it.each(NAME_PAIRS)('similarity(%s, %s) = %s', (a, b, s) => {
    expect(Math.round(nameSimilarity(a, b) * 10000) / 10000).toBe(s);
  });
  it.each(POLICIES)('policy %j → rules', (p, r) => {
    expect(duplicateRules(p)).toEqual(r);
  });
  it('two different single astral characters score 0 (never NaN)', () => {
    expect(nameSimilarity('𠀀', '𠀁')).toBe(0);
  });
});
