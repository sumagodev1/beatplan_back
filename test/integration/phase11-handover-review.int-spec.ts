import { PlanChangesService } from '../../src/planning/plan-changes.service.js';
import { PlanGenerationService } from '../../src/planning/plan-generation.service.js';
import { PlansService } from '../../src/planning/plans.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { day, type HandoverFixture, handoverFixture, shift } from '../support/handover.js';
import { createHarness, describeDb, type Harness } from '../support/harness.js';

type Applies = { apply: (...a: unknown[]) => Promise<{ status: string }> };

/** Review of P11-C48 (03f5a89), findings A1–A5: what a hand-over of visits leaves behind for the next person. */
describeDb('Phase 11 — P11-C48 review: hand-over of visits', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  const generation = <T>(
    f: HandoverFixture,
    fn: (g: PlanGenerationService, tx: Parameters<Parameters<PrismaService['withTenant']>[1]>[0]) => Promise<T>,
  ) => h.app.get(PrismaService).withTenant(f.tenantId, (tx) => fn(h.app.get(PlanGenerationService), tx));
  const absorb = (f: HandoverFixture) => generation(f, (g, tx) => g.absorbWaitingIn(tx, f.tenantId, null, null, null));
  const itemsOf = (f: HandoverFixture, userId: string) =>
    h.owner.planItem.findMany({
      where: { tenantId: f.tenantId, userId, deletedAt: null, state: 'PLANNED' },
      orderBy: { createdAt: 'asc' },
    });

  describe('A2 the plan of the new person stays editable', () => {
    const edit = async (f: HandoverFixture, planId: string, body: object) => {
      const p = await h.owner.plan.findUniqueOrThrow({ where: { id: planId } });
      return f.post(`/plans/${planId}/edit`, { version: p.version, reason: 'Edit', ...body });
    };
    const add = (customerId: string, date: string) => ({ add: [{ itemType: 'VISIT', customerId, date }] });
    const codes = (r: { body: { error?: { details?: { code: string }[] } } }) =>
      (r.body.error?.details ?? []).map((d) => d.code);

    it('a duplicate and a day over the limit: other edits work, worse ones are refused', async () => {
      const f = await handoverFixture(h, 'HOA2', { customers: 40 });
      const date = shift(f.mon, 1);
      const mine = await f.plan(f.first, 'WEEK', f.mon);
      const week = await f.plan(f.taker, 'WEEK', f.mon, f.planDraft);
      for (let k = 0; k < 12; k++) await f.work(week, f.taker, date, f.customers[k]!);
      for (let k = 11; k < 24; k++) await f.work(mine, f.first, date, f.customers[k]!); // customer 11 twice, 25 visits
      await f.handOver(f.first, f.taker).expect(200);

      const other = shift(f.mon, 4);
      expect((await edit(f, week, add(f.customers[30]!, other))).status).toBe(200);
      const [own] = await h.owner.planItem.findMany({ where: { planId: week, date: day(other) } });
      expect((await edit(f, week, { update: [{ id: own!.id, patch: { timeFrom: '10:00' } }] })).status).toBe(200);
      // one more on the full day, and one more of a customer already there
      expect(codes(await edit(f, week, add(f.customers[31]!, date)))).toEqual(['CAPACITY_EXCEEDED']);
      expect(codes(await edit(f, week, add(f.customers[11]!, date)))).toEqual(['CAPACITY_EXCEEDED', 'DUPLICATE_VISIT']);
      expect(codes(await edit(f, week, add(f.customers[30]!, other)))).toEqual(['DUPLICATE_VISIT']);
      // moving an item off the full day makes it better, moving it back worse
      const item = (await h.owner.planItem.findFirstOrThrow({ where: { planId: week, customerId: f.customers[3]! } }))
        .id;
      expect((await edit(f, week, { update: [{ id: item, patch: { date: other } }] })).status).toBe(200);
      expect(codes(await edit(f, week, { update: [{ id: item, patch: { date } }] }))).toEqual(['CAPACITY_EXCEEDED']);
      // one edit that takes one visit off the full day and puts another one on it
      const free = (
        await h.owner.planItem.create({
          data: {
            tenantId: f.tenantId,
            planId: week,
            userId: f.taker,
            date: day(date),
            itemType: 'VISIT',
            state: 'PLANNED',
            customerId: f.customers[33]!,
          },
        })
      ).id;
      expect((await edit(f, week, { remove: [free], ...add(f.customers[34]!, date) })).status).toBe(200);
    });

    it('exceptions and change requests that bring other work into that week', async () => {
      const f = await handoverFixture(h, 'HOA2B', { customers: 10 });
      const date = shift(f.mon, 1);
      const mine = await f.plan(f.first, 'WEEK', f.mon);
      const week = await f.plan(f.taker, 'WEEK', f.mon);
      await f.work(week, f.taker, date, f.customers[0]!);
      await f.work(mine, f.first, date, f.customers[0]!);
      await f.handOver(f.first, f.taker).expect(200); // the duplicate stands in the taker's running plan

      const move = async (customerId: string, to: string) => {
        const w = await f.work(mine, f.first, shift(f.mon, 2), customerId);
        const p = await h.owner.plan.findUniqueOrThrow({ where: { id: mine } });
        return f.post(`/plans/${mine}/items/move`, {
          version: p.version,
          itemIds: [w.itemId],
          action: 'REASSIGN',
          userId: f.taker,
          date: to,
          reason: 'Help',
        });
      };
      const moved = await move(f.customers[1]!, shift(f.mon, 3));
      expect(moved.status, JSON.stringify(moved.body.error)).toBe(200);
      const worse = await move(f.customers[0]!, date);
      expect([worse.status, codes(worse)]).toEqual([400, ['DUPLICATE_VISIT']]);

      const p = await h.owner.plan.findUniqueOrThrow({ where: { id: week } });
      const cr = await h.owner.planChangeRequest.create({
        data: {
          tenantId: f.tenantId,
          planId: week,
          planVersion: p.version,
          reason: 'One more',
          requestedBy: f.taker,
          diff: {
            remove: [],
            update: [],
            add: [{ itemType: 'VISIT', customerId: f.customers[2]!, date: shift(f.mon, 4) }],
          },
        },
      });
      const applied = await generation(f, async (_g, tx) => {
        const c = await h.app.get(PlansService).systemCtx(tx, f.tenantId, null);
        const row = await tx.planChangeRequest.findUniqueOrThrow({ where: { id: cr.id } });
        const svc: unknown = h.app.get(PlanChangesService);
        return (svc as Applies).apply(tx, c, row, null, null);
      });
      expect(applied.status).toBe('APPROVED');
    });
  });
});
