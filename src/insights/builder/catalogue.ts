import type { EntityDefinition } from '../../entities/entity-definition.js';
import { ENTITY_MODULE, entityPermissionKey } from '../../entities/entity-permissions.js';
import { asDefinition } from '../../entities/entity-studio.service.js';
import type { Field } from '../../form-engine/index.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import type { Viewer } from '../kpi/catalogue.js';
import type { Labels } from '../reports/report-types.js';
import type { DatasetDef, FieldDef, Owner, RelationDef } from './builder-types.js';

/** A key of a form field that may stand in a relation's key */
const FIELD_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
import { CORE_DATASETS } from './datasets/core.js';
import { ageingFields } from './datasets/ageing.js';
import { customFields } from './datasets/custom.js';
import { COMMON as C, field, L, LOCATION } from './datasets/fields.js';

/** The module of the builder itself (PRO plan). */
export const BUILDER_MODULE = 'report_builder';
export const RECORD_PREFIX = 'record:';

const fieldsOf = (schema: unknown): Field[] => {
  const s = schema as { fields?: unknown } | null;
  return Array.isArray(s?.fields) ? (s.fields as Field[]) : [];
};

/** The dataset of the records of one entity of the organization (`record:<entityKey>`). */
export function recordDataset(key: string, labels: Labels, def: EntityDefinition): DatasetDef {
  const tree = def.nodeTreeKey ?? null;
  const owner: Owner = {
    parts: [{ person: '__user' }, ...(tree ? [{ node: '__node', tree }] : [])],
    join: 'ANY',
  };
  const fields: FieldDef[] = [
    field('title', C.title, 'text', 'title', 'NONE', { personal: true }),
    field('owner', L('Owner', 'स्वामी', 'मालक'), 'user', 'owner_user_id', 'NONE', { term: 'employee' }),
    ...(tree ? [field('node', L('Node', 'नोड', 'नोड'), 'node', 'node_id', 'NONE', { tree })] : []),
    ...(def.workflowKey
      ? [field('state', C.status, 'status', 'state_key', 'NONE', { workflow: def.workflowKey })]
      : []),
    field('created_at', C.created, 'datetime', 'created_at', 'NONE', { dateField: true }),
    field('updated_at', C.updated, 'datetime', 'updated_at', 'NONE', { dateField: true }),
    field('lat', L('Latitude', 'अक्षांश', 'अक्षांश'), 'number', 'lat', 'LOCATION', LOCATION),
    field('lng', L('Longitude', 'देशांतर', 'रेखांश'), 'number', 'lng', 'LOCATION', LOCATION),
    ...customFields(fieldsOf(def.schema), 'data.'),
  ];
  return {
    key: `${RECORD_PREFIX}${key}`,
    labels,
    kind: 'RECORD',
    module: ENTITY_MODULE,
    viewKeys: [entityPermissionKey(key, 'view')],
    owner,
    source: (ctx) => Prisma.sql`SELECT r.*, r.id::text AS __key, r.owner_user_id AS __user, r.node_id AS __node,
          r.id AS __id, r.created_at AS __created, r.data AS __custom
        FROM entity_records r
       WHERE r.tenant_id = ${ctx.tenantId}::uuid AND r.entity_key = ${key} AND r.deleted_at IS NULL`,
    fields,
    dateFields: ['created_at', 'updated_at'],
    defaultPeriod: null,
    ...(def.workflowKey ? { workflow: { entityKey: key } } : {}),
  };
}

/**
 * Every dataset of the organization: the platform's, with the organization's custom fields of their target, and one
 * per active entity. What a person may see of it is `openDatasets` / `fieldOpen`.
 */
