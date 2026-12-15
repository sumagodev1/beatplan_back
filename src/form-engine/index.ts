/**
 * Beatplan form / condition engine (PHASE6_CONTRACT §0, §3) — ONE implementation for the server, the web and the
 * mobile app. Pure TypeScript: no Node / DOM APIs, no eval, no imports, so it can be copied verbatim into the clients
 * (`npm run gen:api` → `src/generated/form-engine/index.ts`) and into the backend (`src/form-engine/index.ts`).
 *
 * Contents
 *  - JSONLogic: a safe, documented operator subset (`LOGIC_OPERATORS`) with depth / size / step limits,
 *    `checkLogic` (save-time validation → UNSUPPORTED_OPERATOR / LOGIC_TOO_DEEP / LOGIC_TOO_LARGE with a path) and
 *    `applyLogic` (evaluation; never throws on data, only on a broken expression).
 *  - Form schema v1 (`FormSchema`), `checkSchema` (save-time structural checks), `evaluate`, `validate`, `clean`,
 *    `toJsonSchema` (for AJV on the server), `migrate` (older schema versions → v1), `runFixture` (shared conformance
 *    fixtures, packages/form-engine/fixtures/*.json).
 *
 * The engine never produces user-facing English: labels are tenant data ({ en, hi, mr }) and errors are stable codes
 * (REQUIRED, MIN, MAX, PATTERN, TYPE, OPTION, UNIQUE, RULE) with params; clients translate `form.error.<CODE>`.
 */

// ───────────────────────────── JSONLogic subset ─────────────────────────────

export type Logic = unknown;
/** Primitive → string (objects / arrays → ''), never Object's default stringification. */
const str = (v: unknown): string =>
  typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint' ? String(v) : '';

/** Every operator the engine understands. Anything else is rejected at save time (400 UNSUPPORTED_OPERATOR). */
export const LOGIC_OPERATORS = [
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
] as const;
export type LogicOperator = (typeof LOGIC_OPERATORS)[number];
const OPS = new Set<string>(LOGIC_OPERATORS);

/** Limits of one expression (contract §0): nesting depth, node count, evaluation steps, string / array sizes. */
export const LOGIC_LIMITS = { maxDepth: 20, maxNodes: 500, maxSteps: 50_000, maxString: 10_000, maxArray: 5_000 };

export type LogicIssue = {
  path: string;
  code: 'UNSUPPORTED_OPERATOR' | 'LOGIC_TOO_DEEP' | 'LOGIC_TOO_LARGE' | 'INVALID_LOGIC';
  params?: Record<string, unknown>;
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Save-time check of an expression: only supported operators, one operator per object, depth ≤ 20, nodes ≤ 500.
 * `base` prefixes the reported paths (e.g. `fields.3.visibleIf`).
 */
export function checkLogic(logic: Logic, base = ''): LogicIssue[] {
  const issues: LogicIssue[] = [];
  let nodes = 0;
  const walk = (node: unknown, path: string, depth: number) => {
    if (issues.length > 20) return;
    nodes++;
    if (nodes > LOGIC_LIMITS.maxNodes) {
      if (!issues.some((i) => i.code === 'LOGIC_TOO_LARGE'))
        issues.push({ path: base, code: 'LOGIC_TOO_LARGE', params: { max: LOGIC_LIMITS.maxNodes } });
      return;
    }
    if (depth > LOGIC_LIMITS.maxDepth) {
      if (!issues.some((i) => i.code === 'LOGIC_TOO_DEEP'))
        issues.push({ path, code: 'LOGIC_TOO_DEEP', params: { max: LOGIC_LIMITS.maxDepth } });
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((n, i) => walk(n, join(path, String(i)), depth + 1));
      return;
    }
    if (!isPlainObject(node)) {
      if (typeof node === 'string' && node.length > LOGIC_LIMITS.maxString)
        issues.push({ path, code: 'LOGIC_TOO_LARGE', params: { maxString: LOGIC_LIMITS.maxString } });
      return;
    }
    const keys = Object.keys(node);
    if (keys.length !== 1) {
      issues.push({ path, code: 'INVALID_LOGIC', params: { keys: keys.length } });
      return;
    }
    const op = keys[0]!;
    if (!OPS.has(op)) {
      issues.push({ path: join(path, op), code: 'UNSUPPORTED_OPERATOR', params: { operator: op } });
      return;
    }
    walk(node[op], join(path, op), depth + 1);
  };
  walk(logic, base, 0);
  return issues;
}

const join = (a: string, b: string) => (a ? `${a}.${b}` : b);

/** Expression is invalid (thrown by applyLogic on a broken expression or when a limit is hit). */
export class LogicError extends Error {
  constructor(
    readonly code: LogicIssue['code'] | 'LOGIC_STEP_LIMIT',
    message: string,
  ) {
    super(message);
    this.name = 'LogicError';
  }
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

/** Safe path read: own properties only, numeric indexes on arrays, never the prototype chain. */
export function readPath(data: unknown, path: string | number | null | undefined): unknown {
  if (path === null || path === undefined || path === '') return data;
  const parts = String(path).split('.');
  let cur: unknown = data;
  for (const p of parts) {
    if (FORBIDDEN_KEYS.has(p)) return undefined;
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(p)) return undefined;
      cur = cur[Number(p)];
    } else if (isPlainObject(cur)) {
      if (!Object.prototype.hasOwnProperty.call(cur, p)) return undefined;
      cur = cur[p];
    } else return undefined;
    if (cur === undefined) return undefined;
  }
  return cur;
}

/** JSONLogic truthiness: [] is falsy, everything else as JavaScript. */
export function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  return !!v;
}

const toNum = (v: unknown): number => {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === null || v === undefined || v === '') return v === null ? 0 : NaN;
  return Number(v);
};

/** Loose equality restricted to primitives (no object coercion tricks). */
function looseEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return a == b;
  if (typeof a === 'object' || typeof b === 'object') return false;
  if (typeof a === 'string' && typeof b === 'string') return false;
  return toNum(a) === toNum(b);
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}/;
/** UTC midnight epoch-days of an ISO date / datetime string (NaN when not a date). */
function epochDay(v: unknown): number {
  if (typeof v !== 'string' || !DAY_RE.test(v)) return NaN;
  const t = Date.UTC(Number(v.slice(0, 4)), Number(v.slice(5, 7)) - 1, Number(v.slice(8, 10)));
  return Math.floor(t / 86_400_000);
}

export type LogicContext = {
  /** Today as YYYY-MM-DD (organization timezone). Defaults to the UTC date of the device clock. */
  today?: string;
};

/**
 * Evaluates `logic` against `data`. Unknown operators / broken expressions / exceeded limits throw LogicError
 * (expressions are checked at save time, so this only happens with tampered data); data problems never throw
 * (missing vars are null, bad numbers are NaN → comparisons false).
 */
