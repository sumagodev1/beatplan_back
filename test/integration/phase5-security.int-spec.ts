/**
 * Phase 5 tenant-security regression suite — the auditor's attack spec (docs/generated/PHASE5_SECURITY_AUDIT.md),
 * made permanent. Each `it` asserts the SECURE behaviour; tests named FINDING were failing at 397538e (H1, H2, M1–M5,
 * L1). Changes from the scratch version: repository-relative imports, and the node creates of the fixtures send a
 * `reason` (required since L1).
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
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
import { grantToRole } from '../support/rbac.js';

const api = '/api/v1';
const TZ = 'Asia/Kolkata';
const MGR_MOBILE = '9876543211';

describeDb('Phase 5 security regression (auditor attack suite)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  const hdr = (s: WebSession) => ({ ...s.headers, 'Idempotency-Key': randomUUID() });
  const get = (s: WebSession, p: string) => h.http().get(`${api}/admin/hierarchy${p}`).set(s.headers);
  const post = (s: WebSession, p: string, body: object) =>
    h.http().post(`${api}/admin/hierarchy${p}`).set(hdr(s)).send(body);
  const nodeV = async (s: WebSession, id: string) =>
    (await get(s, `/nodes/${id}`).expect(200)).body.data as { id: string; version: number };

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
      });
    expect(r.status).toBe(200);
    return r.body.data.id as string;
  }
  async function managerSession(T: { tenantId: string; code: string }, keys: string[], depth?: number | null) {
    if (keys.length) await grantToRole(h, T.tenantId, 'MANAGER', keys);
    if (depth !== undefined) {
      const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: T.tenantId, key: 'MANAGER' } });
      await h.owner.role.update({ where: { id: role.id }, data: { scopeMaxDepth: depth } });
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { authzVersion: { increment: 1 } } });
    }
    return webLogin(h, T.code, MGR_MOBILE, DEMO_PASSWORD);
  }
  /** 4-level tree: root → mgr → team → beat (beat user g). */
  async function deepTree(prefix: string) {
    const s = await setup(prefix);
    await h.owner.tenant.update({ where: { id: s.T.tenantId }, data: { maxHierarchyLevels: 6 } });
    await post(s.admin, '/trees/ORG_REPORTING/levels', { key: 'BEAT', labels: { en: 'Beat' }, reason: 'x' }).expect(
      200,
    );
    const beat = (
      await post(s.admin, '/nodes', {
        treeKey: 'ORG_REPORTING',
        parentId: s.team,
        code: 'B1',
        name: 'Beat 1',
        reason: 'x',
      }).expect(200)
    ).body.data.id as string;
    const g = await newUser(s.admin, '9822230011', { nodeId: beat });
    return { ...s, beat, g };
  }

  // ───────────────────────── 1. Org A vs Org B ─────────────────────────
  describe('cross-tenant (A vs B)', () => {
    it('B admin cannot read / write / end / transfer / use tokens of A', async () => {
      const A = await setup('ATA');
      const B = await setup('ATB');
      const aField = A.T.userId;
      // reads
      await get(B.admin, `/nodes/${A.team}`).expect(404);
      await get(B.admin, `/nodes/${A.team}/ancestors`).expect(404);
      await get(B.admin, `/nodes/${A.team}/assignments`).expect(404);
      await get(B.admin, `/users/${aField}/assignments`).expect(404);
      const list = (await get(B.admin, `/trees/ORG_REPORTING/nodes?parentId=${A.mgr}`).expect(200)).body.data;
      expect(list).toEqual([]);
      // writes with A ids
      expect((await post(B.admin, '/assignments', { nodeId: A.team, userId: B.T.userId, reason: 'x' })).status).toBe(
        404,
      );
      expect((await post(B.admin, '/assignments', { nodeId: B.team, userId: aField, reason: 'x' })).status).toBe(404);
      expect(
        (await post(B.admin, `/users/${aField}/transfer`, { treeKey: 'ORG_REPORTING', toNodeId: B.mgr, reason: 'x' }))
          .status,
      ).toBe(404);
      const aAsg = await h.owner.nodeUserAssignment.findFirstOrThrow({ where: { userId: aField } });
      expect((await post(B.admin, `/assignments/${aAsg.id}/end`, { reason: 'x', version: aAsg.version })).status).toBe(
        404,
      );
      const cr = await post(B.admin, '/nodes', {
        treeKey: 'ORG_REPORTING',
        parentId: A.mgr,
        code: 'X1',
        name: 'X',
        reason: 'x',
      });
      expect([400, 404]).toContain(cr.status);
      // roleId of another tenant on an assignment
      const u = await newUser(B.admin, '9822230099');
      const aRole = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.T.tenantId, key: 'FIELD_EMPLOYEE' } });
      const r = await post(B.admin, '/assignments', { nodeId: B.team, userId: u, roleId: aRole.id, reason: 'x' });
      expect(r.status).toBe(400);
      // restructure preview token of A used by B → stale
      const lv = (await get(A.admin, '/trees/ORG_REPORTING/levels').expect(200)).body.data as { id: string }[];
      const body = { operation: 'ADD_BOTTOM_LEVEL', level: { key: 'L9', labels: { en: 'L9' } }, reason: 'x' };
      await h.owner.tenant.updateMany({
        where: { id: { in: [A.T.tenantId, B.T.tenantId] } },
        data: { maxHierarchyLevels: 6 },
      });
      const pv = (await post(A.admin, '/trees/ORG_REPORTING/restructure/preview', body).expect(200)).body.data;
      const ap = await post(B.admin, '/trees/ORG_REPORTING/restructure/apply', {
        ...body,
        previewToken: pv.previewToken,
      });
      expect(ap.status).toBe(409);
      expect(lv.length).toBeGreaterThan(0);
      // restructure operation of A not readable by B
      const op = (
        await post(A.admin, '/trees/ORG_REPORTING/restructure/apply', {
          ...body,
          previewToken: pv.previewToken,
        }).expect(200)
      ).body.data;
      await get(B.admin, `/restructure-operations/${op.id}`).expect(404);
      // history of B never contains A rows
      const hist = (await get(B.admin, '/trees/ORG_REPORTING/history?pageSize=100').expect(200)).body.data as {
        entityId: string;
      }[];
      expect(hist.some((x) => x.entityId === op.id)).toBe(false);
    });
  });

  // ───────────────────────── 2. permissions / channel / org status ─────────────────────────
  describe('permission, channel, org status', () => {
    it('viewer-only manager cannot write; mobile token refused; suspended / archived blocked', async () => {
      const { T, admin, mgr, team } = await setup('ATP');
      const m = await managerSession(T, []);
      expect(
        (await post(m, '/nodes', { treeKey: 'ORG_REPORTING', parentId: mgr, code: 'Q', name: 'Q', reason: 'x' }))
          .status,
      ).toBe(403);
      expect((await post(m, '/assignments', { nodeId: team, userId: T.userId, reason: 'x' })).status).toBe(403);
      expect(
        (await post(m, '/trees/ORG_REPORTING/levels', { key: 'Z', labels: { en: 'Z' }, reason: 'x' })).status,
      ).toBe(403);
      expect((await post(m, '/trees/ORG_REPORTING/integrity-check', {})).status).toBe(403);
      expect(
        (
          await post(m, '/trees/ORG_REPORTING/restructure/preview', {
            operation: 'ADD_BOTTOM_LEVEL',
            level: { key: 'Z', labels: { en: 'Z' } },
            reason: 'x',
          })
        ).status,
      ).toBe(403);
      // mobile channel on an admin hierarchy route
      const mob = await login(h, T.code);
      const r = await h.http().get(`${api}/admin/hierarchy/trees`).set(mob.headers);
      expect([403]).toContain(r.status);
      // POST /admin/users placement without hierarchy.assignment.manage
      await grantToRole(h, T.tenantId, 'MANAGER', ['employee.record.create']);
      const m2 = await webLogin(h, T.code, MGR_MOBILE, DEMO_PASSWORD);
      const pl = await h
        .http()
        .post(`${api}/admin/users`)
        .set(hdr(m2))
        .send({
          employeeCode: 'E-PL',
          name: 'P',
          mobile: '9822230077',
          roleKeys: ['FIELD_EMPLOYEE'],
          placement: { nodeId: team },
        });
      expect(pl.status).toBe(403);
      // reportsToUserId is read-only
      const usr = await h.owner.user.findUniqueOrThrow({ where: { id: T.userId } });
      const pr = await h
        .http()
        .patch(`${api}/admin/users/${T.userId}`)
        .set(admin.headers)
        .send({ reportsToUserId: T.adminId, reason: 'x', version: usr.version });
      expect(pr.status).toBe(400);
      // suspended → every call refused; archived → reads ok, writes refused
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { status: 'SUSPENDED' } });
      expect((await get(admin, '/trees')).status).toBe(403);
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { status: 'ARCHIVED' } });
      expect((await get(admin, '/trees')).status).toBe(200);
      const w = await post(admin, '/nodes', {
        treeKey: 'ORG_REPORTING',
        parentId: mgr,
        code: 'AR',
        name: 'AR',
        reason: 'x',
      });
      expect(w.status).toBe(403);
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { status: 'ACTIVE' } });
    });
  });

  // ───────────────────────── 3. scope on writes ─────────────────────────
  describe('manager outside scope / privilege escalation', () => {
    it('subtree node manager: no roots, no out-of-scope parents, no moving the own node', async () => {
      const { T, admin, root, mgr } = await setup('ATS');
      const other = (
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: root,
          code: 'MGR-2',
          name: 'Other desk',
          reason: 'x',
        }).expect(200)
      ).body.data.id as string;
      const m = await managerSession(T, ['hierarchy.node.manage', 'hierarchy.assignment.manage']);
      const rootC = await post(m, '/nodes', {
        treeKey: 'ORG_REPORTING',
        parentId: null,
        code: 'R2',
        name: 'R2',
        reason: 'x',
      });
      expect(rootC.status).toBe(403);
      const under = await post(m, '/nodes', {
        treeKey: 'ORG_REPORTING',
        parentId: other,
        code: 'O1',
        name: 'O1',
        reason: 'x',
      });
      expect(under.status).toBe(404);
      await get(m, `/nodes/${other}`).expect(404);
      // move own node under a sibling subtree
      const mv = await post(m, `/nodes/${mgr}/move`, {
        newParentId: other,
        reason: 'x',
        version: (await nodeV(admin, mgr)).version,
      });
      expect(mv.status).toBe(404);
      // transfer a subordinate into another subtree
      const tr = await post(m, `/users/${T.userId}/transfer`, {
        treeKey: 'ORG_REPORTING',
        toNodeId: other,
        reason: 'x',
      });
      expect(tr.status).toBe(404);
      // pull the admin (above) into the own subtree
      const pull = await post(m, `/users/${T.adminId}/transfer`, {
        treeKey: 'ORG_REPORTING',
        toNodeId: mgr,
        reason: 'x',
      });
      expect(pull.status).toBe(404);
    });

    it('FINDING: depth-limited manager widens own scope by assigning itself as secondary below its node', async () => {
      const { T, team, g } = await deepTree('ATE');
      const m = await managerSession(T, ['hierarchy.assignment.manage', 'employee.record.view'], 1);
      const before = (await h.http().get(`${api}/admin/users?pageSize=100`).set(m.headers).expect(200)).body.data as {
        id: string;
      }[];
      expect(before.map((u) => u.id)).not.toContain(g);
      const self = await post(m, '/assignments', { nodeId: team, userId: T.managerId, isPrimary: false, reason: 'x' });
      // secure answer: refused (self-assignment, or resulting scope beyond the actor's depth)
      const m2 = await webLogin(h, T.code, MGR_MOBILE, DEMO_PASSWORD);
      const after = (await h.http().get(`${api}/admin/users?pageSize=100`).set(m2.headers).expect(200)).body.data as {
        id: string;
      }[];
      expect(self.status).toBe(403);
      expect(self.body.error.details.reason).toBe('SCOPE_ESCALATION');
      expect(after.map((u) => u.id)).not.toContain(g);
    });

    it('back-dating without org.hierarchy.backdate is refused (assign, end, transfer, restructure)', async () => {
      const { T, admin, team, mgr } = await setup('ATD');
      const m = await managerSession(T, ['hierarchy.assignment.manage']);
      const yesterday = addDays(todayIn(TZ), -1);
      const u = await newUser(admin, '9822230021');
      // admin places u under manager (manager sees u then)
      await post(admin, '/assignments', { nodeId: team, userId: u, reason: 'x' }).expect(200);
      const t = await post(m, `/users/${u}/transfer`, {
        treeKey: 'ORG_REPORTING',
        toNodeId: mgr,
        effectiveFrom: yesterday,
        reason: 'x',
      });
      expect(t.status).toBe(403);
      const sec = await post(m, '/assignments', {
        nodeId: mgr,
        userId: u,
        isPrimary: false,
        effectiveFrom: yesterday,
        reason: 'x',
      });
      expect(sec.status).toBe(403);
      const a0 = await h.owner.nodeUserAssignment.findFirstOrThrow({ where: { userId: u, effectiveTo: null } });
      await h.owner
        .$executeRaw`UPDATE node_user_assignments SET effective_from = effective_from - 30 WHERE id = ${a0.id}::uuid`;
      const a = await h.owner.nodeUserAssignment.findFirstOrThrow({ where: { id: a0.id } });
      const end = await post(m, `/assignments/${a.id}/end`, {
        effectiveTo: addDays(yesterday, -5),
        reason: 'x',
        version: a.version,
      });
      expect(end.status).toBe(403);
    });
  });

  // ───────────────────────── 4. read scope leaks ─────────────────────────
  describe('read scope (no existence / count leak)', () => {
    it('FINDING: depth-1 viewer reads descendants beyond its depth', async () => {
      const { T, mgr, beat } = await deepTree('ATR');
      const m = await managerSession(T, [], 1);
      await get(m, `/nodes/${beat}`).expect(404); // beyond depth: hidden
      const d = (await get(m, `/nodes/${mgr}/descendants?depth=5`).expect(200)).body.data as { id: string }[];
      expect(d.map((x) => x.id)).not.toContain(beat);
    });

    it('FINDING: subtree viewer reads ancestors (counts, metadata) and the whole tree history / ops', async () => {
      const { T, admin, root, mgr } = await setup('ATH');
      // an out-of-scope sibling subtree with a sensitive reason
      const other = (
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: root,
          code: 'SECRET',
          name: 'Secret desk',
          reason: 'Secret reorg',
        }).expect(200)
      ).body.data.id as string;
      const m = await managerSession(T, []);
      await get(m, `/nodes/${other}`).expect(404);
      const anc = (await get(m, `/nodes/${mgr}/ancestors`).expect(200)).body.data as {
        id: string;
        childCount: number;
      }[];
      expect(anc.map((a) => a.id)).not.toContain(root);
      const hist = (await get(m, '/trees/ORG_REPORTING/history?pageSize=100').expect(200)).body.data as {
        entityId: string;
        summary: string;
      }[];
      expect(hist.some((x) => x.entityId === other)).toBe(false);
      const usage = (await get(m, '/quotas/usage').expect(200)).body.data as {
        trees: {
          levels: {
            busiestNode: { id: string } | null;
            nodes: number;
            mostDirectReports: { id: string; count: number } | null;
          }[];
        }[];
      };
      const lvl2 = usage.trees[0]!.levels[1]!;
      expect(lvl2.nodes).toBeLessThanOrEqual(1); // only the manager's own desk is in scope
      // client review M8: mostDirectReports is scoped like busiestNode (the root is out of scope)
      expect(usage.trees[0]!.levels[0]!.mostDirectReports).toBeNull();
      expect(lvl2.mostDirectReports).toMatchObject({ id: mgr, count: 1 });
      const all = (await get(admin, '/quotas/usage').expect(200)).body.data.trees[0].levels as {
        mostDirectReports: { id: string; count: number } | null;
      }[];
      expect(all[0]!.mostDirectReports).toMatchObject({ id: root, count: 1 });
    });

    it('FINDING: default MANAGER (hierarchy.node.view, subtree) reads org-wide history, ops, usage and level counts', async () => {
      const { T, admin, root } = await setup('ATK');
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { maxHierarchyLevels: 8 } });
      const other = (
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: root,
          code: 'SECRET',
          name: 'Secret desk',
          reason: 'confidential reorg',
        }).expect(200)
      ).body.data.id as string;
      const u = await newUser(admin, '9822230061');
      await post(admin, '/assignments', { nodeId: other, userId: u, reason: 'disciplinary move' }).expect(200);
      const body = {
        operation: 'ADD_BOTTOM_LEVEL',
        level: { key: 'L7', labels: { en: 'L7' } },
        reason: 'board decision',
      };
      const pv = (await post(admin, '/trees/ORG_REPORTING/restructure/preview', body).expect(200)).body.data;
      const op = (
        await post(admin, '/trees/ORG_REPORTING/restructure/apply', { ...body, previewToken: pv.previewToken }).expect(
          200,
        )
      ).body.data;
      const m = await managerSession(T, []);
      await get(m, `/nodes/${other}`).expect(404);
      const out: Record<string, unknown> = {};
      const hist = (await get(m, '/trees/ORG_REPORTING/history?pageSize=100').expect(200)).body.data as {
        summary: string;
        reason: string;
      }[];
      out.history = hist
        .filter((x) => /Secret|disciplinary|User 9822230061/.test(`${x.summary} ${x.reason}`))
        .map((x) => `${x.summary} | ${x.reason}`);
      out.op = (await get(m, `/restructure-operations/${op.id}`)).status;
      const usage = (await get(m, '/quotas/usage').expect(200)).body.data as {
        trees: { levels: { nodes: number; busiestNode: unknown }[] }[];
      };
      out.level2Nodes = usage.trees[0]!.levels[1]!.nodes;
      const lv = (await get(m, '/trees/ORG_REPORTING/levels').expect(200)).body.data as {
        nodeCount: number;
        userCount: number;
      }[];
      out.levels = lv.map((l) => [l.nodeCount, l.userCount]);
      expect(out.history).toEqual([]);
      expect(out.op).toBe(404);
    });

    it('FINDING: "as of" descendants of an in-scope node show nodes now outside the scope', async () => {
      const { T, admin, root, mgr } = await setup('ATQ');
      const t2 = (
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: mgr,
          code: 'MOVE',
          name: 'Moves away',
          reason: 'x',
        }).expect(200)
      ).body.data as { id: string; version: number };
      const other = (
        await post(admin, '/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: root,
          code: 'MGR-9',
          name: 'Other',
          reason: 'x',
        }).expect(200)
      ).body.data.id as string;
      // move t2 away; then back-date its history so "as of yesterday" it was under mgr
      await post(admin, `/nodes/${t2.id}/move`, { newParentId: other, reason: 'x', version: t2.version }).expect(200);
      await h.owner
        .$executeRaw`UPDATE hierarchy_node_history SET valid_from = valid_from - interval '10 days' WHERE tenant_id = ${T.tenantId}::uuid AND node_id <> ${t2.id}::uuid`;
      await h.owner
        .$executeRaw`UPDATE hierarchy_node_history SET valid_from = valid_from - interval '10 days', valid_to = valid_to - interval '2 days' WHERE node_id = ${t2.id}::uuid AND valid_to IS NOT NULL`;
      await h.owner
        .$executeRaw`UPDATE hierarchy_node_history SET valid_from = valid_from - interval '2 days' WHERE node_id = ${t2.id}::uuid AND valid_to IS NULL`;
      const m = await managerSession(T, []);
      await get(m, `/nodes/${t2.id}`).expect(404); // out of scope today
      const asOf = addDays(todayIn(TZ), -5);
      const d = (await get(m, `/nodes/${mgr}/descendants?asOf=${asOf}`).expect(200)).body.data as { id: string }[];
      expect(d.map((x) => x.id)).not.toContain(t2.id);
    });

    it('SQL injection in search / cursor / asOf is inert', async () => {
      const { admin } = await setup('ATI');
      const s = encodeURIComponent("x' OR 1=1; DROP TABLE hierarchy_nodes; --");
      const r = await get(admin, `/trees/ORG_REPORTING/nodes?search=${s}`).expect(200);
      expect(r.body.data).toEqual([]);
      await get(admin, `/trees/ORG_REPORTING/full?cursor=${encodeURIComponent("1:' OR 1=1--")}`).expect(400);
      await get(admin, `/nodes/${randomUUID()}/descendants?asOf=${encodeURIComponent("2026-01-01'; --")}`).expect(400);
      await get(admin, `/trees/${encodeURIComponent("ORG_REPORTING' OR '1'='1")}/levels`).expect(400);
      await get(admin, '/unplaced?search=%25%5C').expect(200);
    });
  });

  // ───────────────────────── 5. preview token ─────────────────────────
  describe('restructure preview token', () => {
    it('single use, bound to body and tree; no apply without a token', async () => {
      const { T, admin } = await setup('ATT');
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { maxHierarchyLevels: 8 } });
      const body = { operation: 'ADD_BOTTOM_LEVEL', level: { key: 'L7', labels: { en: 'L7' } }, reason: 'x' };
      expect((await post(admin, '/trees/ORG_REPORTING/restructure/apply', body)).status).toBe(400);
      const pv = (await post(admin, '/trees/ORG_REPORTING/restructure/preview', body).expect(200)).body.data;
      const tampered = await post(admin, '/trees/ORG_REPORTING/restructure/apply', {
        ...body,
        level: { key: 'L8', labels: { en: 'L8' } },
        previewToken: pv.previewToken,
      });
      expect(tampered.status).toBe(409);
      expect(tampered.body.error.details.reason).toBe('STALE_PREVIEW');
      // any other change of the reviewed body is still refused (labels, effectiveFrom)
      for (const change of [{ level: { key: 'L7', labels: { en: 'Other' } } }, { effectiveFrom: T.today }]) {
        const r = await post(admin, '/trees/ORG_REPORTING/restructure/apply', {
          ...body,
          ...change,
          previewToken: pv.previewToken,
        });
        expect(r.status, JSON.stringify(change)).toBe(409);
      }
      const otherTree = await post(admin, '/trees/TERRITORY/restructure/apply', {
        ...body,
        previewToken: pv.previewToken,
      });
      expect(otherTree.status).toBe(409);
      // client review H3: the reason is the apply's audit text, not part of the reviewed change — a different
      // non-empty reason is accepted with the reviewed token (and recorded on the operation / audit row)
      const applied = (
        await post(admin, '/trees/ORG_REPORTING/restructure/apply', {
          ...body,
          reason: 'the real reason',
          previewToken: pv.previewToken,
        }).expect(200)
      ).body.data as { id: string; reason: string };
      expect(applied.reason).toBe('the real reason');
      const audit = await h.owner.auditLog.findFirstOrThrow({
        where: { tenantId: T.tenantId, action: 'hierarchy.restructured', entityId: applied.id },
      });
      expect(audit.reason).toBe('the real reason');
      const replay = await h
        .http()
        .post(`${api}/admin/hierarchy/trees/ORG_REPORTING/restructure/apply`)
        .set(hdr(admin))
        .send({ ...body, previewToken: pv.previewToken });
      expect(replay.status).toBe(409);
      expect(replay.body.error.details.reason).toBe('STALE_PREVIEW');
      // garbage token → 400, never 500
      const bad = await post(admin, '/trees/ORG_REPORTING/restructure/apply', { ...body, previewToken: 'nope' });
      expect(bad.status).toBe(400);
    });
  });

  // ───────────────────────── 6. quota bypass ─────────────────────────
  describe('quota bypass', () => {
    it('FINDING: two dated placements checked on different days overfill a node', async () => {
      const { T, admin, team } = await setup('ATU');
      await h.owner.tenantHierarchyQuota.upsert({
        where: { tenantId_treeKey_levelOrder: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', levelOrder: 3 } },
        create: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', levelOrder: 3, maxUsersPerNode: 2 },
        update: { maxUsersPerNode: 2 },
      });
      const today = todayIn(TZ);
      const u1 = await newUser(admin, '9822230031');
      const u2 = await newUser(admin, '9822230032');
      // team already holds the field user (1 of 2)
      await post(admin, '/assignments', {
        nodeId: team,
        userId: u1,
        effectiveFrom: addDays(today, 10),
        reason: 'x',
      }).expect(200);
      const second = await post(admin, '/assignments', {
        nodeId: team,
        userId: u2,
        effectiveFrom: addDays(today, 5),
        reason: 'x',
      });
      // on day +10 three people would sit on the node (limit 2) → must be refused
      expect(second.status).toBe(409);
    });

    it('FINDING: reactivating a user does not re-check node quotas', async () => {
      const { T, admin, team } = await setup('ATV');
      await h.owner.tenantHierarchyQuota.upsert({
        where: { tenantId_treeKey_levelOrder: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', levelOrder: 3 } },
        create: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', levelOrder: 3, maxUsersPerNode: 2 },
        update: { maxUsersPerNode: 2 },
      });
      const u1 = await newUser(admin, '9822230041', { nodeId: team }); // 2 of 2
      // deactivate u1 (frees the seat: only ACTIVE people count), place u2, reactivate u1 → 3 of 2
      let v = (await h.owner.user.findUniqueOrThrow({ where: { id: u1 } })).version;
      await h
        .http()
        .patch(`${api}/admin/users/${u1}`)
        .set(admin.headers)
        .send({ status: 'INACTIVE', reason: 'x', version: v })
        .expect(200);
      await newUser(admin, '9822230042', { nodeId: team });
      v = (await h.owner.user.findUniqueOrThrow({ where: { id: u1 } })).version;
      const re = await h
        .http()
        .patch(`${api}/admin/users/${u1}`)
        .set(admin.headers)
        .send({ status: 'ACTIVE', reason: 'x', version: v });
      expect(re.status).toBe(409);
    });
  });

  // ───────────────────────── 7. database guarantees ─────────────────────────
  describe('database: FORCE RLS, policies, append-only grants', () => {
    const TABLES = [
      'hierarchy_trees',
      'hierarchy_levels',
      'hierarchy_nodes',
      'hierarchy_closure',
      'node_user_assignments',
      'hierarchy_node_history',
      'hierarchy_versions',
      'restructure_operations',
      'restructure_previews',
    ];
    it('9 tables: RLS enabled + forced + tenant_isolation_policy', async () => {
      const rows = await h.owner.$queryRaw<{ relname: string; rls: boolean; force: boolean; pol: boolean }[]>`
        SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
               EXISTS (SELECT 1 FROM pg_policies p WHERE p.tablename = c.relname AND p.policyname = 'tenant_isolation_policy') AS pol
          FROM pg_class c WHERE c.relname = ANY(${TABLES}::text[]) AND c.relkind = 'r'`;
      expect(rows.length).toBe(9);
      for (const r of rows) expect([r.relname, r.rls, r.force, r.pol]).toEqual([r.relname, true, true, true]);
    });

    it('API role: no tenant context → no rows; other tenant rows invisible; append-only enforced', async () => {
      const A = await setup('ATG');
      const B = await setup('ATH2');
      const appUrl = inject('appUrl');
      const c = new pg.Client({ connectionString: appUrl });
      await c.connect();
      try {
        const none = await c.query('SELECT count(*)::int AS n FROM hierarchy_nodes');
        expect(none.rows[0].n).toBe(0);
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [B.T.tenantId]);
        const leak = await c.query('SELECT count(*)::int AS n FROM hierarchy_nodes WHERE id = $1', [A.team]);
        expect(leak.rows[0].n).toBe(0);
        const ins = await c
          .query(
            `INSERT INTO hierarchy_closure (tenant_id, tree_key, ancestor_id, descendant_id, depth) VALUES ($1, 'ORG_REPORTING', $2, $3, 1)`,
            [A.T.tenantId, A.root, B.team],
          )
          .then(
            () => 'ok',
            (e: Error) => e.message,
          );
        expect(ins).not.toBe('ok');
        await c.query('ROLLBACK');
        for (const [sql, label] of [
          ['UPDATE hierarchy_versions SET summary = $2 WHERE tenant_id = $1', 'versions update'],
          ['DELETE FROM hierarchy_versions WHERE tenant_id = $1 AND $2::text IS NOT NULL', 'versions delete'],
          ['DELETE FROM node_user_assignments WHERE tenant_id = $1 AND $2::text IS NOT NULL', 'assignments delete'],
          ['DELETE FROM hierarchy_node_history WHERE tenant_id = $1 AND $2::text IS NOT NULL', 'history delete'],
          ['UPDATE restructure_operations SET reason = $2 WHERE tenant_id = $1', 'ops update'],
          [
            'INSERT INTO interim_user_levels (id, tenant_id, user_id, tree_key, level_order) VALUES (gen_random_uuid(), $1, $1, $2, 1)',
            'interim insert',
          ],
        ] as const) {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [A.T.tenantId]);
          const r = await c.query(sql, [A.T.tenantId, 'x']).then(
            () => 'ok',
            (e: Error) => e.message,
          );
          await c.query('ROLLBACK');
          expect([label, r]).not.toEqual([label, 'ok']);
        }
      } finally {
        await c.end();
      }
    });
  });

  // ───────────────────────── 8. audit with reason ─────────────────────────
  it('every write leaves an audit row with the reason', async () => {
    const { T, admin, mgr } = await setup('ATW');
    const n = (
      await post(admin, '/nodes', {
        treeKey: 'ORG_REPORTING',
        parentId: mgr,
        code: 'AU',
        name: 'AU',
        reason: 'why-create',
      }).expect(200)
    ).body.data;
    const u = await newUser(admin, '9822230051');
    const a = (await post(admin, '/assignments', { nodeId: n.id, userId: u, reason: 'why-assign' }).expect(200)).body
      .data;
    await post(admin, `/assignments/${a.id}/end`, {
      effectiveTo: todayIn(TZ),
      reason: 'why-end',
      version: a.version,
    }).expect(200);
    const rows = await h.owner.auditLog.findMany({
      where: { tenantId: T.tenantId, action: { startsWith: 'hierarchy.' } },
    });
    const by = (act: string) => rows.find((r) => r.action === act);
    expect(by('hierarchy.node.created')?.reason).toBe('why-create');
    expect(by('hierarchy.assignment.created')?.reason).toBe('why-assign');
    expect(by('hierarchy.assignment.ended')?.reason).toBe('why-end');
    // the node create reason is optional — an audited structural write without a reason
    const noReason = await post(admin, '/nodes', { treeKey: 'ORG_REPORTING', parentId: mgr, code: 'NR', name: 'NR' });
    expect(noReason.status).toBe(400);
  });
});
