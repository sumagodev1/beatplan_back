import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { randomUUID } from 'node:crypto';
import { DEMO_PASSWORD, type Harness, seedTestTenant, webLogin } from './harness.js';

export const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
export const shift = (d: string, n: number) => {
  const x = day(d);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};

/**
 * An organization with a first person (A, the seeded field employee), a taker and a third person, for the hand-over of
 * visits (P11-C48 / P11-C49). `mon` = the Monday of a week that has not begun yet (`thisWeek`: of the running week).
 */
export async function handoverFixture(h: Harness, code: string, opts: { customers?: number; thisWeek?: boolean } = {}) {
  const A = await seedTestTenant(h, code);
  const tenantId = A.tenantId;
  const o = h.owner;
  const admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
  const post = (path: string, body: object) =>
    h
      .http()
      .post(`/api/v1/admin${path}`)
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string) => h.http().get(`/api/v1/admin${path}`).set(admin.headers);
  const hire = async (employeeCode: string, name: string, mobile: string): Promise<string> =>
    (
      await post('/employees', {
        employeeCode,
        name,
        mobile,
        roleKeys: ['FIELD_EMPLOYEE'],
        placement: { nodeId: A.nodeIds.ORG_REPORTING!.mgr },
        reason: 'Hire',
      }).expect(200)
    ).body.data.id as string;
  const mobiles = { taker: '9822311001', third: '9822311077' };
  const taker = await hire('HO-T', 'Taker', mobiles.taker);
  const third = await hire('HO-3', 'Third', mobiles.third);
  const wf = async (key: string, category: string) => {
    const w = await o.workflowDefinition.findFirstOrThrow({ where: { tenantId, key, isPublished: true } });
    const s = (w.definition as { states: { code: string; category: string }[] }).states.find(
      (x) => x.category === category,
    )!;
    return { status: s.code, workflowVersion: w.version };
  };
  const planLive = await wf('plan', 'IN_PROGRESS');
  const planDraft = await wf('plan', 'OPEN');
  const planEnded = await wf('plan', 'CANCELLED');
  const visitOpen = await wf('visit', 'OPEN');
  // the seeded demo work is out of the way (each test states its own)
  await o.planItem.updateMany({ where: { tenantId }, data: { deletedAt: new Date() } });
  await o.visit.updateMany({ where: { tenantId }, data: { deletedAt: new Date() } });
  const dow = (day(A.today).getUTCDay() + 6) % 7;
  const mon = shift(A.today, opts.thisWeek ? -dow : 7 - dow);
  const customers: string[] = Array.from({ length: opts.customers ?? 6 }, () => randomUUID());
  await o.customer.createMany({
    data: customers.map((id, i) => ({
      id,
      tenantId,
      code: `HO-${i}`,
      name: `Customer ${i}`,
      status: 'ACTIVE',
      assignedUserId: A.userId,
      source: 'SYSTEM',
    })) as never,
  });
  const period = async (kind: 'WEEK' | 'DAY', start: string) =>
    (
      (await o.planningPeriod.findFirst({ where: { tenantId, kind, startDate: day(start) } })) ??
      (await o.planningPeriod.create({
        data: { tenantId, kind, startDate: day(start), endDate: day(kind === 'WEEK' ? shift(start, 6) : start) },
      }))
    ).id;
  const plan = async (
    owner: string,
    kind: 'WEEK' | 'DAY',
    start: string,
    state: { status: string; workflowVersion: number } = planLive,
  ) =>
    (
      await o.plan.create({
        data: {
          tenantId,
          periodId: await period(kind, start),
          kind,
          ownerUserId: owner,
          nodeId: A.nodeIds.ORG_REPORTING!.mgr,
          publishedAt: kind === 'DAY' && state === planLive ? new Date() : null,
          ...state,
        },
      })
    ).id;
  /** an open visit with its planned item in `planId` */
  const work = async (planId: string, userId: string, date: string, customerId: string, item: object = {}) => {
    const visitId = randomUUID();
    await o.visit.create({
      // planned some days ago: offline work of today was done on a visit the person already had
      data: {
        id: visitId,
        tenantId,
        customerId,
        userId,
        plannedDate: day(date),
        createdAt: new Date(Date.now() - 3 * 86_400_000),
        ...visitOpen,
      },
    });
    const { id: itemId } = await o.planItem.create({
      data: {
        tenantId,
        planId,
        userId,
        date: day(date),
        itemType: 'VISIT',
        state: 'PLANNED',
        customerId,
        visitId,
        ...item,
      },
    });
    await o.visit.update({ where: { id: visitId }, data: { planItemId: itemId } });
    return { visitId, itemId };
  };
  const handOver = (from: string, to: string, query = '') =>
    post(`/employees/${from}/transfer${query}`, {
      reassignments: [{ group: 'visits', mode: 'REASSIGN', toUserId: to }],
      reason: 'Moved to another area',
    });
  /** the marks step of the facts job until nothing waits (the seed marks a year: too much for one request) */
  const facts = async () => {
    const job = h.app.get(InsightsFactsJob);
    const left = async () =>
      (await o.kpiDirtyMark.count({ where: { tenantId } })) + (await o.kpiRangeMark.count({ where: { tenantId } }));
    for (let i = 0; i < 20 && (await left()) > 0; i++)
      await job.runTenant(tenantId, { day: A.today, hhmm: '10:00', only: ['marks'] });
    if (await left()) throw new Error('marks left');
  };
  const liveVisits = () =>
    o.visit.findMany({ where: { tenantId, deletedAt: null }, select: { id: true, userId: true, planItemId: true } });
  return {
    A,
    tenantId,
    first: A.userId,
    taker,
    third,
    mobiles,
    customers,
    mon,
    dow,
    post,
    get,
    wf,
    plan,
    planLive,
    planDraft,
    planEnded,
    visitOpen,
    work,
    handOver,
    liveVisits,
    facts,
  };
}
export type HandoverFixture = Awaited<ReturnType<typeof handoverFixture>>;
