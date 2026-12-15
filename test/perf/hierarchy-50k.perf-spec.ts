import { randomUUID } from 'node:crypto';
import { closureRebuildTree } from '../../src/hierarchy/hierarchy-sql.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createPrismaClient, withTenantTx } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

const api = '/api/v1';
const TREE = 'TERRITORY';

/**
 * PHASE5 §2 / BUILD_GUIDE Phase 5 exit: a 50 000-node tree. Builds Country → 10 States → 100 Regions → 1 000 Districts
 * → 49 000 Beats (+ the 3 seeded nodes) with 5 000 people on beats, then times: closure rebuild in SQL, the territory
 * subtree scope of a state manager (users list), descendants of a state, the builder's full-tree pages, a subtree move
 * and an INSERT_MIDDLE_LEVEL restructure (preview + apply) over the whole tree. Thresholds are generous ceilings; the
 * measured times are printed and recorded in PROGRESS.md.
 */
describeDb('Phase 5 stress — 50k-node hierarchy', () => {
  let h: Harness;
  let app: PrismaClient;
  const times: Record<string, number> = {};
  const time = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    const out = await fn();
    times[label] = Math.round(performance.now() - t0);
    return out;
  };
  beforeAll(async () => {
    h = await createHarness();
    app = createPrismaClient(h.appUrl);
  });
  afterAll(async () => {
    await app.$disconnect();
    await h.close();
  });

  it('builds, scopes, traverses, moves and restructures a 50 000-node tree', async () => {
    const T = await seedTestTenant(h, 'PERF');
    const tid = T.tenantId;
    await h.owner.tenant.update({ where: { id: tid }, data: { maxHierarchyLevels: 10 } });
    const root = T.nodeIds.TERRITORY!.root!;
    // Levels: COUNTRY (10) STATE (20) CITY (30, = regions) + DISTRICT (40) + BEAT (50)
    for (const [order, key] of [
      [40, 'DISTRICT'],
      [50, 'BEAT'],
    ] as const) {
      await h.owner.hierarchyLevel.create({
        data: { tenantId: tid, treeKey: TREE, levelOrder: order, key, labels: { en: key } },
      });
    }
    const lv = await h.owner.hierarchyLevel.findMany({
      where: { tenantId: tid, treeKey: TREE },
      orderBy: { levelOrder: 'asc' },
    });
    const [, state, city, district, beat] = lv.map((l) => l.id);
    // Remove the seeded state / city (rebuilt below with the generated ones).
    await h.owner.$executeRaw`DELETE FROM node_user_assignments WHERE tenant_id = ${tid}::uuid AND tree_key = ${TREE}`;
    await h.owner.$executeRaw`DELETE FROM hierarchy_closure WHERE tenant_id = ${tid}::uuid AND tree_key = ${TREE}`;
    await h.owner.$executeRaw`DELETE FROM hierarchy_node_history WHERE tenant_id = ${tid}::uuid AND tree_key = ${TREE}`;
    await h.owner
      .$executeRaw`UPDATE hierarchy_nodes SET parent_id = NULL WHERE tenant_id = ${tid}::uuid AND tree_key = ${TREE}`;
    await h.owner
      .$executeRaw`DELETE FROM hierarchy_nodes WHERE tenant_id = ${tid}::uuid AND tree_key = ${TREE} AND id <> ${root}::uuid`;

    await time('insertNodes', async () => {
      const level = async (levelId: string, parentLevel: string | null, per: number, prefix: string) =>
        h.owner.$executeRawUnsafe(
          `INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, parent_id, code, name, updated_at)
           SELECT gen_random_uuid(), $1::uuid, '${TREE}', $2::uuid, p.id,
                  '${prefix}-' || row_number() OVER (), '${prefix} ' || row_number() OVER (), now()
             FROM hierarchy_nodes p CROSS JOIN generate_series(1, ${per})
            WHERE p.tenant_id = $1::uuid AND p.tree_key = '${TREE}' AND p.deleted_at IS NULL
              AND ${parentLevel ? `p.level_id = '${parentLevel}'::uuid` : `p.id = '${root}'::uuid`}`,
          tid,
          levelId,
        );
      await level(state!, null, 10, 'ST');
      await level(city!, state!, 10, 'RG');
      await level(district!, city!, 10, 'DS');
      await level(beat!, district!, 49, 'BT');
    });
    await h.owner.$executeRawUnsafe('ANALYZE hierarchy_nodes');
    const nodeCount = await h.owner.hierarchyNode.count({ where: { tenantId: tid, treeKey: TREE, deletedAt: null } });
    expect(nodeCount).toBeGreaterThanOrEqual(50_000);
    const closureRows = await time('closureRebuild', () =>
      withTenantTx(app, tid, (tx) => closureRebuildTree(tx, tid, TREE), { timeoutMs: 300_000 }),
    );
    expect(closureRows).toBe(1 + 10 * 2 + 100 * 3 + 1000 * 4 + 49_000 * 5);
    await h.owner.$executeRaw`
      INSERT INTO hierarchy_node_history (id, tenant_id, tree_key, node_id, parent_id, level_id, code, name, status, valid_from)
      SELECT gen_random_uuid(), tenant_id, tree_key, id, parent_id, level_id, code, name, status, created_at
        FROM hierarchy_nodes WHERE tenant_id = ${tid}::uuid AND tree_key = ${TREE}`;

    // 5 000 people on beats (one per beat of the first 5 000), all territory-assigned.
    await time('insertPeople', async () => {
      await h.owner.$executeRaw`
        INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, updated_at)
        SELECT gen_random_uuid(), ${tid}::uuid, 'P-' || g, 'Person ' || g, '7' || lpad(g::text, 9, '0'), now()
          FROM generate_series(1, 5000) g`;
      await h.owner.$executeRaw`
        WITH b AS (SELECT id, row_number() OVER (ORDER BY code) AS rn FROM hierarchy_nodes
                    WHERE tenant_id = ${tid}::uuid AND level_id = ${beat}::uuid),
             u AS (SELECT id, row_number() OVER (ORDER BY employee_code) AS rn FROM users
                    WHERE tenant_id = ${tid}::uuid AND employee_code LIKE 'P-%')
        INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
        SELECT gen_random_uuid(), ${tid}::uuid, ${TREE}, b.id, u.id, true, DATE '2026-01-01'
          FROM b JOIN u ON u.rn = b.rn`;
    });
    // The seeded manager anchors at the first state (territory scope); the role reads TERRITORY_SUBTREE.
    const firstState = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { tenantId: tid, levelId: state!, code: 'ST-1' },
    });
    await h.owner.nodeUserAssignment.create({
      data: {
        tenantId: tid,
        treeKey: TREE,
        nodeId: firstState.id,
        userId: T.managerId,
        isPrimary: true,
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      },
    });
    await h.owner.role.updateMany({
      where: { tenantId: tid, key: 'MANAGER' },
      data: { dataScope: 'TERRITORY_SUBTREE' },
    });
    await h.owner.tenant.update({ where: { id: tid }, data: { authzVersion: { increment: 1 } } });
    await h.owner.$executeRawUnsafe('ANALYZE');

    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const mgr = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
    const g = (s: { headers: Record<string, string> }, p: string) => h.http().get(`${api}${p}`).set(s.headers);

    const scoped = await time('scopeUsersListTerritorySubtree', () => g(mgr, '/admin/users?pageSize=50').expect(200));
    expect(scoped.body.pagination.total).toBeGreaterThan(400); // the state's beats hold ~490 people (+ the manager)
    const desc = await time('descendantsOfState', () =>
      g(admin, `/admin/hierarchy/nodes/${firstState.id}/descendants`).expect(200),
    );
    expect(desc.body.data.length).toBe(10 + 100 + 4900);
    const page = await time('fullTreeFirstPage5000', () =>
      g(admin, `/admin/hierarchy/trees/${TREE}/full?limit=5000`).expect(200),
    );
    expect(page.body.data.nodes).toHaveLength(5000);
    expect(page.body.data.nextCursor).toBeTruthy();
    await time('fullTreeLevelPage', () =>
      g(admin, `/admin/hierarchy/trees/${TREE}/full?levelId=${district}&limit=1000`).expect(200),
    );
    await time('nodeListSearch', () => g(admin, `/admin/hierarchy/trees/${TREE}/nodes?search=BT-4242`).expect(200));
    await time('meSummary', () => g(mgr, '/auth/me').expect(200));

    // Move a region (10 districts + 490 beats) to another state: closure rewritten for the subtree only.
    const region = await h.owner.hierarchyNode.findFirstOrThrow({ where: { tenantId: tid, parentId: firstState.id } });
    const otherState = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { tenantId: tid, levelId: state!, code: 'ST-2' },
    });
    await time('moveSubtree500', () =>
      h
        .http()
        .post(`${api}/admin/hierarchy/nodes/${region.id}/move`)
        .set(admin.headers)
        .send({ newParentId: otherState.id, reason: 'perf move', version: region.version })
        .expect(200),
    );

    // INSERT_MIDDLE_LEVEL above DISTRICT: 100 new nodes, each grouping the 10 districts of one region (1 000 moved).
    const districts = await h.owner.hierarchyNode.findMany({
      where: { tenantId: tid, levelId: district!, deletedAt: null },
      select: { id: true, parentId: true },
    });
    const byParent = new Map<string, string[]>();
    for (const d of districts) byParent.set(d.parentId!, [...(byParent.get(d.parentId!) ?? []), d.id]);
    const body = {
      operation: 'INSERT_MIDDLE_LEVEL',
      aboveLevelId: city,
      level: { key: 'CLUSTER', labels: { en: 'Cluster' } },
      grouping: [...byParent.values()].map((childNodeIds, i) => ({
        newNode: { code: `CL-${i + 1}`, name: `Cluster ${i + 1}` },
        childNodeIds,
      })),
      reason: 'perf restructure',
    };
    const post = (p: string, b: object) =>
      h
        .http()
        .post(`${api}/admin/hierarchy${p}`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send(b);
    const pv = await time('restructurePreview50k', () => post(`/trees/${TREE}/restructure/preview`, body).expect(200));
    expect(pv.body.data.impact).toMatchObject({ nodesCreated: 100, nodesMoved: 1000 });
    const ap = await time('restructureApply50k', () =>
      post(`/trees/${TREE}/restructure/apply`, { ...body, previewToken: pv.body.data.previewToken }).expect(200),
    );
    expect(ap.body.data.status).toBe('APPLIED');
    const check = await time('integrityCheck50k', () => post(`/trees/${TREE}/integrity-check`, {}).expect(200));
    expect(check.body.data).toMatchObject({ ok: true, nodes: nodeCount + 100 });

    process.stderr.write(`\n[perf] Phase 5 hierarchy, ${nodeCount} nodes (ms): ${JSON.stringify(times)}\n`);
    // Ceilings (generous: laptop + embedded PostgreSQL).
    expect(times.closureRebuild).toBeLessThan(60_000);
    expect(times.scopeUsersListTerritorySubtree).toBeLessThan(5_000);
    expect(times.descendantsOfState).toBeLessThan(5_000);
    expect(times.moveSubtree500).toBeLessThan(10_000);
    expect(times.restructureApply50k).toBeLessThan(120_000);
  });
});
