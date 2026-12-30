import { writeFileSync } from 'node:fs';
import { Prisma } from '../../src/generated/prisma/client.js';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { PeriodsService } from '../../src/planning/periods.service.js';
import { PlanGenerationService } from '../../src/planning/plan-generation.service.js';
import { PlanningMaintenanceJob } from '../../src/planning/planning-job.js';
import { WeekClosureService } from '../../src/planning/week-closure.service.js';
import { TargetsService } from '../../src/planning/targets.service.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  syncOp,
  webLogin,
} from '../support/harness.js';

const N = Number(process.env.PERF_N ?? 10_000);
const PER = 20;
// PERF_ONLY=closure,reads,…: only these steps (names: daily, closure, kpi, weekGen, reads); the others are skipped
const ONLY = process.env.PERF_ONLY?.split(',').map((x) => x.trim());
const step = (name: string) => (!ONLY || ONLY.includes(name) ? it : it.skip);

/**
 * PERF_EXPLAIN=<file>: every statement of the closure with a CTE is also run as EXPLAIN (ANALYZE, BUFFERS) in a savepoint
 * that is rolled back, in the same transaction and state, and its plan written to the file; every statement is timed.
 * The plan proves what the planner does with rows written earlier in the same transaction (no statistics).
 */
const EXPLAIN = process.env.PERF_EXPLAIN;
type Timed = { ms: number; explainMs: number; text: string };
const explaining = (tx: Tx, plans: string[], timed: Timed[]): Tx =>
  new Proxy(tx, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r) as unknown;
      if (k !== '$queryRaw' && k !== '$executeRaw') return v;
      const real = (v as (q: Prisma.Sql) => Promise<unknown>).bind(t);
      return async (first: TemplateStringsArray | Prisma.Sql, ...rest: unknown[]) => {
        const q = first instanceof Prisma.Sql ? first : Prisma.sql(first, ...(rest as never[]));
        const short = q.text.replace(/\s+/g, ' ').trim();
        const t0 = performance.now();
        if (/ AS (MATERIALIZED )?\(/.test(short) || short.startsWith('DELETE FROM kpi_dirty_marks')) {
          await t.$executeRawUnsafe('SAVEPOINT perf_explain');
          const rows = await t.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
            `EXPLAIN (ANALYZE, BUFFERS) ${q.text}`,
            ...q.values,
          );
          await t.$executeRawUnsafe('ROLLBACK TO SAVEPOINT perf_explain');
          await t.$executeRawUnsafe('RELEASE SAVEPOINT perf_explain');
          plans.push(`---- ${short.slice(0, 300)}\n${rows.map((x) => x['QUERY PLAN']).join('\n')}\n`);
        }
        const t1 = performance.now();
        const out = await real(q);
        timed.push({
          ms: Math.round(performance.now() - t1),
          explainMs: Math.round(t1 - t0),
          text: short.slice(0, 140),
        });
        return out;
      };
    },
  });
