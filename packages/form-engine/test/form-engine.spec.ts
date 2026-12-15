import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import fc from 'fast-check';
import {
  applyLogic,
  checkLogic,
  checkSchema,
  clean,
  defaults,
  evaluate,
  type Field,
  type Fixture,
  type FormSchema,
  LogicError,
  LOGIC_OPERATORS,
  migrate,
  readPath,
  runFixture,
  toJsonSchema,
  uniqueFields,
  validate,
} from '../src/index.js';

const dir = path.resolve(import.meta.dirname, '..', 'fixtures');
const fixtures: Fixture[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .flatMap((f) => {
    const raw = JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as Fixture | Fixture[];
    return (Array.isArray(raw) ? raw : [raw]).map((fx) => ({ ...fx, name: `${f}: ${fx.name}` }));
  });

describe('form engine conformance fixtures (shared with web + mobile)', () => {
  it('has fixtures', () => expect(fixtures.length).toBeGreaterThanOrEqual(15));
  it.each(fixtures.map((f) => [f.name, f] as const))('%s', (_name, fx) => {
    expect(runFixture(fx)).toEqual([]);
  });
});

describe('JSONLogic subset', () => {
  const run = (l: unknown, d: unknown = {}) => applyLogic(l, d, { today: '2026-12-15' });
  it('supports the documented operators', () => {
    expect(run({ var: 'a.b' }, { a: { b: 2 } })).toBe(2);
    expect(run({ var: ['x', 9] })).toBe(9);
    expect(run({ missing: ['a', 'b'] }, { a: 1 })).toEqual(['b']);
    expect(run({ '==': [1, '1'] })).toBe(true);
    expect(run({ '===': [1, '1'] })).toBe(false);
    expect(run({ '!=': [1, 2] })).toBe(true);
    expect(run({ '!==': [1, 1] })).toBe(false);
    expect(run({ '<': [1, 2, 3] })).toBe(true);
    expect(run({ '<=': [1, 1] })).toBe(true);
    expect(run({ '>=': ['2026-12-15', '2026-12-01'] })).toBe(true);
    expect(run({ and: [true, 0] })).toBe(0);
    expect(run({ or: [false, 'x'] })).toBe('x');
    expect(run({ '!': [[]] })).toBe(true);
    expect(run({ '!!': ['0'] })).toBe(true);
    expect(run({ if: [false, 1, true, 2, 3] })).toBe(2);
    expect(run({ in: ['b', ['a', 'b']] })).toBe(true);
    expect(run({ in: ['ell', 'hello'] })).toBe(true);
    expect(run({ '+': [1, 2, 3] })).toBe(6);
    expect(run({ '-': [5] })).toBe(-5);
    expect(run({ '*': [2, 3] })).toBe(6);
    expect(run({ '/': [1, 0] })).toBeNull();
    expect(run({ '%': [7, 3] })).toBe(1);
    expect(run({ min: [3, 1, 2] })).toBe(1);
    expect(run({ max: [3, 1, 2] })).toBe(3);
    expect(run({ cat: ['a', 1, null] })).toBe('a1');
    expect(run({ substr: ['abcdef', -2] })).toBe('ef');
    expect(run({ merge: [[1], 2, [3]] })).toEqual([1, 2, 3]);
    expect(run({ some: [[1, 7], { '>': [{ var: '' }, 5] }] })).toBe(true);
    expect(run({ all: [[], true] })).toBe(false);
    expect(run({ none: [[1, 2], { '>': [{ var: '' }, 5] }] })).toBe(true);
    expect(run({ today: [] })).toBe('2026-12-15');
    expect(run({ daysBetween: ['2026-12-01', { today: [] }] })).toBe(14);
  });
  it('lists exactly the contract operators', () => {
    expect([...LOGIC_OPERATORS].sort()).toEqual(
      [
        'var',
        'missing',
        '==',
        '!=',
        '===',
        '!==',
        '>',
        '>=',
        '<',
        '<=',
        'and',
        'or',
        '!',
        '!!',
        'if',
        'in',
        '+',
        '-',
        '*',
        '/',
        '%',
        'min',
        'max',
        'cat',
        'substr',
        'merge',
        'some',
        'all',
        'none',
        'today',
        'daysBetween',
      ].sort(),
    );
  });
  it('rejects unknown operators with a path, and depth / size limits', () => {
    expect(checkLogic({ and: [{ method: ['x'] }] }, 'rule')).toEqual([
      { path: 'rule.and.0.method', code: 'UNSUPPORTED_OPERATOR', params: { operator: 'method' } },
    ]);
    let deep: unknown = { var: 'a' };
    for (let i = 0; i < 25; i++) deep = { '!': [deep] };
    expect(checkLogic(deep).map((i) => i.code)).toContain('LOGIC_TOO_DEEP');
    const wide = { and: Array.from({ length: 600 }, () => true) };
    expect(checkLogic(wide).map((i) => i.code)).toContain('LOGIC_TOO_LARGE');
    expect(checkLogic({ a: 1, b: 2 }).map((i) => i.code)).toEqual(['INVALID_LOGIC']);
    expect(() => applyLogic({ eval: ['1'] }, {})).toThrow(LogicError);
  });
  it('never reads the prototype chain', () => {
    expect(readPath({}, '__proto__')).toBeUndefined();
    expect(readPath({ a: {} }, 'a.constructor')).toBeUndefined();
    expect(applyLogic({ var: 'toString' }, {})).toBeNull();
    expect(applyLogic({ var: 'length' }, 'abc')).toBeNull();
  });
  it('stops expensive expressions (step budget)', () => {
    const big = Array.from({ length: 5000 }, (_, i) => i);
    const nested = { some: [{ var: 'xs' }, { some: [{ var: '$xs' }, { '>': [1, 2] }] }] };
    expect(() =>
      applyLogic({ all: [{ var: 'xs' }, { all: [{ merge: [big] }, { '<': [0, 1] }] }] }, { xs: big }),
    ).toThrow(LogicError);
    expect(applyLogic(nested, { xs: [1, 2] })).toBe(false);
  });
});

describe('schema helpers', () => {
  const schema: FormSchema = {
    schemaVersion: 1,
    fields: [
      { key: 'tag', type: 'text', unique: true, required: true },
      { key: 'flag', type: 'checkbox' },
      { key: 'tags', type: 'multiselect', options: [{ value: 'a' }] },
      { key: 'rows', type: 'repeat', fields: [{ key: 'x', type: 'text' }] },
      { key: 'n', type: 'number', default: 3 },
      { key: 'hdr', type: 'section' },
    ],
  };
  it('defaults, unique fields, schema check', () => {
    expect(defaults(schema)).toEqual({ flag: false, tags: [], rows: [], n: 3 });
    expect(uniqueFields(schema)).toEqual(['tag']);
    expect(checkSchema(schema)).toEqual([]);
    expect(checkSchema({ schemaVersion: 2, fields: [] }).map((i) => i.code)).toContain('UNSUPPORTED_VERSION');
    expect(checkSchema(null)).toEqual([{ path: '', code: 'INVALID_SCHEMA' }]);
  });
  it('migrate returns v1 unchanged and refuses unknown versions', () => {
    expect(migrate(schema)).toBe(schema);
    expect(() => migrate({ schemaVersion: 7, fields: [] })).toThrow();
  });
});

// ───────────────────────────── Property tests ─────────────────────────────

const fieldArb: fc.Arbitrary<Field> = fc
  .record({
    key: fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f'),
    type: fc.constantFrom<Field['type']>('text', 'number', 'decimal', 'checkbox', 'date', 'dropdown', 'calculated'),
    required: fc.boolean(),
    hidden: fc.boolean(),
    vis: fc.option(fc.constantFrom('a', 'b', 'c'), { nil: undefined }),
  })
  .map(({ key, type, required, hidden, vis }) => {
    const f: Field = { key, type, required, hidden };
    if (type === 'dropdown') f.options = [{ value: 'X' }, { value: 'Y' }];
    if (type === 'calculated') f.expression = { '+': [{ var: key === 'a' ? 'b' : 'a' }, 1] };
    if (vis) f.visibleIf = { '!!': { var: vis } };
    return f;
  });
// Only schemas the studio would save (no calculation / visibility cycles): the invariants hold for those.
const schemaArb = fc
  .uniqueArray(fieldArb, { selector: (f) => f.key, minLength: 1, maxLength: 6 })
  .map((fields): FormSchema => ({ schemaVersion: 1, fields }))
  .filter((schema) => checkSchema(schema).length === 0);
const valueArb = fc.oneof(
  fc.string({ maxLength: 8 }),
  fc.integer(),
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.boolean(),
  fc.constant(null),
  fc.constantFrom('X', 'Y', '2026-12-15'),
);
const valuesArb = fc.dictionary(fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f', 'zz'), valueArb);

describe('form engine invariants (property tests)', () => {
  it('evaluate never throws, and hidden fields never carry errors', () => {
    fc.assert(
      fc.property(schemaArb, valuesArb, (schema, values) => {
        const ev = evaluate(schema, values);
        for (const e of ev.errors) expect(ev.visible[e.path]).toBe(true);
        for (const [p, req] of Object.entries(ev.required)) if (req) expect(ev.visible[p]).toBe(true);
      }),
      { numRuns: 400 },
    );
  });
  it('clean keeps only visible known fields and is idempotent', () => {
    fc.assert(
      fc.property(schemaArb, valuesArb, (schema, values) => {
        const ev = evaluate(schema, values);
        const once = clean(schema, values);
        for (const k of Object.keys(once)) {
          expect(schema.fields.some((f) => f.key === k)).toBe(true);
          expect(ev.visible[k]).toBe(true);
        }
        // Idempotent whenever cleaning does not change what is visible (a condition may read a stripped value).
        if (JSON.stringify(evaluate(schema, once).visible) === JSON.stringify(ev.visible))
          expect(clean(schema, once)).toEqual(once);
      }),
      { numRuns: 400 },
    );
  });
  it('validate(cleaned) = validate(values) (stripping hidden values never changes the verdict)', () => {
    fc.assert(
      fc.property(schemaArb, valuesArb, (schema, values) => {
        const a = validate(schema, values)
          .map((e) => `${e.path}:${e.code}`)
          .sort();
        const b = validate(schema, clean(schema, values))
          .map((e) => `${e.path}:${e.code}`)
          .sort();
        // Cleaning may remove a hidden field that another condition reads; only compare when visibility is stable.
        const va = evaluate(schema, values).visible;
        const vb = evaluate(schema, clean(schema, values)).visible;
        if (JSON.stringify(va) === JSON.stringify(vb)) expect(b).toEqual(a);
      }),
      { numRuns: 300 },
    );
  });
  it('AJV accepts every cleaned value set the engine accepts (toJsonSchema is not stricter)', () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    fc.assert(
      fc.property(schemaArb, valuesArb, (schema, values) => {
        const cleaned = clean(schema, values);
        if (validate(schema, cleaned).length) return;
        const check = ajv.compile(toJsonSchema(schema));
        expect(check(cleaned)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});
