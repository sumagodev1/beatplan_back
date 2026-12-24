import { inject } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addDays, todayIn } from '../../src/common/dates.js';
import { closureRebuildTree, restructureHistory } from '../../src/hierarchy/hierarchy-sql.js';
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
import { buildTree } from './hierarchy-build.js';

const api = '/api/v1';
const TREE = 'TERRITORY';

/**
 * Phase 11 B2 (PHASE11_CONTRACT §13.B2): the longest write transactions the closure history adds, on a 10 000-node
 * tree (Country → 10 States → 100 Regions → 1 000 Districts → 9 000 Beats). A restructure is one transaction (all or
 * nothing), and while it is open the mobile sync pull of every organization on the server only returns older rows; so
 * its duration is measured and capped here: the fill block (short by design), a restructure of the whole tree as of
 * today, one back-dated by 3 days (restates the structure from that day), and a level removal. The measured times are
 * printed and recorded in §13.B2.
 */
describeDb('Phase 11 B2 — 10k-node restructures and fill: transaction lengths', () => {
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

  it('fill blocks, today / back-dated restructure and level removal of a 10 000-node tree stay under their limits', async () => {
    const T = await seedTestTenant(h, 'PERF10K');
    await h.owner.tenant.update({ where: { id: T.tenantId }, data: { maxHierarchyLevels: 10 } });
    const built = await time('build10k', () => buildTree(h, app, T.tenantId, TREE, T.nodeIds.TERRITORY!.root!, 9));
    const nodes = await h.owner.hierarchyNode.count({ where: { tenantId: T.tenantId, treeKey: TREE } });
    expect(nodes).toBeGreaterThanOrEqual(10_000);
    times.fill10k = built.fill.ms;
    times.fillBlocks = built.fill.blocks;
    times.fillMaxBlock = built.fill.maxBlockMs;
    await h.owner.$executeRawUnsafe('ANALYZE');
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const post = (p: string, b: object) =>
      h
        .http()
        .post(`${api}/admin/hierarchy${p}`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send(b);
    const restructure = async (label: string, body: Record<string, unknown>) => {
      const pv = await post(`/trees/${TREE}/restructure/preview`, body).expect(200);
      const ap = await time(label, () =>
        post(`/trees/${TREE}/restructure/apply`, { ...body, previewToken: pv.body.data.previewToken }).expect(200),
      );
      expect(ap.body.data.status).toBe('APPLIED');
    };
    const groupOf = async (levelId: string) => {
      const rows = await h.owner.hierarchyNode.findMany({
        where: { tenantId: T.tenantId, levelId, deletedAt: null },
        select: { id: true, parentId: true },
      });
      const by = new Map<string, string[]>();
      for (const r of rows) by.set(r.parentId!, [...(by.get(r.parentId!) ?? []), r.id]);
      return [...by.values()];
    };
    // today: a cluster level above the 1 000 districts (100 new nodes, 1 000 moved, the depth of 9 000 beats changes)
    const today = todayIn('Asia/Kolkata');
    await restructure('insertLevelToday10k', {
      operation: 'INSERT_MIDDLE_LEVEL',
      aboveLevelId: built.city,
      level: { key: 'CLUSTER', labels: { en: 'Cluster' } },
      grouping: (await groupOf(built.district)).map((childNodeIds, i) => ({
        newNode: { code: `CL-${i + 1}`, name: `Cluster ${i + 1}` },
        childNodeIds,
      })),
      reason: 'perf today',
    });
    // back-dated 3 days: a zone level above the 100 regions; the structure is restated from that day
    await restructure('insertLevelBackDated10k', {
      operation: 'INSERT_MIDDLE_LEVEL',
      aboveLevelId: built.state,
      level: { key: 'ZONE', labels: { en: 'Zone' } },
      grouping: (await groupOf(built.city)).map((childNodeIds, i) => ({
        newNode: { code: `ZN-${i + 1}`, name: `Zone ${i + 1}` },
        childNodeIds,
      })),
      effectiveFrom: addDays(today, -3),
      reason: 'perf back-dated',
    });
    // the 9 000 beats removed (their people move up)
    await restructure('removeLevel9k', { operation: 'REMOVE_LEVEL', levelId: built.beat, reason: 'perf remove' });
    const check = await post(`/trees/${TREE}/integrity-check`, {}).expect(200);
    expect(check.body.data).toMatchObject({ ok: true });

    process.stderr.write(`\n[perf] Phase 11 B2, ${nodes}-node tree (ms): ${JSON.stringify(times)}\n`);
    // Ceilings measured on the shared dev Mac (load 10–20, §13.B2): a fill block stays short; a whole-tree restructure
    // of 10 000 nodes (one web request, one transaction, today or back-dated) stays under 15 s
    expect(built.fill.blocks).toBeGreaterThan(1);
    expect(times.fillMaxBlock).toBeLessThan(3_000);
    for (const k of ['insertLevelToday10k', 'insertLevelBackDated10k', 'removeLevel9k'])
      expect(times[k], k).toBeLessThan(15_000);
  });

  it('a 10 000-node tree with 400 days of history: back-dated restructures of 100 nodes keep the write short', async () => {
    // the B2 review's case: nodes born over the last 400 days (one change day each, parents first)
    const T = await seedTestTenant(h, 'PERF10H');
    const tid = T.tenantId;
    const level = await h.owner.hierarchyLevel.findFirstOrThrow({
      where: { tenantId: tid, treeKey: TREE, key: 'CITY' },
    });
    const root = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { tenantId: tid, treeKey: TREE, parentId: null },
    });
    const ids: string[][] = [[root.id]];
    for (const n of [10, 100, 1000, 8890]) {
      const up = ids.at(-1)!;
      const cur = Array.from({ length: n }, () => randomUUID());
      await h.owner.$executeRaw`
        INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, parent_id, code, name, updated_at)
        SELECT x.id, ${tid}::uuid, ${TREE}, ${level.id}::uuid, x.p, x.id::text, 'n', now()
          FROM unnest(${cur}::uuid[], ${cur.map((_, i) => up[i % up.length]!)}::uuid[]) x(id, p)`;
      ids.push(cur);
    }
    const all = ids.slice(1).flat();
    const age = all.map((_, i) => 400 - Math.floor((i / all.length) * 395));
    await h.owner
      .$executeRaw`DELETE FROM hierarchy_closure_history WHERE tenant_id = ${tid}::uuid AND tree_key = ${TREE}`;
    await h.owner.$executeRaw`
      INSERT INTO hierarchy_node_history (id, tenant_id, tree_key, node_id, parent_id, level_id, code, name, status, valid_from)
      SELECT gen_random_uuid(), n.tenant_id, n.tree_key, n.id, n.parent_id, n.level_id, n.code, n.name, n.status,
             now() - make_interval(days => x.a)
        FROM unnest(${all}::uuid[], ${age}::int[]) x(id, a) JOIN hierarchy_nodes n ON n.id = x.id`;
    await withTenantTx(app, tid, (tx) => closureRebuildTree(tx, tid, TREE, { history: false }), { timeoutMs: 300_000 });
    await h.owner
      .$executeRaw`INSERT INTO hierarchy_closure_history_fill (tenant_id, tree_key) VALUES (${tid}::uuid, ${TREE})
      ON CONFLICT (tenant_id, tree_key) DO UPDATE SET done_at = NULL, next_after = NULL, blocks = 0, rows = 0`;
    const { fillClosureHistory } = await import('../../scripts/closure-history-fill.mjs');
    const f = await time('fill400days', () => fillClosureHistory({ connectionString: inject('ownerUrl') }));
    times.fill400daysBlocks = f.blocks;
    times.fill400daysMaxBlock = f.maxBlockMs;
    const today = todayIn('Asia/Kolkata');
    // the closure history part of the write: plan (read-only) + structure history + closure history of the nodes below
    for (const back of [0, 30, 100, 390]) {
      const target = ids[1]![2 + (back % 3)]!;
      await time(`restructure100back${back}`, () =>
        withTenantTx(
          app,
          tid,
          async (tx) => {
            await tx.$executeRaw`UPDATE hierarchy_nodes SET parent_id = ${target}::uuid WHERE id = ANY(${ids[2]!}::uuid[])
                                   AND id <> ${target}::uuid`;
            await restructureHistory(tx, tid, TREE, ids[2]!, back ? addDays(today, -back) : null, { today });
          },
          { timeoutMs: 300_000 },
        ),
      );
    }
    process.stderr.write(`\n[perf] Phase 11 B2, 10k nodes, 400 days of history (ms): ${JSON.stringify(times)}\n`);
    // a back-dated restructure of 100 nodes does not grow with the days back (was 7 / 18 / 45 s for 30 / 100 / 390);
    // measured 2–7 s under load 10–35 including the live closure rebuild of the whole tree (~1 s, §13.B2)
    expect(f.maxBlockMs).toBeLessThan(3_000);
    for (const back of [0, 30, 100, 390]) expect(times[`restructure100back${back}`]).toBeLessThan(10_000);
  });
});
