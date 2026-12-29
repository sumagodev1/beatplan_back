import { randomUUID } from 'node:crypto';
import { type HandoverFixture, handoverFixture, shift } from '../support/handover.js';
import { createHarness, describeDb, type Harness, webLogin } from '../support/harness.js';

type Warning = { code: string; date: string; customers: { id: string; name: string | null }[] };

/**
 * P11-C50: submitting a plan is never refused because of work others put into it; the approver and the plan's history
 * get a warning instead. An item that carries its visit (handed over before the day was planned) keeps it.
 */
describeDb('Phase 11 — P11-C50: submitting a plan after a hand-over', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  const version = async (planId: string) => (await h.owner.plan.findUniqueOrThrow({ where: { id: planId } })).version;
  const submit = async (f: HandoverFixture, planId: string) =>
    f.post(`/plans/${planId}/transitions`, { version: await version(planId), action: 'submit' });
  const edit = async (f: HandoverFixture, planId: string, body: object) =>
    f.post(`/plans/${planId}/edit`, { version: await version(planId), reason: 'Edit', ...body });
  const submitRow = (planId: string) =>
    h.owner.planVersion.findFirstOrThrow({ where: { planId, action: 'SUBMIT' }, orderBy: { createdAt: 'desc' } });
  /** the taker works where the first person does: one level below the manager, who approves weekly plans */
  const fixture = async (code: string) => {
    const f = await handoverFixture(h, code, { customers: 40 });
    const { nodeId } = await h.owner.nodeUserAssignment.findFirstOrThrow({
      where: { userId: f.first, treeKey: 'ORG_REPORTING', effectiveTo: null },
    });
    await h.owner.nodeUserAssignment.updateMany({
      where: { userId: f.taker, treeKey: 'ORG_REPORTING' },
      data: { nodeId },
    });
    return f;
  };
  /** the taker's draft week with `own` visits of their own on `date`, and `more` handed over by the first person */
  const setup = async (code: string, own: number, more: number[]) => {
    const f = await fixture(code);
    const date = shift(f.mon, 1);
    const week = await f.plan(f.taker, 'WEEK', f.mon, f.planDraft);
    const mine = await f.plan(f.first, 'WEEK', f.mon);
    for (let k = 0; k < own; k++) await f.work(week, f.taker, date, f.customers[k]!);
    for (const k of more) await f.work(mine, f.first, date, f.customers[k]!);
    await f.handOver(f.first, f.taker).expect(200);
    return { f, date, week };
  };

  it('18 own and 5 handed over, limit 20: submitted; approver and history see day, number, limit, customers', async () => {
    const { f, date, week } = await setup('HOS1', 18, [30, 31, 32, 33, 34]);
    const sent = await submit(f, week);
    expect(sent.status, JSON.stringify(sent.body.error)).toBe(200);
    const want = [
      {
        code: 'CAPACITY_EXCEEDED',
        date,
        planned: 23,
        max: 20,
        customers: [30, 31, 32, 33, 34].map((k) => ({ id: f.customers[k], name: `Customer ${k}` })),
      },
    ];
    const sorted = (w: unknown) =>
      (w as Warning[]).map((x) => ({ ...x, customers: [...x.customers].sort((a, b) => (a.name! < b.name! ? -1 : 1)) }));
    const history = (sent.body.data.versions as { action: string; warnings: Warning[] }[]).find(
      (v) => v.action === 'SUBMIT',
    )!;
    expect(sorted(history.warnings)).toEqual(want);

    const plan = await h.owner.plan.findUniqueOrThrow({ where: { id: week } });
    const web = await webLogin(h, f.A.code, '9876543211');
    const path = `/api/v1/approvals/requests/${plan.approvalRequestId}`;
    const seen = await h.http().get(path).set(web.headers).expect(200);
    expect(sorted(seen.body.data.record.data.warnings)).toEqual(want);
    const done = await h
      .http()
      .post(`${path}/actions`)
      .set({ ...web.headers, 'Idempotency-Key': randomUUID() })
      .send({ action: 'APPROVE', operationId: randomUUID(), version: seen.body.data.version });
    expect(done.status, JSON.stringify(done.body.error)).toBe(201);
    const after = await h.owner.plan.findUniqueOrThrow({ where: { id: week } });
    expect(after.approvedAt).not.toBeNull();
  });

  it('21 own and 5 handed over: refused, because of the 21', async () => {
    const { f, date, week } = await setup('HOS2', 21, [30, 31, 32, 33, 34]);
    const r = await submit(f, week);
    expect(r.status).toBe(400);
    expect(r.body.error.details).toMatchObject([{ code: 'CAPACITY_EXCEEDED', params: { date, planned: 21, max: 20 } }]);
  });

  it('a customer twice: own + handed over is a warning, two own are refused and named', async () => {
    const { f, date, week } = await setup('HOS3', 2, [1]);
    await h.owner.planItem.updateMany({ where: { planId: week, source: 'MANUAL' }, data: { createdBy: f.taker } });
    const item = { itemType: 'VISIT', customerId: f.customers[0]!, date: shift(date, 1) };
    // two own visits of one customer, stored past the edit rule
    for (let k = 0; k < 2; k++) await f.work(week, f.taker, item.date, item.customerId);
    const refused = await submit(f, week);
    expect(refused.status).toBe(400);
    expect(refused.body.error.details).toMatchObject([
      { code: 'DUPLICATE_VISIT', params: { date: item.date, customerId: f.customers[0], customerName: 'Customer 0' } },
    ]);
    await h.owner.planItem.updateMany({
      where: { planId: week, customerId: item.customerId, date: new Date(item.date) },
      data: { deletedAt: new Date() },
    });
    expect((await submit(f, week)).status).toBe(200);
    expect((await submitRow(week)).snapshot).toMatchObject({
      warnings: [{ code: 'DUPLICATE_VISIT', date, customers: [{ id: f.customers[1], name: 'Customer 1' }] }],
    });
  });

  it('work that waited and was taken in by the own planning is still the work of others', async () => {
    const f = await fixture('HOS4');
    const date = shift(f.mon, 1);
    await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, date, f.customers[0]!);
    await f.handOver(f.first, f.taker).expect(200);
    const week = await f.plan(f.taker, 'WEEK', f.mon, f.planDraft);
    const rec = await h.owner.carryForwardRecord.findFirstOrThrow({ where: { tenantId: f.tenantId } });
    const mine = await f.work(week, f.taker, date, f.customers[0]!);
    const taken = await f.work(week, f.taker, date, f.customers[0]!, { source: 'REASSIGNED', createdBy: f.taker });
    await h.owner.carryForwardRecord.update({ where: { id: rec.id }, data: { toItemId: taken.itemId } });
    expect(mine.itemId).not.toBe(taken.itemId);
    expect((await submit(f, week)).status).toBe(200);
    expect((await submitRow(week)).snapshot).toMatchObject({ warnings: [{ code: 'DUPLICATE_VISIT', date }] });
  });

  it('nothing beyond the rules: no warning', async () => {
    const { f, week } = await setup('HOS5', 2, [5]);
    expect((await submit(f, week)).status).toBe(200);
    expect((await submitRow(week)).snapshot).not.toHaveProperty('warnings');
  });

  it('a handed-over visit put on another day in the plan moves with its item; its customer stays', async () => {
    const { f, date, week } = await setup('HOS6', 1, [0]);
    const item = await h.owner.planItem.findFirstOrThrow({ where: { planId: week, source: 'REASSIGNED' } });
    const to = shift(f.mon, 3);
    const visit = () => h.owner.visit.findUniqueOrThrow({ where: { id: item.visitId! } });
    const before = await visit();
    expect((await edit(f, week, { update: [{ id: item.id, patch: { date: to } }] })).status).toBe(200);
    const after = await visit();
    expect(after.plannedDate.toISOString().slice(0, 10)).toBe(to);
    expect(after.version).toBeGreaterThan(before.version); // the phone gets it
    const own = await h.owner.planItem.findFirstOrThrow({ where: { planId: week, source: 'MANUAL' } });
    expect((await h.owner.visit.findUniqueOrThrow({ where: { id: own.visitId! } })).plannedDate).toEqual(
      new Date(date),
    );
    const swap = await edit(f, week, { update: [{ id: item.id, patch: { customerId: f.customers[4] } }] });
    expect([swap.status, swap.body.error?.details?.reason]).toEqual([409, 'ITEM_HAS_VISIT']);
  });
});