export function applyLogic(logic: Logic, data: unknown, ctx: LogicContext = {}): unknown {
  let steps = 0;
  const today = ctx.today ?? new Date().toISOString().slice(0, 10);
  const run = (node: unknown, scope: unknown, depth: number): unknown => {
    if (++steps > LOGIC_LIMITS.maxSteps) throw new LogicError('LOGIC_STEP_LIMIT', 'Expression too expensive');
    if (depth > LOGIC_LIMITS.maxDepth + 2) throw new LogicError('LOGIC_TOO_DEEP', 'Expression too deep');
    if (Array.isArray(node)) return node.map((n) => run(n, scope, depth + 1));
    if (!isPlainObject(node)) return node;
    const keys = Object.keys(node);
    if (keys.length !== 1) throw new LogicError('INVALID_LOGIC', 'One operator per object');
    const op = keys[0]!;
    if (!OPS.has(op)) throw new LogicError('UNSUPPORTED_OPERATOR', `Unsupported operator ${op}`);
    const rawArgs = node[op];
    const args: unknown[] = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    const ev = (i: number) => run(args[i], scope, depth + 1);
    switch (op as LogicOperator) {
      case 'var': {
        const path = ev(0);
        const v = readPath(scope, path as string | number | null);
        return v === undefined ? (args.length > 1 ? ev(1) : null) : v;
      }
      case 'missing': {
        const list = args.length === 1 && Array.isArray(ev(0)) ? (ev(0) as unknown[]) : args.map((_, i) => ev(i));
        return list.filter((p) => {
          const v = readPath(scope, p as string);
          return v === undefined || v === null || v === '';
        });
      }
      case '==':
        return looseEq(ev(0), ev(1));
      case '!=':
        return !looseEq(ev(0), ev(1));
      case '===':
        return ev(0) === ev(1);
      case '!==':
        return ev(0) !== ev(1);
      case '>':
      case '>=':
      case '<':
      case '<=': {
        const vals = args.map((_, i) => ev(i));
        const cmp = (a: unknown, b: unknown) => {
          if (typeof a === 'string' && typeof b === 'string') {
            return op === '>' ? a > b : op === '>=' ? a >= b : op === '<' ? a < b : a <= b;
          }
          const x = toNum(a);
          const y = toNum(b);
          if (Number.isNaN(x) || Number.isNaN(y)) return false;
          return op === '>' ? x > y : op === '>=' ? x >= y : op === '<' ? x < y : x <= y;
        };
        // Between form: {"<": [a, b, c]} → a < b && b < c
        if (vals.length === 3 && (op === '<' || op === '<=')) return cmp(vals[0], vals[1]) && cmp(vals[1], vals[2]);
        return cmp(vals[0], vals[1]);
      }
      case 'and': {
        let last: unknown = true;
        for (let i = 0; i < args.length; i++) {
          last = ev(i);
          if (!truthy(last)) return last;
        }
        return last;
      }
      case 'or': {
        let last: unknown = false;
        for (let i = 0; i < args.length; i++) {
          last = ev(i);
          if (truthy(last)) return last;
        }
        return last;
      }
      case '!':
        return !truthy(ev(0));
      case '!!':
        return truthy(ev(0));
      case 'if': {
        let i = 0;
        for (; i + 1 < args.length; i += 2) if (truthy(ev(i))) return ev(i + 1);
        return i < args.length ? ev(i) : null;
      }
      case 'in': {
        const needle = ev(0);
        const hay = ev(1);
        if (Array.isArray(hay)) return hay.includes(needle);
        if (typeof hay === 'string')
          return typeof needle === 'string' || typeof needle === 'number' ? hay.includes(String(needle)) : false;
        return false;
      }
      case '+':
        return args.reduce<number>((s, _, i) => s + toNum(ev(i)), 0);
      case '*':
        return args.reduce<number>((s, _, i) => s * toNum(ev(i)), 1);
      case '-':
        return args.length === 1 ? -toNum(ev(0)) : toNum(ev(0)) - toNum(ev(1));
      case '/': {
        const d = toNum(ev(1));
        return d === 0 ? null : toNum(ev(0)) / d;
      }
      case '%': {
        const d = toNum(ev(1));
        return d === 0 ? null : toNum(ev(0)) % d;
      }
      case 'min':
      case 'max': {
        const nums = args.map((_, i) => toNum(ev(i)));
        if (!nums.length || nums.some((n) => Number.isNaN(n))) return null;
        return op === 'min' ? Math.min(...nums) : Math.max(...nums);
      }
      case 'cat': {
        const s = args.map((_, i) => {
          const v = ev(i);
          return str(v);
        });
        const out = s.join('');
        if (out.length > LOGIC_LIMITS.maxString) throw new LogicError('LOGIC_TOO_LARGE', 'String too long');
        return out;
      }
      case 'substr': {
        const s = ev(0);
        const text = str(s);
        const start = toNum(ev(1));
        const len = args.length > 2 ? toNum(ev(2)) : undefined;
        const from = start < 0 ? Math.max(0, text.length + start) : start;
        if (len === undefined) return text.slice(from);
        return len < 0 ? text.slice(from, text.length + len) : text.slice(from, from + len);
      }
      case 'merge': {
        const out: unknown[] = [];
        for (let i = 0; i < args.length; i++) {
          const v = ev(i);
          if (Array.isArray(v)) out.push(...(v as unknown[]));
          else out.push(v);
          if (out.length > LOGIC_LIMITS.maxArray) throw new LogicError('LOGIC_TOO_LARGE', 'Array too long');
        }
        return out;
      }
      case 'some':
      case 'all':
      case 'none': {
        const list = ev(0);
        if (!Array.isArray(list)) return op === 'none';
        if (list.length > LOGIC_LIMITS.maxArray) throw new LogicError('LOGIC_TOO_LARGE', 'Array too long');
        if (op === 'all' && list.length === 0) return false;
        for (const item of list) {
          const r = truthy(run(args[1], item, depth + 1));
          if (op === 'some' && r) return true;
          if (op === 'all' && !r) return false;
          if (op === 'none' && r) return false;
        }
        return op !== 'some';
      }
      case 'today':
        return today;
      case 'daysBetween': {
        const a = epochDay(ev(0));
        const b = epochDay(ev(1));
        return Number.isNaN(a) || Number.isNaN(b) ? null : b - a;
      }
    }
    throw new LogicError('UNSUPPORTED_OPERATOR', `Unsupported operator ${op}`);
  };
  return run(logic, data, 0);
}

// ───────────────────────────── Form schema v1 ─────────────────────────────

export const SCHEMA_VERSION = 1;

