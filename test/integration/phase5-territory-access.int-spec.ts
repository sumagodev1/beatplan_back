/**
 * PHASE5_CONTRACT §11 — territory.node.view / territory.node.manage open the TERRITORY tree of /admin/hierarchy (the
 * web Territories screen and its navigation item accept them), ORG_REPORTING stays hierarchy.node.* only. Scope is per
 * permission: the scope of the key that opened the tree, never the scope of a key that does not open it.
 */
import { randomUUID } from 'node:crypto';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const MGR_MOBILE = '9876543211';
const HIERARCHY_KEYS = ['hierarchy.node.view', 'hierarchy.node.manage', 'territory.node.view', 'territory.node.manage'];

describeDb('Phase 5 territory access (territory.node.* on the TERRITORY tree)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  const hdr = (s: WebSession) => ({ ...s.headers, 'Idempotency-Key': randomUUID() });
  const get = (s: WebSession, p: string) => h.http().get(`${api}/admin/hierarchy${p}`).set(s.headers);
  const post = (s: WebSession, p: string, body: object) =>
    h.http().post(`${api}/admin/hierarchy${p}`).set(hdr(s)).send(body);
  const patch = (s: WebSession, p: string, body: object) =>
    h.http().patch(`${api}/admin/hierarchy${p}`).set(hdr(s)).send(body);
  const del = (s: WebSession, p: string, body: object) =>
    h.http().delete(`${api}/admin/hierarchy${p}`).set(hdr(s)).send(body);
  const ids = (r: { body: { data: { id: string }[] } }) => r.body.data.map((n) => n.id).sort();

  /** Rewrites the MANAGER role: hierarchy / territory keys replaced by `keys`, scope as given. */
  async function managerRole(tenantId: string, keys: string[], dataScope: 'OWN' | 'TERRITORY_SUBTREE' | 'ORG') {
    const r = await h.owner.role.findFirstOrThrow({ where: { tenantId, key: 'MANAGER', deletedAt: null } });
    await h.owner.role.update({
      where: { id: r.id },
      data: {
        permissionKeys: [...r.permissionKeys.filter((k) => !HIERARCHY_KEYS.includes(k)), ...keys],
        dataScope,
        scopeMaxDepth: null,
        version: { increment: 1 },
      },
    });
    await h.owner.tenant.update({ where: { id: tenantId }, data: { authzVersion: { increment: 1 } } });
  }

  async function setup(prefix: string) {
    const T = await seedTestTenant(h, prefix);
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    return { T, admin, R: T.nodeIds.ORG_REPORTING!, TR: T.nodeIds.TERRITORY! };
  }

  it('territory-only reads: TERRITORY 200 within the territory scope, ORG_REPORTING 403 / 404', async () => {
    const { T, R, TR } = await setup('TAR');
    await managerRole(T.tenantId, ['territory.node.view'], 'TERRITORY_SUBTREE');
    const m = await webLogin(h, T.code, MGR_MOBILE, DEMO_PASSWORD);

    // tree-less lists show only the TERRITORY tree
    const trees = (await get(m, '/trees').expect(200)).body.data as { key: string; nodeCount: number }[];
    expect(trees.map((t) => t.key)).toEqual(['TERRITORY']);
    expect(trees[0]!.nodeCount).toBe(2); // state + city (manager sits on the state node)
    const quotas = (await get(m, '/quotas/usage').expect(200)).body.data.trees as { treeKey: string }[];
    expect(quotas.map((t) => t.treeKey)).toEqual(['TERRITORY']);

    // TERRITORY reads, scoped by territory.node.view (TERRITORY_SUBTREE from the state node)
    await get(m, '/trees/TERRITORY/levels').expect(200);
    expect(ids(await get(m, '/trees/TERRITORY/nodes').expect(200))).toEqual([TR.state, TR.city].sort());
    expect(ids(await get(m, '/trees/TERRITORY/nodes?search=Nashik').expect(200))).toEqual([TR.city]);
    const full = (await get(m, '/trees/TERRITORY/full').expect(200)).body.data as { nodes: { id: string }[] };
    expect(full.nodes.map((n) => n.id).sort()).toEqual([TR.state, TR.city].sort());
    await get(m, '/trees/TERRITORY/history').expect(200);
    await get(m, `/nodes/${TR.state}`).expect(200);
    expect(ids(await get(m, `/nodes/${TR.state}/descendants`).expect(200))).toEqual([TR.city]);
    expect(ids(await get(m, `/nodes/${TR.city}/ancestors`).expect(200))).toEqual([TR.state]);
    await get(m, `/nodes/${TR.city}/assignments`).expect(200);
    await get(m, `/nodes/${TR.root}`).expect(404); // above the scope

    // ORG_REPORTING: 403 on tree-key routes, 404 on node-id routes (no existence oracle across trees)
    for (const p of ['levels', 'nodes', 'full', 'history']) {
      const r = await get(m, `/trees/ORG_REPORTING/${p}`).expect(403);
      expect(r.body.error.code).toBe('FORBIDDEN');
      expect(r.body.error.details.permission).toBe('hierarchy.node.view');
    }
    for (const p of [`/nodes/${R.mgr}`, `/nodes/${R.mgr}/descendants`, `/nodes/${R.team}/ancestors`]) {
      await get(m, p).expect(404);
    }
    await get(m, `/nodes/${R.team}/assignments`).expect(404);

    // a person's assignments: TERRITORY rows only; an explicit ORG_REPORTING filter is refused
    const asg = (await get(m, `/users/${T.userId}/assignments`).expect(200)).body.data as { treeKey: string }[];
    expect(asg.length).toBeGreaterThan(0);
    expect(new Set(asg.map((a) => a.treeKey))).toEqual(new Set(['TERRITORY']));
    await get(m, `/users/${T.userId}/assignments?treeKey=ORG_REPORTING`).expect(403);
    await get(m, `/users/${T.adminId}/assignments`).expect(404); // admin is above the territory scope

    // reporting-only screens stay hierarchy.node.view
    await get(m, '/unplaced').expect(403);
  });

  it('territory-only writes: TERRITORY nodes within scope (audited), never ORG_REPORTING', async () => {
    const { T, R, TR } = await setup('TAW');
    await managerRole(T.tenantId, ['territory.node.view', 'territory.node.manage'], 'TERRITORY_SUBTREE');
    const m = await webLogin(h, T.code, MGR_MOBILE, DEMO_PASSWORD);

    // TERRITORY: create under the manager's state node, edit, move-free delete
    const created = (
      await post(m, '/nodes', {
        treeKey: 'TERRITORY',
        parentId: TR.state,
        code: 'PUN',
        name: 'Pune',
        reason: 'x',
      }).expect(200)
    ).body.data as { id: string; version: number };
    const edited = (
      await patch(m, `/nodes/${created.id}`, { name: 'Pune City', reason: 'x', version: created.version }).expect(200)
    ).body.data as { version: number };
    await del(m, `/nodes/${created.id}`, { reason: 'x', version: edited.version }).expect(200);
    const audit = await h.owner.auditLog.findMany({
      where: { tenantId: T.tenantId, entityId: created.id, actorUserId: T.managerId },
      select: { action: true },
    });
    expect(audit.map((a) => a.action).sort()).toEqual(
      ['hierarchy.node.created', 'hierarchy.node.deleted', 'hierarchy.node.updated'].sort(),
    );

    // TERRITORY scope still applies: no top-level node, nothing above the state node
    const top = await post(m, '/nodes', { treeKey: 'TERRITORY', parentId: null, code: 'X', name: 'X', reason: 'x' });
    expect(top.status).toBe(403);
    expect(top.body.error.details.reason).toBe('SCOPE_TOO_NARROW');
    const root = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: TR.root } });
    await patch(m, `/nodes/${TR.root}`, { name: 'Bharat', reason: 'x', version: root.version }).expect(404);

    // ORG_REPORTING: create 403, edit / move / delete 404
    const cr = await post(m, '/nodes', {
      treeKey: 'ORG_REPORTING',
      parentId: R.mgr,
      code: 'T9',
      name: 'Team 9',
      reason: 'x',
    }).expect(403);
    expect(cr.body.error.details.permission).toBe('hierarchy.node.manage');
    const team = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: R.team } });
    await patch(m, `/nodes/${R.team}`, { name: 'Hacked', reason: 'x', version: team.version }).expect(404);
    await post(m, `/nodes/${R.team}/move`, { newParentId: R.root, reason: 'x', version: team.version }).expect(404);
    await del(m, `/nodes/${R.team}`, { reason: 'x', version: team.version }).expect(404);
    const after = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: R.team } });
    expect(after.name).toBe(team.name);
    expect(after.version).toBe(team.version);

    // level / assignment / restructure endpoints are not opened by territory.node.manage
    await post(m, '/trees/TERRITORY/levels', { key: 'AREA', labels: { en: 'Area' }, reason: 'x' }).expect(403);
  });

  it('scope is per permission: an ORG-wide territory.node.view never widens ORG_REPORTING', async () => {
    const { T, R, TR } = await setup('TAS');
    // MANAGER role: hierarchy.node.view only, OWN scope (the manager's own node of each tree)
    await managerRole(T.tenantId, ['hierarchy.node.view'], 'OWN');
    // second role: territory.node.view, organization-wide
    const tv = await h.owner.role.create({
      data: {
        tenantId: T.tenantId,
        key: 'TERRITORY_VIEWER',
        name: 'Territory viewer',
        permissionKeys: ['portal.org.access', 'territory.node.view'],
        status: 'ACTIVE',
        dataScope: 'ORG',
        calculatedChannel: 'WEB',
        confirmedChannel: 'WEB',
      },
    });
    await h.owner.userRole.create({ data: { tenantId: T.tenantId, userId: T.managerId, roleId: tv.id } });
    await h.owner.tenant.update({ where: { id: T.tenantId }, data: { authzVersion: { increment: 1 } } });
    const m = await webLogin(h, T.code, MGR_MOBILE, DEMO_PASSWORD);

    // TERRITORY: broadest of the keys that open it (hierarchy.node.view OWN ∪ territory.node.view ORG) → every node
    expect(ids(await get(m, '/trees/TERRITORY/nodes').expect(200))).toEqual([TR.root, TR.state, TR.city].sort());
    // ORG_REPORTING: only hierarchy.node.view opens it → OWN = the manager's own node
    expect(ids(await get(m, '/trees/ORG_REPORTING/nodes').expect(200))).toEqual([R.mgr]);
    await get(m, `/nodes/${R.root}`).expect(404);
    const trees = (await get(m, '/trees').expect(200)).body.data as { key: string; nodeCount: number }[];
    expect(Object.fromEntries(trees.map((t) => [t.key, t.nodeCount]))).toEqual({ ORG_REPORTING: 1, TERRITORY: 3 });
  });

  it('default-deny: neither hierarchy nor territory keys → 403 on every tree', async () => {
    const { T } = await setup('TAD');
    await managerRole(T.tenantId, [], 'ORG');
    const m = await webLogin(h, T.code, MGR_MOBILE, DEMO_PASSWORD);
    for (const p of ['/trees', '/trees/TERRITORY/nodes', '/quotas/usage']) {
      const r = await get(m, p).expect(403);
      expect(r.body.error.details.anyOf).toEqual(['hierarchy.node.view', 'territory.node.view']);
    }
  });
});
