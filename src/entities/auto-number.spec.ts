import type { FormSchema } from '../form-engine/index.js';
import { type AutoNumber, autoNumberIssues, formatNumber, periodKey } from './auto-number.js';

const schema: FormSchema = {
  schemaVersion: 1,
  fields: [
    { key: 'assetNo', type: 'text' },
    { key: 'amount', type: 'currency' },
    { key: 'tag', type: 'text', required: true },
  ],
};
const A = (over: Partial<AutoNumber> = {}): AutoNumber => ({
  field: 'assetNo',
  pattern: '{PREFIX}-{YYYY}-{SEQ:5}',
  prefix: 'AST',
  reset: 'YEARLY',
  ...over,
});
const codes = (a: AutoNumber) =>
  autoNumberIssues(schema, a).map(
    (i) => `${i.path}:${i.code}:${typeof i.params?.reason === 'string' ? i.params.reason : ''}`,
  );

describe('auto-numbering (§11.9)', () => {
  it('formats tokens from the organization day; SEQ pads, larger numbers grow', () => {
    expect(formatNumber(A(), '2026-12-16', 42)).toBe('AST-2026-00042');
    expect(formatNumber(A(), '2026-12-16', 1234567)).toBe('AST-2026-1234567');
    expect(formatNumber(A({ pattern: 'WO/{YY}{MM}{DD}/{SEQ}' }), '2027-01-05', 7)).toBe('WO/270105/7');
    expect(formatNumber(A({ pattern: '#{SEQ:3}', prefix: undefined }), '2026-01-01', 9n)).toBe('#009');
  });
  it('period keys: NEVER → ALL, YEARLY → Yyyyy, MONTHLY → Myyyy-mm (reset boundaries)', () => {
    expect(periodKey('NEVER', '2026-12-31')).toBe('ALL');
    expect(periodKey('YEARLY', '2026-12-31')).toBe('Y2026');
    expect(periodKey('YEARLY', '2027-01-01')).toBe('Y2027');
    expect(periodKey('MONTHLY', '2026-12-31')).toBe('M2026-12');
    expect(periodKey('MONTHLY', '2027-01-01')).toBe('M2027-01');
  });
  it('accepts a valid definition', () => {
    expect(autoNumberIssues(schema, A())).toEqual([]);
    expect(
      autoNumberIssues(schema, A({ pattern: 'CL-{YYYY}{MM}-{SEQ:4}', reset: 'MONTHLY', prefix: undefined })),
    ).toEqual([]);
  });
  it('refuses broken patterns, resets without the period and unsuitable fields', () => {
    expect(codes(A({ pattern: 'AST-{YYYY}' }))).toContain('autoNumber.pattern:INVALID_AUTO_NUMBER_PATTERN:NO_SEQUENCE');
    expect(codes(A({ pattern: '{SEQ}-{SEQ}-{YYYY}' }))).toContain(
      'autoNumber.pattern:INVALID_AUTO_NUMBER_PATTERN:MULTIPLE_SEQUENCES',
    );
    expect(codes(A({ pattern: '{FOO}-{YYYY}-{SEQ}' }))).toContain(
      'autoNumber.pattern:INVALID_AUTO_NUMBER_PATTERN:UNKNOWN_TOKEN',
    );
    expect(codes(A({ pattern: 'A$-{YYYY}-{SEQ}' }))).toContain(
      'autoNumber.pattern:INVALID_AUTO_NUMBER_PATTERN:INVALID_CHARACTER',
    );
    expect(codes(A({ pattern: '{YYYY}-{SEQ:13}' }))).toContain(
      'autoNumber.pattern:INVALID_AUTO_NUMBER_PATTERN:SEQ_WIDTH',
    );
    expect(codes(A({ prefix: undefined }))).toContain('autoNumber.pattern:INVALID_AUTO_NUMBER_PATTERN:PREFIX_MISSING');
    expect(codes(A({ pattern: 'AST-{SEQ:5}' }))).toContain('autoNumber.reset:RESET_NEEDS_PERIOD:');
    expect(codes(A({ pattern: 'AST-{YYYY}-{SEQ:5}', reset: 'MONTHLY', prefix: undefined }))).toContain(
      'autoNumber.reset:RESET_NEEDS_PERIOD:',
    );
    expect(codes(A({ field: 'nope' }))).toContain('autoNumber.field:UNKNOWN_FIELD:');
    expect(codes(A({ field: 'amount' }))).toContain('autoNumber.field:NOT_AUTO_NUMBERABLE:TYPE');
    expect(codes(A({ field: 'tag' }))).toContain('autoNumber.field:NOT_AUTO_NUMBERABLE:required');
  });
});