// ceilings ≈ 3× the measured times (PROGRESS.md, 2026-12-21); overridable for slow CI machines
const ceiling = (name: string, ms: number) => Number(process.env[`PERF_${name}_CEILING_MS`] ?? ms);
// measured 2026-12-21 at 10 000 employees: daily job 12.8 s, publish 22.3 s, closure 47.5 s, KPI 20.8 s, 100 week
// candidate sets 1.8 s
const DAILY_CEILING_MS = ceiling('DAILY', 40_000);
const PUBLISH_CEILING_MS = ceiling('PUBLISH', 70_000);
const CLOSURE_CEILING_MS = ceiling('CLOSURE', 150_000);
const KPI_CEILING_MS = ceiling('KPI', 65_000);
const WEEK_GEN_CEILING_MS = ceiling('WEEK_GEN', 10_000);
// review T2 reads, measured 2026-12-21 at 10 000 employees: open-week summary org page 1.6 s, one employee 25 ms, mobile
// 55 ms; `plans` pull drain 31 ms; absence create 0.6 s, detail 1.0 s (200 teammates × 28 visits scored). Ceilings ≈ 3×
// measured, with a 500 ms floor for the millisecond-scale reads (HTTP / scheduler jitter)
const SUMMARY_ORG_CEILING_MS = ceiling('SUMMARY_ORG', 5_000);
const SUMMARY_ONE_CEILING_MS = ceiling('SUMMARY_ONE', 500);
const SUMMARY_MOBILE_CEILING_MS = ceiling('SUMMARY_MOBILE', 500);
const PLANS_PULL_CEILING_MS = ceiling('PLANS_PULL', 500);
const REPLAN_CREATE_CEILING_MS = ceiling('REPLAN_CREATE', 2_000);
const REPLAN_DETAIL_CEILING_MS = ceiling('REPLAN_DETAIL', 3_000);
const dateOf = (d: Date) => d.toISOString().slice(0, 10);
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

  step('daily')(`daily generation (job) + publish: ${N} employees × ${PER} visits`, async () => {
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

  step('closure')(`week closure (job step): ${N} employees`, async () => {
    const prevDay = shift(today, -7);
    // alone (PERF_ONLY=closure): this week's live plans, where the carried work goes, without generating the days
    if (!(await h.owner.plan.count({ where: { tenantId: tid, title: 'ThisWeek' } })))
      await weeklyPlans(today, today, 'APPROVED', 'ThisWeek');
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
    // the people were employed before the week: the closure writes the facts of everybody who existed by its end
    // (§2.7, joiners), and people seeded today would leave its own fact statements and the carried count out (P11-B112)
    await h.owner.$executeRaw`
      UPDATE users SET created_at = ${period.startDate}::timestamptz - interval '30 days' WHERE tenant_id = ${tid}::uuid`;
    await h.owner.$executeRawUnsafe('ANALYZE plans, plan_items, visits, exception_events, users');
    // the facts of the week as the nightly job leaves them (the closure copies and freezes them)
    await time('seedLastWeekFacts', async () => {
      const ids = (
        await h.owner.user.findMany({
          where: { tenantId: tid, employeeCode: { startsWith: 'PF-' } },
          select: { id: true },
        })
      ).map((u) => u.id);
      const days = Array.from({ length: 7 }, (_, i) => shift(dateOf(period.startDate), i));
      const facts = h.app.get(FactsService);
      await h.app.get(PrismaService).withTenant(
        tid,
        async (tx) =>
          facts.write(tx, await facts.context(tx, tid, today), {
            userIds: ids.flatMap((u) => days.map(() => u)),
            days: ids.flatMap(() => days),
          }),
        { timeoutMs: 600_000 },
      );
    });
    await h.owner.$executeRawUnsafe('ANALYZE kpi_daily_facts');
    const svc = h.app.get(WeekClosureService);
    const plans: string[] = [];
    const stmts: Timed[] = [];
    // PERF probe (B4b window, not committed): what the same tenant waits while the closure runs
    const api = '/api/v1';
    const field = await login(h, A.code);
    const mgr = await webLogin(h, A.code, '9876543211');
    const next = shift(today, 7);
    const draft = await h
      .http()
      .post(`${api}/admin/plans`)
      .set({ ...mgr.headers, 'Idempotency-Key': crypto.randomUUID() })
      .send({
        kind: 'WEEK',
        date: next,
        ownerUserId: A.userId,
        items: [{ itemType: 'VISIT', customerId: A.customerIds[0], date: next }],
      });
    let plan = draft.body.data as { id: string; version: number } | undefined;
    const visits = await h.owner.visit.findMany({
      where: { tenantId: tid, userId: A.userId, plannedDate: new Date(`${today}T00:00:00Z`), status: 'PLANNED' },
      orderBy: { sequence: 'asc' },
    });
    process.stdout.write(
      `[probe] draft ${draft.status} ${plan ? 'ok' : JSON.stringify(draft.body).slice(0, 200)}; field visits today ${visits.length}\n`,
    );
    const push = (op: object) =>
      h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set(field.headers)
        .send({ operations: [op] });
    const waits: Record<string, number[]> = { checkIn: [], visit: [], plan: [] };
    const outcome: Record<string, Record<string, number>> = { checkIn: {}, visit: {}, plan: {} };
    const timed = async (k: string, fn: () => Promise<string>) => {
      const t0 = performance.now();
      let r: string;
      try {
        r = await fn();
      } catch (e) {
        r = `ERR ${String(e).slice(0, 60)}`;
      }
      waits[k]!.push(Math.round(performance.now() - t0));
      outcome[k]![r] = (outcome[k]![r] ?? 0) + 1;
    };
    let vi = 0;
    let ci = 1;
    const round = () =>
      Promise.all([
        timed('checkIn', async () => {
          const r = await push(
            syncOp({
              entity: 'attendance',
              op: 'CREATE',
              payload: { date: today, checkInLat: 19.9976, checkInLng: 73.7899 },
            }),
          );
          return `${r.status} ${(r.body?.data?.results?.[0]?.status as string) ?? r.body?.error?.code}`;
        }),
        timed('visit', async () => {
          const v = visits[vi++];
          if (!v) return 'no visit left';
          const r = await push(
            syncOp({
              entity: 'visit',
              entityId: v.id,
              op: 'ACTION',
              action: 'check_in',
              baseVersion: v.version,
              payload: { lat: 20, lng: 73.8 },
            }),
          );
          return `${r.status} ${(r.body?.data?.results?.[0]?.status as string) ?? r.body?.error?.code}`;
        }),
        timed('plan', async () => {
          if (!plan) return 'no draft';
          const r = await h
            .http()
            .post(`${api}/admin/plans/${plan.id}/items`)
            .set({ ...mgr.headers, 'Idempotency-Key': crypto.randomUUID() })
            .send({
              version: plan.version,
              items: [{ itemType: 'VISIT', customerId: A.customerIds[ci++ % A.customerIds.length], date: next }],
            });
          if (r.status === 200) plan = r.body.data;
          return `${r.status} ${r.body?.error?.code ?? ''}`;
        }),
      ]);
    // the same requests once without the closure
    await round();
    const before = Object.fromEntries(Object.entries(waits).map(([k, v]) => [k, v[0]]));
    for (const k of Object.keys(waits)) waits[k] = [];
    let running = true;
    const stats = { longestTxMs: 0, longestLockWaitMs: 0, maxWaiting: 0, rssMaxMb: 0, heapMaxMb: 0 };
    const sampler = (async () => {
      while (running) {
        const [x] = await h.owner.$queryRaw<{ tx: number; lock: number; waiting: number }[]>`
          SELECT COALESCE(max(EXTRACT(EPOCH FROM now() - xact_start) * 1000) FILTER (WHERE xact_start IS NOT NULL), 0)::float8 AS tx,
                 COALESCE(max(EXTRACT(EPOCH FROM now() - query_start) * 1000) FILTER (WHERE wait_event_type = 'Lock'), 0)::float8 AS lock,
                 count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS waiting
            FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`;
        stats.longestTxMs = Math.max(stats.longestTxMs, Math.round(x!.tx));
        stats.longestLockWaitMs = Math.max(stats.longestLockWaitMs, Math.round(x!.lock));
        stats.maxWaiting = Math.max(stats.maxWaiting, x!.waiting);
        const m = process.memoryUsage();
        stats.rssMaxMb = Math.max(stats.rssMaxMb, Math.round(m.rss / 1048576));
        stats.heapMaxMb = Math.max(stats.heapMaxMb, Math.round(m.heapUsed / 1048576));
        await new Promise((r) => setTimeout(r, 100));
      }
    })();
    const rssBefore = Math.round(process.memoryUsage().rss / 1048576);
    const probing = (async () => {
      await new Promise((r) => setTimeout(r, 500));
      while (running) {
        await round();
        await new Promise((r) => setTimeout(r, 1000));
      }
    })();
    const closure = await time('weekClosureJobStep', () =>
      h.app
        .get(PrismaService)
        .withTenant(
          tid,
          (tx) => svc.closeIn(EXPLAIN ? explaining(tx, plans, stmts) : tx, tid, period.id, null, today),
          {
            timeoutMs: 600_000,
          },
        )
        .finally(() => {
          running = false;
        }),
    );
    await Promise.all([sampler, probing]);
    if (EXPLAIN) {
      writeFileSync(EXPLAIN, plans.join('\n'));
      const top = [...stmts].sort((a, b) => b.ms - a.ms).slice(0, 12);
      process.stdout.write(
        `[explain] ${plans.length} plans → ${EXPLAIN}\n${top.map((x) => `  ${x.ms} ms (explain ${x.explainMs}) ${x.text}`).join('\n')}\n`,
      );
    }
    // the live preview of the running week for the whole organization, after the closure
    const admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    const preview = await time('weekPreviewOrgAfterClosure', () =>
      h.http().get(`${api}/admin/planning/weeks/summary`).query({ date: today }).set(admin.headers),
    );
    process.stdout.write(
      `[probe] preview ${preview.status} employees ${preview.body?.data?.totals?.employees ?? '?'}\n`,
    );
    const sum = (v: number[]) => ({
      n: v.length,
      median: [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? null,
      max: Math.max(0, ...v),
    });
    process.stdout.write(
      `[probe] ${JSON.stringify({ before, during: Object.fromEntries(Object.entries(waits).map(([k, v]) => [k, sum(v)])), outcome, stats, rssBefore })}\n`,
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

  step('kpi')(`KPI step with real allocations: ${N} employees`, async () => {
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

  step('weekGen')(
    'weekly generation candidates: 100 employees (one plan each, beats + done / planned history)',
    async () => {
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
    },
  );
  step('reads')(
    `reads at scale (review T2): open-week summary, plans sync pull, absence replanning detail — ${N} employees`,
    async () => {
      const api = '/api/v1';
      const admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
      // the seeded field user gets a running week of 20 visits today and a published daily plan (with visits)
      const period = await h.owner.planningPeriod.findFirstOrThrow({
        where: {
          tenantId: tid,
          kind: 'WEEK',
          startDate: { lte: new Date(`${today}T00:00:00Z`) },
          endDate: { gte: new Date(`${today}T00:00:00Z`) },
        },
      });
      await h.owner.$executeRaw`
      WITH p AS (
        INSERT INTO plans (id, tenant_id, period_id, kind, owner_user_id, title, status, workflow_version, updated_at)
        VALUES (gen_random_uuid(), ${tid}::uuid, ${period.id}::uuid, 'WEEK', ${A.userId}::uuid, 'Field', 'IN_PROGRESS', 1,
                now())
        RETURNING id)
      INSERT INTO plan_items (id, tenant_id, plan_id, item_type, user_id, customer_id, date, sequence, source, state,
                              updated_at)
      SELECT gen_random_uuid(), ${tid}::uuid, p.id, 'VISIT', ${A.userId}::uuid, c.id, ${today}::date, c.rn, 'GENERATED',
             'PLANNED', now()
        FROM p, (SELECT id, row_number() OVER (ORDER BY code) AS rn FROM customers
                  WHERE tenant_id = ${tid}::uuid AND code LIKE 'PFC-%' ORDER BY code LIMIT ${PER}) c`;
      const gen = h.app.get(PlanGenerationService);
      await h.app.get(PrismaService).withTenant(tid, async (tx) => {
        await gen.generateDailyIn(tx, tid, today, [A.userId], null);
        await gen.publishDailyIn(tx, tid, today, { ownerIds: [A.userId] }, null);
      });
      await h.owner.$executeRawUnsafe('ANALYZE plans, plan_items, visits, exception_events');

      // open-week summary (not frozen): the organization's first page, one employee, my own on the phone
      const org = await time('weekSummaryOpenOrg', () =>
        h.http().get(`${api}/admin/planning/weeks/summary`).query({ date: today }).set(admin.headers).expect(200),
      );
      expect(org.body.data.frozen).toBe(false);
      expect(org.body.data.employees.length).toBeGreaterThan(0);
      const one = await time('weekSummaryOpenOneEmployee', () =>
        h
          .http()
          .get(`${api}/admin/planning/weeks/summary`)
          .query({ date: today, userId: A.userId })
          .set(admin.headers)
          .expect(200),
      );
      expect(one.body.data.employees).toEqual([expect.objectContaining({ userId: A.userId, planned: PER })]);
      const field = await login(h, A.code);
      const mine = await time('weekSummaryOpenMobile', () =>
        h.http().get(`${api}/mobile/plans/week-summary`).query({ date: today }).set(field.headers).expect(200),
      );
      expect(mine.body.data.employees).toEqual([expect.objectContaining({ userId: A.userId, planned: PER })]);

      // `plans` sync pull for the field user (full drain, every page) with 10 000 employees' plans in the tables
      const changes: { entity: string }[] = [];
      await time('plansSyncPullDrain', async () => {
        let cursor: string | undefined;
        for (let i = 0; i < 200; i++) {
          const r = (
            await h
              .http()
              .get(`${api}/mobile/sync/pull`)
              .query({ dataset: 'plans', ...(cursor ? { cursor } : {}) })
              .set(field.headers)
              .expect(200)
          ).body.data as { changes: { entity: string }[]; nextCursor: string; hasMore: boolean };
          changes.push(...r.changes);
          cursor = r.nextCursor;
          if (!r.hasMore) break;
        }
      });
      expect(changes.filter((c) => c.entity === 'plan').length).toBeGreaterThanOrEqual(2); // week + today

      // absence replanning: one perf employee absent today (20 visits + carried work), 200 teammates with free capacity
      // (organization capacity 40) → every (visit, teammate) pair scored for suggestions
      await h.owner.tenant.update({
        where: { id: tid },
        data: { policyDefaults: { planning: { maxVisitsPerDay: 40 } } },
      });
      const absent = await h.owner.user.findFirstOrThrow({ where: { tenantId: tid, employeeCode: 'PF-1' } });
      const ev = await time('replanningCreate', () =>
        h
          .http()
          .post(`${api}/admin/replanning-events`)
          .set({ ...admin.headers, 'Idempotency-Key': crypto.randomUUID() })
          .send({ userId: absent.id, fromDate: today, toDate: today, reason: 'Perf absence' })
          .expect(200),
      );
      expect(ev.body.data.affectedTotal).toBeGreaterThanOrEqual(PER); // + the work carried in from last week
      const detail = await time('replanningDetail', () =>
        h.http().get(`${api}/admin/replanning-events/${ev.body.data.id}`).set(admin.headers).expect(200),
      );
      expect(detail.body.data.availability.length).toBe(Math.min(200, N - 1));
      expect(detail.body.data.suggestions.length).toBeGreaterThan(0);

      expect(times.weekSummaryOpenOrg).toBeLessThan(SUMMARY_ORG_CEILING_MS);
      expect(times.weekSummaryOpenOneEmployee).toBeLessThan(SUMMARY_ONE_CEILING_MS);
      expect(times.weekSummaryOpenMobile).toBeLessThan(SUMMARY_MOBILE_CEILING_MS);
      expect(times.plansSyncPullDrain).toBeLessThan(PLANS_PULL_CEILING_MS);
      expect(times.replanningCreate).toBeLessThan(REPLAN_CREATE_CEILING_MS);
      expect(times.replanningDetail).toBeLessThan(REPLAN_DETAIL_CEILING_MS);
    },
  );
});
