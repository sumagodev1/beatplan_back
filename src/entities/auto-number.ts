import type { Field, FormSchema } from '../form-engine/index.js';

/**
 * Auto-numbering of entity records (PHASE6_CONTRACT §11.9, S01-542, A2.3 "order no., claim no., work order no.").
 * The definition names a top-level text field, a pattern and when the sequence restarts; the server assigns the
 * number on create (API and CSV import) from a per-organization / entity / period counter row locked FOR UPDATE.
 *
 * Pattern tokens: `{PREFIX}` (the definition's `prefix`), `{YYYY}`, `{YY}`, `{MM}`, `{DD}` (organization day),
 * `{SEQ}` (no padding) or `{SEQ:n}` (zero-padded to n digits, 1–12; larger numbers simply grow). Exactly one SEQ.
 * Literal characters: letters, digits, `-`, `_`, `/`, `.`, `#` and space.
 */
export type AutoNumberReset = 'NEVER' | 'YEARLY' | 'MONTHLY';
export type AutoNumber = { field: string; pattern: string; prefix?: string; reset: AutoNumberReset };

export const AUTO_NUMBER_PATTERN_MAX = 60;
const TOKEN = /\{([A-Z]+)(?::(\d+))?\}/g;
const LITERAL = /^[A-Za-z0-9\-_/.# ]*$/;
const DATE_TOKENS = new Set(['YYYY', 'YY', 'MM', 'DD']);
/** Field properties an auto-numbered field may not carry (the server sets the value after validation). */
const FORBIDDEN_PROPS = [
  'required',
  'requiredIf',
  'visibleIf',
  'readOnlyIf',
  'default',
  'regex',
  'minLength',
  'maxLength',
] as const;

export type AutoNumberIssue = { path: string; code: string; params?: Record<string, unknown> };

/** Save-time checks (paths relative to the definition): pattern grammar, reset vs date tokens, the target field. */
export function autoNumberIssues(schema: FormSchema, a: AutoNumber): AutoNumberIssue[] {
  const issues: AutoNumberIssue[] = [];
  const pat = (reason: string, params: Record<string, unknown> = {}) =>
    issues.push({ path: 'autoNumber.pattern', code: 'INVALID_AUTO_NUMBER_PATTERN', params: { reason, ...params } });
  const tokens: { name: string; width: number | null }[] = [];
  for (const m of a.pattern.matchAll(TOKEN)) tokens.push({ name: m[1]!, width: m[2] ? Number(m[2]) : null });
  const literal = a.pattern.replace(TOKEN, '');
  if (a.pattern.length > AUTO_NUMBER_PATTERN_MAX) pat('TOO_LONG', { max: AUTO_NUMBER_PATTERN_MAX });
  if (!LITERAL.test(literal)) pat('INVALID_CHARACTER');
  for (const t of tokens) {
    if (t.name === 'SEQ') {
      if (t.width !== null && (t.width < 1 || t.width > 12)) pat('SEQ_WIDTH', { min: 1, max: 12 });
    } else if (!DATE_TOKENS.has(t.name) && t.name !== 'PREFIX') pat('UNKNOWN_TOKEN', { token: t.name });
    else if (t.width !== null) pat('UNKNOWN_TOKEN', { token: `${t.name}:${t.width}` });
  }
  const seq = tokens.filter((t) => t.name === 'SEQ').length;
  if (seq === 0) pat('NO_SEQUENCE');
  if (seq > 1) pat('MULTIPLE_SEQUENCES');
  if (tokens.some((t) => t.name === 'PREFIX') && !a.prefix) pat('PREFIX_MISSING');
  const names = new Set(tokens.map((t) => t.name));
  const year = names.has('YYYY') || names.has('YY');
  // A sequence that restarts must have the period in the number, else numbers repeat.
  if (a.reset === 'YEARLY' && !year)
    issues.push({ path: 'autoNumber.reset', code: 'RESET_NEEDS_PERIOD', params: { needs: ['YYYY'] } });
  if (a.reset === 'MONTHLY' && (!year || !names.has('MM')))
    issues.push({ path: 'autoNumber.reset', code: 'RESET_NEEDS_PERIOD', params: { needs: ['YYYY', 'MM'] } });
  const f: Field | undefined = schema.fields.find((x) => x.key === a.field);
  if (!f) {
    issues.push({ path: 'autoNumber.field', code: 'UNKNOWN_FIELD', params: { key: a.field } });
  } else if (f.type !== 'text') {
    issues.push({ path: 'autoNumber.field', code: 'NOT_AUTO_NUMBERABLE', params: { reason: 'TYPE', type: f.type } });
  } else {
    for (const p of FORBIDDEN_PROPS)
      if ((f as Record<string, unknown>)[p] !== undefined && (f as Record<string, unknown>)[p] !== false)
        issues.push({ path: 'autoNumber.field', code: 'NOT_AUTO_NUMBERABLE', params: { reason: p } });
  }
  return issues;
}

/** Counter row of a period: `ALL` (NEVER), `Y2026` (YEARLY), `M2026-12` (MONTHLY) — from the organization day. */
export function periodKey(reset: AutoNumberReset, day: string): string {
  if (reset === 'YEARLY') return `Y${day.slice(0, 4)}`;
  if (reset === 'MONTHLY') return `M${day.slice(0, 7)}`;
  return 'ALL';
}

/** The number for sequence value `seq` on organization day `day` (YYYY-MM-DD). */
export function formatNumber(a: AutoNumber, day: string, seq: number | bigint): string {
  return a.pattern.replace(TOKEN, (_m, name: string, width?: string) => {
    switch (name) {
      case 'SEQ':
        return width ? String(seq).padStart(Number(width), '0') : String(seq);
      case 'PREFIX':
        return a.prefix ?? '';
      case 'YYYY':
        return day.slice(0, 4);
      case 'YY':
        return day.slice(2, 4);
      case 'MM':
        return day.slice(5, 7);
      case 'DD':
        return day.slice(8, 10);
      default:
        return '';
    }
  });
}
