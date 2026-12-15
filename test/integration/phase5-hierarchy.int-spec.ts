import { randomUUID } from 'node:crypto';
import { addDays, todayIn } from '../../src/common/dates.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { nodeOf, placeOn } from '../support/hierarchy.js';
import { grantToRole } from '../support/rbac.js';

const api = '/api/v1';
const TZ = 'Asia/Kolkata';
type NodeDetail = {
  id: string;
  version: number;
  parentId: string | null;
  levelId: string;
  childCount: number;
  assignmentCount: number;
  breadcrumb: { id: string; name: string }[];
};
type Level = { id: string; key: string; position: number; version: number };
type Assignment = { id: string; nodeId: string; userId: string; effectiveFrom: string; effectiveTo: string | null };

describeDb('Phase 5 — dynamic hierarchy (trees, nodes, closure, assignments, scope, quotas, restructure)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  const hdr = (s: WebSession) => ({ ...s.headers, 'Idempotency-Key': randomUUID() });
  const get = (s: WebSession, p: string) => h.http().get(`${api}/admin/hierarchy${p}`).set(s.headers);
  const post = (s: WebSession, p: string, body: object) =>
    h.http().post(`${api}/admin/hierarchy${p}`).set(hdr(s)).send(body);
  const node = async (s: WebSession, id: string) => (await get(s, `/nodes/${id}`).expect(200)).body.data as NodeDetail;
  const levels = async (s: WebSession, tree = 'ORG_REPORTING') =>
    (await get(s, `/trees/${tree}/levels`).expect(200)).body.data as Level[];
  const integrity = async (s: WebSession, tree = 'ORG_REPORTING') =>
    (await post(s, `/trees/${tree}/integrity-check`, {}).expect(200)).body.data as {
      ok: boolean;
      missingRows: number;
      extraRows: number;
      wrongDepth: number;
      orphans: number;
    };

  async function setup(prefix: string) {
    const T = await seedTestTenant(h, prefix);
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const R = T.nodeIds.ORG_REPORTING!;
    return { T, admin, root: R.root!, mgr: R.mgr!, team: R.team! };
  }
  async function newUser(admin: WebSession, mobile: string, placement?: object) {
    const r = await h
      .http()
      .post(`${api}/admin/users`)
      .set(hdr(admin))
      .send({
        employeeCode: `E-${randomUUID().slice(0, 6)}`,
        name: `User ${mobile}`,
        mobile,
        roleKeys: ['FIELD_EMPLOYEE'],
        ...(placement ? { placement } : {}),
      })
      .expect(200);
    return r.body.data.id as string;
  }

  describe('trees, levels, nodes and the closure table', () => {
    it('seeded trees; create / rename / move / deactivate / delete with level rule, duplicates, versions, audit', async () => {
      const { T, admin, root, mgr, team } = await setup('P5N');
      const trees = (await get(admin, '/trees').expect(200)).body.data as { key: string; levelCount: number }[];
      expect(trees.map((t) => [t.key, t.levelCount])).toEqual([
        ['ORG_REPORTING', 3],
        ['TERRITORY', 3],
      ]);
      const lv = await levels(admin);
      expect(lv.map((l) => [l.key, l.position])).toEqual([
        ['ORG', 1],
        ['MANAGER', 2],
        ['TEAM', 3],
      ]);
      // breadcrumb: root first, the node excluded
      expect((await node(admin, team)).breadcrumb.map((b) => b.id)).toEqual([root, mgr]);
      // no level below the bottom level
      const deep = await post(admin, '/nodes', {
        treeKey: 'ORG_REPORTING',
        parentId: team,
        code: 'X',
        name: 'X',
        reason: 'test',
      });
      expect(deep.status).toBe(409);
      expect(deep.body.error.details.reason).toBe('NO_LEVEL_BELOW');
      // the level must be the one directly below the parent
      const skip = await post(admin, '/nodes', {
        treeKey: 'ORG_REPORTING',
        parentId: root,
        levelId: lv[2]!.id,
        code: 'SKIP',
        name: 'Skip',
        reason: 'test',
      });
      expect(skip.status).toBe(409);
      expect(skip.body.error.details.reason).toBe('LEVEL_MISMATCH');
      const t2 = (
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: mgr,
          code: 'T2',
          name: 'Team 2',
          reason: 'test',
        }).expect(200)
      ).body.data as NodeDetail;
      expect(t2.levelId).toBe(lv[2]!.id);
      const dup = await post(admin, '/nodes', {
        treeKey: 'ORG_REPORTING',
        parentId: mgr,
        code: 't2',
        name: 'Dup',
        reason: 'test',
      });
      expect(dup.status).toBe(409);
      expect(dup.body.error.code).toBe('DUPLICATE');
      // rename with optimistic version
      const ren = await h
        .http()
        .patch(`${api}/admin/hierarchy/nodes/${t2.id}`)
        .set(admin.headers)
        .send({ name: 'Team Two', reason: 'rename', version: t2.version })
        .expect(200);
      const stale = await h
        .http()
        .patch(`${api}/admin/hierarchy/nodes/${t2.id}`)
        .set(admin.headers)
        .send({ name: 'Again', reason: 'rename', version: t2.version });
      expect(stale.status).toBe(409);
      expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');
      // a node with people cannot be deleted or deactivated; an empty leaf can
      const busy = await h
        .http()
        .delete(`${api}/admin/hierarchy/nodes/${team}`)
        .set(admin.headers)
        .send({ reason: 'x', version: (await node(admin, team)).version });
      expect(busy.status).toBe(409);
      expect(busy.body.error.details.reason).toBe('NODE_NOT_EMPTY');
      await h
        .http()
        .delete(`${api}/admin/hierarchy/nodes/${t2.id}`)
        .set(admin.headers)
        .send({ reason: 'not needed', version: ren.body.data.version })
        .expect(200);
      await get(admin, `/nodes/${t2.id}`).expect(404);
      expect(await integrity(admin)).toMatchObject({ ok: true, missingRows: 0, extraRows: 0, orphans: 0 });
      // every write: audit with reason, tree version log, outbox
      const audit = await h.owner.auditLog.findMany({
        where: { tenantId: T.tenantId, action: { startsWith: 'hierarchy.node.' } },
        orderBy: { createdAt: 'asc' },
      });
      expect(audit.map((a) => a.action)).toEqual([
        'hierarchy.node.created',
        'hierarchy.node.updated',
        'hierarchy.node.deleted',
      ]);
      expect(audit[2]!.reason).toBe('not needed');
      const hist = (await get(admin, '/trees/ORG_REPORTING/history').expect(200)).body;
      expect(hist.data[0]).toMatchObject({ action: 'node.deleted', reason: 'not needed', actorName: 'Org Admin' });
      expect(
        await h.owner.outboxEvent.count({ where: { tenantId: T.tenantId, eventType: 'hierarchy.node.created' } }),
      ).toBe(1);
    });

    it('move: closure rewritten for the subtree only, cycle refused, maxChildNodes quota enforced', async () => {
      const { T, admin, root, mgr, team } = await setup('P5M');
      const m2 = (
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: root,
          code: 'M2',
          name: 'Manager 2',
          reason: 'test',
        }).expect(200)
      ).body.data as NodeDetail;
      // the team (with the field user) moves from the manager to Manager 2
      const moved = (
        await post(admin, `/nodes/${team}/move`, {
          newParentId: m2.id,
          reason: 'reorg',
          version: (await node(admin, team)).version,
        }).expect(200)
      ).body.data as NodeDetail;
      expect(moved.breadcrumb.map((b) => b.id)).toEqual([root, m2.id]);
      expect(await integrity(admin)).toMatchObject({ ok: true });
      // the field user's reports_to is derived from the tree: nobody sits on Manager 2 → the admin
      const field = await h.owner.user.findUniqueOrThrow({ where: { id: T.userId } });
      expect(field.reportsToUserId).toBe(T.adminId);
      // cycle
      const cyc = await post(admin, `/nodes/${m2.id}/move`, {
        newParentId: team,
        reason: 'x',
        version: (await node(admin, m2.id)).version,
      });
      expect(cyc.status).toBe(400);
      expect(cyc.body.error.details[0]).toMatchObject({ path: 'newParentId', reason: 'CYCLE' });
      // maxChildNodes of level 2 = 1: Manager 2 already has the team
      await h.owner.tenantHierarchyQuota.upsert({
        where: { tenantId_treeKey_levelOrder: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', levelOrder: 2 } },
        create: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', levelOrder: 2, maxChildNodes: 1 },
        update: { maxChildNodes: 1 },
      });
      const over = await post(admin, '/nodes', {
        treeKey: 'ORG_REPORTING',
        parentId: m2.id,
        code: 'T9',
        name: 'T9',
        reason: 'test',
      });
      expect(over.status).toBe(409);
      expect(over.body.error).toMatchObject({
        code: 'QUOTA_EXCEEDED',
        details: { quota: 'maxChildNodes', limit: 1, current: 2, nodeId: m2.id, upgradeHint: true },
      });
      // the manager node (no children since the move) may take one; renames are never quota-checked
      await post(admin, '/nodes', {
        treeKey: 'ORG_REPORTING',
        parentId: mgr,
        code: 'T5',
        name: 'T5',
        reason: 'test',
      }).expect(200);
      await h
        .http()
        .patch(`${api}/admin/hierarchy/nodes/${mgr}`)
        .set(admin.headers)
        .send({ name: 'Manager Desk 1', reason: 'rename', version: (await node(admin, mgr)).version })
        .expect(200);
      const usage = (await get(admin, '/quotas/usage').expect(200)).body.data.trees[0];
      expect(usage).toMatchObject({ treeKey: 'ORG_REPORTING', levelsUsed: 3 });
      expect(usage.levels[1]).toMatchObject({ position: 2, nodes: 2, maxChildNodes: 1, widestNode: { children: 1 } });
    });

    it('levels: append (plan limit), rename at once, settings draft → preview → publish (quota refused)', async () => {
      const { T, admin, mgr } = await setup('P5L');
      const add = await post(admin, '/trees/ORG_REPORTING/levels', {
        key: 'BEAT',
        labels: { en: 'Beat' },
        reason: 'x',
      });
      expect(add.status).toBe(409);
      expect(add.body.error).toMatchObject({ code: 'HIERARCHY_LIMIT_EXCEEDED', details: { limit: 3, current: 3 } });
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { maxHierarchyLevels: 4 } });
      const beat = (
        await post(admin, '/trees/ORG_REPORTING/levels', {
          key: 'BEAT',
          labels: { en: 'Beat', hi: 'बीट', mr: 'बीट' },
          reason: 'x',
        }).expect(200)
      ).body.data as Level;
      expect(beat.position).toBe(4);
      const lv = await levels(admin);
      const mgrLevel = lv[1]!;
      const patchLevel = (body: object) =>
        h
          .http()
          .patch(`${api}/admin/hierarchy/trees/ORG_REPORTING/levels/${mgrLevel.id}`)
          .set(admin.headers)
          .send(body);
      const renamed = await patchLevel({ labels: { en: 'Area Manager' }, reason: 'rename', version: mgrLevel.version });
      expect(renamed.status).toBe(200);
      expect(renamed.body.data.labels.en).toBe('Area Manager');
      // a second team with one person → 2 direct reports below the manager node
      const t2 = (
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: mgr,
          code: 'T2',
          name: 'Team 2',
          reason: 'test',
        }).expect(200)
      ).body.data as NodeDetail;
      await newUser(admin, '9822220041', { nodeId: t2.id });
      // draft: at most 1 direct report below a manager node → preview shows the violation, nothing applied
      const draftRes = await patchLevel({
        settings: { directReportLimit: 1 },
        reason: 'tighten',
        version: renamed.body.data.version,
      });
      const draft = draftRes.body.data;
      expect(draft.draftSettings).toEqual({ directReportLimit: 1 });
      expect(draft.settings).toEqual({});
      expect(draft.preview.violations).toEqual([
        expect.objectContaining({ quota: 'directReportLimit', limit: 1, current: 2, nodeId: mgr }),
      ]);
      const pub = await patchLevel({ publish: true, reason: 'publish', version: draft.version });
      expect(pub.status).toBe(409);
      expect(pub.body.error.details).toMatchObject({ quota: 'directReportLimit', upgradeHint: false });
      const ok = await patchLevel({
        settings: { directReportLimit: 5 },
        publish: true,
        reason: 'p',
        version: draft.version,
      });
      expect(ok.status).toBe(200);
      expect(ok.body.data).toMatchObject({ settings: { directReportLimit: 5 }, draftSettings: null });
    });
  });

  describe('assignments with effective dates', () => {
    it('place, ALREADY_PLACED, transfer closes the day before, back-dating needs the permission, unplaced list', async () => {
      const { T, admin, mgr, team } = await setup('P5A');
      const today = todayIn(TZ);
      const u = await newUser(admin, '9822220001');
      const unplaced = (await get(admin, '/unplaced').expect(200)).body.data as { userId: string }[];
      expect(unplaced.map((x) => x.userId)).toEqual([u]);
      const a1 = (await post(admin, '/assignments', { nodeId: team, userId: u, reason: 'join' }).expect(200)).body
        .data as Assignment;
      expect(a1).toMatchObject({ nodeId: team, effectiveFrom: today, effectiveTo: null });
      expect((await get(admin, '/unplaced').expect(200)).body.data).toEqual([]);
      const twice = await post(admin, '/assignments', { nodeId: mgr, userId: u, reason: 'again' });
      expect(twice.status).toBe(409);
      expect(twice.body.error.details.reason).toBe('ALREADY_PLACED');
      // transfer from tomorrow: old row ends today, new starts tomorrow; closed rows never change
      const tomorrow = addDays(today, 1);
      const tr = (
        await post(admin, `/users/${u}/transfer`, {
          treeKey: 'ORG_REPORTING',
          toNodeId: mgr,
          effectiveFrom: tomorrow,
          reason: 'promotion',
        }).expect(200)
      ).body.data as { closed: Assignment; opened: Assignment };
      expect(tr.closed).toMatchObject({ id: a1.id, effectiveTo: today });
      expect(tr.opened).toMatchObject({ nodeId: mgr, effectiveFrom: tomorrow, effectiveTo: null });
      const again = await post(admin, `/assignments/${a1.id}/end`, { reason: 'x', version: 2 });
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe('INVALID_TRANSITION');
      // today the person still sits on the team; the history lists both rows
      expect(await nodeOf(h, u)).toBeTruthy();
      const asToday = (await get(admin, `/nodes/${team}/assignments`).expect(200)).body.data as Assignment[];
      expect(asToday.map((a) => a.userId)).toContain(u);
      const asTomorrow = (await get(admin, `/nodes/${mgr}/assignments?asOf=${tomorrow}`).expect(200)).body
        .data as Assignment[];
      expect(asTomorrow.map((a) => a.userId).sort()).toEqual([T.managerId, u].sort());
      const histRows = (await get(admin, `/users/${u}/assignments?treeKey=ORG_REPORTING`).expect(200)).body.data;
      expect(histRows).toHaveLength(2);

      // back-dating: the manager (assignment manage, no back-date key) is refused; the admin may
      await grantToRole(h, T.tenantId, 'MANAGER', ['hierarchy.assignment.manage']);
      const m = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const v = await newUser(admin, '9822220002');
      // a new person is unplaced → outside the manager's subtree → 404 (no existence leak)
      expect((await post(m, '/assignments', { nodeId: team, userId: v, reason: 'x' })).status).toBe(404);
      await post(admin, '/assignments', { nodeId: team, userId: v, reason: 'x' }).expect(200);
      const w = await newUser(admin, '9822220003', { nodeId: team });
      const back = await post(m, `/users/${w}/transfer`, {
        treeKey: 'ORG_REPORTING',
        toNodeId: team,
        effectiveFrom: addDays(today, -10),
        reason: 'late paperwork',
      });
      expect(back.status).toBe(403);
      expect(back.body.error.details.permission).toBe('org.hierarchy.backdate');
      const x = await newUser(admin, '9822220004');
      const bd = await post(admin, '/assignments', {
        nodeId: team,
        userId: x,
        effectiveFrom: addDays(today, -10),
        reason: 'started earlier',
      }).expect(200);
      const audit = await h.owner.auditLog.findFirstOrThrow({
        where: { tenantId: T.tenantId, entityId: bd.body.data.id as string },
      });
      expect(audit).toMatchObject({ action: 'hierarchy.assignment.created', reason: 'started earlier' });
      expect(audit.metadata).toMatchObject({ sensitive: true });
      // PATCH /admin/users reportsToUserId is read-only (pointer to the tree)
      const ro = await h
        .http()
        .patch(`${api}/admin/users/${x}`)
        .set(admin.headers)
        .send({ reportsToUserId: T.managerId, reason: 'x', version: 1 });
      expect(ro.status).toBe(400);
      expect(ro.body.error.details[0].reason).toBe('READ_ONLY_FIELD');
      // P5-S5: PATCH /admin/users/:id needs `version`
      const noVersion = await h
        .http()
        .patch(`${api}/admin/users/${x}`)
        .set(admin.headers)
        .send({ name: 'n', reason: 'x' });
      expect(noVersion.status).toBe(400);
      expect(noVersion.body.error.details.map((d: { path: string }) => d.path)).toContain('version');
      // reports_to derived from the tree
      expect((await h.owner.user.findUniqueOrThrow({ where: { id: x } })).reportsToUserId).toBe(T.managerId);
    });
  });

  describe('scope on the closure table (finishes Phase 4)', () => {
    it('REPORTING_SUBTREE and TERRITORY_SUBTREE come from their trees; scopeMaxDepth limits closure depth', async () => {
      const { T, admin, mgr } = await setup('P5S');
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { maxHierarchyLevels: 5 } });
      await post(admin, '/trees/ORG_REPORTING/levels', { key: 'BEAT', labels: { en: 'Beat' }, reason: 'x' }).expect(
        200,
      );
      // grandchild below the field user's team
      const team = T.nodeIds.ORG_REPORTING!.team!;
      const beat = (
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: team,
          code: 'B1',
          name: 'Beat 1',
          reason: 'test',
        }).expect(200)
      ).body.data as NodeDetail;
      const g = await newUser(admin, '9822220011', { nodeId: beat.id });
      const m = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const ids = async () =>
        (
          (await h.http().get(`${api}/admin/users?pageSize=100`).set(m.headers).expect(200)).body.data as {
            id: string;
          }[]
        )
          .map((u) => u.id)
          .sort();
      expect(await ids()).toEqual([T.managerId, T.userId, g].sort());
      // depth 1: the manager's node and its children only (= direct reports)
      const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: T.tenantId, key: 'MANAGER' } });
      await h.owner.role.update({ where: { id: role.id }, data: { scopeMaxDepth: 1 } });
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { authzVersion: { increment: 1 } } });
      const m1 = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const ids1 = (
        (await h.http().get(`${api}/admin/users`).set(m1.headers).expect(200)).body.data as { id: string }[]
      )
        .map((u) => u.id)
        .sort();
      expect(ids1).toEqual([T.managerId, T.userId].sort());
      // node lists are scoped too: the manager sees its subtree nodes only (depth 1 → mgr + team)
      const nodes = (await get(m1, '/trees/ORG_REPORTING/nodes?pageSize=100').expect(200)).body.data as {
        id: string;
      }[];
      expect(nodes.map((n) => n.id).sort()).toEqual([mgr, team].sort());
      await get(m1, `/nodes/${T.nodeIds.ORG_REPORTING!.root}`).expect(404);
      // TERRITORY_SUBTREE: a territory role sees the people below its territory node
      await h.owner.role.update({
        where: { id: role.id },
        data: { dataScope: 'TERRITORY_SUBTREE', scopeMaxDepth: null },
      });
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { authzVersion: { increment: 1 } } });
      const mt = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const terr = (
        (await h.http().get(`${api}/admin/users`).set(mt.headers).expect(200)).body.data as { id: string }[]
      )
        .map((u) => u.id)
        .sort();
      expect(terr).toEqual([T.managerId, T.userId].sort()); // g is not on the territory tree
      // the grandchild joins Nashik City (below the manager's Maharashtra) → visible through the territory tree
      await placeOn(h, admin.headers, g, T.nodeIds.TERRITORY!.city!, { tree: 'TERRITORY' });
      const terr2 = (
        (await h.http().get(`${api}/admin/users`).set(mt.headers).expect(200)).body.data as { id: string }[]
      )
        .map((u) => u.id)
        .sort();
      expect(terr2).toEqual([T.managerId, T.userId, g].sort());
    });
  });

  describe('restructure (preview → apply), history and "as of"', () => {
    it('INSERT_MIDDLE_LEVEL, COLLAPSE_MIDDLE_LEVEL, ADD_BOTTOM_LEVEL, REMOVE_LEVEL; stale preview; as-of traversal', async () => {
      const { T, admin, root, mgr, team } = await setup('P5R');
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { maxHierarchyLevels: 6 } });
      const today = todayIn(TZ);
      const yesterday = addDays(today, -1);
      const lv = await levels(admin);
      const insert = {
        operation: 'INSERT_MIDDLE_LEVEL',
        aboveLevelId: lv[0]!.id,
        level: { key: 'ZONE', labels: { en: 'Zone' } },
        grouping: [{ newNode: { code: 'Z1', name: 'Zone 1' }, childNodeIds: [mgr] }],
        reason: 'zones',
      };
      // orphans refused: a group must hold every child of the upper level
      const other = (
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: root,
          code: 'M2',
          name: 'M2',
          reason: 'test',
        }).expect(200)
      ).body.data as NodeDetail;
      const orphan = await post(admin, '/trees/ORG_REPORTING/restructure/preview', insert);
      expect(orphan.status).toBe(400);
      expect(orphan.body.error.details[0].message).toContain('MISSING_CHILDREN');
      const body = {
        ...insert,
        grouping: [{ newNode: { code: 'Z1', name: 'Zone 1' }, childNodeIds: [mgr, other.id] }],
      };
      const pv = (await post(admin, '/trees/ORG_REPORTING/restructure/preview', body).expect(200)).body.data;
      expect(pv.impact).toMatchObject({ nodesCreated: 1, nodesMoved: 2, nodesRemoved: 0, quotaViolations: [] });
      expect(pv.diff.levelsAfter.map((l: { key: string }) => l.key)).toEqual(['ORG', 'ZONE', 'MANAGER', 'TEAM']);
      // preview changed nothing
      expect((await levels(admin)).length).toBe(3);
      // apply without token → 400; with a token after a tree change → 409 STALE_PREVIEW
      expect((await post(admin, '/trees/ORG_REPORTING/restructure/apply', body)).status).toBe(400);
      await post(admin, '/nodes', {
        treeKey: 'ORG_REPORTING',
        parentId: other.id,
        code: 'T7',
        name: 'T7',
        reason: 'test',
      }).expect(200);
      const stale = await post(admin, '/trees/ORG_REPORTING/restructure/apply', {
        ...body,
        previewToken: pv.previewToken,
      });
      expect(stale.status).toBe(409);
      expect(stale.body.error.details.reason).toBe('STALE_PREVIEW');
      const pv2 = (await post(admin, '/trees/ORG_REPORTING/restructure/preview', body).expect(200)).body.data;
      const versionsOf = () =>
        h.owner.tenant.findUniqueOrThrow({
          where: { id: T.tenantId },
          select: { configVersion: true, authzVersion: true },
        });
      const before = await versionsOf();
      const opRes = await post(admin, '/trees/ORG_REPORTING/restructure/apply', {
        ...body,
        previewToken: pv2.previewToken,
      });
      expect(opRes.status).toBe(200);
      const op = opRes.body.data;
      expect(op).toMatchObject({ operation: 'INSERT_MIDDLE_LEVEL', status: 'APPLIED', reason: 'zones' });
      // P5-S3: config + authz versions bumped, sensitive audit row with the reason
      const after = await versionsOf();
      expect(after.configVersion).toBeGreaterThan(before.configVersion);
      expect(after.authzVersion).toBeGreaterThan(before.authzVersion);
      const snapshot = await h.owner.tenantConfigSnapshot.findFirst({
        where: { tenantId: T.tenantId, configVersion: after.configVersion },
      });
      expect(snapshot).toMatchObject({ changeType: 'hierarchy.restructured', reason: 'zones' });
      const auditRows = await h.owner.auditLog.findMany({
        where: { tenantId: T.tenantId, action: 'hierarchy.restructured', entityId: op.id },
      });
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]).toMatchObject({ actorUserId: T.adminId, reason: 'zones' });
      expect(auditRows[0]!.metadata).toMatchObject({ treeKey: 'ORG_REPORTING', sensitive: true });
      expect((await get(admin, `/restructure-operations/${op.id}`).expect(200)).body.data.impact.nodesCreated).toBe(1);
      // the token is single-use
      expect(
        (await post(admin, '/trees/ORG_REPORTING/restructure/apply', { ...body, previewToken: pv2.previewToken }))
          .status,
      ).toBe(409);
      expect(await integrity(admin)).toMatchObject({ ok: true });
      const zone = (await node(admin, mgr)).breadcrumb[1]!;
      expect(zone.name).toBe('Zone 1');
      // "as of" yesterday: the manager node sat directly below the root
      const anc = (await get(admin, `/nodes/${mgr}/ancestors`).expect(200)).body.data as { id: string }[];
      expect(anc.map((a) => a.id)).toEqual([root, zone.id]);
      const ancY = (await get(admin, `/nodes/${mgr}/ancestors?asOf=${yesterday}`).expect(200)).body.data as {
        id: string;
      }[];
      expect(ancY.map((a) => a.id)).toEqual([root]);
      const desY = (await get(admin, `/nodes/${root}/descendants?depth=1&asOf=${yesterday}`).expect(200)).body.data as {
        id: string;
      }[];
      expect(desY.map((d) => d.id)).toContain(mgr);
      await get(admin, `/nodes/${zone.id}/ancestors?asOf=${yesterday}`).expect(404); // did not exist yesterday
      const fullY = (await get(admin, `/trees/ORG_REPORTING/full?asOf=${yesterday}`).expect(200)).body.data;
      expect(fullY.nodes.map((n: { id: string }) => n.id)).not.toContain(zone.id);
      // the scope still works through the new level (manager subtree unchanged)
      const m = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const seen = (
        (await h.http().get(`${api}/admin/users`).set(m.headers).expect(200)).body.data as { id: string }[]
      ).map((u) => u.id);
      expect(seen).toContain(T.userId);

      // collapse the zone level again: the managers go back below the root
      const zl = (await levels(admin))[1]!;
      const collapse = { operation: 'COLLAPSE_MIDDLE_LEVEL', levelId: zl.id, reason: 'flatten' };
      const cpv = (await post(admin, '/trees/ORG_REPORTING/restructure/preview', collapse).expect(200)).body.data;
      expect(cpv.impact).toMatchObject({ nodesRemoved: 1, nodesMoved: 2 });
      await post(admin, '/trees/ORG_REPORTING/restructure/apply', {
        ...collapse,
        previewToken: cpv.previewToken,
      }).expect(200);
      expect((await node(admin, mgr)).parentId).toBe(root);
      expect(
        await h.owner.outboxEvent.count({ where: { tenantId: T.tenantId, eventType: 'hierarchy.nodes_removed' } }),
      ).toBe(1);

      // add a bottom level, then remove the TEAM level: the field user moves to the parent (manager's node)
      const addB = { operation: 'ADD_BOTTOM_LEVEL', level: { key: 'BEAT', labels: { en: 'Beat' } }, reason: 'beats' };
      const apv = (await post(admin, '/trees/ORG_REPORTING/restructure/preview', addB).expect(200)).body.data;
      await post(admin, '/trees/ORG_REPORTING/restructure/apply', { ...addB, previewToken: apv.previewToken }).expect(
        200,
      );
      const teamLevel = (await levels(admin)).find((l) => l.key === 'TEAM')!;
      const remove = { operation: 'REMOVE_LEVEL', levelId: teamLevel.id, reason: 'no teams' };
      const needs = await post(admin, '/trees/ORG_REPORTING/restructure/preview', remove);
      // a middle level with people needs an explicit target per person
      expect(needs.status).toBe(400);
      expect(needs.body.error.details[0].message).toContain('REASSIGNMENT_REQUIRED');
      // client review M7: names of the people to reassign
      expect(needs.body.error.details[0]).toMatchObject({
        count: 1,
        userIds: [T.userId],
        names: [{ userId: T.userId, name: 'Field User' }],
      });
      const explicit = { ...remove, reassign: { users: [{ userId: T.userId, toNodeId: mgr }] } };
      const rpv = (await post(admin, '/trees/ORG_REPORTING/restructure/preview', explicit).expect(200)).body.data;
      expect(rpv.impact).toMatchObject({ assignmentsClosed: 1, assignmentsOpened: 1 });
      await post(admin, '/trees/ORG_REPORTING/restructure/apply', {
        ...explicit,
        previewToken: rpv.previewToken,
      }).expect(200);
      expect(await nodeOf(h, T.userId)).toBe(mgr);
      await get(admin, `/nodes/${team}`).expect(404);
      expect((await levels(admin)).map((l) => l.key)).toEqual(['ORG', 'MANAGER', 'BEAT']);
      expect(await integrity(admin)).toMatchObject({ ok: true });
      const versions = (await get(admin, '/trees/ORG_REPORTING/history?pageSize=50').expect(200)).body.data as {
        action: string;
      }[];
      expect(versions.filter((x) => x.action === 'restructured')).toHaveLength(4);
      // the whole tree history: the TEAM node is still answerable "as of" yesterday
      const teamY = (await get(admin, `/nodes/${team}/ancestors?asOf=${yesterday}`).expect(200)).body.data as {
        id: string;
      }[];
      expect(teamY.map((a) => a.id)).toEqual([root, mgr]);
      // P5-S2: yesterday's people on the removed TEAM node are still listed "as of" yesterday (ORG viewers only)
      const peopleY = (await get(admin, `/nodes/${team}/assignments?asOf=${yesterday}`).expect(200)).body.data as {
        userId: string;
        effectiveTo: string | null;
      }[];
      expect(peopleY.map((a) => a.userId)).toContain(T.userId);
      expect(peopleY.find((a) => a.userId === T.userId)!.effectiveTo).toBe(yesterday);
      await get(admin, `/nodes/${team}/assignments`).expect(404); // removed today
      await get(admin, `/nodes/${team}/assignments?asOf=${addDays(today, -400)}`).expect(404); // did not exist then
      const mgrS = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      await get(mgrS, `/nodes/${team}/assignments?asOf=${yesterday}`).expect(404); // removed node: ORG scope only
      await get(mgrS, `/nodes/${mgr}/assignments?asOf=${yesterday}`).expect(200); // live node in scope, as of
    });

    it('restructure and level changes need organization-wide scope', async () => {
      const { T } = await setup('P5RS');
      await grantToRole(h, T.tenantId, 'MANAGER', ['hierarchy.restructure.execute', 'hierarchy.level.manage']);
      const m = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const r = await post(m, '/trees/ORG_REPORTING/restructure/preview', {
        operation: 'ADD_BOTTOM_LEVEL',
        level: { key: 'BEAT', labels: { en: 'Beat' } },
        reason: 'x',
      });
      expect(r.status).toBe(403);
      expect(r.body.error.details.reason).toBe('SCOPE_TOO_NARROW');
    });
  });

  describe('position summary (/auth/me, bootstrap) and the DEMO trees', () => {
    it('DEMO: India → West Zone → Maharashtra → Nashik Area → Nashik Team 1; territory Nashik City; admin no territory', async () => {
      const T = await seedTestTenant(h, 'P5D', { hierarchy: 'demo' });
      const field = await login(h, T.code);
      const boot = (await h.http().get(`${api}/mobile/bootstrap`).set(field.headers).expect(200)).body.data;
      expect(boot.hierarchy.reporting).toMatchObject({
        nodeName: 'Nashik Team 1',
        levelLabel: { en: 'Team', hi: 'टीम', mr: 'संघ' },
      });
      expect(boot.hierarchy.reporting.breadcrumb.map((b: { name: string }) => b.name)).toEqual([
        'India',
        'West Zone',
        'Maharashtra',
        'Nashik Area',
        'Nashik Team 1',
      ]);
      expect(boot.hierarchy.reporting.breadcrumb[0].levelLabel).toMatchObject({ en: 'Country' });
      // phone test: the Region level is not called "क्षेत्र" in Hindi (that word is Territory in the apps)
      expect(boot.hierarchy.reporting.breadcrumb[2].levelLabel).toEqual({ en: 'Region', hi: 'मंडल', mr: 'प्रदेश' });
      expect(boot.hierarchy.territory).toMatchObject({ nodeName: 'Nashik City', levelLabel: { en: 'City' } });
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const me = (await h.http().get(`${api}/auth/me`).set(admin.headers).expect(200)).body.data;
      expect(me.hierarchy.reporting).toMatchObject({ nodeName: 'India', breadcrumb: [{ name: 'India' }] });
      expect(me.hierarchy.territory).toBeNull();
      // manager: reports_to derived = the admin (nobody on West Zone / Maharashtra)
      expect((await h.owner.user.findUniqueOrThrow({ where: { id: T.managerId } })).reportsToUserId).toBe(T.adminId);
      // an unplaced person: reporting null (and no territory)
      const u = await newUser(admin, '9822220031');
      const us = await login(h, T.code, '9822220031');
      const meU = (await h.http().get(`${api}/auth/me`).set(us.headers).expect(200)).body.data;
      expect(meU.hierarchy).toEqual({ reporting: null, territory: null });
      const tree = (await get(admin, '/trees/ORG_REPORTING/full').expect(200)).body.data;
      expect(tree.levels.map((l: { key: string }) => l.key)).toEqual(['COUNTRY', 'ZONE', 'REGION', 'AREA', 'TEAM']);
      expect(tree.nodes).toHaveLength(11);
      // M.2 #4 on the real tree: the Nashik Area manager never sees Pune or the unplaced person
      const m = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const seen = ((await h.http().get(`${api}/admin/users`).set(m.headers).expect(200)).body.data as { id: string }[])
        .map((x) => x.id)
        .sort();
      expect(seen).toEqual([T.managerId, T.userId].sort());
      await h.http().get(`${api}/admin/users/${u}`).set(m.headers).expect(404);
      const mNodes = (await get(m, '/trees/ORG_REPORTING/nodes?pageSize=100').expect(200)).body.data as {
        name: string;
      }[];
      expect(mNodes.map((n) => n.name).sort()).toEqual(['Nashik Area', 'Nashik Team 1', 'Nashik Team 2']);
      // M.2 #9 on the real tree: 1 person per Team node
      await h.owner.tenantHierarchyQuota.create({
        data: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', levelOrder: 5, maxUsersPerNode: 1 },
      });
      const q = await post(admin, '/assignments', {
        nodeId: T.nodeIds.ORG_REPORTING!.nskt1,
        userId: u,
        reason: 'second on team 1',
      });
      expect(q.status).toBe(409);
      expect(q.body.error.details).toMatchObject({ quota: 'maxUsersPerNode', limit: 1, current: 2 });
      await post(admin, '/assignments', { nodeId: T.nodeIds.ORG_REPORTING!.nskt2, userId: u, reason: 'team 2' }).expect(
        200,
      );
    });
  });

  it('cross-tenant: nodes, assignments and trees of another organization never resolve', async () => {
    const A = await setup('P5X');
    const B = await seedTestTenant(h, 'P5Y');
    await get(A.admin, `/nodes/${B.nodeIds.ORG_REPORTING!.root}`).expect(404);
    await get(A.admin, `/nodes/${B.nodeIds.ORG_REPORTING!.root}/descendants`).expect(404);
    await get(A.admin, `/users/${B.userId}/assignments`).expect(404);
    const mv = await post(A.admin, `/nodes/${A.team}/move`, {
      newParentId: B.nodeIds.ORG_REPORTING!.mgr,
      reason: 'x',
      version: (await node(A.admin, A.team)).version,
    });
    expect(mv.status).toBe(404); // unknown / other-tenant parent → 404 (no existence oracle, audit L2)
    const nodes = (await get(A.admin, '/trees/ORG_REPORTING/nodes?pageSize=500').expect(200)).body.data as {
      id: string;
    }[];
    expect(nodes.map((n) => n.id).sort()).toEqual([A.root, A.mgr, A.team].sort());
  });
});
