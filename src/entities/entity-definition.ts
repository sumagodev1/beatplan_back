import type { WORKFLOW_STATE_CATEGORIES } from '../contracts/bootstrap.js';
import { type AutoNumber, autoNumberIssues } from './auto-number.js';
import { type Field, fieldIndex, type FormSchema, referencedKeys, uniqueFields } from '../form-engine/index.js';

type StateCategory = (typeof WORKFLOW_STATE_CATEGORIES)[number];

/** Stored entity definition (draft and published versions). `schema` is a checked form-engine v1 schema. */
export type EntityDefinition = {
  schema: FormSchema;
  titleTemplate?: string;
  searchFields: string[];
  listColumns: string[];
  relations: { key: string; labels: Record<string, string>; target: string; cardinality: 'ONE' | 'MANY' }[];
  workflowKey?: string | null;
  nodeTreeKey?: string | null;
  ownerMode: 'CREATOR' | 'ASSIGNED';
  /** §11.8: records in these state categories cannot be edited (default DEFAULT_LOCKED_CATEGORIES) */
  editPolicy?: { lockedCategories: StateCategory[] };
  /** §11.9: the server numbers records (field read-only for clients) */
  autoNumber?: AutoNumber | null;
  /** Phase 7: the geo field stored as the record location (default: the first geo field) */
  locationField?: string | null;
  /** Phase 10: records are available offline on the phone (pull dataset entity_records) */
  mobileOffline?: boolean;
};

/** Default edit policy (a definition may override it): finished / cancelled records are read-only. */
export const DEFAULT_LOCKED_CATEGORIES: readonly StateCategory[] = ['DONE', 'CANCELLED'];
export const lockedCategoriesOf = (d: EntityDefinition): readonly string[] =>
  d.editPolicy?.lockedCategories ?? DEFAULT_LOCKED_CATEGORIES;

export const EMPTY_DEFINITION: EntityDefinition = {
  schema: { schemaVersion: 1, fields: [] },
  searchFields: [],
  listColumns: [],
  relations: [],
  workflowKey: null,
  nodeTreeKey: null,
  ownerMode: 'CREATOR',
};

/** Field types whose value is a scalar that can be searched / filtered / imported from CSV. */
export const SCALAR_TYPES = new Set([
  'text',
  'longtext',
  'qr',
  'number',
  'decimal',
  'currency',
  'date',
  'time',
  'datetime',
  'dropdown',
  'radio',
  'rating',
  'checkbox',
  'lookup',
  'multiselect',
  'calculated',
]);
const SEARCHABLE = new Set(['text', 'longtext', 'qr', 'dropdown', 'radio', 'lookup', 'number', 'decimal', 'date']);

export type DefinitionIssue = { path: string; code: string; params?: Record<string, unknown> };

/** Structural checks beyond the form schema (field references of search / list / relations). */
export function definitionIssues(d: EntityDefinition): DefinitionIssue[] {
  const idx = fieldIndex(d.schema);
  const issues: DefinitionIssue[] = [];
  d.searchFields.forEach((k, i) => {
    const f = idx.get(k);
    if (!f) issues.push({ path: `searchFields.${i}`, code: 'UNKNOWN_FIELD', params: { key: k } });
    else if (!SEARCHABLE.has(f.type))
      issues.push({ path: `searchFields.${i}`, code: 'NOT_SEARCHABLE', params: { key: k } });
  });
  d.listColumns.forEach((k, i) => {
    if (!idx.has(k)) issues.push({ path: `listColumns.${i}`, code: 'UNKNOWN_FIELD', params: { key: k } });
  });
  const rel = new Set<string>();
  d.relations.forEach((r, i) => {
    if (rel.has(r.key)) issues.push({ path: `relations.${i}.key`, code: 'DUPLICATE_KEY', params: { key: r.key } });
    rel.add(r.key);
  });
  for (const m of (d.titleTemplate ?? '').matchAll(/\{([^}]+)\}/g)) {
    if (!idx.has(m[1]!)) issues.push({ path: 'titleTemplate', code: 'UNKNOWN_FIELD', params: { key: m[1] } });
  }
  if (d.autoNumber) issues.push(...autoNumberIssues(d.schema, d.autoNumber));
  if (d.locationField) {
    const f = idx.get(d.locationField);
    if (!f) issues.push({ path: 'locationField', code: 'UNKNOWN_FIELD', params: { key: d.locationField } });
    else if (f.type !== 'geo')
      issues.push({ path: 'locationField', code: 'NOT_GEO', params: { key: d.locationField } });
  }
  return issues;
}

const scalar = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.map(scalar).join(', ');
  if (typeof v === 'object') return '';
  return typeof v === 'string' ? v : JSON.stringify(v);
};

/** Record title: the template with `{field}` replaced, else the first text value, else ''. Max 300 chars. */
export function recordTitle(d: EntityDefinition, data: Record<string, unknown>): string {
  if (d.titleTemplate)
    return d.titleTemplate
      .replace(/\{([^}]+)\}/g, (_, k: string) => scalar(data[k]))
      .trim()
      .slice(0, 300);
  const first = d.schema.fields.find((f) => f.type === 'text' && typeof data[f.key] === 'string');
  return first ? scalar(data[first.key]).slice(0, 300) : '';
}

