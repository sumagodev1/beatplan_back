import { describe, expect, it } from 'vitest';
import { formulaSql } from './formula-sql.js';

const RATIO = {
  kind: 'RATIO',
  numerator: { tracked_minutes: 1 },
  denominator: { expected_minutes: 1 },
  scale: 100,
} as const;

describe('formulaSql', () => {
  it('writes a percentage of daily columns for one row and for many', () => {
    const f = formulaSql(RATIO, 'f')!;
    expect(f.value.sql).toContain('f."tracked_minutes"');
    expect(f.value.sql).not.toContain('sum(');
    expect(f.value.sql).toContain('CASE WHEN');
    expect(f.total.sql).toContain('sum(f."expected_minutes")');
    // weights and scale are parameters, never text
    expect(f.value.values).toEqual(expect.arrayContaining(['100', '1']));
  });

  it('writes a sum without a division', () => {
    const f = formulaSql({ kind: 'SUM', numerator: { completed_visits: 2 }, scale: 1 }, 'r')!;
    expect(f.value.sql).not.toContain('CASE');
    expect(f.value.values).toEqual(['1', '2']);
  });

  it.each([
    ['nothing', null],
    ['a score', { kind: 'COMPOSITE', components: { attendance_pct: 1 }, scale: 1 }],
    ['a target', { kind: 'TARGET', numerator: { actual: 1 }, denominator: { target: 1 }, scale: 100 }],
    ['a figure of a whole period', { kind: 'SUM', numerator: { customers_visited: 1 }, scale: 1 }],
    ['a field of a form', { kind: 'SUM', numerator: { 'field:amount': 1 }, scale: 1 }],
    ['a ratio without a base', { kind: 'RATIO', numerator: { tracked_minutes: 1 }, scale: 100 }],
  ] as const)('leaves %s to the engine', (_n, f) => {
    expect(formulaSql(f as Parameters<typeof formulaSql>[0], 'f')).toBeNull();
  });
});
