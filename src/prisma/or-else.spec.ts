import { globSync, readFileSync } from 'node:fs';
import { orElse } from './or-else.js';

/** ON / WHERE / AND / OR, then a column compared with COALESCE, in either order */
const COLUMN = String.raw`(?:\w+|\$\{\w+\})\.\w+`;
const COMPARED = new RegExp(
  String.raw`\b(?:ON|WHERE|AND|OR)\s+\(?\s*(?:${COLUMN}\s*(?:=|IN \()\s*COALESCE\(|COALESCE\([^()]*\)\s*=\s*${COLUMN})`,
  'gi',
);
/** Joins of rows that the statement made itself: no table, no policy */
const OWN_ROWS = ['ON b.d0 = COALESCE('];

describe('COALESCE in a condition on a column', () => {
  it('is written as a CASE', () => {
    expect(orElse('a.x', 'b.y').sql).toBe('(CASE WHEN a.x IS NULL THEN b.y ELSE a.x END)');
  });

  it('takes columns only, because the first one stands in the statement twice', () => {
    for (const x of ['(SELECT 1)', 'now()', 'lower(a.x)', 'x', 'a.x::text', 'a.x; --'])
      for (const [a, b] of [
        [x, 'a.x'],
        ['a.x', x],
      ] as const)
        expect(() => orElse(a, b), x).toThrow('not a column');
  });

  it('is nowhere in the statements: PostgreSQL uses no index for it on a table with row-level security', () => {
    const found = globSync('src/**/*.ts', { exclude: (f) => String(f).includes('generated') })
      .filter((f) => !f.endsWith('.spec.ts') && !f.endsWith('or-else.ts'))
      .flatMap((f) => [...readFileSync(f, 'utf8').matchAll(COMPARED)].map((m) => `${f}: ${m[0]}`))
      .filter((x) => !OWN_ROWS.some((o) => x.includes(o)));
    expect(found).toEqual([]);
  });
});