/** Text indexed in search_text: title + search fields. */
export function searchText(d: EntityDefinition, title: string, data: Record<string, unknown>): string {
  return [title, ...d.searchFields.map((k) => scalar(data[k]))].join(' ').slice(0, 4000);
}

/** Normalized value of a unique field (case- and space-insensitive). */
export const uniqueNorm = (v: unknown): string => scalar(v).trim().toLowerCase().replace(/\s+/g, ' ');

export function uniqueValues(d: EntityDefinition, data: Record<string, unknown>): { field: string; norm: string }[] {
  return uniqueFields(d.schema)
    .map((field) => ({ field, norm: uniqueNorm(data[field]) }))
    .filter((u) => u.norm !== '');
}

export type DefinitionDiff = {
  added: string[];
  removed: string[];
  changed: { key: string; changes: string[] }[];
};
export type BreakingChange = { key: string; reason: string; params?: Record<string, unknown> };

const optionValues = (f: Field): string[] | string | null =>
  Array.isArray(f.options) ? f.options.map((o) => o.value).sort() : (f.options ?? null);
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v !== '' ? v : null);

/** Changes of one field (also used for repeat children, prefixed `fields.<child>.`). */
function fieldChanges(old: Field, f: Field): string[] {
  const c: string[] = [];
  if (old.type !== f.type) c.push('type');
  if (!!old.required !== !!f.required) c.push('required');
  if (!same(old.requiredIf, f.requiredIf)) c.push('requiredIf');
  if (!same(optionValues(old), optionValues(f))) c.push('options');
  if (!!old.unique !== !!f.unique) c.push('unique');
  if (!same(old.visibleIf, f.visibleIf)) c.push('visibleIf');
  if (!same(old.readOnlyIf, f.readOnlyIf) || !!old.readOnly !== !!f.readOnly) c.push('readOnly');
  if (!same(old.labels, f.labels)) c.push('labels');
  if (
    !same(old.min, f.min) ||
    !same(old.max, f.max) ||
    !same(old.minLength, f.minLength) ||
    !same(old.maxLength, f.maxLength) ||
    !same(old.step, f.step) ||
    !same(old.maxFiles, f.maxFiles) ||
    !same(old.minRows, f.minRows) ||
    !same(old.maxRows, f.maxRows)
  )
    c.push('bounds');
  if (old.regex !== f.regex) c.push('regex');
  if (!same(old.expression, f.expression)) c.push('expression');
  if (!same(old.lookup, f.lookup)) c.push('lookup');
  if (old.type === 'repeat' || f.type === 'repeat') {
    const a = new Map((old.fields ?? []).map((x) => [x.key, x]));
    const b = new Map((f.fields ?? []).map((x) => [x.key, x]));
    for (const [k, x] of b) {
      const o = a.get(k);
      if (!o) c.push(`fields.${k}.added`);
      else for (const ch of fieldChanges(o, x)) c.push(`fields.${k}.${ch}`);
    }
    for (const k of a.keys()) if (!b.has(k)) c.push(`fields.${k}.removed`);
  }
  return c;
}

/** Field-level diff of two definitions (every value field, repeat children as `fields.<child>.<change>`). */
export function diffDefinitions(from: EntityDefinition | null, to: EntityDefinition): DefinitionDiff {
  const a = from ? fieldIndex(from.schema) : new Map<string, Field>();
  const b = fieldIndex(to.schema);
  const changed: DefinitionDiff['changed'] = [];
  for (const [k, f] of b) {
    const old = a.get(k);
    if (!old) continue;
    const c = fieldChanges(old, f);
    if (c.length) changed.push({ key: k, changes: c });
  }
  return {
    added: [...b.keys()].filter((k) => !a.has(k)),
    removed: [...a.keys()].filter((k) => !b.has(k)),
    changed,
  };
}

/** Is `next` a narrower bound than `prev` (min raised / max lowered, numbers or ISO strings)? */
function tightened(prev: unknown, next: unknown, dir: 'min' | 'max'): boolean {
  const p = num(prev);
  const n = num(next);
  if (n === null) return false;
  if (p === null) return true;
  if (typeof p !== typeof n) return true;
  return dir === 'min' ? n > p : n < p;
}

