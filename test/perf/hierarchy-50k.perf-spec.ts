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
 * PHASE5 §2 / BUILD_GUIDE Phase 5 exit: a 50 000-node tree (and, since the review, a SECOND 50 000-node organization on
 * ORG_REPORTING so every query also proves its tenant predicate, "as of" traversals, REMOVE_LEVEL over 49 000 nodes and
 * the < 30 s restructure budget of PHASE5 §6). Builds Country → 10 States → 100 Regions → 1 000 Districts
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

  /** Builds Country → 10 States → 100 Regions → 1 000 Districts → 49 000 Beats on `tree` of `tid` (+ history). */
  async function buildTree(tid: string, tree: string, root: string) {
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
    await level(beat!, district!, 49, 'BT');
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
    return { rows, state: state!, city: city!, district: district!, beat: beat! };
  }

  it('builds, scopes, traverses, moves and restructures two 50 000-node trees', async () => {
    const T = await seedTestTenant(h, 'PERF');
    const B = await seedTestTenant(h, 'PERFB');
    const tid = T.tenantId;
    for (const t of [T, B]) {
      await h.owner.tenant.update({ where: { id: t.tenantId }, data: { maxHierarchyLevels: 10 } });
    }
    const built = await time('buildTenantA', () => buildTree(tid, TREE, T.nodeIds.TERRITORY!.root!));
    const { state, city, district, beat } = built;
    // the second organization: same shape on ORG_REPORTING (its writes recompute reports_to)
    const bRoot = B.nodeIds.ORG_REPORTING!.root!;
    const builtB = await time('buildTenantB', () => buildTree(B.tenantId, 'ORG_REPORTING', bRoot));
    expect(built.rows).toBe(1 + 10 * 2 + 100 * 3 + 1000 * 4 + 49_000 * 5);
    expect(builtB.rows).toBe(built.rows);
    const nodeCount = await h.owner.hierarchyNode.count({ where: { tenantId: tid, treeKey: TREE, deletedAt: null } });
    expect(nodeCount).toBeGreaterThanOrEqual(50_000);
    // The seeded manager anchors at the first state (territory scope); the role reads TERRITORY_SUBTREE.
    const firstState = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { tenantId: tid, levelId: state, code: 'ST-1' },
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
    const adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    const mgr = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
    const g = (s: { headers: Record<string, string> }, p: string) => h.http().get(`${api}${p}`).set(s.headers);
    const postAs = (s: { headers: Record<string, string> }, p: string, b: object) =>
      h
        .http()
        .post(`${api}/admin/hierarchy${p}`)
        .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
        .send(b);
    const post = (p: string, b: object) => postAs(admin, p, b);
    const allDescendants = async (s: { headers: Record<string, string> }, id: string, q = '') => {
      let n = 0;
      let cursor: string | null = null;
      do {
        const r = await g(
          s,
          `/admin/hierarchy/nodes/${id}/descendants?limit=5000${q}${cursor ? `&cursor=${cursor}` : ''}`,
        ).expect(200);
        n += (r.body.data as unknown[]).length;
        cursor = r.body.pagination.nextCursor as string | null;
      } while (cursor);
      return n;
    };
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

    const scoped = await time('scopeUsersListTerritorySubtree', () => g(mgr, '/admin/users?pageSize=50').expect(200));
    expect(scoped.body.pagination.total).toBeGreaterThan(400); // the state's beats hold ~490 people (+ the manager)
    expect(await time('descendantsOfStateAllPages', () => allDescendants(admin, firstState.id))).toBe(10 + 100 + 4900);
    expect(await time('descendantsOfStateAsOf', () => allDescendants(admin, firstState.id, `&asOf=${yesterday}`))).toBe(
      10 + 100 + 4900,
    );
    await time('descendantsManagerScoped', () => allDescendants(mgr, firstState.id));
    const page = await time('fullTreeFirstPage5000', () =>
      g(admin, `/admin/hierarchy/trees/${TREE}/full?limit=5000`).expect(200),
    );
    expect(page.body.data.nodes).toHaveLength(5000);
    expect(page.body.data.nextCursor).toBeTruthy();
    await time('fullTreeAsOfFirstPage5000', () =>
      g(admin, `/admin/hierarchy/trees/${TREE}/full?limit=5000&asOf=${yesterday}`).expect(200),
    );
    await time('fullTreeLevelPage', () =>
      g(admin, `/admin/hierarchy/trees/${TREE}/full?levelId=${district}&limit=1000`).expect(200),
    );
    await time('nodeListSearch', () => g(admin, `/admin/hierarchy/trees/${TREE}/nodes?search=BT-4242`).expect(200));
    await time('quotaUsage', () => g(admin, '/admin/hierarchy/quotas/usage').expect(200));
    await time('meSummary', () => g(mgr, '/auth/me').expect(200));

    // Move a region (10 districts + 490 beats) to another state: closure rewritten for the subtree only.
    const region = await h.owner.hierarchyNode.findFirstOrThrow({ where: { tenantId: tid, parentId: firstState.id } });
    const otherState = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { tenantId: tid, levelId: state, code: 'ST-2' },
    });
    await time('moveSubtree500', () =>
      post(`/nodes/${region.id}/move`, {
        newParentId: otherState.id,
        reason: 'perf move',
        version: region.version,
      }).expect(200),
    );
    // ORG_REPORTING writes in the second organization: a region move recomputes reports_to of its ~490 people only
    const bState = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { tenantId: B.tenantId, levelId: builtB.state, code: 'ST-1' },
    });
    const bOther = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { tenantId: B.tenantId, levelId: builtB.state, code: 'ST-2' },
    });
    const bRegion = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { tenantId: B.tenantId, parentId: bState.id },
    });
    await time('moveSubtree500OrgReporting', () =>
      postAs(adminB, `/nodes/${bRegion.id}/move`, {
        newParentId: bOther.id,
        reason: 'perf move',
        version: bRegion.version,
      }).expect(200),
    );
    const bPerson = await h.owner.user.findFirstOrThrow({ where: { tenantId: B.tenantId, employeeCode: 'P-1' } });
    const bBeat = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { tenantId: B.tenantId, levelId: builtB.beat, code: 'BT-40000' },
    });
    await time('transferOrgReporting', () =>
      postAs(adminB, `/users/${bPerson.id}/transfer`, {
        treeKey: 'ORG_REPORTING',
        toNodeId: bBeat.id,
        reason: 'perf',
      }).expect(200),
    );

    // INSERT_MIDDLE_LEVEL above DISTRICT: 100 new nodes, each grouping the 10 districts of one region (1 000 moved).
    const districts = await h.owner.hierarchyNode.findMany({
      where: { tenantId: tid, levelId: district, deletedAt: null },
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
    const pv = await time('restructurePreview50k', () => post(`/trees/${TREE}/restructure/preview`, body).expect(200));
    expect(pv.body.data.impact).toMatchObject({ nodesCreated: 100, nodesMoved: 1000 });
    const ap = await time('restructureApply50k', () =>
      post(`/trees/${TREE}/restructure/apply`, { ...body, previewToken: pv.body.data.previewToken }).expect(200),
    );
    expect(ap.body.data.status).toBe('APPLIED');

    // REMOVE_LEVEL of the 49 000 beats: their 5 000 people move up to their districts.
    const rm = { operation: 'REMOVE_LEVEL', levelId: beat, reason: 'perf remove beats' };
    const rpv = await time('removeLevelPreview49k', () => post(`/trees/${TREE}/restructure/preview`, rm).expect(200));
    expect(rpv.body.data.impact).toMatchObject({ nodesRemoved: 49_000 });
    await time('removeLevelApply49k', () =>
      post(`/trees/${TREE}/restructure/apply`, { ...rm, previewToken: rpv.body.data.previewToken }).expect(200),
    );
    const check = await time('integrityCheck50k', () => post(`/trees/${TREE}/integrity-check`, {}).expect(200));
    expect(check.body.data).toMatchObject({ ok: true, nodes: nodeCount + 100 - 49_000 });
    // the other organization is untouched by every write above
    const bCheck = await postAs(adminB, '/trees/ORG_REPORTING/integrity-check', {}).expect(200);
    expect(bCheck.body.data).toMatchObject({ ok: true });

    process.stderr.write(`\n[perf] Phase 5 hierarchy, 2 × ${nodeCount} nodes (ms): ${JSON.stringify(times)}\n`);
    // Ceilings: reads interactive, every restructure inside the PHASE5 §6 budget of 30 s.
    expect(times.scopeUsersListTerritorySubtree).toBeLessThan(5_000);
    expect(times.descendantsOfStateAllPages).toBeLessThan(5_000);
    expect(times.descendantsOfStateAsOf).toBeLessThan(10_000);
    expect(times.fullTreeAsOfFirstPage5000).toBeLessThan(10_000);
    expect(times.moveSubtree500).toBeLessThan(10_000);
    expect(times.moveSubtree500OrgReporting).toBeLessThan(10_000);
    for (const k of ['restructurePreview50k', 'restructureApply50k', 'removeLevelPreview49k', 'removeLevelApply49k']) {
      expect(times[k], k).toBeLessThan(30_000);
    }
  });
});
