import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import fc from 'fast-check';
import {
  applyLogic,
  buildContextData,
  checkLogic,
  CTX_KEYS,
  ENGINE_VERSION,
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
  EVAL_BUDGET,
  isStepMultiple,
  patternIssue,
  readOnlyViolations,
  readPath,
  REGEX_MAX_INPUT,
  runFixture,
  SCHEMA_LIMITS,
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

describe('engine version and $ctx (1.2.0)', () => {
  it('ENGINE_VERSION equals package.json version; 16 fixture files', () => {
    const pkg = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(ENGINE_VERSION).toBe(pkg.version);
    expect(readdirSync(dir).filter((f) => f.endsWith('.json'))).toHaveLength(16);
  });
  it('buildContextData gives the documented shape (roles sorted + unique, channel WEB | MOBILE | null)', () => {
    const c = buildContextData({ userId: 'u1', roles: ['MANAGER', 'AUDITOR', 'MANAGER'], channel: 'MOBILE' });
    expect(Object.keys(c).sort()).toEqual([...CTX_KEYS].sort());
    expect(c).toEqual({
      user: { id: 'u1' },
      userId: 'u1',
      state: null,
      entityKey: null,
      recordId: null,
      roles: ['AUDITOR', 'MANAGER'],
      channel: 'MOBILE',
    });
    expect(buildContextData({ channel: 'TV' as never, roles: 'x' as never })).toMatchObject({
      userId: null,
      roles: [],
      channel: null,
    });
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
  it('more than 300 fields is TOO_MANY_FIELDS; exactly 300 is fine', () => {
    const many = (n: number): FormSchema => ({
      schemaVersion: 1,
      fields: Array.from({ length: n }, (_, i) => ({ key: `f${i}`, type: 'text' as const })),
    });
    expect(checkSchema(many(300))).toEqual([]);
    expect(checkSchema(many(301)).map((i) => `${i.path}:${i.code}`)).toEqual(['fields:TOO_MANY_FIELDS']);
  });
  it('every save-time issue code documented in §11.1 has a shared fixture or a unit case here', () => {
    const fixtureCodes = new Set(
      fixtures.flatMap((f) => (f.expected.schemaIssues ?? []).map((s) => s.split(':').pop())),
    );
    const unitOnly = new Set(['INVALID_SCHEMA', 'TOO_MANY_FIELDS']);
    for (const code of [
      'INVALID_SCHEMA',
      'UNSUPPORTED_VERSION',
      'INVALID_FIELD',
      'INVALID_KEY',
      'DUPLICATE_KEY',
      'UNKNOWN_TYPE',
      'UNKNOWN_SECTION',
      'UNSAFE_PATTERN',
      'INVALID_PATTERN',
      'INVALID_OPTIONS',
      'DUPLICATE_OPTION',
      'INVALID_LOOKUP',
      'EXPRESSION_REQUIRED',
      'CALCULATION_CYCLE',
      'VISIBILITY_CYCLE',
      'MIN_GREATER_THAN_MAX',
      'REPEAT_TOO_DEEP',
      'TOO_MANY_FIELDS',
      'UNSUPPORTED_OPERATOR',
      'LOGIC_TOO_DEEP',
      'LOGIC_TOO_LARGE',
      'INVALID_LOGIC',
    ])
      expect(fixtureCodes.has(code) || unitOnly.has(code), code).toBe(true);
  });
  it('every documented JSONLogic operator appears in at least one shared fixture', () => {
    const used = new Set<string>();
    const walk = (n: unknown): void => {
      if (Array.isArray(n)) n.forEach(walk);
      else if (n && typeof n === 'object')
        for (const [k, v] of Object.entries(n)) {
          used.add(k);
          walk(v);
        }
    };
    fixtures.forEach((f) => walk(f.schema));
    expect(LOGIC_OPERATORS.filter((op) => !used.has(op))).toEqual([]);
  });
  it('migrate returns v1 unchanged and refuses unknown versions', () => {
    expect(migrate(schema)).toBe(schema);
    expect(() => migrate({ schemaVersion: 7, fields: [] })).toThrow();
  });
});

// ───────────────────────────── Review fixes (2026-12-16) ─────────────────────────────

describe('pattern safety, budgets, read-only, steps, instants', () => {
  it('refuses catastrophic / non-linear patterns and keeps the common ones', () => {
    for (const p of [
      '((a+))+',
      '(a|a)+',
      '(a|aa)+b',
      '\\d*\\d*\\d*\\d*x',
      '(a?){25}a{25}',
      '(?:(?:a)+)+',
      '(a)\\1',
      '(?=a)a',
    ])
      expect([p, patternIssue(p)]).toEqual([p, 'UNSAFE_PATTERN']);
    for (const p of [
      '[0-9]{10}',
      '[^@\\s]+@[^@\\s]+\\.[^@\\s]+',
      '(\\d{3}-){2}\\d{4}',
      '\\d+(\\.\\d{1,2})?',
      'AST-[0-9]{4,}',
    ])
      expect([p, patternIssue(p)]).toEqual([p, null]);
    expect(patternIssue('(')).toBe('INVALID_PATTERN');
    expect(patternIssue('a'.repeat(201))).toBe('UNSAFE_PATTERN');
  });
  it('caps the input a pattern is tested on and uses the injected engine', () => {
    const schema: FormSchema = { schemaVersion: 1, fields: [{ key: 'c', type: 'text', regex: '[a-z]+' }] };
    expect(validate(schema, { c: 'a'.repeat(1001) })).toEqual([
      { path: 'c', code: 'MAX', params: { kind: 'length', limit: REGEX_MAX_INPUT } },
    ]);
    const seen: string[] = [];
    const errs = validate(schema, { c: 'abc' }, { regex: (src) => (seen.push(src), { test: () => false }) });
    expect(seen).toEqual(['^(?:[a-z]+)$']);
    expect(errs.map((e) => e.code)).toEqual(['PATTERN']);
    // An unsafe stored pattern is skipped by the client (the server checks with RE2), never run natively.
    const unsafe = { schemaVersion: 1, fields: [{ key: 'c', type: 'text', regex: '(a+)+' }] } as FormSchema;
    const t = Date.now();
    expect(validate(unsafe, { c: `${'a'.repeat(40)}!` })).toEqual([]);
    expect(Date.now() - t).toBeLessThan(200);
  });
  it('one step budget per call: a form that is too expensive → TOO_COMPLEX, quickly', () => {
    const cond = { none: [{ var: 'arr' }, { '==': [{ var: '' }, 'zzz'] }] };
    const fields: Field[] = [
      { key: 'arr', type: 'multiselect', options: Array.from({ length: 500 }, (_, i) => ({ value: `v${i}` })) },
    ];
    for (let i = 0; i < 290; i++)
      fields.push({ key: `f${i}`, type: 'text', visibleIf: cond, requiredIf: cond, readOnlyIf: cond });
    const schema: FormSchema = { schemaVersion: 1, fields };
    const values: Record<string, unknown> = { arr: Array.from({ length: 500 }, (_, i) => `v${i}`) };
    for (let i = 0; i < 290; i++) values[`f${i}`] = 'x';
    const t = Date.now();
    const cleaned = clean(schema, values);
    const errors = validate(schema, cleaned);
    expect(Date.now() - t).toBeLessThan(1500);
    expect(errors.map((e) => e.code)).toContain('TOO_COMPLEX');
    // Oversized lists are refused before any expression runs.
    const big = { ...values, arr: Array.from({ length: 5000 }, (_, i) => `v${i % 500}`) };
    const t2 = Date.now();
    expect(validate(schema, big)).toEqual([
      { path: 'arr', code: 'MAX', params: { kind: 'count', limit: SCHEMA_LIMITS.maxListItems } },
    ]);
    expect(Date.now() - t2).toBeLessThan(100);
    expect(EVAL_BUDGET).toBeGreaterThan(100_000);
  });
  it('calculated chains in reverse field order settle in one pass (topological)', () => {
    const fields: Field[] = [];
    for (let i = 5; i >= 1; i--)
      fields.push({ key: `c${i}`, type: 'calculated', expression: { '+': [{ var: `c${i - 1}` }, 1] } });
    fields.push({ key: 'c0', type: 'number' });
    const ev = evaluate({ schemaVersion: 1, fields }, { c0: 10 });
    expect(ev.calculated).toEqual({ c1: 11, c2: 12, c3: 13, c4: 14, c5: 15 });
  });
  it('hidden calculated values never feed other conditions or calculations', () => {
    const schema: FormSchema = {
      schemaVersion: 1,
      fields: [
        { key: 'show', type: 'checkbox' },
        { key: 'base', type: 'number' },
        { key: 'subtotal', type: 'calculated', expression: { '*': [{ var: 'base' }, 2] }, visibleIf: { var: 'show' } },
        { key: 'total', type: 'calculated', expression: { '+': [{ var: 'subtotal' }, 1] } },
        { key: 'note', type: 'text', visibleIf: { '>': [{ var: 'subtotal' }, 5] } },
      ],
    };
    const ev = evaluate(schema, { show: false, base: 10, note: 'x' });
    expect(ev.calculated).toEqual({ total: 1 });
    expect(ev.visible.note).toBe(false);
    expect(evaluate(schema, { show: true, base: 10 }).calculated).toEqual({ subtotal: 20, total: 21 });
  });
  it('step is checked on scaled integers (large amounts with 0.01 never fail)', () => {
    expect(isStepMultiple(1234567.89, 0.01)).toBe(true);
    expect(isStepMultiple(9_999_999.99, 0.01)).toBe(true);
    expect(isStepMultiple(0.3, 0.1)).toBe(true);
    expect(isStepMultiple(1234567.891, 0.01)).toBe(false);
    expect(isStepMultiple(10, 0.25)).toBe(true);
    expect(isStepMultiple(10.3, 0.25)).toBe(false);
    expect(isStepMultiple(1e-7 * 3, 1e-7)).toBe(true);
  });
  it('datetime bounds compare instants, time bounds seconds', () => {
    const schema: FormSchema = {
      schemaVersion: 1,
      fields: [
        { key: 'at', type: 'datetime', min: '2026-12-16T05:00:00Z' },
        { key: 't', type: 'time', max: '18:00' },
      ],
    };
    // 10:00+05:30 = 04:30Z → before the minimum (string comparison would have said after).
    expect(validate(schema, { at: '2026-12-16T10:00:00+05:30' }).map((e) => e.code)).toEqual(['MIN']);
    expect(validate(schema, { at: '2026-12-16T11:00:00+05:30' })).toEqual([]);
    expect(validate(schema, { t: '18:00:01' }).map((e) => e.code)).toEqual(['MAX']);
    expect(validate(schema, { t: '18:00:00' })).toEqual([]);
  });
  it('Object.prototype names are refused as keys and never read from values', () => {
    for (const key of ['constructor', 'toString', 'valueOf', 'hasOwnProperty'])
      expect(checkSchema({ schemaVersion: 1, fields: [{ key, type: 'text' }] })).toEqual([
        { path: 'fields.0.key', code: 'INVALID_KEY', params: { reason: 'RESERVED' } },
      ]);
    // A stored schema with such a key (saved before the check) never picks up an inherited member.
    const legacy = { schemaVersion: 1, fields: [{ key: 'toString', type: 'text', required: true }] } as FormSchema;
    expect(validate(legacy, {}).map((e) => e.code)).toEqual(['REQUIRED']);
    expect(clean(legacy, {})).toEqual({});
  });
  it('readOnly / readOnlyIf are enforced on the stored values (READ_ONLY)', () => {
    const schema: FormSchema = {
      schemaVersion: 1,
      fields: [
        { key: 'name', type: 'text' },
        { key: 'score', type: 'number', readOnly: true, default: 0 },
        { key: 'amount', type: 'currency', readOnlyIf: { '==': [{ var: '$ctx.state' }, 'ISSUED'] } },
        {
          key: 'lines',
          type: 'repeat',
          fields: [
            { key: 'sku', type: 'text', readOnly: true },
            { key: 'qty', type: 'number' },
          ],
        },
      ],
    };
    // Create: stored = defaults.
    expect(readOnlyViolations(schema, { name: 'a', score: 999 }, defaults(schema))).toEqual([
      { path: 'score', code: 'READ_ONLY' },
    ]);
    expect(readOnlyViolations(schema, { name: 'a', score: 0 }, defaults(schema))).toEqual([]);
    const stored = { name: 'a', score: 0, amount: 9000, lines: [{ sku: 'X', qty: 1 }] };
    const issued = { data: { state: 'ISSUED' } };
    expect(readOnlyViolations(schema, { amount: 9_000_000 }, stored, issued)).toEqual([
      { path: 'amount', code: 'READ_ONLY' },
    ]);
    expect(readOnlyViolations(schema, { amount: null }, stored, issued)).toEqual([
      { path: 'amount', code: 'READ_ONLY' },
    ]);
    expect(readOnlyViolations(schema, { amount: 9000, name: 'b' }, stored, issued)).toEqual([]);
    expect(readOnlyViolations(schema, { amount: 1 }, stored, { data: { state: 'DRAFT' } })).toEqual([]);
    expect(
      readOnlyViolations(
        schema,
        {
          lines: [
            { sku: 'Y', qty: 1 },
            { sku: 'Z', qty: 2 },
          ],
        },
        stored,
      ).map((e) => e.path),
    ).toEqual(['lines.0.sku', 'lines.1.sku']);
    expect(readOnlyViolations(schema, { lines: [{ sku: 'X', qty: 5 }, { qty: 2 }] }, stored)).toEqual([]);
    expect(readOnlyViolations(schema, { name: 'z' }, stored, {}, new Map([['name', 'APPROVED']]))).toEqual([
      { path: 'name', code: 'READ_ONLY', params: { reason: 'APPROVED' } },
    ]);
  });
  it('maxRows above the ceiling is refused at save; repeat levels get their own cycle checks', () => {
    const issues = checkSchema({
      schemaVersion: 1,
      fields: [
        {
          key: 'rows',
          type: 'repeat',
          maxRows: 5000,
          fields: [
            { key: 'a', type: 'calculated', expression: { var: 'b' } },
            { key: 'b', type: 'calculated', expression: { var: 'a' } },
          ],
        },
      ],
    }).map((i) => `${i.path}:${i.code}`);
    expect(issues).toEqual(
      expect.arrayContaining([
        'fields.0.maxRows:INVALID_FIELD',
        'fields.0.fields.0.expression:CALCULATION_CYCLE',
        'fields.0.fields.1.expression:CALCULATION_CYCLE',
      ]),
    );
  });
});

// ───────────────────────────── Property tests ─────────────────────────────

const KEYS = ['a', 'b', 'c', 'd', 'e', 'f', 'g'] as const;
const fieldArb: fc.Arbitrary<Field> = fc
  .record({
    key: fc.constantFrom(...KEYS),
    type: fc.constantFrom<Field['type']>(
      'text',
      'number',
      'decimal',
      'checkbox',
      'date',
      'dropdown',
      'calculated',
      'multiselect',
    ),
    required: fc.boolean(),
    hidden: fc.boolean(),
    vis: fc.option(fc.constantFrom(...KEYS), { nil: undefined }),
    negate: fc.boolean(),
    ref: fc.constantFrom(...KEYS),
    reqIf: fc.option(fc.constantFrom(...KEYS), { nil: undefined }),
  })
  .map(({ key, type, required, hidden, vis, negate, ref, reqIf }) => {
    const f: Field = { key, type, required, hidden };
    if (type === 'dropdown' || type === 'multiselect') f.options = [{ value: 'X' }, { value: 'Y' }];
    if (type === 'calculated') f.expression = { '+': [{ var: ref }, 1] };
    if (vis) f.visibleIf = negate ? { '!': { var: vis } } : { '!!': { var: vis } };
    if (reqIf) f.requiredIf = { '!!': { var: reqIf } };
    return f;
  });
const repeatArb: fc.Arbitrary<Field> = fc
  .uniqueArray(fieldArb, { selector: (f) => f.key, minLength: 1, maxLength: 3 })
  .map((fields) => ({ key: 'rows', type: 'repeat', fields, maxRows: 3 }));
// Only schemas the studio would save (no calculation / visibility cycles): the invariants hold for those — always.
const schemaArb = fc
  .tuple(
    fc.uniqueArray(fieldArb, { selector: (f) => f.key, minLength: 1, maxLength: 7 }),
    fc.option(repeatArb, { nil: undefined }),
  )
  .map(([fields, rep]): FormSchema => ({ schemaVersion: 1, fields: rep ? [...fields, rep] : fields }))
  .filter((schema) => checkSchema(schema).length === 0);
/** A chain of calculated fields in a random order (c_i = c_{i-1} + 1), the base input somewhere in between. */
const chainArb = fc.tuple(fc.integer({ min: 2, max: 7 }), fc.integer({ min: 0, max: 1_000_000 })).chain(([n, seed]) =>
  fc
    .shuffledSubarray<Field>(
      [
        { key: 'x0', type: 'number' },
        ...Array.from({ length: n }, (_, i): Field => ({
          key: `x${i + 1}`,
          type: 'calculated',
          expression: { '+': [{ var: `x${i}` }, 1] },
        })),
      ],
      { minLength: n + 1, maxLength: n + 1 },
    )
    .map((fields) => ({ fields, n, seed })),
);
const valueArb = fc.oneof(
  fc.string({ maxLength: 8 }),
  fc.integer(),
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.boolean(),
  fc.constant(null),
  fc.constant(''),
  fc.constantFrom('X', 'Y', '2026-12-15'),
  fc.constantFrom(['X'], ['X', 'Y'], []),
);
const rowArb = fc.dictionary(fc.constantFrom(...KEYS), valueArb);
const valuesArb = fc
  .tuple(
    fc.dictionary(fc.constantFrom(...KEYS, 'zz'), valueArb),
    fc.option(fc.array(rowArb, { maxLength: 4 }), { nil: undefined }),
  )
  .map(([v, rows]) => (rows ? { ...v, rows } : v));
const codes = (errors: { path: string; code: string }[]) => errors.map((e) => `${e.path}:${e.code}`).sort();

describe('form engine invariants (property tests)', () => {
  it('evaluate never throws; errors and required only on visible paths', () => {
    fc.assert(
      fc.property(schemaArb, valuesArb, (schema, values) => {
        const ev = evaluate(schema, values);
        for (const e of ev.errors)
          if (e.path && e.code !== 'TOO_COMPLEX')
            expect(
              ev.visible[e.path.split('.').length > 1 && !ev.visible[e.path] ? e.path.split('.')[0]! : e.path],
            ).toBe(true);
        for (const [p, req] of Object.entries(ev.required)) if (req) expect(ev.visible[p]).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
  it('clean keeps only visible known fields, is idempotent and never changes visibility', () => {
    fc.assert(
      fc.property(schemaArb, valuesArb, (schema, values) => {
        const ev = evaluate(schema, values);
        const once = clean(schema, values);
        for (const k of Object.keys(once)) {
          expect(schema.fields.some((f) => f.key === k)).toBe(true);
          expect(ev.visible[k]).toBe(true);
        }
        expect(evaluate(schema, once).visible).toEqual(
          Object.fromEntries(
            Object.entries(ev.visible).filter(([p]) => !/\.\d+\./.test(p) || p in evaluate(schema, once).visible),
          ),
        );
        expect(clean(schema, once)).toEqual(once);
      }),
      { numRuns: 500 },
    );
  });
  it('validate(cleaned) = validate(values): stripping hidden values never changes the verdict', () => {
    fc.assert(
      fc.property(schemaArb, valuesArb, (schema, values) => {
        // Rows that are not objects are TYPE errors before cleaning and kept as is by clean.
        expect(codes(validate(schema, clean(schema, values)))).toEqual(codes(validate(schema, values)));
      }),
      { numRuns: 400 },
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
  it('calculated chains give the same values in any field order', () => {
    fc.assert(
      fc.property(chainArb, fc.integer({ min: -1000, max: 1000 }), ({ fields, n }, x0) => {
        const schema: FormSchema = { schemaVersion: 1, fields };
        expect(checkSchema(schema)).toEqual([]);
        const ev = evaluate(schema, { x0 });
        for (let i = 1; i <= n; i++) expect(ev.calculated[`x${i}`]).toBe(x0 + i);
      }),
      { numRuns: 200 },
    );
  });
  it('readOnlyViolations: unchanged values never violate; any change of a static read-only value does', () => {
    fc.assert(
      fc.property(schemaArb, valuesArb, valueArb, (schema, values, other) => {
        const stored = clean(schema, values);
        expect(readOnlyViolations(schema, stored, stored)).toEqual([]);
        const ro = schema.fields.find((f) => f.type !== 'calculated' && f.type !== 'repeat');
        if (!ro) return;
        const s2: FormSchema = {
          ...schema,
          fields: schema.fields.map((f) => (f === ro ? { ...f, readOnly: true } : f)),
        };
        const norm = (v: unknown) => JSON.stringify(v === null || v === '' ? undefined : v);
        const changed = norm(other) !== norm(stored[ro.key]);
        const got = readOnlyViolations(s2, { [ro.key]: other }, stored).map((e) => e.path);
        expect(got).toEqual(changed ? [ro.key] : []);
      }),
      { numRuns: 300 },
    );
  });
});
