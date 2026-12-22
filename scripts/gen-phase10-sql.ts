/**
 * Prints Phase 10 seed back-fill SQL for a migration (the seeds stay the single source; every statement idempotent):
 *   npx tsx scripts/gen-phase10-sql.ts --part nav --surfaces MOBILE_TAB,MOBILE_DRAWER
 *     (navigation rows of the surfaces re-synced incl. `pinned`; rows of the surface no longer in the seed switched
 *      off; authz_version bump)
 *   npx tsx scripts/gen-phase10-sql.ts --part policy --paths attendance.startFieldWorkStep
 *     (new policy field rows)
 *   npx tsx scripts/gen-phase10-sql.ts --part policy-labels
 *     (hi / mr merged into the labels of every policy field; Super Admin edits of a language are kept)
 *   npx tsx scripts/gen-phase10-sql.ts --part terms --group role
 *     (terminology catalogue rows of a group; existing rows untouched)
 */
import { POLICY_FIELDS, policyFieldRow } from '../prisma/seed-policy.js';
import { POLICY_LABELS_HI_MR } from '../prisma/seed-policy-labels.js';
import { TERM_CATALOGUE } from '../prisma/seed-masters.js';
import { navigationRows } from '../prisma/seed-rbac.js';

const q = (s: string | null | undefined) => (s == null ? 'NULL' : `'${s.replace(/'/g, "''")}'`);
const j = (v: unknown) => `${q(JSON.stringify(v))}::jsonb`;
const arr = (a: string[]) => (a.length ? `ARRAY[${a.map(q).join(', ')}]::TEXT[]` : 'ARRAY[]::TEXT[]');
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? '') : '';
};
const part = arg('part');
const out: string[] = [];

if (part === 'nav') {
  const surfaces = arg('surfaces').split(',').filter(Boolean);
  const nav = navigationRows().filter((n) => surfaces.includes(n.surface));
  out.push(
    'INSERT INTO "navigation_items" ("key", "surface", "parent_key", "labels", "icon", "route", "order", "permission_keys", "gate_key", "module_key", "pinned", "is_active", "updated_at") VALUES',
  );
  out.push(
    nav
      .map(
        (n) =>
          `  (${q(n.key)}, ${q(n.surface)}, ${q(n.parentKey)}, ${j(n.labels)}, ${q(n.icon)}, ${q(n.route)}, ${n.order}, ${arr(n.permissionKeys)}, ${q(n.gateKey)}, ${q(n.moduleKey)}, ${n.pinned ? 'TRUE' : 'FALSE'}, TRUE, CURRENT_TIMESTAMP)`,
      )
      .join(',\n') +
      `\nON CONFLICT ("surface", "key") DO UPDATE SET "parent_key" = EXCLUDED."parent_key", "labels" = EXCLUDED."labels",
  "icon" = EXCLUDED."icon", "route" = EXCLUDED."route", "order" = EXCLUDED."order",
  "permission_keys" = EXCLUDED."permission_keys", "gate_key" = EXCLUDED."gate_key", "module_key" = EXCLUDED."module_key",
  "pinned" = EXCLUDED."pinned", "is_active" = TRUE, "updated_at" = CURRENT_TIMESTAMP;`,
  );
  for (const sf of surfaces) {
    const keys = nav.filter((n) => n.surface === sf).map((n) => n.key);
    out.push(
      `UPDATE "navigation_items" SET "is_active" = FALSE, "updated_at" = CURRENT_TIMESTAMP WHERE "surface" = ${q(sf)} AND "key" <> ALL(${arr(keys)});`,
    );
  }
  out.push(
    '-- every organization re-reads its menu and permissions (served with /auth/me + bootstrap, keyed by authz_version)',
  );
  out.push('UPDATE "tenants" SET "authz_version" = "authz_version" + 1;');
}

if (part === 'policy') {
  const paths = new Set(arg('paths').split(','));
  out.push(
    'INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "is_future", "sort_order", "is_active", "updated_at") VALUES',
  );
  out.push(
    POLICY_FIELDS.map((f, i) => ({ f, i }))
      .filter(({ f }) => paths.has(f.path))
      .map(({ f, i }) => {
        const r = policyFieldRow(f, i);
        return `  (${q(f.path)}, ${q(r.section)}, ${q(r.kind)}, ${arr(r.options)}, ${r.minValue ?? 'NULL'}, ${r.maxValue ?? 'NULL'}, ${r.isInteger}, ${q(r.unit)}, ${j(r.defaultValue)}, ${j(r.labels)}, ${q(r.legacyKey)}, ${r.orgOnly}, ${r.future}, ${r.sortOrder}, true, CURRENT_TIMESTAMP)`;
      })
      .join(',\n') + '\nON CONFLICT ("path") DO NOTHING;',
  );
}

if (part === 'policy-labels') {
  out.push('CREATE TEMP TABLE "_p10_policy_labels" ("path" TEXT PRIMARY KEY, "labels" JSONB);');
  out.push(
    `INSERT INTO "_p10_policy_labels" VALUES\n${Object.entries(POLICY_LABELS_HI_MR)
      .map(([p, l]) => `  (${q(p)}, ${j(l)})`)
      .join(',\n')};`,
  );
  // the seed's hi / mr only fill a language that is still missing (a Super Admin edit wins)
  out.push(`UPDATE "policy_fields" f SET "labels" = l."labels" || f."labels", "updated_at" = CURRENT_TIMESTAMP
  FROM "_p10_policy_labels" l WHERE l."path" = f."path";
DROP TABLE "_p10_policy_labels";`);
}

if (part === 'terms') {
  const group = arg('group');
  const rows = TERM_CATALOGUE.map((t, i) => ({ t, sort: (i + 1) * 10 })).filter(({ t }) => t.group === group);
  out.push('INSERT INTO "terminology_terms" ("key", "labels", "group_key", "sort_order", "updated_at") VALUES');
  out.push(
    rows.map(({ t, sort }) => `  (${q(t.key)}, ${j(t.labels)}, ${q(t.group)}, ${sort}, CURRENT_TIMESTAMP)`).join(',\n') +
      '\nON CONFLICT ("key") DO NOTHING;',
  );
}

process.stdout.write(out.join('\n') + '\n');
