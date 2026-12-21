import { PeriodsService } from '../../src/planning/periods.service.js';
import { PlanGenerationService } from '../../src/planning/plan-generation.service.js';
import { PlanningMaintenanceJob } from '../../src/planning/planning-job.js';
import { WeekClosureService } from '../../src/planning/week-closure.service.js';
import { TargetsService } from '../../src/planning/targets.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const N = Number(process.env.PERF_N ?? 10_000);
const PER = 20;
// ceilings ≈ 3× the measured times (PROGRESS.md, 2026-12-21); overridable for slow CI machines
const ceiling = (name: string, ms: number) => Number(process.env[`PERF_${name}_CEILING_MS`] ?? ms);
// measured 2026-12-21 at 10 000 employees: daily job 12.8 s, publish 22.3 s, closure 47.5 s, KPI 20.8 s, 100 week
// candidate sets 1.8 s
const DAILY_CEILING_MS = ceiling('DAILY', 40_000);
const PUBLISH_CEILING_MS = ceiling('PUBLISH', 70_000);
const CLOSURE_CEILING_MS = ceiling('CLOSURE', 150_000);
const KPI_CEILING_MS = ceiling('KPI', 65_000);
const WEEK_GEN_CEILING_MS = ceiling('WEEK_GEN', 10_000);
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * BUILD_GUIDE Phase 8 exit (PHASE8_CONTRACT §10 module 8): daily plan generation for 10 000 employees × 20 visits
 * (the `planning.maintenance` job: weekly plans start, daily plans + items copied for today and tomorrow) and the
 * daily publish that creates 200 000 planned visits; week closure of 10 000 employees (pending flagged, summaries +
 * KPI snapshots frozen, open work carried to next week, plans completed) as the job's step. Data is inserted in bulk
 * SQL; the measured times are printed and recorded in PROGRESS.md. Ceilings are about 3× the measured times (env PERF_<NAME>_CEILING_MS overrides; PERF_N scales the employees).
 */
