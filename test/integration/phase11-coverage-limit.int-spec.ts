import { randomUUID } from 'node:crypto';
import { addDays, type IsoDay } from '../../src/common/dates.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { PeriodFactsService } from '../../src/insights/facts/period-facts.service.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
import { type CoverageDays, type CoverageRow, coverageBothWays, expectSameCoverage } from '../support/coverage.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const D = (d: string) => new Date(`${d}T00:00:00.000Z`);
const at = (d: string) => new Date(`${d}T06:00:00.000Z`);
const N = 400;
const NEW = ['customers', 'customer_history', 'customer_assignments', 'visits'];

/**
 * Coverage reads only the visits that can change it: one that lies a whole interval before the end leaves the customer
 * due, exactly as no visit at all. The same statement over all visits must say the same for every customer, and so
 * must the stored rows.
 */
describeDb('Phase 11 — coverage reads only the visits that count', () => {
  let h: Harness;
  let T = '';
  let today: IsoDay = '';
  let ranges: CoverageDays[] = [];
  let week: CoverageDays;
  const byCode = new Map<string, string>();
  let seed = 11;
  const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;

  type Cust = Partial<Prisma.CustomerCreateManyInput>;
  const customers: (Cust & { id: string })[] = [];
  const visits: { customerId: string; day: IsoDay; status?: string; flags?: string[] }[] = [];
  const history: { customerId: string; createdAt: Date; changes: object[] }[] = [];
  const assignments: { customerId: string; userId: string | null; validFrom: Date; validTo?: Date }[] = [];
  let people: string[] = [];

  const customer = (code: string, over: Cust = {}) => {
    const id = randomUUID();
    byCode.set(code, id);
    customers.push({ id, code, name: code, status: 'ACTIVE', createdAt: at('2025-01-01'), ...over });
    return id;
  };

  beforeAll(async () => {
    h = await createHarness();
    const A = await seedTestTenant(h, 'P11CVL');
    T = A.tenantId;
    today = A.today;
    people = [A.userId, A.managerId];
    const range = (from: number, to: number): CoverageDays => ({
      from: addDays(today, from),
      to: addDays(today, to),
      last: addDays(today, Math.min(to, 0)),
    });
    // the last week that ended yesterday is stored with its inputs; the running one ends after today
    const past = range(-7, -1);
    const per = await h.owner.planningPeriod.create({
      data: { tenantId: T, kind: 'WEEK', startDate: D(past.from), endDate: D(past.to) },
    });
    week = { ...past, id: per.id };
    ranges = [range(0, 0), range(-1, -1), range(-3, 3), range(-29, 0), range(-59, -30), range(-90, -61), past];

    // ── by hand: the edges for the week that ended yesterday, interval 14 ──
    const end = past.to;
    const fixed = (code: string, days: number[], over: Cust = {}) => {
      const id = customer(code, { visitEveryDays: 14, assignedUserId: people[0], ...over });
      for (const x of days) visits.push({ customerId: id, day: addDays(end, -x) });
      return id;
    };
    fixed('never', []);
    fixed('day-after', [13]);
    fixed('on-the-limit', [14]);
    fixed('day-before', [15]);
    fixed('long-ago', [200, 300]);
    fixed('long-ago-and-in-week', [200, 2]);
    fixed('day-after-and-in-week', [13, 2]);
    fixed('first-day-of-week', [6]);
    fixed('last-day-before-week', [7]);
    fixed('interval-shorter-than-week', [7], { visitEveryDays: 3 });
    fixed('no-interval', [200, 2], { visitEveryDays: null });
    fixed('from-class', [30], { visitEveryDays: null, customerClass: 'C' });
    fixed('from-class-day-after', [29], { visitEveryDays: null, customerClass: 'C' });
    fixed('beyond-the-calendar', [400], { visitEveryDays: null, visitFrequency: 'RARE' });
    // 30 days until two days ago, 7 since then: the week still counts with 30
    const changed = (code: string, days: number[]) =>
      history.push({
        customerId: fixed(code, days, { visitEveryDays: 7 }),
        createdAt: at(addDays(today, 0)),
        changes: [{ field: 'visitEveryDays', from: 30, to: 7 }],
      });
    changed('changed-later-day-after', [29]);
    changed('changed-later-on-the-limit', [30]);
    // given to somebody else, and active again, in the week
    const moved = fixed('moved-in-week', [40]);
    assignments.push(
      { customerId: moved, userId: people[1]!, validFrom: at('2025-01-01'), validTo: at(addDays(end, -3)) },
      { customerId: moved, userId: people[0]!, validFrom: at(addDays(end, -3)) },
    );
    history.push({
      customerId: fixed('active-again', [40]),
      createdAt: at(addDays(end, -3)),
      changes: [{ field: 'status', from: 'INACTIVE', to: 'ACTIVE' }],
    });
    history.push({
      customerId: fixed('closed-later', [40], { status: 'INACTIVE' }),
      createdAt: at(today),
      changes: [{ field: 'status', from: 'ACTIVE', to: 'INACTIVE' }],
    });

    // ── at random: intervals of the customer, the frequency, the class or none, visits around their own limits ──
    const days: Record<string, number> = { WEEKLY: 7, FORTNIGHTLY: 14, MONTHLY: 30, A: 7, B: 14, C: 30 };
    for (let i = 0; i < N; i++) {
      const kind = rnd(5);
      const own = 1 + rnd(90);
      const freq = ['WEEKLY', 'FORTNIGHTLY', 'MONTHLY'][rnd(3)]!;
      const cls = ['A', 'B', 'C'][rnd(3)]!;
      const [fields, every] = (
        [
          [{ visitEveryDays: own }, own],
          [{ visitEveryDays: own, visitFrequency: freq, customerClass: cls }, own],
          [{ visitFrequency: freq, customerClass: cls }, days[freq]!],
          [{ customerClass: cls }, days[cls]!],
          [{}, 0],
        ] as [Cust, number][]
      )[kind]!;
      const id = customer(`R${i}`, {
        ...fields,
        assignedUserId: [people[0], people[1], null][rnd(3)],
        createdAt: rnd(8) ? at('2025-01-01') : at(addDays(today, -rnd(60))),
        status: rnd(12) ? 'ACTIVE' : 'INACTIVE',
      });
      for (const r of ranges)
        for (const off of [-1, 0, 1]) if (!rnd(5)) visits.push({ customerId: id, day: addDays(r.to, off - every) });
      for (let k = rnd(4); k > 0; k--)
        visits.push({
          customerId: id,
          day: addDays(today, -rnd(250)),
          ...(rnd(4) ? {} : { status: 'CANCELLED' }),
          ...(rnd(6) ? {} : { flags: ['UNPLANNED_REJECTED'] }),
        });
      if (!rnd(4))
        history.push({
          customerId: id,
          createdAt: at(addDays(today, -rnd(70))),
          changes: [
            { field: 'visitEveryDays', from: rnd(3) ? 1 + rnd(90) : null, to: fields.visitEveryDays ?? null },
            ...(rnd(2) ? [{ field: 'customerClass', from: 'B', to: fields.customerClass ?? null }] : []),
          ],
        });
      if (!rnd(4))
        assignments.push({ customerId: id, userId: people[rnd(2)]!, validFrom: at(addDays(today, -rnd(70))) });
    }

    // as right after a large import: no statistics yet. The visits as a list of its own took 20 s here (a test: 30 s)
    for (const t of NEW) await h.owner.$executeRawUnsafe(`ALTER TABLE ${t} SET (autovacuum_enabled = off)`);
    // an interval that reaches further back than dates go
    const list = await h.owner.masterList.findFirstOrThrow({ where: { tenantId: T, key: 'visit_frequency' } });
    await h.owner.masterValue.create({
      data: { tenantId: T, listId: list.id, code: 'RARE', labels: { en: 'Rare' }, metadata: { everyNDays: 3_000_000 } },
    });
    await h.owner.customer.createMany({
      data: customers.map((c) => ({ ...c, tenantId: T })) as Prisma.CustomerCreateManyInput[],
    });
    await h.owner.visit.createMany({
      data: visits.map((v) => ({
        id: randomUUID(),
        tenantId: T,
        customerId: v.customerId,
        userId: people[0]!,
        plannedDate: D(v.day),
        sequence: 1,
        workflowVersion: 1,
        status: v.status ?? 'COMPLETED',
        flags: v.flags ?? [],
      })),
    });
    const versions = new Map<string, number>();
    await h.owner.customerHistory.createMany({
      data: history.map((x) => {
        const version = (versions.get(x.customerId) ?? 1) + 1;
        versions.set(x.customerId, version);
        return { ...x, tenantId: T, version, action: 'UPDATED', source: 'WEB' };
      }),
    });
    await h.owner.customerAssignment.createMany({ data: assignments.map((x) => ({ ...x, tenantId: T })) });
  }, 120_000);
  afterAll(async () => {
    for (const t of NEW) await h?.owner.$executeRawUnsafe(`ALTER TABLE ${t} RESET (autovacuum_enabled)`);
    await h?.close();
  });

  it('exactly on the limit, a day before and a day after it, and what happened in the week', async () => {
    const [whole] = await coverageBothWays(h, T, week, 'HISTORY');
    const of = (rows: CoverageRow[], code: string) => {
      const x = rows.find((r) => r.id === byCode.get(code));
      return x && [x.due, x.visited, x.every];
    };
    const expected: Record<string, [boolean, boolean, number | null] | undefined> = {
      never: [true, false, 14],
      'day-after': [false, false, 14],
      'on-the-limit': [true, false, 14],
      'day-before': [true, false, 14],
      'long-ago': [true, false, 14],
      'long-ago-and-in-week': [true, true, 14],
      'day-after-and-in-week': [false, true, 14],
      'first-day-of-week': [true, true, 14],
      'last-day-before-week': [false, false, 14],
      'interval-shorter-than-week': [true, false, 3],
      'no-interval': [false, true, null],
      'from-class': [true, false, 30],
      'from-class-day-after': [false, false, 30],
      'beyond-the-calendar': [false, false, 3_000_000],
      'changed-later-day-after': [false, false, 30],
      'changed-later-on-the-limit': [true, false, 30],
      'moved-in-week': [true, false, 14],
      'active-again': [true, false, 14],
      'closed-later': [true, false, 14],
    };
    for (const rows of [whole!.all, whole!.counted])
      expect(Object.fromEntries(Object.keys(expected).map((k) => [k, of(rows, k)]))).toEqual(expected);
    expect(whole!.counted.find((r) => r.id === byCode.get('moved-in-week'))!.person).toBe(people[0]);
  });

  it(`${N} customers at random, seven ranges, every way of asking: the same as from all visits`, async () => {
    // many customers whose visits were all left out: otherwise nothing is proven
    expect(await expectSameCoverage(h, T, ranges, ['HISTORY', false])).toBeGreaterThan(N);
  }, 120_000);

  it('the stored week, from the inputs kept at its end: the same rows as from all visits', async () => {
    const inTx = <X>(fn: (tx: Tx) => Promise<X>) => h.app.get(PrismaService).withTenant(T, fn);
    const p = { id: week.id!, kind: 'WEEK', start: week.from, end: week.to };
    await h.app.get(PeriodFactsService).writePeriod(inTx, T, p, today);
    expect(await expectSameCoverage(h, T, [week], [true])).toBeGreaterThan(0);
    const [whole] = await coverageBothWays(h, T, week, true);
    const counts = new Map<string, number[]>();
    for (const x of whole!.all) {
      const key = `${x.person}|${x.territory}|${x.place}`;
      const n = counts.get(key) ?? [0, 0, 0, 0, 0];
      const add = [
        x.due,
        x.due && x.visited,
        x.due && x.planned,
        x.every !== null && x.exists && !x.due && x.visited,
        x.every === null && x.exists,
      ];
      counts.set(
        key,
        n.map((v, i) => v + Number(add[i])),
      );
    }
    const stored = await h.owner.kpiPeriodFact.findMany({
      where: { tenantId: T, periodId: week.id!, edition: 'LIVE' },
    });
    expect(
      new Map(
        stored.map((f) => [
          `${f.userId}|${f.customerTerritoryNodeId}|${f.orgNodeId}`,
          [f.coverageDue, f.coverageVisited, f.coveragePlanned, f.visitedNotDue, f.noFrequency],
        ]),
      ),
    ).toEqual(counts);
  });
});
