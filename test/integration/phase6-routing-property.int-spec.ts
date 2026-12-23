import { randomUUID } from 'node:crypto';
import { ApprovalRoutingService } from '../../src/approvals/approval-routing.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { req } from '../support/approvals.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

const TREE = 'ORG_REPORTING';
const ACT = 'approval.request.act';

/** Small deterministic PRNG (mulberry32): the failing seed is printed with the counterexample. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Approval routing vs a reference implementation (review 2026-12-16): random people with random roles on random
 * nodes of the 5-level demo reporting tree; for random requesters and LEVELS_UP depths the resolved approvers equal a
 * straightforward walk up the parent links: the nearest level ≥ depth with an ACTIVE holder of approval.request.act
 * whose scope covers the requester (ORG, or a subtree scope — every ancestor's subtree holds the requester), the
 * requester excluded; nobody → the fallback role holders (ORG_ADMIN).
 */
describeDb('Phase 6 — approval routing matches a reference on random trees', () => {
  let h: Harness;
  afterAll(async () => h?.close());

  it('LEVELS_UP resolution equals the reference walk (3 random populations × 12 requests)', async () => {
    h = await createHarness();
    const T = await seedTestTenant(h, 'RTP', { hierarchy: 'demo' });
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    await h.owner.role.create({
      data: {
        id: randomUUID(),
        tenantId: T.tenantId,
        key: 'OWN_APPROVER',
        name: 'Own-scope approver',
        permissionKeys: [ACT],
        status: 'ACTIVE',
        dataScope: 'OWN',
        calculatedChannel: 'WEB',
        confirmedChannel: 'WEB',
      },
    });
    await h.owner.tenant.update({ where: { id: T.tenantId }, data: { authzVersion: { increment: 1 } } });
    const nodes = Object.values<string>(T.nodeIds[TREE]!);
    const routing = h.app.get(ApprovalRoutingService);
    const prisma = h.app.get(PrismaService);
    const roleChoices = [
      ['MANAGER'],
      ['FIELD_EMPLOYEE'],
      ['OWN_APPROVER'],
      ['MANAGER', 'FIELD_EMPLOYEE'],
      ['ORG_ADMIN'],
    ];

    const seen: string[] = [];
    for (const seed of [11, 23, 47]) {
      const rand = rng(seed);
      const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
      const people: string[] = [];
      for (let i = 0; i < 4; i++) {
        const r = await req(h, 'post', '/admin/users', admin, {
          employeeCode: `RP${seed}-${i}-${randomUUID().slice(0, 4)}`,
          name: `Random ${seed}.${i}`,
          mobile: `9${String(Math.floor(rand() * 1e9)).padStart(9, '0')}`,
          roleKeys: pick(roleChoices),
          placement: { nodeId: pick(nodes) },
        });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        people.push(r.body.data.id as string);
      }
      // Some people leave (INACTIVE stays on the node but never decides).
      if (rand() < 0.7) {
        await h.owner.user.update({ where: { id: pick(people) }, data: { status: 'INACTIVE' } });
      }

      // Reference data, read straight from the tables. Placements valid on the organization day (the routing reads
      // hierarchy_today(); CURRENT_DATE is the UTC day of the session, a day behind from 00:00 to 05:30 IST).
      const parent = new Map(
        (
          await h.owner.hierarchyNode.findMany({
            where: { tenantId: T.tenantId, treeKey: TREE, deletedAt: null },
            select: { id: true, parentId: true },
          })
        ).map((n) => [n.id, n.parentId]),
      );
      const assignments = await h.owner.$queryRaw<{ user_id: string; node_id: string; is_primary: boolean }[]>`
        SELECT user_id::text, node_id::text, is_primary FROM node_user_assignments
         WHERE tenant_id = ${T.tenantId}::uuid AND tree_key = ${TREE} AND effective_from <= ${T.today}::date
           AND (effective_to IS NULL OR effective_to >= ${T.today}::date)`;
      const grants = await h.owner.$queryRaw<{ user_id: string; status: string; scope: string; keys: string[] }[]>`
        SELECT u.id::text AS user_id, u.status::text AS status, r.data_scope::text AS scope, r.permission_keys AS keys
          FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
         WHERE u.tenant_id = ${T.tenantId}::uuid AND r.deleted_at IS NULL AND r.status = 'ACTIVE'`;
      const orgAdmins = new Set(
        (
          await h.owner.$queryRaw<{ id: string }[]>`
            SELECT DISTINCT ur.user_id::text AS id FROM user_roles ur JOIN roles r ON r.id = ur.role_id
             WHERE r.tenant_id = ${T.tenantId}::uuid AND r.key = 'ORG_ADMIN'`
        ).map((r) => r.id),
      );
      const decides = (u: string) =>
        grants.some((g) => g.user_id === u && g.status === 'ACTIVE' && g.keys.includes(ACT) && g.scope !== 'OWN');
      const primary = (u: string) => assignments.find((a) => a.user_id === u && a.is_primary)?.node_id ?? null;
      const reference = (requester: string, levels: number): string[] => {
        let node = primary(requester);
        for (let d = 0; node && d < levels; d++) node = parent.get(node) ?? null;
        while (node) {
          const here = [
            ...new Set(assignments.filter((a) => a.node_id === node && a.user_id !== requester).map((a) => a.user_id)),
          ].filter(decides);
          if (here.length) return here.sort();
          node = parent.get(node) ?? null;
        }
        return [...orgAdmins].filter((u) => u !== requester && decides(u)).sort();
      };

      const requesters = [...people, T.userId, T.managerId].filter((u) => primary(u));
      for (let q = 0; q < 12; q++) {
        const requester = pick(requesters);
        const levels = 1 + Math.floor(rand() * 3);
        const node = primary(requester)!;
        const got = await prisma.withTenant(T.tenantId, (tx) =>
          routing.resolveStep(
            tx,
            { treeKey: TREE, selfApproval: 'FORBIDDEN' },
            { route: { type: 'LEVELS_UP', levels } } as never,
            requester,
            { id: node, name: '' },
            { ownerUserId: requester, nodeId: null, nodeTreeKey: null },
          ),
        );
        seen.push(got.map((r) => `${r.via}:${r.reason.code}`).join(','));
        expect(
          got.map((r) => r.userId).sort(),
          `seed ${seed} query ${q}: requester ${requester} on ${node}, LEVELS_UP ${levels}`,
        ).toEqual(reference(requester, levels));
      }
    }
    // the populations exercise both branches: a hierarchy level found, and the fallback holders
    expect(seen.some((x) => x.startsWith('ROUTE'))).toBe(true);
    expect(seen.some((x) => x.startsWith('FALLBACK'))).toBe(true);
  });
});
