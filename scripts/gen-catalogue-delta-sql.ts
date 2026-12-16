/**
 * Prints the SQL of a catalogue DELTA (new permission keys, gates, navigation, master lists) for a migration, plus the
 * back-fill of existing organizations (system roles of a template gain the template's new keys; new master lists /
 * values; the STANDARD template bundle):
 *   npx tsx scripts/gen-catalogue-delta-sql.ts --tag p7a --keys k1,k2 --lists department,grade [--reason "…"]
 * The seed stays the single source (prisma/seed-rbac.ts, prisma/seed-masters.ts); every statement is idempotent.
 * Navigation and gates are upserted in full (order / gate / permissions follow the seed).
 */
import { MASTER_DEFAULTS } from '../prisma/seed-masters.js';
import {
  navigationRows,
  PERMISSION_CATALOGUE_VERSION,
  PERMISSION_GATES,
  PERMISSIONS,
  ROLE_TEMPLATES,
  templateChannel,
} from '../prisma/seed-rbac.js';

const q = (s: string | null | undefined) => (s == null ? 'NULL' : `'${s.replace(/'/g, "''")}'`);
const j = (v: unknown) => `${q(JSON.stringify(v))}::jsonb`;
const arr = (a: string[]) => (a.length ? `ARRAY[${a.map(q).join(', ')}]::TEXT[]` : `ARRAY[]::TEXT[]`);
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? '') : '';
};
const tag = arg('tag') || 'delta';
const keys = new Set(arg('keys').split(',').filter(Boolean));
const lists = new Set(arg('lists').split(',').filter(Boolean));
const reason = arg('reason') || `Sumago seed update (${tag})`;
const out: string[] = [];

for (const k of keys) if (!PERMISSIONS.some((p) => p.key === k)) throw new Error(`unknown permission ${k}`);
for (const l of lists) if (!MASTER_DEFAULTS.some((m) => m.key === l)) throw new Error(`unknown list ${l}`);

if (keys.size) {
  out.push('-- ───────── permission catalogue: new keys (appended; existing sort orders unchanged) ─────────');
  out.push(
    'INSERT INTO "permission_catalogue" ("key", "group_key", "module_key", "labels", "description_labels", "channel", "sensitive", "sort_order", "catalogue_version", "updated_at") VALUES',
  );
  out.push(
    PERMISSIONS.map((p, i) => ({ p, i }))
      .filter(({ p }) => keys.has(p.key))
      .map(
        ({ p, i }) =>
          `  (${q(p.key)}, ${q(p.group)}, ${q(p.module)}, ${j(p.labels)}, '{}'::jsonb, ${q(p.channel)}, ${p.sensitive ? 'true' : 'false'}, ${(i + 1) * 10}, ${PERMISSION_CATALOGUE_VERSION}, CURRENT_TIMESTAMP)`,
      )
      .join(',\n') + '\nON CONFLICT ("key") DO NOTHING;',
  );
  out.push('-- role templates follow the seed');
  for (const t of ROLE_TEMPLATES) {
    out.push(
      `UPDATE "role_templates" SET "permission_keys" = ${arr(t.permissionKeys)}, "calculated_channel" = ${q(templateChannel(t))}, "updated_at" = CURRENT_TIMESTAMP WHERE "key" = ${q(t.key)};`,
    );
  }
}

out.push('-- ───────── permission gates + navigation (upsert: the seed is the source) ─────────');
out.push('INSERT INTO "permission_gates" ("key", "any_of", "description") VALUES');
out.push(
  PERMISSION_GATES.map((g) => `  (${q(g.key)}, ${arr(g.anyOf)}, ${q(g.description)})`).join(',\n') +
    '\nON CONFLICT ("key") DO UPDATE SET "any_of" = EXCLUDED."any_of", "description" = EXCLUDED."description";',
);
out.push(
  'INSERT INTO "navigation_items" ("key", "surface", "parent_key", "labels", "icon", "route", "order", "permission_keys", "gate_key", "module_key", "updated_at") VALUES',
);
out.push(
  navigationRows()
    .map(
      (n) =>
        `  (${q(n.key)}, ${q(n.surface)}, ${q(n.parentKey)}, ${j(n.labels)}, ${q(n.icon)}, ${q(n.route)}, ${n.order}, ${arr(n.permissionKeys)}, ${q(n.gateKey)}, ${q(n.moduleKey)}, CURRENT_TIMESTAMP)`,
    )
    .join(',\n') +
    '\nON CONFLICT ("surface", "key") DO UPDATE SET "order" = EXCLUDED."order", "permission_keys" = EXCLUDED."permission_keys", "gate_key" = EXCLUDED."gate_key", "module_key" = EXCLUDED."module_key", "updated_at" = CURRENT_TIMESTAMP;',
);

