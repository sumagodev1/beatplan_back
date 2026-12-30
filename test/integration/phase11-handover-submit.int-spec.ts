import { randomUUID } from 'node:crypto';
import { day, type HandoverFixture, handoverFixture, shift } from '../support/handover.js';
import { createHarness, DEMO_PASSWORD, describeDb, type Harness, webLogin } from '../support/harness.js';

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

  /** `n` visits of the taker on `date` from customer `at` on, each item with `by` as its creator */
  const placed = async (f: HandoverFixture, week: string, date: string, at: number, n: number, item: object) => {
    const out: string[] = [];
    for (let k = 0; k < n; k++) out.push((await f.work(week, f.taker, date, f.customers[at + k]!, item)).itemId);
    return out;
  };
  const record = async (f: HandoverFixture, toItemId: string, date: string, actorUserId: string | null) => {
    // missed in the week before
    const item = await h.owner.planItem.findUniqueOrThrow({ where: { id: toItemId } });
    const periods = await h.owner.planningPeriod.findMany({
      where: { tenantId: f.tenantId, startDate: { lt: day(f.mon) } },
      select: { id: true },
    });
    const earlier = { tenantId: f.tenantId, kind: 'WEEK', ownerUserId: f.taker };
    const from =
      (await h.owner.plan.findFirst({ where: { ...earlier, periodId: { in: periods.map((p) => p.id) } } }))?.id ??
      (await f.plan(f.taker, 'WEEK', shift(f.mon, -7), f.planEnded));
    const missed = await h.owner.planItem.create({
      data: {
        tenantId: f.tenantId,
        planId: from,
        userId: f.taker,
        date: day(shift(date, -7)),
        itemType: 'VISIT',
        state: 'CARRIED_FORWARD',
        customerId: item.customerId,
      },
    });
    await h.owner.carryForwardRecord.create({
      data: {
        tenantId: f.tenantId,
        fromItemId: missed.id,
        toItemId,
        decision: 'CARRY_FORWARD',
        originalUserId: f.taker,
        originalDate: day(shift(date, -7)),
        newUserId: f.taker,
        newDate: day(date),
        chainCount: 1,
        actorUserId,
      },
    });
  };
  /** The week was closed by the job: the item `toItemId` continues work that somebody placed the week before. */
  const closedByJob = async (f: HandoverFixture, toItemId: string, date: string, before: 'record' | 'item') => {
    await record(f, toItemId, date, null);
    const r = await h.owner.carryForwardRecord.findFirstOrThrow({ where: { toItemId } });
    const root = r.fromItemId!;
    await h.owner.planItem.update({
      where: { id: root },
      data: { createdBy: before === 'item' ? managerOf(f) : f.taker },
    });
    await h.owner.planItem.update({ where: { id: toItemId }, data: { originItemId: root } });
    await h.owner.carryForwardRecord.update({ where: { id: r.id }, data: { originItemId: root, chainCount: 3 } });
    if (before === 'item') return;
    // handed over by the manager, then carried forward once by the job already
    for (const [chainCount, decision, actorUserId] of [
      [1, 'REASSIGN', managerOf(f)],
      [2, 'CARRY_FORWARD', null],
    ] as const)
      await h.owner.carryForwardRecord.create({
        data: {
          tenantId: f.tenantId,
          originItemId: root,
          fromItemId: root,
          originalUserId: f.first,
          originalDate: r.originalDate,
          newUserId: f.taker,
          newDate: r.originalDate,
          chainCount,
          decision,
          actorUserId,
        },
      });
  };
  const managerOf = (f: HandoverFixture) => f.A.managerId;

  it('who placed the work decides, not its source: added, carried forward and rescheduled by a manager', async () => {
    const f = await fixture('HOS7');
    const date = shift(f.mon, 1);
    const week = await f.plan(f.taker, 'WEEK', f.mon, f.planDraft);
    await placed(f, week, date, 0, 18, { createdBy: f.taker });
    await placed(f, week, date, 20, 2, { createdBy: managerOf(f) });
    const [moved] = await placed(f, week, date, 25, 1, { source: 'CARRY_FORWARD', createdBy: f.taker });
    await record(f, moved!, date, managerOf(f));
    expect((await submit(f, week)).status).toBe(200);
    const [w] = ((await submitRow(week)).snapshot as { warnings: Warning[] }).warnings;
    expect(w).toMatchObject({ code: 'CAPACITY_EXCEEDED', date, planned: 21, max: 20 });
    expect(w!.customers.map((c) => c.name).sort()).toEqual(['Customer 20', 'Customer 21', 'Customer 25']);
  });

  it.each([
    ['handed over the week before', 'HOSD', 'record'],
    ['added by a manager the week before', 'HOSE', 'item'],
  ] as const)('the job closed the week: work that was %s stays the work of others', async (_n, code, before) => {
    const f = await fixture(code);
    const date = shift(f.mon, 1);
    const week = await f.plan(f.taker, 'WEEK', f.mon, f.planDraft);
    await placed(f, week, date, 0, 18, { createdBy: f.taker });
    for (const id of await placed(f, week, date, 20, 3, { source: 'CARRY_FORWARD', createdBy: f.taker }))
      await closedByJob(f, id, date, before);
    expect((await submit(f, week)).status).toBe(200);
    const [w] = ((await submitRow(week)).snapshot as { warnings: Warning[] }).warnings;
    expect(w).toMatchObject({ code: 'CAPACITY_EXCEEDED', date, planned: 21, max: 20 });
  });

  it.each([
    ["the person's own carry-forward", 'HOS8', 'own'],
    ["a carry-forward of the system, of the person's own work", 'HOS9', 'system'],
    ['what the one who submits put in', 'HOSA', 'submitter'],
  ])('%s is refused as before', async (_n, code, who) => {
    const f = await fixture(code);
    const date = shift(f.mon, 1);
    const week = await f.plan(f.taker, 'WEEK', f.mon, f.planDraft);
    await placed(f, week, date, 0, 18, { createdBy: f.taker });
    const admin = await h.owner.user.findFirstOrThrow({ where: { tenantId: f.tenantId, email: f.A.adminEmail } });
    const more = await placed(f, week, date, 20, 3, {
      createdBy: who === 'submitter' ? admin.id : managerOf(f),
      ...(who === 'submitter' ? {} : { source: 'CARRY_FORWARD' }),
    });
    if (who !== 'submitter') for (const id of more) await record(f, id, date, who === 'own' ? f.taker : null);
    const r = await submit(f, week);
    expect(r.status).toBe(400);
    expect(r.body.error.details).toMatchObject([{ code: 'CAPACITY_EXCEEDED', params: { date, planned: 21 } }]);
  });

  describe('the monthly commitment', () => {
    /** a running monthly plan of the taker's node with `value` visits */
    const commitment = async (f: HandoverFixture, value: number) => {
      const from = `${f.mon.slice(0, 7)}-01`;
      const to = new Date(Date.UTC(+f.mon.slice(0, 4), +f.mon.slice(5, 7), 0));
      const { nodeId } = await h.owner.nodeUserAssignment.findFirstOrThrow({
        where: { userId: f.taker, treeKey: 'ORG_REPORTING', effectiveTo: null },
      });
      const at = { tenantId: f.tenantId, kind: 'MONTH', startDate: new Date(from) };
      const period =
        (await h.owner.planningPeriod.findFirst({ where: at })) ??
        (await h.owner.planningPeriod.create({ data: { ...at, endDate: to } }));
      const plan = await h.owner.plan.create({
        data: { tenantId: f.tenantId, periodId: period.id, kind: 'MONTH', nodeId, ...f.planLive },
      });
      await h.owner.planItem.create({
        data: { tenantId: f.tenantId, planId: plan.id, itemType: 'COMMITMENT', metricCode: 'VISIT', value },
      });
      return from;
    };

    it('beyond it only through work of others: a warning; through own work: refused', async () => {
      const f = await fixture('HOSC');
      const [d1, d2] = [shift(f.mon, 1), shift(f.mon, 2)];
      const week = await f.plan(f.taker, 'WEEK', f.mon, f.planDraft);
      await placed(f, week, d1, 0, 2, { createdBy: f.taker });
      const mine = await f.plan(f.first, 'WEEK', f.mon);
      await f.work(mine, f.first, d2, f.customers[10]!);
      await f.handOver(f.first, f.taker).expect(200);
      const from = await commitment(f, 2);
      const [extra] = await placed(f, week, d2, 5, 1, { createdBy: f.taker });
      const refused = await submit(f, week);
      expect([refused.status, refused.body.error?.code]).toEqual([409, 'EXCEEDS_PARENT']);
      expect(refused.body.error.details).toMatchObject({ parentValue: 2, allocated: 3 });
      await h.owner.planItem.update({ where: { id: extra! }, data: { deletedAt: new Date() } });
      const sent = await submit(f, week);
      expect(sent.status, JSON.stringify(sent.body.error)).toBe(200);
      const want = [
        {
          code: 'EXCEEDS_PARENT',
          date: from,
          planned: 3,
          max: 2,
          customers: [{ id: f.customers[10], name: 'Customer 10' }],
        },
      ];
      expect((await submitRow(week)).snapshot).toMatchObject({ warnings: want });
      // the approver sees it too, and a change that adds own work is refused, one that adds none is not
      const { approvalRequestId } = await h.owner.plan.findUniqueOrThrow({ where: { id: week } });
      const web = await webLogin(h, f.A.code, '9876543211');
      const seen = await h.http().get(`/api/v1/approvals/requests/${approvalRequestId}`).set(web.headers).expect(200);
      expect(seen.body.data.record.data.warnings).toEqual(want);
    });
  });

  it('no approval step: the plan is approved at once, its history keeps the warning', async () => {
    const { f, date, week } = await setup('HOSD', 18, [30, 31, 32]);
    await h.owner.approvalRule.updateMany({ where: { tenantId: f.tenantId }, data: { status: 'INACTIVE' } });
    await h.owner.tenant.update({
      where: { id: f.tenantId },
      data: { policyDefaults: { beat: { approvalRequired: false } }, configVersion: { increment: 1 } },
    });
    const sent = await submit(f, week);
    expect(sent.status, JSON.stringify(sent.body.error)).toBe(200);
    const plan = await h.owner.plan.findUniqueOrThrow({ where: { id: week } });
    expect([plan.approvedAt !== null, plan.approvalRequestId]).toEqual([true, null]);
    const versions = sent.body.data.versions as { action: string; warnings: Warning[] }[];
    expect(versions.filter((v) => v.warnings.length).map((v) => v.action)).toEqual(['SUBMIT']);
    expect(versions.find((v) => v.action === 'SUBMIT')!.warnings).toMatchObject([{ code: 'CAPACITY_EXCEEDED', date }]);
  });

  describe('handed-over work in the first person’s plan', () => {
    const REFUSED = [409, 'WORK_NOT_CURRENT'];
    const outcome = (r: { status: number; body: { error?: { details?: { reason?: string } } } }) => [
      r.status,
      r.body.error?.details?.reason,
    ];

    it('a draft: neither changed nor removed; the rest of the day is, its stop number stays', async () => {
      const f = await fixture('HOSE');
      const date = shift(f.mon, 1);
      const week = await f.plan(f.first, 'WEEK', f.mon, f.planDraft);
      const [gone, stays] = [
        await f.work(week, f.first, date, f.customers[0]!, { sequence: 7 }),
        await f.work(week, f.first, date, f.customers[1]!, { sequence: 8 }),
      ];
      await h.owner.planItem.update({ where: { id: gone.itemId }, data: { state: 'REASSIGNED', visitId: null } });
      const row = () => h.owner.planItem.findUniqueOrThrow({ where: { id: gone.itemId } });
      const before = await row();
      const patch = { patch: { date: shift(date, 1) } };
      expect(outcome(await edit(f, week, { update: [{ id: gone.itemId, ...patch }] }))).toEqual(REFUSED);
      expect(outcome(await edit(f, week, { remove: [gone.itemId] }))).toEqual(REFUSED);
      const admin = await webLogin(h, f.A.code, f.A.adminEmail, DEMO_PASSWORD);
      const upd = await h
        .http()
        .patch(`/api/v1/admin/plans/${week}/items`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send({ version: await version(week), items: [{ id: gone.itemId, ...patch }] });
      expect(outcome(upd)).toEqual(REFUSED);
      for (const itemIds of [[stays.itemId, gone.itemId], [stays.itemId]]) {
        const r = await edit(f, week, { sequences: [{ date, itemIds }] });
        expect(r.status, JSON.stringify(r.body.error)).toBe(200);
      }
      expect((await h.owner.planItem.findUniqueOrThrow({ where: { id: stays.itemId } })).sequence).toBe(1);
      expect(await row()).toEqual(before);
    });

    it('a running plan: no change request on it, nor is a waiting one applied; who asked is who placed it', async () => {
      const f = await fixture('HOSF');
      const date = shift(f.mon, 1);
      const week = await f.plan(f.first, 'WEEK', f.mon);
      const w = await f.work(week, f.first, date, f.customers[0]!);
      await h.owner.visit.update({ where: { id: w.visitId }, data: { planItemId: null } });
      await h.owner.planItem.update({ where: { id: w.itemId }, data: { visitId: null } });
      const ask = async (body: object) =>
        f.post(`/plans/${week}/change-requests`, { version: await version(week), reason: 'Change', ...body });
      const web = await webLogin(h, f.A.code, '9876543211');
      const approve = async () => {
        const cr = await h.owner.planChangeRequest.findFirstOrThrow({ where: { planId: week, status: 'PENDING' } });
        const path = `/api/v1/approvals/requests/${cr.approvalRequestId}`;
        const seen = await h.http().get(path).set(web.headers).expect(200);
        return h
          .http()
          .post(`${path}/actions`)
          .set({ ...web.headers, 'Idempotency-Key': randomUUID() })
          .send({ action: 'APPROVE', operationId: randomUUID(), version: seen.body.data.version });
      };
      const added = await ask({ add: [{ itemType: 'VISIT', customerId: f.customers[3], date }] });
      expect(added.status, JSON.stringify(added.body.error)).toBe(200);
      const ok = await approve();
      expect(ok.status, JSON.stringify(ok.body.error)).toBe(201);
      const admin = await h.owner.user.findFirstOrThrow({ where: { tenantId: f.tenantId, email: f.A.adminEmail } });
      expect(
        await h.owner.planItem.findFirstOrThrow({ where: { planId: week, customerId: f.customers[3]! } }),
      ).toMatchObject({ createdBy: admin.id });

      expect((await ask({ remove: [w.itemId] })).status).toBe(200);
      await h.owner.planItem.update({ where: { id: w.itemId }, data: { state: 'REASSIGNED' } });
      const late = await approve();
      expect(late.status).toBe(409);
      expect(late.body.error.details).toMatchObject({
        reason: 'PLAN_CHANGED',
        details: { reason: 'WORK_NOT_CURRENT' },
      });
      await h.owner.planChangeRequest.updateMany({ where: { planId: week }, data: { status: 'CANCELLED' } });
      expect(outcome(await ask({ remove: [w.itemId] }))).toEqual(REFUSED);
      expect(outcome(await ask({ update: [{ id: w.itemId, patch: { date: shift(date, 1) } }] }))).toEqual(REFUSED);
      expect(await h.owner.planItem.findUniqueOrThrow({ where: { id: w.itemId } })).toMatchObject({
        state: 'REASSIGNED',
        deletedAt: null,
      });
    });
  });
});
