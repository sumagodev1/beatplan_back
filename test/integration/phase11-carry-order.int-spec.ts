import { randomUUID } from 'node:crypto';
import { ExceptionsService } from '../../src/planning/exceptions.service.js';
import { PlanGenerationService } from '../../src/planning/plan-generation.service.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
import { day, handoverFixture, type HandoverFixture } from '../support/handover.js';
import {
  createHarness,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
type Plan = { id: string; items: { id: string; customerId: string }[] };

/**
 * Week closure (P11-B189): visits of one day carried to the same new day keep their earlier order (plan, day, stop),
 * whatever the ids of their exceptions; the same closure gives the same stop numbers every time.
 */
describeDb('Phase 11 — carried visits keep their order', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let mgr: WebSession;
  let week: Plan;
  let next: Plan;
  let nextDay = '';
  const send = (path: string, body: object) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...mgr.headers, 'Idempotency-Key': randomUUID() })
      .send(body);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'CFO');
    mgr = await webLogin(h, A.code, '9876543211');
    // every day a working day: the new day is the same weekday a week later
    await h.owner.weeklyOff.deleteMany({ where: { tenantId: A.tenantId } });
    await h.owner.approvalRule.updateMany({ where: { tenantId: A.tenantId }, data: { status: 'INACTIVE' } });
    const plan = async (date: string, customers: string[]) => {
      const r = await send('/admin/plans', {
        kind: 'WEEK',
        date,
        ownerUserId: A.userId,
        items: customers.map((customerId) => ({ itemType: 'VISIT', customerId, date })),
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.data as Plan;
    };
    week = await plan(A.today, [A.customerIds[0]!, A.customerIds[1]!, A.customerIds[2]!]);
    nextDay = shift(A.today, 7);
    next = await plan(nextDay, [A.customerIds[3]!]);
  });
  afterAll(async () => h?.close());

  it('three visits of one day, exceptions written in mixed order: the stops keep their order, twice the same', async () => {
    const o = h.owner;
    // the stops of the day: customer 0 first, 1 second, 2 third
    const items = A.customerIds.slice(0, 3).map((c) => week.items.find((i) => i.customerId === c)!);
    for (const [k, i] of items.entries()) await o.planItem.update({ where: { id: i.id }, data: { sequence: k + 1 } });
    // the ids of the exceptions in the opposite order of the stops, written in yet another order
    const ids = [randomUUID(), randomUUID(), randomUUID()].sort().reverse();
    for (const k of [1, 2, 0])
      await o.exceptionEvent.create({
        data: {
          id: ids[k]!,
          tenantId: A.tenantId,
          kind: 'MISSED',
          userId: A.userId,
          customerId: A.customerIds[k]!,
          planItemId: items[k]!.id,
          date: new Date(`${A.today}T00:00:00Z`),
          source: 'JOB',
        },
      });
    const close = () =>
      h.app
        .get(PrismaService)
        .withTenant(A.tenantId, async (tx) => {
          const r = await h.app
            .get(ExceptionsService)
            .carryForwardBulk(tx, A.tenantId, A.today, A.today, null, 7, A.today);
          const rows = await tx.planItem.findMany({
            where: { planId: next.id, deletedAt: null },
            orderBy: { sequence: 'asc' },
            select: { customerId: true, sequence: true, date: true },
          });
          // taken back: the same closure once more
          throw Object.assign(new Error('taken back'), {
            got: {
              carried: r.carried,
              rows: rows.map((x) => [x.customerId, x.sequence, x.date?.toISOString().slice(0, 10)]),
            },
          });
        })
        .catch((e: { got?: unknown }) => {
          if (!e.got) throw e;
          return e.got;
        });
    const first = await close();
    expect(first).toEqual({
      carried: 3,
      rows: [
        [A.customerIds[3], 1, nextDay],
        [A.customerIds[0], 2, nextDay],
        [A.customerIds[1], 3, nextDay],
        [A.customerIds[2], 4, nextDay],
      ],
    });
    expect(await close()).toEqual(first);
  });
});