if (lists.size) {
  const seeds = MASTER_DEFAULTS.map((m, i) => ({ m, i })).filter(({ m }) => lists.has(m.key));
  out.push('-- ───────── master lists (system lists of every organization + STANDARD bundle) ─────────');
  out.push(
    `CREATE TEMP TABLE "_${tag}_lists" ("key" TEXT PRIMARY KEY, "labels" JSONB, "allow_custom" BOOLEAN, "sort_order" INT);`,
  );
  out.push(`INSERT INTO "_${tag}_lists" VALUES`);
  out.push(
    seeds
      .map(({ m, i }) => `  (${q(m.key)}, ${j(m.labels)}, ${m.allowCustom ? 'true' : 'false'}, ${(i + 1) * 10})`)
      .join(',\n') + ';',
  );
  out.push(
    `CREATE TEMP TABLE "_${tag}_values" ("list_key" TEXT, "code" TEXT, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);`,
  );
  out.push(`INSERT INTO "_${tag}_values" VALUES`);
  out.push(
    seeds
      .flatMap(({ m }) =>
        m.values.map(
          (v) =>
            `  (${q(m.key)}, ${q(v.code)}, ${v.sort}, ${j(v.labels)}, ${q(v.color ?? null)}, ${j(v.metadata ?? {})})`,
        ),
      )
      .join(',\n') + ';',
  );
  out.push(`UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}', COALESCE(tt."bundle" -> 'masters', '[]'::jsonb) || COALESCE((
         SELECT jsonb_agg(jsonb_build_object('key', l."key", 'labels', l."labels", 'values', (
                  SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order",
                           'labels', v."labels", 'color', v."color", 'metadata', v."metadata")) ORDER BY v."sort_order")
                    FROM "_${tag}_values" v WHERE v."list_key" = l."key")) ORDER BY l."sort_order")
           FROM "_${tag}_lists" l
          WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(tt."bundle" -> 'masters', '[]'::jsonb)) m
                             WHERE m ->> 'key' = l."key")), '[]'::jsonb))
 WHERE tt."key" = 'STANDARD';`);
  out.push(`ALTER TABLE "master_lists" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" NO FORCE ROW LEVEL SECURITY;
INSERT INTO "master_lists" ("id", "tenant_id", "key", "labels", "is_system", "allow_custom", "sort_order", "updated_at")
SELECT gen_random_uuid(), t."id", p."key", p."labels", true, p."allow_custom", p."sort_order", CURRENT_TIMESTAMP
  FROM "tenants" t CROSS JOIN "_${tag}_lists" p
 WHERE NOT EXISTS (SELECT 1 FROM "master_lists" l WHERE l."tenant_id" = t."id" AND l."key" = p."key");
INSERT INTO "master_values" ("id", "tenant_id", "list_id", "code", "labels", "sort_order", "color", "metadata", "is_system", "updated_at")
SELECT gen_random_uuid(), l."tenant_id", l."id", v."code", v."labels", v."sort_order", v."color", v."metadata", true, CURRENT_TIMESTAMP
  FROM "master_lists" l JOIN "_${tag}_values" v ON v."list_key" = l."key"
 WHERE l."deleted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "master_values" mv WHERE mv."tenant_id" = l."tenant_id" AND mv."list_id" = l."id" AND mv."code" = v."code");
ALTER TABLE "master_lists" FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" FORCE ROW LEVEL SECURITY;
DROP TABLE "_${tag}_values";
DROP TABLE "_${tag}_lists";`);
}

if (keys.size) {
  out.push("-- ───────── existing organizations: system roles gain their template's new keys ─────────");
  out.push(`CREATE TEMP TABLE "_${tag}_tpl" ("key" TEXT PRIMARY KEY, "add_keys" TEXT[] NOT NULL);`);
  const rows = ROLE_TEMPLATES.map((t) => ({ key: t.key, add: t.permissionKeys.filter((k) => keys.has(k)) })).filter(
    (r) => r.add.length,
  );
  if (rows.length) {
    out.push(`INSERT INTO "_${tag}_tpl" VALUES`);
    out.push(rows.map((r) => `  (${q(r.key)}, ${arr(r.add)})`).join(',\n') + ';');
  }
  out.push(`ALTER TABLE "roles" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE "_${tag}_role_add" ("role_id" UUID PRIMARY KEY, "add_keys" TEXT[] NOT NULL);
INSERT INTO "_${tag}_role_add"
SELECT r."id", ARRAY(SELECT k FROM unnest(t."add_keys") k WHERE NOT k = ANY (r."permission_keys"))
  FROM "roles" r JOIN "_${tag}_tpl" t ON t."key" = r."key"
 WHERE r."is_system_role" AND r."deleted_at" IS NULL;
DELETE FROM "_${tag}_role_add" WHERE cardinality("add_keys") = 0;
UPDATE "roles" r
   SET "permission_keys" = r."permission_keys" || c."add_keys", "version" = r."version" + 1, "updated_at" = CURRENT_TIMESTAMP
  FROM "_${tag}_role_add" c WHERE r."id" = c."role_id";
INSERT INTO "role_versions" ("id", "tenant_id", "role_id", "version", "action", "snapshot", "actor_user_id", "reason")
SELECT gen_random_uuid(), r."tenant_id", r."id", r."version", 'permissions_changed',
       jsonb_build_object(
         'key', r."key", 'name', r."name", 'description', r."description", 'status', r."status",
         'dataScope', r."data_scope", 'scopeMaxDepth', r."scope_max_depth",
         'permissionKeys', (SELECT to_jsonb(array_agg(k ORDER BY k)) FROM unnest(r."permission_keys") AS k),
         'calculatedChannel', r."calculated_channel", 'confirmedChannel', r."confirmed_channel",
         'policyPriority', r."policy_priority", 'version', r."version"),
       NULL, ${q(reason)}
  FROM "roles" r JOIN "_${tag}_role_add" c ON c."role_id" = r."id";
UPDATE "tenants" t SET "authz_version" = t."authz_version" + 1
 WHERE EXISTS (SELECT 1 FROM "roles" r JOIN "_${tag}_role_add" c ON c."role_id" = r."id" WHERE r."tenant_id" = t."id");
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" FORCE ROW LEVEL SECURITY;
DROP TABLE "_${tag}_role_add";
DROP TABLE "_${tag}_tpl";`);
}
out.push('UPDATE "tenants" t SET "config_version" = t."config_version" + 1;');
process.stdout.write(out.join('\n') + '\n');
