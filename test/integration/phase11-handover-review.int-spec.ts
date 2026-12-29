import pg from 'pg';
import { inject } from 'vitest';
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

  describe('A1 work handed over twice stays one visit', () => {
    it('the waiting record of the second person is closed and chained to the third', async () => {
      const f = await handoverFixture(h, 'HOA1');
      const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, shift(f.mon, 1), f.customers[0]!);
      await f.handOver(f.first, f.taker).expect(200); // the taker has no weekly plan: the work waits
      await f.handOver(f.taker, f.third).expect(200);

      const recs = await h.owner.carryForwardRecord.findMany({
        where: { tenantId: f.tenantId },
        orderBy: { chainCount: 'asc' },
      });
      expect(recs.map((r) => [r.newUserId, r.chainCount, r.toItemId, r.originItemId, r.originalUserId])).toEqual([
        [f.taker, 1, null, w.itemId, f.first],
        [f.third, 2, null, w.itemId, f.first],
      ]);
      expect(recs[0]).toMatchObject({ closedAt: expect.any(Date), supersededById: recs[1]!.id });
      expect(recs[1]).toMatchObject({ closedAt: null, decision: 'REASSIGN' });

      for (const u of [f.taker, f.third]) {
        await f.plan(u, 'WEEK', f.mon);
        await f.plan(u, 'DAY', shift(f.mon, 1));
      }
      await absorb(f);
      expect(await f.liveVisits()).toEqual([{ id: w.visitId, userId: f.third, planItemId: expect.any(String) }]);
      expect(await itemsOf(f, f.taker)).toEqual([]);
      expect((await itemsOf(f, f.third)).filter((i) => i.visitId === w.visitId)).toHaveLength(1);
    });

    it('the third person has a weekly plan: the waiting work gets its item there', async () => {
      const f = await handoverFixture(h, 'HOA1B');
      const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, shift(f.mon, 1), f.customers[0]!);
      await f.handOver(f.first, f.taker).expect(200);
      const week = await f.plan(f.third, 'WEEK', f.mon);
      await f.handOver(f.taker, f.third).expect(200);
      const [item] = await itemsOf(f, f.third);
      expect(item).toMatchObject({ planId: week, visitId: w.visitId, originItemId: w.itemId, source: 'REASSIGNED' });
      expect(await f.liveVisits()).toEqual([{ id: w.visitId, userId: f.third, planItemId: item!.id }]);
      const open = await h.owner.carryForwardRecord.findMany({ where: { tenantId: f.tenantId, closedAt: null } });
      expect(open.map((r) => [r.newUserId, r.toItemId])).toEqual([[f.third, item!.id]]);
    });

    it('the waiting work was planned meanwhile, the day not published: the item moves on with the visit', async () => {
      const f = await handoverFixture(h, 'HOA1C');
      const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, shift(f.mon, 1), f.customers[0]!);
      await f.handOver(f.first, f.taker).expect(200);
      await f.plan(f.taker, 'WEEK', f.mon);
      await absorb(f);
      expect(await itemsOf(f, f.taker)).toHaveLength(1);
      await f.plan(f.third, 'WEEK', f.mon);
      await f.handOver(f.taker, f.third).expect(200);
      expect(await itemsOf(f, f.taker)).toEqual([]);
      expect(await itemsOf(f, f.third)).toMatchObject([{ visitId: w.visitId }]);
      expect(await f.liveVisits()).toHaveLength(1);
    });
  });

  it('waiting work that a manager gives to a third person takes its visit along', async () => {
    const f = await handoverFixture(h, 'HOCF');
    const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, shift(f.mon, 1), f.customers[0]!);
    await f.handOver(f.first, f.taker).expect(200);
    const rec = await h.owner.carryForwardRecord.findFirstOrThrow({ where: { tenantId: f.tenantId } });
    const date = shift(f.mon, 2);
    const r = await f.post(`/carry-forwards/${rec.id}/reassign`, { userId: f.third, date, reason: 'Nearer' });
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    await f.plan(f.third, 'WEEK', f.mon);
    await f.plan(f.third, 'DAY', date);
    await absorb(f);
    expect(await f.liveVisits()).toEqual([{ id: w.visitId, userId: f.third, planItemId: expect.any(String) }]);
    expect((await h.owner.visit.findUniqueOrThrow({ where: { id: w.visitId } })).plannedDate).toEqual(day(date));
  });

  it('waiting work that the plan puts on another day takes its visit there', async () => {
    const f = await handoverFixture(h, 'HODAY');
    const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, shift(f.mon, 1), f.customers[0]!);
    await f.handOver(f.first, f.taker).expect(200);
    // the taker's new plan has this customer on that day already: the waiting work goes to the next free day
    const week = await f.plan(f.taker, 'WEEK', f.mon);
    await h.owner.planItem.create({
      data: {
        tenantId: f.tenantId,
        planId: week,
        userId: f.taker,
        date: day(shift(f.mon, 1)),
        itemType: 'VISIT',
        state: 'PLANNED',
        customerId: f.customers[0]!,
      },
    });
    await f.plan(f.taker, 'DAY', shift(f.mon, 2));
    await absorb(f);
    expect(await f.liveVisits()).toEqual([{ id: w.visitId, userId: f.taker, planItemId: expect.any(String) }]);
    expect((await h.owner.visit.findUniqueOrThrow({ where: { id: w.visitId } })).plannedDate).toEqual(
      day(shift(f.mon, 2)),
    );
  });

  it('the day of the new person is generated and published after the hand-over: still one visit', async () => {
    const f = await handoverFixture(h, 'HOPUB');
    const date = shift(f.mon, 1);
    const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, date, f.customers[0]!);
    const week = await f.plan(f.taker, 'WEEK', f.mon);
    await f.handOver(f.first, f.taker).expect(200);
    await generation(f, async (g, tx) => {
      await g.generateDailyIn(tx, f.tenantId, date, [f.taker], null);
      await g.publishDailyIn(tx, f.tenantId, date, { ownerIds: [f.taker] }, null);
    });
    const items = await itemsOf(f, f.taker);
    const copy = items.find((i) => i.planId !== week)!;
    expect(items).toHaveLength(2);
    expect(await f.liveVisits()).toEqual([{ id: w.visitId, userId: f.taker, planItemId: copy.id }]);
    expect(items.map((i) => [i.id === copy.id, i.visitId]).sort()).toEqual([
      [false, null],
      [true, w.visitId],
    ]);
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

  it('A3 the answer names duplicates and days over the limit, in the preview too', async () => {
    const f = await handoverFixture(h, 'HOA3', { customers: 40 });
    const date = shift(f.mon, 1);
    const mine = await f.plan(f.first, 'WEEK', f.mon);
    const week = await f.plan(f.taker, 'WEEK', f.mon);
    for (let k = 0; k < 12; k++) await f.work(week, f.taker, date, f.customers[k]!);
    for (let k = 11; k < 24; k++) await f.work(mine, f.first, date, f.customers[k]!);
    await f.work(mine, f.first, shift(f.mon, 2), f.customers[0]!); // an ordinary day: no warning
    const max = 20;
    const want = [
      {
        code: 'CAPACITY_EXCEEDED',
        params: { group: 'visits', toUserId: f.taker, date, planned: 25, max },
      },
      {
        code: 'DUPLICATE_VISIT',
        params: { group: 'visits', toUserId: f.taker, date, count: 1, customerIds: [f.customers[11]!] },
      },
    ];
    const preview = await f.handOver(f.first, f.taker, '/preview');
    expect(preview.status, JSON.stringify(preview.body.error)).toBe(200);
    expect(preview.body.data.warnings).toEqual(want);
    expect(await h.owner.visit.count({ where: { tenantId: f.tenantId, userId: f.first, deletedAt: null } })).toBe(14);
    const exit = await f.post(`/employees/${f.first}/exit`, {
      kind: 'EXIT',
      reassignments: [{ group: 'visits', mode: 'REASSIGN', toUserId: f.taker }],
      reason: 'Left',
    });
    expect(exit.status, JSON.stringify(exit.body.error)).toBe(200);
    expect(
      (exit.body.data.warnings as { params: { group?: string; toUserId?: string } }[]).filter((w) => w.params.toUserId),
    ).toEqual(want);
  });

  it('A3 without a weekly plan of the new person the waiting work is counted', async () => {
    const f = await handoverFixture(h, 'HOA3B', { customers: 30 });
    const date = shift(f.mon, 1);
    const mine = await f.plan(f.first, 'WEEK', f.mon);
    for (let k = 0; k < 21; k++) await f.work(mine, f.first, date, f.customers[k]!);
    const r = await f.handOver(f.first, f.taker).expect(200);
    expect(r.body.data.warnings).toEqual([
      { code: 'CAPACITY_EXCEEDED', params: { group: 'visits', toUserId: f.taker, date, planned: 21, max: 20 } },
    ]);
  });

  it('A4 the plan of the new person ends while the hand-over waits for it: the work waits', async () => {
    const f = await handoverFixture(h, 'HOA4');
    const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, shift(f.mon, 1), f.customers[0]!);
    const week = await f.plan(f.taker, 'WEEK', f.mon);
    const other = new pg.Client({ connectionString: inject('ownerUrl') });
    await other.connect();
    await other.query('BEGIN');
    await other.query('UPDATE plans SET status = $2 WHERE id = $1', [week, f.planEnded.status]);
    const pending = f.handOver(f.first, f.taker).then((r) => r);
    for (let k = 0; k < 100; k++) {
      const { rows } = await other.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (rows.length) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await other.query('COMMIT');
    await other.end();
    expect((await pending).status).toBe(200);
    expect(await h.owner.planItem.count({ where: { planId: week } })).toBe(0);
    expect(await f.liveVisits()).toEqual([{ id: w.visitId, userId: f.taker, planItemId: null }]);
    const recs = await h.owner.carryForwardRecord.findMany({ where: { tenantId: f.tenantId } });
    expect(recs).toMatchObject([{ newUserId: f.taker, toItemId: null, closedAt: null }]);
  });

  it('A5 the stops keep their order: day, old stop number, time', async () => {
    const f = await handoverFixture(h, 'HOA5', { customers: 12 });
    const mine = await f.plan(f.first, 'WEEK', f.mon);
    const week = await f.plan(f.taker, 'WEEK', f.mon);
    const want: string[] = [];
    // created in the opposite order; the last two have no stop number, only a time
    const stops: [number | null, string | null][] = [
      [null, '16:00'],
      [null, '09:00'],
      ...Array.from({ length: 8 }, (_, i): [number, null] => [8 - i, null]),
    ];
    const made: { itemId: string; seq: number | null; time: string | null }[] = [];
    for (const [i, [sequence, timeFrom]] of stops.entries()) {
      const { itemId } = await f.work(mine, f.first, shift(f.mon, 1), f.customers[i]!, { sequence, timeFrom });
      made.push({ itemId, seq: sequence, time: timeFrom });
    }
    want.push(
      ...made
        .filter((m) => m.seq !== null)
        .sort((a, b) => a.seq! - b.seq!)
        .map((m) => m.itemId),
      made[1]!.itemId,
      made[0]!.itemId,
    );
    await f.handOver(f.first, f.taker).expect(200);
    const got = await h.owner.planItem.findMany({ where: { planId: week }, orderBy: { sequence: 'asc' } });
    expect(got.map((i) => i.originItemId)).toEqual(want);
    expect(got.map((i) => i.sequence)).toEqual(want.map((_, i) => i + 1));
  });
});
