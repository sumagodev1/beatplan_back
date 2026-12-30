import { randomUUID } from 'node:crypto';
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
const N = Number(process.env.PERF_HANDOVER_VISITS ?? 500);
const PEOPLE = Number(process.env.PERF_HANDOVER_TEAM ?? 300);
const CEILING_MS = 2_000;
const D = (d: string) => new Date(`${d}T00:00:00.000Z`);
const shift = (d: string, n: number) => {
  const x = D(d);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};

/**
 * P11-C48 at scale: one exit hands over N open visits with their planned items (weekly item + daily copy); the new
 * person has weekly and daily plans, so every visit gets a follow-up. The hand-over is one transaction.
 */
describeDb(`Phase 11 stress — hand-over of ${N} open visits with plan items (P11-C48)`, () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P11HP');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
  }, 120_000);
  afterAll(async () => h.close());

  it(`transfer with ${N} visits: under ${CEILING_MS} ms, every visit followed up`, async () => {
    const o = h.owner;
    const tenantId = A.tenantId;
    const post = (path: string, body: object) =>
      h
        .http()
        .post(`${api}/admin${path}`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send(body);
    const taker = (
      await post('/employees', {
        employeeCode: 'HP-TAKER',
        name: 'Taker',
        mobile: '9822311003',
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
    const now = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const mon = shift(now, ((8 - new Date(`${now}T00:00:00Z`).getUTCDay()) % 7) + 7);
    const period = async (kind: string, start: string, end: string) =>
      (
        (await o.planningPeriod.findFirst({ where: { tenantId, kind, startDate: D(start) } })) ??
        (await o.planningPeriod.create({ data: { tenantId, kind, startDate: D(start), endDate: D(end) } }))
      ).id;
    const week = await period('WEEK', mon, shift(mon, 6));
    const plan = (owner: string, periodId: string, kind: string) =>
      o.plan.create({
        data: {
          tenantId,
          periodId,
          kind,
          ownerUserId: owner,
          nodeId: A.nodeIds.ORG_REPORTING!.mgr,
          publishedAt: new Date(),
          ...planLive,
        },
      });
    const aWeek = await plan(A.userId, week, 'WEEK');
    await plan(taker, week, 'WEEK');
    const days = [0, 1, 2, 3, 4, 5].map((n) => shift(mon, n));
    const aDay: Record<string, string> = {};
    for (const d of days) {
      const p = await period('DAY', d, d);
      aDay[d] = (await plan(A.userId, p, 'DAY')).id;
      await plan(taker, p, 'DAY');
    }
    const customers = A.customerIds;
    const visits = [];
    const weekItems = [];
    const dayItems = [];
    for (let i = 0; i < N; i++) {
      const d = days[i % days.length]!;
      const c = customers[i % customers.length]!;
      const v = randomUUID();
      const w = randomUUID();
      const di = randomUUID();
      visits.push({
        id: v,
        tenantId,
        customerId: c,
        userId: A.userId,
        plannedDate: D(d),
        planItemId: di,
        ...visitOpen,
      });
      weekItems.push({
        id: w,
        tenantId,
        planId: aWeek.id,
        userId: A.userId,
        date: D(d),
        itemType: 'VISIT',
        state: 'PLANNED',
        customerId: c,
      });
      dayItems.push({
        id: di,
        tenantId,
        planId: aDay[d]!,
        userId: A.userId,
        date: D(d),
        itemType: 'VISIT',
        state: 'PLANNED',
        customerId: c,
        visitId: v,
        sourceItemId: w,
      });
    }
    await o.planItem.createMany({ data: weekItems });
    await o.visit.createMany({ data: visits });
    await o.planItem.createMany({ data: dayItems });
    // P11-C75: the month of every day is beyond its commitment, counted over a team of PEOPLE with a running week each
    const colleagues = Array.from({ length: PEOPLE }, (_, i) => ({
      id: randomUUID(),
      tenantId,
      name: `Colleague ${i}`,
      mobile: `97${String(10_000_000 + i)}`,
      employeeCode: `HP-${i}`,
    }));
    await o.user.createMany({ data: colleagues });
    await o.nodeUserAssignment.createMany({
      data: colleagues.map((u) => ({
        tenantId,
        treeKey: 'ORG_REPORTING',
        nodeId: A.nodeIds.ORG_REPORTING!.mgr!,
        userId: u.id,
        isPrimary: true,
        effectiveFrom: D('2020-01-01'),
      })),
    });
    const weeks = colleagues.map((u) => ({ id: randomUUID(), owner: u.id }));
    await o.plan.createMany({
      data: weeks.map((w) => ({
        id: w.id,
        tenantId,
        periodId: week,
        kind: 'WEEK',
        ownerUserId: w.owner,
        nodeId: A.nodeIds.ORG_REPORTING!.mgr,
        ...planLive,
      })),
    });
    await o.planItem.createMany({
      data: weeks.flatMap((w) =>
        Array.from({ length: 40 }, (_, i) => ({
          tenantId,
          planId: w.id,
          userId: w.owner,
          date: D(days[i % days.length]!),
          itemType: 'VISIT',
          state: 'PLANNED',
          customerId: customers[i % customers.length]!,
        })),
      ),
    });
    for (const month of new Set(days.map((d) => d.slice(0, 7)))) {
      const end = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).toISOString().slice(0, 10);
      const m = await o.plan.create({
        data: {
          tenantId,
          periodId: await period('MONTH', `${month}-01`, end),
          kind: 'MONTH',
          nodeId: A.nodeIds.ORG_REPORTING!.mgr,
          ...planLive,
        },
      });
      await o.planItem.create({
        data: { tenantId, planId: m.id, itemType: 'COMMITMENT', metricCode: 'VISIT', value: 1 },
      });
    }
    await o.$executeRawUnsafe('ANALYZE');

    const t0 = Date.now();
    const r = await post(`/employees/${A.userId}/transfer`, {
      reassignments: [{ group: 'visits', mode: 'REASSIGN', toUserId: taker }],
      reason: 'Moved',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ms = Date.now() - t0;
    process.stdout.write(`[perf] hand-over of ${N} visits with plan items: ${ms} ms (one transaction)\n`);
    const { warnings } = r.body.data as { warnings: { code: string }[] };
    expect(warnings.filter((w) => w.code === 'EXCEEDS_PARENT')).toHaveLength(
      new Set(days.map((d) => d.slice(0, 7))).size,
    );
    expect(await o.carryForwardRecord.count({ where: { tenantId, newUserId: taker, decision: 'REASSIGN' } })).toBe(N);
    expect(
      await o.planItem.count({ where: { tenantId, userId: taker, source: 'REASSIGNED', visitId: { not: null } } }),
    ).toBe(N);
    expect(ms).toBeLessThan(CEILING_MS);
  }, 600_000);
});