/**
 * a24b on f5a42e9 (P11-B189): the order of carried stops never follows the random id of a plan, and work that waits for
 * a week without a plan keeps its order when it is added later.
 */
describeDb('Phase 11 — carried visits keep their order over several plans and when they wait', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h?.close());
  type F = HandoverFixture;
  const inT = <T>(f: F, fn: (tx: Tx) => Promise<T>) => h.app.get(PrismaService).withTenant(f.tenantId, fn);
  const close = (f: F, mon: string) =>
    inT(f, async (tx) => {
      const x = h.app.get(ExceptionsService);
      await x.flagPendingBulk(tx, f.tenantId, mon, shift(mon, 6));
      return x.carryForwardBulk(tx, f.tenantId, mon, shift(mon, 6), null, 7, f.A.today);
    });
  const mondayOf = (d: string) => shift(d, -((day(d).getUTCDay() + 6) % 7));
  /** the customers of a plan by day and stop, as their numbers in the fixture */
  const order = async (f: F, planId: string, date?: string) => {
    const n = new Map(f.customers.map((c, i) => [c, i]));
    const rows = await h.owner.planItem.findMany({
      where: { planId, deletedAt: null, ...(date ? { date: day(date) } : {}) },
      orderBy: [{ date: 'asc' }, { sequence: 'asc' }],
    });
    return rows.map((x) => n.get(x.customerId!));
  };
  /** own daily plans on `days` days from `from`, two stops each written in the order 2, 1 */
  const ownDays = async (f: F, from: string, days: number) => {
    for (let d = 0; d < days; d++) {
      const p = await f.plan(f.first, 'DAY', shift(from, d));
      await h.owner.plan.update({ where: { id: p }, data: { origin: 'OWN' } });
      for (const s of [2, 1]) await f.work(p, f.first, shift(from, d), f.customers[d * 2 + s - 1]!, { sequence: s });
    }
  };

  it('own daily plans of six days, closed late: all on today in the order of their days and stops', async () => {
    const f = await handoverFixture(h, 'CFA', { customers: 12 });
    await h.owner.weeklyOff.deleteMany({ where: { tenantId: f.tenantId } });
    const old = shift(mondayOf(f.A.today), -14);
    const target = await f.plan(f.first, 'WEEK', mondayOf(f.A.today));
    await ownDays(f, old, 6);
    await close(f, old);
    expect(await order(f, target)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  }, 120_000);

  it('several days moved past holidays onto one day keep the order of their days and stops', async () => {
    const f = await handoverFixture(h, 'CFB', { customers: 6 });
    await h.owner.weeklyOff.deleteMany({ where: { tenantId: f.tenantId } });
    const mon = f.mon;
    const next = shift(mon, 7);
    const target = await f.plan(f.first, 'WEEK', next);
    const cal = await h.owner.calendar.findFirstOrThrow({ where: { tenantId: f.tenantId, isDefault: true } });
    for (const d of [0, 1])
      await h.owner.holiday.create({
        data: {
          tenantId: f.tenantId,
          calendarId: cal.id,
          date: day(shift(next, d)),
          name: `H${d}`,
          typeCode: 'NATIONAL',
        },
      });
    await ownDays(f, mon, 3);
    await close(f, mon);
    expect(await order(f, target, shift(next, 2))).toEqual([0, 1, 2, 3, 4, 5]);
  }, 120_000);

  it('a next week without a plan: the work waits and is added later in its earlier order', async () => {
    const f = await handoverFixture(h, 'CFC', { customers: 12 });
    await h.owner.weeklyOff.deleteMany({ where: { tenantId: f.tenantId } });
    const mon = f.mon;
    const from = await f.plan(f.first, 'WEEK', mon);
    for (const s of [7, 3, 11, 1, 9, 5, 12, 2, 8, 4, 10, 6])
      await f.work(from, f.first, mon, f.customers[s - 1]!, { sequence: s });
    await close(f, mon);
    const to = await f.plan(f.first, 'WEEK', shift(mon, 7));
    await inT(f, (tx) => h.app.get(PlanGenerationService).absorbWaitingIn(tx, f.tenantId, null, [to], null));
    expect(await order(f, to)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  }, 120_000);
});
