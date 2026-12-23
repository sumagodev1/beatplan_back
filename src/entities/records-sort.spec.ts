import { AppError } from '../common/errors/app-error.js';
import type { EntityDefinition } from './entity-definition.js';
import { decodeSortCursor, encodeSortCursor, sortSpec } from './entity-records.service.js';

/** Phase 10 (PHASE10_CONTRACT §7.2): server-side sort of record lists — which keys sort, cursor round trip. */
const def = {
  schema: {
    schemaVersion: 1,
    fields: [
      { key: 'name', type: 'text' },
      { key: 'amount', type: 'currency' },
      { key: 'purchasedOn', type: 'date' },
      { key: 'seenAt', type: 'datetime' },
      { key: 'kind', type: 'dropdown', options: [{ value: 'A' }] },
      { key: 'photos', type: 'photo' },
      { key: 'parts', type: 'repeat', fields: [{ key: 'sku', type: 'text' }] },
    ],
  },
} as unknown as EntityDefinition;

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof AppError ? `${e.code}:${JSON.stringify(e.details)}` : String(e);
  }
  return 'ok';
};

describe('records sort (Phase 10 §7.2)', () => {
  it('system keys and top-level scalar fields sort; default updatedAt desc', () => {
    expect(sortSpec(def)).toMatchObject({ key: 'updatedAt', order: 'desc', cast: 'timestamptz' });
    expect(sortSpec(def, 'createdAt', 'asc')).toMatchObject({ key: 'createdAt', order: 'asc' });
    expect(sortSpec(def, 'status')).toMatchObject({ cast: 'text' });
    expect(sortSpec(def, 'name').cast).toBe('text');
    expect(sortSpec(def, 'amount').cast).toBe('numeric');
    expect(sortSpec(def, 'purchasedOn').cast).toBe('date');
    expect(sortSpec(def, 'seenAt').cast).toBe('timestamptz');
    expect(sortSpec(def, 'kind').cast).toBe('text');
  });
  it('media, repeat, nested and unknown fields → 400 NOT_SORTABLE', () => {
    for (const k of ['photos', 'parts', 'sku', 'nope'])
      expect(code(() => sortSpec(def, k))).toBe('VALIDATION_FAILED:[{"path":"sort","code":"NOT_SORTABLE"}]');
  });
  it('cursor round trip; a cursor of another sort / order or a forged one is refused', () => {
    const s = sortSpec(def, 'amount', 'asc');
    const id = '5f0c1e5a-2b7e-4b9b-8f1e-000000000010';
    expect(decodeSortCursor(encodeSortCursor(s, false, '12.5', id), s)).toEqual({ n: false, v: '12.5', id });
    expect(decodeSortCursor(encodeSortCursor(s, true, null, id), s)).toEqual({ n: true, v: null, id });
    const other = sortSpec(def, 'amount', 'desc');
    const bad = 'VALIDATION_FAILED:[{"path":"cursor","code":"INVALID"}]';
    expect(code(() => decodeSortCursor(encodeSortCursor(s, false, '1', id), other))).toBe(bad);
    expect(code(() => decodeSortCursor('s.' + Buffer.from('[1]').toString('base64url'), s))).toBe(bad);
    expect(code(() => decodeSortCursor(encodeSortCursor(s, false, null, id), s))).toBe(bad);
    expect(code(() => decodeSortCursor(encodeSortCursor(s, false, '1', "x' OR 1=1"), s))).toBe(bad);
  });
});

describe('sort cursor values (review L1 / L2)', () => {
  const id = '5f0c1e5a-2b7e-4b9b-8f1e-000000000010';
  const bad = 'VALIDATION_FAILED:[{"path":"cursor","code":"INVALID"}]';
  it('a value that does not cast to the sort type is a 400, never a query error', () => {
    const num = sortSpec(def, 'amount', 'asc');
    for (const v of ['abc', '1-2', '1.', '.5', '1e5', ''])
      expect(code(() => decodeSortCursor(encodeSortCursor(num, false, v, id), num))).toBe(bad);
    for (const v of ['12', '-3.25', '0']) expect(decodeSortCursor(encodeSortCursor(num, false, v, id), num).v).toBe(v);
    const d = sortSpec(def, 'purchasedOn', 'asc');
    for (const v of ['2027-02-31', '2027-13-01', '27-01-01', 'x'])
      expect(code(() => decodeSortCursor(encodeSortCursor(d, false, v, id), d))).toBe(bad);
    expect(decodeSortCursor(encodeSortCursor(d, false, '2028-02-29', id), d).v).toBe('2028-02-29');
    const t = sortSpec(def, 'seenAt', 'desc');
    for (const v of ['2027-01-10 09:00:00.123+05:30', '2027-01-10 09:00:00+00', '2027-01-10T09:00:00.000Z'])
      expect(decodeSortCursor(encodeSortCursor(t, false, v, id), t).v).toBe(v);
    for (const v of ['2027-01-10Tgarbage', '2027-02-30 09:00:00+00', 'now'])
      expect(code(() => decodeSortCursor(encodeSortCursor(t, false, v, id), t))).toBe(bad);
    const u = sortSpec(def, 'updatedAt', 'asc');
    expect(code(() => decodeSortCursor(encodeSortCursor(u, false, 'abc', id), u))).toBe(bad);
  });
  it('the numeric pattern keeps its backslash-free dot class (a tagged template would drop "\\.")', () => {
    const sql = sortSpec(def, 'amount').expr.sql;
    expect(sql).toContain("'^-?[0-9]+([.][0-9]+)?$'");
    expect(sortSpec(def, 'purchasedOn').expr.sql).toContain('pg_input_is_valid');
  });
});
