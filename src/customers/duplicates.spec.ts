import {
  DEFAULT_DUPLICATE_RULES,
  DuplicateIndex,
  duplicateRules,
  findDuplicates,
  nameSimilarity,
  normalizeCode,
  normalizeName,
  normalizePhone,
  normalizeTaxId,
} from './duplicates.js';

/** A point `m` metres north of (lat, lng). */
const north = (lat: number, lng: number, m: number) => ({ lat: lat + ((m / 6_371_000) * 180) / Math.PI, lng });

describe('customer duplicate detection (same rules as the mobile pre-check)', () => {
  it('normalizes phone, tax ID, code and names', () => {
    expect(normalizePhone('+91 98765-43210')).toBe('9876543210');
    expect(normalizePhone('098765 43210')).toBe('9876543210');
    expect(normalizePhone('12345')).toBeNull();
    expect(normalizeTaxId(' 27aapfu0939f1zv ')).toBe('27AAPFU0939F1ZV');
    expect(normalizeTaxId('27-AAPFU-0939')).toBe('27AAPFU0939');
    expect(normalizeCode('  cus-001 ')).toBe('CUS-001');
    expect(normalizeName('  Shree  Ganesh Kirana-Stores! ')).toBe('shree ganesh kirana stores');
    expect(normalizeName('श्री गणेश किराणा')).toBe('श्री गणेश किराणा');
  });

  it('Dice similarity: identical 1, near names high, unrelated low', () => {
    expect(nameSimilarity('Ganesh Kirana', 'ganesh  kirana')).toBe(1);
    expect(nameSimilarity('Shree Ganesh Kirana', 'Shri Ganesh Kirana')).toBeGreaterThanOrEqual(0.8);
    expect(nameSimilarity('Ganesh Kirana', 'Mahalaxmi Medical')).toBeLessThan(0.3);
    expect(nameSimilarity('A', 'A')).toBe(1);
    expect(nameSimilarity('A', 'B')).toBe(0);
    expect(nameSimilarity('', 'x')).toBe(0);
  });

  it('exact matches on phone / tax ID / code regardless of distance; exact sorts first', () => {
    const rows = [
      { id: 'a', name: 'Other', code: 'C-1', phone: '9876543210', lat: 28, lng: 77 },
      { id: 'b', name: 'Shree Ganesh Kirana', code: 'C-2', lat: 20, lng: 73.79 },
      { id: 'c', name: 'Third', code: 'c-3', taxId: '27aapfu0939f1zv' },
    ];
    const r = findDuplicates(
      {
        name: 'Shri Ganesh Kirana',
        phone: '+91 98765 43210',
        taxId: '27AAPFU0939F1ZV',
        code: 'C-3',
        ...north(20, 73.79, 50),
      },
      rows,
    );
    expect(r.map((c) => [c.id, c.matchedOn])).toEqual([
      ['a', ['phone']],
      ['c', ['taxId', 'code']],
      ['b', ['name']],
    ]);
    expect(r[2]).toMatchObject({ distanceM: 50 });
    expect(r[2]!.score).toBeGreaterThanOrEqual(0.8);
  });

  it('fuzzy name: 200 m boundary is inclusive, 201 m is out; needs both points; respects threshold and switch', () => {
    const base = { lat: 19.99, lng: 73.78 };
    const row = (m: number) => [
      { id: 'x', name: 'Mahalaxmi General Stores', code: null, ...north(base.lat, base.lng, m) },
    ];
    const probe = { name: 'Mahalakshmi General Store', ...base };
    expect(findDuplicates(probe, row(150))).toHaveLength(1);
    expect(findDuplicates(probe, row(199.99))[0]).toMatchObject({ distanceM: 200, matchedOn: ['name'] });
    expect(findDuplicates(probe, row(200.01))).toEqual([]);
    expect(findDuplicates(probe, row(201))).toEqual([]);
    expect(findDuplicates({ name: probe.name }, row(10))).toEqual([]);
    expect(findDuplicates(probe, row(10), { ...DEFAULT_DUPLICATE_RULES, nameThreshold: 0.99 })).toEqual([]);
    expect(findDuplicates(probe, row(10), { ...DEFAULT_DUPLICATE_RULES, fuzzyName: false })).toEqual([]);
    expect(findDuplicates(probe, row(500), { ...DEFAULT_DUPLICATE_RULES, radiusM: 600 })).toHaveLength(1);
  });

  it('skips the probe itself; policy section → rules with defaults', () => {
    expect(
      findDuplicates({ id: 'x', name: 'A B', phone: '9876543210' }, [
        { id: 'x', name: 'A B', code: null, phone: '9876543210' },
      ]),
    ).toEqual([]);
    expect(duplicateRules(undefined)).toEqual(DEFAULT_DUPLICATE_RULES);
    expect(duplicateRules({ duplicateRadiusM: 300, duplicateNameThreshold: 0.9, fuzzyNameMatch: false })).toEqual({
      radiusM: 300,
      nameThreshold: 0.9,
      fuzzyName: false,
    });
    expect(duplicateRules({ duplicateRadiusM: -1, duplicateNameThreshold: 7 })).toEqual(DEFAULT_DUPLICATE_RULES);
  });

  it('index: same answers as the linear scan, in-file rows found, only nearby cells compared', () => {
    const rows = Array.from({ length: 2000 }, (_, i) => ({
      id: `r${i}`,
      name: i % 2 ? `Shop number ${i}` : `Ganesh Kirana ${i % 7}`,
      code: `C-${i}`,
      phone: i % 50 === 0 ? `98765${String(i).padStart(5, '0')}` : null,
      lat: 19.9 + (i % 40) * 0.0011,
      lng: 73.7 + Math.floor(i / 40) * 0.0013,
    }));
    const idx = new DuplicateIndex(200);
    rows.forEach((r) => idx.add(r));
    for (const probe of [
      { name: 'Ganesh Kirana 3', lat: 19.9203, lng: 73.7131 },
      { name: 'x', phone: '9876500100' },
      { name: 'Shop number 41', code: 'c-41', lat: 19.9011, lng: 73.7013 },
      { name: 'far', lat: 28.6, lng: 77.2 },
    ]) {
      expect(idx.find(probe, DEFAULT_DUPLICATE_RULES)).toEqual(findDuplicates(probe, rows, DEFAULT_DUPLICATE_RULES));
    }
    idx.add({ id: 'new', name: 'Brand New Traders', code: null, lat: 20, lng: 74 });
    expect(idx.find({ name: 'Brand New Trader', lat: 20.0005, lng: 74 }, DEFAULT_DUPLICATE_RULES)[0]?.id).toBe('new');
  });

  it('low-accuracy points skip the name-within-radius rule (§11.8.1 R-M3); exact matches still flag (P7-B7)', () => {
    const near = north(20, 73.79, 50);
    const rows = [{ id: 'a', name: 'Shree Ganesh Kirana', code: 'C-1', phone: '9876543210', lat: 20, lng: 73.79 }];
    // geocoded probe (PIN / city centroid, 2 000 m) with a similar name 50 m away → not flagged
    expect(findDuplicates({ name: 'Shri Ganesh Kirana', ...near, locationAccuracyM: 2000 }, rows)).toEqual([]);
    // ... but the same phone is flagged at any accuracy (exact match)
    expect(
      findDuplicates({ name: 'Shri Ganesh Kirana', phone: '+91 98765 43210', ...near, locationAccuracyM: 2000 }, rows),
    ).toMatchObject([{ id: 'a', matchedOn: ['phone'] }]);
    // the stored row is the coarse one → skipped as well
    expect(
      findDuplicates({ name: 'Shri Ganesh Kirana', ...near }, [{ ...rows[0]!, phone: null, locationAccuracyM: 2000 }]),
    ).toEqual([]);
    // accuracy exactly at the radius still counts as precise; unknown accuracy (null) is precise
    expect(findDuplicates({ name: 'Shri Ganesh Kirana', ...near, locationAccuracyM: 200 }, rows)[0]?.matchedOn).toEqual(
      ['name'],
    );
    expect(
      findDuplicates({ name: 'Shri Ganesh Kirana', ...near, locationAccuracyM: null }, rows)[0]?.matchedOn,
    ).toEqual(['name']);
    // the index answers the same
    const idx = new DuplicateIndex(200);
    rows.forEach((r) => idx.add(r));
    expect(idx.find({ name: 'Shri Ganesh Kirana', ...near, locationAccuracyM: 2000 }, DEFAULT_DUPLICATE_RULES)).toEqual(
      [],
    );
  });
});

describe('maxContacts (policy customer.maxContacts)', () => {
  it('uses the policy value within 1..20, else the default 5', async () => {
    const { maxContacts } = await import('./duplicates.js');
    expect(maxContacts({ maxContacts: 2 })).toBe(2);
    expect(maxContacts({ maxContacts: 20 })).toBe(20);
    expect(maxContacts({ maxContacts: 21 })).toBe(5);
    expect(maxContacts({ maxContacts: 0 })).toBe(5);
    expect(maxContacts({ maxContacts: 2.5 })).toBe(5);
    expect(maxContacts(null)).toBe(5);
  });
});
