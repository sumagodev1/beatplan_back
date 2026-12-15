/**
 * Prints the INSERT statements of the RBAC platform catalogue (prisma/seed-rbac.ts) for a migration:
 *   npx tsx scripts/gen-rbac-sql.ts <part...>
 *   parts: groups permissions legacy templates transitions navigation template-descriptions policy-fields
 *          template-sync (UPDATE of every template's keys / channel / depth to the seed)
 * The seed stays the single source; migrations embed the generated rows so a migrated database works without a seed run.
 */
import {
  LEGACY_PERMISSION_MAP,
  NAVIGATION,
  PERMISSION_CATALOGUE_VERSION,
  PERMISSION_GROUPS,
  PERMISSIONS,
  ROLE_STATUS_TRANSITIONS,
  ROLE_TEMPLATES,
  templateChannel,
} from '../prisma/seed-rbac.js';
import { POLICY_FIELDS, policyFieldRow } from '../prisma/seed-policy.js';

const q = (s: string | null | undefined) => (s == null ? 'NULL' : `'${s.replace(/'/g, "''")}'`);
const j = (v: unknown) => `${q(JSON.stringify(v))}::jsonb`;
const arr = (a: string[]) => (a.length ? `ARRAY[${a.map(q).join(', ')}]::TEXT[]` : `ARRAY[]::TEXT[]`);
const parts = new Set(process.argv.slice(2));
const out: string[] = [];

if (parts.has('groups')) {
  out.push('INSERT INTO "permission_groups" ("key", "labels", "sort_order", "updated_at") VALUES');
  out.push(
    PERMISSION_GROUPS.map((g, i) => `  (${q(g.key)}, ${j(g.labels)}, ${(i + 1) * 10}, CURRENT_TIMESTAMP)`).join(',\n') +
      '\nON CONFLICT ("key") DO UPDATE SET "labels" = EXCLUDED."labels", "sort_order" = EXCLUDED."sort_order";',
  );
}
if (parts.has('permissions')) {
  out.push(
    'INSERT INTO "permission_catalogue" ("key", "group_key", "module_key", "labels", "description_labels", "channel", "sensitive", "sort_order", "catalogue_version", "updated_at") VALUES',
  );
  out.push(
    PERMISSIONS.map(
      (p, i) =>
        `  (${q(p.key)}, ${q(p.group)}, ${q(p.module)}, ${j(p.labels)}, '{}'::jsonb, ${q(p.channel)}, ${p.sensitive ? 'true' : 'false'}, ${(i + 1) * 10}, ${PERMISSION_CATALOGUE_VERSION}, CURRENT_TIMESTAMP)`,
    ).join(',\n') + '\nON CONFLICT ("key") DO NOTHING;',
  );
}
if (parts.has('legacy')) {
  out.push('INSERT INTO "_phase4_legacy_permission_map" ("old_key", "new_key") VALUES');
  out.push(
    Object.entries(LEGACY_PERMISSION_MAP)
      .flatMap(([o, ns]) => ns.map((n) => `  (${q(o)}, ${q(n)})`))
      .join(',\n') + ';',
  );
}
if (parts.has('templates')) {
  out.push(
    'INSERT INTO "role_templates" ("key", "labels", "data_scope", "permission_keys", "calculated_channel", "platform_only", "sort_order", "updated_at") VALUES',
  );
  out.push(
    ROLE_TEMPLATES.map(
      (t) =>
        `  (${q(t.key)}, ${j(t.labels)}, ${q(t.dataScope)}, ${arr(t.permissionKeys)}, ${q(templateChannel(t))}, ${t.platformOnly}, ${t.sortOrder}, CURRENT_TIMESTAMP)`,
    ).join(',\n') + '\nON CONFLICT ("key") DO NOTHING;',
  );
}
if (parts.has('template-descriptions')) {
  for (const t of ROLE_TEMPLATES) {
    out.push(`UPDATE "role_templates" SET "description_labels" = ${j(t.descriptionLabels)} WHERE "key" = ${q(t.key)};`);
  }
}
if (parts.has('policy-fields')) {
  const num = (n: number | null) => (n == null ? 'NULL' : String(n));
  out.push(
    'INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES',
  );
  out.push(
    POLICY_FIELDS.map((f, i) => {
      const r = policyFieldRow(f, i);
      return `  (${q(f.path)}, ${q(r.section)}, ${q(r.kind)}, ${arr(r.options)}, ${num(r.minValue)}, ${num(r.maxValue)}, ${r.isInteger}, ${q(r.unit)}, ${j(r.defaultValue)}, ${j(r.labels)}, ${q(r.legacyKey)}, ${r.orgOnly}, ${r.sortOrder}, true, CURRENT_TIMESTAMP)`;
    }).join(',\n') + '\nON CONFLICT ("path") DO NOTHING;',
  );
}
if (parts.has('template-sync')) {
  for (const t of ROLE_TEMPLATES) {
    out.push(
      `UPDATE "role_templates" SET "permission_keys" = ${arr(t.permissionKeys)}, "calculated_channel" = ${q(templateChannel(t))}, "scope_max_depth" = ${t.scopeMaxDepth ?? 'NULL'}, "updated_at" = CURRENT_TIMESTAMP WHERE "key" = ${q(t.key)};`,
    );
  }
}
if (parts.has('transitions')) {
  out.push('INSERT INTO "role_status_transitions" ("from_status", "to_status", "action", "labels") VALUES');
  out.push(
    ROLE_STATUS_TRANSITIONS.map(
      (t) => `  (${q(t.from)}::"RoleStatus", ${q(t.to)}::"RoleStatus", ${q(t.action)}, ${j(t.labels)})`,
    ).join(',\n') + '\nON CONFLICT DO NOTHING;',
  );
}
if (parts.has('navigation')) {
  const order = new Map<string, number>();
  out.push(
    'INSERT INTO "navigation_items" ("key", "surface", "parent_key", "labels", "icon", "route", "order", "permission_keys", "module_key", "updated_at") VALUES',
  );
  out.push(
    NAVIGATION.map((n) => {
      const scope = `${n.surface}:${n.parent ?? ''}`;
      const o = (order.get(scope) ?? 0) + 10;
      order.set(scope, o);
      return `  (${q(n.key)}, ${q(n.surface)}, ${q(n.parent ?? null)}, ${j(n.labels)}, ${q(n.icon ?? null)}, ${q(n.route ?? null)}, ${o}, ${arr(n.perms ?? [])}, ${q(n.module ?? null)}, CURRENT_TIMESTAMP)`;
    }).join(',\n') + '\nON CONFLICT ("surface", "key") DO NOTHING;',
  );
}
process.stdout.write(out.join('\n') + '\n');