/** The field types, exactly as the contract lists them. */
export const FIELD_TYPES = [
  'text',
  'longtext',
  'number',
  'decimal',
  'currency',
  'date',
  'time',
  'datetime',
  'dropdown',
  'multiselect',
  'radio',
  'checkbox',
  'photo',
  'signature',
  'file',
  'qr',
  'geo',
  'rating',
  'section',
  'repeat',
  'calculated',
  'lookup',
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];
const TYPES = new Set<string>(FIELD_TYPES);

/** Layout-only types: they hold no value. */
export const LAYOUT_TYPES: ReadonlySet<FieldType> = new Set(['section']);
/** Types whose static options (or `master:<listKey>`) restrict the value. */
export const CHOICE_TYPES: ReadonlySet<FieldType> = new Set(['dropdown', 'radio', 'multiselect']);

export type Labels = Record<string, string>;
export type FieldOption = { value: string; labels?: Labels; color?: string };

export type Field = {
  key: string;
  type: FieldType;
  labels?: Labels;
  help?: Labels;
  placeholder?: Labels;
  required?: boolean;
  readOnly?: boolean;
  hidden?: boolean;
  default?: unknown;
  /** number / decimal / currency / rating: value bounds; date / time / datetime: ISO bounds as strings */
  min?: number | string;
  max?: number | string;
  /** text / longtext / qr / signature: string length bounds */
  minLength?: number;
  maxLength?: number;
  /** text / longtext / qr: pattern (anchored by the engine) */
  regex?: string;
  step?: number;
  /** Static options, or `master:<listKey>` resolved from the organization's masters */
  options?: FieldOption[] | string;
  /** photo / file: maximum number of files (photo default 5) */
  maxFiles?: number;
  /** lookup: entity key or master list key; multiple = array of ids / codes */
  lookup?: { entity?: string; master?: string; multiple?: boolean };
  /** calculated: JSONLogic expression over the other values */
  expression?: Logic;
  /** repeat: child fields, row bounds */
  fields?: Field[];
  minRows?: number;
  maxRows?: number;
  /** Key of a `section` field (or of schema.sections) this field belongs to: hidden with its section */
  section?: string;
  visibleIf?: Logic;
  requiredIf?: Logic;
  readOnlyIf?: Logic;
  /** Unique within the entity (checked by the server: error code UNIQUE) */
  unique?: boolean;
  /** Evidence capture flags (photo / signature / geo): server stores them with the value */
  evidence?: { gps?: boolean; timestamp?: boolean; watermark?: boolean };
  /** Free renderer hints (width, widget, …): ignored by the engine */
  ui?: Record<string, unknown>;
};

export type Section = { key: string; labels?: Labels; visibleIf?: Logic };
/** Cross-field rule: `condition` must be truthy, otherwise error RULE at `fields[0]` with params.rule / message. */
export type FormRule = { key: string; condition: Logic; message?: Labels | string; fields?: string[] };

export type FormSchema = { schemaVersion: 1; fields: Field[]; sections?: Section[]; rules?: FormRule[] };

export type ErrorCode = 'REQUIRED' | 'MIN' | 'MAX' | 'PATTERN' | 'TYPE' | 'OPTION' | 'UNIQUE' | 'RULE';
export type FieldError = { path: string; code: ErrorCode; params?: Record<string, unknown> };

export type EngineContext = LogicContext & {
  /** Allowed values of an option source (`master:<listKey>`); undefined = not known here (not checked) */
  optionsFor?: (source: string) => readonly string[] | undefined;
  /** Static data available to expressions as `$ctx` (user, record state, …) */
  data?: Record<string, unknown>;
};

export type Evaluation = {
  visible: Record<string, boolean>;
  required: Record<string, boolean>;
  readOnly: Record<string, boolean>;
  calculated: Record<string, unknown>;
  errors: FieldError[];
};

// ───────────────────────────── Schema check (save time) ─────────────────────────────

export type SchemaIssue = { path: string; code: string; params?: Record<string, unknown> };

const KEY_RE = /^[a-z][a-zA-Z0-9_]{0,63}$/;
/** Bounds of a schema (save-time). */
export const SCHEMA_LIMITS = { maxFields: 300, maxRepeatDepth: 2, maxRegex: 200, maxOptions: 500 };

