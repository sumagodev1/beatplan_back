import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { addDays, todayIn, type IsoDay } from '../../src/common/dates.js';
import { Prisma, type PrismaClient } from '../../src/generated/prisma/client.js';
import {
  closureInsertNode,
  closureMoveSubtree,
  closureRemoveNode,
  historize,
  restructureHistory,
} from '../../src/hierarchy/hierarchy-sql.js';
import { createPrismaClient, type Tx, withTenantTx } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * Phase 11 B2 (PHASE11_CONTRACT §2.8, §11.2): the closure per day. The expected closure of a day is computed here in
 * TypeScript from the structure history (rows valid at the END of the day in the organization's time zone — the "as
 * of" rule), independently of the SQL that writes `hierarchy_closure_history`.
 */
const api = '/api/v1';
const TZ = 'Asia/Kolkata';
const IST_MS = 330 * 60_000;
/** End of `day` in Asia/Kolkata (no daylight saving): the instant the "as of" reads use. */
const endOf = (day: IsoDay) => new Date(Date.parse(`${addDays(day, 1)}T00:00:00Z`) - IST_MS);
const dayOf = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
type Db = Pick<Tx, '$queryRaw' | '$executeRaw'>;
type HistRow = { node_id: string; parent_id: string | null; valid_from: Date; valid_to: Date | null };
type ClosRow = { a: string; d: string; depth: number; valid_from: Date; valid_to: Date | null };

/** Closure of the structure valid at the end of `day`, from the structure history (self rows included). */
function expectedOn(hist: HistRow[], day: IsoDay): Set<string> {
  const at = endOf(day).getTime();
  const parent = new Map<string, string | null>();
  for (const h of hist)
    if (h.valid_from.getTime() < at && (h.valid_to === null || h.valid_to.getTime() >= at))
      parent.set(h.node_id, h.parent_id);
  const out = new Set<string>();
  for (const n of parent.keys()) {
    let depth = 0;
    for (let x: string | null = n; x && parent.has(x) && depth < 100; x = parent.get(x) ?? null)
      out.add(`${x}>${n}:${depth++}`);
  }
  return out;
}
/** Closure-history rows valid on `day` (valid_from <= day < valid_to; empty periods never). */
function historyOn(rows: ClosRow[], day: IsoDay): Set<string> {
  const out = new Set<string>();
  for (const r of rows) {
    const from = r.valid_from.toISOString().slice(0, 10);
    const to = r.valid_to?.toISOString().slice(0, 10) ?? null;
    if (from <= day && (to === null || to > day)) out.add(`${r.a}>${r.d}:${r.depth}`);
  }
  return out;
}
const diff = (a: Set<string>, b: Set<string>) => ({
  missing: [...a].filter((x) => !b.has(x)),
  extra: [...b].filter((x) => !a.has(x)),
});

async function load(db: Db, tree: string) {
  const hist = await db.$queryRaw<HistRow[]>`
    SELECT node_id::text, parent_id::text, valid_from, valid_to FROM hierarchy_node_history WHERE tree_key = ${tree}`;
  const clos = await db.$queryRaw<ClosRow[]>`
    SELECT ancestor_id::text AS a, descendant_id::text AS d, depth, valid_from, valid_to
      FROM hierarchy_closure_history WHERE tree_key = ${tree}`;
  const live = await db.$queryRaw<{ a: string; d: string; depth: number }[]>`
    SELECT ancestor_id::text AS a, descendant_id::text AS d, depth FROM hierarchy_closure WHERE tree_key = ${tree}`;
  return { hist, clos, live: new Set(live.map((r) => `${r.a}>${r.d}:${r.depth}`)) };
}

/** Every day of [from, to] plus the live closure today: closure history = "as of" structure. */
async function assertConsistent(db: Db, tree: string, from: IsoDay, to: IsoDay, label = '') {
  const { hist, clos, live } = await load(db, tree);
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const r = diff(expectedOn(hist, d), historyOn(clos, d));
    expect(r, `${label} day ${d}`).toEqual({ missing: [], extra: [] });
  }
  expect(diff(live, historyOn(clos, to)), `${label} live today`).toEqual({ missing: [], extra: [] });
}

type Change = { kind: 'add' | 'move' | 'remove'; node: number; parent: number | null };
type Op =
  | { kind: 'add'; parent: number | null }
  | { kind: 'move'; node: number; parent: number | null }
  | { kind: 'remove'; node: number }
  | { kind: 'rename'; node: number }
  | { kind: 'restructure'; back: number; changes: Change[] };
