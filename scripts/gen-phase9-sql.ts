/**
 * Prints Phase 9 seed back-fill SQL for a migration (the seeds stay the single source; every statement idempotent):
 *   npx tsx scripts/gen-phase9-sql.ts --part masters --lists notification_event,work_type
 *   npx tsx scripts/gen-phase9-sql.ts --part policy --paths attendance.trackBreaks,gps.maxSpeedKmh
 *   npx tsx scripts/gen-phase9-sql.ts --part notifications
 *   npx tsx scripts/gen-phase9-sql.ts --part workflows --keys attendance_correction [--next-version]
 *   npx tsx scripts/gen-phase9-sql.ts --part rules --keys attendance_correction_manager
 *   npx tsx scripts/gen-phase9-sql.ts --part authz --keys leave.balance.manage --roles ORG_ADMIN --parents org.field,mgr.work
 *     (permission rows + system roles of those templates gain the keys + role templates re-synced + permission gates +
 *      navigation rows of the given parents re-synced + authz_version bump)
 * Masters: missing lists / values are created for every organization, seed metadata keys an organization does not have
 * yet are merged in (organization values win), and the STANDARD template bundle gets the full seeded list.
 */
import { MASTER_DEFAULTS } from '../prisma/seed-masters.js';
import { POLICY_FIELDS, policyFieldRow } from '../prisma/seed-policy.js';
import { NOTIFICATION_CATALOGUE, NOTIFICATION_LOCALES } from '../src/notifications/catalogue.js';
import { DEFAULT_WORKFLOWS } from '../prisma/seed-workflows.js';
import {
  navigationRows,
  PERMISSION_CATALOGUE_VERSION,
  PERMISSION_GATES,
  PERMISSIONS,
  ROLE_TEMPLATES,
  templateChannel,
} from '../prisma/seed-rbac.js';
import { DEFAULT_PLAN_APPROVAL_RULES } from '../src/planning/planning-defaults.js';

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
    out.push(
      `CREATE TEMP TABLE ${t} ("code" TEXT PRIMARY KEY, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);`,
    );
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

if (part === 'workflows') {
  const keys = new Set(arg('keys').split(','));
  const rows = DEFAULT_WORKFLOWS.filter((w) => keys.has(w.key));
  out.push('CREATE TEMP TABLE "_p9_workflows" ("key" TEXT PRIMARY KEY, "labels" JSONB, "definition" JSONB);');
  out.push(
    `INSERT INTO "_p9_workflows" VALUES\n${rows.map((w) => `  (${q(w.key)}, ${j(w.labels)}, ${j(w.definition)})`).join(',\n')};`,
  );
  // --next-version: a new default replaces the Sumago default of organizations that never published their own version
  // (published_by NULL on every version). The current default is unpublished first: one published version per
  // organization + key (workflow_definitions_current_uq) — the step a database with earlier data needs.
  // Without it: v1 only for organizations that have no version of the key.
  const insert = process.argv.includes('--next-version')
    ? `UPDATE "workflow_definitions" d
   SET "is_published" = false
 WHERE d."is_published"
   AND d."key" IN (SELECT w."key" FROM "_p9_workflows" w)
   AND NOT EXISTS (SELECT 1 FROM "workflow_definitions" o
                    WHERE o."tenant_id" = d."tenant_id" AND o."key" = d."key" AND o."published_by" IS NOT NULL);
INSERT INTO "workflow_definitions" ("id", "tenant_id", "key", "version", "is_published", "definition", "labels", "reason")
SELECT gen_random_uuid(), t."id", w."key",
       COALESCE((SELECT max(d."version") FROM "workflow_definitions" d WHERE d."tenant_id" = t."id" AND d."key" = w."key"), 0) + 1,
       true, w."definition", w."labels", 'Phase 9 default workflow (new version)'
  FROM "tenants" t CROSS JOIN "_p9_workflows" w
 WHERE NOT EXISTS (SELECT 1 FROM "workflow_definitions" d
                    WHERE d."tenant_id" = t."id" AND d."key" = w."key" AND d."published_by" IS NOT NULL);`
    : `INSERT INTO "workflow_definitions" ("id", "tenant_id", "key", "version", "is_published", "definition", "labels", "reason")
SELECT gen_random_uuid(), t."id", w."key", 1, true, w."definition", w."labels", 'Phase 9 default workflow'
  FROM "tenants" t CROSS JOIN "_p9_workflows" w
 WHERE NOT EXISTS (SELECT 1 FROM "workflow_definitions" d WHERE d."tenant_id" = t."id" AND d."key" = w."key");`;
  out.push(`ALTER TABLE "workflow_definitions" NO FORCE ROW LEVEL SECURITY;
${insert}
ALTER TABLE "workflow_definitions" FORCE ROW LEVEL SECURITY;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{workflows}',
         COALESCE(tt."bundle"->'workflows', '[]'::jsonb) || COALESCE((
           SELECT jsonb_agg(jsonb_build_object('key', w."key", 'labels', w."labels", 'definition', w."definition") ORDER BY w."key")
             FROM "_p9_workflows" w
            WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(tt."bundle"->'workflows', '[]'::jsonb)) e WHERE e->>'key' = w."key")
         ), '[]'::jsonb))
 WHERE tt."key" = 'STANDARD';
DROP TABLE "_p9_workflows";`);
}