/** Nested quantifiers such as (a+)+ or (a*)* are refused (catastrophic backtracking). */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*[+*{]/;

/**
 * Structural save-time check of a schema: field types, unique keys (per level), option lists, regex safety, bounds,
 * and every expression through checkLogic. Returns [] when the schema is valid.
 */
export function checkSchema(input: unknown): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  if (!isPlainObject(input)) return [{ path: '', code: 'INVALID_SCHEMA' }];
  if (input.schemaVersion !== SCHEMA_VERSION) issues.push({ path: 'schemaVersion', code: 'UNSUPPORTED_VERSION' });
  if (!Array.isArray(input.fields)) return [...issues, { path: 'fields', code: 'INVALID_SCHEMA' }];
  let count = 0;
  const sectionKeys = new Set<string>();
  if (input.sections !== undefined) {
    if (!Array.isArray(input.sections)) issues.push({ path: 'sections', code: 'INVALID_SCHEMA' });
    else
      input.sections.forEach((s, i) => {
        const p = `sections.${i}`;
        if (!isPlainObject(s) || typeof s.key !== 'string' || !KEY_RE.test(s.key)) {
          issues.push({ path: `${p}.key`, code: 'INVALID_KEY' });
          return;
        }
        sectionKeys.add(s.key);
        if (s.visibleIf !== undefined) issues.push(...checkLogic(s.visibleIf, `${p}.visibleIf`));
      });
  }
  const walk = (fields: unknown[], base: string, depth: number) => {
    const keys = new Set<string>();
    for (const f of fields)
      if (isPlainObject(f) && f.type === 'section' && typeof f.key === 'string') sectionKeys.add(f.key);
    fields.forEach((raw, i) => {
      const p = `${base}.${i}`;
      count++;
      if (!isPlainObject(raw)) {
        issues.push({ path: p, code: 'INVALID_FIELD' });
        return;
      }
      const f = raw as Field;
      if (typeof f.key !== 'string' || !KEY_RE.test(f.key)) issues.push({ path: `${p}.key`, code: 'INVALID_KEY' });
      else if (keys.has(f.key)) issues.push({ path: `${p}.key`, code: 'DUPLICATE_KEY', params: { key: f.key } });
      else keys.add(f.key);
      if (!TYPES.has(f.type)) {
        issues.push({ path: `${p}.type`, code: 'UNKNOWN_TYPE', params: { type: f.type } });
        return;
      }
      for (const k of ['visibleIf', 'requiredIf', 'readOnlyIf'] as const) {
        if (f[k] !== undefined) issues.push(...checkLogic(f[k], `${p}.${k}`));
      }
      if (f.section !== undefined && !sectionKeys.has(f.section))
        issues.push({ path: `${p}.section`, code: 'UNKNOWN_SECTION', params: { section: f.section } });
      if (f.regex !== undefined) {
        if (typeof f.regex !== 'string' || f.regex.length > SCHEMA_LIMITS.maxRegex || NESTED_QUANTIFIER.test(f.regex))
          issues.push({ path: `${p}.regex`, code: 'UNSAFE_PATTERN' });
        else
          try {
            new RegExp(f.regex);
          } catch {
            issues.push({ path: `${p}.regex`, code: 'INVALID_PATTERN' });
          }
      }
      if (CHOICE_TYPES.has(f.type)) {
        if (typeof f.options === 'string') {
          if (!/^master:[a-z][a-z0-9_]{0,63}$/.test(f.options))
            issues.push({ path: `${p}.options`, code: 'INVALID_OPTIONS' });
        } else if (!Array.isArray(f.options) || !f.options.length || f.options.length > SCHEMA_LIMITS.maxOptions) {
          issues.push({ path: `${p}.options`, code: 'INVALID_OPTIONS' });
        } else {
          const seen = new Set<string>();
          f.options.forEach((o, j) => {
            if (!isPlainObject(o) || typeof o.value !== 'string' || !o.value)
              issues.push({ path: `${p}.options.${j}`, code: 'INVALID_OPTIONS' });
            else if (seen.has(o.value))
              issues.push({ path: `${p}.options.${j}`, code: 'DUPLICATE_OPTION', params: { value: o.value } });
            else seen.add(o.value);
          });
        }
      }
      if (f.type === 'lookup') {
        const l = f.lookup;
        if (!isPlainObject(l) || (!l.entity && !l.master) || (l.entity && l.master))
          issues.push({ path: `${p}.lookup`, code: 'INVALID_LOOKUP' });
      }
      if (f.type === 'calculated') {
        if (f.expression === undefined) issues.push({ path: `${p}.expression`, code: 'EXPRESSION_REQUIRED' });
        else issues.push(...checkLogic(f.expression, `${p}.expression`));
      }
      if (typeof f.min === 'number' && typeof f.max === 'number' && f.min > f.max)
        issues.push({ path: `${p}.min`, code: 'MIN_GREATER_THAN_MAX' });
      if (f.type === 'repeat') {
        if (depth >= SCHEMA_LIMITS.maxRepeatDepth) issues.push({ path: p, code: 'REPEAT_TOO_DEEP' });
        else if (!Array.isArray(f.fields) || !f.fields.length)
          issues.push({ path: `${p}.fields`, code: 'INVALID_FIELD' });
        else walk(f.fields, `${p}.fields`, depth + 1);
      }
    });
  };
  walk(input.fields, 'fields', 0);
  for (const c of calculationCycles(input.fields as Field[]))
    issues.push({ path: `fields.${c.index}.expression`, code: 'CALCULATION_CYCLE', params: { field: c.key } });
  for (const c of visibilityCycles(input.fields as Field[]))
    issues.push({ path: `fields.${c.index}.visibleIf`, code: 'VISIBILITY_CYCLE', params: { field: c.key } });
  if (count > SCHEMA_LIMITS.maxFields)
    issues.push({ path: 'fields', code: 'TOO_MANY_FIELDS', params: { max: SCHEMA_LIMITS.maxFields } });
  if (input.rules !== undefined) {
    if (!Array.isArray(input.rules)) issues.push({ path: 'rules', code: 'INVALID_SCHEMA' });
    else
      input.rules.forEach((r, i) => {
        if (!isPlainObject(r) || typeof r.key !== 'string' || !KEY_RE.test(r.key))
          issues.push({ path: `rules.${i}.key`, code: 'INVALID_KEY' });
        else issues.push(...checkLogic(r.condition, `rules.${i}.condition`));
      });
  }
  return issues;
}

/** First-segment field names read by `var` operators with a literal path (outside some / all / none bodies). */
export function referencedKeys(logic: Logic): Set<string> {
  const out = new Set<string>();
  const walk = (n: unknown) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isPlainObject(n)) return;
    for (const [op, arg] of Object.entries(n)) {
      if (op === 'var') {
        const p: unknown = Array.isArray(arg) ? (arg as unknown[])[0] : arg;
        if (typeof p === 'string' && p) out.add(p.split('.')[0]!);
        else walk(arg);
      } else if (op === 'some' || op === 'all' || op === 'none') {
        walk(Array.isArray(arg) ? (arg as unknown[])[0] : arg);
      } else walk(arg);
    }
  };
  walk(logic);
  return out;
}

/** Calculated fields (top level) whose expressions depend on themselves, directly or through other calculations. */
function calculationCycles(fields: Field[]): { index: number; key: string }[] {
  if (!Array.isArray(fields)) return [];
  const calc = new Map<string, Set<string>>();
  fields.forEach((f) => {
    if (isPlainObject(f) && f.type === 'calculated' && typeof f.key === 'string')
      calc.set(f.key, referencedKeys(f.expression));
  });
  const cyclic = new Set<string>();
  for (const start of calc.keys()) {
    const seen = new Set<string>();
    const stack = [...(calc.get(start) ?? [])];
    while (stack.length) {
      const k = stack.pop()!;
      if (k === start) {
        cyclic.add(start);
        break;
      }
      if (seen.has(k) || !calc.has(k)) continue;
      seen.add(k);
      stack.push(...(calc.get(k) ?? []));
    }
  }
  return fields.flatMap((f, index) => (cyclic.has(f?.key) ? [{ index, key: f.key }] : []));
}

/**
 * Fields whose visibility depends (through other fields' visibleIf / section visibleIf / calculated expressions)
 * on themselves. Such forms have no stable answer (hiding a value can show it again), so they are refused at save
 * time. A field whose visibleIf reads only its own value is allowed; pure calculation cycles are CALCULATION_CYCLE.
 */
