import { ApprovalsService } from '../../src/approvals/approvals.service.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { closureRebuildTree } from '../../src/hierarchy/hierarchy-sql.js';
import { createPrismaClient, withTenantTx } from '../../src/prisma/prisma.service.js';
import { act, createRule, req, setupAsset, transition } from '../support/approvals.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

const TREE = 'ORG_REPORTING';
const ENTITY_KEYS = ['view', 'create', 'update'].map((a) => `entity.asset.${a}`);

/**
 * Phase 6 perf sanity (BUILD_GUIDE Phase 6 exit): (1) the dynamic-entity records list with 100 000 records of one
 * entity (keyset pages, deep paging, state / field filters, full-text search, OWN and REPORTING_SUBTREE scopes);
 * (2) approval routing on a 50 000-node reporting tree with 1 000 district leads (rule tester, submit = routing of a
 * 2-step chain LEVELS_UP 1 → LEVELS_UP 3 through the closure, approve, inbox, maintenance job). Ceilings are generous;
 * the measured times are printed and recorded in PROGRESS.md.
 */
describeDb('Phase 6 perf — 100k records list, approval routing on a 50k tree', () => {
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

  it('records list over 100 000 records and approval routing over 50 000 nodes', async () => {
    const T = await seedTestTenant(h, 'PERF6');
    const tid = T.tenantId;
    await h.owner.tenant.update({ where: { id: tid }, data: { maxHierarchyLevels: 10 } });
    let admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    await setupAsset(h, admin, { rule: false });
    for (const role of ['FIELD_EMPLOYEE', 'MANAGER', 'ORG_ADMIN']) await grantToRole(h, tid, role, ENTITY_KEYS);
    admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);

    // ── 1. 100 000 records: 2 000 owned by the field user, the rest by the admin; 3 states. ──
    await time(
      'seedRecords100k',
      () =>
        h.owner.$executeRaw`
        INSERT INTO entity_records (id, tenant_id, entity_key, entity_version, title, data, search_text, owner_user_id,
                                    workflow_key, workflow_version, state_key, created_by, created_at, updated_at)
        SELECT gen_random_uuid(), ${tid}::uuid, 'asset', 1, 'AT-' || g || ' – Item ' || g,
               jsonb_build_object('assetTag', 'AT-' || g, 'name', 'Item ' || g, 'amount', (g % 1000) * 100),
               to_tsvector('simple', 'AT-' || g || ' Item ' || g),
               CASE WHEN g % 50 = 0 THEN ${T.userId}::uuid ELSE ${T.adminId}::uuid END,
               'asset_flow', 1, (ARRAY['REQUESTED','ISSUED','RETIRED'])[1 + g % 3],
               ${T.adminId}::uuid, now() - (g || ' seconds')::interval, now() - (g || ' seconds')::interval
          FROM generate_series(1, 100000) g`,
    );
    await h.owner.$executeRawUnsafe('ANALYZE entity_records');
    const field = await login(h, T.code);
    const manager = await webLogin(h, T.code, '9876543211');
    const list = (s: { headers: Record<string, string> }, q = '') =>
      req(h, 'get', `/entities/asset/records?limit=50${q}`, s).expect(200);

    const first = await time('listFirstPageOrg', () => list(admin));
    expect(first.body.data).toHaveLength(50);
    expect(first.body.pagination.hasMore).toBe(true);
    let cursor = first.body.pagination.nextCursor as string;
    await time('listDeepPaging20Pages', async () => {
      for (let i = 0; i < 20; i++) {
        const p = await list(admin, `&cursor=${encodeURIComponent(cursor)}`);
        cursor = p.body.pagination.nextCursor as string;
      }
    });
    await time('listStateFilter', () => list(admin, '&state=ISSUED'));
    const byTag = await time('listFieldFilter', () => list(admin, '&f.assetTag=AT-77777'));
    expect(byTag.body.data).toHaveLength(1);
    const search = await time('listSearch', () => list(admin, '&search=AT-4242'));
    expect(search.body.data.length).toBeGreaterThanOrEqual(1);
    const own = await time('listOwnScopeField', () => list(field));
    expect(own.body.data.every((r: { ownerUserId: string }) => r.ownerUserId === T.userId)).toBe(true);
    await time('listSubtreeScopeManager', () => list(manager));
    await time('listOwnScopeStateFilter', () => list(field, '&state=RETIRED'));
    // Phase 10 review L6: sort by a custom field (no per-field index: fields are data) — first page, a deep page,
    // and the field user's OWN scope
    const sortedFirst = await time('listSortCustomFieldOrg', () => list(admin, '&sort=amount&order=asc'));
    expect(sortedFirst.body.data).toHaveLength(50);
    const sc = sortedFirst.body.pagination.nextCursor as string;
    await time('listSortCustomFieldNextPage', () =>
      list(admin, `&sort=amount&order=asc&cursor=${encodeURIComponent(sc)}`),
    );
    await time('listSortCustomFieldOwnScope', () => list(field, '&sort=name&order=desc'));

    // ── 2. 50 000-node reporting tree: 10 desks → 100 teams → 1 000 districts → 49 000 beats. ──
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
    const [, desk, team, district, beat] = lv.map((l) => l.id);
    const root = T.nodeIds.ORG_REPORTING!.root!;
    const add = (levelId: string, parentSql: string, per: number, prefix: string) =>
      h.owner.$executeRawUnsafe(
        `INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, parent_id, code, name, created_at, updated_at)
         SELECT gen_random_uuid(), $1::uuid, '${TREE}', $2::uuid, p.id, '${prefix}-' || row_number() OVER (),
                '${prefix} ' || row_number() OVER (), now() - interval '30 days', now()
           FROM hierarchy_nodes p CROSS JOIN generate_series(1, ${per})
          WHERE p.tenant_id = $1::uuid AND p.tree_key = '${TREE}' AND p.deleted_at IS NULL AND ${parentSql}`,
        tid,
        levelId,
      );
    await time('buildTree50k', async () => {
      await add(desk!, `p.id = '${root}'::uuid`, 9, 'DK');
      await add(team!, `p.level_id = '${desk}'::uuid AND p.code <> 'MGR-1'`, 10, 'TM');
      await add(team!, `p.code = 'MGR-1'`, 9, 'TMX');
      await add(district!, `p.level_id = '${team}'::uuid`, 10, 'DS');
      await add(beat!, `p.level_id = '${district}'::uuid`, 49, 'BT');
      await h.owner.$executeRawUnsafe('ANALYZE hierarchy_nodes');
      await withTenantTx(app, tid, (tx) => closureRebuildTree(tx, tid, TREE), { timeoutMs: 300_000 });
      await h.owner.$executeRaw`
        INSERT INTO hierarchy_node_history (id, tenant_id, tree_key, node_id, parent_id, level_id, code, name, status, valid_from)
        SELECT gen_random_uuid(), tenant_id, tree_key, id, parent_id, level_id, code, name, status, now() - interval '30 days'
          FROM hierarchy_nodes n WHERE tenant_id = ${tid}::uuid AND tree_key = ${TREE}
           AND NOT EXISTS (SELECT 1 FROM hierarchy_node_history x WHERE x.node_id = n.id)`;
    });
    const nodeCount = await h.owner.hierarchyNode.count({ where: { tenantId: tid, treeKey: TREE, deletedAt: null } });
    expect(nodeCount).toBeGreaterThanOrEqual(50_000);
    // 1 000 district leads with the MANAGER role (one per district), all ACTIVE and placed since 2026-01-01.
    const mgrRole = await h.owner.role.findFirstOrThrow({ where: { tenantId: tid, key: 'MANAGER', deletedAt: null } });
    await h.owner.$executeRaw`
      INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, updated_at)
      SELECT gen_random_uuid(), ${tid}::uuid, 'DL-' || g, 'Lead ' || g, '7' || lpad(g::text, 9, '0'), now()
        FROM generate_series(1, 1000) g`;
    await h.owner.$executeRaw`
      INSERT INTO user_roles (id, tenant_id, user_id, role_id)
      SELECT gen_random_uuid(), ${tid}::uuid, id, ${mgrRole.id}::uuid FROM users
       WHERE tenant_id = ${tid}::uuid AND employee_code LIKE 'DL-%'`;
    await h.owner.$executeRaw`
      WITH d AS (SELECT id, row_number() OVER (ORDER BY id) AS rn FROM hierarchy_nodes
                  WHERE tenant_id = ${tid}::uuid AND level_id = ${district}::uuid),
           u AS (SELECT id, row_number() OVER (ORDER BY id) AS rn FROM users
                  WHERE tenant_id = ${tid}::uuid AND employee_code LIKE 'DL-%')
      INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
      SELECT gen_random_uuid(), ${tid}::uuid, ${TREE}, d.id, u.id, true, DATE '2026-01-01' FROM d JOIN u ON u.rn = d.rn`;
    // The field user moves from TEAM-1 to a beat below MGR-1 (beat → district → team → MGR-1).
    const target = (
      await h.owner.$queryRaw<{ beat: string; district: string }[]>`
        SELECT b.id::text AS beat, d.id::text AS district FROM hierarchy_nodes b
          JOIN hierarchy_nodes d ON d.id = b.parent_id JOIN hierarchy_nodes t ON t.id = d.parent_id
         WHERE b.tenant_id = ${tid}::uuid AND b.level_id = ${beat}::uuid
           AND t.parent_id = ${T.nodeIds.ORG_REPORTING!.mgr}::uuid
         ORDER BY b.code LIMIT 1`
    )[0]!;
    await h.owner.$executeRaw`UPDATE node_user_assignments SET node_id = ${target.beat}::uuid
      WHERE tenant_id = ${tid}::uuid AND user_id = ${T.userId}::uuid AND tree_key = ${TREE}`;
    const lead = await h.owner.$queryRaw<{ id: string; mobile: string }[]>`
      SELECT u.id::text, u.mobile FROM node_user_assignments a JOIN users u ON u.id = a.user_id
       WHERE a.node_id = ${target.district}::uuid`;
    await h.owner.tenant.update({ where: { id: tid }, data: { authzVersion: { increment: 1 } } });
    await h.owner.$executeRawUnsafe('ANALYZE');

    await createRule(h, admin, 'asset_chain', 5000, {
      steps: [
        { route: { type: 'LEVELS_UP', levels: 1 }, mode: 'ANY' },
        { route: { type: 'LEVELS_UP', levels: 3 }, mode: 'ANY' },
      ],
    });
    const tested = await time('ruleTester50k', () =>
      req(h, 'post', '/admin/studio/approval-rules/test', admin, {
        entityKey: 'asset',
        transition: 'issue',
        record: { amount: 9000 },
        requesterUserId: T.userId,
      }).expect(201),
    );
    expect(tested.body.data.steps[0].approvers.map((a: { userId: string }) => a.userId)).toEqual([lead[0]!.id]);
    expect(tested.body.data.steps[1].approvers.map((a: { userId: string }) => a.userId)).toEqual([T.managerId]);

    const created = await req(h, 'post', '/entities/asset/records', field, {
      data: { assetTag: 'PERF-1', name: 'Router', amount: 9000 },
    }).expect(201);
    const sub = await time('submitRouting50k', () =>
      transition(h, field, created.body.data.id, 'issue', created.body.data.version).expect(201),
    );
    expect(sub.body.data.outcome).toBe('PENDING_APPROVAL');
    const requestId = sub.body.data.record.pendingApprovalRequestId as string;
    const leadSession = await login(h, T.code, lead[0]!.mobile);
    const inbox = await time('inboxLead', () => req(h, 'get', '/approvals/inbox', leadSession).expect(200));
    expect(inbox.body.data.map((i: { id: string }) => i.id)).toEqual([requestId]);
    await time('approveStep1Routing50k', () => act(h, leadSession, requestId, 'APPROVE', 1).expect(201));
    await time('detail50k', () => req(h, 'get', `/approvals/requests/${requestId}`, manager).expect(200));
    await time('maintenanceJob50k', () => h.app.get(ApprovalsService).maintainTenant(tid, new Date()));
    const done = await time('approveFinal', () => act(h, manager, requestId, 'APPROVE', 2).expect(201));
    expect(done.body.data.status).toBe('APPROVED');

    process.stderr.write(`\n[perf] Phase 6, 100k records / ${nodeCount}-node tree (ms): ${JSON.stringify(times)}\n`);
    for (const k of [
      'listFirstPageOrg',
      'listStateFilter',
      'listFieldFilter',
      'listSearch',
      'listOwnScopeField',
      'listSubtreeScopeManager',
      'listOwnScopeStateFilter',
      'listSortCustomFieldOrg',
      'listSortCustomFieldNextPage',
      'listSortCustomFieldOwnScope',
    ]) {
      expect(times[k], k).toBeLessThan(1_500);
    }
    expect(times.listDeepPaging20Pages).toBeLessThan(15_000);
    for (const k of ['ruleTester50k', 'submitRouting50k', 'approveStep1Routing50k', 'inboxLead', 'detail50k']) {
      expect(times[k], k).toBeLessThan(3_000);
    }
    expect(times.maintenanceJob50k).toBeLessThan(10_000);
  });
});
