import { type Field, fieldIndex, type FormSchema, uniqueFields } from '../form-engine/index.js';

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
};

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

const optionValues = (f: Field) => (Array.isArray(f.options) ? f.options.map((o) => o.value).sort() : f.options);

/** Field-level diff of two definitions (top-level value fields). */
export function diffDefinitions(from: EntityDefinition | null, to: EntityDefinition): DefinitionDiff {
  const a = from ? fieldIndex(from.schema) : new Map<string, Field>();
  const b = fieldIndex(to.schema);
  const changed: DefinitionDiff['changed'] = [];
  for (const [k, f] of b) {
    const old = a.get(k);
    if (!old) continue;
    const c: string[] = [];
    if (old.type !== f.type) c.push('type');
    if (!!old.required !== !!f.required) c.push('required');
    if (JSON.stringify(optionValues(old)) !== JSON.stringify(optionValues(f))) c.push('options');
    if (!!old.unique !== !!f.unique) c.push('unique');
    if (JSON.stringify(old.visibleIf ?? null) !== JSON.stringify(f.visibleIf ?? null)) c.push('visibleIf');
    if (JSON.stringify(old.labels ?? {}) !== JSON.stringify(f.labels ?? {})) c.push('labels');
    if (old.regex !== f.regex || old.min !== f.min || old.max !== f.max) c.push('bounds');
    if (c.length) changed.push({ key: k, changes: c });
  }
  return {
    added: [...b.keys()].filter((k) => !a.has(k)),
    removed: [...a.keys()].filter((k) => !b.has(k)),
    changed,
  };
}

/** Changes that can make stored records invalid or lose data: removed fields, type changes, new required / unique. */
export function breakingChanges(diff: DefinitionDiff, to: EntityDefinition, hasRecords: boolean) {
  if (!hasRecords) return [];
  const b = fieldIndex(to.schema);
  const out: { key: string; reason: string }[] = diff.removed.map((key) => ({ key, reason: 'REMOVED' }));
  for (const c of diff.changed) {
    if (c.changes.includes('type')) out.push({ key: c.key, reason: 'TYPE_CHANGED' });
    if (c.changes.includes('required') && b.get(c.key)?.required) out.push({ key: c.key, reason: 'NOW_REQUIRED' });
    if (c.changes.includes('unique') && b.get(c.key)?.unique) out.push({ key: c.key, reason: 'NOW_UNIQUE' });
  }
  for (const k of diff.added) if (b.get(k)?.required) out.push({ key: k, reason: 'NEW_REQUIRED' });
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
