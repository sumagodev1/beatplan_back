import { recordLocation } from './entity-records.service.js';
import { describe, expect, it } from 'vitest';
import type { Field } from '../form-engine/index.js';
import {
  breakingChanges,
  definitionIssues,
  diffDefinitions,
  EMPTY_DEFINITION,
  type EntityDefinition,
  fromCsvCell,
  lockClosure,
  lockedCategoriesOf,
  recordTitle,
  toCsvCell,
  uniqueNorm,
  uniqueValues,
} from './entity-definition.js';
import { ENTITY_ACTION_CHANNEL, entityPermissionRows } from './entity-permissions.js';

const def = (fields: Field[], over: Partial<EntityDefinition> = {}): EntityDefinition => ({
  ...EMPTY_DEFINITION,
  schema: { schemaVersion: 1, fields },
  ...over,
});
const base = def(
  [
    { key: 'tag', type: 'text', unique: true, required: true },
    { key: 'name', type: 'text' },
    { key: 'kind', type: 'dropdown', options: [{ value: 'A' }, { value: 'B' }] },
  ],
  { titleTemplate: '{tag} – {name}', searchFields: ['tag', 'name'], listColumns: ['tag'] },
);

describe('entity definition helpers', () => {
  it('title template, unique normalization and values', () => {
    expect(recordTitle(base, { tag: 'X-1', name: 'Van' })).toBe('X-1 – Van');
    expect(recordTitle(base, { tag: 'X-1' })).toBe('X-1 –');
    expect(uniqueNorm('  Ab   C ')).toBe('ab c');
    expect(uniqueValues(base, { tag: ' X-1 ', name: 'n' })).toEqual([{ field: 'tag', norm: 'x-1' }]);
  });

  it('definition issues point at the definition paths', () => {
    const bad = def([{ key: 'a', type: 'text' }], {
      searchFields: ['zz'],
      listColumns: ['a', 'a'],
      relations: [
        { key: 'r', labels: { en: 'R' }, target: 'customer', cardinality: 'ONE' },
        { key: 'r', labels: { en: 'R' }, target: 'user', cardinality: 'MANY' },
      ],
    });
    const codes = definitionIssues(bad).map((i) => `${i.path}:${i.code}`);
    expect(codes).toEqual(expect.arrayContaining(['searchFields.0:UNKNOWN_FIELD', 'relations.1.key:DUPLICATE_KEY']));
    expect(definitionIssues(base)).toEqual([]);
  });

  it('diff and breaking changes (only when records exist)', () => {
    const next = def([
      { key: 'tag', type: 'number', unique: true, required: true },
      { key: 'kind', type: 'dropdown', options: [{ value: 'A' }], required: true },
      { key: 'serial', type: 'text', required: true },
    ]);
    const d = diffDefinitions(base, next);
    expect(d).toEqual({
      added: ['serial'],
      removed: ['name'],
      changed: [
        { key: 'tag', changes: ['type'] },
        { key: 'kind', changes: ['required', 'options'] },
      ],
    });
    expect(breakingChanges(base, next, false)).toEqual([]);
    expect(breakingChanges(base, next, true)).toEqual([
      { key: 'name', reason: 'REMOVED' },
      { key: 'tag', reason: 'TYPE_CHANGED', params: { from: 'text', to: 'number' } },
      { key: 'kind', reason: 'NOW_REQUIRED' },
      { key: 'kind', reason: 'OPTIONS_REMOVED', params: { values: ['B'] } },
      { key: 'serial', reason: 'NEW_REQUIRED' },
    ]);
    expect(diffDefinitions(null, base).added).toEqual(['tag', 'name', 'kind']);
  });

  it('breaking changes cover bounds, patterns, conditional required, unique and repeat rows', () => {
    const from = def([
      { key: 'amount', type: 'currency', min: 0, max: 1000 },
      { key: 'code', type: 'text', regex: '[A-Z]+' },
      { key: 'note', type: 'text' },
      { key: 'serial', type: 'text' },
      { key: 'when', type: 'date', min: '2026-01-01' },
      {
        key: 'lines',
        type: 'repeat',
        maxRows: 10,
        fields: [
          { key: 'sku', type: 'text' },
          { key: 'qty', type: 'number', max: 100 },
        ],
      },
    ]);
    const to = def([
      { key: 'amount', type: 'currency', min: 0, max: 500, step: 0.01 },
      { key: 'code', type: 'text', regex: '[A-Z]{3}' },
      { key: 'note', type: 'text', requiredIf: { '==': [{ var: 'code' }, 'X'] } },
      { key: 'serial', type: 'text', unique: true },
      { key: 'when', type: 'date', min: '2026-06-01' },
      {
        key: 'lines',
        type: 'repeat',
        maxRows: 5,
        fields: [
          { key: 'qty', type: 'number', max: 10 },
          { key: 'batch', type: 'text', required: true },
        ],
      },
    ]);
    const reasons = breakingChanges(from, to, true).map((b) => `${b.key}:${b.reason}`);
    expect(reasons).toEqual([
      'amount:BOUNDS_TIGHTENED',
      'code:PATTERN_CHANGED',
      'note:NOW_CONDITIONALLY_REQUIRED',
      'serial:NOW_UNIQUE',
      'when:BOUNDS_TIGHTENED',
      'lines:BOUNDS_TIGHTENED',
      'lines.qty:BOUNDS_TIGHTENED',
      'lines.batch:NEW_REQUIRED',
      'lines.sku:REMOVED',
    ]);
    // Loosening is never breaking.
    expect(
      breakingChanges(
        to,
        { ...to, schema: { schemaVersion: 1, fields: [{ ...to.schema.fields[0]!, max: 9000 }] } },
        true,
      ),
    ).toEqual(expect.not.arrayContaining([expect.objectContaining({ key: 'amount', reason: 'BOUNDS_TIGHTENED' })]));
    expect(diffDefinitions(from, to).changed.find((c) => c.key === 'lines')?.changes).toEqual(
      expect.arrayContaining(['bounds', 'fields.qty.bounds', 'fields.batch.added', 'fields.sku.removed']),
    );
  });

  it('CSV cells round trip by field type', () => {
    expect(fromCsvCell({ key: 'n', type: 'number' }, ' 12.5 ')).toBe(12.5);
    expect(fromCsvCell({ key: 'n', type: 'number' }, 'x')).toBe('x'); // left for the engine to reject (TYPE)
    expect(fromCsvCell({ key: 'c', type: 'checkbox' }, 'Yes')).toBe(true);
    expect(fromCsvCell({ key: 'm', type: 'multiselect' }, 'a; b;')).toEqual(['a', 'b']);
    expect(fromCsvCell({ key: 't', type: 'text' }, '  ')).toBeUndefined();
    expect(toCsvCell(['a', 'b'])).toBe('a;b');
    expect(toCsvCell(5)).toBe('5');
    expect(toCsvCell({ a: 1 })).toBe('{"a":1}');
    expect(toCsvCell(null)).toBe('');
  });

  it('generated permissions: view/create/update BOTH, the rest WEB, labels from the plural', () => {
    expect(ENTITY_ACTION_CHANNEL).toEqual({
      view: 'BOTH',
      create: 'BOTH',
      update: 'BOTH',
      delete: 'WEB',
      export: 'WEB',
      import: 'WEB',
    });
    const rows = entityPermissionRows('asset', { en: 'Assets', hi: 'संपत्तियाँ' });
    expect(rows.map((r) => r.key)).toEqual([
      'entity.asset.view',
      'entity.asset.create',
      'entity.asset.update',
      'entity.asset.delete',
      'entity.asset.export',
      'entity.asset.import',
    ]);
    expect(rows[0]!.labels.en).toBe('View Assets');
  });
});

