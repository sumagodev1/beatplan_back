import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import {
  closureCheck,
  closureInsertNode,
  closureMoveSubtree,
  closureRemoveNode,
} from '../../src/hierarchy/hierarchy-sql.js';
import { createPrismaClient, type Tx, withTenantTx } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  platformLogin,
  runJobAndWait,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

const api = '/api/v1';

/** Operations on a forest; indices are resolved against the live nodes at the time they run. */
type Op =
  | { kind: 'add'; parent: number | null }
  | { kind: 'move'; node: number; parent: number | null }
  | { kind: 'remove'; node: number };
const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({ kind: fc.constant('add' as const), parent: fc.option(fc.nat(60), { nil: null }) }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('move' as const),
      node: fc.nat(60),
      parent: fc.option(fc.nat(60), { nil: null }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('remove' as const), node: fc.nat(60) }) },
);

class Rollback extends Error {}

describeDb('Phase 5 — closure table properties (fast-check), integrity repair, nightly job', () => {
  let h: Harness;
  let app: PrismaClient;
  beforeAll(async () => {
    h = await createHarness();
    app = createPrismaClient(h.appUrl);
  });
  afterAll(async () => {
    await app.$disconnect();
    await h.close();
  });

  it('any sequence of add / move / remove keeps the closure equal to the transitive closure of the parent links', async () => {
    const T = await seedTestTenant(h, 'P5P');
    const level = await h.owner.hierarchyLevel.findFirstOrThrow({
      where: { tenantId: T.tenantId, treeKey: 'TERRITORY', key: 'CITY' },
    });
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 40 }), async (ops) => {
        // Every run in its own tenant transaction, rolled back at the end (the seeded tree stays as it was).
        await withTenantTx(
          app,
          T.tenantId,
          async (tx: Tx) => {
            const parent = new Map<string, string | null>();
            const live = () => [...parent.keys()];
            const isAncestor = (a: string, d: string) => {
              for (let x: string | null = d; x; x = parent.get(x) ?? null) if (x === a) return true;
              return false;
            };
            for (const op of ops) {
              const nodes = live();
              const pick = (i: number | null) => (i === null || !nodes.length ? null : nodes[i % nodes.length]!);
              if (op.kind === 'add') {
                const id = randomUUID();
                const p = pick(op.parent);
                await tx.$executeRaw`INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, parent_id, code, name, updated_at)
                VALUES (${id}::uuid, ${T.tenantId}::uuid, 'TERRITORY', ${level.id}::uuid, ${p}::uuid, ${id}, 'n', now())`;
                await closureInsertNode(tx, T.tenantId, 'TERRITORY', id, p);
                parent.set(id, p);
              } else if (op.kind === 'move') {
                const n = pick(op.node);
                const p = pick(op.parent);
                if (!n || (p && isAncestor(n, p)) || parent.get(n) === p) continue; // the API refuses cycles
                await tx.$executeRaw`UPDATE hierarchy_nodes SET parent_id = ${p}::uuid WHERE id = ${n}::uuid`;
                await closureMoveSubtree(tx, T.tenantId, 'TERRITORY', n, p);
                parent.set(n, p);
              } else {
                const n = pick(op.node);
                if (!n || nodes.some((x) => parent.get(x) === n)) continue; // only leaves are deleted
                await tx.$executeRaw`UPDATE hierarchy_nodes SET deleted_at = now() WHERE id = ${n}::uuid`;
                await closureRemoveNode(tx, T.tenantId, 'TERRITORY', n);
                parent.delete(n);
              }
            }
            // 1) SQL integrity check over the whole tree (seeded nodes included)
            const c = await closureCheck(tx, 'TERRITORY');
            expect({ missing: c.missingRows, extra: c.extraRows, depth: c.wrongDepth }).toEqual({
              missing: 0,
              extra: 0,
              depth: 0,
            });
            // 2) independent model: our nodes' closure rows == ancestors walked in TypeScript
            const ids = live();
            const rows = ids.length
              ? await tx.$queryRaw<{ a: string; d: string; depth: number }[]>`
                SELECT ancestor_id::text AS a, descendant_id::text AS d, depth FROM hierarchy_closure
                 WHERE descendant_id = ANY(${ids}::uuid[])`
              : [];
            const expected: string[] = [];
            for (const d of ids) {
              let depth = 0;
              for (let x: string | null = d; x; x = parent.get(x) ?? null) expected.push(`${x}>${d}:${depth++}`);
            }
            expect(rows.map((r) => `${r.a}>${r.d}:${r.depth}`).sort()).toEqual(expected.sort());
            throw new Rollback();
          },
          { timeoutMs: 60_000 },
        ).catch((e: unknown) => {
          if (!(e instanceof Rollback)) throw e;
        });
      }),
      { numRuns: 40, seed: 20261215 },
    );
  }, 300_000);

  it('integrity check finds a broken closure; repair (reason) and the nightly job rebuild it in SQL, audited', async () => {
    const T = await seedTestTenant(h, 'P5I');
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const check = (body: object) =>
      h.http().post(`${api}/admin/hierarchy/trees/ORG_REPORTING/integrity-check`).set(admin.headers).send(body);
    const team = T.nodeIds.ORG_REPORTING!.team!;
    await h.owner.$executeRaw`DELETE FROM hierarchy_closure WHERE descendant_id = ${team}::uuid AND depth = 2`;
    const broken = (await check({}).expect(200)).body.data;
    expect(broken).toMatchObject({ ok: false, missingRows: 1, repaired: false });
    expect((await check({ repair: true })).status).toBe(400); // repair needs a reason
    const fixed = (await check({ repair: true, reason: 'support ticket 42' }).expect(200)).body.data;
    expect(fixed).toMatchObject({ ok: true, missingRows: 0, repaired: true });
    expect(
      await h.owner.auditLog.count({
        where: { tenantId: T.tenantId, action: 'hierarchy.closure.rebuilt', reason: 'support ticket 42' },
      }),
    ).toBe(1);
    // nightly job: same repair without a person (actor null)
    await h.owner.$executeRaw`INSERT INTO hierarchy_closure (tenant_id, tree_key, ancestor_id, descendant_id, depth)
      VALUES (${T.tenantId}::uuid, 'ORG_REPORTING', ${team}::uuid, ${T.nodeIds.ORG_REPORTING!.root!}::uuid, 5)`;
    expect((await check({}).expect(200)).body.data).toMatchObject({ ok: false, extraRows: 1 });
    const sa = await platformLogin(h);
    const run = await runJobAndWait(h, sa.headers, 'hierarchy.maintenance', {
      tenantId: T.tenantId,
      reason: 'Integration test run',
    });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    expect(run.body.data).toMatchObject({ status: 'SUCCEEDED' });
    expect(run.body.data.summary).toMatchObject({ failed: 0, rebuilt: 1 });
    expect((await check({}).expect(200)).body.data).toMatchObject({ ok: true });
    const auto = await h.owner.auditLog.findFirstOrThrow({
      where: { tenantId: T.tenantId, action: 'hierarchy.closure.rebuilt', actorUserId: null },
    });
    expect(auto.reason).toContain('Nightly');
  });
});
