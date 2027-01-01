import { randomUUID } from 'node:crypto';
import { OwnDayPlansService } from '../../src/planning/own-day-plans.service.js';
import { PeriodsService } from '../../src/planning/periods.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, login, seedTestTenant } from '../support/harness.js';
import { weeklyOffAfter } from '../support/weekly-off.js';

/**
 * SEC10-2 L9 (PHASE10_CONTRACT §11.9.6): the own-plan expiry step works through several hundred waiting own plans —
 * more than one keyset page of 500 — one transaction per plan, every plan exactly once, nothing of another
 * organization, and stays well inside the job budget.
 */
const api = '/api/v1';
const N = 540;
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describeDb('Phase 10 — own plan expiry under load (L9)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  const from = () => shift(A.today, 30);
  const through = () => shift(from(), N - 1);

  /** Own daily plans of the field user on N days (DRAFT and SUBMITTED, one item each), made like the API makes one. */
  const seedPlans = async (t: typeof A, statuses: string[]) => {
    const role = await h.owner.role.create({
      data: {
        tenantId: t.tenantId,
        key: 'SELF_PLANNER_L',
        name: 'Self planner',
        permissionKeys: ['plan.own.create'],
        status: 'ACTIVE',
        dataScope: 'OWN',
        calculatedChannel: 'MOBILE',
        confirmedChannel: 'MOBILE',
      },
    });
    await h.owner.userRole.create({ data: { tenantId: t.tenantId, userId: t.userId, roleId: role.id } });
    const field = await login(h, t.code);
    const r = await h
      .http()
      .post(`${api}/mobile/plans/day`)
      .set({ ...field.headers, 'Idempotency-Key': randomUUID() })
      .send({ date: from(), submit: false, items: [{ customerId: t.customerIds[0] }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const model = await h.owner.plan.findUniqueOrThrow({ where: { id: r.body.data.id as string } });
    const ws = (await h.owner.orgSettings.findUnique({ where: { tenantId: t.tenantId } }))?.weekStart ?? 1;
    await h.app
      .get(PrismaService)
      .withTenant(t.tenantId, (tx) => h.app.get(PeriodsService).generateRange(tx, t.tenantId, from(), through(), ws));
    await h.owner.$executeRaw`
      WITH d AS (
        SELECT pp.id AS period_id, pp.start_date, row_number() OVER (ORDER BY pp.start_date) AS n
          FROM planning_periods pp
         WHERE pp.tenant_id = ${t.tenantId}::uuid AND pp.kind = 'DAY'
           AND pp.start_date BETWEEN ${shift(from(), 1)}::date AND ${through()}::date),
      p AS (
        INSERT INTO plans (id, tenant_id, period_id, kind, owner_user_id, status, workflow_version, origin, created_by)
        SELECT gen_random_uuid(), ${t.tenantId}::uuid, d.period_id, 'DAY', ${t.userId}::uuid,
               (${statuses}::text[])[1 + (d.n % ${statuses.length})], ${model.workflowVersion}, 'OWN', ${t.userId}::uuid
          FROM d RETURNING id, period_id)
      INSERT INTO plan_items (id, tenant_id, plan_id, item_type, user_id, customer_id, date, sequence, state, source)
      SELECT gen_random_uuid(), ${t.tenantId}::uuid, p.id, 'VISIT', ${t.userId}::uuid, ${t.customerIds[0]}::uuid,
             d.start_date, 1, 'PLANNED', 'MANUAL'
        FROM p JOIN d ON d.period_id = p.period_id`;
  };
  const waiting = (tenantId: string) =>
    h.owner.plan.count({ where: { tenantId, origin: 'OWN', kind: 'DAY', live: true, publishedAt: null } });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10L');
    B = await seedTestTenant(h, 'P10K');
    // the API refuses an own plan on a weekly off: in 30 days (the weekday after next) is a working day on every weekday
    for (const t of [A, B]) await weeklyOffAfter(h, t.tenantId, t.today);
    await seedPlans(A, ['DRAFT', 'SUBMITTED']);
    await seedPlans(B, ['DRAFT']);
  }, 300_000);
  afterAll(async () => h?.close());

  it(`${N} waiting own plans: all cancelled once (DAY_PASSED), over two pages, quickly; another organization untouched`, async () => {
    expect(await waiting(A.tenantId)).toBe(N);
    const bBefore = await waiting(B.tenantId);
    const svc = h.app.get(OwnDayPlansService);
    const t0 = Date.now();
    const out = await svc.expire(A.tenantId, shift(through(), 1));
    const ms = Date.now() - t0;
    expect(out).toEqual({ ownPlansExpired: N, ownPlansExpirySkipped: 0, ownPlansExpiryFailed: 0 });
    expect(await waiting(A.tenantId)).toBe(0);
    expect(await waiting(B.tenantId)).toBe(bBefore);
    // one cancellation each: no plan was processed twice
    const st = await h.owner.$queryRaw<{ status: string; n: number }[]>`
      SELECT status, count(*)::int AS n FROM plans WHERE tenant_id = ${A.tenantId}::uuid AND origin = 'OWN'
       GROUP BY status`;
    expect(st).toEqual([{ status: 'CANCELLED', n: N }]);
    const notes = await h.owner.outboxEvent.count({
      where: { tenantId: A.tenantId, eventType: 'notification.requested', aggregateType: 'plan' },
    });
    expect(notes).toBe(N);
    // a second run finds nothing
    expect(await svc.expire(A.tenantId, shift(through(), 1))).toEqual({
      ownPlansExpired: 0,
      ownPlansExpirySkipped: 0,
      ownPlansExpiryFailed: 0,
    });
    process.stdout.write(`[L9] expired ${N} own plans in ${ms} ms (${(ms / N).toFixed(1)} ms / plan)\n`);
    expect(ms).toBeLessThan(60_000);
  }, 180_000);
});
