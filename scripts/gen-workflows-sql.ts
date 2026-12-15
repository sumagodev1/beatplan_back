/**
 * Prints the default workflows (prisma/seed-workflows.ts) as a temp-table INSERT for a migration:
 *   npx tsx scripts/gen-workflows-sql.ts
 * The seed stays the single source; the migration embeds the rows so existing organizations get them.
 */
import { DEFAULT_WORKFLOWS } from '../prisma/seed-workflows.js';

const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
const j = (v: unknown) => `${q(JSON.stringify(v))}::jsonb`;
process.stdout.write(
  'CREATE TEMP TABLE "_p6_workflows" ("key" TEXT PRIMARY KEY, "labels" JSONB, "definition" JSONB);' + '\n',
);
process.stdout.write('INSERT INTO "_p6_workflows" VALUES' + '\n');
process.stdout.write(
  DEFAULT_WORKFLOWS.map((w) => `  (${q(w.key)}, ${j(w.labels)}, ${j(w.definition)})`).join(',\n') + ';' + '\n',
);
