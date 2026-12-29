import { randomUUID } from 'node:crypto';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { PlanGenerationService } from '../../src/planning/plan-generation.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const D = (d: string) => new Date(`${d}T00:00:00.000Z`);
const shift = (d: string, n: number) => {
  const x = D(d);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};

/**
 * P11-C48: visits handed over at a transfer or exit (mode REASSIGN) bring their planned work along — a follow-up item
 * of the new person (origin chain, REASSIGN carry-forward record), linked to the same visit, as every other
 * reassignment. Adherence of the new person cannot pass 100 %.
 */
describeDb('Phase 11 — P11-C48: a hand-over of visits makes follow-up items for the new person', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;

  const post = (path: string, body: object) =>
    h
      .http()
      .post(`${api}/admin${path}`)
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send(body);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P11HO');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
  });
  afterAll(async () => h.close());

  it('weekly + daily plan, weekly plan only, no plan (waits); old hand-overs untouched; figures of both people', async () => {
    const o = h.owner;
    const tenantId = A.tenantId;
    const taker = (
      await post('/employees', {
        employeeCode: 'HO-TAKER',
        name: 'Taker',
        mobile: '9822311001',
        roleKeys: ['FIELD_EMPLOYEE'],
        placement: { nodeId: A.nodeIds.ORG_REPORTING!.mgr },
        reason: 'Hire',
      }).expect(200)
    ).body.data.id as string;
    const wf = async (key: string, category: string) => {
      const w = await o.workflowDefinition.findFirstOrThrow({ where: { tenantId, key, isPublished: true } });
      const s = (w.definition as { states: { code: string; category: string }[] }).states.find(
        (x) => x.category === category,
      )!;
      return { status: s.code, workflowVersion: w.version };
    };
    const planLive = await wf('plan', 'IN_PROGRESS');
    const visitOpen = await wf('visit', 'OPEN');
    const visitDone = await wf('visit', 'DONE');
    // weeks from next Monday (the organization's week starts on Monday): taker has a plan in week 1, none in week 2
    const now = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const mon = shift(now, ((8 - new Date(`${now}T00:00:00Z`).getUTCDay()) % 7) + 7);
    const period = async (kind: string, start: string, end: string) =>
      (
        (await o.planningPeriod.findFirst({ where: { tenantId, kind, startDate: D(start) } })) ??
        (await o.planningPeriod.create({ data: { tenantId, kind, startDate: D(start), endDate: D(end) } }))
      ).id;
    const w1 = await period('WEEK', mon, shift(mon, 6));
    const w2 = await period('WEEK', shift(mon, 7), shift(mon, 13));
    const day1 = await period('DAY', shift(mon, 1), shift(mon, 1));
    const plan = async (owner: string, periodId: string, kind = 'WEEK', publishedAt: Date | null = null) =>
      (
        await o.plan.create({
          data: {
            tenantId,
            periodId,
            kind,
            ownerUserId: owner,
            nodeId: A.nodeIds.ORG_REPORTING!.mgr,
            publishedAt,
            ...planLive,
          },
        })
      ).id;
    const aW1 = await plan(A.userId, w1);
    const aW2 = await plan(A.userId, w2);
    const aD1 = await plan(A.userId, day1, 'DAY', new Date());
    const tW1 = await plan(taker, w1);
    const tD1 = await plan(taker, day1, 'DAY', new Date());
    const cust = A.customerIds;
    const visit = async (userId: string, c: string, d: string) =>
      (
        await o.visit.create({
          data: { id: randomUUID(), tenantId, customerId: c, userId, plannedDate: D(d), ...visitOpen },
        })
      ).id;
    const item = async (planId: string, userId: string, d: string, c: string, visitId: string | null, x: object = {}) =>
      (
        await o.planItem.create({
          data: {
            tenantId,
            planId,
            userId,
            date: D(d),
            itemType: 'VISIT',
            state: 'PLANNED',
            customerId: c,
            visitId,
            ...x,
          },
        })
      ).id;
    // 1: Tuesday of week 1, weekly item + daily copy (published day of both people)
    const v1 = await visit(A.userId, cust[0]!, shift(mon, 1));
    const i1 = await item(aW1, A.userId, shift(mon, 1), cust[0]!, v1);
    const d1 = await item(aD1, A.userId, shift(mon, 1), cust[0]!, v1, { sourceItemId: i1 });
    await o.visit.update({ where: { id: v1 }, data: { planItemId: d1 } });
    // 2: Wednesday of week 1, weekly item only (the taker has no daily plan that day)
    const v2 = await visit(A.userId, cust[1]!, shift(mon, 2));
    const i2 = await item(aW1, A.userId, shift(mon, 2), cust[1]!, v2);
    await o.visit.update({ where: { id: v2 }, data: { planItemId: i2 } });
    // the taker already has cust[0] planned that Tuesday, and duplicates are not allowed: the hand-over still goes
    // through (the work exists already), the plan shows the duplicate
    await o.tenant.update({
      where: { id: tenantId },
      data: { policyDefaults: { planning: { allowDuplicateVisits: false } } as never },
    });
    const own1 = await item(tW1, taker, shift(mon, 1), cust[0]!, null);
    // 3: Tuesday of week 2: the taker has no weekly plan there → the follow-up waits
    const v3 = await visit(A.userId, cust[0]!, shift(mon, 8));
    const i3 = await item(aW2, A.userId, shift(mon, 8), cust[0]!, v3);
    await o.visit.update({ where: { id: v3 }, data: { planItemId: i3 } });
    // an earlier hand-over (before this rule): the taker's visit, A's REASSIGNED item still pointing at it
    const v0 = await visit(taker, cust[1]!, shift(mon, 3));
    const i0 = await item(aW1, A.userId, shift(mon, 3), cust[1]!, v0, { state: 'REASSIGNED' });
    const before0 = await o.planItem.findUniqueOrThrow({ where: { id: i0 } });
    const visitsBefore = await o.visit.count({ where: { tenantId } });

    await post(`/employees/${A.userId}/transfer`, {
      reassignments: [{ group: 'visits', mode: 'REASSIGN', toUserId: taker }],
      reason: 'Moved to another area',
    }).expect(200);

    // no visit created or lost: the same visits now belong to the taker
    expect(await o.visit.count({ where: { tenantId } })).toBe(visitsBefore);
    for (const v of [v1, v2, v3]) expect((await o.visit.findUniqueOrThrow({ where: { id: v } })).userId).toBe(taker);
    // A's items end REASSIGNED (history) and no longer point at the visits
    for (const i of [i1, d1, i2, i3])
      expect(await o.planItem.findUniqueOrThrow({ where: { id: i } })).toMatchObject({
        state: 'REASSIGNED',
        visitId: null,
      });
    // 1: follow-up in the taker's weekly plan and its daily copy; the copy carries v1 (as generation links the day)
    const f1 = await o.planItem.findFirstOrThrow({ where: { planId: tW1, originItemId: i1 } });
    expect(f1).toMatchObject({
      userId: taker,
      state: 'PLANNED',
      source: 'REASSIGNED',
      visitId: null,
      date: D(shift(mon, 1)),
    });
    const f1d = await o.planItem.findFirstOrThrow({ where: { planId: tD1, sourceItemId: f1.id } });
    expect(f1d).toMatchObject({ visitId: v1, originItemId: i1 });
    expect((await o.visit.findUniqueOrThrow({ where: { id: v1 } })).planItemId).toBe(f1d.id);
    // 2: weekly item only, linked to v2
    const f2 = await o.planItem.findFirstOrThrow({ where: { planId: tW1, originItemId: i2 } });
    expect(f2).toMatchObject({ visitId: v2, source: 'REASSIGNED' });
    expect((await o.visit.findUniqueOrThrow({ where: { id: v2 } })).planItemId).toBe(f2.id);
    expect(
      (await o.planItem.findMany({ where: { planId: tW1, customerId: cust[0]!, date: D(shift(mon, 1)) } }))
        .map((i) => i.id)
        .sort(),
    ).toEqual([own1, f1.id].sort());
    // carry-forward records as every reassignment; week 2 waits as input of the taker's week
    const recs = await o.carryForwardRecord.findMany({
      where: { tenantId, newUserId: taker },
      orderBy: { newDate: 'asc' },
    });
    expect(recs.map((r) => [r.fromItemId, r.toItemId, r.decision, r.originalUserId])).toEqual([
      [i1, f1.id, 'REASSIGN', A.userId],
      [i2, f2.id, 'REASSIGN', A.userId],
      [i3, null, 'REASSIGN', A.userId],
    ]);
    expect((await o.visit.findUniqueOrThrow({ where: { id: v3 } })).planItemId).toBeNull();
    // the earlier hand-over stays as it was
    expect(await o.planItem.findUniqueOrThrow({ where: { id: i0 } })).toEqual(before0);

    // figures: the taker completes v2 — planned 1, done planned 1 (100 %, not more); A keeps the reassigned item
    await o.visit.update({ where: { id: v2 }, data: { ...visitDone, completedAt: new Date() } });
    const facts = h.app.get(FactsService);
    // the seed marks a whole year, which only the job works off: here just the day in question
    await o.kpiRangeMark.deleteMany({ where: { tenantId } });
    await o.kpiDirtyMark.deleteMany({ where: { tenantId, date: { not: D(shift(mon, 2)) } } });
    expect(await facts.refresh(tenantId, [taker, A.userId], now)).toEqual({ fresh: true });
    const fact = (u: string) =>
      o.kpiDailyFact.findFirstOrThrow({ where: { tenantId, userId: u, date: D(shift(mon, 2)), edition: 'LIVE' } });
    expect(await fact(taker)).toMatchObject({
      plannedVisits: 1,
      completedVisits: 1,
      completedPlannedVisits: 1,
      unplannedVisits: 0,
    });
    expect(await fact(A.userId)).toMatchObject({ plannedVisits: 1, completedVisits: 0, reassignedVisits: 1 });

    // week 2: the waiting work becomes the taker's item there (as generation places it); publishing that day links the
    // handed-over visit v3 — the same visit, no second one
    const tD2 = await plan(taker, await period('DAY', shift(mon, 8), shift(mon, 8)), 'DAY', new Date());
    const f3 = await item(tD2, taker, shift(mon, 8), cust[0]!, null, { originItemId: i3, source: 'REASSIGNED' });
    await h.app
      .get(PrismaService)
      .withTenant(tenantId, (tx) => h.app.get(PlanGenerationService).createVisitsFor(tx, tenantId, [tD2], null));
    expect((await o.planItem.findUniqueOrThrow({ where: { id: f3 } })).visitId).toBe(v3);
    expect((await o.visit.findUniqueOrThrow({ where: { id: v3 } })).planItemId).toBe(f3);
    expect(await o.visit.count({ where: { tenantId } })).toBe(visitsBefore);
  });
});