function visibilityCycles(fields: Field[]): { index: number; key: string }[] {
  if (!Array.isArray(fields)) return [];
  const sections = new Map<string, Set<string>>();
  fields.forEach((f) => {
    if (isPlainObject(f) && f.type === 'section' && typeof f.key === 'string')
      sections.set(f.key, referencedKeys(f.visibleIf));
  });
  const deps = new Map<string, Set<string>>();
  const visDeps = new Map<string, Set<string>>();
  fields.forEach((f) => {
    if (!isPlainObject(f) || typeof f.key !== 'string') return;
    const vis = new Set<string>([
      ...referencedKeys(f.visibleIf),
      ...(typeof f.section === 'string' ? (sections.get(f.section) ?? []) : []),
    ]);
    vis.delete(f.key);
    visDeps.set(f.key, vis);
    const all = new Set<string>(vis);
    if (f.type === 'calculated') for (const k of referencedKeys(f.expression)) if (k !== f.key) all.add(k);
    deps.set(f.key, all);
  });
  const cyclic = new Set<string>();
  // A visibility cycle starts at a field's visibleIf dependency and comes back to the field.
  for (const [start, vis] of visDeps) {
    const seen = new Set<string>();
    const stack = [...vis];
    while (stack.length) {
      const k = stack.pop()!;
      if (k === start) {
        cyclic.add(start);
        break;
      }
      if (seen.has(k) || !deps.has(k)) continue;
      seen.add(k);
      stack.push(...(deps.get(k) ?? []));
    }
  }
  return fields.flatMap((f, index) => (cyclic.has(f?.key) ? [{ index, key: f.key }] : []));
}

// ───────────────────────────── Evaluation ─────────────────────────────

export function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
}

const flag = (logic: Logic, data: unknown, ctx: EngineContext): boolean | undefined => {
  if (logic === undefined) return undefined;
  try {
    return truthy(applyLogic(logic, data, ctx));
  } catch {
    // A broken expression never hides a field silently: it counts as "condition not met".
    return false;
  }
};

const valueFields = (fields: readonly Field[]) => fields.filter((f) => !LAYOUT_TYPES.has(f.type));

function scopeData(values: Record<string, unknown>, ctx: EngineContext, parent?: Record<string, unknown>) {
  return { ...values, $ctx: ctx.data ?? {}, ...(parent ? { $parent: parent } : {}) };
}

/**
 * Computes calculated fields (field order, up to 3 passes so forward references settle). `values` are the visible
 * inputs only: a value sent for a calculated key is never read (the server always recomputes).
 */