const idx = fc.nat(80);
const changeArb: fc.Arbitrary<Change> = fc.record({
  kind: fc.constantFrom('add' as const, 'move' as const, 'move' as const, 'remove' as const),
  node: idx,
  parent: fc.option(idx, { nil: null }),
});
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('add' as const), parent: fc.option(idx, { nil: null }) }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('move' as const), node: idx, parent: fc.option(idx, { nil: null }) }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('remove' as const), node: idx }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('rename' as const), node: idx }) },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant('restructure' as const),
      // 0 = today; otherwise back-dated up to 20 days
      back: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 20 })),
      changes: fc.array(changeArb, { minLength: 1, maxLength: 4 }),
    }),
  },
);
class Rollback extends Error {}

describeDb('Phase 11 B2 — closure history per day (§2.8)', () => {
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

  const hdr = (s: WebSession) => ({ ...s.headers, 'Idempotency-Key': randomUUID() });
  const get = (s: WebSession, p: string) => h.http().get(`${api}/admin/hierarchy${p}`).set(s.headers);
  const post = (s: WebSession, p: string, body: object) =>
    h.http().post(`${api}/admin/hierarchy${p}`).set(hdr(s)).send(body);
  const apply = async (s: WebSession, tree: string, body: Record<string, unknown>) => {
    const pv = await post(s, `/trees/${tree}/restructure/preview`, body);
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    const res = await post(s, `/trees/${tree}/restructure/apply`, { ...body, previewToken: pv.body.data.previewToken });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  /** The "as of" API read of the whole tree → its closure (what screens and reports see). */
  const apiClosure = async (s: WebSession, tree: string, day: IsoDay) => {
    const full = (await get(s, `/trees/${tree}/full?asOf=${day}`).expect(200)).body.data as {
      nodes: { id: string; parentId: string | null }[];
    };
    const parent = new Map(full.nodes.map((n) => [n.id, n.parentId]));
    const out = new Set<string>();
    for (const n of parent.keys()) {
      let depth = 0;
      for (let x: string | null = n; x && parent.has(x); x = parent.get(x) ?? null) out.add(`${x}>${n}:${depth++}`);
    }
    return out;
  };

  it('the fill (migration function) and the seed give the closure per day; today equals the live closure', async () => {
    // another organization with its own hierarchy: the fill runs as the owner (RLS bypassed in the migration) and
    // must read and write only the organization it is set to
    const other = await seedTestTenant(h, 'C11E');
    const otherRows = () => h.owner.hierarchyClosureHistory.count({ where: { tenantId: other.tenantId } });
    const otherBefore = await otherRows();
    expect(otherBefore).toBeGreaterThan(0);
    const T = await seedTestTenant(h, 'C11F');
    const today = todayIn(TZ);
    for (const tree of ['ORG_REPORTING', 'TERRITORY']) {
      await withTenantTx(app, T.tenantId, (tx) => assertConsistent(tx, tree, '2025-12-30', today, `seed ${tree}`));
      // the migration fill: from the whole structure history (owner, as in the migration)
      const before = await withTenantTx(app, T.tenantId, (tx) => load(tx, tree));
      await h.owner.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${T.tenantId}, true)`;
        await tx.$executeRaw`DELETE FROM hierarchy_closure_history
          WHERE tenant_id = ${T.tenantId}::uuid AND tree_key = ${tree}`;
        await tx.$queryRaw`SELECT hierarchy_closure_history_rebuild(${tree}, NULL)`;
      });
      const after = await withTenantTx(app, T.tenantId, (tx) => load(tx, tree));
      const key = (r: ClosRow) =>
        `${r.a}>${r.d}:${r.depth}@${r.valid_from.toISOString()}-${r.valid_to?.toISOString() ?? ''}`;
      expect(after.clos.map(key).sort()).toEqual(before.clos.map(key).sort());
      expect(after.clos.every((r) => r.valid_from.toISOString().startsWith('2026-01-01'))).toBe(true);
    }
    expect(await otherRows()).toBe(otherBefore);
  });

  it('node create / move / delete today: rows end today (or are empty when they began today); live = today', async () => {
    const T = await seedTestTenant(h, 'C11N');
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const R = T.nodeIds.ORG_REPORTING!;
    const today = todayIn(TZ);
    const yesterday = addDays(today, -1);
    const m2 = (
      await post(admin, '/nodes', { treeKey: 'ORG_REPORTING', parentId: R.root, code: 'M2', name: 'M2', reason: 'x' })
    ).body.data as { id: string; version: number };
    const team = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: R.team! } });
    const mv = await post(admin, `/nodes/${R.team}/move`, { newParentId: m2.id, version: team.version, reason: 'x' });
    expect(mv.status, JSON.stringify(mv.body)).toBe(200);
    // a node created and deleted on the same day never existed in the per-day closure
    const tmp = (
      await post(admin, '/nodes', { treeKey: 'ORG_REPORTING', parentId: m2.id, code: 'TMP', name: 'Tmp', reason: 'x' })
    ).body.data as { id: string; version: number };
    const del = await h
      .http()
      .delete(`${api}/admin/hierarchy/nodes/${tmp.id}`)
      .set(hdr(admin))
      .send({ reason: 'x', version: tmp.version });
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    await withTenantTx(app, T.tenantId, (tx) => assertConsistent(tx, 'ORG_REPORTING', yesterday, today, 'ops'));
    const rows = await h.owner.hierarchyClosureHistory.findMany({
      where: { tenantId: T.tenantId, descendantId: { in: [R.team!, tmp.id] } },
    });
    const day = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;
    // the old link team → manager ends today; the new link to M2 starts today; the temporary node's rows are empty
    expect(rows.find((r) => r.ancestorId === R.mgr && r.descendantId === R.team)).toMatchObject({ depth: 1 });
    expect(day(rows.find((r) => r.ancestorId === R.mgr && r.descendantId === R.team)!.validTo)).toBe(today);
    expect(day(rows.find((r) => r.ancestorId === m2.id && r.descendantId === R.team)!.validFrom)).toBe(today);
    const tmpRows = rows.filter((r) => r.descendantId === tmp.id);
    expect(tmpRows.length).toBeGreaterThan(0);
    expect(tmpRows.every((r) => day(r.validTo) === day(r.validFrom))).toBe(true);
    // yesterday and today as the "as of" API reads
    for (const d of [yesterday, today]) {
      const hist = historyOn((await withTenantTx(app, T.tenantId, (tx) => load(tx, 'ORG_REPORTING'))).clos, d);
      expect(diff(await apiClosure(admin, 'ORG_REPORTING', d), hist), d).toEqual({ missing: [], extra: [] });
    }
  });

  it('back-dated restructure: rows before the day end at it, rows on / after it become empty, never before a node existed', async () => {
    const T = await seedTestTenant(h, 'C11B');
    await h.owner.tenant.update({ where: { id: T.tenantId }, data: { maxHierarchyLevels: 6 } });
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const R = T.nodeIds.ORG_REPORTING!;
    const today = todayIn(TZ);
    const F = addDays(today, -5);
    const levels = async () =>
      (await get(admin, '/trees/ORG_REPORTING/levels').expect(200)).body.data as { id: string; key: string }[];
    // 1) a zone level, back-dated to F: the zone exists from F on (new in that change), the manager is below it from F
    const lv = await levels();
    await apply(admin, 'ORG_REPORTING', {
      operation: 'INSERT_MIDDLE_LEVEL',
      aboveLevelId: lv[0]!.id,
      level: { key: 'ZONE', labels: { en: 'Zone' } },
      grouping: [{ newNode: { code: 'Z1', name: 'Zone 1' }, childNodeIds: [R.mgr] }],
      effectiveFrom: F,
      reason: 'zones',
    });
    const zone = await h.owner.hierarchyNode.findFirstOrThrow({ where: { tenantId: T.tenantId, code: 'Z1' } });
    // 2) a manager node created today below the zone (it exists from today only)
    const late = (
      await post(admin, '/nodes', { treeKey: 'ORG_REPORTING', parentId: zone.id, code: 'M7', name: 'M7', reason: 'x' })
    ).body.data as { id: string };
    expect(late.id).toBeTruthy();
    await withTenantTx(app, T.tenantId, (tx) => assertConsistent(tx, 'ORG_REPORTING', addDays(F, -2), today, '1-2'));
    const asOfF = await apiClosure(admin, 'ORG_REPORTING', F);
    expect(asOfF.has(`${zone.id}>${R.mgr}:1`)).toBe(true);
    expect(asOfF.has(`${R.root}>${R.mgr}:2`)).toBe(true);
    expect((await apiClosure(admin, 'ORG_REPORTING', addDays(F, -1))).has(`${R.root}>${R.mgr}:1`)).toBe(true);
    // 3) the zone level collapsed again, back-dated to the same day F
    const zl = (await levels()).find((l) => l.key === 'ZONE')!;
    await apply(admin, 'ORG_REPORTING', {
      operation: 'COLLAPSE_MIDDLE_LEVEL',
      levelId: zl.id,
      effectiveFrom: F,
      reason: 'flatten',
    });
    await withTenantTx(app, T.tenantId, (tx) => assertConsistent(tx, 'ORG_REPORTING', addDays(F, -2), today, '3'));
    // the "as of" API reads and the closure history agree on the day before, the day itself, and after
    const { clos, hist } = await withTenantTx(app, T.tenantId, (tx) => load(tx, 'ORG_REPORTING'));
    for (const d of [addDays(F, -1), F, addDays(F, 2), today]) {
      const a = await apiClosure(admin, 'ORG_REPORTING', d);
      expect(diff(a, historyOn(clos, d)), d).toEqual({ missing: [], extra: [] });
      // the zone never existed in the restated history
      expect(
        [...a].some((x) => x.includes(zone.id)),
        d,
      ).toBe(false);
      expect(a.has(`${R.root}>${R.mgr}:1`), d).toBe(true);
    }
    await get(admin, `/nodes/${zone.id}/ancestors?asOf=${F}`).expect(404);
    // the node created today: under the root from today on, not before it existed
    expect((await apiClosure(admin, 'ORG_REPORTING', today)).has(`${R.root}>${late.id}:1`)).toBe(true);
    expect([...(await apiClosure(admin, 'ORG_REPORTING', addDays(today, -1)))].some((x) => x.includes(late.id))).toBe(
      false,
    );
    const lateHist = hist.filter((x) => x.node_id === late.id && (x.valid_to === null || x.valid_to > x.valid_from));
    expect(lateHist.map((x) => [dayOf(x.valid_from), x.parent_id, x.valid_to])).toEqual([[today, R.root, null]]);
    // rows of the manager: the seed row ends at F; the row that began on F is an empty period; the new row starts at F
    const day = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;
    const mgrRows = clos
      .filter((r) => r.a === R.root && r.d === R.mgr)
      .map((r) => [r.depth, day(r.valid_from), day(r.valid_to)])
      .sort((x, y) => String(x).localeCompare(String(y)));
    expect(mgrRows).toEqual(
      [
        [1, '2026-01-01', F],
        [1, F, null],
        [2, F, F],
      ].sort((x, y) => String(x).localeCompare(String(y))),
    );
    // empty periods of the zone (it began on F), of the late node's first link to the zone (began today)
    expect(clos.filter((r) => r.d === zone.id).every((r) => day(r.valid_to) === day(r.valid_from))).toBe(true);
    expect(
      day(clos.find((r) => r.a === zone.id && r.d === late.id)!.valid_to) ===
        day(clos.find((r) => r.a === zone.id && r.d === late.id)!.valid_from),
    ).toBe(true);
    // the people still see their own structure (scope through the closure) — the integrity check is green
    const ok = (await post(admin, '/trees/ORG_REPORTING/integrity-check', {}).expect(200)).body.data;
    expect(ok).toMatchObject({ ok: true });
  });

  it('the API role may only add rows and change valid_to: no delete, no other column', async () => {
    const T = await seedTestTenant(h, 'C11G');
    const R = T.nodeIds.ORG_REPORTING!;
    const attempt = (sql: Prisma.Sql) =>
      withTenantTx(app, T.tenantId, async (tx) => {
        await tx.$executeRaw(sql);
      }).then(
        () => 'ok',
        (e: unknown) => String(e),
      );
    expect(
      await attempt(Prisma.sql`DELETE FROM hierarchy_closure_history WHERE descendant_id = ${R.team}::uuid`),
    ).toMatch(/permission denied/);
    expect(
      await attempt(Prisma.sql`UPDATE hierarchy_closure_history SET depth = 9 WHERE descendant_id = ${R.team}::uuid`),
    ).toMatch(/permission denied/);
    expect(
      await attempt(
        Prisma.sql`UPDATE hierarchy_closure_history SET valid_from = '2020-01-01' WHERE descendant_id = ${R.team}::uuid`,
      ),
    ).toMatch(/permission denied/);
    // another organization's rows are invisible (FORCE RLS)
    const B = await seedTestTenant(h, 'C11H');
    const seen = await withTenantTx(
      app,
      B.tenantId,
      (tx) =>
        tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM hierarchy_closure_history
        WHERE descendant_id = ${R.team}::uuid`,
    );
    expect(seen[0]!.n).toBe(0);
  });

  it('property: closure history = "as of" structure after 200+ random restructures (today and back-dated) and node changes', async () => {
    const T = await seedTestTenant(h, 'C11P');
    const tree = 'TERRITORY';
    const level = await h.owner.hierarchyLevel.findFirstOrThrow({
      where: { tenantId: T.tenantId, treeKey: tree, key: 'CITY' },
    });
    const seeded = await h.owner.hierarchyNode.findMany({
      where: { tenantId: T.tenantId, treeKey: tree, deletedAt: null },
      select: { id: true, parentId: true },
    });
    const today = todayIn(TZ);
    let restructures = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 18, maxLength: 24 }), async (ops) => {
        // every run in its own tenant transaction as the API role, rolled back at the end
        await withTenantTx(
          app,
          T.tenantId,
          async (tx: Tx) => {
            const parent = new Map<string, string | null>(seeded.map((n) => [n.id, n.parentId]));
            const isAncestor = (a: string, d: string) => {
              for (let x: string | null = d; x; x = parent.get(x) ?? null) if (x === a) return true;
              return false;
            };
            const pick = (i: number | null) => {
              const nodes = [...parent.keys()];
              return i === null || !nodes.length ? null : nodes[i % nodes.length]!;
            };
            const add = async (p: string | null) => {
              const id = randomUUID();
              await tx.$executeRaw`INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, parent_id, code, name, updated_at)
                VALUES (${id}::uuid, ${T.tenantId}::uuid, ${tree}, ${level.id}::uuid, ${p}::uuid, ${id}, 'n', now())`;
              parent.set(id, p);
              return id;
            };
            const move = async (n: string | null, p: string | null) => {
              if (!n || (p && isAncestor(n, p)) || parent.get(n) === p) return null;
              await tx.$executeRaw`UPDATE hierarchy_nodes SET parent_id = ${p}::uuid WHERE id = ${n}::uuid`;
              parent.set(n, p);
              return n;
            };
            const remove = async (n: string | null) => {
              if (!n || [...parent.values()].includes(n)) return null; // only leaves
              await tx.$executeRaw`UPDATE hierarchy_nodes SET deleted_at = now() WHERE id = ${n}::uuid`;
              parent.delete(n);
              return n;
            };
            const node = (id: string) => Prisma.sql`n.id = ${id}::uuid`;
            for (const [i, op] of ops.entries()) {
              if (op.kind === 'add') {
                const id = await add(pick(op.parent));
                await closureInsertNode(tx, T.tenantId, tree, id, parent.get(id) ?? null);
                await historize(tx, T.tenantId, node(id));
              } else if (op.kind === 'move') {
                const n = await move(pick(op.node), pick(op.parent));
                if (!n) continue;
                await closureMoveSubtree(tx, T.tenantId, tree, n, parent.get(n) ?? null);
                await historize(tx, T.tenantId, node(n));
              } else if (op.kind === 'remove') {
                const n = await remove(pick(op.node));
                if (!n) continue;
                await closureRemoveNode(tx, T.tenantId, tree, n);
                await historize(tx, T.tenantId, node(n));
              } else if (op.kind === 'rename') {
                const n = pick(op.node);
                if (!n) continue;
                await tx.$executeRaw`UPDATE hierarchy_nodes SET name = ${`r${i}`} WHERE id = ${n}::uuid`;
                await historize(tx, T.tenantId, node(n));
              } else {
                // a restructure: several structure changes, one closure rebuild, today or back-dated
                const touched: string[] = [];
                for (const c of op.changes) {
                  const n =
                    c.kind === 'add'
                      ? await add(pick(c.parent))
                      : c.kind === 'move'
                        ? await move(pick(c.node), pick(c.parent))
                        : await remove(pick(c.node));
                  if (n) touched.push(n);
                }
                await restructureHistory(tx, T.tenantId, tree, touched, op.back ? addDays(today, -op.back) : null);
                restructures++;
              }
              await assertConsistent(tx, tree, addDays(today, -22), today, `op ${i} ${op.kind}`);
            }
            throw new Rollback();
          },
          { timeoutMs: 120_000 },
        ).catch((e: unknown) => {
          if (!(e instanceof Rollback)) throw e;
        });
      }),
      { numRuns: 24, seed: 20270207 },
    );
    expect(restructures).toBeGreaterThanOrEqual(200);
  }, 900_000);
});
