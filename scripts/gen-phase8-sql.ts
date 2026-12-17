/**
 * Prints the Phase 8 seed back-fill SQL for a migration (the seeds stay the single source):
 *   npx tsx scripts/gen-phase8-sql.ts --part workflows --keys plan,issue
 *   npx tsx scripts/gen-phase8-sql.ts --part policy --prefix planning.
 *   npx tsx scripts/gen-phase8-sql.ts --part rules
 *   npx tsx scripts/gen-phase8-sql.ts --part legacy-map
 *   npx tsx scripts/gen-phase8-sql.ts --part masters --lists target_type,visit_outcome
 *   npx tsx scripts/gen-phase8-sql.ts --part kpis
 * Every statement is idempotent (existing organization rows are never overwritten).
 */
import { MASTER_DEFAULTS } from '../prisma/seed-masters.js';
import { POLICY_FIELDS, policyFieldRow } from '../prisma/seed-policy.js';
import { LEGACY_PLAN_PERMISSION_MAP } from '../prisma/seed-rbac.js';
import { DEFAULT_WORKFLOWS } from '../prisma/seed-workflows.js';
import { DEFAULT_PLAN_APPROVAL_RULES, KPI_CATALOGUE } from '../src/planning/planning-defaults.js';

const q = (s: string | null | undefined) => (s == null ? 'NULL' : `'${s.replace(/'/g, "''")}'`);
const j = (v: unknown) => `${q(JSON.stringify(v))}::jsonb`;
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? '') : '';
};
const part = arg('part');
const out: string[] = [];

if (part === 'workflows') {
  const keys = new Set(arg('keys').split(','));
  const tag = arg('tag') || 'p8';
  out.push(`CREATE TEMP TABLE "_${tag}_workflows" ("key" TEXT PRIMARY KEY, "labels" JSONB, "definition" JSONB);`);
  out.push(`INSERT INTO "_${tag}_workflows" VALUES`);
  out.push(
    DEFAULT_WORKFLOWS.filter((w) => keys.has(w.key))
      .map((w) => `  (${q(w.key)}, ${j(w.labels)}, ${j(w.definition)})`)
      .join(',\n') + ';',
  );
}

if (part === 'policy') {
  const prefix = arg('prefix');
  out.push(
    'INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES',
  );
  out.push(
    POLICY_FIELDS.map((f, i) => ({ f, i }))
      .filter(({ f }) => f.path.startsWith(prefix))
      .map(({ f, i }) => {
        const r = policyFieldRow(f, i);
        const opts = r.options.length ? `ARRAY[${r.options.map(q).join(', ')}]::TEXT[]` : 'ARRAY[]::TEXT[]';
        return `  (${q(f.path)}, ${q(r.section)}, ${q(r.kind)}, ${opts}, ${r.minValue ?? 'NULL'}, ${r.maxValue ?? 'NULL'}, ${r.isInteger}, ${q(r.unit)}, ${j(r.defaultValue)}, ${j(r.labels)}, ${q(r.legacyKey)}, ${r.orgOnly}, ${r.sortOrder}, true, CURRENT_TIMESTAMP)`;
      })
      .join(',\n') + '\nON CONFLICT ("path") DO NOTHING;',
  );
}

if (part === 'kpis') {
  // KPI catalogue for every organization without it (version 1 + its version row)
  out.push(
    'CREATE TEMP TABLE "_p8_kpis" ("code" TEXT PRIMARY KEY, "labels" JSONB, "unit" TEXT, "aggregation" TEXT, "definition" JSONB, "sort_order" INT);',
  );
  out.push('INSERT INTO "_p8_kpis" VALUES');
  out.push(
    KPI_CATALOGUE.map(
      (k, i) =>
        `  (${q(k.code)}, ${j(k.labels)}, ${q(k.unit)}, ${q(k.aggregation)}, ${j(k.definition)}, ${(i + 1) * 10})`,
    ).join(',\n') + ';',
  );
  out.push(`INSERT INTO "kpi_definitions" ("id", "tenant_id", "code", "labels", "unit", "aggregation", "definition", "sort_order")
SELECT gen_random_uuid(), t."id", k."code", k."labels", k."unit", k."aggregation", k."definition", k."sort_order"
  FROM "tenants" t CROSS JOIN "_p8_kpis" k
 WHERE NOT EXISTS (SELECT 1 FROM "kpi_definitions" d WHERE d."tenant_id" = t."id" AND d."code" = k."code");
INSERT INTO "kpi_versions" ("id", "tenant_id", "kpi_id", "version", "definition")
SELECT gen_random_uuid(), d."tenant_id", d."id", 1,
       jsonb_build_object('unit', d."unit", 'aggregation', d."aggregation") || d."definition"
  FROM "kpi_definitions" d
 WHERE NOT EXISTS (SELECT 1 FROM "kpi_versions" v WHERE v."kpi_id" = d."id");
DROP TABLE "_p8_kpis";`);
}

if (part === 'rules') {
  out.push(
    'CREATE TEMP TABLE "_p8_rules" ("key" TEXT PRIMARY KEY, "labels" JSONB, "entity_key" TEXT, "definition" JSONB);',
  );
  out.push('INSERT INTO "_p8_rules" VALUES');
  out.push(
    DEFAULT_PLAN_APPROVAL_RULES.map(
      (r) => `  (${q(r.key)}, ${j(r.labels)}, ${q(r.entityKey)}, ${j(r.definition)})`,
    ).join(',\n') + ';',
  );
}

if (part === 'legacy-map') {
  out.push('CREATE TEMP TABLE "_p8_legacy_map" ("old_key" TEXT NOT NULL, "new_key" TEXT NOT NULL);');
  out.push('INSERT INTO "_p8_legacy_map" ("old_key", "new_key") VALUES');
  out.push(
    Object.entries(LEGACY_PLAN_PERMISSION_MAP)
      .flatMap(([o, ns]) => ns.map((n) => `  (${q(o)}, ${q(n)})`))
      .join(',\n') + ';',
  );
}

if (part === 'masters') {
  const lists = new Set(arg('lists').split(','));
  out.push('-- master value metadata (only where an organization still has the empty default metadata)');
  for (const m of MASTER_DEFAULTS.filter((x) => lists.has(x.key))) {
    for (const v of m.values.filter((x) => x.metadata && Object.keys(x.metadata).length)) {
      out.push(`UPDATE "master_values" mv SET "metadata" = ${j(v.metadata)}, "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" ml WHERE ml."id" = mv."list_id" AND ml."key" = ${q(m.key)} AND mv."code" = ${q(v.code)}
   AND mv."metadata" = '{}'::jsonb;`);
    }
  }
}

process.stdout.write(out.join('\n') + '\n');
