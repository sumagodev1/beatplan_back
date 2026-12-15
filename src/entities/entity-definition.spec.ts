import { describe, expect, it } from 'vitest';
import type { Field } from '../form-engine/index.js';
import {
  breakingChanges,
  definitionIssues,
  diffDefinitions,
  EMPTY_DEFINITION,
  type EntityDefinition,
  fromCsvCell,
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
    expect(breakingChanges(d, next, false)).toEqual([]);
    expect(breakingChanges(d, next, true)).toEqual([
      { key: 'name', reason: 'REMOVED' },
      { key: 'tag', reason: 'TYPE_CHANGED' },
      { key: 'kind', reason: 'NOW_REQUIRED' },
      { key: 'serial', reason: 'NEW_REQUIRED' },
    ]);
    expect(diffDefinitions(null, base).added).toEqual(['tag', 'name', 'kind']);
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
