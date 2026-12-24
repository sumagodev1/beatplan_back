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
import { inject } from 'vitest';
import { HierarchyMaintenanceJob } from '../../src/hierarchy/hierarchy-jobs.js';
import { fillClosureHistory } from '../../scripts/closure-history-fill.mjs';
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
/** Parent of every node valid at the end of `day` (absent = the node does not exist that day). */
function stateOn(hist: HistRow[], day: IsoDay): Map<string, string | null> {
  const at = endOf(day).getTime();
  const parent = new Map<string, string | null>();
  for (const h of hist)
    if (h.valid_from.getTime() < at && (h.valid_to === null || h.valid_to.getTime() >= at))
      parent.set(h.node_id, h.parent_id);
  return parent;
}
/** Every day of [from, to] is a tree: each node's parent exists that day, and no node is its own ancestor. */
function assertWhole(hist: HistRow[], from: IsoDay, to: IsoDay, label: string) {
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const p = stateOn(hist, d);
    for (const [n, up] of p) {
      expect(up === null || p.has(up), `${label} day ${d}: ${n} without its parent ${up}`).toBe(true);
      const seen = new Set<string>();
      for (let x: string | null = n; x; x = p.get(x) ?? null) {
        expect(seen.has(x), `${label} day ${d}: cycle through ${x}`).toBe(false);
        seen.add(x);
      }
    }
  }
}
const sameMap = (a: Map<string, string | null>, b: Map<string, string | null>) =>
  a.size === b.size && [...a].every(([k, v]) => b.has(k) && b.get(k) === v);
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
  | { kind: 'pass'; days: number }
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
  // days pass: real moves and deletions happen between the day a later back-dated change asks for and today
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('pass' as const), days: fc.integer({ min: 1, max: 6 }) }) },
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
  /**
   * The fill of a tree that existed before the migration (scripts/closure-history-fill.mjs): its history is wiped and
   * marked pending as the migration does, the fill is stopped after two blocks of `block` nodes and continued.
   */
  const refill = async (tenantId: string, trees: string[], block: number) => {
    await h.owner.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
      await tx.$executeRaw`DELETE FROM hierarchy_closure_history WHERE tenant_id = ${tenantId}::uuid`;
      for (const tree of trees)
        await tx.$executeRaw`INSERT INTO hierarchy_closure_history_fill (tenant_id, tree_key)
          VALUES (${tenantId}::uuid, ${tree})`;
    });
    const connectionString = inject('ownerUrl');
    const first = await fillClosureHistory({ connectionString, block, targetMs: 60_000, maxBlocks: 2 });
    expect(first).toMatchObject({ blocks: 2, stopped: true });
    const mid = await h.owner.hierarchyClosureHistoryFill.findMany({ where: { tenantId } });
    expect(mid.reduce((n, r) => n + r.blocks, 0)).toBe(2);
    expect(mid.some((r) => r.doneAt === null && r.nextAfter !== null)).toBe(true);
    const rest = await fillClosureHistory({ connectionString, block, targetMs: 60_000 });
    expect(rest.stopped).toBe(false);
    const done = await h.owner.hierarchyClosureHistoryFill.findMany({ where: { tenantId } });
    expect(done.map((r) => [r.treeKey, !!r.doneAt]).sort()).toEqual(trees.map((t) => [t, true]).sort());
    // a second run finds nothing to do
    expect(await fillClosureHistory({ connectionString })).toMatchObject({ trees: 0, blocks: 0 });
    return { blocks: first.blocks + rest.blocks, maxBlockMs: Math.max(first.maxBlockMs, rest.maxBlockMs) };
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

  it('the fill (stopped and continued, block by block) and the seed give the closure per day; today = live closure', async () => {
    // another organization with its own hierarchy: the fill runs as the owner (who may bypass RLS) and must read and
    // write only the organization it is set to
    const other = await seedTestTenant(h, 'C11E');
    const otherRows = () => h.owner.hierarchyClosureHistory.count({ where: { tenantId: other.tenantId } });
    const otherBefore = await otherRows();
    expect(otherBefore).toBeGreaterThan(0);
    const T = await seedTestTenant(h, 'C11F');
    const today = todayIn(TZ);
    for (const tree of ['ORG_REPORTING', 'TERRITORY']) {
      await withTenantTx(app, T.tenantId, (tx) => assertConsistent(tx, tree, '2025-12-30', today, `seed ${tree}`));
    }
    const trees = ['ORG_REPORTING', 'TERRITORY'];
    const before = await withTenantTx(app, T.tenantId, async (tx) => Promise.all(trees.map((t) => load(tx, t))));
    await refill(T.tenantId, trees, 1);
    const after = await withTenantTx(app, T.tenantId, async (tx) => Promise.all(trees.map((t) => load(tx, t))));
    const key = (r: ClosRow) =>
      `${r.a}>${r.d}:${r.depth}@${r.valid_from.toISOString()}-${r.valid_to?.toISOString() ?? ''}`;
    for (const [i, tree] of trees.entries()) {
      expect(after[i]!.clos.map(key).sort(), tree).toEqual(before[i]!.clos.map(key).sort());
      expect(after[i]!.clos.every((r) => r.valid_from.toISOString().startsWith('2026-01-01'))).toBe(true);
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
    // the fill of this history (as for a tree from before the migration), two nodes per block: the same closure per day
    await refill(T.tenantId, ['ORG_REPORTING', 'TERRITORY'], 2);
    for (const tree of ['ORG_REPORTING', 'TERRITORY'])
      await withTenantTx(app, T.tenantId, (tx) => assertConsistent(tx, tree, '2025-12-30', today, `fill ${tree}`));
  });

  /** `k` days pass: everything stored moves `k` days back (closure rows via a copy: periods never overlap meanwhile). */
  const pass = async (tenantId: string, k: number) => {
    await h.owner.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
      await tx.$executeRaw`UPDATE hierarchy_node_history SET valid_from = valid_from - make_interval(days => ${k}),
        valid_to = valid_to - make_interval(days => ${k}) WHERE tenant_id = ${tenantId}::uuid`;
      await tx.$executeRaw`CREATE TEMP TABLE zz_pass ON COMMIT DROP AS
        SELECT * FROM hierarchy_closure_history WHERE tenant_id = ${tenantId}::uuid`;
      await tx.$executeRaw`DELETE FROM hierarchy_closure_history WHERE tenant_id = ${tenantId}::uuid`;
      await tx.$executeRaw`INSERT INTO hierarchy_closure_history SELECT tenant_id, tree_key, ancestor_id, descendant_id, depth,
        valid_from - ${k}::int, valid_to - ${k}::int FROM zz_pass`;
      // the last day written by the history (one day per call) moves with it
      await tx.$executeRaw`UPDATE hierarchy_closure_history_day SET last_day = last_day - ${k}::int
        WHERE tenant_id = ${tenantId}::uuid`;
    });
  };
  /** Codes of the ancestors of `node` on `day` (closure history), nearest first. */
  const ancestorsOn = async (tenantId: string, node: string, day: IsoDay) =>
    (
      await h.owner.$queryRaw<{ c: string }[]>`
        SELECT n.code AS c FROM hierarchy_closure_history x JOIN hierarchy_nodes n ON n.id = x.ancestor_id
         WHERE x.tenant_id = ${tenantId}::uuid AND x.descendant_id = ${node}::uuid
           AND x.valid_from <= ${day}::date AND (x.valid_to IS NULL OR x.valid_to > ${day}::date)
         ORDER BY x.depth`
    ).map((r) => r.c);

  it('review B2 #1: a back-dated change restates only what it changes — a deleted node keeps its place, the old parent holds until the new one exists, the preview names the later day', async () => {
    const T = await seedTestTenant(h, 'C11R');
    const tid = T.tenantId;
    const R = T.nodeIds.ORG_REPORTING!;
    await h.owner.tenant.update({ where: { id: tid }, data: { maxHierarchyLevels: 6 } });
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const today = todayIn(TZ);
    const codeOf = async (id: string) => (await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id } })).code;
    const [rootC, mgrC, teamC] = [await codeOf(R.root!), await codeOf(R.mgr!), await codeOf(R.team!)];
    // X below the manager; 10 days ago X is deleted; 5 days ago M2 is made and the team moves below it
    const x = (
      await post(admin, '/nodes', { treeKey: 'ORG_REPORTING', parentId: R.mgr, code: 'XT', name: 'X', reason: 'x' })
    ).body.data as { id: string; version: number };
    await pass(tid, 20);
    const del = await h
      .http()
      .delete(`${api}/admin/hierarchy/nodes/${x.id}`)
      .set(hdr(admin))
      .send({ reason: 'x', version: x.version });
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    await pass(tid, 5);
    const m2 = (
      await post(admin, '/nodes', { treeKey: 'ORG_REPORTING', parentId: R.root, code: 'M2', name: 'M2', reason: 'x' })
    ).body.data as { id: string };
    const team = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: R.team! } });
    expect(
      (await post(admin, `/nodes/${R.team}/move`, { newParentId: m2.id, version: team.version, reason: 'x' })).status,
    ).toBe(200);
    await pass(tid, 5);
    const D = addDays(today, -12);
    expect(await ancestorsOn(tid, x.id, D)).toEqual(['XT', mgrC, rootC]);
    expect(await ancestorsOn(tid, R.team!, D)).toEqual([teamC, mgrC, rootC]);
    // a zone above the manager and M2, back-dated 15 days
    const lv = (await get(admin, '/trees/ORG_REPORTING/levels').expect(200)).body.data as { id: string }[];
    const F = addDays(today, -15);
    const body = {
      operation: 'INSERT_MIDDLE_LEVEL',
      aboveLevelId: lv[0]!.id,
      level: { key: 'ZONE', labels: { en: 'Zone' } },
      grouping: [{ newNode: { code: 'Z1', name: 'Z1' }, childNodeIds: [R.mgr, m2.id] }],
      effectiveFrom: F,
      reason: 'zones',
    };
    const pv = await post(admin, '/trees/ORG_REPORTING/restructure/preview', body);
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    const warn = (pv.body.data.impact.warnings as { code: string; params: Record<string, unknown> }[]).find(
      (w) => w.code === 'BACK_DATE_LATER',
    );
    // M2 exists only from 5 days ago: it can move below the zone from then on
    expect(warn?.params).toMatchObject({
      askedFrom: F,
      count: 1,
      nodes: [{ nodeId: m2.id, code: 'M2', from: addDays(today, -5), reason: 'NODE_LATER' }],
    });
    const ap = await post(admin, '/trees/ORG_REPORTING/restructure/apply', {
      ...body,
      previewToken: pv.body.data.previewToken,
    });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    // X still existed 12 days ago — now below the zone, which exists from F; gone after its deletion
    expect(await ancestorsOn(tid, x.id, D)).toEqual(['XT', mgrC, 'Z1', rootC]);
    expect(await ancestorsOn(tid, x.id, addDays(today, -9))).toEqual([]);
    // the team kept the manager until it moved (5 days ago); it never lost its ancestors
    expect(await ancestorsOn(tid, R.team!, D)).toEqual([teamC, mgrC, 'Z1', rootC]);
    expect(await ancestorsOn(tid, R.team!, addDays(today, -5))).toEqual([teamC, 'M2', 'Z1', rootC]);
    expect(await ancestorsOn(tid, R.team!, addDays(today, -16))).toEqual([teamC, mgrC, rootC]);
    for (const tree of ['ORG_REPORTING', 'TERRITORY'])
      await withTenantTx(app, tid, async (tx) => {
        await assertConsistent(tx, tree, addDays(today, -25), today, `review #1 ${tree}`);
        assertWhole((await load(tx, tree)).hist, addDays(today, -25), today, `review #1 ${tree}`);
      });
  });

  it('review B2 round 2, MUST 1: a real move or a deletion and restore after the day asked is never overwritten (MOVED_LATER, NODE_LATER)', async () => {
    const T = await seedTestTenant(h, 'C11M');
    const tid = T.tenantId;
    const R = T.nodeIds.ORG_REPORTING!;
    await h.owner.tenant.update({ where: { id: tid }, data: { maxHierarchyLevels: 7 } });
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const today = todayIn(TZ);
    const codeOf = async (id: string) => (await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id } })).code;
    const [rootC, mgrC, teamC] = [await codeOf(R.root!), await codeOf(R.mgr!), await codeOf(R.team!)];
    const mk = async (parentId: string, code: string) => {
      const r = await post(admin, '/nodes', { treeKey: 'ORG_REPORTING', parentId, code, name: code, reason: 'x' });
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      return r.body.data as { id: string; version: number };
    };
    // the team below the manager until 5 days ago, below M2 since (a real move)
    const m2 = await mk(R.root!, 'M2');
    // X below the manager 35 days ago, deleted 15 days ago, restored 5 days ago
    const x = await mk(R.mgr!, 'XT');
    await pass(tid, 20);
    const del = await h
      .http()
      .delete(`${api}/admin/hierarchy/nodes/${x.id}`)
      .set(hdr(admin))
      .send({ reason: 'x', version: x.version });
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    await pass(tid, 10);
    await withTenantTx(app, tid, async (tx) => {
      await tx.$executeRaw`UPDATE hierarchy_nodes SET deleted_at = NULL WHERE id = ${x.id}::uuid`;
      await closureInsertNode(tx, tid, 'ORG_REPORTING', x.id, R.mgr!);
      await historize(tx, tid, Prisma.sql`n.id = ${x.id}::uuid`);
    });
    const team = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: R.team! } });
    expect(
      (await post(admin, `/nodes/${R.team}/move`, { newParentId: m2.id, version: team.version, reason: 'x' })).status,
    ).toBe(200);
    await pass(tid, 5);
    // a sub level below the manager's level, back-dated 12 days: S1 above the team (below M2) and S2 above X
    const lv = (await get(admin, '/trees/ORG_REPORTING/levels').expect(200)).body.data as { id: string }[];
    const F = addDays(today, -12);
    const body = {
      operation: 'INSERT_MIDDLE_LEVEL',
      aboveLevelId: lv[1]!.id,
      level: { key: 'SUB', labels: { en: 'Sub' } },
      grouping: [
        { newNode: { code: 'S1', name: 'S1' }, childNodeIds: [R.team] },
        { newNode: { code: 'S2', name: 'S2' }, childNodeIds: [x.id] },
      ],
      effectiveFrom: F,
      reason: 'x',
    };
    const pv = await post(admin, '/trees/ORG_REPORTING/restructure/preview', body);
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    const w = (
      pv.body.data.impact.warnings as {
        code: string;
        params: { nodes: { nodeId: string; from: string; reason: string }[] };
      }[]
    ).find((x) => x.code === 'BACK_DATE_LATER');
    expect(w?.params.nodes).toEqual(
      expect.arrayContaining([
        { nodeId: R.team, code: teamC, from: addDays(today, -5), reason: 'MOVED_LATER' },
        { nodeId: x.id, code: 'XT', from: addDays(today, -5), reason: 'NODE_LATER' },
      ]),
    );
    await apply(admin, 'ORG_REPORTING', body);
    // the team: below the manager until its real move, below M2 until then, below S1 from that day on
    expect(await ancestorsOn(tid, R.team!, addDays(today, -13))).toEqual([teamC, mgrC, rootC]);
    for (const d of [F, addDays(today, -6)]) expect(await ancestorsOn(tid, R.team!, d)).toEqual([teamC, mgrC, rootC]);
    for (const d of [addDays(today, -5), today])
      expect(await ancestorsOn(tid, R.team!, d)).toEqual([teamC, 'S1', 'M2', rootC]);
    // X: not there while it was deleted (no days invented), below S2 from its restore on
    for (const d of [F, addDays(today, -6)]) expect(await ancestorsOn(tid, x.id, d)).toEqual([]);
    expect(await ancestorsOn(tid, x.id, addDays(today, -20))).toEqual(['XT', mgrC, rootC]);
    for (const d of [addDays(today, -5), today])
      expect(await ancestorsOn(tid, x.id, d)).toEqual(['XT', 'S2', mgrC, rootC]);
    await withTenantTx(app, tid, (tx) => assertConsistent(tx, 'ORG_REPORTING', addDays(today, -40), today, 'must 1'));
  });

  it('review B2 round 2, point 3: time zone moved west and a move the same day — one parent per day', async () => {
    const T = await seedTestTenant(h, 'C11W');
    const tid = T.tenantId;
    const R = T.nodeIds.ORG_REPORTING!;
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const tz = (z: string) => h.owner.tenant.update({ where: { id: tid }, data: { timezone: z } });
    const mk = async (code: string) =>
      (await post(admin, '/nodes', { treeKey: 'ORG_REPORTING', parentId: R.root, code, name: code, reason: 'x' })).body
        .data as { id: string };
    const m2 = await mk('M2');
    const m3 = await mk('M3');
    await pass(tid, 5);
    const move = async (to: string) => {
      const n = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: R.team! } });
      const r = await post(admin, `/nodes/${R.team}/move`, { newParentId: to, version: n.version, reason: 'x' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    };
    await tz('Pacific/Kiritimati');
    await move(m2.id);
    await tz('Pacific/Pago_Pago');
    await move(m3.id);
    const rows = await h.owner.$queryRaw<{ a: string; f: string; t: string | null }[]>`
      SELECT ancestor_id::text AS a, valid_from::text AS f, valid_to::text AS t FROM hierarchy_closure_history
       WHERE descendant_id = ${R.team}::uuid AND depth = 1 AND (valid_to IS NULL OR valid_to > valid_from)`;
    const kir = todayIn('Pacific/Kiritimati');
    for (let d = addDays(kir, -8); d <= addDays(kir, 2); d = addDays(d, 1)) {
      const on = rows.filter((r) => r.f <= d && (r.t === null || r.t > d));
      expect(on.length, `day ${d}: ${JSON.stringify(on)}`).toBe(1);
    }
    expect(rows.filter((r) => r.t === null).map((r) => r.a)).toEqual([m3.id]);
  });

  it('review B2 round 2, point 4: a server of the version before B2 moves a node without closure history — the hourly job rebuilds it', async () => {
    const T = await seedTestTenant(h, 'C11O');
    const tid = T.tenantId;
    const R = T.nodeIds.ORG_REPORTING!;
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const today = todayIn(TZ);
    const m2 = (
      await post(admin, '/nodes', { treeKey: 'ORG_REPORTING', parentId: R.root, code: 'M2', name: 'M2', reason: 'x' })
    ).body.data as { id: string };
    await pass(tid, 10);
    // what that version does: live closure, node and structure history — no closure history
    await withTenantTx(app, tid, async (tx) => {
      await tx.$executeRaw`DELETE FROM hierarchy_closure WHERE descendant_id = ${R.team}::uuid AND ancestor_id <> ${R.team}::uuid`;
      await tx.$executeRaw`INSERT INTO hierarchy_closure (tenant_id, tree_key, ancestor_id, descendant_id, depth)
        SELECT ${tid}::uuid, 'ORG_REPORTING', ancestor_id, ${R.team}::uuid, depth + 1 FROM hierarchy_closure WHERE descendant_id = ${m2.id}::uuid`;
      await tx.$executeRaw`UPDATE hierarchy_nodes SET parent_id = ${m2.id}::uuid WHERE id = ${R.team}::uuid`;
      await historize(tx, tid, Prisma.sql`n.id = ${R.team}::uuid`);
    });
    await expect(
      withTenantTx(app, tid, (tx) => assertConsistent(tx, 'ORG_REPORTING', addDays(today, -15), today, 'before')),
    ).rejects.toThrow();
    const summary = await h.app
      .get(HierarchyMaintenanceJob)
      .run({ asOf: today, asOfFixed: false, trigger: 'MANUAL', tenantId: tid });
    expect(summary).toMatchObject({ failed: 0, historyRepairedNodes: 1 });
    await withTenantTx(app, tid, (tx) => assertConsistent(tx, 'ORG_REPORTING', addDays(today, -15), today, 'after'));
    // a second run finds nothing
    expect(
      await h.app.get(HierarchyMaintenanceJob).run({ asOf: today, asOfFixed: false, trigger: 'MANUAL', tenantId: tid }),
    ).toMatchObject({
      historyRepairedNodes: 0,
    });
  });

  it('review B2 round 2, MUST 2: the statistics refresh never waits for another session (SKIP_LOCKED, its own statement)', async () => {
    const T = await seedTestTenant(h, 'C11K');
    const pg = (await import('pg')).default;
    const holder = new pg.Client({ connectionString: inject('ownerUrl') });
    const api = new pg.Client({ connectionString: inject('appUrl') });
    await holder.connect();
    await api.connect();
    try {
      await h.owner.$executeRaw`UPDATE pg_class SET reltuples = -1 WHERE oid = 'hierarchy_nodes'::regclass`;
      // another session holds the analyze lock of hierarchy_nodes (as a restructure that analyzed inside would)
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE hierarchy_nodes IN SHARE UPDATE EXCLUSIVE MODE');
      await api.query(`SET lock_timeout = '10s'`);
      await api.query('BEGIN');
      await api.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [T.tenantId]);
      const t0 = Date.now();
      await api.query('SELECT hierarchy_closure_analyze()');
      expect(Date.now() - t0).toBeLessThan(5_000);
      await api.query('COMMIT');
      await holder.query('ROLLBACK');
    } finally {
      await holder.end();
      await api.end();
    }
    // the restructure services call it before their transaction: no ANALYZE lock is held by a restructure
    const src = await import('node:fs').then((fs) => fs.readFileSync('src/hierarchy/hierarchy-sql.ts', 'utf8'));
    expect(src).not.toMatch(/hierarchy_closure_analyze/);
  });

  it('review B2 #2: no pair is valid twice on a day — time zone moved west and back, parallel changes', async () => {
    const T = await seedTestTenant(h, 'C11Z');
    const tid = T.tenantId;
    const R = T.nodeIds.ORG_REPORTING!;
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const tz = (z: string) => h.owner.tenant.update({ where: { id: tid }, data: { timezone: z } });
    const move = async (to: string) => {
      const n = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: R.team! } });
      return (await post(admin, `/nodes/${R.team}/move`, { newParentId: to, version: n.version, reason: 'x' })).status;
    };
    const overlaps = async () =>
      (
        await h.owner.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM hierarchy_closure_history a JOIN hierarchy_closure_history b
            ON a.tenant_id = b.tenant_id AND a.tree_key = b.tree_key AND a.ancestor_id = b.ancestor_id
           AND a.descendant_id = b.descendant_id AND (a.valid_from, a.depth) <> (b.valid_from, b.depth)
           AND daterange(a.valid_from, a.valid_to) && daterange(b.valid_from, b.valid_to)
         WHERE a.tenant_id = ${tid}::uuid`
      )[0]!.n;
    const openVsLive = async () =>
      (
        await h.owner.$queryRaw<{ missing: number; extra: number }[]>`
          WITH a AS (SELECT ancestor_id, descendant_id, depth FROM hierarchy_closure WHERE tenant_id = ${tid}::uuid),
               b AS (SELECT ancestor_id, descendant_id, depth FROM hierarchy_closure_history
                      WHERE tenant_id = ${tid}::uuid AND valid_to IS NULL)
          SELECT (SELECT count(*)::int FROM (SELECT * FROM a EXCEPT SELECT * FROM b) x) AS missing,
                 (SELECT count(*)::int FROM (SELECT * FROM b EXCEPT SELECT * FROM a) y) AS extra`
      )[0];
    try {
      // the organization's "today" goes back by a day (UTC+14 → UTC−11) between two moves, then forward again
      await tz('Pacific/Kiritimati');
      const m2 = (
        await post(admin, '/nodes', { treeKey: 'ORG_REPORTING', parentId: R.root, code: 'M2', name: 'M2', reason: 'x' })
      ).body.data as { id: string };
      expect(await move(m2.id)).toBe(200);
      await tz('Pacific/Pago_Pago');
      expect(await move(R.mgr!)).toBe(200);
      expect(await overlaps()).toBe(0);
      expect(await move(m2.id)).toBe(200);
      expect(await overlaps()).toBe(0);
      await tz('Pacific/Kiritimati');
      expect(await move(R.mgr!)).toBe(200);
      expect(await overlaps()).toBe(0);
      expect(await openVsLive()).toEqual({ missing: 0, extra: 0 });
      // parallel moves of one node and a node created below it (the hierarchy lock orders them; versions refuse some)
      await tz(TZ);
      const ms: string[] = [];
      for (let i = 0; i < 3; i++)
        ms.push(
          (
            await post(admin, '/nodes', {
              treeKey: 'ORG_REPORTING',
              parentId: R.root,
              code: `P${i}`,
              name: `P${i}`,
              reason: 'x',
            })
          ).body.data.id as string,
        );
      for (let k = 0; k < 3; k++) {
        const n = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: R.team! } });
        const st = await Promise.all([
          ...ms.map((m) => post(admin, `/nodes/${R.team}/move`, { newParentId: m, version: n.version, reason: 'x' })),
          post(admin, '/nodes', { treeKey: 'ORG_REPORTING', parentId: R.team, code: `C${k}`, name: 'c', reason: 'x' }),
        ]);
        expect(st.filter((r) => r.status === 200 || r.status === 201).length).toBeGreaterThanOrEqual(1);
        expect(
          st.every((r) => r.status < 500),
          JSON.stringify(st.map((r) => r.status)),
        ).toBe(true);
      }
      expect(await overlaps()).toBe(0);
      expect(await openVsLive()).toEqual({ missing: 0, extra: 0 });
    } finally {
      await tz(TZ);
    }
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

    // statistics: the API role may not ANALYZE (Postgres only warns and skips), but the rebuild refreshes the closure
    // tables' statistics through hierarchy_closure_analyze() once they drifted (stale ones made a fill block 3–4× slower)
    const reltuples = async () =>
      (
        await h.owner.$queryRaw<{ n: number }[]>`SELECT reltuples::float8 AS n FROM pg_class
          WHERE oid = 'hierarchy_closure_history'::regclass`
      )[0]!.n;
    const analyze = () =>
      withTenantTx(
        app,
        T.tenantId,
        (tx) => tx.$queryRaw<{ done: boolean }[]>`SELECT hierarchy_closure_analyze() AS done`,
      ).then((r) => r[0]!.done);
    await h.owner.$executeRaw`ANALYZE hierarchy_closure_history`;
    await h.owner.$executeRaw`ANALYZE hierarchy_closure`;
    await h.owner.$executeRaw`ANALYZE hierarchy_nodes`;
    expect(await analyze()).toBe(false); // just analyzed: nothing to do
    await h.owner.$executeRaw`UPDATE pg_class SET reltuples = -1 WHERE oid = 'hierarchy_closure_history'::regclass`;
    expect(await attempt(Prisma.sql`ANALYZE hierarchy_closure_history`)).toBe('ok');
    expect(await reltuples()).toBe(-1); // skipped: not the owner
    expect(await analyze()).toBe(true);
    expect(await reltuples()).toBeGreaterThanOrEqual(0);
  });

  it('guard: a pair is never valid twice on a day — one statement, two writers at once, a writer without the hierarchy lock', async () => {
    const T = await seedTestTenant(h, 'C11X');
    const R = T.nodeIds.ORG_REPORTING!;
    // a pair the tree never holds (the root below the team), so only these rows exist for it
    const [des, anc] = [R.root!, R.team!];
    const row = (depth: number, from: string, to: string | null) =>
      Prisma.sql`INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from, valid_to)
                 VALUES (${T.tenantId}::uuid, 'ORG_REPORTING', ${anc}::uuid, ${des}::uuid, ${depth}, ${from}::date, ${to}::date)`;
    const write = (sqls: Prisma.Sql[], opts: { lock?: boolean; holdMs?: number } = {}) =>
      withTenantTx(app, T.tenantId, async (tx) => {
        if (opts.lock)
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`hierarchy:${T.tenantId}`}, 0))`;
        for (const q of sqls) await tx.$executeRaw(q);
        if (opts.holdMs) await new Promise((r) => setTimeout(r, opts.holdMs));
      }).then(
        () => 'ok',
        (e: unknown) => (/no_overlap|exclusion|23P01/.test(String(e)) ? 'overlap' : String(e)),
      );
    const rows = async () =>
      (
        await h.owner.$queryRaw<{ d: number; f: string; t: string | null }[]>`
          SELECT depth AS d, valid_from::text AS f, valid_to::text AS t FROM hierarchy_closure_history
           WHERE tenant_id = ${T.tenantId}::uuid AND descendant_id = ${des}::uuid AND ancestor_id = ${anc}::uuid
           ORDER BY valid_from, depth`
      ).map((r) => `${r.d}:${r.f}..${r.t ?? ''}`);

    // touching periods and empty periods are fine; overlaps inside one statement are not
    expect(await write([row(5, '2030-01-01', '2030-02-01'), row(6, '2030-02-01', '2030-03-01')], { lock: true })).toBe(
      'ok',
    );
    expect(await write([row(7, '2030-02-10', '2030-02-10')], { lock: true })).toBe('ok');
    expect(
      await write(
        [
          Prisma.sql`INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from, valid_to)
        VALUES (${T.tenantId}::uuid, 'ORG_REPORTING', ${anc}::uuid, ${des}::uuid, 8, '2031-01-01', '2031-02-01'),
               (${T.tenantId}::uuid, 'ORG_REPORTING', ${anc}::uuid, ${des}::uuid, 9, '2031-01-15', NULL)`,
        ],
        { lock: true },
      ),
    ).toBe('overlap');
    // an end moved later into the next period
    expect(
      await write(
        [
          Prisma.sql`UPDATE hierarchy_closure_history SET valid_to = '2030-02-15' WHERE tenant_id = ${T.tenantId}::uuid
                     AND descendant_id = ${des}::uuid AND ancestor_id = ${anc}::uuid AND depth = 5`,
        ],
        { lock: true },
      ),
    ).toBe('overlap');

    // two writers at once, both under the lock: the second one sees the first one's rows
    const both = await Promise.all([
      write([row(10, '2032-01-01', '2033-01-01')], { lock: true, holdMs: 400 }),
      new Promise((r) => setTimeout(r, 100)).then(() => write([row(11, '2032-06-01', '2032-09-01')], { lock: true })),
    ]);
    expect(both).toEqual(['ok', 'overlap']);
    // a writer without the lock, while the holder has not committed yet
    const noLock = await Promise.all([
      write([row(12, '2034-01-01', '2035-01-01')], { lock: true, holdMs: 400 }),
      new Promise((r) => setTimeout(r, 100)).then(() => write([row(13, '2034-06-01', null)])),
    ]);
    expect(noLock).toEqual(['ok', 'overlap']);
    // and the other way round: the writer without the lock first
    const noLockFirst = await Promise.all([
      write([row(14, '2036-01-01', '2037-01-01')], { holdMs: 400 }),
      new Promise((r) => setTimeout(r, 100)).then(() => write([row(15, '2036-06-01', null)], { lock: true })),
    ]);
    expect(noLockFirst).toEqual(['ok', 'overlap']);
    expect(await rows()).toEqual([
      '5:2030-01-01..2030-02-01',
      '6:2030-02-01..2030-03-01',
      '7:2030-02-10..2030-02-10',
      '10:2032-01-01..2033-01-01',
      '12:2034-01-01..2035-01-01',
      '14:2036-01-01..2037-01-01',
    ]);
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
    const apiRole = decodeURIComponent(new URL(inject('appUrl')).username);
    let restructures = 0;
    const reasons: Record<string, number> = {};
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 18, maxLength: 24 }), async (ops) => {
        // every run in its own tenant transaction, rolled back at the end — as the API role (RLS, its rights); only
        // "days pass" steps back to the owner, which may move stored days
        await withTenantTx(
          h.owner,
          T.tenantId,
          async (tx: Tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL ROLE "${apiRole}"`);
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
              } else if (op.kind === 'pass') {
                // everything stored moves `days` back (closure rows via a copy: periods never overlap meanwhile)
                const k = op.days;
                await tx.$executeRawUnsafe('RESET ROLE');
                await tx.$executeRaw`UPDATE hierarchy_node_history SET valid_from = valid_from - make_interval(days => ${k}),
                  valid_to = valid_to - make_interval(days => ${k}) WHERE tenant_id = ${T.tenantId}::uuid`;
                await tx.$executeRaw`CREATE TEMP TABLE IF NOT EXISTS zz_pass (LIKE hierarchy_closure_history)`;
                await tx.$executeRaw`DELETE FROM zz_pass`;
                await tx.$executeRaw`INSERT INTO zz_pass SELECT * FROM hierarchy_closure_history WHERE tenant_id = ${T.tenantId}::uuid`;
                await tx.$executeRaw`DELETE FROM hierarchy_closure_history WHERE tenant_id = ${T.tenantId}::uuid`;
                await tx.$executeRaw`INSERT INTO hierarchy_closure_history SELECT tenant_id, tree_key, ancestor_id, descendant_id,
                  depth, valid_from - ${k}::int, valid_to - ${k}::int FROM zz_pass`;
                await tx.$executeRawUnsafe(`SET LOCAL ROLE "${apiRole}"`);
                continue;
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
                const F = op.back ? addDays(today, -op.back) : null;
                const before = F ? (await load(tx, tree)).hist : [];
                const { later } = await restructureHistory(tx, T.tenantId, tree, touched, F);
                restructures++;
                if (F && touched.length) {
                  // a back-dated change restates only what it changes (P11-B17 as decided in the B2 review)
                  const after = (await load(tx, tree)).hist;
                  const t = new Set(touched);
                  const key = (h: HistRow) =>
                    `${h.node_id}|${h.parent_id}|${h.valid_from.toISOString()}|${h.valid_to?.toISOString() ?? ''}`;
                  const others = (hs: HistRow[]) =>
                    hs
                      .filter((h) => !t.has(h.node_id))
                      .map(key)
                      .sort();
                  expect(others(after), `op ${i}: nodes the change does not touch keep their history`).toEqual(
                    others(before),
                  );
                  for (let d = addDays(today, -22); d < F; d = addDays(d, 1))
                    expect(sameMap(stateOn(after, d), stateOn(before, d)), `op ${i}: day ${d} before F`).toBe(true);
                  const cut = new Map(later.map((l) => [l.nodeId, l.from]));
                  for (const n of touched) {
                    const c = cut.get(n) ?? F;
                    expect(c >= F).toBe(true);
                    // independent of the plan: a node that stays, on a day before its last unbroken run under the
                    // parent this change replaces (another real parent, or not there), keeps that day as it was
                    const p0 = stateOn(before, today);
                    if (parent.has(n) && p0.has(n)) {
                      let run = today;
                      while (run > F) {
                        const s = stateOn(before, addDays(run, -1));
                        if (!s.has(n) || s.get(n) !== p0.get(n)) break;
                        run = addDays(run, -1);
                      }
                      for (let d = F; d < run; d = addDays(d, 1))
                        expect(
                          [stateOn(after, d).has(n), stateOn(after, d).get(n)],
                          `op ${i}: ${n} on ${d} had another real parent (run from ${run})`,
                        ).toEqual([stateOn(before, d).has(n), stateOn(before, d).get(n)]);
                    }
                    for (let d = F; d <= today; d = addDays(d, 1)) {
                      const got = stateOn(after, d);
                      if (d >= c)
                        // from its day on, the live state (removed: gone)
                        expect([got.has(n), got.get(n) ?? null], `op ${i}: ${n} on ${d} (from ${c})`).toEqual([
                          parent.has(n),
                          parent.get(n) ?? null,
                        ]);
                      // before its day, its old state
                      else
                        expect([got.has(n), got.get(n)], `op ${i}: ${n} on ${d} (old, from ${c})`).toEqual([
                          stateOn(before, d).has(n),
                          stateOn(before, d).get(n),
                        ]);
                    }
                  }
                  for (const l of later) reasons[l.reason] = (reasons[l.reason] ?? 0) + 1;
                }
                assertWhole((await load(tx, tree)).hist, addDays(today, -22), today, `op ${i}`);
              }
              await assertConsistent(tx, tree, addDays(today, -22), today, `op ${i} ${op.kind}`);
            }
            // the fill of this history block by block (three descendants per block, deleted nodes included): the
            // same closure per day as the writes above
            const ids = (
              await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM hierarchy_nodes
                WHERE tenant_id = ${T.tenantId}::uuid AND tree_key = ${tree} ORDER BY id`
            ).map((r) => r.id);
            for (let k = 0; k < ids.length; k += 3)
              await tx.$queryRaw`SELECT hierarchy_closure_history_rebuild(${tree}, NULL, ${ids.slice(k, k + 3)}::uuid[])`;
            await assertConsistent(tx, tree, addDays(today, -22), today, 'block fill');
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
    // the model met days that could not be restated as asked
    process.stderr.write(`[closure-history property] later days by reason: ${JSON.stringify(reasons)}\n`);
    expect(reasons.PARENT_LATER ?? 0).toBeGreaterThan(0);
    expect(reasons.NODE_LATER ?? 0).toBeGreaterThan(0);
    expect(reasons.MOVED_LATER ?? 0).toBeGreaterThan(0);
  }, 900_000);
  // ---- review B2 round 3: a removed node's real past (collapse / remove level) and the days of the nodes above ----
  const mk3 = async (s: WebSession, parentId: string, code: string) => {
    const r = await post(s, '/nodes', { treeKey: 'ORG_REPORTING', parentId, code, name: code, reason: 'x' });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    return r.body.data as { id: string; version: number };
  };
  const mv3 = async (s: WebSession, id: string, to: string) => {
    const n = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id } });
    const r = await post(s, `/nodes/${id}/move`, { newParentId: to, version: n.version, reason: 'x' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  };
  const levels3 = async (s: WebSession) =>
    (await get(s, '/trees/ORG_REPORTING/levels').expect(200)).body.data as { id: string; key: string }[];
  const collapseBody = (operation: string, levelId: string, today: IsoDay, back: number, extra: object = {}) => ({
    operation,
    levelId,
    effectiveFrom: addDays(today, -back),
    reason: 'x',
    ...extra,
  });
  const insertBody = (above: string, key: string, grouping: [string, string[]][], today: IsoDay, back: number) => ({
    operation: 'INSERT_MIDDLE_LEVEL',
    aboveLevelId: above,
    level: { key, labels: { en: key } },
    grouping: grouping.map(([c, k]) => ({ newNode: { code: c, name: c }, childNodeIds: k })),
    effectiveFrom: addDays(today, -back),
    reason: 'x',
  });
  const runJob = (tid: string, today: IsoDay) =>
    h.app.get(HierarchyMaintenanceJob).run({ asOf: today, asOfFixed: false, trigger: 'MANUAL', tenantId: tid });
  const dumpHistory = async (tid: string) =>
    JSON.stringify(
      await h.owner
        .$queryRaw`SELECT tree_key, ancestor_id::text, descendant_id::text, depth, valid_from::text, valid_to::text
        FROM hierarchy_closure_history WHERE tenant_id = ${tid}::uuid ORDER BY 1, 2, 3, 4, 5, 6`,
    );
  const liveIds = async (tid: string) =>
    new Set(
      (
        await h.owner.hierarchyNode.findMany({
          where: { tenantId: tid, treeKey: 'ORG_REPORTING', deletedAt: null },
          select: { id: true },
        })
      ).map((n) => n.id),
    );
  /** ancestors (nearest first) per `day|node` from the closure history */
  const chainsOf = async (tid: string, from: IsoDay, to: IsoDay) => {
    const rows = await h.owner.$queryRaw<{ a: string; d: string; f: string; t: string | null }[]>`
      SELECT ancestor_id::text AS a, descendant_id::text AS d, valid_from::text AS f, valid_to::text AS t
        FROM hierarchy_closure_history WHERE tenant_id = ${tid}::uuid AND tree_key = 'ORG_REPORTING'
         AND (valid_to IS NULL OR valid_to > valid_from) ORDER BY depth`;
    const m = new Map<string, string[]>();
    for (let d = from; d <= to; d = addDays(d, 1))
      for (const r of rows)
        if (r.f <= d && (r.t === null || r.t > d)) m.set(`${d}|${r.d}`, [...(m.get(`${d}|${r.d}`) ?? []), r.a]);
    return m;
  };
  /**
   * The property of review B2 round 3: for every day, the chain of ancestors of every node that stays — without the
   * nodes this change created or removed — is the same before and after an insert or a collapse / removal.
   */
  const guarded = async (tid: string, today: IsoDay, run: () => Promise<void>) => {
    const from = addDays(today, -60);
    const [b, nb] = [await chainsOf(tid, from, today), await liveIds(tid)];
    await run();
    const [a, na] = [await chainsOf(tid, from, today), await liveIds(tid)];
    const created = new Set([...na].filter((x) => !nb.has(x)));
    const gone = new Set([...nb].filter((x) => !na.has(x)));
    const clean = (c: string[] | undefined) => (c ?? []).filter((x) => !created.has(x) && !gone.has(x)).join('<');
    const bad: string[] = [];
    for (const k of new Set([...b.keys(), ...a.keys()])) {
      const n = k.slice(11);
      if (created.has(n) || gone.has(n)) continue;
      if (clean(b.get(k)) !== clean(a.get(k))) bad.push(`${k}: was ${clean(b.get(k))} now ${clean(a.get(k))}`);
    }
    return bad.sort();
  };
  /** HQ < ZONE Z1, Z2 < manager level (MGR, M2) < team, 40 days old */
  const seven = async (prefix: string) => {
    const T = await seedTestTenant(h, prefix);
    const tid = T.tenantId;
    const R = T.nodeIds.ORG_REPORTING!;
    await h.owner.tenant.update({ where: { id: tid }, data: { maxHierarchyLevels: 7 } });
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const today = todayIn(TZ);
    const m2 = await mk3(admin, R.root!, 'M2');
    const lv = await levels3(admin);
    await apply(
      admin,
      'ORG_REPORTING',
      insertBody(
        lv[0]!.id,
        'ZONE',
        [
          ['Z1', [R.mgr!]],
          ['Z2', [m2.id]],
        ],
        today,
        0,
      ),
    );
    await pass(tid, 40);
    const z = async (c: string) =>
      (await h.owner.hierarchyNode.findFirstOrThrow({ where: { tenantId: tid, code: c } })).id;
    const code = async (id: string) => (await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id } })).code;
    return {
      T,
      tid,
      R,
      admin,
      today,
      m2: m2.id,
      z1: await z('Z1'),
      z2: await z('Z2'),
      c: { root: await code(R.root!), mgr: await code(R.mgr!), team: await code(R.team!) },
    };
  };
  const previewOf = async (s: WebSession, body: object) => {
    const r = await post(s, '/trees/ORG_REPORTING/restructure/preview', body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data.impact.warnings as { code: string; params: Record<string, unknown> }[];
  };
  const consistent = (tid: string, today: IsoDay, label: string) =>
    withTenantTx(app, tid, async (tx) => {
      await assertConsistent(tx, 'ORG_REPORTING', addDays(today, -60), today, label);
      assertWhole((await load(tx, 'ORG_REPORTING')).hist, addDays(today, -60), today, label);
    });

  it('review B2 round 3, MUST: collapse back-dated — a real move of the removed node after the day asked holds for everything below it; its people follow it (P11-B29)', async () => {
    const s = await seven('C11Y');
    const { tid, R, admin, today, c } = s;
    // a person on the manager node, placed long before
    const placed = await h.owner.nodeUserAssignment.findMany({
      where: { tenantId: tid, nodeId: R.mgr!, effectiveTo: null },
    });
    const person =
      placed[0]?.userId ??
      (
        await h.owner.nodeUserAssignment.create({
          data: {
            tenantId: tid,
            treeKey: 'ORG_REPORTING',
            nodeId: R.mgr!,
            userId: s.T.managerId,
            isPrimary: false,
            effectiveFrom: new Date(`${addDays(today, -40)}T00:00:00Z`),
          },
        })
      ).userId;
    // the manager node really moved from Z1 to Z2 five days ago
    await mv3(admin, R.mgr!, s.z2);
    await pass(tid, 5);
    const lv = await levels3(admin);
    const body = collapseBody('COLLAPSE_MIDDLE_LEVEL', lv[2]!.id, today, 12);
    const warnings = await previewOf(admin, body);
    expect(warnings.find((w) => w.code === 'BACK_DATE_LATER')?.params.nodes).toEqual(
      expect.arrayContaining([{ nodeId: R.mgr, code: c.mgr, from: addDays(today, -5), reason: 'MOVED_LATER' }]),
    );
    const pw = warnings.find((w) => w.code === 'BACK_DATE_PEOPLE_LATER')?.params as {
      askedFrom: string;
      count: number;
      people: { userId: string; nodeId: string; from: string }[];
    };
    expect(pw.askedFrom).toBe(addDays(today, -12));
    expect(pw.people).toEqual(
      expect.arrayContaining([expect.objectContaining({ userId: person, nodeId: R.mgr, from: addDays(today, -5) })]),
    );
    const bad = await guarded(tid, today, () => apply(admin, 'ORG_REPORTING', body));
    expect(bad).toEqual([]);
    // the team: below the manager and Z1 until the manager's real move, below Z2 from that day on
    for (const d of [addDays(today, -12), addDays(today, -6)])
      expect(await ancestorsOn(tid, R.team!, d)).toEqual([c.team, c.mgr, 'Z1', c.root]);
    for (const d of [addDays(today, -5), today])
      expect(await ancestorsOn(tid, R.team!, d)).toEqual([c.team, 'Z2', c.root]);
    // the person: on the manager node until then, on Z2 from that day on
    const rows = await h.owner.nodeUserAssignment.findMany({
      where: { tenantId: tid, userId: person, nodeId: { in: [R.mgr!, s.z2] } },
      orderBy: { effectiveFrom: 'asc' },
    });
    const onMgr = rows.find((r) => r.nodeId === R.mgr && (r.effectiveTo === null || r.effectiveTo >= r.effectiveFrom));
    expect(onMgr?.effectiveTo?.toISOString().slice(0, 10)).toBe(addDays(today, -6));
    const onZ2 = rows.find((r) => r.nodeId === s.z2 && r.effectiveTo === null);
    expect(onZ2?.effectiveFrom.toISOString().slice(0, 10)).toBe(addDays(today, -5));
    await consistent(tid, today, 'collapse');
    // the job finds nothing to repair
    const d0 = await dumpHistory(tid);
    expect(await runJob(tid, today)).toMatchObject({ failed: 0, historyRepairedNodes: 0 });
    expect(await dumpHistory(tid)).toBe(d0);
  });

  it('review B2 round 3: REMOVE_LEVEL and two collapses one after the other (zone level, then manager level), back-dated over real moves', async () => {
    const s = await seven('C11V');
    const { tid, R, admin, today, c } = s;
    // the manager node moved to Z2 nine days ago, M2 moved to Z1 three days ago
    await mv3(admin, R.mgr!, s.z2);
    await pass(tid, 6);
    await mv3(admin, s.m2, s.z1);
    await pass(tid, 3);
    const lv = await levels3(admin);
    // 1. collapse the zone level 15 days back: the managers' chains (without Z1, Z2) stay the same on every day
    const b1 = await guarded(tid, today, () =>
      apply(admin, 'ORG_REPORTING', collapseBody('COLLAPSE_MIDDLE_LEVEL', lv[1]!.id, today, 15)),
    );
    expect(b1).toEqual([]);
    await consistent(tid, today, 'zone collapsed');
    // the zones were there until... the manager's real move; then the manager is below HQ directly
    expect(await ancestorsOn(tid, R.team!, addDays(today, -12))).toEqual([c.team, c.mgr, 'Z1', c.root]);
    expect(await ancestorsOn(tid, R.team!, addDays(today, -9))).toEqual([c.team, c.mgr, c.root]);
    // 2. remove the manager level 20 days back
    const lv2 = await levels3(admin);
    const mgrLevel = lv2.findIndex((l) => l.id === lv[2]!.id);
    // a middle level: every person on it is placed explicitly (here: on HQ)
    const onLevel = await h.owner.nodeUserAssignment.findMany({
      where: { tenantId: tid, nodeId: { in: [R.mgr!, s.m2] }, effectiveTo: null },
      select: { userId: true },
    });
    const users = [...new Set(onLevel.map((a) => a.userId))].map((userId) => ({ userId, toNodeId: R.root! }));
    const b2 = await guarded(tid, today, () =>
      apply(
        admin,
        'ORG_REPORTING',
        collapseBody('REMOVE_LEVEL', lv2[mgrLevel]!.id, today, 20, { reassign: { users, customers: 'PARENT' } }),
      ),
    );
    expect(b2).toEqual([]);
    await consistent(tid, today, 'manager level removed');
    // the team: below the manager until the manager's last real change, directly below HQ from then on
    expect(await ancestorsOn(tid, R.team!, addDays(today, -12))).toEqual([c.team, c.mgr, 'Z1', c.root]);
    expect(await ancestorsOn(tid, R.team!, today)).toEqual([c.team, c.root]);
    const d0 = await dumpHistory(tid);
    expect(await runJob(tid, today)).toMatchObject({ failed: 0, historyRepairedNodes: 0 });
    expect(await dumpHistory(tid)).toBe(d0);
  });

  it('review B2 round 3, point 2: after a time zone change the nodes below and their parent keep the same days; the repair rebuilds a node only where it differs', async () => {
    const s = await seven('C11Q');
    const { tid, R, admin, today } = s;
    const t2 = await mk3(admin, s.m2, 'T2');
    await pass(tid, 6);
    await mv3(admin, t2.id, R.mgr!);
    await pass(tid, 3);
    await h.owner.tenant.update({ where: { id: tid }, data: { timezone: 'Pacific/Kiritimati' } });
    await mv3(admin, t2.id, s.m2);
    await pass(tid, 2);
    await h.owner.tenant.update({ where: { id: tid }, data: { timezone: 'Asia/Kolkata' } });
    const before = await chainsOf(tid, addDays(today, -40), addDays(today, -1));
    // a server of the version before B2 moves T2 below the manager (no closure history)
    await withTenantTx(app, tid, async (tx) => {
      await tx.$executeRaw`DELETE FROM hierarchy_closure WHERE descendant_id = ${t2.id}::uuid AND ancestor_id <> ${t2.id}::uuid`;
      await tx.$executeRaw`INSERT INTO hierarchy_closure (tenant_id, tree_key, ancestor_id, descendant_id, depth)
        SELECT ${tid}::uuid, 'ORG_REPORTING', ancestor_id, ${t2.id}::uuid, depth + 1 FROM hierarchy_closure WHERE descendant_id = ${R.mgr}::uuid`;
      await tx.$executeRaw`UPDATE hierarchy_nodes SET parent_id = ${R.mgr}::uuid WHERE id = ${t2.id}::uuid`;
      await historize(tx, tid, Prisma.sql`n.id = ${t2.id}::uuid`);
    });
    expect(await runJob(tid, today)).toMatchObject({ failed: 0, historyRepairedNodes: 1 });
    expect(await runJob(tid, today)).toMatchObject({ failed: 0, historyRepairedNodes: 0 });
    // the past days of T2 (and of every other node) are those written before
    const after = await chainsOf(tid, addDays(today, -40), addDays(today, -1));
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
      (k) => (before.get(k) ?? []).join() !== (after.get(k) ?? []).join(),
    );
    expect(changed).toEqual([]);
    expect(await ancestorsOn(tid, t2.id, today)).toEqual(['T2', s.c.mgr, 'Z1', s.c.root]);
    // one parent per day, every chain equal to its parent's
    const rows = await h.owner.$queryRaw<{ a: string; d: string; depth: number; f: string; t: string | null }[]>`
      SELECT ancestor_id::text AS a, descendant_id::text AS d, depth, valid_from::text AS f, valid_to::text AS t
        FROM hierarchy_closure_history WHERE tenant_id = ${tid}::uuid AND tree_key = 'ORG_REPORTING'
         AND (valid_to IS NULL OR valid_to > valid_from)`;
    const bad: string[] = [];
    for (let d = addDays(today, -40); d <= today; d = addDays(d, 1)) {
      const on = rows.filter((r) => r.f <= d && (r.t === null || r.t > d));
      const by = new Map<string, string[][]>();
      for (const r of on) {
        const x = by.get(r.d) ?? [];
        (x[r.depth] ??= []).push(r.a);
        by.set(r.d, x);
      }
      for (const [n, x] of by) {
        for (let k = 0; k < x.length; k++) if ((x[k] ?? []).length !== 1) bad.push(`${d} ${n} depth ${k}`);
        const p = x[1]?.[0];
        if (
          p &&
          x
            .slice(1)
            .map((q) => q?.[0])
            .join() !== (by.get(p) ?? []).map((q) => q?.[0]).join()
        )
          bad.push(`${d} ${n} chain differs from its parent's`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('review B2 round 3, point 1: a node whose structure history disagrees with the tree is repaired once, then logged as an error and left alone', async () => {
    const s = await seven('C11P');
    const { tid, R, today } = s;
    // the structure history says the team is below M2, the tree says the manager
    await h.owner.$executeRaw`UPDATE hierarchy_node_history SET parent_id = ${s.m2}::uuid
      WHERE node_id = ${R.team}::uuid AND valid_to IS NULL`;
    await h.owner.$executeRaw`UPDATE hierarchy_closure_history SET valid_to = GREATEST(valid_from, ${today}::date)
      WHERE descendant_id = ${R.team}::uuid AND valid_to IS NULL`;
    const job = h.app.get(HierarchyMaintenanceJob);
    const runs = [];
    for (let i = 0; i < 3; i++)
      runs.push(await job.run({ asOf: today, asOfFixed: false, trigger: 'MANUAL', tenantId: tid }));
    expect(runs.map((r) => [r.failed, r.historyRepairedNodes])).toEqual([
      [0, 1],
      [0, 0],
      [0, 0],
    ]);
  });

  it('property (review B2 round 3): random moves, time passing, back-dated inserts and collapses — the chains of the nodes that stay never change, the history stays whole, the job changes nothing', async () => {
    let checks = 0;
    for (let run = 0; run < 6; run++) {
      let x = 7100 + run;
      const rnd = (n: number) => {
        x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff;
        return Math.floor((x / 0x7fffffff) * n) % n;
      };
      const s = await seven(`C11Z${run}`);
      const { tid, admin, today } = s;
      const log: string[] = [];
      let c = 0;
      for (let step = 0; step < 14; step++) {
        const k = rnd(10);
        const lv = await levels3(admin);
        const at = new Map(lv.map((l, i) => [l.id, i]));
        const ns = await h.owner.hierarchyNode.findMany({
          where: { tenantId: tid, treeKey: 'ORG_REPORTING', deletedAt: null },
          select: { id: true, code: true, levelId: true, parentId: true },
        });
        if (k < 4) {
          const cand = ns.filter((n) => at.get(n.levelId)! > 0);
          const n = cand[rnd(cand.length)];
          if (!n) continue;
          const ps = ns.filter((p) => at.get(p.levelId) === at.get(n.levelId)! - 1 && p.id !== n.parentId);
          if (!ps.length) continue;
          const p = ps[rnd(ps.length)]!;
          log.push(`move ${n.code}->${p.code}`);
          await mv3(admin, n.id, p.id);
        } else if (k < 6) {
          const d = 1 + rnd(3);
          log.push(`pass ${d}`);
          await pass(tid, d);
        } else if (k < 8 && lv.length < 6) {
          const ai = rnd(lv.length - 1);
          const by = new Map<string, string[]>();
          for (const n of ns)
            if (n.levelId === lv[ai + 1]!.id) by.set(n.parentId!, [...(by.get(n.parentId!) ?? []), n.id]);
          if (!by.size) continue;
          c++;
          const back = rnd(10);
          log.push(`insert below ${lv[ai]!.key} -${back}`);
          const body = insertBody(
            lv[ai]!.id,
            `L${run}${c}`,
            [...by.values()].map((v, i) => [`N${c}_${i}`, v]),
            today,
            back,
          );
          expect(await guarded(tid, today, () => apply(admin, 'ORG_REPORTING', body)), log.join('; ')).toEqual([]);
          checks++;
        } else if (lv.length > 3) {
          const li = 1 + rnd(lv.length - 2);
          const back = rnd(12);
          log.push(`collapse ${lv[li]!.key} -${back}`);
          const body = collapseBody('COLLAPSE_MIDDLE_LEVEL', lv[li]!.id, today, back);
          expect(await guarded(tid, today, () => apply(admin, 'ORG_REPORTING', body)), log.join('; ')).toEqual([]);
          checks++;
        } else continue;
        await consistent(tid, today, log.join('; '));
        const d0 = await dumpHistory(tid);
        const j = await runJob(tid, today);
        expect(j, log.join('; ')).toMatchObject({ failed: 0, historyRepairedNodes: 0 });
        expect(await dumpHistory(tid), log.join('; ')).toBe(d0);
      }
    }
    expect(checks).toBeGreaterThanOrEqual(12);
  }, 600_000);
  // ---- review of 5ad0d2b / ab9fef0: people who already sit on the target for part of the time; repair memory ----
  type Placed = { node: string; user: string; prim: boolean; f: string; t: string | null };
  const placements = (tid: string) =>
    h.owner.$queryRaw<Placed[]>`
      SELECT node_id::text AS node, user_id::text AS "user", is_primary AS prim, effective_from::text AS f,
             effective_to::text AS t
        FROM node_user_assignments WHERE tenant_id = ${tid}::uuid AND tree_key = 'ORG_REPORTING'
         AND (effective_to IS NULL OR effective_to >= effective_from)`;
  const put = (tid: string, today: IsoDay, user: string, node: string, prim: boolean, a: number, b: number | null) =>
    h.owner.nodeUserAssignment.create({
      data: {
        tenantId: tid,
        treeKey: 'ORG_REPORTING',
        nodeId: node,
        userId: user,
        isPrimary: prim,
        effectiveFrom: new Date(`${addDays(today, a)}T00:00:00Z`),
        effectiveTo: b === null ? null : new Date(`${addDays(today, b)}T00:00:00Z`),
      },
    });
  /** one person's placements as "node[*] from..to" (days relative to today), sorted */
  const shown = async (tid: string, today: IsoDay, user: string, names: Record<string, string>) => {
    const rel = (d: string) => String(Math.round((Date.parse(d) - Date.parse(today)) / 86_400_000));
    return (await placements(tid))
      .filter((q) => q.user === user)
      .map((q) => `${names[q.node] ?? q.node}${q.prim ? '*' : ''} ${rel(q.f)}..${q.t ? rel(q.t) : ''}`)
      .sort();
  };
  const onePerson = async (s: Awaited<ReturnType<typeof seven>>) => {
    await h.owner.nodeUserAssignment.deleteMany({ where: { tenantId: s.tid, treeKey: 'ORG_REPORTING' } });
    return s.T.managerId;
  };

  it('review of ab9fef0, people 1: a secondary place on the target for part of the time keeps the other days (collapse back-dated over a real move)', async () => {
    const s = await seven('C11L');
    await mv3(s.admin, s.R.mgr!, s.z2);
    await pass(s.tid, 5);
    const u = await onePerson(s);
    await put(s.tid, s.today, u, s.R.mgr!, true, -40, null);
    await put(s.tid, s.today, u, s.m2, false, -40, null);
    await apply(
      s.admin,
      'ORG_REPORTING',
      collapseBody('COLLAPSE_MIDDLE_LEVEL', (await levels3(s.admin))[2]!.id, s.today, 12),
    );
    const names = { [s.R.mgr!]: 'MGR', [s.m2]: 'M2', [s.z2]: 'Z2' };
    // the primary moves to Z2 with the manager's real move (-5); the secondary of M2 is on Z2 from F (-12) on the
    // days the primary does not cover
    expect(await shown(s.tid, s.today, u, names)).toEqual(['M2 -40..-13', 'MGR* -40..-6', 'Z2 -12..-6', 'Z2* -5..']);
  });

  it('review of ab9fef0, people 2: an open secondary moving onto a node where the person sits until a later day starts the day after', async () => {
    const s = await seven('C11K2');
    const u = await onePerson(s);
    await put(s.tid, s.today, u, s.z2, false, -40, 10);
    await put(s.tid, s.today, u, s.m2, false, -40, null);
    await apply(
      s.admin,
      'ORG_REPORTING',
      collapseBody('COLLAPSE_MIDDLE_LEVEL', (await levels3(s.admin))[2]!.id, s.today, 0),
    );
    const names = { [s.m2]: 'M2', [s.z2]: 'Z2' };
    expect(await shown(s.tid, s.today, u, names)).toEqual(['M2 -40..-1', 'Z2 -40..10', 'Z2 11..']);
  });

  it('review of ab9fef0, people 3: a secondary that gives way to a primary with an end date comes back after it', async () => {
    const s = await seven('C11K3');
    const u = await onePerson(s);
    await put(s.tid, s.today, u, s.R.mgr!, true, -40, 5);
    await put(s.tid, s.today, u, s.z1, false, -40, null);
    await apply(
      s.admin,
      'ORG_REPORTING',
      collapseBody('COLLAPSE_MIDDLE_LEVEL', (await levels3(s.admin))[2]!.id, s.today, 0),
    );
    const names = { [s.R.mgr!]: 'MGR', [s.z1]: 'Z1' };
    expect(await shown(s.tid, s.today, u, names)).toEqual(['MGR* -40..-1', 'Z1 -40..-1', 'Z1 6..', 'Z1* 0..5']);
  });

  it('review of df0494d: a secondary that a primary shortens still covers its earlier days (no OVERLAPPING_ASSIGNMENT)', async () => {
    const s = await seven('C11SS');
    const m3 = (await mk3(s.admin, s.z1, 'M3')).id;
    await pass(s.tid, 15);
    // real moves: MGR to Z2 seven days ago (17 Dec when today is 24 Dec), M3 to Z2 three days ago (21 Dec)
    await mv3(s.admin, s.R.mgr!, s.z2);
    await pass(s.tid, 4);
    await mv3(s.admin, m3, s.z2);
    await pass(s.tid, 3);
    const u = await onePerson(s);
    await put(s.tid, s.today, u, s.z2, false, -19, null);
    await put(s.tid, s.today, u, m3, true, -40, null);
    await put(s.tid, s.today, u, s.R.mgr!, false, -40, null);
    // collapse back-dated nine days (15 Dec)
    await apply(
      s.admin,
      'ORG_REPORTING',
      collapseBody('COLLAPSE_MIDDLE_LEVEL', (await levels3(s.admin))[2]!.id, s.today, 9),
    );
    const names = { [s.R.mgr!]: 'MGR', [m3]: 'M3', [s.z2]: 'Z2' };
    expect(await shown(s.tid, s.today, u, names)).toEqual(['M3* -40..-4', 'MGR -40..-8', 'Z2 -19..-4', 'Z2* -3..']);
  });

  it('property (review of ab9fef0): people on removed nodes — no place lost or invented, never two primaries, never twice on one node on a day', async () => {
    const problems: string[] = [];
    let applied = 0;
    for (let run = 0; run < 12; run++) {
      let x = 9100 + run;
      const rnd = (n: number) => {
        x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff;
        return Math.floor((x / 0x7fffffff) * n) % n;
      };
      const s = await seven(`C11PP${run}`);
      const m3 = (await mk3(s.admin, s.z1, 'M3')).id;
      await pass(s.tid, 15);
      const mg = [s.R.mgr!, s.m2, m3];
      for (let i = 0; i < 3; i++) {
        const n = mg[rnd(3)]!;
        const cur = (await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: n } })).parentId;
        await mv3(s.admin, n, cur === s.z1 ? s.z2 : s.z1);
        await pass(s.tid, 1 + rnd(4));
      }
      await h.owner.nodeUserAssignment.deleteMany({ where: { tenantId: s.tid, treeKey: 'ORG_REPORTING' } });
      const users = (await h.owner.user.findMany({ where: { tenantId: s.tid }, select: { id: true } })).map(
        (u) => u.id,
      );
      const all = [...mg, s.z1, s.z2, s.R.root!, s.R.team!];
      for (const u of users)
        for (let i = 0; i < 5; i++) {
          const a = -30 + rnd(32);
          const open = rnd(2) === 0;
          const b = a + rnd(20);
          const node = rnd(3) ? mg[rnd(3)]! : all[rnd(all.length)]!;
          // the database refuses overlapping rows of one person on one node / two primaries: skip those
          await put(s.tid, s.today, u, node, rnd(2) === 0, a, open ? null : b).catch(() => undefined);
        }
      const back = 1 + rnd(16);
      const F = addDays(s.today, -back);
      const ns = await h.owner.hierarchyNode.findMany({
        where: { tenantId: s.tid, treeKey: 'ORG_REPORTING', deletedAt: null },
        select: { id: true, parentId: true },
      });
      // the day each removed node's place counts from: its last run under its present parent, never before F
      const ch = await chainsOf(s.tid, addDays(s.today, -60), s.today);
      const start = new Map<string, IsoDay>();
      const tgt = new Map<string, string>();
      for (const n of mg) {
        const p = ns.find((q) => q.id === n)!.parentId!;
        tgt.set(n, p);
        let d: IsoDay = s.today;
        while (d > F && ch.get(`${addDays(d, -1)}|${n}`)?.[1] === p) d = addDays(d, -1);
        start.set(n, d);
      }
      const before = await placements(s.tid);
      const body = collapseBody('COLLAPSE_MIDDLE_LEVEL', (await levels3(s.admin))[2]!.id, s.today, back);
      const pv = await post(s.admin, '/trees/ORG_REPORTING/restructure/preview', body);
      if (pv.status !== 200) {
        // a person without a parent place (root level) must be chosen by hand: not this property
        expect(JSON.stringify(pv.body)).toContain('REASSIGNMENT_REQUIRED');
        continue;
      }
      const res = await post(s.admin, '/trees/ORG_REPORTING/restructure/apply', {
        ...body,
        previewToken: pv.body.data.previewToken,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      applied++;
      const after = await placements(s.tid);
      const on = (rows: Placed[], u: string, d: IsoDay) =>
        rows.filter((r) => r.user === u && r.f <= d && (r.t === null || r.t >= d));
      for (const u of users)
        for (let d = addDays(s.today, -35); d <= addDays(s.today, 20); d = addDays(d, 1)) {
          const b = on(before, u, d).map((q) => ({
            ...q,
            node: start.has(q.node) && d >= start.get(q.node)! ? tgt.get(q.node)! : q.node,
          }));
          const a = on(after, u, d);
          const label = `run ${run} F ${F} ${u.slice(0, 8)} ${d}`;
          const bp = b.find((q) => q.prim)?.node;
          const ap = a.filter((q) => q.prim);
          if (ap.length > 1) problems.push(`${label}: two primaries`);
          if (bp !== ap[0]?.node) problems.push(`${label}: primary ${bp ?? '-'} became ${ap[0]?.node ?? '-'}`);
          const [bs, as] = [new Set(b.map((q) => q.node)), new Set(a.map((q) => q.node))];
          for (const n of bs) if (!as.has(n)) problems.push(`${label}: place lost`);
          for (const n of as) if (!bs.has(n)) problems.push(`${label}: place invented`);
          if (a.length !== as.size) problems.push(`${label}: twice on one node`);
        }
    }
    expect(problems.slice(0, 10)).toEqual([]);
    expect(applied).toBeGreaterThanOrEqual(6);
  }, 600_000);

  it('review of ab9fef0, repair 1: a node that could not be repaired is repaired again once it was mended and differs again', async () => {
    const s = await seven('C11U');
    const t = s.R.team!;
    const n = async () => (await runJob(s.tid, s.today)).historyRepairedNodes;
    const brk = () => h.owner
      .$executeRaw`UPDATE hierarchy_closure_history SET valid_to = GREATEST(valid_from, ${s.today}::date)
      WHERE descendant_id = ${t}::uuid AND valid_to IS NULL AND depth > 0`;
    await h.owner.$executeRaw`UPDATE hierarchy_node_history SET parent_id = ${s.m2}::uuid
      WHERE node_id = ${t}::uuid AND valid_to IS NULL`;
    await brk();
    expect([await n(), await n(), await n()]).toEqual([1, 0, 0]);
    // mended by a real move, later broken again with a right structure history: repaired again
    await mv3(s.admin, t, s.m2);
    expect([await n(), await n()]).toEqual([0, 0]);
    await pass(s.tid, 3);
    await brk();
    expect([await n(), await n()]).toEqual([1, 0]);
    await withTenantTx(app, s.tid, async (tx) => {
      const { clos, live } = await load(tx, 'ORG_REPORTING');
      expect(diff(live, historyOn(clos, s.today))).toEqual({
        missing: [],
        extra: [],
      });
    });
  });

  it('review of ab9fef0, repair 2: a node an old server moves while a repair runs is not put on the list of nodes that cannot be repaired', async () => {
    const s = await seven('C11U2');
    const t = s.R.team!;
    const t2 = (await mk3(s.admin, s.m2, 'T2')).id;
    await pass(s.tid, 5);
    const old = (node: string, to: string) =>
      withTenantTx(app, s.tid, async (tx) => {
        await tx.$executeRaw`DELETE FROM hierarchy_closure WHERE descendant_id = ${node}::uuid AND ancestor_id <> ${node}::uuid`;
        await tx.$executeRaw`INSERT INTO hierarchy_closure (tenant_id, tree_key, ancestor_id, descendant_id, depth)
          SELECT ${s.tid}::uuid, 'ORG_REPORTING', ancestor_id, ${node}::uuid, depth + 1 FROM hierarchy_closure WHERE descendant_id = ${to}::uuid`;
        await tx.$executeRaw`UPDATE hierarchy_nodes SET parent_id = ${to}::uuid WHERE id = ${node}::uuid`;
        await historize(tx, s.tid, Prisma.sql`n.id = ${node}::uuid`);
      });
    await old(t, s.m2);
    let free!: () => void;
    const gate = new Promise<void>((r) => (free = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // the job's own repair step (private: called directly so the test can hold the lock in between)
    const job: unknown = h.app.get(HierarchyMaintenanceJob);
    const j = job as { closureHistoryCheck(t: string): Promise<number> };
    // a structure change holds the hierarchy lock while the job has found T and waits for it
    const holder = withTenantTx(
      app,
      s.tid,
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`hierarchy:${s.tid}`}, 0))`;
        locked();
        await gate;
      },
      { timeoutMs: 20_000 },
    );
    await isLocked;
    const run = j.closureHistoryCheck(s.tid);
    await new Promise((r) => setTimeout(r, 1_500));
    await old(t2, s.R.mgr!);
    free();
    await holder;
    expect(await run).toBe(1);
    expect([await j.closureHistoryCheck(s.tid), await j.closureHistoryCheck(s.tid)]).toEqual([1, 0]);
    await consistent(s.tid, s.today, 'repair 2');
  });
});