function calculate(
  fields: readonly Field[],
  values: Record<string, unknown>,
  ctx: EngineContext,
  parent?: Record<string, unknown>,
) {
  const calc: Record<string, unknown> = {};
  const calcFields = fields.filter((f) => f.type === 'calculated');
  if (!calcFields.length) return calc;
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const f of calcFields) {
      let v: unknown;
      try {
        v = applyLogic(f.expression, scopeData({ ...values, ...calc }, ctx, parent), ctx);
      } catch {
        v = null;
      }
      if (typeof v === 'number' && !Number.isFinite(v)) v = null;
      if (typeof v === 'number' && typeof f.step === 'number' && f.step > 0) v = roundTo(v, f.step);
      if (v === undefined) v = null;
      if (calc[f.key] !== v) {
        calc[f.key] = v;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return calc;
}

function roundTo(v: number, step: number): number {
  const decimals = Math.max(0, Math.min(10, Math.ceil(-Math.log10(step))));
  return Number((Math.round(v / step) * step).toFixed(decimals));
}

/** Inputs of one level seen by conditions / calculations: schema value fields only, hidden ones removed. */
function inputsOf(fields: readonly Field[], values: Record<string, unknown>, hidden: ReadonlySet<string>) {
  const out: Record<string, unknown> = {};
  for (const f of valueFields(fields)) {
    if (f.type === 'calculated' || hidden.has(f.key)) continue;
    const v = values[f.key];
    if (v !== undefined) out[f.key] = v;
  }
  return out;
}

/**
 * Visibility of one level. A hidden field's value counts as absent in every condition, so visibility is iterated to a
 * fixed point (bounded by the field count): hiding A can hide B that depends on A, and the result is the same whether
 * the hidden values were sent or already stripped (`clean` is stable under re-evaluation).
 */
function visibilityOf(
  fields: readonly Field[],
  values: Record<string, unknown>,
  ctx: EngineContext,
  sections: Map<string, Logic>,
  parent: Record<string, unknown> | undefined,
) {
  let hidden = new Set<string>();
  let calc: Record<string, unknown> = {};
  let data: Record<string, unknown> = {};
  let visible = new Map<string, boolean>();
  for (let pass = 0; pass <= fields.length; pass++) {
    const inputs = inputsOf(fields, values, hidden);
    calc = calculate(fields, inputs, ctx, parent);
    data = scopeData({ ...inputs, ...calc }, ctx, parent);
    const sectionVisible = new Map<string, boolean>();
    const sectionOf = (key: string): boolean => {
      const known = sectionVisible.get(key);
      if (known !== undefined) return known;
      const field = fields.find((f) => f.key === key && f.type === 'section');
      const logic = field ? field.visibleIf : sections.get(key);
      const vis = !(field?.hidden ?? false) && (flag(logic, data, ctx) ?? true);
      sectionVisible.set(key, vis);
      return vis;
    };
    visible = new Map(
      fields.map((f) => [
        f.key,
        (f.section ? sectionOf(f.section) : true) && !f.hidden && (flag(f.visibleIf, data, ctx) ?? true),
      ]),
    );
    const next = new Set(fields.filter((f) => visible.get(f.key) === false).map((f) => f.key));
    if (next.size === hidden.size && [...next].every((k) => hidden.has(k))) break;
    hidden = next;
  }
  return { visible, calc, data };
}

/**
 * Visibility / required / read-only / calculated values of every field path, plus the validation errors
 * (same as `validate`). Paths: `key`, repeat rows `key.0.child`.
 */
export function evaluate(
  schema: FormSchema,
  values: Record<string, unknown> = {},
  ctx: EngineContext = {},
): Evaluation {
  const out: Evaluation = { visible: {}, required: {}, readOnly: {}, calculated: {}, errors: [] };
  const sections = new Map<string, Logic>();
  for (const s of schema.sections ?? []) sections.set(s.key, s.visibleIf);
  const data = evalLevel(schema.fields, values, ctx, '', out, sections, undefined);
  for (const r of schema.rules ?? []) {
    const ok = flag(r.condition, data, ctx);
    if (ok === false) {
      const firstVisible = (r.fields ?? []).find((k) => out.visible[k] !== false);
      if (r.fields?.length && firstVisible === undefined) continue; // every field of the rule hidden → skipped
      out.errors.push({
        path: firstVisible ?? '',
        code: 'RULE',
        params: { rule: r.key, ...(r.message ? { message: r.message } : {}) },
      });
    }
  }
  return out;
}

function evalLevel(
  fields: readonly Field[],
  values: Record<string, unknown>,
  ctx: EngineContext,
  base: string,
  out: Evaluation,
  sections: Map<string, Logic>,
  parent: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const { visible: vis, calc, data } = visibilityOf(fields, values, ctx, sections, parent);
  for (const [k, v] of Object.entries(calc)) out.calculated[join(base, k)] = v;
  for (const f of fields) {
    const path = join(base, f.key);
    const visible = vis.get(f.key) ?? true;
    out.visible[path] = visible;
    if (LAYOUT_TYPES.has(f.type)) continue;
    const readOnly = f.type === 'calculated' || !!f.readOnly || (flag(f.readOnlyIf, data, ctx) ?? false);
    const required = visible && f.type !== 'calculated' && (!!f.required || (flag(f.requiredIf, data, ctx) ?? false));
    out.readOnly[path] = readOnly;
    out.required[path] = required;
    if (!visible || f.type === 'calculated') continue;
    const v = values[f.key];
    if (isEmpty(v)) {
      // Required wins; an optional repeat sent as [] still has to meet minRows. false is a value (checkbox).
      if (required) out.errors.push({ path, code: 'REQUIRED' });
      else if (f.type === 'repeat' && Array.isArray(v) && typeof f.minRows === 'number' && f.minRows > 0)
        out.errors.push({ path, code: 'MIN', params: { kind: 'rows', limit: f.minRows } });
      continue;
    }
    if (f.type === 'repeat') {
      if (!Array.isArray(v)) {
        out.errors.push({ path, code: 'TYPE', params: { expected: 'rows' } });
        continue;
      }
      if (typeof f.minRows === 'number' && v.length < f.minRows)
        out.errors.push({ path, code: 'MIN', params: { kind: 'rows', limit: f.minRows } });
      if (typeof f.maxRows === 'number' && v.length > f.maxRows)
        out.errors.push({ path, code: 'MAX', params: { kind: 'rows', limit: f.maxRows } });
      const parentData = { ...data };
      delete parentData.$ctx;
      v.forEach((row, i) => {
        const rowPath = `${path}.${i}`;
        if (!isPlainObject(row)) {
          out.errors.push({ path: rowPath, code: 'TYPE', params: { expected: 'row' } });
          return;
        }
        evalLevel(f.fields ?? [], row, ctx, rowPath, out, sections, parentData);
      });
      continue;
    }
    const e = checkValue(f, v, ctx);
    if (e) out.errors.push({ path, ...e });
  }
  return data;
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

function validDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function optionValues(f: Field, ctx: EngineContext): readonly string[] | undefined {
  if (Array.isArray(f.options)) return f.options.map((o) => o.value);
  if (typeof f.options === 'string') return ctx.optionsFor?.(f.options);
  return undefined;
}

type ValueError = Omit<FieldError, 'path'>;

function bounds(v: number | string, f: Field, kind: string): ValueError | null {
  if (f.min !== undefined && typeof f.min === typeof v && (v as number) < (f.min as number))
    return { code: 'MIN', params: { kind, limit: f.min } };
  if (f.max !== undefined && typeof f.max === typeof v && (v as number) > (f.max as number))
    return { code: 'MAX', params: { kind, limit: f.max } };
  return null;
}

function lengthBounds(s: string, f: Field): ValueError | null {
  if (typeof f.minLength === 'number' && s.length < f.minLength)
    return { code: 'MIN', params: { kind: 'length', limit: f.minLength } };
  if (typeof f.maxLength === 'number' && s.length > f.maxLength)
    return { code: 'MAX', params: { kind: 'length', limit: f.maxLength } };
  return null;
}

/** Hard ceiling of any string value (renderers / storage). */
export const MAX_TEXT = 10_000;

function checkValue(f: Field, v: unknown, ctx: EngineContext): ValueError | null {
  const type = (expected: string): ValueError => ({ code: 'TYPE', params: { expected } });
  switch (f.type) {
    case 'text':
    case 'longtext':
    case 'qr': {
      if (typeof v !== 'string') return type('string');
      if (v.length > MAX_TEXT) return { code: 'MAX', params: { kind: 'length', limit: MAX_TEXT } };
      const l = lengthBounds(v, f);
      if (l) return l;
      if (f.regex) {
        let re: RegExp | null = null;
        try {
          re = new RegExp(`^(?:${f.regex})$`);
        } catch {
          re = null;
        }
        if (re && !re.test(v)) return { code: 'PATTERN' };
      }
      return null;
    }
    case 'number':
    case 'decimal':
    case 'currency':
    case 'rating': {
      if (typeof v !== 'number' || !Number.isFinite(v)) return type('number');
      if ((f.type === 'number' || f.type === 'rating') && !Number.isInteger(v)) return type('integer');
      if (f.type === 'rating') {
        const max = typeof f.max === 'number' ? f.max : 5;
        const min = typeof f.min === 'number' ? f.min : 1;
        if (v < min) return { code: 'MIN', params: { kind: 'value', limit: min } };
        if (v > max) return { code: 'MAX', params: { kind: 'value', limit: max } };
        return null;
      }
      if (typeof f.step === 'number' && f.step > 0) {
        const q = v / f.step;
        if (Math.abs(q - Math.round(q)) > 1e-9) return { code: 'TYPE', params: { expected: 'step', step: f.step } };
      }
      return bounds(v, f, 'value');
    }
    case 'date':
      if (typeof v !== 'string' || !validDate(v)) return type('date');
      return bounds(v, f, 'date');
    case 'time':
      if (typeof v !== 'string' || !TIME_RE.test(v)) return type('time');
      return bounds(v, f, 'time');
    case 'datetime':
      if (typeof v !== 'string' || !DATETIME_RE.test(v) || Number.isNaN(Date.parse(v))) return type('datetime');
      return bounds(v, f, 'datetime');
    case 'dropdown':
    case 'radio': {
      if (typeof v !== 'string') return type('string');
      const opts = optionValues(f, ctx);
      return opts && !opts.includes(v) ? { code: 'OPTION', params: { value: v } } : null;
    }
    case 'multiselect': {
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) return type('strings');
      if (new Set(v).size !== v.length) return type('unique');
      const opts = optionValues(f, ctx);
      const bad = opts ? (v as string[]).find((x) => !opts.includes(x)) : undefined;
      if (bad !== undefined) return { code: 'OPTION', params: { value: bad } };
      if (typeof f.min === 'number' && v.length < f.min)
        return { code: 'MIN', params: { kind: 'count', limit: f.min } };
      if (typeof f.max === 'number' && v.length > f.max)
        return { code: 'MAX', params: { kind: 'count', limit: f.max } };
      return null;
    }
    case 'checkbox':
      return typeof v === 'boolean' ? null : type('boolean');
    case 'photo':
    case 'file': {
      const list = f.type === 'file' && typeof v === 'string' ? [v] : v;
      if (!Array.isArray(list) || list.some((x) => typeof x !== 'string' || !x || x.length > 1024))
        return type('files');
      const max = f.maxFiles ?? (f.type === 'photo' ? 5 : 1);
      if (list.length > max) return { code: 'MAX', params: { kind: 'files', limit: max } };
      return null;
    }
    case 'signature':
      if (typeof v !== 'string' || v.length > 200_000) return type('signature');
      return null;
    case 'geo': {
      if (!isPlainObject(v)) return type('geo');
      const { lat, lng, accuracy } = v;
      if (typeof lat !== 'number' || typeof lng !== 'number' || lat < -90 || lat > 90 || lng < -180 || lng > 180)
        return type('geo');
      if (accuracy !== undefined && (typeof accuracy !== 'number' || accuracy < 0)) return type('geo');
      return null;
    }
    case 'lookup': {
      const multi = !!f.lookup?.multiple;
      const list = multi ? v : [v];
      if (!Array.isArray(list) || list.some((x) => typeof x !== 'string' || !x || x.length > 128))
        return type(multi ? 'references' : 'reference');
      if (f.lookup?.master) {
        const opts = ctx.optionsFor?.(`master:${f.lookup.master}`);
        const bad = opts ? (list as string[]).find((x) => !opts.includes(x)) : undefined;
        if (bad !== undefined) return { code: 'OPTION', params: { value: bad } };
      }
      return null;
    }
    case 'calculated':
    case 'section':
    case 'repeat':
      return null;
  }
}

/** Validation errors only (hidden fields are not validated; calculated fields are never validated). */
export function validate(
  schema: FormSchema,
  values: Record<string, unknown> = {},
  ctx: EngineContext = {},
): FieldError[] {
  return evaluate(schema, values, ctx).errors;
}

/**
 * Submit-time cleaning: keeps only visible value fields (hidden ones are stripped), recomputes calculated fields,
 * drops unknown keys and unanswered values (null / ''); repeat rows recursively. Server and clients call it before saving.
 */
export function clean(
  schema: FormSchema,
  values: Record<string, unknown> = {},
  ctx: EngineContext = {},
): Record<string, unknown> {
  // Dropping a hidden value can hide another field (visibleIf on the dropped value, or on a calculated field that
  // used it): repeat until nothing changes. Each pass only removes values, so this ends (bounded by the field count).
  let current = cleanOnce(schema, values, ctx);
  for (let i = 0; i < 64; i++) {
    const next = cleanOnce(schema, current, ctx);
    if (stableJson(next) === stableJson(current)) return next;
    current = next;
  }
  return current;
}

function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    isPlainObject(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x,
  );
}

