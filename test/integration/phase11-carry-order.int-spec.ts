import { randomUUID } from 'node:crypto';
import { ExceptionsService } from '../../src/planning/exceptions.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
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
