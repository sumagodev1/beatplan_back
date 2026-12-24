import {
  createHarness,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * Phase 11 B0 (contract review D17): the week summary with a node filter, read by a manager whose scope is a subtree
 * (not the organization). The node check got the node id and the tree key the wrong way round.
 */
const api = '/api/v1';

describeDb('Phase 11 — week summary with a node filter (manager scope)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let mgr: WebSession;
  const get = (path: string) => h.http().get(`${api}${path}`).set(mgr.headers);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'WSN');
    mgr = await webLogin(h, A.code, '9876543211');
  });
  afterAll(async () => h?.close());

  it('a node inside the manager’s subtree answers 200 (open week, live preview); a node outside it 404', async () => {
    const links = await h.owner.userRole.findMany({ where: { userId: A.managerId } });
    const roles = await h.owner.role.findMany({ where: { id: { in: links.map((l) => l.roleId) } } });
    expect(roles.map((r) => r.dataScope)).not.toContain('ORG');
    const own = await h.owner.nodeUserAssignment.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: A.managerId, treeKey: 'ORG_REPORTING', effectiveTo: null },
    });
    const inside = await get(`/admin/planning/weeks/summary?date=${A.today}&nodeId=${own.nodeId}`);
    expect(inside.status, JSON.stringify(inside.body)).toBe(200);
    expect(inside.body.data.frozen).toBe(false);
    // a node of the same tree outside the manager's subtree
    const below = await h.owner.hierarchyClosure.findMany({
      where: { ancestorId: own.nodeId },
      select: { descendantId: true },
    });
    const outside = await h.owner.hierarchyNode.findFirst({
      where: { tenantId: A.tenantId, treeKey: 'ORG_REPORTING', id: { notIn: below.map((b) => b.descendantId) } },
    });
    expect(outside, 'the seeded tree has a node outside the manager subtree').toBeTruthy();
    const out = await get(`/admin/planning/weeks/summary?date=${A.today}&nodeId=${outside!.id}`);
    expect(out.status, JSON.stringify(out.body)).toBe(404);
  });
});