function cleanOnce(schema: FormSchema, values: Record<string, unknown>, ctx: EngineContext): Record<string, unknown> {
  const ev = evaluate(schema, values, ctx);
  const level = (fields: readonly Field[], vals: Record<string, unknown>, base: string): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const f of valueFields(fields)) {
      const path = join(base, f.key);
      if (ev.visible[path] === false) continue;
      if (f.type === 'calculated') {
        const c = ev.calculated[path];
        if (c !== undefined && c !== null) out[f.key] = c;
        continue;
      }
      const v = vals[f.key];
      // Missing values are dropped: undefined, null and '' all mean "not answered" (never stored as a value).
      if (v === undefined || v === null || v === '') continue;
      if (f.type === 'repeat' && Array.isArray(v)) {
        out[f.key] = (v as unknown[]).map((row, i) =>
          isPlainObject(row) ? level(f.fields ?? [], row, `${path}.${i}`) : row,
        );
      } else out[f.key] = v;
    }
    return out;
  };
  return level(schema.fields, values, '');
}

/** Default values of a new form (field `default`; checkbox false; multiselect / repeat empty). */
export function defaults(schema: FormSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of valueFields(schema.fields)) {
    if (f.default !== undefined) out[f.key] = f.default;
    else if (f.type === 'checkbox') out[f.key] = false;
    else if (f.type === 'multiselect' || f.type === 'repeat') out[f.key] = [];
  }
  return out;
}

/** Keys of the fields marked unique (top level only: unique keys of an entity). */
export function uniqueFields(schema: FormSchema): string[] {
  return valueFields(schema.fields)
    .filter((f) => f.unique && f.type !== 'repeat' && f.type !== 'calculated')
    .map((f) => f.key);
}

/** Every value field key (top level) with its type: search fields / filters / exports. */
export function fieldIndex(schema: FormSchema): Map<string, Field> {
  return new Map(valueFields(schema.fields).map((f) => [f.key, f]));
}

// ───────────────────────────── JSON Schema (AJV) ─────────────────────────────

function jsonSchemaOf(f: Field): Record<string, unknown> {
  switch (f.type) {
    case 'text':
    case 'longtext':
    case 'qr':
    case 'signature':
      return { type: 'string', maxLength: f.type === 'signature' ? 200_000 : MAX_TEXT };
    case 'number':
    case 'rating':
      return { type: 'integer' };
    case 'decimal':
    case 'currency':
      return { type: 'number' };
    case 'date':
      return { type: 'string', pattern: DATE_RE.source };
    case 'time':
      return { type: 'string', pattern: TIME_RE.source };
    case 'datetime':
      return { type: 'string', pattern: DATETIME_RE.source };
    case 'dropdown':
    case 'radio':
      return Array.isArray(f.options) ? { type: 'string', enum: f.options.map((o) => o.value) } : { type: 'string' };
    case 'multiselect':
      return {
        type: 'array',
        uniqueItems: true,
        items: Array.isArray(f.options) ? { type: 'string', enum: f.options.map((o) => o.value) } : { type: 'string' },
      };
    case 'checkbox':
      return { type: 'boolean' };
    case 'photo':
      return { type: 'array', items: { type: 'string', minLength: 1, maxLength: 1024 }, maxItems: f.maxFiles ?? 5 };
    case 'file':
      return {
        anyOf: [
          { type: 'string', minLength: 1, maxLength: 1024 },
          { type: 'array', items: { type: 'string', minLength: 1, maxLength: 1024 }, maxItems: f.maxFiles ?? 1 },
        ],
      };
    case 'geo':
      return {
        type: 'object',
        required: ['lat', 'lng'],
        additionalProperties: false,
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
          accuracy: { type: 'number', minimum: 0 },
          capturedAt: { type: 'string' },
        },
      };
    case 'lookup':
      return f.lookup?.multiple
        ? { type: 'array', items: { type: 'string', minLength: 1, maxLength: 128 } }
        : { type: 'string', minLength: 1, maxLength: 128 };
    case 'repeat':
      return {
        type: 'array',
        ...(typeof f.maxRows === 'number' ? { maxItems: f.maxRows } : {}),
        items: objectSchema(f.fields ?? []),
      };
    case 'calculated':
      return {};
    case 'section':
      return {};
  }
}

function objectSchema(fields: readonly Field[]): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const f of valueFields(fields)) properties[f.key] = jsonSchemaOf(f);
  return { type: 'object', additionalProperties: false, properties };
}