function fieldBreaking(key: string, old: Field, f: Field, out: BreakingChange[]) {
  if (old.type !== f.type) {
    out.push({ key, reason: 'TYPE_CHANGED', params: { from: old.type, to: f.type } });
    return;
  }
  if (f.required && !old.required) out.push({ key, reason: 'NOW_REQUIRED' });
  if (f.requiredIf !== undefined && !same(old.requiredIf, f.requiredIf) && !old.required)
    out.push({ key, reason: 'NOW_CONDITIONALLY_REQUIRED' });
  if (f.unique && !old.unique) out.push({ key, reason: 'NOW_UNIQUE' });
  const ov = optionValues(old);
  const nv = optionValues(f);
  if (Array.isArray(ov) && Array.isArray(nv)) {
    const removed = ov.filter((v) => !nv.includes(v));
    if (removed.length) out.push({ key, reason: 'OPTIONS_REMOVED', params: { values: removed } });
  } else if (!same(ov, nv) && ov !== null) out.push({ key, reason: 'OPTIONS_SOURCE_CHANGED' });
  const bounds: string[] = [];
  if (tightened(old.min, f.min, 'min')) bounds.push('min');
  if (tightened(old.max, f.max, 'max')) bounds.push('max');
  if (tightened(old.minLength, f.minLength, 'min')) bounds.push('minLength');
  if (tightened(old.maxLength, f.maxLength, 'max')) bounds.push('maxLength');
  if (tightened(old.maxFiles, f.maxFiles, 'max')) bounds.push('maxFiles');
  if (tightened(old.minRows, f.minRows, 'min')) bounds.push('minRows');
  if (tightened(old.maxRows, f.maxRows, 'max')) bounds.push('maxRows');
  if (f.step !== undefined && !same(old.step, f.step)) bounds.push('step');
  if (bounds.length) out.push({ key, reason: 'BOUNDS_TIGHTENED', params: { bounds } });
  if (f.regex !== undefined && old.regex !== f.regex) out.push({ key, reason: 'PATTERN_CHANGED' });
  if (!same(old.lookup, f.lookup) && old.lookup) out.push({ key, reason: 'LOOKUP_TARGET_CHANGED' });
  if (old.type === 'repeat') {
    const a = new Map((old.fields ?? []).map((x) => [x.key, x]));
    for (const x of f.fields ?? []) {
      const o = a.get(x.key);
      if (!o) {
        if (x.required) out.push({ key: `${key}.${x.key}`, reason: 'NEW_REQUIRED' });
      } else fieldBreaking(`${key}.${x.key}`, o, x, out);
    }
    for (const k of a.keys())
      if (!(f.fields ?? []).some((x) => x.key === k)) out.push({ key: `${key}.${k}`, reason: 'REMOVED' });
  }
}

/**
 * Changes that can make stored records invalid or lose data (§11.8): removed fields, type changes, new / newly
 * (conditionally) required, newly unique, removed options, tightened bounds, changed patterns / lookup targets, the
 * same inside repeat rows. Only when the entity has records.
 */
export function breakingChanges(from: EntityDefinition | null, to: EntityDefinition, hasRecords: boolean) {
  if (!hasRecords || !from) return [];
  const a = fieldIndex(from.schema);
  const b = fieldIndex(to.schema);
  const out: BreakingChange[] = [];
  for (const k of a.keys()) if (!b.has(k)) out.push({ key: k, reason: 'REMOVED' });
  for (const [k, f] of b) {
    const old = a.get(k);
    if (!old) {
      if (f.required) out.push({ key: k, reason: 'NEW_REQUIRED' });
      continue;
    }
    fieldBreaking(k, old, f, out);
  }
  return out;
}

/** CSV cell → engine value by field type ('' = not answered). Multiselect cells are `;`-separated. */
export function fromCsvCell(f: Field, cell: string): unknown {
  const s = cell.trim();
  if (s === '') return undefined;
  switch (f.type) {
    case 'number':
    case 'decimal':
    case 'currency':
    case 'rating': {
      const n = Number(s);
      return Number.isFinite(n) ? n : s;
    }
    case 'checkbox':
      return ['true', '1', 'yes', 'y'].includes(s.toLowerCase())
        ? true
        : ['false', '0', 'no', 'n'].includes(s.toLowerCase())
          ? false
          : s;
    case 'multiselect':
      return s
        .split(';')
        .map((x) => x.trim())
        .filter(Boolean);
    case 'lookup':
      return f.lookup?.multiple
        ? s
            .split(';')
            .map((x) => x.trim())
            .filter(Boolean)
        : s;
    default:
      return s;
  }
}

/** Engine value → CSV cell. */
export function toCsvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.every((x) => typeof x !== 'object') ? v.join(';') : JSON.stringify(v);
  return typeof v === 'string' ? v : JSON.stringify(v);
}

/**
 * Locked fields of a record (approval-watched) plus everything they are calculated from, transitively: changing an
 * input of a locked calculated field (qty of amount = qty × unitPrice) is changing the locked value (M.2 #24).
 */
export function lockClosure(schema: FormSchema, keys: readonly string[]): string[] {
  if (keys.includes('*')) return ['*'];
  const idx = fieldIndex(schema);
  const out = new Set<string>();
  const todo = [...keys];
  while (todo.length) {
    const k = todo.pop()!;
    if (out.has(k)) continue;
    out.add(k);
    const f = idx.get(k);
    if (f?.type === 'calculated' && f.expression !== undefined) todo.push(...referencedKeys(f.expression));
  }
  return [...out].sort();
}
