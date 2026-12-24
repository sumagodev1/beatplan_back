import { inject } from 'vitest';
import { fillClosureHistory } from '../../scripts/closure-history-fill.mjs';
import { closureRebuildTree } from '../../src/hierarchy/hierarchy-sql.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { withTenantTx } from '../../src/prisma/prisma.service.js';
import type { Harness } from '../support/harness.js';

/**
 * Builds Country → 10 States → 100 Regions → 1 000 Districts → `beatsPerDistrict` × 1 000 Beats on `tree` of `tid`,
 * its closure, its structure history (from 30 days ago) and 5 000 people on beats; then the closure history is filled
 * as for a tree from before Phase 11 B2 (scripts/closure-history-fill.mjs, short blocks). Returns the closure row count,
 * the level ids and the fill figures.
 */
export async function buildTree(
  h: Harness,
  app: PrismaClient,
  tid: string,
  tree: string,
  root: string,
  beatsPerDistrict = 49,
) {
  for (const [order, key] of [
    [40, 'DISTRICT'],
    [50, 'BEAT'],
  ] as const) {
    await h.owner.hierarchyLevel.create({
      data: { tenantId: tid, treeKey: tree, levelOrder: order, key, labels: { en: key } },
    });
  }
  const lv = await h.owner.hierarchyLevel.findMany({
    where: { tenantId: tid, treeKey: tree },
    orderBy: { levelOrder: 'asc' },
  });
  const [, state, city, district, beat] = lv.map((l) => l.id);
  await h.owner.$executeRaw`DELETE FROM node_user_assignments WHERE tenant_id = ${tid}::uuid AND tree_key = ${tree}`;
  await h.owner
    .$executeRaw`DELETE FROM hierarchy_closure_history WHERE tenant_id = ${tid}::uuid AND tree_key = ${tree}`;
  await h.owner.$executeRaw`DELETE FROM hierarchy_closure WHERE tenant_id = ${tid}::uuid AND tree_key = ${tree}`;
  await h.owner.$executeRaw`DELETE FROM hierarchy_node_history WHERE tenant_id = ${tid}::uuid AND tree_key = ${tree}`;
  await h.owner
    .$executeRaw`UPDATE hierarchy_nodes SET parent_id = NULL WHERE tenant_id = ${tid}::uuid AND tree_key = ${tree}`;
  await h.owner
    .$executeRaw`DELETE FROM hierarchy_nodes WHERE tenant_id = ${tid}::uuid AND tree_key = ${tree} AND id <> ${root}::uuid`;
  const level = async (levelId: string, parentLevel: string | null, per: number, prefix: string) =>
    h.owner.$executeRawUnsafe(
      `INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, parent_id, code, name, created_at, updated_at)
       SELECT gen_random_uuid(), $1::uuid, '${tree}', $2::uuid, p.id,
              '${prefix}-' || row_number() OVER (), '${prefix} ' || row_number() OVER (), now() - interval '30 days', now()
         FROM hierarchy_nodes p CROSS JOIN generate_series(1, ${per})
        WHERE p.tenant_id = $1::uuid AND p.tree_key = '${tree}' AND p.deleted_at IS NULL
          AND ${parentLevel ? `p.level_id = '${parentLevel}'::uuid` : `p.id = '${root}'::uuid`}`,
      tid,
      levelId,
    );
  await level(state!, null, 10, 'ST');
  await level(city!, state!, 10, 'RG');
  await level(district!, city!, 10, 'DS');
  await level(beat!, district!, beatsPerDistrict, 'BT');
  await h.owner.$executeRawUnsafe('ANALYZE hierarchy_nodes');
  const rows = await withTenantTx(app, tid, (tx) => closureRebuildTree(tx, tid, tree), { timeoutMs: 300_000 });
  await h.owner.$executeRaw`
    INSERT INTO hierarchy_node_history (id, tenant_id, tree_key, node_id, parent_id, level_id, code, name, status, valid_from)
    SELECT gen_random_uuid(), tenant_id, tree_key, id, parent_id, level_id, code, name, status, now() - interval '30 days'
      FROM hierarchy_nodes WHERE tenant_id = ${tid}::uuid AND tree_key = ${tree}`;
  // 5 000 people on beats (one per beat of the first 5 000), all primary-assigned since 2026-01-01.
  await h.owner.$executeRaw`
    INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, updated_at)
    SELECT gen_random_uuid(), ${tid}::uuid, 'P-' || g, 'Person ' || g,
           (CASE WHEN ${tree} = 'TERRITORY' THEN '7' ELSE '6' END) || lpad(g::text, 9, '0'), now()
      FROM generate_series(1, 5000) g`;
  await h.owner.$executeRaw`
    WITH b AS (SELECT id, row_number() OVER (ORDER BY code) AS rn FROM hierarchy_nodes
                WHERE tenant_id = ${tid}::uuid AND level_id = ${beat}::uuid),
         u AS (SELECT id, row_number() OVER (ORDER BY employee_code) AS rn FROM users
                WHERE tenant_id = ${tid}::uuid AND employee_code LIKE 'P-%')
    INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
    SELECT gen_random_uuid(), ${tid}::uuid, ${tree}, b.id, u.id, true, DATE '2026-01-01'
      FROM b JOIN u ON u.rn = b.rn`;
  await h.owner
    .$executeRaw`INSERT INTO hierarchy_closure_history_fill (tenant_id, tree_key) VALUES (${tid}::uuid, ${tree})
    ON CONFLICT (tenant_id, tree_key) DO UPDATE SET done_at = NULL, next_after = NULL, blocks = 0, rows = 0`;
  const t0 = performance.now();
  const fill = await fillClosureHistory({ connectionString: inject('ownerUrl') });
  const fillMs = Math.round(performance.now() - t0);
  return { rows, state: state!, city: city!, district: district!, beat: beat!, fill: { ...fill, ms: fillMs } };
}