/**
 * JSON Schema (draft 2020-12) of the CLEANED values: types and static structure only. Conditional visibility /
 * required rules are the engine's job (`validate`), so `required` is not emitted; the server runs both.
 */
export function toJsonSchema(schema: FormSchema): Record<string, unknown> {
  return { $schema: 'https://json-schema.org/draft/2020-12/schema', ...objectSchema(schema.fields) };
}

// ───────────────────────────── Migration of older schemas ─────────────────────────────

type LegacyRule = { fieldKey: string; operator: string; value?: unknown };

function legacyRule(r: LegacyRule): Logic {
  const v = { var: r.fieldKey };
  switch (r.operator) {
    case 'filled':
      return { '!!': v };
    case 'empty':
      return { '!': v };
    case 'eq':
      return { '==': [v, r.value ?? null] };
    case 'neq':
      return { '!=': [v, r.value ?? null] };
    case 'gt':
      return { '>': [v, r.value ?? null] };
    case 'lt':
      return { '<': [v, r.value ?? null] };
    case 'in':
      return {
        in: [
          v,
          Array.isArray(r.value)
            ? r.value
            : str(r.value)
                .split(',')
                .map((s) => s.trim()),
        ],
      };
    default:
      return true;
  }
}

const LEGACY_TYPES: Record<string, FieldType> = {
  textarea: 'longtext',
  phone: 'text',
  email: 'text',
  reference: 'lookup',
};

/**
 * Upgrades an older schema to v1. Version 0 = the Phase 0–5 web mock shape (`{ fields: FieldDef[] }` with `label`,
 * `helpText`, string options, `visibleIf: { fieldKey, operator, value }`, `pattern`, `defaultValue`, types textarea /
 * phone / email / reference). v1 is returned as is. Unknown versions throw.
 */
export function migrate(input: unknown): FormSchema {
  const s = isPlainObject(input) ? input : {};
  const version = s.schemaVersion ?? 0;
  if (version === SCHEMA_VERSION) return s as unknown as FormSchema;
  if (version !== 0) throw new Error(`Unsupported form schema version ${str(version)}`);
  const fields = (Array.isArray(s.fields) ? s.fields : []).filter(isPlainObject).map((raw): Field => {
    const f = raw;
    const legacyType = str(f.type) || 'text';
    const type: FieldType = LEGACY_TYPES[legacyType] ?? (TYPES.has(legacyType) ? (legacyType as FieldType) : 'text');
    const out: Field = { key: str(f.key), type };
    if (typeof f.label === 'string') out.labels = { en: f.label };
    if (isPlainObject(f.labels)) out.labels = f.labels as Labels;
    if (typeof f.helpText === 'string') out.help = { en: f.helpText };
    if (typeof f.placeholder === 'string') out.placeholder = { en: f.placeholder };
    if (f.required === true) out.required = true;
    if (f.defaultValue !== undefined) out.default = f.defaultValue;
    if (typeof f.min === 'number') out.min = f.min;
    if (typeof f.max === 'number') out.max = f.max;
    if (typeof f.pattern === 'string') out.regex = f.pattern;
    if (legacyType === 'phone' && !out.regex) out.regex = '[0-9]{10}';
    if (legacyType === 'email' && !out.regex) out.regex = '[^@\\s]+@[^@\\s]+\\.[^@\\s]+';
    if (Array.isArray(f.options))
      out.options = f.options.map((o) =>
        isPlainObject(o) ? (o as FieldOption) : { value: String(o), labels: { en: String(o) } },
      );
    if (legacyType === 'reference') out.lookup = { entity: str(f.referenceEntity) };
    if (isPlainObject(f.visibleIf)) out.visibleIf = legacyRule(f.visibleIf as LegacyRule);
    if (typeof f.width === 'string') out.ui = { width: f.width };
    return out;
  });
  return { schemaVersion: 1, fields };
}

// ───────────────────────────── Conformance fixtures ─────────────────────────────

/**
 * One shared conformance case (packages/form-engine/fixtures/*.json). `ctx.options` maps an option source
 * (`master:<listKey>`) to its allowed values. Only the keys present in `expected` are compared; `errors` is compared
 * as the set of `path:code` pairs.
 */
export type Fixture = {
  name: string;
  schema: unknown;
  values: Record<string, unknown>;
  ctx?: { today?: string; data?: Record<string, unknown>; options?: Record<string, string[]> };
  expected: {
    visible?: Record<string, boolean>;
    required?: Record<string, boolean>;
    readOnly?: Record<string, boolean>;
    calculated?: Record<string, unknown>;
    errors?: { path: string; code: ErrorCode }[];
    cleaned?: Record<string, unknown>;
    schemaIssues?: string[];
  };
};

/** Runs a fixture; returns the list of mismatches ([] = pass). Used by the conformance tests of all three repos. */
export function runFixture(fx: Fixture): string[] {
  const diffs: string[] = [];
  if (fx.expected.schemaIssues) {
    const got = checkSchema(fx.schema)
      .map((i) => `${i.path}:${i.code}`)
      .sort();
    const want = [...fx.expected.schemaIssues].sort();
    if (JSON.stringify(got) !== JSON.stringify(want))
      diffs.push(`schemaIssues: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
    return diffs;
  }
  const schema = migrate(fx.schema);
  const opts = fx.ctx?.options ?? {};
  const ctx: EngineContext = { today: fx.ctx?.today, data: fx.ctx?.data, optionsFor: (src) => opts[src] };
  const ev = evaluate(schema, fx.values, ctx);
  for (const k of ['visible', 'required', 'readOnly', 'calculated'] as const) {
    const want = fx.expected[k];
    if (!want) continue;
    for (const [path, v] of Object.entries(want)) {
      const got = (ev[k] as Record<string, unknown>)[path];
      if (JSON.stringify(got) !== JSON.stringify(v))
        diffs.push(`${k}.${path}: got ${JSON.stringify(got)} want ${JSON.stringify(v)}`);
    }
  }
  if (fx.expected.errors) {
    const got = ev.errors.map((e) => `${e.path}:${e.code}`).sort();
    const want = fx.expected.errors.map((e) => `${e.path}:${e.code}`).sort();
    if (JSON.stringify(got) !== JSON.stringify(want))
      diffs.push(`errors: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
  }
  if (fx.expected.cleaned) {
    const got = clean(schema, fx.values, ctx);
    if (JSON.stringify(sortKeys(got)) !== JSON.stringify(sortKeys(fx.expected.cleaned)))
      diffs.push(`cleaned: got ${JSON.stringify(got)} want ${JSON.stringify(fx.expected.cleaned)}`);
  }
  return diffs;
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!isPlainObject(v)) return v;
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .map((k) => [k, sortKeys(v[k])]),
  );
}
