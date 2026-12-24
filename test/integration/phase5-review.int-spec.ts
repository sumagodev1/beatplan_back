import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { closureRebuildTree } from '../../src/hierarchy/hierarchy-sql.js';
import { addDays, todayIn } from '../../src/common/dates.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  platformLogin,
  runJobAndWait,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { nodeOf } from '../support/hierarchy.js';

/**
 * Phase 5 review regressions (docs/generated/PHASE5_CODE_REVIEW_BACK.md): concurrency (H2), restructure safety (H3,
 * H4), quota rows following levels (H5), dated quotas, back-dating floor, nightly catch-up / provisioning / exited
 * people (M2, M5, L5, L11), and the data migration keeping every Phase 4 scope (M5).
 */
const api = '/api/v1';
const TZ = 'Asia/Kolkata';

describeDb('Phase 5 — review regressions', () => {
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
  const nodeVersion = async (s: WebSession, id: string) =>
    (await get(s, `/nodes/${id}`).expect(200)).body.data.version as number;
  const levels = async (s: WebSession) =>
    (await get(s, '/trees/ORG_REPORTING/levels').expect(200)).body.data as { id: string; key: string }[];
  const ok = async (s: WebSession) =>
    (await post(s, '/trees/ORG_REPORTING/integrity-check', {}).expect(200)).body.data.ok as boolean;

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

  describe('concurrency (H2): lock first, re-read, versioned writes', () => {
    it('parallel structural writes: move vs child create vs delete serialize (no orphan, closure valid, no 500)', async () => {
      const { admin, root, mgr } = await setup('RVC');
      const m2 = (
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: root,
          code: 'M2',
          name: 'M2',
          reason: 'x',
        }).expect(200)
      ).body.data.id as string;
      const a = (
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: mgr,
          code: 'A',
          name: 'A',
          reason: 'x',
        }).expect(200)
      ).body.data.id as string;
      // the same node moved to two parents at once with the same version: exactly one wins
      const va = await nodeVersion(admin, a);
      const moves = await Promise.all([
        post(admin, `/nodes/${a}/move`, { newParentId: m2, reason: 'x', version: va }),
        post(admin, `/nodes/${a}/move`, { newParentId: mgr, reason: 'x', version: va }),
        post(admin, `/nodes/${a}/move`, { newParentId: m2, reason: 'x', version: va }),
      ]);
      expect(moves.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(1);
      for (const r of moves) expect([200, 400, 409]).toContain(r.status);
      // deleting an (empty) parent while a child is created below it: never a child under a deleted node
      const empty = (
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: root,
          code: 'E',
          name: 'E',
          reason: 'x',
        }).expect(200)
      ).body.data.id as string;
      const ve = await nodeVersion(admin, empty);
      const [del, child] = await Promise.all([
        h.http().delete(`${api}/admin/hierarchy/nodes/${empty}`).set(hdr(admin)).send({ reason: 'x', version: ve }),
        post(admin, '/nodes', { treeKey: 'ORG_REPORTING', parentId: empty, code: 'EC', name: 'EC', reason: 'x' }),
      ]);
      expect(del.status === 200 && child.status === 200).toBe(false);
      expect([200, 404, 409]).toContain(del.status);
      expect([200, 404, 409]).toContain(child.status);
      expect(await ok(admin)).toBe(true);
    });

    it('parallel updates with the same version: exactly one 200, the other 409 VERSION_CONFLICT', async () => {
      const { admin, team } = await setup('RVV');
      const v = await nodeVersion(admin, team);
      const rs = await Promise.all(
        ['One', 'Two', 'Three'].map((name) => patch(admin, `/nodes/${team}`, { name, reason: 'x', version: v })),
      );
      expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
      for (const r of rs.filter((x) => x.status !== 200)) {
        expect(r.status).toBe(409);
        expect(r.body.error.details.reason, JSON.stringify(r.body.error)).toBe('VERSION_CONFLICT');
      }
    });

    it('parallel placements of one person on two nodes: one primary only (lock or 409 OVERLAPPING_ASSIGNMENT)', async () => {
      const { admin, mgr, team } = await setup('RVP');
      const u = await newUser(admin, '9822240001');
      const rs = await Promise.all(
        [team, mgr].map((nodeId) => post(admin, '/assignments', { nodeId, userId: u, reason: 'x' })),
      );
      expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
      expect(rs.find((r) => r.status !== 200)!.status).toBe(409);
      const primaries = await h.owner.nodeUserAssignment.count({ where: { userId: u, isPrimary: true } });
      expect(primaries).toBe(1);
    });
  });

  describe('restructure safety', () => {
    it('H3: a future-dated restructure is refused (400 FUTURE_RESTRUCTURE_NOT_SUPPORTED)', async () => {
      const { admin } = await setup('RVF');
      const r = await post(admin, '/trees/ORG_REPORTING/restructure/preview', {
        operation: 'ADD_BOTTOM_LEVEL',
        level: { key: 'BEAT', labels: { en: 'Beat' } },
        effectiveFrom: addDays(todayIn(TZ), 3),
        reason: 'x',
      });
      expect(r.status).toBe(400);
      expect(r.body.error.details[0]).toMatchObject({
        path: 'effectiveFrom',
        reason: 'FUTURE_RESTRUCTURE_NOT_SUPPORTED',
      });
    });

    it('H4: REMOVE_LEVEL of a bottom node whose person also holds a secondary on the parent keeps a primary', async () => {
      const { T, admin, mgr } = await setup('RVH');
      // the field user (primary on TEAM) also gets a secondary on the manager node
      await post(admin, '/assignments', { nodeId: mgr, userId: T.userId, isPrimary: false, reason: 'x' }).expect(200);
      const teamLevel = (await levels(admin)).find((l) => l.key === 'TEAM')!;
      const body = { operation: 'REMOVE_LEVEL', levelId: teamLevel.id, reason: 'no teams' };
      const pv = (await post(admin, '/trees/ORG_REPORTING/restructure/preview', body).expect(200)).body.data;
      await post(admin, '/trees/ORG_REPORTING/restructure/apply', { ...body, previewToken: pv.previewToken }).expect(
        200,
      );
      expect(await nodeOf(h, T.userId)).toBe(mgr); // primary moved up (the secondary there was closed)
      const today = todayIn(TZ);
      const live = await h.owner.$queryRaw<{ is_primary: boolean }[]>`
        SELECT is_primary FROM node_user_assignments WHERE user_id = ${T.userId}::uuid AND tree_key = 'ORG_REPORTING'
           AND effective_from <= ${today}::date AND (effective_to IS NULL OR effective_to >= ${today}::date)`;
      expect(live.map((x) => x.is_primary)).toEqual([true]);
      expect(await ok(admin)).toBe(true);
    });

    it('H5: quota rows follow their level when a level is inserted above; violations carry levelId + day', async () => {
      const { T, admin, mgr } = await setup('RVQ');
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { maxHierarchyLevels: 6 } });
      await h.owner.tenantHierarchyQuota.upsert({
        where: { tenantId_treeKey_levelOrder: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', levelOrder: 3 } },
        create: {
          tenantId: T.tenantId,
          treeKey: 'ORG_REPORTING',
          levelOrder: 3,
          maxUsersPerNode: 1,
          levelName: 'Team',
        },
        update: { maxUsersPerNode: 1, levelName: 'Team' },
      });
      const lv = await levels(admin);
      const insert = {
        operation: 'INSERT_MIDDLE_LEVEL',
        aboveLevelId: lv[0]!.id,
        level: { key: 'ZONE', labels: { en: 'Zone' } },
        grouping: [{ newNode: { code: 'Z1', name: 'Zone 1' }, childNodeIds: [mgr] }],
        reason: 'zones',
      };
      const pv = (await post(admin, '/trees/ORG_REPORTING/restructure/preview', insert).expect(200)).body.data;
      await post(admin, '/trees/ORG_REPORTING/restructure/apply', { ...insert, previewToken: pv.previewToken }).expect(
        200,
      );
      const rows = await h.owner.tenantHierarchyQuota.findMany({
        where: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING' },
        orderBy: { levelOrder: 'asc' },
      });
      expect(rows.map((r) => [r.levelOrder, r.levelName, r.maxUsersPerNode])).toEqual([[4, 'Team', 1]]);
      // the TEAM node already holds the field user: a second person is refused with a stable key
      const team = T.nodeIds.ORG_REPORTING!.team!;
      const u = await newUser(admin, '9822240011');
      const r = await post(admin, '/assignments', { nodeId: team, userId: u, reason: 'x' });
      expect(r.status).toBe(409);
      const teamLevel = (await levels(admin)).find((l) => l.key === 'TEAM')!;
      expect(r.body.error.details).toMatchObject({
        levelId: teamLevel.id,
        nodeId: team,
        day: todayIn(TZ),
      });
    });
  });

  describe('dates', () => {
    it('back-dating never reaches before the node existed (400 BEFORE_NODE_EXISTED)', async () => {
      const { admin, mgr } = await setup('RVB');
      const fresh = (
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: mgr,
          code: 'NEW',
          name: 'New',
          reason: 'x',
        }).expect(200)
      ).body.data.id as string;
      const u = await newUser(admin, '9822240021');
      const r = await post(admin, '/assignments', {
        nodeId: fresh,
        userId: u,
        effectiveFrom: addDays(todayIn(TZ), -5),
        reason: 'x',
      });
      expect(r.status).toBe(400);
      expect(r.body.error.details[0]).toMatchObject({ path: 'effectiveFrom', reason: 'BEFORE_NODE_EXISTED' });
      await post(admin, '/assignments', { nodeId: fresh, userId: u, effectiveFrom: todayIn(TZ), reason: 'x' }).expect(
        200,
      );
    });

    it('a non-calendar date is a 400, never a 500 (L2)', async () => {
      const { admin, root } = await setup('RVD');
      const r = await get(admin, `/nodes/${root}/descendants?asOf=2026-02-31`);
      expect(r.status).toBe(400);
    });

    it('descendants are keyset-paged (limit, cursor) without gaps or duplicates', async () => {
      const { admin, root, mgr } = await setup('RVK');
      for (const i of [1, 2, 3, 4]) {
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: mgr,
          code: `K${i}`,
          name: `K ${i}`,
          reason: 'x',
        }).expect(200);
      }
      const all = (await get(admin, `/nodes/${root}/descendants`).expect(200)).body.data as { id: string }[];
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const q: string = `/nodes/${root}/descendants?limit=2${cursor ? `&cursor=${cursor}` : ''}`;
        const page = (await get(admin, q).expect(200)).body;
        seen.push(...(page.data as { id: string }[]).map((n) => n.id));
        cursor = page.pagination.nextCursor as string | null;
      } while (cursor);
      expect(seen).toEqual(all.map((n) => n.id));
      expect((await get(admin, `/nodes/${root}/descendants?cursor=garbage`)).status).toBe(400);
    });
  });

  describe('nightly maintenance (M2, M5f, L5, L11)', () => {
    it('catches up from processed_through, provisions missing trees, ends EXITED placements', async () => {
      const { T, admin } = await setup('RVN');
      const sa = await platformLogin(h);
      // an EXITED person still placed (no exit flow yet) → the job ends the placement
      const u = await newUser(admin, '9822240031', { nodeId: T.nodeIds.ORG_REPORTING!.team! });
      await h.owner.user.update({ where: { id: u }, data: { status: 'EXITED' } });
      // the tree was last processed 3 days ago
      const today = todayIn(TZ);
      await h.owner.$executeRaw`UPDATE hierarchy_trees SET processed_through = ${addDays(today, -3)}::date
        WHERE tenant_id = ${T.tenantId}::uuid`;
      const run = await runJobAndWait(h, sa.headers, 'hierarchy.maintenance', { tenantId: T.tenantId, reason: 'test' });
      expect(run.body.data.status, JSON.stringify(run.body)).toBe('SUCCEEDED');
      expect(run.body.data.summary).toMatchObject({ failed: 0, exitedClosed: 1 });
      expect(run.body.data.summary.daysProcessed).toBeGreaterThanOrEqual(3);
      const trees = await h.owner.$queryRaw<{ processed: string }[]>`
        SELECT processed_through::text AS processed FROM hierarchy_trees WHERE tenant_id = ${T.tenantId}::uuid`;
      expect(trees.every((t) => t.processed === today)).toBe(true);
      expect(await nodeOf(h, u)).toBeNull();

      // an organization without trees (onboarded by older code) gets them from its template
      const B = await seedTestTenant(h, 'RVN2');
      await h.owner.tenant.update({ where: { id: B.tenantId }, data: { templateKey: 'STANDARD' } });
      await h.owner.$transaction(async (tx) => {
        for (const t of [
          'restructure_previews',
          'hierarchy_versions',
          'restructure_operations',
          'hierarchy_node_history',
          'node_user_assignments',
          'hierarchy_closure_history', // Phase 11 B2: the closure per day points at the nodes too
          'hierarchy_closure',
        ]) {
          await tx.$executeRawUnsafe(`DELETE FROM "${t}" WHERE tenant_id = $1::uuid`, B.tenantId);
        }
        await tx.$executeRaw`UPDATE hierarchy_nodes SET parent_id = NULL WHERE tenant_id = ${B.tenantId}::uuid`;
        await tx.$executeRaw`DELETE FROM hierarchy_nodes WHERE tenant_id = ${B.tenantId}::uuid`;
        await tx.$executeRaw`DELETE FROM hierarchy_levels WHERE tenant_id = ${B.tenantId}::uuid`;
        await tx.$executeRaw`DELETE FROM hierarchy_trees WHERE tenant_id = ${B.tenantId}::uuid`;
      });
      const run2 = await runJobAndWait(h, sa.headers, 'hierarchy.maintenance', {
        tenantId: B.tenantId,
        reason: 'test',
      });
      expect(run2.body.data.summary).toMatchObject({ failed: 0, provisioned: 2 });
      const keys = await h.owner.hierarchyTree.findMany({
        where: { tenantId: B.tenantId },
        orderBy: { sortOrder: 'asc' },
      });
      expect(keys.map((t) => t.key)).toEqual(['ORG_REPORTING', 'TERRITORY']);
      expect(keys[0]!.settings).toMatchObject({ removedNodeEscalation: 'PARENT_THEN_ORG_ADMIN' });
    });
  });

  describe('service-level property (fast-check): random API sequences keep every invariant', () => {
    type Op =
      | { k: 'add'; p: number }
      | { k: 'move'; n: number; p: number }
      | { k: 'del'; n: number }
      | { k: 'place'; u: number; n: number }
      | { k: 'secondary'; u: number; n: number }
      | { k: 'addLevel' }
      | { k: 'removeLevel'; l: number }
      | { k: 'collapse'; l: number }
      | { k: 'insert'; l: number; cuts: number[] };
    const opArb: fc.Arbitrary<Op> = fc.oneof(
      { weight: 5, arbitrary: fc.record({ k: fc.constant('add' as const), p: fc.nat(30) }) },
      { weight: 3, arbitrary: fc.record({ k: fc.constant('move' as const), n: fc.nat(30), p: fc.nat(30) }) },
      { weight: 1, arbitrary: fc.record({ k: fc.constant('del' as const), n: fc.nat(30) }) },
      { weight: 3, arbitrary: fc.record({ k: fc.constant('place' as const), u: fc.nat(3), n: fc.nat(30) }) },
      { weight: 1, arbitrary: fc.record({ k: fc.constant('secondary' as const), u: fc.nat(3), n: fc.nat(30) }) },
      { weight: 1, arbitrary: fc.constant({ k: 'addLevel' as const }) },
      { weight: 1, arbitrary: fc.record({ k: fc.constant('removeLevel' as const), l: fc.nat(5) }) },
      { weight: 1, arbitrary: fc.record({ k: fc.constant('collapse' as const), l: fc.nat(5) }) },
      {
        weight: 1,
        arbitrary: fc.record({
          k: fc.constant('insert' as const),
          l: fc.nat(5),
          cuts: fc.array(fc.nat(7), { minLength: 1, maxLength: 12 }),
        }),
      },
    );

    it('no 500, closure = rebuild, nobody loses a primary, quotas never newly broken', async () => {
      let run = 0;
      await fc.assert(
        fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 14 }), async (ops) => {
          const { T, admin } = await setup(`RVP${run++}`);
          await h.owner.tenant.update({ where: { id: T.tenantId }, data: { maxHierarchyLevels: 6 } });
          await h.owner.tenantHierarchyQuota.create({
            data: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', levelOrder: 3, maxUsersPerNode: 2 },
          });
          const users = [T.userId];
          for (const i of [1, 2, 3]) users.push(await newUser(admin, `98223${String(run).padStart(2, '0')}${i}00`));
          const nodes = async () =>
            (
              await h.owner.hierarchyNode.findMany({
                where: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', deletedAt: null },
                orderBy: { createdAt: 'asc' },
                select: { id: true, version: true },
              })
            ).map((n) => n);
          const pick = <X>(xs: X[], i: number) => xs[i % xs.length]!;
          const restructure = async (body: object) => {
            const pv = await post(admin, '/trees/ORG_REPORTING/restructure/preview', body);
            expect(pv.status, JSON.stringify(pv.body)).not.toBe(500);
            if (pv.status !== 200) return;
            const ap = await post(admin, '/trees/ORG_REPORTING/restructure/apply', {
              ...body,
              previewToken: pv.body.data.previewToken,
            });
            expect(ap.status, JSON.stringify(ap.body)).toBe(200);
          };
          for (const op of ops) {
            const ns = await nodes();
            const placedBefore = new Set<string>();
            for (const u of users) if (await nodeOf(h, u)) placedBefore.add(u);
            let r: { status: number; body: unknown } | null = null;
            switch (op.k) {
              case 'add':
                r = await post(admin, '/nodes', {
                  treeKey: 'ORG_REPORTING',
                  parentId: pick(ns, op.p).id,
                  code: `N${randomUUID().slice(0, 6)}`,
                  name: 'n',
                  reason: 'p',
                });
                break;
              case 'move': {
                const n = pick(ns, op.n);
                r = await post(admin, `/nodes/${n.id}/move`, {
                  newParentId: pick(ns, op.p).id,
                  reason: 'p',
                  version: n.version,
                });
                break;
              }
              case 'del': {
                const n = pick(ns, op.n);
                r = await h
                  .http()
                  .delete(`${api}/admin/hierarchy/nodes/${n.id}`)
                  .set(hdr(admin))
                  .send({ reason: 'p', version: n.version });
                break;
              }
              case 'place': {
                const u = pick(users, op.u);
                const to = pick(ns, op.n).id;
                r = (await nodeOf(h, u))
                  ? await post(admin, `/users/${u}/transfer`, { treeKey: 'ORG_REPORTING', toNodeId: to, reason: 'p' })
                  : await post(admin, '/assignments', { nodeId: to, userId: u, reason: 'p' });
                break;
              }
              case 'secondary':
                r = await post(admin, '/assignments', {
                  nodeId: pick(ns, op.n).id,
                  userId: pick(users, op.u),
                  isPrimary: false,
                  reason: 'p',
                });
                break;
              case 'addLevel':
                await restructure({
                  operation: 'ADD_BOTTOM_LEVEL',
                  level: { key: `B${randomUUID().slice(0, 4).toUpperCase()}`, labels: { en: 'b' } },
                  reason: 'p',
                });
                break;
              case 'removeLevel':
                await restructure({
                  operation: 'REMOVE_LEVEL',
                  levelId: pick(await levels(admin), op.l).id,
                  reason: 'p',
                });
                break;
              case 'collapse':
                await restructure({
                  operation: 'COLLAPSE_MIDDLE_LEVEL',
                  levelId: pick(await levels(admin), op.l).id,
                  reason: 'p',
                });
                break;
              case 'insert': {
                // random grouping: the children of every node on the upper level, shuffled by `cuts` and split into
                // groups (one new node per group, all children covered, each group under one parent)
                const above = pick(await levels(admin), op.l).id;
                const uppers = await h.owner.hierarchyNode.findMany({
                  where: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', deletedAt: null, levelId: above },
                  select: { id: true },
                });
                const kids = await h.owner.hierarchyNode.findMany({
                  where: {
                    tenantId: T.tenantId,
                    treeKey: 'ORG_REPORTING',
                    deletedAt: null,
                    parentId: { in: uppers.map((u) => u.id) },
                  },
                  orderBy: { id: 'asc' },
                  select: { id: true, parentId: true },
                });
                const byParent = new Map<string, string[]>();
                for (const c of kids) byParent.set(c.parentId!, [...(byParent.get(c.parentId!) ?? []), c.id]);
                const grouping: { newNode: { code: string; name: string }; childNodeIds: string[] }[] = [];
                let ci = 0;
                for (const ids of byParent.values()) {
                  const rest = [...ids];
                  while (rest.length) {
                    const size = 1 + (pick(op.cuts, ci++) % rest.length);
                    const start = pick(op.cuts, ci++) % rest.length;
                    const chunk = rest.splice(start, size);
                    grouping.push({
                      newNode: { code: `G${randomUUID().slice(0, 6)}`, name: 'g' },
                      childNodeIds: chunk,
                    });
                  }
                }
                await restructure({
                  operation: 'INSERT_MIDDLE_LEVEL',
                  aboveLevelId: above,
                  level: { key: `M${randomUUID().slice(0, 4).toUpperCase()}`, labels: { en: 'm' } },
                  grouping: grouping.length
                    ? grouping
                    : [{ newNode: { code: `G${randomUUID().slice(0, 6)}`, name: 'g' }, childNodeIds: [randomUUID()] }],
                  reason: 'p',
                });
                break;
              }
            }
            if (r) expect(r.status, `${op.k}: ${JSON.stringify(r.body)}`).toBeLessThan(500);
            // nobody placed before loses the primary (moves, deletes and restructures carry people along)
            for (const u of placedBefore) expect(await nodeOf(h, u), `${op.k} dropped ${u}`).not.toBeNull();
          }
          expect(await ok(admin)).toBe(true);
          // closure equals a rebuild from the parent links (rolled back)
          const snap = async (db: { $queryRaw: typeof h.owner.$queryRaw }) =>
            (
              await db.$queryRaw<{ r: string }[]>`SELECT ancestor_id || ':' || descendant_id || ':' || depth AS r
                FROM hierarchy_closure WHERE tenant_id = ${T.tenantId}::uuid AND tree_key = 'ORG_REPORTING' ORDER BY 1`
            ).map((x) => x.r);
          const live = await snap(h.owner);
          let rebuilt: string[] = [];
          const RB = new Error('rollback');
          await h.owner
            .$transaction(async (tx) => {
              // as the API role under the organization's RLS context (the rebuild relies on RLS for the tenant)
              await tx.$executeRawUnsafe('SET LOCAL ROLE beatplan_app');
              await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${T.tenantId}, true)`;
              await closureRebuildTree(tx, T.tenantId, 'ORG_REPORTING');
              rebuilt = await snap(tx);
              throw RB;
            })
            .catch((e: unknown) => {
              if (e !== RB) throw e;
            });
          expect(rebuilt).toEqual(live);
          // the quota (2 per TEAM-level node, follows the level when levels move) is never exceeded
          const usage = (await get(admin, '/quotas/usage').expect(200)).body.data as {
            trees: { levels: { maxUsersPerNode: number | null; busiestNode: { users: number } | null }[] }[];
          };
          for (const l of usage.trees.flatMap((t) => t.levels)) {
            if (l.maxUsersPerNode !== null) expect(l.busiestNode?.users ?? 0).toBeLessThanOrEqual(l.maxUsersPerNode);
          }
        }),
        { numRuns: 25 },
      );
    }, 600_000);
  });

  describe('level active / inactive (P5-S4)', () => {
    it('only an empty level can be deactivated; no node is created on an inactive level; audited', async () => {
      const { T, admin, team } = await setup('RVLA');
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { maxHierarchyLevels: 6 } });
      await post(admin, '/trees/ORG_REPORTING/levels', { key: 'BEAT', labels: { en: 'Beat' }, reason: 'x' }).expect(
        200,
      );
      const lv = (await get(admin, '/trees/ORG_REPORTING/levels').expect(200)).body.data as {
        id: string;
        key: string;
        version: number;
        active: boolean;
      }[];
      const teamLevel = lv.find((l) => l.key === 'TEAM')!;
      const beat = lv.find((l) => l.key === 'BEAT')!;
      // a level with nodes → 409 LEVEL_IN_USE pointing to the restructure operations
      const inUse = await patch(admin, `/trees/ORG_REPORTING/levels/${teamLevel.id}`, {
        active: false,
        reason: 'x',
        version: teamLevel.version,
      });
      expect(inUse.status).toBe(409);
      expect(inUse.body.error.details).toMatchObject({
        reason: 'LEVEL_IN_USE',
        nodes: 1,
        operations: ['COLLAPSE_MIDDLE_LEVEL', 'REMOVE_LEVEL'],
      });
      // the empty BEAT level can be deactivated; then no node can be created on it
      const off = (
        await patch(admin, `/trees/ORG_REPORTING/levels/${beat.id}`, {
          active: false,
          reason: 'not yet',
          version: beat.version,
        }).expect(200)
      ).body.data as { active: boolean; version: number };
      expect(off.active).toBe(false);
      const node = { treeKey: 'ORG_REPORTING', parentId: team, code: 'B1', name: 'Beat 1', reason: 'x' };
      const refused = await post(admin, '/nodes', node);
      expect(refused.status).toBe(409);
      expect(refused.body.error.details).toMatchObject({ reason: 'LEVEL_INACTIVE', levelId: beat.id });
      // stale version → 409; reactivate → nodes allowed again; order unchanged
      expect(
        (await patch(admin, `/trees/ORG_REPORTING/levels/${beat.id}`, { active: true, reason: 'x', version: 1 }))
          .status,
      ).toBe(409);
      await patch(admin, `/trees/ORG_REPORTING/levels/${beat.id}`, {
        active: true,
        reason: 'now',
        version: off.version,
      }).expect(200);
      await post(admin, '/nodes', node).expect(200);
      const keys = ((await get(admin, '/trees/ORG_REPORTING/levels').expect(200)).body.data as { key: string }[]).map(
        (l) => l.key,
      );
      expect(keys).toEqual(lv.map((l) => l.key));
      const audit = await h.owner.auditLog.findMany({
        where: {
          tenantId: T.tenantId,
          entityId: beat.id,
          action: { in: ['hierarchy.level.deactivated', 'hierarchy.level.reactivated'] },
        },
        orderBy: { createdAt: 'asc' },
        select: { action: true, reason: true },
      });
      expect(audit).toEqual([
        { action: 'hierarchy.level.deactivated', reason: 'not yet' },
        { action: 'hierarchy.level.reactivated', reason: 'now' },
      ]);
    });
  });

  describe('deactivated account on the phone (phone test)', () => {
    it('pull / heartbeat / refresh of a deactivated user → 401 ACCOUNT_INACTIVE; reactivated → SESSION_REVOKED', async () => {
      const { T, admin } = await setup('RVDA');
      const phone = await login(h, T.code); // field user
      const v = (await h.owner.user.findUniqueOrThrow({ where: { id: T.userId } })).version;
      await h
        .http()
        .patch(`${api}/admin/users/${T.userId}`)
        .set(admin.headers)
        .send({ status: 'INACTIVE', reason: 'left', version: v })
        .expect(200);
      const calls = [
        h.http().get(`${api}/mobile/sync/pull?dataset=visits`).set(phone.headers),
        h
          .http()
          .post(`${api}/mobile/devices/heartbeat`)
          .set(phone.headers)
          .send({ appVersion: '1.0.0', appBuild: 1, osVersion: '15', batteryLevel: 50, locationPermission: 'ALWAYS' }),
        h.http().post(`${api}/auth/refresh`).send({ refreshToken: phone.refreshToken }),
      ];
      for (const r of await Promise.all(calls)) {
        expect(r.status, JSON.stringify(r.body)).toBe(401);
        // standard envelope; only the caller's own account state is disclosed
        expect(r.body).toMatchObject({ success: false, meta: { requestId: expect.any(String) } });
        expect(r.body.error).toEqual({
          code: 'ACCOUNT_INACTIVE',
          message: 'This account is not active',
          details: { status: 'INACTIVE' },
          retryable: false,
        });
      }
      // reactivated: the old session is simply over (sign in again), no longer "inactive"
      const v2 = (await h.owner.user.findUniqueOrThrow({ where: { id: T.userId } })).version;
      await h
        .http()
        .patch(`${api}/admin/users/${T.userId}`)
        .set(admin.headers)
        .send({ status: 'ACTIVE', reason: 'back', version: v2 })
        .expect(200);
      const again = await h.http().get(`${api}/mobile/sync/pull?dataset=visits`).set(phone.headers);
      expect(again.status).toBe(401);
      expect(again.body.error).toMatchObject({ code: 'UNAUTHENTICATED', details: { reason: 'SESSION_REVOKED' } });
    });
  });

  describe('navigation (Phase 5 web routes)', () => {
    it('Org Admin menu holds the tree builder, assignments, restructuring and the territory tree', async () => {
      const { admin } = await setup('RVNAV');
      type Item = { key: string; route: string | null; children: Item[] };
      const nav = (
        await h.http().get(`${api}/me/navigation`).query({ surface: 'WEB_ORG' }).set(admin.headers).expect(200)
      ).body.data as Item[];
      const flat = new Map(nav.flatMap((g) => [g, ...g.children]).map((i) => [i.key, i.route]));
      expect(flat.get('org-hierarchy')).toBe('/org/hierarchy');
      expect(flat.get('org-assign')).toBe('/org/hierarchy/assignments');
      expect(flat.get('org-restructure')).toBe('/org/hierarchy/restructure');
      expect(flat.get('org-territories')).toBe('/org/territories'); // hierarchy.node.view is enough (TERRITORY tree)
    });
  });

  describe('data migration (M5): every Phase 4 reporting scope is kept', () => {
    it('runs the Phase 5 data section on reports_to chains (incl. a cycle, an EXITED person, case-colliding codes)', async () => {
      const T = await seedTestTenant(h, 'RVM');
      const sql = readFileSync(
        new URL('../../prisma/migrations/20261217100000_phase5_hierarchy/migration.sql', import.meta.url),
        'utf8',
      );
      const body = sql.slice(
        sql.indexOf('-- 1) Both trees for every organization.'),
        sql.indexOf('UPDATE "tenants" t SET'),
      );
      const statements = body
        .split(/;\s*\n/)
        .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
        .filter(Boolean);
      const ROLLBACK = new Error('rollback');
      let result: { userId: string; before: string[]; after: string[] }[] = [];
      let codes: string[] = [];
      let cycleIds: string[] = [];
      await h.owner
        .$transaction(
          async (tx) => {
            // the migration runs on a database without trees: empty every organization's hierarchy (rolled back)
            for (const t of [
              'restructure_previews',
              'hierarchy_versions',
              'restructure_operations',
              'hierarchy_node_history',
              'node_user_assignments',
              'hierarchy_closure_history', // Phase 11 B2: the closure per day points at the nodes too
              'hierarchy_closure',
            ]) {
              await tx.$executeRawUnsafe(`DELETE FROM "${t}"`);
            }
            // later-phase rows that point at nodes (Phase 7 holidays, Phase 8 plans / targets / week summaries) go too
            await tx.$executeRawUnsafe('TRUNCATE week_summaries, target_allocations, targets, plans, holidays CASCADE');
            await tx.$executeRawUnsafe('UPDATE hierarchy_nodes SET parent_id = NULL');
            await tx.$executeRawUnsafe('DELETE FROM hierarchy_nodes');
            await tx.$executeRawUnsafe('DELETE FROM hierarchy_levels');
            await tx.$executeRawUnsafe('DELETE FROM hierarchy_trees');
            // Phase 4 lines of this organization: admin ← manager ← field ← x1 (EXITED) ← x2; a 2-cycle c1 ↔ c2;
            // x1 and x2 have employee codes that collide ignoring case
            const mk = async (code: string, status: 'ACTIVE' | 'EXITED' | 'INACTIVE', reportsTo: string | null) => {
              const id = randomUUID();
              await tx.$executeRaw`INSERT INTO users (id, tenant_id, employee_code, full_name, status, reports_to_user_id, mobile, created_at, updated_at)
                VALUES (${id}::uuid, ${T.tenantId}::uuid, ${code}, ${code}, ${status}::"UserStatus", ${reportsTo}::uuid,
                        ${`98${Math.floor(Math.random() * 1e8)
                          .toString()
                          .padStart(8, '0')}`}, now() - interval '30 days', now())`;
              return id;
            };
            await tx.$executeRaw`UPDATE users SET reports_to_user_id = NULL WHERE tenant_id = ${T.tenantId}::uuid`;
            await tx.$executeRaw`UPDATE users SET reports_to_user_id = ${T.adminId}::uuid WHERE id = ${T.managerId}::uuid`;
            await tx.$executeRaw`UPDATE users SET reports_to_user_id = ${T.managerId}::uuid WHERE id = ${T.userId}::uuid`;
            const x1 = await mk('dup-1', 'EXITED', T.userId);
            await mk('DUP-1', 'ACTIVE', x1);
            const c1 = await mk('cyc-1', 'ACTIVE', null);
            const c2 = await mk('cyc-2', 'ACTIVE', c1);
            await tx.$executeRaw`UPDATE users SET reports_to_user_id = ${c2}::uuid WHERE id = ${c1}::uuid`;
            cycleIds = [c1, c2];
            // Phase 4 REPORTING_SUBTREE of every person: self + transitive reports (cycle-safe)
            const before = await tx.$queryRaw<{ uid: string; seen: string[] }[]>`
              WITH RECURSIVE s(root, uid, path) AS (
                SELECT u.id, u.id, ARRAY[u.id] FROM users u WHERE u.tenant_id = ${T.tenantId}::uuid
                UNION ALL
                SELECT s.root, c.id, s.path || c.id FROM s JOIN users c ON c.reports_to_user_id = s.uid
                 WHERE NOT c.id = ANY(s.path))
              SELECT root::text AS uid, array_agg(DISTINCT uid::text ORDER BY uid::text) AS seen FROM s GROUP BY root`;
            for (const st of statements) await tx.$executeRawUnsafe(st);
            // Phase 5 REPORTING_SUBTREE: people primary-placed today on the closure below the person's node
            const after = await tx.$queryRaw<{ uid: string; seen: string[] }[]>`
              SELECT u.id::text AS uid,
                     COALESCE((SELECT array_agg(DISTINCT b.user_id::text ORDER BY b.user_id::text)
                                 FROM node_user_assignments a
                                 JOIN hierarchy_closure c ON c.ancestor_id = a.node_id
                                 JOIN node_user_assignments b ON b.node_id = c.descendant_id AND b.is_primary
                                WHERE a.user_id = u.id AND a.is_primary), ARRAY[u.id::text]) AS seen
                FROM users u WHERE u.tenant_id = ${T.tenantId}::uuid`;
            const a = new Map(after.map((r) => [r.uid, r.seen]));
            result = before.map((r) => ({ userId: r.uid, before: r.seen, after: a.get(r.uid) ?? [] }));
            codes = (
              await tx.$queryRaw<{ code: string }[]>`SELECT code FROM hierarchy_nodes
                WHERE tenant_id = ${T.tenantId}::uuid AND lower(code) LIKE 'dup-1%' ORDER BY code`
            ).map((r) => r.code);
            throw ROLLBACK;
          },
          { timeout: 60_000 },
        )
        .catch((e: unknown) => {
          if (e !== ROLLBACK) throw e;
        });
      expect(result.length).toBeGreaterThanOrEqual(7);
      for (const r of result) {
        if (cycleIds.includes(r.userId)) {
          // corrupt Phase 4 data (a cycle has no top): those people are left unplaced → own data only (GAPS)
          expect(r.after).toEqual([r.userId]);
        } else {
          expect(r.after, r.userId).toEqual(r.before);
        }
      }
      // the ACTIVE holder keeps the plain code; the EXITED one is suffixed
      expect(codes).toHaveLength(2);
      expect(codes).toContain('DUP-1');
      expect(codes.find((c) => c !== 'DUP-1')).toMatch(/^dup-1~[0-9a-f]{8}$/);
    });
  });
});