export async function loadDatasets(tx: Tx): Promise<DatasetDef[]> {
  const [custom, entities] = await Promise.all([
    tx.$queryRaw<{ target: string; schema: unknown }[]>`
      SELECT DISTINCT ON (c.target) c.target, c.schema FROM custom_field_schemas c ORDER BY c.target, c.version DESC`,
    tx.$queryRaw<{ key: string; labels: Labels; definition: unknown }[]>`
      SELECT e.key, e.plural_labels AS labels, v.definition
        FROM dynamic_entities e
        JOIN dynamic_entity_versions v ON v.entity_id = e.id AND v.version = e.published_version
       WHERE e.status = 'ACTIVE' AND e.published_version IS NOT NULL
       ORDER BY e.key`,
  ]);
  const byTarget = new Map(custom.map((c) => [c.target, fieldsOf(c.schema)]));
  const core = CORE_DATASETS.map((d) => {
    const extra = d.customTarget ? customFields(byTarget.get(d.customTarget) ?? [], 'custom.') : [];
    return extra.length ? { ...d, fields: [...d.fields, ...extra] } : d;
  });
  const defs = entities.map((e) => ({
    key: e.key,
    labels: { ...(e.labels ?? {}), en: e.labels?.en || e.key },
    def: asDefinition(e.definition),
  }));
  const records = defs.map((e) => {
    const d = recordDataset(e.key, e.labels, e.def);
    // §5.5: the records of other entities that refer to this one (asset ← work order), one relation per reference
    const relations: RelationDef[] = defs.flatMap((a) => [
      // a reference field of the other entity's form
      ...fieldsOf(a.def.schema)
        .filter((f) => f.type === 'lookup' && f.lookup?.entity === e.key && !f.lookup.multiple && FIELD_KEY.test(f.key))
        .map((f) => ({
          key: `${a.key}.${f.key}`,
          labels: a.labels,
          dataset: `${RECORD_PREFIX}${a.key}`,
          parent: '__custom',
          parentSql: (src: Prisma.Sql) => Prisma.sql`${src}.__custom ->> ${f.key}::text`,
        })),
      // a relation of the other entity's definition (entity_relations): one row per link
      ...a.def.relations
        .filter((r) => r.target === e.key && FIELD_KEY.test(r.key))
        .map((r) => ({
          key: `${a.key}.${r.key}`,
          labels: { ...a.labels, ...(r.labels ?? {}) },
          dataset: `${RECORD_PREFIX}${a.key}`,
          parent: '__id',
          parentSql: (src: Prisma.Sql) => Prisma.sql`unnest(ARRAY(
              SELECT er.to_id::text FROM entity_relations er
               WHERE er.from_record_id = ${src}.__id AND er.entity_key = ${a.key} AND er.relation_key = ${r.key}
                 AND er.target = ${e.key} AND er.deleted_at IS NULL))`,
        })),
    ]);
    return relations.length ? { ...d, relations } : d;
  });
  // §5.5: the ageing of records with a workflow
  return [...core, ...records].map((d) => {
    const ageing = ageingFields(d);
    return ageing.length ? { ...d, fields: [...d.fields, ...ageing] } : d;
  });
}

/** The keys that open the dataset for the builder: its own view keys besides the key that opens the builder. */
export const datasetKeys = (d: DatasetDef, opener: string): string[] => [opener, ...d.viewKeys];

/** `builder: false`: a system view, which needs no builder module (§1.3) */
export function datasetOpen(d: DatasetDef, v: Viewer, opener: string, builder = true): boolean {
  return (
    (!builder || v.modules.has(BUILDER_MODULE)) &&
    (!d.module || v.modules.has(d.module)) &&
    datasetKeys(d, opener).every((k) => v.permissions.has(k)) &&
    // a dataset of location data needs the key of location data whatever field is used
    (!d.location || (v.permissions.has(PERM.gpsTimelineView) && v.modules.has('gps_tracking')))
  );
}

/** May the person use this field (§5.2)? A field without its permission is not in the metadata. */
export function fieldOpen(f: FieldDef, v: Viewer): boolean {
  if (f.sensitivity === 'RESTRICTED' && !f.requires?.length) return false;
  if (f.sensitivity === 'LOCATION' && !f.requires?.includes(PERM.gpsTimelineView)) return false;
  return (f.requires ?? []).every((k) => v.permissions.has(k)) && (!f.module || v.modules.has(f.module));
}

/** The keys a used field adds to the openings of the dataset: their scope must hold for every row too (§5.1). */
export const fieldKeys = (fields: readonly FieldDef[]): string[] => [
  ...new Set(fields.flatMap((f) => f.requires ?? [])),
];