if (part === 'rules') {
  const keys = new Set(arg('keys').split(','));
  const rows = DEFAULT_PLAN_APPROVAL_RULES.filter((r) => keys.has(r.key));
  out.push(
    'CREATE TEMP TABLE "_p9_rules" ("key" TEXT PRIMARY KEY, "labels" JSONB, "entity_key" TEXT, "definition" JSONB, "status" TEXT);',
  );
  out.push(
    `INSERT INTO "_p9_rules" VALUES\n${rows.map((r) => `  (${q(r.key)}, ${j(r.labels)}, ${q(r.entityKey)}, ${j(r.definition)}, ${q(r.status ?? 'ACTIVE')})`).join(',\n')};`,
  );
  out.push(`ALTER TABLE "approval_rules" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_rule_versions" NO FORCE ROW LEVEL SECURITY;
INSERT INTO "approval_rules" ("id", "tenant_id", "key", "labels", "entity_key", "status", "published_version", "draft", "draft_dirty", "updated_at")
SELECT gen_random_uuid(), t."id", r."key", r."labels", r."entity_key", r."status"::"DynamicEntityStatus", 1, r."definition", false, CURRENT_TIMESTAMP
  FROM "tenants" t CROSS JOIN "_p9_rules" r
 WHERE NOT EXISTS (SELECT 1 FROM "approval_rules" x WHERE x."tenant_id" = t."id" AND x."key" = r."key");
INSERT INTO "approval_rule_versions" ("id", "tenant_id", "rule_id", "rule_key", "version", "definition", "reason")
SELECT gen_random_uuid(), ar."tenant_id", ar."id", ar."key", 1, r."definition", 'Sumago default (Phase 9)'
  FROM "approval_rules" ar JOIN "_p9_rules" r ON r."key" = ar."key"
 WHERE NOT EXISTS (SELECT 1 FROM "approval_rule_versions" v WHERE v."tenant_id" = ar."tenant_id" AND v."rule_key" = ar."key" AND v."version" = 1);
ALTER TABLE "approval_rules" FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_rule_versions" FORCE ROW LEVEL SECURITY;
DROP TABLE "_p9_rules";`);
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

if (part === 'authz') {
  const keys = arg('keys').split(',').filter(Boolean);
  const roles = arg('roles').split(',').filter(Boolean);
  const parents = arg('parents').split(',').filter(Boolean);
  const perms = PERMISSIONS.map((p, i) => ({ p, sort: (i + 1) * 10 })).filter((x) => keys.includes(x.p.key));
  if (perms.length) {
    out.push(
      'INSERT INTO "permission_catalogue" ("key", "group_key", "module_key", "labels", "description_labels", "channel", "sensitive", "sort_order", "catalogue_version", "updated_at") VALUES',
    );
    out.push(
      perms
        .map(
          ({ p, sort }) =>
            `  (${q(p.key)}, ${q(p.group)}, ${q(p.module)}, ${j(p.labels)}, '{}'::jsonb, ${q(p.channel)}, ${!!p.sensitive}, ${sort}, ${PERMISSION_CATALOGUE_VERSION}, CURRENT_TIMESTAMP)`,
        )
        .join(',\n') + '\nON CONFLICT ("key") DO NOTHING;',
    );
  }
  for (const t of ROLE_TEMPLATES.filter((r) => roles.includes(r.key)))
    out.push(
      `UPDATE "role_templates" SET "permission_keys" = ${arr(t.permissionKeys)}, "calculated_channel" = ${q(templateChannel(t))}, "updated_at" = CURRENT_TIMESTAMP WHERE "key" = ${q(t.key)};`,
    );
  if (roles.length && keys.length) {
    out.push(`ALTER TABLE "roles" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE "_p9_role_add" ("role_id" UUID PRIMARY KEY);
INSERT INTO "_p9_role_add"
SELECT r."id" FROM "roles" r
 WHERE r."key" IN (${roles.map(q).join(', ')}) AND r."is_system_role" AND r."deleted_at" IS NULL
   AND NOT (r."permission_keys" @> ${arr(keys)});
UPDATE "roles" r
   SET "permission_keys" = ARRAY(SELECT DISTINCT k FROM unnest(r."permission_keys" || ${arr(keys)}) AS k ORDER BY k),
       "version" = r."version" + 1, "updated_at" = CURRENT_TIMESTAMP
  FROM "_p9_role_add" c WHERE r."id" = c."role_id";
INSERT INTO "role_versions" ("id", "tenant_id", "role_id", "version", "action", "snapshot", "actor_user_id", "reason")
SELECT gen_random_uuid(), r."tenant_id", r."id", r."version", 'permissions_changed',
       jsonb_build_object(
         'key', r."key", 'name', r."name", 'description', r."description", 'status', r."status",
         'dataScope', r."data_scope", 'scopeMaxDepth', r."scope_max_depth",
         'permissionKeys', (SELECT to_jsonb(array_agg(k ORDER BY k)) FROM unnest(r."permission_keys") AS k),
         'calculatedChannel', r."calculated_channel", 'confirmedChannel', r."confirmed_channel",
         'policyPriority', r."policy_priority", 'version', r."version"),
       NULL, ${q(`Sumago seed update (Phase 9): + ${keys.join(', ')}`)}
  FROM "roles" r JOIN "_p9_role_add" c ON c."role_id" = r."id";
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" FORCE ROW LEVEL SECURITY;
DROP TABLE "_p9_role_add";`);
  }
  const gates = PERMISSION_GATES.filter((g) => arg('gates').split(',').includes(g.key));
  if (gates.length) {
    out.push('INSERT INTO "permission_gates" ("key", "any_of", "description") VALUES');
    out.push(
      gates.map((g) => `  (${q(g.key)}, ${arr(g.anyOf)}, ${q(g.description)})`).join(',\n') +
        '\nON CONFLICT ("key") DO UPDATE SET "any_of" = EXCLUDED."any_of", "description" = EXCLUDED."description";',
    );
  }
  const surfaces = arg('surfaces').split(',').filter(Boolean);
  const nav = navigationRows().filter(
    (n) => (n.parentKey && parents.includes(n.parentKey)) || surfaces.includes(n.surface),
  );
  if (nav.length) {
    out.push(
      'INSERT INTO "navigation_items" ("key", "surface", "parent_key", "labels", "icon", "route", "order", "permission_keys", "gate_key", "module_key", "is_active", "updated_at") VALUES',
    );
    out.push(
      nav
        .map(
          (n) =>
            `  (${q(n.key)}, ${q(n.surface)}, ${q(n.parentKey)}, ${j(n.labels)}, ${q(n.icon)}, ${q(n.route)}, ${n.order}, ${arr(n.permissionKeys)}, ${q(n.gateKey)}, ${q(n.moduleKey)}, TRUE, CURRENT_TIMESTAMP)`,
        )
        .join(',\n') +
        `\nON CONFLICT ("surface", "key") DO UPDATE SET "parent_key" = EXCLUDED."parent_key", "labels" = EXCLUDED."labels",
  "icon" = EXCLUDED."icon", "route" = EXCLUDED."route", "order" = EXCLUDED."order",
  "permission_keys" = EXCLUDED."permission_keys", "gate_key" = EXCLUDED."gate_key", "module_key" = EXCLUDED."module_key",
  "is_active" = TRUE, "updated_at" = CURRENT_TIMESTAMP;`,
    );
  }
  out.push(
    '-- every organization re-reads its menu and permissions (served with /auth/me + bootstrap, keyed by authz_version)',
  );
  out.push('UPDATE "tenants" SET "authz_version" = "authz_version" + 1;');
}

process.stdout.write(out.join('\n') + '\n');
