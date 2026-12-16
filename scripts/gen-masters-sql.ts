/**
 * Prints the SQL of the default masters (prisma/seed-masters.ts) and the terminology catalogue for a migration:
 *   npx tsx scripts/gen-masters-sql.ts
 * The seed stays the single source; the migration embeds the rows so existing organizations get every D.2 list.
 */
import { MASTER_DEFAULTS, TERM_CATALOGUE } from '../prisma/seed-masters.js';

const q = (s: string | null | undefined) => (s == null ? 'NULL' : `'${s.replace(/'/g, "''")}'`);
const j = (v: unknown) => `${q(JSON.stringify(v))}::jsonb`;
const out: string[] = [];
out.push('INSERT INTO "terminology_terms" ("key", "labels", "group_key", "sort_order") VALUES');
out.push(
  TERM_CATALOGUE.map((t, i) => `  (${q(t.key)}, ${j(t.labels)}, ${q(t.group)}, ${(i + 1) * 10})`).join(',\n') +
    '\nON CONFLICT ("key") DO NOTHING;',
);
out.push(
  'CREATE TEMP TABLE "_p6_lists" ("key" TEXT PRIMARY KEY, "labels" JSONB, "allow_custom" BOOLEAN, "sort_order" INT);',
);
out.push('INSERT INTO "_p6_lists" VALUES');
out.push(
  MASTER_DEFAULTS.map(
    (m, i) => `  (${q(m.key)}, ${j(m.labels)}, ${m.allowCustom ? 'true' : 'false'}, ${(i + 1) * 10})`,
  ).join(',\n') + ';',
);
out.push(
  'CREATE TEMP TABLE "_p6_values" ("list_key" TEXT, "code" TEXT, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);',
);
out.push('INSERT INTO "_p6_values" VALUES');
out.push(
  MASTER_DEFAULTS.flatMap((m) =>
    m.values.map(
      (v) => `  (${q(m.key)}, ${q(v.code)}, ${v.sort}, ${j(v.labels)}, ${q(v.color ?? null)}, ${j(v.metadata ?? {})})`,
    ),
  ).join(',\n') + ';',
);
out.push(`-- Bundle form (tenant_templates.bundle.masters) of the same lists
CREATE TEMP TABLE "_p6_bundle" ("key" TEXT PRIMARY KEY, "item" JSONB);
INSERT INTO "_p6_bundle"
SELECT l."key", jsonb_build_object('key', l."key", 'labels', l."labels", 'values', (
         SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order", 'labels', v."labels",
                  'color', v."color", 'metadata', CASE WHEN v."metadata" = '{}'::jsonb THEN NULL ELSE v."metadata" END))
                  ORDER BY v."sort_order")
           FROM "_p6_values" v WHERE v."list_key" = l."key"))
  FROM "_p6_lists" l;`);
process.stdout.write(out.join('\n') + '\n');
