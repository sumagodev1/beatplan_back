/**
 * Prints Phase 9 seed back-fill SQL for a migration (the seeds stay the single source; every statement idempotent):
 *   npx tsx scripts/gen-phase9-sql.ts --part masters --lists notification_event,work_type
 *   npx tsx scripts/gen-phase9-sql.ts --part policy --paths attendance.trackBreaks,gps.maxSpeedKmh
 *   npx tsx scripts/gen-phase9-sql.ts --part notifications
 * Masters: missing lists / values are created for every organization, seed metadata keys an organization does not have
 * yet are merged in (organization values win), and the STANDARD template bundle gets the full seeded list.
 */
import { MASTER_DEFAULTS } from '../prisma/seed-masters.js';
import { POLICY_FIELDS, policyFieldRow } from '../prisma/seed-policy.js';
import { NOTIFICATION_CATALOGUE, NOTIFICATION_LOCALES } from '../src/notifications/catalogue.js';

const q = (s: string | null | undefined) => (s == null ? 'NULL' : `'${s.replace(/'/g, "''")}'`);
const j = (v: unknown) => `${q(JSON.stringify(v))}::jsonb`;
const arr = (a: string[]) => (a.length ? `ARRAY[${a.map(q).join(', ')}]::TEXT[]` : 'ARRAY[]::TEXT[]');
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? '') : '';
};
const part = arg('part');
const out: string[] = [];

if (part === 'masters') {
  const lists = MASTER_DEFAULTS.filter((m) => arg('lists').split(',').includes(m.key));
  out.push('ALTER TABLE "master_lists" NO FORCE ROW LEVEL SECURITY;');
  out.push('ALTER TABLE "master_values" NO FORCE ROW LEVEL SECURITY;');
  for (const m of lists) {
    const t = `"_p9_${m.key}"`;
    out.push(`CREATE TEMP TABLE ${t} ("code" TEXT PRIMARY KEY, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);`);
    out.push(
      `INSERT INTO ${t} VALUES\n` +
        m.values
          .map((v) => `  (${q(v.code)}, ${v.sort}, ${j(v.labels)}, ${q(v.color ?? null)}, ${j(v.metadata ?? {})})`)
          .join(',\n') +
        ';',
    );
    out.push(`INSERT INTO "master_lists" ("id", "tenant_id", "key", "labels", "is_system", "allow_custom", "sort_order", "updated_at")
SELECT gen_random_uuid(), tn."id", ${q(m.key)}, ${j(m.labels)}, true, ${m.allowCustom ? 'true' : 'false'}, 400, CURRENT_TIMESTAMP
  FROM "tenants" tn
 WHERE NOT EXISTS (SELECT 1 FROM "master_lists" l WHERE l."tenant_id" = tn."id" AND l."key" = ${q(m.key)});
INSERT INTO "master_values" ("id", "tenant_id", "list_id", "code", "labels", "sort_order", "color", "metadata", "is_system", "updated_at")
SELECT gen_random_uuid(), l."tenant_id", l."id", v."code", v."labels", v."sort_order", v."color", v."metadata", true, CURRENT_TIMESTAMP
  FROM "master_lists" l CROSS JOIN ${t} v
 WHERE l."key" = ${q(m.key)} AND l."deleted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "master_values" mv WHERE mv."tenant_id" = l."tenant_id" AND mv."list_id" = l."id" AND mv."code" = v."code");
UPDATE "master_values" mv SET "metadata" = v."metadata" || mv."metadata", "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" l, ${t} v
 WHERE l."id" = mv."list_id" AND l."key" = ${q(m.key)} AND mv."code" = v."code"
   AND (v."metadata" - ARRAY(SELECT jsonb_object_keys(mv."metadata"))) <> '{}'::jsonb;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}',
         COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(COALESCE(tt."bundle"->'masters', '[]'::jsonb)) e
                    WHERE e->>'key' <> ${q(m.key)}), '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
           'key', ${q(m.key)}, 'labels', ${j(m.labels)},
           'values', (SELECT jsonb_agg(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order", 'labels', v."labels",
                                                          'metadata', v."metadata") ORDER BY v."sort_order") FROM ${t} v))))
 WHERE tt."key" = 'STANDARD';
DROP TABLE ${t};`);
  }
  out.push('ALTER TABLE "master_lists" FORCE ROW LEVEL SECURITY;');
  out.push('ALTER TABLE "master_values" FORCE ROW LEVEL SECURITY;');
}

if (part === 'policy') {
  const paths = new Set(arg('paths').split(','));
  out.push(
    'INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES',
  );
  out.push(
    POLICY_FIELDS.map((f, i) => ({ f, i }))
      .filter(({ f }) => paths.has(f.path))
      .map(({ f, i }) => {
        const r = policyFieldRow(f, i);
        return `  (${q(f.path)}, ${q(r.section)}, ${q(r.kind)}, ${arr(r.options)}, ${r.minValue ?? 'NULL'}, ${r.maxValue ?? 'NULL'}, ${r.isInteger}, ${q(r.unit)}, ${j(r.defaultValue)}, ${j(r.labels)}, ${q(r.legacyKey)}, ${r.orgOnly}, ${r.sortOrder}, true, CURRENT_TIMESTAMP)`;
      })
      .join(',\n') + '\nON CONFLICT ("path") DO NOTHING;',
  );
}

if (part === 'notifications') {
  out.push(
    'INSERT INTO "notification_template_catalogue" ("template_key", "event_code", "variables", "push_variables", "deep_link", "recipients_hint", "mandatory", "urgent") VALUES',
  );
  out.push(
    NOTIFICATION_CATALOGUE.map(
      (c) =>
        `  (${q(c.key)}, ${q(c.event)}, ${arr(c.variables)}, ${arr(c.pushVariables)}, ${c.link ? j(c.link) : 'NULL'}, ${q(c.hint)}, ${!!c.mandatory}, ${!!c.urgent})`,
    ).join(',\n') + '\nON CONFLICT ("template_key") DO NOTHING;',
  );
  out.push('INSERT INTO "notification_templates" ("key", "channel", "locale", "subject", "body", "updated_at") VALUES');
  const rows: string[] = [];
  for (const c of NOTIFICATION_CATALOGUE)
    for (const l of NOTIFICATION_LOCALES) {
      rows.push(`  (${q(c.key)}, 'IN_APP', ${q(l)}, ${q(c.title[l])}, ${q(c.body[l])}, CURRENT_TIMESTAMP)`);
      // PUSH: the title only + the push variables (lock-screen privacy); e-mail / SMS / WhatsApp fall back to IN_APP
      const pushBody = c.pushVariables.length ? c.pushVariables.map((v) => `{{${v}}}`).join(' · ') : '';
      rows.push(`  (${q(c.key)}, 'PUSH', ${q(l)}, ${q(c.title[l])}, ${q(pushBody)}, CURRENT_TIMESTAMP)`);
    }
  out.push(rows.join(',\n') + '\nON CONFLICT ("key", "channel", "locale") DO NOTHING;');
}

process.stdout.write(out.join('\n') + '\n');
