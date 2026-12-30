import { randomUUID } from 'node:crypto';
import { addDays, type IsoDay } from '../../src/common/dates.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { PeriodFactsService } from '../../src/insights/facts/period-facts.service.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const D = (d: string) => new Date(`${d}T00:00:00.000Z`);
const PEOPLE = 300;
/** Everything of a stored row but its id and time */
const COLUMNS = Prisma.sql`tenant_id::text, period_id::text, user_id::text, customer_territory_node_id::text, edition,
  org_node_id::text, coverage_due, coverage_visited, coverage_planned, visited_not_due, no_frequency`;
const TABLES = ['customers', 'customer_history', 'customer_assignments', 'visits', 'node_user_assignments'];
type Plan = {
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: Plan[];
};

/** Coverage names the place of each person on the last day; many people must not make that the slow part. */
describeDb('Phase 11 — coverage of many people without statistics', () => {
  let h: Harness;
  let T = '';
  let today: IsoDay = '';
  /** Expected place of each person on the last day */
  const place = new Map<string, string | null>();
  const inTx = <X>(fn: (tx: Tx) => Promise<X>) => h.app.get(PrismaService).withTenant(T, fn);
  const range = () => ({ from: addDays(today, -9), to: addDays(today, -3) });
  const rows = (person: string | null = null) =>
    inTx(async (tx) => {
      const d = range();
      const sql = await h.app.get(PeriodFactsService).rangeSql(tx, T, d, d.to, person);
      const [{ 'QUERY PLAN': plan } = { 'QUERY PLAN': [] as { Plan: Plan }[] }] = await tx.$queryRaw<
        { 'QUERY PLAN': { Plan: Plan }[] }[]
      >`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) SELECT * FROM ${sql} r`;
      const list = await tx.$queryRaw<{ person: string; place: string | null; due: number }[]>`
        SELECT r.user_id::text AS person, r.org_node_id::text AS place, r.coverage_due::int AS due FROM ${sql} r`;
      return { list, plan: plan[0]!.Plan };
    });
  /** Pairs that a join row by row compared for nothing */
  const compared = (p: Plan): number =>
    (p['Rows Removed by Join Filter'] ?? 0) * (p['Actual Loops'] ?? 0) +
    (p.Plans ?? []).reduce((n, x) => n + compared(x), 0);
  /** How many rows of a table a statement read, every repetition counted */
  const read = (p: Plan, table: string): number =>
    (p['Relation Name'] === table
      ? ((p['Actual Rows'] ?? 0) + (p['Rows Removed by Filter'] ?? 0) + (p['Rows Removed by Index Recheck'] ?? 0)) *
        (p['Actual Loops'] ?? 0)
      : 0) + (p.Plans ?? []).reduce((n, x) => n + read(x, table), 0);

  beforeAll(async () => {
    h = await createHarness();
    const A = await seedTestTenant(h, 'P11CVP');
    T = A.tenantId;
    today = A.today;
    const { to: last } = range();
    const root = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { tenantId: T, treeKey: 'ORG_REPORTING', parentId: null, deletedAt: null },
    });
    const other = await h.owner.hierarchyNode.create({
      data: {
        ...{ tenantId: T, treeKey: 'ORG_REPORTING', levelId: root.levelId, parentId: root.id },
        ...{ code: 'OTHER', name: 'Other' },
      },
    });
    const users = Array.from({ length: PEOPLE }, (_, i) => ({
      ...{ id: randomUUID(), tenantId: T, employeeCode: `CVP-${i}`, name: `Person ${i}`, status: 'ACTIVE' as const },
      mobile: `8${String(i).padStart(9, '0')}`,
    }));
    await h.owner.user.createMany({ data: users });
    const start = '2026-01-01';
    // [node, from, to]; the place of the last day counts, not the one before, after, or of the other kind
    type Place = [string, IsoDay, IsoDay | null, boolean?];
    const kinds: { of: string | null; places: Place[] }[] = [
      { of: root.id, places: [[root.id, start, null]] },
      {
        of: other.id,
        places: [
          [root.id, start, addDays(last, -1)],
          [other.id, last, null],
        ],
      }, // moved on the last day
      {
        of: root.id,
        places: [
          [root.id, start, last],
          [other.id, addDays(last, 1), null],
        ],
      }, // moved a day later
      { of: null, places: [[root.id, start, addDays(last, -1)]] },
      { of: null, places: [[root.id, start, null, false]] }, // not the primary place
      { of: null, places: [] },
    ];
    const data: Prisma.NodeUserAssignmentCreateManyInput[] = [];
    users.forEach((u, i) => {
      const k = kinds[i % kinds.length]!;
      place.set(u.id, k.of);
      for (const [nodeId, from, to, isPrimary = true] of k.places)
        data.push({
          ...{ tenantId: T, treeKey: 'ORG_REPORTING', nodeId, userId: u.id, isPrimary },
          ...{ effectiveFrom: D(from), effectiveTo: to && D(to) },
        });
    });
    await h.owner.nodeUserAssignment.createMany({ data });
    await h.owner.customer.createMany({
      data: users.flatMap((u, i) =>
        [0, 1].map((n) => ({
          ...{ id: randomUUID(), tenantId: T, code: `CVP-${i}-${n}`, name: `Customer ${i} ${n}`, status: 'ACTIVE' },
          ...{ visitEveryDays: 7, assignedUserId: u.id, createdAt: D(start) },
        })),
      ),
    });
    // as right after a large import
    const own = Prisma.sql`relname = ANY(${TABLES}::text[])`;
    await h.owner.$executeRaw`DELETE FROM pg_statistic WHERE starelid IN (SELECT oid FROM pg_class WHERE ${own})`;
    await h.owner.$executeRaw`UPDATE pg_class SET reltuples = -1, relpages = 0 WHERE relkind = 'r' AND ${own}`;
  }, 120_000);
  afterAll(async () => {
    await h?.owner.$executeRawUnsafe(`ANALYZE ${TABLES.join(', ')}`);
    await h?.close();
  });

  it('each person has the place of the last day', async () => {
    const { list } = await rows();
    const mine = list.filter((r) => place.has(r.person));
    expect(new Map(mine.map((r) => [r.person, r.place]))).toEqual(place);
    expect([mine.length, new Set(mine.map((r) => r.due))]).toEqual([PEOPLE, new Set([2])]);
    const [id] = [...place].find(([, node]) => node !== null)!;
    expect((await rows(id)).list).toEqual([{ person: id, place: place.get(id), due: 2 }]);
  });

  it('the place is looked up once per person, also without statistics', async () => {
    const { plan } = await rows();
    const n = read(plan, 'node_user_assignments');
    expect(n).toBeGreaterThan(0);
    // at most two places per person here; as a joined list all places were read again for every person
    expect(n).toBeLessThanOrEqual(2 * PEOPLE);
  });

  it('the short lists of classes, frequencies and states are read once, not per customer', async () => {
    const { plan } = await rows();
    const lists = [
      ['master_values', 3, await h.owner.masterValue.count()],
      ['workflow_definitions', 1, await h.owner.workflowDefinition.count()],
    ] as const;
    for (const [table, times, all] of lists) {
      expect(all, table).toBeGreaterThan(0);
      expect(read(plan, table), table).toBeLessThanOrEqual(times * all);
    }
    expect(read(plan, 'master_values')).toBeGreaterThan(0);
  });

  it('a block of people reads its customers by their ids, also without statistics', async () => {
    const block = [...place.keys()].slice(0, 100);
    const svc = h.app.get<unknown, { blockCte: (...a: unknown[]) => Promise<Prisma.Sql> }>(PeriodFactsService);
    const [plan, customers] = await inTx(async (tx) => {
      const d = range();
      const cte = await svc.blockCte(
        tx,
        T,
        { id: '', kind: 'RANGE', start: d.from, end: d.to },
        d.to,
        block,
        'HISTORY',
      );
      const [x] = await tx.$queryRaw<{ 'QUERY PLAN': { Plan: Plan }[] }[]>`
        EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${cte} SELECT * FROM d`;
      const list = await tx.$queryRaw<{ person: string }[]>`${cte} SELECT d.user_id::text AS person FROM d`;
      return [x!['QUERY PLAN'][0]!.Plan, list];
    });
    expect(customers.length).toBe(2 * block.length);
    expect(new Set(customers.map((x) => x.person))).toEqual(new Set(block));
    // only the short lists of frequencies, classes and states; as a list 600 customers were compared with 200 ids
    expect(compared(plan)).toBeLessThan(20 * customers.length);
  });

  it('the stored rows have the same places', async () => {
    const { from, to } = range();
    const per = await h.owner.planningPeriod.create({
      data: { tenantId: T, kind: 'WEEK', startDate: D(from), endDate: D(to) },
    });
    const p = { id: per.id, kind: 'WEEK', start: from, end: to };
    await h.app.get(PeriodFactsService).writePeriod(inTx, T, p, today);
    const stored = await h.owner.kpiPeriodFact.findMany({
      where: { periodId: per.id, userId: { in: [...place.keys()] } },
    });
    expect(new Map(stored.map((f) => [f.userId, f.orgNodeId]))).toEqual(place);

    // the preview of an open week calculates the same rows into a table of its own
    const people = [...place.keys()].sort();
    const preview = await inTx(async (tx) => {
      await tx.$executeRaw`CREATE TEMP TABLE preview_rows (LIKE public.kpi_period_facts INCLUDING DEFAULTS) ON COMMIT DROP`;
      const n = await h.app.get(PeriodFactsService).blockInto(tx, T, p, to, people, 'pg_temp.preview_rows');
      expect(n).toBe(people.length);
      return tx.$queryRaw<object[]>`SELECT ${COLUMNS} FROM pg_temp.preview_rows ORDER BY user_id`;
    });
    const written = await inTx(
      (tx) => tx.$queryRaw<object[]>`SELECT ${COLUMNS} FROM kpi_period_facts
         WHERE period_id = ${per.id}::uuid AND edition = 'LIVE' AND user_id = ANY(${people}::uuid[]) ORDER BY user_id`,
    );
    expect(preview).toEqual(written);
    expect(preview[0]).toMatchObject({ coverage_due: 2 });
  });
});