describeDb('Phase 8 stress — daily generation and week closure at 10 000 employees', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  const times: Record<string, number> = {};
  const time = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    const out = await fn();
    times[label] = Math.round(performance.now() - t0);
    return out;
  };
  let tid = '';
  let today = '';

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P8PERF');
    tid = A.tenantId;
    today = A.today;
    await h.owner.approvalRule.updateMany({ where: { tenantId: tid }, data: { status: 'INACTIVE' } });
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: tid, key: 'FIELD_EMPLOYEE' } });
    await time('seedPeople', async () => {
      await h.owner.$executeRaw`
        INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, reports_to_user_id, updated_at)
        SELECT gen_random_uuid(), ${tid}::uuid, 'PF-' || g, 'Perf ' || g, '5' || lpad(g::text, 9, '0'),
               ${A.managerId}::uuid, now()
          FROM generate_series(1, ${N}) g`;
      await h.owner.$executeRaw`
        INSERT INTO user_roles (id, tenant_id, user_id, role_id)
        SELECT gen_random_uuid(), ${tid}::uuid, id, ${role.id}::uuid FROM users
         WHERE tenant_id = ${tid}::uuid AND employee_code LIKE 'PF-%'`;
      await h.owner.$executeRaw`
        INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
        SELECT gen_random_uuid(), ${tid}::uuid, 'ORG_REPORTING', ${A.nodeIds.ORG_REPORTING!.team}::uuid, id, true,
               DATE '2026-01-01'
          FROM users WHERE tenant_id = ${tid}::uuid AND employee_code LIKE 'PF-%'`;
      // 2 000 customers shared round-robin (20 distinct per employee)
      await h.owner.$executeRaw`
        INSERT INTO customers (id, tenant_id, code, name, status, assigned_user_id, source, updated_at)
        SELECT gen_random_uuid(), ${tid}::uuid, 'PFC-' || g, 'Perf customer ' || g, 'ACTIVE', NULL, 'SYSTEM', now()
          FROM generate_series(1, 2000) g`;
    });
    await h.app
      .get(PrismaService)
      .withTenant(tid, (tx) =>
        h.app.get(PeriodsService).generateRange(tx, tid, shift(today, -14), shift(today, 14), 1),
      );
  });
  afterAll(async () => {
    process.stdout.write(`[perf] Phase 8 planning timings (ms): ${JSON.stringify(times)}\n`);
    await h.close();
  });

  /** One WEEK plan per perf employee in the week of `day`, 20 VISIT items each on `itemDay`. */
  async function weeklyPlans(day: string, itemDay: string, status: string, label: string) {
    const period = await h.owner.planningPeriod.findFirstOrThrow({
      where: {
        tenantId: tid,
        kind: 'WEEK',
        startDate: { lte: new Date(`${day}T00:00:00Z`) },
        endDate: { gte: new Date(`${day}T00:00:00Z`) },
      },
    });
    await time(`seed${label}`, async () => {
      await h.owner.$executeRaw`
        INSERT INTO plans (id, tenant_id, period_id, kind, owner_user_id, title, status, workflow_version, updated_at)
        SELECT gen_random_uuid(), ${tid}::uuid, ${period.id}::uuid, 'WEEK', u.id, ${label}, ${status}, 1, now()
          FROM users u WHERE u.tenant_id = ${tid}::uuid AND u.employee_code LIKE 'PF-%'`;
      await h.owner.$executeRaw`
        WITH c AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS rn FROM customers
                    WHERE tenant_id = ${tid}::uuid AND code LIKE 'PFC-%'),
             p AS (SELECT p.id, p.owner_user_id, row_number() OVER (ORDER BY p.id) AS rn FROM plans p
                    WHERE p.tenant_id = ${tid}::uuid AND p.period_id = ${period.id}::uuid AND p.title = ${label})
        INSERT INTO plan_items (id, tenant_id, plan_id, item_type, user_id, customer_id, date, sequence, source, state,
                                updated_at)
        SELECT gen_random_uuid(), ${tid}::uuid, p.id, 'VISIT', p.owner_user_id, c.id, ${itemDay}::date, j, 'GENERATED',
               'PLANNED', now()
          FROM p CROSS JOIN generate_series(1, ${PER}) j
          JOIN c ON c.rn = ((p.rn * ${PER} + j) % 2000)`;
    });
    // an established database has planner statistics; bulk-seeded tables get them now
    await h.owner.$executeRawUnsafe('ANALYZE plans, plan_items, customers, users, visits, exception_events');
    return period;
  }

  it(`daily generation (job) + publish: ${N} employees × ${PER} visits`, async () => {
    await weeklyPlans(today, today, 'APPROVED', 'ThisWeek');
    const job = h.app.get(PlanningMaintenanceJob);
    const r = await time('dailyGenerationJob', () => job.runTenant(tid, today, '06:00'));
    expect(r.dailyPlans).toBeGreaterThanOrEqual(N);
    expect(r.dailyItems).toBeGreaterThanOrEqual(N * PER);
    const gen = h.app.get(PlanGenerationService);
    const pub = await time('dailyPublish', () =>
      h.app.get(PrismaService).withTenant(tid, (tx) => gen.publishDailyIn(tx, tid, today, {}, A.managerId), {
        timeoutMs: 600_000,
      }),
    );
    expect(pub.plans).toBeGreaterThanOrEqual(N);
    expect(pub.visits).toBeGreaterThanOrEqual(N * PER);
    expect(times.dailyGenerationJob).toBeLessThan(DAILY_CEILING_MS);
    expect(times.dailyPublish).toBeLessThan(PUBLISH_CEILING_MS);
  });

  it(`week closure (job step): ${N} employees`, async () => {
    const prevDay = shift(today, -7);
    const period = await weeklyPlans(prevDay, prevDay, 'IN_PROGRESS', 'LastWeek');
    // a realistic end of week: 12 executed (visits done), 3 missed, 5 still planned per employee
    await time('seedLastWeekOutcomes', async () => {
      await h.owner.$executeRaw`
        UPDATE plan_items i SET state = CASE WHEN i.sequence <= 12 THEN 'EXECUTED' WHEN i.sequence <= 15 THEN 'MISSED'
                                       ELSE 'PLANNED' END
          FROM plans p WHERE p.id = i.plan_id AND p.tenant_id = ${tid}::uuid AND p.title = 'LastWeek'`;
      await h.owner.$executeRaw`
        WITH v AS (
          INSERT INTO visits (id, tenant_id, customer_id, user_id, planned_date, sequence, status, workflow_version)
          SELECT gen_random_uuid(), ${tid}::uuid, i.customer_id, i.user_id, i.date, i.sequence,
                 CASE WHEN i.state = 'EXECUTED' THEN 'COMPLETED' ELSE 'MISSED' END, 1
            FROM plan_items i JOIN plans p ON p.id = i.plan_id
           WHERE p.tenant_id = ${tid}::uuid AND p.title = 'LastWeek' AND i.state IN ('EXECUTED', 'MISSED')
          RETURNING id, user_id, customer_id, planned_date)
        UPDATE plan_items i SET visit_id = v.id FROM v
         WHERE i.user_id = v.user_id AND i.customer_id = v.customer_id AND i.date = v.planned_date
           AND i.tenant_id = ${tid}::uuid`;
      await h.owner.$executeRaw`
        INSERT INTO exception_events (id, tenant_id, kind, user_id, customer_id, visit_id, plan_item_id, date,
                                      reason_code, status, owner_user_id, source, updated_at)
        SELECT gen_random_uuid(), ${tid}::uuid, 'MISSED', i.user_id, i.customer_id, i.visit_id, i.id, i.date,
               'SHOP_CLOSED', 'OPEN', ${A.managerId}::uuid, 'SYNC', now()
          FROM plan_items i JOIN plans p ON p.id = i.plan_id
         WHERE p.tenant_id = ${tid}::uuid AND p.title = 'LastWeek' AND i.state = 'MISSED'`;
    });
    await h.owner.$executeRawUnsafe('ANALYZE plans, plan_items, visits, exception_events');
    const svc = h.app.get(WeekClosureService);
    const closure = await time('weekClosureJobStep', () =>
      h.app.get(PrismaService).withTenant(tid, (tx) => svc.closeIn(tx, tid, period.id, null, today), {
        timeoutMs: 600_000,
      }),
    );
    for (const [k, ms] of Object.entries((closure.totals as { timings?: Record<string, number> }).timings ?? {}))
      times[`weekClosure.${k}`] = ms;
    expect(closure).toMatchObject({ status: 'DONE' });
    expect(closure.employees).toBeGreaterThanOrEqual(N);
    expect(closure.pendingFlagged).toBeGreaterThanOrEqual(N * 5);
    expect(closure.carriedForward).toBeGreaterThanOrEqual(N * 8);
    const frozen = await h.owner.weekSummary.count({ where: { tenantId: tid, periodId: period.id } });
    expect(frozen).toBeGreaterThanOrEqual(N);
    const sample = await h.owner.weekSummary.findFirstOrThrow({
      where: { tenantId: tid, periodId: period.id, planned: PER },
    });
    expect(sample).toMatchObject({ planned: 20, completed: 12, missed: 3, pending: 5, carriedForward: 8 });
    expect(times.weekClosureJobStep).toBeLessThan(CLOSURE_CEILING_MS);
  });

  it(`KPI step with real allocations: ${N} employees`, async () => {
    const day = today;
    const period =
      (await h.owner.planningPeriod.findFirst({
        where: {
          tenantId: tid,
          kind: 'MONTH',
          startDate: { lte: new Date(`${day}T00:00:00Z`) },
          endDate: { gte: new Date(`${day}T00:00:00Z`) },
        },
      })) ??
      (await h.owner.planningPeriod.findFirstOrThrow({
        where: {
          tenantId: tid,
          kind: 'WEEK',
          startDate: { lte: new Date(`${day}T00:00:00Z`) },
          endDate: { gte: new Date(`${day}T00:00:00Z`) },
        },
      }));
    await time('seedTargets', async () => {
      const [t] = await h.owner.$queryRaw<{ id: string }[]>`
        INSERT INTO targets (id, tenant_id, period_id, node_id, type_code, value, status, workflow_version, updated_at)
        VALUES (gen_random_uuid(), ${tid}::uuid, ${period.id}::uuid, ${A.nodeIds.ORG_REPORTING!.root}::uuid, 'VISIT',
                ${N * PER}, 'PUBLISHED', 1, now())
        RETURNING id::text`;
      const [team] = await h.owner.$queryRaw<{ id: string }[]>`
        INSERT INTO target_allocations (id, tenant_id, target_id, node_id, value, updated_at)
        VALUES (gen_random_uuid(), ${tid}::uuid, ${t!.id}::uuid, ${A.nodeIds.ORG_REPORTING!.team}::uuid, ${N * PER}, now())
        RETURNING id::text`;
      await h.owner.$executeRaw`
        INSERT INTO target_allocations (id, tenant_id, target_id, parent_allocation_id, user_id, value, updated_at)
        SELECT gen_random_uuid(), ${tid}::uuid, ${t!.id}::uuid, ${team!.id}::uuid, u.id, ${PER}, now()
          FROM users u WHERE u.tenant_id = ${tid}::uuid AND u.employee_code LIKE 'PF-%'`;
    });
    await h.owner.$executeRawUnsafe('ANALYZE targets, target_allocations, kpi_snapshots');
    const svc = h.app.get(TargetsService);
    const n = await time('kpiRecomputeStep', () =>
      h.app.get(PrismaService).withTenant(tid, (tx) => svc.recomputeIn(tx, day), { timeoutMs: 600_000 }),
    );
    expect(n).toBeGreaterThanOrEqual(N);
    expect(times.kpiRecomputeStep).toBeLessThan(KPI_CEILING_MS);
  });

  it('weekly generation candidates: 100 employees (one plan each, beats + done / planned history)', async () => {
    const users = await h.owner.user.findMany({
      where: { tenantId: tid, employeeCode: { startsWith: 'PF-' } },
      select: { id: true },
      take: 100,
    });
    const gen = h.app.get(PlanGenerationService);
    const from = shift(today, 7);
    await time('weekCandidates100', () =>
      h.app.get(PrismaService).withTenant(
        tid,
        async (tx) => {
          for (const u of users) await gen.weekCandidates(tx, u.id, from, shift(from, 6));
        },
        { timeoutMs: 600_000 },
      ),
    );
    expect(times.weekCandidates100).toBeLessThan(WEEK_GEN_CEILING_MS);
  });
});
