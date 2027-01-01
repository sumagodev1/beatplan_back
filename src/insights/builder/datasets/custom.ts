import type { Field } from '../../../form-engine/index.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { isPlaceKey } from '../../../rbac/position-access.js';
import type { Labels } from '../../reports/report-types.js';
import type { FieldDef, FieldType } from '../builder-types.js';
import { LOCATION } from './fields.js';

/**
 * Fields the organization defined itself: custom fields of a record (`custom_field_schemas`) and the fields of an
 * entity's records (PHASE11_CONTRACT §5.2). The key of the field is a parameter of the SQL, never a name in it; a value
 * that does not have the form of its type reads as empty instead of failing the whole answer.
 *
 * Sensitivity (P11-B130, the stricter reading): the form engine has no marker yet. A field with `sensitive: true` is
 * RESTRICTED and needs its `permission`; without one it is not offered at all. Geo fields are LOCATION; on the records of
 * a person (`places: 'PERSON'`) so is any field named like a position, whatever its type (a number `checkInLat`, a text
 * `lat`, a number kept as text), as `hidePositions` reads them; with `places: 'NONE'` neither is offered. Files, photos,
 * signatures, lists and repeats are not offered. Free text of the organization counts as personal: in the filters of a
 * shared view only its owner reads it.
 */
type Marked = Field & { sensitive?: boolean; permission?: string };

const NUM = /^-?[0-9]+(\.[0-9]+)?$/;
const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}/;
const MOMENT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}/;
const HHMM = /^[0-9]{2}:[0-9]{2}/;

const text = (s: Prisma.Sql, key: string) => Prisma.sql`(${s}.__custom ->> ${key}::text)`;
/**
 * The cast only of a value the database itself accepts as that type (pg_input_is_valid, PostgreSQL 16): a day like
 * 2026-02-30 or a month 13 has the form but is no date, and must read as empty, never fail the answer for everybody.
 */
const guarded = (s: Prisma.Sql, key: string, re: RegExp, value: Prisma.Sql, type: string, cast: Prisma.Sql) =>
  Prisma.sql`(CASE WHEN ${text(s, key)} ~ ${re.source} AND pg_input_is_valid(${value}, ${type}) THEN ${cast} END)`;

function valueSql(type: FieldType, key: string): (s: Prisma.Sql) => Prisma.Sql {
  switch (type) {
    case 'number':
    case 'money':
      return (s) => guarded(s, key, NUM, text(s, key), 'numeric', Prisma.sql`(${text(s, key)})::numeric`);
    case 'date':
      return (s) =>
        guarded(
          s,
          key,
          DAY,
          Prisma.sql`left(${text(s, key)}, 10)`,
          'date',
          Prisma.sql`left(${text(s, key)}, 10)::date`,
        );
    case 'datetime':
      return (s) => guarded(s, key, MOMENT, text(s, key), 'timestamptz', Prisma.sql`(${text(s, key)})::timestamptz`);
    case 'time':
      return (s) =>
        guarded(s, key, HHMM, Prisma.sql`left(${text(s, key)}, 5)`, 'time', Prisma.sql`left(${text(s, key)}, 5)`);
    case 'boolean':
      return (s) =>
        Prisma.sql`(CASE WHEN jsonb_typeof(${s}.__custom -> ${key}::text) = 'boolean'
          THEN (${s}.__custom -> ${key}::text)::boolean END)`;
    default:
      return (s) => Prisma.sql`NULLIF(${text(s, key)}, '')`;
  }
}

const typeOf = (f: Field): { type: FieldType; list?: string; values?: FieldDef['values'] } | null => {
  switch (f.type) {
    case 'text':
    case 'longtext':
    case 'qr':
      return { type: 'text' };
    case 'number':
    case 'decimal':
    case 'rating':
    case 'calculated':
      return { type: 'number' };
    case 'currency':
      return { type: 'money' };
    case 'date':
      return { type: 'date' };
    case 'datetime':
      return { type: 'datetime' };
    case 'time':
      return { type: 'time' };
    case 'checkbox':
      return { type: 'boolean' };
    case 'dropdown':
    case 'radio': {
      if (typeof f.options === 'string' && f.options.startsWith('master:'))
        return { type: 'master', list: f.options.slice('master:'.length) };
      const options = Array.isArray(f.options) ? f.options : [];
      return {
        type: 'status',
        values: options.map((o) => ({ code: o.value, labels: { en: o.value, ...(o.labels ?? {}) } })),
      };
    }
    case 'lookup':
      return f.lookup?.master && !f.lookup.multiple ? { type: 'master', list: f.lookup.master } : null;
    default:
      return null;
  }
};

/** The builder fields of one form schema. `prefix` keeps them apart from the dataset's own (`custom.`, `data.`). */
export function customFields(fields: readonly Field[], prefix: string, places?: 'PERSON' | 'NONE'): FieldDef[] {
  const out: FieldDef[] = [];
  for (const raw of fields) {
    const f = raw as Marked;
    if (f.sensitive && !f.permission) continue;
    const named = places !== undefined && isPlaceKey(f.key);
    if (places === 'NONE' && (f.type === 'geo' || named)) continue;
    const labels = { en: f.key, ...(f.labels ?? {}) } as Labels;
    if (f.type === 'geo') {
      for (const part of ['lat', 'lng'] as const)
        out.push({
          key: `${prefix}${f.key}.${part}`,
          labels: { ...labels, en: `${labels.en} (${part})` },
          type: 'number',
          sql: (s) =>
            Prisma.sql`(CASE WHEN (${s}.__custom -> ${f.key}::text ->> ${part}::text) ~ ${NUM.source}
              THEN (${s}.__custom -> ${f.key}::text ->> ${part}::text)::numeric END)`,
          sensitivity: 'LOCATION',
          ...LOCATION,
          custom: true,
        });
      continue;
    }
    const t = typeOf(f);
    if (!t) continue;
    if (named) {
      // a position under a name of its own (P11-B192): LOCATION like a geo field, read as a number whatever its type
      out.push({
        key: `${prefix}${f.key}`,
        labels,
        type: 'number',
        sql: valueSql('number', f.key),
        sensitivity: 'LOCATION',
        ...LOCATION,
        decimals: /accuracy/i.test(f.key) ? 2 : 6,
        ...(f.sensitive ? { requires: [...LOCATION.requires!, f.permission!] } : {}),
        custom: true,
      });
      continue;
    }
    out.push({
      key: `${prefix}${f.key}`,
      labels,
      type: t.type,
      sql: valueSql(t.type, f.key),
      sensitivity: f.sensitive ? 'RESTRICTED' : 'NONE',
      ...(f.sensitive ? { requires: [f.permission!] } : {}),
      ...(t.list ? { list: t.list } : {}),
      ...(t.values ? { values: t.values } : {}),
      ...(t.type === 'text' ? { personal: true } : {}),
      ...(t.type === 'date' || t.type === 'datetime' ? { dateField: true } : {}),
      custom: true,
    });
  }
  return out;
}