describe('lock closure and edit policy (review 2026-12-16)', () => {
  const schema = {
    schemaVersion: 1 as const,
    fields: [
      { key: 'qty', type: 'number' },
      { key: 'price', type: 'currency' },
      { key: 'net', type: 'calculated', expression: { '*': [{ var: 'qty' }, { var: 'price' }] } },
      { key: 'tax', type: 'calculated', expression: { '*': [{ var: 'net' }, 0.18] } },
      { key: 'note', type: 'text' },
    ] as Field[],
  };
  it('a locked calculated field locks its inputs transitively; "*" stays all', () => {
    expect(lockClosure(schema, ['tax'])).toEqual(['net', 'price', 'qty', 'tax']);
    expect(lockClosure(schema, ['note'])).toEqual(['note']);
    expect(lockClosure(schema, ['*', 'qty'])).toEqual(['*']);
    expect(lockClosure(schema, [])).toEqual([]);
  });
  it('locked categories default to DONE + CANCELLED and follow the definition', () => {
    expect(lockedCategoriesOf(EMPTY_DEFINITION)).toEqual(['DONE', 'CANCELLED']);
    expect(lockedCategoriesOf({ ...EMPTY_DEFINITION, editPolicy: { lockedCategories: [] } })).toEqual([]);
  });
});

describe('record location (Phase 7)', () => {
  const def = (locationField?: string) => ({
    schema: {
      fields: [
        { key: 'a', type: 'geo' },
        { key: 'b', type: 'geo' },
      ],
    },
    locationField,
  });
  it('uses the first geo field by default, or the configured one', () => {
    const data = { a: { lat: 1, lng: 2, accuracy: 5, capturedAt: '2026-12-16T00:00:00.000Z' }, b: { lat: 3, lng: 4 } };
    expect(recordLocation(def(), data)).toEqual({
      lat: 1,
      lng: 2,
      locationAccuracyM: 5,
      locationCapturedAt: new Date('2026-12-16T00:00:00.000Z'),
    });
    expect(recordLocation(def('b'), data)).toMatchObject({
      lat: 3,
      lng: 4,
      locationAccuracyM: null,
      locationCapturedAt: null,
    });
  });
  it('clears the columns when the value is missing or malformed', () => {
    expect(recordLocation(def(), {})).toEqual({
      lat: null,
      lng: null,
      locationAccuracyM: null,
      locationCapturedAt: null,
    });
    expect(recordLocation(def(), { a: { lat: 'x', lng: 2 } }).lat).toBeNull();
    expect(recordLocation({ schema: { fields: [{ key: 't', type: 'text' }] } }, { t: 'x' }).lat).toBeNull();
  });
});
